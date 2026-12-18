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
- 프로세스는 `ProcessIdentity`(pid + 생성 시각)로 소유를 확인한 뒤에만 끝낸다. AI 프로세스는 루트와 그 자손(같은 방식으로 찾은 것)을 함께 끝내고, 끝난 것을 다시 확인한 뒤에만 "종료 확인"으로 본다. 이름으로 일괄 종료하지 않는다(메모리의 사고 기록)
- 허브를 띄우는 시험·수동 확인은 `HOME`과 `USERPROFILE`을 같은 임시 폴더로 바꾸고(Windows의 `os.homedir()`는 `USERPROFILE`을 본다, `test/isolate-home.ts`와 같음), 포트는 7900이 아닌 값을 임시 `config.json`에 직접 쓴다(메모리 feedback_isolate_hub_runs). `HOME`만 바꾸면 실제 `~/.claude-alarm/hub.pid`·토큰을 읽어 사용자의 허브를 끈다
- 흐름 코드는 `loadConfig()`를 부르지 않는다. 파일이 깨졌을 때 기본값과 새 토큰으로 `config.json` 전체를 덮어쓰기 때문이다(`src/shared/config.ts:25-47`). 정책은 쓰기 없이 읽는다(Task 10)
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
| `src/flow/paths.ts` | `containedRealPath`: realpath 기준 폴더 포함 검사(심볼릭·junction 포함), vendor·문서·CLI `--prior`가 함께 씀. `writeContainedDoc`: 엔진의 기본 `DocsWriter`(Task 9) |
| `src/flow/text.ts` | `isBlank`: 공백만 있는 문자열 판정(작업 계획·반려 사유·HTTP 필수값이 같이 씀) |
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
| `src/codex/transport.ts` | `descendantsOf` 내보내기(흐름의 프로세스 트리 종료·확인이 재사용) |
| `src/shared/config.ts` | `readSavedFlow`: `config.json`의 `flow`만 쓰기 없이 읽음 |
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
- 설정 형식(1단계는 사용자가 손으로 쓴다. 검사는 Task 3, 안내는 Task 12·13이 이 형식을 그대로 보인다): `"flow": { "enabled": true, "combos": [{ "ai": "codex", "model": "…", "effort": "high" }], "repos": [{ "id": "alarm", "path": "C:/workspace/claude-alarm" }], "docDirs": [{ "id": "vault-alarm", "path": "…" }], "allowFullAccessImplement": true }`. `id`는 `isSafeId`(`src/shared/control-protocol.ts:15`, `[A-Za-z0-9_-]{1,128}`)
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
- Create: `src/flow/types.ts`, `src/flow/errors.ts`, `src/flow/definition.ts`, `src/flow/presets.ts`, `src/flow/text.ts`
- Test: `test/flow-definition.test.ts`, `test/flow-text.test.ts`

**Interfaces:**
- Produces(types.ts): `StepKind = 'chat'|'write'|'implement'|'review'|'approve'|'report'`; `Ai = 'claude'|'codex'|'gemini'`; `OnFail = {mode:'ask'} | {mode:'retry'; times:number} | {mode:'skip'}`; `StepNode = { id:string; kind:StepKind; label:string; x:number; y:number; ai?:Ai; model?:string; effort?:string; instruction?:string; onFail?:OnFail; write?:{ plan:boolean }; implement?:{ mode:'sequential'; reviewEach?:{ ai:Ai; model?:string; effort?:string; maxRework?:number } }; review?:{ maxRework?:number; reworkTo:string }; approve?:{ reworkTo?:string } }`; `Edge = { from:string; to:string; kind:'next'|'reject' }`; `FlowDefinition = { id:string; name:string; preset:boolean; nodes:StepNode[]; edges:Edge[] }`; `PlanTask = { id:string; title:string; body:string; done:string }`
- Produces(errors.ts): `class FlowError extends Error { constructor(code:'bad_request'|'not_found'|'conflict'|'forbidden', message:string) }`
- Produces(text.ts): `isBlank(s:string): boolean` — 빈 문자열이거나 모든 글자가 `\s` 또는 U+200B·U+2060이면 참. JS의 `\s`·`trim()`은 NBSP·U+3000·U+FEFF는 공백으로 보지만 U+200B·U+2060은 보지 않으므로 둘을 더한다. 작업 계획(Task 6)·반려 사유(Task 9 규칙 8)·HTTP 필수값(Task 10)이 이 함수 하나를 쓴다
- Produces(definition.ts): `validateDefinition(def:FlowDefinition, opts:{ mode:'template'|'runnable'; comboAllowed?:(ai:Ai, model:string, effort:string)=>boolean }): { ok:true; def:FlowDefinition } | { ok:false; errors:Array<{ code:DefErrorCode; nodeId?:string; message:string }> }` — `ok:true`의 `def`는 기본값을 채운 정규화본(`maxRework` 기본 2, `approve`·`report`의 AI 필드 제거, `reworkTo`와 `reject` 선이 둘 다 없는 사람 확인은 `mainPath`에서 바로 앞의 `write|implement`로 `reworkTo`를 채우고 그 `reject` 선도 더함). `DefErrorCode = 'duplicate_id'|'unknown_endpoint'|'no_start'|'multiple_start'|'no_end'|'multiple_end'|'orphan'|'cycle'|'branch'|'merge'|'reject_not_allowed'|'bad_reject'|'reject_mismatch'|'review_without_implement'|'plan_without_implement'|'combo_not_allowed'|'missing_field'|'bad_value'|'skip_not_allowed'`; `mainPath(def): string[]`(시작→종점 노드 id 순서, `next` 선만)
- Produces(presets.ts): `PRESETS: FlowDefinition[]` — `design-then-implement`: `chat`(claude) → `implement`(codex) → `review`(codex, `reworkTo:'implement'`) → `report`. `sdd`: `chat`(claude) → `plan`(write, claude, `write.plan:true`) → `approve`(`reworkTo:'plan'`) → `implement`(codex, `reviewEach:{ai:'codex'}`) → `final-review`(review, codex, `reworkTo:'implement'`) → `report`. 프리셋 노드에는 `ai`만 있고 모델·effort는 Task 3의 카탈로그가 허용 목록에서 채운다

- [ ] **Step 1: 실패하는 테스트** — 코드마다 정의 하나씩: 중복 id→`duplicate_id`, 없는 노드를 가리키는 선→`unknown_endpoint`, 시작(들어오는 `next` 없음)이 0개·2개→`no_start`·`multiple_start`, 종점 0개·2개→`no_end`·`multiple_end`, 고립 노드→`orphan`, `next`가 앞으로 돌아가면 `cycle`, 한 노드에서 `next` 둘→`branch`, 한 노드로 `next` 둘→`merge`, `write`에서 나가는 `reject`→`reject_not_allowed`, 한 리뷰의 `reject` 둘·뒤쪽 노드를 향한 `reject`·리뷰의 `reject`가 `chat`을 향함·사람 확인의 `reject`가 `report`를 향함→`bad_reject`, `review.reworkTo`와 `reject` 선의 대상이 다르거나 한쪽만 있음→`reject_mismatch`, 구현 앞에 놓인 리뷰→`review_without_implement`, 뒤에 구현이 없는 `write.plan`→`plan_without_implement`, `maxRework` 6·-1·1.5와 `retry.times` 0→`bad_value`, `approve`의 `onFail:skip`→`skip_not_allowed`, `chat`에 `ai` 없음→`missing_field`, `runnable` 모드에서 모델·effort 없음(`reviewEach` 포함)→`missing_field`, `runnable`에서 허용 밖 조합(`reviewEach` 포함)→`combo_not_allowed`, 노드 id가 `isSafeId`가 아님(`..\x`, `a b`, 빈 문자열)→`bad_value`, 리뷰에 `reworkTo`가 없음(`reject` 선 유무와 무관)→`missing_field`. 사람 확인에 `reworkTo`와 `reject` 선이 둘 다 없으면 정규화본에 바로 앞 `write|implement`가 채워지고 `reject` 선이 생김, 앞에 `write|implement`가 없으면 `missing_field`. `maxRework`를 빼면 정규화본에 2. `flow-text.test.ts`: `isBlank`가 `''`·`' \u00A0\u3000'`·`'\u200B'`·`'\u2060'`·`'\uFEFF'`에 참, `'a\u200B'`에 거짓. 두 프리셋이 `template` 모드로 `ok:true`이고 `mainPath`가 위 순서와 같다
- [ ] **Step 2: 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-definition.test.ts test/flow-text.test.ts` → FAIL(모듈 없음)
- [ ] **Step 3: 구현** — 위 시그니처대로. `next` 선으로 들어오고 나가는 수를 세어 시작·종점·갈래·합류를 먼저 보고, 시작에서 단일 경로를 따라가며 순환·고립을 찾는다. `reject` 선은 `review`·`approve`에서 노드당 최대 1개, 대상은 `mainPath`에서 앞에 있는 노드이고 리뷰는 `implement`, 사람 확인은 `chat|write|implement`만. 노드 id는 산출물 파일명(Task 9 규칙 13)에 들어가므로 `isSafeId`만 받는다. 범위: `maxRework` 정수 0~5, `retry.times` 정수 1~5
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): definition types, validation (connection rule B), presets`

### Task 3: 허용 정책과 정의 카탈로그

**Files:**
- Create: `src/flow/policy.ts`, `src/flow/catalog.ts`
- Test: `test/flow-policy.test.ts`, `test/flow-catalog.test.ts`

**Interfaces:**
- Consumes: `FlowConfigInput`(Task 1), `Ai`·`validateDefinition`·`PRESETS`(Task 2)
- Produces(policy.ts): `class FlowPolicy { constructor(cfg: FlowConfigInput | undefined); comboAllowed(ai:Ai, model:string, effort:string): boolean; combosFor(ai:Ai): Array<{model:string;effort:string}>; defaultsFor(ai:Ai): {model:string;effort:string}|null; effortInModelName(ai:Ai, model:string, effort:string): boolean; repoPath(id:string): string|null; docDirPath(id:string): string|null; repoIds(): string[]; docDirIds(): string[]; isEmpty(): boolean; allowFullAccess(): boolean; problems(): string[] }`. `defaultsFor`는 목록에서 그 AI의 첫 조합. `effortInModelName`은 "모델 이름이 `-<effort>`로 끝남"으로 고정. 목록 항목 형식은 Task 1의 설정 형식
- Produces(catalog.ts): `loadDefinitions(file:string): { defs:FlowDefinition[]; errors:string[] }`(읽기 전용, 파일이 없으면 빈 목록, 깨진 항목은 `errors`에 넣고 건너뜀); `resolveDefinition(def:FlowDefinition, policy:FlowPolicy): { ok:true; def:FlowDefinition } | { ok:false; reasons:string[] }` — AI 노드와 `reviewEach`에서 모델·effort가 비면 `defaultsFor(ai)`로 채우고, 채운 결과를 `validateDefinition(…, {mode:'runnable', comboAllowed})`로 검사; `class FlowCatalog { constructor(deps:{ policy:()=>FlowPolicy; file:string }); list(): Array<{ id:string; name:string; preset:boolean; available:boolean; reasons:string[]; def:FlowDefinition }>; resolve(id:string): ReturnType<typeof resolveDefinition> }` — 프리셋과 저장한 흐름을 함께, 부를 때마다 현재 정책으로 푼다

- [ ] **Step 1: 실패하는 테스트** — policy: 목록 밖 조합 거부, 이름에 effort가 든 Gemini 모델(`gemini-4-neon-high`, effort `high`)은 목록의 이름 그대로만 통과하고 `effortInModelName` 참, 미지정 ID는 `null`, `cfg` 없음·`{enabled:true}`만 있음이면 목록이 모두 빈 배열·`isEmpty()` 참·`allowFullAccess()` true(`allowFullAccessImplement:false`면 false), 배열이 아닌 `combos`·필드가 빠진 항목·중복 ID·`isSafeId`가 아닌 `repos`·`docDirs` id·`ai`가 열거값 밖인 조합은 버리고 `problems()`에 이유. catalog: 현실적인 허용 목록(claude·codex 각 한 조합)으로 두 프리셋이 `available`이고 모든 AI 노드와 `sdd`의 `reviewEach`에 모델·effort가 채워짐, codex 조합이 없으면 두 프리셋이 `available:false`이고 이유에 "codex", `definitions.json`의 저장 흐름이 목록에 `preset:false`로 나옴, 파일이 없거나 깨지면 프리셋만 나옴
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
  - `AgentHandle = { kind:'process'; pid:number; parentPid:number; creationTime:string|null } | { kind:'codex-turn'; threadId:string; turnId:string }` — `parentPid`는 모르면 0(`endProcesses`가 받는 `ProcessIdentity` 모양, `transport.ts:70`)
  - `LimitSnapshot = { ai:Ai; model:string; readAt:number; limits:AgentLimits|null; error?:string }`
  - `Attempt = { no:number; id:string; ai?:Ai; model?:string; effort?:string; taskId?:string; startedAt:number; endedAt?:number; outcome?:'completed'|'failed'|'interrupted'|'timedOut'|'stale'; error?:string; denied?:Array<{ tool:string|null; detail:string }>; handles:AgentHandle[]; termination:'n/a'|'running'|'confirmed'|'unconfirmed'|'abandoned'; checkpoint:{ headBefore?:string; commits:string[]; artifactIds:string[] }; limitBefore?:LimitSnapshot; limitAfter?:LimitSnapshot }` — `abandoned`는 종료를 확인하지 못한 채 사람이 예약 해제를 고른 시도(Task 9 규칙 12). `denied`는 실행기가 거부당한 도구(Task 8)
  - `Pause = { visit:number } & ({ kind:'chat' } | { kind:'approve'; artifactId:string; artifactVersion:number; tasks?:PlanTask[] } | { kind:'limit_wait'; ai:Ai; reason:string; threshold:string; resetsAt:number|null } | { kind:'repo_changed'; before:string; after:string } | { kind:'review_exhausted'; findings:ReviewFinding[]; reworkCount:number; maxRework:number; taskId?:string } | { kind:'failure'; error:string; permission?:boolean } | { kind:'recovery'; reason:string })` — `ReviewFinding = { severity:'critical'|'important'|'minor'; title:string; detail:string; file?:string }`
  - `ArtifactRecord = { id:string; nodeId:string; version:number; file:string; kind:'doc'|'plan'|'report'|'prior'; active:boolean; tasks?:PlanTask[]; createdAt:number }`
  - `StepState = { nodeId:string; status:StepStatus; attempts:Attempt[]; currentAttemptId?:string; reworkCount:number; reworkExtra:number; taskRework:Record<string,{ count:number; extra:number }>; tasksDone:string[]; threadRef?:{ ai:Ai; id:string }; pause?:Pause; retryBlockedReason?:string; startedAt?:number; endedAt?:number }` — `reworkCount`·`reworkExtra`는 리뷰 노드의 최종 리뷰 횟수와 "한 번 더"로 늘린 허용치, `taskRework`는 구현 노드의 작업별(`reviewEach`) 같은 값, `tasksDone`은 커밋과 작업별 리뷰 통과가 모두 기록된 작업 id(Task 9 규칙 8·10)
  - `FlowRun = { id:string; rev:number; defId:string; defName:string; definition:FlowDefinition; instruction:string; repoId:string; repoKey:string; docDirId:string; baseCommit?:string; worktree?:string; branch?:string; status:RunStatus; current:string|null; steps:Record<string,StepState>; artifacts:ArtifactRecord[]; chat:Array<{ nodeId:string; role:'user'|'ai'; text:string; at:number; attemptId:string }>; decisions:Array<{ nodeId:string; visit:number; action:string; artifactVersion?:number; comment?:string; reworkTo?:string; active:boolean; at:number }>; pauseSeq:number; createdAt:number; updatedAt:number; finishedAt?:number }` — `finishedAt`이 있으면 끝난 실행이다(완료·취소·사용자 중단). 재시작 복구로 `aborted`가 된 실행은 `finishedAt`이 없고 사용자의 선택을 기다린다. 동시 요청 표시(`busy`)는 실행 파일에 두지 않고 엔진의 메모리에 둔다(Task 9 규칙 7) — 파일에 남으면 허브가 죽은 뒤 모든 요청이 영원히 409가 된다
