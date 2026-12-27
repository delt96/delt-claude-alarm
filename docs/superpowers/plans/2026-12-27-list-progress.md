---
title: 목록 진행 표시 구현계획
project: claude_alarm
type: task
priority: medium
status: in-progress
startDate: 2026-12-27
progress: 0%
---

# 목록 진행 표시 구현계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 실행 목록만 보고 구현이 얼마나 남았는지 알 수 있게, 끝난 작업 수를 앞세우고 막대의 구현 칸을 넓혀 끝난 만큼 채운다.

**Architecture:** 허브가 보내는 카드에는 작업 수(`tasks`)와 단계 종류(`path[].kind`)가 이미 있으므로 대시보드만 고친다. 막대는 `strip.js`, 글은 `runs.js`가 만든다. 지난 실행 표가 함께 쓰는 `doingOf`는 그대로 두고 목록 전용 함수를 더한다.

**Tech Stack:** 브라우저 ES 모듈(묶지 않음), CSS, `node:test` + tsx, happy-dom. 새 패키지 없음.

**Spec:** 볼트 [[2026-12-27-목록-진행-표시-설계]]

**목업:** `docs/superpowers/plans/2026-12-27-list-progress-mockup.html`

## 시작 조건

- 여러 저장소 실행(`my5ewlks-bf3c63ae`)이 `main`에 병합된 뒤 시작한다. 새 worktree와 브랜치 `feat/list-progress`에서 한다
- 이 계획은 그 실행의 브랜치 71e60e4(작업 19개 중 6개 병합)를 읽고 썼다. 시작할 때 아래를 다시 확인하고, 다르면 계획을 먼저 고친다
  - T18이 고치는 `runs.js`: `runRowHtml`, `placeHtml`, `doingOf`의 모양과 저장소 이름을 만드는 `sourceOf`
  - T18이 고치는 `reader-runs.js`: `doingOf`를 쓰는 `stateOf`
  - T17·T18이 고치는 `strings.js`: 아래 문구 키가 이미 쓰이지 않는지
- 첫 커밋에 이 계획을 `docs/superpowers/plans/2026-12-27-list-progress.md`로, 목업을 `docs/superpowers/plans/2026-12-27-list-progress-mockup.html`로 넣는다. 병합 전에는 `main` 폴더에 파일을 만들지 않는다(진행 중인 실행이 원본 변경으로 볼 수 있다)

## Global Constraints

