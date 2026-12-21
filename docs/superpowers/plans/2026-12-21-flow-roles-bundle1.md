# 흐름 구성 자유화 묶음 1 — 모델 목록·지휘자·등급·여러 검토자·도움·반복 구현계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 흐름의 모든 담당 칸을 "모델 목록"(맨 앞이 주 모델, 뒤는 한도 초과 때 대체)으로 바꾸고, 실행마다 지휘 AI 하나가 판단할 자리(브리프 보강, 리뷰 지적 판정, 일시정지의 다음 수, 구현 AI의 질문)를 맡게 하며, 구현 노드에 등급 규칙·등급별 담당·여러 검토자·회차별 수정·재검토·미리 정한 도움(A)·즉석 도움(B, `claude-alarm flow ask`)·반복(loop) 방식을 더하고, 이것을 편집·실행 화면에서 설정하고 본다.

**Architecture:** 설계의 접근 A(지금 엔진을 넓힘). 담당 목록 읽기·옛 모양 변환은 `src/flow/roles.ts`, 등급 조건은 `src/flow/tiers.ts`, 지휘자 물음·답 형식은 `src/flow/conductor.ts`, 반복 실행은 `src/flow/loop.ts`, 허용 명령 실행은 `src/flow/commands.ts`가 맡는다. 엔진의 `callAgent`는 모델 목록을 받아 한도에 막힌 항목을 건너뛰고, 열린 시도 집합을 바꾸지 않는 "곁 호출"(지휘자·도움)을 따로 기록한다. 지휘자는 실행마다 한 줄로 세운 대화 하나이고, 일시정지 뒤의 다음 수는 사람이 누르는 결정과 같은 엔진 경로(`decideNow`·`resolveNow`·`decideTask`·`resolveTask`)로 적용한다.

**Tech Stack:** TypeScript(ESM, tsup), `node:test` + tsx, git CLI, 대시보드 `src/dashboard/flow.html` 인라인 스크립트(도우미는 `// --- flow helpers ---` 표시 사이, vm으로 시험).

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-21-흐름-구성-자유화-설계.md`(로컬 `C:/Users/USER/Documents/Obsidian-vault/Projects/claude_alarm/docs/tasks/2026-12-21-흐름-구성-자유화-설계.md`). 이 계획은 설계의 "나눠 짓기" 묶음 1이다(묶음 2 검토 노드, 묶음 3 명령·도구 작업 노드는 따로). 설계 끝의 "검토 반영 규칙" R1~R17은 앞 절보다 우선한다. 화면 목업: [2026-12-21-flow-roles-mockup.html](2026-12-21-flow-roles-mockup.html)(번호 ①~⑬, 주황 점선 = 새 요소, 파란 점선 = 바뀌는 요소). 이 계획은 ②~⑩을 만든다.

## Global Constraints

- 흐름 기능이 꺼진(`flow.enabled` false) 허브에서는 아무것도 달라지지 않는다(`FlowManager`를 만들지 않는 지금 구조 유지)
- 옛 정의·실행 파일이 그대로 열리고 같게 돈다. 노드의 `ai`·`model`·`effort` 한 벌은 항목 하나짜리 목록으로, 구현의 `reviewEach`는 검토자 한 명·모든 회차 같은 대화·최대 회차 그대로(기본 2)인 `taskReview`로 읽는다. 저장(`def-store`)과 정의 검사 결과(`validateDefinition`)는 새 모양이다
- 기존 테스트는 고치지 않고 통과해야 한다. 정의 모양 비교(`reviewEach` → `taskReview`, `ai` → `roles`)만 바뀌는 테스트는 고치고, 고친 이유를 보고서에 적는다. 고칠 기존 테스트는 그 작업의 Files에 이유와 함께 적혀 있다. 거기 없는 기존 테스트가 깨지면 구현을 먼저 의심한다
- 담당 목록: 항목 1~5개, 항목마다 허용 조합(`comboAllowed`) 검사를 저장 경고·시작·재개 때 한다. 목록 밖 모델로는 넘기지 않는다. 넘김은 호출 기록(`attempt.fellBack`)과 화면 기록 줄에 `"<앞 모델> 한도 초과 → <쓴 모델>"`로 남는다
- 지휘자는 파일을 쓰지 않는다(비쓰기 호출). 사람 확인 노드, 계획 승인, 원본 저장소 변화(`repo_changed`), 재시작 복구(`recovery`), 권한 검사 실패, 종료 미확인 호출(`retryBlockedReason`·열린 시도), 한도 대기, 실행 전체 중단은 판단하지 않는다(R2)
- 지휘자 결정은 모두 `run.conductor.log`에 한 줄로 남는다. 다음 수(`failure`·`review_exhausted`·`merge_conflict`·`loop_max`)는 같은 자리(노드·작업·종류)에서 실행 시작 뒤(그 자리의 마지막 `applied: 'person'` 줄이 있으면 그 뒤) `applied: 'auto'`로 적용된 결정이 3번이면 4번째는 지휘자를 부르지 않고 사람에게 넘긴다(`STREAK_MAX = 3`). 단계가 다시 시작해도(리뷰 노드 되돌림) 0부터 다시 세지 않는다. 지적 판정은 `maxRework + extra`, 묻기는 `askLimit`가 이미 막고 브리프 보강은 작업마다 한 번이라 이 상한을 보지 않는다
- 기본값: 지휘자 `autoProceed` 켜짐, `askLimit` 3, loop `maxRounds` 5, 작업 리뷰 `maxRework` 옛 정의·생략 시 2(모든 회차 같은 대화). 화면에서 새로 켠 작업 리뷰의 기본은 `maxRework` 5, `fixRounds` `[{ upTo: 3, by: 'same' }, { upTo: 5, by: 'tierUp' }]`(R10)
- Gemini 구현·수정 호출은 `allowFullAccessImplement`가 켜져 있고 Task 1 실측이 쓰기를 확인했을 때만 허용한다
- R14 실측(2026-12-21, `agy usage --json`): "Gemini Models" 그룹 하나에 Neon·Carbon·Helium·Hydrogen이 함께 들어 있다. 모델별 한도 값은 없으므로 지금처럼 그룹 값 하나를 읽고, 규칙(5시간 잔여 15% 미만, 대화는 주간 30% 미만)은 모든 Gemini 모델에 같다. 한도 코드는 바꾸지 않는다
- 화면 문구는 한국어, 목업의 문구를 쓴다. 주석은 영어로, 코드에서 역추론 안 되는 것만. 새 의존 패키지 없음
- 프로세스는 이름으로 일괄 종료하지 않는다(자기 PID·기록한 핸들만)
- 허브를 띄우는 시험은 `test/isolate-home.ts`를 첫 import로 둔다(HOME·USERPROFILE 격리). 7900 포트를 쓰지 않는다
- 한 파일 시험: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`, `npx tsc --noEmit`(시험 파일은 `tsc` 대상 밖)
- 커밋 단계마다 그 작업의 Files에 적은 파일(새 파일과 고친 기존 시험 포함)을 이름으로 `git add`하고, `git diff --cached --stat`으로 그 파일만 올라갔는지 본 뒤 커밋한다

## Review Focus

- 옛 정의(`ai`·`model`·`effort`, `reviewEach`)와 그 정의로 저장된 옛 실행 파일: 편집 화면에서 바뀐 것 없이("저장 안 함" 표시 없이) 열리고, sdd·flow 프리셋이 지금과 같은 호출 순서로 돈다 (Task 4, Task 6, Task 15)
- 동시 구현 중 한 작업의 등급 목록이 모두 한도에 막히거나 검토자 한 명만 한도에 막힘: 그 작업만 한도 대기, 다른 작업은 합쳐지고, "다시 확인" 뒤에는 막혔던 검토자만 다시 돈다 (Task 7, Task 8)
- 지휘자가 일시정지를 판단하는 중에 사람이 먼저 결정함: 사람 결정이 이기고, 늦게 온 지휘자 답은 의견으로만 기록되며 두 번 적용되지 않는다. 그 사이 취소하면 지휘자 호출이 끊긴다 (Task 11)
- 지휘자 답을 해석할 수 없음(형식 오류, 없는 지적 id, 빠진 id): 자동 통과하지 않고 모든 지적을 "사람에게"로 둔 `conductor_ask`로 멈춘다 (Task 10)
- `flow ask`를 끝난 호출의 표로, 허락 목록 밖 이름으로, 상한을 넘어, 지휘자 없는 흐름에서 `conductor`로 부름: 0 아닌 종료 코드와 이유가 나오고 작업은 멈추지 않는다. 허브를 다시 띄우면 예전 표는 모두 무효다 (Task 12, Task 13)

## 파일 구조

| 파일 | 책임 |
|---|---|
| `src/flow/types.ts` | `Assignee`·`RoleList`·등급·작업 리뷰·도움·loop 설정 타입, `conductor_ask`·`loop_max` 일시정지, 지휘자 기록, 시도의 넘김·곁 호출 표시 |
| `src/flow/roles.ts` (새) | 옛 모양 읽기(`nodeRoles`, `taskReviewOf`), 저장 모양 변환, 정의 안의 모든 목록 나열, 회차별 수정 담당 찾기, 모델 표시 이름 |
| `src/flow/tiers.ts` (새) | 작업 재료(파일 수·의존 수·표시), 조건 맞추기, 등급 고르기, 한 등급 위, 표시 낱말 모으기 |
| `src/flow/tasks.ts` | `표시:` 줄 읽기, 계획 형식 안내 |
| `src/flow/definition.ts`, `catalog.ts`, `def-store.ts` | 새 설정 검사·기본값 채우기·저장 모양 |
| `src/flow/policy.ts`, `src/shared/types.ts` | 허용 명령 설정 `flow.commands` |
| `src/flow/commands.ts` (새) | 허용 명령 실행(셸 없음, 시간 제한, 출력 끝부분, 프로세스 트리 정리) |
| `src/flow/agents.ts` | Gemini 쓰기 호출 방식, `AGENT_CAPS.fullWrite` |
| `src/flow/engine.ts` | 모델 목록 호출·넘김, 곁 호출, 지휘자 줄 세우기·대화·기록, 일시정지 뒤 다음 수, 묻기 표, 새 결정 |
| `src/flow/conductor.ts` (새) | 지휘자 물음 글, 답 형식(JSON 스키마), 답 읽기, 같은 자리 횟수 |
| `src/flow/steps.ts`, `src/flow/parallel.ts` | 등급별 담당, 여러 검토자, 회차별 수정, 재검토, 브리프 보강·도움 A, 지적 판정 |
| `src/flow/loop.ts` (새) | 반복 방식 실행기 |
| `src/hub/flows.ts`, `src/flow-cli.ts` | 새 결정 필드, `POST /api/flows/ask`, `flow ask` 명령, 메타의 허용 명령 |
| `src/dashboard/flow.html` | 모델 목록 칸, 지휘자 설정, 구현 노드 탭·loop 설정, 작업 표 등급·담당, 지휘자 판단, 새 확인 카드 |
| `test/helpers/flow-engine-fixture.ts` | 새 역할(지휘자·도움·판정·반복) 구분, `ALL_CAPS.fullWrite` |

---

### Task 1: Gemini 쓰기 실측과 호출 방식

의존: 없음

**Files:**
- Modify: `src/flow/agents.ts`
- Modify: `src/flow/engine.ts` (`callProblems`만)
- Modify: `test/helpers/flow-engine-fixture.ts` (`ALL_CAPS`)
- Test: `test/flow-agents.test.ts`, `test/flow-engine.test.ts`
- 고칠 기존 시험: `flow-agents.test.ts:128`(`AGENT_CAPS` 전체 비교에 `fullWrite` 값을 더함 — 표에 실측 필드가 생김)

**Interfaces:**
- Produces: `AGENT_CAPS: Record<Ai, { readOnly: boolean; containedWrite: boolean; fullWrite: boolean }>` — `fullWrite`는 "구현 전체 권한일 때 작업 폴더에 파일을 쓰고 셸 명령을 돌릴 수 있음이 실측됨". claude·codex `true`, gemini는 실측 결과
- `callProblems(label, c, writes, policy)`의 쓰기 분기: `policy.allowFullAccess()`가 꺼져 있으면 모든 AI가 `구현 단계 전체 권한이 꺼져 있음`. 켜져 있으면 claude·codex는 지금처럼 통과(`fullWrite`를 보지 않음 — `fullWrite` 없는 `caps`를 넘기는 `flow-engine.test.ts:349·370`이 그대로 통과), gemini만 `this.caps.gemini.fullWrite`가 거짓일 때 `${where}: gemini 구현 쓰기를 실측으로 확인하지 못함`
- `runGeminiAgent`: `req.writes && !req.fullAccess`면 agy를 부르지 않고 지금 Claude·Codex와 같은 실패 문구 `구현 단계 전체 권한이 꺼져 있음`. `AGENT_CAPS.gemini.fullWrite`가 거짓이면(실측 실패) 쓰기 호출은 agy를 부르지 않고 `구현 쓰기를 실측으로 확인하지 못함`으로 실패. 쓰기 호출의 agy 인자는 실측으로 정한 것(아래)

- [ ] **Step 1: 실측** — (a)·(b)를 각각 새로 만든 임시 git 저장소(스크래치 폴더)에서 `agy`를 직접 돌린다(앞 실측이 만든 파일이 뒤 확인에 섞이지 않게). 프롬프트: "`hello.txt`에 ok를 쓰고, `node -e \"require('fs').writeFileSync('shell.txt','ok')\"`를 실행한 뒤 끝났다고 답하라". (a) `agyRunArgs({ mode: 'accept-edits', model: 'gemini-4-neon-low' })`, (b) (a) + `yolo: true`. 각각 `hello.txt`·`shell.txt`가 생겼는지, stream-json에 거부된 도구가 있는지 적는다. 둘 다 안 되면 `fullWrite: false`로 두고 이유를 남긴다. Gemini 한도를 쓰므로 시작 전에 `claude-alarm` notify로 알린다
- [ ] **Step 2: 실패하는 테스트 작성**
  - `flow-agents.test.ts`(실패 단계): `'a gemini implementation without full access fails without calling agy'` — `runGemini` 가짜가 불리지 않고 `구현 단계 전체 권한이 꺼져 있음`. 실측이 실패했으면 `'a gemini write call fails without calling agy when the write was not measured'`도
  - `flow-agents.test.ts`(기능 확인, (a)를 골랐으면 처음부터 PASS일 수 있음): `'a gemini implementation call passes the measured write arguments'` — `runGemini` 가짜가 받은 `args`에 실측으로 고른 인자(예: `--mode accept-edits`와, (b)를 골랐으면 `--dangerously-skip-permissions`)가 있고 `--settings`·`--add-dir`이 없다. 실측이 실패했으면 이 시험 대신 위 거부 시험
  - `flow-engine.test.ts`: `'a gemini implementation is allowed only with full access and a measured write'` — `caps.gemini.fullWrite: true` + 전체 권한 켜짐이면 구현 호출 `req.ai === 'gemini'`, 전체 권한 꺼짐이면 시작 거부 문구에 `구현 단계 전체 권한이 꺼져 있음`, `fullWrite: false`면 `구현 쓰기를 실측으로 확인하지 못함`
- [ ] **Step 3: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-agents.test.ts test/flow-engine.test.ts` Expected: 거부 시험과 `flow-engine.test.ts`의 새 시험 FAIL
- [ ] **Step 4: 구현** — 위 Interfaces대로. 실측 결과(날짜, agy 버전, 고른 인자, (a)·(b) 결과)는 `AGENT_CAPS` 위 주석 한 줄과 이 계획 끝 "결정 기록"에 적는다. fixture `ALL_CAPS`에 `fullWrite: true`
- [ ] **Step 5: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 6: 커밋** — `git commit -m "feat(flow): allow gemini implementation calls with full access as measured"`

### Task 2: 공용 타입과 담당 목록 읽기

의존: 없음

**Files:**
- Modify: `src/flow/types.ts`
- Create: `src/flow/roles.ts`
- Modify: `src/flow/steps.ts` (`ROLE_NAME`만: `conductor: '지휘'`, `helper: '도움'`, `judge: '판정'` — `Record<AttemptRole, string>`이라 빠지면 `tsc`가 깨짐)
- Test: `test/flow-roles.test.ts` (새)

**Interfaces:**
- Produces (`src/flow/types.ts`, 기존 타입은 남기고 더한다):

```ts
export type Assignee = { ai: Ai; model?: string; effort?: string };
export type RoleList = Assignee[];
export type ThreadRef = { ai: Ai; id: string; model?: string; effort?: string };   // model/effort: who started it (absent in old runs)
// StepState.threadRef, TaskState.threadRef 를 ThreadRef 로 넓힌다
export type Condition = { kind: 'files' | 'deps'; op: 'gte' | 'lte' | 'eq'; value: number } | { kind: 'mark'; word: string };
export type When = Condition[][];                       // OR of AND groups
export type TierSetup = { order: string[]; rules: Array<{ tier: string; when: When }>; rest: string; roles: Record<string, RoleList> };
export type FixRound = { upTo: number; by: 'same' | 'tierUp' | RoleList };
export type TaskReview = { reviewers: RoleList[]; maxRework?: number; fixRounds?: FixRound[]; recheck?: RoleList };
export type HelperRule = { when: When; roles: RoleList; task: string };
export type Askable = { name: string; roles: RoleList; about: string };
export type LoopSetup = { goal: { from: 'artifact' } | { text: string }; command?: string; judge?: RoleList; maxRounds?: number };
export type ImplementSetup = {
  mode: 'sequential' | 'parallel' | 'loop'; maxParallel?: number;
  reviewEach?: ReviewEach;            // legacy shape, read only
  taskReview?: TaskReview; tiers?: TierSetup; fixAll?: RoleList;
  helpers?: HelperRule[]; askable?: Askable[]; askLimit?: number; loop?: LoopSetup;
};
export type ConductorSetup = { roles: RoleList; autoProceed?: boolean };
// StepNode: roles?: RoleList 를 더하고 implement 를 ImplementSetup 으로. FlowDefinition: conductor?: ConductorSetup
// PlanTask: marks?: string[]
export type AttemptRole = 'implement' | 'review' | 'fix' | 'conductor' | 'helper' | 'judge';
// Attempt 에 더함
slot?: string;            // concurrent calls of one lane (reviewers r0, r1, ...)
side?: true;              // conductor/helper call: never in currentAttemptIds
parent?: string;          // helper call: the attempt that asked
tier?: string; reviewer?: number; round?: number;
roleIndex?: number;       // position in the role list that actually ran
fellBack?: Array<{ ai: Ai; model: string; effort: string; reason: string }>;
export type ReviewFinding = { severity: ...; title: string; detail: string; file?: string; id?: string; by?: string };
export type Ruling = { id: string; action: 'fix' | 'keep' | 'ask'; reason: string; dupOf?: string };   // dupOf: representative id of a duplicate
export type Opinion = { decision: string; reason: string; by: string };
// Pause 에 더함: { kind: 'conductor_ask'; findings: ReviewFinding[]; rulings: Ruling[]; summary: string; taskId?: string }
//                { kind: 'loop_max'; rounds: number; remaining: string[] }
// 그리고 Pause·TaskPause 모든 종류에 선택 필드: judging?: true; opinion?: Opinion
// TaskPause 에 더함: { kind: 'conductor_ask'; findings: ReviewFinding[]; rulings: Ruling[]; summary: string }
export type ReviewRound = { head: string; results: Array<{ verdict: 'pass' | 'reject'; findings: ReviewFinding[]; by: string } | null> };   // by: roleLabel of the model that ran
export type LoopRound = { no: number; roleIndex?: number; commit?: string; check?: { ok: boolean; code: number | null; tail: string; timedOut: boolean };
  judge?: { achieved: boolean; remaining: string[] }; outcome?: 'achieved' | 'not_yet'; logged?: true };
export type LoopState = { roleIndex: number; budget: number; remaining: string[]; rounds: LoopRound[]; done?: true };
// StepState 에 더함
taskTiers?: Record<string, { tier: string; by: 'rule' | 'conductor' }>;
briefNotes?: Record<string, string>; helperNotes?: Record<string, string[]>; asks?: Record<string, number>;
reviewRounds?: Record<string, ReviewRound>;   // key: task id
loop?: LoopState;
// taskRework 값에 더함: recheckOf?: ReviewFinding[]
export type ConductorKind = 'brief' | 'findings' | 'failure' | 'review_exhausted' | 'merge_conflict' | 'loop_max' | 'ask';
export type ConductorEntry = { at: number; nodeId: string; taskId?: string; kind: ConductorKind; decision: string; reason: string;
  findingIds?: string[]; by: string; applied: 'auto' | 'opinion' | 'person' | 'failed' };
