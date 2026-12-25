# 세션 화면 3번 배포 구현계획: 작업 루틴 편집 화면

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 작업 루틴 편집 화면을 iframe에서 꺼내 대시보드에 합치고, 새 디자인과 두 언어로 바꾼다. `실행 기록`과 `flow.html`, `/flow` 주소는 없앤다.

**Architecture:** `flow.html`의 편집 코드를 세 층으로 나눈다. 정의를 받아 새 정의를 돌려주는 순수한 함수(`edit-model.js`, `edit-setup.js`), 열기·저장·삭제·다시 읽기를 맡는 상태(`edit.js`), 그리고 그리는 쪽이다. 가운데에는 루틴과 단계, 오른쪽 칸 위에는 고른 단계의 설정을 그린다. 순수한 함수는 먼저 옮기고 예전 화면이 불러 쓰게 해, 화면을 바꾸기 전에 규칙이 그대로인지 지금 테스트로 확인한다.

**Tech Stack:** 브라우저 ES 모듈(묶지 않음), `node:test` + tsx, 테스트에만 쓰는 happy-dom. 새 패키지 없음.

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-23-흐름-4단계-세션-화면-설계.md`의 "Routines (㊲ ~ ㊴)", "지금 있는 기능의 새 자리", "갱신과 입력", "확인 방법"

**부록:** [문구 표](2026-12-25-routine-editor-strings.md), [확정 목업](2026-12-23-session-screen-mockup.html)(위쪽 막대에서 편집 화면을 고른다. 코드의 `flowsPage()`)

## 시작 조건

- 화면 코드의 사실은 `main` e3cf376(1.23.0)에서 확인했다. 다르면 계획을 먼저 고친다
- `main`이 아니라 새 worktree와 브랜치 `feat/routine-editor`에서 한다. 이 계획과 문구 표를 첫 커밋에 넣는다

## Global Constraints

- 프레임워크, 새 빌드 도구, 실행에 쓰는 새 패키지를 들이지 않는다
- **편집 화면이 하는 일은 바꾸지 않는다. 모양과 배치, 언어만 바꾼다.** 허브의 API, 저장되는 정의의 모양, 검사 규칙은 그대로다. 예외는 아래 "설계에서 더 정한 것"뿐이다
- 배치, 간격, 글자 크기는 목업의 `[data-look="desk"]`이 기준이고 색은 `css/tokens.css`의 변수만 쓴다. `.mockbar`와 번호 표시는 옮기지 않는다
- **노란색(`--wait`)을 이 화면에 쓰지 않는다.** 저장 안 됨과 경고는 `--note`, 오류와 삭제는 `--bad-text`, 고른 단계는 `--focus` 테두리다
- 구역은 1px 선과 여백으로 나누고 상자로 감싸지 않는다. 그림자를 쓰지 않는다. 그라데이션은 검토 단계의 빗금에만 쓴다. 단계에 아이콘을 쓰지 않는다. 숫자와 시각만 고정폭 글꼴이다
- 화면의 글은 모두 문구 표에서 오고 `t()`로 그릴 때 읽는다. 모듈을 불러올 때 읽어 두면 언어를 바꿔도 남는다. 표에 없는 글이 필요하면 표에 먼저 더한다. 루틴·단계·모델의 이름과 허브가 보낸 이유는 번역하지 않는다
- 허브가 보낸 한국어 문장을 구분하는 정규식(`(?:Codex\(GPT\)|Gemini)가 꺼져 있음`)은 한국어 그대로 둔다
- 바뀌는 값은 모두 `state.js`의 `state`에 둔다. 모듈은 불러올 때 `document`·`window`·`localStorage`를 건드리지 않는다. 새 파일은 `js/`와 `css/` 바로 아래에 둔다(`/assets/`는 하위 폴더를 내주지 않는다)
- 이름, 이유, 모델 이름을 HTML에 넣을 때는 `esc()`를 거친다
- 폭 기준은 1180px과 720px이다. 720px 이하에서 누르는 것은 높이 44px 이상이다
- 화면을 만드는 작업은 시작할 때 taste-skill의 `references/app-screens.md`를 읽는다. impeccable은 쓰지 않는다
- 주석은 영어로, 코드만 보고 알 수 없는 것만 쓴다. `flow.html`에서 함수를 옮길 때 이유를 적은 주석도 함께 옮긴다
- 허브를 띄우는 확인은 `HOME`과 `USERPROFILE`을 격리하고 7900 포트를 쓰지 않는다. 프로세스는 자기 PID만 종료한다
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`, `npx tsc --noEmit`
- 커밋은 그 작업의 Files에 적은 파일만 이름으로 `git add`한다

## Review Focus

- 이름이나 지시문에 한글을 조합하는 중에 다른 창에서 저장하거나 설정을 바꿔 정의가 다시 읽힘: 글과 커서, 조합이 끊기지 않는다 (Task 4)
- 저장을 누른 뒤 답이 오기 전에 더 고치거나, 다른 화면으로 나가려 함: 더 고친 것은 저장 안 됨으로 남고, 나가기는 답이 올 때까지 막힌다 (Task 2)
- 저장하지 않은 편집을 둔 채 목록의 세션, 알림, 지난 실행의 `대화 보기`로 나감: 어느 길로 나가도 한 번만 묻고, 남기로 하면 고른 세션과 안 읽은 수가 그대로다 (Task 2)
- 1024px나 휴대폰에서 단계를 눌러 오른쪽 칸을 열고 고친 뒤 닫음: 고친 것이 남고, 초점이 그 단계로 돌아오고, 저장 단추가 보인다 (Task 4)
- 15단계 루틴이나 이름이 아주 긴 루틴·단계: 가운데가 옆으로 밀리지 않고 저장 단추가 화면에서 사라지지 않는다 (Task 3, 7)

## 설계에서 더 정한 것

번호는 2번 배포에서 이어진다.