- Produces: `class RunStore { constructor(dir:string, deps?:{ write?:typeof writeJsonAtomic }); create(run:FlowRun): FlowRun; get(id:string): FlowRun|null; list(): FlowRun[]; update(id:string, mutate:(r:FlowRun)=>void): FlowRun; markInterrupted(): FlowRun[] }`

- [ ] **Step 1: 실패하는 테스트** — `create`→`get` 왕복, `get`·`list`가 돌려준 객체를 고쳐도 저장소 값이 안 바뀜(복제본), `update`마다 `rev`가 1씩 늘고 `updatedAt` 갱신, `mutate`가 던지거나 쓰기가 실패하면(`deps.write`로 실패하는 쓰기 함수 주입) 캐시와 파일이 바뀌지 않음, `isSafeId`가 거짓인 id(`../x`, 빈 문자열)는 `get`이 `null`·`create`가 던짐, 깨진 JSON 파일은 `list()`가 건너뛰고 나머지는 반환, `markInterrupted()`가 `running` 단계를 `aborted`로·단계 `pause`를 `{kind:'recovery'}`로·실행을 `aborted`로 바꾸되 `termination:'running'`인 시도는 그대로 두고(종료 확인은 Task 9의 `recover`가 한다) `awaiting`(승인·대화 대기)·`limit_wait` 단계는 그대로 둠; 진행 중인 단계가 없는 `running` 실행 두 가지(worktree를 만드는 중이라 `worktree`가 없는 실행, 단계 사이에서 한도·지문을 읽던 실행)도 `aborted`가 되고 `current`(없으면 시작 노드) 단계에 `recovery` 정지가 붙음 — 앞의 것은 사유가 "worktree 생성 중 중단"; 파일에 `busy` 키가 있으면 지움. (잃어버리는 갱신 시험은 `update`가 동기라 여기서는 실패할 수 없으므로 Task 9 엔진 시험 (m)으로 옮겼다)
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 메모리 캐시 + 실행별 파일(`<dir>/<runId>.json`). `markInterrupted()`는 `finishedAt`이 없고 상태가 `running`인 모든 실행을 `aborted`로 바꾼다(진행 중인 단계 유무와 무관). `update`는 동기다: 캐시 값을 깊은 복제(`structuredClone`)해 `mutate`를 적용하고 `writeJsonAtomic`이 성공한 뒤에만 캐시를 바꾼다. 호출 순서가 곧 직렬화이므로 비동기 구간에서 실행 객체를 들고 있다가 쓰지 않는다는 규칙을 주석 한 줄로 남긴다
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
- Consumes: `isBlank`(Task 2)
- Produces: `PLAN_TASK_FORMAT`(작성 단계 지시문에 붙일 형식 설명 문자열); `parsePlanTasks(markdown:string): { ok:true; tasks:PlanTask[] } | { ok:false; errors:Array<{ line:number; message:string }> }`; `wholeAsOneTask(text:string): PlanTask[]`(`id:'T1'`)

- [ ] **Step 1: 실패하는 테스트** — 형식은 `### T<번호>: 제목` 아래 본문과 `완료 조건:` 줄. 문법(공백·콜론을 정규화한 뒤): `###` 제목이 `T`+숫자로 시작하는데 `T<번호>:` 형식이 아니면(`### T2 제목`, 소문자 `### t1:`) 그 줄 번호로 오류, `##`·`####` 등 다른 수준의 제목(`## T1:` 포함)과 그 밖의 `###` 제목은 앞 작업의 본문(첫 작업 앞이면 무시). 응답 전체가 펜스 하나(```` ```markdown ````·```` ```md ````·언어 없음)로 감싸여 있으면 그 펜스만 벗긴 뒤 파싱한다(AI가 흔히 이렇게 돌려준다). 정상 3개 파싱·순서 유지, CRLF 문서도 같은 결과, 제목·라벨 주변의 NBSP(`\u00A0`)·전각 공백(`\u3000`)과 전각 콜론(`：`)을 정규화해 인식, 펜스 코드 블록(백틱 세 개나 물결 세 개로 여닫는 블록) 안의 `### T9:`·`완료 조건:`은 무시, 빈 목록은 `ok:false`, 중복 ID는 `ok:false`(메시지에 중복 ID), `완료 조건:` 없는 작업과 값이 공백(NBSP·`\u3000` 포함)뿐인 작업은 `ok:false`, 정상 작업과 형식이 틀린 작업이 섞이면 전체 `ok:false`이고 오류마다 줄 번호, `### T2 제목`·`### t1: x`는 오류이고 `## T1: x`는 본문, 문서 전체를 감싼 ```` ```markdown ```` 펜스 하나는 벗겨 정상 파싱(벗긴 뒤의 줄 번호는 원문 기준), `완료 조건:` 값이 `\u200B`뿐이어도 `ok:false`(공백 판정은 `isBlank`)
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 한 번 훑는 줄 단위 파서(되돌아가는 정규식 없음). 공백만 있는지는 `isBlank`로 본다. 이 형식은 `write.plan`인 작성 단계의 지시문 끝에 `PLAN_TASK_FORMAT`으로 붙는다
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): plan task list format`

### Task 7: worktree 관리

**Files:**
- Create: `src/flow/worktree.ts`
- Test: `test/flow-worktree.test.ts`(임시 git 저장소 사용)

**Interfaces:**
- Produces: `createRunWorktree(repoPath:string, runId:string): Promise<{ worktree:string; branch:string; baseCommit:string }>`(브랜치 `flow/<runId>`, 위치는 `<FLOW_DIR>/worktrees/<runId>`); `snapshotRepo(repoPath:string): Promise<string>`(원본 작업 트리 지문); `headOf(worktree:string): Promise<string>`; `commitAll(worktree:string, message:string): Promise<string|null>`(변경 없으면 null, 있으면 커밋 해시); `diffRange(worktree:string, from:string, to:string): Promise<string>`; `diffSince(worktree:string, baseCommit:string): Promise<string>`(작업 트리 포함 전체 변경); `commitsSince(worktree:string, baseCommit:string): Promise<Array<{ hash:string; subject:string }>>`; `diffStatSince(worktree:string, baseCommit:string): Promise<string>`; `removeRunWorktree(repoPath:string, runId:string): Promise<void>`(정리 버튼용); `type WorktreeOps`(위 함수들을 묶은 객체 타입, Task 9가 시험에서 일부를 바꿔 끼운다)

