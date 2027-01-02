# 재검토 범위와 횟수 처리 구현 계획 (요청 대비 결과 1번 배포)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 재검토가 정해진 횟수 안에 끝나고, 고치지 못한 지적은 사라지지 않고 승인 화면에 나오며, 다시 시도하는 AI가 앞선 실패의 이유를 받는다.

**Architecture:** 지적에 `why`(재검토에서 찾은 이유)를, 남겨 둔 지적 기록(`RuledFinding`)에 `left`(아직 아무도 정하지 않음)를 더한다. 횟수를 다 쓴 검토는 멈추지 않고 남은 지적을 `left`로 저장한 뒤 승인까지 간다. 승인 화면, 구현 브리프, 보고서는 이 기록을 읽기만 한다.

**Tech Stack:** TypeScript(ESM, Node), 브라우저 ES 모듈(묶지 않음), `node:test` + tsx, happy-dom. 새 패키지 없음.

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2027-01-02-작업-루틴-요청-대비-결과-설계.md`의 2절 전체, 3절의 "다시 시도할 때 이유 전달", "만드는 순서" 1번. 1절, 3절의 질문 화면, 4절은 이 계획에 없다.

## Global Constraints

- "내 작업 방식"의 단계, 담당 모델, 검토 횟수를 바꾸지 않는다. `MAX_CONDUCTOR_EXTRA = 1`도 그대로다
- 고친 것만 보는 작업별 재확인(`recheckBrief`)은 바꾸지 않는다
- 새 칸은 모두 선택 항목이다. 칸이 없는 옛 실행 파일을 열고 이어서 진행할 수 있어야 한다
- 종류(`why`)가 없는 지적은 지금처럼 반려할 수 있는 지적으로 다룬다
- 브라우저 JS에 옮겨 적은 규칙에는 원본 파일을 적는 주석을 달고, 두 결과가 같은지 테스트한다
- 화면 문구는 한국어와 영어를 함께 넣는다(`strings.js`, `APPROVAL_TEXT`). 브리프와 엔진 오류는 한국어만 쓴다. AI가 쓴 글은 모두 escape한다
- 코드 주석은 영어로, 코드만 보고 알 수 없는 것만 쓴다
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 타입 확인: `npx tsc --noEmit`. 전체 테스트는 Task 6에서만 돌린다
- 상시 허브(7900 포트)를 건드리지 않는다. 원격 push, npm 배포, 허브 재시작은 사용자에게 따로 묻는다

## 설계에서 더 정한 것

| 정한 것 | 이유 |
|---|---|
| 남은 지적은 새 목록이 아니라 `ruled`의 `keep` 항목에 `left: true`로 둔다 | R 번호, 중복 방지, "고치기로 하면 목록에서 빼기"가 이미 이 기록으로 움직인다 |
| `left` 항목은 지휘자에게 "이미 두기로 한 지적"으로 보여 주지 않는다 | 아무도 두기로 정하지 않았다. 같은 지적이 다시 나오면 자동으로 묻히면 안 된다 |
| 한 번 더 고칠지는 정지를 만들지 않고 검토 단계 안에서 지휘자에게 묻는다 | 정지를 만들면 곧 넘어갈 일인데도 "멈췄습니다" 알림이 사용자에게 간다 |
| 지휘자가 `ask`로 판정한 지적이 있으면 한 번 더 고치지 않고 승인으로 간다 | 사용자의 답이 있어야 고칠 수 있다 |
| 횟수를 새로 세는 것은 0으로 되돌리지 않고 `reworkExtra = reworkCount`로 한다 | `job.ts`의 AI 작업 단계가 이미 쓰는 방법이다. 0으로 되돌리면 회차 번호가 겹친다 |
| 승인 화면에서 글로 반려하면 `left` 지적도 되돌아간 단계에 함께 전한다 | 사용자는 화면에서 본 지적이 같이 고쳐진다고 생각한다 |
| 지휘자가 다시 시도를 고른 이유는 재개하는 쓰기에서 함께 저장한다 | 지휘자 기록은 작업이 재개된 뒤에 쓰여서 브리프가 먼저 만들어질 수 있다 |

## Review Focus

- 재검토 답에 `why`가 없거나 모르는 값: 답을 실패로 하지 않고 반려할 수 있는 지적으로 다룬다 (Task 1)
- 재검토자가 반려라고 했지만 지적이 모두 `other`이거나 하나도 없음: 통과하고, 빈 지적으로 되돌아가지 않는다 (Task 1)
- 사용자가 "그대로 반영"을 고른 남은 지적: 다음 바퀴에서 허브가 다시 올리지 않는다 (Task 3)
- 저장소가 여럿이고 지적의 파일이 어느 저장소 것인지 모름: 저장소 이름 없이 보여 주고 `: 제목`처럼 깨지지 않는다 (Task 3)
- 커밋 전 검사가 계속 거절함: 다시 시도할 때마다 AI가 이유를 받고, 이미 만든 변경은 지워지지 않는다 (Task 5)

## 작업 순서

1 → 2 → 3 → 4 → 5 → 6. Task 3과 4는 `approval-message.ts`와 `strings.js`를, Task 4와 5는 `steps.ts`와 `parallel.ts`를 함께 고치므로 동시에 하지 않는다.

---

### Task 1: 재검토에서 반려할 수 있는 지적을 좁힌다

**Files:**
- Create: `src/flow/recheck.ts`
- Modify: `src/flow/types.ts`(`ReviewFinding`, `Ruling`), `src/flow/steps.ts`(`REVIEW_SCHEMA`, `formatFor`, `parseReview`, `reviewRound`, `judgeFindings`, `ruleReview`, 검토 브리프 네 곳), `src/flow/job-review.ts`, `src/flow/kept.ts`(`FIRST_LINE`), `src/flow/conductor.ts`
- Test: `test/flow-recheck.test.ts`(새 파일), `test/flow-conductor.test.ts`, `test/flow-kept.test.ts`

**Interfaces (Produces):**

```ts
// types.ts
export type FindingWhy = 'unfixed' | 'caused' | 'danger' | 'ask' | 'other';
// ReviewFinding에 why?: FindingWhy, Ruling에 why?: 'danger' | 'ask'

