# 작업 루틴 마무리 단계 개선 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 반영 승인에서 정할 일을 맨 위에 놓고 고르게 하며, 끝난 화면과 알림만 보고 어디까지 됐고 무엇이 남았는지 알게 한다.

**Architecture:** AI 작업의 답에 `decisions`와 `remaining`을 더한다. 정할 것을 읽고 검사하고 기억하는 규칙은 `src/flow/push-decisions.ts` 한 곳에, 끝난 실행의 요약은 `src/flow/finish.ts` 한 곳에 둔다. 대시보드와 텔레그램은 이 두 곳의 결과를 그리기만 한다.

**Tech Stack:** TypeScript(ESM, Node), 브라우저 ES 모듈(묶지 않음), `node:test` + tsx, happy-dom. 새 패키지 없음.

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-30-작업-루틴-마무리-단계-개선-설계.md` (아래에서 "설계 n절"로 부른다)

**목업:** `docs/superpowers/plans/2026-12-30-routine-finish-mockup.html`

## Global Constraints

- 루틴은 지금처럼 원격 push에서 끝난다. npm 배포, 운영 배포, 허브 재시작을 하는 기능을 넣지 않는다
- 저장된 옛 실행에는 `decisions`와 `remaining`이 없다. 두 칸은 타입에서 선택 항목이고, 읽는 쪽은 언제나 `?? []`로 읽는다
- 실패한 테스트, 돌리지 못한 테스트, 확인하지 못한 것은 어느 화면에서도 접지 않는다
- 브라우저 JS는 TS를 가져다 쓸 수 없다. 같은 규칙을 옮겨 적은 함수에는 원본 파일을 적는 주석을 달고(`flow-model.js`의 방식), 두 결과가 같은지 테스트한다
- 화면 문구는 한국어와 영어를 함께 넣는다: 대시보드는 `strings.js`, 텔레그램 승인은 `APPROVAL_TEXT`, 알림과 보고서는 `HUB_TEXT`. AI에게 보내는 브리프와 엔진 오류는 지금처럼 한국어만 쓴다
- 색은 `css/tokens.css`의 변수만 쓴다. AI가 쓴 글은 모두 escape한다
- 코드 주석은 영어로, 코드만 보고 알 수 없는 것만 쓴다
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 타입 확인: `npx tsc --noEmit`. 전체 테스트는 작업마다 돌리지 않고 Task 7에서 한 번 돌린다
- 확인용 허브는 `HOME`과 `USERPROFILE`을 임시 폴더로 격리하고 7900 포트를 쓰지 않는다. 상시 허브를 건드리지 않는다
- 원격 `main` push, npm 배포는 사용자에게 따로 묻는다

## 설계에서 더 정한 것

| 정한 것 | 이유 |
|---|---|
| "정할 것을 쓰는 단계"는 `asksDecisions(def, nodeId)` 하나로 판단한다. 뒤에 push가 이어지는 승인 가운데 `retestJobBefore`가 이 단계인 것이 있으면 참이다 | 브리프, 답 정리, 엔진 검사가 같은 조건을 써야 한다 |
| `ruled`에 `taskId`를 넣지 않는다 | 코드 변경을 보는 검토 단계의 판정은 `step.ruled`에만 있고 작업별 목록이 없다 |
| `chosen`에 `kept?: { nodeId, keptId }`를 더한다. AI가 P 번호로 다시 올린 문제는 그 번호가 가진 `kept`를 이어받는다 | R1을 두기로 고른 뒤 다음 바퀴에서 P1로 다시 올라온 문제를 고치기로 하면, 이 연결이 없을 때 R1이 "고치지 않기로 한 지적"에 계속 남는다 |
| P 번호는 그 답을 쓴 단계가 시작할 때의 목록 순서다. 같은 결과 문서의 첫 선택 바로 앞 목록으로 되짚어 찾는다 | 선택할 때마다 목록이 바뀌므로 지금 순서로 찾으면 다른 문제를 가리킨다 |
| 구현보다 앞 단계로 되돌린 결정에 든 선택도 버린다 | 고칠 문제는 되돌린 단계의 의견으로 이미 전해진다 |
| 고르지 않은 승인은 원격을 읽기 전에 거절한다 | 원격 읽기는 1분 넘게 걸릴 수 있다 |
| "되돌릴 단계가 없으면 고치기를 잠근다"는 화면을 따로 만들지 않는다. 되돌릴 단계를 못 찾으면 버튼만 잠근다 | 정할 것이 있으면 합치기·테스트 단계 자체가 되돌릴 수 있는 단계라 이 경우가 생기지 않는다 |
| 텔레그램 첫 화면의 `view`에도 고른 내용(`choices`)을 둔다. 저장한 선택이 있으면 "추천대로 진행" 대신 "고른 대로 진행"을 보여 준다 | 허브를 재시작한 뒤 다시 읽은 push 내용이 전과 다르면 첫 화면부터 다시 봐야 한다. 이때 선택까지 잃지 않게 한다 |

## Review Focus

- AI가 `decisions`에 같은 문제를 두 번 적거나 `repoId`를 표에 없는 이름으로 적음: 답을 받아들이고 적힌 그대로 보여 준다. 화면이 깨지지 않는다 (Task 1, 3)
- 대시보드에서 고르는 중 같은 승인의 화면이 다시 그려짐(다른 실행의 갱신, push 내용 읽기 완료): 고른 것이 남는다 (Task 3)
- 두 사람이 대시보드와 텔레그램에서 동시에 다르게 고름: 먼저 온 것만 처리되고 나중 것은 "이미 처리됨"을 받는다 (Task 4)
- 제목, 겪는 일에 `<b>`나 따옴표, 이모지가 들어 있고 아주 김: 대시보드는 escape하고, 텔레그램은 이모지 중간에서 자르지 않는다 (Task 3, 4)
- push는 일부만 되고 단계를 건너뛰었는데 AI의 답이 없음: 끝난 화면이 앞 단계의 남은 일을 보여 주고 push 칸은 완료 색이 아니다 (Task 5, 6)

## 작업 순서

1 → 2 → (3, 4) → 5 → 6 → 7. Task 3과 4는 서로 다른 파일을 고치므로 함께 진행할 수 있다.

---

### Task 1: 답 형식과 브리프

**Files:**
- Create: `src/flow/push-decisions.ts`
- Modify: `src/flow/types.ts` (`JobAnswer`), `src/flow/job.ts` (`JOB_SCHEMA`, `JOB_FORMAT`, `parseJob`, `formerAnswer`, `jobBrief`, `callJob`), `src/flow/job-rules.ts`, `src/flow/job-result.ts` (`jobDocument`)
- Test: `test/flow-push-decisions.test.ts`(새 파일), `test/flow-job.test.ts`, `test/flow-job-rules.test.ts`, `test/flow-job-result.test.ts`

**Interfaces:**
- Produces (`types.ts`):

```ts
export type JobDecision = {
  id: string; repoId: string; title: string; impact: string; recommend: 'fix' | 'keep'; why: string;
  ref?: string;
  ruled?: { by: RuledFinding['by']; reason?: string; nodeId: string; keptId: string };
};
export type JobRemaining = { repoId: string; kind: 'deploy' | 'restart' | 'other'; label: string; detail: string };
// JobAnswer: decisions?: JobDecision[]; remaining?: JobRemaining[];
```

- Produces (`job-rules.ts`): `asksDecisions(def: FlowDefinition, nodeId: string): boolean`
- Produces (`push-decisions.ts`):
  - `keptForPush(run: FlowRun, nodeId: string): Array<{ ref: string; nodeId: string; keptId: string; entry: RuledFinding }>`
  - `settleDecisions(run: FlowRun, node: StepNode, answer: JobAnswer): JobAnswer`
  - `decisionsAt(run: FlowRun, approvalId: string): { artifactId: string; items: JobDecision[] } | null`

- [ ] **Step 1: 실패하는 테스트 쓰기**

`parseJob` (`flow-job.test.ts`):

```ts
const ONE = { repoId: 'be', title: '다른 요청이 허용될 수 있음', impact: '갱신 직전에 누르면 생김', recommend: 'fix', why: '의도하지 않은 명령이 실행됨', ref: null };
test('an answer without the new fields has none, and a wrong shape is refused', () => {
  const old = { status: 'done', summary: 's', reason: null, tests: [], unchecked: [], documents: [] };
  assert.deepEqual([parseJob(old)!.decisions, parseJob(old)!.remaining], [[], []]);
  assert.equal(parseJob({ ...old, decisions: [ONE] })!.decisions!.length, 1);
  for (const wrong of [{ decisions: null }, { decisions: [{ ...ONE, recommend: 'later' }] }, { decisions: [{ ...ONE, ref: 3 }] },
    { remaining: [{ repoId: 'be', kind: 'publish', label: 'npm', detail: '' }] }]) assert.equal(parseJob({ ...old, ...wrong }), null);
});
```

`flow-push-decisions.test.ts` (`setupJob`과 `REVIEWED` 정의를 쓴다. 최종 검토의 `steps.review.ruled`에는 `store.update`로 `action: 'keep'`인 지적 하나를 넣는다):

```ts
test('the hub numbers the decisions and fills in who let the finding be', async (t) => {
  // ...the run waits at the approval; the test step answered [{ ...ONE, ref: 'R1' }, { ...ONE, ref: 'R9' }]
  const { items } = decisionsAt(fx.run(), 'approve')!;
  assert.deepEqual(items.map(({ id, ref, ruled }) => [id, ref, ruled?.by, ruled?.keptId]), [['D1', 'R1', '지휘자', 'K1'], ['D2', undefined, undefined, undefined]]);
});
test('a step without a push approval after it gets no decisions', ...);   // decisionsAt → null for NO_PUSH, and for a skipped test step
test('the brief names what was let be, by the final review only', ...);   // '# 앞선 검토에서 두기로 한 지적' has R1, and nothing of taskRuled or of a review with target artifact
test('the step that pushes takes over what is left', ...);                 // its brief has the JSON of remaining and unchecked of the test step, and tells it to leave decisions empty
```

`jobDocument` (`flow-job-result.test.ts`): 정할 것을 쓰는 단계는 `## 정할 것`, 쓰지 않는 단계는 `## AI가 알린 문제`, 둘 다 `## 남은 일`이 있다.
`asksDecisions` (`flow-job-rules.test.ts`): `FINISH`에서 `test`는 참, `push`는 거짓. 승인과 push 사이에 구현이 있으면 거짓.