// FlowRun 에 더함: conductor?: { threadRef?: ThreadRef; log: ConductorEntry[] }
// decisions 항목에 더함: by?: 'conductor'; rulings?: Record<string, 'fix' | 'keep'>
```

- Produces (`src/flow/roles.ts`):
  - `nodeRoles(node: Pick<StepNode, 'roles' | 'ai' | 'model' | 'effort'>): RoleList` — `roles`가 있으면 그것, 없고 `ai`가 있으면 `[{ ai, model, effort }]`(없는 키는 빼고), 둘 다 없으면 `[]`
  - `taskReviewOf(implement: ImplementSetup | undefined): TaskReview | undefined` — `taskReview`가 있으면(검토자 0명이면 `undefined`) 그것, 없고 `reviewEach`가 있으면 `{ reviewers: [[{ ai, model, effort }]], maxRework: reviewEach.maxRework }`(없는 키는 뺌, `fixRounds` 없음), 둘 다 없으면 `undefined`
  - `toStoredShape(node: StepNode): StepNode` — 새 객체. `ai`·`model`·`effort`를 `roles`로(이미 `roles`가 있으면 세 키만 지움), `implement.reviewEach`를 `implement.taskReview`로 옮긴다(`reviewEach`의 `ai`·`model`·`effort`·`maxRework` 밖 키는 `taskReview`에 그대로 둠). `taskReview`가 이미 있으면 `reviewEach`는 옮기지 않고 둔다(Task 4 검사가 알림). 모르는 키는 남긴다. 두 번 불러도 같다
  - `roleLists(def: FlowDefinition): Array<{ nodeId?: string; path: string; roles: RoleList; writes: boolean }>` — 정의 안의 모든 목록. 옛 모양 노드(`ai`, `reviewEach`)도 `nodeRoles`·`taskReviewOf`로 읽어 같은 경로(`roles`, `implement.taskReview.reviewers[0]`)로 돌려준다(엔진은 옛 실행의 정의를 다시 검사하지 않음). 새 모양에서는 정의 안의 배열·항목을 복사하지 않고 그대로 돌려준다(Task 4가 그 위에 기본값을 채움). `path`는 오류 문구 앞머리로 쓰는 경로: `roles`, `implement.tiers.roles.<등급>`, `implement.fixAll`, `implement.taskReview.reviewers[<i>]`, `implement.taskReview.recheck`, `implement.taskReview.fixRounds[<i>]`, `implement.helpers[<i>].roles`, `implement.askable[<i>].roles`, `implement.loop.judge`, `conductor.roles`(nodeId 없음). `writes`는 구현 노드의 `roles`·등급 목록·`fixAll`·`fixRounds` 목록만 참
  - `fixAssignee(review: TaskReview, round: number): FixRound['by']` — `round`(1부터)가 들어가는 첫 범위(`round <= upTo`)의 `by`, 어느 범위에도 없으면(추가 재작업) 마지막 범위의 `by`, `fixRounds`가 없거나 빈 배열이면 `'same'`
  - `roleLabel(a: Assignee): string` — `` `${a.model ?? a.ai}${a.effort && !a.model?.endsWith(`-${a.effort}`) ? ` ${a.effort}` : ''}` ``(Gemini 모델 이름에 effort가 든 경우 겹쳐 쓰지 않음)

- [ ] **Step 1: 실패하는 테스트 작성** (`test/flow-roles.test.ts`)
  - `'a legacy node reads as a one-entry role list and roles win over ai'` — `{ ai:'codex', model:'m', effort:'high' }` → `[{ ai:'codex', model:'m', effort:'high' }]`; `{ roles:[{ai:'claude'}], ai:'codex' }` → `[{ ai:'claude' }]`; 승인 노드 → `[]`
  - `'reviewEach reads as one reviewer with the same max rework and no rounds'`, `'an empty reviewer list turns task review off'`
  - `'toStoredShape moves legacy fields and is idempotent'` — 결과에 `ai`·`reviewEach` 키 없음, 두 번 적용해도 `deepEqual`, `reviewEach: { ai:'codex', times: 1 }`의 `times`가 `taskReview.times`로 남음
  - `'roleLists lists every list with its path and writes flag'` — 등급 둘·fixAll·검토자 둘·recheck·도움·묻기·loop 판정·지휘자를 가진 정의에서 경로 목록과 `writes` 참인 경로가 `['roles','implement.tiers.roles.하','implement.tiers.roles.상','implement.fixAll','implement.taskReview.fixRounds[1]']`(fixRounds[1]만 목록)
  - `'roleLists reads a legacy node with the same paths'` — `{ kind:'implement', ai:'codex', implement:{ mode:'sequential', reviewEach:{ ai:'claude' } } }` → 경로 `['roles','implement.taskReview.reviewers[0]']`, 목록 `[{ai:'codex'}]`·`[{ai:'claude'}]`
  - `'fixAssignee picks the range of the round and the last range for extra rounds'` — `[{upTo:3,by:'same'},{upTo:5,by:'tierUp'}]`: 1→same, 3→same, 4→tierUp, 7→tierUp; `fixRounds` 없음 → same, `fixRounds: []`(`maxRework` 0) → 1·2 모두 same
  - `'roleLabel does not repeat an effort that is part of a gemini model name'` — `{ai:'gemini',model:'gemini-4-neon-high',effort:'high'}` → `'gemini-4-neon-high'`, `{ai:'codex',model:'gpt-6.2-sol',effort:'high'}` → `'gpt-6.2-sol high'`
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-roles.test.ts` Expected: FAIL(모듈 없음)
- [ ] **Step 3: 구현** — 위 Interfaces대로. 타입만 더하고 기존 사용처는 아직 바꾸지 않는다(`StepNode.ai` 등은 남김). `ROLE_NAME`만 새 역할 이름을 채운다
- [ ] **Step 4: 실행해 통과 확인** — 같은 명령 PASS, `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): role list types and legacy readers"`

### Task 3: 등급 규칙과 `표시:` 줄

의존: Task 2

**Files:**
- Create: `src/flow/tiers.ts`
- Modify: `src/flow/tasks.ts`
- Test: `test/flow-tiers.test.ts` (새), `test/flow-tasks.test.ts`

**Interfaces:**
- Consumes: Task 2의 `Condition`, `When`, `TierSetup`, `PlanTask.marks`
- Produces (`src/flow/tiers.ts`):
  - `type TaskFacts = { files: number | null; deps: number; marks: string[] }`
  - `markWord(s: string): string` — 마지막 `:`·`：` 뒤만 남기고 앞뒤의 `[\s\u200B\u2060]`를 걷어 낸다(R8: 목업의 `종류: 화면`은 `화면`). `matches`·`markWords`·`parsePlanTasks`·Task 4 검사가 모두 이것으로 읽는다
  - `taskFacts(tasks: PlanTask[], task: PlanTask): TaskFacts` — `files`는 `task.files?.length ?? null`, `deps`는 `effectiveDeps(tasks).get(task.id)?.length ?? 0`(R8, `effectiveDeps`는 `Map`), `marks`는 `task.marks ?? []`
  - `matches(when: When, facts: TaskFacts): boolean` — 묶음 중 하나라도 맞으면 참, 묶음 안은 모두 맞아야 참, 빈 묶음 목록은 거짓. 숫자 조건은 `files === null`이면 거짓. `mark`는 `markWord(word)`가 `marks`의 `markWord`들 중에 있으면 참(대소문자 무시)
  - `tierFor(setup: TierSetup, facts: TaskFacts): string` — 위에서부터 처음 맞는 규칙의 등급, 없으면 `setup.rest`
  - `higherTier(setup: TierSetup, tier: string): string | null` — `order`에서 바로 위, 맨 위면 `null`
  - `markWords(implement: ImplementSetup | undefined): string[]` — 등급 규칙과 도움 규칙의 `mark` 낱말을 `markWord`로 읽은 것, 처음 나온 순서, 중복 없음
  - `markFormatLine(words: string[]): string` — 정확한 문구: ``각 작업에 해당하면 `표시:` 줄을 넣는다. 다음 낱말 중 이 작업에 맞는 것을 쉼표로 적는다(`표시: ${words[0]}`): ${words.join(', ')}. 맞는 낱말이 없으면 이 줄을 넣지 않는다.``
- Produces (`src/flow/tasks.ts`): `parsePlanTasks`가 코드 블록 밖의 `^표시\s*[:：]` 첫 줄을 읽어 `marks`(쉼표·`，`로 나누고 항목마다 `markWord`, `isBlank`인 것 버림)로 넣고 본문에서 뺀다. 값이 비면 오류 아님, `marks` 키 없음(R8)

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-tasks.test.ts`: `'parses a 표시 line into marks and leaves it out of the body'` — `표시: 화면, 보안` → `['화면','보안']`, `표시:\u3000화면，\u00A0보안` → 같음, 본문에 `표시` 없음; `'an empty 표시 line is not an error'` — `표시:`·`표시: \u200B` 모두 `marks` 키 없음
  - `flow-tiers.test.ts`: `'conditions OR groups and AND within a group'` — 기본 규칙 `상: 파일≥5 또는 의존≥3`, `하: 파일=1 그리고 의존=0`, 나머지 `중`: (files 6, deps 0) → 상, (1, 0) → 하, (1, 1) → 중, (null, 0) → 중(R8 "모름"은 숫자 조건에 안 맞음)
  - `'a mark condition matches a word written by the plan'` — `{kind:'mark',word:'화면'}`과 marks `['화면']` → 참, `['보안']` → 거짓, `{kind:'mark',word:'종류: 화면'}`과 `['화면']` → 참
  - `'a plan without 의존 lines counts the task before as one dependency'` — 계획 셋째 작업의 `deps` 1, 첫 작업 0. `의존: T1, T2`인 작업 2, `의존: 없음`인 작업 0
  - `'higherTier walks the order and stops at the top'`, `'markWords collects tier and helper words once'`, `'markFormatLine text'`(정확한 문자열)
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-tiers.test.ts test/flow-tasks.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로
- [ ] **Step 4: 실행해 통과 확인** — 같은 명령 PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): tier rules and 표시 lines in plans"`

### Task 4: 정의 검사·저장 모양·카탈로그

의존: Task 2, Task 3

**Files:**
- Modify: `src/flow/definition.ts`
- Modify: `src/flow/catalog.ts`
- Modify: `src/flow/def-store.ts`
- Modify: `src/hub/flows.ts` (저장 필드 `conductor`)
- Modify: `src/flow/steps.ts`, `src/flow/parallel.ts`, `src/flow/engine.ts` (새 모양 읽기로만 바꿈, Step 3)
- Test: `test/flow-definition.test.ts`, `test/flow-catalog.test.ts`, `test/flow-def-store-write.test.ts`, `test/flow-def-store-prepare.test.ts`, `test/flow-def-store.test.ts`
- 고칠 기존 시험(옛 모양을 읽는 단언만 새 경로로, 이유는 보고서에): `flow-catalog.test.ts`(프리셋·풀린 정의의 `node.ai`·`model`·`effort`·`reviewEach` 비교 30~61·78~80·91~117행 → `roles[0]`·`taskReview.reviewers[0][0]`), `flow-def-store-prepare.test.ts`(저장 항목과 입력 노드 비교 → `toStoredShape`한 입력, `reviewEach` 단언 95·104~115·189~194행 → `taskReview`), `flow-def-store-write.test.ts:278`·`hub-flow.test.ts:379·615·700`(저장·풀린 정의의 `model` → `roles[0].model`, 저장 파일 전체 비교는 새 모양), `flow-engine.test.ts:227`(`reviewEach` → `taskReview.reviewers[0][0]`)·`:356`(`node.ai = ai` 등 → `node.roles = [{ ai, model, effort }]`, 안 바꾸면 `roles`가 이겨 시험이 뜻을 잃음), `flow-def-store.test.ts:135`(`reviewEach` 노드를 저장한 뒤 다시 읽은 `implement`를 통째로 비교 → `reviewEach` 대신 새 모양 `taskReview`), `flow-definition.test.ts:144`(`reviewEach`의 `maxRework` 6 → 11: 작업 리뷰 범위가 0~10, 리뷰 노드 6은 그대로)·205~234·269~311행(`reviewEach` 결과 경로·문구 앞머리 → `taskReview`)

**Interfaces:**
- Consumes: Task 2의 타입·`roleLists`·`toStoredShape`·`taskReviewOf`, Task 3의 `TierSetup` 모양·`markWord`
- Produces:
  - `validateDefinition`: 노드마다 원래 모양에서 먼저 본다 — `taskReview`와 `reviewEach`가 함께 있음, loop 모드에 작업 설정 키(`reviewEach` 포함)가 있음. 그 뒤 `toStoredShape`로 바꿔 나머지를 검사하고, 결과 정의의 노드는 새 모양이다(`ai`·`reviewEach` 키 없음). `roleLists`의 목록마다 항목 수 1~5(`bad_value`: `<path> must have 1 to 5 entries.`), 항목마다 지금 `validateCombo`(앞머리 `<path>[<j>].`). 승인·보고 노드의 `roles`는 지움. AI 노드에 목록이 없으면 `missing_field`: `roles is required.`
  - 구현 노드 검사(`bad_value` 문구 그대로 쓴다):
    - `mode: 'loop'`: `implement.loop is required for loop mode.`(missing_field), `implement.<key> is not for loop mode.`(key = maxParallel·taskReview·reviewEach·tiers·fixAll·helpers), `implement.loop needs a command or a judge.`, `implement.loop.maxRounds must be an integer from 1 to 20.`, 목표 `{ text }`가 비면 `implement.loop.goal.text is empty.`, 결과의 `maxRounds` 기본 5
    - loop가 아닌데 `loop` 있음: `implement.loop is only for loop mode.`
    - `tiers`: `order` 1~5개·비지 않음·중복 없음(`implement.tiers.order must have 1 to 5 distinct names.`), `rules[i].tier`·`rest`·`roles` 키가 `order` 안(`implement.tiers names an unknown tier: <이름>.`), `when`은 1개 이상의 비지 않은 묶음(`implement.tiers.rules[<i>].when is empty.`), 숫자 조건 0~999 정수, `mark` 낱말은 `markWord` 결과가 `isBlank`가 아니고 `,`·`，`가 없음(`implement.tiers.rules[<i>] has a bad condition.`). `order`의 이름도 `isBlank`가 아니고 `,`·`，`가 없음
    - `taskReview`와 `reviewEach`가 함께 있으면 `implement.reviewEach cannot be used with taskReview.`. 검토자 0~4명(`implement.taskReview.reviewers must have at most 4 reviewers.`), `maxRework` 0~10 정수(기본 2), `fixRounds`의 `upTo`는 1 이상 정수로 엄격히 늘고 마지막이 `maxRework`와 같다(`implement.taskReview.fixRounds must end at maxRework.`), `maxRework` 0이면 `fixRounds`는 없거나 빈 배열(둘 다 `fixAssignee`가 `'same'`)
    - `helpers` 최대 10개, `task` 비지 않음, `when` 검사는 등급과 같음. `askable` 최대 10개, `name`은 `/^[a-z0-9-]{1,32}$/`이고 `conductor`가 아니며 중복 없음(`implement.askable has a bad or duplicate name: <이름>.`), `about` 비지 않음. `askLimit` 1~10 정수(기본 3)
  - 흐름 `conductor`: `roles` 검사(앞머리 `conductor.roles`, nodeId 없음), `autoProceed`는 불리언, 결과의 기본 `true`
  - `isStoredNode`가 새 키들의 JSON 모양을 받는다(`roles` 배열의 항목은 `ai` 문자열과 선택 문자열 `model`·`effort`, 등 Task 2 타입 그대로, `implement.mode`에 `'loop'`). 새 중첩 키가 있으면 객체·배열이어야 한다(`taskReview: null` 등은 거부). `isStoredConductor(value)`(export: 객체, `roles` 배열의 항목은 위와 같음, 선택 `autoProceed` 불리언)를 `checkStoredEntry`와 def-store `shapeErrors`가 함께 쓰고, `checkStoredEntry`는 통과한 `conductor`를 정의에 싣는다
  - `checkRunnable`: 복사본 `candidate`의 노드를 먼저 `toStoredShape`로 바꾸고, 그 위에서 `roleLists(candidate)`의 모든 항목(같은 객체)에 `fillDefaults`를 적용한다(옛 노드·프리셋의 임시 목록에 채우면 결과에 남지 않음). 오류 문구의 `Node "<id>" (<ai>).` 앞머리는 그대로(오류 문구의 경로 앞머리와 같은 목록 항목의 ai), 지휘자 오류는 `Conductor (<ai>). ` 앞머리
  - `def-store`: `shapeErrors`는 `conductor`가 있는데 `isStoredConductor`가 아니거나 `hasNonFiniteNumber`면 `bad_value` `conductor has invalid fields.`(nodeId 없음). `prepareEntry`는 `shapeErrors` → 원래 노드로 `validateDefinition`(template, 안에서 원래 모양 검사 뒤 바꿈) → 저장은 `toStoredShape`한 노드에 `dropEmpty`(모든 목록 항목의 `model`·`effort`, `conductor.roles` 항목 포함). 잘못된 입력은 파일을 쓰기 전에 지금의 400(`InvalidDefinitionError`). `EntryInput`·`SaveInput`·`StoredEntry`에 `conductor?: unknown`, `saveLocked`가 `conductor`를 `prepareEntry`에 넘긴다. `src/hub/flows.ts`의 `SAVE_FIELDS`에 `'conductor'`, `saveDefinition`에 넘긴다. `conductor`가 `undefined`면 저장 항목에 키를 두지 않는다
  - 정의 검사 오류 코드는 지금 목록(`bad_value`·`missing_field`·`combo_not_allowed`)만 쓴다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-definition.test.ts`: `'legacy ai fields and reviewEach come out as roles and taskReview'`, `'every role list is checked for size and combos'`(runnable에서 `implement.tiers.roles.상[1]` 조합 거부 문구), `'loop mode needs a loop setup and refuses task settings'`(위 문구 각각), `'tier names must be known and conditions well formed'`(`종류: 화면`은 통과, `종류: `·`\u200B`·`화면，보안` 낱말은 거부), `'fixRounds must end at maxRework'`(`maxRework: 0` + `fixRounds: []` 통과), `'askable names are checked'`, `'a conductor is checked and gets autoProceed true'`, `'taskReview with reviewEach and loop with reviewEach are refused before conversion'`(각각 `implement.reviewEach cannot be used with taskReview.`·`implement.reviewEach is not for loop mode.`), `'null nested settings fail the shape check'`(`isStoredNode`가 `taskReview: null`·`tiers: null` 거부)
  - `flow-catalog.test.ts`: `'the sdd and flow presets resolve to roles and a one-reviewer taskReview'` — 풀린 sdd 구현 노드가 `{ mode:'sequential', taskReview:{ reviewers:[[{ ai:'codex', model:'codex-m', effort:'high' }]], maxRework: 2 } }`이고 `roles` `[{ ai:'codex', model:'codex-m', effort:'high' }]` (기존 프리셋 비교 테스트는 이 모양으로 고치고 이유를 적는다). `'defaults are filled on every list of a legacy node'` — `ai`만 있는 옛 노드와 `reviewEach: { ai:'codex' }`를 풀면 `roles[0]`·`taskReview.reviewers[0][0]`에 정책 기본 model·effort
  - `flow-def-store-write.test.ts`: `'a legacy node is saved in the new shape and a conductor is kept'` — `ai` 노드와 `reviewEach`, `conductor: { roles:[{ai:'claude'}] }`를 저장한 뒤 파일 항목에 `roles`·`taskReview`·`conductor`가 있고 `ai`·`reviewEach`가 없다. `'saving the saved shape again gives the same entry'` — 저장 결과를 다시 `prepareEntry`에 넣으면 같은 항목(편집 화면으로 여는 확인은 Task 15). `'a malformed conductor or mixed review keys are refused before writing'` — `conductor: { roles: 'x' }`·`conductor: null`·`taskReview`+`reviewEach` 저장 → `InvalidDefinitionError`, 파일 해시 그대로
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-definition.test.ts test/flow-catalog.test.ts test/flow-def-store-write.test.ts test/flow-def-store-prepare.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로. Files의 고칠 기존 시험을 함께 고친다. 엔진이 아직 `node.ai`를 읽으므로 이 작업 안에서 `src/flow/steps.ts`·`parallel.ts`·`engine.ts`의 `node.ai!`·`node.model!`·`node.effort!`, `reviewEach` 읽기를 `nodeRoles(node)[0]`·`taskReviewOf(...)` 첫 검토자로 바꿔 지금 동작을 지킨다(목록 넘김은 Task 6)
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): validate and store role lists, tiers, task review, helpers, loop and the conductor"`

### Task 5: 허용 명령 설정과 실행기

의존: 없음

**Files:**
- Modify: `src/shared/types.ts` (`FlowConfigInput.commands?: unknown`)
- Modify: `src/flow/policy.ts`
- Create: `src/flow/commands.ts`
- Modify: `src/hub/flows.ts` (`/api/flows/meta`의 `commands`)
- Test: `test/flow-policy.test.ts`, `test/flow-commands.test.ts` (새), `test/hub-flow.test.ts`

