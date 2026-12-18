# 워크플로우 화면 1단계(엔진과 대화) 구현계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 웹 새 탭에서 흐름(프리셋 2개)을 골라 작업을 실행하면, 허브가 6종 단계를 차례로 돌리고 사람 확인에서 멈추는 엔진과 최소 화면을 만든다.

**Architecture:** 허브 안에 `src/flow/`(정의 검증·정의 카탈로그·실행 상태 저장·단계 실행기·엔진)를 두고, `src/hub/flows.ts`의 `FlowManager`가 HTTP·WebSocket·CLI를 중계한다. 화면은 `index.html`과 별도 파일(`src/dashboard/flow.html` + 노드 에디터 라이브러리)로 탭을 열 때 불러온다. 담당 AI는 `runCodexTask`·`runGeminiTask`를 직접 부르고 Claude만 `claude -p` 프로세스다.

**Tech Stack:** TypeScript(ESM, tsup), `node:test` + tsx, `ws`, 노드 에디터 라이브러리 1개(Task 1에서 고름).

**Spec:** `Projects/claude_alarm/docs/tasks/2026-12-18-워크플로우-화면-설계.md` (볼트). 설계의 "단계로 나눠 짓기" 1단계만 이 계획이 다룬다. 2단계(노드 편집·저장한 흐름 쓰기·구현 "동시에"·flow 방식 프리셋)와 3단계(다듬기)는 1단계 병합 뒤 별도 계획으로 쓴다.

## Global Constraints

- 탭·API는 설정 `flow.enabled`(기본 false)로 켠다. 첫 버전은 브랜치에서 로컬 빌드로만 쓰고 npm에 올리지 않는다(`package.json`의 `files`는 건드리지 않는다 — 설계 121행)
- 기존 npm 사용자에게 새 탭이 보이거나 추가 요청이 생기면 안 된다. 탭은 대시보드 소켓이 받은 `hub_info.features`에 `'flow'`가 있을 때만 나타난다
- 새 API(`/api/flows/*`)·새 탭 파일·흐름 WebSocket 이벤트는 인증 + 로컬 접속(`isLocalRequest`) + `flow.enabled` 셋 다 필요하다. 원격에는 탭 파일도 안 준다. 순서는 인증(401) 먼저, 그다음 게이트(404)다. 예외는 `POST /api/shutdown`(인증 + 로컬, 플래그와 무관)
- `config.json`의 `flow`는 부분 JSON을 받는다(`{ "flow": { "enabled": true } }`만 있어도 된다). 정책으로 정규화할 때 빠진 목록은 빈 배열, 빠진 `allowFullAccessImplement`는 true
- 정의·실행 상태 파일: `~/.claude-alarm/flows/definitions.json`(1단계는 읽기만), `~/.claude-alarm/flows/runs/<runId>.json`(`RunStore` 폴더는 `path.join(FLOW_DIR,'runs')`). 쓰기는 허브만(CLI `flow list|status`는 허브에 연결할 수 없을 때만 파일을 읽는다)
- 단계 종류 6개: `chat`(대화) `write`(작성) `implement`(구현) `review`(리뷰) `approve`(사람 확인) `report`(보고). 담당 AI: `claude` `codex` `gemini`
- 연결 규칙(B): 단일 경로 + 리뷰/사람 확인의 `reject` 선만 되돌림. 고립·순환·갈래·합류·앞이 아닌 반려 대상은 저장·시작 때 거부
- 허용 조합 (담당 AI, 모델, effort)·대상 저장소·문서 저장 폴더는 `config.json`의 `flow` 허용 목록에서만 고른다. 클라이언트는 경로를 보내지 않고 목록의 ID만 보낸다. 프리셋·저장한 흐름은 한 카탈로그(`src/flow/catalog.ts`)가 같은 방법으로 풀어 메타데이터·검증·화면·실행 스냅샷이 같은 결과를 쓴다
- `chat`·`write`·`review`·`report` 단계에서 AI는 파일을 쓰지 않는다(허브가 결과를 문서 저장 폴더에 쓴다). `implement`만 실행의 worktree 안에서 쓴다. 지켜지는 걸 확인할 수 없는 (AI, 쓰기 여부) 조합은 시작·재개 전에 거부한다. 예외는 Codex 구현의 `--yolo`이고 `flow.allowFullAccessImplement`(기본 true)가 켜졌을 때만
- 한도: 단계·재시도·작업별 리뷰 직전마다 새로 읽는다(비동기). Gemini는 5시간 잔여 15% 미만이면 차단(주간 잔여 30% 미만은 `chat`만). Claude·Codex는 5시간 사용 80% 이상이면 차단. 창마다 따로 만료(`resetsAt <= now`)를 보고 만료된 창은 0%, 없는 창·읽기 실패는 "확인 불가"(막지 않음), `resetsAt: null`은 그대로 둔다
- 실패 시 동작: `ask`(기본) | `retry`(N회) | `skip`. 다른 AI로 대체 없음. `approve` 단계에는 skip 없음. 한도 차단·권한 검사 실패는 skip 금지. 다음 단계의 필수 입력이 없어지는 skip도 거부
- 사람 판단(승인·반려, 리뷰 재작업 소진의 진행·한 번 더, 원본 변경 뒤 계속)은 쿠키로 인증된 로컬 대시보드 WebSocket의 `flow_decision`으로만 받는다. Bearer·`?token=`으로 연결한 소켓과 HTTP·CLI는 거부한다
- 비동기 호출과 그 뒤의 쓰기는 시도 신원(`attemptId`)에 묶는다. 취소·종료·교체된 시도가 늦게 끝나도 산출물·대화 기록·진행을 만들지 않는다
- 프로세스는 `ProcessIdentity`(pid + 생성 시각)로 소유를 확인한 뒤에만 끝낸다. 이름으로 일괄 종료하지 않는다(메모리의 사고 기록)
- 주석은 영어로, 코드에서 역추론 안 되는 것만(글로벌 규칙)

## Review Focus

- 허브가 꺼져 있을 때 `flow start`: 허브를 새로 띄우지 않고 "허브가 꺼져 있다"고 알린다. 허브가 401·404를 돌려주면 꺼진 것으로 보지 않는다
- 플래그가 꺼진 허브: `/api/flows/*`는 404, 탭 파일 404, 소켓에 `'flow'` 기능 없음
- 같은 저장소(경로 별칭 포함)에서 실행 두 개 동시 시작: 첫 await 전에 예약하므로 두 번째는 409
- 리뷰 응답이 JSON 형식이 아니거나 `verdict`가 없을 때: 통과로 보지 않고 단계 실패
- 허브 재시작 직후 "진행"으로 남은 단계: `aborted`로 바뀌고, 이전 호출의 종료를 확인한 뒤에만 다시 시도를 연다(자동 재개 없음)
- 승인 요청이 옛 방문 번호·오래된 산출물 버전·이미 처리된 노드를 가리킬 때, 또는 토큰만으로 연결한 소켓에서 올 때: 거부하고 `flow_decision_result`로 알린다
- 취소 뒤 늦게 끝난 AI 호출: 산출물·대화·진행을 만들지 않는다
- 허용 목록이 비어 있을 때 실행 시작: 이유를 담아 거부(화면은 설정 안내)

## 파일 구조

| 파일 | 책임 |
|---|---|
| `src/flow/types.ts` | 정의·실행 상태·시도·일시정지·단계 설정 타입(모든 task의 공용 계약) |
| `src/flow/errors.ts` | `FlowError`(`bad_request`·`not_found`·`conflict`·`forbidden`) |
| `src/flow/paths.ts` | `containedRealPath`: realpath 기준 폴더 포함 검사(심볼릭·junction 포함), vendor·문서·CLI `--prior`가 함께 씀 |
| `src/flow/definition.ts` | `validateDefinition`: 연결 규칙(B)·조합·종류별 필수 항목 검사, `mainPath` |
| `src/flow/presets.ts` | 프리셋 둘("설계 후 바로 구현", "sdd 방식")의 틀(모델·effort 없음) |
| `src/flow/policy.ts` | `FlowPolicy`: 부분 `config.flow`를 정규화, 허용 조합·저장소·문서 폴더 |
| `src/flow/catalog.ts` | `FlowCatalog`: 프리셋 + `definitions.json`(`loadDefinitions`) 읽기, 정책으로 풀기(`resolveDefinition`), 사용 불가 이유 |
| `src/flow/run-store.ts` | 실행 상태 파일 읽기·쓰기(원자적, 복제본, `rev` 증가), 시작 때 복구 표시 |
| `src/flow/limits.ts` | `checkLimit`(창별 판단), `LimitReader` 계약 |
| `src/flow/tasks.ts` | 구현계획 문서에서 작업 목록 파싱·검증 |
| `src/flow/worktree.ts` | 실행마다 `flow/<runId>` worktree, 원본 지문, 커밋·diff 범위 |
| `src/flow/agents.ts` | `AgentRunner` 3종(codex·gemini·claude), 능력표 `AGENT_CAPS`, 종료 확인 `confirmEnded`·`endHandle` |
| `src/flow/steps.ts` | 종류별 실행기 6개 |
| `src/flow/engine.ts` | `FlowEngine`: 단계 순회·예약·되돌림·재시도·취소·일시정지·복구 |
| `src/hub/flows.ts` | `FlowManager`: 엔진 소유, HTTP 핸들러·입력 검사·WS 알림 |
| `src/hub/server.ts` | 라우트 연결, 정적 파일, 대시보드 `hub_info`, 종료 API |
| `src/hub/auth.ts` | `isCookieOnlyAuth`(쿠키로만 인증한 연결인지) |
| `src/codex/run.ts` | `readOnly`, `onTurn`, 결과의 `turnEnded` |
| `src/cli.ts` | `hub stop`이 종료 API를 거치게, `flow` 명령 연결 |
| `src/flow-cli.ts` | `claude-alarm flow start|status|list` |
| `src/dashboard/flow.html` (+ `src/dashboard/vendor/`) | 새 탭 화면 |
| `src/dashboard/index.html` | `hub_info` 처리, Flow 탭 버튼 |
| `test/flow-*.test.ts`, `test/hub-flow*.test.ts`, `test/dashboard-flow.test.ts` | 각 단계의 테스트 |

---

### Task 1: 설정·기능 표시·탭 파일 제공·라이브러리 고르기

**Files:**
- Modify: `src/shared/types.ts`(`AppConfig.flow`, `FlowConfigInput`), `src/shared/constants.ts`(`FLOW_DIR`, `FLOW_FEATURE='flow'`), `src/hub/server.ts`(`serveFlowAsset`, 대시보드 `hub_info`, `handleHttp`, 생성자 `options.flow`), `src/hub/auth.ts`(`isCookieOnlyAuth`), `package.json`(`build` 복사 단계만)
- Create: `src/flow/paths.ts`, `src/dashboard/vendor/<lib>/…`(라이브러리 파일), `src/dashboard/flow.html`(빈 틀)
- Test: `test/hub-flow-gate.test.ts`, `test/flow-paths.test.ts`

