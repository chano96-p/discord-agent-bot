# agent-bot (1단계: 봇 하나)

디스코드 메시지로 내 맥북의 Claude Code에 작업을 맡기는 봇.

```
src/
├── index.ts        봇 프로세스: 화이트리스트, 스레드 생성, !stop
├── queue.ts        작업 큐: 동시 실행 제한
├── workspace.ts    작업 공간: job 폴더 / 레포 worktree
├── runner.ts       Claude 실행기: Agent SDK, 진행 상황 표시, 타임아웃
├── permissions.ts  권한 승인: 디스코드 버튼
├── sessions.ts     세션 저장소: 스레드 → 작업 공간 + session_id
├── jobs.ts         실행 기록(jobs.jsonl): 형식과 쓰기, 결과 판정
├── jobLog.ts       실행 기록 파일 위치(AGENT_ROOT/jobs.jsonl)
├── reply.ts        결과 회신: 긴 응답·생성 파일 첨부
├── pr.ts           !pr: 커밋 → push 승인 → draft PR, 스레드 보관 시 정리
├── review.ts       !review: 리뷰 프롬프트·지침·결과 스키마, 리뷰 결과를 다음 요청에 넘기기
├── loop.ts         자동 리뷰 루프: 바퀴별 판단, !manual, 종료 요약
├── result.ts       Claude 실행 결과 판정 (성공/실패)
├── devserver.ts    !e2e용 dev 서버: 프로세스 그룹 기동·종료, 포트 잠금, 남은 서버 정리
├── e2e.ts          !e2e: 프롬프트·지침·결과 스키마, Playwright MCP 구성
├── actions.ts      다음 행동 버튼: 작업·리뷰 뒤 리뷰 / 고치기 / E2E / PR
├── git.ts          git·gh 명령 래퍼
└── config.ts       .env, projects.json 로드
```

## 준비

1. Discord Developer Portal에서 봇 생성 → 토큰 발급, **Message Content Intent** 켜기
2. OAuth2 URL Generator: scope `bot`, 권한은 채널 보기, 메시지 보내기, 공개 스레드 만들기, 스레드에서 메시지 보내기, 파일 첨부, 메시지 기록 보기, 반응 추가
3. 개발자 모드로 내 사용자 ID, 봇 전용 채널 ID 복사
4. 이 맥북에서 `claude`가 로그인된 상태인지 확인

## 실행

```bash
pnpm install
cp .env.example .env    # 값 채우기
cp projects.example.json projects.json   # 태그로 쓸 레포 등록 (선택)
pnpm dev
```

## 사용

| 보내는 곳 | 메시지 | 동작 |
|---|---|---|
| 채널 | `이 CSV 정리해서 차트로 만들어줘` | 새 스레드 + job 폴더에서 작업 |
| 채널 | `@my-app 로그인 폼에 유효성 검사 추가해줘` | 새 스레드 + my-app 레포 worktree에서 작업 → 자동 리뷰 루프 (태그에 하이픈·한글 사용 가능) |
| 채널·스레드 | `!manual @my-app …`, `!manual …` | 자동 리뷰 루프 없이 작업만 하고 리뷰/PR 버튼을 띄움 |
| 채널 | `@없는태그 …` | 실행하지 않고 등록된 태그 목록을 안내 |
| 스레드 | `에러 메시지도 한국어로 바꿔줘` | 같은 작업 공간·세션으로 이어서 작업 |
| 스레드 | `!stop` | 실행 중인 작업 중단. 대기 중이면 시작하지 않고, 자동 리뷰 루프면 루프 전체 중단 |
| 스레드 (worktree) | `!review` | 브랜치 변경(커밋 안 한 것 포함)을 별도 세션이 읽기 전용으로 리뷰. 두 번째부터는 바뀐 부분만 재리뷰 |
| 스레드 (worktree) | `!review all` | 이전 리뷰와 상관없이 브랜치 전체를 처음부터 리뷰 |
| 스레드 (worktree) | `!e2e`, `!e2e <확인할 내용>` | worktree에서 dev 서버를 띄우고 별도 세션이 브라우저로 변경을 확인. 결과·스크린샷 회신 |
| 스레드 (worktree) | `!pr` | 변경 커밋 → push 승인 버튼 → draft PR 생성. PR이 있으면 push로 갱신 |

권한은 `auto` 모드로 동작합니다. 분류기가 도구 호출마다 허용/거부를 판단하고, 판단이 안 서는 경우에만 스레드에 승인 버튼이 뜹니다.

### 다음 행동 버튼

