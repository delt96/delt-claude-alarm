# 설계·계획 검토 (2단계) 구현계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 검토 단계를 대화·작성 뒤에도 놓고 여러 AI가 동시에 검토하게 한다. 웹에서 "내 작업 방식"을 설계부터 최종 검토까지 만들어 실제로 돌린다.

**Architecture:** 새 단계 종류를 만들지 않고 `review` 노드를 넓힌다(볼 것, 추가 검토자, 선택이 된 되돌릴 단계). 엔진은 "작업물"(대화·작성·구현의 산출물)과 "검토 결과"를 구분해, 승인 대상·다음 단계 입력·구현할 작업을 작업물에서 고른다. 동시 검토는 작업 리뷰가 쓰는 `reviewRound`를 함께 쓴다.

**Tech Stack:** TypeScript(ESM, tsup), `node:test` + tsx, `src/dashboard/flow.html` 인라인 스크립트.

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-22-흐름을-웹에서-끝까지-돌리기-설계.md`의 "만드는 순서" 2단계와 "검토와 대화 단계에서 더 정한 것". 엔진 세부 규칙은 같은 폴더 `2026-12-21-흐름-구성-자유화-설계.md`의 "검토 노드 (묶음 2)"와 R1~R6, R11. 두 문서가 다르면 앞 문서가 우선한다.

**목업:** [단계 모양과 편집 화면](2026-12-22-flow-web-editing-mockup.html), [전체 화면 v2](2026-12-22-flow-whole-mockup.html)의 A(검토 단계 설정 칸). 둘 다 확정됐다. 목업에 없는 새 요소는 D9의 두 가지뿐이다.

## Global Constraints

- 기준 코드: `main` 57980d3(1.19.0). 그 전 버전에서 저장한 흐름과 실행 기록이 그대로 열린다. 옛 흐름의 동작은 "옛 흐름에서 달라지는 것"에 적은 것만 달라진다
- 지휘자는 사람 확인을 대신 통과시키지 않는다. 되돌릴 단계가 없는 검토의 지적은 지휘자가 판정하지 않는다(검토 호출이 실패했을 때의 다음 수는 다른 단계처럼 지휘자가 정한다)
- 검토자는 파일을 쓰지 않는다(`writes: false`). 답은 지금의 `REVIEW_SCHEMA` 그대로다
- 검토자는 1~4명, 검토자마다 모델 목록 1~5개. 되돌림 횟수는 0~5, 기본 2
- 검토자가 모두 끝나야 판정한다. 일부만으로 통과시키지 않는다
- 이번에 하지 않는 것: 세션 화면과 알림(3단계), 명령·도구 작업·저장소별 문서 폴더(4단계), "테스트·반영 승인"이 테스트 문서 대신 구현 결과를 보여 주는 것(4단계)
- Flow 화면 문구는 한국어다. 주석은 영어로, 코드에서 역추론할 수 없는 것만. 새 의존 패키지 없음
- 테스트에서 실제 `codex`·`claude`·`agy`를 실행하지 않는다. 허브를 띄우는 확인은 HOME을 격리하고 7900 포트를 쓰지 않는다. 프로세스는 자기 PID만 종료한다
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`, `npx tsc --noEmit`
- 커밋은 그 작업의 Files에 적은 파일만 이름으로 `git add`한다. 이 계획은 브랜치의 첫 커밋에 넣는다

## Review Focus

- 검토가 되돌릴 단계를 지움: "결과만 넘기기"로 말없이 바뀌지 않고, 다시 고를 때까지 저장이 막힌다 (Task 5)
- 계획만 고쳐 다시 검토함(커밋이 없어 HEAD가 같음): 지난 검토 결과를 다시 쓰지 않고 새 계획을 검토한다 (Task 3)
- 검토자 4명 중 한 명만 실패하거나 한도에 걸림: 다시 시도하면 그 한 명만 다시 부른다 (Task 3)
- 구현 계획 없이 설계 → 검토 → 구현: 검토 결과가 아니라 설계를 구현한다 (Task 2)
- AI의 첫 말이 실패하거나 그 사이 허브가 재시작됨: 다시 시도하면 첫 말을 한 번만 남기고 대화가 이어진다 (Task 4)

## 설계에서 더 정한 것

| 번호 | 정한 것 | 이유 |
|---|---|---|
| D1 | 첫 검토자는 지금처럼 `roles`에, 나머지는 `review.more: RoleList[]`에 둔다 | 저장된 흐름과 실행 기록을 바꾸지 않아도 되고, `roles`를 읽는 곳이 그대로 돈다 |
| D2 | `review.target`이 없으면 앞에 구현이 있을 때 `diff`, 없으면 `artifact`다. 화면에서 새로 만드는 검토는 값을 적는다 | 옛 검토는 모두 구현 뒤에 있어 지금처럼 코드 변경을 본다(R6) |
| D3 | 되돌릴 단계가 없음 = `reject` 선도 `review.reworkTo`도 없음. 화면에서 되돌릴 단계를 지우면 끊긴 선을 남겨 저장이 막히게 한다 | "일부러 없앰"과 "잃어버림"을 구분한다. 1단계의 D8과 같은 생각이다 |
| D4 | 새 검토의 처음 값은 가장 가까운 앞 작업 단계(대화·작성·구현)로 정한다. 구현이면 `diff`, 아니면 `artifact`. 작성·구현이면 그 단계로 되돌리고, 대화면 되돌리지 않는다 | 목표 표의 설계 검토, 계획 검토, 최종 검토와 같다 |
| D5 | 검토가 찾은 자료는 따로 칸을 두지 않고 지적의 `detail`과 `file`에 적게 한다 | 응답 형식을 바꾸지 않고 다음 단계에 넘어간다 |
| D6 | "AI가 먼저 시작"은 `chat.aiStarts?: boolean`. 값이 없으면 앞 산출물이 있거나 검토가 되돌렸을 때 켜진 것으로 본다. `false`면 언제나 사용자가 먼저 말한다 | R5. 사람이 반려한 첫 대화 단계는 지금처럼 사용자를 기다린다 |
| D7 | 사람이 반려해 다시 돌 때도 그 구간에 있는 검토의 되돌림 횟수는 이어서 센다 | 지금 동작이다(`reworkInPlace`). 횟수를 다 쓰면 지휘자나 사람이 정한다 |
| D8 | 다시 쓰는 단계가 새 대화로 시작하면 자기가 지난번에 쓴 문서도 입력에 넣는다 | 한도 때문에 다른 모델로 넘어가면 고칠 문서를 모른 채 새로 쓴다 |
| D9 | 목업에 없던 것: 대화 단계 설정의 "AI가 먼저 시작" 체크, 승인 칸의 "검토 결과" 줄 | 설계 본문에는 있고 목업에는 그리지 않은 것이다 |