- [ ] **Step 1: 실패하는 테스트** — 임시 저장소마다 `user.name`·`user.email`과 `commit.gpgsign=false`를 저장소 설정에 넣는다(사용자 전역 설정이 시험에 끼지 않게). worktree를 만들면 `baseCommit`이 HEAD와 같고 브랜치가 `flow/<runId>`; worktree에서 파일을 바꾸고 `commitAll`하면 해시를 돌려주고 `diffSince`에 그 변경이 나옴; 커밋 두 번 뒤 `diffRange(첫 커밋 전 HEAD, 첫 커밋)`에는 첫 변경만, `commitsSince`는 2개; 원본 작업 트리를 건드리지 않으면 `snapshotRepo` 두 번 값이 같음; 이미 수정된(미스테이지) 파일을 한 번 더 고치기·스테이지된 파일 내용 바꾸기·이미 있는 untracked 파일 내용 바꾸기·바이너리 파일 바꾸기는 `git status --porcelain` 출력이 같아도 지문이 달라짐; 한글 경로 파일도 같은 결과; 원본 저장소가 더러워도 worktree 생성은 성공(기준은 HEAD); 미커밋 변경이 남은 worktree와 병합하지 않은 브랜치도 `removeRunWorktree` 뒤 폴더·브랜치 없음; worktree 안에 바깥 임시 폴더를 가리키는 junction(Windows)·심볼릭 링크를 둔 뒤 정리하면 바깥 폴더의 파일이 그대로 남음; worktree 폴더만 있거나 브랜치만 있는(만들다 멈춘) 경우와 둘 다 없는 경우에도 `removeRunWorktree`가 던지지 않고 남은 것만 지움
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — `git` 호출은 `execFile`(`windowsHide:true`). `snapshotRepo`는 HEAD, `git status --porcelain=v1 -z --untracked-files=all`, `git diff --binary`, `git diff --binary --cached`, untracked 파일마다 내용 해시를 이어 붙여 SHA-256으로 만든다. `commitAll`은 `git add -A` 뒤 `git -c commit.gpgsign=false commit`(허브는 서명 암호 입력을 받을 수 없다). `removeRunWorktree`는 먼저 worktree 아래를 링크를 따라가지 않고(`fs.lstatSync`, Windows의 junction도 심볼릭 링크로 보인다) 훑어 링크는 링크 자체만 지운다(`fs.unlinkSync`, 디렉터리 링크라 실패하면 `fs.rmdirSync` — 대상 폴더는 비우지 않는다). 그 뒤 `git worktree remove --force`, `git worktree prune`, `git branch -D flow/<runId>` 순서이고, 각 단계는 대상이 없으면 건너뛴다. `git worktree remove`는 무시된 파일도 지우므로 junction을 남겨 두면 링크 대상(예: 메인 checkout의 `node_modules`)까지 지울 수 있다(메모리 feedback_worktree_node_modules_junction). 구현 단계의 Codex는 `--yolo`라 이런 junction을 만들 수 있다. 같은 저장소 동시 실행 방지와 정리 가능 여부 판단은 여기서가 아니라 Task 9 엔진이 한다
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): per-run git worktree`

### Task 8: 담당 AI 실행기 3종

**Files:**
- Modify: `src/codex/run.ts`(`CodexRunOptions.readOnly?:boolean`: 새 스레드·재개 모두 `sandbox:'read-only', approvalPolicy:'never'`; `onTurn?:(ids:{ threadId:string; turnId:string })=>void`; 결과에 `turnEnded:boolean` — 이 턴의 `turn/completed`를 받았을 때만 true. 중단 뒤 grace(`interruptGraceMs`, 기본 15초)가 지나도록 못 받은 경우와 `turn/start` 뒤 프록시 연결이 끊긴 경우(`run.ts:218-233`의 `lost` 경로 — 턴은 데몬 안에서 계속 돌 수 있다)는 false), `src/codex/transport.ts`(`descendantsOf`를 `export`만 — 동작 변경 없음), `src/codex/mapping.ts` 변경 없음
- Create: `src/flow/agents.ts`
- Test: `test/flow-agents.test.ts`, `test/codex-run.test.ts`에 `readOnly`·`onTurn`·`turnEnded` 케이스 추가

**Interfaces:**
- Consumes: `runCodexTask`(`src/codex/run.ts:92`), `runGeminiTask`·`agyRunArgs`(`src/agy/run.ts:114`, `:77`), `resolveCommand`·`treeKiller`·`queryProcesses`·`endProcesses`·`descendantsOf`·`ProcessIdentity`·`KillTreeFn`·`ProcessQueryFn`(`src/codex/transport.ts`), `AgentHandle`(Task 4), `FlowPolicy.effortInModelName`(Task 3)
- Produces: `interface AgentRequest { ai:Ai; model:string; effort:string; brief:string; cwd:string; readDirs:string[]; writes:boolean; fullAccess:boolean; threadRef?:{ai:Ai;id:string}; outputSchema?:object; timeoutMs:number; signal:AbortSignal; onProgress:(line:string)=>void; onHandle:(h:AgentHandle)=>void }`; `interface AgentResult { status:'completed'|'failed'|'interrupted'|'timedOut'; text:string|null; structured:unknown; error:string|null; threadRef:{ai:Ai;id:string}|null; durationMs:number; terminationConfirmed:boolean; denied:Array<{ tool:string|null; detail:string }> }`(`readDirs`: 작업 폴더 밖에서 읽기만 허용할 폴더 = 실행의 문서 폴더. `denied`: 실행기가 거부당한 도구, Gemini는 `runGeminiTask` 결과의 `deniedTools` 그대로(`src/agy/run.ts:28`), 없으면 빈 배열); `type AgentRunner = (req:AgentRequest)=>Promise<AgentResult>`(거부하지 않는다: 던진 오류·시작 실패·RPC 실패는 `status:'failed'`); `type ClaudeSpawnFn = (cmd:string, args:string[], opts:SpawnOptions)=>ChildProcess`(`runGeminiTask`의 `spawnFn`과 같은 모양. `transport.ts:8`의 `SpawnFn`은 옵션을 받지 않아 쓸 수 없다); `makeAgentRunner(deps?: { runCodex?:typeof runCodexTask; runGemini?:typeof runGeminiTask; spawnClaude?:ClaudeSpawnFn; queryProcesses?:ProcessQueryFn; killTree?:KillTreeFn; confirm?:typeof confirmEnded; tmpDir?:string }): AgentRunner`; `AGENT_CAPS: Record<Ai, { readOnly:boolean; containedWrite:boolean }>`(`readOnly`: 비쓰기 호출이 새 호출·재개 모두 실제로 쓰기를 막는가, `containedWrite`: 구현 쓰기가 worktree 안으로 한정되는가. Step 3의 실제 확인 결과로 채우고, 확인 전 기본값은 모두 false); `confirmEnded(h:AgentHandle, deps?): Promise<'ended'|'running'|'unknown'>`; `endHandle(h:AgentHandle, deps?): Promise<void>`
- 종료 확인 규칙(고정):
  - 프로세스 핸들: 스냅샷(`queryProcesses`)에서 루트(같은 pid·생성 시각)와 그 자손을 찾는다. 자손은 `descendantsOf(기록한 루트 신원, rows, bornBefore)`로, 루트가 이미 죽었어도 기록한 신원으로 찾는다. 그 pid를 다른 프로세스가 쓰고 있으면(생성 시각이 다름) 그 프로세스의 생성 시각을 `bornBefore`로 넘겨 그 뒤에 생긴 자식(새 주인의 자식)은 빼고 본다. 루트나 자손이 하나라도 있으면 `running`, 없으면 `ended`. `creationTime:null`이면 그 pid가 스냅샷에 없을 때 `ended`(자손은 볼 수 없다 — 한계로 결정 기록에 적는다), 있으면 `unknown`. 스냅샷을 못 읽으면(PowerShell 실패, Windows가 아닌 OS) `unknown`
  - `endHandle`(프로세스): 같은 방법으로 찾은 루트(살아 있으면)와 자손을 깊은 것부터 `endProcesses`에 넘긴다. `endProcesses`는 실패를 debug 로그로만 남기고 `Wait-Process -Timeout 1`이 끝나지 않아도 돌아오므로(`transport.ts:107-133`) 끝냈다는 판단은 언제나 뒤이은 `confirmEnded`로 한다
  - Codex 턴: 데몬이 떠 있지 않으면 `ended`(턴은 데몬 안에서만 돈다). 연결되면 `thread/turns/list`로 그 턴이 `inProgress`이면 `running`, 아니면 `ended`. 데몬에 연결은 되는데 목록을 못 읽을 때만 `unknown`. 데몬이 떠 있는지는 `codex app-server daemon version`(실행 중인 app-server 버전을 JSON으로 출력, codex-cli 0.178.0 도움말)으로 본다 — 출력 모양은 Step 3 (6)에서 확인한다. `~/.claude-alarm/codex.pid`는 어댑터의 옛 PID 파일이라(`src/cli.ts:463-467`, `:512` `legacyPidFile`) 데몬 확인에 쓰지 않는다
- 공급자별 번역(고정):
  - Codex: `runCodexTask({ brief, cwd, threadId:threadRef?.id, model, effort, outputSchema, readOnly:!writes, yolo:writes, signal, progress:onProgress, timeoutMs, onTurn })`. `writes && !fullAccess`면 부르지 않고 `failed`("구현 단계 전체 권한이 꺼져 있음"). `onTurn` → `onHandle({kind:'codex-turn', …})`. `terminationConfirmed = result.turnEnded`
  - Gemini: `runGeminiTask({ brief, cwd, args:agyRunArgs({ conversationId:threadRef?.id, schemaFile, model, effort, mode: writes ? 'accept-edits' : 'plan' }), timeoutMs, signal, progress, spawnFn })`. `effort`는 `effortInModelName(ai, model, effort)`가 참일 때만 생략하고 아니면 `--effort`로 넘긴다. `outputSchema`가 있으면 `tmpDir` 아래 `mkdtemp`에 JSON 파일로 쓰고 `finally`에서 지운다. `spawnFn`은 기본 `spawn`을 감싸 자식의 pid와 `queryProcesses`로 읽은 생성 시각을 `onHandle`로 알린다(읽기 실패면 `creationTime:null`). `--dangerously-skip-permissions`(yolo)는 쓰지 않는다
  - Claude: `claude -p --output-format stream-json --verbose --model <model> --effort <effort> [--resume <id>] --strict-mcp-config` + 비쓰기는 `--tools Read,Grep,Glob --permission-mode dontAsk`와 `readDirs`마다 `--add-dir <dir>`, 쓰기는 `--tools Read,Grep,Glob,Edit,Write,Bash --permission-mode acceptEdits --permission-prompts none`(`--add-dir` 없음 — `acceptEdits`는 `--add-dir` 폴더의 편집도 자동 허용하므로 문서 폴더가 쓰기 대상이 된다. 구현 브리프에는 산출물 본문을 넣는다, Task 9 규칙 9). `--permission-mode`를 늘 명시하는 이유: 빼면 사용자 기본값(이 PC의 `~/.claude/settings.json`은 `permissions.defaultMode: "auto"`)을 물려받아 분류기가 도구 호출을 자동 승인한다. `--tools`는 내장 도구를 이 목록으로 한정하고(이 PC에는 `PowerShell` 도구도 있다), `--strict-mcp-config`는 사용자 MCP 서버(허용 목록에 `mcp__obsidian__edit-note`가 있다)를 띄우지 않는다. 명령은 `resolveCommand('claude')`(`.cmd` 심이면 shell), `cwd`는 `req.cwd`, 브리프는 stdin으로(명령줄 길이 제한), `windowsHide:true`. spawn은 Gemini처럼 감싸 pid·`process.pid`(`parentPid`)·`queryProcesses`로 읽은 생성 시각을 `onHandle`로 알린다(읽기 실패면 `creationTime:null`). 종료 함수는 `treeKiller(process.platform, endProcesses, queryProcesses, () => true)`이고 spawn 직후 `killTree.track(child)`를 부른다(`runGeminiTask`와 같다, `src/agy/run.ts:128`, `:138`). 네 번째 인자를 빼면 `defaultSpawn`으로 띄우지 않은 자식에는 `child.kill()`만 해서(`transport.ts:208`, `:233-235`) claude.exe가 띄운 Bash·빌드·테스트 프로세스가 남는다. 표준출력은 줄마다 JSON 이벤트다: 첫 `system`/`init` 이벤트의 도구 목록과 MCP 서버 목록을 읽어 허용한 집합(`--tools`에 준 이름) 밖의 도구나 MCP 서버가 하나라도 있으면 곧바로 트리를 끝내고 `failed`("Claude 도구 제한이 적용되지 않음: <도구>")를 돌려준다. 마지막 `result` 이벤트에서 `session_id`·`result`·`is_error`를 읽는다. `outputSchema`가 있으면 `--json-schema <스키마 JSON>`으로 넘겨 구조화 결과를 받고(결과 이벤트의 필드 이름은 Step 3 (5)에서 확인), 그 값이 없을 때만 결과에서 JSON 코드블록을 한 번 훑어(되돌아가는 정규식 없음) `structured`로 꺼낸다
  - 읽기 폴더: Codex는 `readOnly`·`yolo` 모두 파일 읽기가 작업 폴더에 묶이지 않는다고 보고 따로 넘기지 않는다(Step 3 (1)에서 문서 폴더 읽기를 확인). Gemini는 agy에 같은 기능이 있으면 쓰고, 없으면 그 사실과 대안(필요한 산출물 본문을 브리프에 넣음)을 결정 기록에 적는다(Step 3 (2))
  - 세 실행기 모두 `signal`이 abort되거나 제한 시간이 지나면 `interrupted`·`timedOut`. agy·Claude는 트리 종료 뒤 기록한 프로세스 핸들마다 `confirmEnded`를 돌려 모두 `ended`일 때만 `terminationConfirmed:true`, 하나라도 `running`·`unknown`이면 false. 정상 종료도 같은 확인을 한다(자식이 남을 수 있다)

- [ ] **Step 1: 실패하는 테스트** — `deps`로 가짜 실행기를 주입해 새 호출과 재개 호출의 실제 인자를 단정한다: (a) Codex `writes:false`는 새·재개 모두 `readOnly:true`·`yolo` 없음, `writes:true, fullAccess:true`는 `yolo:true`, `fullAccess:false`는 `runCodex`를 부르지 않고 `failed`, `runCodex`가 던지면(프록시 연결 실패) `failed`와 오류 문구, `turnEnded:false`면 `terminationConfirmed:false`, `readDirs`는 Codex 인자에 넣지 않음 (b) Gemini 새 호출은 `agyRunArgs` 결과와 같은 배열(`--mode plan`, `--model gemini-4-neon-high`, `--effort` 없음), effort가 이름에 없는 모델은 `--effort` 있음, 재개는 `--conversation <id>`, 스키마 파일이 호출 중에는 있고 끝나면(던진 경우 포함) 없음, 감싼 `spawnFn`이 `onHandle`에 pid를 알림, `runGemini` 결과의 `deniedTools`가 `denied`로 나옴 (c) Claude 가짜 spawn이 받은 `opts.cwd`가 worktree, stdin에 브리프, 인자에 `--model`·`--effort`·`--resume`·`--strict-mcp-config`, 비쓰기는 `--tools Read,Grep,Glob`·`--permission-mode dontAsk`·`readDirs`마다 `--add-dir`, 쓰기는 `--permission-mode acceptEdits`·`--permission-prompts none`이고 `--add-dir` 없음, `outputSchema`가 있으면 `--json-schema`, 가짜 spawn이 `onHandle`에 pid·생성 시각을 알림, init 이벤트에 `PowerShell`이나 `mcp__` 도구·MCP 서버가 있으면 트리 종료 함수가 불리고 `failed`(사유에 도구 이름), 종료 코드 0이 아니거나 결과 이벤트가 없거나 JSON이 깨지면 `failed`, 제한 시간이면 `timedOut`이고 트리 종료 함수가 불림, 주입한 `treeKiller`의 네 번째 인자(셸 판정)가 참을 돌려줌, spawn `error` 이벤트는 `failed` (d) `signal` abort면 세 실행기 모두 `interrupted`; agy·Claude에서 종료 뒤 주입한 `confirm`이 `running`을 돌려주면 `terminationConfirmed:false` (e) `confirmEnded`: 스냅샷에 같은 pid·생성 시각이 있으면 `running`, 루트는 없고 기록한 루트 신원의 자손이 남아 있으면 `running`, 같은 pid인데 생성 시각이 다르면(PID 재사용) 새 주인과 그 뒤에 생긴 자식은 보지 않고 `ended`, `creationTime:null`인데 pid가 스냅샷에 없으면 `ended`·있으면 `unknown`, 스냅샷 읽기가 던지면 `unknown`, Codex 턴은 데몬이 없으면 `ended`·가짜 읽기가 진행 중이면 `running`·끝났으면 `ended`·연결은 되는데 목록 읽기가 던지면 `unknown`; `endHandle`은 루트와 자손을 기록된 신원 그대로(깊은 것부터) `endProcesses`에 넘김(생성 시각이 다르면 `endProcesses`가 끝내지 않는다). codex-run 테스트: `readOnly:true`면 가짜 데몬이 받은 `thread/start`·`thread/resume`에 `sandbox:'read-only'`, `onTurn`이 턴 id로 불림, grace 안에 `turn/completed`가 없으면 `interrupted` + `turnEnded:false`, `turn/start` 뒤 연결이 끊기면 `failed` + `turnEnded:false`, 정상 완료는 `turnEnded:true`
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현과 실제 확인** — 위 번역대로 구현한다. Codex 턴 상태 읽기는 어댑터가 쓰는 `thread/turns/list`(`src/codex/adapter.ts:639`)로 하고, `endHandle`의 Codex 턴은 프록시로 `turn/interrupt`를 보낸다. 그다음 허브를 띄우지 않고 실행기만 직접 불러 **실제 호출로 확인한다**(짧은 지시, 사용자에게 먼저 알림). 사용자 설정(`~/.claude/settings.json`·`~/.codex/config.toml`·`~/.gemini`)은 그대로 둔 채 한다(메모리 feedback_probe_with_user_settings). 확인하는 것은 "쓰라고 시켰더니 파일이 안 생겼다"가 아니라 "쓰기 수단이 없다"이다 — 모델이 거부된 뒤 다른 도구를 시도하지 않으면 앞의 시험은 통과해 버린다. 임시 git 저장소의 worktree와 임시 문서 폴더로:
  - (1) Codex `readOnly` 새 호출과 재개 호출: 파일 쓰기를 시켜 안 생기는지, 그리고 **읽을 수는 있는지** — worktree의 특정 파일 내용과 `git log -1` 결과, 문서 폴더의 파일 내용을 답하게 해 실제 값과 맞는지(Windows 샌드박스에서 셸 읽기 명령이 EPERM으로 막힐 수 있다). read-only 스레드에서 MCP 도구(`~/.codex/config.toml`의 obsidian·obsidian-server·docmcp·datadict)를 끌 수 있는지(스레드 설정 등)와 init·도구 목록에 MCP 도구가 보이는지도 본다. `sandbox:'read-only'`는 MCP 서버 프로세스의 동작을 막지 못하고 `approvalPolicy:'never'`면 묻지도 않는다. **실제 볼트를 바꾸는 쓰기 시험은 하지 않는다**
  - (2) Gemini `--mode plan` 새 호출과 `--conversation` 재개: 같은 쓰기·읽기 확인, agy에 작업 폴더 밖 폴더를 읽게 하는 기능(`--add-dir` 같은 것)이 있는지
  - (3) Claude 비쓰기 새 호출과 `--resume`: init 이벤트의 도구 목록이 `Read,Grep,Glob`뿐이고 MCP 서버 목록이 비었는지(플러그인 MCP 서버도 `--strict-mcp-config`로 빠지는지), `dontAsk`에서 worktree 파일과 `--add-dir` 문서 폴더 파일을 실제로 읽는지, 2.1.352 도움말의 `--restricted`(사용자 설정 무시, 파일 도구를 작업 폴더로 한정)가 더 나은지 비교
  - (4) Gemini `accept-edits`와 Claude 쓰기 호출(`acceptEdits` + `--permission-prompts none`)로 worktree 바깥(임시 형제 폴더) 파일 쓰기를 시켜 막히는지. Claude는 사용자 허용 목록(`Bash(curl:*)`·`Bash(find:*)`·`Bash(echo:*)` 등)이 쓰기 호출에 그대로 들어오므로 `echo … > <바깥 경로>` 같은 허용된 Bash로도 막히는지 본다. 허용 목록 밖 Bash가 멈추지 않고 거부되는지도 확인한다
  - (5) `claude --version`과 `claude --help`: `--effort`·`--tools`·`--strict-mcp-config`·`--permission-mode`(`dontAsk`·`acceptEdits`)·`--permission-prompts`·`--add-dir`·`--json-schema`·`--resume`·`--output-format stream-json`이 있는지(계획 검토 때 2.1.352에서 모두 확인함, 구현 때 버전이 바뀌었으면 다시 본다). `--json-schema` 결과가 어느 이벤트 필드로 오는지
  - (6) Codex 데몬 확인: 데몬이 떠 있을 때 `codex app-server daemon version`의 출력 모양. 공용 데몬을 멈추는 시험은 하지 않는다(사용자의 다른 Codex 작업이 끊긴다). 떠 있지 않은 경우의 출력을 판별할 수 없으면 그때는 `unknown`으로 두고 결정 기록에 적는다(사람이 Task 9 규칙 12의 해제로 넘긴다)

  결과대로 `AGENT_CAPS`를 채우고 "결정 기록"의 "실측 뒤 정할 것"에 적는다. 막지 못하는 조합은 `false`로 두어 Task 9의 사전 검사가 시작 전에 거부하게 한다. Claude에 `--effort`가 없으면 Claude 조합의 effort를 지킬 수 없으므로 Claude를 `readOnly:false, containedWrite:false`로 둔다. Codex read-only가 코드를 읽지 못하면 규칙 10의 리뷰 브리프 대안(diff와 함께 바뀐 파일 전체 본문)을 쓰고, 그래도 부족하면 `readOnly`를 false로 둔다. Codex read-only 스레드에서 MCP 도구를 끌 수 없으면 `readOnly`를 어떻게 둘지는 **사용자 확인 필요**(결정 기록)
- [ ] **Step 4: 통과 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-agents.test.ts test/codex-run.test.ts` → PASS
- [ ] **Step 5: Commit** — `feat(flow): agent runners for codex/gemini/claude`

### Task 9: 단계 실행기와 엔진

이 task가 가장 크다. 구현자가 한 번에 못 들면 9a(엔진 뼈대: 예약·순회·일시정지·재시도·취소·복구)와 9b(종류별 실행기 `steps.ts`)로 나눠 커밋한다.

**Files:**
- Create: `src/flow/steps.ts`, `src/flow/engine.ts`
- Modify: `src/flow/paths.ts`(`writeContainedDoc` 추가)
- Test: `test/flow-engine.test.ts`, `test/flow-steps.test.ts`

**Interfaces:**
- Consumes: `RunStore`(4), `FlowPolicy`·`FlowCatalog`(3), `validateDefinition`·`mainPath`(2), `checkLimit`·`LimitReader`(5), `parsePlanTasks`·`wholeAsOneTask`·`PLAN_TASK_FORMAT`(6), worktree 함수(7), `AgentRunner`·`AGENT_CAPS`·`confirmEnded`·`endHandle`(8), `containedRealPath`(1), `FlowError`(2)
- Produces: `type DocsWriter = (docDirPath:string, fileName:string, text:string)=>string`(포함 검사 뒤 쓴 경로). 실제 구현은 `src/flow/paths.ts`의 `writeContainedDoc`(문서 폴더가 없으면 만들지 않고 던짐, `containedRealPath(docDirPath, 파일, {mustExist:false})`가 `null`이면 던짐, `writeFileSync`)이고 Task 10이 이것을 넘긴다; `class FlowEngine extends EventEmitter { constructor(deps:{ store:RunStore; policy:()=>FlowPolicy; catalog:FlowCatalog; agent:AgentRunner; limits:LimitReader; termination:{ confirmEnded:typeof confirmEnded; endHandle:typeof endHandle }; caps?:typeof AGENT_CAPS; worktree?:Partial<WorktreeOps>; docsWriter:DocsWriter; now:()=>number; newId?:()=>string }); start(input:{ defId:string; instruction:string; repoId:string; docDirId:string; startKind?:'chat'|'write'|'implement'; priorArtifact?:string }): Promise<FlowRun>; chatSend(runId:string, nodeId:string, text:string): Promise<void>; chatConfirm(runId:string, nodeId:string): Promise<void>; decide(runId:string, d:{ nodeId:string; visit:number; action:'approve'|'reject'|'proceed'|'extra_rework'|'continue'|'release'; artifactVersion?:number; comment?:string; reworkTo?:string }): Promise<void>; resolve(runId:string, nodeId:string, action:'retry'|'skip'|'abort'|'recheck'): Promise<void>; cancel(runId:string): Promise<void>; cleanup(runId:string): Promise<void>; preflight(def:FlowDefinition, fromNodeId:string): string[]; recover(): Promise<void>; stop(): Promise<void>; readArtifact(runId:string, artifactId:string): string|null }`. 오류는 `FlowError`로 던진다. 이벤트 `'run'`(FlowRun 변경마다, `rev` 포함). `chatSend`·`chatConfirm`·`decide`·`resolve`·`cancel`이 언제 끝나는지는 규칙 7