| 번호 | 정한 것 | 이유 |
|---|---|---|
| D27 | 나갈 때, 되돌릴 때, 다시 불러올 때, 삭제할 때, 고친 루틴을 복제할 때는 지금처럼 브라우저의 확인 창으로 묻는다. 고친 기본 루틴을 저장할 때 이름을 묻는 창도 그대로다 | 설계가 "지금처럼 묻는다"고 정했다. 묻는 동안 다른 갱신이 끼어들지 못해 답한 내용과 버리는 내용이 같다 |
| D28 | 확인 창은 단추를 누른 `Enter`를 뗀 뒤에 연다(`onceEnterIsUp`) | 누르고 있는 `Enter`가 확인 창의 `확인`까지 누른다. 1·2번 배포의 규칙과 같다 |
| D29 | 새 루틴, 사본, 큰 단계, 등급, 새 단계의 처음 이름은 만들 때의 화면 언어로 정하고, 그 뒤에는 사용자의 이름으로 다룬다 | 저장된 이름은 언어를 바꿔도 번역하지 않는다 |
| D30 | 지휘자는 단계 아래 한 줄에 요약을 보이고, `바꾸기`를 누르면 그 자리에서 펼친다 | 목업의 모양이다. 오른쪽 칸은 고른 단계의 자리다 |
| D31 | 단계를 직접 누르거나, 더하거나, 문제 목록에서 고르면 접힌 폭에서 오른쪽 칸이 열린다. 루틴을 고르거나 다시 읽어서 저절로 골라진 단계는 칸을 열지 않는다 | 열리면 단계 줄을 가린다. 휴대폰에서는 화면 전체를 덮는다 |
| D32 | 끌기 말고도 `앞으로 옮기기`, `뒤로 옮기기` 단추와 `Alt`+방향키, `Delete`를 그대로 둔다 | 휴대폰에서는 끌어서 옮길 수 없다 |
| D33 | 위쪽의 AI별 한도, `실행 기록`, 저장하지 않은 편집이 있는 루틴의 실행 막기는 옮기지 않는다 | 설계의 표. 각각 Usage, 지난 실행과 대화, 나갈 때의 확인이 대신한다 |
| D34 | `Routines` 단추는 지금처럼 `flow`만 본다. `/flow`는 허브에서 없애고 404로 답한다 | 새 화면은 `/api/flows/` 주소만 쓴다. 1.22 이하 허브에서도 편집은 되고, 멈춘 실행에 답하는 것만 허브를 재시작해야 한다. README에 적는다 |

### 이번에 하지 않는 것

- 명령·도구 작업 단계(5단계), 끝난 실행에 물어보기(4번 배포)
- 기본 루틴의 단계 이름 번역. 정의에 저장된 이름이다
- 허브가 보낸 이유의 번역

## 파일 구조

작업의 Files에 적은 `js/…`, `css/…`, `index.html`, `flow.html`은 모두 `src/dashboard/` 아래다.

| 파일 | 책임 |
|---|---|
| `js/edit-model.js`(새 파일) | 정의를 고치는 순수한 함수: 단계 더하기·옮기기·지우기, 큰 단계, 되돌릴 단계, 저장할 모양, 바뀌었는지, 문제 목록, 이름 검사 |
| `js/edit-setup.js`(새 파일) | 단계 하나의 설정을 고치는 순수한 함수: 폼의 값, 담당 목록, 등급, 회차, 도움, 반복 |
| `js/edit-roles.js`(새 파일) | 모델 고르기: 고른 모델, 모델 목록, 목록 다시 읽기, 끌어서 순서 바꾸기 |
| `js/edit.js`(새 파일) | 정의 읽기, 열기, 저장, 삭제, 복제, 되돌리기, 떠날 때 묻기 |
| `js/edit-page.js`(새 파일) | 가운데: 루틴 단추 줄, 이름, 저장, 안내, 문제 목록, 지휘자 |
| `js/edit-steps.js`(새 파일) | 가운데: 큰 단계와 단계, 끌기, 큰 단계 이름 |
| `js/edit-form.js`, `js/edit-implement.js`(새 파일) | 오른쪽 칸: 고른 단계의 설정, 그 안의 구현 설정 |
| `css/edit.css`(새 파일) | 편집 화면과 단계 설정 |
| `js/views.js`, `main.js`, `state.js`, `routine-meta.js`, `request.js`, `settings.js`, `strings.js`, `index.html`, `css/pages.css` | 연결. iframe에 관한 것을 뺀다 |
| `src/hub/server.ts` | `/flow`를 뺀다 |
| `test/helpers/editor.ts`(새 파일) | 편집 화면을 여는 도우미 |

## 작업 순서

1 → 2 → 3 → 4 → 5 → 6 → 7. 모두 앞 작업의 파일을 고치므로 차례로 한다. Task 2부터 Task 5까지는 브랜치 안에서만 편집 기능이 덜 갖춰진 상태다. 그동안 `flow.html`과 그 테스트는 지우지 않는다.

---

### Task 1: 편집 규칙을 모듈로 빼기

의존: 없음

**Files:**
- Create: `js/edit-model.js`, `js/edit-setup.js`, `test/edit-model.test.ts`, `test/edit-setup.test.ts`
- Modify: `flow.html`, `js/strings.js`
- Test: `test/dashboard-flow.test.ts`

**Interfaces:**
- Produces: `flow.html`의 아래 함수를 이름과 인자 그대로 옮긴다

