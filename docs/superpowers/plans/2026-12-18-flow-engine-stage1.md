# 워크플로우 화면 1단계(엔진과 대화) 구현계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 웹 새 탭에서 흐름(프리셋 2개)을 골라 작업을 실행하면, 허브가 6종 단계를 차례로 돌리고 사람 확인에서 멈추는 엔진과 최소 화면을 만든다.

**Architecture:** 허브 안에 `src/flow/`(정의 검증·실행 상태 저장·단계 실행기·엔진)를 두고, `src/hub/flows.ts`의 `FlowManager`가 HTTP·WebSocket·CLI를 중계한다. 화면은 `index.html`과 별도 파일(`src/dashboard/flow.html` + 노드 에디터 라이브러리)로 탭을 열 때 불러온다. 담당 AI는 `runCodexTask`·`runGeminiTask`를 직접 부르고 Claude만 `claude -p` 프로세스다.

**Tech Stack:** TypeScript(ESM, tsup), `node:test` + tsx, `ws`, 노드 에디터 라이브러리 1개(Task 1에서 고름).

**Spec:** `Projects/claude_alarm/docs/tasks/2026-12-18-워크플로우-화면-설계.md` (볼트). 설계의 "단계로 나눠 짓기" 1단계만 이 계획이 다룬다. 2단계(노드 편집·저장한 흐름·구현 "동시에"·flow 방식 프리셋)와 3단계(다듬기)는 1단계 병합 뒤 별도 계획으로 쓴다.

## Global Constraints

- 탭·API는 설정 `flow.enabled`(기본 false)로 켠다. 첫 버전은 브랜치에서 로컬 빌드로만 쓰고 npm에 올리지 않는다
- 기존 npm 사용자에게 새 탭이 보이거나 추가 요청이 생기면 안 된다. 탭은 로컬 소켓의 `hub_info.features`에 `'flow'`가 있을 때만 나타난다
- 새 API(`/api/flows/*`)·새 탭 파일·흐름 WebSocket 이벤트는 인증 + 로컬 접속(`isLocalRequest`) + `flow.enabled` 셋 다 필요하다. 원격에는 탭 파일도 안 준다
- 정의·실행 상태 파일: `~/.claude-alarm/flows/definitions.json`, `~/.claude-alarm/flows/runs/<runId>.json`. 쓰기는 허브만(CLI `flow list|status`는 허브가 꺼져 있을 때만 파일을 읽는다)
- 단계 종류 6개: `chat`(대화) `write`(작성) `implement`(구현) `review`(리뷰) `approve`(사람 확인) `report`(보고). 담당 AI: `claude` `codex` `gemini`
- 연결 규칙(B): 단일 경로 + 리뷰/사람 확인의 `reject` 선만 되돌림. 고립·순환·갈래·앞이 아닌 반려 대상은 저장 때 거부
- 허용 조합 (담당 AI, 모델, effort)·대상 저장소·문서 저장 폴더는 `config.json`의 `flow` 허용 목록에서만 고른다. 클라이언트는 경로를 보내지 않고 목록의 ID만 보낸다
- `chat`·`write`·`review`·`report` 단계에서 AI는 파일을 쓰지 않는다(허브가 결과를 문서 저장 폴더에 쓴다). `implement`만 실행의 worktree 안에서 쓴다. Codex `--yolo`는 `flow.allowFullAccessImplement`(기본 true)가 켜졌을 때만
- 한도: Neon은 5시간 잔여 15% 미만이면 차단(주간 잔여 30% 미만은 `chat`만). Claude·Codex는 5시간 사용 80% 이상이면 차단. 만료된 창(`resetsAt <= now`)은 0%, 읽기 실패는 막지 않음
- 실패 시 동작: `ask`(기본) | `retry`(N회) | `skip`. 다른 AI로 대체 없음. `approve` 단계에는 skip 없음. 한도 차단·권한 검사 실패는 자동 skip 안 함
- 승인·반려는 대시보드 브라우저 세션(쿠키 인증된 WebSocket)에서만 받는다. CLI·토큰 헤더는 거부
- 주석은 영어로, 코드에서 역추론 안 되는 것만(글로벌 규칙)

## Review Focus

- 허브가 꺼져 있을 때 `flow start`: 허브를 새로 띄우지 않고 "허브가 꺼져 있다"고 알린다
- 플래그가 꺼진 허브: `/api/flows/*`는 404, 탭 파일 404, 소켓에 `'flow'` 기능 없음
- 같은 저장소에서 실행 두 개 동시 시작: 두 번째는 거부
- 리뷰 응답이 JSON 형식이 아니거나 `verdict`가 없을 때: 통과로 보지 않고 단계 실패
- 허브 재시작 직후 "진행"으로 남은 단계: `aborted`로 바뀌고 다시 시작·건너뛰기·중단을 묻는다(자동 재개 없음)
- 승인 요청이 오래된 산출물 버전·이미 처리된 노드를 가리킬 때: 거부
- 허용 목록이 비어 있을 때 실행 시작: 이유를 담아 거부(화면은 설정 안내)

## 파일 구조