- [ ] **Step 2: 실패 확인.** 위 네 파일을 실행한다. 새 테스트만 FAIL
- [ ] **Step 3: 스키마와 `parseJob`.** `JOB_SCHEMA`의 `required`에 두 칸을 더한다. `ref`는 `['string', 'null']`. `parseJob`은 칸이 `undefined`면 `[]`, 있는데 모양이 틀리면 `null`을 돌려준다. `id`와 `ruled`는 AI가 보내도 버린다
- [ ] **Step 4: `push-decisions.ts`.** `keptForPush`는 `nodeId` 앞의 검토 단계 가운데 `reviewTargetOf(def, node) === 'diff'`인 것의 `step.ruled`에서 `keep`만 경로 순서로 모아 R1부터 번호를 붙인다. K 번호가 없는 옛 항목이 있으므로 `judgeSection`처럼 복사본에 `numberRuled`를 부른다. `settleDecisions`는 정할 것을 쓰는 단계면 D 번호, `ref`, `ruled`를 채운다. 목록에 없는 `ref`는 뺀다. 쓰지 않는 단계의 답은 D 번호만 붙인다. `callJob`이 답을 `s.job`에 저장하기 직전에 부른다. `decisionsAt`은 `pushJobAfter`가 null이거나, `retestJobBefore` 단계의 활성 결과 문서(`artifact.job`)가 없거나, 정할 것이 비었으면 null이다
- [ ] **Step 5: 브리프.** `JOB_FORMAT`을 `jobFormat(asks: boolean, isPushing: boolean): string`으로 바꾼다. 문구:

