import type { McpStdioServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { createRequire } from "node:module";
import path from "node:path";

// !e2e: 봇이 띄운 dev 서버를 Playwright MCP만 가진 새 세션이 브라우저로 확인한다.
// 세션은 파일을 읽거나 고칠 수 없고, 필요한 정보(diff, 서버 로그)는 프롬프트로만 받는다.

const DIFF_LIMIT = 30_000;
// 로그는 줄 수로만 잘려 오므로, 번들 에러처럼 한 줄이 아주 긴 경우를 대비해 글자 수도 자른다
const LOG_LIMIT = 5_000;

export type E2EVerdict = { report: string; passed: boolean };

export const E2E_SCHEMA = {
  type: "object",
  properties: { report: { type: "string", minLength: 1 }, passed: { type: "boolean" } },
  required: ["report", "passed"],
  additionalProperties: false,
};

export function parseE2E(v: unknown): E2EVerdict | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const { report, passed } = v as Record<string, unknown>;
  if (typeof report !== "string" || !report || typeof passed !== "boolean") return undefined;
  return { report, passed };
}

export const E2E_HINT = [
  "You are an end-to-end tester running as a Discord-driven agent. You can only use the browser tools; you cannot read or edit files.",
  "Open the given URL, exercise the scenarios, and check that the change actually works on screen. Stay on that URL's origin.",
  "Take a screenshot of every screen that shows a problem.",
  "Put a Korean Markdown report in `report`: one line verdict (통과 / 문제 있음), then the result of each scenario you checked,",
  "then the problems found with steps to reproduce. Set `passed` to false if any problem was found.",
].join(" ");

export function buildE2EPrompt(opts: {
  url: string;
  stat: string;
  diff: string;
  untracked?: string; // 커밋 안 된 새 파일 목록. diff에 나오지 않으므로 따로 받는다
  focus?: string;
  serverLog: string;
}): string {
  const { url, stat, diff, untracked, focus, serverLog } = opts;
  const truncated = diff.length > DIFF_LIMIT;
  return [
    `dev 서버가 ${url} 에 떠 있어. 이 브랜치의 변경이 화면에서 제대로 동작하는지 브라우저로 확인해줘.`,
    focus ? `확인할 내용: ${focus}` : "아래 변경을 보고 확인할 시나리오를 정해서 확인해줘.",
    `\n[변경 파일]\n${stat}`,
    untracked && `\n[새 파일 (diff에 없음)]\n${untracked}`,
    `\n[diff]${truncated ? " (길어서 잘림)" : ""}\n${diff.slice(0, DIFF_LIMIT)}`,
    `\n[dev 서버 로그 끝부분]\n${serverLog.slice(-LOG_LIMIT) || "(없음)"}`,
  ]
    .filter(Boolean)
    .join("\n");
}

// 패키지가 cli.js를 exports로 열지 않으므로 package.json 위치에서 찾는다.
// 쓸 때 찾아야 패키지가 없어도 봇 기동은 되고 !e2e만 실패한다
const require = createRequire(import.meta.url);
const playwrightCli = () => path.join(path.dirname(require.resolve("@playwright/mcp/package.json")), "cli.js");

export function playwrightServer(opts: { outputDir: string; url: string }): McpStdioServerConfig {
  return {
    command: process.execPath,
    args: [
      playwrightCli(),
      "--headless",
      "--isolated",
      // 클라이언트가 알려주는 root(worktree일 수 있음) 대신 cwd(빈 임시 디렉터리)만 파일 접근 범위로 쓰게 한다
      "--ignore-roots",
      "--output-dir",
      opts.outputDir,
      // 보안 경계는 아니지만(리다이렉트 미적용) 엉뚱한 사이트로 가는 것은 막는다
      "--allowed-origins",
      new URL(opts.url).origin,
    ],
  };
}

// 페이지 안 JS 실행·임의 코드 실행·파일 업로드는 파일·데이터를 밖으로 내보내는 통로가 될 수 있어 뺀다 (0.0.86 도구 이름)
export const E2E_DISALLOWED = [
  "mcp__playwright__browser_evaluate",
  "mcp__playwright__browser_run_code_unsafe",
  "mcp__playwright__browser_file_upload",
];
