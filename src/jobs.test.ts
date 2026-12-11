import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { JobLog, outcomeFromAbort, outcomeFromResult } from "./jobs.js";
import type { Workspace } from "./workspace.js";

const AT = new Date("2026-12-10T05:00:00.000Z");
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function newLog() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jobs-test-"));
  dirs.push(dir);
  const file = path.join(dir, "jobs.jsonl");
  return { log: new JobLog(file, () => AT), read: () => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
}

const worktree: Workspace = {
  kind: "worktree",
  jobId: "job-20261210-ab12",
  cwd: "/tmp/wt/job-20261210-ab12",
  tag: "side",
  repo: "/tmp/repo",
  branch: "agent/job-20261210-ab12",
  base: "main",
};

test("boot: 형식 버전과 시각만 쓴다", () => {
  const { log, read } = newLog();
  log.boot();
  assert.deepEqual(read(), [{ v: 1, event: "boot", at: AT.toISOString() }]);
});

test("start: runId를 돌려주고 스레드·종류·대기 시각을 쓴다", () => {
  const { log, read } = newLog();
  const queuedAt = new Date("2026-12-10T04:59:00.000Z");
  const runId = log.start({ threadId: "t1", threadName: "필터 고쳐줘", kind: "work", queuedAt });
  assert.deepEqual(read(), [
    { v: 1, event: "start", runId, threadId: "t1", threadName: "필터 고쳐줘", kind: "work", queuedAt: queuedAt.toISOString(), at: AT.toISOString() },
  ]);
});

test("end: worktree 작업 공간의 값을 풀어 쓰고, sdkSubtype·costUsd는 없으면 null", () => {
  const { log, read } = newLog();
  const runId = log.start({ threadId: "t1", kind: "work" });
  log.end(runId, { outcome: "timeout", workspace: worktree, sessionId: "s1" });
  assert.deepEqual(read()[1], {
    v: 1,
    event: "end",
    runId,
    at: AT.toISOString(),
    outcome: "timeout",
    jobId: "job-20261210-ab12",
    workspace: "worktree",
    tag: "side",
    cwd: "/tmp/wt/job-20261210-ab12",
    sessionId: "s1",
    sdkSubtype: null,
    costUsd: null,
  });
});

test("end: job 모드 작업 공간에는 tag가 없다", () => {
  const { log, read } = newLog();
  const runId = log.start({ threadId: "t1", kind: "work" });
  log.end(runId, { outcome: "ok", workspace: { kind: "job", jobId: "job-1", cwd: "/tmp/jobs/job-1" }, costUsd: 0.5 });
  const end = read()[1];
  assert.equal(end.workspace, "job");
  assert.equal("tag" in end, false);
  assert.equal(end.costUsd, 0.5);
});

test("end: 같은 runId로 두 번 불러도 끝 줄은 하나", () => {
  const { log, read } = newLog();
  const runId = log.start({ threadId: "t1", kind: "work" });
  log.end(runId, { outcome: "stopped" });
  log.end(runId, { outcome: "exception" });
  assert.deepEqual(
    read().map((l) => l.outcome ?? l.event),
    ["start", "stopped"],
  );
});

test("endAllRunning: 끝나지 않은 실행에만 shutdown 끝 줄을 쓴다", () => {
  const { log, read } = newLog();
  const done = log.start({ threadId: "t1", kind: "work" });
  log.end(done, { outcome: "ok" });
  const a = log.start({ threadId: "t2", kind: "review" });
  const b = log.start({ threadId: "t3", kind: "e2e" });
  log.endAllRunning("shutdown");
  const ends = read().filter((l) => l.event === "end");
  assert.deepEqual(
    ends.map((l) => [l.runId, l.outcome]),
    [
      [done, "ok"],
      [a, "shutdown"],
      [b, "shutdown"],
    ],
  );
});

test("note: 실행 중에 알게 된 작업 공간·세션을 shutdown 끝 줄에도 남긴다", () => {
  const { log, read } = newLog();
  const runId = log.start({ threadId: "t1", kind: "work" });
  log.note(runId, { workspace: worktree });
  log.note(runId, { sessionId: "s1" });
  log.endAllRunning("shutdown");
  const end = read().find((l) => l.event === "end");
  assert.equal(end.outcome, "shutdown");
  assert.equal(end.workspace, "worktree");
  assert.equal(end.sessionId, "s1");
});

