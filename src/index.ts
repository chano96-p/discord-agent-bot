import {
  Client,
  Events,
  GatewayDispatchEvents,
  GatewayIntentBits,
  MessageFlags,
  type GatewayThreadDeleteDispatchData,
  type Message,
  type ThreadChannel,
} from "discord.js";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FIX_PROMPT, NEXT_LABEL, NEXT_PREFIX, nextButtons, type NextAction } from "./actions.js";
import { config } from "./config.js";
import { cleanupStale, DevServerError, originBusy, startDevServer, stopAll, withOriginLock } from "./devserver.js";
import { buildE2EPrompt, E2E_DISALLOWED, E2E_HINT, E2E_SCHEMA, parseE2E, playwrightServer } from "./e2e.js";
import { jobLog } from "./jobLog.js";
import { outcomeFromAbort, type Outcome, type RunEnd, type RunKind } from "./jobs.js";
import { decideRound, LOOP_FIX_PROMPT, loopSummary, parseManual, type LoopEnd } from "./loop.js";
import { cleanupThread, openPullRequest, type CleanupTarget } from "./pr.js";
import { JobQueue } from "./queue.js";
import { git, snapshotTree } from "./git.js";
import {
  buildReReviewPrompt,
  buildReviewPrompt,
  parseVerdict,
  REVIEW_HINT,
  REVIEW_SCHEMA,
  REVIEW_TOOLS,
  SKIP_LOCKFILES,
  withReview,
  type ReviewVerdict,
} from "./review.js";
import { sendFiles, sendText } from "./reply.js";
import { runClaude, type RunResult } from "./runner.js";
import { sessions, type ThreadState } from "./sessions.js";
import { diffStat, listOutputs, parseTag, prepareWorkspace, type Workspace } from "./workspace.js";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const queue = new JobQueue(config.maxConcurrent);
const running = new Map<string, AbortController>(); // threadId → 실행 중인 작업
const inFlight = new Set<string>(); // 대기 + 실행 중인 스레드
// 작업·정리 중에 삭제돼 정리를 미룬 스레드. 끝나는 쪽(enqueue·cleanup의 finally)에서 꺼내 정리한다
const deletedWhileBusy = new Map<string, CleanupTarget>();
// 자동 리뷰 루프는 단계 사이에 running이 비므로, !stop·삭제를 여기에 남겨 다음 단계 전에 멈춘다
const stopRequested = new Set<string>();
// 실행 중인 !pr. 커밋 메시지 작성은 중단 경로가 없으므로 !stop에 멈춘다고 답하지 않는다 (push는 승인 버튼에서 거부)
const prRunning = new Set<string>();
// 대기열에 들어간 시각. 그 스레드에서 처음 시작하는 실행의 기록에 붙인다
const queuedAt = new Map<string, Date>();
// 봇이 강제 종료돼 남은 dev 서버를 다음 기동 때 찾아 내리기 위한 기록
const E2E_PID_FILE = path.join(config.root, "e2e-servers.json");

// ── 1. 봇 프로세스: 누가, 어디서 보낸 메시지인지 거른다 ─────────────
function isAllowed(msg: Message): boolean {
  if (msg.author.bot) return false; // 1단계는 사람 요청만 처리
  if (!config.ownerIds.has(msg.author.id)) return false;
  const channelId = msg.channel.isThread() ? msg.channel.parentId : msg.channelId;
  return !!channelId && config.channelIds.has(channelId);
}

client.on(Events.MessageCreate, async (msg) => {
  if (!isAllowed(msg)) return;
  try {
    if (msg.channel.isThread()) await onThreadMessage(msg, msg.channel);
    else await onNewRequest(msg);
  } catch (err) {
    console.error(err);
    await msg.reply(`오류: ${(err as Error).message}`).catch(() => {});
  }
});

// 채널에 새 메시지 → 스레드를 열고 새 작업으로 등록
async function onNewRequest(msg: Message) {
  const { manual, text } = parseManual(msg.content.trim());
  const { tag, unknownTag, prompt } = parseTag(text);
  if (unknownTag) {
    const known = Object.keys(config.projects).map((t) => `\`@${t}\``).join(", ") || "없음";
    await msg.reply(`등록되지 않은 태그예요: \`@${unknownTag}\`\n등록된 태그: ${known}\n태그 없이 맡기려면 \`@\` 없이 보내주세요.`);
    return;
  }
  if (!prompt) return;
  const thread = await msg.startThread({ name: prompt.slice(0, 80) });
  await enqueue(thread, "work", () => runJob(thread, prompt, tag, manual));
}

