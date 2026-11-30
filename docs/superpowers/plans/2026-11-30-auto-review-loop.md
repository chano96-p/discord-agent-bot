# 자동 리뷰 루프 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** worktree 작업이 끝날 때마다 리뷰 → HIGH/MEDIUM 수정 → 재리뷰를 최대 N바퀴 자동으로 돌리고, 끝나면 PR 버튼을 띄운다.

**Architecture:** 리뷰 세션은 SDK `outputFormat`(json_schema)으로 `{ review, high, medium, low }`를 돌려준다. 루프 판단·`!manual` 파싱·요약 문구는 순수 함수로 `src/loop.ts`에 두고 `node:test`로 검증한다. `index.ts`의 `runJob`/`runReview`를 "한 번 실행" 함수로 나누고, 그 위에 루프 오케스트레이션을 얹는다.

**Tech Stack:** TypeScript(NodeNext), `@anthropic-ai/claude-agent-sdk`, discord.js 14, `tsx`, `node:test`

**Spec:** `docs/superpowers/specs/2026-11-30-auto-review-loop-design.md`

## Global Constraints

- 최대 바퀴 수 기본 3, `projects.json`의 `reviewRounds`로 레포마다 변경
- 루프에서 고치는 건 HIGH·MEDIUM만. LOW는 고치지 않는다
- 리뷰는 매번 새 세션(`REVIEW_TOOLS`, MCP 없음), 수정은 작업 세션 resume
- push는 지금처럼 승인 버튼. 루프가 push·PR을 만들지 않는다
- job 폴더 작업(태그 없음)은 루프 대상이 아니다
- 추적 파일(README·커밋 메시지·예시)에 회사 레포 이름 금지, 예시는 `@my-app`
- 검증: `pnpm typecheck`, `pnpm test` 통과
- 커밋은 사용자가 직접 한다. 각 태스크 끝에서 멈추고 커밋을 요청한다

## Review Focus

1. 루프 도중 `!stop` → 현재 단계만이 아니라 루프 전체가 멈추고, 이후 단계(리뷰/수정)가 시작되지 않는다 → Task 3 Step 4
2. 리뷰가 구조화 출력을 못 줌(`error_max_structured_output_retries` 등) → 루프를 멈추고 오류를 알리며, 통과로 오판하지 않는다 → Task 1 Step 1 (`parseVerdict`가 `undefined` 반환)
3. 이어 보낸 요청이 아무것도 바꾸지 않았는데 직전 리뷰 이후 변경도 없음 → 리뷰 없이 직전 결과 기준으로 끝난다 → Task 3 Step 4
4. 루프 중간에 스레드 삭제 → 실행 중인 단계는 abort(`result.ok === false`)로, 단계 사이면 `stopRequested`로 루프가 다음 단계로 넘어가지 않고(삭제된 스레드에 메시지를 보내지 않음) `deletedWhileBusy` 정리가 돈다 → Task 3 Step 4
5. 예전 세션(`lastReview`에 개수 없음)에서 이어 보낸 요청 → 재리뷰가 정상 동작 → Task 3 (`lastReview` 개수 필드는 optional)

---

### Task 1: 구조화된 리뷰 결과

**Files:**
- Modify: `src/runner.ts` (opts에 `outputSchema`, `RunResult`에 `structured`)
- Modify: `src/review.ts` (스키마·타입·`parseVerdict`)
- Modify: `package.json` (`"test": "tsx --test 'src/**/*.test.ts'"` — 셸이 `**`를 먼저 확장하지 않게 따옴표)
- Test: `src/review.test.ts`

**Interfaces:**
- Produces:
  - `runClaude(opts & { outputSchema?: Record<string, unknown> })` → `RunResult & { structured?: unknown }`. `outputSchema`가 있으면 `options.outputFormat = { type: "json_schema", schema }`, 결과 메시지의 `structured_output`을 `structured`에 담는다. `text`는 지금처럼 `m.result`.
  - `export type ReviewVerdict = { review: string; high: number; medium: number; low: number }`
  - `export const REVIEW_SCHEMA` — 네 필드 모두 required, 개수는 `integer`, `minimum: 0`
  - `export function parseVerdict(v: unknown): ReviewVerdict | undefined` — 필드 누락·타입 불일치·음수·정수 아님이면 `undefined`
  - `REVIEW_HINT`에 "review 필드에 지금과 같은 Markdown 본문, high/medium/low에 아직 남아 있는 지적 개수(재리뷰면 미해결·부분 해결 이전 지적 + 새 지적, 해결된 지적은 제외)" 한 문장 추가
  - `buildReReviewPrompt`의 답변 형식 줄에도 같은 개수 규칙을 명시

