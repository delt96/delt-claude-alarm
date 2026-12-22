# 설정 화면과 기능 켜고 끄기 (Codex · agy · Flow) 구현계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 대시보드의 알림 설정 모달을 설정 화면(Features · Webhook · Telegram)으로 바꾸고, Features에서 Codex 연결, agy 연동, Flow(쓸 모델, 저장소, 구현 전체 권한)를 허브 재시작 없이 켜고 끈다.

**Architecture:** 허브에 `/api/settings/*` 경로를 새로 두고 `src/hub/features.ts`가 처리한다. 이 경로는 이 PC에서 로그인 쿠키로 접속한 대시보드만 쓸 수 있다. 설정 저장은 `config.json`을 다시 읽어 해당 키만 바꾸는 `updateConfig` 하나로 모은다. Codex 어댑터의 시작·중지는 `CodexControl`이, Flow의 시작·중지는 `HubServer`가 `FlowManager`를 만들고 버리는 방식으로 맡는다. 상태가 바뀌면 웹소켓으로 "바뀌었음"만 알리고 화면이 다시 읽는다.

**Tech Stack:** TypeScript(ESM, tsup), `node:test` + tsx, git CLI, 대시보드 `src/dashboard/index.html`·`flow.html` 인라인 스크립트.

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-22-설정-화면-기능-켜고-끄기-설계.md`(로컬 `C:/Users/USER/Documents/Obsidian-vault/Projects/claude_alarm/docs/tasks/2026-12-22-설정-화면-기능-켜고-끄기-설계.md`). 설계의 "검토 반영" 절은 앞 절보다 우선한다. 화면 목업: [2026-12-22-settings-page-mockup.html](2026-12-22-settings-page-mockup.html)(번호 1~9, 주황 점선 = 새 요소, 파란 점선 = 바뀌는 요소).

## Global Constraints

- Features의 읽기·쓰기는 **이 PC에서의 접속 + 로그인 쿠키**만 허용한다. 그 밖에는 메뉴를 보이지 않고 API도 거절한다
- 저장 직전에 `config.json`을 다시 읽어 해당 키만 바꾼다. 파일이 깨져 읽지 못하면 저장하지 않고 오류를 보인다. 기본값을 합친 `loadConfig()` 결과를 설정 화면 경로에서 저장하지 않는다
- 새 `flow` 설정의 기본값: 조합 `claude opus high`·`claude sonnet high`·`codex gpt-6.2-sol high`·`gemini gemini-4-neon-high high`, 문서 폴더 `{ id: 'flow-docs', path: CONFIG_DIR/flow-docs }`(절대 경로, 폴더 생성), `allowFullAccessImplement: false`, 저장소 없음. `flow` 설정이 이미 있으면 `enabled`만 바꾼다
- 진행 중인 AI 호출을 설정 변경 때문에 끊지 않는다
- 화면 문구: `index.html`과 `/api/settings/*`의 오류는 영어, `flow.html`과 흐름 엔진의 이유는 한국어. 목업에 있는 문구는 그대로 쓴다
- Webhook·Telegram의 동작은 바꾸지 않는다. 예외는 셋이다: 위치 이동, 깨진 `config.json` 보호, 저장 뒤 화면에 머물며 결과 표시
- 기존 테스트는 고치지 않고 통과해야 한다. 깨지면 구현을 먼저 의심한다
- 주석은 영어로, 코드에서 역추론할 수 없는 것만. 새 의존 패키지 없음
- 허브를 띄우는 테스트는 `test/isolate-home.ts`를 첫 import로 둔다. 새 허브 테스트의 포트는 7940~7949를 쓴다(기존 테스트가 7960~7999를 씀). 7900은 쓰지 않는다
- 테스트에서 실제 Codex 어댑터·`codex`·`claude`·`agy`를 실행하지 않는다. 아래 `features` 옵션으로 가짜를 넣는다
- 프로세스는 이름으로 일괄 종료하지 않는다(자기 PID만)
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`, `npx tsc --noEmit`
- 커밋은 그 작업의 Files에 적은 파일만 이름으로 `git add`한다

## Review Focus

- `config.json`을 손으로 고치다 문법이 깨진 상태에서 설정 화면을 **열기만** 함: 지금은 `GET /api/webhooks`가 `loadConfig()`를 불러 파일을 기본값과 새 토큰으로 덮어쓴다. 파일은 그대로 남고 화면에 오류가 보여야 한다 (Task 1)
- README가 권하는 Cloudflare Tunnel·nginx로 원격 접속함: 허브에는 `127.0.0.1`에서 온 요청으로 보인다. 로그인 쿠키가 있어도 Features가 보이지 않고 API가 거절해야 한다 (Task 4)
- Codex를 껐다가 어댑터가 종료되는 동안 다시 켜거나 허브를 끔: 어댑터가 둘 생기거나 남지 않고, 마지막에 누른 상태로 끝나야 한다 (Task 6)
- 탐색기의 "경로로 복사"로 얻은 따옴표 붙은 경로, 끝에 공백이나 `\`가 붙은 경로, 한글 폴더 이름을 저장소로 추가함: 추가되고 id가 유효해야 한다 (Task 5)
- 저장소 경로를 입력하는 중이거나 스위치 응답을 기다리는 중에 상태 알림이 옴: 입력한 글자와 포커스가 남고, 스위치가 이전 값으로 되돌아갔다 다시 바뀌지 않아야 한다 (Task 10)

## 설계에서 더 정한 것

| 번호 | 정한 것 | 이유 |
|---|---|---|
| D1 | "이 PC에서의 접속"은 소켓 주소가 루프백이고, `Host`도 루프백 이름이며, 프록시가 붙이는 헤더가 없는 요청이다. 흐름 결정(`flow_decision`)의 기준은 바꾸지 않는다 | 같은 PC의 터널·프록시를 거친 원격 접속은 소켓 주소만으로 구분되지 않는다. 설계의 "실패로 보는 것" 첫 줄을 지키려면 더 좁아야 한다 |
| D2 | Codex·Flow 스위치는 허브가 마지막으로 적용한 값을 보인다 | 허브가 도는 동안 CLI로 `codex disable`만 하면 설정은 꺼짐인데 어댑터는 돌고 있다. 설정값을 보이면 화면에서 끌 수 없다 |
| D3 | 같은 저장소인지는 엔진과 같은 `repositoryKey`(git common dir)로 판단한다. 이미 있는 저장소의 연결된 worktree도 거절된다 | 엔진이 두 폴더를 같은 저장소로 보고 동시 실행을 막는다 |
| D4 | 사람 입력을 기다리는 실행에 종료 미확인(`unconfirmed`) 호출이 남아 있어도 Flow를 끌 수 있다. 끄기를 막는 것은 지금 메모리에서 돌고 있는 일과 `running` 실행이다 | 종료 미확인은 사람이 풀 때까지 남으므로 막으면 끌 수 없는 상태가 된다. 다시 켜면 복구가 다시 확인한다 |
| D5 | 설치되지 않은 AI의 Models 스위치는 켤 수 없지만, 이미 켜져 있으면 끌 수 있다 | 켜진 채 잠긴 스위치를 만들지 않는다 |
| D6 | `POST`는 `{ ok: true }`만 돌려주고 화면이 상태를 다시 읽는다 | 응답과 알림의 도착 순서가 뒤바뀌어도 마지막에 읽은 상태가 맞다 |

## 파일 구조

| 파일 | 책임 |
|---|---|
| `src/shared/config.ts` | `readConfigFile`·`updateConfig`: 기본값을 섞지 않는 읽기와 키 하나만 바꾸는 저장 |
| `src/flow/settings.ts` (새) | `flow` 설정 객체를 바꾸는 순수 함수(기본값, 모델 켜고 끄기, 저장소 추가·삭제, id 만들기) |
| `src/hub/features.ts` (새) | `/api/settings/*` 경로, 상태 모으기, 오류를 HTTP 응답으로 바꾸기 |
| `src/hub/codex-control.ts` (새) | Codex 어댑터의 시작·중지 순서와 상태 판정 |
| `src/hub/logins.ts` (새) | 세 CLI의 로그인 상태 읽기 |
| `src/hub/server.ts` | 접근 판정, Flow 시작·중지, 알림 방송 |
| `src/dashboard/index.html` | 화면 전환, 설정 화면 |
| `src/dashboard/flow.html` | 꺼짐 알림, 설정 다시 읽기, 설정 화면 안내 |

## 작업 순서

Task 1·2·3은 서로 독립이다. 나머지는 각 작업의 `의존:` 줄을 따른다.

---

### Task 1: `config.json` 안전 저장

의존: 없음

**Files:**
- Modify: `src/shared/config.ts`, `src/shared/json-file.ts`
- Modify: `src/hub/server.ts` (`/api/webhooks`·`/api/telegram`의 GET·POST)
- Modify: `src/cli.ts` (`codexEnable`)
- Create: `test/config-file.test.ts`, `test/hub-settings-save.test.ts` (포트 7940)
- 이 계획과 목업은 브랜치의 첫 커밋에 이미 들어 있다

**Interfaces:**
- Produces:
  - `class ConfigFileError extends Error`
  - `readConfigFile(): Record<string, unknown>`: 파일에 적힌 그대로. BOM은 뗀다. 파일이 없으면 `{}`. 읽기·파싱 실패나 객체가 아니면 `ConfigFileError("config.json can't be read: <이유>")`
  - `updateConfig(mutate: (config: Record<string, unknown>) => void): void`: 읽기 → `mutate` → 저장을 한 번에(동기) 한다. `mutate`가 던지면 저장하지 않고 그대로 던진다. 쓰기 실패는 `ConfigFileError("config.json can't be saved: <이유>")`
  - `writeJsonAtomic(file, value, space?, mode?: number)`: `mode`는 임시 파일을 만들 때 적용한다. `updateConfig`는 `0o600`을 준다(토큰이 든 파일이라 지금 `saveConfig`와 같은 권한이어야 함)
  - `setCodexEnabled(enabled: boolean): void`: `updateConfig`로 바꾼다. 반환값을 쓰는 곳은 없다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `config-file.test.ts`
    - `'updateConfig changes one key and keeps everything else'`: `{ hub: { token: 'tok-…', port: 7940, extra: 1 }, telegram: {…}, flow: { enabled: false, custom: ['x'] }, unknown: { a: 1 } }`을 쓰고 `updateConfig((c) => { c.webhooks = []; })` → 파일을 `JSON.parse`한 값이 원래 값 + `webhooks: []`와 `deepEqual`. `notifications` 같은 기본값이 새로 생기지 않는다
    - `'a broken file is refused and its bytes stay the same'`: 내용이 `{"hub":{"token":"keep",`, `[]`, 빈 문자열인 경우마다 `readConfigFile`과 `updateConfig`가 `ConfigFileError`를 던지고 파일 바이트가 같다
    - `'a BOM is accepted'`, `'a missing file reads as an empty object'`, `'nothing is written when mutate throws'`
    - `'setCodexEnabled leaves a broken file alone'`
  - `hub-settings-save.test.ts`(허브를 띄운 뒤 파일을 깨뜨린다)
    - `'opening the notification settings never rewrites a broken config'`: `GET /api/webhooks`, `GET /api/telegram`이 409와 `error`를 돌려주고 파일 바이트가 같다
    - `'saving webhooks or Telegram is refused while the config is broken'`: `POST` 둘 다 409, 바이트 동일. `Notifier.prototype.configure`를 mock해 저장이 거절되면 `webhooks`·`telegramBot`으로 불리지 않음을 확인한다
    - `'malformed Telegram values get an answer'`: `botToken`이 없거나 숫자인 POST는 400이고 파일 바이트와 `Notifier`가 그대로, 파일의 `botToken`이 숫자여도 GET은 200
    - `'saving webhooks keeps the other keys'`: 정상 파일에서 저장 뒤 `hub.token`과 알 수 없는 키가 그대로다
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/config-file.test.ts test/hub-settings-save.test.ts` Expected: `readConfigFile` export가 없어 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로. 서버의 네 경로는 `loadConfig`·`saveConfig` 대신 `readConfigFile`·`updateConfig`를 쓰고, `ConfigFileError`를 409 `{ error: err.message }`로 바꾼다. 저장이 성공한 다음에만 `notifier`와 텔레그램 봇을 바꾼다. 가려진 토큰(`...`)은 `readConfigFile()`의 `telegram.botToken`으로 되돌린다. Telegram POST의 `telegram`이 객체가 아니거나 `botToken`·`chatId`가 문자열이 아니거나 `enabled`가 boolean이 아니면 400 `Invalid Telegram settings`이고, 파일에 적힌 `telegram.botToken`이 문자열이 아니면 GET은 빈 토큰으로 답한다(지금은 `.includes`·`.slice`에서 던져 응답이 나가지 않는다). CLI `codexEnable`은 `ConfigFileError`의 `message`를 `console.error`로 찍고 `process.exitCode = 1`로 끝낸다
- [ ] **Step 4: 실행해 통과 확인** — 위 두 파일과 `test/codex-config.test.ts`, `test/telegram-settings.test.ts`, `test/hub-token.test.ts` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "fix(config): never overwrite an unreadable config.json from the settings and change one key at a time"`

### Task 2: Flow에서 쓸 AI 끄기(`flow.disabledAis`)

의존: 없음

**Files:**
- Modify: `src/shared/types.ts` (`FlowConfigInput.disabledAis?: unknown`), `src/flow/policy.ts`, `src/flow/catalog.ts`, `src/flow/engine.ts` (`callProblems`), `src/hub/flows.ts` (meta)
- Test: `test/flow-policy.test.ts`, `test/flow-catalog.test.ts`, `test/flow-engine.test.ts`, `test/hub-flow.test.ts` (추가만)

**Interfaces:**
- Produces:
  - `type SwitchableAi = 'codex' | 'gemini'` (`src/flow/policy.ts`에서 export)
  - `FlowPolicy.aiDisabled(ai: Ai): boolean`, `FlowPolicy.disabledAis(): SwitchableAi[]`
  - `aiOffReason(ai: SwitchableAi): string`: `codex` → `Codex(GPT)가 꺼져 있음(설정 화면의 Models in Flow에서 켬)`, `gemini` → `Gemini가 꺼져 있음(설정 화면의 Models in Flow에서 켬)`
  - `GET /api/flows/meta` 응답에 `disabledAis: SwitchableAi[]`
- 규칙:
  - `disabledAis`가 배열이 아니면 문제 `disabledAis must be an array.`, 항목이 `codex`·`gemini`가 아니면 `disabledAis[<i>] must be codex or gemini.`로 보고하고 그 항목을 무시한다. Claude는 끌 수 없다
  - 끈 AI에 대해 `comboAllowed`는 false, `combosFor`는 `[]`, `defaultsFor`는 null이다. `isEmpty()`는 지금의 세 조건(조합·저장소·문서 폴더가 모두 없음)을 유지하고, 조합 수는 끄기를 적용하기 전의 유효한 조합으로 센다
  - `checkRunnable`: 꺼진 AI가 든 역할마다 문제를 하나만 만든다. 문구는 `<path>[<i>]: ` + `aiOffReason`, 코드는 `combo_not_allowed`이고, 지금의 `Node "<id>" (<ai>). ` 앞머리가 붙는다. 같은 역할에서 나온 다른 오류(`<path>[<i>].`로 시작하는 model·effort 누락, 조합 거부)는 뺀다. 프리셋은 모델 없이 `ai`만 적혀 있어, 그대로 두면 "model is required"로 보인다. 앞머리의 `<ai>`는 `issueAi`가 아니라 그 역할 항목의 `ai`로 만들고(`issueAi`는 `<path>[<i>].` 모양만 알아본다), 지휘자 역할은 `Conductor (<ai>). `를 쓴다
  - 엔진 `callProblems`: 모델 누락 검사보다 먼저 꺼진 AI를 확인해 `<label>(<ai>): ` + `aiOffReason`을 돌려준다
  - 엔진 `startCall`: 쓰기 호출은 `headOf`를 기다리는 동안 설정이 바뀔 수 있다. `headOf`가 끝난 뒤 `this.deps.policy()`를 다시 읽어 `callProblems`를 한 번 더 확인하고(문제가 있으면 같은 권한 정지), `runAttempt`에는 다시 읽은 정책의 `allowFullAccess()`를 넘긴다. 확인과 시도 기록 사이에 `await`를 두지 않는다
  - 같은 함수(`callProblems`)의 전체 권한 거부 문구를 `구현 단계 전체 권한이 꺼져 있음(설정 화면의 Allow implementation에서 켬)`으로 바꾼다. `src/flow/agents.ts`의 같은 문구는 기존 테스트가 전문을 비교하므로 그대로 둔다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-policy.test.ts`: `'a disabled AI has no combos but stays in the file settings'`(`disabledAis: ['codex']` → 위 세 메서드 결과, claude·gemini는 그대로, `isEmpty()` false), `'bad disabledAis entries are reported and ignored'`(`['claude', 'x']`와 `'codex'`)
  - `flow-catalog.test.ts`: `'a flow that uses a disabled AI gives that one reason per role'`: `disabledAis: ['codex']`로 푼 `design-then-implement`의 `reasons`가 `implement`·`review` 노드에 하나씩 정확히 2개이고 모두 `Codex(GPT)가 꺼져 있음`을 포함하며 `model is required`가 없다. 대체 모델 목록 `[claude, codex]`에서도 codex 항목만 문제로 나오고 앞머리가 `(codex)`다
  - `flow-engine.test.ts`: `'a run stops with the reason when its AI was turned off meanwhile'`: 대화 대기에서 `setPolicy({ disabledAis: ['codex'] })` 뒤 `chatConfirm` → `permission: true`인 실패 정지이고 오류에 `Codex(GPT)가 꺼져 있음`이 있다. `'a permission turned off while the call is being prepared stops it'`: 쓰기 호출의 `headOf`를 막은 동안 `allowFullAccessImplement: false`(다른 경우로 `disabledAis`)로 바꾸고 풀면 AI가 불리지 않고 권한 정지가 된다. 막는 것은 `startCall` 안의 `headOf`다: `setup`의 `limitsFor`가 구현 AI의 한도를 물을 때 `wt.headGate`를 걸어 앞선 `runTask`의 `headOf`는 지나가게 한다. 재확인 코드를 빼면 실패해야 하는 테스트다. `'turning an AI off leaves a call in progress alone'`: 호출 중 정책을 바꿔도 `signal.aborted`가 false이고 그 호출의 결과가 기록된다
  - `hub-flow.test.ts`: `'meta lists the disabled AIs'`
- [ ] **Step 2: 실행해 실패 확인** — 네 파일 실행, 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 규칙대로
- [ ] **Step 4: 실행해 통과 확인** — 네 파일과 `test/flow-def-store-write.test.ts` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): let the config turn Codex or Gemini off for flows and say so"`

### Task 3: Flow를 꺼도 되는지 판단하기

의존: 없음

**Files:**
- Modify: `src/flow/engine.ts`, `src/hub/flows.ts`
- Create: `test/flow-live-work.test.ts`

**Interfaces:**
- Produces:
  - `FlowEngine.hasLiveWork(): boolean`: worktree 생성(`creating`), 요청 처리(`busy`), 실행 루프(`loops`), 지휘자 줄(`conductorQueue`), AI 호출 중 하나라도 있으면 true. AI 호출은 새 필드 `calls: Set<Promise<unknown>>`에 `startCall`이 `runAttempt`의 promise를 넣고 끝나면 뺀다. 취소한 실행은 `active`·`sideCalls`에서 먼저 빠지므로 그 둘로는 아직 끝나지 않은 호출을 알 수 없다
  - `FlowManager.offProblem(): string | null`
    - 복구 중: `Flow is still recovering earlier runs. Try again in a moment.`
    - `finishedAt`이 없고 `status`가 `running`인 실행: `A run is in progress (<defName>). Cancel it or wait until it stops.`
    - 그 밖에 `hasLiveWork()`: `An AI call is still ending. Try again in a moment.`
  - `FlowManager.configChanged(): void`: `policyMtime`을 비워 다음 읽기에서 정책을 반드시 다시 읽게 한다
  - `FlowManager.currentPolicy(): FlowPolicy`: 지금의 `readPolicy()` 결과
  - `FlowManager.repoUsers(repoId: string): string[]`: `finishedAt`이 없는 실행 중 그 저장소를 쓰는 것의 `defName`

- [ ] **Step 1: 실패하는 테스트 작성** — `test/helpers/flow-engine-fixture.ts`의 `setup`을 쓴다
  - `'a run waiting for a person is not live work'`: 대화 대기, 승인 대기에서 각각 false
  - `'a call in progress is live work'`: `deferred`로 답을 막은 동안 true, 끝나고 대기로 돌아오면 false
  - `'a cancelled run is live work until its call has ended'`: abort 뒤에도 끝나지 않는 가짜 호출을 두고 `cancel` → `status`가 `cancelled`인데 true, 호출이 끝나면 false
  - `'a helper call outlives the run loop'`: 실행 루프와 따로 도는 도우미 호출(`sideCalls`, 예: `flow ask`)이 abort 뒤에도 끝나지 않게 두고 실행을 취소한 뒤, 루프가 비워진 다음에도 true이고 그 호출이 끝나면 false. `calls` 등록을 빼면 실패해야 하는 테스트다
  - `'a conductor judging a pause is live work'`: 지휘자가 있는 정의에서 실패 정지 뒤 지휘자 답을 막은 동안 true
  - `'creating the worktree is live work'`: `FakeWorktree`의 생성 단계를 막은 동안 true
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-live-work.test.ts` Expected: `hasLiveWork is not a function`
- [ ] **Step 3: 구현** — 위 Interfaces대로. `FlowManager`의 세 문구는 Task 4의 허브 테스트가 확인한다
- [ ] **Step 4: 실행해 통과 확인** — 새 파일과 `test/flow-engine.test.ts`, `test/hub-flow.test.ts` PASS
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): tell whether any run, conductor or ending call is still live"`

### Task 4: 설정 API와 Flow 켜고 끄기

의존: Task 1, Task 3

**Files:**
- Create: `src/hub/features.ts`, `src/flow/settings.ts`, `test/helpers/hub-features-fixture.ts`, `test/hub-features-flow.test.ts` (포트 7941)
- Modify: `src/hub/server.ts`, `src/hub/auth.ts`, `src/shared/constants.ts`, `src/shared/types.ts`
- Test: `test/hub-auth-unit.test.ts` (추가만)

**Interfaces:**
- Consumes: `readConfigFile`·`updateConfig`·`ConfigFileError`(Task 1), `FlowManager.offProblem`·`configChanged`(Task 3)
- Produces:
  - `auth.ts`: `isDirectLoopback(req: RequestLike): boolean`: `Host`의 이름이 `localhost`, `127.0.0.0/8`, `[::1]` 중 하나이고, `x-forwarded-for`·`x-forwarded-host`·`x-forwarded-proto`·`x-real-ip`·`forwarded`·`cf-connecting-ip` 헤더가 모두 없음
  - `constants.ts`: `FEATURE_SETTINGS = 'feature_settings'`(대시보드 `hub_info`에만 싣는 이름. `HUB_FEATURES`에는 넣지 않는다)
  - `types.ts`: `ChannelMessage`에 `{ type: 'features_changed' }`, `{ type: 'flow_config' }`. `interface FeatureState { configProblem?: string; flow: { enabled: boolean } }`(Task 5~7이 넓힌다)
  - `settings.ts`: `DEFAULT_COMBOS`, `defaultFlowConfig(docDir: string): Record<string, unknown>`(`enabled: true` 포함)
  - `features.ts`:
    ```ts
    export interface FeatureHost {
      flow(): FlowManager | undefined;
      startFlow(config: FlowConfigInput): void;
      stopFlow(): Promise<void>;
      flowConfigChanged(): void;
      changed(): void;
      stopping(): boolean;
    }
    export interface FeatureOptions { docDir?: string }
    export class FeatureSettings {
      constructor(host: FeatureHost, options?: FeatureOptions);
      handleHttp(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void>;
    }
    ```
  - `HubServer` 생성자 옵션에 `features?: FeatureOptions`
  - 경로: `GET /api/settings/features` → `FeatureState`. `POST /api/settings/features/flow` `{ enabled: boolean }` → `{ ok: true }`. 실패는 `{ error }`와 400(값이 틀림)·404·409(지금 할 수 없음, `ConfigFileError`)
  - `/api/settings/*` POST의 본문 규칙(Task 5~7도 따른다): `readFlowBody`는 오류가 한국어라 그대로 쓰지 않는다. `features.ts`의 `settingsBody(req, fields)`가 이를 감싸 모든 본문 오류(JSON 아님, 객체 아님, 모르는 필드, 크기 초과)를 400 `Invalid request body`로 바꾼다. 각 필드는 쓰기 전에 타입을 확인한다: `enabled`·`confirmed`는 boolean, `ai`는 `codex`·`gemini`, `id`는 `isSafeId`, `path`는 NUL이 없는 문자열. 아니면 400 `Invalid <필드 이름>`이고 설정과 실행 상태는 그대로다. 예상하지 못한 예외도 응답 없이 끝나지 않게 500 `{ error: 'Unexpected error' }`로 답하고 로그를 남긴다
- 허브의 동작:
  - `canConfigure(req)` = `isFlowLocal(req)` && `isCookieOnlyAuth(req, this.token)` && `isDirectLoopback(req)`. `/api/settings/`로 시작하는 경로는 지금의 인증 검사 뒤에 이 판정을 하고, 아니면 403 `{ error: 'Features can be changed only in a dashboard opened on the hub PC' }`. 토큰이 없는 허브는 401
  - 대시보드 소켓도 연결할 때 같은 판정을 하고 결과를 `settingsSockets: Set<WebSocket>`에 둔다. `dashboardSocketInfo`에는 필드를 더하지 않는다(기존 테스트가 항목 전체를 비교함)
  - `hub_info`의 기능 목록은 소켓마다 한 함수로 만든다: `HUB_FEATURES` + (`flowManager`가 있고 로컬이고 토큰이 있으면 `flow`) + (`settingsSockets`에 있으면 `feature_settings`)
  - `startFlow(config)`: 생성자의 `FlowManager` 생성 코드를 함수로 빼서 쓴다. 만들고 → `recover()` → 모든 대시보드 소켓에 `hub_info`를 다시 보내고 → 로컬 소켓에 `flow_runs`를 보낸다. 허브를 처음 띄울 때는 지금처럼 `listen` 뒤에 `recover()`한다
  - `stopFlow()`: `flowManager`를 먼저 비우고(새 요청은 404) `hub_info`를 다시 보낸 뒤 `manager.stop()`을 기다린다
  - `flowConfigChanged()`: `manager.configChanged()` 뒤 로컬 소켓에 `flow_config`. `changed()`: `settingsSockets`에 `features_changed`
- Flow 켜기: 이미 켜져 있으면 저장하지 않고 `{ ok: true }`. `flow` 키가 없으면 문서 폴더를 만든 뒤 기본값을 쓰고, 객체이면 `enabled`만 true로 바꾼다. 객체가 아니면 409 `flow in config.json must be an object`. 저장이 끝난 값으로 `startFlow`
- Flow 끄기: `offProblem()`이 있으면 409. 그다음 `enabled: false` 저장, `stopFlow()` 순서다. 켜기와 끄기 모두 끝나면 `changed()`를 불러 다른 설정 화면이 다시 읽게 한다. `offProblem()`부터 `flowManager`를 비울 때까지 `await`를 두지 않는다(그 사이 실행이 시작될 수 있음)
- `stopping()`은 `HubServer.stop()`이 불린 순간부터 true다. true면 모든 POST는 409 `The hub is stopping`이고, `await`(본문 읽기, git 조회, 줄 서기)가 끝난 뒤 저장 직전에 다시 확인한다

- [ ] **Step 1: 실패하는 테스트 작성** — `hub-features-fixture.ts`는 `hub-flow.test.ts`의 `fixture`처럼 격리된 HOME에 설정을 쓰고 허브를 띄운다(`port`, `config`, `features` 옵션을 인자로 받고 `FakeAgent`·`ALL_CAPS`·`x-test-remote` 판정을 쓴다). `Host`와 프록시 헤더를 바꾸는 요청은 `http.request`로 보낸다
  - `hub-auth-unit.test.ts`: `'only a direct loopback request counts as this PC'`: `localhost:7900`·`127.0.0.1:7900`·`[::1]:7900`은 true. `alarm.example.com`·`127.0.0.1.example.com`·`100.64.0.1:7900`·`Host` 없음은 false. 위 여섯 헤더가 하나라도 있으면 false
  - `hub-features-flow.test.ts`
    - `'features are refused to anyone but a cookie dashboard on this PC'`: Bearer 토큰, 쿠키 + `x-test-remote`, 쿠키 + 공개 `Host`, 쿠키 + `X-Forwarded-Proto: https`가 GET·POST 모두 403, 인증 없음은 401. `config.json` 바이트가 같고 이 소켓들의 `hub_info`에 `feature_settings`가 없다
    - `'the first turn-on writes the defaults and opens Flow at once'`: `flow` 키 없는 설정에서 켜면 파일의 `flow`가 Global Constraints의 기본값과 `deepEqual`이고 문서 폴더가 있다. 이미 열린 로컬 소켓이 `flow`가 든 `hub_info`에 이어 `flow_runs`를 받고, `GET /flow`가 404에서 200이 된다. `hub.token`과 다른 키는 그대로다
    - `'an existing flow block only gets enabled changed'`: 사용자 조합·`commands`·모르는 키가 든 `{ enabled: false, … }`를 켜고 끈 뒤 `enabled` 말고 모두 같다. `allowFullAccessImplement`가 새로 생기지 않는다
    - `'turning Flow off tells open dashboards and closes its routes'`: `flow`가 빠진 `hub_info`, `/flow`와 `/api/flows/meta` 404
    - `'Flow stays on while a run is in progress'`: AI 답을 막은 상태에서 끄기 → 409와 `A run is in progress (SDD)`, `config.json`의 `enabled`는 true, 호출의 `signal.aborted`는 false
    - `'Flow stays on while a cancelled run still has a call ending'`: 취소된 실행의 도우미 호출이 끝나지 않은 동안 409와 `An AI call is still ending. Try again in a moment.`, 끝난 뒤에는 꺼진다
    - `'a run waiting for a person survives off and on'`: 대화 대기에서 끄고 켠 뒤 `GET /api/flows/runs/<id>`의 `steps.chat.pause`가 같고, 이어서 `chat`을 보내면 202
    - `'Flow stays on while recovery is checking calls'`: `confirmEnded`를 막고 409, 풀고 나면 끌 수 있다
    - `'bad request bodies are refused in English'`: 깨진 JSON, 배열, 모르는 필드, `enabled`가 없음·null·문자열, 크기 초과가 400이고 파일 바이트 동일
    - `'a broken config.json changes nothing'`: 켜기 409, 바이트 동일, `/flow` 404. GET은 200이고 `configProblem`이 `config.json can't be read`로 시작한다
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/hub-auth-unit.test.ts test/hub-features-flow.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces와 동작대로. `flowEnabled` 필드는 없애고 `flowManager`의 유무로 판단한다
- [ ] **Step 4: 실행해 통과 확인** — 두 파일과 `test/hub-flow.test.ts`, `test/hub-flow-gate.test.ts`, `test/hub-stop.test.ts`, `test/flow-e2e.test.ts` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(hub): add the local-only feature settings API and turn Flow on and off without a restart"`

### Task 5: Flow 하위 설정(모델 · 전체 권한 · 저장소)

의존: Task 2, Task 4

**Files:**
- Modify: `src/flow/settings.ts`, `src/flow/worktree.ts`, `src/hub/features.ts`, `src/hub/server.ts` (옵션 전달), `src/shared/types.ts`, `src/codex/transport.ts`, `src/agy/command.ts`
- Create: `test/flow-settings.test.ts`, `test/hub-features-flow-settings.test.ts` (포트 7942)
- Test: `test/agy-command.test.ts`, `test/codex-transport.test.ts` (추가만)

**Interfaces:**
- Consumes: `SwitchableAi`·`FlowPolicy.disabledAis`(Task 2), `currentPolicy`·`repoUsers`(Task 3), `FeatureSettings`(Task 4), 엔진의 `repositoryKey`
- Produces:
  - `FeatureState.flow`: `{ enabled: false } | { enabled: true; ais: Record<SwitchableAi, { on: boolean; installed: boolean }>; fullAccess: boolean; repos: Array<{ id: string; path: string }> }`. `on`은 `combosFor(ai).length > 0`, `fullAccess`는 `allowFullAccess()`, `repos`는 정책이 받아들인 저장소
  - `settings.ts`: `setAiEnabled(flow, ai: SwitchableAi, on: boolean): void`, `addRepo(flow, root: string): string`(id를 돌려줌), `removeRepo(flow, id: string, root: string): boolean`, `repoIdFor(root: string, taken: ReadonlySet<string>): string`. `flow`는 `Record<string, unknown>`
  - `worktree.ts`: `repositoryRoot(dir: string): Promise<string>`: `git rev-parse --show-toplevel` 결과를 `path.resolve`한 값
  - `transport.ts`: `codexInstalled(command: string, platform?, env?): boolean`: 경로가 적힌 명령은 파일이 있는지, 이름만 있으면 `findCodex`(확장자가 붙은 이름은 PATH에서 그대로)로 확인한다
  - `command.ts`: `findAgy(env?, platform?): string | undefined`: 실제로 있는 agy의 경로. `CLAUDE_ALARM_AGY_COMMAND`가 있으면 그 파일이 있을 때만 그 값이고, 다른 곳은 찾지 않는다. `agyCommand`는 이 환경변수가 있으면 지금처럼 값을 그대로 돌려주고(없는 파일을 적어 테스트가 실제 agy를 부르지 못하게 하는 장치), 없으면 `findAgy(...) ?? 'agy'`
  - `FeatureOptions.aiInstalled?: (ai: SwitchableAi) => boolean`. Flow에서 쓸 수 있는지를 뜻하며 기본값은 `codexInstalled('codex')`와 `findAgy()`다. Flow 엔진은 `codex.command` 설정과 상관없이 `codex`를 실행하기 때문이다(`src/flow/agents.ts`). 대시보드 어댑터의 `installed()`(Task 6)는 `codex.command ?? 'codex'`로 확인한다
  - 경로(모두 Flow가 켜져 있어야 하고, 아니면 409 `Turn Flow on first`): `POST …/features/flow/ai` `{ ai, enabled }`, `…/flow/full-access` `{ enabled, confirmed? }`, `…/flow/repos` `{ path }`, `…/flow/repos/delete` `{ id }`
- 규칙:
  - 모델 끄기는 `disabledAis`에 넣기만 하고 조합을 지우지 않는다. 켜기는 `disabledAis`에서 빼고, `combos`에 그 AI의 조합이 하나도 없으면 `DEFAULT_COMBOS`의 것을 더한다. "그 AI의 조합이 있음"은 정책이 받아들이는 유효한 조합으로 센다(`FlowPolicy`의 판정을 쓴다). 키가 없는 `disabledAis`·`combos`·`repos`는 빈 목록으로 보고 처음 더할 때 만든다. 배열이 아닌 `disabledAis`는 새 배열로 바꾸고, 값이 있는데 배열이 아닌 `combos`·`repos`는 건드리지 않고 409 `flow.<key> in config.json must be an array`
  - 설치되지 않은 AI를 켜면 409 `Codex is not installed on this PC` / `agy is not installed on this PC`. 끄기는 허용한다(D5)
  - 전체 권한은 `{ enabled: true }`에 `confirmed: true`가 없으면 400 `Confirm full access first`. 끄기는 확인이 필요 없다
  - 저장소 경로: 앞뒤 공백(`String.prototype.trim` 기준, 유니코드 공백 포함)과 양끝 큰따옴표 한 쌍을 떼고 다시 공백을 뗀다. 절대 경로가 아니면 400 `Enter a full path`(Windows에서는 드라이브나 UNC로 시작해야 함). 폴더가 없으면 400 `Folder not found: <path>`. git 저장소가 아니면 400 `Not a git repository: <path>`. bare 저장소처럼 작업 폴더가 없으면 400 `This repository has no working tree: <path>`. 그 밖의 git 오류는 409와 stderr 첫 줄(비어 있으면 오류의 `message`). git이 없으면(`ENOENT`) 409 `Git was not found on this PC`. 하위 폴더는 저장소 루트로 저장한다
  - 중복: `repositoryKey`가 같은 저장소가 이미 있으면 409 `Already added: <path>`(D3). 등록된 저장소의 폴더가 없어져 키를 읽지 못하면 그 항목은 비교에서 뺀다. `await`가 끝난 뒤 허브가 종료 중이 아닌지, Flow가 켜져 있는지, 중복인지를 다시 확인하고 바로 저장한다
  - id: 폴더 이름에서 `[A-Za-z0-9_-]` 밖의 글자를 `-`로 바꾸고, 이어진 `-`는 하나로 줄이고, 양끝 `-`를 뗀 뒤 100자로 자른다. 비면 `repo`. 겹치면 `-2`, `-3`을 붙인다. 겹침은 정책이 거부한 항목을 포함해 파일에 적힌 모든 id로 확인한다
  - 삭제: 없는 id는 404 `Repository not found`, `repoUsers`가 있으면 409 `Used by a run that is not finished: <defName, …>`. 설정에서 id가 같고 `path.resolve`한 경로가 정책의 경로와 같은 첫 항목 하나만 지우고 폴더는 건드리지 않는다. 정책이 거부한 항목(잘못된 경로, 가려진 중복 id)은 파일에 남긴다
  - 저장할 때마다 `flowConfigChanged()`와 `changed()`를 부른다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-settings.test.ts`(경로는 `path.join`으로 만들어 운영체제에 맞춘다): `repoIdFor`: `C:\work\my app` → `my-app`, `C:\일\흐름` → `repo`, `C:\일\흐름2` → `2`, `C:\` → `repo`, 겹침 → `my-app-2`·`my-app-3`. `setAiEnabled`: 끄고 켜면 사용자 조합이 그대로이고 기본 조합이 더해지지 않음, 조합이 없을 때만 `codex gpt-6.2-sol high`가 더해짐, 모르는 키 보존. `combos` 키가 없거나 그 AI의 조합이 유효하지 않은 것(`model` 빈 문자열)뿐이면 기본 조합이 더해짐, `repos` 키가 없어도 저장소가 더해짐, 배열이 아니면 던짐. `removeRepo`: 같은 id가 둘이면 경로가 같은 것만 지움, 파일의 경로가 `C:\work\app\.`이나 끝 `\`여도 지움
  - `agy-command.test.ts`·`codex-transport.test.ts`: `findAgy`가 없는 파일을 가리키는 환경변수에서 undefined, `codexInstalled`가 있는 경로·없는 경로·PATH의 이름을 구분
  - `hub-features-flow-settings.test.ts`(실제 git 저장소를 임시 폴더에 만든다)
    - `'a pasted path is cleaned and saved as the repository root'`: `"<repo>\sub"`(따옴표·끝 공백 포함)를 넣으면 루트가 저장되고, 이어서 `meta.repos`에 id가 나오며 로컬 소켓이 `flow_config`를 받는다
    - `'bad repository paths are refused with a reason'`: 상대 경로, 없는 폴더, 파일, git이 아닌 폴더, bare 저장소가 각각 위 문구와 상태 코드, 설정 파일 바이트 동일
    - `'the same repository is not added twice'`: 하위 폴더, 대소문자만 다른 경로(Windows), 연결된 worktree가 409
    - `'a repository of an unfinished run cannot be removed'`: 대화 대기 실행이 있으면 409, 취소 뒤 삭제되고 폴더는 남는다
    - `'full access needs a confirmation to turn on and none to turn off'`: 확인 없이 400이고 설정 그대로. 켠 뒤 `preflight`에서 전체 권한 문제가 사라진다. 끈 뒤에도 진행 중인 구현 호출은 `aborted`가 아니고 다음 구현 호출이 권한 정지로 멈춘다
    - `'existing settings without the key show full access as on'`
    - `'an AI that is not installed can be turned off but not on'`
    - `'sub-settings need Flow on'`: 네 경로 모두 409
    - `'a repository looked up while the hub stops is not saved'`: git 조회를 막은 동안 허브를 끄면 설정 파일 바이트 동일
- [ ] **Step 2: 실행해 실패 확인** — 네 파일 실행, 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 규칙대로
- [ ] **Step 4: 실행해 통과 확인** — 네 파일과 `test/hub-features-flow.test.ts`, `test/flow-worktree.test.ts` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(hub): choose flow models, repositories and full access from the settings API"`

### Task 6: Codex 바로 켜고 끄기

의존: Task 5

**Files:**
- Create: `src/hub/codex-control.ts`, `test/codex-control.test.ts`, `test/hub-features-codex.test.ts` (포트 7943)
- Modify: `src/hub/codex-supervisor.ts`, `src/hub/server.ts`, `src/hub/features.ts`, `src/shared/types.ts`
- Test: `test/codex-supervisor.test.ts` (추가만)

**Interfaces:**
- Consumes: `updateConfig`(Task 1), `FeatureSettings`(Task 4), `codexInstalled`(Task 5), `queryOwner`·`controlEndpoint`(`src/codex/instance-lock.ts`)
- Produces:
  - `CodexSupervisor`: `get pid(): number | undefined`, `get ended(): boolean`(허브가 멈추지 않았는데 코드 0으로 끝남 = `codex stop`. 다시 띄우면 false), 옵션 `onChange?: () => void`(시작·종료 때 부름). `stop()`은 지금처럼 `kill()` 직후 끝난다(`test/codex-shutdown.test.ts`가 고정한다). 새 `waitForExit(ms: number): Promise<void>`가 멈춘 자식의 `exit`를 `ms`까지 기다리고, `CodexControl`이 `stop()` 다음에 `waitForExit(2000)`을 부른다. 그래도 오지 않으면 경고를 남기고 넘어간다(새 어댑터는 제어 파이프 잠금을 기다리므로 둘이 함께 일하지 않는다). `pid`는 `exit`가 올 때까지 그 자식을 가리킨다
  - `types.ts`: `type CodexStatus = 'off' | 'running' | 'waiting' | 'stopping' | 'stopped' | 'external' | 'not_found'`, `FeatureState.codex: { enabled: boolean; status: CodexStatus }`
  - `codex-control.ts`:
    ```ts
    export interface CodexControlDeps {
      enabled: boolean;
      makeSupervisor: () => CodexSupervisor | undefined;
      owner: () => Promise<OwnerState>;
      installed: () => boolean;
      ready: () => boolean;
      stopping: () => boolean;
      changed: () => void;
    }
    export class CodexControl {
      start(): void;
      setEnabled(on: boolean): Promise<void>;
      status(): Promise<{ enabled: boolean; status: CodexStatus }>;
      stop(): Promise<void>;
    }
    ```
  - `FeatureOptions.makeCodexSupervisor?`, `FeatureOptions.codexOwner?`(테스트용). `POST /api/settings/features/codex` `{ enabled }`
- 규칙:
  - 상태는 위에서부터 확인해 처음 만족하는 것으로 정한다: 허브가 종료를 기다리는 중 → `stopping`. 제어 파이프의 주인 PID가 허브가 띄운 자식과 다름 → `external`. 꺼짐 → `off`. 감시자가 없거나 `ended` → `stopped`. `ready()` → `running`. `installed()`가 false → `not_found`. 나머지 → `waiting`
  - `ready()`: 준비된(`ready`) 어댑터 중 `isLocal`이거나 `host`가 `os.hostname()`인 것이 있음. 허브를 Tailscale IP에 묶으면 같은 PC의 어댑터도 `isLocal`이 false다
  - `setEnabled`는 앞 요청이 끝난 뒤 차례로 실행한다. 켜기: `makeSupervisor()`가 undefined면 저장 전에 409 `The Codex adapter files were not found next to the hub`. 저장 뒤 감시자가 없거나 `ended`면 새로 띄운다. 끄기: 저장 뒤 `supervisor.stop()`과 `waitForExit(2000)`을 기다리고, 끝나면 그 감시자를 버린다(다음 켜기가 새로 만든다). 줄에서 차례가 된 요청은 저장 직전에 `stopping()`을 다시 확인해 true면 409로 끝낸다. 저장은 `codex.enabled`만 바꾸고 `command`를 보존한다
  - 외부 어댑터(`external`)는 끄지 않는다. 스위치는 그대로 켜고 끌 수 있다. 켜면 허브의 어댑터가 잠금을 기다렸다가 이어받는다(지금 동작)
  - `stop()`(허브 종료)은 진행 중인 `setEnabled`가 끝나기를 기다리고, 그 뒤 줄 서 있던 요청은 409 `The hub is stopping`으로 끝낸다. `HubServer`의 필드 이름은 `codexSupervisor`로 두고 타입만 `CodexControl`로 바꿔 `HubServer.stop()`이 지금처럼 그 `stop()`을 기다린다(`test/codex-shutdown.test.ts`가 이 이름으로 부른다)
  - 어댑터의 연결·끊김·준비 상태 변화와 감시자의 `onChange` 때 `changed()`를 방송한다. `CodexControlDeps`의 `changed: () => void`로 받아 `setEnabled`가 저장 직후(종료를 기다리기 전)와 끝났을 때도 부른다
  - `config.json`의 `codex`가 있는데 객체가 아니면 409 `codex in config.json must be an object`. 문자열이 아닌 `command`는 없는 것으로 보고, 파일을 읽지 못하면 마지막으로 읽은 명령을 쓴다. 어느 경우에도 `GET /api/settings/features`는 200이다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `codex-supervisor.test.ts`: `'a clean exit is reported as ended until the next start'`, `'pid follows the current child'`, `'waitForExit resolves when a killed child exits'`(`kill()` 뒤 늦게 `exit`를 내는 가짜 자식, 이미 끝난 자식은 바로 끝남)
  - `codex-control.test.ts`(가짜 감시자): 상태 일곱 가지마다 하나씩. `'off then on while the adapter is stopping leaves exactly one adapter'`: `stop()`을 막은 채 `setEnabled(false)`, `setEnabled(true)`를 부르고 풀면 새로 시작된 감시자가 정확히 1개 살아 있고 `codex.enabled`가 true. `'the hub waits for an adapter that is stopping'`: 끄는 중 `stop()`을 부르면 종료 뒤에만 끝난다. `'a request queued behind the hub stop starts nothing'`: `stopping()`이 true가 된 뒤 차례가 온 켜기는 저장도 시작도 하지 않는다
  - `codex-control.test.ts`에 이어서: `stop()`을 막은 동안 `changed`가 불리고 상태가 `stopping`, 어댑터가 이미 끝난 상태에서 꺼도 `changed`가 불린다
  - `hub-features-codex.test.ts`: `'a malformed codex block is refused and still readable'`(`"codex": true` 켜기 409와 GET 200, `command: 5` GET 200), `'Codex turns on and off without a restart'`: `config.json`의 `codex`가 `{ command: 'C:/x/codex.exe', enabled: true }`로 바뀌고 가짜 감시자가 시작됨. 끄면 `enabled: false`이고 멈춤. `'a broken config starts nothing'`. `'an adapter connection tells the settings screen'`: `/ws/codex`로 `adapter_hello`(`ready: true`)를 보내면 `features_changed`가 오고 상태가 `running`
- [ ] **Step 2: 실행해 실패 확인** — 세 파일 실행, 새 테스트 FAIL
- [ ] **Step 3: 구현** — `HubServer.startCodexAdapter`의 감시자 생성을 `makeSupervisor` 기본값으로 옮긴다
- [ ] **Step 4: 실행해 통과 확인** — 세 파일과 `test/codex-shutdown.test.ts`, `test/hub-codex.test.ts`, `test/hub-stop.test.ts`, `test/codex-main-lock.test.ts` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(hub): start and stop the Codex adapter from the settings API"`

### Task 7: agy 연동 켜고 끄기

의존: Task 5

**Files:**
- Modify: `src/agy/install.ts`, `src/cli.ts` (`agyFromCli`), `src/hub/features.ts`, `src/shared/types.ts`
- Create: `test/hub-features-agy.test.ts` (포트 7944)
- Test: `test/agy-install.test.ts` (추가만)

**Interfaces:**
- Consumes: `findAgy`(Task 5), `resolveCliScript`의 경로 규칙(`src/hub/flows.ts`)
- Produces:
  - `install.ts`
    - `agySetup(files: AgyFiles): { state: 'on' | 'partial' | 'off' } | { state: 'unreadable'; file: string }`: MCP 서버 항목, 훅 세 이벤트(`SessionStart`·`PreInvocation`·`Stop`), 허용 규칙이 모두 있으면 `on`, 하나도 없으면 `off`, 나머지는 `partial`
    - `agyLaunch(baseDir: string): AgyLaunch | undefined`: `<baseDir>/../cli.js`, `<baseDir>/cli.js` 순서로 `cli.js`를 찾고, 같은 폴더의 `agy/hook.js`가 있어야 한다. `node`는 `process.execPath`
    - `agyFailure(result): string`: 지금 CLI의 두 문구(`Install claude-alarm globally first …`, `<file> is not valid JSON; nothing was changed.`). CLI와 허브가 함께 쓴다
    - `readAll`은 파일을 열지 못한 경우도 `{ bad: file }`로 돌려준다(지금은 예외가 그대로 나가 상태 읽기 전체가 실패한다)
  - `FeatureState.agy: { enabled: boolean; installed: boolean; setup: 'on' | 'partial' | 'off' | 'unreadable'; file?: string }`. `enabled`는 `setup === 'on'`
  - `FeatureOptions.agyFiles?`, `FeatureOptions.agyLaunch?`. `POST /api/settings/features/agy` `{ enabled }`
- 규칙: 켜기는 agy가 없으면 409 `agy is not installed on this PC`, `agyLaunch`가 없으면 409 `The claude-alarm build files were not found next to the hub`. `installAgy`·`uninstallAgy`의 거부는 409와 `agyFailure` 문구. 쓰기 예외는 409 `agy settings could not be changed: <이유>`이고, 앞의 파일이 이미 바뀌었을 수 있으므로 이때도 `changed()`를 부른다(상태는 `partial`로 보이고 다시 켜면 복구된다. 되돌리기는 만들지 않는다). 끄기는 agy가 없어도 된다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `agy-install.test.ts`: `agySetup`의 네 상태(설치 직후 `on`, 훅 하나만 지우면 `partial`, 다른 도구 항목만 있으면 `off`, 깨진 JSON이면 `unreadable`과 그 파일), `agyLaunch`의 두 배치(`dist/hub`, `dist`)와 `hook.js`가 없을 때 undefined
  - `hub-features-agy.test.ts`: `'agy turns on, repairs a partial setup and turns off, keeping other entries'`, `'agy that is not installed can only be turned off'`, `'an npx copy and a broken settings file are refused with the reason'`(파일 셋의 바이트 동일), `'a write that fails half-way is reported as partly set up'`: 두 번째 파일의 쓰기를 실패시키면 409, `features_changed`가 오고 상태가 `partial`
- [ ] **Step 2: 실행해 실패 확인** — 두 파일 실행, 새 테스트 FAIL
- [ ] **Step 3: 구현** — `agyFromCli`도 `agyLaunch(__dirname)`와 `agyFailure`를 쓴다. CLI의 출력 문구는 바꾸지 않는다
- [ ] **Step 4: 실행해 통과 확인** — 두 파일과 `test/agy-*.test.ts` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(hub): set agy up and take it out from the settings API"`

### Task 8: 로그인 상태

의존: Task 5

**Files:**
- Create: `src/hub/logins.ts`, `test/hub-logins.test.ts` (포트 7945)
- Modify: `src/hub/features.ts`, `src/shared/types.ts`

**Interfaces:**
- Produces:
  - `types.ts`: `type LoginState = 'in' | 'out' | 'missing' | 'unknown'`, `type LoginStates = Record<Ai, LoginState>`
  - `logins.ts`: `type LoginProbe = (command: string, args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>`, `readLogins(commands: Partial<Record<Ai, string>>, probe?: LoginProbe): Promise<LoginStates>`. 명령이 없는 AI는 `missing`. 허브가 넘기는 명령: codex는 `codex.command`가 설치돼 있으면 그것, 아니면 `codex`가 설치돼 있으면 `codex`(로그인 정보는 둘이 같은 `~/.codex`를 쓴다). claude는 PATH에서 `claude`를 찾았을 때, gemini는 `findAgy()`
  - `FeatureOptions.readLogins?: () => Promise<LoginStates>`. `GET /api/settings/logins` → `LoginStates`. 읽는 중에 온 요청은 같은 결과를 함께 기다린다
- 판정(2026-12-22 실측: codex·claude는 로그인·로그아웃 둘 다, agy는 로그인 상태와 `agy login --help`의 종료 코드 설명):

| AI | 명령 | `in` | `out` |
|---|---|---|---|
| codex | `codex login status` | 종료 코드 0 | 출력(stdout·stderr)에 `Not logged in` |
| claude | `claude auth status` | stdout JSON의 `loggedIn: true` | `loggedIn: false`(종료 코드 1이어도 JSON이 나온다) |
| gemini | `agy login --status` | 종료 코드 0 | 종료 코드 1 |

- 나머지는 모두 `unknown`이다(시간 초과, 옛 버전의 종료 코드 2, 해석 실패). 계정 이메일은 응답에도 로그에도 남기지 않는다
- 기본 probe: `resolveCommand`로 `.cmd`를 가려 실행하고 `windowsHide: true`, 제한 시간 10초, stdin은 닫는다

- [ ] **Step 1: 실패하는 테스트 작성**: 가짜 probe로 위 표의 각 칸, `unknown` 세 경우, `missing`. 한 AI의 probe가 던져도 나머지 결과가 나온다. `'two requests share one read'`. `'the reply carries no account details'`: stdout에 이메일을 넣어도 응답이 `{ claude, codex, gemini }` 상태 문자열뿐이다. `'logins are refused to a remote dashboard'` 403
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/hub-logins.test.ts`
- [ ] **Step 3: 구현** — 위 표대로
- [ ] **Step 4: 실행해 통과 확인** — PASS, `npx tsc --noEmit` 0. 이어서 실제 CLI로 `readLogins`를 한 번 실행해 이 PC에서 셋 다 `in`인지 보고서에 적는다(읽기만 하는 명령)
- [ ] **Step 5: 커밋** — `git commit -m "feat(hub): report whether codex, claude and agy are signed in"`

### Task 9: 설정 화면 틀과 Webhook·Telegram 이동

의존: Task 1, Task 4

**Files:**
- Modify: `src/dashboard/index.html`
- Create: `test/dashboard-settings.test.ts`

**Interfaces:**
- Consumes: `hub_info`의 `feature_settings`(Task 4), Task 1의 409 응답
- Produces(모두 `index.html`):
  - `// --- settings helpers ---` … `// --- end settings helpers ---` 블록(vm으로 테스트): `settingsPane(wanted, canConfigure)`: `features`는 `canConfigure`일 때만, 허용되지 않거나 값이 없으면 `canConfigure ? 'features' : 'webhook'`
  - `currentView()`: `'dashboard' | 'flow' | 'settings'`, `showView(next)`: 성공하면 true. 지금 화면이 Flow이면 `flowCanClose`에 먼저 묻고, false면 그대로 둔다. `setFlowOpen`을 대신한다
  - `showSettingsPane(name)`, `state.canConfigure`, `<div id="paneFeatures">`(내용은 Task 10)
- 화면:
  - 머리글의 톱니바퀴: `title="Settings"`, 열려 있으면 `active`. 다시 누르면 대시보드로 돌아간다. Flow 버튼도 같은 방식이다. body 클래스 `flow-open`·`settings-open`은 동시에 붙지 않는다
  - `#settingsView`: 왼쪽 메뉴 `← Dashboard`, `Features`, `Webhook`, `Telegram`, 오른쪽에 고른 칸. 본문 최대 폭 600px. 768px 이하에서는 메뉴가 위쪽 가로줄이 되고 본문만 세로로 스크롤된다. 메뉴는 `button`이고 고른 것에 `aria-current="page"`
  - `state.canConfigure`가 아니면 `Features` 메뉴를 숨긴다. Features를 보는 중에 권한이 없어지면(다시 연결) Webhook으로 옮긴다
  - Webhook·Telegram의 안쪽 마크업과 id는 그대로 옮긴다. `.token-form input`·`.token-form button`에 기대던 모양은 `.settings-form`에 같은 규칙을 줘 유지한다. `#settingsOverlay`와 모달 탭 코드는 지운다
  - 설정 화면을 열 때 지금처럼 두 값을 읽는다. 읽지 못하면 그 칸에 오류를 보이고 Save를 비활성으로 둔다(지금은 빈 목록이 보이고, 그대로 저장하면 웹훅이 지워진다)
  - Save 뒤에도 화면에 머물고 `Saved` 또는 서버의 오류 문구를 보인다. 웹훅용 `#webhookStatus`를 새로 두고, 텔레그램은 `#tgStatus`를 쓴다
  - Cancel은 저장된 값을 다시 읽어 입력을 되돌린다. 텔레그램은 입력하던 토큰도 되돌리고 단계도 다시 정한다
  - `$('#tgSave').addEventListener`와 `// Refresh relative times` 사이 구간은 기존 테스트가 찾으므로 두 문자열과 순서를 지킨다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `settingsPane`: `('features', false)` → `webhook`, `(undefined, true)` → `features`, `('telegram', false)` → `telegram`
  - `showView`(가짜 `document.body.classList`와 `$`): dashboard → flow → settings에서 `flowCanClose`가 false면 `flow` 유지, true면 `settings-open`만 남음. 설정에서 톱니바퀴를 다시 누르면 `dashboard`
  - Webhook 읽기 실패 → Save가 비활성이고 `POST`가 나가지 않음. 저장 409 → `#webhookStatus`에 서버 문구. 저장 성공 → 화면이 `settings`에 남음. Cancel → `GET /api/webhooks`를 다시 부르고 목록이 저장된 값
  - HTML에 `settingsOverlay`가 없고 `id="settingsToggle"`의 title이 `Settings`
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/dashboard-settings.test.ts`
- [ ] **Step 3: 구현** — 위 화면대로
- [ ] **Step 4: 실행해 통과 확인** — `test/dashboard-*.test.ts`, `test/telegram-settings.test.ts` PASS
- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): turn the notification settings dialog into a settings screen"`

### Task 10: Features 화면

의존: Task 6, Task 7, Task 8, Task 9

**Files:**
- Modify: `src/dashboard/index.html`
- Test: `test/dashboard-settings.test.ts` (추가)

**Interfaces:**
- Consumes: `FeatureState`·`LoginStates`와 Task 4~8의 경로, `features_changed`
- Produces: 도우미 블록의 `featureView(features, logins, busy)`: 행마다 `{ on, disabled, note }`를 돌려주는 순수 함수. `busy`는 응답을 기다리는 행의 `Map<행 이름, 누른 값(boolean)>`이고, 그 안에 있는 행의 `on`은 읽은 상태와 상관없이 누른 값이다
- 문구(설명 뒤에 ` · `로 상태를 잇는다):

| 행 | 설명 | 상태·이유 |
|---|---|---|
| Codex (GPT) | `Show Codex chats on the dashboard` | `off` `Off`, `running` `Running`, `waiting` `Waiting for Codex`, `stopping` `Stopping…`, `stopped` `Stopped. Turn it off and on to start it again`, `external` `Running outside the hub (claude-alarm codex start)`, `not_found` `Codex was not found on this PC`. 로그아웃이면 `Not signed in: run codex login` |
| Gemini (agy) | `Show agy windows on the dashboard` | `Restart open agy windows after changing`. 미설치 `agy is not installed on this PC`(이때 `partial`이면 뒤에 `. Run claude-alarm agy uninstall to remove what is left`를 붙인다), `partial` `Partly set up. Turn it on to repair`, `unreadable` `<file> can't be read as JSON. Fix the file first`. 로그아웃이면 `Not signed in: run agy login` |
| Flow | `Run multi-step work from the dashboard` | |
| Models in Flow (GPT, Gemini) | `Claude is always available` | 미설치 `GPT is not installed`·`Gemini is not installed`. Claude 로그아웃이면 `Claude is not signed in: run claude auth login`, 없으면 `Claude Code was not found on this PC` |
| Repositories | | 비어 있으면 `No repositories yet. Add one to start a flow.` 입력칸 자리표시 `C:\path\to\git\repo`, 버튼 `Add`·`Remove` |
| Allow implementation (full access) | `Agents run commands without asking and can change files outside the worktree` | |

- 규칙:
  - 스위치는 `<button role="switch" aria-checked>`이고 행 이름을 `aria-label`로 갖는다. 비활성 조건: 상태를 아직 읽지 못함, `configProblem`, 그 행이 `busy`, 미설치이면서 꺼져 있음(Models와 agy), agy `unreadable`
  - `configProblem`이 있으면 위에 `<문구>. Nothing is saved until the file is fixed.`를 보이고 모든 스위치와 저장소 버튼을 비활성으로 둔다
  - 행 구조와 입력칸은 HTML에 고정해 두고 상태는 속성·글자만 바꾼다. `innerHTML`로 다시 그리는 것은 저장소 목록뿐이다. 경로는 `esc`를 거치고, 목록 항목의 `title`에 id를 보인다
  - 누르면: 행을 `busy`로 → POST → 성공이든 실패든 `GET /api/settings/features`를 다시 읽고 → 그 GET이나 그보다 나중에 보낸 GET의 응답이 화면에 반영됐을 때 `busy` 해제(내 GET이 더 나중 GET에 밀려 버려졌으면 나중 것이 올 때까지 유지한다). 가장 나중에 보낸 GET이 실패하면 `busy`를 풀고 `Connection error`를 보이며 마지막으로 읽은 상태를 남긴다. 실패하면 행 아래에 서버의 `error`를 보이고(연결 실패는 `Connection error`), 같은 행을 다시 누르면 지운다. GET은 보낸 순서의 번호를 붙여 가장 나중에 보낸 것만 반영하고, `busy`인 행은 해제될 때까지 누른 값으로 보인다
  - 전체 권한을 켤 때만 `confirm('Allow implementation with full access?\n\nImplementation agents run commands without asking and can change files outside the worktree.')`. 취소하면 요청하지 않는다. 승인하면 `confirmed: true`를 보낸다
  - 저장소는 Add 버튼이나 Enter(`isComposing`이 아닐 때)로 추가하고, 성공했을 때만, 그리고 입력칸의 값이 보낸 값과 같을 때만 비운다. 저장소 요청이 진행 중이면 Add·Remove를 비활성으로 두고 Enter를 무시한다
  - Flow를 끌 때, 숨은 Flow 화면에 저장하지 않은 편집이 있으면 `flowCanClose`로 먼저 확인한다
  - Features를 열 때, 창이 다시 포커스를 받을 때, 다시 연결될 때 `GET /api/settings/features`와 로그인 상태를 둘 다 읽는다. `features_changed`는 Features가 보일 때만 상태를 다시 읽는다. 숨은 동안 알림이 온 뒤 다시 열면 새 상태가 보이는지 테스트한다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `featureView`: 표의 Codex 상태 일곱 가지, 로그아웃 문구, agy 네 상태와 미설치(켜져 있으면 끌 수 있음), 미설치 모델(꺼짐이면 비활성, 켜져 있으면 활성), `configProblem`이면 전부 비활성, Flow가 꺼져 있으면 하위 행 없음
  - 가짜 `fetch`로 흐름 확인: `'an older read never replaces a newer one'`(먼저 보낸 GET이 늦게 도착), `'a switch does not flip back while a newer read is pending'`(POST 뒤의 GET이 더 나중 GET에 밀려 버려져도 나중 GET이 올 때까지 누른 값 유지), `'a push during the request keeps the pressed value'`(POST가 끝나기 전에 `features_changed`로 읽은 새 상태가 반영돼도 누른 값 유지), `'a refused switch goes back and shows the reason'`(409), `'a push while typing keeps the path in the box'`(`features_changed` 뒤 입력칸 값과 요소가 같음), `'full access asks first'`(`confirm` false → 요청 0번, true → 본문 `{ enabled: true, confirmed: true }`), `'a refused repository stays in the box'`
  - `<img onerror>`가 든 경로가 목록에 글자로 나온다
- [ ] **Step 2: 실행해 실패 확인** — `test/dashboard-settings.test.ts`의 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 규칙대로
- [ ] **Step 4: 실행해 통과 확인** — `test/dashboard-*.test.ts` PASS
- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): switch Codex, agy and Flow on and off in the settings screen"`

### Task 11: Flow 화면이 설정 변경을 따라가기

의존: Task 2, Task 5, Task 9

**Files:**
- Modify: `src/dashboard/flow.html`, `src/dashboard/index.html`
- Test: `test/dashboard-flow.test.ts`, `test/dashboard-settings.test.ts` (추가)

**Interfaces:**
- Consumes: `hub_info`, `flow_config`(Task 4·5), `showView`(Task 9). 꺼진 AI의 이유는 Task 2의 `reasons`·`preflight`로 이미 보이므로 새로 그리지 않는다
- Produces:
  - `flow.html` 도우미: `flowOffChange(wasOff, features)` → `'off' | 'on' | null`, `settingsHints(meta, defs)` → 문구 배열. `window.flowHasUnsaved()` → boolean(묻지 않고 답만 한다)
  - `index.html`: `window.openFeatureSettings()`: 설정 화면의 Features로 옮긴다. `window.canOpenFeatureSettings()`: `state.canConfigure`를 돌려준다
- 규칙:
  - `flow_config`를 받으면 `loadMeta()`로 다시 읽는다. `loadMeta`에 `loadDefs`의 `defsSeq` 같은 순서 번호를 두어 가장 나중에 보낸 요청의 응답과 오류만 반영하고, Flow가 꺼지거나 켜지면 번호를 올려 그 전 요청의 결과를 버린다. 켜짐·꺼짐 때 올리는 번호는 `loadDefs`·`loadRuns`·`loadDetail`도 함께 확인하고, 꺼진 동안 난 실패는 버린다(꺼진 허브에 다시 연결된 `/flow` 탭이 꺼짐 알림 옆에 `Not found`를 보이지 않게). 편집 중이어도 도식과 입력은 지금 규칙대로 그대로 남는다
  - `flow`가 빠진 `hub_info`를 받으면 알림 줄 맨 앞에 `Flow가 꺼졌습니다. 대시보드의 Settings > Features에서 다시 켤 수 있습니다.`를 보이고, 저장하지 않은 편집이 있으면 `저장하지 않은 편집은 이 화면에 남아 있습니다.`를 덧붙인다. 실행·저장·삭제·대화 버튼과 승인·반려, 정지 처리(다시 시도·건너뛰기 등), 실행 취소, worktree 정리 버튼은 비활성으로 둔다. 다시 켜지면 알림을 지우고 meta·실행 목록·고른 실행을 다시 읽는다. 알림은 지금의 `#notice`에 넣는다(`.app`의 행 구성이 고정돼 있어 새 줄을 넣으면 다른 칸이 밀림)
  - 대시보드에서 Flow가 꺼졌을 때: 보고 있는 화면이 Flow이고 `flowHasUnsaved()`가 true면 iframe과 Flow 버튼을 남기고, 사용자가 Flow에서 나갈 때 마지막 `hub_info`에 `flow`가 없으면 지운다(그 사이 다시 켜졌으면 남긴다). 아니면 지금처럼 바로 지우고, Flow를 보던 중이면 대시보드로 옮긴다
  - `settingsHints`: 저장소가 없으면 `등록된 저장소가 없습니다. 설정 화면의 Repositories에서 추가하세요.` `defs.allowFullAccess`가 false이고 구현 단계가 있는 흐름이 있으면 `구현 단계가 있는 흐름을 실행하려면 설정 화면의 Allow implementation (full access)을 켜세요.`
  - 안내가 있거나 막힌 흐름이 있으면 `설정 열기` 버튼을 보인다. 부모 창의 `canOpenFeatureSettings()`가 true일 때만이고(같은 PC의 터널로 연 대시보드는 `flow`가 있어도 Features 권한이 없다)(`/flow`를 따로 연 탭에서는 글만), 부모 접근 예외는 버튼 없음으로 본다
  - 구현 노드의 "작업폴더 전체 권한" 설명을 `설정 화면의 Allow implementation (full access) 하나로 모든 구현 단계에 걸립니다.`로 바꾼다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flowOffChange`: 켜짐 유지 null, 켜짐 → 없음 `off`, 꺼짐 → 있음 `on`, 꺼짐 유지 null
  - `settingsHints`: 저장소 없음, 전체 권한 꺼짐, 구현 단계가 없는 흐름만 있을 때 전체 권한 안내 없음, 둘 다 해당 없음이면 `[]`
  - `handleMessage`: `flow_config`가 `loadMeta`를 한 번 부름. 두 번의 읽기가 뒤바뀐 순서로 도착해도 나중 요청의 값이 남음. 꺼지기 전에 보낸 요청의 늦은 실패가 다시 켠 뒤 오류로 보이지 않음. `off` 뒤 실행 버튼과 승인 대기 화면의 승인·반려 버튼이 비활성이고, 꺼진 허브에 다시 연결돼 난 404가 오류로 보이지 않고 편집 상태가 그대로
  - `index.html`: Flow를 보는 중 꺼짐 + 편집 있음 → iframe 유지, 이어서 나가면 제거. 꺼짐 → 켜짐 → 나가기이면 버튼과 iframe이 남음. 편집 없음 → 바로 제거하고 `dashboard`. 설정 화면에서 껐으면 화면이 `settings`로 남음
- [ ] **Step 2: 실행해 실패 확인** — 두 파일의 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 규칙대로
- [ ] **Step 4: 실행해 통과 확인** — `test/dashboard-*.test.ts` PASS
- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): keep open Flow screens in step with the settings and point to them"`

### Task 12: README와 실제 화면 확인

의존: Task 1~11

**Files:**
- Modify: `README.md`

- [ ] **Step 1: README 고치기**
  - `## Dashboard` 아래에 `### Settings` 절: 세 메뉴, Features의 스위치가 하는 일, 허브 재시작 없이 적용됨, 허브 PC에서 연 대시보드에서만 보임(`http://localhost:7900`이나 `http://127.0.0.1:7900`으로 열어야 하고, 터널·프록시·다른 PC에서는 안 보임), 구현 전체 권한의 뜻과 기본값 꺼짐
  - Codex 절과 agy 절: 설정 화면에서 켜는 방법을 먼저 적고 CLI를 남긴다. `codex stop` 뒤에는 설정에서 껐다 켜도 다시 시작된다고 고친다. Webhook·Telegram의 `⚙ Settings` 안내는 새 메뉴 이름에 맞춘다
- [ ] **Step 2: 전체 확인** — `npm test` 전부 PASS, `npx tsc --noEmit` 0, `npm run build` 성공
- [ ] **Step 3: 격리된 허브를 띄워 화면 확인** — 새 임시 폴더를 `HOME`·`USERPROFILE`로 두고, 그 안의 `.claude-alarm/config.json`에 포트 7949, 테스트용 토큰, 알림 꺼짐, `"codex": { "enabled": false, "command": "<임시 폴더>/no-codex.exe" }`를 적은 뒤 `node dist/hub/server.js`를 실행한다. 허브의 `PATH`는 node·git·Windows 시스템 폴더와 임시 `bin` 폴더만 남기고, 그 `bin`에 가짜 `claude.cmd`(`auth status`에 `{"loggedIn":true}`)와 가짜 `agy.cmd`(`login --status`는 종료 코드 0, 그 밖에는 `{}` 출력)를 둔다. `CLAUDE_ALARM_AGY_COMMAND`는 그 `agy.cmd`로 정한다. 그래서 실제 AI CLI는 실행되지 않는다. 브라우저는 `http://localhost:7949/?token=<테스트 토큰>`으로 열어 로그인 쿠키를 받고, 저장소는 임시 폴더에 `git init`과 커밋 하나로 만든다. 실제 `~/.claude-alarm`, `~/.gemini`, 7900 허브는 건드리지 않는다. 브라우저에서 확인하고 화면을 저장한다
  - 목업과 비교: 넓은 화면, 폭 390px, 밝은 테마·어두운 테마
  - 처음 상태(`flow` 키 없음)에서 Flow 켜기 → 버튼이 바로 생김 → 저장소 추가 → Flow에서 저장소가 골라짐 → 전체 권한이 꺼져 있다는 안내와 `설정 열기`
  - Codex 켜기 → `Codex was not found on this PC`. agy 켜기·끄기 → 임시 폴더의 `.gemini` 세 파일에 claude-alarm 항목이 생기고, 끄면 그 항목이 사라짐(빈 파일과 `.bak`은 남을 수 있음)
  - Flow에서 편집을 시작한 채 톱니바퀴 → 확인 창. 다른 탭에서 연 `/flow`가 꺼짐·켜짐을 따라감
  - 설정 화면을 연 채 `config.json`을 깨뜨리고 다시 열기 → 오류가 보이고 파일이 그대로
  - 브라우저 네이티브 확인 창은 자동화를 멈추게 하므로, 자동화로 확인할 때는 페이지의 `confirm`을 먼저 바꿔 둔다
- [ ] **Step 4: 정리** — 띄운 허브를 그 PID로 끝내고, 임시 폴더를 지우고, 남은 프로세스가 없는지 확인한다
- [ ] **Step 5: 커밋** — `git commit -m "docs: describe the settings screen"`

실제 Codex 어댑터의 시작·중지(`Running`, `codex stop` 뒤 `Stopped`, 외부 어댑터)와 실제 agy 창 표시는 격리 환경에서 확인할 수 없다. 배포 뒤 테스트 문서로 넘긴다. 버전 올리기와 npm 배포는 이 계획에 넣지 않는다.
