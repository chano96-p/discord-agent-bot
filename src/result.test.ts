import assert from "node:assert/strict";
import { test } from "node:test";
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { fromResultMessage } from "./result.js";

const msg = (fields: Record<string, unknown>) => ({ type: "result", ...fields }) as unknown as SDKResultMessage;

test("fromResultMessage: 정상 success는 성공", () => {
  assert.deepEqual(fromResultMessage(msg({ subtype: "success", is_error: false, result: "끝", structured_output: { a: 1 } })), {
    ok: true,
    text: "끝",
    structured: { a: 1 },
  });
});

test("fromResultMessage: is_error인 success는 실패, 오류 텍스트를 그대로 둔다", () => {
  assert.deepEqual(fromResultMessage(msg({ subtype: "success", is_error: true, result: "Failed to authenticate" })), {
    ok: false,
    text: "Failed to authenticate",
    structured: undefined,
  });
});

test("fromResultMessage: 오류 subtype은 실패", () => {
  assert.deepEqual(fromResultMessage(msg({ subtype: "error_max_turns", is_error: true })), {
    ok: false,
    text: "작업이 정상 종료되지 않았습니다 (error_max_turns)",
    structured: undefined,
  });
});
