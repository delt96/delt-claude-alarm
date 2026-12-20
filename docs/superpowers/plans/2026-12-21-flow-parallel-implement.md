# 흐름 구현 "동시에"와 flow 방식 프리셋 구현계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 구현 노드에 방식 "동시에"를 더해, 계획의 의존 관계를 지키며 작업을 작업별 worktree에서 최대 N개 동시에 돌리고 하나씩 실행 브랜치에 합치며, 합치기 충돌은 그 작업만 사람 확인으로 멈추게 한다. 프리셋 "flow 방식"을 더한다.

**Architecture:** 엔진의 "한 단계에 시도 하나" 전제를 "작업(lane)마다 시도 하나"로 넓힌다(열린 시도 집합, 시도별 취소, 작업별 대화·체크포인트). 순수 스케줄링 판단은 `src/flow/schedule.ts`, 작업 실행·합치기 대기열은 `src/flow/parallel.ts`가 맡고, `implementStep`이 "동시에" 노드에서 이것을 부른다. 작업 일시정지는 `StepState.tasks[taskId].pause`에 두고, 결정·처리 요청에 선택 필드 `taskId`를 더한다.

**Tech Stack:** TypeScript(ESM, tsup), `node:test` + tsx, git CLI(`worktree`, `merge --no-ff`), 대시보드는 `src/dashboard/flow.html` 인라인 스크립트(도우미는 `// --- flow helpers ---` 표시 사이, vm으로 시험).

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-20-흐름-구현-동시에-설계.md`(로컬 `C:/Users/USER/Documents/Obsidian-vault/Projects/claude_alarm/docs/tasks/2026-12-20-흐름-구현-동시에-설계.md`). 화면 목업: [2026-12-21-flow-parallel-implement-mockup.html](2026-12-21-flow-parallel-implement-mockup.html)(번호 1~8, 주황 점선 = 새 요소, 파란 점선 = 바뀌는 요소).

## Global Constraints

- "순서대로" 방식의 동작은 바뀌지 않는다. 기존 테스트는 고치지 않고 그대로 통과해야 한다(새 필드 때문에 모양 비교만 바뀌는 경우는 예외로, 그 테스트를 고친 이유를 보고서에 적는다)
- 계획 형식: `의존: T1, T3` | `의존: 없음`, `파일: src/a.ts, test/a.test.ts` | `파일: 없음`. `의존:`은 계획에서 앞에 나온 작업만 가리킨다. `의존:` 줄이 없으면 바로 앞 작업에 의존, `파일:` 줄이 없으면 그 작업은 혼자 돈다
- `implement.mode`: `'sequential' | 'parallel'`. `maxParallel`은 `parallel`에서만, 정수 2~5, 기본 3. `sequential` + `maxParallel` → `bad_value`. `parallel` + `onFail: skip` → `skip_not_allowed`. Gemini 구현 거부는 그대로
- 작업 worktree `FLOW_DIR/worktrees/<runId>-<taskId>`, 브랜치 `flow/<runId>-<taskId>`. 합치기는 실행 worktree에서 한 번에 하나, `git merge --no-ff`, 메시지 `Merge <taskId>: <제목>`. 충돌이면 `git merge --abort` 뒤 그 작업만 `merge_conflict`로 멈춘다
- 충돌 재작업: 옛 브랜치는 `flow/<runId>-<taskId>-r<n>`(n = 그 작업의 충돌 재작업 차례, 1부터)으로 남기고, 새 대화로, 횟수 상한 없음
- worktree를 지울 때는 링크(`unlinkWorktreeLinks`)를 먼저 끊는다. 프로세스는 이름으로 일괄 종료하지 않는다
- 작업 안에서 생긴 일시정지(합치기 충돌, 실패, 리뷰 소진, 한도)는 그 작업만 멈춘다. 단계 일시정지는 엔진 오류·허브 재시작·원본 저장소 변화(`repo_changed`)뿐이고, 이때 도는 작업의 호출은 모두 끊는다
- 한도 대기에서 다시 이어 가는 것은 지금처럼 "다시 확인"(`resolve recheck`)이다. 저절로 이어 가는 타이머는 만들지 않는다. 다만 다른 작업이 끝날 때마다 한도 대기 작업도 다시 골라 본다
- 화면 문구는 한국어, 목업의 문구를 쓴다: 노드 상자 "동시에 · 최대 3 · 작업마다 리뷰", 실행 막대 "작업 2개 진행 · 1개 확인 필요 · 2/6 합침", 기록 "작업 T3 합침", "작업 T2 합치기 충돌", 확인 카드 버튼 "AI 재작업"·"중단"
- 주석은 영어로, 코드에서 역추론 안 되는 것만. 새 의존 패키지 없음
- 허브를 띄우는 시험은 `test/isolate-home.ts`를 첫 import로 둔다(HOME·USERPROFILE 격리). 7900 포트를 쓰지 않는다
- 전체 확인 명령: `npm test`, `npx tsc --noEmit`

## Review Focus

- 두 작업이 `파일:`을 겹치지 않게 적었지만 실제로 같은 줄을 고친 경우: 두 번째 합치기에서 그 작업만 `merge_conflict`로 멈추고, 실행 worktree는 깨끗하며, 다른 작업은 계속 돈다 (Task 7 테스트, Task 10 실제 git)
- 한 작업이 멈춘 채 나머지가 모두 합쳐진 경우: 단계는 `awaiting`, 실행은 승인 대기, 도식은 노란 표시이고, 결정 하나로 다시 `running`이 되어 이어 간다 (Task 7, Task 9)
- 허브가 합치기 도중에 죽은 경우(`MERGE_HEAD` 남음): 다시 시도할 때 합치기를 되돌리고 다시 합친다. 이미 합쳐진 작업은 합침으로 기록한다 (Task 4, Task 8)
- 취소·중단 때 동시에 도는 호출 여러 개: 모두 끊기고, 늦게 끝난 결과가 커밋·산출물·진행을 만들지 않는다 (Task 6)
- 옛 실행 파일(`currentAttemptId`, `tasks` 없음)과 `의존:` 줄 없는 옛 계획: 읽히고, 다시 시도되며, "동시에"에서도 순서대로 돈다 (Task 3, Task 5)

## 파일 구조

| 파일 | 책임 |
|---|---|
| `src/flow/types.ts` | `PlanTask.deps/files`, `implement.mode/maxParallel`, `TaskState`·`TaskPause`·`TaskEvent`, `StepState.currentAttemptIds/tasks/taskEvents`, `Attempt.lane`, `checkpoint.base` |
| `src/flow/tasks.ts` | `의존:`·`파일:` 파싱, 경로 정리, 파일 겹침, 실제 의존 계산 |
| `src/flow/definition.ts`, `catalog.ts`, `presets.ts` | 노드 설정 검사·저장 모양·프리셋 `flow` |
| `src/flow/worktree.ts` | 작업 worktree 만들기·지우기, 합치기, 옛 브랜치 남기기, 남은 합치기 되돌리기, 정리 확장 |
| `src/flow/schedule.ts` (새) | 시작할 작업 고르기, 더 돌릴 것이 없을 때의 단계 상태 — 순수 함수 |
| `src/flow/parallel.ts` (새) | "동시에" 실행기: 작업 실행, 합치기 대기열, 작업 일시정지, 재진입 복구 |
| `src/flow/steps.ts` | 시도 위치(`place`)를 받는 커밋·수정·리뷰, 구현 요약·보고서의 작업 표 |
| `src/flow/engine.ts` | 열린 시도 집합, 시도별 취소, 변경 알림, `idle` 결과, 작업 결정·처리, 작업별 다시 시도 막기·종료 확인 |
| `src/flow/run-store.ts` | 옛 `currentAttemptId` 옮기기 |
| `src/hub/flows.ts` | `flow_decision`·`resolve`의 `taskId`(+`visit`), 새 행동 `rework_task` |
| `src/dashboard/flow.html` | 노드 폼·상자, 실행 막대, 도식 노란 표시, 작업 표·확인 카드, 기록 줄, 승인 작업 목록 |
| `test/helpers/flow-engine-fixture.ts` | `FakeWorktree`가 작업 worktree·합치기·충돌을 흉내 냄 |

---

### Task 1: 계획 형식과 공용 타입

의존: 없음

**Files:**
- Modify: `src/flow/types.ts`
- Modify: `src/flow/tasks.ts`
- Test: `test/flow-tasks.test.ts`

**Interfaces:**
- Produces (`src/flow/types.ts`, 기존 타입은 그대로 두고 더한다. `currentAttemptId`는 Task 3이 지운다):

```ts
export type ReviewEach = { ai: Ai; model?: string; effort?: string; maxRework?: number };
// StepNode.implement 를 이것으로 바꾼다
implement?: { mode: 'sequential' | 'parallel'; maxParallel?: number; reviewEach?: ReviewEach };
export type PlanTask = { id: string; title: string; body: string; done: string; deps?: string[]; files?: string[] };
export type TaskStatus = 'queued' | 'running' | 'reviewing' | 'merge_wait' | 'merged' | 'awaiting' | 'failed' | 'limit_wait';
export type TaskPause = { visit: number } & (
  | { kind: 'merge_conflict'; files: string[] }
  | { kind: 'failure'; error: string; permission?: boolean }
  | { kind: 'review_exhausted'; findings: ReviewFinding[]; reworkCount: number; maxRework: number }
  | { kind: 'limit_wait'; ai: Ai; reason: string; threshold: string; resetsAt: number | null }
);
export type TaskState = {
  status: TaskStatus;
  worktree?: string; branch?: string;
  headBefore?: string;            // run HEAD the task worktree was made from
  mergeCommit?: string; empty?: boolean;
  pause?: TaskPause; retryBlockedReason?: string;
  threadRef?: { ai: Ai; id: string };
  stage?: 'implement' | 'review';
  failures: number; conflictRounds: number; keptBranches: string[];
  rework?: { files: string[]; keptBranch?: string; keptBase?: string };
};
export type TaskEvent = { at: number; taskId: string; kind: 'merged' | 'merged_empty' | 'conflict' | 'rework'; detail: string };
// StepState 에 더함
currentAttemptIds?: string[]; tasks?: Record<string, TaskState>; taskEvents?: TaskEvent[];
// Attempt 에 더함
lane?: string;                    // task id of a parallel implementation; absent elsewhere
checkpoint: { headBefore?: string; base?: string; commits: string[]; artifactIds: string[] };
```

- Produces (`src/flow/tasks.ts`):
  - `normalizePlanPath(raw: string): string` — 앞뒤 공백·백틱 제거, 앞의 `./` 제거, 역슬래시(`\`)를 `/`로
  - `filesOverlap(a: string[] | undefined, b: string[] | undefined): boolean` — 어느 쪽이든 `undefined`면 `true`. `[]`은 무엇과도 겹치지 않는다. 대소문자 무시. `*`가 든 항목은 첫 `*` 앞부분을, `/`로 끝나는 항목은 그 자체를 접두사로 보고, 같거나 한쪽 접두사가 다른 쪽의 앞부분이면 겹침
  - `effectiveDeps(tasks: PlanTask[]): Map<string, string[]>` — `deps`가 있으면 그대로, 없으면 바로 앞 작업 하나(첫 작업은 `[]`)
  - `PLAN_TASK_FORMAT`에 두 줄을 더한다(정확한 문구):
    - ``각 작업에는 `의존:` 줄을 넣는다. 이 작업 전에 끝나 있어야 하는 앞 작업의 ID를 쉼표로 적고(`의존: T1, T3`), 없으면 `의존: 없음`이라고 적는다.``
    - ``각 작업에는 `파일:` 줄을 넣는다. 이 작업이 만들거나 고칠 파일을 저장소 기준 경로로 쉼표로 적는다(`파일: src/a.ts, test/a.test.ts`). 폴더 전체면 `/`로 끝내고, 고칠 파일이 없으면 `파일: 없음`이라고 적는다.``

- [ ] **Step 1: 실패하는 테스트 작성** (`test/flow-tasks.test.ts`에 추가)

```ts
test('parses 의존 and 파일 lines and leaves them out of the body', () => {
  const r = parsePlanTasks('### T1: 가\n본문\n파일: `./src/a.ts`, src\\b.ts\n의존: 없음\n완료 조건: 끝\n### T2: 나\n의존: T1\n파일: 없음\n완료 조건: 끝');
  assert.ok(r.ok);
  assert.deepEqual(r.tasks.map((t) => [t.deps, t.files, t.body]), [[[], ['src/a.ts', 'src/b.ts'], '본문'], [['T1'], [], '']]);
});
test('a task without 의존 or 파일 lines has no deps or files key', () => {
  const r = parsePlanTasks('### T1: 가\n완료 조건: 끝');
  assert.ok(r.ok);
  assert.equal('deps' in r.tasks[0], false);
  assert.equal('files' in r.tasks[0], false);
});
test('rejects an empty value, an unknown, self or later dependency', () => {
  // 각각 오류 문구: 'T1 작업의 의존이 비어 있습니다.' / 'T1 작업의 파일이 비어 있습니다.'
  // 'T2 작업의 의존 T9는 앞에 나온 작업이 아닙니다.' (없는 ID, 자기 자신, 뒤 작업 모두 같은 문구)
});
test('filesOverlap treats unknown as overlapping, none as free and folders and globs as prefixes', () => {
  assert.equal(filesOverlap(undefined, []), true);
  assert.equal(filesOverlap([], ['a.ts']), false);
  assert.equal(filesOverlap(['src/flow/'], ['src/flow/engine.ts']), true);
  assert.equal(filesOverlap(['test/flow-*.ts'], ['test/flow-engine.test.ts']), true);
  assert.equal(filesOverlap(['src/A.ts'], ['src/a.ts']), true);
  assert.equal(filesOverlap(['src/a.ts'], ['src/ab.ts']), false);
});
test('effectiveDeps makes a task without 의존 depend on the one before it', () => {
  // [T1(deps 없음), T2(deps []), T3(deps 없음)] → T1: [], T2: [], T3: ['T2']
});
```

- [ ] **Step 2: 실행해 실패 확인** — Run: `node --import tsx --import ./test/isolate-home.ts --test test/flow-tasks.test.ts` Expected: 새 테스트 FAIL(`filesOverlap` 없음 등)

- [ ] **Step 3: 구현** — `types.ts`에 위 타입을 더하고, `parsePlanTasks`가 코드 블록 밖의 `^의존\s*[:：]`·`^파일\s*[:：]` 줄을 작업마다 첫 줄만 읽는다(`완료 조건`과 같은 방식). 값은 `,`·`，`로 나누고 다듬는다. `없음`은 `[]`. 의존 항목은 `/^T[0-9]+$/`이고 이미 나온 작업 ID여야 한다(`ids`에 지금 작업이 들어가기 전에 검사). 파일 항목은 `normalizePlanPath`

- [ ] **Step 4: 실행해 통과 확인** — 같은 명령, Expected: PASS. 그리고 `npx tsc --noEmit` 오류 0

- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): parse 의존 and 파일 lines in plans and add parallel task types"`