// 스레드 안 메시지 → 같은 작업 공간·세션으로 이어서 작업
async function onThreadMessage(msg: Message, thread: ThreadChannel) {
  const text = msg.content.trim();

  if (text === "!stop") {
    if (prRunning.has(thread.id)) {
      await msg.reply("PR 작업은 멈출 수 없어요. push 승인 버튼에서 거부하면 올라가지 않아요.");
      return;
    }
    const ctrl = running.get(thread.id);
    if (ctrl || inFlight.has(thread.id)) {
      ctrl?.abort("stop");
      stopRequested.add(thread.id);
      await msg.react("🛑");
    } else {
      await msg.reply("실행 중인 작업이 없습니다.");
    }
    return;
  }

  const state = sessions.get(thread.id);
  if (!state) return; // 봇이 만든 스레드가 아니면 무시

  if (text === "!pr") return runAction(thread, "pr");
  if (text === "!review") return runAction(thread, "review");

  const e2e = text.match(/^!e2e(?:\s+([\s\S]*))?$/);
  if (e2e) {
    const focus = e2e[1]?.trim() || undefined;
    await enqueue(thread, "e2e", () => runE2E(thread, focus));
    return;
  }

  if (text === "!review all") {
    await enqueue(thread, "review", () => runReview(thread, true));
    return;
  }

  const { manual, text: prompt } = parseManual(text);
  if (!prompt) return;
  await enqueue(thread, "work", () => runJob(thread, prompt, undefined, manual));
}

// 명령 입력과 다음 행동 버튼이 같은 경로로 실행된다
async function runAction(thread: ThreadChannel, action: NextAction) {
  if (action === "review") return enqueue(thread, "review", () => runReview(thread, false));
  if (action === "fix") {
    // 이전 리뷰 메시지의 버튼을 누른 경우: 리뷰 결과가 이미 다음 요청에 쓰였으면 고칠 기준이 없다
    if (!sessions.get(thread.id)?.pendingReview) {
      await thread.send("넘길 리뷰·E2E 결과가 없어요. `!review`·`!e2e`로 다시 확인하거나 고칠 내용을 직접 보내주세요.");
      return;
    }
    return enqueue(thread, "work", () => runJob(thread, FIX_PROMPT));
  }
  if (action === "e2e") return enqueue(thread, "e2e", () => runE2E(thread));
  if (action === "pr") {
    // 대기열에서 기다리는 동안 상태가 바뀔 수 있으므로 실행 시점에 읽는다
    return enqueue(thread, "pr", async () => {
      prRunning.add(thread.id);
      try {
        await openPullRequest(thread, sessions.get(thread.id)!);
      } finally {
        prRunning.delete(thread.id);
      }
    });
  }
}

client.on(Events.InteractionCreate, async (i) => {
  if (!i.isButton() || !i.customId.startsWith(NEXT_PREFIX)) return;
  // 리스너의 예외는 미처리 rejection으로 프로세스를 죽이므로 응답 실패도 잡는다
  const notice = (content: string) => i.reply({ content, flags: MessageFlags.Ephemeral }).catch(console.error);

  if (!config.ownerIds.has(i.user.id)) return notice("이 봇의 소유자만 누를 수 있어요.");
  const thread = i.channel;
  if (!thread?.isThread()) return;

  const action = i.customId.slice(NEXT_PREFIX.length) as NextAction;
  // 재시작 전 메시지에 남은, 이름이 바뀌었거나 없어진 버튼
  if (!Object.hasOwn(NEXT_LABEL, action)) return notice("더 이상 쓰지 않는 버튼이에요.");
  // 진행 중이면 버튼을 지우지 않고 남겨, 끝난 뒤 다시 누를 수 있게 한다
  if (inFlight.has(thread.id)) return notice("이 스레드의 이전 작업이 아직 진행 중이에요. 끝난 뒤 다시 눌러주세요.");

  try {
    // 버튼을 지워 두 번 누르지 않게 하고, 무엇을 골랐는지 남긴다
    await i.update({ content: `${i.message.content}\n→ ${NEXT_LABEL[action]}`, components: [] });

    if (!sessions.get(thread.id)) {
      await thread.send("작업 공간이 이미 정리된 스레드예요.");
      return;
    }
    await runAction(thread, action);
  } catch (err) {
    console.error(err);
    await thread.send(`오류: ${(err as Error).message}`).catch(() => {});
  }
});