```text
- summary: 무엇이 바뀌었는지 5줄 안으로 적는다. 다른 칸의 내용을 되풀이하지 않는다.
- unchecked: 사람이 확인해야 하는 항목과 확인 방법을 적는다. 고를 일이나 할 일은 적지 않는다.
- remaining: 푸시한 뒤 이 변경이 실제로 적용되기까지 누군가 해야 하는 일을 적는다. kind는 배포면 deploy, 재시작이면 restart, 나머지는 other다. label은 "npm 배포"처럼 짧은 이름, detail은 언제 할 수 있고 왜 필요한지다. 없으면 빈 배열로 둔다.
(asks)
- decisions: 고친 뒤 푸시할지 그대로 푸시할지 사용자가 골라야 하는 문제만 적는다. 없으면 빈 배열로 둔다. 사소한 것은 올리지 않는다. 고칠지 말지로 답할 수 없는 질문은 stopped로 묻는다.
  - title: 사용자가 겪는 문제를 한 문장으로 적는다. F1 같은 번호나 함수 이름을 쓰지 않는다. impact: 언제 생기고 무엇이 잘못되는지. recommend: 고치기를 권하면 fix, 그대로 두기를 권하면 keep. why: 그렇게 권하는 이유 한 문장.
  - ref: "앞선 검토에서 두기로 한 지적"이나 "사용자가 이미 정한 것"에 있는 문제면 그 번호(R1, P1), 아니면 null.
(not asks)
- decisions: 이 단계에서는 빈 배열로 둔다.
(isPushing)
- 푸시하면 안 된다고 판단하면 stopped로 멈춘다.
- remaining과 unchecked는 "앞 단계가 남긴 것"을 이어받는다. 끝난 것은 빼고 달라진 것은 고쳐 전체를 다시 적는다.
```

  `ownInstruction(node)` 앞에 새 절을 넣는다(`told`면 뺀다): 정할 것을 쓰는 단계에는 `# 앞선 검토에서 두기로 한 지적`(R 번호, 심각도, 제목, 둔 사람, 이유), push 단계에는 `# 앞 단계가 남긴 것`(`testedIn` 단계 활성 문서의 `remaining`과 `unchecked` JSON). `formerAnswer`의 JSON에서는 `id`와 `ruled`를 뺀다
- [ ] **Step 6: `jobDocument`.** `사람이 확인할 것` 앞에 `정할 것` 또는 `AI가 알린 문제`, 뒤에 `남은 일`을 넣는다. 빈 목록은 지금처럼 나오지 않는다
- [ ] **Step 7: 통과 확인.** 네 파일과 `test/flow-job-resume.test.ts`, `test/flow-job-e2e.test.ts` PASS, `npx tsc --noEmit` 오류 없음
- [ ] **Step 8: 커밋.** `feat(flow): an AI task names what to decide and what is left`

### Task 2: 고른 것을 엔진이 검사하고 기억하기

**Files:**
- Modify: `src/flow/push-decisions.ts`, `src/flow/engine.ts` (`DecisionInput`, `decide`, `decideNow`의 approve·reject), `src/flow/types.ts` (`FlowRun.decisions`), `src/flow/job-rules.ts`, `src/flow/job.ts` (`jobBrief`), `src/hub/flows.ts` (`decide`)
- Test: `test/flow-push-choices.test.ts`(새 파일), `test/flow-push-decisions.test.ts`, `test/hub-flow.test.ts`(`choices` 필드의 모양 검사)

**Interfaces:**
- Consumes: Task 1의 `decisionsAt`, `keptForPush`, `settleDecisions`
- Produces:

```ts
// types.ts, on FlowRun['decisions'][number]
chosen?: Array<{ id: string; artifactId: string; repoId: string; title: string; impact: string; choice: 'fix' | 'keep'; ref?: string; kept?: { nodeId: string; keptId: string } }>;
// engine.ts, on DecisionInput
choices?: Record<string, 'fix' | 'keep'>;
// push-decisions.ts
export type Choices = Record<string, 'fix' | 'keep'>;
export type Chosen = NonNullable<FlowRun['decisions'][number]['chosen']>[number];
export function takeChoices(run: FlowRun, approvalId: string, action: 'approve' | 'reject', choices: Choices | undefined): Chosen[]; // throws FlowError
export function choicesText(run: FlowRun, chosen: Chosen[]): string;
export function settledChoices(run: FlowRun): Chosen[]; // P1 is the first
export function formerChoices(run: FlowRun, approvalId: string): Choices | null;
export function dropKept(run: FlowRun, chosen: Chosen[]): void;
// job-rules.ts
export function defaultReworkTo(def: FlowDefinition, nodeId: string): string | undefined;
```

