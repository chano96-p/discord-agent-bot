import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVerdict, withReview } from "./review.js";

test("parseVerdict: 올바른 결과는 그대로 돌려준다", () => {
  const v = { review: "ok", high: 1, medium: 0, low: 2 };
  assert.deepEqual(parseVerdict(v), v);
});

test("parseVerdict: 형식이 어긋나면 undefined", () => {
  for (const bad of [
    undefined,
    { review: "x", high: 1 },
    { review: "x", high: -1, medium: 0, low: 0 },
    { review: 3, high: 0, medium: 0, low: 0 },
    { review: "x", high: 1.5, medium: 0, low: 0 },
    { review: "", high: 0, medium: 0, low: 0 },
  ]) {
    assert.equal(parseVerdict(bad), undefined, JSON.stringify(bad));
  }
});

test("withReview: 결과 출처에 맞는 머리말을 붙인다", () => {
  assert.equal(withReview("고쳐줘", "지적"), "[직전 !review 결과]\n지적\n\n[요청]\n고쳐줘");
  assert.equal(withReview("고쳐줘", "문제", "e2e"), "[직전 !e2e 결과]\n문제\n\n[요청]\n고쳐줘");
});