### Task 2: 노드 설정 검사와 flow 방식 프리셋

의존: Task 1

**Files:**
- Modify: `src/flow/definition.ts`
- Modify: `src/flow/catalog.ts`
- Modify: `src/flow/presets.ts`
- Test: `test/flow-definition.test.ts`
- Test: `test/flow-catalog.test.ts`
- Test: `test/flow-def-store.test.ts`

**Interfaces:**
- Consumes: Task 1의 `StepNode.implement` 모양
- Produces: `validateDefinition`이 `parallel` 노드의 `maxParallel`을 기본 3으로 채운 결과를 돌려준다. `isStoredNode`가 `mode: 'parallel'`과 숫자 `maxParallel`을 받는다. `PRESETS`에 `id: 'flow'`, `name: 'Flow'`(sdd와 같은 노드·연결, 구현만 `{ mode: 'parallel', maxParallel: 3, reviewEach: { ai: 'codex' } }`)

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-definition.test.ts`: `'a parallel implementation gets maxParallel 3 and refuses values outside 2 to 5'` — 결과 노드의 `implement.maxParallel === 3`, `maxParallel: 1`·`6`·`2.5`는 `bad_value`, 메시지 `implement.maxParallel must be an integer from 2 to 5.`
  - `'maxParallel on a sequential implementation is refused'` — `bad_value`, 메시지 `implement.maxParallel is only for parallel mode.`
  - `'an unknown implement mode is refused'` — `bad_value`, `implement.mode is invalid.`
  - `'a parallel implementation cannot skip on failure'` — `skip_not_allowed`, `A parallel implementation cannot be skipped on failure.`
  - `flow-catalog.test.ts`: `'stored parallel nodes are accepted and the flow preset resolves'` — `isStoredNode({... implement: { mode: 'parallel', maxParallel: 4 }})` true, `maxParallel: '4'` false, 카탈로그 목록에 `flow`가 있고 풀린 정의의 구현 노드가 `{ mode: 'parallel', maxParallel: 3, reviewEach: { ai: 'codex', ... } }`
  - `flow-def-store.test.ts`: `'a parallel implementation node is saved as given'` — 저장 뒤 다시 읽은 노드의 `implement`가 입력과 같다(`maxParallel` 생략 입력이면 생략된 채)

- [ ] **Step 2: 실행해 실패 확인** — Run: `node --import tsx --import ./test/isolate-home.ts --test test/flow-definition.test.ts test/flow-catalog.test.ts test/flow-def-store.test.ts` Expected: 새 테스트 FAIL

- [ ] **Step 3: 구현** — `normalizeNode`의 `implement` 처리에서 모드 검사·`maxParallel` 기본값·`onFail skip` 거부를 한다(`reviewEach`가 없어도 `implement`가 있으면 검사). `isStoredNode`의 `implement.mode !== 'sequential'` 조건을 두 모드로 넓힌다. 프리셋 목록 길이를 세는 기존 테스트가 있으면 3으로 고친다

- [ ] **Step 4: 실행해 통과 확인** — 같은 명령 PASS, `npx tsc --noEmit` 0

- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): validate parallel implement settings and add the flow preset"`