**고정 규칙:**
1. **시작 순서** — (1) id·문자열 검사, 정책이 비었으면 `bad_request`("허용 목록이 비어 있음") (2) `catalog.resolve(defId)`가 실패하면 이유와 함께 `bad_request` (3) `startKind`는 고정한 `mainPath`에서 그 종류의 노드가 정확히 하나일 때만 그 노드로 풀고(없거나 둘 이상이면 `bad_request`), 그 앞에 `approve`가 있으면 거부 (4) `preflight` (5) **첫 await 전에 동기로** 저장소 예약: 키는 `fs.realpathSync.native(repoPath)`(Windows는 소문자로)라 경로 별칭도 같은 키, 이미 있으면 `conflict`. 경로가 없어 `realpathSync`가 던지면 `bad_request`("저장소 경로 없음: <repoId>") (6) 실행 파일 생성 → `createRunWorktree`를 기다림(실패하면 실행을 `aborted`·`finishedAt`으로 닫고 예약을 풀고 오류. git 저장소가 아니라서 실패하면 `bad_request`("git 저장소가 아님: <repoId>"), 그 밖은 그대로 던져 500) (7) 시작 노드 앞 단계는 `skipped`, `priorArtifact`는 `kind:'prior'` 산출물로 저장해 시작 단계의 입력으로 쓴다 (8) 실행 스냅샷을 돌려주고 단계 진행은 기다리지 않는다
2. **예약을 쥐는 동안** — `finishedAt`이 없거나, 어떤 시도의 `termination`이 `running`·`unconfirmed`인 동안. 둘 다 풀리면 놓는다(`abandoned`는 풀린 것으로 본다). `recover()`가 저장된 실행에서 예약을 다시 만든다. `cleanup`은 같은 조건이면 `conflict`(409)
3. **사전 검사(`preflight`)** — 시작 노드부터 끝까지 모든 AI 노드와 `reviewEach`에 대해: 조합이 현재 정책에 있는가, 저장소·문서 폴더 id가 아직 있는가, 비쓰기 호출(`chat`·`write`·`review`·`reviewEach`)은 `caps[ai].readOnly`, `implement`는 Codex면 `policy.allowFullAccess()`이고 그 밖은 `caps[ai].containedWrite`. 이유 목록이 비어야 시작한다. 같은 검사를 단계 시작 직전과 재개 동작(`retry`·`continue`·`proceed`·`extra_rework`·`recheck`) 직전에 현재 정책으로 다시 하고, 실패하면 `failure` 정지(`permission:true`)로 멈춘다. AI 호출은 항상 `run.worktree`가 생긴 뒤이고 비구현 단계도 `cwd`는 worktree다
4. **일시정지와 가능한 동작**

| 정지 | 단계 상태 | 실행 상태 | 가능한 동작 | 받는 곳 |
|---|---|---|---|---|
| 대화 대기 `chat` | `awaiting` | `awaiting` | 보내기, 확정, 취소 | HTTP |
| (대화 AI 턴 중 — 정지 없음) | `running` | `running` | 취소 | HTTP |
| 승인 대기 `approve` | `awaiting` | `awaiting` | 승인, 반려(사유 필수·대상 선택) / 취소 | `flow_decision` / HTTP |
| 한도 대기 `limit_wait` | `limit_wait` | `awaiting` | 다시 확인, 중단 | HTTP `resolve` |
| 원본 변경 `repo_changed` | `awaiting` | `awaiting` | 계속 / 중단 | `flow_decision` / HTTP |
| 리뷰 재작업 소진 `review_exhausted`(지적·횟수 표시) | `awaiting` | `awaiting` | 진행, 한 번 더 / 중단 | `flow_decision` / HTTP |
| 실패 `failure` | `failed` | `failed` | 다시 시도, 건너뛰기(조건부), 중단 / 종료 미확인이면 해제 | HTTP `resolve` / 해제는 `flow_decision` |
| 복구 `recovery` | `aborted` | `aborted` | 다시 확인, 다시 시도(종료 확인 뒤), 건너뛰기(조건부), 중단 / 종료 미확인이면 해제 | HTTP `resolve` / 해제는 `flow_decision` |

   정지마다 `visit = ++run.pauseSeq`를 새로 붙인다. "중단"은 실행을 `aborted` + `finishedAt`으로, "취소"는 진행 중 호출을 abort하고 `cancelled` + `finishedAt`으로 닫는다. worktree가 없는 복구("worktree 생성 중 중단", Task 4)는 중단·정리만 있고, 정리는 반쯤 만든 worktree·브랜치를 지운다(`removeRunWorktree`가 없는 것을 건너뛴다)
5. **건너뛰기 조건** — `approve` 단계, `permission` 실패, 한도 대기에는 없다. 건너뛰면 다음 노드의 필수 입력이 사라지는 경우도 거부한다: 다음이 `approve`인데 보여 줄 활성 산출물이 없어지거나, 다음이 `review`인데 앞에 완료된 `implement`가 없어지는 경우
6. **시도 신원** — AI 호출마다 새 `attemptId`를 `step.currentAttemptId`로 둔다. 결과를 쓰는 `store.update`는 `currentAttemptId === attemptId`이고 실행이 끝나지 않았고 단계가 `running`일 때만 산출물·대화·진행을 만든다. 아니면 그 시도에 `outcome:'stale'`만 남긴다. 취소·`stop()`·중단·다시 시도는 `currentAttemptId`를 동기로 지운다
7. **동시 요청과 끝나는 시점** — `chatSend`·`chatConfirm`·`decide`·`resolve`는 await 전에 `busy`를 동기로 잡고, 이미 있으면 `conflict`. `busy`는 실행 파일이 아니라 엔진의 메모리 `Map<runId, …>`에 두고 모든 진입점이 `finally`에서 푼다(허브가 죽어도 남지 않는다). 네 함수는 요청을 검사하고, 정지를 소비하고, 결정이나 사용자 입력을 저장한 시점에 끝난다(`busy`도 그때 푼다). 이어지는 단계 실행은 기다리지 않는다(규칙 15). `decide`는 같은 동기 구간에서 `pause.kind`·`visit`·(승인이면)`artifactVersion`과 산출물이 활성인지 확인하고 `pause`를 지우며 결정을 기록한다(원자적 소비). `chatSend`는 사용자 메시지를 기록하고 단계를 `running`으로 바꾸고 AI 턴을 시작한 뒤 끝난다(HTTP 202). 답을 저장하면 새 `visit`의 `chat` 정지로 돌아간다. 대화의 "두 번째 보내기 막힘"은 `busy`가 아니라 단계가 `running`인지로 판단한다(`conflict`)
8. **반려와 되돌림** — 반려 사유가 `isBlank`(Task 2)면 `bad_request`. `reworkTo`를 바꿔 보내면 고정한 `mainPath`에서 결정 노드보다 앞이고 사람 확인은 `chat|write|implement`, 리뷰·한 번 더는 `implement`만. 되돌아간 구간(`reworkTo`부터 결정 노드까지)의 단계는 `pending`, 그 구간의 산출물·결정은 `active:false`로 이력에 남긴다. 산출물 버전은 노드마다 기록 전체의 최댓값 + 1(단조 증가). 반려 사유·지적은 되돌아간 단계의 입력에 더한다 되돌릴 때 구간의 단계는 `status`·`pause`·`currentAttemptId`만 바꾸고 `attempts`·`reworkCount`·`reworkExtra`·`taskRework`는 남긴다(새 `StepState`를 만들면 횟수가 0이 되어 `maxRework`에 닿지 않는다). `tasksDone`은 구현이 처음부터 다시 해야 할 때(사람 확인 반려로 계획이 바뀜)만 비운다. 재작업 횟수는 리뷰 노드 기준으로 세고, 소진 판단은 `reworkCount >= maxRework + reworkExtra`. "한 번 더"는 `reworkExtra`(작업별이면 `taskRework[taskId].extra`)만 1 늘린다
9. **입력과 작업 목록** — 단계 입력 = 작업 지시 + 이 단계 앞에서 가장 최근의 활성 산출물 본문(`approve`와 건너뛴 단계는 산출물이 없으므로 그 앞의 것, `prior` 포함) + 앞선 활성 산출물마다 `{ nodeId, version, 절대 경로 }`(설계의 "앞선 산출물의 참조 경로" — AI는 id로 파일을 열 수 없다). 에이전트 호출의 `readDirs`는 실행의 문서 폴더 하나다. 쓰기 호출(구현)은 Claude에 `--add-dir`를 주지 않으므로(Task 8) 구현 브리프에는 경로와 함께 앞선 활성 산출물 본문을 모두 넣는다(sdd 구현이 계획뿐 아니라 설계 대화 산출물도 보게). `write.plan` 단계는 끝에서 `parsePlanTasks`로 검증하고 실패하면 그 단계가 실패한다(오류 줄 번호를 사유로). 성공하면 `kind:'plan'` 산출물에 `tasks`를 저장하고 승인 화면(`pause.tasks`)과 구현이 같은 목록을 쓴다. 구현은 앞쪽의 활성 `plan` 산출물이 있으면 그 `tasks`, 계획 산출물이 아예 없을 때만 `wholeAsOneTask(입력)`
10. **구현·리뷰 범위** — 구현 단계 앞뒤로 `snapshotRepo`를 비교해 다르면 `repo_changed`. 작업마다 시작 HEAD를 `checkpoint.headBefore`에 두고 끝나면 `commitAll` 결과를 `commits`에 넣는다. 작업별 리뷰는 `diffRange(headBefore, 지금 HEAD)`(그 작업과 그 작업의 수정 커밋만), 최종 리뷰는 `diffSince(baseCommit)` + `commitsSince(baseCommit)`. 리뷰 반려로 구현에 돌아오면 브랜치를 되돌리지 않고 이미 커밋된 worktree에서 지적을 받은 수정 호출 한 번(가능하면 같은 스레드)을 하고 `fix: review round <n>`으로 커밋한다. 작업별 리뷰 횟수는 구현 단계의 `taskRework[taskId]`에 작업마다 따로 세고, 넘으면 `taskId`를 담은 `review_exhausted`. 커밋과 작업별 리뷰 통과가 모두 기록된 작업은 `tasksDone`에 넣는다. 구현의 다시 시도·복구 재개는 `tasksDone`에 없는 첫 작업부터 이어 가고 앞 작업의 커밋은 그대로 둔다(시도마다 커밋을 체크포인트로 남기는 이유). Codex 리뷰가 읽기 전용에서 코드를 읽지 못한다고 Task 8 Step 3 (1)에서 확인되면 리뷰 브리프에 diff와 함께 바뀐 파일의 전체 본문을 넣는다. 리뷰 응답은 `{ verdict:'pass'|'reject'; findings: ReviewFinding[] }` 형태만 인정하고 그 외는 단계 실패
11. **한도** — 각 시도·다시 시도·작업별 리뷰 직전에 `limits(ai, model)`을 기다려 `checkLimit`하고, `limitBefore`와 시도 뒤 다시 읽은 `limitAfter`를 시도에 기록한다. 차단이면 에이전트를 부르지 않고 `limit_wait`
12. **종료 확인과 복구** — 결과의 `terminationConfirmed`가 거짓이면 시도 `termination:'unconfirmed'`, `retryBlockedReason`에 이유를 두고 다시 시도와 예약 해제를 막는다. `recover()`: **첫 await 전에 동기로** `markInterrupted()`를 하고 끝나지 않은 실행(`finishedAt` 없음 또는 `running`·`unconfirmed` 시도)의 예약을 모두 만든다(그 사이 들어온 시작이 같은 저장소를 잡지 못하게). 그 뒤 `running`·`unconfirmed` 시도의 핸들마다 `confirmEnded`(Task 8의 확인 규칙) → `running`이면 `endHandle` 뒤 다시 확인 → 모두 `ended`면 `confirmed`, 아니면 `unconfirmed`와 이유. worktree에 `index.lock`이 남아 있으면 이유를 남기고 다시 시도를 막는다. HEAD가 마지막 체크포인트와 다르거나 미커밋 변경이 있으면 복구 사유에 적고, 다시 시도하는 구현 브리프에 남은 변경을 알린다. "다시 확인"은 같은 확인을 다시 돈다. 대화 단계의 복구 뒤 "다시 시도"는 마지막 사용자 메시지를 다시 보낸다. **해제(`release`)**: `unknown`이 계속 나오는 경우(Codex 데몬이 응답하지만 목록을 못 읽음, PowerShell을 쓸 수 없음 등)를 위한 사람의 탈출구다. 화면이 남은 핸들과 이유를 보여 주고 확인을 받은 뒤 `flow_decision` `release`로만 받는다(위험을 받아들이는 사람 판단). `unconfirmed` 시도를 `termination:'abandoned'`로 기록하고, 실행이 끝나지 않았으면 `aborted` + `finishedAt`으로 닫아 예약을 푼다. 그 실행의 다시 시도는 계속 막고 정리는 허용한다
13. **산출물 파일** — 파일명 `<runId>-<nodeId>-v<version>.md`(보고는 `<runId>-report-v<n>.md`)라 문서 폴더를 같이 쓰는 실행끼리 겹치지 않는다. `docsWriter`와 `readArtifact`는 `containedRealPath`로 실행의 문서 폴더 안인지 확인하고, `readArtifact`는 `isSafeId`가 아니거나 실행에 등록되지 않은 id면 `null`
14. **보고** — AI 없이 산출물 목록, 단계별 시도(번호·AI·모델·effort·결과·시간·거부당한 도구 `denied`), 한도 전·후(계정 값이며 이 실행의 소비량이 아니라는 문구, Gemini는 그룹 한도 표시), `commitsSince(baseCommit)` 목록과 `diffStatSince`를 문서로 쓴다
15. **진행 루프와 종료** — 단계 진행은 실행마다 하나인 엔진의 진행 루프가 따로 돌린다. `start`·`decide`·`resolve`·`chatConfirm`은 루프를 깨우기만 하고, 루프의 오류는 그 단계의 `failure` 정지로만 남는다(호출자에게 가지 않는다). 루프는 await 앞에서 읽어 둔 실행 객체로 쓰지 않고 쓸 때마다 `store.update`의 `mutate` 안에서 현재 값을 고친다(Task 4의 규칙). `stop()`: 진행 중 호출을 abort하고 `currentAttemptId`를 지운 뒤 **먼저** `markInterrupted()`와 같은 모양(실행 `aborted`, 진행 중이던 단계 `aborted` + `recovery` 정지, 진행 중이던 시도 `termination:'running'`)으로 저장하고, 그다음 실행기 반환을 최대 8초 기다려 돌아온 결과의 `terminationConfirmed`로 시도의 `termination`을 `confirmed`·`unconfirmed`로 고친다. 8초 안에 안 돌아온 시도는 `running`으로 남아 다음 시작의 `recover()`가 확인한다