**Interfaces:**
- Produces (`src/flow/policy.ts`):
  - `type AllowedCommand = { id: string; label: string; run: string[]; cwd: 'worktree' | 'repo'; needsApprove: boolean; timeoutMs: number }`
  - `FlowPolicy`가 `commands` 배열을 읽는다. 항목 오류는 `problems()`에: `commands[<i>] must have a safe id, a label and a nonempty run array of strings.`, `commands[<i>] must have cwd worktree or repo.`, `commands[<i>].needsApprove must be a boolean.`, `commands[<i>].timeoutMs must be an integer from 1000 to 3600000.`(기본 600000), `commands[<i>] has duplicate id "<id>".`, `commands[<i>].run[0] needs a shell (.cmd or .bat); give an executable.`(대소문자 무시로 `.cmd`·`.bat`로 끝남, 또는 Windows에서 경로 구분자·확장자 없는 `run[0]`을 `findOnPath`(`src/codex/transport.ts`, `.exe` → `.cmd` 순)로 찾았는데 `.cmd`로만 찾힘 — 셸 없는 `spawn`은 PATH에서 `.exe`·`.com`만 찾으므로 `npm`·`npx`·npm 전역 설치 명령이 여기 걸린다. 아예 못 찾으면 통과하고 실행 때 `spawn` 오류로 실패), `commands[<i>].run uses an unknown placeholder {<이름>}.` — 자리 표시는 `/\{([A-Za-z][A-Za-z0-9_]*)\}/g`로 찾고(그 밖 중괄호는 그대로, 예 `-e` 스크립트의 `{ a: 1 }`), 허용 치환 값은 `{runId}`, `{branch}`, `{baseCommit}`(묶음 3이 늘린다)
  - `command(id: string): AllowedCommand | null`, `commandList(): AllowedCommand[]`. `isEmpty()`는 바꾸지 않는다
  - `new FlowPolicy(cfg, opts?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv })` — 위 PATH 검사용(기본 `process.platform`·`process.env`). 지금 호출처는 그대로
- Produces (`src/flow/commands.ts`):
  - `type CommandResult = { ok: boolean; code: number | null; tail: string; timedOut: boolean }`
  - `runAllowedCommand(cmd: AllowedCommand, opts: { cwd: string; vars: Record<string, string>; signal: AbortSignal; spawnFn?: typeof spawn; killTree?: KillTreeFn }): Promise<CommandResult>` — 치환 뒤 `spawn`(`node:child_process`, 시험은 `spawnFn`)`(run[0], run.slice(1), { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })`로 띄운다(`resolveCommand`·`spawnClaudeProcess`는 쓰지 않는다 — `.cmd` shim을 셸 문자열로 띄우기 때문). 확장자 없는 이름은 Node가 PATH에서 찾는 대로(Windows는 `.exe`). 띄운 직후 `killTree.track?.(child)`(기본 `processTreeKiller()`). stdout·stderr를 `setEncoding('utf8')`로 읽어(청크 경계의 한글이 U+FFFD로 깨지지 않게) 합친 끝 4000자, 종료 코드 0이면 `ok`. 정해진 실패:
    - `signal`이 이미 끊겼으면 띄우지 않고 `{ ok: false, code: null, tail: '시작 전에 취소됨', timedOut: false }`
    - `spawn` 오류(`ENOENT` 등) → `{ ok: false, code: null, tail: '명령을 실행하지 못함: <오류 메시지>', timedOut: false }`
    - 시간 초과·`signal` 중단 → `await killTree(child)`로 그 프로세스 트리만 끝내고 `close`까지 기다린 뒤 `ok: false`(`timedOut`은 시간 초과일 때만). 정리가 실패하면 `tail` 끝에 `\n(프로세스 정리 실패: <이유>)`
- `/api/flows/meta` 응답에 `commands: policy.commandList().map(({ id, label, cwd, needsApprove }) => ({ id, label, cwd, needsApprove }))`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-policy.test.ts`: `'commands are read with defaults and bad entries are reported'` — 정상 항목 `timeoutMs` 600000, 위 문구 각각(`run[0]`이 `npm.cmd`·`x.BAT`면 셸 문구, `{ a: 1 }`이 든 인자는 통과). `'a bare command found only as a .cmd on PATH needs a shell'` — `platform: 'win32'`, `env.PATH`가 `x.cmd`만 든 임시 폴더 → `run: ['x', 'test']`에 셸 문구, 같은 폴더에 `x.exe`도 두면 통과, PATH에 없는 이름은 통과
  - `flow-commands.test.ts`: `'a command runs without a shell in the given folder and passes on exit 0'` — `run: [process.execPath, '-e', "process.stdout.write(process.cwd())"]` → `ok`, `tail`이 cwd. `'placeholders are replaced'`, `'a nonzero exit fails and keeps the output tail'`(5000자 출력 → `tail.length` 4000), `'a timeout ends the process tree and reports timedOut'`(`timeoutMs` 1000, 자식 `node`를 하나 띄우고 무한 대기하는 스크립트, 끝난 뒤 두 PID 모두 없음), `'a missing executable fails with a reason'`(`tail`이 `명령을 실행하지 못함:`으로 시작), `'an aborted signal does not start the command'`, `'output split inside a Korean character reads whole'`(자식이 한글 한 글자의 바이트를 두 번에 나눠 씀 → `tail`에 U+FFFD 없음)
  - `hub-flow.test.ts`: `'meta lists the allowed commands without their run arrays'`
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-policy.test.ts test/flow-commands.test.ts test/hub-flow.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로
- [ ] **Step 4: 실행해 통과 확인** — 같은 명령 PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): allowed commands in the hub config and a runner for them"`

### Task 6: 엔진 — 모델 목록 호출, 한도 넘김, 곁 호출, 모든 목록 사전 검사

의존: Task 1, Task 4, Task 5

**Files:**
- Modify: `src/flow/steps.ts`
- Modify: `src/flow/parallel.ts`
- Modify: `src/flow/engine.ts`
- Modify: `test/helpers/flow-engine-fixture.ts`
- Test: `test/flow-engine.test.ts`, `test/flow-parallel.test.ts`

**Interfaces:**
- Consumes: Task 2의 `RoleList`·`ThreadRef`·`roleLists`·`roleLabel`, Task 1의 `callProblems`, Task 5의 `policy.command`
- Produces:
  - `AgentCall`: `ai`·`model`·`effort`를 지우고 `roles: Assignee[]`(모든 항목에 model·effort 있음)를 둔다. `brief: string | ((pick: { used: Assignee; index: number; resumed: boolean }) => string)` — 함수면 `startCall`이 넘김과 대화 잇기를 정한 뒤 불러 글을 만든다(넘긴 모델이 새 대화면 문맥을 다시 넣게). 더함: `slot?: string`, `side?: { parent?: string }`, `readDirs?: string[]`(기본 `[docDir]`에 더함), `withAsk?: true`(Task 12가 씀), `tier?`, `reviewer?`, `round?`(시도에 그대로 적음), `timeoutMs?: number`(없으면 `TIMEOUT_MS[limitKind]`), `signal?: AbortSignal`(끊기면 호출도 끊음). 지휘자·도움·판정 호출의 `limitKind`는 모두 `'review'`(Gemini 주간 규칙은 대화만 받고, 기본 시간 제한은 리뷰 것)
  - `CallResult`의 `ok`에 `used: Assignee`, `index: number`(목록에서 쓴 위치)
  - `callAgent`: 권한 검사는 목록의 모든 항목에 한다(하나라도 문제면 지금처럼 권한 일시정지). 한도는 앞에서부터 읽어 처음 통과한 항목을 쓰고, 건너뛴 항목은 `attempt.fellBack`에 `{ ai, model, effort, reason }`. 모두 막히면 `limit_wait`(ai·threshold는 첫 항목, `reason`은 항목별 `"<roleLabel>: <이유>"`를 ` / `로 이음, `resetsAt`은 null 아닌 값 중 가장 이른 것, 모두 null이면 null). 대화 잇기: `call.threadRef`가 있고 `ai`가 `used.ai`와 같고 `model`이 없거나(옛 기록) `model`·`effort`가 `used`와 같을 때만 잇는다(`resumed: true`), 아니면 버리고 새 대화(같은 AI의 다른 모델로 넘어가도 새 대화). `keepThread`로 저장하는 대화 참조는 `{ ...result.threadRef, model: used.model, effort: used.effort }`. 시도에 `roleIndex: index`
  - 열린 시도 집합: 새 시도를 넣을 때 같은 `(lane ?? '', slot ?? '')` 짝의 id만 뺀다. `side` 호출은 집합에 넣지 않고, 결과 기록의 생존 검사는 `liveAttempt` 대신 단계 생존(`liveStep`)으로 한다. 곁 호출은 `attempt.side = true`, `parent`가 있으면 적는다. 곁 호출의 결과는 `pendingCommit`·`threadRef` 저장을 하지 않는다(`keepThread` 무시)
  - `StepContext.checkLimit(roles: Assignee[], kind: StepKind): Promise<PauseBody | null>` — 모두 막혔을 때만 위와 같은 `limit_wait` 본문
  - 엔진 내부를 나눈다: `private startCall(runId, nodeId, call, guard: { step: (r: FlowRun) => boolean; attempt: (r: FlowRun, id: string) => boolean }, registry: { controllers: Map<string, AbortController>; inflight: Map<string, Promise<unknown>> }, docDir: string): Promise<CallResult>` — 지금 `callAgent`·`runAttempt` 본문. `ctx.callAgent`는 이것을 문맥의 guard·registry로 부른다(Task 9가 문맥 밖 곁 호출에 다시 씀)
  - `checkFrom`·`nodeCallProblems`: `roleLists(def)` 중 `nodeId`가 시작 노드부터의 경로(`order.slice(at)`)에 있는 목록과 `nodeId` 없는 목록(지휘자)만, 그 모든 항목을 `callProblems`(`writes` 그대로)로 보고(시작 노드 앞은 지금처럼 보지 않음 — `flow-engine.test.ts:375` 그대로 통과), 앞머리는 `노드 "<id>" <path>` / `지휘자`. 빈 목록은 `<앞머리>: 담당 목록이 비어 있음`(`startCall`도 빈 `roles`면 같은 문구로 권한 일시정지). loop 노드면 `implement.loop.command`가 `policy.command(id)`에 있고 `cwd: 'worktree'`이고 `needsApprove: false`인지(`노드 "<id>": 반복의 확인 명령 <id>를 쓸 수 없음(허용 목록에 없거나 worktree 명령이 아니거나 사람 확인이 필요함)`)
  - `sameThread(step: StepState, lane?: string): ThreadRef | undefined` — 저장된 대화 참조를 그대로 돌려준다(잇을지는 `startCall`이 위 규칙으로 정함, 시그니처 변경, 사용처 모두). `chatStep`(대화·요약)·`writeStep`은 글 함수로 넘겨 `resumed`가 거짓이면 `BRIEF_HEAD`·입력·`transcript`를 다시 넣는다
  - `resolveTask`의 한도 대기 `recheck`도 `retry`처럼 먼저 `problemsFrom`을 보고, 문제가 있으면 그 작업을 권한 실패로 멈춘다(기다리는 사이 정책이 바뀐 경우)
  - 모든 사용처(`chatStep`·`writeStep`·`runTask`·`fixCall`·`reviewTask`·`reviewStep`·parallel `runTask`)는 `roles: nodeRoles(node)`(리뷰는 첫 검토자 목록)로 부른다. 이 작업에서 동작은 그대로이고 넘김만 생긴다
  - fixture: `Role` 타입에 `'conductor' | 'helper' | 'judge' | 'loop'`를 더하고, `roleOf`는 `BRIEF_HEAD.conductor`·`helper`·`judge`·`loop`로 시작하는 글을 먼저 가린다(그 키는 각 작업이 `BRIEF_HEAD`에 더할 때 함께 연다. 이 작업은 자리만 만든다). 한도 가짜는 모델별로 다르게 줄 수 있게 `limitsFor?: (ai, model) => AgentLimits | null`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-engine.test.ts`: `'a node with two models falls back to the second when the first is over its limit'` — `roles: [claude-m low, codex-m high]`, Claude 5시간 85% → 호출 `req.ai === 'codex'`, 시도 `fellBack[0].reason`에 `5시간 85% 사용`, 단계는 진행
  - `'every model of a list over its limit waits with the earliest reset'` — 두 항목 모두 막힘 → 단계 `limit_wait`, `pause.reason`에 ` / `와 두 모델 이름, `resetsAt`이 둘 중 이른 값
  - `'a fallback starts a new conversation with the transcript'` — 대화 노드 둘째 메시지에서 첫 모델이 막힘 → 넘긴 호출의 `req.threadRef` `undefined`, 글에 `BRIEF_HEAD.chat`과 `# 지금까지의 대화`(첫 메시지·답)
  - `'a fallback thread goes on while the fallback runs and ends when the first model is back'` — 첫 모델 `claude-m low`, 둘째 `claude-s low`(같은 AI): 둘째·셋째 메시지 모두 첫 모델 막힘 → 셋째는 넘긴 모델의 대화를 잇는다(`req.threadRef.id`, 글에 대화 기록 없음). 넷째에서 첫 모델이 풀림 → `req.threadRef` 없음, 글에 대화 기록
  - `'a combo outside the allowed list anywhere in the definition refuses the start'` — 등급 목록 둘째 항목이 허용 밖 → `start` 거부 문구에 `implement.tiers.roles.상`
  - `'an old run file whose nodes carry ai, model and effort still runs'` — `seedRun`으로 옛 모양 정의(`ai`·`reviewEach`)의 실행을 넣고 `recover` → `retry` → 끝까지 돌고 호출 순서가 sdd와 같다
  - `'a side call does not replace the open attempt of its lane'` — 시험용 실행기에서 구현 호출 진행 중 같은 lane의 `side` 호출이 끝나도 구현 시도가 `currentAttemptIds`에 남고 결과가 기록된다
  - `flow-parallel.test.ts`: `'a limit recheck after a policy change stops the task on permissions'` — 한도 대기 중 그 조합을 정책에서 빼고 작업 `recheck` → 그 작업 `failure`(`permission: true`)
  - `flow-parallel.test.ts`: `'a task whose models are all limited waits alone and the others merge'` — 동시에 2작업, T1만 그 담당 목록이 모두 막히게(Task 7 전이라 노드 목록 하나로 두고 `limitsFor`를 작업 순서로 조절) → T1 `limit_wait`·worktree 없음, T2 합침
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-engine.test.ts test/flow-parallel.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): call role lists with limit fallback and record side calls apart from open attempts"`

### Task 7: 등급별 구현 담당·전체 수정 담당·계획의 표시 안내

의존: Task 3, Task 6

**Files:**
- Modify: `src/flow/steps.ts`
- Modify: `src/flow/parallel.ts`
- Modify: `src/flow/engine.ts` (`reworkInPlace`만)
- Test: `test/flow-engine.test.ts`, `test/flow-parallel.test.ts`

**Interfaces:**
- Consumes: Task 3의 `taskFacts`·`tierFor`·`higherTier`·`markWords`·`markFormatLine`, Task 6의 `roles` 호출
- Produces (`src/flow/steps.ts`에 export):
  - `taskTier(ctx: StepContext, tasks: PlanTask[], task: PlanTask): Promise<string | null>` — 등급 설정이 없으면 `null`. 있으면 `s.taskTiers[task.id]`가 이미 있으면 그것, 없으면 `tierFor`로 정해 `{ tier, by: 'rule' }`로 기록(작업 시작 때 한 번, R7)
  - `implementRoles(node: StepNode, tier: string | null): RoleList` — `tier`가 있고 `tiers.roles[tier]`가 있으면 그것, 아니면 `nodeRoles(node)`
  - `wholeFixRoles(node: StepNode): RoleList` — `implement.fixAll` → 등급 설정의 맨 위 등급 목록 → `nodeRoles(node)` 순(R9)
  - 순서대로·동시에의 작업 구현 호출과 동시에의 worktree 전 한도 확인(`ctx.checkLimit`)이 `implementRoles(node, tier)`를 쓰고, 시도에 `tier`를 적는다. 전부 끝난 뒤 수정(`fixCall` without task)은 `wholeFixRoles`
  - `reworkInPlace`: 범위 안의 구현 단계가 대상이 아니면(지금 `tasksDone`을 비우는 곳, 앞 단계가 다시 돎) `taskTiers`도 지운다(다시 만든 계획이 같은 id를 써도 등급을 새로 정함). 이 뒤 작업들이 더하는 작업별 상태도 같은 곳에서 지운다(Task 8·9·12·14)
  - `writeStep`(계획): 경로에서 이 노드 뒤의 구현 노드들의 `markWords`를 모아 비어 있지 않으면 `# 계획 형식` 절을 `markFormatLine(words)` 줄 + `PLAN_TASK_FORMAT` 순으로 쓴다(fixture의 계획 판별이 `PLAN_TASK_FORMAT`으로 끝나는지 보므로 순서를 지킨다)

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-engine.test.ts`: `'each task runs with the list of its tier'` — 등급 규칙 `상: 파일 ≥ 2`, 나머지 `하`; 계획 T1(파일 2개)·T2(파일 1개) → T1 구현 `req.model === <상 모델>`, T2 `<하 모델>`, `step.taskTiers` `{ T1: { tier:'상', by:'rule' }, T2: { tier:'하', by:'rule' } }`, 시도 `tier` 기록
  - `'a whole fix after a final review rejection uses fixAll, else the top tier'`
  - `'the plan brief asks for 표시 lines when a later implementation uses marks'` — 계획 호출 글에 `markFormatLine(['화면'])`, 마크 조건이 없으면 그 줄 없음
  - `'a plan redone after a rejection picks the tiers again'` — 구현 뒤 사람 확인이 계획으로 되돌림, 새 계획의 T1은 파일이 1개 → `step.taskTiers.T1.tier`가 새 규칙 결과
  - `flow-parallel.test.ts`: `'parallel tasks check the limit of their own tier list before making a worktree'`
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-engine.test.ts test/flow-parallel.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): pick the implementer list by task tier and the whole-fix list"`

### Task 8: 작업 리뷰 — 여러 검토자, 회차별 수정, 재검토

의존: Task 7

**Files:**
- Modify: `src/flow/steps.ts` (`reviewTask`, `fixCall`, `findingsText`)
- Modify: `src/flow/engine.ts` (`settle`의 `pendingFix` 처리, `reworkInPlace`, `decideTask`의 `rework_task`)
- Test: `test/flow-engine.test.ts`, `test/flow-parallel.test.ts`