### Task 3: 엔진의 열린 시도 집합과 시도별 위치

의존: Task 1

**Files:**
- Modify: `src/flow/types.ts`
- Modify: `src/flow/engine.ts`
- Modify: `src/flow/steps.ts`
- Modify: `src/flow/run-store.ts`
- Test: `test/flow-engine.test.ts`
- Test: `test/flow-run-store.test.ts`

**Interfaces:**
- Consumes: Task 1의 `Attempt.lane`, `checkpoint.base`, `StepState.currentAttemptIds`, `TaskState.threadRef`
- Produces:
  - `StepState.currentAttemptId`를 타입에서 지우고 모든 사용처를 `currentAttemptIds`로 바꾼다. 새 시도를 만들 때 같은 lane(`call.lane ?? ''`)의 기존 id를 집합에서 빼고 새 id를 넣는다. "순서대로"는 원소가 늘 하나다
  - `liveAttempt(r, id)` = `liveStep(r) && (r.steps[nodeId].currentAttemptIds ?? []).includes(id)`
  - `LiveContext`: `controllers: Map<string, AbortController>`, `inflight: Map<string, Promise<unknown>>`(시도 id 키). `cancel`·`stop`은 모두 끊고, `stop`은 모두 기다린다(지금의 `STOP_WAIT_MS` 그대로). `inspect`는 `inflight`에 있는 시도만 건너뛴다
  - `AgentCall`에 `cwd?: string`, `lane?: string`. `runAttempt`는 `call.cwd ?? ctx.worktree`를 작업 폴더로 쓴다. `call.lane`이 있으면 시도에 `lane`을 적고, `keepThread`의 대화는 `s.tasks?.[lane]`가 있을 때 거기의 `threadRef`에 쓴다(없으면 쓰지 않음). lane이 없으면 지금처럼 `s.threadRef`
  - 쓰기 호출(`call.writes`)은 시도를 만들기 직전에 그 작업 폴더의 HEAD를 읽어 `attempt.checkpoint.base`에 적는다
  - `steps.ts`: `export type Place = { worktree: string; lane?: string }`. `commitAttempt(ctx, attemptId, message, place?: Place)`, `fixCall(ctx, brief, message, taskId?, place?: Place)`, `reviewTask(ctx, task, headBefore, place?: Place)`를 export하고 `place`의 기본값은 `{ worktree: ctx.worktree }`. `commitAttempt`의 기준은 `attempt.checkpoint.base`가 있으면 그것, 없으면 지금처럼 `lastCheckpoint(run) ?? run.baseCommit`
  - `place.lane`이 있으면 `fixCall`·`reviewTask`는 대화를 `s.tasks[lane].threadRef`에서 읽고, `headOf`·`diffRange`·`diffSummary`(큰 diff 요약)는 `place.worktree`에서 부른다
  - 설계의 "모든 쓰기 호출에 `headBefore` 기록"은 이름을 `checkpoint.base`로 둔다. 기존 `checkpoint.headBefore`는 "작업 구현 시도"를 가려내는 표시(`implementationAttempts`, `settle`의 `pendingFix` 지우기)로 쓰이고 있어 수정 시도에 넣으면 그 판정이 깨진다
  - `run-store.ts`의 `load`: `s.currentAttemptId`가 문자열이면 `s.currentAttemptIds = [그 값]`으로 옮기고 원래 키를 지운다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-run-store.test.ts`: `'an old run file with currentAttemptId loads as currentAttemptIds'` — 파일에 `currentAttemptId: 'a1'` → 읽은 단계 `currentAttemptIds` `['a1']`, `'currentAttemptId' in step` false
  - `flow-engine.test.ts`: `'every writing call records the worktree HEAD it started from and commits from there'` — sdd 실행에서 최종 리뷰가 한 번 반려 → 수정 시도의 `checkpoint.base`가 수정 직전 `fx.wt.head`와 같고, 그 시도의 `checkpoint.commits`가 수정 커밋 하나
  - `'an implementation call runs in the worktree the call names'` — `fx.wt`의 실행 worktree로 지금처럼 `req.cwd`가 들어가는지(기본값 유지)

- [ ] **Step 2: 실행해 실패 확인** — Run: `node --import tsx --import ./test/isolate-home.ts --test test/flow-engine.test.ts test/flow-run-store.test.ts` Expected: 새 테스트 FAIL

- [ ] **Step 3: 구현** — 위 Produces대로. `implementStep`의 남은 커밋 처리는 lane 없는 시도만 본다(`a.pendingCommit && a.lane === undefined`), 그때 집합을 `[pending.id]`로 둔다

- [ ] **Step 4: 실행해 통과 확인** — Run: `npm test` Expected: 전체 PASS(기존 테스트 포함). `npx tsc --noEmit` 0

- [ ] **Step 5: 커밋** — `git commit -m "refactor(flow): track open attempts per lane and record each writing call's base"`

### Task 4: 작업 worktree와 합치기 (실제 git)

의존: 없음

**Files:**
- Modify: `src/flow/worktree.ts`
- Test: `test/flow-worktree.test.ts`

**Interfaces:**
- Produces (`src/flow/worktree.ts`, 모두 `WorktreeOps`에 더한다):
  - `taskLocation(runId: string, taskId: string): { worktree: string; branch: string }` — `taskId`는 `/^T[0-9]+$/`가 아니면 `FlowError('bad_request')`
  - `createTaskWorktree(repoPath: string, runId: string, taskId: string, from: string): Promise<{ worktree: string; branch: string }>`
  - `mergeTask(runWorktree: string, branch: string, message: string): Promise<{ ok: true; commit: string } | { ok: false; files: string[] }>` — `merge --no-ff --no-edit -m message`(서명 끔). 충돌이면 `git diff --name-only --diff-filter=U -z`로 파일을 모은 뒤 `merge --abort`. 충돌이 아닌 실패는 던진다
  - `removeTaskWorktree(repoPath: string, runId: string, taskId: string, opts?: { keepBranch?: boolean }): Promise<void>` — `removeRunWorktree`와 같은 순서(링크 끊기 → `worktree remove --force --force` → `prune` → 브랜치 삭제), 폴더 사용 중이면 `FlowError('conflict', WORKTREE_IN_USE)`
  - `keepTaskBranch(repoPath: string, runId: string, taskId: string, round: number): Promise<string>` — 작업 worktree를 브랜치를 남긴 채 지우고 `git branch -m`으로 `flow/<runId>-<taskId>-r<round>`로 바꿔 그 이름을 돌려준다
  - `abortLeftoverMerge(worktree: string): Promise<boolean>` — `MERGE_HEAD`가 있으면 `merge --abort` 하고 `true`
  - `isAncestor(worktree: string, commit: string, of: string): Promise<boolean>`
  - `mergeCommitOf(runWorktree: string, tip: string, since: string): Promise<string | null>` — `since..HEAD`의 합치기 커밋 중 둘째 부모가 `tip`인 것
  - `removeRunWorktree`는 끝에 `flow/<runId>-T<n>`·`flow/<runId>-T<n>-r<m>` 브랜치와 `<runId>-T<n>` worktree도 지운다(이 정확한 모양만, 다른 실행 이름에 닿지 않게)

- [ ] **Step 1: 실패하는 테스트 작성** (실제 git 임시 저장소, 기존 파일의 도우미를 쓴다)
  - `'a task worktree branches off the given commit as a sibling of the run branch'` — 브랜치 이름 `flow/<runId>-T1`, HEAD가 `from`
  - `'mergeTask makes a no-ff merge commit with the given message'` — 결과 커밋의 부모 2개, 제목 `Merge T1: 제목`
  - `'a conflicting merge reports the files and leaves the run worktree clean'` — `{ ok: false, files: ['same.txt'] }`, 이후 `git status --porcelain` 비어 있음, `MERGE_HEAD` 없음
  - `'removeTaskWorktree keeps the target of an ignored link'` — 기존 실행 worktree 테스트와 같은 junction 확인을 작업 worktree에
  - `'keepTaskBranch leaves the commits under -r<round>'` — `flow/<runId>-T2-r1`이 옛 tip을 가리키고 worktree 폴더 없음
  - `'abortLeftoverMerge undoes a merge left in progress'` — 충돌 상태를 직접 만든 뒤 `true`, 다시 부르면 `false`
  - `'mergeCommitOf finds the merge of a task tip'`, `'removeRunWorktree also removes task branches and worktrees of that run only'` — 다른 실행 `<runId>x-T1` 브랜치는 남는다

- [ ] **Step 2: 실행해 실패 확인** — Run: `node --import tsx --import ./test/isolate-home.ts --test test/flow-worktree.test.ts` Expected: FAIL

- [ ] **Step 3: 구현** — 위 Interfaces대로. 링크 끊기·폴더 사용 중 판정은 기존 `unlinkWorktreeLinks`·`folderInUse`를 함께 쓴다

- [ ] **Step 4: 실행해 통과 확인** — 같은 명령 PASS, `npx tsc --noEmit` 0

- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): task worktrees, serialized merges and cleanup of task branches"`