| 파일 | 책임 |
|---|---|
| `src/flow/types.ts` | 정의·실행 상태·단계 설정 타입(모든 task의 공용 계약) |
| `src/flow/definition.ts` | `validateDefinition`: 연결 규칙(B)·조합·종류별 필수 항목 검사 |
| `src/flow/presets.ts` | 프리셋 둘("설계 후 바로 구현", "sdd 방식") |
| `src/flow/policy.ts` | `FlowPolicy`: `config.flow`에서 허용 조합·저장소·문서 폴더 읽기·검사 |
| `src/flow/run-store.ts` | 실행 상태 파일 읽기·쓰기(원자적, 직렬화), 시작 때 복구 |
| `src/flow/limits.ts` | `checkLimit`: 한도 기준 판단 |
| `src/flow/tasks.ts` | 구현계획 문서에서 작업 목록 파싱·검증 |
| `src/flow/worktree.ts` | 실행마다 `flow/<runId>` worktree 만들기·원본 상태 비교 |
| `src/flow/agents.ts` | `AgentRunner` 3종(codex·gemini·claude) |
| `src/flow/steps.ts` | 종류별 실행기 6개 |
| `src/flow/engine.ts` | `FlowEngine`: 단계 순회·되돌림·재시도·취소·승인 대기 |
| `src/hub/flows.ts` | `FlowManager`: 엔진 소유, HTTP 핸들러·WS 알림 |
| `src/hub/server.ts` | 라우트 연결, 정적 파일, `hub_info` 기능 표시, 종료 API |
| `src/flow-cli.ts` | `claude-alarm flow start|status|list` |
| `src/dashboard/flow.html` (+ `src/dashboard/vendor/`) | 새 탭 화면 |
| `test/flow-*.test.ts`, `test/hub-flow.test.ts` | 각 단계의 테스트 |

---

### Task 1: 설정·기능 표시·탭 파일 제공·라이브러리 고르기

**Files:**
- Modify: `src/shared/types.ts`(`AppConfig.flow`, `FlowConfig`), `src/shared/constants.ts`(`FLOW_DIR`, `FLOW_FEATURE='flow'`), `src/hub/server.ts`(`serveFlowAsset`, `hub_info`, `handleHttp`), `package.json`(`build` 복사 단계·`files`)
- Create: `src/dashboard/vendor/<lib>/…`(라이브러리 파일), `src/dashboard/flow.html`(빈 틀)
- Test: `test/hub-flow-gate.test.ts`

**Interfaces:**
- Produces: `FlowConfig = { enabled: boolean; combos: Array<{ ai: 'claude'|'codex'|'gemini'; model: string; effort: string }>; repos: Array<{ id: string; path: string }>; docDirs: Array<{ id: string; path: string }>; allowFullAccessImplement: boolean }`; `AppConfig.flow?: FlowConfig`; 상수 `FLOW_DIR = path.join(CONFIG_DIR,'flows')`, `FLOW_FEATURE`
- Produces: HTTP `GET /flow` → `flow.html`, `GET /flow/vendor/*` → 라이브러리 파일(경로 탈출 거부)

- [ ] **Step 1: 라이브러리 고르기.** 조건(프레임워크 불필요, 저장소에 넣을 수 있음, CDN 금지, 라이선스 호환)으로 후보(예: Drawflow)를 npm에서 받아 라이선스·크기·읽기 전용 모드·노드 HTML 지정·연결선 라벨 가능 여부를 확인한다. 고른 이유를 이 계획의 맨 아래 "결정 기록"에 두 줄로 쓴다. 조건을 못 채우면 멈추고 사용자에게 묻는다
- [ ] **Step 2: 실패하는 테스트 작성** — `hub-flow-gate.test.ts`: (a) `flow.enabled` 꺼짐: `GET /flow` 404, `/api/flows/runs` 404, 대시보드 소켓의 `hub_info.features`에 `'flow'` 없음 (b) 켜짐 + 로컬: `/flow` 200 `text/html`, `/flow/vendor/../../config.json` 404, 기능에 `'flow'` 있음 (c) 인증 없는 `/flow` 401 (d) `isLocalRequest`가 거짓인 요청(테스트에서 `isLocalRequest`를 스텁)에는 켜져 있어도 404
- [ ] **Step 3: 실패 확인** — `npm test -- --test-name-pattern "flow gate"` 대신 `node --import tsx --import ./test/isolate-home.ts --test test/hub-flow-gate.test.ts` → FAIL
- [ ] **Step 4: 구현** — 위 타입·상수 추가. `HubServer`가 `config.flow?.enabled === true`를 읽어 `this.flowEnabled`로 두고, `handleHttp`에 `/flow`·`/flow/vendor/*`·`/api/flows/*` 분기를 넣는다(켜짐 + `isLocalRequest` 아니면 404, 인증은 기존 `authorized` 뒤). `hub_info` 전송 지점(server.ts:727 근처)은 `isLocalRequest(req)`이고 켜졌을 때만 `'flow'`를 features에 더한다. 대시보드 소켓은 지금 `req`를 받지 않으므로 `handleDashboardConnection(ws, req)`로 바꾸고 소켓별 `isLocal`을 기억한다(Task 10이 이 값으로 흐름 이벤트를 걸러 보낸다). `package.json` build 복사 단계에 `src/dashboard/flow.html`과 `src/dashboard/vendor`를 `dist/dashboard/`로 복사를 더하고 `files`에도 넣는다(npm 배포는 안 함)
- [ ] **Step 5: 통과 확인** — 같은 명령 → PASS. `npm run build && ls dist/dashboard` 로 복사 확인
- [ ] **Step 6: Commit** — `feat(flow): config flag, local-only flow tab asset route`