// ── 2. 작업 큐 ────────────────────────────────────────────────
async function enqueue(thread: ThreadChannel, kind: RunKind, task: () => Promise<void>) {
  if (inFlight.has(thread.id)) {
    await thread.send("이 스레드의 이전 작업이 아직 진행 중이에요. 끝난 뒤 다시 보내주세요.");
    return;
  }
  inFlight.add(thread.id);
  stopRequested.delete(thread.id);
  queuedAt.set(thread.id, new Date());
  if (queue.isFull) await thread.send(`⏸️ 대기 중 (대기열 ${queue.pending + 1}번째)`);

  queue
    .run(async () => {
      // 대기 중에 !stop·삭제된 작업은 시작하지 않는다
      if (await stopIfRequested(thread, "🛑 대기 중이던 작업을 취소했어요.")) {
        jobLog.end(startRun(thread, kind), { outcome: "cancelled" });
        return;
      }
      await task();
    })
    .catch(async (err) => {
      console.error(err);
      await thread.send(`오류: ${(err as Error).message}`).catch(() => {});
    })
    .finally(() => {
      inFlight.delete(thread.id);
      stopRequested.delete(thread.id);
      queuedAt.delete(thread.id);
      // 작업 중에 보관·삭제된 스레드는 그 이벤트 때 건너뛰었으므로 지금 정리한다
      if (!runDeferredDelete(thread.id) && thread.archived) void cleanup({ kind: "archived", thread });
    });
}

// ── 3~5. 작업 공간 준비 → Claude 실행 → 세션 저장 → 결과 회신 ─────────
// worktree 작업은 끝나고 변경이 남아 있으면 자동 리뷰 루프를 돈다. !manual이면 지금처럼 버튼만 띄운다
async function runJob(thread: ThreadChannel, prompt: string, tag?: string, manual = false) {
  const prevWs = sessions.get(thread.id)?.workspace;
  const prevTree = prevWs?.kind === "worktree" ? await snapshotTree(prevWs.cwd) : undefined;

  const { ok, changed } = await workOnce(thread, prompt, tag);
  if (!ok || !changed) return;
  if (manual) {
    await thread.send({ content: "`!manual`이라 자동 리뷰를 건너뛰었어요.", components: [nextButtons(["review", "pr"])] });
    return;
  }
  // 질문처럼 이번 요청이 코드를 바꾸지 않았으면, 남아 있던 변경은 이미 리뷰했으므로 루프를 돌지 않는다
  if (prevTree && prevWs?.kind === "worktree" && (await snapshotTree(prevWs.cwd)) === prevTree) return;
  await reviewLoop(thread);
}

// 실행 하나의 기록을 시작한다. 대기열에서 기다린 시각은 그 스레드에서 처음 시작하는 실행에만 붙인다
function startRun(thread: ThreadChannel, kind: RunKind): string {
  const at = queuedAt.get(thread.id);
  queuedAt.delete(thread.id);
  return jobLog.start({ threadId: thread.id, threadName: thread.name, kind, queuedAt: at });
}

// Claude 실행 결과를 끝 줄 값으로. resume한 세션은 결과에 id가 없을 수 있어 이전 값을 받는다
function endFromResult(result: RunResult, workspace: Workspace, sessionId?: string): RunEnd {
  return {
    outcome: result.outcome,
    workspace,
    sessionId: result.sessionId ?? sessionId,
    sdkSubtype: result.sdkSubtype,
    costUsd: result.costUsd,
  };
}

