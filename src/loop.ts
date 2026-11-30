import type { ReviewVerdict } from "./review.js";

// 자동 리뷰 루프: worktree 작업 뒤 리뷰 → HIGH·MEDIUM 수정 → 재리뷰를 정해진 바퀴만큼 돌린다.
// 여기에는 디스코드·세션과 무관한 판단만 두고, 실행 순서는 index.ts의 reviewLoop가 맡는다.

export function parseManual(text: string): { manual: boolean; text: string } {
  const m = text.match(/^!manual(?:\s+([\s\S]*))?$/);
  if (!m) return { manual: false, text };
  return { manual: true, text: (m[1] ?? "").trim() };
}

export function decideRound(v: ReviewVerdict, round: number, maxRounds: number): "pass" | "fix" | "exhausted" {
  if (v.high + v.medium === 0) return "pass";
  return round >= maxRounds ? "exhausted" : "fix";
}

export type LoopEnd = { kind: "pass" | "exhausted" | "unchanged"; rounds: number; verdict: ReviewVerdict };

export function loopSummary({ kind, rounds, verdict: { high, medium } }: LoopEnd): string {
  if (kind === "pass") return `✅ 리뷰 통과 (${rounds}바퀴)`;
  if (kind === "exhausted") return `⚠️ ${rounds}바퀴 후에도 HIGH ${high} · MEDIUM ${medium} 남음`;
  return `⚠️ 수정할 수 없는 지적이 남아 멈췄어요 (HIGH ${high} · MEDIUM ${medium})`;
}

// LOW까지 고치면 바퀴마다 새 LOW가 생겨 루프가 끝나지 않으므로 HIGH·MEDIUM만 맡긴다
export const LOOP_FIX_PROMPT =
  "위 리뷰의 HIGH·MEDIUM 지적을 고쳐줘. LOW는 고치지 마. 동의하지 않는 지적은 고치지 말고 이유를 알려줘.";