- [ ] **Step 1: 실패하는 테스트 쓰기** (`flow-push-choices.test.ts`, `FINISH`/`REVIEWED`, 테스트 단계가 D1·D2를 답함)

```ts
const REFUSED = /정할 것을 고르지 않았습니다\. 새로고침한 뒤 골라 주세요/;
test('a push is not approved before everything is decided', async (t) => {
  for (const choices of [undefined, {}, { D1: 'keep' }, { D1: 'keep', D2: 'fix' }, { D1: 'keep', D2: 'keep', D3: 'keep' }]) {
    await rejectsWith(approve(fx, seen, choices), 'conflict', REFUSED);
  }
  assert.equal(remoteReads, 0);                      // refused before the remotes are read
  await approve(fx, seen, { D1: 'keep', D2: 'keep' });
  assert.deepEqual(fx.run().decisions.at(-1)!.chosen!.map(({ id, choice }) => [id, choice]), [['D1', 'keep'], ['D2', 'keep']]);
});
test('sending back with choices writes the comment itself', async (t) => {
  await rejectsWith(reject(fx, { D1: 'keep', D2: 'keep' }), 'conflict', REFUSED);
  await rejectsWith(reject(fx, { D1: 'fix', D2: 'keep' }, { comment: '내 의견' }), 'bad_request');
  await reject(fx, { D1: 'fix', D2: 'keep' });
  // the brief of the fix call has '## 고칠 문제' with D1's title and impact, then '## 그대로 두기로 한 문제(고치지 않는다)' with D2's
});
test('a comment of the person alone still sends back', ...);
test('an approval without a push, and one whose test step was skipped, asks for nothing', ...);   // approve without choices is taken
test('a finding chosen to be fixed is let be no more', ...);        // steps.review.ruled has no K1 afterwards; also when it came back as P1 in the next pass
test('the next pass is told what was decided, and a new choice takes the place of the old', ...); // '# 사용자가 이미 정한 것' has P1 fix and P2 keep; after choosing fix for { ref: 'P2' } settledChoices has one entry for it
test('going back before the implementation forgets the choices', ...);   // settledChoices(run) → []
test('an approval that was taken back remembers what was chosen', ...);  // after approval_lapsed: formerChoices(run, 'approve') → { D1: 'keep', D2: 'keep' }, and approving again still needs choices
```

  `defaultReworkTo`: `approve.reworkTo`가 되돌릴 수 있는 단계면 그 단계, 아니면 마지막 비(非) AI 작업 단계, 그것도 없으면 마지막 단계(`run-dock.js` `drawFix`와 같은 규칙).

- [ ] **Step 2: 실패 확인**
- [ ] **Step 3: `push-decisions.ts` 구현.** `takeChoices`는 정할 것이 없으면 `choices`가 없거나 비었을 때 `[]`, 아니면 거절한다. 정할 것이 있으면 approve는 모든 id가 `keep`, reject는 모든 id가 있고 하나 이상 `fix`여야 한다(reject에 `choices`가 없으면 `[]`). `settledChoices`의 알고리즘:

```ts
// for each decision of the run in order, whether it is active or not
//   chosen: base = before.get(artifactId) ?? list; before.set(artifactId, base)
//           list = base without the entries that a ref 'P<n>' of chosen names (n counts in base), then chosen
//   reworkTo before the first implementation of the path: list = [], before.clear()
```

- [ ] **Step 4: 엔진.** `decide`는 `confirmSeen` 앞에서, `decideNow`는 approve·reject에서 `takeChoices`를 부른다(취소가 그사이에 올 수 있어 두 번째가 최종 검사다). `choices`가 다른 action과 함께 오면 `bad_request`. reject는 `choices`가 있으면 `comment = choicesText(...)`로 두고, 함께 온 `comment`는 `bad_request`. `reworkInPlace` 앞에서 `dropKept`를 부른다. 두 경우 모두 결정 기록에 `chosen`을 남긴다(비었으면 뺀다)
- [ ] **Step 5: 브리프.** 정할 것을 쓰는 단계와 push 단계에 `# 사용자가 이미 정한 것`을 넣는다: P 번호, 고치기/그대로 두기, 제목, 겪는 일. 규칙 세 줄: 두기로 한 문제는 새 사실이 없으면 다시 올리지 않는다 / 고치기로 한 문제는 고쳐졌는지 확인하고 안 고쳐졌으면 다시 올린다 / 다시 올릴 때 ref에 P 번호를 적는다
- [ ] **Step 6: 허브.** `flows.ts` `decide`의 허용 필드에 `choices`를 넣고 `isRulings`로 모양을 검사한다(`choices 값이 올바르지 않음`)
- [ ] **Step 7: 통과 확인.** 새 파일과 `flow-job-approval`, `flow-job-lapsed`, `flow-job-taken-back`, `flow-kept` 테스트 PASS, 타입 오류 없음
- [ ] **Step 8: 커밋.** `feat(flow): a push needs every open problem decided`

### Task 3: 대시보드의 반영 승인

**Files:**
- Create: `src/dashboard/js/run-push-approval.js` (`run-job.js`의 `pushRows`, `pushActions`, `pushSum`과 이들만 쓰는 함수를 옮겨 고친다. push 내용을 읽는 `watchPush`, `readPushAgain`, `togglePushPart`는 `run-job.js`에 둔다)
- Modify: `src/dashboard/js/run-dock.js` (`titleOf`, `approveHtml`, `buttonHtml`, `drawFix`, `pressAnswer`), `flow-model.js`, `state.js` (`pushPicks: {}`), `strings.js`, `css/run.css`
- Test: `test/dashboard-push-decisions.test.ts`(새 파일), `test/dashboard-run-job.test.ts`(줄 순서가 바뀐 기대값)