| 모듈 | 옮기는 함수 |
|---|---|
| `edit-model.js` | `nextNodeId`, `newNode`, `lanesOf`, `chainEdges`, `withPhase`, `newPhaseName`, `insertStep`, `moveStep`, `shiftStep`, `removeStep`, `splitLane`, `renameLane`, `withLineRework`, `reworkTargets`, `aiStarts`, `setRework`, `hasWorkBefore`, `reworkProblem`, `reworkNote`, `stableJson`, `snapshotNode`, `editSnapshot`, `isDirty`, `nodeErrorMap`, `issueRows`, `reservedNodes`, `toEditShape`, `startEdit`, `editSaveBody`, `applyConductor`, `editSelection`, `sourceFor`, `flowListRows`, `nameKey`, `availableFlowName`, `newFlowSource`, `nameProblem`, `reopenPlan`, `leaveCheck`, `isAiName`, `trimBlank`, `KINDS`, `NO_AI_KINDS` |
| `edit-setup.js` | `MAX_ROLES`, `MAX_REVIEWERS`, `addRole`, `removeRole`, `moveRole`, `applyRoles`, `formFieldsFor`, `onFailModes`, `implementTabs`, `withImplement`, `setImplementSetting`, `defaultTiers`, 등급 규칙·조건 함수(`addTierRule` … `applyTierOrder`), `parseTierOrder`, 검토자와 회차 함수(`addReviewer` … `removeFixRound`), `addImplementHelp`, `setImplementHelp`, `removeImplementHelp`, `loopCommandChoices`, `changeCondition`, `applyImplementEdit`, `FORM_RANGES`, `formNumber`, `dropUnpairedEffort`, `applyFormValue`, `applyRetryCount`, `formNumberValue` |

  - 모양이 바뀌는 것 셋: `reworkNote`는 `lane.backTo`·`lane.backToMax`·`lane.handsOn`을 쓰고 `withDirection`은 없앤다. `renameLane`의 `error`와 `nameProblem`은 문장을 그대로 돌려준다(`t()`로 만든 것). `parseTierOrder`의 `why`도 같다
  - `needsLeaveConfirm`은 `isDirty`와 같아 없앤다. `issueRows`의 `DEF_ERROR_TEXT`는 `issue.<code>`가 된다. 문구 표에 없는 code는 허브의 `message`를, 그것도 없으면 `issue.unknown`을 쓴다
  - 옮기지 않고 지우는 것 둘: `comboOptions`(지금도 테스트에서만 부른다)와 `warningNotice`. 저장 문구 뒤에는 `edit.warned`만 붙이고, 경고의 내용은 문제 목록이 보인다
- 규칙:
  - `flow.html`은 이 모듈들을 불러 쓰고 자기 사본을 지운다. 예전 화면은 `ko`로 고정돼 있으므로 글이 표의 새 문구로 바뀔 뿐 동작은 같다
  - 옮긴 함수의 테스트는 두 새 테스트 파일로 옮기고 모듈을 직접 부른다. 기대값에서 바꾸는 것은 문구뿐이다. `dashboard-flow.test.ts`의 `MODULES`에 두 모듈을 더하고, 남은 페이지 테스트의 문구 기대값을 고친다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('what a new routine is called follows the language, and stays as it was named', () => {
  setLanguageSetting('en');
  const source = newFlowSource(['New routine'], { claude: [], codex: [], gemini: [] });
  assert.equal(source.name, 'New routine 2');
  assert.deepEqual(source.nodes.map((n: any) => n.label), ['Chat', 'Implement', 'Report']);
  setLanguageSetting('ko');
  const edit = startEdit(source, { origin: 'new', name: source.name, hash: 'h1' });
  assert.equal(edit.name, 'New routine 2');
  assert.equal(insertStep(edit, newNode('write', edit.nodes, {}), null).nodes.at(-1).phase, '큰 단계 1');
});