### Task 5: 시작할 작업 고르기 (순수 함수)

의존: Task 1

**Files:**
- Create: `src/flow/schedule.ts`
- Test: `test/flow-schedule.test.ts`

**Interfaces:**
- Consumes: Task 1의 `PlanTask`, `TaskState`, `filesOverlap`, `effectiveDeps`
- Produces:
  - `DEFAULT_MAX_PARALLEL = 3`
  - `pickStartable(tasks: PlanTask[], states: Record<string, TaskState>, maxParallel: number, opts: { includeLimited: boolean }): string[]` — 계획 순서대로 고른다. 후보: 상태가 없거나 `queued`(`includeLimited`면 `limit_wait`도). 의존 작업이 모두 `merged`. 파일을 잡은 작업(`worktree`가 있고 `merged`가 아닌 작업, 자기 자신 제외)이나 이번에 고른 작업과 `filesOverlap`이 `false`. 자리는 `running`·`reviewing` 수 + 고른 수 < `maxParallel`
  - `idleStatus(tasks: PlanTask[], states: Record<string, TaskState>, maxParallel: number): 'done' | 'awaiting' | 'limit_wait' | null` — 모두 `merged` → `'done'`. `running`·`reviewing`·`merge_wait`가 있거나 `pickStartable(..., { includeLimited: false })`가 비어 있지 않으면 `null`. `awaiting`·`failed`가 있으면 `'awaiting'`. `limit_wait`가 있으면 `'limit_wait'`. 그 밖은 `'awaiting'`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `'picks independent tasks in plan order up to maxParallel'` — 파일이 다른 4개, max 3 → `['T1','T2','T3']`
  - `'a task waits until every dependency is merged'`
  - `'a plan without 의존 lines runs in order'` — deps 키 없는 3개 → `['T1']`, T1 merged 뒤 `['T2']`
  - `'a task without 파일 runs alone'` — T1 files 없음 → `['T1']`; T1 running이면 T2(['b'])는 못 고름
  - `'a paused task keeps its files but frees its slot'` — T1 `awaiting`(worktree, ['a']), max 2 → T2(['a']) 제외, T3·T4(['c'],['d']) 중 둘 다 고름
  - `'limited tasks are picked only when asked'`
  - `'idleStatus prefers awaiting over limit_wait and is null while anything can run'`