**Interfaces:**
- Consumes: `run.artifacts[].job.answer.decisions`, `run.decisions[].chosen`, `flow_decision`의 `choices`
- Produces (`flow-model.js`, 원본은 Task 1·2의 TS): `decisionsAt(run, approvalId)`, `formerChoices(run, approvalId)`, `keptForPush(run, nodeId)`, `reworkSteps(run, nodeId)`(`run-dock.js`에서 옮김), `defaultReworkTo(run, nodeId)`
- Produces (`run-push-approval.js`): `pushApprovalHtml(run, stop, { aboutRows }): string`, `pushActions(run, stop)`, `choicesOf(run, stop): Record<string, 'fix'|'keep'>` (고른 것 → 앞에서 고른 것 → 추천 순)

- [ ] **Step 1: 실패하는 테스트 쓰기** (`dashboard-run-job.test.ts`의 `jobRun`, `resultOf`, `openRun`, `press`, `answers`를 `test/helpers/routines.ts`로 옮겨 함께 쓴다)

```ts
test('what to decide stands first, with the recommendation chosen', async () => {
  const page = await openRun(jobRun({ result: resultOf({ answer: { decisions: [FIX, KEEP] } }) }), { language: 'ko' });
  assert.equal(title(page), '반영하기 전에 정할 것 2건');
  assert.deepEqual(sections(page), ['decide', 'checked', 'more']);
  assert.deepEqual(pressed(page), { D1: 'fix', D2: 'keep' });
  assert.equal(mainButton(page), '1건 고치고 다시 확인');
});
test('the button follows the choice, and sends all of it', ...);
  // D1 → keep: '반영 승인', sends { action: 'approve', seen, choices: { D1: 'keep', D2: 'keep' } }
  // D1 → fix: sends { action: 'reject', reworkTo: 'impl', choices: { D1: 'fix', D2: 'keep' } } and no comment
test('while the commits are read only the approval is locked', ...);
test('a choice stays when the card is drawn again', ...);              // page.push(later(run)) and the preview arriving
test('an approval that was taken back starts from what was chosen before', ...);
test('what blocks stands above the decisions, what speaks against below', ...); // ['blocked', 'decide', 'caution', 'checked', 'more']
test('failed, not run and unchecked are never folded, commits and passed tests are', ...);
test('without decisions the card asks 반영할까요? and has no such section', ...);
test('the page reads decisions the way the hub does', ...);            // compares the five functions of flow-model.js with src/flow on the same runs
test('text of a decision is escaped', ...);
```

- [ ] **Step 2: 실패 확인**
- [ ] **Step 3: 카드.** `<section data-part="...">`을 이 순서로 만든다. 빈 칸은 만들지 않는다
  - `blocked`: `unfinishedRow`, 읽지 못한 push 내용
  - `decide`: 문제마다 제목, 겪는 일, "추천: 고친 뒤 반영. {why}", `ruled`가 있으면 "{지휘자}는 두기로 했음: {reason}", 버튼 두 개(`data-choice="D1:fix"`, `aria-pressed`). 저장소가 여럿이면 제목 앞에 저장소 이름
  - `caution`: `againRows`, `remoteNews`, HEAD가 바뀐 것, 지적을 남겼거나 검토하지 않은 병합, 건너뛴 합치기·테스트
  - `checked`: 한 줄 "테스트 {n}개 항목 통과, {n}개 실패 · 충돌 없음 · 커밋 {n}개 · 최종 검토에서 고치지 않기로 한 지적 {n}건", 그 아래에 실패·돌리지 못함·확인 못 함을 하나씩. 테스트가 없으면 "테스트 결과 없음", 읽는 중이면 커밋 자리에 "읽는 중". 지적 수는 `keptForPush`로 세고 0건도 적으며, 1건 이상이면 `data-kept` 버튼이다. 코드 변경을 보는 검토 단계가 없는 루틴에서는 이 항목을 뺀다
  - `more`: `data-show="more"`로 접고 편다(`state.pushOpen[key].more`). 승인할 문서와 검토 이력, 커밋 목록, 통과한 테스트, 합친 내용, 문서
- [ ] **Step 4: 버튼.** 하나라도 `fix`면 첫 버튼은 `{ id: 'fixChosen', label: t('act.fixChosen', { n }) }`이고 옆에 `t('fix.again', { steps })`를 적는다. push 내용과 상관없이 누를 수 있다. 모두 `keep`이면 지금의 승인이고 `seen`이 있어야 풀린다. 둘 다 `choices`를 보낸다. "고칠 점 적기"로 직접 쓴 의견은 `choices` 없이 보낸다. 고른 것은 `state.pushPicks[waitKey]`에 둔다
- [ ] **Step 5: 문구와 CSS.** 문구: `dock.decidePush` "반영하기 전에 정할 것 {n}건" / "Decide before pushing: {n}", `act.fixChosen` "{n}건 고치고 다시 확인" / "Fix {n} and check again", `push.choice.fix` "고친 뒤 반영" / "Fix, then push", `push.choice.keep` "그대로 반영" / "Push as it is", `push.more` "자세한 기록" / "Details". CSS는 목업 화면 1을 따르되 고른 버튼은 `DESIGN.md`의 지적 판정 버튼과 같은 모양으로 한다
- [ ] **Step 6: 통과 확인.** 새 파일, `dashboard-run-job`, `dashboard-run-dock`, `dashboard-reader`, `dashboard-kept` PASS. 기존 테스트는 줄의 순서와 자리만 바꾸고, 확인하던 내용은 지우지 않는다
- [ ] **Step 7: 커밋.** `feat(dashboard): decide before a push, with the records folded`