test("end: 넘긴 값이 note보다 우선하고, 넘기지 않은 값은 note 값을 쓴다", () => {
  const { log, read } = newLog();
  const runId = log.start({ threadId: "t1", kind: "work" });
  log.note(runId, { workspace: worktree, sessionId: "old" });
  log.end(runId, { outcome: "ok", sessionId: "new", costUsd: 0.1 });
  const end = read().find((l) => l.event === "end");
  assert.equal(end.sessionId, "new");
  assert.equal(end.cwd, worktree.cwd);
  assert.equal(end.costUsd, 0.1);
});

test("endAllRunning 이후에 시작한 실행은 바로 shutdown으로 끝낸다", () => {
  const { log, read } = newLog();
  log.endAllRunning("shutdown");
  const runId = log.start({ threadId: "t1", kind: "work" });
  log.end(runId, { outcome: "ok" });
  const lines = read();
  assert.deepEqual(
    lines.map((l) => [l.event, l.outcome]),
    [["start", undefined], ["end", "shutdown"]],
  );
});

test("note: 세션 id를 처음 알게 되거나 바뀌면 session 줄을 바로 쓴다 (끝 줄 없이 죽어도 남도록)", () => {
  const { log, read } = newLog();
  const runId = log.start({ threadId: "t1", kind: "pr" });
  log.note(runId, { workspace: worktree });
  log.note(runId, { sessionId: "s1" });
  log.note(runId, { sessionId: "s1" });
  log.note(runId, { sessionId: "s2" });
  assert.deepEqual(
    read().slice(1),
    [
      { v: 1, event: "session", runId, sessionId: "s1", at: AT.toISOString() },
      { v: 1, event: "session", runId, sessionId: "s2", at: AT.toISOString() },
    ],
  );
});

test("note: 끝난 실행에는 session 줄을 쓰지 않는다", () => {
  const { log, read } = newLog();
  const runId = log.start({ threadId: "t1", kind: "work" });
  log.end(runId, { outcome: "ok" });
  log.note(runId, { sessionId: "s1" });
  assert.deepEqual(read().map((l) => l.event), ["start", "end"]);
});

test("모르는 runId에 note·end를 해도 아무 줄도 쓰지 않는다", () => {
  const { log, read } = newLog();
  log.boot();
  log.note("unknown", { sessionId: "s1" });
  log.end("unknown", { outcome: "ok" });
  assert.deepEqual(read().map((l) => l.event), ["boot"]);
});

test("쓸 수 없는 경로여도 throw하지 않는다 (job을 실패시키지 않음)", () => {
  const log = new JobLog("/nonexistent/dir/jobs.jsonl", () => AT);
  const original = console.error;
  console.error = () => {};
  try {
    log.boot();
    const runId = log.start({ threadId: "t1", kind: "work" });
    log.end(runId, { outcome: "ok" });
    log.endAllRunning("shutdown");
  } finally {
    console.error = original;
  }
});

test("outcomeFromAbort: abort 이유를 outcome으로 바꾼다", () => {
  assert.equal(outcomeFromAbort("timeout"), "timeout");
  assert.equal(outcomeFromAbort("stop"), "stopped");
  assert.equal(outcomeFromAbort("thread_deleted"), "thread_deleted");
  assert.equal(outcomeFromAbort("shutdown"), "shutdown");
  assert.equal(outcomeFromAbort(undefined), "exception");
});

const msg = (fields: Record<string, unknown>) => ({ type: "result", ...fields }) as unknown as SDKResultMessage;

test("outcomeFromResult: success는 ok, is_error는 api_error, 그 밖은 sdk_error와 subtype", () => {
  assert.deepEqual(outcomeFromResult(msg({ subtype: "success", is_error: false })), { outcome: "ok", sdkSubtype: null });
  assert.deepEqual(outcomeFromResult(msg({ subtype: "success", is_error: true })), { outcome: "api_error", sdkSubtype: null });
  assert.deepEqual(outcomeFromResult(msg({ subtype: "error_max_turns", is_error: true })), {
    outcome: "sdk_error",
    sdkSubtype: "error_max_turns",
  });
});