### 옛 흐름에서 달라지는 것

- 앞에 산출물이 있는 대화 단계는 AI가 먼저 말한다(설계에서 정함)
- 검토 뒤의 사람 확인은 검토 결과가 아니라 작업물을 승인 대상으로 보여 준다(설계에서 정함)
- 검토 바로 뒤의 작성·대화 단계는 검토 결과와 함께 작업물 본문도 받는다
- 구현 계획 없이 검토 바로 뒤에 오는 구현(반복 포함)은 검토 결과가 아니라 그 앞의 작업물을 할 일과 성공 목표로 삼는다. 검토 결과는 참고 자료로 받는다

## 파일 구조

| 파일 | 책임 |
|---|---|
| `src/flow/types.ts`, `roles.ts`, `catalog.ts`, `definition.ts`, `def-store.ts` | 검토·대화 설정의 모양, 저장, 검사 |
| `src/flow/steps.ts` | 작업물 고르기, 검토 실행, AI가 먼저 시작 |
| `src/flow/loop.ts` | 반복의 성공 목표를 작업물에서 읽음 |
| `src/flow/engine.ts` | 되돌릴 수 있는 종류, 되돌릴 때 검토 결과 비우기, 건너뛰기 검사 |
| `src/dashboard/flow.html` | 검토·대화 설정 칸, 단계 띠의 글, 승인 칸 |

## 작업 순서

1 → 2 → 3 → 4가 차례다(2~4가 모두 `steps.ts`를 고친다). 5는 1 뒤, 6은 3과 5 뒤, 7은 모두 끝난 뒤다. 5는 2~4와 동시에 할 수 있다.

---

### Task 1: 검토와 대화 설정의 모양과 검사

의존: 없음

**Files:**
- Modify: `src/flow/types.ts`, `src/flow/roles.ts`(`roleLists`), `src/flow/catalog.ts`(`isStoredNode`), `src/flow/definition.ts`, `src/flow/def-store.ts`(`applyRejectTargets`), `src/flow/steps.ts`(`reviewStep` 한 곳)
- Test: `test/flow-definition.test.ts`, `test/flow-roles.test.ts`, `test/flow-def-store-prepare.test.ts`, `test/flow-def-store-write.test.ts`, `test/flow-catalog.test.ts`, `test/flow-steps.test.ts`, `test/hub-flow.test.ts`

**Interfaces:**
- Produces:
  - `StepNode.review?: { maxRework?: number; reworkTo?: string; target?: ReviewTarget; more?: RoleList[] }`, `type ReviewTarget = 'artifact' | 'diff'`
  - `StepNode.chat?: { aiStarts?: boolean }`
  - `reviewersOf(node: StepNode): RoleList[]`(`roles.ts`): `[nodeRoles(node), ...(node.review?.more ?? [])]`
  - `reviewTargetOf(def: FlowDefinition, node: StepNode): ReviewTarget`(`definition.ts`): D2
  - `DefErrorCode`에 `'review_without_work'`
- 검사 규칙:
  - `target`이 `diff`면 앞에 구현이 있어야 한다(`review_without_implement`). `artifact`면 앞에 대화·작성·구현이 있어야 한다(`review_without_work`)
  - 되돌릴 단계는 앞쪽의 대화·작성·구현(`bad_reject`). 선과 `reworkTo`가 둘 다 없으면 통과. 하나만 있으면 지금처럼 `reject_mismatch`이고, 선만 있을 때는 `missing_field`도 그대로 낸다. `reworkTo`가 공백뿐이면 지금처럼 `missing_field`
  - `review.more`는 3개까지(`bad_value`). 각 목록은 `roleLists`에 `review.more[i]` 경로로 더해 크기와 모델을 함께 검사한다
  - `isStoredNode`가 모양을 먼저 본다: `review`와 `chat`은 있으면 객체, `review.reworkTo`는 있으면 글자, `review.target`은 두 값 중 하나, `review.more`는 배열이고 항목마다 `isStoredRoleList` 통과, `chat.aiStarts`는 있으면 불리언. 어긋나면 지금의 모양 오류(400)로 거절하고 500이 나지 않는다. 개수 한도는 그 뒤 `validateDefinition`이 본다. 저장 요청에서 선이 `reworkTo`를 정하는 지금 처리는 그대로다