### Task 4: 텔레그램의 반영 승인

**Files:**
- Create: `src/hub/push-choice-message.ts` (고르기, 고른 내용 확인, 자세히 보기 화면)
- Modify: `src/hub/approval-message.ts` (`ApprovalView`, `ApprovalAction`, `APPROVAL_TEXT`, `drawPush`, `drawPushConfirm`, `readApprovalPress`), `src/hub/telegram-approvals.ts` (`takes`, `viewAfter`, `draw`, `reread`, `pressed`), `src/hub/telegram-doc.ts` (`RoutineFlow`), `src/hub/flows.ts` (`approve`, `reject`)
- Test: `test/push-choice-message.test.ts`(새 파일), `test/telegram-push-choices.test.ts`(새 파일), `test/approval-message.test.ts`, `test/telegram-approvals.test.ts`

**Interfaces:**
- Consumes: `decisionsAt`, `formerChoices`, `takeChoices`, `keptForPush`, `defaultReworkTo`
- Produces:

```ts
// ApprovalView: 'start' gets choices?: Choices, and these are new
| { at: 'pick'; index: number; choices: Choices }
| { at: 'picked'; choices: Choices }
| { at: 'more'; page: number; choices?: Choices }
// ApprovalAction: new
| 'go' | 'pick' | 'more' | 'c_pick' | { choose: number; as: 'fix' | 'keep' } | { decision: number }
// callback data: ra:<token>:<gen>:go|pick|more|c_pick, d:<index>:f|k, q:<index>; 'more' turns its pages with p:<n>
// RoutineFlow
approve(spot, input: { artifactVersion: number; seen?: RoutineSeen; choices?: Choices }): Promise<RoutineResult>;
reject(spot, input: { artifactVersion: number; reworkTo: string } & ({ comment: string } | { choices: Choices })): Promise<RoutineResult>;
```

- [ ] **Step 1: 실패하는 테스트 쓰기**

```ts
// push-choice-message.test.ts
test('the message has the decisions first and only counts the commits and the passed tests', ...);
  // order: head, blockers, decisions, cautions, failed and unknown tests, one line of counts. No commit subject and no name of a passed test
test('the buttons for each state', ...);
  // decisions:            [go, pick] [more, fix] [retest]
  // decisions, blocked:   the same and [reread]
  // no decisions:         today's buttons and [more]
  // decisions cut:        no go, pick stays, and canApprove is false
test('many commits do not block the approval', ...);         // 200 commits: canApprove true, and 'more' lists all of them over its pages
test('one decision a page, whole, with the recommendation marked', ...);
test('the last page sums up the choices', ...);
  // a fix: 'N건 고치고 다시 확인할까요?', the steps to run again and [c_pick]
  // all keep: the push confirmation of today with the kept problems and [c_ok]
  // all keep but blocked: the reasons and [reread], no c_ok
test('an emoji is never cut in two', ...);
// telegram-push-choices.test.ts
test('going with the recommendation asks once more and then sends the choices', ...);
test('choosing one by one goes on after a restart of the hub', ...);   // view.choices is in the saved file; the next press works without starting over
test('what changed since is shown again before an approval, with the choices kept', ...); // restart + another head: 'start' with 'go' labelled '고른 대로 진행'
test('a fix can be sent while the push is blocked', ...);
test('a button of an earlier screen changes nothing', ...);            // old gen
test('an approval settled in the dashboard meanwhile ends the message', ...);
```

- [ ] **Step 2: 실패 확인**
- [ ] **Step 3: 메시지.** 정할 것만으로 `LIMIT` 안에 들면 자르지 않는 부분(`fit`의 `top`)에 넣는다. 안 들면 `decisionsCut`으로 보고 `truncated`와 같이 승인을 막고 "추천대로 진행"을 뺀다. `repoBlock`은 상태와 개수만 남기고 커밋 목록 네 가지는 "자세히 보기"로 옮긴다. `drawPushConfirm`은 모두 그대로 두기로 했을 때 그 제목들을 함께 보여 준다
- [ ] **Step 4: 자세히 보기.** 마크다운을 거치지 않고 줄 단위로 쪽을 나눈다(커밋 제목의 `*`와 `_`가 서식으로 바뀌지 않게). push 내용을 읽지 못했으면 테스트, 검토 이력, 문서만 보여 주고 첫 줄에 "푸시할 내용을 읽지 못했습니다"를 적는다
- [ ] **Step 5: 화면 이동과 재시작.** `reread`는 지금 항상 첫 화면으로 간다. 이렇게 바꾼다: `choices`의 id가 지금 정할 것과 다르면 버린다. `pick`, `more`, 고치기가 든 `picked`는 그 화면을 유지한다. 모두 그대로인 `picked`는 새로 읽은 `seen`이 전과 같을 때만 유지하고, 다르거나 전의 값이 없으면 `choices`를 가진 첫 화면으로 간다. push 내용을 새로 읽을 때마다 `drawPush`로 `canApprove`, `truncated`, `blockReason`을 다시 정한다(`picked`에서 바로 승인할 수 있으므로 첫 화면을 그릴 때만 정하면 안 된다). `isSaved`를 지난 항목의 `choices` 모양이 틀리면 `cleaned`가 뺀다
- [ ] **Step 6: 통과 확인.** 위 네 파일과 `telegram-routine`, `telegram-rulings`, `telegram-chats` PASS, 타입 오류 없음
- [ ] **Step 7: 커밋.** `feat(telegram): decide before a push on Telegram`

### Task 5: 끝난 실행의 요약, 보고서, 알림