// recheck.ts
export const LATE_REASON = '첫 검토 뒤에 찾은 것';
export function isRecheck(run: FlowRun, nodeId: string, taskId?: string): boolean;
export const isLate = (finding: ReviewFinding): boolean => finding.why === 'other';
export const RECHECK_RULES: string; // 브리프에 넣는 종류 설명과 답 형식
```

`isRecheck`의 규칙:
- 작업(`taskId`): `taskRework[taskId].count > 0`
- AI 작업 단계의 병합 검토: `step.ruled`에 `fix` 항목이 있다
- 검토 단계: 이 단계가 범위에 드는 마지막 되돌리기 결정을 찾는다(`reworkTo`가 이 단계보다 앞이고 `nodeId`가 이 단계이거나 뒤). 없으면 첫 검토다. 문서 검토는 그 결정의 `nodeId`가 이 단계 자신일 때만 재검토다. 변경 검토는 `reworkTo`가 구현 단계이거나 그 뒤일 때만 재검토다

- [ ] **Step 1: `isRecheck` 테스트를 쓴다.** 루틴은 `plan(write) → review(문서) → approve → implement → final(변경) → accept(approve)`

```ts
test('a review that sent its own work back looks again', ...)
// review가 plan으로 반려 → isRecheck(run,'review') === true
test('a plan the person rejected is reviewed as new', ...)
// review 반려 뒤 approve에서 plan으로 반려 → 'review' false
test('changes the person rejected are looked at again, those of a new plan are not', ...)
// accept → implement: 'final' true / accept → plan: 'final' false
test('a task is looked at again after its first fix', ...)
// taskRework.T1.count 0 → false, 1 → true
test('an old run without decisions is a first review', ...) // false
```

- [ ] **Step 2: 돌려서 실패를 확인한다.** `node --import tsx --import ./test/isolate-home.ts --test test/flow-recheck.test.ts` → `Cannot find module '../src/flow/recheck.js'`
- [ ] **Step 3: `isRecheck`를 구현하고 통과를 확인한다**
- [ ] **Step 4: 답 형식 테스트를 쓴다**

```ts
test('why is read where it is known and left out where it is not', () => {
  const one = (why: unknown) => parseReview({ verdict: 'reject', findings: [{ severity: 'minor', title: 'a', detail: 'b', file: null, why }] })!.findings[0];
  assert.equal(one('caused').why, 'caused');
  for (const why of [undefined, null, 'later', 3]) assert.equal('why' in one(why), false);
});
// 브리프: 첫 검토에는 RECHECK_RULES가 없고, 문서·변경·작업 전체 재검토·병합 검토의 재검토에는 있다. recheckBrief에는 없다
```

- [ ] **Step 5: 형식과 브리프를 구현한다.** 재검토는 `why`가 필수인 스키마(Codex 때문에 모든 칸이 `required`)를 쓴다. `reviewRound`가 스키마를 인자로 받는다. `FIRST_LINE`의 "전체를 다시 검토한다"는 그대로 둔다. `RECHECK_RULES`의 본문:

```text
# 재검토에서 반려할 수 있는 것
전체를 읽되, 지적마다 why를 적는다. 새로 찾은 문제라도 아래 넷에 들지 않으면 other다.
- unfixed: 고치기로 한 지적이 고쳐지지 않았다
- caused: 고치면서 바뀐 부분 때문에 생겼다
- danger: 보안 문제, 데이터 손실, 승인하지 않은 일이 실행되는 문제다
- ask: 작업 지시에서 요청한 것이 되지 않게 한다
- other: 그 밖에 새로 찾은 것이다. 이것만 있으면 verdict는 pass다
```

- [ ] **Step 6: 판정 테스트를 쓴다.** 가짜 AI로 검토 단계를 끝까지 돌린다

```ts
test('only other findings pass, also when the reviewer rejects', ...)
// 지휘자 없음, 2회차 {reject, [other minor, other important]} → steps.review.status 'done', reworkCount 1,
// ruled 2건 모두 action 'keep', reason LATE_REASON, by '검토자'
test('a rejection without findings passes the second time', ...) // 2회차 {reject, []} → 'done'
test('one danger sends it back with the others let be', ...)
// 2회차 {reject, [danger, other]} → reworkCount 2, fix는 danger 1건만
test('minor others are not asked of the conductor', ...)
// 2회차 [other minor] → 'findings' 물음 수가 늘지 않음, ruled keep, by '지휘자'
test('the conductor can name an important other a danger, and nothing else makes it a fix', ...)
// [other important] + ruling {action:'fix', why:'danger'} → 되돌아감 / {action:'fix', why:''} → keep으로 저장하고 'done'
test('a finding without a kind can still be sent back', ...)
```

- [ ] **Step 7: 판정을 구현한다.** `ruleReview`가 재검토일 때만:
  - 지휘자 없음: 반려할 것 = `!isLate`인 지적. 하나도 없으면 `fix: null`. `isLate`는 `keep`으로 저장한다
  - 지휘자 있음: 사소한 `isLate`는 지휘자에게 보내지 않고 `{action:'keep', reason: LATE_REASON}` 판정을 만들어 나머지와 합친다(정지에도 함께 들어가므로 사용자가 바꿀 수 있다). 물을 것이 없으면 지휘자를 부르지 않는다
  - 지휘자 답의 `why`가 `danger`나 `ask`면 지적의 `why`를 그 값으로 바꾼다. 바뀌지 않은 `isLate`의 `fix`와 `ask`는 `keep`으로 바꾼다
  - 지휘자의 `findings` 스키마와 `FORMAT.findings`에 `why`(문자열, 해당 없으면 빈 문자열)를 더한다. 답에 없으면 빈 문자열로 읽는다(`sameAs`와 같은 방식)
- [ ] **Step 8: 세 테스트 파일과 `flow-repeat-review`, `flow-steps`, `flow-job-review-rounds`, `repeat-findings-e2e`를 돌려 통과를 확인한다.** 타입 확인도 한다
- [ ] **Step 9: 커밋.** `feat(flow): a review that looks again sends back only what it may`

---

### Task 2: 횟수를 다 쓰면 묻지 않고 승인으로 간다

**Files:**
- Modify: `src/flow/types.ts`(`RuledFinding.left?: true`, `StepState.extraFrom?: number`), `src/flow/job-rules.ts`, `src/flow/kept.ts`, `src/flow/steps.ts`(`reviewStep`, `ruleReview`), `src/flow/conductor.ts`, `src/flow/engine.ts`(`nextChoices`, `reworkInPlace`)
- Test: `test/flow-exhausted.test.ts`(새 파일), `test/flow-rules.test.ts`, `test/flow-kept.test.ts`

**Interfaces:**
- Consumes: `isLate`, `ReviewFinding.why` (Task 1)
- Produces:

```ts
// job-rules.ts: 횟수를 다 쓴 검토가 묻지 않고 넘어갈 곳
export function carriesTo(def: FlowDefinition, reviewId: string): 'plan' | 'push' | null;
// conductor.ts: 사용자가 마지막으로 반려한 뒤 지휘자가 더 허용한 횟수. nextChoices도 이것을 쓴다
export const MAX_CONDUCTOR_EXTRA = 1;
export function conductorExtras(run: FlowRun, nodeId: string, taskId?: string): number;
// kept.ts: RuledItem에 left?: true를 더하고 saveRulings가 저장한다
export const leftOf = (step: StepState | undefined): RuledFinding[]; // left인 keep 항목
```

`carriesTo`: 문서 검토는 검토하는 문서를 쓴 단계가 `write.plan`이고, 뒤에서 처음 나오는 대화·작성·구현·승인 단계가 승인이면 `'plan'`. 변경 검토는 뒤에서 처음 나오는 구현·AI 작업 단계가 push하지 않는 AI 작업이고, `retestJobBefore`가 그 단계인 push 승인이 있으면 `'push'`. 나머지는 `null`

- [ ] **Step 1: `carriesTo` 테스트를 쓰고 실패를 확인한 뒤 구현한다**

```ts
// "내 작업 방식"과 같은 모양: chat > review > chat-2 > write(plan) > review-2 > approve > implement > review-3 > job > approve-2 > job-2(push)
// review → null, review-2 → 'plan', review-3 → 'push'
// 프리셋 sdd의 final-review → null / 합치기 단계 없이 바로 push 승인 → null / 계획 승인이 없는 루틴의 계획 검토 → null
```

- [ ] **Step 2: 횟수 테스트를 쓴다**

```ts
test('a plan review out of rounds goes to the approval without a stop', ...)
// 지휘자 없음, maxRework 2, 계속 danger → approve 정지까지 감. review_exhausted 정지가 한 번도 없음. leftOf(review) 1건, by '검토자'
test('the conductor may allow one more round, then it goes on', ...)
// 답 extra_rework → 한 번 더 고침. 다음 소진에서는 'review_exhausted' 물음 없이 승인
test('proceed is not offered, and an answer that cannot be read goes on', ...)
// 물음에 '- proceed:'가 없음. 답 'proceed', 형식 오류, 한도 → 모두 승인으로 가고 지적은 left
test('a conductor that only gives opinions leaves every new finding', ...) // autoProceed false → conductor_ask 정지 없음
test('a question at the last round goes to the approval with its reason', ...)
// 마지막 회차 ruling 'ask' → 정지 없음, left.reason === 지휘자의 질문
test('a question with rounds left still stops', ...) // conductor_ask 정지
test('a critical late finding of a passed final review is left', ...) // 'push'일 때만 left: true, 통과한 검토에서도
test('elsewhere the review still stops', ...) // carriesTo null → review_exhausted 정지, proceed 선택지 있음
test('after a rejection of the person the rounds and the extra are counted anew', ...)
// 2회 소진 → 승인에서 반려 → 다시 2번 고칠 수 있고 지휘자의 extra_rework도 다시 한 번
```

- [ ] **Step 3: 구현한다**
  - `reviewStep`은 `ruleReview`를 부르기 전에 `carry` = 횟수를 다 씀 && `carriesTo !== null`을 정해 넘긴다. `carry`면 `ruleReview`는 정지를 돌려주지 않는다
  - `carry`일 때 `left`가 되는 것: 지휘자의 `fix`와 `ask`. 의견만 내는 설정이나 판정 실패면 새 지적 전부(반복된 지적과 사소한 `isLate`는 빼고)
  - `fix`만 있고 `ask`가 없고 `autoProceed !== false`이고 `conductorExtras < MAX_CONDUCTOR_EXTRA`이면 `ctx.consult('review_exhausted', …)`로 묻는다. 선택지는 `extra_rework`("한 번 더 고침")와 `to_approval`("남은 지적을 승인 화면에 올리고 넘어감")이다. `extra_rework`면 `rework` 결과의 `save`에서 `reworkExtra += 1`을 한다. 나머지는 모두 `done`이다
  - `reworkInPlace`에서 `action === 'reject'`이면 범위 안의 검토·AI 작업 단계마다 `reworkExtra = reworkCount`, `extraFrom = conductor.log.length`를 적는다. 다시 시작하는 구현 단계는 `taskRework = {}`로 비운다
  - 같은 반려에서 `left` 항목은 `action: 'fix'`로 바꾼다(다음 검토자가 "고치기로 한 지적"으로 받아 확인한다). 계획부터 다시 하는 경우는 지금처럼 `ruled`를 지운다
  - `judgeSection`과 `judgeFindings`의 `known`에서 `left`를 뺀다. `earlierSection`은 `left`를 "그대로 두기로 한 지적"이 아니라 `## 고치지 못하고 남은 지적` 아래에 적는다. 보고서의 `ruledAt`은 "고치지 못하고 남음"으로 적는다