- [ ] **Step 1: 실패하는 테스트 작성** (`src/review.test.ts`)
  - `parseVerdict({ review: "ok", high: 1, medium: 0, low: 2 })` → 같은 객체
  - `parseVerdict(undefined)`, `parseVerdict({ review: "x", high: 1 })`, `parseVerdict({ review: "x", high: -1, medium: 0, low: 0 })`, `parseVerdict({ review: 3, high: 0, medium: 0, low: 0 })`, `parseVerdict({ review: "x", high: 1.5, medium: 0, low: 0 })` → 모두 `undefined`
- [ ] **Step 2:** `pnpm test` → `parseVerdict` 없음으로 FAIL
- [ ] **Step 3:** `review.ts`·`runner.ts`·`package.json` 구현
- [ ] **Step 4:** `pnpm test`·`pnpm typecheck` → PASS
- [ ] **Step 5: SDK 실측** — 스크래치패드 하네스로 실제 worktree에 리뷰 1회 실행(`tools: REVIEW_TOOLS` + `outputSchema`). 확인: 도구를 쓰면서도 `structured_output`이 오고 `parseVerdict`를 통과, `review` 본문이 지금 리뷰와 같은 형식. 실패하면 멈추고 보고(설계의 B안 검토 필요)
- [ ] **Step 6:** 수동 `!review` 경로(`runReview`)를 `outputSchema: REVIEW_SCHEMA`로 바꾸고 화면에는 `verdict.review`를 보낸다. `lastReview.text`·`pendingReview`에도 `verdict.review`를 저장. `!result.ok`(SDK 실패·중단, 구조화 출력 재시도 초과 포함)면 지금처럼 `result.text`만 보낸다. `ok`인데 `parseVerdict(result.structured)`가 `undefined`면 "리뷰 결과를 읽지 못했어요" + `result.text`를 보낸다. 두 경우 모두 저장하지 않는다
- [ ] **Step 7:** `pnpm typecheck` → PASS. 사용자에게 커밋 요청

### Task 2: 루프 판단 순수 함수

**Files:**
- Create: `src/loop.ts`
- Test: `src/loop.test.ts`

**Interfaces:**
- Consumes: `ReviewVerdict` (Task 1)
- Produces:
  - `export function parseManual(text: string): { manual: boolean; text: string }` — 앞의 `!manual`(대소문자 구분, 뒤 공백 1개 이상 또는 끝)만 떼고 나머지를 trim
  - `export function decideRound(v: ReviewVerdict, round: number, maxRounds: number): "pass" | "fix" | "exhausted"` — `high + medium === 0` → `"pass"`, 아니면 `round >= maxRounds` → `"exhausted"`, 아니면 `"fix"`. `round`는 1부터
  - `export type LoopEnd = { kind: "pass" | "exhausted" | "unchanged"; rounds: number; verdict: ReviewVerdict }`
  - `export function loopSummary(end: LoopEnd): string` — 문구 고정:
    - pass: `✅ 리뷰 통과 (${rounds}바퀴)`
    - exhausted: `⚠️ ${rounds}바퀴 후에도 HIGH ${high} · MEDIUM ${medium} 남음`
    - unchanged: `⚠️ 수정할 수 없는 지적이 남아 멈췄어요 (HIGH ${high} · MEDIUM ${medium})`
  - `export const LOOP_FIX_PROMPT = "위 리뷰의 HIGH·MEDIUM 지적을 고쳐줘. LOW는 고치지 마. 동의하지 않는 지적은 고치지 말고 이유를 알려줘."`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `parseManual("!manual @my-app 고쳐줘")` → `{ manual: true, text: "@my-app 고쳐줘" }`; `parseManual("!manual")` → `{ manual: true, text: "" }`; `parseManual("!manualX 하기")` → `{ manual: false, text: "!manualX 하기" }`; `parseManual("고쳐줘")` → `{ manual: false, text: "고쳐줘" }`
  - `decideRound({..., high:0, medium:0, low:5}, 1, 3)` → `"pass"`; `(high:1, 1, 3)` → `"fix"`; `(medium:2, 3, 3)` → `"exhausted"`; `(high:0, medium:0, 3, 3)` → `"pass"`; `(high:1, 1, 1)` → `"exhausted"`
  - `loopSummary` 세 종류가 위 문구와 정확히 일치