**Interfaces:**
- Consumes: Task 2의 `taskReviewOf`·`fixAssignee`·`ReviewRound`, Task 7의 `implementRoles`·`higherTier`, Task 6의 `slot`
- Produces:
  - `fixCall(ctx, brief, message, taskId?, place?, who?: { roles: RoleList; threadRef?: ThreadRef; keepThread: boolean; round?: number })` — `who`가 없으면 지금처럼(구현 담당, 저장된 대화)
  - `reviewTask`의 한 바퀴:
    1. `pendingFix`가 있으면 회차 `round = count + (charged ? 0 : 1)`, `by = fixAssignee(review, round)`: `'same'` → 작업 등급 목록을 그 작업의 마지막 completed 구현 시도(`role: 'implement'`)의 `roleIndex`부터 자른 목록(넘김으로 구현한 모델이 이어 고침), `sameThread`의 대화, `keepThread: true`(그 모델이 막히면 Task 6 규칙대로 다음 모델이 새 대화, R10) / `'tierUp'` → `higherTier`의 목록(없으면 같은 등급), 새 대화, `keepThread: false` / 목록 → 그 목록, 새 대화, `keepThread: false`. 시도에 `round`. 수정 호출을 부르기 직전에 `reviewRounds[task.id]`를 지운다(`ctx.progress`, 실패면 STALE). 수정이 커밋 없이 끝나 HEAD가 그대로여도 지난 회차 결과를 다시 합치지 않게 하려는 것이고, `pendingFix`를 쓰는 모든 경로(규칙 반려·지휘자 `fix`·`rule_findings`·`extra_rework`)가 여기를 지난다
    2. 검토자와 범위를 따로 정한다. 검토자: `recheckOf`가 있고 `review.recheck`가 있으면 `[review.recheck]`, 아니면 `review.reviewers`. 범위: `recheckOf`가 있고 `review.recheck` 또는 `review.fixRounds`가 있으면(화면에서 만든 작업 리뷰) 범위를 좁힌 재검토 글, 둘 다 없으면(옛 `reviewEach`·프리셋·생략 모양) 지금처럼 전체 리뷰(R10 옛 정의 그대로)
    3. 회차 기록: `s.reviewRounds[task.id]`의 `head`가 지금 작업 worktree HEAD와 다르면 `{ head, results: 검토자 수만큼 null }`로 새로 둔다. 결과가 없는 검토자만 `slot: 'r<i>'`, `reviewer: i`로 동시에 부르고, 각 결과를 받는 즉시 그 시도 id로 지켜 `results[i] = { verdict, findings, by: roleLabel(c.used) }`에 쓴다(R11, 실제로 돈 모델)
    4. 모두 끝나기를 기다린다. 하나라도 `ok`가 아니면 우선순위 `stale` > `pause` > `fail`로 하나를 돌려준다(끝난 검토자의 결과는 남는다)
    5. 합치기 `mergeVerdicts(results: Array<{ verdict; findings; by }>)`(export): `verdict`는 하나라도 reject면 reject, 지적은 검토자 순서로 이어 붙이며 `id`를 `F1`부터, `by`를 그 결과의 `by`로
    6. 지금 규칙(지휘자 없음): pass면 통과, reject면 소진 검사 뒤 `pendingFix`. 통과하면 `reviewRounds[task.id]`를 지운다. 반려·소진 정지·`conductor_ask`를 돌려줄 때는 그대로 두고(같은 HEAD에서 이어지는 한도 재확인이 남은 결과를 씀) 수정이 시작될 때 1단계가 지운다
  - `findingsText`: 지적에 `id`·`by`가 있으면 줄을 `- F1 [<심각도>] <제목> (<파일>) — <by>: <내용>`으로(없으면 지금 문자열 그대로 — 옛 결정 기록 문구 유지)
  - `reworkInPlace`: 대상이 아닌 구현 단계에서 `reviewRounds`와 각 `taskRework` 값의 `recheckOf`도 지운다. `decideTask`의 `rework_task`는 `reviewRounds[taskId]`도 지운다
  - 재검토 글: 정확한 문구 `'# 재검토\n아래 직전 지적이 고쳐졌는지만 본다. 고쳐지지 않은 지적만 findings에 다시 적는다.'` + `findingsText(recheckOf)` + 수정 커밋 범위의 diff(수정 시도의 `checkpoint.base`..HEAD)
  - `settle`: 수정 시도(`a.taskId`, `checkpoint.headBefore === undefined`)의 커밋이 기록될 때 `pendingFix.findings`를 `recheckOf`로 옮기고 `pendingFix`를 지운다. 리뷰 판정이 나면 `recheckOf`를 지운다
  - `maxRework`는 `taskReviewOf(...).maxRework ?? 2`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-engine.test.ts`: `'two reviewers run at once and any rejection sends both findings to the fix'` — 두 검토 호출이 함께 진행 중임을 `deferred`로 확인, 수정 글에 `F1`·`F2`와 두 검토자 이름
  - `'fix rounds 1 to 3 continue the implementation thread and round 4 starts a new one on the tier above'` — `maxRework: 5`, `fixRounds` 기본값, 리뷰가 4번 반려 → 수정 1~3의 `req.threadRef.id`가 구현 대화, 4회의 `req.model`이 한 등급 위 목록 첫 모델이고 `req.threadRef` 없음
  - `'a same-thread fix whose implementer is limited moves to the next model of the tier on a new thread'` (R10)
  - `'with a recheck list only that list rereads the last findings'` — 수정 뒤 검토 호출 하나, 글에 `# 재검토`와 직전 지적
  - `'without a recheck list the original reviewers recheck only the last findings'` — `fixRounds`가 있는 작업 리뷰: 수정 뒤 처음 검토자들 호출 글에 `# 재검토`
  - `'a legacy reviewEach keeps two rounds on the same thread'` — sdd 프리셋으로 리뷰 3번 반려 → 2번 수정 뒤 `review_exhausted`, 수정이 모두 같은 대화, 수정 뒤 검토 글에 `# 재검토` 없음(전체 리뷰)
  - `'a same-thread fix after a fallback implementation stays with the fallback model'` — 등급 첫 모델이 막혀 둘째가 구현 → 수정 1회 `req.model`이 둘째, `req.threadRef.id`가 그 구현 대화
  - `'a fix that commits nothing still gets a new review round'` — 규칙 반려 뒤, 그리고 `review_exhausted` → `extra_rework` 뒤 각각 수정 AI가 아무것도 바꾸지 않음 → 검토 호출이 한 번 더 생긴다(`fixRounds`가 있으면 글에 `# 재검토`)
  - `'maxRework 0 with an empty fixRounds fixes on the same thread after a person allows one more'` — `{ maxRework: 0, fixRounds: [] }`, 리뷰 반려 → `review_exhausted` → `extra_rework` → 수정 호출이 구현 대화
  - `flow-parallel.test.ts`: `'a limited reviewer waits and a recheck reruns only that reviewer'` — 검토자 둘 중 둘째만 한도 → 작업 `limit_wait`, 첫 검토 결과가 `reviewRounds`에 남음, 한도 풀고 작업 `recheck` → 둘째 검토 호출 하나만 더 생기고 합쳐짐. 첫째가 넘김 모델로 돌았으면 그 결과의 `by`와 합친 지적의 `by`가 넘김 모델 이름
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-engine.test.ts test/flow-parallel.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): several task reviewers, fix rounds by range and scoped rechecks"`

### Task 9: 지휘자 기본 — 줄 세운 호출, 대화 잇기, 기록, 브리프 보강

의존: Task 6

**Files:**
- Create: `src/flow/conductor.ts`
- Modify: `src/flow/engine.ts`
- Modify: `src/flow/steps.ts`, `src/flow/parallel.ts` (브리프 보강)
- Modify: `test/helpers/flow-engine-fixture.ts` (`roleOf`의 `conductor`, 기본 답)
- Test: `test/flow-conductor.test.ts` (새), `test/flow-engine.test.ts`

**Interfaces:**
- Consumes: Task 6의 `startCall`·곁 호출, Task 2의 `ConductorEntry`·`FlowRun.conductor`
- Produces (`src/flow/conductor.ts`):
  - `BRIEF_HEAD.conductor`(steps.ts의 `BRIEF_HEAD`에 더함) 정확한 문구: `'지휘 단계다. 이 흐름 실행의 판단을 맡는다. 파일을 만들거나 고치지 않는다. 묻는 것에 정해진 형식으로만 답한다.'`
  - `CONDUCTOR_SCHEMAS = { brief, findings, next }` — Codex 구조화 답 규칙(모든 속성 required, `additionalProperties: false`): brief `{ addition: string }`, findings `{ rulings: [{ id, action: 'fix'|'keep'|'ask', reason, dupOf }], summary: string }`(`dupOf`: 겹치는 지적이면 대표 지적 id, 아니면 `''`), next `{ decision: string, reason: string }`
  - `conductorBrief(run: FlowRun, kind: ConductorKind, question: string, opts: { fresh: boolean }): string` — `consult`가 Task 6의 글 함수로 넘겨 `fresh = !resumed`(실제로 쓴 모델·대화로 정함). `BRIEF_HEAD.conductor` + (fresh면 `# 흐름 실행`(흐름 이름, 작업 지시, 지금 노드) + `# 지금까지의 판단`(기록 마지막 20줄 `- [<종류>] <결정> — <이유>`)) + `question` + 종류별 `# 답 형식` 절
  - `parseBriefAnswer(v: unknown): string | null`, `parseRulings(v: unknown, ids: string[]): { rulings: Ruling[]; summary: string } | null` — 모든 id에 정확히 하나씩, 없는 id·빠진 id·중복이면 `null`. `dupOf`가 비어 있지 않으면 다른 id를 가리키고, 그 대표의 `dupOf`는 비어 있고, 자기 `action`은 `keep`이어야 한다(아니면 `null`). 결과 `Ruling`에는 비지 않은 `dupOf`만 싣는다, `parseNext(v: unknown, allowed: string[]): { decision: string; reason: string } | null`
  - `streakCount(run: FlowRun, spot: { nodeId: string; taskId?: string; kind: ConductorKind }): number` — 기록 전체(실행 시작부터)에서 그 자리의 마지막 `applied: 'person'` 줄 뒤에 있는 그 자리의 `applied: 'auto'` 줄 수(`opinion`·`failed`는 세지 않음). 단계 `startedAt`은 보지 않는다(리뷰 노드 되돌림으로 단계가 다시 시작해도 이어서 셈). `STREAK_MAX = 3`. 다음 수(`failure`·`review_exhausted`·`merge_conflict`·`loop_max`)만 부르기 전에 이것을 본다. 지적 판정(`maxRework + extra`가 막음)·묻기(`askLimit`가 막음)·브리프 보강(작업마다 한 번)은 보지 않는다(Global Constraints)
- Produces (`src/flow/engine.ts`):
  - `private consult(runId: string, nodeId: string, req: { kind: ConductorKind; question: string; schema?: object; lane?: string; guard: (r: FlowRun) => boolean; registry: { controllers; inflight } }): Promise<{ ok: true; value: unknown; text: string; by: string } | { ok: false; reason: string; called: boolean }>` — 실행마다 `Map<runId, Promise>`로 줄 세운다(R4). 차례가 오면 `req.guard`를 다시 보고 거짓이면 부르지 않고 `{ ok: false, reason: '실행이나 부른 호출이 끝남', called: false }`. `req`에 더함: `timeoutMs?`, `signal?`, `parent?: string`(곁 시도의 `parent`). 목록은 `def.conductor.roles`(한도 넘김은 Task 6 규칙). 대화 잇기도 Task 6 규칙: `run.conductor.threadRef`의 `ai`·`model`·`effort`가 실제로 쓴 담당과 같으면 이어 가고(`fresh: false`), 아니면 새 대화(`fresh: true`, 판단 기록 요약을 글에 넣음). 호출은 그 단계의 곁 시도(`role: 'conductor'`, `limitKind: 'review'`, `lane` 있으면 적음, 비쓰기), 끝나면 `run.conductor.threadRef` 갱신. 호출 `cwd`는 늘 실행 worktree다(Claude `--resume`은 대화를 만든 폴더에서만 대화를 찾으므로 작업 worktree·표의 폴더를 넘기지 않는다). 호출 실패·한도·형식 오류는 `{ ok: false, reason, called }`(`called`: 지휘자 시도를 만들었는지 — 줄에서 버려짐·모든 모델 한도·권한 문제면 거짓. Task 12가 묻기 횟수를 되돌릴지 정할 때 씀)
  - `private logConductor(runId, entry: Omit<ConductorEntry, 'at'>): void` — `run.conductor.log`에 더함
  - `StepContext.consult(kind: ConductorKind, question: string, schema?: object, lane?: string): Promise<...같은 결과>` — 문맥의 guard(`liveStep`)·registry로 `consult`를 부른다. 흐름에 지휘자가 없으면 `{ ok: false, reason: '지휘자 없음', called: false }`
  - 브리프 보강(R4): 순서대로·동시에의 작업마다 첫 구현 호출 전에, 지휘자가 있고 `s.briefNotes[task.id] === undefined`이면 `ctx.consult('brief', …, CONDUCTOR_SCHEMAS.brief, lane)`. 물음 글: `# 물음: 작업 브리프 보강` + 계획의 작업 목록(ID·제목) + 이 작업 절 + 끝난 작업의 결과 줄 + "이 작업을 맡은 AI가 알아야 할 앞 작업 결과나 계획의 모호한 점이 있으면 addition에 적는다. 없으면 빈 문자열로 둔다." `reworkInPlace`는 대상이 아닌 구현 단계에서 `briefNotes`도 지운다. 결과를 `briefNotes[task.id]`(실패면 `''`)에 적고 기록(`decision`: `메모 더함` | `더할 것 없음` | `실패`, 실패면 `applied: 'failed'`와 이유). 구현 글에 비지 않은 메모를 `# 지휘자 메모` 절로 넣는다. `autoProceed`가 꺼져 있어도 보강은 한다(판단이 아니라 정보 추가, 내 판단 — 결정 기록에 남긴다)

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-conductor.test.ts`: `'parseRulings needs every id exactly once'`, `'parseNext accepts only the allowed decisions'`, `'conductorBrief carries the log only on a fresh thread'`, `'streakCount counts auto decisions at the same spot since the run started or the last person decision'`(단계 `startedAt` 앞의 `auto` 줄도 셈, 다른 자리·`opinion`·`failed` 줄은 안 셈), `'parseRulings accepts a duplicate kept under its representative'`(`dupOf`가 `fix`인 지적·자기 자신·없는 id면 `null`), `'the schemas follow the strict structured output rules'`(모든 객체의 `required`가 모든 속성)
  - `flow-engine.test.ts`: `'the conductor adds a note to each task brief once and keeps one thread'` — 지휘자 `claude-m low`, 계획 2작업 → 지휘자 호출 2번, 둘째의 `req.threadRef.id`가 첫 답의 대화, 구현 글에 `# 지휘자 메모`, `run.conductor.log` 두 줄
  - `'conductor calls of one run never overlap'` — 동시에 두 작업의 보강을 `deferred`로 붙잡아 지휘자 호출이 한 번에 하나만 진행 중
  - `'a failed or limited brief note lets the task go on and is logged'`
  - `'a conductor over its limit falls back on a new thread and keeps it while the first model is limited'` — 주 모델이 막힌 채 두 번 부름 → 첫 번은 새 대화(글에 `# 지금까지의 판단`), 둘째는 넘긴 모델의 대화를 잇는다(`req.threadRef.id`, 글에 판단 기록 없음), 주 모델이 풀리면 새 대화
  - `'without a conductor nothing calls one'` — sdd 프리셋 호출 역할 순서가 지금과 같다
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-conductor.test.ts test/flow-engine.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로. fixture `roleOf`에 `conductor`, 기본 답은 kind에 맞는 최소 JSON(`{"addition":""}` 등; 글의 `# 물음:` 줄로 가린다).
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): a conductor thread per run, its log and task brief notes"`

### Task 10: 지휘자의 지적 판정과 `conductor_ask`

의존: Task 8, Task 9

**Files:**
- Modify: `src/flow/steps.ts` (`reviewTask`, `reviewStep`, `fixMessage`)
- Modify: `src/flow/parallel.ts` (`asTaskPause`)
- Modify: `src/flow/engine.ts` (`decideNow`, `decideTask`)
- Modify: `src/hub/flows.ts` (`rulings` 필드)
- Test: `test/flow-engine.test.ts`, `test/flow-parallel.test.ts`, `test/hub-flow.test.ts`

**Interfaces:**
- Consumes: Task 8의 `mergeVerdicts`·`findingsText`, Task 9의 `ctx.consult`·`parseRulings`
- Produces:
  - 판정 전에 검토 결과를 `mergeVerdicts`로 합쳐 `F1..`·`by`를 붙인다(리뷰 노드의 한 검토자 결과도 같은 식, `by`는 `roleLabel(c.used)`)
  - 판정 규칙(지휘자 있음, 지적이 하나라도 있으면 pass여도 판정, R11): 같은 자리 상한(`STREAK_MAX`)은 보지 않는다(판정 횟수는 `maxRework + extra`가 막는다 — 새 작업 리뷰 기본값의 4~5회 `tierUp`도 지휘자 아래에서 돈다). `ctx.consult('findings', …)` 물음 글 `# 물음: 리뷰 지적 판정` + 작업(또는 단계) 이름 + `F<n> [<심각도>] <제목> (<파일>) — <검토자>: <내용>` 줄들 + `같은 문제를 다른 검토자가 적었으면 하나를 대표로 판정하고 나머지는 dupOf에 대표 id를 적고 keep으로 둔다.`
    - 겹침(`dupOf`)은 수정에 보내지 않는다(대표만 `fix`로 감). 사람 화면에는 `<대표 id>와 같음`으로 보인다
    - 답을 읽지 못함·호출 실패·한도 → 모든 지적 `ask`, `summary`는 `지휘자 판정 실패: <이유>`로 `conductor_ask`
    - `autoProceed === false` → 판정과 상관없이 `conductor_ask`(R3, 판정을 의견으로 보임)
    - `ask`가 하나라도 → `conductor_ask`(R1: 그 작업만, 작업 밖이면 그 단계만. 고침 0건이어도 멈춤)
    - 아니면 `fix`가 있으면 그 지적만으로 반려, 없으면 통과. 작업: 소진(`tr.count >= max + tr.extra`)이면 고칠 지적으로 `review_exhausted`, 아니면 `pendingFix = { findings: fix }`. 리뷰 노드: 지금처럼 리뷰 문서 산출물을 저장한 뒤 소진(`reworkCount >= max + reworkExtra`)이면 고칠 지적으로 `review_exhausted`, 아니면 `{ type: 'rework', to: node.review!.reworkTo, findings: fix }`(엔진이 지금처럼 `comment: findingsText(fix)`로 되돌리고 `reworkCount += 1`)
    - 기록 한 줄: `decision` `고침 <n> · 둠 <n> · 사람에게 <n>`, `findingIds`, `applied`(`auto` | `opinion` | `failed`)
  - 지휘자 없음: 지금 규칙 그대로(작업은 Task 8, 리뷰 노드는 지금 코드)
  - `conductor_ask` 일시정지: 순서대로는 단계 일시정지(`taskId` 실음), 동시에는 `asTaskPause`가 작업 일시정지(`status: 'awaiting'`)로 바꾼다
  - 결정 `rule_findings`(`DecisionInput.action`에 더함, `rulings: Record<string, 'fix' | 'keep'>` 필드 더함). 바꾸기 전 검사: 일시정지 종류가 `conductor_ask`(아니면 `bad('지휘자 질문 정지가 아님')`), visit 일치(지금 규칙), `rulings`가 객체이고 자기 키 집합이 일시정지 지적 id 집합과 정확히 같음(빠짐·남음·`undefined`·`null`이면 `bad('모든 지적에 고침·둠을 골라야 함')`). 고침이 있으면 단계는 `blockResume`, 동시에 작업은 `problemsFrom`(문제가 있으면 `resolveTask` 재시도처럼 그 작업을 권한 실패로)을 먼저 본다. 적용:
    - 순서대로 작업(단계 일시정지의 `taskId`): 고침 있음 → `pendingFix = { findings: 고친 것 }`(소진이면 `extra += 1`) / 없음 → `tasksDone`에 넣고 `reviewRounds[taskId]`·`recheckOf` 지움. 단계 `running`, `wake`
    - 동시에 작업: `changeTask`로(깨우기·알림을 그대로 씀) 고침 있음 → `pendingFix`(소진이면 `extra += 1`), `t.status = 'queued'`, `t.stage = 'review'` / 없음 → `t.status = 'merge_wait'`, `delete t.stage`
    - 리뷰 노드: 고침 있음 → `reworkTargetProblem(run, nodeId, node.review.reworkTo, ['implement'])`, `reworkInPlace(r, nodeId, target, { ...record, comment: findingsText(고친 것), reworkTo: target })`, `reworkCount += 1`, 소진이었으면 `reworkExtra += 1` / 없음 → 단계 `done`, `wake`
    - 결정 기록에 `rulings`를 싣고 지휘자 기록에 `applied: 'person'` 줄
  - 회차 기록(`reviewRounds`)은 `conductor_ask`를 돌려줄 때 그대로 둔다. 고침이 있으면 수정 호출을 시작할 때 Task 8 1단계가 지운다(수정이 커밋 없이 끝나도 다시 검토함)
  - `fixMessage`(`src/flow/steps.ts`)가 리뷰 결정으로 보는 `action`에 `rule_findings`를 더한다(사람 판정으로 최종 리뷰가 되돌린 전체 수정의 커밋 제목이 `fix: review round <n>`)
  - `src/hub/flows.ts`: `DECISION_ACTIONS`에 `'rule_findings'`, `decide`의 허용 필드에 `'rulings'`(객체이고 값이 `fix`|`keep`인지 검사, 아니면 `bad('rulings 값이 올바르지 않음')`)

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-engine.test.ts`: `'the conductor fixes only the findings it rules fix'` — 지적 3개, 답 `F1 fix, F2 keep, F3 keep` → 수정 글에 F1만
  - `'all pass with findings still goes to the conductor and keep-all passes'`
  - `'any ask pauses as conductor_ask and the person rulings drive the fix'` — 순서대로: 단계 `conductor_ask`(`taskId` T1) → `rule_findings { F1:'fix', F2:'keep' }` → 수정 글에 F1만
  - `'an unreadable conductor answer asks the person about every finding'` — 답 `{"rulings":[{"id":"F9",...}]}` → 모든 `rulings[].action === 'ask'`, `summary`가 `지휘자 판정 실패`로 시작
  - `'with autoProceed off every judged review stops for the person'`
  - `'a final review judged by the conductor reworks with the fix findings only'` — 리뷰 노드 반려 기록 `comment`·`reworkTo`가 설정 대상, 다시 돈 구현의 수정 글에 고침 지적만
  - `'repeated conductor rejections of a final review reach review_exhausted'` — `maxRework: 1`, 지휘자가 두 번 `fix` → 둘째에 `review_exhausted`
  - `'two reviewers reporting the same issue send it to the fix once'` — 답 `F1 fix`, `F2 keep dupOf F1` → 수정 글에 F1만, `conductor_ask`였다면 `F2`가 `F1와 같음`
  - `'rulings are bounded by maxRework, not by the same-spot limit'` — 작업 리뷰 `maxRework: 5`, 지휘자가 늘 `F1 fix` → 수정 5번이 `conductor_ask` 없이 돌고, 여섯째 반려에서 `review_exhausted`
  - `'a fix after rule_findings that commits nothing is reviewed again'` — 순서대로 `conductor_ask` → `rule_findings { F1:'fix', F2:'keep' }` → 수정 AI가 아무것도 바꾸지 않음 → 검토 호출이 한 번 더 생긴다(지난 회차 결과를 다시 쓰지 않음)
  - `'a person ruling on a final review names the whole fix commit as a review round'` — 리뷰 노드 `conductor_ask` → `rule_findings`(고침 있음) → 다시 돈 구현의 전체 수정 커밋 제목이 `fix: review round 1`
  - `'rule_findings refuses missing, null and extra rulings'` — `rulings` 없음·`null`·id 하나 빠짐·없는 id 더함 → 각각 `bad_request`, 실행 파일 그대로
  - `flow-parallel.test.ts`: `'a conductor_ask pauses only its task'` — 다른 작업은 합쳐지고 결정 뒤 그 작업도 합쳐짐. `'a ruling made after the other tasks drained wakes the step'` — 다른 작업이 모두 합쳐져 단계가 `awaiting`이 된 뒤 `rule_findings { F1:'fix' }` → 수정·재검토 뒤 합쳐지고 단계 끝
  - `hub-flow.test.ts`: `'flow_decision carries rulings and refuses bad values'`
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-engine.test.ts test/flow-parallel.test.ts test/hub-flow.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): the conductor rules on review findings and asks the person when unsure"`

