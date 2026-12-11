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

export type RunNote = Omit<RunEnd, "outcome">;

// undefined인 값이 앞서 note한 값을 지우지 않게 뺀다
function defined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export class JobLog {
  // 끝나지 않은 실행 → 실행 중에 알게 된 값. 종료 핸들러는 runId만 알므로 끝 줄을 채우려면 여기에 모아 둬야 한다
  private readonly open = new Map<string, RunNote>();
  // 종료 중에도 대기열의 다음 job이 시작될 수 있다. 그 실행에 끝 줄이 없으면 interrupted로 잘못 보인다
  private closed = false;

  constructor(
    private readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  boot(): void {
    this.write({ event: "boot" });
  }

  start(s: RunStart): string {
    const runId = randomUUID();
    this.open.set(runId, {});
    this.write({
      event: "start",
      runId,
      threadId: s.threadId,
      threadName: s.threadName,
      kind: s.kind,
      queuedAt: s.queuedAt?.toISOString(),
    });
    if (this.closed) this.end(runId, { outcome: "shutdown" });
    return runId;
  }

  note(runId: string, info: RunNote): void {
    const prev = this.open.get(runId);
    if (!prev) return;
    this.open.set(runId, { ...prev, ...defined(info) });
    // 프로세스가 죽으면(kill -9 등) 끝 줄이 남지 않는다. 그래도 멈추기 전 마지막 동작을 찾을 수 있게 세션 id는 바로 쓴다
    if (info.sessionId && info.sessionId !== prev.sessionId) {
      this.write({ event: "session", runId, sessionId: info.sessionId });
    }
  }

  // 종료 핸들러가 먼저 shutdown을 쓴 뒤 늦게 도착한 end, finally의 대비용 end가 겹치므로 처음 한 번만 쓴다
  end(runId: string, given: RunEnd): void {
    const noted = this.open.get(runId);
    if (!noted) return;
    this.open.delete(runId);
    const e: RunEnd = { ...noted, ...defined(given), outcome: given.outcome };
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
    this.closed = true;
    for (const runId of [...this.open.keys()]) this.end(runId, { outcome });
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