- `src/flow/card.ts`와 허브는 고치지 않는다. 남은 시간은 예측하지 않는다. 실행 화면 위쪽의 큰 띠(`stripHtml`)는 바꾸지 않는다
- 구현 칸은 **언제나** 다른 단계의 5배 폭이다. 시작 전, 진행 중, 끝난 뒤, 반복 구현 모두 같다
- 작업 수를 아는 것은 `tasks`가 있고 `tasks.total > 1`일 때다. 계획 문서가 없는 루틴에서는 허브가 전체를 작업 하나로 보아 `{ done: 0, total: 1 }`(끝나면 1)을 보내고, 반복 구현에서는 `tasks`를 보내지 않는다. 그래서 `tasks`가 있는지만 보면 안 된다. 카드만으로는 작업이 하나뿐인 계획과 구분할 수 없으므로 그 계획도 단계 순서와 통째로 칠한 칸으로 보인다
- 색은 `css/tokens.css`의 변수만 쓴다. `DESIGN.md`가 그라데이션을 막으므로 채움은 `::before`의 폭으로 그린다(목업의 gradient는 따르지 않는다)
- 문구는 `strings.js`에 한국어와 영어로 넣고 `t()`로 읽는다. 주석은 영어로, 코드만 보고 알 수 없는 것만 쓴다
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`, `npx tsc --noEmit`
- 확인용 허브는 `HOME`과 `USERPROFILE`을 임시 폴더로 격리하고 7900 포트를 쓰지 않는다. 상시 허브는 건드리지 않는다
- 로컬 `main` 병합은 최종 리뷰와 전체 테스트를 통과하면 묻지 않고 한다(사용자 승인, 2026-12-27). push와 npm 배포는 사용자에게 따로 묻는다

## 설계에서 더 정한 것

| 번호 | 정한 것 | 이유 |
|---|---|---|
| P1 | 구현 단계에서 답을 기다리는 카드도 작업 수를 알면 `작업 5/12`를 적는다. 몇 번째 단계인지는 화면 읽기 프로그램용 이름에만 넣는다 | 설계의 "답을 기다리는 카드도 같다"를 같은 규칙을 쓴다는 뜻으로 읽었다. 둘째 줄은 기다리는 이유가 차지한다. 자리도 지금 그대로다: 오른쪽 위에는 기다린 시간(`DESIGN.md`의 "기다리는 줄"), 작업 수나 단계 순서는 이유와 같은 줄의 오른쪽 |
| P2 | 기다리는 구현 칸은 `run` 대신 `wait` 색으로 채운다 | 지금 막대의 색 규칙을 지킨다 |
| P3 | 지휘자가 보는 중이면 둘째 줄은 `구현, 지휘자가 보는 중 · 8단계 중 7번째` | 오른쪽 위가 작업 수로 바뀌어도 단계 순서를 잃지 않게 한다 |
| P5 | 둘째 줄이 좁으면 하는 일의 글이 줄고 단계 순서는 끝까지 보인다 | `Implement: the conductor is deciding · step 4 of 6`은 290px 목록에서 잘린다. 단계 순서가 보이는 곳은 여기뿐이다 |
| P6 | 5배는 칸 사이의 틈을 빼지 않은 `flex` 비율이다. 묶음마다 틈의 수가 달라 실제 폭은 몇 % 다를 수 있다 | 설계가 5배를 어림값이라고 했고 목업도 같은 방식이다 |
| P4 | 지난 실행 표의 글(`구현 진행 중 · 작업 5/12`)은 그대로 둔다 | 표에는 오른쪽 위 자리가 없어 작업 수를 빼면 볼 곳이 없다 |

## Review Focus

- 계획 문서가 없는 루틴의 `tasks: { done: 0, total: 1 }`과 `tasks`가 없는 반복 구현: `작업 0/1`이 아니라 단계 순서와 통째로 칠한 칸을 보인다. `{ done: 0, total: 0 }`이 와도 `NaN%`가 없다 (Task 1, 2)
- 병렬 구현에서 한 작업만 멈춤: 칸이 `wait` 색으로 끝난 만큼 채워지고 작업 수가 남는다 (Task 1, 2)
- 끝난 작업이 0개: 구현 칸이 시작 전 칸과 구분된다. 옅은 `run` 바탕이 칸 전체에 깔린다 (Task 1)
- 구현 단계가 둘인 루틴: 둘 다 5배 폭이고 지금 단계인 칸만 부분으로 채운다 (Task 1)
- 지난 실행 표의 글이 바뀌지 않는다 (Task 2)

---

### Task 1: 막대의 구현 칸

**Files:**
- Modify: `src/dashboard/js/strip.js` (`miniStripHtml`)
- Modify: `src/dashboard/js/runs.js` (`miniStripHtml` 호출, `tasksKnown`)
- Modify: `src/dashboard/css/run.css` (`.mini`)
- Test: `test/dashboard-routines-list.test.ts`

**Interfaces:**
- Produces: `tasksKnown(card): { done, total } | null` (`runs.js` 안에서만 씀. `card.tasks?.total > 1`일 때만 값을 준다)
- Produces: `miniStripHtml(path, tasks)` (`strip.js`. `tasks`는 `tasksKnown`의 값)

- [ ] **Step 1: 실패하는 테스트 쓰기.** 파일에 있는 `working()`, `parallel()`, `later()`, `row()`를 쓴다

```ts
// Tasks T1 to T<total>; the first <done> of them are done
function counted(done: number, total: number, run = working()): FlowRun {
  run.artifacts[0].tasks = Array.from({ length: total }, (_, at) => ({ id: `T${at + 1}`, title: `Task ${at + 1}`, body: '', done: '' }));
  run.steps.implement.tasksDone = run.artifacts[0].tasks.slice(0, done).map(({ id }) => id);
  return run;
}
// Routines without a plan: the hub counts the whole work as one task, and tells no count for a loop
const noPlan = (over: Partial<FlowRun> = {}) => working({ artifacts: [], ...over });
function looping(over: Partial<FlowRun> = {}): FlowRun {
  const run = structuredClone(working(over));
  const node: any = run.definition.nodes.find(({ id }) => id === 'implement');
  node.implement = { ...node.implement, mode: 'loop' };
  return run;
}
const cells = (page: any, id = 'run:r1') => [...row(page, id).querySelectorAll('.mini b')].map((b: any) => [b.className, b.getAttribute('style') ?? '']);

test('the implementation is five times as wide in the list and fills with its tasks', async () => {
  const page = await openRoutines({ language: 'ko', runs: [counted(5, 12)] });
  assert.deepEqual(cells(page).filter(([look]) => look.includes('run')), [['run part', '--w:5;--p:42%']]);
  await page.push(later(counted(0, 12)));
  assert.deepEqual(cells(page).filter(([look]) => look.includes('run')), [['run part', '--w:5;--p:0%']]);
});

