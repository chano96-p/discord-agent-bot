import { query, type McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type { ThreadChannel } from "discord.js";
import { config } from "./config.js";
import { makeCanUseTool } from "./permissions.js";
import { outcomeFromAbort, outcomeFromResult, type Outcome } from "./jobs.js";
import { fromResultMessage } from "./result.js";
import type { Workspace } from "./workspace.js";

export type RunResult = {
  ok: boolean;
  text: string;
  sessionId?: string;
  costUsd?: number;
  structured?: unknown;
  outcome: Outcome; // 실행 기록(jobs.jsonl)에 남길 결과
  sdkSubtype: string | null;
};

const JOB_HINT =
  "You are running as a Discord-driven agent. Save any files you produce under ./outputs/ so they can be attached to the reply. Reply in Korean.";
const WORKTREE_HINT =
  "You are running as a Discord-driven agent inside a git worktree. Make the requested change, but do not commit, push, or create PRs. Finish with a short Korean summary of what changed.";

export async function runClaude(opts: {
  prompt: string;
  workspace: Workspace;
  resume?: string;
  thread: ThreadChannel;
  abort: AbortController;
  tools?: string[]; // 생략하면 Claude Code 기본 도구 전체
  hint?: string; // 생략하면 작업 공간 종류별 기본 지침
  outputSchema?: Record<string, unknown>; // 있으면 결과를 이 JSON 스키마로 받아 structured에 담는다
  cwd?: string; // 있으면 작업 공간 대신 이 폴더에서 세션을 연다 (E2E는 빈 임시 디렉터리). 세션은 cwd별로 저장되므로 resume과 함께 쓰지 않는다
  mcpServers?: Record<string, McpServerConfig>; // tools를 지정하면 이 서버만 붙는다 (strictMcpConfig)
  disallowedTools?: string[];
  onSession?: (sessionId: string) => void; // 세션 id를 알게 되는 즉시 알린다 (실행 기록이 중간에 끊겨도 남도록)
}): Promise<RunResult> {
  const { prompt, workspace, resume, thread, abort, tools } = opts;
  const status = await thread.send("⏳ 작업 시작");
  const timer = setTimeout(() => abort.abort("timeout"), config.jobTimeoutMs);

  let lastEdit = 0;
  const updateStatus = (line: string) => {
    if (Date.now() - lastEdit < 3000) return; // 디스코드 rate limit 보호
    lastEdit = Date.now();
    status.edit(`⏳ ${line}`).catch(() => {});
  };

  const result: RunResult = { ok: false, text: "", outcome: "exception", sdkSubtype: null };

  try {
    const q = query({
      prompt,
      options: {
        cwd: opts.cwd ?? workspace.cwd,
        resume,
        tools,
        // tools는 내장 도구만 제한하고 사용자 설정·claude.ai의 MCP 도구(Slack 전송 등)는 그대로 붙으므로, 도구를 제한할 때는 MCP도 뺀다
        strictMcpConfig: tools !== undefined,
        mcpServers: opts.mcpServers,
        disallowedTools: opts.disallowedTools,
        model: config.model,
        // 분류기가 호출마다 허용/거부를 판단하고, 판단이 안 서는 것만 canUseTool(버튼)로 넘어온다
        permissionMode: "auto",
        canUseTool: makeCanUseTool(thread),
        abortController: abort,
        outputFormat: opts.outputSchema && { type: "json_schema", schema: opts.outputSchema },
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          append: opts.hint ?? (workspace.kind === "job" ? JOB_HINT : WORKTREE_HINT),
        },
      },
    });

    for await (const m of q) {
      if (m.type === "system" && m.subtype === "init") {
        result.sessionId = m.session_id;
        opts.onSession?.(m.session_id);
      } else if (m.type === "assistant") {
        for (const block of m.message.content) {
          if (block.type === "tool_use") updateStatus(`${block.name} 사용 중`);
        }
      } else if (m.type === "result") {
        result.sessionId = m.session_id;
        result.costUsd = m.total_cost_usd;
        Object.assign(result, fromResultMessage(m), outcomeFromResult(m));
      }
    }
  } catch (err) {
    // 결과 메시지를 받은 뒤에도 프로세스 종료 오류로 예외가 날 수 있으므로 실패로 확정한다
    result.ok = false;
    result.outcome = abort.signal.aborted ? outcomeFromAbort(abort.signal.reason) : "exception";
    result.text = abort.signal.aborted
      ? "작업이 중단되었습니다 (타임아웃 또는 !stop)"
      : `오류: ${(err as Error).message}`;
  } finally {
    clearTimeout(timer);
    await status.edit(result.ok ? "✅ 완료" : "⚠️ 종료").catch(() => {});
  }

  return result;
}