명령을 입력하지 않고 버튼으로 다음 단계를 이어갈 수 있습니다. `🔍 리뷰`, `🧪 E2E`, `🚀 PR`은 `!review`, `!e2e`, `!pr`을 입력한 것과 똑같이 동작합니다.

| 언제 | 버튼 |
|---|---|
| 자동 리뷰 루프가 끝났을 때 | HIGH·MEDIUM이 남았으면 `🛠️ 지적 사항 고치기`, `🚀 PR` / 없으면 `🚀 PR` |
| `!manual` 작업이 끝나고 변경된 파일이 있을 때 | `🔍 리뷰`(`!review`), `🚀 PR`(`!pr`) |
| `!review`가 끝났을 때 | `🛠️ 지적 사항 고치기`, `🚀 PR` |
| `!e2e`가 끝났을 때 | 문제가 있으면 `🛠️ 지적 사항 고치기`, `🚀 PR` / 통과면 `🚀 PR` |

- 프로젝트에 `e2e` 설정이 있으면 자동 리뷰 루프·`!review` 뒤 버튼에 `🧪 E2E`가 `🚀 PR` 앞에 붙습니다.
- `지적 사항 고치기`는 직전 리뷰·E2E 결과를 붙여 작업 세션에 수정을 요청합니다. 리뷰와 E2E를 모두 했으면 가장 최근 결과만 넘깁니다. 동의하지 않는 지적은 고치지 말고 이유를 남기게 합니다.
- 버튼은 눌러서 실행되면 사라집니다. 이전 작업이 진행 중일 때 누르면 안내만 뜨고 버튼은 남습니다.
- 봇을 재시작해도 남은 버튼은 동작합니다.

### 자동 리뷰 루프

- worktree 작업(채널의 첫 요청, 스레드에서 이어 보낸 요청, `지적 사항 고치기` 모두)이 끝나고 커밋 안 된 변경이 있으면 자동으로 돕니다.
- 한 바퀴: 리뷰 → HIGH·MEDIUM이 없으면 통과 → 있으면 작업 세션이 HIGH·MEDIUM만 수정 → 다시 리뷰. LOW는 고치지 않고 마지막 리뷰에 남습니다.
- 루프가 끝나면 통과했더라도 마지막 리뷰 결과를 다음 작업 요청에 붙여 넘깁니다. 그래서 스레드에 `LOW도 고쳐줘`처럼 보내면 됩니다(작업 세션은 스레드 메시지를 읽지 못합니다). 붙여 넘긴 요청이 성공하면 비웁니다.
- 리뷰는 `!review`와 같습니다(새 세션, 읽기 전용, 두 번째부터 바뀐 부분만 재리뷰).
- 멈추는 경우: HIGH·MEDIUM 0개 / 최대 바퀴 수 도달 / 수정 세션이 아무것도 바꾸지 않음(지적에 동의하지 않은 경우) / `!stop` / 작업 실패.
- 최대 바퀴 수는 기본 3이고, `projects.json`의 프로젝트에 `"reviewRounds": <1 이상 정수>`로 바꿀 수 있습니다.
- 스레드에서 이어 보낸 요청이 코드를 바꾸지 않았으면(질문 등) 루프를 돌지 않습니다.
- 끝나면 요약(`✅ 리뷰 통과 (2바퀴)` 등)과 버튼을 띄웁니다. 리뷰 결과를 읽지 못하는 등 도중에 실패해도 `🚀 PR` 버튼은 남깁니다. push는 지금처럼 `🚀 PR` 뒤 승인 버튼으로 합니다.
- 비용 참고: 첫 리뷰는 변경 크기에 따라 달라지고(수 달러까지), 재리뷰는 보통 $0.1 안팎입니다. 작은 수정에 루프가 필요 없으면 `!manual`을 붙입니다.

### `!review`

- 작업 세션을 이어받지 않는 새 세션이 리뷰합니다. 작업 대화에 끌려가지 않게 하려는 것입니다.
- 리뷰 범위는 base에서 갈라진 뒤의 모든 변경입니다. 커밋한 것, 커밋하지 않은 것, 새 파일을 모두 포함합니다.
- 리뷰어는 `Read`·`Grep`·`Glob`만 쓸 수 있습니다. MCP 도구도 붙지 않습니다.
- 두 번째 `!review`부터는 직전 리뷰 이후 바뀐 부분과 이전 지적만 넘겨, 이전 지적의 해결 여부와 새 문제만 봅니다. 처음부터 다시 리뷰하지 않아 비용이 적게 듭니다. 전체를 다시 보려면 `!review all`을 씁니다.
- 리뷰가 끝난 뒤 스레드에 보내는 다음 요청(예: `HIGH만 고쳐줘`)에는 리뷰 결과가 함께 붙어 작업 세션으로 넘어갑니다. 한 번 넘어가면 비워집니다.