test('without a count the whole implementation is painted', async () => {
  assert.deepEqual(flowCard(noPlan()).tasks, { done: 0, total: 1 });
  assert.equal(flowCard(looping()).tasks, undefined);
  const page = await openRoutines({ language: 'ko', runs: [noPlan(), looping({ id: 'r2' })] });
  for (const id of ['run:r1', 'run:r2']) assert.deepEqual(cells(page, id).filter(([look]) => look.includes('run')), [['run', '--w:5']]);
});

test('an implementation that waits fills in the colour of waiting', async () => {
  const run = parallel({ T2: { kind: 'merge_conflict', files: ['a'] } as any });
  run.steps.implement.tasks!.T1.status = 'merged';
  const page = await openRoutines({ language: 'ko', runs: [run] });
  assert.deepEqual(cells(page).filter(([look]) => look.includes('wait')), [['wait part', '--w:5;--p:50%']]);
});
```

  순수 함수 테스트도 더한다: 구현 단계가 둘이고 앞의 것이 `done`, 뒤의 것이 `run`인 `path`를 `miniStripHtml(path, { done: 1, total: 4 })`에 넣는다. 두 `b` 모두 `--w:5`이고, `part`와 `--p:25%`는 뒤의 것에만 있다. 두 구현이 든 묶음의 `<i>`는 `--n`이 폭의 합이다.

- [ ] **Step 2: 실패 확인.** `node --import tsx --import ./test/isolate-home.ts --test test/dashboard-routines-list.test.ts`. 새 테스트가 `style`과 `part`가 없어 FAIL
- [ ] **Step 3: `miniStripHtml(path, tasks)` 구현**
  - 폭: `kind === 'implement'`이면 5, 아니면 1. 5인 칸만 `style`에 `--w:5`를 적는다. 묶음 `<i>`의 `--n`은 칸 폭의 합이다. `stripHtml`의 `--n`은 지금처럼 단계 수로 둔다
  - 부분 채움: `tasks`가 있고 구현 칸이 `isCurrent`이면 클래스에 `part`, `style`에 `--p:<Math.round(done / total * 100)>%`를 더한다
- [ ] **Step 4: CSS.** `.mini b`는 `flex: var(--w, 1) 1 0`. `.mini b.part`의 바탕은 그 상태 색(`--run`이나 `--wait`)의 28%를 `transparent`와 섞은 색이고, `.mini b.part::before`가 폭 `var(--p)`, 높이 100%를 상태 색 그대로 칠한다
- [ ] **Step 5: 통과 확인.** 같은 명령이 PASS. 칸 수를 세는 기존 테스트(`.mini b` 6개)도 그대로 PASS
- [ ] **Step 6: 커밋.** `feat(dashboard): show how much of the implementation is done in the list`

### Task 2: 카드의 글과 디자인 문서

**Files:**
- Modify: `src/dashboard/js/runs.js` (`placeHtml`, `runRowHtml`)
- Modify: `src/dashboard/js/strings.js`
- Modify: `src/dashboard/css/run.css` (둘째 줄)
- Modify: `DESIGN.md` (토큰의 `strip`, "실행의 줄")
- Modify: `README.md` ("In the list" 문단)
- Test: `test/dashboard-routines-list.test.ts`, `test/dashboard-past-runs.test.ts`

**Interfaces:**
- Consumes: Task 1의 `tasksKnown(card)`
- `doingOf(card)`의 서명과 결과는 바꾸지 않는다

문구:

| 키 | 한국어 | 영어 |
|---|---|---|
| `run.place` | `{at}/{n}단계` | `step {at}/{n}` |
| `run.placeOf` | `{n}단계 중 {at}번째` | `step {at} of {n}` |
| `run.tasksAt` | `작업 {total}개 가운데 {done}개 끝남, {n}단계 가운데 {at}번째` | `{done} of {total} tasks done, step {at} of {n}` |

- [ ] **Step 1: 실패하는 테스트 쓰기**

```ts
const side = (page: any, id = 'run:r1') => row(page, id).querySelector('[role="img"]');

test('an implementation tells its tasks first and its step below', async () => {
  const page = await openRoutines({ language: 'ko', runs: [counted(5, 12)] });
  assert.equal(clean(side(page)), '작업 5/12');
  assert.equal(side(page).getAttribute('aria-label'), '작업 12개 가운데 5개 끝남, 6단계 가운데 4번째');
  assert.equal(told(page, 'run:r1'), 'Implement 진행 중 · 6단계 중 4번째');
});