- [ ] **Step 2:** `pnpm test` → FAIL
- [ ] **Step 3:** `src/loop.ts` 구현
- [ ] **Step 4:** `pnpm test`·`pnpm typecheck` → PASS. 사용자에게 커밋 요청

### Task 3: 루프 오케스트레이션

**Files:**
- Modify: `src/config.ts` (`Project.reviewRounds?: number`. 1 이상 정수일 때만 쓰고 아니면 기본값 3 — 판정은 `index.ts`의 `maxRounds` 계산에서)
- Modify: `src/sessions.ts` (`lastReview`에 `high?`, `medium?`, `low?` — 옵션, 예전 세션 호환)
- Modify: `src/index.ts`
- Modify: `README.md` (`reviewRounds`는 `projects.example.json`에 넣지 않고 README에만 설명)

**Interfaces:**
- Consumes: `parseVerdict`, `REVIEW_SCHEMA`, `ReviewVerdict` (Task 1), `parseManual`, `decideRound`, `loopSummary`, `LOOP_FIX_PROMPT` (Task 2)
- `index.ts` 내부 구조 (이름 고정):
  - `workOnce(thread, prompt, tag?, inLoop = false): Promise<{ ok: boolean; changed: boolean }>` — 지금 `runJob`의 본문에서 버튼 메시지만 뺀 것. `changed`는 worktree이고 `diffStat`이 비어 있지 않음(지금 버튼을 띄우는 조건과 같음). 변경 파일 메시지는 버튼 없이 계속 보낸다. `inLoop`이면 "📎 직전 `!review` 결과를 함께 전달했어요."를 보내지 않는다(매 바퀴 반복되므로)
  - `reviewOnce(thread, full): Promise<{ verdict: ReviewVerdict } | { skipped: "no-change" | "no-diff" } | undefined>` — 지금 `runReview`에서 버튼 메시지만 뺀 것. `undefined`는 실패·중단·파싱 실패(메시지는 안에서 보냄). 성공 시 `lastReview`(개수 포함)·`pendingReview` 저장
  - `runReview(thread, full)` — 수동 `!review`: `reviewOnce` 뒤 지금처럼 `fix`/`pr` 버튼
  - `runJob(thread, prompt, tag?, manual = false)` — `workOnce` 후: `!ok`이거나 `!changed`(`diffStat`이 빔)면 끝. `manual`이면 지금처럼 `review`/`pr` 버튼. 아니면 `reviewLoop(thread)`
  - `reviewLoop(thread)` 알고리즘:
    ```
    n = config.projects[ws.tag]?.reviewRounds
    maxRounds = Number.isInteger(n) && n >= 1 ? n : 3
    for round = 1..:
      if stopRequested.has(id) → return            // 단계 시작 전마다 확인 (수정 단계 앞에도 같은 확인)
      r = await reviewOnce(thread, false)
      if r undefined → return                      // !stop·삭제·실패: 버튼 없이 끝
      if r.skipped → return  // 안내 문구는 reviewOnce가 보냄. "no-change"면 lastReview의 high+medium>0(개수 없는 예전 기록 포함)일 때 pendingReview = lastReview.text로 복원 후 fix+pr, 아니면 pr 버튼만
      d = decideRound(r.verdict, round, maxRounds)
      if d !== "fix" → finish({kind: d, rounds: round, verdict}) → return
      thread.send(`🔁 ${round}/${maxRounds}바퀴: HIGH ${h} · MEDIUM ${m} → 수정 중`)
      before = snapshotTree(ws.cwd)
      if stopRequested.has(id) → return
      w = await workOnce(thread, LOOP_FIX_PROMPT, undefined, true)   // pendingReview가 붙어 넘어간다
      if !w.ok → return
      if snapshotTree(ws.cwd) === before → finish({kind:"unchanged", rounds: round, verdict}) → return
    ```
  - `finish(end)`: `loopSummary(end)` + 버튼. 남은 HIGH+MEDIUM > 0이면 `nextButtons(["fix","pr"])`, 아니면 `nextButtons(["pr"])`. 남은 게 있으면 `pendingReview`를 마지막 `verdict.review`로 다시 저장(수정 단계에서 비워졌을 수 있음), 없으면 비운다