// 작업 한 번: 작업 공간 준비 → Claude 실행 → 세션 저장 → 결과 회신. changed는 worktree에 커밋 안 된 변경이 있는지
async function workOnce(
  thread: ThreadChannel,
  prompt: string,
  tag?: string,
  inLoop = false,
): Promise<{ ok: boolean; changed: boolean }> {
  const runId = startRun(thread, "work");
  // 아래에서 결과를 정하지 못하고 빠져나가면(예외) 이 값으로 끝 줄을 쓴다
  let fallback: RunEnd = { outcome: "exception" };
  try {
    let state: ThreadState | undefined = sessions.get(thread.id);

    if (!state) {
      await thread.send(tag ? `📁 \`${tag}\` worktree 준비 중…` : "📁 작업 폴더 준비 중…");
      fallback = { outcome: "prep_failed" };
      state = { workspace: await prepareWorkspace(tag) };
      sessions.set(thread.id, state);
    }
    fallback = { outcome: "exception", workspace: state.workspace, sessionId: state.sessionId };
    jobLog.note(runId, { workspace: state.workspace, sessionId: state.sessionId });

    // 작업 공간을 준비하는 동안 들어온 !stop
    if (await stopIfRequested(thread, "🛑 작업을 시작하기 전에 멈췄어요.")) {
      jobLog.end(runId, { ...fallback, outcome: "cancelled" });
      return { ok: false, changed: false };
    }

    const { workspace } = state;
    const before = await listOutputs(workspace);
    const abort = new AbortController();
    running.set(thread.id, abort);

    const from = state.pendingFrom ?? "review";
    const fullPrompt = state.pendingReview ? withReview(prompt, state.pendingReview, from) : prompt;
    // 루프에서는 매 바퀴 리뷰를 넘기므로 안내를 생략한다
    if (state.pendingReview && !inLoop) await thread.send(`📎 직전 \`!${from}\` 결과를 함께 전달했어요.`);

    try {
      const result = await runClaude({
        prompt: fullPrompt,
        workspace,
        resume: state.sessionId,
        thread,
        abort,
        onSession: (sessionId) => jobLog.note(runId, { sessionId }),
      });
      jobLog.end(runId, endFromResult(result, workspace, state.sessionId));
      // 중단·실패하면 리뷰 결과를 남겨 다음 요청에 다시 붙인다
      const pendingReview = result.ok ? undefined : state.pendingReview;
      const pendingFrom = result.ok ? undefined : state.pendingFrom;
      sessions.set(thread.id, { ...state, sessionId: result.sessionId ?? state.sessionId, pendingReview, pendingFrom });

      await sendText(thread, result.text);

      const after = await listOutputs(workspace);
      await sendFiles(thread, after.filter((f) => !before.includes(f)));

      const stat = await diffStat(workspace);
      if (stat && workspace.kind === "worktree") {
        await thread.send(`변경된 파일 (브랜치 \`${workspace.branch}\`)\n\`\`\`\n${stat.slice(0, 1500)}\n\`\`\``);
      }
      return { ok: result.ok, changed: !!stat };
    } finally {
      running.delete(thread.id);
    }
  } finally {
    jobLog.end(runId, fallback);
  }
}

// !review: 작업 세션과 분리된 새 세션이 읽기 도구만으로 리뷰한다.
// 작업 대화를 이어받지 않아야 작업자의 판단에 끌려가지 않는다. 두 번째부터는 직전 리뷰 이후 바뀐 부분만 보고,
// !review all이면 처음처럼 브랜치 전체를 리뷰한 뒤 그 결과를 다음 재리뷰의 기준으로 삼는다.
async function runReview(thread: ThreadChannel, full: boolean) {
  const r = await reviewOnce(thread, full);
  if (!r || "skipped" in r) return;
  await thread.send({
    content: "💬 버튼을 누르거나, 고칠 내용을 직접 보내면 위 리뷰를 참고해 작업해요. (예: `HIGH만 고쳐줘`)",
    components: [nextButtons(withE2E(thread, ["fix", "pr"]))],
  });
}