- [ ] **Step 2: 실행해 실패 확인** — Run: `node --import tsx --import ./test/isolate-home.ts --test test/flow-schedule.test.ts` Expected: FAIL(모듈 없음)

- [ ] **Step 3: 구현** — `src/flow/schedule.ts`에 위 두 함수

- [ ] **Step 4: 실행해 통과 확인** — 같은 명령 PASS, `npx tsc --noEmit` 0

- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): pick startable parallel tasks"`

### Task 6: "동시에" 실행기 — 기본 흐름

의존: Task 2, Task 3, Task 4, Task 5

**Files:**
- Create: `src/flow/parallel.ts`
- Modify: `src/flow/steps.ts`
- Modify: `src/flow/engine.ts`
- Modify: `test/helpers/flow-engine-fixture.ts`
- Test: `test/flow-parallel.test.ts`

**Interfaces:**
- Consumes: Task 3의 `Place`·`commitAttempt`·`reviewTask`·`AgentCall.cwd/lane`, Task 4의 `WorktreeOps` 새 함수, Task 5의 `pickStartable`·`idleStatus`
- Produces:
  - `StepContext`에 `waitChange(): Promise<void>`(다음 알림이나 문맥이 죽을 때 풀림)와 `checkLimit(ai: Ai, model: string, kind: StepKind): Promise<PauseBody | null>`(한도를 읽어 막히면 `limit_wait` 본문). 엔진은 `private notify(runId)`로 살아 있는 문맥의 대기를 모두 푼다
  - `StepOutcome`에 `{ type: 'idle' }`. `applyOutcome`은 같은 쓰기 안에서 `idleStatus`를 다시 계산해 `'awaiting'`이면 단계 `awaiting`·실행 `awaiting`(단계 `pause` 없음, `currentAttemptIds` 지움)으로 두고 `false`, `null`이면 아무것도 쓰지 않고 `true`(다시 실행)
  - `steps.ts`: `export function planTasksOf(run: FlowRun, nodeId: string): PlanTask[]`(지금 `implementStep`의 계획 고르기를 옮김). `implementStep`은 `node.implement?.mode === 'parallel'`이고 반려 메모로 인한 "전부 끝난 뒤 수정"이 아닐 때 작업 반복 대신 `runParallel`을 부른다. 반려 뒤 수정은 지금처럼 실행 worktree에서 하나로 돈다
  - `parallel.ts`: `runParallel(ctx: StepContext, tasks: PlanTask[], context: string): Promise<StepOutcome | null>` — `null`은 모두 합쳐짐
  - 작업 하나: 한도 확인(`checkLimit`, 막히면 worktree 없이 `limit_wait`) → 실행 worktree HEAD에서 작업 worktree 만들기(`headBefore`) → 구현 호출(`cwd`·`lane`=작업 worktree·작업 ID, `threadRef`=작업의 것, 메시지 `flow: <id> <제목>`) → 작업 worktree에서 커밋 → `reviewEach`면 `reviewTask(..., place)` → `merge_wait`. 구현 지시문에는 `# 작업 폴더` 절(이 작업만의 worktree이고 다른 작업이 동시에 돈다는 것, 이 작업의 `파일:`)을 더한다
  - 합치기 대기열(실행마다 하나, 도착 순): `commitsSince(task wt, headBefore)`가 비면 작업 worktree·브랜치를 지우고 `merged`·`empty: true`·사건 `merged_empty`. 아니면 `mergeTask` → 성공이면 작업 worktree·브랜치 삭제, `merged`·`mergeCommit`·`tasksDone`에 추가·사건 `merged`(detail = 합친 커밋 12자). 충돌 처리는 Task 7
  - 작업의 호출이 `fail`이면 노드 `onFail.retry` 횟수까지 그 작업만 다시(`failures` 증가), 넘으면 작업 `failure` 일시정지(`status: 'failed'`). `pause`(권한·종료 미확인)도 작업 일시정지. 작업 일시정지의 `visit`은 `++r.pauseSeq`
  - 재진입(`!ctx.fresh`): `running`·`reviewing` 작업은 `stage`를 지닌 채 `queued`로 돌린다(세부 복구는 Task 8)
  - 단계 일시정지(`pauseStep`)는 살아 있는 문맥의 모든 호출을 끊는다(`dead`, 모든 `controllers` abort)
  - `reworkInPlace`가 구현 단계의 `tasksDone`을 비울 때 `tasks`도 지운다(`taskEvents`는 남김)
  - 구현 요약(`implementationSummary`): "동시에"면 작업마다 `- T1 제목: 합침(커밋 abc, 합친 커밋 def)` | `합침(변경 없음)` | 상태 이름
  - `FakeWorktree`: 실행 worktree의 `head`는 그대로 두고, 작업 worktree는 `taskHeads: Map<path, string>`와 경로별 커밋으로 따로 센다. `createTaskWorktree`(경로 `wt-<runId>-<taskId>`), `mergeTask`(`conflicts: Map<taskId, string[]>`에 있으면 한 번 충돌, 아니면 실행 worktree에 `m<n>` 합치기 커밋), `removeTaskWorktree`·`keepTaskBranch`(호출 기록), `abortLeftoverMerge`(`leftoverMerge` 깃발), `isAncestor`·`mergeCommitOf`(합친 기록에서). `emptyTasks: Set<string>`에 든 작업은 커밋하지 않는다