**Files:**
- Create: `src/flow/finish.ts`
- Modify: `src/flow/card.ts` (`FlowCard`), `src/flow/steps.ts` (`buildReport`), `src/hub/flows.ts` (실행 상세 응답, `queueRun`), `src/shared/types.ts` (`flow_run`), `src/hub/flow-notices.ts`, `src/shared/hub-text.ts`
- Test: `test/flow-finish.test.ts`(새 파일), `test/flow-card.test.ts`, `test/flow-job-report.test.ts`, `test/flow-notices.test.ts`, `test/hub-flow-notices.test.ts`

**Interfaces:**
- Consumes: `settledChoices`, `JobRemaining`
- Produces:

```ts
export type FinishTitle = { push: 'all' | 'some' | 'skipped' | 'unread' | 'nothing'; pushed: number; total: number; left: string[] };
export type FinishStage =
  | { kind: 'merge'; state: 'done' | 'none' | 'skipped'; conflicts: number }
  | { kind: 'test'; state: 'done' | 'failed' | 'unknown' | 'skipped'; passed: number; failed: number; notRun: number }
  | { kind: 'push'; state: 'done' | 'failed' | 'unknown' | 'skipped' | 'none'; repos: Array<{ repoId: string; status: PushStatus; target?: string; commit?: string }> }
  | { kind: 'deploy' | 'restart'; state: 'todo'; label: string };
export type FinishLeft =
  | { kind: 'todo'; repoId: string; label: string; detail: string }
  | { kind: 'noticed' | 'kept'; repoId: string; title: string; impact: string }
  | { kind: 'check'; items: JobAnswer['unchecked'] };
export type FinishSummary = { title: FinishTitle; stages: FinishStage[]; left: FinishLeft[]; documents: Array<{ title: string; path: string; artifactId?: string }> };
export function finishSummary(run: FlowRun): FinishSummary | null; // null without a push step that is done or skipped
export function finishTitleText(language: Language, title: FinishTitle): string;
// FlowCard: finish?: FinishTitle      flow_run and GET /api/flows/runs/:id: finish?: FinishSummary      both only with status 'done'
```

- [ ] **Step 1: 실패하는 테스트 쓰기**

```ts
test('the title says how far the push came', () => {
  // statuses of the push step's job.push → [push, pushed, total, text]
  // pushed, none        → 'all'     1/1  '원격 push까지 완료'
  // pushed, not_pushed  → 'some'    1/2  '저장소 2개 중 1개만 push됨'
  // not_pushed          → 'skipped' 0/1  'push 안 함'        (also a push step skipped before its first call)
  // pushed, unread      → 'unread'  1/2  'push 확인 못 함'    (also a skipped step with a job but no push state)
  // none, none          → 'nothing' 0/0  'push할 변경 없음'
});
test('only deploy and restart are named after it', ...);      // '원격 push까지 완료 · 남음: npm 배포, 허브 재시작'; an 'other' is only in left
test('merges of both steps count, and tests are those of the last merge', ...);
test('failed, missing and unrun tests are never done', ...);  // failed → 'failed', none → 'unknown', some not run → 'unknown'
test('a skipped push takes what is left from the step before', ...);
test('what is left comes in one order', ...);                 // todo, noticed, check, kept
test('documents come from the push step, or else from the step before', ...); // artifactId only where there is a copy
test('a cancelled run, one without a push and a run that goes on have no summary', ...);
test('the card has the title only', ...);
test('the finished notice says how far it came', ...);        // '<repo> · 원격 push까지 완료 · 남음: npm 배포'
test('the report begins with how far it came and what is left', ...); // both headings stand before '## 작업 지시'
```

- [ ] **Step 2: 실패 확인**
- [ ] **Step 3: `finish.ts`.** 근거는 설계 5절의 표를 따른다. push 상태는 `steps[push].job.push`, 답은 활성 결과 문서에서 읽는다. push 단계가 새로 합친 것이 있는지는 활성 문서의 `job.merges`, 없으면 `steps[push].job.merges`로 본다. 합친 것은 있는데 답이 없으면 테스트는 `unknown`이다. `noticed`는 push 단계의 답에 든 `decisions`다. 사본은 `flow-model.js` `copyOf`와 같은 규칙으로 찾는다. 보고서는 실행이 끝났다고 표시되기 전에 만들어지므로 `finishedAt`과 `run.status`를 보지 않는다
- [ ] **Step 4: 싣는 곳.** 카드, 상세 응답, `flow_run`은 `run.status === 'done'`일 때만 싣는다. 요약을 만들다 오류가 나면 `cardOf`처럼 로그만 남기고 요약 없이 보낸다. 보고서는 실행 정보 목록 바로 아래에 `## 어디까지 됐나`와 `## 남은 일`을 넣고, 테스트 줄에 "AI 보고"라고 적는다
- [ ] **Step 5: 통과 확인.** 새 파일, `flow-card`, `flow-job-report`, `flow-job-report-mixed`, 알림 테스트 PASS. push가 없는 루틴의 보고서는 글자 하나 바뀌지 않는다(`plainTexts`를 쓰는 기존 테스트)
- [ ] **Step 6: 커밋.** `feat(flow): a finished run says how far it came`

### Task 6: 대시보드의 끝난 화면

**Files:**
- Create: `src/dashboard/js/run-finish.js`
- Modify: `src/dashboard/js/run-dock.js` (`endedHtml`), `runs.js` (`takeRun`, `readRunAgain`, `tellDone`), `strings.js`, `css/run.css`
- Test: `test/dashboard-run-finish.test.ts`(새 파일), `test/dashboard-run-dock.test.ts`