### Task 2: 타입·정의 검증·프리셋

**Files:**
- Create: `src/flow/types.ts`, `src/flow/definition.ts`, `src/flow/presets.ts`
- Test: `test/flow-definition.test.ts`

**Interfaces:**
- Produces(types.ts): `StepKind = 'chat'|'write'|'implement'|'review'|'approve'|'report'`; `Ai = 'claude'|'codex'|'gemini'`; `OnFail = {mode:'ask'} | {mode:'retry'; times:number} | {mode:'skip'}`; `StepNode = { id:string; kind:StepKind; label:string; x:number; y:number; ai?:Ai; model?:string; effort?:string; instruction?:string; onFail?:OnFail; implement?:{ mode:'sequential'; reviewEach?:{ ai:Ai; model:string; effort:string; maxRework:number } }; review?:{ maxRework:number; reworkTo:string }; approve?:{ reworkTo:string } }`; `Edge = { from:string; to:string; kind:'next'|'reject' }`; `FlowDefinition = { id:string; name:string; preset:boolean; nodes:StepNode[]; edges:Edge[] }`
- Produces(definition.ts): `validateDefinition(def: FlowDefinition, policy: Pick<FlowPolicy,'comboAllowed'>): { ok:true } | { ok:false; errors:Array<{ code:'orphan'|'cycle'|'branch'|'bad_reject'|'review_without_implement'|'combo_not_allowed'|'missing_field'|'duplicate_id'|'no_start'|'no_end'; nodeId?:string; message:string }> }`; `mainPath(def): string[]`(시작→종점 노드 id 순서)
- Produces(presets.ts): `PRESETS: FlowDefinition[]`(id `design-then-implement`, `sdd`)

- [ ] **Step 1: 실패하는 테스트** — 각 `code`마다 정의 하나씩: 고립 노드→`orphan`, `next` 선이 앞으로 돌아가면 `cycle`, 노드 하나에서 `next`가 둘이면 `branch`, 반려가 같은 경로 앞이 아닌 노드를 가리키면 `bad_reject`, 구현 앞에 놓인 리뷰는 `review_without_implement`, 허용 목록 밖 조합은 `combo_not_allowed`, `approve`·`report`에 `ai`가 있어도 무시되지만 `chat`에 `ai` 없으면 `missing_field`. 그리고 두 프리셋이 `ok:true`이고 `mainPath`가 설계의 단계 순서(설계 후 바로 구현: chat→implement→review→report, sdd: chat→write→approve→implement(reviewEach)→review→report)와 같다
- [ ] **Step 2: 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-definition.test.ts` → FAIL(모듈 없음)
- [ ] **Step 3: 구현** — 위 시그니처대로. `next` 선만으로 단일 경로를 따라가며 고립·순환·갈래를 찾고, `reject` 선은 경로 위치(인덱스)가 작은 노드로만 허용. 프리셋의 모델·effort 기본값은 `policy`와 무관한 상수로 두되 `comboAllowed`가 거부하면 시작 때 사용자가 고쳐야 하므로 프리셋 노드에는 `ai`만 채우고 모델·effort는 `FlowPolicy.defaultsFor(ai)`가 채우게 한다(Task 3)
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): definition types, validation (connection rule B), presets`

### Task 3: 허용 정책

**Files:**
- Create: `src/flow/policy.ts`
- Test: `test/flow-policy.test.ts`

**Interfaces:**
- Consumes: `FlowConfig`(Task 1), `Ai`(Task 2)
- Produces: `class FlowPolicy { constructor(cfg: FlowConfig | undefined); comboAllowed(ai:Ai, model:string, effort:string): boolean; combosFor(ai:Ai): Array<{model:string;effort:string}>; defaultsFor(ai:Ai): {model:string;effort:string}|null; repoPath(id:string): string|null; docDirPath(id:string): string|null; isEmpty(): boolean; allowFullAccess(): boolean }`