- [ ] **Step 1: 실패하는 테스트 작성** (`test/flow-parallel.test.ts`, 정의는 `linearDef`로 write(plan)→approve→implement(parallel)→review→report, 계획 텍스트는 테스트마다)
  - `'independent tasks run at once in their own worktrees and merge one by one'` — T1(파일 a)·T2(파일 b)·T3(의존 T1, T2, 파일 c). T1·T2 구현을 `deferred`로 붙잡아 두 호출이 함께 진행 중이고 `req.cwd`가 서로 다른 작업 worktree임을 확인, T3은 둘이 합쳐지기 전에 불리지 않음. 끝에 `tasks` 모두 `merged`, `taskEvents` 종류 `['merged','merged','merged']`, 실행이 다음 단계로 감
  - `'maxParallel caps the calls in flight'` — 독립 4개, max 2 → 동시 구현 호출 최대 2
  - `'a task without 파일 runs alone'`
  - `'a task that changes nothing is merged as empty'` — `emptyTasks` → `empty: true`, 합치기 호출 없음
  - `'per-task review runs in the task worktree on the task diff'` — 리뷰 `req.cwd` = 작업 worktree, 지시문의 변경 범위가 `headBefore..작업 HEAD`
  - `'cancel aborts every running task call and late results write nothing'` — 두 호출 진행 중 `cancel` → 두 `signal` 모두 aborted, 늦은 성공 뒤 커밋·사건·산출물 없음
  - `'a final review rejection after parallel work is fixed once on the run worktree'` — 수정 호출 `cwd` = 실행 worktree, `checkpoint.base` = 그때 실행 HEAD
  - `'the sdd preset still implements tasks one by one'` — 같은 계획을 sdd로 돌리면 동시 호출 1

- [ ] **Step 2: 실행해 실패 확인** — Run: `node --import tsx --import ./test/isolate-home.ts --test test/flow-parallel.test.ts` Expected: FAIL

- [ ] **Step 3: 구현** — 위 Produces대로. `runParallel`의 바깥 반복: 고르기 → 시작 → `merge_wait` 합치기 → 도는 작업이 없으면 `idleStatus`(`'done'`→`null`, `'awaiting'`→`{ type: 'idle' }`, `'limit_wait'`→ 첫 한도 작업의 일시정지 본문으로 `{ type: 'pause' }`) → `Promise.race([...도는 작업, ctx.waitChange()])`. 작업이 끝날 때마다 다음 고르기는 `includeLimited: true`. 문맥이 죽으면(`STALE`) 바로 `{ type: 'stale' }`

- [ ] **Step 4: 실행해 통과 확인** — Run: `npm test` Expected: 전체 PASS. `npx tsc --noEmit` 0

- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): run plan tasks at once in task worktrees and merge them in turn"`

### Task 7: 작업 일시정지와 결정 — 합치기 충돌, 실패, 리뷰 소진

의존: Task 6

**Files:**
- Modify: `src/flow/parallel.ts`
- Modify: `src/flow/engine.ts`
- Modify: `src/flow/steps.ts`
- Modify: `src/hub/flows.ts`
- Test: `test/flow-parallel.test.ts`
- Test: `test/hub-flow.test.ts`

**Interfaces:**
- Consumes: Task 6의 `runParallel`, `notify`, `TaskState`
- Produces:
  - `DecisionInput`에 `taskId?: string`, `action`에 `'rework_task'`. `FlowRun['decisions'][number]`에 `taskId?: string`
  - `resolve(runId, nodeId, action, opts?: { taskId?: string; visit?: number })`. `taskId`가 있으면 `visit` 필수(정수)이고 그 작업 일시정지의 `visit`과 같아야 한다. 다르면 `conflict('정지가 바뀌었음(오래된 화면이거나 이미 처리됨)')`
  - 합치기 충돌: `mergeTask`가 `ok: false` → 작업 `awaiting` + `merge_conflict { files }`, 사건 `conflict`(detail = 파일 목록 `, ` 연결)
  - 결정(`flow_decision`, `taskId` 있음):
    - `rework_task` (merge_conflict만): `status: 'queued'`, `conflictRounds += 1`, `rework: { files }`, `threadRef`·`stage` 지움, `taskRework[id] = { count: 0, extra: 0 }`, 사건 `rework`. 실행기가 그 작업을 시작할 때 `keepTaskBranch(..., conflictRounds)`로 옛 브랜치를 남기고 `keptBranches`·`rework.keptBranch`·`rework.keptBase`(옛 `headBefore`)를 적은 뒤 새 worktree에서 새 대화로 구현. 구현 지시문에 `# 합치기 충돌 뒤 다시 하기` 절: 충돌 파일, 남긴 브랜치 이름, `git diff <keptBase>..<keptBranch>`로 옛 변경을 볼 수 있다는 것, "이미 합쳐진 다른 작업 위에서 이 작업을 다시 한다", 옛 diff(`REVIEW_DIFF_LIMIT`로 자름)
    - `proceed` (review_exhausted): `merge_wait`, `pendingFix` 지움
    - `extra_rework` (review_exhausted): `extra += 1`, `pendingFix = { findings }`, `status: 'queued'`, `stage: 'review'`
    - `release`는 `bad('해제는 실행 전체에서만 할 수 있음')`, 그 밖은 `bad('이 작업 정지에서 할 수 없는 결정')`
  - 처리(`resolve`, `taskId` 있음): `retry`(failure) → 그 작업의 다시 시도 막힘(작업 `retryBlockedReason` 또는 그 lane의 열린 시도)이 있으면 `conflict`, 권한 문제가 있으면 작업을 권한 `failure`로 다시 멈춤, 아니면 `queued`·`failures = 0`. `recheck`(limit_wait) → `queued`. `skip` → `bad('동시에 구현의 작업은 건너뛸 수 없음')`. `abort` → 실행 전체 중단: 살아 있는 문맥을 죽이고 모든 호출을 끊은 뒤 지금의 `abort`와 같이 기록
  - 결정·처리 뒤: 단계가 `awaiting`이면 `running`으로(실행도 `running`) 바꾸고 `wake`, 아니면 `notify`
  - `src/hub/flows.ts`: `DECISION_ACTIONS`에 `'rework_task'`, `decide`의 필드에 `'taskId'`, `resolve` 필드에 `'taskId'`·`'visit'`(`taskId` 없이 `visit`만 오면 `bad('visit은 taskId와 함께만 보냄')`)
  - 보고서(`buildReport`): "동시에" 구현 단계마다 `## 작업: <노드 이름>` 표 `| 작업 | 상태 | 합친 커밋 | 남긴 브랜치 |`, 구현 요약에 `- 합치지 않고 남긴 커밋: <브랜치들>`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `flow-parallel.test.ts`: `'a merge conflict pauses only that task while the others run and merge'` — `conflicts.set('T1', ['same.txt'])`, T2는 합쳐지고, 단계는 그동안 `running`, 다 돈 뒤 단계·실행 `awaiting`, T1 일시정지 `merge_conflict`
  - `'rework_task keeps the old branch and redoes the task on a new thread with the conflict context'` — `keepTaskBranch` 호출(round 1), 새 구현 호출의 `threadRef` 없음, 지시문에 `same.txt`와 `-r1`, 리뷰 뒤 합쳐짐, 보고서에 남긴 브랜치
  - `'a stale visit or a missing taskId visit is refused'`
  - `'abort on a task pause ends the run and cancels running tasks'`
  - `'a failed task pauses alone; retry with its visit runs it again'` — `onFail` 없음, 실패 → 작업 `failed`, 다른 작업 계속, `resolve(..., 'retry', { taskId, visit })` 뒤 합쳐짐
  - `'per-task review exhaustion: proceed merges, extra_rework fixes once more'`
  - `'skip and release are refused on a task pause'`
  - `hub-flow.test.ts`: `'flow_decision carries taskId and resolve needs visit with taskId'` — 쿠키 소켓의 `rework_task`가 엔진에 `taskId`와 함께 닿고, HTTP `resolve`에 `taskId`만 보내면 400