// 리뷰 한 번. 실패·중단·결과 해석 실패면 undefined (안내는 안에서 보낸다)
async function reviewOnce(
  thread: ThreadChannel,
  full: boolean,
): Promise<{ verdict: ReviewVerdict } | { skipped: "no-change" | "no-diff" } | undefined> {
  const state = sessions.get(thread.id);
  const ws = state?.workspace;
  if (ws?.kind !== "worktree") {
    await thread.send("`!review`는 `@태그`로 시작한 레포 작업 스레드에서만 쓸 수 있어요.");
    return;
  }

  const prev = full ? undefined : state!.lastReview;
  const tree = await snapshotTree(ws.cwd);
  const prompt = prev ? await buildReReviewPrompt(ws, prev, tree) : await buildReviewPrompt(ws);
  if (!prompt) {
    await thread.send(prev ? "직전 리뷰 이후 바뀐 부분이 없어요." : "리뷰할 변경이 없어요.");
    return { skipped: prev ? "no-change" : "no-diff" };
  }
  if (prev) await thread.send("🔁 직전 리뷰 이후 바뀐 부분만 재리뷰해요.");
  const runId = startRun(thread, "review");
  jobLog.note(runId, { workspace: ws });
  const abort = new AbortController();
  running.set(thread.id, abort);
  // 시작 줄을 쓴 뒤로는 어디서 빠져나가도 끝 줄이 남도록 바로 try로 감싼다
  try {
    if (await stopIfRequested(thread, "🛑 리뷰를 시작하기 전에 멈췄어요.")) {
      jobLog.end(runId, { outcome: "cancelled" });
      return;
    }
    const result = await runClaude({
      prompt,
      workspace: ws,
      thread,
      abort,
      tools: REVIEW_TOOLS,
      hint: REVIEW_HINT,
      outputSchema: REVIEW_SCHEMA,
      onSession: (sessionId) => jobLog.note(runId, { sessionId }),
    });
    jobLog.end(runId, endFromResult(result, ws));
    if (!result.ok) {
      await sendText(thread, result.text);
      return;
    }
    const verdict = parseVerdict(result.structured);
    if (!verdict) {
      await sendText(thread, `리뷰 결과를 읽지 못했어요.\n${result.text}`);
      return;
    }
    await sendText(thread, verdict.review);
    const { review: text, high, medium, low } = verdict;
    sessions.set(thread.id, { ...sessions.get(thread.id)!, pendingReview: text, pendingFrom: "review", lastReview: { text, tree, high, medium, low } });
    return { verdict };
  } finally {
    running.delete(thread.id);
    jobLog.end(runId, { outcome: "exception", workspace: ws });
  }
}

// 자동 리뷰 루프: 리뷰 → HIGH·MEDIUM이 남았으면 작업 세션이 수정 → 재리뷰를 최대 maxRounds바퀴.
// 매 단계 전에 stopRequested를 확인한다. 단계 실행 중의 !stop·삭제는 abort로 그 단계가 실패해 끝난다.
async function reviewLoop(thread: ThreadChannel) {
  const id = thread.id;
  const ws = sessions.get(id)!.workspace;
  if (ws.kind !== "worktree") return;
  const n = config.projects[ws.tag]?.reviewRounds;
  const maxRounds = Number.isInteger(n) && n! >= 1 ? n! : 3;

  for (let round = 1; ; round++) {
    if (await loopStoppedBefore(thread, "review")) return;
    const r = await reviewOnce(thread, false);
    if (!r) return loopFailed(thread);
    if ("skipped" in r) {
      if (r.skipped === "no-change") await offerAfterSkip(thread);
      return;
    }

    const { verdict } = r;
    const decision = decideRound(verdict, round, maxRounds);
    if (decision !== "fix") return finishLoop(thread, { kind: decision, rounds: round, verdict });

    if (await loopStoppedBefore(thread, "work")) return;
    await thread.send(`🔁 ${round}/${maxRounds}바퀴: HIGH ${verdict.high} · MEDIUM ${verdict.medium} → 수정 중`);
    const before = await snapshotTree(ws.cwd);
    const w = await workOnce(thread, LOOP_FIX_PROMPT, undefined, true);
    if (!w.ok) return loopFailed(thread);
    // 모든 지적에 동의하지 않아 아무것도 바꾸지 않았으면 더 돌려도 같은 리뷰가 나온다
    if ((await snapshotTree(ws.cwd)) === before) return finishLoop(thread, { kind: "unchanged", rounds: round, verdict });
  }
}

const loopStopped = (thread: ThreadChannel) => stopIfRequested(thread, "🛑 자동 리뷰 루프를 멈췄어요.");

// dev 서버를 띄우다 멈춘 E2E의 결과. Claude를 실행하기 전이므로 !stop·삭제는 cancelled다
function serverStartOutcome(signal: AbortSignal): Outcome {
  if (!signal.aborted) return "prep_failed";
  const outcome = outcomeFromAbort(signal.reason);
  return outcome === "stopped" || outcome === "thread_deleted" ? "cancelled" : outcome;
}

// 루프 단계 사이에 들어온 !stop·삭제는 시작하지 못한 다음 단계의 실행으로 기록한다
async function loopStoppedBefore(thread: ThreadChannel, next: RunKind): Promise<boolean> {
  if (!(await loopStopped(thread))) return false;
  jobLog.end(startRun(thread, next), { outcome: "cancelled", workspace: sessions.get(thread.id)?.workspace });
  return true;
}