- [ ] **Step 1: 실패하는 테스트** — 목록 밖 조합 거부, 이름에 effort가 든 Gemini 모델(`gemini-4-neon-high`)은 목록의 이름 그대로만 통과, 미지정 ID는 `null`, `cfg` 없음이면 `isEmpty()` 참이고 `allowFullAccess()`는 기본 true(설정에 `allowFullAccessImplement:false`면 false)
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 순수 클래스. 경로는 `path.resolve`로 정규화해 저장
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): allow-list policy`

### Task 4: 실행 상태 저장소

**Files:**
- Create: `src/flow/run-store.ts`
- Test: `test/flow-run-store.test.ts`

**Interfaces:**
- Consumes: `FlowDefinition`(Task 2), `writeJsonAtomic`/`readJsonObject`(`src/shared/json-file.ts`)
- Produces(types.ts에 추가): `StepStatus = 'pending'|'running'|'awaiting'|'done'|'failed'|'skipped'|'cancelled'|'aborted'|'limit_wait'`; `RunStatus = 'running'|'awaiting'|'done'|'failed'|'cancelled'|'aborted'`; `StepState = { nodeId:string; status:StepStatus; attempts:number; ai?:Ai; model?:string; effort?:string; threadRef?:{ ai:Ai; id:string }; artifacts:Array<{ id:string; version:number; file:string }>; error?:string; startedAt?:number; endedAt?:number; limitBefore?:unknown; limitAfter?:unknown }`; `FlowRun = { id:string; defName:string; definition:FlowDefinition; instruction:string; repoId:string; docDirId:string; baseCommit?:string; worktree?:string; branch?:string; status:RunStatus; current:string|null; steps:Record<string,StepState>; chat:Array<{ nodeId:string; role:'user'|'ai'; text:string; at:number }>; decisions:Array<{ nodeId:string; artifactVersion:number; verdict:'approve'|'reject'; comment?:string; reworkTo?:string; at:number }>; pids:number[]; createdAt:number; updatedAt:number }`
- Produces: `class RunStore { constructor(dir:string); create(run:FlowRun): void; get(id:string): FlowRun|null; list(): FlowRun[]; update(id:string, mutate:(r:FlowRun)=>void): FlowRun; recoverInterrupted(): FlowRun[] }`

- [ ] **Step 1: 실패하는 테스트** — `create`→`get` 왕복, `update`가 같은 실행에 동시에 두 번 불려도(Promise.all) 마지막 쓰기가 앞의 변경을 지우지 않음(직렬화), 깨진 JSON 파일은 `list()`가 건너뛰고 나머지는 반환, `recoverInterrupted()`가 `running` 단계를 `aborted`로·실행을 `aborted`로 바꾸고 `awaiting`(승인 대기)은 그대로 둠
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 메모리 캐시 + 실행별 파일. `update`는 동기 함수라 호출 순서가 곧 직렬화다(비동기 구간에서 상태를 들고 있지 않는다는 규칙을 주석 한 줄로)
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): run state store with restart recovery`

### Task 5: 한도 판단

**Files:**
- Create: `src/flow/limits.ts`
- Test: `test/flow-limits.test.ts`

**Interfaces:**
- Consumes: `UsageLimits`, `AgentLimits`(`src/shared/types.ts`)
- Produces: `checkLimit(ai:Ai, kind:StepKind, limits:UsageLimits, now:number): { ok:true; unknown?:boolean; stale?:number } | { ok:false; reason:string; threshold:string; resetsAt:number|null }`

- [ ] **Step 1: 실패하는 테스트** — Gemini 5시간 사용 86%(잔여 14%)면 차단·85%면 통과, 주간 잔여 29%는 `chat`만 차단(`write`는 통과), Codex 5시간 사용 80%면 차단·79%면 통과, 만료된 창(`resetsAt<=now`)은 0%로 보아 통과, 값이 `null`이면 `{ok:true, unknown:true}`, Claude 값의 `updatedAt`이 10분 넘게 오래되면 `stale`에 갱신 시각
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 순수 함수. 차단 결과에 기준 문구와 리셋 시각을 담는다
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): limit gate rules`

### Task 6: 작업 계획 파싱

**Files:**
- Create: `src/flow/tasks.ts`
- Test: `test/flow-tasks.test.ts`

**Interfaces:**
- Produces: `PLAN_TASK_FORMAT`(작성 단계 지시문에 붙일 형식 설명 문자열); `parsePlanTasks(markdown:string): { ok:true; tasks:Array<{ id:string; title:string; body:string; done:string }> } | { ok:false; error:string }`; `wholeAsOneTask(text:string): Array<{id:'T1';title:string;body:string;done:string}>`

- [ ] **Step 1: 실패하는 테스트** — 형식은 `### T<번호>: 제목` 아래 본문과 `완료 조건:` 줄. 정상 3개 파싱·순서 유지, 빈 목록은 `ok:false`, 중복 ID는 `ok:false`(메시지에 중복 ID), `완료 조건:` 없는 작업은 `ok:false`
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 줄 단위 파서. 이 형식은 구현계획을 쓰는 `write` 단계의 지시문 끝에 `PLAN_TASK_FORMAT`으로 붙는다
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): plan task list format`

### Task 7: worktree 관리

**Files:**
- Create: `src/flow/worktree.ts`
- Test: `test/flow-worktree.test.ts`(임시 git 저장소 사용)

**Interfaces:**
- Produces: `createRunWorktree(repoPath:string, runId:string): Promise<{ worktree:string; branch:string; baseCommit:string }>`(브랜치 `flow/<runId>`, 위치는 `<FLOW_DIR>/worktrees/<runId>`); `snapshotRepo(repoPath:string): Promise<string>`(원본 작업 트리의 `git status --porcelain` + HEAD를 해시); `commitAll(worktree:string, message:string): Promise<string|null>`(변경 없으면 null, 있으면 커밋 해시); `diffSince(worktree:string, baseCommit:string): Promise<string>`; `removeRunWorktree(repoPath:string, runId:string): Promise<void>`(정리 버튼용, 브랜치도 삭제)

- [ ] **Step 1: 실패하는 테스트** — 임시 저장소에서 worktree를 만들면 `baseCommit`이 HEAD와 같고 브랜치가 `flow/<runId>`; worktree에서 파일을 바꾸고 `commitAll`하면 해시를 돌려주고 `diffSince`에 그 변경이 나옴; 원본 작업 트리를 건드리지 않으면 `snapshotRepo` 두 번 값이 같고 파일을 하나 고치면 달라짐; 원본 저장소가 더러워도(미커밋 변경) worktree 생성은 성공(기준은 HEAD); `removeRunWorktree` 뒤 폴더·브랜치 없음
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — `git` 호출은 `execFile`(`windowsHide:true`). 같은 저장소 동시 실행 방지는 여기서가 아니라 Task 9 엔진이 한다
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(flow): per-run git worktree`