- [ ] **Step 4: 새 테스트와 `flow-conductor`, `flow-engine`, `flow-e2e`, `flow-repeat-review`를 돌린다.** 소진 정지를 기대하던 기존 테스트 가운데 `carriesTo`가 `null`이 아닌 루틴만 새 동작으로 고친다
- [ ] **Step 5: 커밋.** `feat(flow): a review out of rounds takes what is left to the approval`

---

### Task 3: 최종 검토에서 남은 지적을 push 승인의 "지금 정할 것"에 올린다

**Files:**
- Modify: `src/flow/push-decisions.ts`, `src/flow/job.ts`(`letBeSection`), `src/flow/types.ts`(`JobDecision.ruled.left?: true`), `src/dashboard/js/flow-model.js`, `src/dashboard/js/run-push-approval.js`, `src/dashboard/js/strings.js`, `src/hub/approval-message.ts`
- Test: `test/flow-push-decisions.test.ts`, `test/flow-push-choices.test.ts`, `test/dashboard-push-decisions.test.ts`, `test/approval-message.test.ts`

**Interfaces:**
- Consumes: `leftOf`, `RuledFinding.left` (Task 2)
- Produces:

```ts
/** What the reviews left that none of the named decisions takes up. The first one gets the number D<from + 1>. */
export function leftDecisions(run: FlowRun, nodeId: string, named: JobDecision[]): JobDecision[];
```