test('every error code of the hub has a text in both languages', () => {
  const codes = [...DEFINITION_TS.matchAll(/addError\('(\w+)'/g)].map((m) => m[1]);
  assert.ok(codes.length > 10, 'the file is read');
  for (const code of new Set(codes)) assert.ok(Object.hasOwn(STRINGS, `issue.${code}`), code);
});
```

  - `'the old page keeps no copy of the editing rules'`: 지금의 `'the Flow page keeps no copy of what the modules have'`에 두 모듈을 더한다
  - `'tier names of a new setup follow the language'`: 영어면 `['Low', 'Middle', 'High']`이고 규칙과 `rest`도 같은 이름을 쓴다
  - `'an issue without a known code shows the words of the hub'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `edit-model.js`가 없어 FAIL
- [ ] **Step 3: 구현.** 문구 표의 글을 모두 `strings.js`에 넣고, 함수를 옮긴다
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS. 옮긴 테스트의 수를 세어 옮기기 전과 같은지 적는다(`comboOptions`와 `warningNotice`의 것만 빠진다)
- [ ] **Step 5: 커밋.** `git commit -m "refactor(dashboard): move the editing rules of a routine into modules"`

### Task 2: 편집 화면의 틀, 저장과 떠나기

의존: Task 1

**Files:**
- Create: `js/edit.js`, `js/edit-page.js`, `css/edit.css`, `test/helpers/editor.ts`, `test/dashboard-edit.test.ts`
- Modify: `index.html`, `js/views.js`, `js/main.js`, `js/state.js`, `js/routine-meta.js`, `js/request.js`, `js/settings.js`, `css/pages.css`
- Test: `test/dashboard-shell.test.ts`, `test/dashboard-sessions.test.ts`, `test/dashboard-settings.test.ts`, `test/helpers/dashboard.ts`

**Interfaces:**
- Consumes: `edit-model.js`, `request`, `onceEnterIsUp`, `lock`, `keyed`, `routineName`, `openSettings`
- Produces:

```js
// state.js
// state.editor: { defs, defsError, edit, node, busy, message, notice, renaming, lane, drag, tab, conductorOpen, off }
//   defs: the last GET /api/flows/definitions; edit: what startEdit() made; node: the id of the chosen step
//   message: { key, params, bad, reload } | null, put into words when it is drawn; notice: the same, above the steps
//   renaming: the name before the box was opened, or null; lane: { index, text, error } | null; drag: { id } | null

// edit.js
export function initEditor();
export function openEdit(edit, node = null);      // null closes
export function selectRoutine(id, preset);
export function newRoutine(); export function copyRoutine(); export function deleteRoutine();
export function saveEdit(); export function revertEdit(); export function reloadEdit();
export function hasUnsaved();                     // counts an open lane name that differs
export function syncEdit();                       // takes the newest definitions into an unchanged edit, unless a field has the focus
export function changeEdit(change, node);         // Object.assign on the edit, then refresh('editor'); node: the step to choose
export function changeNode(id, change);           // change(node) -> node; an equal result draws nothing

// views.js: the page tells how it may be left, so that views.js does not import it
export function guardRoutines({ mayLeave, hasUnsaved });   // mayLeave() asks, and drops the edit when the answer is yes
export function routinesMayClose();                        // for settings.js, as now

// routine-meta.js
export function readMeta();                       // reads now and resolves to state.routineMeta; the newest read wins
export async function refreshModels();            // POST /api/flows/models/refresh, then state.routineMeta.value.models

// request.js: a refused answer also has status (undefined when the hub could not be reached)
```

- Produces(테스트, `helpers/editor.ts`):

```ts
/** The built-in SDD and one routine of the user ('mine', "내 흐름"), as the hub answers for them */
export const flowMeta: (over?: object) => object;
export const flowDefs: (over?: object) => object;
export async function openEditor(options?: { meta?: object; defs?: object } & Parameters<typeof openDashboard>[0]): Promise<Page>;
// Page of openDashboard with features ['flow', 'flow_cards'] and the Routines view open, plus
//   confirms: string[]; prompts: string[]; answer(...values): what the next confirm()/prompt() returns; an unexpected one fails
//   hold(route): the answer of the route waits; returns release(status, body)
export const step: (page: Page, id: string) => any;                       // the button of a step
export async function rename(page: Page, name: string): Promise<void>;     // opens the name box, types, Enter
export async function addStep(page: Page, lane: number, kind: string): Promise<void>;  // from Task 3 on
export async function change(page: Page, field: string, value: string | boolean): Promise<void>;  // input and change events on a field of #stepForm, from Task 4 on
```

- 규칙:
  - `#routinesView`는 iframe 대신 `pagehead`(제목과 ×) 아래에 스크롤되는 `.page > .col`을 둔다. 순서는 목업과 같다: 루틴 단추 줄(`.flowtabs`), 이름 줄(`.flowbar`), 안내와 문제 목록, 단계, 지휘자. **이름 줄은 스크롤해도 위에 붙어 있다**(15단계 루틴에서도 저장할 수 있게)
  - 단추 줄: 내 루틴이 먼저, 그 뒤에 기본 루틴(`edit.builtIn`), 끝에 `새 작업 루틴`. 고른 것은 `aria-pressed="true"`. 기본 루틴의 이름은 `routineName`으로 보인다. 저장하지 않은 새 루틴도 단추 하나로 나온다
  - 이름 줄: 이름, `이름 바꾸기`(기본 루틴에는 없음), `복제`(새 루틴에는 없음), `삭제`(내 루틴에만), 저장 결과, `저장 안 됨`, `되돌리기`, `저장`. 저장할 수 없으면 단추를 끄고 이유를 `title`과 이름 칸 아래에 적는다
  - 처음 열면 내 루틴의 첫째, 없으면 기본 루틴의 첫째를 연다. 다른 곳에 다녀오면 보던 루틴이 그대로다
  - 정의와 meta는 화면을 열 때, `flow_config`가 올 때, 다시 연결할 때, 창에 돌아올 때(`focus`, `visibilitychange`. 이 화면이 열려 있을 때만) 다시 읽는다. 늦게 온 옛 답, 저장이나 삭제 전에 시작한 읽기의 답, 작업 루틴을 끄기 전에 보낸 요청의 답은 버린다
  - 저장, 삭제, 다시 읽기의 규칙은 `flow.html`의 `saveEdit`, `deleteFlow`, `reloadEdit`, `syncEdit`, `copyFlow`와 같다. 저장하는 동안 고친 것은 저장 안 됨으로 남고(`edit.savedOlder`), 409면 `다시 불러오기`를 보이고, 다른 곳에서 바뀐 루틴을 지울 때는 한 번 더 확인하게 한다
  - 나가기: `views.js`의 `openView`·`closeView`·`showConversation`이 `mayLeave`를 부른다. 저장하거나 읽는 중이면 `alert(edit.askBusy)` 뒤 남는다. 버리기로 하면 편집을 저장된 내용으로 되돌리고 나간다. 창을 닫거나 새로고침할 때는 저장하지 않은 편집이 있을 때만 `beforeunload`가 막는다
  - 다른 곳에서 작업 루틴을 끄면: 저장하지 않은 편집이 없으면 대화로 돌아가고, 있으면 화면을 남기고 `edit.turnedOff`를 보이며 저장·삭제·복제·새로 만들기를 끈다. 다시 켜면 이어서 저장할 수 있다
  - 안내: 정의나 meta를 읽지 못한 이유, 허브가 알린 문제(`problems`, 같은 것은 한 번), 지금 편집의 `notice`. 시작할 수 없는 이유와 저장소·구현 허용 안내는 New의 작업 루틴 탭에 이미 있어 여기서는 보이지 않는다
  - 문제 목록은 이름 줄 아래에 있다. 줄을 누르면 그 단계를 고른다(지운 단계와 루틴 전체의 문제는 누를 수 없다)
  - `main.js`의 `answerRoutinesPage`와 `window.canOpenFeatureSettings`·`openFeatureSettings`, `views.js`의 iframe 코드와 `railVisible`의 Routines 예외, `pages.css`의 `[data-view="routines"]` 두 줄을 지운다. 오른쪽 칸이 이 화면에서도 보이므로 알림을 본 것으로 치는 규칙도 다른 화면과 같아진다
  - `helpers/dashboard.ts`의 `setFlowPage`를 없애고, 이것을 쓰던 테스트(`dashboard-shell`, `dashboard-sessions`, `dashboard-settings`)는 `openEditor`로 진짜 편집을 만들어 확인한다. `'the Routines page opens the Routine tab only where it may be used'`는 지운다(편집 화면에 설정을 여는 단추가 없다. New의 같은 단추는 `dashboard-new-routine`이 확인한다)

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('every way out asks once about an unsaved edit', async () => {
  const page = await openEditor({ language: 'ko', sessions: [session({ id: 's1' }), session({ id: 's2' })] });
  await rename(page, '고친 이름');
  assert.equal(page.$('#editDirty').hidden, false);
  for (const way of ['#routinesView [data-close]', '#settingsButton', '#newButton', '[data-id="s2"]']) {
    page.answer(false);
    await page.click(way);
    assert.deepEqual([page.state.view, page.confirms.length], ['routines', 1], way);
    page.confirms.length = 0;
  }
  page.answer(true);
  await page.click('[data-id="s2"]');
  assert.deepEqual([page.state.view, page.state.selectedSession], ['chat', 's2']);
  await page.click('#routinesButton');
  assert.equal(page.text('#editTitle'), '내 흐름', 'the edit was dropped');
});

test('a change made while saving stays unsaved, and leaving waits for the answer', async () => {
  const page = await openEditor({ language: 'en' });
  await rename(page, 'First');
  const release = page.hold('POST /api/flows/definitions/mine');
  await page.click('#editSave');
  await rename(page, 'Second');
  page.answer(undefined); // the alert
  await page.click('#settingsButton');
  assert.equal(page.state.view, 'routines');
  await release(200, { id: 'mine', hash: 'h2', warnings: {} });
  assert.equal(page.text('#editMsg'), 'Saved "First". What you changed since is not saved yet');
  assert.equal(page.$('#editDirty').hidden, false);
  assert.equal(page.text('#editTitle'), 'Second');
});
```

  - `loadFlowPage`를 쓰던 테스트 가운데 고르기·저장·이름·복제·삭제·다시 읽기·작업 루틴 끄기를 확인하는 것을 `dashboard-edit.test.ts`로 옮긴다: `'saving a built-in flow asks for a name and leaves the original'`, `'after a save the same step stays selected'`, `'a file changed elsewhere replaces a clean edit and keeps a changed one'`, `'a new flow starts with chat, implement and report'`, `'revert and leaving discard edits, including a copied draft'`, `'a delete refused as changed reloads and says so'`, `'a delete conflict with the same hash shows the hub reason…'`, `'an old read that ends after a save changes nothing'`, `'a definition read waits for a save, and a stale read cannot undo a delete'`, `'delete refuses an outside change that was hidden by field focus when pressed'`, `'coming back to the window reads the flows again'`, `'an own flow with an id differing only by case…'`, `'copying a changed flow moves every change to the copy and says so'`, `'a second delete closes an untouched name field…'`, `'flow_config reads the settings once, and the newest read wins'`, `'answers to requests sent before Flow went off are dropped…'`, `'a tab that reconnects to a hub with Flow off shows no error and keeps the edit'`, `'with Flow off an issue row still selects its node…'`. 단계나 설정을 거쳐야 하는 것은 이름을 바꾸는 것으로 편집을 만들고, 그럴 수 없으면 Task 3·4로 넘긴다
  - `'the column on the right stays beside the routines'`: 1440px에서 알림과 사용량이 보이고, 1024px에서는 접혀 있다
  - `'Enter that deletes a routine asks once it is let go'`(`holdEnter`, `letGo`)
  - `'closing the window asks only with an unsaved edit'`: `beforeunload`의 `defaultPrevented`
  - `'changing the language keeps the edit and an open name box'`: 이름 칸에 쓰던 글이 남고 단추의 글만 바뀐다
  - `'names and reasons are escaped'`: 이름과 허브의 오류에 `<img src=x onerror=…>`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#editSave`가 없어 FAIL
- [ ] **Step 3: 구현.** 이름 칸은 `index.html`에 고정해 두고 새로 만들지 않는다. `editor`를 그리는 이름 하나로 등록하고 `flow_run` 갱신에는 걸지 않는다(1초에 여러 번 온다)
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 격리한 허브에서 목업과 나란히 본다. 단계 자리는 아직 비어 있다. 1440·1024·390px, 두 테마
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): edit routines inside the dashboard"`