### Task 8: 담당 AI 실행기 3종

**Files:**
- Modify: `src/codex/run.ts`(`CodexRunOptions.readOnly?:boolean` 추가: 새 스레드·재개 모두 `sandbox:'read-only', approvalPolicy:'never'`), `src/codex/mapping.ts` 변경 없음
- Create: `src/flow/agents.ts`
- Test: `test/flow-agents.test.ts`, `test/codex-run.test.ts`에 `readOnly` 케이스 추가

**Interfaces:**
- Produces: `interface AgentRequest { ai:Ai; model:string; effort:string; brief:string; cwd:string; writes:boolean; threadRef?:{ai:Ai;id:string}; outputSchema?:unknown; fullAccess?:boolean; signal:AbortSignal; onProgress:(line:string)=>void; onPid?:(pid:number)=>void }`; `interface AgentResult { status:'completed'|'failed'|'interrupted'|'timedOut'; text:string|null; structured:unknown; error:string|null; threadRef:{ai:Ai;id:string}|null; durationMs:number }`; `type AgentRunner = (req:AgentRequest)=>Promise<AgentResult>`; `makeAgentRunner(deps?: { runCodex?:typeof runCodexTask; runGemini?:typeof runGeminiTask; spawnClaude?:SpawnFn }): AgentRunner`

