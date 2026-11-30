import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVerdict } from "./review.js";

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