### Task 3: 단계 줄

의존: Task 2

**Files:**
- Create: `js/edit-steps.js`, `test/dashboard-edit-steps.test.ts`
- Modify: `index.html`, `js/edit.js`, `js/main.js`, `css/edit.css`

**Interfaces:**
- Consumes: `changeEdit`, `lanesOf`, `insertStep`, `moveStep`, `shiftStep`, `removeStep`, `renameLane`, `reworkNote`, `reworkProblem`, `nodeErrorMap`, `stepRoleText`, `implementText`, `kindName`
- Produces:

```js
// edit-steps.js
export function initEditSteps();                   // draws #editLanes with 'editor'
export function chooseStep(id, { open = false });   // open: also opens the right column where it is folded
export function applyLaneName();                    // false while the open name cannot be applied; whoever changes steps calls it first
export function focusStep(id);
```

- 규칙:
  - 큰 단계마다 한 줄이다: 왼쪽 이름(64px), 가운데 단계들, 오른쪽 `+`(32px). 단계는 1px 틈으로 이어지고, 넘치면 다음 줄로 넘어간다. 단계 하나는 최소 128px, 최대 236px이다. 720px 이하에서는 이름이 위로 가고 단계를 세로로 쌓는다
  - 단계에 보이는 것: 이름, 종류(되돌리는 단계는 `· 되돌릴 곳`을 붙임), 담당(`stepRoleText`), 구현이면 방식(`implementText`), 문제가 있으면 `lane.error`·`lane.warning`과 이유. 검토는 빗금, 사람 확인은 `--text` 바탕, 고른 것은 `--focus` 테두리다(목업의 `.block`). 긴 이름은 줄을 바꾸고 옆으로 밀지 않는다
  - `+`를 누르면 그 자리에 단계 종류 여섯이 나온다. `Esc`나 바깥을 누르면 닫힌다. 아래에 `큰 단계 추가`가 있고 같은 목록이 나온다. 더한 단계가 골라진다
  - 이름을 누르면 그 자리에서 고친다. `Enter`는 적용, `Esc`는 취소. 옆 큰 단계와 이름이 같으면 이유를 보이고 닫지 않는다. 이름을 고치는 중에 단계를 더하거나 옮기거나 저장하면 이름을 먼저 적용한다
  - 끌어서 단계 앞이나 줄 끝에 놓는다. 끄는 동안에는 다시 그리지 않고, 창이 초점을 잃으면 끌기를 그만둔다. `Alt`+`←`/`→`로 옮기고 `Delete`로 지운다. 누르고 있어 반복되는 `Delete`는 듣지 않는다. 마지막 하나는 지울 수 없다
  - 다시 그린 뒤 초점은 같은 단계에 있다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a row is renamed in place, and a step action applies the name first', async () => {
  const page = await openEditor({ language: 'ko' });
  await page.click('[data-lane="0"] .lane-name');
  page.type('#laneName', '설계');
  assert.equal(page.$('#editDirty').hidden, false, 'typing counts as unsaved');
  await addStep(page, 0, 'review');
  const [first] = page.state.editor.edit.nodes;
  assert.equal(first.phase, '설계');
  assert.equal(page.$('#laneName'), null);
  assert.equal(page.state.editor.node, 'review');
});