- [ ] **Step 1: 실패하는 테스트** — `deps`로 가짜 실행기를 주입해: (a) `ai:'codex', writes:false`면 `runCodex`가 `readOnly:true`·`yolo` 없음으로 불림, `writes:true, fullAccess:true`면 `yolo:true`, `writes:true, fullAccess:false`면 거부 결과(`status:'failed'`, error에 "전체 권한") (b) `gemini`는 `agyRunArgs({model, effort:없음, mode:'plan'})`(비구현) / 구현은 `yolo`, 모델은 목록의 이름 그대로 `--model`로, `conversationId`는 `threadRef.id` (c) `claude`는 `claude -p` 인자에 `--model`·`--effort`가 들어가고 비구현은 읽기 도구만 허용(`--allowedTools Read,Grep,Glob`)·구현은 쓰기 허용, 대화 이음은 `--resume <id>` (d) `signal`이 abort되면 세 실행기 모두 `interrupted` 반환. codex-run 테스트에 `readOnly:true`면 가짜 데몬이 받은 `thread/start`에 `sandbox:'read-only'`
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — `runCodexTask`·`runGeminiTask` 결과를 `AgentResult`로 맞춘다(`finalText`→`text`). Claude는 `claude -p --output-format json`을 spawn해 `session_id`·`result`를 읽는다. **Gemini의 `--mode plan`이 파일 쓰기를 실제로 막는지, `claude -p`의 `--resume`·`--allowedTools`가 이 PC의 Claude 버전(`claude --version`)에서 동작하는지는 이 단계에서 실제 호출 한 번으로 확인하고 결과를 "결정 기록"에 적는다.** 막지 못하면 그 조합을 `writes:false`에서 거부하고 이유를 기록한다
- [ ] **Step 4: 통과 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-agents.test.ts test/codex-run.test.ts` → PASS
- [ ] **Step 5: Commit** — `feat(flow): agent runners for codex/gemini/claude`

### Task 9: 단계 실행기와 엔진

이 task가 가장 크다. 구현자가 한 번에 못 들면 9a(엔진 뼈대: 순회·재시도·취소·복구)와 9b(종류별 실행기 `steps.ts`)로 나눠 커밋한다.

**Files:**
- Create: `src/flow/steps.ts`, `src/flow/engine.ts`
- Test: `test/flow-engine.test.ts`, `test/flow-steps.test.ts`

**Interfaces:**
- Consumes: `RunStore`(4), `FlowPolicy`(3), `validateDefinition`·`mainPath`(2), `checkLimit`(5), `parsePlanTasks`·`wholeAsOneTask`(6), worktree 함수(7), `AgentRunner`(8)
- Produces: `class FlowEngine extends EventEmitter { constructor(deps:{ store:RunStore; policy:FlowPolicy; agent:AgentRunner; limits:()=>UsageLimits; now:()=>number; docsWriter:(dirPath:string, name:string, text:string)=>string }); start(input:{ defId:string; instruction:string; repoId:string; docDirId:string; startNodeId?:string; priorArtifact?:string }): Promise<FlowRun>; chatSend(runId:string, nodeId:string, text:string): Promise<void>; chatConfirm(runId:string, nodeId:string): Promise<void>; decide(runId:string, d:{ nodeId:string; artifactVersion:number; verdict:'approve'|'reject'; comment?:string; reworkTo?:string }): Promise<void>; resolveFailure(runId:string, nodeId:string, action:'retry'|'skip'|'abort'): Promise<void>; cancel(runId:string): Promise<void>; recover(): void; readArtifact(runId:string, artifactId:string): string|null }`. 이벤트 `'run'`(FlowRun 변경마다)

- [ ] **Step 1: 실패하는 테스트(엔진 뼈대)** — 가짜 `agent`로: (a) `design-then-implement` 프리셋이 chat(사용자 확정)→implement→review(통과)→report 순서로 완료하고 각 단계의 `ai/model/effort`가 실행 요청에 실제로 전달됨(화면 설정=실행 설정) (b) 단계 실패 + `onFail:ask`면 다음으로 안 넘어가고 `failed` + 사유, `resolveFailure('skip')`이면 다음 단계가 건너뛴 단계의 입력을 그대로 받음, `approve`에 `skip`은 거부 (c) `retry` 2회면 3번째 실패 뒤 `failed` (d) 한도 차단이면 `limit_wait`이고 에이전트를 호출하지 않음 (e) 같은 저장소로 실행 둘 시작 → 두 번째 거부 (f) `cancel`이 진행 중 호출의 `signal`을 abort하고 단계 `cancelled` (g) 허용 목록이 비었으면 `start` 거부(이유 문자열)
- [ ] **Step 2: 실패하는 테스트(종류별)** — `steps.test.ts`: `chat` 한 턴 보내기 중 두 번째 `chatSend`는 거부, `chatConfirm`이 대화를 문서로 정리하는 한 번의 호출을 하고 산출물(version 1)을 문서 저장 폴더에 씀(AI는 `writes:false`로 불림); `write` 산출물에 작업 형식 설명이 지시문 끝에 붙음; `implement`는 작업 목록을 순서대로 하나씩 돌리고 작업마다 `commitAll`, 계획 문서가 없으면 앞 산출물 전체를 한 작업으로, `reviewEach`면 작업마다 그 작업의 diff만 리뷰하고 반려면 `maxRework`까지 다시 구현; 구현 앞뒤 `snapshotRepo`가 달라지면 실행이 `awaiting`(계속·중단 질문); `review`는 `{verdict:'pass'|'reject', findings:[…]}` 구조 응답만 인정하고 그 외는 단계 실패, 반려면 `reworkTo` 구현부터 다시 돌고 `maxRework` 초과면 `awaiting`(진행·추가 1회·중단); `approve`는 `awaiting`으로 멈추고 `decide`의 `artifactVersion`이 현재 산출물 버전과 다르거나 이미 처리됐으면 거부, 반려는 `reworkTo`부터 단계를 `pending`으로 되돌리고 의견이 입력에 더해짐; `report`는 AI 없이 산출물 목록·단계별 시도·한도 전후 값(계정 값이며 소비량이 아니라는 문구)을 문서로 씀
- [ ] **Step 3: 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-engine.test.ts test/flow-steps.test.ts` → FAIL
- [ ] **Step 4: 구현(9a)** — `FlowEngine`: 실행 시작 때 정의를 복사해 `run.definition`에 고정하고 `validateDefinition`을 현재 정책으로 다시 돌린다(철회된 조합이면 이유를 보이고 시작 안 함). 한 번에 진행 단계 하나. 단계 시작 직전 `checkLimit`로 새로 읽고 시작·재시도마다 전후 한도를 `limitBefore/After`에 기록. `docsWriter`는 허용 문서 폴더 안으로만 쓰고 경로를 돌려준다(경로 탈출 거부). 시작 때 `startNodeId`가 있으면 그 앞 단계를 `skipped`로 기록하되 앞에 `approve`가 있으면 거부
- [ ] **Step 5: 구현(9b)** — `steps.ts`의 종류별 함수는 `(ctx:StepContext)=>Promise<StepOutcome>` 형태로 하나씩. 리뷰 응답은 `outputSchema`로 요청하고 Claude·Gemini가 스키마를 못 지키면 JSON 코드블록 파싱을 시도하되 실패하면 단계 실패. 입력은 자동: `작업 지시 + 직전 비건너뜀 단계 산출물 본문 + 앞선 산출물 id 목록`
- [ ] **Step 6: 통과 확인** → PASS
- [ ] **Step 7: Commit** — 9a와 9b를 나눠 `feat(flow): engine core`, `feat(flow): step executors`

### Task 10: 허브 API·WebSocket·종료 경로

**Files:**
- Create: `src/hub/flows.ts`
- Modify: `src/hub/server.ts`(라우트 연결, 종료 API, 시작 때 `recover()`, 종료 때 실행 취소), `src/shared/types.ts`(`ChannelMessage`에 `flow_run`/`flow_runs`/`flow_decision` 추가), `src/cli.ts`(`hub stop`이 먼저 종료 API를 부르고 안 되면 PID 종료)
- Test: `test/hub-flow.test.ts`