허브가 만든 항목: `title` = 지적 제목, `impact` = 지적 내용, `recommend: 'fix'`, `why: '검토에서 고치지 못하고 남은 문제입니다.'`, `ref` = R 번호, `ruled` = `{ by, reason, nodeId, keptId, left: true }`. `repoId`는 저장소가 하나면 그 이름이고, 여럿이면 `file`의 첫 경로가 참여 저장소 이름일 때만 그 이름, 아니면 빈 문자열이다

- [ ] **Step 1: 테스트를 쓴다**

```ts
test('what a review left is to decide even when the AI does not name it', ...) // decisions [] → items 1건, ref 'R1', recommend 'fix'
test('a left finding the AI named is not added again', ...) // ref 'R1' → 1건, title은 AI의 글, ruled.left true
test('a left finding the person keeps is not raised again', ...)
// 승인 화면에서 keep을 고르고 다른 항목 fix로 반려 → 다음 바퀴에서 그 항목 없음, ruled.by '사람', left 없음
test('a finding of no known repository has no name before it', ...)
// 저장소 2개, file null → repoId '' → 대시보드와 텔레그램 제목이 지적 제목과 같음
test('a skipped test step tells what was left', ...) // skippedDecisions에 포함. TS와 flow-model.js 결과가 같음
```