test('a step moves with the keys and keeps the focus', async () => {
  const page = await openEditor({ language: 'en' });
  step(page, 'plan').focus();
  await page.key('ArrowLeft', { altKey: true });
  assert.deepEqual(page.state.editor.edit.nodes.slice(0, 2).map((n: any) => n.id), ['plan', 'chat']);
  assert.equal(page.document.activeElement.dataset.step, 'plan');
});
```

  - 옮기는 것: `'a lane rename stays in place during updates and counts as unsaved while typing'`, `'steps move by keyboard and repeated Delete leaves the next step in place'`, `'a step action applies the open row name first, or shows why it cannot'`, `'a run update does not redraw rows while a step is dragged'`(정의를 다시 읽는 것으로 확인), `'steps escape names and phases'`, `'a review that only hands on says so'`, `'a step with several reviewers names them all'`
  - `'dropping a step takes the row it lands in'`: `dragstart`·`dragover`·`drop`을 보내고, 떼지 않고 `blur`가 오면 순서가 그대로다
  - `'the kinds of a + close with Escape and give the focus back'`
  - `'an empty routine list shows the hint'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#editLanes`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `test/dashboard-edit-steps.test.ts`, `test/dashboard-edit.test.ts` PASS
- [ ] **Step 5: 브라우저로 확인.** 단계가 15개이고 이름이 긴 루틴을 만들어 1440·1024·390px에서 본다. 가운데가 옆으로 스크롤되지 않고 이름 줄이 늘 보인다. 실제로 끌어서 옮긴다
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): draw and move the steps of a routine"`

### Task 4: 고른 단계의 설정과 모델 고르기

의존: Task 3

**Files:**
- Create: `js/edit-form.js`, `js/edit-roles.js`, `test/dashboard-edit-form.test.ts`
- Modify: `index.html`, `js/edit-page.js`, `js/edit-steps.js`, `js/views.js`, `js/main.js`, `css/edit.css`

**Interfaces:**
- Consumes: `changeNode`, `changeEdit`, `chooseStep`, `applyFormValue`, `applyRetryCount`, `applyRoles`, `modelRows`, `refreshModels`, `setRail`
- Produces:

```js
// edit-form.js
export function initEditForm();     // draws #stepForm, the first section of #railBody, with 'editor'
export function redrawForm();       // rebuilds it now; for a choice that other rows depend on

// edit-roles.js
export function rolesHtml(list, field, { writes });          // field: 'roles', 'review.more[0]', 'implement.fixAll', 'conductor.roles' …
export function wireRoles(root, { listOf, update });         // one listener on root. listOf(field) -> { list, writes }; update(field, list)
export function refreshRoles(root);                          // redraws only the pickers whose markup changed, keeping open lists, scroll and focus
```

- 규칙:
  - `#stepForm`은 Routines가 열려 있을 때만 오른쪽 칸의 맨 위에 나오고, 그 아래에 Workflows와 알림이 이어진다. 제목은 단계 이름과 종류다. 그 단계의 문제(`issueRows`)를 제목 아래에 적는다
  - 종류마다 나오는 줄과 순서는 `flow.html`의 `nodeFormHtml`과 같다(구현의 방식과 탭은 Task 5). 맨 아래에 `앞으로 옮기기`, `뒤로 옮기기`, `여기부터 새 큰 단계`, `단계 삭제`가 있다
  - 글과 숫자는 쓰는 대로 편집에 들어가고 그 칸을 다시 만들지 않는다. 고르는 칸과 체크는 바꾼 뒤 폼을 다시 그린다. 숫자 칸은 초점이 나갈 때 범위에 맞춘 값으로 고친다. 폼 안의 칸에 초점이 있는 동안에는 밖에서 온 갱신(정의, 언어)으로 폼을 다시 만들지 않고 초점이 나간 뒤에 반영한다
  - 모델 고르기: 고른 모델을 순서대로 보이고 × 로 뺀다. `모델 추가`를 누르면 그 아래에 AI마다 모델과 effort 단추가 펼쳐진다(칸 폭이 264px이므로 effort는 줄을 바꾼다). 최대 5개, 이미 고른 것과 쓸 수 없는 것은 끄고 이유를 적는다. 끌어서 순서를 바꾼다. AI마다 다른 색 테두리는 쓰지 않는다(색은 상태를 알릴 때만 쓴다)
  - 목록 다시 읽기, 읽은 시각, 읽지 못한 이유는 지금과 같다. 시각은 `format.js`로 화면 언어에 맞춘다
  - 접힌 폭: 단계를 누르면 오른쪽 칸이 열리고 초점이 폼의 이름 칸이 아니라 칸의 × 로 간다(휴대폰에서 자판이 바로 올라오지 않게). 닫으면 초점이 고른 단계로 돌아온다
  - 지휘자(D30): 요약 한 줄과 `바꾸기`. 펼치면 모델 고르기와 `conductor.auto`가 나온다. 모델이 없으면 체크는 끈다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('what is being typed survives a read of the routines', async () => {
  const page = await openEditor({ language: 'ko' });
  await page.click('[data-step="chat"]');
  const box = page.$('#stepForm [data-field="instruction"]');
  box.focus();
  page.type(box, '짧게 답');
  page.reply('/api/flows/definitions', () => ({ body: flowDefs({ hash: 'h2' }) }));
  await page.receive({ type: 'flow_config' });
  assert.ok(page.$('#stepForm [data-field="instruction"]') === box, 'the same field');
  assert.equal(box.value, '짧게 답');
  assert.equal(page.state.editor.edit.nodes[0].instruction, '짧게 답');
});

test('a narrow window opens the settings of a step and gives the focus back', async () => {
  const page = await openEditor({ language: 'en', width: 1024 });
  assert.equal(page.state.railOpen, false, 'not for the step that is chosen by itself');
  await page.click('[data-step="plan"]');
  assert.equal(page.state.railOpen, true);
  page.type('#stepForm [data-field="label"]', 'Plan it');
  await page.click('#railClose');
  assert.equal(page.document.activeElement.dataset.step, 'plan');
  assert.match(page.text('[data-step="plan"]'), /Plan it/);
  assert.equal(page.$('#editDirty').hidden, false);
});
```

  - 옮기는 것: `'the picker lists every model of the AIs that are on…'`, `'a failed list still offers the last one and says why'`, `'a failed first read says why…'`, `'a model that left the list is marked…'`, `'the conductor is set next to the flow list'`(단계 아래로), `'the rework choice writes and clears the reject line'`, `'refreshing the conductor picker offers the new models without losing the edit'`, `'a model update keeps the focus on the same control of an open picker'`, `'the panel asks for a step when a person check loses the only one before it'`, `'an old chat step opens clean and shows the start it will use'`, `'the count is hidden when nothing goes back'`, `'a review whose step to go back to was removed shows it as removed'`, `'a review after a report names the report…'`, `'adding and removing a reviewer keeps the keyboard focus on the matching button'`, `'code changes cannot be picked before an implementation'`, `'accepted settings redraw only changed role pickers and the full access line'`, `'a clean external refresh waits for the focused step input'`, `'review names and models are escaped'`
  - `'a number box shows the value that counts once it is left'`: `9`를 쓰면 최대 되돌림이 5가 되고, 초점이 나가면 칸도 5다
  - `'only a drag that ends on another model changes the order'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#stepForm`이 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `test/dashboard-edit*.test.ts`, `test/dashboard-rail.test.ts` PASS