**Interfaces:**
- Produces: `FlowConfigInput = { enabled?: boolean; combos?: unknown; repos?: unknown; docDirs?: unknown; allowFullAccessImplement?: unknown }`(설정 파일 그대로, 정규화는 Task 3); `AppConfig.flow?: FlowConfigInput`; 상수 `FLOW_DIR = path.join(CONFIG_DIR,'flows')`, `FLOW_FEATURE`
- Produces(paths.ts): `containedRealPath(root:string, target:string, opts:{ mustExist:boolean }): string|null` — `root`와 대상(없으면 부모)을 `fs.realpathSync.native`로 풀고 `path.relative`가 `..`로 시작하거나 절대 경로면 `null`. Windows는 대소문자 무시 비교
- Produces(auth.ts): `isCookieOnlyAuth(req:RequestLike, token:string|undefined): boolean` — 토큰이 있고, `ca_session` 쿠키가 맞고, `Authorization` 헤더와 `?token=`이 둘 다 없을 때만 참
- Produces(server.ts): 생성자 `options.flow?: { isLocalRequest?: (req)=>boolean; assetDir?: string }`(시험 주입용, Task 10이 항목을 더한다). 대시보드 소켓마다 `{ isLocal:boolean; cookieOnly:boolean }`를 기억한다
- Produces: HTTP `GET /flow` → `flow.html`, `GET /flow/vendor/*` → 라이브러리 파일