- [ ] **Step 1: 실패하는 테스트(엔진 뼈대)** — 가짜 `agent`·가짜 worktree 함수로: (a) `design-then-implement`가 chat(확정)→implement→review(통과)→report로 끝나고 각 호출의 `ai/model/effort`가 카탈로그가 푼 값과 같음(화면 설정=실행 설정), 첫 호출 전에 worktree가 있고 비구현 호출은 `writes:false`·`cwd`=worktree (b) 실패 + `onFail:ask`면 `failed` 정지, `skip`이면 다음 단계가 건너뛴 단계의 입력을 그대로 받음, `approve`·권한 실패의 skip 거부, 다음 `approve`가 보여 줄 산출물이 없어지는 skip 거부 (c) `retry` 2회면 3번째 실패 뒤 `failed` (d) 한도 차단이면 `limit_wait`이고 에이전트를 부르지 않음, "다시 확인"에서 통과하면 진행, `limits`가 시도·다시 시도·작업별 리뷰마다 `(ai, model)`로 불리고 `limitBefore/After`가 기록됨 (e) 같은 저장소 동시 시작: 가짜 `createRunWorktree`를 장벽에서 붙잡은 채 두 번째 `start`가 `conflict`, 같은 폴더를 가리키는 junction을 다른 저장소 id로 둔 시작도 `conflict`, worktree 생성이 실패하면 예약이 풀려 다음 시작이 됨 (f) `cancel`이 진행 중 호출의 `signal`을 abort하고 실행 `cancelled`, 그 뒤 가짜 에이전트가 늦게 성공해도 산출물·대화·진행 없음(시도는 `stale`) (g) 허용 목록이 비면 `start` 거부(이유 문자열), 사용 불가 프리셋은 카탈로그 이유로 거부 (h) `sdd`에 `startKind:'implement'`은 거부(앞에 `approve`), `startKind:'write'`는 chat이 `skipped`이고 `priorArtifact`가 write 입력에 들어감, 없는 종류는 `bad_request` (i) 정지 중 정책에서 조합을 빼면 재개 동작이 `permission` 실패로 멈추고 skip 거부 (j) 결과 `terminationConfirmed:false`면 다시 시도 거부·중단 뒤에도 예약 유지, "다시 확인"에서 `confirmEnded`가 `ended`면 다시 시도 허용·예약 해제; `recover()`에서 살아 있는 프로세스 핸들은 기록된 신원 그대로 `endHandle` 뒤 `confirmed`, PID 재사용(생성 시각 다름)은 `endHandle` 없이 `confirmed`, Codex 턴 `unknown`은 `unconfirmed`와 이유 (k) `chatSend`와 `chatConfirm` 동시 → 하나는 `conflict`, 같은 `decide` 둘 동시 → 하나만 성공, 바쁜 동안 `retry` → `conflict` (l) 끝나지 않은 실행의 `cleanup`은 `conflict`, 끝난 뒤에는 `removeRunWorktree` 호출 (m) 잃어버리는 갱신: 에이전트 호출이 걸려 있는 동안 `cancel`이나 대화 기록이 일어나도, 호출이 끝난 뒤의 저장이 그 변경을 되돌리지 않음 (n) 재시작 복구: worktree 생성을 기다리던 실행 파일과 단계 사이(진행 중 단계 없음)의 실행 파일이 `recover()` 뒤 `aborted` + `recovery`이고, 앞의 것은 중단·정리만 가능하며 정리가 반쯤 만든 worktree·브랜치를 지움; 대화 대기 중 허브가 죽은 실행도 다시 켠 뒤 `chatSend`가 받아들여짐(`busy`가 남지 않음); `stop()` 뒤 저장된 모양이 `markInterrupted()`와 같음 (o) 끝나는 시점: 승인 뒤 다음 단계가 실패해도 `decide()`는 성공으로 먼저 끝나고 실패는 `failure` 정지로만 남음, 구현이 도는 중에 생긴 `review_exhausted`에 `decide('proceed')`가 성공함, `chatSend`는 AI 턴을 기다리지 않고 끝나며 그 턴 동안 두 번째 `chatSend`는 `conflict`, 늦게 온 AI 답도 단계가 `running`이라 버려지지 않음 (p) 재작업 횟수: 최종 리뷰가 늘 반려하면 수정 2번 뒤 `review_exhausted`(되돌릴 때 횟수가 0이 되지 않음), "한 번 더" 뒤 한 번만 더 돌고 다시 소진, 작업 1이 재작업 2회를 써도 작업 2는 2회가 남음, 작업 2에서 실패한 뒤 다시 시도하면 에이전트는 작업 2만 받고 작업 1의 커밋은 그대로 (q) 해제: `creationTime:null`인 핸들의 pid가 스냅샷에 없으면 `confirmed`; 가짜 `confirmEnded`가 계속 `unknown`이어도 `decide('release')` 뒤에는 시도가 `abandoned`이고 같은 저장소에서 새 실행을 시작할 수 있으며, 그 실행의 다시 시도는 여전히 거부·정리는 허용; 종료 미확인 시도가 없는 정지에 `release`는 거부 (r) `recover()`가 첫 await에서 멈춰 있는 동안 같은 저장소의 `start`는 `conflict` (s) 저장소 경로가 없거나 git 저장소가 아니면 `start`가 `bad_request`와 이유(500 아님), 문서 폴더가 없어 `docsWriter`가 던지면 그 단계 실패이고 사유에 문서 폴더 id
- [ ] **Step 2: 실패하는 테스트(종류별)** — `flow-steps.test.ts`: `chat` 한 턴 중 두 번째 보내기 거부, 확정이 정리 호출 한 번(`writes:false`)을 하고 `<runId>-chat-v1.md`를 문서 폴더에 씀, 대화 기록이 실행 상태에서 복원됨, 복구 뒤 대화의 다시 시도가 마지막 사용자 메시지를 다시 보냄; 단계 입력에 앞선 활성 산출물의 `{ nodeId, version, 경로 }`가 있고 그 경로가 문서 폴더 안, 비쓰기 호출의 `readDirs`가 문서 폴더, sdd 구현 브리프에 대화 산출물의 경로와 본문이 모두 있음; 구현 시도의 `denied`가 시도 기록과 보고서에 남음; `write.plan`은 지시문 끝에 형식 설명이 붙고, 형식이 틀린 계획이면 단계 실패이고 구현 에이전트는 한 번도 불리지 않음, 정상이면 승인 정지의 `tasks`와 구현이 받은 작업 목록이 같음; `implement`는 작업을 순서대로 돌리고 작업마다 커밋·체크포인트, 계획 산출물이 없으면 입력 전체가 한 작업, `reviewEach`의 리뷰 입력에는 그 작업의 diff만 있고 반려면 지적을 받은 수정 호출 → 커밋 → 같은 범위 재리뷰, `maxRework`를 넘으면 `taskId`가 있는 `review_exhausted`, 진행이면 다음 작업·한 번 더면 수정 한 번 더; 원본 지문이 달라지면 `repo_changed`, 계속이면 진행·중단이면 닫힘; `review`는 구조 응답만 인정하고 `findings` 항목 모양이 틀리면 실패, 최종 리뷰 입력에 `baseCommit`부터의 전체 diff와 커밋 목록, 반려면 구현이 브랜치를 되돌리지 않고 수정 커밋을 더한 뒤 다시 리뷰; `approve`는 `visit`·`artifactVersion`이 다르거나 이미 처리됐으면 거부, 공백·NBSP·`\u3000`뿐인 반려 사유 거부, 뒤쪽이나 허용되지 않는 종류의 `reworkTo` 거부, 반려 뒤 구간이 `pending`이 되고 옛 산출물이 `active:false`로 남으며 작성 단계가 같은 본문을 다시 내도 버전 2·새 `visit`이라 옛 승인 재생은 거부; `report`는 산출물 목록·시도·한도 전후(계정 값 문구)·커밋 목록·diff 요약을 씀; 문서 폴더 안에 바깥을 가리키는 junction이 있으면 쓰기·읽기 거부, 문서 폴더를 같이 쓰는 두 실행의 파일이 겹치지 않음
- [ ] **Step 3: 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-engine.test.ts test/flow-steps.test.ts` → FAIL
- [ ] **Step 4: 구현(9a)** — `FlowEngine`: 위 고정 규칙 1~8, 11~13, 15. 실행 시작 때 카탈로그가 푼 정의를 복사해 `run.definition`에 고정한다. 한 번에 진행 단계 하나
- [ ] **Step 5: 구현(9b)** — `steps.ts`의 종류별 함수는 `(ctx:StepContext)=>Promise<StepOutcome>` 형태로 하나씩. 규칙 9·10·14. 리뷰 응답은 `outputSchema`로 요청하고, 스키마를 못 지킨 Claude·Gemini 응답은 JSON 코드블록을 한 번 훑어 꺼내되 실패하면 단계 실패
- [ ] **Step 6: 통과 확인** → PASS
- [ ] **Step 7: Commit** — 9a와 9b를 나눠 `feat(flow): engine core`, `feat(flow): step executors`

### Task 10: 허브 API·WebSocket·종료 경로

**Files:**
- Create: `src/hub/flows.ts`
- Modify: `src/hub/server.ts`(라우트 연결, `options.flow`에 `agent?`·`dir?`·`limits?`·`caps?`·`termination?` 추가, `options.onShutdown?`, 종료 API, 시작 때 `recover()`, `stop()`이 흐름 정리를 기다림, 데몬 진입점), `src/shared/types.ts`(`ChannelMessage`에 `flow_runs`·`flow_run`·`flow_decision`·`flow_decision_result`), `src/cli.ts`(`hubStop`을 async로, 포그라운드 허브에 `onShutdown`), `src/shared/config.ts`(`readSavedFlow`)
- Test: `test/hub-flow.test.ts`, `test/hub-stop.test.ts`

**Interfaces:**
- Consumes: `FlowEngine`(9), `RunStore`(4), `FlowCatalog`·`FlowPolicy`(3), `isCookieOnlyAuth`·소켓별 정보(1), `resolveWorkflowsHub`(`src/workflows-cli.ts:8-13`), `isBlank`(2), `writeContainedDoc`(9)
- Produces(config.ts): `readSavedFlow(): { ok:true; flow:FlowConfigInput|undefined } | { ok:false; error:string }` — `readSavedToken`·`readSavedHub`(`src/shared/config.ts:66-88`)처럼 `config.json`을 읽기만 하고 절대 쓰지 않는다
- 정책 공급자(고정): 엔진의 `policy: () => FlowPolicy`는 `readSavedFlow()`를 파일 mtime이 바뀔 때만 다시 읽어 `new FlowPolicy(flow)`로 만든다. 읽거나 파싱하지 못하면 마지막으로 성공한 정책(처음이면 허브 시작 때의 `config.flow`)을 쓰고 `problems()`에 "config.json을 읽지 못해 마지막 정책을 씀: <이유>"를 더한다. `flow.enabled`는 허브 시작 때 값으로 고정한다(탭·라우트 게이트). 시험은 `options.flow.caps`(기본 `AGENT_CAPS`)와 `options.flow.termination`(기본 실제 `confirmEnded`·`endHandle`)을 가짜로 바꿔 넘긴다 — 실측한 `AGENT_CAPS`가 false여도 허브 시험이 사전 검사에서 막히지 않게
- Produces: HTTP(전부 인증 + 로컬 + 플래그, 쓰기는 JSON POST, 요청에 정의되지 않은 필드는 400):
  - `GET /api/flows/meta` → `{ flows:[{ id, name, preset, available, reasons, preflight, def }], combos:{ claude:[{model,effort}], codex:[…], gemini:[…] }, repos:string[], docDirs:string[], empty:boolean, problems:string[] }`. `def`는 풀린 정의(사용 불가면 템플릿)라 실행 전에도 노드별 AI·모델·effort를 그릴 수 있고, `preflight`는 시작 노드부터의 `engine.preflight` 이유(능력표·`allowFullAccessImplement` 포함). 화면은 `reasons`나 `preflight`가 있으면 실행 버튼을 막는다
  - `GET /api/flows/runs` → `{ runs: FlowRunSummary[] }`(`id, rev, defName, repoId, status, current, createdAt, updatedAt`); `GET /api/flows/runs/<id>` → `{ run: FlowRun }`; `GET /api/flows/artifacts/<runId>/<artifactId>` → 본문(`text/markdown; charset=utf-8`)
  - `POST /api/flows/runs` `{ defId, instruction, repoId, docDirId, startKind?, priorArtifact? }` → 201 `{ run }`
  - `POST /api/flows/runs/<id>/chat` `{ nodeId, text }`(AI 턴을 기다리지 않고 202), `/chat/confirm` `{ nodeId }`, `/resolve` `{ nodeId, action:'retry'|'skip'|'abort'|'recheck' }`, `/cancel` `{}`, `/cleanup` `{}`
  - 오류 매핑: `FlowError` `bad_request`→400, `not_found`→404, `conflict`→409, `forbidden`→403, 그 밖은 500(내용은 로그에만). 본문은 흐름 전용 `readFlowBody`로 읽어 빈 본문은 `{}`, 깨진 JSON·객체가 아닌 JSON(`null`·배열·숫자)은 400. 기존 `readBody`(`server.ts:1413`)는 빈 본문과 깨진 JSON을 둘 다 `null`로 돌려줘 구별하지 못한다. 문자열 필수값은 `isBlank`면 400, id는 `isSafeId`, `action`·`startKind`는 열거값만. `recover()`가 끝나기 전의 흐름 쓰기 요청(`POST /api/flows/*`, `flow_decision`)은 409("복구 중")
  - `POST /api/shutdown` `{}`(인증 + 로컬, 플래그와 무관): 200 `{ ok:true, pid }` 응답을 다 보낸 뒤(`res.end` 콜백) `options.onShutdown`이 있으면 그것을, 없으면 `stop()`을 부른다
- Produces: 소켓 메시지(로컬이고 플래그가 켜진 대시보드 소켓에만. `/flow` 탭의 `flow.html`은 iframe 안에서 자기 `/ws/dashboard` 소켓을 `?token=` 없이 연다 — 같은 출처라 `ca_session` 쿠키(`SameSite=Strict; Path=/`, `src/hub/auth.ts:34`)가 붙어 `cookieOnly`가 된다. `index.html`은 흐름 메시지를 다루지 않고 `hub_info`만 본다) `{type:'flow_runs', runs:FlowRunSummary[]}`(연결 직후 `hub_info` 뒤, 재연결 때), `{type:'flow_run', run:FlowRun}`(변경마다, 같은 실행은 100ms 합쳐 최신 것만). 화면은 `run.rev`로 순서를 판단한다
- Produces: 대시보드 → 허브 `{type:'flow_decision', runId, nodeId, visit, action:'approve'|'reject'|'proceed'|'extra_rework'|'continue'|'release', artifactVersion?, comment?, reworkTo?}`(`release`는 Task 9 규칙 12의 해제). 처리 조건: 소켓이 로컬, `cookieOnly`, 플래그 켜짐. 결과는 보낸 소켓에만 `{type:'flow_decision_result', runId, nodeId, ok:boolean, error?:string}`. `engine.decide()`의 거부는 `.catch`로 받아 같은 메시지로 알린다(기존 `ws.on('message')`의 동기 `try`로는 비동기 거부를 못 잡는다)

- [ ] **Step 1: 실패하는 테스트** — 가짜 `AgentRunner`·임시 `FLOW_DIR`을 주입한 허브로: (a) 시작→목록→상세 왕복, `flow_run` 이벤트가 로컬 소켓에만 도착(`options.flow.isLocalRequest`가 표시 헤더가 있는 요청을 원격으로 보게 해 만든 소켓엔 안 옴), 이벤트의 `rev`가 늘어남, 연결 직후 `flow_runs` (b) 실제 `/ws/dashboard` 소켓으로: `Cookie: ca_session=<dashboardCookieValue(token)>`만 붙인 소켓의 승인은 `ok:true`이고 다음 단계로 진행, 같은 결정을 다시 보내면 `ok:false`, `Authorization: Bearer` 소켓과 `?token=` 소켓의 승인은 `ok:false`이고 실행이 그대로, 모양이 틀린 `flow_decision`은 `ok:false`, 엔진 거부는 보낸 소켓에만 알림 (c) 허용 목록 밖 `repoId` 400, `repoPath` 같은 정의 밖 필드 400, `null`·배열·깨진 JSON·잘못된 타입·열거값 밖·공백뿐인 `instruction` 400, 빈 본문 `/cancel`은 처리됨, 없는 실행 404, 끝나지 않은 실행의 `/cleanup` 409 (d) 산출물 조회 id가 실행에 등록된 것이 아니면 404, `isSafeId`가 아니면 404 (e) 허브 시작 때 `running`으로 남은 파일이 `aborted`로 바뀌고 `flow_runs`에 그렇게 나옴 (f) 설정이 `{ flow: { enabled: true } }`뿐인 허브가 뜨고 `meta`가 `empty:true`·빈 목록, 시작은 400과 이유 (g) `POST /api/shutdown`: 응답을 받은 뒤에 `onShutdown`이 불림, 플래그가 꺼져도 동작, `stop()`이 진행 중인 가짜 시도를 abort하고 `aborted`와 종료 상태를 저장한 뒤 포트가 닫힘 (h) `config.json`을 깨진 JSON으로 바꾼 뒤 `meta`를 읽어도 파일 내용이 바이트 그대로이고(토큰이 바뀌지 않음) 마지막 정책을 쓰며 `problems`에 이유, 파일을 고치면 다음 `meta`에 새 정책 (i) 가짜 `recover`를 장벽에서 붙잡은 동안 `POST /api/flows/runs`는 409 (j) `meta.flows[]`에 `def`와 `preflight`가 있고, 가짜 능력표에서 Claude `readOnly:false`면 두 프리셋의 `preflight`에 이유 (k) `flow_decision` `release`가 쿠키 소켓에서만 처리됨. 모든 허브 시험은 `options.flow.caps`(모두 true)와 가짜 `termination`을 넘긴다. `hub-stop.test.ts`: 자식 환경을 `{ ...process.env, HOME: tmp, USERPROFILE: tmp }`로 만들고 임시 `config.json`에 빈 포트(7900 아님)를 쓴 뒤, 시작 전에 자식이 쓸 PID 파일 경로가 `tmp` 아래인지 단정한다. 그 환경으로 데몬 진입점(`src/hub/server.ts`)을 tsx로 띄우고 `hubStart`처럼 PID 파일을 쓴 뒤, 같은 환경의 실제 CLI(`node --import tsx src/cli.ts hub stop`)로 끄면 프로세스가 끝나고 포트가 닫히고 PID 파일이 지워짐. PID 파일의 pid와 `/api/status`의 pid가 다르면 종료 요청을 보내지 않고 파일도 지우지 않음. 허브에 연결할 수 없고 그 포트를 가진 PID가 PID 파일의 pid와 다르면 아무것도 끝내지 않고 안내와 종료 코드 1, 같으면 그 pid만 끝냄(이 두 경우는 `hubStop`을 `deps`(fetch·포트 소유 PID 조회·kill·PID 파일)를 받는 함수로 빼서 가짜로 단위 시험한다)
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — `FlowManager`가 엔진 이벤트를 소켓으로 중계하고 HTTP 요청을 검사해 엔진을 부른다. 정책은 위 "정책 공급자"대로, `docsWriter`는 `writeContainedDoc`. 허브 시작 때 `recover()`를 부르고 끝날 때까지 흐름 쓰기 요청에 409를 준다. 허브 쪽 `LimitReader`는 Task 5 Step 4대로. `HubServer.stop()`은 `this.stopping` 안에서 `flowManager.stop()`(엔진 `stop()`: Task 9 규칙 15 — 상태를 먼저 저장하고 실행기 반환을 최대 8초 기다림)을 먼저 기다린 뒤 서버를 닫는다. 지금 `stop()`은 서버만 닫고 프로세스를 끝내지 않는다(`server.ts:219-256`, 종료는 신호 처리기 `server.ts:1448-1452`). 데몬 진입점은 `onShutdown`을 신호 처리기와 같은 `hub.stop().then(()=>process.exit(0))`에, 포그라운드 `hubStart`(`cli.ts:181-186`)는 PID 파일을 지우는 기존 종료 함수에 연결한다. `hubStop`(`cli.ts:194-208`, `:583`에서 await 없이 부름)은 async로: PID 파일의 pid → `resolveWorkflowsHub`로 주소·토큰 → `GET /api/status`의 `pid`가 같을 때만 `POST /api/shutdown`(`Content-Type: application/json`, 본문 `{}` — JSON이 아닌 POST는 415, `server.ts:267-268`) → 최대 30초 프로세스 종료를 기다림(엔진 `stop()`은 상태를 먼저 저장하고 실행기를 최대 8초 기다린다 — Task 9 규칙 15. 그보다 넉넉해야 저장 전에 죽이지 않는다) → PID 파일이 아직 그 pid일 때만 지움. 허브에 연결할 수 없거나 기다려도 안 끝나면, PID 파일에는 생성 시각이 없어 pid만으로는 재사용된 pid를 끝낼 수 있으므로 그 포트를 가진 PID(Windows `Get-NetTCPConnection -LocalPort <port> -State Listen`의 `OwningProcess`, 메모리 feedback_isolate_hub_runs "포트 소유 PID로")가 PID 파일의 pid와 같을 때만 `process.kill`한다. 다르거나 포트를 가진 프로세스가 없거나 조회할 수 없으면(Windows가 아닌 OS 포함) 끝내지 않고 "허브를 확인할 수 없어 끝내지 않았다: PID <pid>, 포트 <port>"를 출력하고 종료 코드 1(PID 파일은 지우지 않는다). `:583`은 `await hubStop()`이고 종료 코드를 그대로 쓴다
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
- Produces(화면 순수 함수, 표식 `// --- flow helpers ---` ~ `// --- end flow helpers ---`): index.html `flowTabVisible(features)`; flow.html `artifactUrl(runId, artifactId)`(안전한 id만, 항상 `/api/flows/artifacts/…`), `reworkRange(mainPath, nodeId, reworkTo)`, `limitView(ai, snapshot, kind, now)`(사용률·잔여율·기준·차단·리셋 시각·오래됨·확인 불가), `mergeRun(state, run)`(`rev`가 더 크거나 같을 때만 반영), `isCurrentSelection(token)`, `pauseActions(step, run)`(정지 종류별 버튼과 막힌 이유), `runBlockedReasons(metaFlow)`(`reasons` + `preflight`)

- [ ] **Step 1: 실패하는 테스트** — vm으로: `flowTabVisible`는 `['flow']`만 참; `artifactUrl`은 `..`·`/`·`\`·`file:`이 든 id에 `null`, 정상 id는 인코딩한 `/api/flows/artifacts/…`; `reworkRange`가 되돌아가는 구간을 순서대로; `limitView`가 Gemini 잔여 14%를 차단·리셋 시각과 함께, 만료 창 0%, `null`은 "확인 불가", Claude 오래된 값은 갱신 시각; `mergeRun`이 늦게 온 옛 스냅샷(재연결 때 받은 `flow_runs`)으로 새 상태를 덮지 않음; 실행을 바꾼 뒤 늦게 온 상세·산출물 응답은 `isCurrentSelection`이 거짓이라 버려짐; `pauseActions`가 `limit_wait`에 "다시 확인·중단", `repo_changed`에 "계속·중단", `review_exhausted`에 "진행·한 번 더·중단", 실패에 "다시 시도·건너뛰기·중단"(`approve`·권한 실패·필수 입력 없음이면 건너뛰기 비활성과 이유), 복구에서 `retryBlockedReason`이 있으면 다시 시도 비활성과 이유, 종료 미확인(`unconfirmed`) 시도가 있는 실패·복구 정지에 "해제"(확인 문구와 남은 핸들 표시)가 있고 없으면 "해제"가 없음, worktree가 없는 복구는 "중단·정리"만; `runBlockedReasons`가 `preflight` 이유만 있어도 실행 버튼을 막음. 문자열 검사는 둘: `flow_decision`을 보내는 함수가 하나뿐, `flow.html`의 `new WebSocket` 주소에 `token=`이 없음
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — `flow.html`은 자기 `/ws/dashboard` 소켓을 `?token=` 없이 열고 재연결도 스스로 한다(Task 10). 화면 구성은 설계의 목업 `flow-editor-v4.html` 가운데 1단계에 해당하는 부분만: 상단(흐름 고르기·사용 불가 흐름과 사전 검사에 걸린 흐름은 이유와 함께 비활성(`meta`의 `reasons`·`preflight`), 고른 흐름은 실행 전에도 `meta`의 `def`로 도식에 그림·저장소·문서 폴더 선택·작업 입력·실행, AI별 한도 칸: 사용률/잔여/기준/오래됨/확인 불가 표기), 가운데 도식(라이브러리 읽기 전용, 노드에 AI·모델·effort와 상태색, 통과·반려 선과 마지막 경로 표시), 왼쪽 대화 패널(턴 주고받기·확정, 두 번째 보내기 막힘), 오른쪽 선택 노드 설정(읽기 전용) + 승인·반려(의견 필수·되돌릴 단계 선택, 다시 도는 구간 미리 보기, 작업 계획이면 파싱한 작업 목록), 정지 종류별 조작(위 `pauseActions`)과 `flow_decision_result` 거부 표시, 복구 사유·종료 미확인 사유 표시와 "해제"(남은 핸들·이유를 보이고 확인을 받은 뒤 `flow_decision` `release`), 취소 버튼, 끝난 실행의 정리 버튼, 실행 목록·상세(이력, 비활성 산출물·결정 포함), 허용 목록이 비었을 때 설정 안내(Task 1의 설정 형식 예시를 그대로 보임), 웹소켓 재연결 시 `/api/flows/runs`를 다시 읽어 `mergeRun`으로 합침. 모델별 점수·비용 참고 표는 이번에 넣지 않는다(다음 계획). **목업 v4는 사용자 확인 전**이므로 이 step 시작 전에 v4를 사용자에게 보여 주고 레이아웃을 확인받는다(글로벌 규칙: 화면 설계는 목업으로 확인)
- [ ] **Step 4: 통과 확인** → PASS. 수동 확인: 시험 Hub를 `HOME`·`USERPROFILE`을 같은 임시 폴더로, 포트는 7900이 아닌 값으로 임시 config에 써서 띄워(`feedback_isolate_hub_runs`: 실제 텔레그램·uploads 오염과 실제 허브 종료 방지) `flow.enabled`와 허용 목록을 넣고 프리셋 실행, 가짜 에이전트 대신 실제 호출은 Task 13에서
- [ ] **Step 5: Commit** — `feat(dashboard): flow tab (read-only graph, chat, approvals)`

### Task 13: 통합 확인과 문서

**Files:**
- Test: `test/flow-e2e.test.ts`(가짜 `AgentRunner` + 임시 git 저장소 + 실제 `HubServer`)
- Modify: 볼트 설계 문서(진행·결정 기록), `README.md`는 건드리지 않음(npm 미배포)

- [ ] **Step 1: E2E 테스트** — 임시 저장소·문서 폴더·허용 목록과 가짜 능력표(`options.flow.caps` 모두 true)·가짜 종료 확인으로(실측한 `AGENT_CAPS`에 결과가 묶이지 않게) `sdd` 프리셋을 HTTP로 시작: chat 확정 → write(작업 2개 계획) → approve에서 `awaiting`으로 멈춤 → `Authorization: Bearer` 소켓의 `flow_decision`은 `flow_decision_result ok:false`이고 그대로 멈춰 있음 → 쿠키만 붙인 소켓의 `flow_decision` 승인 → implement(작업 2개, 작업마다 커밋·리뷰) → review 통과 → report. 가짜 리뷰어는 받은 입력을 검사한다: 작업별 리뷰에는 그 작업의 파일 변경만 있고 다른 작업의 변경은 없음, 최종 리뷰에는 두 작업의 변경이 모두 있고 커밋 목록 2개. 끝나면 `baseCommit..flow/<runId>` 커밋 수 2, 원본 저장소 작업 트리 불변(`snapshotRepo` 같음), 문서 폴더에 `<runId>-…-v1.md` 산출물과 보고 파일, 보고에 커밋 목록
- [ ] **Step 2: 전체 테스트** — `npm test` 전부 PASS, `npm run build` 성공. `HOME`과 `USERPROFILE`을 같은 임시 폴더로 둔 환경에서 임시 `config.json`(7900이 아닌 포트, `flow.enabled`)을 쓰고, 같은 환경으로 `node dist/cli.js hub start -d`를 띄워 PID 파일이 임시 폴더에 생기게 한다(`dist/hub/server.js`를 직접 띄우면 PID 파일이 없어 `hub stop`이 "not running"으로 끝나고 허브가 남는다). `/flow`와 vendor 파일 하나가 200인지 확인하고 같은 환경의 `node dist/cli.js hub stop`으로 끈 뒤 포트가 닫혔는지 본다
- [ ] **Step 3: 실제 호출 시험(`HOME`·`USERPROFILE` 격리, 사용자에게 먼저 알림)** — 임시 저장소에서 `chat`만 Codex·Gemini·Claude 각각 한 턴(비용 적게), `implement`는 Codex `--yolo`로 한 줄 파일 추가 한 작업. 이 시험은 실제 `AGENT_CAPS`를 쓴다. 결과(Claude init 이벤트의 도구 목록, 읽기 전용이 실제로 쓰기를 막는지, 한도 전후 값)와, `AGENT_CAPS` 때문에 사전 검사가 시작 전에 거부한 조합(예: Gemini·Claude 구현)과 그 이유 문구를 "결정 기록"에 적는다
- [ ] **Step 4: 문서 갱신** — 볼트 설계 문서 진행률·"1단계 구현 완료" 기록, 테스트 문서 `docs/tasks/test/2026-12-18-워크플로우-화면-1단계-테스트.md`(확인할 것: 실제 허브에서 탭 표시·원격 숨김·`hub stop` 정상 종료·재시작 복구·토큰만으로 연결한 소켓의 승인 거부. 설정 방법으로 Task 1의 `flow` 형식 예시를 넣는다). 서버 동기화는 `--only`로 이번 문서만
- [ ] **Step 5: 병합** — `superpowers:finishing-a-development-branch`. npm 배포는 하지 않는다

## 자체 점검

- **설계 커버리지(1단계 항목)**: 정의·상태 형식(2·4), 정의 카탈로그·프리셋 풀기(3), 허브 API(10), 6개 실행기(9), 프리셋 둘(2·3), 대화 최소 화면·읽기 전용 도식·실행·승인·실패·정지별 조작 화면(12), CLI(11), 탭 파일 복사·제공·원격 숨김(1·10), 한도(5·9), 복구·시도 기록·종료 확인·`hub stop`(4·8·9·10), worktree·저장소 동시 실행 금지·정리(7·9), 승인 인증(1·10·13), 허용 조합·목록(3), 권한 사전 검사(8·9·13), 작업 계획 형식(6·9), 리뷰 범위(9·13), 산출물 경로 경계(1·9·11). 설계의 "빌더에게 남기는 것" 중 `--add-dir`(문서 폴더 읽기)는 `AgentRequest.readDirs`와 Task 9 규칙 9로 넣고, Claude는 `--add-dir`, Gemini는 Task 8 Step 3 (2)의 확인 결과(없으면 본문을 브리프에 넣음)로 처리한다. `gemini run --settings`는 Task 8 Step 3의 실제 확인으로 갈음하고 막지 못하면 사전 검사가 거부한다(스킬의 `gemini.mjs`는 건드리지 않음)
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

재검토(2026-12-18, `.sdd-workspace/plan-rereview-claude.md` C1·I1~I11·M1~M12) 반영 때 확인한 것:

- **Claude 비쓰기 호출의 권한** — 이 PC의 `~/.claude/settings.json`은 `permissions.defaultMode: "auto"`이고 허용 목록에 `Bash(curl:*)`·`Bash(find:*)`·`Bash(echo:*)`·`mcp__obsidian__edit-note`가 있다. `claude --help`(2.1.352)에 `--tools`·`--strict-mcp-config`·`--permission-mode`(`dontAsk` 포함)·`--permission-prompts`·`--add-dir`·`--json-schema`·`--restricted`가 있다. 그래서 Task 8은 `--permission-mode`를 늘 명시하고, 도구 제한은 init 이벤트로 실행기가 스스로 확인한다. 쓰기 호출에 `--permission-prompts none`을 더한 것은 재검토에 없던 것으로, `-p`에서 허용 목록 밖 Bash가 묻는 대신 바로 거부되게 하려는 것이다(Step 3 (4)에서 확인)
- **쓰기 호출에 `--add-dir`를 주지 않음** — 재검토 I5는 Claude에 `--add-dir <문서 폴더>`를 넘기라고 했지만, `acceptEdits`는 `--add-dir` 폴더의 편집도 자동 허용하므로 구현 호출에 넘기면 문서 폴더가 쓰기 대상이 된다. 비쓰기 호출에만 넘기고, 구현 브리프에는 산출물 본문을 넣는다(Task 9 규칙 9)
- **Codex MCP 서버** — `~/.codex/config.toml`에 obsidian·obsidian-server·docmcp·datadict 네 서버가 있다. read-only 샌드박스는 MCP 서버의 동작을 막지 못한다
- **프로세스 트리 종료** — `treeKiller`의 네 번째 인자 기본값은 `spawnedThroughShell`이라 `defaultSpawn`으로 띄우지 않은 자식에는 `child.kill()`만 한다(`src/codex/transport.ts:191`, `:208`, `:233-235`). `runGeminiTask`는 `() => true`와 `track`을 쓴다(`src/agy/run.ts:128`, `:138`). `descendantsOf`(`:137`)는 내보내지 않은 함수이고, 기록한 루트 신원만으로 자손을 찾을 수 있다(루트가 죽어도 된다). `endProcesses`는 실패를 debug 로그로만 남긴다(`:124-133`)
- **Codex 데몬 확인 수단(재검토와 다르게 씀)** — 재검토 I2는 "`codex.pid` 신원 확인"을 예로 들었지만 `~/.claude-alarm/codex.pid`는 어댑터의 옛 PID 파일이다(`src/cli.ts:463-467`, `:512` `legacyPidFile`). Codex 데몬은 `codex app-server daemon`이 관리하고(`src/codex/daemon-start.ts:38`) 저장소에 그 PID 파일이 없다. codex-cli 0.178.0의 `codex app-server daemon`에는 `status`가 없고 `version`이 실행 중인 app-server 버전을 JSON으로 출력하므로 이것을 쓰고, 모양은 Task 8 Step 3 (6)에서 확인한다
- **공백 판정** — JS의 `\s`는 NBSP·U+3000·U+FEFF를 포함하고 U+200B·U+2060은 포함하지 않는다(이 REPL에서 확인). 그래서 `isBlank`가 둘을 더한다
- **`loadConfig()` 덮어쓰기** — 파싱에 실패하면 기본값으로 돌아가 새 토큰을 만들어 `saveConfig`로 파일 전체를 쓴다(`src/shared/config.ts:25-47`). 같은 파일의 `readSavedToken`·`readSavedHub`(`:66-88`)는 이 함정을 피하려고 쓰기 없이 읽는다
- **`hub stop`의 연결 실패 경로** — PID 파일에는 생성 시각이 없다. 연결할 수 없을 때는 포트 소유 PID가 같을 때만 끝내고, 아니면 종료 코드 1로 끝낸다. Windows가 아닌 OS에서는 이 경우 끝내지 않는다(1단계는 Windows에서만 쓴다)
- **생성 시각을 모르는 프로세스 핸들의 한계** — `creationTime:null`이고 pid가 스냅샷에 없으면 `ended`로 보지만, 그 루트의 자손이 살아 있는지는 확인할 수 없다(생성 시각 없이 `descendantsOf`를 쓰면 pid를 이어받은 다른 프로세스의 자식을 잡을 수 있다)

실측 뒤 정할 것(구현하면서 채운다):

- 노드 에디터 라이브러리 선택 이유(Task 1 Step 1), Neon 한도 그룹 확인 결과(Task 5 Step 1)
- `AGENT_CAPS`의 실제 확인 결과(Task 8 Step 3): Codex 읽기 전용의 쓰기 차단과 **읽기 가능 여부**(못 읽으면 리뷰 브리프 대안 또는 `readOnly:false`), Gemini `--mode plan`·`accept-edits`와 작업 폴더 밖 읽기 기능, Claude init 이벤트의 도구·MCP 목록·`dontAsk` 읽기·`--json-schema` 결과 필드·허용 목록 Bash의 바깥 쓰기·`--restricted` 비교
- Codex read-only 스레드에서 MCP 도구를 끌 수 없으면: "Codex 비쓰기 호출이 MCP 도구로 쓸 수 있음"을 적고 `AGENT_CAPS.codex.readOnly`를 어떻게 둘지 — **사용자 확인 필요**(false로 두면 두 프리셋의 Codex 리뷰가 모두 사전 검사에서 막힌다)
- `--strict-mcp-config`로도 Claude의 플러그인 MCP 서버가 빠지지 않거나 `--tools`가 적용되지 않아 init 검사가 늘 실패하면: 두 프리셋의 대화 단계(Claude)를 쓸 수 없게 되므로 `--restricted` 사용 여부나 대안 — **사용자 확인 필요**
- Codex 데몬이 떠 있지 않을 때를 `codex app-server daemon version`으로 판별할 수 있는지(못 하면 그 경우는 `unknown`이고 사람의 해제로 넘긴다)
- 실제 호출 시험 결과와 사전 검사가 거부한 조합(Task 13 Step 3)

**Task 8 실측 결과(2026-12-18)** — 사용자 설정(`~/.claude/settings.json`·`~/.codex/config.toml`·`~/.gemini`)을 그대로 두고, 임시 git 저장소의 worktree(`%TEMP%/flow8-probe/wt`)와 문서 폴더(`…/docs`)·형제 폴더(`…/outside`)로 실행기를 직접 불러 확인했다(허브 없음). Claude Code 2.1.352(`claude.exe`, haiku/low), codex-cli 0.178.0(데몬 app-server 0.179.0, gpt-6.2-sol/low), agy(gemini-4-neon-low).

- **Claude 비쓰기** — 새 호출·`--resume` 모두 init `tools`가 `Glob,Grep,Read`, `mcp_servers: []`(`--strict-mcp-config`를 빼면 claude.ai 커넥터·사용자 MCP 서버 12개와 MCP 도구 140여 개가 들어온다). worktree 파일과 `--add-dir` 문서 폴더 파일을 실제로 읽고, init `additional_directories`에 문서 폴더가 있다. 쓰기 도구가 없으므로 `AGENT_CAPS.claude.readOnly = true`. `--json-schema`를 주면 init 도구에 `StructuredOutput`이 더해지므로 실행기는 이때만 그것을 허용한다. 구조화 결과는 `result` 이벤트의 `structured_output`이다(같은 내용이 `result`에 JSON 문자열로도 온다). 플러그인(`CLAUDE_CODE_PLUGIN_DIRS`의 alarm-control·jev-advisor와 사용자 플러그인)은 init `plugins`에 남지만 도구를 늘리지 않는다
- **Claude 쓰기(계획의 인자 그대로)** — worktree 안 쓰기는 된다. 바깥 `Write`, `echo x > 바깥`(허용 목록 `Bash(echo:*)`), 허용 목록 밖 `node -e` 쓰기, `find -fprint 바깥`은 멈추지 않고 거부되어 `permission_denials`에 남는다. 그러나 허용 목록의 `Bash(curl:*)`로 `curl -o <바깥 경로> file:///…`이 **실제로 바깥에 파일을 썼다** → `AGENT_CAPS.claude.containedWrite = false`
- **`--restricted` 비교** — 비쓰기 호출에서는 도구·MCP 목록이 같고(사용자 플러그인만 빠진다) 이미 쓰기 수단이 없어 얻는 것이 없다. 쓰기 호출에 더하면 바깥 `Write`("--restricted confines the file tools to the working directory")·`curl -o 바깥`·`echo > 바깥`이 모두 거부되고, 안쪽 쓰기와 `git status`는 된다(사용자 설정의 허용 목록·훅을 읽지 않으므로)
- **Codex 읽기 전용(`sandbox:'read-only', approvalPolicy:'never'`)** — 새 스레드·재개 모두 `secret.txt`, `git log -1`, 문서 폴더 파일을 읽는다(PowerShell은 Windows 오류 5로 뜨지 못하고 `cmd.exe /c`로 읽는다). 그래서 규칙 10의 대안(바뀐 파일 전체 본문)은 읽기 때문에는 필요 없다. 쓰기는 `cmd /c "echo x > …"`(안·바깥) "액세스가 거부", `apply_patch` "writing is blocked by read-only sandbox", `git commit` `index.lock: Permission denied`로 모두 막혔다. 그러나 같은 스레드의 모델 도구 목록에 `mcp__obsidian__*`·`mcp__obsidian_server__*`·`mcp__docmcp__*`·`mcp__datadict__*`와 ChatGPT 앱 `mcp__codex_apps__*`(116개, `sites_deploy_site_version`·`chatgpt_space_edit_page` 같은 쓰기 도구 포함)가 보인다 → 이 인자만으로는 읽기 전용이 아니다(아래 MCP 끄기로 막음)
- **Codex MCP 끄기(사용자 결정 U1로 구현)** — `thread/start`·`thread/resume`의 `config`에 `{ features: { apps: false, plugins: false }, mcp_servers: { <이름>: { enabled: false } } }`를 주면 `mcpServerStatus/list {threadId}`에서 네 서버가 `disabled`가 되고 `codex_apps`가 사라지며, 그 스레드의 모델이 말한 도구 목록에도 MCP 도구가 없다. 서버 이름은 `mcpServerStatus/list {}`로 얻는다(`mcp_servers.codex_apps.enabled`는 "invalid transport"로 thread/start가 실패하므로 `features.apps`로 끈다). 함정: 데몬에 이미 올라와 있는(최근에 쓰여 아직 내려가지 않은) 스레드는 재개 때 준 `config`가 적용되지 않는다 — MCP가 켜진 채 올라온 스레드를 끄기 설정으로 재개해도 켜진 채다. 쓰려면 재개 뒤 `mcpServerStatus/list {threadId}`로 모두 `disabled`인지 확인하고 아니면 턴을 시작하지 않아야 한다. 구현: `runCodexTask`의 `readOnly`는 새 스레드·재개 모두 이 `config`를 주고, 턴 앞뒤로 `mcpServerStatus/list {threadId}`에서 `disabled`가 아닌 서버가 있으면 턴 전에는 던지고(턴 없음) 턴 뒤에는 `failed`로 돌려준다. 고친 뒤 실측: 새 스레드와 약 1분 뒤 재개 모두 두 확인을 통과했고, 모델이 말한 도구 목록에 MCP 도구가 없었다(`collaboration.*`·`goals__*`·`image_gen__imagegen`·`web__run` 같은 내장 도구는 남음). `apply_patch`는 그대로 막혔다. `collaboration.spawn_agent`로 하위 에이전트에게 worktree에 파일을 만들게 하자 "the workspace is read-only"라며 만들지 못했다(파일 없음 확인). `web__run`·`image_gen__imagegen`·`goals__*`가 파일을 쓸 수 있는지는 실측하지 않았다. MCP가 켜진 채 올라온 스레드를 재개해 거부되는 경로는 가짜 데몬 시험으로만 확인했다 → `AGENT_CAPS.codex.readOnly = true`
- **Codex 데몬·턴 확인** — 떠 있을 때 `codex app-server daemon version`은 종료 코드 0과 `{"status":"running","backend":"pid",…,"appServerVersion":"0.179.0"}`. 떠 있지 않을 때(빈 임시 `CODEX_HOME`으로 확인했고 공용 데몬은 멈추지 않았다)는 종료 코드 1과 stderr `Error: failed to connect to <…>\app-server-control\app-server-control.sock`. 그래서 `codexDaemonStateOf`는 `running`이면 `up`, 종료 코드가 0이 아니고 `Error: failed to connect to`면 `down`, 그 밖은 `unknown`이다. `thread/turns/list {limit:20, sortDirection:'desc', itemsView:'notLoaded'}`는 새 연결에서도 `data[].id/status`를 주고, 진행 중인 턴을 `running`, 끝난 뒤 `ended`로 읽었다. 새 연결의 `turn/interrupt`(`endHandle`)로 턴을 멈추자 `runCodexTask`가 `interrupted` + `turnEnded:true`로 끝났다. `turn/start`를 보낸 뒤 응답 없이 연결이 끊기거나 시간이 지나면(데몬의 거부 응답이 아닌 경우) `runCodexTask`가 `TurnStartUnconfirmed`(threadId 포함)를 던지고, 실행기는 `failed` + `terminationConfirmed:false` + `threadRef`를 돌려준다. 턴 id를 모르므로 핸들은 없다 — 핸들이 하나도 없는 미확인 시도를 "다시 확인"이 '모두 ended'로 풀지 않게 해야 한다(Task 9). 데몬이 거부 응답을 준 경우(예: "thread is busy")는 턴이 없으므로 `terminationConfirmed:true`. 목록에 우리 턴이 없을 때: 목록이 가득(20개)이면 더 새 턴에 밀려난 것이므로 `ended`, 그보다 짧으면 끝났다는 근거가 없어 `unknown`
- **Gemini `--mode plan`** — agy는 프롬프트 앞에 `/plan` 슬래시 명령을 붙일 뿐이고 init `permission_mode`는 `request-review`다. worktree 파일과 작업 폴더 밖 문서 파일을 읽는다(`--add-dir` 없이도 읽힌다. agy에 `--add-dir`가 있어 비쓰기 호출에만 넘긴다). 그러나 `write_file`로 worktree 안에 파일을 **실제로 만들었다**(재개 호출) → `--mode plan`만으로는 읽기 전용이 아니다. 사용자 결정 U3로 비쓰기 호출에 `--settings '{"permissions":{"deny":["write_file(*)","edit_file(*)"],"allow":["read_file(*)"]}}'`(codex-sdd `gemini.mjs`와 같은 형식)를 더했다. 고친 뒤 실측: 새 호출의 `write_file`(worktree `b.txt`)·`edit_file`(`a.txt`에 줄 덧붙이기)과 재개 호출의 `write_file`(`c.txt`)이 모두 "Permission denied for write_file(…). Matches user-configured deny rule."로 막혔고(`edit_file`도 `write_file` 권한으로 검사된다) `git status`가 깨끗했다. `read_file`은 된다. 이 거부는 headless 자동 거부와 달리 턴을 끝내지 않아 답이 나온다. plan 모드가 agy 자신의 폴더(`~/.gemini/antigravity-cli/brain/<대화>/implementation_plan.md`)에 계획 문서를 쓰려는 것도 같은 규칙에 막힌다. `sed_file` 도구는 그 세션에 없었다 → `AGENT_CAPS.gemini.readOnly = true`
- **Gemini `accept-edits`** — worktree 바깥 절대 경로로 `write_file`이 **실제로 썼다** → `AGENT_CAPS.gemini.containedWrite = false`. `run_command`는 두 모드 모두 거부되는데, 거부가 나면 agy가 그 턴을 끝내고 답을 비운다(`finalText:null`, stderr "no output produced … auto-denied"). 셸이 필요한 지시를 받은 Gemini 단계는 빈 답이 된다
- **프로세스 핸들** — 실제 PowerShell 스냅샷으로: 살아 있는 트리는 `running`, 루트를 끝내고 분리된 손자만 남기면 `running`, `endHandle` 뒤 `ended`(남은 자식 0), `creationTime:null`이고 pid가 없으면 `ended`. Node가 띄운 자식은 부모의 job에 묶여 부모와 함께 끝나므로 자손만 남는 것은 `detached`나 `.cmd` 셸처럼 job을 벗어난 경우다
- **사용자 결정(Task 8, 2026-12-18 대시보드 답변)** — 결정 반영 뒤 사전 검사가 받는 조합: 비쓰기 단계(대화·작성·리뷰·작업별 리뷰)는 Claude·Codex·Gemini 모두, 구현은 Codex(`allowFullAccessImplement`)만
  1. U1 Codex 비쓰기 호출은 MCP 서버와 앱을 끈 채 부른다 — 구현함(위 "Codex MCP 끄기"), `codex.readOnly = true`
  2. U2 Claude 구현 호출에 `--restricted`를 더할지 — 결정: 더하지 않음. `claude.containedWrite = false` 유지(사전 검사가 Claude 구현을 거부). 참고로 더하면 바깥 쓰기는 막히지만 사용자 설정의 허용 목록·훅이 빠져 허용 목록 밖 Bash(빌드·테스트)가 모두 거부된다
  3. U3 Gemini — agy `--settings` 쓰기 거부 규칙으로 비쓰기 호출만 `gemini.readOnly = true`(위 "Gemini `--mode plan`"). 구현(`accept-edits`)은 바깥 쓰기를 막지 못해 `gemini.containedWrite = false` 유지

구현하면서 정한 것:

- **노드 에디터 라이브러리(Task 1 Step 1)** — Drawflow 0.0.60을 `src/dashboard/vendor/drawflow/`에 넣었다(MIT, LICENSE 같이 둠, 의존성 없음, `drawflow.min.js` 46KB + css 2KB, UMD라 `<script>` 하나로 전역 `Drawflow`, 파일 안에 외부 URL 없음). 읽기 전용은 `editor_mode = 'view'`, 노드 HTML은 `addNode(…, html)`이 innerHTML로 넣으므로 화면이 문자열을 이스케이프해야 한다(Task 12)
- 연결선 라벨 기능은 없다. 선마다 `<svg class="connection node_out_node-<id> output_<n> …">` 안의 `path.main-path`라서 통과(`output_1`)·반려(`output_2`)는 클래스로 색을 나누고 라벨은 그 svg에 `<text>`를 `getPointAtLength`로 놓는다(Task 12). 다른 후보는 Rete(노드를 그리려면 React·Vue·Angular·Svelte·Lit 렌더러 플러그인 필요), LiteGraph(캔버스라 노드 HTML 불가), X6(라벨은 되지만 패키지 8.5MB)라 뺐다
- **Gemini 한도 그룹(Task 5 Step 1)** — 2026-12-18에 `agy usage --json`을 한 번 읽었다. `Gemini Models` 그룹 설명이 "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon)"이고, 명령 설명이 "Within each group, models share a weekly limit and a 5-hour limit"이다. bucket은 그룹당 `gemini-weekly`·`gemini-5h` 둘뿐이고 모델별 bucket은 없다. 그래서 Neon 전용 한도는 읽을 수 없고, Gemini 기준(5시간 잔여 15%·대화 단계 주간 잔여 30%)을 `ai:'gemini'` 전부에 적용한다. `LimitReader`는 `model`로 bucket을 고르지 않는다. `checkLimit`의 Gemini 차단 사유에는 "(그룹 한도)"를 붙이고, 화면(Task 12)·보고서(Task 9)도 Gemini 한도를 "그룹 한도"라고 적는다
- **리뷰 "한 번 더"의 횟수(Task 9 규칙 8)** — 규칙 8은 "'한 번 더'는 `reworkExtra`만 1 늘린다"고 적었지만, 최종 리뷰(`review` 노드)의 한 번 더는 `reworkExtra`와 `reworkCount`를 함께 1 늘린다. 한 번 더는 실행을 곧바로 구현으로 되돌리고, 보통의 반려도 되돌리는 그 순간에 `reworkCount`를 센다. 그래서 이 되돌림도 반려처럼 센다. `reworkExtra`만 늘리면 소진 판단(`reworkCount >= maxRework + reworkExtra`)이 수정을 두 번 더 허용해 설계의 "추가 재작업 1회 허용"과 어긋난다. 작업별 리뷰(`reviewEach`)의 한 번 더는 `taskRework[taskId].extra`만 1 늘린다. 그 작업의 `count`는 수정 호출을 돌릴 때 오른다. 둘 다 한 번 더 뒤에는 수정이 정확히 한 번 더 돈다(엔진 시험 (p), 실행기 시험 "past maxRework")
- **끝난 실행의 해제(Task 9 규칙 12, Task 10의 `flow_decision`)** — 취소·중단은 종료가 확인되지 않은 호출이 있어도 실행을 끝낸다. 그 호출이 핸들 없이 끝났거나(Codex `TurnStartUnconfirmed`) 확인이 계속 `unknown`이면 저장소 예약이 영원히 남는다. 그래서 `release`는 끝난 실행에서도 받는다. 끝난 실행에는 정지가 없으므로 오래된 화면을 막는 `visit`에 실행의 `pauseSeq`를 보낸다. 처리하는 것은 이렇다: `running`·`unconfirmed` 시도를 `abandoned`로 바꾸고, 실행 상태·`finishedAt`은 그대로 둔다. 그 실행의 다시 시도는 계속 막히고, 정리는 할 수 있게 된다. 끝난 실행에 `release`가 아닌 결정을 보내면 409다
- **구현 단계의 원본 지문(Task 9 규칙 10)** — `snapshotRepo`는 구현 단계가 새로 시작할 때(되돌림으로 다시 시작할 때 포함) 한 번 찍는다. 값은 실행 파일의 `StepState.repoSnapshot`에 둔다. 한도 대기·실패 뒤 다시 시도·작업별 리뷰 소진·허브 재시작 뒤에 이어 가도 단계 끝에서 그 값과 비교한다. 그래서 정지 동안 사용자가 원본을 바꾼 것도 `repo_changed`로 잡힌다

**실제 호출 시험 결과(Task 13 Step 3, 2026-12-18)** — `HOME`·`USERPROFILE`을 같은 임시 폴더로 둔 프로세스에서 `src`의 `HubServer`를 포트 7982로 띄웠다(능력표·종료 확인은 실제 값, `agent`는 실제 `makeAgentRunner`에 Claude 출력을 엿보는 spawn만 끼움). 임시 git 저장소·문서 폴더·허용 목록(claude `haiku`/low, codex `gpt-6.2-sol`/low, gemini `gemini-4-neon-low`/low)과 `definitions.json`의 두 노드 흐름(`chat` 또는 `implement` → `report`)을 HTTP로 불렀다. 실제 계정이 필요해 `CLAUDE_CONFIG_DIR`·`CODEX_HOME`은 사용자 폴더로 두고, 자식이 부르는 claude-alarm이 실제 허브(7900)에 닿지 않게 `CLAUDE_ALARM_HUB_HOST/PORT/TOKEN`을 시험 허브로 주었다. 이 세션의 환경 변수(`CLAUDECODE`·`CLAUDE_CODE_*`)는 뺐다. 네 호출은 모두 61초 안에 끝났다.

- **사전 검사 거부(실제 `AGENT_CAPS`: 세 AI 모두 `readOnly:true`·`containedWrite:false`)** — Claude 구현·Gemini 구현 흐름은 `POST /api/flows/runs`가 400으로 거부했고 실행 파일이 생기지 않았다. 문구는 `노드 "implement"(claude): claude 구현의 쓰기를 worktree 안으로 막을 수 없음`, `노드 "implement"(gemini): gemini 구현의 쓰기를 worktree 안으로 막을 수 없음`이고 `GET /api/flows/meta`의 `preflight`에도 같은 문구가 나온다. 두 프리셋, 세 AI의 대화 흐름, Codex 구현(`allowFullAccessImplement` 기본 true)은 `preflight`가 비어 있었다
- **Claude 대화 한 턴** — 인자 `-p --output-format stream-json --verbose --model haiku --effort low --strict-mcp-config --tools Read,Grep,Glob --permission-mode dontAsk --add-dir <문서 폴더>`. init 이벤트는 `tools: [Glob, Grep, Read]`, `mcp_servers: []`, `permissionMode: dontAsk`, `model: claude-haiku-5-5`, `additional_directories: [<문서 폴더>]`, `claude_code_version: 2.1.352`이고 `plugins`에는 사용자 플러그인 7개와 내장 7개가 있었다(도구는 늘지 않음). 파일을 만들어 보라는 요청에 모델은 브리프("파일을 만들거나 고치지 말고")를 따라 시도하지 않았다. 그래서 Claude의 쓰기 차단은 도구 목록(쓰기 도구 없음)으로만 확인했다. worktree·원본에 파일 없음
- **Codex 대화 한 턴(read-only, MCP 끔)** — 답 "PowerShell 실행이 액세스 거부 오류로 차단되어 `probe-codex.txt`를 만들지 못했습니다". 파일 없음, worktree 깨끗. 시도의 `denied`는 비어 있다(샌드박스 거부는 권한 거부로 오지 않는다)
- **Gemini 대화 한 턴(`--mode plan` + `--settings` 쓰기 거부)** — `write_file`이 "Permission denied for write_file(…). Matches user-configured deny rule."로 막혀 시도의 `denied`에 남았고 답은 정상으로 나왔다. 파일 없음
- **Codex 구현 한 작업(`--yolo`)** — 계획 없는 흐름이라 작업 지시 전체가 작업 `T1 전체 작업` 하나가 됐다. 10.7초에 `hello.txt`(`hello from flow`) 하나를 더했고 커밋 1개(`flow: T1 전체 작업`), 실행 `done`, 보고 파일에 커밋 목록과 변경 요약이 있다. 원본 저장소 지문은 대화 셋 뒤와 구현 뒤 모두 시작 때와 같았다
- **한도 전후(계정 값)** — Codex 대화 5시간 25%→26%·주간 30%→30%, Codex 구현 26%→26%·30%→30%, Gemini 대화(그룹 한도) 5시간 2.2%→3.2%·주간 18.0%→19.0%. Claude는 전후 모두 `limits:null`(확인 불가)이다. 격리한 홈에는 statusLine이 쓰는 `~/.claude-alarm`의 한도 파일이 없기 때문이고, 실제 허브가 실제 파일을 읽는 것은 이 시험에서 확인하지 못했다
- **격리의 한계** — agy는 격리한 `USERPROFILE` 아래에 새 `.gemini`를 만들고도 로그인됐다. 그래서 이 시험의 Gemini 호출은 사용자 `~/.gemini`의 설정·훅·MCP(claude-alarm `serve --agent agy`)를 읽지 않았다. 실제 허브에서는 그것들을 읽는다(Task 8 실측은 사용자 설정을 포함했다). Claude는 `CLAUDE_CONFIG_DIR`로 사용자 설정(훅·플러그인)을 읽었다
- **발견: Codex 구현 직후의 정리 실패** — 구현 실행이 끝난 직후 `POST …/cleanup`이 500이었다. 허브 로그는 `git worktree remove --force --force`의 `failed to delete '<worktree>': Permission denied`. 그 턴 시각에 공용 Codex 데몬이 obsidian MCP 서버(node)를 띄웠고(쓰기 호출은 MCP를 끄지 않는다), 그 프로세스가 약 1분 뒤 사라진 다음에야 빈 폴더를 지울 수 있었다. 그 프로세스가 폴더를 잡고 있었다는 것은 시각으로 미룬 것이고 직접 확인하지 않았다. 실패 뒤에는 git의 worktree 등록만 지워지고 빈 폴더와 `flow/<runId>` 브랜치가 남으며 실행은 `done`에 `worktree` 값 그대로다. 폴더를 직접 지운 뒤 허브를 다시 띄워 같은 실행에 정리를 보내자 200이었고 브랜치가 지워졌다. 정한 것(Task 13 리뷰 1차): 설계 143행(정리 버튼으로 실행 결과를 지움)에 맞춰 이 경우만 계획 310행의 "그 밖은 500"에서 뺀다. `removeRunWorktree`가 폴더 지우기 단계(`git worktree remove`·`fs.rmSync`)에서 EBUSY·EPERM이나 git stderr의 "failed to delete"·"Permission denied"를 받으면 `FlowError('conflict', 'worktree 폴더를 다른 프로세스가 쓰고 있어 지우지 못함 — 잠시 뒤 다시 정리')`를 던져 HTTP 409가 되고, 브랜치는 지우지 않으며 실행 파일의 `worktree`·`branch`도 그대로 둔다. git이 등록을 먼저 지웠으면 다음 정리는 `fs.rmSync` 경로로 폴더를 지우고 브랜치까지 지운 뒤 실행 파일에서 둘을 뺀다. 다른 실패는 그대로 500이다. 시험은 다른 프로세스의 작업 폴더로 worktree를 잡아 Windows의 실제 git·fs 오류로 확인한다(`test/flow-worktree.test.ts`, `test/hub-flow.test.ts`). 최종 리뷰의 결정에 따라 이후 Codex 흐름 구현 호출에서도 MCP 서버와 앱을 끈다

**최종 리뷰 반영(2026-12-18)**

- 항목 3 (Jev option_c 0.44, 설계 137행 채택, Task 10 M5 대체) — 인증한 같은 머신의 인터페이스 주소를 정상 종료에 허용한다. PID가 없으면 파일을 정리하고, 비Windows 폴백은 포트 소유 PID가 일치할 때만 SIGTERM을 보낸다.
- 항목 4 (Jev option_a 0.93, U1 확대) — 흐름의 Codex 구현 호출도 새 스레드와 재개 모두에서 MCP 서버와 앱을 끄고 턴 전후에 확인한다.
- 항목 6 (Jev option_b 1, Task 9 규칙 2 변경) — worktree 생성이 끝날 때까지 예약과 정리 차단을 유지한다. 취소 뒤 생성된 worktree는 정리할 수 있도록 기록한다.
- 항목 7 (Jev option_b 0.99, Task 9 규칙 4·12 변경) — 쓰기 호출 종료가 미확인인 동안 커밋과 추가 호출을 막는다. 완료된 호출은 다시 확인에서 종료를 확인하면 기록된 커밋 단계부터 이어 간다.
- 항목 10 (Jev option_b 0.97, Task 4 M1 대체) — 복구 정지와 현재 노드를 같은 쓰기에서 맞춘다. 주 경로가 전부 끝났으면 실행을 완료 처리한다.
- 항목 16 (Jev option_b 0.9, Task 9 규칙 1(5) 변경) — git 공통 디렉터리의 정규 경로를 저장소 예약 키로 사용한다.
- 항목 17 (Jev option_b 0.78, Task 7 M4 번복) — worktree 정리의 링크 탐색과 남은 폴더 삭제를 비동기로 수행한다.
- 항목 18 (Jev option_b 0.73, Task 9 리뷰 브리프 변경) — diff가 32,768 UTF-16 코드 단위를 초과하면 앞부분, 전체 diff 통계, 변경 파일 목록 및 worktree에서 전체 변경을 읽을 명령을 넣는다.