- 저장: 선이 없는 검토는 `reworkTo` 키를 지우고, `review`가 빈 객체가 되면 키째 지운다. 선이 있으면 지금처럼 선의 값을 쓴다
- `reviewStep`은 `reworkTo`가 없으면 결과를 저장한 뒤 바로 `DONE`을 돌려준다(지휘자를 부르지 않는다). 나머지 실행 변경은 Task 3이다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a review may follow a chat or a plan and may go back to it', () => {
  for (const kind of ['chat', 'write'] as const) {
    const def = definition([step('work', kind), { ...step('review', 'review'), review: { reworkTo: 'work' } }],
      [reject('review', 'work')]);
    assert.equal(validateDefinition(def, { mode: 'template' }).ok, true);
  }
});
test('a review without a step to go back to is accepted', () => {
  assert.equal(validateDefinition(definition([step('chat', 'chat'), step('review', 'review')]), { mode: 'template' }).ok, true);
});
```

  - `'what a review looks at decides what must come before it'`: `[review, chat]`은 `review_without_work`, `[chat, review(target: 'diff')]`은 `review_without_implement`
  - `'a review without a target reads the changes only after an implementation'`: `reviewTargetOf`가 `[chat, review]`에서 `artifact`, `[chat, implement, write, review]`에서 `diff`, 적힌 값이 있으면 그 값
  - `'every reviewer is checked'`: `more`가 4개면 `bad_value`, 빈 목록이 있으면 `bad_value`, 허용하지 않은 모델이면 `checkRunnable`의 `combo`가 그 모델이다
  - `'saving a review without a reject line drops its target'`: `reworkTo: 'gone'`을 보내도 저장된 노드에 키가 없다. 다시 읽어도 통과한다
  - `'more reviewers, the target and aiStarts survive a save'`, `'a wrong target or aiStarts is refused'`, `'a malformed review or chat is refused before it is read'`(`review: null`, `more: {}`, `more: [null]`, `more: [[null]]`, `chat: []`를 저장과 카탈로그 읽기에서)
  - `'a review with no step to go back to hands its findings on'`(`test/flow-steps.test.ts`): 지휘자가 있는 흐름에서 `reject` 답이 와도 단계가 `done`이고 지휘자 호출이 0회다
- [ ] **Step 2: 실행해 실패 확인** — 위 파일. Expected: `review_without_implement`와 `bad_reject`로 FAIL
- [ ] **Step 3: 구현** — 뜻이 바뀐 기존 테스트만 고친다: `flow-definition` 105·132·136행, `flow-def-store-prepare` 155행, `flow-def-store-write` 332행, `hub-flow` 896·971행(되돌릴 단계가 없는 검토를 거절하던 것). `hub-flow`와 `def-store-write`는 다른 잘못(예: 담당이 없는 단계)으로 바꿔 400과 오류 모양을 계속 확인한다
- [ ] **Step 4: 실행해 통과 확인** — 위 파일과 `test/flow-steps.test.ts` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): let a review follow a chat or a plan, with more reviewers and an optional rework target"`

### Task 2: 작업물과 검토 결과 구분

의존: Task 1

**Files:**
- Modify: `src/flow/steps.ts`(`inputText`·`approveStep`·`planTasksOf`), `src/flow/loop.ts`(`goalOf`), `src/flow/engine.ts`(`skipRefusal`), `src/flow/types.ts`(승인 대기)
- Test: `test/flow-steps.test.ts`, `test/flow-engine.test.ts`, `test/flow-loop.test.ts`

**Interfaces:**
- Consumes: `reviewTargetOf`
- Produces(`steps.ts`):
  - `workBefore(run: FlowRun, nodeId: string): ArtifactRecord | null`: `activeBefore` 가운데 검토 단계의 것이 아닌 마지막 산출물. 검토 결과뿐이면 `null`이다(검토 결과를 작업물로 대신 쓰지 않는다). `prior`와 보고는 작업물로 본다
  - `reviewsSince(run: FlowRun, nodeId: string): ArtifactRecord[]`: 그 작업물 뒤에 나온 검토 산출물, 단계 순서
  - 승인 대기에 `reviews?: string[]`(검토 산출물 id. 없으면 키를 두지 않는다)
- 규칙:
  - `inputText`의 "직전 산출물"은 `workBefore`다. 그 뒤에 `# 검토 결과: <이름> v<n>` 제목으로 `reviewsSince`의 본문을 모두 붙인다. 모든 본문을 넣는 구현 단계는 그대로다
  - `approveStep`의 승인 대상, `planTasksOf`에서 계획이 없을 때의 본문, `goalOf`의 산출물은 `workBefore`. `null`이면 차례로 지금의 `승인할 산출물이 없음` 실패, `run.instruction`, 지금의 목표 없음 처리다. `inputText`는 "직전 산출물" 없이 검토 결과만 붙인다
  - `skipRefusal`: 다음이 사람 확인이면 건너뛰는 단계의 것이 아닌 작업물이 있어야 한다. 다음이 검토면 `diff`는 지금 검사 그대로, `artifact`는 사람 확인과 같은 검사이고 이유는 `건너뛰면 다음 검토 단계가 볼 산출물이 없어짐`

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('approve: the plan is what a person approves, with the review next to it', async (t) => {
  const fx = setup(t, { defs: [linearDef('reviewed', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'check', kind: 'review', ai: 'codex' },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'implement', kind: 'implement', ai: 'codex' },
  ], [['approve', 'plan']])] });
  const run = await fx.start({ defId: 'reviewed' });
  await fx.pauseOf(run.id, 'approve');
  const pause = fx.pause(run.id);
  assert.ok(pause.kind === 'approve');
  assert.equal(pause.artifactId, 'plan-v1');
  assert.deepEqual(pause.reviews, ['check-v1']);
  assert.deepEqual(pause.tasks?.map((x) => x.id), ['T1', 'T2']);
});
```

  - `'the step after a review gets the work and every review of it'`: 설계 → 검토 A → 검토 B → 작성 → 작성의 입력에 설계 본문과 두 검토 본문이 있다
  - `'without a plan the design is built, not its review'`: 설계 → 검토 → 구현 → 구현의 작업 절에 설계 본문이 있고, 검토 본문은 작업 절에 없다
  - `'a loop takes its goal from the design behind a review'`: 검토 본문에 `## 성공 목표`가 있어도 설계의 것을 쓴다
  - `'approve: without a review nothing else is shown'`: `reviews` 키가 없다
  - `'a step cannot be skipped when the next review would have nothing to read'`: 첫 작성 단계가 실패한 뒤 건너뛰기를 거절하고 위 이유가 나온다. 앞에 설계가 있으면 건너뛸 수 있다. 다음이 사람 확인이고 앞에 검토 결과만 남으면 거절한다
  - `'review results alone are not work'`: 살아 있는 산출물이 검토뿐인 실행에서 `workBefore`가 `null`이고 승인 단계가 `승인할 산출물이 없음`으로 실패한다