### `!e2e`

`projects.json`의 프로젝트에 `e2e`를 넣어야 씁니다.

```json
"my-app": {
  "repo": "~/code/my-app",
  "base": "main",
  "e2e": { "start": "pnpm dev --port 3000", "url": "http://localhost:3000", "readyTimeoutSec": 60 }
}
```

- `start`: worktree에서 실행할 dev 서버 명령. `url`: 서버가 응답하는지 확인하고 브라우저가 여는 주소. `readyTimeoutSec`: 응답을 기다리는 시간(기본 60초).
- 동작: dev 서버 기동 → `url`이 응답하면 새 세션이 Playwright로 화면을 확인 → 보고서와 스크린샷 회신 → 서버를 내림.
- `!e2e`만 보내면 변경 diff를 보고 확인할 시나리오를 스스로 정하고, `!e2e 로그인 버튼이 보이는지`처럼 보내면 그 내용을 확인합니다.
- 문제가 있으면 `🛠️ 지적 사항 고치기`로 E2E 결과를 붙여 작업 세션에 수정을 요청합니다. 다음 요청에 직접 써도 결과가 붙습니다.
- 하지 않는 것: 자동 리뷰 루프에 포함되지 않습니다. 테스트 코드를 남기지 않고, 로그인이 필요한 화면은 확인하지 못하며, 백엔드·DB를 함께 띄우지 않습니다. 필요한 준비는 `start` 명령에 넣습니다.
- 고친 뒤에는 일반 작업처럼 자동 리뷰 루프가 돕니다.
- 보안 제약:
  - E2E 세션에는 Playwright 브라우저 도구만 붙습니다. 파일 읽기·쓰기·Bash 도구는 없고, 빈 임시 디렉터리에서 열려 파일에 접근할 수 없습니다.
  - 페이지 안 JS 실행(`browser_evaluate`), 임의 코드 실행(`browser_run_code_unsafe`), 파일 업로드(`browser_file_upload`)는 막습니다.
  - 브라우저는 `url`의 origin만 열 수 있습니다. 리다이렉트까지 막는 보안 경계는 아니고, 엉뚱한 사이트로 가는 것을 막는 정도입니다. `localhost`가 다른 주소로 리다이렉트되면 막히므로, `url`에는 최종 주소를 씁니다.
- 포트 사용 중: `url`이 이미 응답하면 다른 코드가 떠 있을 수 있으므로 시험하지 않고 "포트 사용 중"을 알립니다. 그 서버를 내리고 다시 보내주세요.
- 같은 origin을 쓰는 `!e2e`는 레포가 달라도 하나씩 돌고, 뒤에 온 것은 "⏸️ 같은 포트의 E2E가 끝나길 기다려요."를 띄우고 기다립니다.
- `!stop`이나 스레드 삭제는 기다리는 중·서버 기동 중·확인 중 어디서든 멈추고 서버를 내립니다. 봇이 강제 종료돼 남은 서버는 다음 기동 때 내립니다.

### `!pr`과 작업 공간 정리

- 커밋 메시지와 PR 제목·본문은 스레드의 작업 세션을 분기해 Claude가 작성합니다. PR은 프로젝트의 `base` 브랜치로 향합니다.
- push 전에는 항상 승인 버튼이 뜹니다. 거부하면 커밋만 로컬에 남고, 다시 `!pr`로 올릴 수 있습니다.
- 스레드가 보관되거나(직접 닫기·자동 보관) 삭제되면 worktree 폴더와 로컬 브랜치, 세션 기록을 지웁니다. 원격 브랜치와 PR은 남습니다.
- 커밋·push되지 않은 변경이 남아 있으면 지우지 않습니다.
  - 보관: 스레드에 한 번 경고합니다(메시지를 보내면 스레드가 다시 열립니다).
  - 삭제: 부모 채널에 폴더 경로와 직접 정리하는 명령을 알립니다. 이어갈 스레드가 없으므로 세션 기록은 지웁니다.
- 작업 중에 스레드를 삭제하면 작업을 중단하고, 끝난 뒤 위 규칙대로 정리합니다.
- 봇이 꺼져 있는 동안 보관·삭제된 스레드는 정리되지 않습니다.
- push와 PR 생성은 기본적으로 이 맥북의 git 인증과 활성 `gh` 계정을 씁니다. 레포마다 다른 계정을 쓰려면 `projects.json`에 `"ghUser": "<계정>"`을 넣습니다. 그 계정은 `gh auth login`으로 등록되어 있어야 하고, 활성 계정은 바뀌지 않습니다.