**Interfaces:**
- Consumes: `FlowEngine`(9), `RunStore`(4)
- Produces: HTTP(전부 인증 + 로컬 + 플래그, 쓰기는 JSON POST): `GET /api/flows/meta`(프리셋·저장 흐름·허용 조합·저장소 id·문서 폴더 id·`empty`), `GET /api/flows/runs`, `GET /api/flows/runs/<id>`, `GET /api/flows/artifacts/<runId>/<artifactId>`(본문), `POST /api/flows/runs`(시작), `POST /api/flows/runs/<id>/chat`, `/chat/confirm`, `/resolve`, `/cancel`, `/cleanup`(worktree 정리). 승인·반려는 HTTP가 아니라 **대시보드 WebSocket 메시지** `{type:'flow_decision', runId, nodeId, artifactVersion, verdict, comment?, reworkTo?}`로만 받고 소켓이 로컬이며 쿠키 인증된 대시보드 연결일 때만 처리. `POST /api/shutdown`(로컬·인증): 응답 뒤 `hub.stop()`
- Produces: 소켓 메시지 `{type:'flow_runs', runs:FlowRunSummary[]}`(대시보드 연결 직후와 재연결 때), `{type:'flow_run', run:FlowRun}`(변경마다). 둘 다 로컬이고 플래그가 켜진 대시보드 소켓에만

- [ ] **Step 1: 실패하는 테스트** — 가짜 `AgentRunner`를 주입한 허브로: (a) 시작→목록→상세 왕복, 응답에 `FlowRun`이 들어 있고 `flow_run` 이벤트가 로컬 소켓에만 도착(비로컬로 만든 소켓엔 안 옴) (b) `pending` 승인에 대해 WS `flow_decision` 처리, 같은 결정을 두 번 보내면 두 번째 거부, `X-…` 토큰 헤더로 HTTP를 흉내 낸 승인 시도는 존재하지 않는 경로라 404 (c) 허용 목록 밖 `repoId`는 400, 경로 문자열을 보내도 무시되지 않고 400 (d) 산출물 조회 id가 실행에 등록된 것이 아니면 404, `..`가 들어가면 404 (e) 허브 시작 때 `running`으로 남은 파일이 `aborted`로 바뀌고 `flow_runs`에 그렇게 나옴 (f) `POST /api/shutdown` 뒤 포트가 닫힘
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — `FlowManager`가 엔진 이벤트를 소켓으로 중계(변경 폭주를 막기 위해 같은 실행은 100ms 합침). 허브 `stop()`은 진행 중인 실행의 AI 호출을 abort하고 `aborted`로 저장한 뒤 닫는다. 허브가 띄운 AI 프로세스 PID는 `run.pids`에 기록하고 시작 때 남은 것을 종료한다(자기 PID만, 이름으로 일괄 종료 금지 — 메모리의 사고 기록 참고). `cli.ts`의 `hub stop`: `POST /api/shutdown` 시도 → 성공하면 PID 종료 안 함, 실패하면 기존 `process.kill`
- [ ] **Step 4: 통과 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/hub-flow.test.ts test/hub-flow-gate.test.ts` → PASS
- [ ] **Step 5: Commit** — `feat(hub): flow API, decision over dashboard socket, graceful shutdown`

### Task 11: CLI `flow start|status|list`

**Files:**
- Create: `src/flow-cli.ts`
- Modify: `src/cli.ts`(`flow` 명령 연결, 도움말)
- Test: `test/flow-cli.test.ts`

**Interfaces:**
- Consumes: Task 10의 HTTP, `RunStore`(허브가 꺼졌을 때 읽기만)
- Produces: `runFlowCli(argv:string[], deps:{ hubFetch:typeof fetch|null; store:RunStore; out:(s:string)=>void }): Promise<number>`. 사용법: `flow start --flow <id> --task <text|-> --repo <id> --docs <id> [--from chat|write|implement] [--prior <file>]`, `flow status <runId>`, `flow list`. `--prior`는 허용 문서 폴더 안의 파일이거나 `-`(표준입력 본문)만 받는다

- [ ] **Step 1: 실패하는 테스트** — 허브가 응답하면 `start`가 실행 번호를 출력하고 종료 코드 0(진행은 기다리지 않음); 허브가 꺼져 있으면 `start`는 "허브가 꺼져 있다"로 종료 코드 1이고 허브를 띄우지 않음; `list`·`status`는 허브가 꺼져 있어도 파일을 읽어 보임; `--from implement`인데 앞에 `approve`가 있는 흐름이면 서버가 거부한 이유를 그대로 출력; 승인·반려 하위 명령은 존재하지 않음(알 수 없는 명령 도움말)
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 허브 주소·토큰은 기존 CLI의 허브 접속 코드(`src/shared/hub-url.ts`, `hubTokenSource`)를 재사용
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: Commit** — `feat(cli): flow start/status/list`

### Task 12: 새 탭 화면(1단계 범위)

**Files:**
- Modify: `src/dashboard/index.html`(탭 버튼 "Flow" 하나 + `hub_info`에 `'flow'`가 있을 때만 보이게 하는 최소 코드, 클릭하면 같은 화면 안 `<iframe src="/flow">`로 불러온다. 기능이 없으면 이 코드 경로는 실행되지 않는다)
- Create/Modify: `src/dashboard/flow.html`
- Test: `test/dashboard-flow.test.ts`(기존 `dashboard-codex.test.ts` 방식으로 HTML 문자열·핵심 함수 검사)

**Interfaces:**
- Consumes: Task 10의 HTTP·WS 메시지, Task 1의 라이브러리

- [ ] **Step 1: 실패하는 테스트** — `index.html`은 `hub_info.features`에 `'flow'`가 없으면 탭 버튼이 숨겨져 있고 `/flow`를 요청하는 코드가 실행되지 않는 구조임을 검사; `flow.html`에 `flow_decision`을 보내는 곳이 승인·반려 버튼 핸들러뿐임; 산출물을 `file://`·로컬 경로 링크가 아닌 `/api/flows/artifacts/...` 조회로 미리 보임
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 화면 구성은 설계의 목업 `flow-editor-v4.html` 가운데 1단계에 해당하는 부분만: 상단(흐름 고르기·저장소·문서 폴더 선택·작업 입력·실행, AI별 한도 칸: 사용률/잔여/기준/오래됨 표기), 가운데 도식(라이브러리 읽기 전용, 노드에 AI·모델·effort와 상태색, 통과·반려 선과 마지막 경로 표시), 왼쪽 대화 패널(턴 주고받기·확정, 두 번째 보내기 막힘), 오른쪽 선택 노드 설정(읽기 전용) + 승인·반려(의견·되돌릴 단계 선택, 다시 도는 구간 미리 보기), 실패 시 다시 시도·건너뛰기·중단, 취소 버튼, 실행 목록·상세(이력), 허용 목록이 비었을 때 설정 안내, 웹소켓 재연결 시 `/api/flows/runs`를 다시 읽기. **목업 v4는 사용자 확인 전**이므로 이 step 시작 전에 v4를 사용자에게 보여 주고 레이아웃을 확인받는다(글로벌 규칙: 화면 설계는 목업으로 확인)
- [ ] **Step 4: 통과 확인** → PASS. 수동 확인: 시험 Hub를 HOME 격리로 띄워(`feedback_isolate_hub_runs`: 실제 텔레그램·uploads 오염 방지) `flow.enabled`와 허용 목록을 넣고 프리셋 실행, 가짜 에이전트 대신 실제 호출은 Task 13에서
- [ ] **Step 5: Commit** — `feat(dashboard): flow tab (read-only graph, chat, approvals)`