- [ ] **Step 2: 실행해 실패 확인** — Expected: `artifactId`가 `check-v1`이라 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인** — 위 파일과 `flow-parallel`·`flow-e2e` PASS
- [ ] **Step 5: 커밋** — `git commit -m "fix(flow): approve and build the work itself, not the review of it"`

### Task 3: 문서 검토, 동시 검토, 앞 단계로 되돌리기

의존: Task 2

**Files:**
- Modify: `src/flow/steps.ts`(`reviewRound`·`reviewStep`·`reviewDoc`·`BRIEF_HEAD`), `src/flow/engine.ts`(`decideNow` 두 곳, `reworkInPlace`), `src/flow/types.ts`(`ArtifactRecord`)
- Test: `test/flow-steps.test.ts`, `test/flow-engine.test.ts`, `test/helpers/flow-engine-fixture.ts`(필요하면)

**Interfaces:**
- Consumes: `reviewersOf`, `reviewTargetOf`, `workBefore`
- Produces:
  - `ArtifactRecord.review?: { verdict: 'pass' | 'reject'; findings: number; by: string[] }`: 검토 산출물에만 있다. `by`는 실제로 답한 모델(`roleLabel`). `writeArtifact`가 이 값을 받아 기록한다
  - `reviewRound(ctx, key: string, reviewers, scope, head, brief, place: Place, taskId?: string)`: `key`는 작업 id, 검토 단계는 `''`. 작업 리뷰의 동작은 그대로다
- 규칙:
  - 검토 단계는 검토자가 한 명이어도 `reviewRound`를 쓴다. `head`는 `diff`면 `<HEAD>:<검토자에게 보낼 diff 글의 sha256 앞 16자>`(커밋되지 않은 변경도 diff에 들어가므로 HEAD만으로는 같은 입력인지 알 수 없다), `artifact`면 `artifact:<산출물 id>`
  - `artifact` 검토의 브리프: 새 머리말 `BRIEF_HEAD.reviewDoc` = `검토 단계다. 아래 문서를 검토한다. 필요하면 저장소를 읽어 빠진 것, 틀린 것, 서로 맞지 않는 것을 찾는다. 파일을 만들거나 고치지 않는다.`, 그다음 `inputText`, `REVIEW_FORMAT`, 마지막 줄 `다음 단계에 필요한 자료를 찾았으면 detail에 내용과 출처를 적는다.` diff와 커밋 목록은 넣지 않고 git도 부르지 않는다. 작업물이 없으면 `검토할 산출물이 없음`으로 실패한다
  - `diff` 검토의 브리프는 지금 그대로다
  - 결과는 `mergeVerdicts`로 합친다. 지휘자가 있거나 검토자가 둘 이상이면 지적에 id와 검토자를 붙이고, 지휘자 없이 한 명이면 문서 모양이 지금과 같다. 둘 이상이면 문서에 검토자마다 판정 한 줄을 적는다
  - 되돌릴 단계가 있을 때만 판정한다: 지휘자가 있고 지적이 있으면 `judgeFindings`(`where`에 단계 이름과 검토 대상 파일 경로), 없으면 하나라도 `reject`면 반려
  - `decideNow`의 `extra_rework`와 `rule_findings`(작업 밖)는 `['chat', 'write', 'implement']`로 되돌릴 수 있다
  - `reworkInPlace`는 구간에 있는 검토 단계의 `reviewRounds`를 지운다
  - 종료를 확인하지 못한 검토자 호출이 있으면, 다른 검토자가 한도에 걸렸어도 검토 단계는 `limit_wait`가 아니라 실패로 멈춘다. 그래서 지금의 다시 시도 차단(`retryBlock`)과 해제(실행을 끝냄)가 그대로 적용된다. 종료가 확인되면 다시 시도할 수 있고, 끝난 검토자의 결과는 남는다. 작업 리뷰의 순서(한도 먼저)는 그대로다
  - 이번 방문의 검토 산출물은 하나만 살아 있다. 결과를 저장한 뒤 지휘자를 기다리다 재시작하거나 다시 시도할 때, 같은 결과면 이미 있는 산출물을 쓰고 새로 만들지 않는다. 결과가 달라졌으면 새 버전을 만들고 앞의 것을 비활성으로 바꾼다. 되돌아와 다시 검토하면 새 버전이다
  - 검토 단계의 호출 기록은 작업 리뷰처럼 `role: 'review'`다. `flow-engine` 237행의 마지막 `'-'`만 `'review'`로 고친다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