- [ ] **Step 2: 실패를 확인하고 구현한다**
  - `settleDecisions`가 AI의 항목 뒤에 `leftDecisions`를 붙인다. `skippedDecisions`도 같은 함수를 쓰고, 단계가 답 없이 건너뛰어졌어도 남은 지적을 돌려준다. `flow-model.js`의 같은 이름 함수에도 옮긴다
  - 승인과 반려 모두에서 `keep`으로 고른 `left` 항목은 `left`를 지우고 `by: '사람'`으로 바꾼다. `dropKept` 옆에 `keepChosen(run, chosen)`을 두고 `decideNow`의 두 경우에서 부른다. 반려에서는 `reworkInPlace`보다 먼저 불러야 `fix`로 바뀌지 않는다
  - `letBeSection`은 `left`를 `# 고치지 못하고 남은 지적`으로 나눠 적고, 첫 줄에 "모두 decisions에 올린다. 제목과 겪는 일은 사용자가 읽는 말로 다시 쓰고 ref에 번호를 적는다."를 둔다
  - 저장소 이름은 `run.repos && repoId`일 때만 붙인다(`decideHtml`, `noticedRow`, `decisionText`, `choicesText`)
  - 누가 두었는지 적는 줄은 `ruled.left`면 `검토에서 고치지 못하고 남음` / `Left unfixed by the review`로 적는다