### Task 13: 통합 확인과 문서

**Files:**
- Test: `test/flow-e2e.test.ts`(가짜 `AgentRunner` + 임시 git 저장소 + 실제 `HubServer`)
- Modify: 볼트 설계 문서(진행·결정 기록), `README.md`는 건드리지 않음(npm 미배포)

- [ ] **Step 1: E2E 테스트** — 임시 저장소·문서 폴더·허용 목록으로 `sdd` 프리셋을 HTTP로 시작: chat 확정 → write → approve에서 `awaiting`으로 멈춤 → WS `flow_decision` 승인 → implement(작업 2개, 작업마다 커밋·리뷰) → review 통과 → report. 최종 `flow/<runId>` 브랜치에 커밋 2개, 원본 저장소 작업 트리 불변, 문서 폴더에 산출물·보고 파일
- [ ] **Step 2: 전체 테스트** — `npm test` 전부 PASS, `npm run build` 성공
- [ ] **Step 3: 실제 호출 시험(HOME 격리, 사용자에게 먼저 알림)** — 임시 저장소에서 `chat`만 Codex·Gemini·Claude 각각 한 턴(비용 적게), `implement`는 Codex `--yolo`로 한 줄 파일 추가 한 작업. 결과(읽기 전용이 실제로 쓰기를 막는지, 한도 전후 값)를 "결정 기록"에 적는다
- [ ] **Step 4: 문서 갱신** — 볼트 설계 문서 진행률·"1단계 구현 완료" 기록, 테스트 문서 `docs/tasks/test/2026-12-18-워크플로우-화면-1단계-테스트.md`(확인할 것: 실제 허브에서 탭 표시·원격 숨김·`hub stop` 정상 종료·재시작 복구). 서버 동기화는 `--only`로 이번 문서만
- [ ] **Step 5: 병합** — `superpowers:finishing-a-development-branch`. npm 배포는 하지 않는다

## 자체 점검

- **설계 커버리지(1단계 항목)**: 정의·상태 형식(2·4), 허브 API(10), 6개 실행기(9), 프리셋 둘(2), 대화 최소 화면·읽기 전용 도식·실행·승인·실패 화면(12), CLI(11), 탭 파일 복사·제공·원격 숨김(1·10), 한도(5), 복구·`hub stop`(4·10), worktree·저장소 동시 실행 금지(7·9), 승인 인증(10), 허용 조합·목록(3). 설계의 "빌더에게 남기는 것" 중 `gemini run --settings/--add-dir`는 Task 8 Step 3의 실제 확인으로 갈음하고 막지 못하면 거부한다(스킬의 `gemini.mjs`는 건드리지 않음)
- **다음 계획으로 넘기는 것**: 노드 편집·저장한 흐름·연결 검증 UI, 구현 "동시에", flow 방식 프리셋, 3단계 다듬기. 저장한 흐름 파일(`definitions.json`)은 1단계에서 읽기만 하고 쓰는 API는 2단계
- **타입 일관성**: `FlowDefinition`·`StepNode`·`FlowRun`·`AgentRunner`·`FlowPolicy`는 각각 한 task에서 정의하고 뒤 task는 이름 그대로 가져다 쓴다

## 결정 기록

(구현하면서 채운다: 노드 에디터 라이브러리 선택 이유, Gemini `--mode plan` 쓰기 차단 여부, `claude -p` `--resume`·`--allowedTools` 확인 결과, 실제 호출 시험 결과)
