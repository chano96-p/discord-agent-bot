import { query } from "@anthropic-ai/claude-agent-sdk";
import type { ThreadChannel } from "discord.js";
import { config } from "./config.js";
import { makeCanUseTool } from "./permissions.js";
import type { Workspace } from "./workspace.js";

export type RunResult = { ok: boolean; text: string; sessionId?: string; costUsd?: number; structured?: unknown };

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
}): Promise<RunResult> {
  const { prompt, workspace, resume, thread, abort, tools } = opts;
  const status = await thread.send("⏳ 작업 시작");
  const timer = setTimeout(() => abort.abort(), config.jobTimeoutMs);

  let lastEdit = 0;
  const updateStatus = (line: string) => {
    if (Date.now() - lastEdit < 3000) return; // 디스코드 rate limit 보호
    lastEdit = Date.now();
    status.edit(`⏳ ${line}`).catch(() => {});
  };

  const result: RunResult = { ok: false, text: "" };

  try {
    const q = query({
      prompt,
      options: {
        cwd: workspace.cwd,
        resume,
        tools,
        // tools는 내장 도구만 제한하고 사용자 설정·claude.ai의 MCP 도구(Slack 전송 등)는 그대로 붙으므로, 도구를 제한할 때는 MCP도 뺀다
        strictMcpConfig: tools !== undefined,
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
      } else if (m.type === "assistant") {
        for (const block of m.message.content) {
          if (block.type === "tool_use") updateStatus(`${block.name} 사용 중`);
        }
      } else if (m.type === "result") {
        result.sessionId = m.session_id;
        result.costUsd = m.total_cost_usd;
        result.ok = m.subtype === "success";
        result.text = m.subtype === "success" ? m.result : `작업이 정상 종료되지 않았습니다 (${m.subtype})`;
        if (m.subtype === "success") result.structured = m.structured_output;
      }
    }
  } catch (err) {
    result.text = abort.signal.aborted
      ? "작업이 중단되었습니다 (타임아웃 또는 !stop)"
      : `오류: ${(err as Error).message}`;
  } finally {
    clearTimeout(timer);
    await status.edit(result.ok ? "✅ 완료" : "⚠️ 종료").catch(() => {});
  }

  return result;
}