const PLAN_REVIEW = linearDef('plan-review', [
  { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
  { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'plan', more: [[{ ai: 'claude' }]] } },
  { id: 'implement', kind: 'implement', ai: 'codex' },
], [['check', 'plan']]);
const finding = (title: string) => ({ severity: 'important', title, detail: 'd', file: null });

test('review: a rejected plan is written again with the findings, then reviewed again', async (t) => {
  const fx = setup(t, { defs: [PLAN_REVIEW] });
  let reviews = 0;
  fx.agent.script = (_req, role) => {
    if (role !== 'review') return undefined;
    reviews += 1;
    return { structured: reviews === 1 ? { verdict: 'reject', findings: [finding('빠진 작업')] } : { verdict: 'pass', findings: [] } };
  };
  const run = await fx.start({ defId: 'plan-review' });
  const done = await fx.until(run.id, (r) => r.status === 'done');
  assert.equal(reviews, 4);
  assert.equal(done.steps.check.reworkCount, 1);
  const plans = fx.agent.calls.filter((c) => roleOf(c) === 'plan');
  assert.equal(plans.length, 2);
  assert.match(plans[1].brief, /빠진 작업/);
  assert.deepEqual(done.artifacts.filter((a) => a.nodeId === 'plan').map((a) => a.active), [false, true]);
});
```

  - `'review: reviewers run at the same time and all must answer'`: 두 호출이 모두 시작된 뒤에야 답을 풀어 준다. 하나만 끝났을 때 단계는 `running`이다
  - `'review: a retry calls only the reviewer that failed'`: 둘째가 실패 → 다시 시도 → 첫째 호출은 모두 1회. 한도 대기 뒤 `recheck`, 허브 재시작 뒤 다시 시도도 같다
  - `'review: a retry after the worktree changed asks every reviewer again'`: 한 명만 답한 뒤 HEAD는 그대로 두고 파일을 바꾸면 모두 다시 부른다
  - `'review: a reviewer whose last call may still run stops the step as a failure, not a limit wait'`: 셋 중 하나는 끝나고, 하나는 한도, 하나는 종료 미확인 실패 → 실패로 멈추고 다시 시도가 거절되며 호출 수가 그대로다. 종료가 확인된 뒤 다시 시도하면 끝난 하나를 뺀 둘만 부른다
  - `'review: a restart while the conductor rules keeps one review document'`: 산출물 저장 뒤 지휘자를 기다리다 재시작 → 살아 있는 검토 산출물 1개, 승인의 `reviews` 1개
  - `'review: a document review reads the document and no changes'`: 브리프가 `BRIEF_HEAD.reviewDoc`로 시작하고 계획 본문이 있고 `DIFF`와 `# 커밋`이 없다. `writes`가 false. 검토 단계에서 `headOf`·`diffSince`·`commitsSince`가 불리면 던지게 해도 끝난다
  - `'review: the conductor rules the findings of every reviewer'`: 지적 id `F1`·`F2`와 두 모델 이름이 물음에 있다. 하나만 `fix`면 그 지적만 계획 단계로 간다. `ask`면 `conductor_ask`로 멈추고, 사람이 고침을 고르면 계획 단계로 되돌아간다
  - `'review: past the limit a person can send a plan back once more or go on'`: `maxRework: 0` → `review_exhausted`. `extra_rework`는 계획 단계로, `proceed`는 구현으로
  - `'review: a design review can go back to the chat'`: 대화 단계가 다시 열리고 `run.current`가 그 단계다
  - `'review: the record says who reviewed and how it ended'`: `artifact.review`가 `{ verdict: 'reject', findings: 1, by: ['codex-m high', 'claude-m low'] }`
- [ ] **Step 2: 실행해 실패 확인** — Expected: 검토 호출이 회차마다 1회뿐이라 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인** — `flow-steps`·`flow-engine`·`flow-parallel`·`flow-conductor`·`flow-e2e` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): review designs and plans with several reviewers and send them back"`

### Task 4: AI가 먼저 시작, 다시 쓸 때 지난 문서 넣기

의존: Task 3

**Files:**
- Modify: `src/flow/steps.ts`(`chatStep`·`writeStep`)
- Test: `test/flow-steps.test.ts`