- [ ] **Step 5: 브라우저로 확인.** 목업 ㊴와 나란히 본다. 실제 키보드로 이름과 지시문에 한글을 쓴다. 390px에서 단계 고르기, 고치기, 닫기, 저장까지 한다
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): set up a step in the right column"`

### Task 5: 구현 단계의 설정

의존: Task 4

**Files:**
- Create: `js/edit-implement.js`, `test/dashboard-edit-implement.test.ts`
- Modify: `js/edit-form.js`, `css/edit.css`

**Interfaces:**
- Consumes: `applyImplementEdit`, `parseTierOrder`, `fixRoundRows`, `implementTabs`, `loopCommandChoices`, `rolesHtml`, `redrawForm`, `state.routineMeta.value.commands`
- Produces:

```js
// edit-implement.js
export function implementHtml(node, { conductor, commands, tab });   // the mode, the tabs and the chosen panel
export function wireImplement(root, { nodeOf, change });             // one listener on root for [data-implement-edit] and the tabs
```

- 규칙:
  - 방식은 셋이다. `하나씩`과 `동시에`는 탭 셋(`담당`, `리뷰와 수정`, `도움`), `반복`은 탭 없이 한 칸이다. 탭에는 `role="tablist"`를 쓰고 방향키로 옮긴다. 고른 탭은 같은 단계를 보는 동안 남는다
  - 칸마다 있는 것과 값은 `flow.html`의 `tiersTabHtml`, `reviewTabHtml`, `helpTabHtml`, `loopTabHtml`과 같다. 264px 폭에 맞게 조건 하나를 두 줄로 놓는다: 위에 종류와 ×, 아래에 비교 방법과 수(표시면 낱말 하나). 규칙은 선으로 나누고 상자로 감싸지 않는다
  - 등급 이름 칸은 잘못 쓴 동안 이유를 보이고 편집에 넣지 않는다. 고친 뒤 초점이 나가면 적용한다
  - 회차 범위의 끝을 바꾸면 이웃 범위와 최대 수정 횟수가 함께 바뀐다. 최대 수정 횟수를 고치는 동안 잠깐 작은 값이 되어도 초점이 나가기 전까지 원래 범위를 되살릴 수 있다
  - 전체 권한은 읽기만 하는 줄이다(켜짐, 꺼짐, 알 수 없음)

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a wrong list of tiers is explained and not taken', async () => {
  const page = await openEditor({ language: 'ko' });
  await page.click('[data-step="implement"]');
  await page.click('#stepForm [data-implement-edit="tiers"]');
  const tiers = () => page.state.editor.edit.nodes.find((n: any) => n.id === 'implement').implement.tiers.order;
  assert.deepEqual(tiers(), ['하', '중', '상']);
  await change(page, '[data-implement-edit="tierOrder"]', '하, 상');
  assert.equal(page.text('#tierError'), '아래 규칙에서 쓰는 등급입니다: 중');
  assert.deepEqual(tiers(), ['하', '중', '상']);
  await change(page, '[data-implement-edit="tierOrder"]', '하, 중, 상, 최상');
  assert.deepEqual(tiers(), ['하', '중', '상', '최상']);
});
```

  - 옮기는 것: `'refreshing an implement tab updates the current pickers and preserves form focus'`, `'the implement form offers the models of this PC'`, `'the implement form says where full access is set'`, `'rework edits from the focused review preserve ranges across a temporary lower value'`(화면 쪽), `'the default list stays editable when tiers are on'`
  - **`'the whole working style can be built by clicking'`을 새 화면으로 옮긴다.** 저장으로 보내는 정의가 지금 기대값과 같아야 한다. 이 테스트가 이 배포의 기준이다
  - `'a loop offers only the commands that need no approval'`
  - `'what is typed in the names of helpers and models is escaped'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `[data-implement-edit]`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `test/dashboard-edit*.test.ts` PASS
- [ ] **Step 5: 브라우저로 확인.** 1440px과 390px에서 탭 셋과 반복을 모두 열어 본다. 옆으로 스크롤되는 칸이 없다
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): set up the implementation of a routine"`

### Task 6: 예전 화면 없애기

의존: Task 5

**Files:**
- Delete: `flow.html`, `test/dashboard-flow.test.ts`
- Create: `test/flow-rules.test.ts`(정지의 버튼, 한도, 기록처럼 두 화면이 함께 쓰던 모듈의 테스트)
- Modify: `src/hub/server.ts`(`isFlowRoute`의 `/flow`, `serveFlowPage`), `js/flow-model.js`, `js/flow-rules.js`, `js/flow-limits.js`, `js/flow-text.js`, `js/strings.js`(부르는 곳이 없어진 것), `test/hub-flow-gate.test.ts`, `test/hub-assets.test.ts`, `test/dashboard-markdown.test.ts`, `test/dashboard-settings.test.ts`

**Interfaces:**
- Consumes: Task 1~5의 모듈
- Produces: 없음