### Task 11: 지휘자의 다음 수 — 실패·소진·합치기 충돌

의존: Task 7, Task 9

**Files:**
- Modify: `src/flow/engine.ts`
- Modify: `src/flow/parallel.ts` (`pauseTask`·합치기 충돌 뒤 알림, `taskRetryBlock`의 살아 있는 곁 호출)
- Modify: `src/flow/steps.ts` (`StepContext.pausedTask`)
- Test: `test/flow-engine.test.ts`, `test/flow-parallel.test.ts`

**Interfaces:**
- Consumes: Task 9의 `consult`·`parseNext`·`streakCount`, Task 7의 `taskTiers`·`higherTier`
- Produces:
  - `StepContext.pausedTask(taskId: string): void` — parallel의 작업 일시정지 쓰기(`pauseTask`, 합치기 충돌)가 성공한 뒤 부른다. 엔진은 `pauseStep`이 쓴 뒤에도 같은 처리를 부른다
  - `private afterPause(runId: string, nodeId: string, taskId?: string): void` — 비동기로 돈다(부르는 쪽은 기다리지 않고 `.catch`로 로그만 남김). 본문은 `try/finally`로, 중간에 예외가 나면 visit이 그대로일 때 `judging`을 지우고 의견 `{ decision: 'ask', reason: '지휘자 판단 중 오류: <메시지>' }`를 쓰고 기록 `applied: 'failed'`. 지휘자가 없으면 아무것도 안 함. 다룰 종류와 고를 수 있는 값:
    - `failure`(권한 실패가 아니고, 단계면 `retryBlock`, 작업이면 `taskRetryBlock`이 없을 때만): `retry` | `tier_up:<등급>` | `ask`. `tier_up:<등급>`은 `order`에서 대상 작업의 지금 등급보다 높은 등급마다 하나씩(R7: 지휘자가 그중 하나를 고름) 내놓는다. 등급 설정이 있고, 다시 시도가 구현을 다시 하는 자리일 때만(그 작업에 이번 단계의 completed 구현 시도가 없고, 동시에면 작업 `stage`가 `review`가 아님) — 리뷰·수정·합치기 중 실패에는 내놓지 않는다. 순서대로 단계 실패의 대상 작업은 계획 순서에서 `tasksDone`에 없는 첫 작업
    - `review_exhausted`: `proceed` | `extra_rework` | `ask`
    - `merge_conflict`: `rework_task` | `ask`
    - `loop_max`: `loop_more` | `loop_next_model` | `ask` — 이 분기와 그 적용은 Task 14가 더한다(이 작업은 만들지 않고 시험하지 않음)
    - 그 밖(`chat`·`approve`·`limit_wait`·`repo_changed`·`recovery`·`conductor_ask`)은 다루지 않는다
  - 처리 순서:
    1. 같은 자리 횟수(`streakCount` — 실행 시작부터, 그 자리의 마지막 `person` 줄 뒤. 리뷰 노드가 되돌려져 단계가 다시 시작해도 이어서 셈)가 `STREAK_MAX` 이상이면 의견 `{ decision: 'ask', reason: '같은 자리에서 3번 결정해 사람에게 넘김' }`을 쓰고 끝
    2. 일시정지에 `judging: true`를 쓴다(visit이 그대로일 때만)
    3. `consult`: guard = 실행이 끝나지 않음(`r.finishedAt === undefined`) — visit이 바뀌어도 호출을 `stale`로 버리지 않고 끝까지 받아 의견으로 남긴다. registry = 엔진의 `sideCalls: Map<runId, { controllers; inflight }>`. 곁 시도의 `lane`은 작업 일시정지(`step.tasks[id].pause`)를 판단할 때 그 `taskId`, 단계 일시정지면 없음(대상 작업이 있으면 시도의 `taskId`에 적음). `run.conductor.threadRef`는 답이 오면 갱신
    4. 답(실패면 `{ decision: 'ask', reason: <실패 이유> }`)을 받으면 `acquire`를 시도한다. 얻지 못하면 500ms 뒤 한 번 더 시도한다(같은 실행의 다른 작업을 처리하는 짧은 요청일 수 있음). 그래도 얻지 못하면(사람이 처리 중) visit이 그대로일 때만 `judging`을 지우고 `opinion`을 쓰고 기록 `applied: 'opinion'`. 얻으면 `try … finally release()` 안에서 실행을 다시 읽어, 그 일시정지가 없거나 visit이 바뀌었으면 일시정지를 건드리지 않고 기록 `applied: 'opinion'`. 그대로면 `judging`을 지우고 `opinion`을 쓴 뒤, `autoProceed`이고 `decision !== 'ask'`면 적용
  - 적용(사람이 누르는 것과 같은 경로, 같은 visit): `retry` → `resolveNow(retry)` / `resolveTask(retry, { taskId, visit })`, `tier_up:<등급>` → 적용 직전에 `taskTiers[taskId] = { tier: <등급>, by: 'conductor' }`를 쓰고 `retry`(적용이 거부되거나 다시 멈추면 이전 값으로 되돌림), `proceed`·`extra_rework`·`rework_task` → `decideNow` / `decideTask`. 결정 기록에 `by: 'conductor'`. 적용 직후(같은 `acquire` 안에서) 결정마다 정한 상태인지 본다 — `retry`·`tier_up`·순서대로 작업의 `proceed`·`extra_rework`(단계 일시정지에 `taskId`)·`loop_more`·`loop_next_model` → 단계 `running`; 리뷰 노드(작업 없음) `proceed` → 그 단계 `done`; 리뷰 노드 `extra_rework` → `run.current === node.review.reworkTo`이고 그 리뷰 단계·되돌린 단계에 일시정지 없음; 동시에 작업의 결정 → 그 작업 `queued`·`merge_wait`. 거부(`FlowError`)되었거나 그 상태가 아니면(예: `blockResume`이 권한 실패로 바꿈) 기록 `applied: 'failed'`와 이유(오류 문구 또는 새 일시정지 종류), 아니면 `applied: 'auto'`
  - 살아 있는 곁 호출: `liveSideIds(runId): Set<string>` = 살아 있는 문맥 registry와 `sideCalls`에 든 `side` 시도 id. `retryBlock`과 `taskRetryBlock(step, taskId, liveSide?: ReadonlySet<string>)`은 이 id를 세지 않고(사람의 다시 시도가 판단 중인 지휘자 호출에 막히지 않게), `inspect()`도 이 id를 건너뛴다(살아 있는 호출을 끝내지 않게). `release`·`releaseFinished`의 열린 시도 검사와 `abandoned` 처리도 이 id를 뺀다 — 살아 있는 곁 호출만 열려 있으면 `bad('종료 미확인 AI 호출이 없어 해제할 것이 없음')`(판단 중인 지휘자 호출을 버리고 실행을 끝내지 않게). 재시작 뒤 남은 곁 시도는 지금처럼 센다
  - `cancel`·`abortRun`·`stop`은 `sideCalls`의 호출도 끊고, `stop`은 기다린다. 줄에서 기다리던 판단은 차례가 와도 guard가 거짓이라 부르지 않는다
  - `recover()`: `markInterrupted` 뒤, 끝나지 않은 모든 실행(복구 정지·열린 시도가 없어도)에서 `s.pause.judging`과 `s.tasks[*].pause.judging`을 지우고 `opinion { decision: 'ask', reason: '허브 재시작으로 지휘자 판단이 끊김' }`을 쓴다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-engine.test.ts`: `'after a failure the conductor retries once and the step goes on'` — 구현이 한 번 실패, 지휘자 `retry` → 다음 구현 성공, 기록 `failure`·`retry`·`auto`, 결정 기록 없음(resolve), 단계 끝
  - `'tier_up moves the task to the chosen higher tier and retries'` — 등급 하·중·상, T1이 하에서 실패, 답 `tier_up:상` → `taskTiers.T1` `{ tier:'상', by:'conductor' }`, 다음 구현 `req.model`이 상 목록
  - `'tier_up is not offered at the top tier or for a failure during review and such an answer is treated as unreadable'`
  - `'onFail retry runs before the conductor is asked'` — `onFail: retry 1`이면 첫 실패에 지휘자 호출 없음
  - `'a permission failure and an unconfirmed call never go to the conductor'`
  - `'three decisions at the same spot hand the fourth to the person'`
  - `'a conductor cannot extend a final review forever'` — 최종 리뷰 `maxRework: 0`, 지휘자가 늘 `extra_rework` → 세 번 적용(기록 `auto` 3줄) 뒤 넷째 `review_exhausted`는 지휘자 호출 없이 의견 `ask`로 멈춘다
  - `'final review exhaustion: the conductor proceeds and the log says auto'` — 리뷰 노드 `review_exhausted` → 지휘자 `proceed` → 단계 `done`, 다음 단계로 감, 기록 `applied: 'auto'`(`extra_rework`도 `run.current`가 `reworkTo`이면 `auto`)
  - `'release ignores a running conductor call'` — 작업 실패를 지휘자가 판단 중(`deferred`)이고 다른 열린 호출이 없음 → `release`가 `종료 미확인 AI 호출이 없어 해제할 것이 없음`으로 거부, 곁 시도는 `running` 그대로
  - `'a person deciding first wins over a conductor still judging'` — 지휘자 호출을 `deferred`로 붙잡고 사람이 `retry`(단계, 그리고 동시에 작업 각각) → 사람의 `retry`가 열린 곁 호출 때문에 거부되지 않음, 늦은 지휘자 답 뒤 구현 호출이 한 번만 더 생기고 기록 `applied: 'opinion'`, 새 일시정지는 그대로
  - `'an applied decision refused by a policy check is logged as failed'` — 판단 중에 정책에서 조합을 빼고 답 `retry` → 단계는 권한 실패, 기록 `applied: 'failed'`
  - `'cancel during a conductor call aborts it and drops a queued one'` — 지휘자 호출의 `signal.aborted`, 줄에서 기다리던 판단은 호출되지 않음
  - `'with autoProceed off the opinion is shown and nothing is applied'`
  - `'a judging mark left by a restart becomes an ask opinion'` — 열린 시도가 없는 실행(지휘자 시도가 기록되기 전에 죽음)에서도
  - `flow-parallel.test.ts`: `'the conductor sends a conflicting task back for rework'` — 합치기 충돌 → 지휘자 `rework_task` → `keepTaskBranch` 호출, 결정 기록 `by: 'conductor'`
  - `'review exhaustion of a task: the conductor proceeds'`
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-engine.test.ts test/flow-parallel.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로. 물음 글: `# 물음: 다음 수` + 일시정지 종류와 내용(실패 문구·남은 지적·충돌 파일) + 고를 수 있는 값마다 한 줄 설명(`retry`: 같은 담당으로 다시 시도, `tier_up:<등급>`: 그 등급 담당으로 다시(내놓은 등급마다 한 줄), `proceed`: 남은 지적을 두고 진행, `extra_rework`: 한 번 더 고침, `rework_task`: 이미 합쳐진 작업 위에서 AI가 다시 함, `ask`: 사람에게 넘김)
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): the conductor picks the next move after failures, exhausted reviews and merge conflicts"`

### Task 12: 미리 정한 도움(A)과 묻기 표(엔진)

의존: Task 7, Task 9

**Files:**
- Modify: `src/flow/steps.ts`, `src/flow/parallel.ts` (도움 A)
- Modify: `src/flow/engine.ts` (표, `ask`, `reworkInPlace`)
- Modify: `test/helpers/flow-engine-fixture.ts` (`roleOf`의 `helper`)
- Test: `test/flow-engine.test.ts`, `test/flow-parallel.test.ts`

**Interfaces:**
- Consumes: Task 3의 `matches`·`taskFacts`, Task 6의 곁 호출·`withAsk`·`timeoutMs`·`signal`, Task 9의 `consult`
- Produces:
  - `BRIEF_HEAD.helper` 정확한 문구: `'도움 요청이다. 다른 AI가 작업 중에 의견을 묻는다. 파일을 만들거나 고치지 않고 답만 한다.'`
  - 도움 A: 작업의 첫 구현 호출 전(브리프 보강 뒤), `s.helperNotes[task.id] === undefined`이면 맞는 규칙마다 차례로 곁 호출(비쓰기, `role: 'helper'`, `limitKind: 'review'`, `taskId`, `lane`, cwd = 작업 폴더). 결과가 `STALE`이면 작업도 `STALE`, `pause`(한도·권한)와 실패는 아래 실패 메모로 두고 진행. 글: `BRIEF_HEAD.helper` + `# 할 일\n<rule.task>` + 계획 작업 목록 + 이 작업 절. 답을 `## <roleLabel> — <rule.task>\n<답>`으로, 실패는 `## <roleLabel> — <rule.task>\n(도움 호출 실패: <이유>)`로 `helperNotes[task.id]`에 모은다(맞는 규칙이 없으면 `[]`). 구현 글에 `# 도움 모델의 답` 절
  - 묻기 표: `FlowEngineDeps.askCommand?: string[]`(기본 `['claude-alarm']`. 허브는 Task 13에서 같은 설치본의 `cli.js`를 넘긴다). 구현·수정 호출과 loop 바퀴(`withAsk: true`)이고 노드에 `askable`이 있거나 흐름에 지휘자가 있으면, `startCall`이 시도 id를 만든 뒤 24바이트 무작위 hex 표를 메모리 `tickets: Map<string, { runId; nodeId; lane?: string; taskId?: string; attemptId; askKey: string; cwd: string; controllers: Set<AbortController> }>`에 넣고 글 끝에 아래 절을 붙인다. 시도가 끝나면(`finally`) 표를 지우고 그 표로 진행 중인 묻기를 모두 끊은 뒤, 끊은 묻기의 곁 시도가 종료 기록을 쓸 때까지 최대 `ASK_DRAIN_MS = 5000`을 기다리고 부모 결과를 돌려준다(부모 실패를 처리하는 parallel `finish`의 `taskRetryBlock`·`applyOutcome`의 `retryBlock`이 끊긴 묻기를 열린 호출로 세어 `onFail: retry`·지휘자 판단을 막지 않게). `askKey`는 작업 id, loop면 `loop-<바퀴>`, 작업 없는 전체 수정은 `fix`
  - `reworkInPlace`는 대상이 아닌 구현 단계에서 `helperNotes`·`asks`도 지운다
  - 붙이는 절(정확한 문구, `<명령>`은 `askCommand`의 항목마다 큰따옴표로 감싼 것. PowerShell은 따옴표로 시작하는 줄을 식으로 읽으므로 `& `를 앞에 붙인 줄을 따로 둔다. `- <name>` 줄은 `askable`마다, `- conductor` 줄은 흐름에 지휘자가 있을 때만):

```text
# 다른 모델에게 묻기
작업 중 다른 모델의 의견이 필요하면 질문을 UTF-8 파일로 써서 아래 명령으로 묻는다. 답은 명령 출력으로 온다. 몇 분 걸릴 수 있으니 명령 실행 시간 제한을 600000ms로 둔다.
PowerShell: & <명령> flow ask --ticket <표> --helper <이름> --brief <질문 파일>
bash·cmd: <명령> flow ask --ticket <표> --helper <이름> --brief <질문 파일>
쓸 수 있는 이름:
- <name>: <about> (<roleLabel(roles[0])>)
- conductor: 이 실행의 지휘자
이 작업에서 최대 <askLimit>번 물을 수 있다.
```

  - `FlowEngine.ask(input: { ticket: string; helper: string; brief: string }, signal: AbortSignal): Promise<{ ok: true; answer: string } | { ok: false; error: string }>` — 거부 문구(정확히): 표 없음 `이 표가 없거나 끝난 호출의 것임`, 지휘자 없는 흐름의 `conductor` `이 흐름에는 지휘자가 없음`, 목록 밖 `허락 목록에 없는 이름: <이름> (쓸 수 있는 이름: <이름들>)`, 상한 `이 작업에서 물을 수 있는 <n>번을 다 씀`, 빈 질문 `질문이 비어 있음`, 모든 모델 한도 `모든 모델이 한도에 막힘: <이유>`, 권한 문제(허용 조합에서 빠짐 등, 호출을 띄우지 않음) `권한 문제로 부를 수 없음: <이유>`, 도움 호출 실패(한도 아님) `도움 호출 실패: <이유>`, 지휘자 답 실패(`consult`의 `{ ok: false }`, 한도·권한·줄에서 버려짐 밖) `지휘자 답을 받지 못함: <이유>`, 부모 시도가 끝나 끊김 `묻던 호출이 끝나 끊김`, 시간 초과 `도움 호출 시간 초과`. 같은 자리 상한(`STREAK_MAX`)은 보지 않는다(`askLimit`가 막음). 지휘자 답 기록은 `kind: 'ask'`, `decision: '답함'`, `applied: 'auto'`(실패면 `'failed'`와 이유). 도움·지휘자 공통 순서(R12):
    1. 표·이름·빈 질문 검사
    2. 한 번의 동기 쓰기 안에서 표의 시도가 아직 그 단계의 열린 시도인지 보고 `s.asks[askKey]`를 상한과 비교해 올린다(작업 단위 합계, 동시에 온 두 묻기가 마지막 한 번을 둘 다 쓰지 못하게)
    3. 끊김 = 요청 `signal`, 부모 시도 끝(표의 `controllers`), `HELPER_TIMEOUT_MS = 9 * 60_000`(글이 안내하는 AI 쪽 명령 시간 제한 600000ms보다 먼저 끝나 답·거부 문구가 명령 출력으로 돌아가게. 시험은 `FlowEngineDeps.helperTimeoutMs?`로 줄임) 중 먼저 오는 것. 부모 호출은 그대로 둔다
    4. `conductor` → `consult('ask', …, { parent: 표의 시도, timeoutMs, signal })`(스키마 없음, 답 글 그대로, 기록 `decision: '답함'`, cwd는 표의 것이 아니라 실행 worktree — Task 9). 줄에서 기다리다 차례가 오면 표가 아직 있는지 guard로 다시 보고, 없으면 부르지 않고 `이 표가 없거나 끝난 호출의 것임`. 그 밖 → 곁 호출(`role: 'helper'`, `limitKind: 'review'`, `parent`: 표의 시도, `lane`, `taskId`, 비쓰기, cwd 표의 것, `timeoutMs`, `signal`)
    5. 호출을 띄우지 못한 거부(모든 모델 한도, 권한 문제, 지휘자 줄에서 버려짐 — `consult`의 `called: false`)는 올린 횟수를 되돌린다. 띄운 뒤의 실패(호출 실패·시간 초과·부모 끝·요청 끊김)는 되돌리지 않는다
    곁 시도는 부모 문맥의 registry에 넣어 `kill`·`inspect`·`stop`이 함께 다룬다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-engine.test.ts`: `'a matching helper rule asks its model before the implementation'` — `표시: 화면` 작업만 도움 호출, 구현 글에 `# 도움 모델의 답`과 답
  - `'a failed helper does not stop the task'`
  - `'an implementation brief carries a ticket and the helper names'` — 구현 글에 위 절, 승인·리뷰 글에는 없음. `askable`만 있고 지휘자가 없는 흐름이면 `- conductor` 줄 없음, 지휘자만 있으면 `- conductor` 줄만
  - `'ask runs the named helper as a child call of the asking attempt'` — 구현 호출 중(`deferred`) 글에서 표를 읽어 `engine.ask` → 답, 시도 `role: 'helper'`, `parent` = 구현 시도 id, 구현 시도는 여전히 `currentAttemptIds`에
  - `'ask refuses unknown tickets, unknown names, the conductor without one and calls over the limit'` — 위 문구 각각, 거부 뒤 구현 호출은 계속 진행해 끝난다
  - `'a ticket dies with its attempt'` — 구현 호출이 끝난 뒤 같은 표 → `이 표가 없거나 끝난 호출의 것임`
  - `'ask conductor answers from the conductor thread and is logged'` — 지휘자 곁 시도의 `parent`가 구현 시도
  - `'two asks at the last allowed slot: one runs, one is refused'` — `askLimit: 1`, 같은 표로 두 `ask`를 동시에 → 하나만 호출, 다른 하나 `이 작업에서 물을 수 있는 1번을 다 씀`
  - `'a queued conductor ask is dropped when its parent ends'` — 앞 지휘자 판단을 붙잡아 둔 채 `ask conductor`, 그 사이 구현 호출이 끝남 → 지휘자 호출 없이 `이 표가 없거나 끝난 호출의 것임`
  - `'an ask past its deadline fails and the parent goes on'` — 짧은 시간 제한 주입, 도움 호출이 안 끝남 → `도움 호출 시간 초과`, 구현 호출은 끝까지 감
  - `'all models limited refuses the ask and gives the count back'` — 거부 뒤 `s.asks[askKey]` 그대로
  - `'a helper failure keeps the count and a permission refusal gives it back'` — 도움 호출이 실패 → `도움 호출 실패:`, `s.asks[askKey]` 올라감; 그 조합을 정책에서 뺀 뒤 묻기 → `권한 문제로 부를 수 없음:`, 횟수 그대로
  - `flow-parallel.test.ts`: `'a cut ask does not keep the failed parent from retrying'` — 동시에 작업의 구현 중 도움 묻기가 진행 중(`deferred`)일 때 구현이 실패 → 묻기는 `묻던 호출이 끝나 끊김`, `onFail: retry 1`이 막히지 않고 구현을 다시 부름
  - `'cancel during a helper A call leaves no note'` — 도움 A 호출 중 취소 → `helperNotes`에 그 작업 키 없음(실패 메모로 남기지 않음)
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-engine.test.ts test/flow-parallel.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로. fixture `roleOf`에 `helper`
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): preset helper calls and per-attempt ask tickets"`