- [ ] **Step 2: 실행해 실패 확인** — Run: `node --import tsx --import ./test/isolate-home.ts --test test/flow-parallel.test.ts test/hub-flow.test.ts` Expected: 새 테스트 FAIL

- [ ] **Step 3: 구현** — 위 Produces대로

- [ ] **Step 4: 실행해 통과 확인** — Run: `npm test` PASS, `npx tsc --noEmit` 0

- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): task-level pauses and decisions for merge conflicts, failures and review exhaustion"`

### Task 8: 한도 대기와 허브 재시작 뒤 작업별 복구

의존: Task 7

**Files:**
- Modify: `src/flow/parallel.ts`
- Modify: `src/flow/engine.ts`
- Test: `test/flow-parallel.test.ts`

**Interfaces:**
- Consumes: Task 4의 `abortLeftoverMerge`·`isAncestor`·`mergeCommitOf`·`removeTaskWorktree`, Task 7의 작업 처리
- Produces:
  - 작업의 리뷰·수정 호출이 한도에 막히면 작업 `limit_wait`(일시정지 `limit_wait`, `stage`는 그대로, `worktree`·파일 잠금 유지). 도는 작업이 없고 남은 것이 한도 대기뿐이면 단계 `limit_wait` 일시정지(Task 6의 `'limit_wait'` 경로). 단계 `recheck` → 재진입 첫 고르기는 `includeLimited: true`이고, 고른 `limit_wait` 작업의 일시정지를 지운다
  - 단계 다시 시도 막기(`retryBlock(run, nodeId)`)는 lane 있는 시도를 빼고 본다. 작업 `retryBlockedReason`·lane의 열린 시도는 그 작업만 막는다
  - `inspect`: lane 시도의 판정 이유는 `s.tasks[lane].retryBlockedReason`에 쓰고(확인되면 지움), `index.lock`은 작업 worktree마다 본다
  - 재진입 복구(`!ctx.fresh`, 시작 전에 한 번): 실행 worktree에 남은 합치기 → `abortLeftoverMerge`. 작업 상태별로 —
    - `running`(stage implement): lane에 종료 미확인 시도 → 작업 `failure`(`retryBlockedReason` 유지). 확인된 `pendingCommit` → 그 작업 worktree에서 커밋 뒤 리뷰로. 그 밖 → `removeTaskWorktree` 뒤 `queued`(worktree·branch·headBefore 지움, 커밋 안 된 변경 버림)
    - `reviewing` → 종료 미확인이면 `failure`, 아니면 `queued` + `stage: 'review'`
    - `merge_wait` → 작업 tip이 실행 HEAD의 조상이면(`isAncestor`) `merged` + `mergeCommitOf` 기록 + 작업 worktree 삭제, 아니면 그대로 합치기
    - `queued`·`awaiting`·`failed`·`limit_wait`·`merged` → 그대로

- [ ] **Step 1: 실패하는 테스트 작성**
  - `'a limit hit in one task review pauses that task while the others go on'` — T1 리뷰 직전 한도 `BUSY_CODEX`, T2 합쳐짐, T1 `limit_wait`, 작업 `recheck`(한도 풂) 뒤 리뷰부터(구현 호출 다시 없음)
  - `'when only limited tasks remain the step waits as limit_wait and a step recheck restarts them'`
  - `'a task blocked by the limit at start gets no worktree'`
  - `'after a restart each task resumes by its state'` — 시드한 실행 파일(running/reviewing/merge_wait/awaiting 섞음) + `fx.restart()` → `recover()` → 단계 `recovery` → `retry`: running은 새 worktree로 다시 구현, reviewing은 리뷰부터, merge_wait는 합침, awaiting은 그대로
  - `'an unconfirmed task attempt blocks only that task'` — `confirmEnded`가 그 lane 핸들에 `'unknown'` → 그 작업만 `failed`, 다른 작업은 진행, 작업 `retry`는 `conflict`, `recheck`로 확인되면 풀림
  - `'a merge left by a restart is aborted and an already merged task is recorded'` — `leftoverMerge` 깃발 → `abortLeftoverMerge` 호출, `isAncestor` 참인 작업은 `merged`·`mergeCommit` 기록, 합치기 다시 안 함

- [ ] **Step 2: 실행해 실패 확인** — Run: `node --import tsx --import ./test/isolate-home.ts --test test/flow-parallel.test.ts` Expected: 새 테스트 FAIL

- [ ] **Step 3: 구현** — 위 Produces대로

- [ ] **Step 4: 실행해 통과 확인** — Run: `npm test` PASS, `npx tsc --noEmit` 0

- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): task-level limit waits and per-task recovery after a restart"`

### Task 9: 화면 — 노드 설정, 실행 막대, 도식, 작업 표·확인 카드, 기록

의존: Task 7

**Files:**
- Modify: `src/dashboard/flow.html`
- Test: `test/dashboard-flow.test.ts`