test('any other step, and an implementation without a count, tells its step', async () => {
  const page = await openRoutines({ language: 'ko', runs: [sddRun(), noPlan({ id: 'r2' }), looping({ id: 'r3' })] });
  assert.deepEqual(['run:r1', 'run:r2', 'run:r3'].map((id) => clean(side(page, id))), ['3/6단계', '4/6단계', '4/6단계']);
  for (const id of ['run:r2', 'run:r3']) {
    assert.equal(side(page, id).getAttribute('aria-label'), '6단계 가운데 4번째');
    assert.equal(told(page, id), 'Implement 진행 중');
  }
});

test('an implementation that waits keeps the reason and tells its tasks', async () => {
  const run = parallel({ T2: { kind: 'merge_conflict', files: ['a'] } as any });
  const page = await openRoutines({ language: 'ko', runs: [run] });
  assert.equal(clean(side(page)), '작업 0/2');
  assert.equal(told(page, 'run:r1'), 'T2 합치기 충돌');
  assert.ok(row(page, 'run:r1').querySelector('[data-wait]'));
});
```

  - 기존 테스트 `a run the conductor looks at is not yellow`의 기대값을 바꾼다: `'Implement: the conductor is deciding · step 4 of 6'`, `'Implement in progress · step 4 of 6'`, 이름표 `'0 of 2 tasks done, step 4 of 6'`
  - `test/dashboard-past-runs.test.ts`에 진행 중인 구현의 상태 글이 영어로 `Implement in progress · tasks 0/2`인 테스트를 더한다. 이 테스트는 처음부터 PASS여야 한다(P4를 고정)
- [ ] **Step 2: 실패 확인.** 새 목록 테스트가 `4/6` 같은 옛 글 때문에 FAIL
- [ ] **Step 3: 구현**
  - `placeHtml(card)`: `tasksKnown(card)`이 있으면 `run.tasks`와 이름표 `run.tasksAt`, 없으면 `run.place`와 지금의 이름표 `run.stepAt`
  - 목록의 둘째 줄: 작업 수를 알면 `run.working`(지휘자가 보는 중이면 `run.judging`) 뒤에 ` · `와 `run.placeOf`. 모르면 `run.working`이나 `run.judging`만
  - 작업 수를 아는 둘째 줄은 `.row-line` 안을 둘로 나눈다: 하는 일(`run.working`/`run.judging`)은 줄면서 말줄임표가 붙고, ` · `와 `run.placeOf`는 줄지 않는다(P5). `list.css`의 `.row-sub`처럼 `display: flex`와 `white-space: pre`를 쓴다. `.row-line` 전체의 `textContent`는 테스트의 글과 같아야 한다. CSS는 `src/dashboard/css/run.css`에 둔다
- [ ] **Step 4: 통과 확인.** 두 테스트 파일 PASS, 그다음 `npm test`와 `npx tsc --noEmit` 통과
- [ ] **Step 5: `DESIGN.md`와 `README.md`.** `README.md`의 "In the list" 문장은 `the step it is at`을 `the step it is at (or, during an implementation with several tasks, how many of them are done)`으로 고치고, 구현이 띠에서 넓은 칸이며 작업이 끝날수록 채워진다고 적는다. `DESIGN.md`: "실행의 줄"의 "몇 번째 단계인지"를 "구현 중이면 끝난 작업 수, 그 밖에는 몇 번째 단계인지"로 고치고, 목록의 띠에서 구현 칸은 5배 폭이며 끝난 작업만큼 채우고 나머지는 같은 색의 28%라고 적는다
- [ ] **Step 6: 눈으로 확인.** 격리한 허브에서 진행 중, 기다림, 시작 전, 반복 구현 카드를 목업과 비교한다. 밝은 테마와 어두운 테마, 720px 이하, 영어를 본다. 긴 제목과 `작업 12/19`가 겹치지 않는지, 긴 단계 이름과 영어 지휘자 문구에서도 단계 순서가 보이는지 확인한다. 기다리는 구현은 노란 칸이 끝난 만큼 채워지고 이유 옆에 작업 수가, 반복 구현은 통째로 칠한 넓은 칸과 `n/m단계`가 보여야 한다. 카드의 상태는 저장소 밖에 만든 견본 페이지로 본다. 이 worktree의 `src/dashboard` 파일을 쓰고, `counted(5, 12)`, `parallel(...)`, `looping()` 같은 실행을 `flowCard`에 넣어 만든 카드를 넣는다. 격리한 허브는 실행이 없어 빈 목록만 나오므로, 빌드한 파일을 확인할 때만 쓴다
- [ ] **Step 7: 커밋.** `feat(dashboard): tell the tasks of an implementation first in the list`

## 끝난 뒤

- 볼트의 설계와 이 계획에 결과를 적고 `obsidian_complete_note`로 옮긴다. 그다음 [[2026-12-27-작업-루틴-사진-첨부-구현계획]]을 시작한다