- [ ] **Step 1: 라이브러리 고르기.** 조건(프레임워크 불필요, 저장소에 넣을 수 있음, CDN 금지, 라이선스 호환)으로 후보(예: Drawflow)를 npm에서 받아 라이선스·크기·읽기 전용 모드·노드 HTML 지정·연결선 라벨 가능 여부를 확인한다. 고른 이유를 이 계획의 맨 아래 "결정 기록"에 두 줄로 쓴다. 조건을 못 채우면 멈추고 사용자에게 묻는다
- [ ] **Step 2: 실패하는 테스트 작성** — `hub-flow-gate.test.ts`(모든 요청에 인증 헤더를 붙이고, (c)만 뺀다): (a) `flow.enabled` 꺼짐: `GET /flow` 404, `/api/flows/runs` 404, 대시보드 소켓이 받은 `hub_info.features`에 `'flow'` 없음 (b) 켜짐 + 로컬: `/flow` 200 `text/html`, 정상 vendor 파일 200 + 확장자별 `Content-Type`(`.js` `text/javascript`, `.css` `text/css`), 기능에 `'flow'` 있음, 채널 소켓(`/ws/channel` 등록 뒤)의 `hub_info`에는 `'flow'`가 없고 기존 기능은 그대로 (c) 인증 없는 `/flow` 401(플래그와 무관하게 인증이 먼저) (d) `options.flow.isLocalRequest`가 거짓을 돌려주면 켜져 있어도 `/flow` 404, 소켓 기능에 `'flow'` 없음 (e) vendor 핸들러까지 닿는 순회: `/flow/vendor/..%5c..%5cconfig.json`·`/flow/vendor/%2e%2e%5cflow.html` 404, 잘못된 퍼센트 인코딩(`/flow/vendor/%E0%A4%A`) 404(500 아님), vendor 폴더 안에 바깥을 가리키는 junction(`options.flow.assetDir`로 임시 폴더 사용)을 두고 그 안 파일 요청 404. `../`·`%2e%2e/`는 WHATWG URL 파서가 라우팅 전에 정규화해 vendor 핸들러에 닿지 않으므로 그 경우는 `flow-paths.test.ts`에서 `resolveVendorPath(root, rest)`를 직접 불러 확인한다 (f) 기존 초기 메시지 순서(`sessions_list` 바로 뒤 `permission_pending` — `test/hub-permission-choices.test.ts:167`)가 유지되고 `hub_info`는 초기 메시지들 뒤에 온다. `flow-paths.test.ts`: `containedRealPath`가 안쪽 파일·없는 새 파일(부모 기준)은 통과, `..`·다른 드라이브·바깥 junction은 `null`
- [ ] **Step 3: 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/hub-flow-gate.test.ts test/flow-paths.test.ts` → FAIL
- [ ] **Step 4: 구현** — 위 타입·상수 추가. `HubServer`가 `config.flow?.enabled === true`를 `this.flowEnabled`로 둔다. `handleHttp`에서 `/flow`·`/flow/vendor/*`·`/api/flows/*` 분기는 기존 `authorized` 검사(401) 뒤에 두고, 꺼짐이거나 로컬이 아니면 404. `serveFlowAsset`: `url.pathname`의 나머지를 안전하게 `decodeURIComponent`(실패하면 404), 디코딩 결과에 `\`·NUL·`..` 조각·절대 경로가 있으면 404, `containedRealPath(vendorRoot, …, {mustExist:true})`가 `null`이면 404, 확장자 표(`.html .js .css .svg .json .woff2`)에 없으면 404, 응답에 `X-Content-Type-Options: nosniff`. 파일 위치 후보는 `serveDashboard`와 같은 방식(dist/dashboard, src/dashboard)이고 `options.flow.assetDir`가 있으면 그것만 쓴다. **대시보드 소켓은 지금 `hub_info`를 받지 않는다**(`sendHubInfo`는 `server.ts:726-728`, 채널 등록 `server.ts:557`에서만 부른다). `wssDashboard`의 `connection` 핸들러를 `handleDashboardConnection(ws, req)`로 바꾸고, 기존 초기 메시지(`sessions_list`…`workflows_list`)를 보낸 뒤 `{ type:'hub_info', features:[...HUB_FEATURES, ...(flowEnabled && isLocal ? [FLOW_FEATURE] : [])] }`를 보낸다. 채널 소켓의 `sendHubInfo`는 그대로 둔다. 소켓별 `{ isLocal, cookieOnly: isCookieOnlyAuth(req, this.token) }`를 `Map`에 기억한다(Task 10이 흐름 이벤트 거르기와 결정 인증에 쓴다). `package.json` build 복사 단계에 `fs.copyFileSync`로 `flow.html`, `fs.cpSync(src/dashboard/vendor, dist/dashboard/vendor, {recursive:true})`를 더한다. `files`는 건드리지 않는다(이미 `dist`가 들어 있고, 배포 범위는 설계 121행대로 배포 때 정한다)
- [ ] **Step 5: 통과 확인** — 같은 명령 → PASS. `npm run build` 뒤 `node -e "for (const f of ['dist/dashboard/flow.html','dist/dashboard/vendor']) if (!require('fs').existsSync(f)) { console.error('missing', f); process.exit(1) }"`로 복사 확인(PowerShell·Git Bash 모두 동작)
- [ ] **Step 6: Commit** — `feat(flow): config flag, local-only flow tab asset route`

### Task 2: 타입·정의 검증·프리셋

**Files:**
- Create: `src/flow/types.ts`, `src/flow/errors.ts`, `src/flow/definition.ts`, `src/flow/presets.ts`
- Test: `test/flow-definition.test.ts`

**Interfaces:**
- Produces(types.ts): `StepKind = 'chat'|'write'|'implement'|'review'|'approve'|'report'`; `Ai = 'claude'|'codex'|'gemini'`; `OnFail = {mode:'ask'} | {mode:'retry'; times:number} | {mode:'skip'}`; `StepNode = { id:string; kind:StepKind; label:string; x:number; y:number; ai?:Ai; model?:string; effort?:string; instruction?:string; onFail?:OnFail; write?:{ plan:boolean }; implement?:{ mode:'sequential'; reviewEach?:{ ai:Ai; model?:string; effort?:string; maxRework?:number } }; review?:{ maxRework?:number; reworkTo:string }; approve?:{ reworkTo:string } }`; `Edge = { from:string; to:string; kind:'next'|'reject' }`; `FlowDefinition = { id:string; name:string; preset:boolean; nodes:StepNode[]; edges:Edge[] }`; `PlanTask = { id:string; title:string; body:string; done:string }`
- Produces(errors.ts): `class FlowError extends Error { constructor(code:'bad_request'|'not_found'|'conflict'|'forbidden', message:string) }`
- Produces(definition.ts): `validateDefinition(def:FlowDefinition, opts:{ mode:'template'|'runnable'; comboAllowed?:(ai:Ai, model:string, effort:string)=>boolean }): { ok:true; def:FlowDefinition } | { ok:false; errors:Array<{ code:DefErrorCode; nodeId?:string; message:string }> }` — `ok:true`의 `def`는 기본값을 채운 정규화본(`maxRework` 기본 2, `approve`·`report`의 AI 필드 제거). `DefErrorCode = 'duplicate_id'|'unknown_endpoint'|'no_start'|'multiple_start'|'no_end'|'multiple_end'|'orphan'|'cycle'|'branch'|'merge'|'reject_not_allowed'|'bad_reject'|'reject_mismatch'|'review_without_implement'|'plan_without_implement'|'combo_not_allowed'|'missing_field'|'bad_value'|'skip_not_allowed'`; `mainPath(def): string[]`(시작→종점 노드 id 순서, `next` 선만)
- Produces(presets.ts): `PRESETS: FlowDefinition[]` — `design-then-implement`: `chat`(claude) → `implement`(codex) → `review`(codex, `reworkTo:'implement'`) → `report`. `sdd`: `chat`(claude) → `plan`(write, claude, `write.plan:true`) → `approve`(`reworkTo:'plan'`) → `implement`(codex, `reviewEach:{ai:'codex'}`) → `final-review`(review, codex, `reworkTo:'implement'`) → `report`. 프리셋 노드에는 `ai`만 있고 모델·effort는 Task 3의 카탈로그가 허용 목록에서 채운다

- [ ] **Step 1: 실패하는 테스트** — 코드마다 정의 하나씩: 중복 id→`duplicate_id`, 없는 노드를 가리키는 선→`unknown_endpoint`, 시작(들어오는 `next` 없음)이 0개·2개→`no_start`·`multiple_start`, 종점 0개·2개→`no_end`·`multiple_end`, 고립 노드→`orphan`, `next`가 앞으로 돌아가면 `cycle`, 한 노드에서 `next` 둘→`branch`, 한 노드로 `next` 둘→`merge`, `write`에서 나가는 `reject`→`reject_not_allowed`, 한 리뷰의 `reject` 둘·뒤쪽 노드를 향한 `reject`·리뷰의 `reject`가 `chat`을 향함·사람 확인의 `reject`가 `report`를 향함→`bad_reject`, `review.reworkTo`와 `reject` 선의 대상이 다르거나 한쪽만 있음→`reject_mismatch`, 구현 앞에 놓인 리뷰→`review_without_implement`, 뒤에 구현이 없는 `write.plan`→`plan_without_implement`, `maxRework` 6·-1·1.5와 `retry.times` 0→`bad_value`, `approve`의 `onFail:skip`→`skip_not_allowed`, `chat`에 `ai` 없음→`missing_field`, `runnable` 모드에서 모델·effort 없음(`reviewEach` 포함)→`missing_field`, `runnable`에서 허용 밖 조합(`reviewEach` 포함)→`combo_not_allowed`. `maxRework`를 빼면 정규화본에 2. 두 프리셋이 `template` 모드로 `ok:true`이고 `mainPath`가 위 순서와 같다
- [ ] **Step 2: 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-definition.test.ts` → FAIL(모듈 없음)
- [ ] **Step 3: 구현** — 위 시그니처대로. `next` 선으로 들어오고 나가는 수를 세어 시작·종점·갈래·합류를 먼저 보고, 시작에서 단일 경로를 따라가며 순환·고립을 찾는다. `reject` 선은 `review`·`approve`에서 노드당 최대 1개, 대상은 `mainPath`에서 앞에 있는 노드이고 리뷰는 `implement`, 사람 확인은 `chat|write|implement`만. 범위: `maxRework` 정수 0~5, `retry.times` 정수 1~5
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): definition types, validation (connection rule B), presets`

### Task 3: 허용 정책과 정의 카탈로그

**Files:**
- Create: `src/flow/policy.ts`, `src/flow/catalog.ts`
- Test: `test/flow-policy.test.ts`, `test/flow-catalog.test.ts`

**Interfaces:**
- Consumes: `FlowConfigInput`(Task 1), `Ai`·`validateDefinition`·`PRESETS`(Task 2)
- Produces(policy.ts): `class FlowPolicy { constructor(cfg: FlowConfigInput | undefined); comboAllowed(ai:Ai, model:string, effort:string): boolean; combosFor(ai:Ai): Array<{model:string;effort:string}>; defaultsFor(ai:Ai): {model:string;effort:string}|null; effortInModelName(ai:Ai, model:string, effort:string): boolean; repoPath(id:string): string|null; docDirPath(id:string): string|null; repoIds(): string[]; docDirIds(): string[]; isEmpty(): boolean; allowFullAccess(): boolean; problems(): string[] }`. `defaultsFor`는 목록에서 그 AI의 첫 조합
- Produces(catalog.ts): `loadDefinitions(file:string): { defs:FlowDefinition[]; errors:string[] }`(읽기 전용, 파일이 없으면 빈 목록, 깨진 항목은 `errors`에 넣고 건너뜀); `resolveDefinition(def:FlowDefinition, policy:FlowPolicy): { ok:true; def:FlowDefinition } | { ok:false; reasons:string[] }` — AI 노드와 `reviewEach`에서 모델·effort가 비면 `defaultsFor(ai)`로 채우고, 채운 결과를 `validateDefinition(…, {mode:'runnable', comboAllowed})`로 검사; `class FlowCatalog { constructor(deps:{ policy:()=>FlowPolicy; file:string }); list(): Array<{ id:string; name:string; preset:boolean; available:boolean; reasons:string[]; def:FlowDefinition }>; resolve(id:string): ReturnType<typeof resolveDefinition> }` — 프리셋과 저장한 흐름을 함께, 부를 때마다 현재 정책으로 푼다

- [ ] **Step 1: 실패하는 테스트** — policy: 목록 밖 조합 거부, 이름에 effort가 든 Gemini 모델(`gemini-4-neon-high`, effort `high`)은 목록의 이름 그대로만 통과하고 `effortInModelName` 참, 미지정 ID는 `null`, `cfg` 없음·`{enabled:true}`만 있음이면 목록이 모두 빈 배열·`isEmpty()` 참·`allowFullAccess()` true(`allowFullAccessImplement:false`면 false), 배열이 아닌 `combos`·필드가 빠진 항목·중복 ID는 버리고 `problems()`에 이유. catalog: 현실적인 허용 목록(claude·codex 각 한 조합)으로 두 프리셋이 `available`이고 모든 AI 노드와 `sdd`의 `reviewEach`에 모델·effort가 채워짐, codex 조합이 없으면 두 프리셋이 `available:false`이고 이유에 "codex", `definitions.json`의 저장 흐름이 목록에 `preset:false`로 나옴, 파일이 없거나 깨지면 프리셋만 나옴
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 순수 클래스·함수. 경로는 `path.resolve`로 정규화해 저장(실제 저장소 식별은 Task 9의 예약이 realpath로 한다)
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): allow-list policy and definition catalog`

### Task 4: 실행 상태 저장소

**Files:**
- Create: `src/flow/run-store.ts`
- Test: `test/flow-run-store.test.ts`

**Interfaces:**
- Consumes: `FlowDefinition`·`PlanTask`(Task 2), `writeJsonAtomic`/`readJsonObject`(`src/shared/json-file.ts`), `isSafeId`(`src/shared/control-protocol.ts`), `ProcessIdentity` 모양(`src/codex/transport.ts:70`)
- Produces(types.ts에 추가):
  - `StepStatus = 'pending'|'running'|'awaiting'|'done'|'failed'|'skipped'|'cancelled'|'aborted'|'limit_wait'`; `RunStatus = 'running'|'awaiting'|'done'|'failed'|'cancelled'|'aborted'`
  - `AgentHandle = { kind:'process'; pid:number; creationTime:string|null } | { kind:'codex-turn'; threadId:string; turnId:string }`
  - `LimitSnapshot = { ai:Ai; model:string; readAt:number; limits:AgentLimits|null; error?:string }`
  - `Attempt = { no:number; id:string; ai?:Ai; model?:string; effort?:string; taskId?:string; startedAt:number; endedAt?:number; outcome?:'completed'|'failed'|'interrupted'|'timedOut'|'stale'; error?:string; handles:AgentHandle[]; termination:'n/a'|'running'|'confirmed'|'unconfirmed'; checkpoint:{ headBefore?:string; commits:string[]; artifactIds:string[] }; limitBefore?:LimitSnapshot; limitAfter?:LimitSnapshot }`
  - `Pause = { visit:number } & ({ kind:'chat' } | { kind:'approve'; artifactId:string; artifactVersion:number; tasks?:PlanTask[] } | { kind:'limit_wait'; ai:Ai; reason:string; threshold:string; resetsAt:number|null } | { kind:'repo_changed'; before:string; after:string } | { kind:'review_exhausted'; findings:ReviewFinding[]; reworkCount:number; maxRework:number; taskId?:string } | { kind:'failure'; error:string; permission?:boolean } | { kind:'recovery'; reason:string })` — `ReviewFinding = { severity:'critical'|'important'|'minor'; title:string; detail:string; file?:string }`
  - `ArtifactRecord = { id:string; nodeId:string; version:number; file:string; kind:'doc'|'plan'|'report'|'prior'; active:boolean; tasks?:PlanTask[]; createdAt:number }`
  - `StepState = { nodeId:string; status:StepStatus; attempts:Attempt[]; currentAttemptId?:string; reworkCount:number; threadRef?:{ ai:Ai; id:string }; pause?:Pause; retryBlockedReason?:string; startedAt?:number; endedAt?:number }`
  - `FlowRun = { id:string; rev:number; defId:string; defName:string; definition:FlowDefinition; instruction:string; repoId:string; repoKey:string; docDirId:string; baseCommit?:string; worktree?:string; branch?:string; status:RunStatus; current:string|null; steps:Record<string,StepState>; artifacts:ArtifactRecord[]; chat:Array<{ nodeId:string; role:'user'|'ai'; text:string; at:number; attemptId:string }>; decisions:Array<{ nodeId:string; visit:number; action:string; artifactVersion?:number; comment?:string; reworkTo?:string; active:boolean; at:number }>; pauseSeq:number; busy?:{ kind:string; nodeId:string; attemptId?:string }; createdAt:number; updatedAt:number; finishedAt?:number }` — `finishedAt`이 있으면 끝난 실행이다(완료·취소·사용자 중단). 재시작 복구로 `aborted`가 된 실행은 `finishedAt`이 없고 사용자의 선택을 기다린다
- Produces: `class RunStore { constructor(dir:string); create(run:FlowRun): FlowRun; get(id:string): FlowRun|null; list(): FlowRun[]; update(id:string, mutate:(r:FlowRun)=>void): FlowRun; markInterrupted(): FlowRun[] }`

- [ ] **Step 1: 실패하는 테스트** — `create`→`get` 왕복, `get`·`list`가 돌려준 객체를 고쳐도 저장소 값이 안 바뀜(복제본), `update`마다 `rev`가 1씩 늘고 `updatedAt` 갱신, `mutate`가 던지거나 쓰기가 실패하면(쓰기 함수를 실패하게 주입) 캐시와 파일이 바뀌지 않음, 같은 실행에 `update` 두 번(`Promise.all`로 감싼 호출)이 서로의 변경을 지우지 않음, `isSafeId`가 거짓인 id(`../x`, 빈 문자열)는 `get`이 `null`·`create`가 던짐, 깨진 JSON 파일은 `list()`가 건너뛰고 나머지는 반환, `markInterrupted()`가 `running` 단계를 `aborted`로·단계 `pause`를 `{kind:'recovery'}`로·실행을 `aborted`로 바꾸되 `termination:'running'`인 시도는 그대로 두고(종료 확인은 Task 9의 `recover`가 한다) `awaiting`(승인·대화 대기)·`limit_wait` 단계는 그대로 둠
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 메모리 캐시 + 실행별 파일(`<dir>/<runId>.json`). `update`는 동기다: 캐시 값을 깊은 복제(`structuredClone`)해 `mutate`를 적용하고 `writeJsonAtomic`이 성공한 뒤에만 캐시를 바꾼다. 호출 순서가 곧 직렬화이므로 비동기 구간에서 실행 객체를 들고 있다가 쓰지 않는다는 규칙을 주석 한 줄로 남긴다
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): run state store with attempts, pauses and restart marking`

### Task 5: 한도 판단

**Files:**
- Create: `src/flow/limits.ts`
- Test: `test/flow-limits.test.ts`

**Interfaces:**
- Consumes: `AgentLimits`·`LimitWindow`(`src/shared/types.ts`), `LimitSnapshot`(Task 4)
- Produces: `type LimitReader = (ai:Ai, model:string) => Promise<LimitSnapshot>`(읽기 실패는 던지지 않고 `limits:null, error`); `checkLimit(snap:LimitSnapshot, kind:StepKind, now:number): { ok:true; unknown:string[]; staleSince?:number } | { ok:false; reason:string; threshold:string; resetsAt:number|null }`

- [ ] **Step 1: Gemini 한도 그룹 확인** — `agy usage --json`을 한 번 실제로 읽어(`src/agy/usage.ts:19-24`는 `gemini-`로 시작하는 bucket이 있는 그룹이나 이름이 `Gemini Models`인 그룹 하나를 고른다) Neon이 그룹 한도를 쓰는지, 모델별 bucket이 따로 있는지 본다. 결과와 판단을 "결정 기록"에 적는다. 그룹 한도뿐이면 Gemini 기준(15%·30%)을 `ai:'gemini'` 전부에 적용하고 화면·보고서에 "그룹 한도"라고 적는다. 모델별 bucket이 있으면 `LimitReader`가 `model`로 그 bucket을 고른다
- [ ] **Step 2: 실패하는 테스트** — Gemini 5시간 사용 86%(잔여 14%)면 차단·85%면 통과, 주간 잔여 29%는 `chat`만 차단(`write`는 통과), Codex 5시간 사용 80%면 차단·79%면 통과, 5시간 창만 만료(`resetsAt<=now`)되고 주간 창은 살아 있으면 5시간은 0%로 보고 주간은 원래 값으로 판단(창별로 따로), 5시간 창이 없고 주간만 있으면 5시간은 `unknown`에 들어가고 막지 않음, `limits:null`(읽기 실패)이면 `{ok:true, unknown:['fiveHour','sevenDay']}`, 차단 결과의 `resetsAt`이 원래 `null`이면 `null` 그대로, Claude `readAt - updatedAt`이 10분을 넘으면 `staleSince`에 갱신 시각
- [ ] **Step 3: 실패 확인** → FAIL
- [ ] **Step 4: 구현** — 순수 함수. 차단 결과에 기준 문구와 리셋 시각을 담는다. 허브 쪽 `LimitReader` 구현(Task 10)은 Claude·Codex는 `readUsageLimits()`(`src/hub/usage-limits.ts:6`)로 파일을 그 자리에서 읽고, Gemini는 `readGeminiLimits()`(`readAgyLimits`)를 기다린다. 대시보드용 5분 주기 값(`server.ts:124`)은 쓰지 않는다
- [ ] **Step 5: 통과 확인** → PASS
- [ ] **Step 6: Commit** — `feat(flow): limit gate rules`

### Task 6: 작업 계획 파싱

**Files:**
- Create: `src/flow/tasks.ts`
- Test: `test/flow-tasks.test.ts`

**Interfaces:**
- Produces: `PLAN_TASK_FORMAT`(작성 단계 지시문에 붙일 형식 설명 문자열); `parsePlanTasks(markdown:string): { ok:true; tasks:PlanTask[] } | { ok:false; errors:Array<{ line:number; message:string }> }`; `wholeAsOneTask(text:string): PlanTask[]`(`id:'T1'`)

- [ ] **Step 1: 실패하는 테스트** — 형식은 `### T<번호>: 제목` 아래 본문과 `완료 조건:` 줄. 정상 3개 파싱·순서 유지, CRLF 문서도 같은 결과, 제목·라벨 주변의 NBSP(`\u00A0`)·전각 공백(`\u3000`)과 전각 콜론(`：`)을 정규화해 인식, 펜스 코드 블록(백틱 세 개나 물결 세 개로 여닫는 블록) 안의 `### T9:`·`완료 조건:`은 무시, 빈 목록은 `ok:false`, 중복 ID는 `ok:false`(메시지에 중복 ID), `완료 조건:` 없는 작업과 값이 공백(NBSP·`\u3000` 포함)뿐인 작업은 `ok:false`, 정상 작업과 형식이 틀린 작업이 섞이면 전체 `ok:false`이고 오류마다 줄 번호
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 한 번 훑는 줄 단위 파서(되돌아가는 정규식 없음). 이 형식은 `write.plan`인 작성 단계의 지시문 끝에 `PLAN_TASK_FORMAT`으로 붙는다
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): plan task list format`

### Task 7: worktree 관리

**Files:**
- Create: `src/flow/worktree.ts`
- Test: `test/flow-worktree.test.ts`(임시 git 저장소 사용)

**Interfaces:**
- Produces: `createRunWorktree(repoPath:string, runId:string): Promise<{ worktree:string; branch:string; baseCommit:string }>`(브랜치 `flow/<runId>`, 위치는 `<FLOW_DIR>/worktrees/<runId>`); `snapshotRepo(repoPath:string): Promise<string>`(원본 작업 트리 지문); `headOf(worktree:string): Promise<string>`; `commitAll(worktree:string, message:string): Promise<string|null>`(변경 없으면 null, 있으면 커밋 해시); `diffRange(worktree:string, from:string, to:string): Promise<string>`; `diffSince(worktree:string, baseCommit:string): Promise<string>`(작업 트리 포함 전체 변경); `commitsSince(worktree:string, baseCommit:string): Promise<Array<{ hash:string; subject:string }>>`; `diffStatSince(worktree:string, baseCommit:string): Promise<string>`; `removeRunWorktree(repoPath:string, runId:string): Promise<void>`(정리 버튼용); `type WorktreeOps`(위 함수들을 묶은 객체 타입, Task 9가 시험에서 일부를 바꿔 끼운다)

- [ ] **Step 1: 실패하는 테스트** — 임시 저장소마다 `user.name`·`user.email`과 `commit.gpgsign=false`를 저장소 설정에 넣는다(사용자 전역 설정이 시험에 끼지 않게). worktree를 만들면 `baseCommit`이 HEAD와 같고 브랜치가 `flow/<runId>`; worktree에서 파일을 바꾸고 `commitAll`하면 해시를 돌려주고 `diffSince`에 그 변경이 나옴; 커밋 두 번 뒤 `diffRange(첫 커밋 전 HEAD, 첫 커밋)`에는 첫 변경만, `commitsSince`는 2개; 원본 작업 트리를 건드리지 않으면 `snapshotRepo` 두 번 값이 같음; 이미 수정된(미스테이지) 파일을 한 번 더 고치기·스테이지된 파일 내용 바꾸기·이미 있는 untracked 파일 내용 바꾸기·바이너리 파일 바꾸기는 `git status --porcelain` 출력이 같아도 지문이 달라짐; 한글 경로 파일도 같은 결과; 원본 저장소가 더러워도 worktree 생성은 성공(기준은 HEAD); 미커밋 변경이 남은 worktree와 병합하지 않은 브랜치도 `removeRunWorktree` 뒤 폴더·브랜치 없음
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — `git` 호출은 `execFile`(`windowsHide:true`). `snapshotRepo`는 HEAD, `git status --porcelain=v1 -z --untracked-files=all`, `git diff --binary`, `git diff --binary --cached`, untracked 파일마다 내용 해시를 이어 붙여 SHA-256으로 만든다. `commitAll`은 `git add -A` 뒤 `git -c commit.gpgsign=false commit`(허브는 서명 암호 입력을 받을 수 없다). `removeRunWorktree`는 `git worktree remove --force` 뒤 `git branch -D flow/<runId>`. 같은 저장소 동시 실행 방지와 정리 가능 여부 판단은 여기서가 아니라 Task 9 엔진이 한다
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): per-run git worktree`

### Task 8: 담당 AI 실행기 3종

**Files:**
- Modify: `src/codex/run.ts`(`CodexRunOptions.readOnly?:boolean`: 새 스레드·재개 모두 `sandbox:'read-only', approvalPolicy:'never'`; `onTurn?:(ids:{ threadId:string; turnId:string })=>void`; 결과에 `turnEnded:boolean` — 중단 뒤 grace(`interruptGraceMs`, 기본 15초)가 지나도록 `turn/completed`를 못 받으면 false), `src/codex/mapping.ts` 변경 없음
- Create: `src/flow/agents.ts`
- Test: `test/flow-agents.test.ts`, `test/codex-run.test.ts`에 `readOnly`·`onTurn`·`turnEnded` 케이스 추가

**Interfaces:**
- Consumes: `runCodexTask`(`src/codex/run.ts:92`), `runGeminiTask`·`agyRunArgs`(`src/agy/run.ts:114`, `:77`), `resolveCommand`·`treeKiller`·`queryProcesses`·`endProcesses`·`ProcessIdentity`(`src/codex/transport.ts`), `AgentHandle`(Task 4), `FlowPolicy.effortInModelName`(Task 3)
- Produces: `interface AgentRequest { ai:Ai; model:string; effort:string; brief:string; cwd:string; writes:boolean; fullAccess:boolean; threadRef?:{ai:Ai;id:string}; outputSchema?:object; timeoutMs:number; signal:AbortSignal; onProgress:(line:string)=>void; onHandle:(h:AgentHandle)=>void }`; `interface AgentResult { status:'completed'|'failed'|'interrupted'|'timedOut'; text:string|null; structured:unknown; error:string|null; threadRef:{ai:Ai;id:string}|null; durationMs:number; terminationConfirmed:boolean }`; `type AgentRunner = (req:AgentRequest)=>Promise<AgentResult>`(거부하지 않는다: 던진 오류·시작 실패·RPC 실패는 `status:'failed'`); `type ClaudeSpawnFn = (cmd:string, args:string[], opts:SpawnOptions)=>ChildProcess`(`runGeminiTask`의 `spawnFn`과 같은 모양. `transport.ts:8`의 `SpawnFn`은 옵션을 받지 않아 쓸 수 없다); `makeAgentRunner(deps?: { runCodex?:typeof runCodexTask; runGemini?:typeof runGeminiTask; spawnClaude?:ClaudeSpawnFn; queryProcesses?:ProcessQueryFn; tmpDir?:string }): AgentRunner`; `AGENT_CAPS: Record<Ai, { readOnly:boolean; containedWrite:boolean }>`(`readOnly`: 비쓰기 호출이 새 호출·재개 모두 실제로 쓰기를 막는가, `containedWrite`: 구현 쓰기가 worktree 안으로 한정되는가. Step 3의 실제 확인 결과로 채우고, 확인 전 기본값은 모두 false); `confirmEnded(h:AgentHandle, deps?): Promise<'ended'|'running'|'unknown'>`; `endHandle(h:AgentHandle, deps?): Promise<void>`
- 공급자별 번역(고정):
  - Codex: `runCodexTask({ brief, cwd, threadId:threadRef?.id, model, effort, outputSchema, readOnly:!writes, yolo:writes, signal, progress:onProgress, timeoutMs, onTurn })`. `writes && !fullAccess`면 부르지 않고 `failed`("구현 단계 전체 권한이 꺼져 있음"). `onTurn` → `onHandle({kind:'codex-turn', …})`. `terminationConfirmed = result.turnEnded`
  - Gemini: `runGeminiTask({ brief, cwd, args:agyRunArgs({ conversationId:threadRef?.id, schemaFile, model, effort, mode: writes ? 'accept-edits' : 'plan' }), timeoutMs, signal, progress, spawnFn })`. `effort`는 `effortInModelName(ai, model, effort)`가 참일 때만 생략하고 아니면 `--effort`로 넘긴다. `outputSchema`가 있으면 `tmpDir` 아래 `mkdtemp`에 JSON 파일로 쓰고 `finally`에서 지운다. `spawnFn`은 기본 `spawn`을 감싸 자식의 pid와 `queryProcesses`로 읽은 생성 시각을 `onHandle`로 알린다(읽기 실패면 `creationTime:null`). `--dangerously-skip-permissions`(yolo)는 쓰지 않는다
  - Claude: `claude -p --output-format json --model <model> --effort <effort> [--resume <id>]` + 비쓰기는 `--allowedTools Read,Grep,Glob --disallowedTools Edit,Write,NotebookEdit,Bash`, 쓰기는 `--permission-mode acceptEdits`. 명령은 `resolveCommand('claude')`(`.cmd` 심이면 shell), `cwd`는 `req.cwd`, 브리프는 stdin으로(명령줄 길이 제한), `windowsHide:true`, `timeoutMs`가 지나거나 `signal`이 abort되면 `treeKiller(process.platform, endProcesses, queryProcesses)`로 끝낸다. 표준출력 JSON의 `session_id`·`result`·`is_error`를 읽고, `outputSchema`가 있으면 결과에서 JSON 코드블록을 한 번 훑어(되돌아가는 정규식 없음) `structured`로 꺼낸다
  - 세 실행기 모두 `signal`이 abort되면 `interrupted`. agy·Claude는 자식 트리 종료를 기다린 뒤 `terminationConfirmed:true`

- [ ] **Step 1: 실패하는 테스트** — `deps`로 가짜 실행기를 주입해 새 호출과 재개 호출의 실제 인자를 단정한다: (a) Codex `writes:false`는 새·재개 모두 `readOnly:true`·`yolo` 없음, `writes:true, fullAccess:true`는 `yolo:true`, `fullAccess:false`는 `runCodex`를 부르지 않고 `failed`, `runCodex`가 던지면(프록시 연결 실패) `failed`와 오류 문구, `turnEnded:false`면 `terminationConfirmed:false` (b) Gemini 새 호출은 `agyRunArgs` 결과와 같은 배열(`--mode plan`, `--model gemini-4-neon-high`, `--effort` 없음), effort가 이름에 없는 모델은 `--effort` 있음, 재개는 `--conversation <id>`, 스키마 파일이 호출 중에는 있고 끝나면(던진 경우 포함) 없음, 감싼 `spawnFn`이 `onHandle`에 pid를 알림 (c) Claude 가짜 spawn이 받은 `opts.cwd`가 worktree, stdin에 브리프, 인자에 `--model`·`--effort`·`--resume`·도구 제한, 종료 코드 0이 아니거나 JSON이 깨지면 `failed`, 제한 시간이면 `timedOut`이고 트리 종료 함수가 불림, spawn `error` 이벤트는 `failed` (d) `signal` abort면 세 실행기 모두 `interrupted` (e) `confirmEnded`: 스냅샷에 같은 pid·생성 시각이 있으면 `running`, 같은 pid인데 생성 시각이 다르면(PID 재사용) `ended`, `creationTime:null`이면 `unknown`, Codex 턴은 가짜 읽기가 진행 중이면 `running`·끝났으면 `ended`·던지면 `unknown`; `endHandle`은 기록된 신원 그대로 `endProcesses`에 넘김(생성 시각이 다르면 `endProcesses`가 끝내지 않는다). codex-run 테스트: `readOnly:true`면 가짜 데몬이 받은 `thread/start`·`thread/resume`에 `sandbox:'read-only'`, `onTurn`이 턴 id로 불림, grace 안에 `turn/completed`가 없으면 `interrupted` + `turnEnded:false`, 정상 완료는 `turnEnded:true`
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현과 실제 확인** — 위 번역대로 구현한다. Codex 턴 상태 읽기는 어댑터가 쓰는 `thread/turns/list`(`src/codex/adapter.ts:639`)로 하고, `endHandle`의 Codex 턴은 프록시로 `turn/interrupt`를 보낸다. 그다음 허브를 띄우지 않고 실행기만 직접 불러 **실제 호출로 확인한다**(짧은 지시, 사용자에게 먼저 알림): 임시 git 저장소의 worktree에서 (1) Codex `readOnly` 새 호출과 재개 호출에 파일 쓰기를 시켜 파일이 안 생기는지 (2) Gemini `--mode plan` 새 호출과 `--conversation` 재개에 같은 시험 (3) Claude 읽기 도구 제한 새 호출과 `--resume`에 같은 시험 (4) Gemini `accept-edits`와 Claude `acceptEdits`로 worktree 바깥(임시 형제 폴더) 파일 쓰기를 시켜 막히는지 (5) `claude --version`(이 PC는 2.1.352)에서 `--effort`·`--allowedTools`·`--disallowedTools`·`--permission-mode`·`--resume`가 있는지(`claude --help`). 결과대로 `AGENT_CAPS`를 채우고 "결정 기록"에 적는다. 막지 못하는 조합은 `false`로 두어 Task 9의 사전 검사가 시작 전에 거부하게 한다. Claude에 `--effort`가 없으면 Claude 조합의 effort를 지킬 수 없으므로 Claude를 `readOnly:false, containedWrite:false`로 두고 이유를 적는다
- [ ] **Step 4: 통과 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-agents.test.ts test/codex-run.test.ts` → PASS
- [ ] **Step 5: Commit** — `feat(flow): agent runners for codex/gemini/claude`

### Task 9: 단계 실행기와 엔진

이 task가 가장 크다. 구현자가 한 번에 못 들면 9a(엔진 뼈대: 예약·순회·일시정지·재시도·취소·복구)와 9b(종류별 실행기 `steps.ts`)로 나눠 커밋한다.

**Files:**
- Create: `src/flow/steps.ts`, `src/flow/engine.ts`
- Test: `test/flow-engine.test.ts`, `test/flow-steps.test.ts`

**Interfaces:**
- Consumes: `RunStore`(4), `FlowPolicy`·`FlowCatalog`(3), `validateDefinition`·`mainPath`(2), `checkLimit`·`LimitReader`(5), `parsePlanTasks`·`wholeAsOneTask`·`PLAN_TASK_FORMAT`(6), worktree 함수(7), `AgentRunner`·`AGENT_CAPS`·`confirmEnded`·`endHandle`(8), `containedRealPath`(1), `FlowError`(2)
- Produces: `type DocsWriter = (docDirPath:string, fileName:string, text:string)=>string`(포함 검사 뒤 쓴 경로); `class FlowEngine extends EventEmitter { constructor(deps:{ store:RunStore; policy:()=>FlowPolicy; catalog:FlowCatalog; agent:AgentRunner; limits:LimitReader; termination:{ confirmEnded:typeof confirmEnded; endHandle:typeof endHandle }; caps?:typeof AGENT_CAPS; worktree?:Partial<WorktreeOps>; docsWriter:DocsWriter; now:()=>number; newId?:()=>string }); start(input:{ defId:string; instruction:string; repoId:string; docDirId:string; startKind?:'chat'|'write'|'implement'; priorArtifact?:string }): Promise<FlowRun>; chatSend(runId:string, nodeId:string, text:string): Promise<void>; chatConfirm(runId:string, nodeId:string): Promise<void>; decide(runId:string, d:{ nodeId:string; visit:number; action:'approve'|'reject'|'proceed'|'extra_rework'|'continue'; artifactVersion?:number; comment?:string; reworkTo?:string }): Promise<void>; resolve(runId:string, nodeId:string, action:'retry'|'skip'|'abort'|'recheck'): Promise<void>; cancel(runId:string): Promise<void>; cleanup(runId:string): Promise<void>; preflight(def:FlowDefinition, fromNodeId:string): string[]; recover(): Promise<void>; stop(): Promise<void>; readArtifact(runId:string, artifactId:string): string|null }`. 오류는 `FlowError`로 던진다. 이벤트 `'run'`(FlowRun 변경마다, `rev` 포함)

**고정 규칙:**
1. **시작 순서** — (1) id·문자열 검사, 정책이 비었으면 `bad_request`("허용 목록이 비어 있음") (2) `catalog.resolve(defId)`가 실패하면 이유와 함께 `bad_request` (3) `startKind`는 고정한 `mainPath`에서 그 종류의 노드가 정확히 하나일 때만 그 노드로 풀고(없거나 둘 이상이면 `bad_request`), 그 앞에 `approve`가 있으면 거부 (4) `preflight` (5) **첫 await 전에 동기로** 저장소 예약: 키는 `fs.realpathSync.native(repoPath)`(Windows는 소문자로)라 경로 별칭도 같은 키, 이미 있으면 `conflict` (6) 실행 파일 생성 → `createRunWorktree`를 기다림(실패하면 실행을 `aborted`·`finishedAt`으로 닫고 예약을 풀고 오류) (7) 시작 노드 앞 단계는 `skipped`, `priorArtifact`는 `kind:'prior'` 산출물로 저장해 시작 단계의 입력으로 쓴다 (8) 실행 스냅샷을 돌려주고 단계 진행은 기다리지 않는다
2. **예약을 쥐는 동안** — `finishedAt`이 없거나, 어떤 시도의 `termination`이 `running`·`unconfirmed`인 동안. 둘 다 풀리면 놓는다. `recover()`가 저장된 실행에서 예약을 다시 만든다. `cleanup`은 같은 조건이면 `conflict`(409)
3. **사전 검사(`preflight`)** — 시작 노드부터 끝까지 모든 AI 노드와 `reviewEach`에 대해: 조합이 현재 정책에 있는가, 저장소·문서 폴더 id가 아직 있는가, 비쓰기 호출(`chat`·`write`·`review`·`reviewEach`)은 `caps[ai].readOnly`, `implement`는 Codex면 `policy.allowFullAccess()`이고 그 밖은 `caps[ai].containedWrite`. 이유 목록이 비어야 시작한다. 같은 검사를 단계 시작 직전과 재개 동작(`retry`·`continue`·`proceed`·`extra_rework`·`recheck`) 직전에 현재 정책으로 다시 하고, 실패하면 `failure` 정지(`permission:true`)로 멈춘다. AI 호출은 항상 `run.worktree`가 생긴 뒤이고 비구현 단계도 `cwd`는 worktree다
4. **일시정지와 가능한 동작**

| 정지 | 단계 상태 | 실행 상태 | 가능한 동작 | 받는 곳 |
|---|---|---|---|---|
| 대화 대기 `chat` | `awaiting` | `awaiting` | 보내기, 확정, 취소 | HTTP |
| 승인 대기 `approve` | `awaiting` | `awaiting` | 승인, 반려(사유 필수·대상 선택) / 취소 | `flow_decision` / HTTP |
| 한도 대기 `limit_wait` | `limit_wait` | `awaiting` | 다시 확인, 중단 | HTTP `resolve` |
| 원본 변경 `repo_changed` | `awaiting` | `awaiting` | 계속 / 중단 | `flow_decision` / HTTP |
| 리뷰 재작업 소진 `review_exhausted`(지적·횟수 표시) | `awaiting` | `awaiting` | 진행, 한 번 더 / 중단 | `flow_decision` / HTTP |
| 실패 `failure` | `failed` | `failed` | 다시 시도, 건너뛰기(조건부), 중단 | HTTP `resolve` |
| 복구 `recovery` | `aborted` | `aborted` | 다시 확인, 다시 시도(종료 확인 뒤), 건너뛰기(조건부), 중단 | HTTP `resolve` |

   정지마다 `visit = ++run.pauseSeq`를 새로 붙인다. "중단"은 실행을 `aborted` + `finishedAt`으로, "취소"는 진행 중 호출을 abort하고 `cancelled` + `finishedAt`으로 닫는다
5. **건너뛰기 조건** — `approve` 단계, `permission` 실패, 한도 대기에는 없다. 건너뛰면 다음 노드의 필수 입력이 사라지는 경우도 거부한다: 다음이 `approve`인데 보여 줄 활성 산출물이 없어지거나, 다음이 `review`인데 앞에 완료된 `implement`가 없어지는 경우
6. **시도 신원** — AI 호출마다 새 `attemptId`를 `step.currentAttemptId`로 둔다. 결과를 쓰는 `store.update`는 `currentAttemptId === attemptId`이고 실행이 끝나지 않았고 단계가 `running`일 때만 산출물·대화·진행을 만든다. 아니면 그 시도에 `outcome:'stale'`만 남긴다. 취소·`stop()`·중단·다시 시도는 `currentAttemptId`를 동기로 지운다
7. **동시 요청** — `chatSend`·`chatConfirm`·`decide`·`resolve`는 await 전에 `run.busy`를 동기로 잡고, 이미 있으면 `conflict`. `decide`는 같은 동기 구간에서 `pause.kind`·`visit`·(승인이면)`artifactVersion`과 산출물이 활성인지 확인하고 `pause`를 지우며 결정을 기록한다(원자적 소비)
8. **반려와 되돌림** — 반려 사유는 유니코드 공백(NBSP·`\u3000`·`\u200B` 포함)만이면 `bad_request`. `reworkTo`를 바꿔 보내면 고정한 `mainPath`에서 결정 노드보다 앞이고 사람 확인은 `chat|write|implement`, 리뷰·한 번 더는 `implement`만. 되돌아간 구간(`reworkTo`부터 결정 노드까지)의 단계는 `pending`, 그 구간의 산출물·결정은 `active:false`로 이력에 남긴다. 산출물 버전은 노드마다 기록 전체의 최댓값 + 1(단조 증가). 반려 사유·지적은 되돌아간 단계의 입력에 더한다
9. **입력과 작업 목록** — 단계 입력 = 작업 지시 + 이 단계 앞에서 가장 최근의 활성 산출물 본문(`approve`와 건너뛴 단계는 산출물이 없으므로 그 앞의 것, `prior` 포함) + 앞선 활성 산출물 id 목록. `write.plan` 단계는 끝에서 `parsePlanTasks`로 검증하고 실패하면 그 단계가 실패한다(오류 줄 번호를 사유로). 성공하면 `kind:'plan'` 산출물에 `tasks`를 저장하고 승인 화면(`pause.tasks`)과 구현이 같은 목록을 쓴다. 구현은 앞쪽의 활성 `plan` 산출물이 있으면 그 `tasks`, 계획 산출물이 아예 없을 때만 `wholeAsOneTask(입력)`
10. **구현·리뷰 범위** — 구현 단계 앞뒤로 `snapshotRepo`를 비교해 다르면 `repo_changed`. 작업마다 시작 HEAD를 `checkpoint.headBefore`에 두고 끝나면 `commitAll` 결과를 `commits`에 넣는다. 작업별 리뷰는 `diffRange(headBefore, 지금 HEAD)`(그 작업과 그 작업의 수정 커밋만), 최종 리뷰는 `diffSince(baseCommit)` + `commitsSince(baseCommit)`. 리뷰 반려로 구현에 돌아오면 브랜치를 되돌리지 않고 이미 커밋된 worktree에서 지적을 받은 수정 호출 한 번(가능하면 같은 스레드)을 하고 `fix: review round <n>`으로 커밋한다. 작업별 리뷰가 `maxRework`를 넘으면 `taskId`를 담은 `review_exhausted`. 리뷰 응답은 `{ verdict:'pass'|'reject'; findings: ReviewFinding[] }` 형태만 인정하고 그 외는 단계 실패
11. **한도** — 각 시도·다시 시도·작업별 리뷰 직전에 `limits(ai, model)`을 기다려 `checkLimit`하고, `limitBefore`와 시도 뒤 다시 읽은 `limitAfter`를 시도에 기록한다. 차단이면 에이전트를 부르지 않고 `limit_wait`
12. **종료 확인과 복구** — 결과의 `terminationConfirmed`가 거짓이면 시도 `termination:'unconfirmed'`, `retryBlockedReason`에 이유를 두고 다시 시도와 예약 해제를 막는다. `recover()`: `markInterrupted()` 뒤 `running`·`unconfirmed` 시도의 핸들마다 `confirmEnded` → `running`이면 `endHandle` 뒤 다시 확인 → 모두 `ended`면 `confirmed`, 아니면 `unconfirmed`와 이유. worktree에 `index.lock`이 남아 있으면 이유를 남기고 다시 시도를 막는다. HEAD가 마지막 체크포인트와 다르거나 미커밋 변경이 있으면 복구 사유에 적고, 다시 시도하는 구현 브리프에 남은 변경을 알린다. "다시 확인"은 같은 확인을 다시 돈다
13. **산출물 파일** — 파일명 `<runId>-<nodeId>-v<version>.md`(보고는 `<runId>-report-v<n>.md`)라 문서 폴더를 같이 쓰는 실행끼리 겹치지 않는다. `docsWriter`와 `readArtifact`는 `containedRealPath`로 실행의 문서 폴더 안인지 확인하고, `readArtifact`는 `isSafeId`가 아니거나 실행에 등록되지 않은 id면 `null`
14. **보고** — AI 없이 산출물 목록, 단계별 시도(번호·AI·모델·effort·결과·시간), 한도 전·후(계정 값이며 이 실행의 소비량이 아니라는 문구, Gemini는 그룹 한도 표시), `commitsSince(baseCommit)` 목록과 `diffStatSince`를 문서로 쓴다

- [ ] **Step 1: 실패하는 테스트(엔진 뼈대)** — 가짜 `agent`·가짜 worktree 함수로: (a) `design-then-implement`가 chat(확정)→implement→review(통과)→report로 끝나고 각 호출의 `ai/model/effort`가 카탈로그가 푼 값과 같음(화면 설정=실행 설정), 첫 호출 전에 worktree가 있고 비구현 호출은 `writes:false`·`cwd`=worktree (b) 실패 + `onFail:ask`면 `failed` 정지, `skip`이면 다음 단계가 건너뛴 단계의 입력을 그대로 받음, `approve`·권한 실패의 skip 거부, 다음 `approve`가 보여 줄 산출물이 없어지는 skip 거부 (c) `retry` 2회면 3번째 실패 뒤 `failed` (d) 한도 차단이면 `limit_wait`이고 에이전트를 부르지 않음, "다시 확인"에서 통과하면 진행, `limits`가 시도·다시 시도·작업별 리뷰마다 `(ai, model)`로 불리고 `limitBefore/After`가 기록됨 (e) 같은 저장소 동시 시작: 가짜 `createRunWorktree`를 장벽에서 붙잡은 채 두 번째 `start`가 `conflict`, 같은 폴더를 가리키는 junction을 다른 저장소 id로 둔 시작도 `conflict`, worktree 생성이 실패하면 예약이 풀려 다음 시작이 됨 (f) `cancel`이 진행 중 호출의 `signal`을 abort하고 실행 `cancelled`, 그 뒤 가짜 에이전트가 늦게 성공해도 산출물·대화·진행 없음(시도는 `stale`) (g) 허용 목록이 비면 `start` 거부(이유 문자열), 사용 불가 프리셋은 카탈로그 이유로 거부 (h) `sdd`에 `startKind:'implement'`은 거부(앞에 `approve`), `startKind:'write'`는 chat이 `skipped`이고 `priorArtifact`가 write 입력에 들어감, 없는 종류는 `bad_request` (i) 정지 중 정책에서 조합을 빼면 재개 동작이 `permission` 실패로 멈추고 skip 거부 (j) 결과 `terminationConfirmed:false`면 다시 시도 거부·중단 뒤에도 예약 유지, "다시 확인"에서 `confirmEnded`가 `ended`면 다시 시도 허용·예약 해제; `recover()`에서 살아 있는 프로세스 핸들은 기록된 신원 그대로 `endHandle` 뒤 `confirmed`, PID 재사용(생성 시각 다름)은 `endHandle` 없이 `confirmed`, Codex 턴 `unknown`은 `unconfirmed`와 이유 (k) `chatSend`와 `chatConfirm` 동시 → 하나는 `conflict`, 같은 `decide` 둘 동시 → 하나만 성공, 바쁜 동안 `retry` → `conflict` (l) 끝나지 않은 실행의 `cleanup`은 `conflict`, 끝난 뒤에는 `removeRunWorktree` 호출
- [ ] **Step 2: 실패하는 테스트(종류별)** — `flow-steps.test.ts`: `chat` 한 턴 중 두 번째 보내기 거부, 확정이 정리 호출 한 번(`writes:false`)을 하고 `<runId>-chat-v1.md`를 문서 폴더에 씀, 대화 기록이 실행 상태에서 복원됨; `write.plan`은 지시문 끝에 형식 설명이 붙고, 형식이 틀린 계획이면 단계 실패이고 구현 에이전트는 한 번도 불리지 않음, 정상이면 승인 정지의 `tasks`와 구현이 받은 작업 목록이 같음; `implement`는 작업을 순서대로 돌리고 작업마다 커밋·체크포인트, 계획 산출물이 없으면 입력 전체가 한 작업, `reviewEach`의 리뷰 입력에는 그 작업의 diff만 있고 반려면 지적을 받은 수정 호출 → 커밋 → 같은 범위 재리뷰, `maxRework`를 넘으면 `taskId`가 있는 `review_exhausted`, 진행이면 다음 작업·한 번 더면 수정 한 번 더; 원본 지문이 달라지면 `repo_changed`, 계속이면 진행·중단이면 닫힘; `review`는 구조 응답만 인정하고 `findings` 항목 모양이 틀리면 실패, 최종 리뷰 입력에 `baseCommit`부터의 전체 diff와 커밋 목록, 반려면 구현이 브랜치를 되돌리지 않고 수정 커밋을 더한 뒤 다시 리뷰; `approve`는 `visit`·`artifactVersion`이 다르거나 이미 처리됐으면 거부, 공백·NBSP·`\u3000`뿐인 반려 사유 거부, 뒤쪽이나 허용되지 않는 종류의 `reworkTo` 거부, 반려 뒤 구간이 `pending`이 되고 옛 산출물이 `active:false`로 남으며 작성 단계가 같은 본문을 다시 내도 버전 2·새 `visit`이라 옛 승인 재생은 거부; `report`는 산출물 목록·시도·한도 전후(계정 값 문구)·커밋 목록·diff 요약을 씀; 문서 폴더 안에 바깥을 가리키는 junction이 있으면 쓰기·읽기 거부, 문서 폴더를 같이 쓰는 두 실행의 파일이 겹치지 않음
- [ ] **Step 3: 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-engine.test.ts test/flow-steps.test.ts` → FAIL
- [ ] **Step 4: 구현(9a)** — `FlowEngine`: 위 고정 규칙 1~8, 11~13. 실행 시작 때 카탈로그가 푼 정의를 복사해 `run.definition`에 고정한다. 한 번에 진행 단계 하나
- [ ] **Step 5: 구현(9b)** — `steps.ts`의 종류별 함수는 `(ctx:StepContext)=>Promise<StepOutcome>` 형태로 하나씩. 규칙 9·10·14. 리뷰 응답은 `outputSchema`로 요청하고, 스키마를 못 지킨 Claude·Gemini 응답은 JSON 코드블록을 한 번 훑어 꺼내되 실패하면 단계 실패
- [ ] **Step 6: 통과 확인** → PASS
- [ ] **Step 7: Commit** — 9a와 9b를 나눠 `feat(flow): engine core`, `feat(flow): step executors`

### Task 10: 허브 API·WebSocket·종료 경로

**Files:**
- Create: `src/hub/flows.ts`
- Modify: `src/hub/server.ts`(라우트 연결, `options.flow`에 `agent?`·`dir?`·`limits?` 추가, `options.onShutdown?`, 종료 API, 시작 때 `recover()`, `stop()`이 흐름 정리를 기다림, 데몬 진입점), `src/shared/types.ts`(`ChannelMessage`에 `flow_runs`·`flow_run`·`flow_decision`·`flow_decision_result`), `src/cli.ts`(`hubStop`을 async로, 포그라운드 허브에 `onShutdown`)
- Test: `test/hub-flow.test.ts`, `test/hub-stop.test.ts`

**Interfaces:**
- Consumes: `FlowEngine`(9), `RunStore`(4), `FlowCatalog`·`FlowPolicy`(3), `isCookieOnlyAuth`·소켓별 정보(1), `resolveWorkflowsHub`(`src/workflows-cli.ts:8-13`)
- Produces: HTTP(전부 인증 + 로컬 + 플래그, 쓰기는 JSON POST, 요청에 정의되지 않은 필드는 400):
  - `GET /api/flows/meta` → `{ flows:[{ id, name, preset, available, reasons }], combos:{ claude:[{model,effort}], codex:[…], gemini:[…] }, repos:string[], docDirs:string[], empty:boolean, problems:string[] }`
  - `GET /api/flows/runs` → `{ runs: FlowRunSummary[] }`(`id, rev, defName, repoId, status, current, createdAt, updatedAt`); `GET /api/flows/runs/<id>` → `{ run: FlowRun }`; `GET /api/flows/artifacts/<runId>/<artifactId>` → 본문(`text/markdown; charset=utf-8`)
  - `POST /api/flows/runs` `{ defId, instruction, repoId, docDirId, startKind?, priorArtifact? }` → 201 `{ run }`
  - `POST /api/flows/runs/<id>/chat` `{ nodeId, text }`, `/chat/confirm` `{ nodeId }`, `/resolve` `{ nodeId, action:'retry'|'skip'|'abort'|'recheck' }`, `/cancel` `{}`, `/cleanup` `{}`
  - 오류 매핑: `FlowError` `bad_request`→400, `not_found`→404, `conflict`→409, `forbidden`→403, 그 밖은 500(내용은 로그에만). 본문은 흐름 전용 `readFlowBody`로 읽어 빈 본문은 `{}`, 깨진 JSON·객체가 아닌 JSON(`null`·배열·숫자)은 400. 기존 `readBody`(`server.ts:1413`)는 빈 본문과 깨진 JSON을 둘 다 `null`로 돌려줘 구별하지 못한다. 문자열 필수값은 유니코드 공백만이면 400, id는 `isSafeId`, `action`·`startKind`는 열거값만
  - `POST /api/shutdown` `{}`(인증 + 로컬, 플래그와 무관): 200 `{ ok:true, pid }` 응답을 다 보낸 뒤(`res.end` 콜백) `options.onShutdown`이 있으면 그것을, 없으면 `stop()`을 부른다
- Produces: 소켓 메시지(로컬이고 플래그가 켜진 대시보드 소켓에만) `{type:'flow_runs', runs:FlowRunSummary[]}`(연결 직후 `hub_info` 뒤, 재연결 때), `{type:'flow_run', run:FlowRun}`(변경마다, 같은 실행은 100ms 합쳐 최신 것만). 화면은 `run.rev`로 순서를 판단한다
- Produces: 대시보드 → 허브 `{type:'flow_decision', runId, nodeId, visit, action:'approve'|'reject'|'proceed'|'extra_rework'|'continue', artifactVersion?, comment?, reworkTo?}`. 처리 조건: 소켓이 로컬, `cookieOnly`, 플래그 켜짐. 결과는 보낸 소켓에만 `{type:'flow_decision_result', runId, nodeId, ok:boolean, error?:string}`. `engine.decide()`의 거부는 `.catch`로 받아 같은 메시지로 알린다(기존 `ws.on('message')`의 동기 `try`로는 비동기 거부를 못 잡는다)

- [ ] **Step 1: 실패하는 테스트** — 가짜 `AgentRunner`·임시 `FLOW_DIR`을 주입한 허브로: (a) 시작→목록→상세 왕복, `flow_run` 이벤트가 로컬 소켓에만 도착(`options.flow.isLocalRequest`가 표시 헤더가 있는 요청을 원격으로 보게 해 만든 소켓엔 안 옴), 이벤트의 `rev`가 늘어남, 연결 직후 `flow_runs` (b) 실제 `/ws/dashboard` 소켓으로: `Cookie: ca_session=<dashboardCookieValue(token)>`만 붙인 소켓의 승인은 `ok:true`이고 다음 단계로 진행, 같은 결정을 다시 보내면 `ok:false`, `Authorization: Bearer` 소켓과 `?token=` 소켓의 승인은 `ok:false`이고 실행이 그대로, 모양이 틀린 `flow_decision`은 `ok:false`, 엔진 거부는 보낸 소켓에만 알림 (c) 허용 목록 밖 `repoId` 400, `repoPath` 같은 정의 밖 필드 400, `null`·배열·깨진 JSON·잘못된 타입·열거값 밖·공백뿐인 `instruction` 400, 빈 본문 `/cancel`은 처리됨, 없는 실행 404, 끝나지 않은 실행의 `/cleanup` 409 (d) 산출물 조회 id가 실행에 등록된 것이 아니면 404, `isSafeId`가 아니면 404 (e) 허브 시작 때 `running`으로 남은 파일이 `aborted`로 바뀌고 `flow_runs`에 그렇게 나옴 (f) 설정이 `{ flow: { enabled: true } }`뿐인 허브가 뜨고 `meta`가 `empty:true`·빈 목록, 시작은 400과 이유 (g) `POST /api/shutdown`: 응답을 받은 뒤에 `onShutdown`이 불림, 플래그가 꺼져도 동작, `stop()`이 진행 중인 가짜 시도를 abort하고 `aborted`와 종료 상태를 저장한 뒤 포트가 닫힘. `hub-stop.test.ts`: 임시 HOME·빈 포트로 데몬 진입점(`src/hub/server.ts`)을 tsx로 띄우고 `hubStart`처럼 PID 파일을 쓴 뒤, 실제 CLI(`node --import tsx src/cli.ts hub stop`)로 끄면 프로세스가 끝나고 포트가 닫히고 PID 파일이 지워짐. PID 파일의 pid와 `/api/status`의 pid가 다르면 종료 요청을 보내지 않고 파일도 지우지 않음
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — `FlowManager`가 엔진 이벤트를 소켓으로 중계하고 HTTP 요청을 검사해 엔진을 부른다. 허브 쪽 `LimitReader`는 Task 5 Step 4대로. `HubServer.stop()`은 `this.stopping` 안에서 `flowManager.stop()`(엔진 `stop()`: 진행 중 호출 abort, 정해진 시간 안에 실행기 반환을 기다림, 단계 `aborted`·시도 종료 상태 저장)을 먼저 기다린 뒤 서버를 닫는다. 지금 `stop()`은 서버만 닫고 프로세스를 끝내지 않는다(`server.ts:219-256`, 종료는 신호 처리기 `server.ts:1448-1452`). 데몬 진입점은 `onShutdown`을 신호 처리기와 같은 `hub.stop().then(()=>process.exit(0))`에, 포그라운드 `hubStart`(`cli.ts:181-186`)는 PID 파일을 지우는 기존 종료 함수에 연결한다. `hubStop`(`cli.ts:194-208`, `:583`에서 await 없이 부름)은 async로: PID 파일의 pid → `resolveWorkflowsHub`로 주소·토큰 → `GET /api/status`의 `pid`가 같을 때만 `POST /api/shutdown`(`Content-Type: application/json`, 본문 `{}` — JSON이 아닌 POST는 415, `server.ts:267-268`) → 최대 15초 프로세스 종료를 기다림 → PID 파일이 아직 그 pid일 때만 지움. 허브에 연결할 수 없으면 기존처럼 `process.kill`, 기다려도 안 끝나면 `process.kill`로 넘어가고 알린다. `:583`은 `await hubStop()`
- [ ] **Step 4: 통과 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/hub-flow.test.ts test/hub-flow-gate.test.ts test/hub-stop.test.ts` → PASS
- [ ] **Step 5: Commit** — `feat(hub): flow API, decision over dashboard socket, graceful shutdown`

### Task 11: CLI `flow start|status|list`

**Files:**
- Create: `src/flow-cli.ts`
- Modify: `src/cli.ts`(`flow` 명령 연결, 도움말)
- Test: `test/flow-cli.test.ts`

**Interfaces:**
- Consumes: Task 10의 HTTP, `RunStore`(허브에 연결할 수 없을 때 읽기만), `FlowPolicy`, `containedRealPath`, `resolveWorkflowsHub`
- Produces: `runFlowCli(argv:string[], deps:{ config:AppConfig; env:NodeJS.ProcessEnv; hubFetch:typeof fetch; store:RunStore; policy:FlowPolicy; readFile:(p:string)=>string; readStdin:()=>Promise<string>; out:(s:string)=>void; err:(s:string)=>void }): Promise<number>`. 사용법: `flow start --flow <id> --task <text|-> --repo <id> --docs <id> [--from chat|write|implement] [--prior <file|->]`, `flow status <runId>`, `flow list`. `--from`은 HTTP 본문의 `startKind`로 보내고 노드는 서버가 푼다(Task 9 규칙 1). `--prior`는 본문을 읽어 `priorArtifact`로 보낸다: 파일이면 `containedRealPath(--docs 폴더, 파일, {mustExist:true})`를 통과해야 하고, `-`면 표준입력. `--task -`와 `--prior -`를 함께 쓰면 요청 전에 거부

- [ ] **Step 1: 실패하는 테스트** — 허브가 응답하면 `start`가 실행 번호를 출력하고 종료 코드 0(진행은 기다리지 않음), 보낸 본문에 `startKind`·`priorArtifact`; 연결 실패(`fetch`가 연결 거부로 던짐)면 `start`는 "허브가 꺼져 있다"로 종료 코드 1이고 허브를 띄우지 않음; 401·404 응답은 꺼진 것으로 보지 않고 서버 메시지를 `err`로 내고 1; `list`·`status`는 연결 실패일 때만 파일을 읽어 보이고 401이면 파일로 넘어가지 않음; `--task -` + `--prior -` 거부; 문서 폴더 밖 파일과 폴더 안 junction이 바깥을 가리키는 `--prior` 거부; `--from implement`인데 앞에 `approve`가 있는 흐름이면 서버가 거부한 이유를 그대로 출력; `--from write`로 중간 시작 성공; 승인·반려 하위 명령은 없음(알 수 없는 명령 도움말)
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 허브 주소·토큰은 `resolveWorkflowsHub(config.hub, env)`(`src/workflows-cli.ts:8-13`)를 그대로 쓴다. `hubTokenSource`(`src/shared/config.ts:92`)는 채널 WebSocket용이라 쓰지 않는다
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(cli): flow start/status/list`

### Task 12: 새 탭 화면(1단계 범위)

**Files:**
- Modify: `src/dashboard/index.html`(`handleMessage`에 `case 'hub_info'` — 지금은 없다(`index.html:1602-1713`). 탭 버튼 "Flow" 하나 + `features`에 `'flow'`가 있을 때만 보이게 하는 최소 코드, 클릭하면 같은 화면 안 `<iframe src="/flow">`로 불러온다. 기능이 없으면 이 코드 경로는 실행되지 않는다)
- Create/Modify: `src/dashboard/flow.html`
- Test: `test/dashboard-flow.test.ts`(`test/dashboard-codex.test.ts`처럼 표식 사이의 스크립트 조각을 `node:vm`으로 실행해 순수 함수를 시험)

**Interfaces:**
- Consumes: Task 10의 HTTP·WS 메시지, Task 1의 라이브러리
- Produces(화면 순수 함수, 표식 `// --- flow helpers ---` ~ `// --- end flow helpers ---`): index.html `flowTabVisible(features)`; flow.html `artifactUrl(runId, artifactId)`(안전한 id만, 항상 `/api/flows/artifacts/…`), `reworkRange(mainPath, nodeId, reworkTo)`, `limitView(ai, snapshot, kind, now)`(사용률·잔여율·기준·차단·리셋 시각·오래됨·확인 불가), `mergeRun(state, run)`(`rev`가 더 크거나 같을 때만 반영), `isCurrentSelection(token)`, `pauseActions(step, run)`(정지 종류별 버튼과 막힌 이유)

- [ ] **Step 1: 실패하는 테스트** — vm으로: `flowTabVisible`는 `['flow']`만 참; `artifactUrl`은 `..`·`/`·`\`·`file:`이 든 id에 `null`, 정상 id는 인코딩한 `/api/flows/artifacts/…`; `reworkRange`가 되돌아가는 구간을 순서대로; `limitView`가 Gemini 잔여 14%를 차단·리셋 시각과 함께, 만료 창 0%, `null`은 "확인 불가", Claude 오래된 값은 갱신 시각; `mergeRun`이 늦게 온 옛 스냅샷(재연결 때 받은 `flow_runs`)으로 새 상태를 덮지 않음; 실행을 바꾼 뒤 늦게 온 상세·산출물 응답은 `isCurrentSelection`이 거짓이라 버려짐; `pauseActions`가 `limit_wait`에 "다시 확인·중단", `repo_changed`에 "계속·중단", `review_exhausted`에 "진행·한 번 더·중단", 실패에 "다시 시도·건너뛰기·중단"(`approve`·권한 실패·필수 입력 없음이면 건너뛰기 비활성과 이유), 복구에서 `retryBlockedReason`이 있으면 다시 시도 비활성과 이유. 문자열 검사는 하나만: `flow_decision`을 보내는 함수가 하나뿐
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 화면 구성은 설계의 목업 `flow-editor-v4.html` 가운데 1단계에 해당하는 부분만: 상단(흐름 고르기·사용 불가 흐름은 이유와 함께 비활성·저장소·문서 폴더 선택·작업 입력·실행, AI별 한도 칸: 사용률/잔여/기준/오래됨/확인 불가 표기), 가운데 도식(라이브러리 읽기 전용, 노드에 AI·모델·effort와 상태색, 통과·반려 선과 마지막 경로 표시), 왼쪽 대화 패널(턴 주고받기·확정, 두 번째 보내기 막힘), 오른쪽 선택 노드 설정(읽기 전용) + 승인·반려(의견 필수·되돌릴 단계 선택, 다시 도는 구간 미리 보기, 작업 계획이면 파싱한 작업 목록), 정지 종류별 조작(위 `pauseActions`)과 `flow_decision_result` 거부 표시, 복구 사유·종료 미확인 사유 표시, 취소 버튼, 끝난 실행의 정리 버튼, 실행 목록·상세(이력, 비활성 산출물·결정 포함), 허용 목록이 비었을 때 설정 안내, 웹소켓 재연결 시 `/api/flows/runs`를 다시 읽어 `mergeRun`으로 합침. 모델별 점수·비용 참고 표는 이번에 넣지 않는다(다음 계획). **목업 v4는 사용자 확인 전**이므로 이 step 시작 전에 v4를 사용자에게 보여 주고 레이아웃을 확인받는다(글로벌 규칙: 화면 설계는 목업으로 확인)
- [ ] **Step 4: 통과 확인** → PASS. 수동 확인: 시험 Hub를 HOME 격리로 띄워(`feedback_isolate_hub_runs`: 실제 텔레그램·uploads 오염 방지) `flow.enabled`와 허용 목록을 넣고 프리셋 실행, 가짜 에이전트 대신 실제 호출은 Task 13에서
- [ ] **Step 5: Commit** — `feat(dashboard): flow tab (read-only graph, chat, approvals)`

### Task 13: 통합 확인과 문서

**Files:**
- Test: `test/flow-e2e.test.ts`(가짜 `AgentRunner` + 임시 git 저장소 + 실제 `HubServer`)
- Modify: 볼트 설계 문서(진행·결정 기록), `README.md`는 건드리지 않음(npm 미배포)

- [ ] **Step 1: E2E 테스트** — 임시 저장소·문서 폴더·허용 목록으로 `sdd` 프리셋을 HTTP로 시작: chat 확정 → write(작업 2개 계획) → approve에서 `awaiting`으로 멈춤 → `Authorization: Bearer` 소켓의 `flow_decision`은 `flow_decision_result ok:false`이고 그대로 멈춰 있음 → 쿠키만 붙인 소켓의 `flow_decision` 승인 → implement(작업 2개, 작업마다 커밋·리뷰) → review 통과 → report. 가짜 리뷰어는 받은 입력을 검사한다: 작업별 리뷰에는 그 작업의 파일 변경만 있고 다른 작업의 변경은 없음, 최종 리뷰에는 두 작업의 변경이 모두 있고 커밋 목록 2개. 끝나면 `baseCommit..flow/<runId>` 커밋 수 2, 원본 저장소 작업 트리 불변(`snapshotRepo` 같음), 문서 폴더에 `<runId>-…-v1.md` 산출물과 보고 파일, 보고에 커밋 목록
- [ ] **Step 2: 전체 테스트** — `npm test` 전부 PASS, `npm run build` 성공. 빌드한 허브(`dist/hub/server.js`)를 HOME 격리·임시 포트·`flow.enabled`로 띄워 `/flow`와 vendor 파일 하나가 200인지 확인하고 `hub stop`으로 끈다
- [ ] **Step 3: 실제 호출 시험(HOME 격리, 사용자에게 먼저 알림)** — 임시 저장소에서 `chat`만 Codex·Gemini·Claude 각각 한 턴(비용 적게), `implement`는 Codex `--yolo`로 한 줄 파일 추가 한 작업. 결과(읽기 전용이 실제로 쓰기를 막는지, 한도 전후 값)와, `AGENT_CAPS` 때문에 사전 검사가 시작 전에 거부한 조합(예: Gemini·Claude 구현)과 그 이유 문구를 "결정 기록"에 적는다
- [ ] **Step 4: 문서 갱신** — 볼트 설계 문서 진행률·"1단계 구현 완료" 기록, 테스트 문서 `docs/tasks/test/2026-12-18-워크플로우-화면-1단계-테스트.md`(확인할 것: 실제 허브에서 탭 표시·원격 숨김·`hub stop` 정상 종료·재시작 복구·토큰만으로 연결한 소켓의 승인 거부). 서버 동기화는 `--only`로 이번 문서만
- [ ] **Step 5: 병합** — `superpowers:finishing-a-development-branch`. npm 배포는 하지 않는다

## 자체 점검

- **설계 커버리지(1단계 항목)**: 정의·상태 형식(2·4), 정의 카탈로그·프리셋 풀기(3), 허브 API(10), 6개 실행기(9), 프리셋 둘(2·3), 대화 최소 화면·읽기 전용 도식·실행·승인·실패·정지별 조작 화면(12), CLI(11), 탭 파일 복사·제공·원격 숨김(1·10), 한도(5·9), 복구·시도 기록·종료 확인·`hub stop`(4·8·9·10), worktree·저장소 동시 실행 금지·정리(7·9), 승인 인증(1·10·13), 허용 조합·목록(3), 권한 사전 검사(8·9·13), 작업 계획 형식(6·9), 리뷰 범위(9·13), 산출물 경로 경계(1·9·11). 설계의 "빌더에게 남기는 것" 중 `gemini run --settings/--add-dir`는 Task 8 Step 3의 실제 확인으로 갈음하고 막지 못하면 사전 검사가 거부한다(스킬의 `gemini.mjs`는 건드리지 않음)
- **다음 계획으로 넘기는 것**: 노드 편집·저장한 흐름 저장 API·연결 검증 UI, 구현 "동시에", flow 방식 프리셋, 3단계 다듬기, 모델별 점수·비용 참고 표(설계 116행). 저장한 흐름 파일(`definitions.json`)은 1단계에서 `loadDefinitions`로 읽기만 하고 쓰는 API는 2단계
- **타입 일관성**: `FlowDefinition`·`StepNode`·`FlowRun`·`Attempt`·`Pause`·`AgentRunner`·`FlowPolicy`·`FlowCatalog`는 각각 한 task에서 정의하고 뒤 task는 이름 그대로 가져다 쓴다

## 결정 기록

계획 검토(2026-12-18) 때 저장소 코드를 직접 읽고 확인한 것:

- **승인 인증의 한계(설계 135행 빌더 확인)** — 대시보드 쿠키 `ca_session`은 허브 토큰의 결정적 HMAC이다(`src/hub/auth.ts:16-18`). `GET /?token=<토큰>`(`server.ts` `serveDashboard`)과 `POST /api/login`(`handleLogin`)이 토큰만으로 쿠키를 내주므로, 토큰을 가진 AI·CLI도 쿠키를 만들 수 있다. 1단계는 로그인 흐름을 바꾸지 않고, 쿠키로만 인증한 소켓(`Authorization`·`?token=` 없음)에서 온 결정만 받는다. 이 방식은 실수로 AI·CLI가 승인하는 것은 막지만 일부러 쿠키를 만들어 보내는 것은 막지 못한다. 토큰이 없는 허브는 결정을 모두 거부한다(실제 허브는 `loadConfig`가 토큰을 만들어 두므로 시험에서만 생기는 경우)
- **대시보드 `hub_info`** — 지금 `hub_info`는 채널 등록 때만 간다(`server.ts:557`, `sendHubInfo` `:726-728`). 대시보드 소켓 처리(`:848-921`)와 `index.html` `handleMessage`에는 없다. 기존 시험(`test/hub-permission-choices.test.ts:167`)이 초기 메시지 순서를 보므로 `hub_info`는 초기 메시지들 뒤에 보낸다
- **vendor 순회 시험** — `new URL()`이 `..`와 `%2e%2e`를 라우팅 전에 정규화한다(`/flow/vendor/%2e%2e/%2e%2e/config.json` → `/config.json`). `%5c`·`%2f`는 정규화되지 않아 핸들러에 닿는다
- **Codex 중단** — `runCodexTask`는 중단 요청 뒤 grace(기본 15초)가 지나면 턴이 끝났는지 모른 채 `interrupted`를 돌려준다(`src/codex/run.ts` `stop`·`grace`). 턴은 공용 데몬 안에서 돌고 우리 프로세스는 프록시뿐이라, 종료 확인은 `thread/turns/list`(`src/codex/adapter.ts:639`)로 따로 한다
- **Gemini 한도** — `readAgyLimits`는 비동기이고(`src/agy/usage.ts:54-70`) 모델 그룹 하나만 고른다(`:19-24`). 허브는 5분마다 읽는다(`server.ts:124`). Neon 전용 여부는 Task 5 Step 1에서 확인
- **실행기 경계** — `runGeminiTask`의 `spawnFn`은 `SpawnOptions`를 받지만(`src/agy/run.ts:120`) `transport.ts:8`의 `SpawnFn`은 받지 않는다. `agyRunArgs`는 스키마를 파일 경로로 받는다(`:77-87`). 이 PC의 Claude는 `claude.exe` 2.1.352
- **종료 경로** — `HubServer.stop()`은 서버만 닫고(`server.ts:219-256`) 프로세스 종료는 신호 처리기가 한다(`:1448-1452`). `hubStop`은 동기이고 await 없이 불린다(`src/cli.ts:194-208`, `:583`). JSON이 아닌 POST는 415다(`server.ts:267-268`)
- **배포 범위** — `package.json` `files`에 이미 `dist`가 있어 `dist/dashboard/`로 복사한 파일은 따로 적지 않아도 포함된다. `files`는 설계 121행대로 배포를 정할 때 본다

(구현하면서 채운다: 노드 에디터 라이브러리 선택 이유, Neon 한도 그룹 확인 결과, `AGENT_CAPS`의 실제 확인 결과(Codex 읽기 전용, Gemini `--mode plan`·`accept-edits`, Claude 도구 제한·`--resume`·`--effort`), 실제 호출 시험 결과와 사전 검사가 거부한 조합)