**Interfaces:**
- Consumes: Task 1의 실행 파일 모양(`tasks`, `taskEvents`, `currentAttemptIds`, `PlanTask.deps/files`), Task 7의 `flow_decision`(`taskId`, `rework_task`)·`resolve`(`taskId`, `visit`)
- Produces (모두 `// --- flow helpers ---` 블록 안, 목업 번호):
  - (1) `formFieldsFor('implement')`에 `'implement.mode'`, "동시에"일 때 `'implement.maxParallel'`. `applyFormValue`: `'implement.mode'`(`'parallel'` → `implement.mode = 'parallel'`, `onFail`이 skip이면 지움 / `'sequential'` → `maxParallel` 지우고, 남은 키가 `mode`뿐이면 `implement` 지움), `'implement.maxParallel'`(2~5, 비우면 지움). `reviewEach`를 켤 때 지금 `mode`를 지킨다. `onFailModes(kind, node)`는 "동시에" 구현이면 `'skip'`을 뺀다. 폼 문구: "방식" 선택(순서대로/동시에), "최대 동시 수(2~5)" 자리 표시 "기본 3"
  - (2) `implementText(node): string` — `'동시에 · 최대 ' + (maxParallel ?? 3)` + (`reviewEach`면 `' · 작업마다 리뷰'`), 순서대로는 지금처럼(`reviewEach`면 `'순서대로 · 작업마다 리뷰'`, 아니면 `''`). `nodeHtml`이 쓴다
  - (3) `taskSummaryText(step, tasks): string` — `'작업 ' + 진행 + '개 진행 · ' + 확인 + '개 확인 필요 · ' + 합침 + '/' + 전체 + ' 합침'`(진행 = running+reviewing, 확인 = awaiting+failed+limit_wait). 실행 막대가 지금 노드가 "동시에" 구현일 때 덧붙인다
  - (4) `graphStatus(step): string` — 단계가 `running`인데 작업 일시정지가 있으면 `'awaiting'`, 아니면 지금 계산 그대로. 도식 그리기(지금 2279행 부근)가 쓴다
  - (5)(6) `taskRows(run, nodeId): Array<{ id, title, deps, status, attempts }>` — 계획 작업 순서, 의존은 `deps`(없으면 `'앞 작업'`, `[]`면 `'없음'`), 상태 이름 `{ queued: '대기', running: '진행', reviewing: '리뷰', merge_wait: '합치기 대기', merged: '합침', awaiting: '확인 대기', failed: '실패', limit_wait: '한도 대기' }`(`empty`면 `'합침(변경 없음)'`), 시도 = 그 lane 시도 수. `taskPauseActions(run, step, taskId)` — `merge_conflict`: `AI 재작업`(decision `rework_task`)·`중단`(resolve `abort`) / `failure`: `다시 시도`(resolve `retry`, 작업 막힘 이유가 있으면 막힘)·`중단` / `review_exhausted`: `진행`·`한 번 더`·`중단` / `limit_wait`: `다시 확인`·`중단`. 버튼은 `taskId`와 그 일시정지 `visit`을 함께 보낸다(`sendDecision`의 `extra`, `resolve` 본문). 구현 노드를 고른 옆 패널: 확인 카드(충돌 파일 목록, 지적 등)를 위에 모으고 그 아래 작업 표
  - (7) `runHistory`에 `taskEvents` 줄: `작업 T3 합침`, `작업 T3 합침(변경 없음)`, `작업 T2 합치기 충돌: same.txt`, `작업 T2 AI 재작업`
  - (8) `tasksHtml`: `deps`나 `files`가 있으면 `<div class="why">의존: T1, T2 · 파일: a.ts, b.ts</div>`(`[]`은 `없음`), 둘 다 없으면 지금 그대로
  - `openAttempts`: "이전 실행에서 남음" 판정을 `currentAttemptIds`(옛 `currentAttemptId`도 읽음) 기준으로

- [ ] **Step 1: 실패하는 테스트 작성** (`loadHelpers`로)
  - `'the implement form switches mode, keeps reviewEach and drops skip for parallel'`
  - `'node box and run bar texts for a parallel implementation'` — `implementText` = `'동시에 · 최대 3 · 작업마다 리뷰'`, `taskSummaryText` = `'작업 2개 진행 · 1개 확인 필요 · 2/6 합침'`
  - `'a running step with a paused task draws as awaiting'`
  - `'task rows and task pause actions carry taskId and visit'`
  - `'run history lists merges and conflicts in time order'`
  - `'the approval task list shows 의존 and 파일'`
  - `'an attempt in currentAttemptIds is not a leftover'` — 함께 도는 두 시도는 경고하지 않음, 옛 `currentAttemptId` 실행도 같음

- [ ] **Step 2: 실행해 실패 확인** — Run: `node --import tsx --import ./test/isolate-home.ts --test test/dashboard-flow.test.ts` Expected: 새 테스트 FAIL

- [ ] **Step 3: 구현** — 배치는 목업을 따른다(카드는 `box attn`, 표는 기존 `tasks` 표 모양). 인라인 스크립트 문법 오류가 없게 `vm.Script`로 블록 전체를 읽는 기존 테스트가 통과해야 한다

- [ ] **Step 4: 실행해 통과 확인** — Run: `npm test` PASS, `npx tsc --noEmit` 0

- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): parallel implement settings, task table, task pause cards and history"`

### Task 10: 실제 git으로 끝까지 — flow 방식 프리셋

의존: Task 8, Task 9

**Files:**
- Modify: `test/flow-e2e.test.ts`

**Interfaces:**
- Consumes: 앞 작업 전체(허브 HTTP·쿠키 소켓, 프리셋 `flow`, 실제 `worktree.ts`)

- [ ] **Step 1: 테스트 작성** — `'flow preset runs tasks at once on real git, merges them and reworks a conflict after a cookie-only decision'`:
  - 계획: T1(`파일: t1.txt`, `의존: 없음`), T2(`파일: t2.txt`, `의존: 없음`, 그러나 가짜 구현은 `shared.txt`의 같은 줄도 고침), T3(`의존: T1, T2`, `파일: t3.txt`). T1도 `shared.txt`의 같은 줄을 고쳐 둘째 합치기가 충돌하게 한다
  - 가짜 구현은 `req.cwd`에 파일을 쓴다. T1·T2 구현이 함께 진행 중인 순간이 있었음을 기록
  - 확인: 둘째 작업이 `merge_conflict`로 멈추고 실행 worktree `git status`가 깨끗함 → 쿠키 소켓 `flow_decision { action: 'rework_task', taskId, visit }` → 재작업 지시문에 `shared.txt`·`-r1` → 합쳐짐 → T3 → 최종 리뷰 → 보고
  - 끝 상태: 실행 브랜치에 `Merge T1: `·`Merge T2: `·`Merge T3: ` 합치기 커밋, `flow/<runId>-T1`~`T3` 브랜치와 작업 worktree 폴더 없음, `flow/<runId>-T<n>-r1`은 남음, 원본 저장소 지문(`snapshotRepo`) 그대로. 정리(`cleanup`) 뒤 `-r1` 브랜치도 없음
- [ ] **Step 2: 실행** — Run: `node --import tsx --import ./test/isolate-home.ts --test test/flow-e2e.test.ts` Expected: PASS. 실패하면 원인을 앞 작업 파일에서 고치고(그 파일을 Files에 더해 보고) 다시 돌린다
- [ ] **Step 3: 전체 확인** — Run: `npm test`, `npx tsc --noEmit` Expected: 모두 통과
- [ ] **Step 4: 커밋** — `git commit -m "test(flow): end-to-end parallel implementation with a merge conflict on real git"`