- 진입점: `onNewRequest`는 `parseManual` 후 `parseTag`, `onThreadMessage`는 `!stop`/`!pr`/`!review` 판정 뒤 일반 요청에서 `parseManual`. `manual`이고 남은 텍스트가 비면 무시. `fix` 버튼(`FIX_PROMPT`)은 일반 요청처럼 루프를 탄다
- 루프 전체가 한 번의 `enqueue` 안에서 돈다(그동안 들어온 요청은 지금처럼 "진행 중" 안내로 거절)
- `!stop`이나 스레드 삭제가 단계 사이(`running`에 컨트롤러가 없는 순간)에 와도 루프가 멈춰야 한다: `stopRequested = new Set<string>()`. `!stop` 시 `inFlight`에 있으면 추가하고 🛑 반응, `onThreadDelete`도 `inFlight`면 추가. `reviewLoop`는 각 단계 시작 전에 확인해 있으면 종료한다. `!stop`이면 "🛑 자동 리뷰 루프를 멈췄어요"를 보내고, 삭제면(`deletedWhileBusy`에 있음) 보내지 않는다. `enqueue`의 finally에서 지운다
- 대기열에서 기다리는 중에 `!stop`이 오면 첫 `workOnce`는 그대로 실행되고 루프 진입 전에 멈춘다(의도된 동작: 지금도 대기 중인 작업은 `!stop`으로 취소되지 않음)
- 루프 하나가 큐 슬롯을 최대 (2×maxRounds+1)×`JOB_TIMEOUT_SEC`(기본 약 105분) 차지할 수 있다. 바퀴 수 제한으로 충분하다고 보고 별도 처리는 하지 않는다

- [ ] **Step 1:** `config.ts`·`sessions.ts` 필드 추가, `pnpm typecheck` PASS
- [ ] **Step 2:** `workOnce`/`reviewOnce` 분리 후 기존 동작(버튼 포함)이 그대로인지 `pnpm typecheck`
- [ ] **Step 3:** `reviewLoop`·`finish`·`!manual` 진입점 구현, `pnpm typecheck`·`pnpm test` PASS
- [ ] **Step 4: 코드 읽기 점검** (디스코드 없이 실행 불가) — Review Focus 1·3·4·5를 위 알고리즘 줄 단위로 대조해 보고
- [ ] **Step 5:** README 갱신 — 사용 표의 예시 태그 `@side`를 `@my-app`으로, 사용 표에 `!manual …` 행, "다음 행동 버튼" 표에 루프 종료 시 버튼, `!review` 절 옆에 "자동 리뷰 루프" 절(켜짐 조건, 멈춤 조건, `reviewRounds`(1 이상 정수, 아니면 3), 비용 참고), 작업 계획 2차 자동 루프 항목은 디스코드 확인 후 체크하므로 그대로 둔다
- [ ] **Step 6:** `pnpm typecheck`·`pnpm test` PASS, `pnpm bot:restart` 후 사용자에게 디스코드 확인 항목 전달:
  1. `@태그` 요청 → 루프가 돌고 요약 + PR 버튼
  2. 일부러 버그를 남기는 요청 → 수정 바퀴가 돈다
  3. `!manual @태그 …` → 루프 없이 리뷰/PR 버튼
  4. 루프 도중 `!stop` → 다음 단계가 시작되지 않는다
- [ ] **Step 7:** 사용자에게 커밋 요청