**Interfaces:**
- Produces: `aiStarts(run: FlowRun, node: StepNode): boolean` = `node.chat?.aiStarts ?? (activeBefore(run, node.id).length > 0 || reworkNotes(run, node.id).some((d) => d.action !== 'reject'))`
- 규칙:
  - `aiStarts`이고, 이번 방문(`startedAt` 이후)에 이 단계의 메시지가 없고, 살아 있는 `confirm`이 없으면 AI를 먼저 부른다. `ctx.fresh`로 가리지 않는다(다시 시도와 재시작 뒤에도 같은 판단이어야 한다). 지난 방문의 마지막 메시지가 사용자의 것이어도 이 판단이 먼저다
  - 답할 사용자 메시지도 이번 방문의 것만 본다. `aiStarts`가 꺼진 단계가 다시 열리면 지난 방문의 메시지에 답하지 않고 사용자를 기다리며, 새 메시지 없이 확정하면 바로 정리한다. 지난 메시지는 새 대화의 `지금까지의 대화`에만 쓴다
  - 첫 말의 브리프: `BRIEF_HEAD.chat`, `inputText`(반려 의견 포함), 새 대화면 지난 대화와 지난 문서, 마지막에 `# 첫 말\n앞 산출물, 검토 결과, 반려 의견을 읽고 먼저 말한다. 사용자가 정해야 할 것을 묻고, 이미 정해진 것은 다시 묻지 않는다.`
  - 답은 지금의 대화 답과 같게 기록하고 `chat` 대기로 멈춘다. 이번 방문에 AI가 먼저 말했고 같은 대화를 이으면, 사용자의 첫 메시지에 앞 입력을 다시 붙이지 않는다
  - D8: `writeStep`과 대화 정리 호출은 새 대화로 시작하고 이 단계의 지난 산출물이 있으면 `# 이 단계에서 지난번에 쓴 문서`로 본문을 넣는다. 계획 형식 글은 지금처럼 브리프의 맨 끝이다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('chat: after a design review the AI speaks first, with the design and the findings', async (t) => {
  const fx = setup(t, { defs: [linearDef('design', [
    { id: 'chat', kind: 'chat', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex' },
    { id: 'settle', kind: 'chat', ai: 'claude' },
  ])] });
  fx.agent.script = (_req, role) => role === 'review'
    ? { structured: { verdict: 'reject', findings: [{ severity: 'minor', title: '저장 위치가 없음', detail: 'd', file: null }] } } : undefined;
  const run = await fx.start({ defId: 'design' });
  await fx.confirmChat(run.id);
  const waiting = await fx.until(run.id, (r) => r.steps.settle.pause?.kind === 'chat');
  assert.deepEqual(waiting.chat.filter((m) => m.nodeId === 'settle').map((m) => m.role), ['ai']);
  const brief = fx.agent.calls.at(-1)!.brief;
  assert.match(brief, /대화 요약/);
  assert.match(brief, /저장 위치가 없음/);
});
```

  - `'chat: the first step of an old flow still waits for the user'`: 호출 0회로 `chat` 대기. `aiStarts: true`면 1회, 둘째 대화 단계라도 `aiStarts: false`면 0회
  - `'chat: a failed first message is tried again and kept once'`: 첫 말이 실패 → 다시 시도 → `settle`의 AI 메시지 1개. 첫 말 도중 `engine.stop()` 뒤 `restart()`해 다시 시도해도 1개
  - `'chat: a review that sends the design back makes the AI open the talk'`: 값이 없는 첫 대화 단계에서 검토가 되돌리면 AI가 지적을 들고 먼저 말한다. 사람이 반려하면 지금처럼 기다린다
  - `'chat: an old unanswered message is not answered on a later visit'`: `aiStarts: false`인 대화에서 답이 실패 → 건너뜀 → 승인에서 반려 → 호출 없이 기다린다. 바로 확정하면 정리 호출 하나만 있다
  - `'chat: the input is not sent twice in one conversation'`: 첫 말 뒤 같은 대화의 사용자 메시지 브리프는 메시지 본문뿐이다
  - `'write: another model gets the last version to fix'`: 되돌아온 계획 단계의 첫 모델이 한도에 걸려 다음 모델이 새 대화로 쓸 때 지난 계획 본문과 지적이 모두 있다. 같은 대화를 이으면 지난 본문이 없다
- [ ] **Step 2: 실행해 실패 확인** — Expected: `settle`에 메시지가 없어 FAIL
- [ ] **Step 3: 구현** — 둘째 대화 단계가 있는 기존 테스트가 깨지면 이 규칙 때문인지 확인하고, 그럴 때만 `aiStarts: false`를 적는다
- [ ] **Step 4: 실행해 통과 확인** — `flow-steps`·`flow-engine`·`flow-e2e`·`hub-flow` PASS
- [ ] **Step 5: 커밋** — `git commit -m "feat(flow): let the AI open a chat step that follows other work"`

### Task 5: 편집 화면

의존: Task 1

**Files:**
- Modify: `src/dashboard/flow.html`
- Test: `test/dashboard-flow.test.ts`

**Interfaces:**
- Produces(helpers 구역): `reviewersOf(node)`, `reviewTargetOf(def, node)`, `addReviewer(node)`, `removeReviewer(node, i)`(0번을 지우면 `more[0]`이 `roles`가 된다. 한 명이면 그대로), `applyRoles`의 `review.more[i]` 경로
- 바뀌는 도우미:
  - `reworkTargets`: 검토도 앞쪽 대화·작성·구현
  - `insertStep`: D4
  - `chainEdges`: 양 끝이 남은 `reject`에 더해, 검토에서 나가는 선은 대상이 지워져도 남긴다. `reservedNodes`는 끊긴 선의 대상 id도 넣는다(새 단계가 그 id를 받아 저절로 이어지지 않게)
  - `reworkProblem`: 검토에 선이 없으면 ''. 선의 대상이 없으면 `되돌릴 단계를 고르세요`. 뒤로 간 경우는 지금 문구 그대로
  - `reworkNote`: 선이 없는 검토는 `결과를 다음 단계로`
  - `stepRoleText`: 검토자가 둘 이상이면 `Opus, Neon, Sol, Astra 동시`(`roleModelText`)
  - `newNode`: 대화는 `chat: { aiStarts: true }`로 만든다
- 화면 규칙:
  - 검토 단계의 칸 순서: 이름, 검토자, 검토할 것, 고칠 것이 있으면, 되돌림 횟수, 지시문, 실패 시. 다른 단계의 순서는 그대로다
  - 검토자마다 모델 목록과 `✕`, 아래에 `+ 검토자`(4명이면 끔). 둘 이상이고 되돌릴 단계가 있으면, 지휘자가 있을 때 `지적은 지휘자가 모아 판정합니다`, 없을 때 `한 명이라도 반려하면 되돌립니다`
  - `검토할 것`: `앞 단계 결과 (<가장 가까운 앞 작업 단계 이름>)`, `이 실행의 코드 변경 전체`(앞에 구현이 없으면 끔)
  - `고칠 것이 있으면`의 맨 위 항목은 `되돌리지 않고 다음 단계에 결과 넘기기`. 이 항목을 고르면 되돌림 횟수를 숨긴다. 끊긴 선이면 `지운 단계`를 고른 상태로 보이고 아래에 빨간 글
  - 대화 단계에 체크 `AI가 먼저 시작`. 값이 없으면 앞에 산출물을 내는 단계(사람 확인이 아닌 모든 종류)가 있을 때 켜진 것으로 보이고, 아래에 `정하지 않음: 앞 단계의 결과가 있으면 AI가 먼저 시작합니다`를 적는다(건너뛴 단계나 이전 산출물로 시작한 실행은 편집 화면에서 알 수 없다). 누르기 전에는 "저장 안 됨"이 되지 않는다
  - 오류 글: `review_without_work` = `검토 앞에 대화, 작성, 구현 단계가 있어야 합니다`. `review_without_implement` = `코드 변경을 검토하려면 앞에 구현 단계가 있어야 합니다`. `bad_reject`에서 "사람 확인은 대화·문서 작성도 가능"을 빼고 `앞에 있는 대화, 작성, 구현 단계만 고를 수 있습니다`로 고친다. `unknown_endpoint` = `되돌릴 단계가 지워졌습니다. 다시 고르세요`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `'a new review fits what comes before it'`: 대화 뒤 → `artifact`, 선 없음. 작성 뒤 → `artifact`, 작성으로. 구현 뒤 → `diff`, 구현으로. 작성 → 사람 확인 → 새 검토 → 작성으로
  - `'removing the step a review goes back to keeps asking until one is picked'`: `reworkProblem`이 문구를 주고, `editSaveBody`를 `prepareEntry`에 넣으면 거절된다. 같은 종류의 새 단계를 넣어도 id가 달라 이어지지 않는다. `setRework(…, null)` 뒤에는 저장된다
  - `'the first reviewer can be removed while others remain'`, `'a fifth reviewer cannot be added'`
  - `'a step with several reviewers names them all'`, `'a review that only hands on says so'`
  - `'an old chat step opens clean and shows the start it will use'`: 값이 없는 첫 대화는 꺼짐, 둘째 대화는 켜짐, `isDirty` false. 보고 뒤의 대화도 켜짐. 값이 없을 때만 `정하지 않음` 글이 있다. 끄면 `aiStarts: false`가 저장 본문에 있다
  - `'the count is hidden when nothing goes back'`, `'code changes cannot be picked before an implementation'`
  - `'the whole working style can be built by clicking'`(`loadFlowPage`): 새 흐름에서 Task 7의 표를 화면 조작만으로 만들고, 저장 본문을 `prepareEntry`와 `validateDefinition`에 통과시켜 표와 비교한다
- [ ] **Step 2: 실행해 실패 확인** — Expected: `reviewersOf`가 없어 FAIL
- [ ] **Step 3: 구현** — 뜻이 바뀐 기존 확인만 고친다: `dashboard-flow` 1028행(선이 없는 검토가 저장을 막던 것. 이제 통과하고, 끊긴 선만 막는다)과 2841행(`reworkTargets`에 앞쪽 대화·작성도 있음)과 2854행(고르기에 `plan`이 있음). `implement`가 고른 상태인 것은 계속 확인한다. 검토자 줄은 `reviewTabHtml`의 작업 리뷰 검토자 줄과 같은 모양과 이벤트 연결을 쓴다
- [ ] **Step 4: 실행해 통과 확인** — `dashboard-flow`·`dashboard-flow-markdown` PASS
- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): set reviewers, what they read and where work goes back"`

### Task 6: 실행 기록 화면

의존: Task 3, 5

**Files:**
- Modify: `src/dashboard/flow.html`(`pauseHtml`·`skipRefusal`·`settingsRows`·`limitKindFor`), `src/flow/engine.ts`(`skipRefusal` 문구 한 줄)
- Test: `test/dashboard-flow.test.ts`, `test/flow-engine.test.ts`

**Interfaces:**
- Consumes: 승인 대기의 `reviews`, `ArtifactRecord.review`, `reviewersOf`, `reviewTargetOf`
- 화면 규칙:
  - 승인 칸의 제목은 `사람 확인 — <작업 단계 이름> v<n>`. 산출물 보기 아래에 `검토 결과`: 검토마다 `<단계 이름> · 통과|반려 · 지적 <n>건 · <모델들>`과 `보기`. `reviews`가 없으면 이 줄을 만들지 않는다. `artifact.review`가 없는 옛 검토 산출물은 `<단계 이름> v<n>`과 `보기`만 보인다. `보기`는 지금의 산출물 미리보기를 쓴다
  - `skipRefusal`은 엔진과 같은 판단과 같은 문구다. 지금 다른 문구(`다음 검토 단계 앞에 완료된 구현이 없어짐`)도 엔진 쪽을 이 문구로 맞춘다(`src/flow/engine.ts` 한 줄)
  - 단계 정보에 검토자마다 한 줄, `검토할 것`, 되돌릴 단계(`없음(결과를 다음 단계로)`), 대화는 `AI가 먼저 시작`(`켜짐`, `꺼짐`, 값이 없으면 `앞 단계의 결과가 있으면`)
  - 한도 표시는 모든 검토자의 AI를 센다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `'the approval shows the plan and sums up its reviews'`: 위 형식의 글이 있고, `보기`를 누르면 검토 산출물을 읽는다. 승인 요청의 `artifactVersion`은 계획의 것이다
  - `'an approval saved before reviews were listed still opens'`: `reviews`와 `artifact.review`가 없는 실행. 옛 검토가 끝난 뒤 새 버전에서 승인이 만들어진 실행(`reviews`는 있고 `artifact.review`는 없음)도 열리고 `보기`가 된다
  - `'the page refuses a skip for the same reason as the hub'`: 같은 실행 상태를 두 쪽에 넣어 문구를 비교한다(`artifact` 검토 앞, `diff` 검토 앞, 사람 확인 앞)
  - `'review names and models are escaped'`
- [ ] **Step 2: 실행해 실패 확인** — Expected: `검토 결과`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인** — `npm test` 전체 PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋** — `git commit -m "feat(dashboard): show the reviews next to what a person approves"`

### Task 7: "내 작업 방식"을 화면으로 만들어 돌리기

의존: Task 4, 6

**Files:**
- Modify: `README.md`(Flow 설명에 검토를 설계·계획 뒤에도 놓을 수 있다는 문장), `test/flow-e2e.test.ts`
- 확인용 허브와 저장소는 스크래치패드에 둔다(커밋하지 않는다)

만들 흐름(설계의 목표 표에서 최종 검토까지):

| 큰 단계 | 단계 | 종류 | 담당 | 설정 |
|---|---|---|---|---|
| 설계 | 설계 계획 | 대화 | Neon xhigh | AI가 먼저 시작 |
| | 설계 검토 | 검토 | Astra high | 앞 단계 결과, 되돌리지 않음 |
| | 설계 확정 | 대화 | Neon high | AI가 먼저 시작 |
| 계획 | 구현 계획 | 작성 | Opus xhigh | 구현계획으로 쓰기 |
| | 계획 검토 | 검토 | Sol xhigh | 앞 단계 결과, 구현 계획으로, 2회 |
| | 계획 승인 | 사람 확인 | | 구현 계획으로 |
| 구현 | 구현 | 구현 | 등급별 | 동시에, 최대 3개 |
| | 최종 검토 | 검토 | Opus high, Neon high, Sol high, Astra high | 코드 변경 전체, 구현으로, 2회 |

- 지휘자 Neon medium, 결정하고 바로 진행. 등급 규칙은 위에서부터 상(파일 3개 이상 또는 의존 2개 이상), 하(파일 1개이고 의존 0개), 나머지 중
- 하: Haiku medium → Helium medium → Terra medium. 중: Sonnet high → Opus medium → Sol medium → Helium high. 상: Opus high → Sol high → Neon high
- 작업 리뷰 Opus high와 Sol high. 수정 1~3회 같은 대화, 4~5회 "하" 목록. 재검토 Opus medium → Sonnet high

- [ ] **Step 1: HTTP로 끝까지 도는 테스트** — `'a design and a plan are reviewed before anything is built'`: 가짜 AI로 위 흐름의 뼈대(8단계, 검토자 4명 포함)를 저장하고 시작한다. 계획 검토가 한 번 반려 → 계획 v2 승인 → 구현 → 최종 검토 4명 → 완료. 두 대화의 확정은 HTTP 확정 요청으로, 계획 승인은 지금 테스트가 쓰는 쿠키 인증 WebSocket의 `flow_decision`으로 보낸다. 가짜 지휘자는 첫 계획 검토의 지적에 `fix`로 답하게 적는다(`FakeAgent`의 기본값은 빈 판정이라 사람에게 멈춘다). 계획 승인 전에는 쓰기 호출이 0회이고, 승인 대상이 구현 계획 단계의 산출물 v2(id와 버전 모두)이고, `reviews`에는 둘째 계획 검토만 있고, 원래 저장소의 파일이 그대로다. Run: `test/flow-e2e.test.ts` Expected: PASS(앞 작업이 맞으면 바로 통과한다. 실패하면 원인 작업으로 돌아간다)
- [ ] **Step 2: README 수정**(영어)
- [ ] **Step 3: 격리한 허브에서 화면 확인** — 띄우는 방법은 [1단계 계획](2026-12-22-flow-web-editing.md) Task 8 Step 2와 같다. ego-browser로 다음을 본다
  - 위 표를 설정 파일을 열지 않고 화면으로만 만들어 저장하고, 새로고침 뒤 같은지 본다
  - 폭 1440과 390, 어두운 테마와 밝은 테마에서 검토자 4명의 설정 칸과 단계 띠가 잘리지 않는다
  - 되돌릴 단계를 지우면 이유가 보이고 저장이 막힌다
  - 1.19.0에서 만든 모양의 흐름을 열면 "저장 안 됨"이 없다
- [ ] **Step 4: 실제 AI로 한 번 실행** — 위 흐름의 사본에서 모델을 가장 가벼운 것(haiku low, `gpt-6.1-terra` low, Helium low)으로 바꾸고, 임시 저장소에 "README에 한 줄 더하기"를 요청한다. 설계 확정에서 AI가 검토 결과를 들고 먼저 말하는지, 계획 승인이 계획과 검토 요약을 보이는지, 최종 검토 4명이 동시에 도는지, 고른 모델과 일한 모델이 같은지 본다. 시작 전에 세 AI의 한도를 확인하고, Gemini 한도가 모자라면 그 담당을 바꾼 뒤 확인하지 못한 것으로 적는다. 사용량을 쓰는 단계는 이것뿐이다
- [ ] **Step 5: 정리와 커밋** — 띄운 허브만 자기 PID로 끄고 임시 worktree와 폴더를 지운다. `git commit -m "test(flow): run the reviewed design and plan flow end to end"`

배포는 이 계획에 넣지 않는다. 병합한 뒤 사용자에게 묻는다. 설계의 2단계 완료 기준(이 PC에 "내 작업 방식"을 화면으로 만들어 저장)은 배포 뒤에 채워지므로, 그때까지 설계 문서에 남은 확인으로 적는다. 배포하면 상시 허브에서 화면으로 "내 작업 방식"을 만들어 저장하는 것과 원래 모델로 돌리는 것을 테스트 문서로 남긴다.