### Task 13: `flow ask` — 허브 경로와 명령줄

의존: Task 12

**Files:**
- Modify: `src/hub/flows.ts`
- Modify: `src/flow-cli.ts`
- Test: `test/hub-flow.test.ts`, `test/flow-cli.test.ts`

**Interfaces:**
- Consumes: Task 12의 `FlowEngine.ask`·`FlowEngineDeps.askCommand`
- Produces:
  - `resolveCliScript(baseDir: string): string | undefined`(`src/hub/flows.ts` export) — `[path.join(baseDir, '..', 'cli.js'), path.join(baseDir, 'cli.js')]` 중 있는 첫 파일(`resolveAdapterScript`와 같은 방식: 허브 묶음 `dist/hub/server.js`와 CLI 묶음 `dist/cli.js` 둘 다에서 `dist/cli.js`). `FlowManager`는 이 모듈 폴더(`fileURLToPath(import.meta.url)`의 폴더)로 찾아 `askCommand: script ? [process.execPath, script] : ['claude-alarm']`를 엔진에 넘긴다(데몬 허브는 `dist/hub/server.js`로 떠 `process.argv[1]`이 CLI가 아님). `FlowManagerOptions.askCommand?`가 있으면 그것
  - `POST /api/flows/ask` 본문 `{ ticket, helper, brief }`(그 밖 필드 거부, 셋 다 문자열). `requireWritable`·`readFlowBody`·문자열 검사를 헤더를 보내기 전에 마친다(실패는 지금처럼 JSON 오류 응답). 그 뒤 `200`, `Content-Type: application/x-ndjson`을 보내고, 답이 올 때까지 20초마다 빈 줄(`\n`)을 쓰며(fetch의 본문 시간 제한 300초를 넘기지 않게), 끝에 한 줄 `{"answer":"…"}` 또는 `{"error":"…"}`를 쓰고 닫는다. 끊김은 `res.on('close', () => { if (!res.writableEnded) ac.abort(); })`(`req`의 `close`는 본문을 다 읽으면 오므로 쓰지 않음). 스트리밍 부분은 `try/catch/finally`: `finally`에서 간격을 지우고, 예외는 응답이 아직 쓸 수 있으면 `{"error":"Internal server error"}` 줄로 끝낸다(헤더를 보낸 뒤라 `sendFlowError`로 보내지 않음)
  - `FLOW_USAGE`에 줄 더함: `  claude-alarm flow ask --ticket <ticket> --helper <name> --brief <file|->`
  - `runFlowCli`의 `ask`: 세 옵션 모두 필요, `--brief -`는 stdin, 파일은 그 경로 그대로 UTF-8로 읽는다(작업 폴더 기준, 읽지 못하면 stderr에 `질문 파일을 읽지 못함: <이유>`와 1). stdin·파일 모두 맨 앞 BOM(U+FEFF)을 뗀다(Windows PowerShell 5.1이 UTF-8 파일에 BOM을 붙임). 응답 본문의 마지막 비지 않은 줄을 JSON으로 읽어 `answer`면 출력하고 0, `error`면 stderr에 그 문구와 1, 허브 연결 실패는 `허브가 꺼져 있다`와 1, 형식이 다르면 `허브 응답 <status>의 본문 형식이 올바르지 않음`과 1

- [ ] **Step 1: 실패하는 테스트 작성**
  - `hub-flow.test.ts`: `'ask streams keepalive lines and ends with the answer'` — 가짜 엔진 `ask`가 25초 걸리게(가짜 시계 또는 짧은 간격 주입) → 빈 줄 하나 이상 뒤 `{"answer":…}`. `'ask reports a refusal as an error line'`, `'ask rejects unknown fields'`(헤더 전 400 JSON), `'a client that disconnects during the wait aborts the ask'`(실제 http 요청을 기다리는 중에 끊음 → 가짜 `ask`의 `signal.aborted`), `'a normal ask is not aborted when its body has been read'`, `'an engine error after the headers ends with an error line'`, `'resolveCliScript finds cli.js beside the hub bundle and the cli bundle'`(임시 폴더 `x/cli.js`: `x/hub`·`x` 모두 찾음, 없으면 `undefined`)
  - `flow-cli.test.ts`: `'flow ask prints the answer and exits 0'`, `'flow ask exits 1 with the hub reason'`, `'flow ask reads the brief from stdin'`, `'flow ask needs all three options'`, `'flow ask exits 1 when the brief file cannot be read'`, `'flow ask strips a BOM from a UTF-8 brief file'`(BOM 붙은 한글 질문 → 허브가 받은 `brief`가 BOM 없는 그 한글)
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/hub-flow.test.ts test/flow-cli.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로. 빈 줄 간격은 `FlowManagerOptions.askKeepaliveMs`(기본 20000)로 시험에서 줄인다
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): flow ask command and hub route for helper questions"`

### Task 14: 반복(loop) 방식

의존: Task 5, Task 11, Task 12

**Files:**
- Create: `src/flow/loop.ts`
- Modify: `src/flow/steps.ts` (`implementStep`이 loop를 부름, `BRIEF_HEAD.loop`·`judge`)
- Modify: `src/flow/engine.ts` (`runDir`, loop 결정, `afterPause`의 `loop_max`, `reworkInPlace`)
- Modify: `src/hub/flows.ts` (`runDir`, 결정 이름)
- Modify: `test/helpers/flow-engine-fixture.ts` (`runDir` 임시 폴더, `roleOf`의 `loop`·`judge`)
- Test: `test/flow-loop.test.ts` (새), `test/hub-flow.test.ts`

**Interfaces:**
- Consumes: Task 5의 `runAllowedCommand`·`policy.command`, Task 6의 호출(`readDirs`·`roleIndex`), Task 11의 `afterPause`, Task 12의 `withAsk`
- Produces:
  - `FlowEngineDeps.runDir: string` — 실행 옆 파일 폴더. `FlowManager`는 `path.join(dir, 'loop')`, fixture는 임시 폴더. `StepContext.runFile(name: string): string` = `path.join(runDir, `${runId}-${name}`)`(폴더는 처음 쓸 때 만든다)
  - `BRIEF_HEAD.loop`: `'반복 구현 단계다. 지금 폴더(이 실행의 worktree)에서 아래 성공 목표를 향해 한 바퀴 작업한다. 커밋은 하지 않는다(허브가 바퀴마다 커밋한다).'`, `BRIEF_HEAD.judge`: `'판정 단계다. 아래 성공 목표가 지금 worktree에서 이뤄졌는지 본다. 파일을 만들거나 고치지 않는다.'`
  - `JUDGE_SCHEMA = { achieved: boolean, remaining: string[] }`(엄격 규칙)
  - `goalSection(markdown: string): string | null` — `성공 목표` 제목(아무 수준)부터 같거나 높은 수준의 다음 제목 전까지. 코드 울타리 안의 줄은 제목으로 보지 않는다. 없거나 절 본문이 `isBlank`면 `null`
  - `loopStep(ctx: StepContext, context: string): Promise<StepOutcome | null>` — `implementStep`이 남은 커밋 처리·원본 스냅숏 뒤, 작업 반복 대신 부른다. `null`이면 이어서 요약 산출물·원본 비교(지금 코드)
    - 상태 `s.loop ??= { roleIndex: 0, budget: maxRounds, remaining: [], rounds: [] }`. 새로 들어왔고(`ctx.fresh`) 반려 의견이 있고 바퀴 기록이 있으면 `budget = rounds.length + 1`, `remaining = 반려 의견들`, `delete done`(R9: 직전 바퀴가 달성이어도 한 바퀴 더)
    - 목표: `{ text }`면 그 글, 아니면 `latestActiveBefore(run, nodeId)`의 `goalSection` → 없으면 산출물 전체. 산출물이 없거나 목표가 `isBlank`면 바퀴를 시작하지 않고 `fail('반복의 성공 목표가 없음')`
    - 순서: (1) `s.loop.done`이면 끝(`null`). (2) 마지막 바퀴가 끝나지 않았으면(`outcome === undefined`) 바퀴 수를 보지 않고 그 단계부터 잇는다(구현 시도 `role: 'implement'`·`round: n`이 completed면 구현 끝, `check`가 있으면 확인 끝, `judge`가 있으면 판정 끝). `implementStep`이 그 구현 시도의 남은 커밋을 처리했으면 `commit`을 그 시도의 `checkpoint.commits.at(-1)`로 채운다. (3) `rounds.length >= budget`이면 `{ type: 'pause', pause: { kind: 'loop_max', rounds: rounds.length, remaining } }`. (4) 새 바퀴
    - 바퀴 n: 구현(`roles: nodeRoles(node).slice(roleIndex)`, 쓰기, 새 대화, `withAsk`, `round: n`, `readDirs: [runDir]`(R13 읽기 허용 폴더, Gemini 쓰기 호출은 읽기 폴더를 못 받으므로 글에도 넣음), 메시지 `flow: loop round <n>`, 글 = `BRIEF_HEAD.loop` + `# 성공 목표` + `# 진행 기록`(파일 내용, 없으면 `(첫 바퀴)`) + `# 남은 것`(있으면) + `context`, 바퀴에 `roleIndex = s.loop.roleIndex + c.index`(실제로 돈 위치)) → 커밋(바뀐 것이 없으면 `commit` 없음) → 확인 명령: 띄우기 직전에 `policy.command(id)`를 다시 읽어 없거나 `cwd !== 'worktree'`이거나 `needsApprove`면 `{ type: 'pause', pause: { kind: 'failure', permission: true, error: <Task 6 문구> } }`, 아니면 `runAllowedCommand`(cwd 실행 worktree, vars `{ runId, branch, baseCommit }`, 문맥 죽으면 끊김) → 판정(`role: 'judge'`, `limitKind: 'review'`, 비쓰기, `readDirs`에 `runDir`, 글 = `BRIEF_HEAD.judge` + 목표 + 확인 결과 + 기준 커밋부터의 변경 요약; 답이 `JUDGE_SCHEMA` 모양이 아니면 그 시도를 `failAttempt(… '판정 응답이 {achieved, remaining} 형식이 아님')`) → `outcome = (check?.ok ?? true) && (judge?.achieved ?? true) ? 'achieved' : 'not_yet'`(달성이면 `s.loop.done = true`), `remaining = [...(judge?.remaining ?? []), ...(check && !check.ok ? [`확인 명령 실패(코드 ${code}): ${tail 끝 500자}`] : [])]`(판정 AI가 있어도 확인 명령 실패 끝부분을 다음 바퀴 `# 남은 것`에 넣는다)
    - 바퀴마다 진행 기록 파일(`ctx.runFile(`${nodeId}-loop.md`)`)에 덧붙임: `## 바퀴 <n>\n- 커밋: <12자>|없음\n- 확인 명령: 통과|실패(코드 <c>)|시간 초과\n- 판정: 달성|남음\n- 남은 것: <줄들>`. `outcome`을 쓴 뒤 덧붙이고 그 바퀴에 `logged: true`를 쓴다. 재개 때 `outcome`이 있고 `logged`가 없으면 파일에 `## 바퀴 <n>` 줄이 없을 때만 덧붙인다(재시작으로 두 번 쓰거나 빠뜨리지 않게)
  - `reworkInPlace`: 대상이 이 loop 노드가 아니면(앞 단계가 다시 돎) `s.loop`를 지운다. 대상이 이 노드면 그대로(위 한 바퀴 더)
  - 결정(`DecisionInput.action`에 `'loop_more' | 'loop_next_model'`, `loop_max` 일시정지에서만): 다음 위치 = 마지막 바퀴의 `roleIndex` + 1(없으면 `s.loop.roleIndex` + 1). `loop_more` → `budget += maxRounds`, `loop_next_model` → 다음 위치가 목록 밖이면 `bad('다음 모델이 없음')`, 아니면 `roleIndex = 다음 위치`·`budget += maxRounds`. 둘 다 `blockResume` 뒤 단계 `running`으로 다시. `abort`는 지금 `resolve abort`
  - `afterPause`에 이 작업이 `loop_max` 분기와 적용(`loop_more`·`loop_next_model` → `decideNow`)을 더한다. `loop_next_model`은 위 다음 위치가 목록 안일 때만 내놓는다
  - 구현 요약(`implementationSummary`)은 loop면 바퀴마다 `- 바퀴 <n>: <커밋 12자> · 확인 <통과|실패> · 판정 <달성|남음>`
  - `src/hub/flows.ts` `DECISION_ACTIONS`에 둘을 더한다

- [ ] **Step 1: 실패하는 테스트 작성** (`test/flow-loop.test.ts`, 정의는 `linearDef`로 chat → implement(loop) → report, 확인 명령은 `process.execPath -e`로 worktree의 파일을 보는 허용 명령)
  - `'a loop runs rounds until the command and the judge both pass'` — 1바퀴 판정 `{achieved:false, remaining:['b']}`, 2바퀴 달성 → 구현 호출 2번, 둘째 글의 `# 남은 것`에 `b`, 진행 기록 파일에 `## 바퀴 1`·`## 바퀴 2`, 둘 다 `req.threadRef` 없고 `req.readDirs`에 `runDir`
  - `'a direct-text loop runs without a plan'`, `'a loop whose artifact goal has no artifact fails before any round'`(구현 호출 없음, `반복의 성공 목표가 없음`)
  - `'a check command removed from the config stops the round on permissions'` — 구현 호출 중에 정책에서 그 명령을 뺌 → 명령을 띄우지 않고 권한 실패
  - `'an unreadable judge answer fails the round'`
  - `'the goal comes from the 성공 목표 section of the earlier artifact'`
  - `'a failing check feeds its output tail into the next round'` — 판정 AI가 `{ achieved: true, remaining: [] }`를 내도 다음 바퀴 `# 남은 것`에 확인 명령 실패 줄
  - `'loop_max pauses after maxRounds and loop_more gives more rounds'`, `'loop_next_model moves to the next model and refuses past the end'`, `'loop_next_model counts from the model that actually ran'` — 첫 모델이 막혀 둘째가 돈 바퀴 뒤 `loop_max` → `loop_next_model`은 셋째로, 둘째가 마지막이면 거부하고 지휘자에게도 내놓지 않음
  - `'the conductor picks loop_next_model at loop_max'`
  - `'a rework into the loop node runs one more round with the findings as remaining'` — 직전 바퀴가 `achieved`인 loop를 뒤의 리뷰가 반려 → 한 바퀴 더, 그 글의 `# 남은 것`에 반려 의견
  - `'a changed upstream goal starts the loop over'` — 사람 확인이 loop 앞 단계로 되돌림 → 바퀴 기록이 비고 1바퀴부터
  - `'a restart in the middle of a round resumes at its stage'` — 구현만 끝난 바퀴를 시드 → `recover`·`retry` → 구현 다시 없이 확인·판정
  - `'recovering the last allowed round finishes it instead of pausing at loop_max'` — `rounds.length === budget`, 마지막 바퀴는 구현 커밋까지만 → 확인·판정을 마침
  - `'a restart between a round outcome and its progress entry writes the entry once'` — `outcome`은 있고 `logged` 없음을 시드(파일에 그 바퀴가 있는 경우·없는 경우) → 파일의 `## 바퀴 <n>`이 하나
  - `'a loop round brief carries an ask ticket'`, `'a first round that changes nothing records no commit'`(`- 커밋: 없음`)
  - `hub-flow.test.ts`: `'loop decisions pass through flow_decision'`
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-loop.test.ts test/hub-flow.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces대로. fixture `roleOf`에 `loop`·`judge`
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): loop implementation with check commands, a judge and a progress file"`

### Task 15: 화면 1 — 모델 목록 칸, 지휘자 설정, 노드 담당

의존: Task 1, Task 4

**Files:**
- Modify: `src/dashboard/flow.html`
- Modify: `src/hub/flows.ts` (`/api/flows/meta` 응답에 `geminiWrite`)
- Test: `test/dashboard-flow.test.ts`, `test/hub-flow.test.ts`
- 고칠 기존 시험(`ai` → `roles` 모양만, 이유는 보고서에): `dashboard-flow.test.ts`의 `newNode` 시험(422~436행: `.ai` → `.roles[0].ai`, 승인·보고는 `roles` 없음), 프리셋 복사 `startEdit` 시험(828~849행: `edit.nodes`를 `toEditShape(preset).nodes`와 비교), `formFieldsFor` 시험(936~941·1146·1150행: `'ai','model','effort'` → `'roles'`, 941행 `fields('review')`도)