**Interfaces:**
- Consumes: Task 5의 `finish` (`state.fullRuns[id].finish`에 `run`과 함께 저장한다. 더 새로운 `rev`의 `run`을 남길 때는 `finish`도 그것을 남긴다), `card.finish`
- Produces: `finishTitle(title): string`, `finishHtml(run, finish): string`

- [ ] **Step 1: 실패하는 테스트 쓰기**

```ts
test('a finished run says how far it came instead of 끝났습니다', ...);
test('what is left for me stands beside what is done, in the colour of waiting', ...); // stages: merge, test, push, 'npm 배포' and '허브 재시작' with '직접 하실 일'
test('a stage that failed, was skipped or is not known is not painted as done', ...);
test('what is left is one list, and the checks unfold with how to check them', ...);
test('one document has a button of its own, several are named, one without a copy is a path', ...); // '마무리 문서 열기'
test('the report, what was let be, the clean-up and git pull stay', ...);
test('a cancelled run and one without a summary look as before', ...);
test('the notice of a finished run says how far it came', ...);
test('text of the AI is escaped', ...);
```

- [ ] **Step 2: 실패 확인**
- [ ] **Step 3: 구현.** 순서는 목업 화면 2: 제목 → "어디까지 됐나" 칸 → "남은 일" → 버튼. 테스트 칸에 "AI 보고"를 적는다. push 칸에는 저장소마다 반영 대상과 짧은 커밋을 적는다. `finish`가 없으면 지금의 `endedHtml` 그대로다
- [ ] **Step 4: CSS.** 완료 `done`, 직접 하실 일 `wait`, 실패 `fail`, 나머지 `todo`. 720px 이하에서는 칸을 세로로 쌓는다. 끝난 화면도 답하는 자리의 높이 규칙(화면의 절반, 넘치면 안에서 스크롤)을 지킨다
- [ ] **Step 5: 통과 확인.** 새 파일, `dashboard-run-dock`, `dashboard-run-job`(git pull 안내), `dashboard-routines-list` PASS
- [ ] **Step 6: 커밋.** `feat(dashboard): the end of a run shows what is done and what is left`

### Task 7: 문서를 하나로, 설명서, 전체 확인

**Files:**
- Modify: `src/dashboard/js/edit-job.js` (`JOB_TEXTS`), `README.md` (115, 129, 160~175, 190~197줄 부근), `DESIGN.md` ("반영 승인" 줄, 끝난 실행의 줄 추가)
- 저장소 밖: `~/.claude-alarm/flows/definitions.json`의 "내 작업 방식"(`flow-n15zpr3l`) `job`, `job-2` 지시
- Test: `test/dashboard-edit-job.test.ts`

- [ ] **Step 1: 기본 문구 테스트.** `JOB_TEXTS.test`는 두 언어 모두 테스트 문서를 따로 쓰라고 하지 않고 작업 문서 하나를 말한다. `JOB_TEXTS.push`는 같은 문서를 고치고 새 문서를 만들지 말라고 한다. FAIL 확인
- [ ] **Step 2: 기본 문구.** 한국어 문구(영어도 같은 내용):
  - `test` 5번: "돌리지 못한 확인은 통과로 적지 않는다. 확인할 항목과 방법은 작업 문서에 적는다", 새 7번: "프로젝트 규칙이 정한 곳에 작업 문서를 하나 쓴다. 이 실행의 문서가 이미 있으면 고친다. 지금 상태, 정할 것, 남은 일, 확인 방법, 기록 순으로 적고, 검토 원문은 옮겨 적지 않고 링크한다"
  - `push` 6번: "같은 작업 문서를 고친다. 남은 지적이나 테스트 문서를 새로 만들지 않는다. '정할 것'은 사용자가 고른 결과로 바꾼다. 배포할 것이 남았으면 '배포 대기'로 두고, 확인만 남았으면 프로젝트 규칙대로 마무리한다"
- [ ] **Step 3: README와 DESIGN.** 위 줄들을 새 동작에 맞게 고친다. 텔레그램에서 승인할 수 없는 경우의 목록에서 "커밋이 많아 잘림"을 빼고 "정할 것이 잘림"을 넣는다
- [ ] **Step 4: 화면 확인.** 격리한 HOME의 허브에 정할 것 2건인 승인, 정할 것이 없는 승인, 막힌 승인, 다 된 끝, 일부만 push된 끝, 건너뛴 끝을 저장해 띄우고 1280px과 390px, 밝은 화면과 어두운 화면을 찍어 목업과 비교한다
- [ ] **Step 5: 전체 확인.** `npx tsc --noEmit`, `npm run build`, `test-hub run --working`. 종료 코드 0이어야 한다. 3이면 허브 문제이므로 PC에서 대신 돌리지 않고 알린다
- [ ] **Step 6: 커밋.** `docs: one work document, and how a push is decided`
- [ ] **Step 7: 내 루틴의 지시.** 병합한 뒤에 한다. `definitions.json`을 `definitions.json.bak-<날짜>-finish`로 복사하고, 설계 6절대로 `job`의 5·7번과 `job-2`의 6번만 바꾼다. "배포할 것이 남았으면 배포 대기, push로 끝나는 프로젝트이고 확인만 남았으면 테스트 문서로 넘기고 완료"는 그대로 둔다. 저장은 `saveDefinition`으로 해서 형식 검사를 거친다. 바꾸기 전후를 사용자에게 보여 준다

## 배포 뒤 테스트 문서로 넘길 것

실제 텔레그램 봇에서 추천대로 진행, 하나씩 고르기, 재시작 뒤 이어서 고르기, 자세히 보기. 실제 AI가 정할 것을 너무 많이 올리지 않는지. 끝난 알림의 문장.