- [ ] **Step 3: 네 테스트 파일과 `flow-job-e2e`, `telegram-push-choices`를 돌려 통과를 확인한다**
- [ ] **Step 4: 커밋.** `feat(flow): what the final review left is decided at the push`

---

### Task 4: 계획 검토에서 남은 지적을 승인 화면과 구현 담당에게 보여 준다

**Files:**
- Modify: `src/flow/recheck.ts`, `src/flow/steps.ts`(`runTask`, `implementStep`, `inputText`), `src/flow/parallel.ts`(`runTask`), `src/flow/types.ts`(결정 기록에 `left?: ReviewFinding[]`), `src/flow/engine.ts`(`reject`), `src/dashboard/js/flow-model.js`, `src/dashboard/js/run-dock.js`, `src/dashboard/js/strings.js`, `src/hub/approval-message.ts`(`drawDoc`)
- Test: `test/flow-plan-left.test.ts`(새 파일), `test/dashboard-run-dock.test.ts`, `test/approval-message.test.ts`

**Interfaces (Produces, recheck.ts):**

```ts
/** What the reviews of the document at an approval left. flow-model.js has the same function. */
export function leftAtApproval(run: FlowRun, approvalId: string): RuledFinding[]; // push 승인이면 빈 배열
/** For the brief of an implementation: what the plan reviews left or found late. Without a task, all of it. */
export function planLeftSection(run: FlowRun, nodeId: string, task?: PlanTask): string;
```

