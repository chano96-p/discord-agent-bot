import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";

// runner.ts는 config(.env)를 읽으므로, 테스트할 수 있게 결과 판정만 따로 둔다
export function fromResultMessage(m: SDKResultMessage): { ok: boolean; text: string; structured?: unknown } {
  if (m.subtype !== "success") return { ok: false, text: `작업이 정상 종료되지 않았습니다 (${m.subtype})`, structured: undefined };
  // API 오류(인증 만료 등)로 끝난 턴도 subtype은 success이고 is_error로만 구분된다. 이때 result는 오류 텍스트다
  if (m.is_error) return { ok: false, text: m.result, structured: undefined };
  return { ok: true, text: m.result, structured: m.structured_output };
}