// 단계가 실패로 끝난 경우. !stop·삭제로 중단됐으면 멈춤 안내, 그 밖의 실패(타임아웃·결과 해석 실패 등)면 PR로는 이어갈 수 있게 버튼을 남긴다
async function loopFailed(thread: ThreadChannel) {
  if (await loopStopped(thread)) return;
  await thread.send({ content: "⚠️ 자동 리뷰 루프를 마치지 못했어요.", components: [nextButtons(withE2E(thread, ["pr"]))] });
}

// !stop·삭제가 들어와 있으면 true. 삭제된 스레드에는 보낼 수 없으므로 안내는 남은 스레드에만 보낸다
async function stopIfRequested(thread: ThreadChannel, message: string): Promise<boolean> {
  if (!stopRequested.has(thread.id)) return false;
  if (!deletedWhileBusy.has(thread.id)) await thread.send(message);
  return true;
}

async function finishLoop(thread: ThreadChannel, end: LoopEnd) {
  const left = end.verdict.high + end.verdict.medium > 0;
  // 수정 단계가 성공하면 pendingReview가 비워지므로 마지막 리뷰를 다시 넣는다.
  // 통과해도 남긴다: 작업 세션은 스레드를 읽지 못해서, 비우면 "LOW도 고쳐줘"에 리뷰 내용이 전달되지 않는다
  sessions.set(thread.id, { ...sessions.get(thread.id)!, pendingReview: end.verdict.review, pendingFrom: "review" });
  await thread.send({ content: loopSummary(end), components: [nextButtons(withE2E(thread, left ? ["fix", "pr"] : ["pr"]))] });
}

// 이어 보낸 요청이 직전 리뷰 이후 아무것도 바꾸지 않은 경우: 직전 리뷰 기준으로 버튼만 띄운다
async function offerAfterSkip(thread: ThreadChannel) {
  const state = sessions.get(thread.id)!;
  const last = state.lastReview!;
  // 개수가 없는 예전 기록은 남은 지적이 있다고 본다
  const left = last.high === undefined || (last.high ?? 0) + (last.medium ?? 0) > 0;
  // 통과한 리뷰도 남긴다 (finishLoop와 같은 이유)
  sessions.set(thread.id, { ...state, pendingReview: last.text, pendingFrom: "review" });
  await thread.send({ content: "직전 리뷰 결과 기준이에요.", components: [nextButtons(withE2E(thread, left ? ["fix", "pr"] : ["pr"]))] });
}

// 프로젝트에 e2e 설정이 있으면 PR 앞에 E2E 버튼을 넣는다
function withE2E(thread: ThreadChannel, actions: NextAction[]): NextAction[] {
  const ws = sessions.get(thread.id)?.workspace;
  if (ws?.kind !== "worktree" || !config.projects[ws.tag]?.e2e) return actions;
  const i = actions.indexOf("pr");
  return [...actions.slice(0, i), "e2e", ...actions.slice(i)];
}

const E2E_EXAMPLE = `\`\`\`json
"my-app": { "repo": "~/code/my-app", "base": "main",
  "e2e": { "start": "pnpm dev --port 3000", "url": "http://localhost:3000" } }
\`\`\``;

