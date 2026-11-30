import assert from "node:assert/strict";
import { test } from "node:test";
import { decideRound, loopSummary, parseManual } from "./loop.js";

const v = (high: number, medium: number, low = 0) => ({ review: "r", high, medium, low });

test("parseManual: 앞의 !manual만 뗀다", () => {
  assert.deepEqual(parseManual("!manual @my-app 고쳐줘"), { manual: true, text: "@my-app 고쳐줘" });
  assert.deepEqual(parseManual("!manual"), { manual: true, text: "" });
  assert.deepEqual(parseManual("!manualX 하기"), { manual: false, text: "!manualX 하기" });
  assert.deepEqual(parseManual("고쳐줘"), { manual: false, text: "고쳐줘" });
});

test("decideRound: HIGH·MEDIUM이 없으면 통과, 남았으면 바퀴 수에 따라 수정/초과", () => {
  assert.equal(decideRound(v(0, 0, 5), 1, 3), "pass");
  assert.equal(decideRound(v(1, 0), 1, 3), "fix");
  assert.equal(decideRound(v(0, 2), 3, 3), "exhausted");
  assert.equal(decideRound(v(0, 0), 3, 3), "pass");
  assert.equal(decideRound(v(1, 0), 1, 1), "exhausted");
});

test("loopSummary: 종료 종류별 문구", () => {
  assert.equal(loopSummary({ kind: "pass", rounds: 2, verdict: v(0, 0) }), "✅ 리뷰 통과 (2바퀴)");
  assert.equal(loopSummary({ kind: "exhausted", rounds: 3, verdict: v(1, 0) }), "⚠️ 3바퀴 후에도 HIGH 1 · MEDIUM 0 남음");
  assert.equal(
    loopSummary({ kind: "unchanged", rounds: 1, verdict: v(0, 2) }),
    "⚠️ 수정할 수 없는 지적이 남아 멈췄어요 (HIGH 0 · MEDIUM 2)",
  );
});
