import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Workspace } from "./workspace.js";

// 실행 기록(jobs.jsonl). tokentrail이 이 파일을 읽어 "job이 왜 멈췄나"를 보여준다. 형식은 README의 "실행 기록" 절이 기준이다.
// config(.env)를 읽지 않아야 테스트할 수 있어서, 파일 경로를 받는 인스턴스는 jobLog.ts에서 만든다.

export type RunKind = "work" | "review" | "e2e" | "pr";
export type Outcome =
  | "ok"
  | "api_error"
  | "sdk_error"
  | "timeout"
  | "stopped"
  | "thread_deleted"
  | "cancelled"
  | "prep_failed"
  | "exception"
  | "shutdown";
export type AbortReason = "timeout" | "stop" | "thread_deleted" | "shutdown";

export type RunStart = { threadId: string; threadName?: string; kind: RunKind; queuedAt?: Date };
export type RunEnd = {
  outcome: Outcome;
  workspace?: Workspace;
  sessionId?: string;
  sdkSubtype?: string | null;
  costUsd?: number | null;
};

const VERSION = 1;

export class JobLog {
  private readonly open = new Set<string>();

  constructor(
    private readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  boot(): void {
    this.write({ event: "boot" });
  }

  start(s: RunStart): string {
    const runId = randomUUID();
    this.open.add(runId);
    this.write({
      event: "start",
      runId,
      threadId: s.threadId,
      threadName: s.threadName,
      kind: s.kind,
      queuedAt: s.queuedAt?.toISOString(),
    });
    return runId;
  }

  // 종료 핸들러가 먼저 shutdown을 쓴 뒤 늦게 도착한 end, finally의 대비용 end가 겹치므로 처음 한 번만 쓴다
  end(runId: string, e: RunEnd): void {
    if (!this.open.delete(runId)) return;
    const ws = e.workspace;
    this.write({
      event: "end",
      runId,
      outcome: e.outcome,
      jobId: ws?.jobId,
      workspace: ws?.kind,
      tag: ws?.kind === "worktree" ? ws.tag : undefined,
      cwd: ws?.cwd,
      sessionId: e.sessionId,
      sdkSubtype: e.sdkSubtype ?? null,
      costUsd: e.costUsd ?? null,
    });
  }

  endAllRunning(outcome: "shutdown"): void {
    for (const runId of [...this.open]) this.end(runId, { outcome });
  }

  // 프로세스 종료 직전에도 줄이 남도록 동기로 쓴다. 기록 실패가 job을 실패시키면 안 되므로 예외는 삼킨다
  private write(fields: Record<string, unknown>): void {
    const line = JSON.stringify({ v: VERSION, ...fields, at: this.now().toISOString() });
    try {
      appendFileSync(this.file, line + "\n");
    } catch (err) {
      console.error("jobs.jsonl 기록 실패:", err);
    }
  }
}

export function outcomeFromAbort(reason: unknown): Outcome {
  switch (reason) {
    case "timeout":
      return "timeout";
    case "stop":
      return "stopped";
    case "thread_deleted":
      return "thread_deleted";
    case "shutdown":
      return "shutdown";
    default:
      return "exception";
  }
}

// result.ts의 성공 판정과 같은 기준: API 오류로 끝난 턴도 subtype은 success이고 is_error로만 구분된다
export function outcomeFromResult(m: SDKResultMessage): { outcome: Outcome; sdkSubtype: string | null } {
  if (m.subtype !== "success") return { outcome: "sdk_error", sdkSubtype: m.subtype };
  if (m.is_error) return { outcome: "api_error", sdkSubtype: null };
  return { outcome: "ok", sdkSubtype: null };
}
