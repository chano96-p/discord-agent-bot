import assert from "node:assert/strict";
import { test } from "node:test";
import { buildE2EPrompt, parseE2E, playwrightServer } from "./e2e.js";

test("parseE2E: 올바른 결과만 통과", () => {
  assert.deepEqual(parseE2E({ report: "ok", passed: true }), { report: "ok", passed: true });
  for (const bad of [undefined, { report: "", passed: true }, { report: "x" }, { report: "x", passed: "yes" }]) {
    assert.equal(parseE2E(bad), undefined, JSON.stringify(bad));
  }
});

test("buildE2EPrompt: url·변경·서버 로그가 들어가고, 확인 내용 유무에 따라 지시가 달라진다", () => {
  const base = { url: "http://localhost:3000", stat: "src/a.ts | 2 +-", diff: "+x", serverLog: "ready on 3000" };
  const auto = buildE2EPrompt(base);
  for (const s of ["http://localhost:3000", "src/a.ts | 2 +-", "ready on 3000"]) assert.ok(auto.includes(s), s);
  assert.match(auto, /시나리오를 정해/);

  const focused = buildE2EPrompt({ ...base, focus: "로그인 버튼이 보이는지" });
  assert.ok(focused.includes("로그인 버튼이 보이는지"));
  assert.doesNotMatch(focused, /시나리오를 정해/);

  const long = buildE2EPrompt({ ...base, diff: "y".repeat(40_000) });
  assert.match(long, /잘림/);
  assert.ok(!long.includes("y".repeat(30_001)));

  assert.doesNotMatch(auto, /새 파일/);
  const withNew = buildE2EPrompt({ ...base, untracked: "src/pages/new.tsx" });
  assert.match(withNew, /\[새 파일[^\]]*\]\nsrc\/pages\/new\.tsx/);

  const noisy = buildE2EPrompt({ ...base, serverLog: "a".repeat(10_000) + "LAST" });
  assert.ok(noisy.includes("LAST"));
  assert.ok(!noisy.includes("a".repeat(5_000)));
});

test("playwrightServer: 파일 접근을 임시 디렉터리로 묶고 url origin만 허용한다", () => {
  const { args = [] } = playwrightServer({ outputDir: "/tmp/x", url: "http://localhost:3000/app" });
  for (const flag of ["--ignore-roots", "--isolated", "--headless"]) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--output-dir") + 1], "/tmp/x");
  assert.equal(args[args.indexOf("--allowed-origins") + 1], "http://localhost:3000");
  assert.ok(!args.includes("--allow-unrestricted-file-access"));
});