- 규칙:
  - `options.flow.assetDir`은 `flow.html`을 찾는 데만 쓰이므로 그 테스트와 함께 없앤다
  - 남은 테스트를 셋으로 나눈다. ① 함께 쓰는 모듈의 규칙을 확인하는 것은 `flow-rules.test.ts`로 옮겨 모듈을 직접 부른다. ② `실행 기록` 화면을 확인하는 것은 같은 내용을 확인하는 새 화면의 테스트(`dashboard-run-dock`, `dashboard-run-view`, `dashboard-run-limits`, `dashboard-past-runs`, `dashboard-reader`, `dashboard-new-routine`)를 찾는다. 없으면 그 파일에 더한다. ③ 새 화면에 없는 기능(D33)의 것만 지운다
  - 테스트마다 어디로 갔는지를 `.superpowers/sdd/2026-12-25-routine-editor/old-tests.md`에 한 줄씩 적는다: 옛 이름, 새 파일과 이름, 지웠으면 이유. 리뷰어는 이 목록에서 열 개를 골라 확인하는 내용이 줄지 않았는지 본다
  - `'no screen or notice calls a routine 흐름'`은 `hub-features-flow.test.ts`로 옮기고, 폴더를 읽었는지는 `index.html`로 확인한다
  - 모듈에서 부르는 곳이 없어진 `export`와 문구를 지운다. 문구는 `t('…')`뿐 아니라 `nameIn`처럼 이름을 이어 붙여 읽는 곳(`kind.`, `issue.`, `pause.` 등)도 본 뒤에 지운다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('the old Flow page is gone, and the API stays', async () => {
  assert.equal((await get(ON, '/flow')).status, 404);
  assert.equal((await get(ON, '/api/flows/meta')).status, 200);
  assert.equal((await get(ON, '/flow', {})).status, 401);
});
```

  - `hub-assets`의 HTML 목록 기대값은 `['index.html']`
  - `'every screen text is used'`(`dashboard-text.test.ts`): 문구의 열쇠마다 `src/dashboard`에 그대로 나오거나, 이어 붙여 읽는 묶음(테스트에 이름을 적어 둔 목록)에 든다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `/flow`가 200이라 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test`, `npx tsc --noEmit` PASS. `git grep -n "flow\.html\|flowCanLeave\|flowHasUnsaved\|setFlowPage" -- src test`에 나오는 것이 없다
- [ ] **Step 5: 커밋.** `git commit -m "refactor(dashboard): remove the old Flow page"`

### Task 7: 문서와 전체 확인

의존: Task 1~6

**Files:**
- Modify: `README.md`, `DESIGN.md`

- [ ] **Step 1: 문서**
  - README: 70줄의 "재시작 전에는 Routines 화면에서 답할 수 있다"를 고친다. 1.22 이하 허브에서는 재시작해야 멈춘 실행에 답할 수 있다. 127줄 Language의 "The Routines page is in Korean for now"를 지운다. 139줄의 `작업 루틴 편집` 설명을 새 화면(단추 줄, 단계, 오른쪽 칸의 설정, 저장)에 맞춘다. Routines 절에 루틴을 만들고 고치는 방법을 짧게 더한다
  - `DESIGN.md`: 부품 표에 루틴 단추 줄, 이름 줄, 편집하는 단계, 단계 설정, 모델 고르기, 지휘자 줄을 더한다. 예전 Flow 화면에 관한 말이 남아 있으면 지운다
- [ ] **Step 2: 자동 확인.** `npm test`, `npx tsc --noEmit`, `npm run build`, `npm pack --dry-run`에 새 파일이 모두 있고 `flow.html`이 없다. taste-skill의 `lint.mjs --app src/dashboard`와 `inspect.mjs --app <주소>`에 FAIL이 없다(검토 단계의 빗금만 예외)
- [ ] **Step 3: 눈으로 확인.** 격리한 허브에서 1440·1024·390px × 두 테마 × 두 언어로 편집 화면을 찍어 목업과 나란히 놓고 맞춘다. 영어 화면에 남는 한국어는 루틴·단계의 이름과 허브가 보낸 이유뿐이다
- [ ] **Step 4: 기능 훑기.** 아래를 브라우저에서 한 번씩 한다
  - 기본 루틴 고쳐 새 이름으로 저장, 새로 만들기, 이름 바꾸기, 복제, 삭제, 되돌리기
  - 단계 더하기·끌기·키로 옮기기·나누기·지우기, 큰 단계 이름, 종류마다의 설정, 지휘자
  - 창 두 개로 같은 루틴을 고쳐 한쪽 저장이 막히는 것과 다시 불러오기
  - 저장하지 않은 편집을 두고 ×, 목록, 설정, 새로고침으로 나가기. 다른 창에서 작업 루틴 끄고 다시 켜기
- [ ] **Step 5: 실제 AI로 처음부터 끝까지.** 임시 git 저장소와 홈을 격리한 허브(포트 7990)에서, 편집 화면으로 작은 루틴을 만들어 저장하고 New에서 시작해 대화, 승인, 구현, 완료, 정리까지 마친다. `CLAUDE_CONFIG_DIR`과 `CODEX_HOME`에 실제 폴더의 절대 경로를 준다. 텔레그램과 Webhook은 넣지 않는다. 없앤 `실행 기록` 없이 끝까지 되는 것이 설계의 완료 기준이다
- [ ] **Step 6: 설치와 재시작 사이.** 전역에 설치된 1.23.0의 `dist`를 임시 폴더에 복사해 `dashboard/`만 새것으로 바꾸고, 격리한 홈과 다른 포트로 띄운다. 루틴을 열어 고치고 저장하는 것, 멈춘 실행에 답하는 것이 되는지 본다
- [ ] **Step 7: 작업 루틴을 끈 대시보드.** 설정에서 끄면 편집에 관한 것이 하나도 없고, 세션을 쓰는 방법이 전과 같다
- [ ] **Step 8: 커밋.** `git commit -m "docs: describe the routine editor in the dashboard"`

---

## 배포

1. 최종 리뷰를 마치면 **사용자에게 문구 표를 보여 주고 고칠 것을 묻는다.** 바뀐 문구는 표와 `strings.js`를 함께 고친다
2. 병합, push, npm 배포(1.24.0)는 각각 사용자가 말했을 때 한다. 상시 허브 재시작은 사용자가 한다
3. 배포를 알릴 때 함께 적는다: 열려 있던 대시보드 탭은 새로고침해야 한다. 재시작한 허브에는 `/flow`가 없어, 옛 탭에서 작업 루틴을 열면 빈 칸이 나온다
4. 남은 확인은 볼트 `docs/tasks/test/`의 테스트 문서로 넘긴다. 사용자의 테스트는 4단계와 5단계를 모두 끝낸 뒤에 한다
5. 이어서 4번 배포(끝난 실행에 물어보기)의 계획을 쓴다