**Interfaces:**
- Consumes: Task 4의 저장 모양(`roles`, `conductor`, 정의 응답의 `allowFullAccess`), Task 1의 `AGENT_CAPS.gemini.fullWrite`, 메타의 `combos`
- Produces (화면 도우미는 모두 `// --- flow helpers ---` 안, 목업 번호):
  - 허브: `/api/flows/meta` 응답에 `geminiWrite: (options.caps ?? AGENT_CAPS).gemini.fullWrite`(`FlowManager`가 caps를 보관). 정의 응답(`/api/flows/definitions`)은 `hub-flow.test.ts:613`이 전체 비교하므로 넣지 않는다
  - `rolesOfNode(node)` — `roles`가 있으면 그것, 없으면 `ai`·`model`·`effort`로 한 항목, 없으면 `[]`. `nodeAiOf(node)` = `(rolesOfNode(node)[0] || {}).ai`
  - `shortModel(model)` — `-`로 나눈 조각에서 `gemini`·`gpt`·`claude`, 숫자·버전(`/^[0-9.]+$/`), effort 낱말(`minimal|low|medium|high|xhigh|max`)을 빼고 남은 마지막 조각을 첫 글자 대문자로. 남은 것이 없으면 모델 그대로. 예: `gemini-4-neon-high` → `Neon`, `gpt-6.2-sol` → `Sol`, `claude-opus-5-5` → `Opus`
  - `roleText(a)` — `shortModel(a.model) + ' ' + effort`(Gemini 모델 이름에 effort가 든 경우 그 effort, effort가 없으면 모델 이름만), 모델이 없으면 `AI_NAMES[a.ai]`. 예 `Neon high`, `Sol high`
  - `roleListText(list)` — `roleText`들을 ` → `로 이음
  - `addRole(list, combo)`, `removeRole(list, index)`, `moveRole(list, from, to)` — 새 배열. 같은 항목 중복 추가는 무시, 6번째 추가는 무시(최대 5)
  - `comboChoices(combos, opts: { writes: boolean; allowFullAccess: boolean; geminiWrite: boolean })` → `[{ ai, model, effort, text, disabled, why }]` — 쓰기 목록에서 전체 권한이 꺼져 있으면 모든 항목, 켜져 있어도 Gemini는 `opts.geminiWrite`(부르는 쪽은 `state.meta.geminiWrite`)가 거짓이면 `disabled`. `why` 문구: `구현 전체 권한이 꺼져 있음` / `Gemini 구현 쓰기를 실측으로 확인하지 못함`. 모든 칩 칸이 이것으로 고른다
  - `roleChipsHtml(list, field, opts)` — 칩(테두리 class `c`/`x`/`g` = claude/codex/gemini), 칩 사이 `→`, 칩마다 ✕, 끝에 `+ 모델`(목업 ②⑤). 칩은 `draggable`, 끌어 놓으면 `moveRole`
  - `applyRoles(node, path, list)` — 경로는 Task 2 `roleLists`의 `path`와 같은 이름(`roles`, `implement.tiers.roles.<등급>`, `implement.fixAll`, `implement.taskReview.reviewers[<i>]`, `implement.taskReview.recheck`, `implement.taskReview.fixRounds[<i>]`(그 범위의 `by`에 목록을 씀), `implement.helpers[<i>].roles`, `implement.askable[<i>].roles`, `implement.loop.judge`). 선택 목록(`fixAll`·`recheck`·`judge`)은 비면 키를 지운다. `roles`·`fixRounds[<i>]`는 빈 배열로 남겨 저장 검사가 알리게 한다
  - `formFieldsFor(kind, node)`: AI 노드는 `'ai','model','effort'` 대신 `'roles'`. `applyFormValue`의 `ai`·`model`·`effort`·`reviewEach*` 경우는 지우지 않는다(기존 시험 968~1107행이 그대로 단언)
  - `newNode`: AI 노드는 `roles: [{ ai: <지금 고르는 첫 ai> }]`(`ai` 키 없음)
  - `toEditShape(def)` — 편집을 열 때 노드마다 옛 모양을 `roles`로, `reviewEach`를 `taskReview`로 바꾼 사본. `startEdit`은 이것으로 노드를 만들고 `source.conductor`도 복사한다. 바뀐 것 없음 판정(`editSnapshot`·`isDirty`)은 이 사본 기준이고 `conductor`도 포함한다 — 옛 정의를 열어도 "저장 안 함"으로 보이지 않는다
  - 옛 모양을 읽던 곳은 모두 `rolesOfNode`·`nodeAiOf`로 읽는다(실행 화면은 `run.definition`을 그대로 그리므로 옛 실행·새 실행 모두): `comboText`, `chatComposer`, `renderChat`(AI 이름), `renderLimits`(그 ai가 노드 목록에 있으면 그 노드 종류). `settingsHtml`의 줄 만들기는 도우미 `settingsRows(def, n)`로 옮겨 시험한다: `담당`(`roleListText`), 작업 리뷰(`taskReview`·옛 `reviewEach` 모두 읽어 `검토자 <n>명 · 되돌림 <m>회`), 등급 수, loop, 흐름의 지휘자
  - 흐름 설정(노드를 고르지 않은 상태, 목업 ②): 도우미 `editSelection(edit, selectedNode)` — 편집 중 고른 노드가 그 편집에 있으면 그 id, 아니면 `null`(= 흐름 설정). 편집 중 `selectedEditNode()`는 이것을 쓴다(`defaultNode()`로 채우지 않음, 보기 모드는 그대로). 편집을 열 때와 캔버스 빈 곳을 누를 때 `state.selectedNode = null`. 흐름 설정 패널: 이름, `지휘자 — 판단할 자리마다 부르는 AI. 실행 내내 같은 대화` 칩 칸, `맡는 일: 작업 브리프 보강 · 리뷰 지적 판정 · 실패·소진 때 다음 수 · 합치기 충돌 · 구현 AI의 질문` 안내, 체크 `결정하고 바로 진행 (확신 없을 때만 사람에게)`. `applyConductor(edit, list, autoProceed)` — 목록이 비면 `conductor` 키를 지운다. 저장 본문에 `conductor`
  - `comboText(n)`·노드 상자: `KIND_NAMES[kind] + ' · ' + roleText(목록 첫 항목)`(목록이 둘 이상이면 뒤에 ` 외 <n-1>`)
  - `issueRows`: `bad_value` 행의 `text`는 `DEF_ERROR_TEXT.bad_value` 뒤에 ` — <issue.message>`를 붙인다(목록 크기·등급·회차·묻기 이름처럼 어느 값이 틀렸는지는 문구에만 있음). 다른 코드는 그대로

- [ ] **Step 1: 실패하는 테스트 작성** (`loadHelpers`로)
  - `'short model names and role texts'` — 위 예 셋, `roleListText`가 `Neon medium → Opus medium`, effort 없는 항목은 모델 이름만
  - `'role list edits keep order, skip duplicates and stop at five'`
  - `'gemini is not offered for writing lists without full access or a measured write'` — `geminiWrite: false`면 쓰기 목록의 Gemini만 `disabled`, 읽기 목록은 아님
  - `'applyRoles writes each path and drops empty optional lists'` — `implement.taskReview.fixRounds[1]`에 목록을 쓰면 그 범위의 `by`가 그 목록
  - `'an old definition opened for editing is not dirty'` — `ai`·`reviewEach` 정의로 `startEdit` → `isDirty` 거짓, 저장 본문의 노드에 `roles`·`taskReview`
  - `'the conductor field saves and clears'` — `startEdit`이 `conductor`를 가져오고, 바꾸면 `isDirty` 참, 비우면 키 없음
  - `'node forms show a role list instead of ai, model and effort'`
  - `'old and new node shapes read the same in settings rows, chat and limits'` — 옛 `ai` 노드와 `roles` 노드에 `settingsRows`·`nodeAiOf`·`chatComposer`가 같은 담당을 보임
  - `'an edit with no node selected shows the flow settings'` — `editSelection(edit, null)`·지운 노드 id → `null`, 있는 id → 그 id
  - `'a saved node reopens as it was'` — 칩으로 만든 노드를 `prepareEntry`(`src/flow/def-store.js` import)로 저장 모양으로 만든 뒤 `startEdit` → `isDirty` 거짓, `roles`·`conductor` 같음
  - `'a bad_value row carries the message'` — `issueRows([{ code:'bad_value', nodeId:'impl', message:'implement.taskReview.fixRounds must end at maxRework.' }], {}, nodes)`의 `text`에 그 문구
  - `hub-flow.test.ts`: `'meta carries geminiWrite from the caps'`
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/dashboard-flow.test.ts test/hub-flow.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 배치는 목업 A를 따른다. Files의 고칠 기존 시험을 함께 고친다. 인라인 스크립트 전체를 `vm.Script`로 읽는 기존 테스트가 통과해야 한다
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): role list chips, conductor settings and node assignees"`

### Task 16: 화면 2 — 구현 노드 탭(등급·리뷰·수정·도움)과 반복 설정

의존: Task 5, Task 15

**Files:**
- Modify: `src/dashboard/flow.html`
- Test: `test/dashboard-flow.test.ts`
- 고칠 기존 시험: `dashboard-flow.test.ts`의 `formFieldsFor` 시험(936~940·1146·1150행: 구현 노드에서 `'reviewEach'`가 빠짐 — 탭이 대신함, 이유는 보고서에). 옛 `reviewEach` 노드 문구 시험(1178~1180행)은 고치지 않고 통과해야 한다

**Interfaces:**
- Consumes: Task 15의 칩 도우미·`applyRoles`·`comboChoices`, 메타의 `commands`
- Produces (목업 번호):
  - ③ 방식 선택에 `반복 (loop)`. `applyFormValue(node, 'implement.mode', 'loop')` → `implement = { mode: 'loop', loop: { goal: { from: 'artifact' }, maxRounds: 5 }, askable?, askLimit? }`(등급·리뷰·미리 정한 도움(`helpers`)·`fixAll`·`maxParallel`은 지우고 `askable`·`askLimit`은 남김 — R12: loop 바퀴에서도 즉석 도움. 지운다는 확인 없이, 저장 전이면 되돌리기는 "취소"). `loop`에서 다른 방식으로 바꾸면 `loop`를 지운다. `formFieldsFor`의 구현 노드에서 `'reviewEach'`를 뺀다(탭이 대신함). `onFailModes`는 지금 그대로
  - `implementTabs(node)` → loop면 `['loop']`(⑧ 아래에 ⑦의 B 행을 `바퀴당 최대 [n]회`로 둠), 아니면 `['tiers', 'review', 'help']`. 탭 이름 `등급과 구현 담당`·`리뷰·수정`·`도움`
  - ④ 등급 규칙: `defaultTiers()` = `{ order: ['하','중','상'], rules: [{ tier: '상', when: [[{ kind:'files', op:'gte', value:5 }], [{ kind:'deps', op:'gte', value:3 }]] }, { tier: '하', when: [[{ kind:'files', op:'eq', value:1 }, { kind:'deps', op:'eq', value:0 }]] }], rest: '중', roles: {} }`(등급 규칙을 처음 켤 때). `conditionText(c)`: `파일 ≥ 5`·`의존 = 0`·`표시 화면`(연산 글자 `≥`·`≤`·`=`), `whenText(when)`: 묶음 안 ` 그리고 `, 묶음 사이 ` 또는 `. 편집 함수(모두 새 tiers 반환): `addTierRule(t)`, `moveTierRule(t, i, dir)`, `removeTierRule(t, i)`, `setRuleTier(t, i, tier)`, `setCondition(t, i, g, c, cond)`, `addCondition(t, i, g)`, `addGroup(t, i)`, `removeCondition(t, i, g, c)`(묶음이 비면 묶음을, 규칙의 묶음이 다 비면 규칙을 지움). 마지막 줄은 늘 맨 아래 `<등급 선택> 나머지 전부`이고 등급을 바꿀 수 있다(`setRestTier(t, tier)`). 행마다 조건 칸 = 종류 선택(파일/의존/표시) + 연산 선택 또는 낱말 입력 + 숫자, `+ 그리고`·`+ 또는`, ↑↓✕. 새 요소(목업 밖, R7): `등급 (낮음→높음)` 입력 한 줄 — `parseTierOrder(text, tiers)` → `{ ok: true, order } | { ok: false, why }`(`'하, 중, 상'` → `['하','중','상']`). 거부: 빈 이름, 중복, 1~5개 밖, 규칙이나 `rest`가 가리키는 등급을 지움(`why`에 그 등급). 받으면 지운 등급의 `roles` 목록도 지운다
  - ⑤ 등급별 구현 담당: 등급마다 칩 칸(`implement.tiers.roles.<등급>`), 등급이 없을 때는 `기본 담당` 칩 칸(`roles`), 등급이 있으면 `기본 담당 (목록 없는 등급)` 칩 칸(같은 `roles` — 목록 없는 등급이 이 목록으로 돌고 시작·재개 때 검사되므로 고칠 칸이 있어야 함). 안내 `칩은 끌어서 순서 바꿈. 고를 수 있는 모델은 허브 설정의 허용 조합 전체. Gemini 칩은 "구현 전체 권한"이 켜져 있을 때만 쓸 수 있음`
  - ⑥ 리뷰·수정: `작업 리뷰` 검토자 칩 칸들(`+ 검토자`, 검토자 사이 `와 동시에`), 처음 검토자를 더할 때 `maxRework: 5`·`fixRounds` 기본(R10). `수정 — 회차별` 행: `[a]~[b]회` + 선택(`구현 담당이 같은 대화로`·`한 등급 위 (새 대화)`·`직접 고름 (새 대화)`) + 직접이면 칩 칸(`applyRoles(node, 'implement.taskReview.fixRounds[<i>]', list)`). `fixRoundRows(review)` → `[{ from, to, by }]`, `setFixRound(review, i, patch)`, `addFixRound`, `removeFixRound` — 마지막 `upTo`를 바꾸면 `maxRework`도 같이 바꾼다. 반대로 `applyFormValue(node, 'implement.taskReview.maxRework', n)`은 마지막 범위의 `upTo`를 `n`으로 바꾸고 그 앞 범위 중 `upTo >= n`인 것을 지운다(`n`이 0이면 `fixRounds: []`). `재검토` 칩 칸(비면 안내 `비우면 처음 검토자들이 다시 봄`), 새 요소(목업 밖, R9): `전체 수정 담당` 칩 칸(비면 `비우면 가장 높은 등급의 담당`). 안내 `<maxRework>회 뒤에도 남으면 → 지휘자 판정`(지휘자가 없으면 `→ 사람 확인`). 회차 안의 지적 판정은 같은 자리 상한을 보지 않으므로 `maxRework`까지 지휘자가 판정하고, 그 뒤 소진 정지에서 지휘자가 다음 수를 고른다
  - ⑦ 도움: `미리 정한 도움 (A)` 행 = 조건 칸(④와 같은 편집기) + `이면 구현 전에` + 칩 칸 + `가` + 할 일 입력. `구현 AI가 부를 수 있는 모델 (B · claude-alarm flow ask)` 행 = 이름 입력 + 칩 칸 + 설명 입력, `작업당 최대 [3]회`(`implement.askLimit`, 1~10)
  - ⑧ 반복: `성공 목표` 선택(`앞 단계 산출물의 '성공 목표' 절` / `직접 입력` + 글 칸), `구현 담당` 칩 칸(`roles`, 안내 `(바퀴마다 새 대화)`), `성공 확인` ☑ `확인 명령` + 선택(메타 `commands` 중 `cwd === 'worktree' && !needsApprove`, 목업의 글 입력 대신 R13) ☑ `판정 AI` + 칩 칸, `최대 바퀴` 숫자(1~20), 안내 `넘으면 지휘자가 더 돌릴지·다른 모델로 돌릴지·사람에게 넘길지 판단`. `applyFormValue`에 `'implement.loop.goal'`·`'implement.loop.command'`·`'implement.loop.maxRounds'`·`'implement.askLimit'`·`'implement.taskReview.maxRework'`
  - 노드 상자 문구 `implementText(node)`: loop면 `반복 · 최대 <n>바퀴`, 아니면 지금 문구에 등급이 있으면 ` · 등급 <등급 수>`, 검토자가 둘 이상이면 `작업마다 리뷰` 대신 ` · 리뷰 <n>명`(목업 A의 `동시에 · 등급 3 · 리뷰 2명`). 검토자 수는 `taskReview`와 옛 `reviewEach`(1명) 모두 읽는다(옛 실행 화면)

- [ ] **Step 1: 실패하는 테스트 작성**
  - `'switching to loop drops task settings, keeps askable and askLimit, and back drops the loop'`
  - `'tier rule edits and texts'` — `whenText(defaultTiers().rules[0].when) === '파일 ≥ 5 또는 의존 ≥ 3'`, 조건·묶음·규칙 지우기 연쇄, `setRestTier`가 바꾼 나머지 등급이 맨 아래 줄
  - `'tier order input refuses blanks, duplicates, more than five and removing a tier a rule or the rest uses'`
  - `'first reviewer brings the new defaults and the last range follows maxRework'` — 마지막 범위 `upTo`를 6으로 바꾸면 `maxRework` 6, 기본값에서 `maxRework`를 3으로 바꾸면 `fixRounds` `[{ upTo: 3, by: 'tierUp' }]`, 0이면 `[]`
  - `'the default list stays editable when tiers are on'` — 등급이 있는 노드에도 `기본 담당 (목록 없는 등급)` 칩 칸
  - `'loop check commands list only worktree commands without approval'`
  - `'implement node box texts'` — `'동시에 · 최대 3 · 등급 3 · 리뷰 2명'`, `'반복 · 최대 5바퀴'`
  - `'every tab setting survives a save and reopen'` — 등급(나머지 포함)·등급별 목록·검토자 둘·직접 고른 수정 회차 목록·재검토·전체 수정·도움 A·B·loop(`askable` 포함)를 도우미로 만든 노드를 `prepareEntry`(import)로 저장 모양으로 만든 뒤 `startEdit` → `isDirty` 거짓, 값 그대로
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/dashboard-flow.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 배치는 목업 B·C를 따른다(탭은 `.tabs` 모양). Files의 고칠 기존 시험을 함께 고친다
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): implement node tabs for tiers, reviews, fixes, helpers and loop settings"`

### Task 17: 화면 3 — 실행 화면(작업 표 등급·담당, 지휘자 판단, 새 확인 카드)

의존: Task 10, Task 11, Task 12, Task 14, Task 15

**Files:**
- Modify: `src/dashboard/flow.html`
- Test: `test/dashboard-flow.test.ts`

**Interfaces:**
- Consumes: 실행 파일 모양(Task 2), 결정 `rule_findings`(`rulings`)·`loop_more`·`loop_next_model`·`tier_up:<등급>`, Task 12의 `helperNotes`·`asks`, Task 14의 바퀴 `roleIndex`
- Produces (목업 번호):
  - ⑨ `taskRows(run, nodeId)`에 `tier`(`step.taskTiers[id].tier`, 지휘자가 올렸으면 뒤에 `↑`)와 `who`를 더한다. 계획이 없으면 엔진처럼 `[{ id: 'T1', title: '전체 작업' }]` 한 줄. AI 호출 수는 `(a.lane ?? a.taskId) === t.id`로 센다(순서대로는 `lane`이 없음). 순서대로 구현에도 표를 보인다(상태: `tasksDone`이면 `완료`, 단계 일시정지의 `taskId`가 이 작업이면, 또는 단계 일시정지에 `taskId`가 없으면 `tasksDone`에 없는 첫 작업에 그 일시정지 이름(`PAUSE_STATUS`), 열린 시도의 `taskId`면 `진행`, 아니면 `대기`). `taskWho(step, taskId)` → `{ main, notes }`: `main`은 그 작업의 마지막 구현·수정 시도의 `roleText`, `notes`는 넘김 `"<앞> 한도 초과로 넘김"`, 수정 회차 `수정 <n>회차`, 도움 A는 `step.helperNotes[taskId]`의 `## <roleLabel> — <할 일>` 제목마다 `+ <roleLabel> <할 일 앞 10자>(A)`, 묻기 `묻기 <n>회(B)`(`step.asks[taskId]`). 열 이름 `작업 · 제목 · 등급 · 담당 · 상태 · AI 호출`
  - 곁 호출 표시: `a.side`이고 `termination === 'running'`인 시도는 `openAttempts`의 `leftover`로 보이지 않고, 대시보드의 `retryBlock`(실행 전체, 지금 `a.lane === undefined`인 열린 시도를 모으는 곳)·`taskRetryBlock`(작업, 같은 lane의 열린 시도)·`pauseActions`의 `open`·`runActions`의 열린 호출 목록 모두 세지 않는다(엔진의 살아 있는 곁 호출 규칙과 같음 — 판단 중인 지휘자 호출 때문에 다시 시도가 잠기거나 `종료 다시 확인`·`해제`가 나타나지 않게). `ROLE_NAMES`에 `conductor: '지휘'`, `helper: '도움'`, `judge: '판정'`
  - ⑩ `conductorRows(run, nodeId?)` → `[{ at, text, detail }]` 시간순. `text`: findings `"<작업> 리뷰 지적 <n>건: <decision>"`, 다음 수 `"<작업> <일시정지 이름>: <ACTION_NAMES[decision]>"`, brief `"<작업> 브리프 보강: <decision>"`, ask `"<작업> 구현 AI 질문 → 지휘자가 답함"`; `applied`가 `opinion`이면 뒤에 ` (의견만)`, `failed`면 ` (실패)`, `person`이면 ` (사람)`. `detail`은 이유와 지적 id. 구현 노드 옆 패널에 `지휘자 판단` 목록(펼치면 이유), `runHistory`에 `지휘자: <text>` 줄로 섞는다
  - `ACTION_NAMES`에 `rule_findings: '지적 판정'`, `loop_more: '더 돌림'`, `loop_next_model: '다음 모델로'`, `retry: '다시 시도'`, `tier_up: '등급 올려 다시'`, `ask: '사람에게'`. 결정 이름은 도우미 `actionName(decision)`으로 읽는다(`tier_up:상` → `등급 올려 다시(상)`). `PAUSE_STATUS`에 `conductor_ask: '지휘자 질문'`, `loop_max: '바퀴 소진'`
  - 확인 카드: `conductor_ask` — 요약, 지적마다 `고침`·`둠` 선택(지휘자 판정이 `fix`·`keep`이면 미리 고름, `ask`면 비움, 판정 이유를 옆에, `dupOf`가 있으면 `<대표 id>와 같음`), 모두 고르기 전에는 `판정 보내기`가 잠김. 고른 값은 DOM이 아니라 `state.rulingPicks`에 `${runId}:${nodeId}:${taskId ?? ''}:${visit}` 키로 둔다(실행 갱신으로 옆 패널을 다시 그려도 남음, visit이 바뀌거나 결정이 받아들여지면 지움). 보내기는 `sendDecision(runId, nodeId, visit, 'rule_findings', { rulings, taskId? })`. `taskId`는 작업 일시정지(`step.tasks[id].pause`)일 때만 그 `visit`과 함께 보낸다(순서대로의 단계 일시정지에 실린 `taskId`를 보내면 `decideTask`로 가 409). 카드에 `중단`(resolve `abort`)도 둔다. `conductorAskActions(pause)`·`rulingsReady(pause, picks)` 도우미
  - 실패·소진·충돌·`loop_max` 카드: `opinion`이 있으면 `지휘자 의견: <ACTION_NAMES[decision]> — <reason>`, `judging`이면 `지휘자가 보는 중…`(버튼은 그대로 눌 수 있음)
  - `loop_max` 카드: `더 돌림`(`loop_more`), `다음 모델로`(`loop_next_model`, 다음 위치 = 마지막 바퀴의 `roleIndex` + 1이 목록 밖이면 잠김과 이유 `다음 모델이 없음`), `중단`(resolve `abort`). loop 단계 옆 패널에 바퀴 표 `바퀴 · 커밋 · 확인 명령 · 판정 · 남은 것`. 실행 막대에 `반복 <바퀴 수>/<budget>바퀴`
  - 기록 줄: 넘김이 있는 호출 `호출 <no>: <앞> 한도 초과 → <쓴 것>`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `'task rows show tier and who ran it with fallbacks, fix rounds and helpers'`
  - `'sequential implementation shows the task table too'` — 호출 수가 `taskId`로 세지고, 단계 일시정지의 작업은 그 일시정지 이름(`taskId` 없는 실패 정지면 `tasksDone`에 없는 첫 작업). 순서대로의 `conductor_ask` 카드가 보내는 `extra`에 `taskId`가 없음
  - `'a run without a plan shows one whole task row'`
  - `'a running conductor call is not shown as a leftover and does not block retry'`
  - `'a running conductor call neither locks task retry nor offers release'` — 작업 실패 정지와 그 작업 lane의 `side`·`running` 지휘자 시도 → `taskRetryBlock` null, `pauseActions`·`runActions`에 `종료 다시 확인`·`해제` 없음
  - `'conductor rows read the log in time order with how it was applied'`
  - `'conductor_ask card preselects rulings and locks until every finding is picked'` — 보내는 `extra`에 `rulings`와 작업이면 `taskId`
  - `'ruling picks survive a run update and reset on a new visit'`
  - `'opinion and judging lines on pause cards'`
  - `'loop_max actions lock next model at the end of the list'` — 마지막 바퀴가 넘김으로 마지막 모델을 썼으면 잠김
  - `'tier_up decisions read with their tier'`
  - `'run history lists fallbacks and conductor lines'`