// !e2e: worktree에서 dev 서버를 띄우고, Playwright MCP만 가진 새 세션이 브라우저로 변경을 확인한다.
// 세션은 빈 임시 디렉터리에서 열려 파일을 읽거나 고칠 수 없고, 스크린샷도 그 디렉터리에 남는다.
async function runE2E(thread: ThreadChannel, focus?: string) {
  const ws = sessions.get(thread.id)?.workspace;
  if (ws?.kind !== "worktree") {
    await thread.send("`!e2e`는 `@태그`로 시작한 레포 작업 스레드에서만 쓸 수 있어요.");
    return;
  }
  const e2e = config.projects[ws.tag]?.e2e;
  if (!e2e) {
    await thread.send(`\`@${ws.tag}\`에 E2E 설정이 없어요. \`projects.json\`에 \`e2e\`를 추가해 주세요.\n${E2E_EXAMPLE}`);
    return;
  }

  // 숫자가 아니면 시간 제한이 사라져, 응답 없는 서버가 포트 잠금과 큐 자리를 계속 쥐게 된다
  const readySec = Number.isFinite(e2e.readyTimeoutSec) && e2e.readyTimeoutSec! > 0 ? e2e.readyTimeoutSec! : 60;

  if (originBusy(e2e.url)) await thread.send("⏸️ 같은 포트의 E2E가 끝나길 기다려요.");
  await withOriginLock(e2e.url, async () => {
    const runId = startRun(thread, "e2e");
    jobLog.note(runId, { workspace: ws });
    const abort = new AbortController();
    running.set(thread.id, abort);
    // 시작 줄을 쓴 뒤로는 어디서 빠져나가도 끝 줄이 남도록 바로 try로 감싼다
    try {
      if (await stopIfRequested(thread, "🛑 E2E를 시작하기 전에 멈췄어요.")) {
        jobLog.end(runId, { outcome: "cancelled" });
        return;
      }
      await thread.send(`🚀 dev 서버 띄우는 중: \`${e2e.start}\``);
      const server = await startDevServer({
        cwd: ws.cwd,
        command: e2e.start,
        url: e2e.url,
        readyTimeoutMs: readySec * 1000,
        signal: abort.signal,
        pidFile: E2E_PID_FILE,
      }).catch(async (err) => {
        if (!(err instanceof DevServerError)) {
          jobLog.end(runId, { outcome: serverStartOutcome(abort.signal) });
          throw err;
        }
        await reportServerError(thread, err, e2e.url);
      });
      if (!server) {
        // 서버를 띄우는 중의 !stop·삭제도 여기로 온다
        jobLog.end(runId, { outcome: serverStartOutcome(abort.signal) });
        return;
      }

      let tmp: string | undefined;
      try {
        tmp = await mkdtemp(path.join(os.tmpdir(), "agent-e2e-"));
        const stat = await git(ws.cwd, "diff", "--merge-base", "--stat", ws.base);
        const diff = await git(ws.cwd, "diff", "--merge-base", ws.base, ...SKIP_LOCKFILES);
        const untracked = await git(ws.cwd, "ls-files", "--others", "--exclude-standard");
        // 서버가 뜬 뒤 diff를 모으는 사이에 들어온 !stop
        if (await stopIfRequested(thread, "🛑 E2E를 멈췄어요.")) {
          jobLog.end(runId, { outcome: "cancelled", workspace: ws });
          return;
        }
        const result = await runClaude({
          prompt: buildE2EPrompt({ url: e2e.url, stat, diff, untracked, focus, serverLog: server.logTail() }),
          workspace: ws,
          cwd: tmp,
          thread,
          abort,
          tools: [],
          mcpServers: { playwright: playwrightServer({ outputDir: tmp, url: e2e.url }) },
          disallowedTools: E2E_DISALLOWED,
          hint: E2E_HINT,
          outputSchema: E2E_SCHEMA,
          onSession: (sessionId) => jobLog.note(runId, { sessionId }),
        });
        jobLog.end(runId, endFromResult(result, ws));
        if (!result.ok) {
          await sendText(thread, result.text);
          return;
        }
        const verdict = parseE2E(result.structured);
        if (!verdict) {
          await sendText(thread, `E2E 결과를 읽지 못했어요.\n${result.text}`);
          return;
        }
        await sendText(thread, verdict.report);
        const shots = (await readdir(tmp, { recursive: true }))
          .filter((f) => f.endsWith(".png"))
          .map((f) => path.join(tmp!, f));
        await sendFiles(thread, shots);

        if (verdict.passed) {
          // 고치지 않고 다시 돌려 통과한 경우, 해소된 실패 보고서가 다음 요청에 붙지 않게 한다 (리뷰 결과는 그대로 둔다)
          const s = sessions.get(thread.id)!;
          if (s.pendingFrom === "e2e") sessions.set(thread.id, { ...s, pendingReview: undefined, pendingFrom: undefined });
          await thread.send({ content: "🧪 E2E 통과", components: [nextButtons(["pr"])] });
        } else {
          sessions.set(thread.id, { ...sessions.get(thread.id)!, pendingReview: verdict.report, pendingFrom: "e2e" });
          await thread.send({
            content: "💬 버튼을 누르거나, 고칠 내용을 직접 보내면 위 E2E 결과를 참고해 작업해요.",
            components: [nextButtons(["fix", "pr"])],
          });
        }
      } finally {
        await server.stop();
        if (tmp) await rm(tmp, { recursive: true, force: true });
      }
    } finally {
      running.delete(thread.id);
      jobLog.end(runId, { outcome: "exception", workspace: ws });
    }
  });
}