`planLeftSection`은 구현 앞의 문서 검토마다 `left`와 `isLate`인 `keep` 항목을 모은다. 제목이나 내용에 지금 계획의 작업 번호가 있으면(앞뒤가 영문자, 숫자, `_`, `-`가 아닌 것) 그 작업에만, 번호가 없거나 `T1~T3`처럼 범위로 적혔으면 모든 작업에 넣는다. 제목은 `# 계획 검토에서 남은 것`이고, 첫 줄은 "계획을 쓴 뒤 고치지 못한 지적이다. 이 작업에 해당하면 구현하면서 반영하고, 반영하지 않았으면 이유를 보고에 적는다."다

- [ ] **Step 1: 테스트를 쓴다**

```ts
test('a finding that names a task goes to that task only', ...) // 'T2의 순서가 틀림' → T2에만. T20 작업에는 없음
test('a finding of no task or of a range goes to all', ...) // '오류 처리 없음', 'T1~T3' → 모두
test('late findings reach the work also when the plan review passed', ...)
test('side by side and one after another are told the same', ...) // 두 방식의 구현 브리프에 같은 절
test('a rejection takes what was left along', ...) // 글로 반려 → plan 브리프에 사용자의 글과 '# 검토에서 남은 지적' 둘 다
// 대시보드, 텔레그램: 남은 지적 2건이 승인 화면에 제목과 내용으로 나온다. 없으면 지금 화면과 같다. '<b>'는 escape된다
```

- [ ] **Step 2: 실패를 확인하고 구현한다.** 글로 반려하면 `decideNow`가 되돌아가는 범위의 검토에 있는 `left` 지적을 결정 기록의 `left`에 먼저 담고(계획 승인과 push 승인 모두), 그 뒤에 `reworkInPlace`를 부른다. `inputText`는 반려 의견 아래에 `# 검토에서 남은 지적`으로 적는다. 승인 화면에서는 `승인할 문서` 줄 바로 아래에 `고치지 못하고 남은 지적 {n}건` / `{n} {n:finding/findings} left unfixed`를 접지 않고 보여 준다. 텔레그램에서는 문서 발췌보다 앞에 두고, 글자 수가 모자라면 발췌를 먼저 줄인다
- [ ] **Step 3: 세 테스트 파일과 `flow-parallel`, `flow-steps`, `dashboard-run-view`를 돌려 통과를 확인한다**
- [ ] **Step 4: 커밋.** `feat(flow): what the plan review left is shown at the approval and told to the work`

---

### Task 5: 다시 시도하는 호출에 실패 이유를 준다

**Files:**
- Modify: `src/flow/worktree.ts`(`commitAll`), `src/flow/steps.ts`(커밋 함수들, `writeStep`, `runTask`, `fixCall` 브리프, `implementStep`), `src/flow/parallel.ts`(`runTask`), `src/flow/job.ts`(`resumeSection`), `src/flow/types.ts`, `src/flow/engine.ts`(`settle`, `applyNext`, `resumeStep`, `resolveTask`)
- Test: `test/flow-retry-reason.test.ts`(새 파일), `test/flow-worktree.test.ts`

**Interfaces (Produces):**

```ts
// worktree.ts: git commit 자체가 오류로 끝났을 때만. git add 실패는 지금 오류 그대로
export class CommitRefused extends Error {}
// StepContext.settle의 patch에 refused?: true → pendingCommit을 지운다
// StepState.retryNote?: string, TaskState.retryNote?: string — 지휘자가 다시 시도를 고른 이유
// steps.ts
export function failedBefore(step: StepState, taskId?: string, lane?: string): string;
```

`failedBefore`는 이번 방문(`startedAt` 이후)에서 같은 작업의 호출(지휘자·도움·검토 호출 제외) 가운데 마지막 것이 `failed`나 `timedOut`일 때만 글을 만든다. `# 앞선 시도가 실패한 이유` 아래에 오류(없으면 `CALL_FAILURE`의 글)와 `지휘자의 판단: …`을 적고, "그 시도의 변경이 커밋되지 않은 채 폴더에 남아 있을 수 있다. 지우지 말고 확인해 이어서 한다."로 끝낸다. 오류는 `clipReport`로 줄인다