## 실행 기록 (`jobs.jsonl`)

봇은 Claude를 실행할 때마다 결과를 `AGENT_ROOT/jobs.jsonl`(기본 `~/.agent/jobs.jsonl`)에 남깁니다. [tokentrail](https://github.com/chano96-p/tokentrail)이 이 파일을 읽어 "job이 왜 멈췄나"를 보여 주며, **이 절이 형식의 기준**입니다. 형식을 바꾸면 `v`를 올리고 tokentrail 파서도 함께 고칩니다.

한 줄이 JSON 객체 하나이고, 줄은 네 종류입니다.

| `event` | 쓰는 때 | 필드 |
|---|---|---|
| `boot` | 봇 프로세스가 뜰 때 | `v`, `at` |
| `start` | 실행이 대기열에서 나와 시작될 때 | `v`, `runId`, `threadId`, `threadName`, `kind`, `queuedAt`(대기열에 들어간 시각. 요청 하나에서 처음 시작하는 실행에만 있음. `pr`은 대기 중 취소된 경우에만 있음), `at` |
| `session` | 실행 중 세션 id를 처음 알게 되거나 바뀔 때(resume이면 시작 직후, 새 세션이면 SDK init, `pr`은 분기한 세션 id로 한 번 더) | `v`, `runId`, `sessionId`, `at` |
| `end` | 결과가 정해질 때 | `v`, `runId`, `at`, `outcome`, `jobId`, `workspace`(`job`·`worktree`), `tag`(worktree만), `cwd`, `sessionId`, `sdkSubtype`, `costUsd` |

- `v`는 형식 버전(지금 1), 시각은 ISO 8601(UTC)입니다.
- **필수 필드:** 모든 줄의 `v`·`event`·`at`, `start` 줄의 `runId`·`threadId`·`kind`, `session` 줄의 `runId`·`sessionId`, `end` 줄의 `runId`·`outcome`.
- `session` 줄은 봇이 끝 줄을 남기지 못하고 죽어도(`kill -9` 등) 그 실행의 세션을 찾을 수 있게 하려고 씁니다. 같은 실행에 여러 번 올 수 있고 마지막 값이 맞습니다. `end`에도 같은 값이 다시 들어갑니다. 그 밖의 값은 모르면 키 자체가 없습니다. 예외로 `sdkSubtype`·`costUsd`는 키가 항상 있고, 값이 없으면 `null`입니다.
- `threadName`은 스레드 이름이고, 봇이 만든 스레드는 첫 요청 프롬프트의 앞 80자입니다. 외부에 보일 화면에서는 가려야 할 수 있습니다.
- `end`의 작업 공간·세션 값은 실행 도중 알게 된 것까지 채웁니다(`shutdown` 끝 줄 포함).
- 결과 형식(JSON 스키마)을 읽지 못한 실행도 SDK result가 성공이면 `ok`입니다. `outcome`은 SDK 결과 기준입니다.
- `kind`: `work`(작업, 자동 리뷰 루프의 수정 단계 포함) · `review`(`!review`, 루프의 리뷰 단계) · `e2e` · `pr`(`!pr`의 커밋 메시지 작성)
- 시작하지 못하고 끝난 실행(대기 중 취소 등)은 `start`와 `end`를 연달아 씁니다. 같은 `runId`의 `end`는 한 번만 씁니다.
- **오류 메시지 원문은 쓰지 않습니다.** 회사 코드나 대화 내용이 섞일 수 있어 `outcome`과 SDK의 `sdkSubtype`만 남깁니다.
- 기록 쓰기에 실패해도 job은 그대로 진행하고 콘솔에 오류만 남깁니다.

| `outcome` | 뜻 |
|---|---|
| `ok` | 정상 종료 |
| `api_error` | API 오류로 끝난 턴(인증 만료 등. SDK result가 success이지만 `is_error`) |
| `sdk_error` | SDK result가 success가 아님(`sdkSubtype`에 `error_max_turns` 등) |
| `timeout` | `JOB_TIMEOUT_SEC` 초과 |
| `stopped` | `!stop` |
| `thread_deleted` | 실행 중 스레드 삭제 |
| `cancelled` | Claude 실행 전에 `!stop`·삭제로 멈춤(대기열, 작업 공간 준비 중, 루프 단계 사이, E2E dev 서버 기동 중) |
| `prep_failed` | 작업 공간 준비나 E2E dev 서버 기동 실패 |
| `exception` | 그 밖의 예외 |
| `shutdown` | 실행 중 봇이 SIGINT/SIGTERM으로 종료됨(launchd 재시작 포함). 종료 중에 대기열에서 시작된 실행도 바로 이 값으로 끝남 |

`end`가 없는 실행은 읽는 쪽이 판정합니다. 마지막 `boot`보다 먼저 시작했으면 봇이 비정상 종료된 것이고(`interrupted`), 그 뒤에 시작했으면 아직 실행 중입니다.

## 상시 구동 (launchd)

로그인하면 자동으로 시작되고, 프로세스가 죽으면 다시 띄웁니다. 실행 중에는 `caffeinate -i`로 유휴 잠자기를 막습니다(뚜껑 닫힘 잠자기는 못 막음).

### 설치 (최초 1회)

프로젝트 루트에서 템플릿의 경로를 이 맥북 값으로 치환해 `~/Library/LaunchAgents/`에 둡니다.

```bash
sed -e "s|__PNPM__|$(which pnpm)|" \
    -e "s|__PROJECT_DIR__|$(pwd)|" \
    -e "s|__NODE_BIN_DIR__|$(dirname "$(which node)")|" \
    -e "s|__PNPM_BIN_DIR__|$(dirname "$(which pnpm)")|" \
    -e "s|__CLAUDE_BIN_DIR__|$(dirname "$(which claude)")|" \
    -e "s|__HOME__|$HOME|g" \
    launchd/com.agent-bot.plist.example > ~/Library/LaunchAgents/com.agent-bot.plist
plutil -lint ~/Library/LaunchAgents/com.agent-bot.plist
pnpm bot:start
```

- 토큰은 plist에 넣지 말고 지금처럼 `.env`에 둡니다.
- nvm 등으로 node 버전을 바꾸면 PATH의 node 경로가 달라지므로, `pnpm bot:stop` 후 위 설치를 다시 실행합니다.

### 스크립트

| 명령 | 동작 |
|---|---|
| `pnpm bot:restart` | 코드 수정 후 반영 (평소에는 이것만 사용) |
| `pnpm bot:stop` | launchd 봇 내리기 |
| `pnpm bot:start` | 다시 올리기. 이미 떠 있으면 에러가 나므로 `bot:stop` 다음에만 사용 |

로그: `tail -f ~/Library/Logs/agent-bot.log`

### `pnpm dev`로 개발할 때

같은 토큰으로 봇이 둘 뜨면 응답과 작업이 중복되므로, launchd 봇을 내린 뒤 실행합니다.

```bash
pnpm bot:stop && pnpm dev
# 끝나면 Ctrl+C 후
pnpm bot:start
```

`bot:stop`은 현재 로그인 세션에만 적용됩니다. 재로그인·재부팅하면 다시 자동 시작됩니다.

## 1단계 체크리스트

- [x] 요청 → 결과 회신
- [x] 같은 스레드에서 맥락 유지
- [x] 태그 유무로 job 폴더 / worktree 분기
- [x] 연달아 요청 시 대기열 안내 후 순서대로 처리
- [x] Bash 실행 시 승인 버튼 → 허용/거부 반영
- [x] `!stop`, 타임아웃으로 중단

- [x] `!pr`로 커밋 → push 승인 → draft PR, 스레드 보관 시 정리
- [x] `!review`로 리뷰 → 지적 사항 수정 요청
- [x] 다음 행동 버튼(리뷰 / 지적 사항 고치기 / PR)으로 단계 이어가기

## 작업 계획

1단계(위 체크리스트)는 끝났습니다. 아래 차수 순서대로 진행합니다.

### 1차: 쓰면서 걸리는 것 보완

- [x] 스레드를 삭제해도 작업 공간 정리
- [x] 태그에 하이픈 허용(`@my-app`), 등록되지 않은 태그는 job 모드로 넘기지 않고 경고

### 2차: 자동화

- [x] 자동 루프: 작업 → 리뷰 → HIGH/MEDIUM 자동 수정 → 재리뷰를 최대 N회 반복한 뒤 PR 승인 요청 (push 승인은 유지)
- [x] E2E: Playwright로 봇이 화면을 직접 시험 (`!e2e`)

### 보류

- 레포·스레드별 Claude 계정 전환
- 작업 공간 밖 파일 쓰기 제한 (지금은 `auto` 분류기가 판단)
- 작업 세션에 붙는 MCP 도구 제한
- 봇 분리(작업 / 리뷰 / E2E 봇, 다른 봇 메시지 처리, 다른 머신 분산): 같은 Claude 계정이라 처리량·한도가 늘지 않고, 리뷰·E2E는 이미 별도 세션·도구로 분리돼 있어 지금은 얻는 게 적다