async function reportServerError(thread: ThreadChannel, err: DevServerError, url: string) {
  // !stop·삭제로 멈춘 경우는 이미 🛑로 응답했다
  if (err.reason === "aborted") return;
  if (err.reason === "port-busy") {
    await thread.send(`포트 사용 중: ${url}에 이미 다른 서버가 떠 있어요. 그 서버를 내리고 다시 시도해 주세요.`);
    return;
  }
  const why = err.reason === "timeout" ? "준비 시간 안에 응답하지 않았어요" : "서버 프로세스가 종료됐어요";
  await thread.send(`⚠️ dev 서버를 띄우지 못했어요: ${why}.\n\`\`\`\n${(err.log || "(로그 없음)").slice(-1500)}\n\`\`\``);
}

// ── 6. 스레드 보관(닫기·자동 보관)·삭제 → 작업 공간 정리 ─────────────────
client.on(Events.ThreadUpdate, async (before, after) => {
  if (before.archived || !after.archived) return;
  await cleanup({ kind: "archived", thread: after });
});

// discord.js의 ThreadDelete 이벤트는 캐시에 있는 스레드만 오는데, 보관된 스레드는 4시간 뒤 캐시에서 빠지고
// 재시작 후에는 아예 없다. 그래서 게이트웨이 패킷을 직접 받는다. 패킷 처리(캐시 제거)보다 먼저 호출된다.
client.ws.on(GatewayDispatchEvents.ThreadDelete, (d: GatewayThreadDeleteDispatchData) => {
  onThreadDelete(d).catch(console.error);
});

async function onThreadDelete(d: GatewayThreadDeleteDispatchData) {
  // 첫 작업이 작업 공간을 준비하는 중이면 세션이 아직 없으므로 inFlight도 본다
  if (!sessions.get(d.id) && !inFlight.has(d.id)) return;

  const name = (client.channels.cache.get(d.id) as ThreadChannel | undefined)?.name;
  const parent = d.parent_id ? client.channels.cache.get(d.parent_id) : undefined;
  const target: CleanupTarget = {
    kind: "deleted",
    threadId: d.id,
    label: name ? `「${name}」` : `(ID ${d.id})`,
    notify: parent?.isSendable() ? (content) => parent.send(content) : undefined,
  };

  // 결과를 보낼 스레드가 없으므로 실행 중인 작업은 멈추고, 끝난 쪽에서 정리한다
  running.get(d.id)?.abort("thread_deleted");
  if (inFlight.has(d.id)) {
    deletedWhileBusy.set(d.id, target);
    stopRequested.add(d.id);
  }
  else await cleanup(target);
}

function runDeferredDelete(threadId: string): boolean {
  const target = deletedWhileBusy.get(threadId);
  if (!target) return false;
  deletedWhileBusy.delete(threadId);
  void cleanup(target);
  return true;
}

// 정리 중에도 inFlight로 표시해, 그 사이 들어온 요청이 지워지는 작업 공간에서 실행되지 않게 한다
async function cleanup(target: CleanupTarget) {
  const threadId = target.kind === "archived" ? target.thread.id : target.threadId;
  const state = sessions.get(threadId);
  if (!state || inFlight.has(threadId)) return;
  inFlight.add(threadId);
  try {
    await cleanupThread(target, state);
  } catch (err) {
    console.error(err);
  } finally {
    inFlight.delete(threadId);
    // 보관 정리 중에 삭제된 경우
    runDeferredDelete(threadId);
  }
}

// ── 시작 / 종료 ───────────────────────────────────────────────
cleanupStale(E2E_PID_FILE)
  .then((n) => n > 0 && console.log(`🧹 이전 실행에서 남은 dev 서버 ${n}개를 내렸어요`))
  .catch(console.error);

client.once(Events.ClientReady, (c) => {
  console.log(`✅ ${c.user.tag} 온라인 · 채널 ${config.channelIds.size}개 · 프로젝트 ${Object.keys(config.projects).join(", ") || "없음"}`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    // 아래 process.exit와 경쟁하지 않도록, 실행 중인 기록은 abort 전에 동기로 끝맺는다
    jobLog.endAllRunning("shutdown");
    for (const ctrl of running.values()) ctrl.abort("shutdown");
    stopAll()
      .catch(console.error)
      .finally(() => client.destroy().finally(() => process.exit(0)));
  });
}

jobLog.boot();
client.login(config.token);