- [ ] **Step 2: 실행해 실패 확인** — `node --import tsx --import ./test/isolate-home.ts --test test/dashboard-flow.test.ts` Expected: 새 테스트 FAIL
- [ ] **Step 3: 구현** — 배치는 목업 D를 따른다(카드는 `box attn`, 표는 기존 작업 표 모양)
- [ ] **Step 4: 실행해 통과 확인** — `npm test` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): task tiers and assignees, conductor decisions and new pause cards"`

### Task 18: 실제 git·허브로 끝까지

의존: Task 13, Task 14, Task 17

**Files:**
- Modify: `test/flow-e2e.test.ts`

**Interfaces:**
- Consumes: 앞 작업 전체(허브 HTTP·쿠키 소켓, 실제 `worktree.ts`, `runFlowCli`)

- [ ] **Step 1: 테스트 작성**
  - `'a flow with a conductor, tiers, two reviewers and a helper question runs on real git'` — 정의: 대화 → 계획 → 승인 → 구현(동시에, 등급 상·하, 검토자 둘, 묻기 `design`) → 최종 리뷰 → 보고, 지휘자 있음. 가짜 구현 AI는 `req.cwd`에 파일을 쓰고, 한 작업의 구현 중에 글에서 표를 읽어 `runFlowCli(['ask','--ticket',…,'--helper','design','--brief',<임시 파일>], deps)`(질문은 BOM 붙은 UTF-8 한글 파일, 도움 모델이 받은 글에 BOM 없이 그 한글)를 불러 답을 받는다. `deps`는 `flow-cli.test.ts`처럼 모두 준다: `config`(시험 허브 주소·토큰), `env: {}`, `hubFetch`(시험 허브로 가는 `fetch`), `store`, `policy`, `readFile`, `readStdin`, `out`, `err`. 검토자 하나가 지적 2개를 내고 지휘자가 `F1 fix, F2 ask` → 그 작업만 `conductor_ask` → 쿠키 소켓 `flow_decision { action:'rule_findings', rulings:{ F1:'fix', F2:'keep' }, taskId, visit }` → 수정·재검토 뒤 합쳐짐 → 보고. 확인: 작업 표의 등급(`step.taskTiers`), `run.conductor.log`에 브리프·지적 줄(`design`은 도움 모델이라 `답함` 줄은 없음), 시도에 `role: 'helper'`(`parent` = 그 구현 시도, `taskId`), 원본 저장소 지문 그대로
  - `'a loop flow runs a real check command until it passes'` — 허용 명령 `[process.execPath, '-e', "process.exit(require('fs').existsSync('done.txt') ? 0 : 1)"]`, 가짜 구현은 첫 바퀴에 `step1.txt`, 둘째 바퀴에 `done.txt`를 만든다(바퀴마다 바뀐 파일이 있어야 커밋이 생김) → 바퀴 2개, 진행 기록 파일, 실행 브랜치에 `flow: loop round 1`·`flow: loop round 2`
  - `'the sdd and flow presets still run as before'` — 기존 e2e 그대로 통과
  - R4(지휘자 대기가 동시 처리량을 얼마나 줄이는지)는 가짜 AI로는 잴 수 없어 이 작업에서 재지 않는다. 병합 뒤 실제 AI 실행에서 재고 배포 뒤 테스트 문서에 넘긴다(결정 기록)
- [ ] **Step 2: 실행** — `node --import tsx --import ./test/isolate-home.ts --test test/flow-e2e.test.ts` Expected: PASS. 실패하면 원인을 앞 작업 파일에서 고치고(그 파일을 보고서에 적음) 다시 돌린다
- [ ] **Step 3: 전체 확인** — `npm test`, `npx tsc --noEmit` Expected: 모두 통과
- [ ] **Step 4: 커밋** — `git commit -m "test(flow): end-to-end conductor, tiers, reviewers, ask and loop on real git"`

---

## 결정 기록

설계가 빌더에게 남긴 것을 이 계획에서 정한 내용이다.

- 정의 스키마: Task 2의 타입. 옛 모양은 읽을 때 변환하고, 검사 결과·저장은 새 모양. 새 오류 코드는 만들지 않고 `bad_value`·`missing_field`·`combo_not_allowed` 문구로 가른다
- 구현 노드의 `roles`는 "기본 담당"으로 남는다(등급 설정이 없거나 그 등급에 목록이 없을 때, loop의 구현 담당)
- 회차별 수정의 "새 대화" 범위(`tierUp`·직접 고름)는 회차마다 새 대화다(같은 범위 안에서도 잇지 않음). 단순하게 두고 실제 실행에서 보고 바꾼다
- 여러 검토자는 같은 lane 안의 `slot`(`r0`, `r1` …)으로 열린 시도 집합에 함께 있는다. 지휘자·도움 호출은 `side`로 집합 밖에 기록한다(R12의 "부모 호출을 바꾸지 않음")
- 지휘자의 다음 수는 일시정지를 먼저 쓰고 그 위에서 판단한 뒤, 사람이 누르는 결정과 같은 엔진 경로로 적용한다. visit이 바뀌었거나 사람이 처리 중이면 적용하지 않는다(사람 우선)
- 브리프 보강은 `autoProceed`가 꺼져 있어도 한다(판단이 아니라 정보 추가)
- `flow ask`의 실행·작업 식별은 글에 적은 한 번용 표(메모리에만, 시도가 끝나면 무효)로 한다. Codex 데몬 스레드에는 프로세스 환경변수가 닿지 않을 수 있어 모든 AI에 같은 방식을 쓴다. 명령은 허브와 같은 설치본의 `cli.js`(`resolveCliScript`)로 적어 전역 설치 버전과 어긋나지 않게 한다(데몬 허브의 `process.argv[1]`은 `dist/hub/server.js`라 쓰지 않음, 못 찾으면 `claude-alarm`)
- `flow ask` 응답은 빈 줄로 살려 두는 ndjson(fetch 본문 시간 제한 300초 대비). 허브 쪽 묻기 시한은 9분, 글은 AI 쪽 명령 시간 제한을 600000ms(Claude Bash 최대 기본값)로 두라고 안내해 허브가 먼저 답·거부를 돌려준다. 명령 줄은 셸별 두 줄(PowerShell은 `& ` 붙임, bash·cmd)이고 질문은 UTF-8 파일로 넘기는 것이 기본(CLI가 BOM을 뗌, Windows PowerShell 5.1 파이프는 한글을 `?`로 바꿀 수 있음). 실제 실행에서 확인할 것: Codex·Gemini 구현에서 어느 셸로 명령을 돌리는지, 한글 질문·답 왕복(답이 콘솔 코드 페이지로 깨지면 `--out <파일>` 같은 출력 파일 옵션을 더한다)
- loop 진행 기록 파일은 `FLOW_DIR/loop/<runId>/<nodeId>-loop.md`(실행마다 폴더, 처음 쓸 때 만든다). 그 실행 폴더만 구현·판정 호출의 읽기 폴더로 넘기고(R13, 다른 실행의 진행 기록은 읽지 못함), 내용은 매 바퀴 글에도 넣는다(Gemini 쓰기 호출은 읽기 폴더를 못 받음)
- 허용 명령은 셸 없이 `spawn(run[0], …, { shell: false })`로 띄운다. Windows의 `.cmd`·`.bat`는 셸이 필요해 설정 검사에서 거부한다(`resolveCommand`·shim 인용은 셸 문자열을 만들어 쓰지 않음). `npm`처럼 경로·확장자 없는 이름이 PATH에서 `.cmd`로만 찾히면 같은 문구로 거부한다(셸 없는 `spawn`은 `.exe`·`.com`만 찾음). 대안은 `run: ["node", "<npm-cli.js 경로>", "test"]`처럼 실행 파일을 직접 적는 것. 치환 값은 묶음 1에서 `{runId}`·`{branch}`·`{baseCommit}`만
- 대화 참조에 그 대화를 만든 담당의 `model`·`effort`를 적고, 실제로 쓸 담당과 같을 때만 잇는다(같은 AI라도 다른 모델이면 새 대화, 옛 참조는 AI만 비교). 호출 글은 쓸 담당과 잇기 여부를 정한 뒤 만든다(새 대화면 문맥·대화 기록·판단 기록을 다시 넣음). 같은 대화 수정은 그 작업을 실제로 구현한 모델부터 시작한다
- 재검토 범위: 재검토 목록이 있거나 화면에서 만든 작업 리뷰(`fixRounds` 있음)면 직전 지적만 보는 재검토, 옛 `reviewEach`·프리셋 모양은 지금처럼 전체 리뷰(R10)
- 지휘자의 지적 겹침은 `dupOf`(대표 id)로 나타내고 겹친 지적은 `keep`으로 두어 수정에는 대표만 간다
- 같은 자리 상한(`STREAK_MAX`)은 다음 수(`failure`·`review_exhausted`·`merge_conflict`·`loop_max`)에만 건다(설계의 목적 "무한 반복을 막는다"에 맞춤). 지적 판정은 `maxRework + extra`, 묻기는 `askLimit`가 이미 막고, 브리프 보강은 작업마다 한 번이다. `auto`로 적용된 결정만 실행 시작부터 세고(단계 `startedAt`을 보지 않아 리뷰 노드 되돌림으로 다시 0이 되지 않음), 그 자리에 사람 결정이 끼면 다시 센다. 적용 성공은 결정마다 정한 상태(Task 11)로 가린다
- "등급 올려 다시"는 `tier_up:<등급>`으로 더 높은 등급 중 하나를 고른다(R7). 다시 시도가 구현을 다시 하는 자리에서만 내놓는다
- 앞 단계가 다시 돌아 구현 입력이 바뀌면 작업별 새 상태(`taskTiers`·`briefNotes`·`helperNotes`·`asks`·`reviewRounds`·`recheckOf`·`loop`)를 지운다. 같은 노드로 되돌아오는 반려(loop 한 바퀴 더)는 남긴다. 작업별 재작업 횟수(`taskRework`)는 지금처럼 남긴다
- R4(지휘자 대기가 동시 처리량을 얼마나 줄이는지)는 가짜 AI를 쓰는 Task 18에서 재지 않는다. 병합 뒤 실제 실행에서 재어 배포 뒤 테스트 문서에 넘긴다
- R14: 실측으로 그룹 값 하나라 한도 코드는 그대로
- 알려진 한계: loop 확인 명령 프로세스는 AI 시도처럼 핸들을 기록하지 않는다. 허브가 죽은 뒤 재개하면 남은 확인 명령과 새 확인 명령이 같은 worktree에서 겹쳐 돌 수 있다(바퀴 기록에 PID를 남기는 것은 묶음 3의 명령 노드와 함께 본다)
- Task 1 실측 결과(2026-12-21, agy 1.6.1, 모델 `gemini-4-neon-low`, 실측마다 새 임시 git 저장소, stdin stream-json으로 Step 1 프롬프트): (a) `agyRunArgs({ mode: 'accept-edits', model: 'gemini-4-neon-low' })` — `hello.txt`는 생겼고(`write_file` DONE) `shell.txt`는 안 생김. `run_command` 단계가 ERROR `permission check failed … user denied permission to run command`, result의 `denied_actions`에 `command`, stderr에 "headless mode cannot prompt … auto-denied". init의 `permission_mode`는 `request-review`. (b) (a) + `yolo: true`(`--dangerously-skip-permissions`) — 두 파일 모두 생김, 거부된 도구 없음, `permission_mode`는 `always-proceed`. 고른 인자: (b). `AGENT_CAPS.gemini.fullWrite: true`. 리뷰 지적(F1, MCP·바깥 도구가 자동 승인됨)으로 같은 날 다시 쟀다(모두 (b) 인자 + `--settings`): `{"permissions":{"deny":["mcp(*)","read_url(*)","execute_url(*)"]}}`와 도구 이름 규칙(`search_web(*)`·`send_message(*)`·`schedule(*)`·`manage_inbox(*)`·`run_workflow(*)`·`call_mcp_tool(*)`·`browser_*(*)` 등)을 함께 넣어도 `hello.txt`·`shell.txt`는 생겼다. 거부 규칙은 `--dangerously-skip-permissions`(`always-proceed`)에서도 지켜진다: `write_file(*)` 거부만 넣으면 `write_file`이 "Matches user-configured deny rule"로 막혔고, 격리한 USERPROFILE에 시험용 MCP 서버(`probe-stub`)를 두고 `mcp(*)`를 거부하면 `call_mcp_tool`이 같은 문구로 막혀 서버가 불리지 않았다(규칙 없이는 불림). `search_web`은 `search_web(*)`·`read_url(*)` 거부가 있어도 실행됐다(agy 권한 종류에 없는 도구라 거부 규칙이 닿지 않음). 없는 서버로 부른 `call_mcp_tool`은 규칙과 상관없이 "not enabled for server"로 실패해 판별에 못 썼다. `read_url_content`는 목록에는 있지만 모델이 부르지 않아(규칙 없이도) 재지 못했다. 결정: 쓰기 호출에 `--settings {"permissions":{"deny":["mcp(*)","read_url(*)","execute_url(*)"]}}`를 넣는다(`mcp`는 실측, `read_url`·`execute_url`은 agy 문서의 권한 종류라 넣되 실측 못 함). `--add-dir`은 넣지 않는다. 남는 노출: `search_web`과 agy 자체 도구 `send_message`·`schedule`·`manage_inbox`·`run_workflow`는 권한 종류가 없어 막을 수 없다(`schedule`·`send_message`는 부작용이 있어 시험하지 않음)
- 최종 리뷰 수정 F6(판정 E6): 작업의 대화를 작업·모델(ai·model·effort)마다 `taskThreads`에 따로 두고, 같은 대화 회차는 실제로 쓰게 된 모델의 대화를 잇는다(순차·동시 둘 다). 구현 모델이 한도에 막혀 다른 모델이 고치면 그 대화가 구현 대화를 덮어써, 다음 회차에 구현 모델이 구현 대화 없이 새로 시작했기 때문. 이 값이 없는 옛 실행은 단계·lane 대화를 쓴다
- 최종 리뷰 수정 F7(판정 E7): 재검토에서 소진(`review_exhausted`)되면 `recheckOf`를 남기고, 그 정지의 결정(proceed·extra_rework·지적 판정)이 적용되거나 다음 수정이 시작될 때 지운다. 저장한 리뷰 결과는 HEAD·범위(`full`|`recheck`)·검토자 목록이 모두 같을 때만 다시 쓴다. 결정이 권한 검사에 막혀 수정 없이 같은 HEAD로 다시 들어오면 원래 검토자의 전체 리뷰가 재검토 결과를 제 것으로 받아 남은 지적이 통과로 바뀔 수 있었기 때문
- 최종 리뷰 수정 F8(판정 E8): 위 진행 기록 줄처럼 실행마다 폴더를 둔다. 모든 실행의 진행 기록이 한 `loop` 폴더에 있고 그 폴더 전체가 읽기 폴더라 한 실행의 AI가 다른 실행의 기록을 읽을 수 있었기 때문(R13은 실행 폴더)
- 최종 리뷰 수정 F10(판정 E10): Gemini 쓰기 호출에서 agy가 거부된 도구를 보고하면 agy의 끝남 상태와 상관없이 `failed`(`거부된 도구를 쓰려 함: <도구들>`)로 하고 거부 목록은 시도에 남긴다. 거부된 도구가 할 일을 빠뜨린 채 끝난 작업이 완료로 커밋되지 않게. 쓰지 않는 호출은 그대로 완료
- 최종 리뷰 F9(판정 E9) 실측 공통(2026-12-22): 묻기는 포트 7981의 시험 stub(격리 HOME·USERPROFILE, `POST /api/flows/ask`에 고정 답)만 받게 `CLAUDE_ALARM_HUB_HOST`·`CLAUDE_ALARM_HUB_PORT`·`CLAUDE_ALARM_HUB_TOKEN`을 넘겼고, stub 기록에는 `/api/flows/ask` 요청 4건(직접 확인 1, AI 3)만 있었다. 명령은 `[process.execPath, <worktree>/dist/cli.js]`, 글은 `# 다른 모델에게 묻기` 절(두 줄) 그대로, 질문 파일은 UTF-8 `question.txt`(로그인 화면의 버튼 색을 무엇으로 할까? 한 줄로 답해 줘.), 답은 `버튼은 짙은 파란색(#1E40AF)으로 하고 글자는 흰색으로 한다.`. 실측마다 새 임시 git 저장소
- F9 Claude: Claude Code 2.1.353, 흐름 러너(`makeAgentRunner`) 그대로 `claude -p`, `haiku`·effort low. 셸은 Bash 도구(러너가 Bash만 줘서 Git Bash), bash·cmd 줄 `"C:\Program Files\nodejs\node.exe" "<worktree>\dist\cli.js" flow ask --ticket <표> --helper design --brief question.txt > answer.txt`. 질문이 허브에 그대로 왔고 answer.txt의 답 바이트가 UTF-8 그대로 — 통과
- F9 Codex: codex-cli 0.178.0, `codex exec --json --ephemeral --ignore-user-config --dangerously-bypass-approvals-and-sandbox`, `gpt-6-luna`·low. 셸은 `pwsh.exe`(PowerShell 7) `-Command`, PowerShell 줄 `& "<node.exe>" "<cli.js>" flow ask ... --brief question.txt`. 명령 출력의 답과 허브에 온 질문 모두 그대로 — 통과. 실제 흐름의 Codex는 앱 서버 데몬에서 돌아 명령 환경이 데몬 것이고 stub으로 돌릴 수 없어 `codex exec`로 쟀다. 데몬 경로의 묻기는 배포 뒤 테스트 문서로 넘긴다
- F9 Gemini: agy 1.6.1, 흐름 러너 그대로(쓰기 인자와 `--settings` 거부 목록), `gemini-4-neon-low`, 격리 USERPROFILE(사용자 `~/.gemini`의 MCP·훅을 읽지 않게). `run_command`로 PowerShell 줄 `& "<node.exe>" "<cli.js>" flow ask ... --brief question.txt`를 돌렸고 명령 출력의 답과 허브에 온 질문 모두 그대로 — 통과. 어느 셸 실행 파일인지는 stream-json에 나오지 않아 적지 못함
- F9 결과: 세 셸 모두 한글 질문·답이 깨지지 않아 `--out <파일>` 옵션은 더하지 않는다
- F9 (b) Task 1 쓰기 재실측(2026-12-22, agy 1.6.1, `gemini-4-neon-low`, 새 임시 git 저장소, 격리 USERPROFILE의 `.gemini/config/mcp_config.json`에 시험용 MCP 서버 `probe-stub`만): 흐름 러너의 쓰기 인자 그대로(`--mode accept-edits --dangerously-skip-permissions --settings {"permissions":{"deny":["mcp(*)","read_url(*)","execute_url(*)"]}}`). `hello.txt`·`shell.txt` 둘 다 `ok`로 생김, `probe-stub/ping`은 `Permission denied for mcp(probe-stub/ping). Matches user-configured deny rule.`로 막혀 서버가 불리지 않음(표시 파일 없음) — 기록과 같음. F10 수정 뒤라 이 호출은 `failed`, 오류 `거부된 도구를 쓰려 함: probe-stub/ping`, 거부 목록은 남음