- [ ] **Step 1: 테스트를 쓴다**

```ts
test('a commit a hook refuses is told apart', ...)
// 임시 저장소에 exit 1과 stderr 'lint failed'인 pre-commit → CommitRefused, message에 'lint failed'. 파일은 그대로 남음
test('after a refused commit the AI is called again with the reason', ...)
// 순서대로 구현, 동시에 구현, 저장소 여럿, 작업 수정 네 경우: 다시 시도 → 구현 호출이 1번 늘고 브리프에 'lint failed', 앞 시도의 파일이 남아 있음
test('a hub that died during the commit still begins with the commit', ...) // pendingCommit만 남은 실행 → AI 호출 수 그대로
test('a plan in a wrong form is written again with the error', ...) // '계획 형식 오류'가 다음 작성 브리프에 있음
test('the conductor tells why it tries again', ...) // 지휘자 retry 이유가 바로 다음 호출의 브리프에 있음
test('an AI task that is tried again has the reason of the conductor', ...)
test('a call that ended well is followed by no reason', ...) // 성공한 뒤의 작업과 다음 방문의 브리프에 절이 없음
```

- [ ] **Step 2: 실패를 확인하고 구현한다**
  - `CommitRefused`는 `repoStop`으로 바꾸지 않고 `fail`로 둔다. 그래야 `onFail`과 지휘자의 다시 시도가 동작한다. 오류 글은 `AI의 변경을 커밋하지 못함: …\n다시 시도하면 AI에게 이 이유를 알리고 고치게 한다.`이다. 거절이 아닌 커밋 실패는 지금 글과 동작 그대로다
  - 저장소가 여럿일 때 하나라도 거절되면 `refused`로 처리한다. 먼저 커밋된 저장소의 기록은 그대로 둔다
  - `retryNote`는 `resumeStep`과 `resolveTask`의 쓰기 안에서 적는다. 사람이 다시 시도하면 지운다. 같은 작업의 호출이 끝까지 성공하면 지운다
  - 이어 가는 대화(`resumed`)에도 이 절을 넣는다. 수정 호출은 `pendingFix`가 남아 있으므로 지적과 함께 간다
- [ ] **Step 3: 두 테스트 파일과 `flow-engine`, `flow-parallel`, `flow-multi-parallel-restart`, `flow-multi-sequential`, `flow-job-failed`를 돌려 통과를 확인한다**
- [ ] **Step 4: 커밋.** `feat(flow): a call that is made again is told why the last one failed`

---

### Task 6: 전체 확인

- [ ] **Step 1: 옛 실행 파일을 확인한다.** `%USERPROFILE%/.claude-alarm/flows/runs`의 실행 파일을 스크래치 폴더에 복사해, 격리한 HOME으로 띄운 확인용 허브(7900이 아닌 포트)에서 연다. 승인 대기, 끝난 실행의 화면이 오류 없이 나오는지 본다. 원본 폴더는 읽기만 한다
- [ ] **Step 2: 가짜 AI로 "내 작업 방식" 모양의 루틴을 끝까지 돌린다.** `test/flow-exhausted.test.ts`에 통합 테스트로 둔다: 계획 검토 소진 → 승인 → 구현 → 최종 검토 소진 → 합치기·테스트 → push 승인. 사람이 답한 정지는 `approve` 두 번뿐이고, 남은 지적이 두 승인에 모두 나온다
- [ ] **Step 3: 화면을 캡처한다.** 계획 승인과 push 승인을 넓은 폭(1440)과 휴대폰 폭(390)에서 캡처해 글자가 넘치거나 겹치지 않는지 본다
- [ ] **Step 4: `npx tsc --noEmit`, `npm run build`를 돌린 뒤 브랜치를 push하고 `test-hub run`으로 전체 테스트를 돌린다.** push는 사용자가 허락한 뒤에 한다
- [ ] **Step 5: 볼트 설계 문서의 "지금 상태"를 고친다**
