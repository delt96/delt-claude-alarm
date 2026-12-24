# 세션 화면 2번 배포 구현계획 나: 화면

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 작업 루틴을 세션 화면에서 시작하고, 대화하고, 승인하고, 끝낼 수 있게 한다. 지난 실행과 문서는 큰 창에서 읽는다.

**Architecture:** 실행의 상태는 허브가 보낸 카드(`state.runs`)와 고른 실행의 전체 기록(`state.fullRuns`) 두 가지로만 읽는다. 정지마다 어떤 버튼이 나오고 왜 막히는지는 `flow.html`에 있던 함수를 모듈로 옮겨 두 화면이 함께 쓴다. 대화에 넣을 줄과 검토 이력은 실행 기록을 받아 줄 목록을 돌려주는 순수한 함수로 만들고, 그리는 쪽은 그 결과만 본다.

**Tech Stack:** 브라우저 ES 모듈(묶지 않음), `node:test` + tsx, 테스트에만 쓰는 happy-dom. 새 패키지 없음.

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-23-흐름-4단계-세션-화면-설계.md`. 허브와 엔진 쪽은 [가: 엔진과 허브](2026-12-24-routine-session-base.md)가 맡는다.

**부록:** [문구 표](2026-12-24-routine-session-strings.md), [확정 목업](2026-12-23-session-screen-mockup.html)(위쪽 막대에서 "승인", "설계 대화", "한도 대기", "구현 중", "끝난 실행", "새로 만들기", "문서 읽기", "지난 실행", "실행 상세"를 고른다)

## 시작 조건

- 가의 모든 작업이 같은 브랜치에 있다. 여기서 쓰는 `FlowCard`, `flow_runs`, `flow_run.card`, `visit`, `/close`, `ids`는 가의 Task 6·7이 만든다
- 화면 코드의 사실은 `main` 04350ec에서 확인했다. 다르면 계획을 먼저 고친다

## Global Constraints

- 프레임워크, 새 빌드 도구, 실행에 쓰는 새 패키지를 들이지 않는다
- 배치, 간격, 글자 크기는 목업의 `[data-look="desk"]`이 기준이고 색은 `css/tokens.css`의 변수만 쓴다. 목업은 사용량이 오른쪽 칸 맨 아래에 있는 옛 배치다. 지금처럼 맨 위에 둔다. `.mockbar`와 번호 표시는 옮기지 않는다
- **노란색(`--wait`)은 나를 기다리는 것과 연결된 로고에만 쓴다.** 지휘자가 보는 중, 끝난 실행, 읽지 않은 답에는 쓰지 않는다. 경고와 건너뛴 검토는 `--note`, 실패와 반려는 빨간색, 진행 중은 `--run`이다
- 그림자는 화면 위에 뜬 창에만, 그라데이션은 긴 답의 끝을 흐리는 것과 검토 단계의 빗금에만 쓴다. 단계에 아이콘을 쓰지 않는다. 숫자와 시각만 고정폭 글꼴이다
- 화면의 글은 모두 문구 표에서 온다. 표에 없는 글이 필요하면 표에 먼저 더한다. 요청, 대화, 문서, 루틴·단계·저장소의 이름, 허브가 보낸 이유와 오류는 번역하지 않는다
- 바뀌는 값은 모두 `state.js`의 `state`에 둔다. 모듈은 불러올 때 `document`·`window`·`localStorage`를 건드리지 않는다. `/assets/`는 하위 폴더를 내주지 않으므로 새 파일은 `js/`와 `css/` 바로 아래에 둔다
- 사람과 AI가 쓴 글, 이름, 허브가 보낸 문장을 HTML에 넣을 때는 `esc()`를 거친다. 마크다운은 `renderMarkdown()`만 쓴다
- 갱신은 1초에 여러 번 온다. `keyed()`로 바뀐 줄만 다시 만들고, 글을 쓰는 칸은 `index.html`에 고정해 새로 만들지 않는다
- 작업 루틴에 관한 것은 허브가 `flow_cards`를 알린 대시보드에만 나온다(가의 D9). `Routines` 버튼만 지금처럼 `flow`를 본다. 끄면 하나도 남지 않고, 세션을 쓰는 방법은 1번 배포와 같다
- 흐름의 승인과 정지에는 키 하나로 답하는 단축키를 두지 않는다. 답을 보냈다고 그리는 것은 허브의 답이 온 뒤다
- 폭 기준은 1180px과 720px이다. 720px 이하에서 누르는 것은 높이 44px 이상이다
- 화면을 만드는 작업은 시작할 때 taste-skill의 `references/app-screens.md`를 읽는다. impeccable은 쓰지 않는다
- 주석은 영어로, 코드만 보고 알 수 없는 것만 쓴다
- 허브를 띄우는 확인은 `HOME`과 `USERPROFILE`을 격리하고 7900 포트를 쓰지 않는다. 프로세스는 자기 PID만 종료한다
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`, `npx tsc --noEmit`
- 커밋은 그 작업의 Files에 적은 파일만 이름으로 `git add`한다

## Review Focus

- 승인 버튼을 누르기 직전에 문서가 새 버전으로 바뀜: 화면에 있던 버전으로 승인되지 않는다. 바뀐 직후의 누름은 듣지 않고, 허브도 버전이 다르면 거절한다 (Task 6)
- 고칠 점을 쓰거나 한글을 조합하는 중에 같은 실행의 갱신이 계속 옴: 글, 커서, 펼친 고르는 칸, 읽기 창의 스크롤이 남는다 (Task 5, 6, 7)
- 답을 보낸 뒤 응답이 오기 전에 연결이 끊김: 보낸 것으로 보이지 않고, 다시 연결되면 지금 상태와 함께 확인하라고 알린다 (Task 6)
- 실행 하나가 500KB이고 AI의 답이 수만 자: 갱신마다 마크다운을 다시 만들지 않는다. 고르지 않은 실행의 전체 기록은 들고 있지 않는다 (Task 3, 4)
- 새 버전을 설치하고 허브를 재시작하지 않음: 1.22.1 허브가 새 화면 파일과 옛 모양의 실행 목록을 준다. 화면이 깨지지 않고 1.22.1처럼 움직인다 (Task 3, 11)

## 설계에서 더 정한 것

번호는 가에서 이어진다.

| 번호 | 정한 것 | 이유 |
|---|---|---|
| D11 | 실행의 대화는 `#chatView`가 아니라 따로 둔 `#runView`에 그린다 | 세션의 답하는 자리에는 권한 요청을 키로 답하는 코드가 붙어 있다. 같은 자리를 쓰면 흐름의 정지에도 그 키가 듣게 만들 위험이 있다 |
| D12 | 목록에서 실행의 id는 `run:<id>`이다. 저장된 순서에도 이 이름으로 들어간다 | 세션 id와 섞이지 않는다. 세션 목록을 받을 때 이 이름은 지우지 않는다 |
| D13 | 작업마다의 지휘자 기록은 대화에 넣지 않는다. 길을 바꾼 것(실패, 되돌릴 횟수 소진, 합치기 충돌, 반복 소진에서 정한 것)만 한 줄로 넣고, 나머지는 실행 상세에 둔다 | 실제 실행(작업 10개)을 재 보니 지휘자 기록 30줄 가운데 20줄이 작업별 브리프 보강과 "고침 0 · 둠 3" 같은 지적 판정이었다. 이 규칙이면 8줄만 남고 대화 전체가 34줄이 된다 |
| D14 | 대화 확정은 따로 한 줄을 두지 않고 그 단계가 끝난 줄에 "내가 확정"으로 적는다 | 목업과 같다 |
| D15 | 한도로 넘긴 것은 같은 단계에서 같은 모델 사이면 처음 한 번만 적는다. 사람이 고른 다른 모델과 한도 무시는 사람이 정한 한 줄로 충분하다 | 동시 구현에서는 작업마다 같은 줄이 되풀이된다. 호출마다의 기록은 실행 상세에 있다 |
| D16 | 답하지 않은 요청은 그 대화를 보는 동안 알림에서 숨겨져 있을 뿐이다. 그래서 `모두 지우기`는 지금 보이는 알림만 지운다 | 보지 못한 것까지 지우면, 다른 화면으로 갔을 때 다시 나와야 할 요청이 사라진다 |
| D17 | 취소, 중단, 정리는 한 번 누르면 3초 동안 되묻고 다시 누르면 한다(세션 닫기와 같은 방식). 해제는 남은 호출을 보여 주고 `해제`와 `취소`를 따로 둔다 | 해제는 읽고 정해야 하는 내용이 길다 |
| D18 | 읽기 창은 `<dialog>`의 `showModal()`이다 | 초점을 창 안에 두는 것, Esc, 뒤쪽을 누를 수 없게 하는 것을 브라우저가 맡는다 |
| D19 | 답을 보내면 그 실행의 버튼을 모두 끄고, 더 새로운 카드가 오거나 거절되거나 5초가 지나면 다시 켠다 | 허브의 "처리됨"과 실행의 갱신은 0.1초쯤 차이 난다. 그 사이에 버튼을 켜면 이미 지나간 정지에 한 번 더 누르게 된다 |
| D20 | 고르는 칸에 초점이 있는 카드는 다시 그리지 않고, 초점이 나가면 그린다 | 펼친 목록은 요소를 바꾸면 닫힌다. 한도의 퍼센트는 자주 바뀐다 |
| D21 | 지난 답과 보고는 260px까지만 보이고 끝을 흐린다. 넘치지 않으면 흐리지 않는다 | 실제 답 하나가 23,000자였다 |
| D22 | `flow.html`의 마크다운 사본을 이번에 지운다. 1번 배포에서는 3번 배포까지 남기기로 했다 | 그 화면이 모듈을 불러오게 되어 사본을 둘 이유가 없다 |
| D23 | 모델 목록과 루틴 목록(`/api/flows/meta`)은 New의 작업 루틴 탭을 열거나 한도 대기가 화면에 나올 때만 읽는다. 읽은 적이 있으면 `flow_config`가 올 때 다시 읽는다 | 읽을 때마다 허브가 모델 목록을 새로 읽을 수 있다. 사용량의 멈춤 기준은 `flow_runs`에 실려 온다 |
| D24 | 마지막으로 시작한 루틴·저장소·문서 폴더는 새 저장 열쇠 `claude-alarm-new-routine`에 둔다 | 지금 있는 열쇠의 모양은 바꾸지 않는다 |
| D25 | 건너뛴 단계는 `todo` 바탕에 `note` 글이다. 취소된 단계는 `todo`다 | 끝난 것과 구분되고, 사용자가 취소한 것은 실패가 아니다 |
| D26 | 지난 실행의 대화도 고를 수 있다. 카드를 닫은 실행을 열면 목록에는 고른 줄이 없다 | 실행 상세의 `대화 보기`가 이렇게 연다 |

### 이번에 하지 않는 것

- 끝난 실행에 물어보는 칸(4번 배포). 끝난 실행의 답하는 자리에는 결과와 버튼만 나온다
- 편집 화면의 디자인과 언어, Flow의 `실행 기록` 없애기(3번 배포). 그때까지 예전 화면에서도 답할 수 있다
- 세션의 허용·거절이 허브의 답을 기다리게 바꾸기. 지금처럼 누르면 바로 치운다

## 파일 구조

작업의 Files에 적은 `js/…`, `css/…`, `index.html`, `flow.html`은 모두 `src/dashboard/` 아래다.

| 파일(`src/dashboard/`) | 책임 |
|---|---|
| `js/flow-model.js`(새 파일) | 실행과 정의에서 값 읽기: 순서, 담당, 검토자, 작업, 호출 |
| `js/flow-rules.js`(새 파일) | 정지마다의 버튼, 막힌 이유, 지적 판정 |
| `js/flow-limits.js`(새 파일) | 한도와 한도 대기 칸의 값, 고를 수 있는 모델 |
| `js/flow-text.js`(새 파일) | 상태와 결정의 이름, 작업 표, 단계 설정, 기록 |
| `js/strip.js`(새 파일) | 단계 띠(목록용 가는 것, 이름이 있는 것) |
| `js/list.js`(새 파일) | 기다림 묶음과 세션 묶음, 순서, 끌기. `sessions.js`에서 뺀다 |
| `js/runs.js`(새 파일) | 카드와 실행 받기, 고르기, 실행의 알림, 목록의 줄 |
| `js/run-timeline.js`(새 파일) | 대화에 넣을 줄, 검토 이력 |
| `js/run-view.js`(새 파일) | 대화 위쪽, 단계 띠, 대화 |
| `js/run-answers.js`(새 파일) | 허브에 답 보내기, 보내는 중, 거절 |
| `js/run-dock.js`, `js/run-limits.js`(새 파일) | 답하는 자리, 그 안의 한도 대기와 지적 판정 |
| `js/reader.js`, `js/reader-runs.js`(새 파일) | 읽기 창과 문서, 지난 실행과 실행 상세 |
| `js/routine-meta.js`, `js/new-routine.js`, `js/repo-add.js`(새 파일) | 루틴 목록 읽기, New의 작업 루틴 탭, 저장소 추가 |
| `css/run.css`, `css/reader.css`(새 파일) | 단계 띠와 실행의 대화·답하는 자리, 읽기 창 |
| `index.html`, `js/state.js`, `main.js`, `views.js`, `sessions.js`, `waiting.js`, `notifications.js`, `usage.js`, `new.js`, `settings.js`, `strings.js` | 새 부분 연결 |
| `flow.html` | 옮긴 함수를 `/assets/js/`에서 읽는 모듈로 바꿈 |
| `test/helpers/routines.ts`(새 파일) | 실행 기록을 만들고 진짜 `flowCard`로 카드를 붙여 화면에 보내는 도우미 |

## 작업 순서

1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10 → 11이다. 1과 2는 서로 겹치지 않아 동시에 해도 된다. 3부터는 모두 `index.html`과 `main.js`에 자기 부분을 더하므로 차례로 한다.

---

### Task 1: 답하지 않은 요청을 알림에 남기기

사용자가 2번 배포에 더한 것. 1번 배포에서 넘어온 `Enter` 문제도 여기서 고친다. 의존: 없음

**Files:**
- Modify: `js/notifications.js`, `js/permissions.js`, `js/questions.js`, `js/views.js`, `js/sessions.js`, `DESIGN.md`(알림이 사라지는 때), `README.md`(Notifications)
- Test: `test/dashboard-rail.test.ts`, `test/dashboard-dock.test.ts`, `test/dashboard-new.test.ts`

**Interfaces:**
- Produces:

```js
// notifications.js
notify({ sessionId, title, message, level, time, permRequestId, inChat = false, isOver });
//   isOver given: the note asks for an answer. It stays until isOver() or until it is dismissed, and is only left out
//   while its conversation is in sight. Without it the note goes as before.
// views.js: while Enter is held down and the Routines page would ask about an unsaved edit, all three return false and
// are done again once it is let go. openView and closeView do that themselves; showConversation gets what to do again.
openView(name); closeView(); showConversation(again);
```

- 규칙:
  - 답하지 않은 권한 요청과 질문의 알림은 그 세션의 대화를 보는 동안에만 숨긴다. 그 대화를 볼 때 온 것, 재연결한 뒤 찾은 것을 묶은 알림도 같다. 답하지 않은 채 다른 세션, New·Routines·Settings, 휴대폰의 목록, 펼친 오른쪽 칸으로 가면 다시 나온다
  - 숨은 동안은 본 것으로 친다. 다시 나와도 새 알림 수는 올라가지 않는다. 자리는 원래 온 시각의 순서다
  - 답하면(어디에서든) 사라진다. ×와 `모두 지우기`로 지운 것은 다시 나오지 않는다. `모두 지우기`는 지금 보이는 것만 지운다(D16)
  - 대화를 보는 동안 만료된 요청은 알림으로 다시 나오지 않는다. 다른 곳을 볼 때 만료된 것은 지금처럼 "만료됨"으로 남고, 그 세션을 열면 사라진다
  - 세션의 답, 세션이 보낸 알림, 명령 결과의 알림은 지금 규칙 그대로다
  - 저장하지 않은 편집이 있는 Routines를 `Enter`로 나가려 하면, 확인 창은 `Enter`를 뗀 뒤에 열린다(`onceEnterIsUp`). 마우스로 누르면 지금처럼 바로 열린다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a request that was seen but not answered is told again elsewhere', async () => {
  const page = await open({ width: 1024 });
  const count = () => (page.$('#notesCount').hidden ? null : page.text('#notesCount'));
  await page.receive(ask('r1'));
  assert.deepEqual([titles(page), count()], [[], null]);
  for (const [away, back] of [['#settingsButton', '#settingsView [data-close]'], ['[data-id="s2"]', '[data-id="s1"]']]) {
    await page.click(away);
    assert.deepEqual([titles(page), count()], [['Permission request'], null], away);
    await page.click(back);
    assert.deepEqual(titles(page), [], back);
  }
  await page.click('#settingsButton');
  await page.receive(resolved('r1', 'resolved'));
  assert.deepEqual(titles(page), []);
});
```

  - `'a dismissed request stays away, and clearing all leaves alone what is not shown'`
  - `'a request that expired in sight is not told, one that expired elsewhere says so'`
  - `'the list of a phone and the opened column count as elsewhere'`(390px)
  - `'a question and what was found after a reconnect follow the same rule'`
  - `'Enter that leaves an unsaved routine asks only once it is let go'`(`holdEnter`, `letGo`): 떼기 전에는 `flowCanLeave`가 불리지 않고, 떼면 한 번 불린다. 남기로 하면 고른 세션이 그대로다
  - 지금 테스트 가운데 새 규칙과 다른 셋을 고친다: `'opening a session takes its notifications away'`(권한 요청은 숨을 뿐이다), `'what the conversation in sight shows does not become a notification'`(Settings를 다시 열면 `r1`과 `r2`가 나온다), `'the note about requests found after a reconnect goes when none of them waits any more'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: Settings를 열어도 알림이 없어 FAIL
- [ ] **Step 3: 구현.** `views.js`의 `show()`가 보이는 것이 바뀔 때마다 `notifications`를 다시 그리게 한다
- [ ] **Step 4: 실행해 통과 확인.** 위 세 파일과 `test/dashboard-sessions.test.ts` PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(dashboard): keep a request in the notifications until it is answered"`

### Task 2: 두 화면이 함께 쓰는 규칙을 모듈로 빼기

의존: 가의 Task 5, 6

**Files:**
- Create: `js/flow-model.js`, `js/flow-rules.js`, `js/flow-limits.js`, `js/flow-text.js`
- Modify: `flow.html`, `js/markdown.js`(`unwrapPlanFence`), `js/state.js`(`knownModels: null`), `js/strings.js`
- Test: `test/dashboard-flow.test.ts`, `test/dashboard-links.test.ts`, `test/dashboard-markdown.test.ts`
- Delete: `test/dashboard-flow-markdown.test.ts`(남길 확인은 `dashboard-markdown.test.ts`로 옮긴다)

**Interfaces:**
- Produces: `flow.html`의 "flow helpers" 묶음에서 아래 함수를 이름과 인자 그대로 옮긴다. 편집에만 쓰는 함수, `mergeRun`, `chatComposer`, `limitCellText`, `stepHtml`, `lanesHtml`은 그 파일에 남는다

| 모듈 | 옮기는 함수 |
|---|---|
| `flow-model.js` | `nodeOf`, `mainPathOf`, `reworkRange`, `stepsBefore`, `rolesOfNode`, `reviewersOf`, `nodeAiOf`, `taskReviewOf`, `reviewTargetOf`, `isParallel`, `planTasksOf`, `taskList`, `artifactName`, `attemptsOfRun`, `isOpenAttempt`, `openAttempts`, `answeringAi`, `describeHandle`, `setKnownModels`, `modelFamily`, `shortModel`, `roleModelText`, `roleText`, `roleListText`, `sameRole`, `sameRoles` |
| `flow-rules.js` | `retryBlock`, `taskRetryBlock`, `skipRefusal`, `releaseAction`, `pauseActions`, `taskPauseActions`, `conductorAskActions`, `runActions`, `rulingKey`, `rulingValue`, `rulingsReady`, `isCopiedWait`, `waitLists`, `pickedFor`, `stepRoleLists`, `runBlockedReasons` |
| `flow-limits.js` | `limitRules`, `limitView`, `modelRows`, `modelChoices`, `resetText`, `remainderText`, `changedThresholds`, `limitWaitView`, `skipView` |
| `flow-text.js` | `actionName`, `stepStatusText`, `taskSummaryText`, `taskWho`, `taskRows`, `implementText`, `onFailText`, `settingsRows`, `nodeRoleText`, `stepRoleText`, `reviewTargetText`, `conductorRows`, `runHistory`와 이름 표(`KIND_NAMES` … `TASK_STATUS`를 읽는 함수 `kindName(kind)`, `roleKindName(role)`, `outcomeName(outcome)`, `stepStatusName(status)`, `pauseName(kind)`, `runStatusName(status)`, `taskStatusName(status)`) |

  - 더 만드는 것(`flow-model.js`): `stepLabel(run, nodeId)`(이름이 없으면 id), `roleOfLabel(label)`(`'gpt-6.2-sol xhigh'` → `{ ai, model, effort }`. `gpt-`는 codex, `gemini-`는 gemini, 나머지는 claude)
- 규칙:
  - 함수 안의 한국어는 모두 `t()`로 바꾼다. 한국어 값은 지금 `flow.html`의 글과 글자까지 같다(문구 표 "예전 화면과 함께 쓰는 글"). 허브가 보낸 문장을 읽는 정규식(`5시간 사용 (\d+)% 이상`, `runBlockedReasons`)은 한국어 그대로 둔다
  - `flow.html`은 `<script type="module">`이 되고 맨 위에서 `/assets/js/`의 모듈을 불러온다. 시작할 때 `setLanguageSetting('ko')`를 부른다. iframe은 모듈을 따로 갖기 때문에 바깥 대시보드의 언어에 영향이 없다. 저장된 편집, 떠날 때의 확인, `window.flowCanLeave`·`flowHasUnsaved`는 그대로다
  - `flow.html`의 `esc`, 링크, 마크다운 사본을 지우고 `text.js`와 `markdown.js`를 쓴다(D22). 파일 링크(`.fref`)의 모양 한 줄을 그 화면의 CSS에 더한다
- 테스트를 옮기는 방법: `dashboard-flow.test.ts`의 `loadHelpers`는 잘라 낸 조각을 `vm`에서 돌리기 전에 네 모듈의 함수와 `text.js`·`markdown.js`의 함수를 그 전역에 넣는다. `loadFlowPage`는 `import` 줄을 빼고 같은 함수를 넣는다. 시작할 때 언어를 `ko`로 하고, 페이지를 열 때마다 `setKnownModels(null)`을 부른다. 확인하는 내용은 줄이지 않는다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('the rules of the stops speak the chosen language', () => {
  const run = failedRun(); // SDD, the plan step failed, nothing left running
  setLanguageSetting('ko');
  assert.deepEqual(pauseActions(run.steps.plan, run).map((a: any) => a.label), ['다시 시도', '건너뛰기', '중단']);
  setLanguageSetting('en');
  assert.deepEqual(pauseActions(run.steps.plan, run).map((a: any) => a.label), ['Try again', 'Skip', 'Stop']);
});

test('the Flow page keeps no copy of what the modules have', () => {
  const kept = [...FLOW_HTML.matchAll(/^ {2}(?:async )?function (\w+)|^ {2}const (\w+) = \(/gm)].map((m) => m[1] ?? m[2]);
  const shared = [model, rules, limits, text, markdown].flatMap(Object.keys);
  assert.deepEqual(kept.filter((name) => shared.includes(name)), []);
});
```

  - `'a role label is read back'`: `gpt-6.2-sol xhigh`, `opus high`, `gemini-4-neon-high`(effort가 이름 안에 있다)
- [ ] **Step 2: 실행해 실패 확인.** Expected: `flow-rules.js`가 없어 FAIL
- [ ] **Step 3: 구현.** 함수를 옮긴 뒤 위 방법으로 테스트를 잇는다
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS(지금 `dashboard-flow`의 203개 포함)
- [ ] **Step 5: 브라우저로 확인.** 격리한 허브에서 예전 화면을 열어 편집, 저장, 실행 기록, 승인 칸, 한도 대기 칸이 나오는지 본다. 개발자 도구에 오류가 없다
- [ ] **Step 6: 커밋.** `git commit -m "refactor(dashboard): share the rules of a run between both pages"`

### Task 3: 목록에 작업 루틴을 넣기

의존: Task 1, 2, 가의 Task 7

**Files:**
- Create: `js/list.js`, `js/runs.js`, `js/strip.js`, `css/run.css`, `test/helpers/routines.ts`, `test/dashboard-routines-list.test.ts`
- Modify: `index.html`, `js/state.js`, `js/main.js`, `js/views.js`, `js/sessions.js`, `js/waiting.js`, `js/notifications.js`, `js/permissions.js`(`chooseIfNone`), `js/strings.js`, `css/list.css`, `test/helpers/dashboard.ts`(`greet`)
- Test: `test/dashboard-sessions.test.ts`

**Interfaces:**
- Produces:

```js
// state.js
// runs: {} (run id -> FlowCard), runsKnown: false, runProblems: [], pauseAt: null, selectedRun: null,
// fullRuns: {} (run id -> { run, error, reading }), runNotes: new Set() (keys already told here)
// selectedSession and selectedRun are never both set.

// runs.js
export function selectRun(id);                  // like selectSession; false when the Routines page keeps an unsaved edit
export function chosenRun();                    // the full run, or null while it is read
export function needRun(id);                    // reads the run unless it is there or on its way
export function readRunAgain(id);
export function routineName({ defId, defName }); // 'preset.<id>' for a built-in one, else its own name
export function runResult(card);                // 'run.done' | 'run.cancelled' | 'run.aborted' for a run that ended
export function closeCard(id);
// waiting.js
export function waitingOfRun(card);             // null or { kind, since, text }, the same shape as waitingOf
// strip.js
export function phasesOf(path);                 // [{ phase, steps }], neighbours with the same phase together
export function miniStripHtml(path); export function stripHtml(path);  // buttons with data-node; the current one says so to a screen reader
// views.js
export function runVisible(id);                 // the conversation of this run is in sight
// state.view gains 'run'. showConversation() shows the chosen run or session; × leads back to it.
```

- Produces(테스트, `helpers/routines.ts`):

```ts
export function sddRun(over?: Partial<FlowRun>): FlowRun;   // id 'r1', repo 'app', waits for the approval of plan v1 (visit 3) since `createdAt + 1 min`
export async function openRoutines(options?: { runs?: FlowRun[]; pauseAt?: PauseAt } & Parameters<typeof openDashboard>[0]): Promise<Page>;
//   features: flow and flow_cards. Page of openDashboard + push(run): sends flow_run with flowCard(run);
//   GET /api/flows/runs/:id answers with the last pushed run
```

- 규칙:
  - 켠 대시보드의 목록은 `답을 기다림 {n}`(없으면 묶음째 나오지 않음), `세션`, 그 아래 `지난 실행 {n}`이다. `지난 실행`의 버튼은 Task 8에서 연다. 끈 대시보드와 원격 대시보드의 목록은 1번 배포와 같다: 묶음 하나, 정한 순서, 기다리는 세션은 제자리에서 노란색
  - 기다림 묶음에는 `waitingOf`가 있는 세션과 `waits`가 있는 실행을 오래 기다린 순으로 놓는다. 손잡이가 없고 순서를 바꿀 수 없다. 이름을 고치거나 끄는 중인 줄은 끝날 때까지 묶음을 옮기지 않는다
  - 세션 묶음에는 나머지 세션과 `shown`인 실행을 저장된 순서로 놓는다. 처음 보는 실행은 맨 아래에 붙이고 그때의 순서를 저장한다. 목록을 받기 전에는 `run:`으로 시작하는 순서를 지우지 않고, 받은 뒤 `shown`이 아닌 실행의 것만 지운다
  - 실행의 줄(목업 ②): 제목, 오른쪽에 기다린 시간이나 결과. 상태 글과 `4/8`(지금 단계의 순번), 가는 단계 띠, `<루틴> · <저장소>`. 상태 글은 기다리면 노란 바탕의 이유, 지휘자가 보는 중이면 `run.judging`, 도는 중이면 `run.working`과 작업 수다. 한도 대기를 자동으로 이으면 끝에 `run.resumesAt`이나 `run.resetUnknown`을 붙인다. 이유는 단계의 정지가 앞이고, 작업만 멈췄으면 하나는 그 작업의 이유, 둘 이상은 `wait.tasks`다
  - 끝난 실행은 흐린 글자로 결과와 걸린 시간을 적고 닫기 버튼이 있다. 버튼이 보이는 때는 세션의 닫기와 같다. 한 번 누르면 닫힌다. 허브가 거절하면 줄은 그대로다. 고른 실행을 닫으면 대화는 그대로 두고 목록에서만 빠진다(D26)
  - 고르면 `state.fullRuns`에 전체 기록을 읽어 넣는다. 다시 연결하면 고른 실행만 다시 읽는다. `flow_run`은 `rev`가 작아지면 버린다. 전체 기록은 고른 실행과 읽기 창에 열린 실행의 것만 둔다
  - 알림: 카드에 새 기다림(`key`, 꺼진 자동 잇기는 `<key>:off`)이 나타나면 알림을 하나 만든다. 제목은 목록의 이유와 같고 내용은 제목과 `<루틴> · <저장소>`다. 실패와 합치기 충돌은 `error`, 나머지는 `warning`이다. Task 1의 규칙을 그대로 따른다: 그 실행의 대화를 보는 동안 숨고, `key`가 카드에서 없어지면 사라진다. 도는 것을 보고 있던 실행이 완료되면 `success` 알림 하나를 만들고, 그 실행을 열면 사라진다. 새 기다림에는 창 제목도 깜빡인다. 누르면 그 실행의 대화로 간다. 답하는 버튼은 없다
  - 권한 요청이 왔을 때 고른 것이 없으면 그 세션을 고르는 규칙은 고른 실행도 없을 때만 적용한다. 실행을 보는 동안 만든 Codex 대화가 생겨도 옮겨 가지 않는다
  - 작업 루틴이 꺼지면(`hub_info`에 `flow_cards`가 없음) 카드, 알림, 고른 실행을 지우고 실행을 보던 화면은 세션의 대화로 돌아간다. 저장된 순서는 남긴다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('what waits for a person is gathered on top, the longest first', async () => {
  const now = Date.now();
  const page = await openRoutines({ language: 'ko', sessions: two(), runs: [sddRun({ createdAt: now - 6 * MINUTE })] });
  await page.receive(ask('r9', { sessionId: 's2', timestamp: now - 2 * MINUTE }));
  assert.deepEqual([ids(page, '#waitingList'), ids(page, '#sessionsList')], [['run:r1', 's2'], ['s1']]);
  assert.equal(page.text('#waitingTitle'), '답을 기다림 2');
  assert.match(row(page, 'run:r1').textContent, /Approve plan 대기/);
  assert.match(row(page, 'run:r1').textContent, /5분째/);
  assert.equal(row(page, 'run:r1').querySelectorAll('.mini b').length, 6);
  await page.receive({ type: 'permission_resolved', sessionId: 's2', requestId: 'r9', state: 'resolved' });
  assert.deepEqual(ids(page, '#sessionsList'), ['s1', 's2']);
});

test('without routines the list is what it was', async () => {
  const page = await openDashboard({ language: 'ko', sessions: two() });
  await page.receive(ask('r9', { sessionId: 's2' }));
  assert.equal(page.$('#waitingGroup').hidden, true);
  assert.equal(page.$('#pastButton').hidden, true);
  assert.deepEqual(ids(page, '#sessionsList'), ['s1', 's2']);
  assert.ok(row(page, 's2').classList.contains('wait'));
});
```

  - `'a hub from before cards changes nothing here'`: `features: ['flow']`와 옛 모양의 `flow_runs`·`flow_run`을 받아도 오류가 없고, 묶음과 `지난 실행`이 없고, `Routines`는 열린다
  - `'the order of runs survives a hub that knows no session yet'`: 저장된 순서 `['run:r1', 's1']`로 열고, 빈 세션 목록 → 60초 → `flow_runs`가 와도 `run:r1`의 자리가 남는다
  - `'a run the conductor looks at is not yellow'`, `'two stopped tasks are one line'`, `'a wait that goes on by itself says when'`
  - `'a finished card closes with one press and stays when the hub refuses'`
  - `'a wait is noted once, hidden while its run is in sight, and goes when it is over'`(한도 대기를 다시 확인하는 동안 `waits`가 비었다가 같은 `key`로 돌아와도 하나다)
  - `'turning routines off takes everything about them away'`: 목록, 알림, 창 제목, 실행을 보던 화면
  - `'an older update does not replace a newer one'`, `'only the chosen run is kept whole'`
  - `'a title with markup is text'`(제목, 저장소, 단계 이름에 `<img onerror>`)
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#waitingList`가 없어 FAIL
- [ ] **Step 3: 구현.** `#runView`는 비워 두고 고를 수만 있게 한다
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 끌어서 세션과 실행의 순서 바꾸기, 목업의 "승인"·"구현 중"과 목록을 나란히 보기, 390px
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): put the runs of routines in the list"`

### Task 4: 실행의 대화

의존: Task 3

**Files:**
- Create: `js/run-timeline.js`, `js/run-view.js`, `test/dashboard-run-timeline.test.ts`, `test/dashboard-run-view.test.ts`
- Modify: `index.html`, `js/main.js`, `js/views.js`(`#runRailOpen`), `js/strings.js`, `css/run.css`

**Interfaces:**
- Consumes: `chosenRun`, `needRun`, `readRunAgain`, `stripHtml`, `taskRows`, `actionName`, `roleOfLabel`, `renderMarkdown`
- Produces:

```js
// run-timeline.js: pure, holds no text of the page
export function timeline(run);   // [{ key, at, type, … }] in time order
//   request   { text }
//   me        { text }
//   answer    { nodeId, role, text, live }          live: the step waits for an answer to it
//   step      { nodeId, kind, artifactId, version, roles, confirmed?, review?: { verdict, findings, round }, back?, tasks? }
//   report    { artifactId }
//   person    { nodeId, taskId?, action, reworkTo?, comment?, detail?, counts? }
//   conductor { nodeId, taskId?, kind, decision, reason, counts?, failed? }
//   auto      { nodeId, taskId?, action, detail? }  auto_resume, or a step skipped because it failed
//   swap      { nodeId, from: [role], to: role }
//   tasks     { nodeId }
export function countsOf(decision);  // '고침 2 · 둠 3 · 사람에게 1' -> { fix: 2, keep: 3, ask: 1 }; null when it says something else
export function reviewHistory(run, nodeId);  // Task 6
// run-view.js
export function markCut(root);       // fades the end of the .clip boxes that hold more than they show
```

- 규칙(대화에 넣는 줄):
  - `step`은 `prior`와 `report`가 아닌 산출물마다 하나다. 비활성이 된 것도 남으므로 다시 돈 단계는 돌 때마다 한 줄이 나온다. 검토는 `review.by`의 모델과 회차(`version`), 바로 뒤의 `review_reject` 결정이 있으면 되돌린 단계(`back`)를 적는다. 그 밖의 단계는 `checkpoint.artifactIds`에 그 산출물이 있는 호출의 모델이다
  - `person`은 `by`가 없는 결정이다. `review_reject`(허브가 한 것)와 `confirm`(D14)은 뺀다
  - `conductor`는 `applied`가 `person`이 아닌 기록이다. 단계의 것은 `brief`와 `ask`를 뺀 모두, 작업의 것은 `failure`·`review_exhausted`·`merge_conflict`·`loop_max`만 넣는다(D13). `by: 'conductor'`인 결정은 같은 내용이라 뺀다
  - `auto`는 두 가지다. 한도가 초기화되어 이은 것은 `action.auto_resume`으로 적고, 실패해서 자동으로 건너뛴 것은 허브가 남긴 문장(`detail`)을 그대로 적는다
  - `swap`은 `fellBack`이 있는 호출이다. 지휘자와 도움 호출은 빼고, 같은 단계의 같은 조합은 처음 하나만 넣는다(D15)
  - `tasks`는 시작한 구현 단계마다 하나이고 시각은 그 단계의 `startedAt`이다. 다시 구현하면 가장 최근에 시작한 자리에 있다
- 규칙(그리기):
  - 위쪽(목업 ⑦): 제목, `<루틴> · <저장소> · <시각> 시작`, 이름이 있는 단계 띠. `취소`는 Task 6에서, `실행 상세` 버튼과 띠를 누르는 동작은 Task 8에서 붙인다. 720px 이하에서는 지금 단계의 이름만 보인다
  - 요청과 내 글은 적은 그대로다. 요청은 여섯 줄까지 보이고 넘치면 `talk.readAll`이 있다. AI의 답은 마크다운이고 위에 단계 이름, 답한 모델, `talk.open`이 있다. `live`인 답만 전부 편다(D21). 보고는 문서를 읽어 마크다운으로 보인다. 읽기 창을 여는 버튼은 Task 5에서 붙인다
  - 구현의 표는 작업 표(목업 ⑲)이고 반복 방식이면 바퀴 표다. 좁은 폭에서는 작업, 이름, 상태만 보인다
  - 갱신마다 `timeline(run)`을 다시 만들되, 줄마다 만든 HTML을 `state`에 두고 내용이 같으면 다시 만들지 않는다. 다른 실행을 고르면 비운다
  - 맨 아래를 볼 때만 따라 내려가고, 위를 읽고 있으면 움직이지 않으며 맨 아래로 버튼이 나온다. 세션 대화의 규칙(`settleMessagesScroll`)을 `#runStream`에도 쓰게 넓힌다
  - 전체 기록을 읽는 동안 `talk.reading`, 읽지 못하면 이유와 `talk.again`을 대화 자리에 보인다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('the conversation tells what was done and leaves the many small rulings out', () => {
  const run = sddRun();
  run.conductor = { log: [
    log(10, { nodeId: 'plan-review', kind: 'findings', decision: '고침 6 · 둠 1 · 사람에게 0', applied: 'auto' }),
    log(20, { nodeId: 'implement', taskId: 'T1', kind: 'brief', decision: '메모 더함', applied: 'auto' }),
    log(30, { nodeId: 'implement', taskId: 'T1', kind: 'findings', decision: '고침 0 · 둠 3 · 사람에게 0', applied: 'auto' }),
    log(40, { nodeId: 'implement', taskId: 'T1', kind: 'failure', decision: 'retry', applied: 'auto' }),
    log(50, { nodeId: 'implement', taskId: 'T2', kind: 'failure', decision: 'retry', applied: 'person' }),
  ] };
  const lines = timeline(run).filter((e: any) => e.type === 'conductor');
  assert.deepEqual(lines.map((e: any) => [e.at, e.taskId, e.counts]), [[10, undefined, { fix: 6, keep: 1, ask: 0 }], [40, 'T1', null]]);
});

test('an update keeps what did not change on the page', async () => {
  const run = talkingRun('x'.repeat(20_000)); // the design step has answered and waits
  const page = await openRoutines({ runs: [run] });
  await page.click('[data-id="run:r1"]');
  const answer = page.$('#runEntries .md');
  run.rev += 1;
  run.updatedAt += 1;
  await page.push(run);
  same(page.$('#runEntries .md'), answer);
});
```

  - `'a step that ran again has a line for each time'`: 계획 v1, 검토 1회 반려(되돌림 → 계획), 계획 v2, 검토 2회 통과
  - `'a person sending it back is told apart from the hub doing so'`, `'a model that stepped in is told once'`, `'a retry of a person has a line, the same by the conductor another'`
  - `'the table of tasks stands where the implementation began last'`
  - `'only the answer that is waited on is shown whole'`, `'markup in a request, an answer and a finding is text'`
  - `'a run that cannot be read says why and can be read again'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `run-timeline.js`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실제 실행 파일로 확인.** `~/.claude-alarm/flows/runs/mxzntt0a-3900cfcf.json`(읽기만)을 `timeline()`에 넣어 본다. 모두 34줄이다: 요청 1, 내 글 2, AI의 답 4, 끝난 단계 15(계획 5, 계획 검토 5 포함), 사람이 정한 것 3(승인, 다른 모델로 진행 2), 지휘자 8(계획 검토의 판정 5, 한 번 더 허용 2, 최종 검토의 판정 1), 작업 표 1. 보고 단계가 없는 루틴이라 보고는 없다(2026-12-24에 같은 규칙의 시험 코드로 센 값)
- [ ] **Step 5: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 6: 브라우저로 확인.** 같은 파일을 격리한 허브의 `flows/runs/`에 복사해 연다(문서 폴더도 복사하고 `docDirs`에 등록한다). 목업의 "설계 대화"·"구현 중"과 나란히 놓고 1440·1024·390px, 두 테마로 맞춘다. 스크롤이 끊기지 않는다
- [ ] **Step 7: 커밋.** `git commit -m "feat(dashboard): show a run as a conversation"`

### Task 5: 읽기 창과 문서

의존: Task 4

**Files:**
- Create: `js/reader.js`, `css/reader.css`, `test/dashboard-reader.test.ts`
- Modify: `index.html`, `js/main.js`, `js/state.js`, `js/views.js`, `js/run-view.js`, `js/strings.js`

**Interfaces:**
- Produces:

```js
export function openReader(page);   // from the page itself; keeps where the reader was opened from
//   { kind: 'doc', runId, artifactId } | { kind: 'request', runId } | { kind: 'answer', runId, at }
//   Task 8 adds { kind: 'runs' } and { kind: 'run', runId, nodeId }
export function closeReader();
export function readDoc(runId, artifactId);  // state.docs: { text } | { error } | undefined while it is read; a saved document never changes
// state.reader: null or { pages: [page], raw: false }; state.docs: new Map()
```

- 규칙:
  - 창은 하나뿐이다. 안에서 다른 문서를 열면 내용만 바뀌고, 위쪽 경로로 앞의 것으로 돌아간다. ✕, Esc, 바깥 누르기로 닫는다. 닫으면 연 버튼에 초점이 돌아가고 대화의 스크롤은 그대로다. 연 버튼이 없어졌으면 `#runDock`으로 간다
  - 위쪽(목업 ㉖㉗): 단계 이름, 쓴 모델과 시각, 버전 고르기(그 단계의 문서가 둘 이상일 때만, 지금 것에는 `reader.now`), `원문`, `경로 복사`. 파일 경로는 이름의 `title`이다. 요청과 답에는 버전과 경로가 없다
  - 본문은 `renderMarkdown`이다. 계획은 `unwrapPlanFence`를 거친다. 요청은 적은 그대로 보인다. 글줄은 760px까지다
  - 목차(목업 ㉘): 그려진 `h1`~`h3`이 셋 이상이면 왼쪽에 나오고 누르면 그 자리로 간다. 720px 이하에서는 나오지 않는다. 지금 읽는 자리를 표시한다
  - 읽지 못하면 `reader.failed`와 허브의 이유다. 다시 열면 다시 읽는다. 같은 문서는 한 번만 읽는다
  - 갱신이 와도 본문을 다시 만들지 않고 스크롤이 남는다. 창이 열려 있는 동안 세션의 대화는 보이지 않는 것으로 친다: 권한 단축키가 듣지 않고, 온 답은 안 읽은 수로 올라간다
  - 720px 이하에서는 화면 전체를 채운다. 창이 열린 채 작업 루틴이 꺼지면 닫는다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a document opens over the page and leads back to where it was opened', async () => {
  const page = await openRoutines({ language: 'en', runs: [sddRun()] });
  page.reply('/api/flows/artifacts/r1/plan-v1', () => ({ text: '# Plan\n\n## One\n\n## Two\n\ntext' }));
  await page.click('[data-id="run:r1"]');
  const opener = page.$('#runEntries [data-doc="plan-v1"]');
  opener.focus();
  await page.click(opener);
  assert.equal(page.$('#reader').open, true);
  assert.deepEqual([...page.document.querySelectorAll('#readerToc a')].map((a: any) => a.textContent), ['Plan', 'One', 'Two']);
  await page.click('#readerRaw');
  assert.match(page.$('#readerBody pre').textContent, /^# Plan/);
  await page.key('Escape');
  assert.equal(page.$('#reader').open, false);
  same(page.document.activeElement, opener);
});
```

  (`helpers/dashboard.ts`의 가짜 응답에 `text`를 더한다. happy-dom의 `<dialog>`는 Esc를 처리하지 않으므로 `reader.js`가 `keydown`도 듣는다. 브라우저가 이미 닫았으면 아무 일도 하지 않는다)

  - `'an update of the run leaves the open document alone'`: 본문의 요소와 `scrollTop`이 그대로다
  - `'no key answers a request behind the reader, and what comes counts as unread'`: 세션의 대화에서 지난 실행을 여는 것은 Task 8 뒤라, 여기서는 `openReader`를 직접 부른다
  - `'an earlier version can be chosen'`, `'a document that cannot be read says why'`, `'markup in a document is text'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#reader`가 없어 FAIL
- [ ] **Step 3: 구현.** 대화의 산출물 이름, `talk.open`, `talk.readAll`에 창을 여는 동작을 붙인다
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 52KB 계획(`…-write-v5.md`)을 열어 목차, 넓은 표와 코드의 옆 스크롤, 세 폭과 두 테마를 목업의 "문서 읽기"와 맞춘다. Tab으로 창 밖에 나가지 않는다
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): read documents in a large window"`

### Task 6: 답하는 자리

의존: Task 5, 가의 Task 6

**Files:**
- Create: `js/run-answers.js`, `js/run-dock.js`, `test/dashboard-run-dock.test.ts`
- Modify: `index.html`, `js/main.js`, `js/state.js`, `js/run-view.js`, `js/run-timeline.js`(`reviewHistory`), `js/reader.js`, `js/strings.js`, `css/run.css`, `css/reader.css`
- Test: `test/dashboard-run-timeline.test.ts`

**Interfaces:**
- Consumes: `pauseActions`, `skipRefusal`, `retryBlock`, `reworkRange`, `guardClicks`, `restClicks`, `closeStep`, `request`, `send`
- Produces:

```js
// run-answers.js: the hub takes one answer of a run at a time. Each resolves to whether it was taken.
export function isAnswering(runId);
export function decide(runId, nodeId, visit, action, extra = {});      // flow_decision on the socket
export function resolvePause(runId, nodeId, visit, action, taskId);    // retry, skip, abort, recheck
export function chooseLimit(runId, nodeId, visit, choice, taskId);     // Task 7
export function say(runId, nodeId, visit, text);
export function confirmTalk(runId, nodeId, visit);
export function cancelRun(runId); export function cleanUp(runId);
// run-dock.js
export function approvalOf(runId, artifactId, version);  // the approve pause that waits for exactly this document, or null
export function openFix(runId);                          // the place to write what has to be changed
// run-timeline.js
export function reviewHistory(run, nodeId);  // nodeId: the approve step that waits. Rows in time order:
//   round    { nodeId, artifactId, round, verdict, findings, roles, ruled?: { by: 'conductor' | 'person', fix, keep }, after?: [{ action, by }] }
//   skipped  { nodeId, artifactId?, detail }
//   sentBack { at, reworkTo }          a person sent it back in between
// state.js: answering: {} (run id -> { rev, done }), runErrors: {} (run id -> text), fixes: {} (run id -> { open, text, reworkTo }), armed: null
```

- 규칙(자리 전체):
  - `#runDock`은 위에서부터 오류 줄, 노란 줄(무엇을 기다리는지와 기다린 시간), 정지마다의 카드, 글을 쓰는 칸이다. 화면 높이의 절반까지이고 카드 부분만 스크롤한다. 지휘자가 보는 정지는 노란 줄 대신 `dock.judging`이고 카드와 버튼은 그대로 나온다
  - 기다리는 것이 없으면 `작업 중 · 구현 · 3분` 한 줄이다. 대화 단계에서 AI가 답하는 중이면 `dock.answering`과 함께 글을 쓰는 칸이 남고 보내기와 확정만 꺼진다
  - 대화 위쪽에 `취소`를 붙인다. 되묻는 방식은 D17이고 끝난 실행에는 없다
  - 카드의 버튼과 막힌 이유는 `pauseActions`의 결과다. `cleanup`과 `release`는 여기 두지 않는다. 종료를 확인하지 못한 호출이 있으면 `dock.toRelease`가 실행 상세를 연다(Task 8에서 붙인다). 첫 버튼만 주 버튼이다. 막힌 버튼은 끄고 이유를 아래 적는다. 지휘자의 의견이 있으면 보인다
  - 버튼이 놓인 자리가 바뀐 직후 0.4초는 누름을 듣지 않는다(`guardClicks('run', …)`). 버튼에는 그릴 때의 `visit`와 문서 버전을 적어 두고 그 값을 보낸다
- 규칙(정지마다, 설계의 표 그대로):
  - 대화: `dock.placeholder`인 칸, `보내기`, `대화 확정`, 확정하면 가는 단계. `Enter`는 보내기, `Shift+Enter`는 줄 바꿈이다. 조합 중의 `Enter`와 누르고 있는 `Enter`는 보내지 않는다. 허브가 받은 뒤에 칸을 비운다
  - 승인(목업 ⑮⑯): 승인할 문서의 이름과 버전, 작업 수, 쓴 모델, `읽기`, 검토 이력, `승인`, `고칠 점 쓰기`, 승인하면 가는 단계. `승인`은 `{ artifactVersion }`을 함께 보낸다
  - 고칠 점: 같은 자리에 칸과 되돌릴 단계, 다시 하는 단계들이 나온다. 되돌릴 수 있는 것은 앞쪽의 대화·작성·구현 단계이고 처음 값은 그 승인 단계의 `reworkTo`다. 글이 있어야 `고치게 하기`가 켜진다. 여기서 `Enter`는 줄 바꿈이다. 닫아도 글은 남고, 보내면 지운다
  - 원본 저장소가 바뀜, 되돌릴 횟수를 다 씀, 반복 횟수를 다 씀, 실패, 권한 검사 실패, 재시작으로 멈춤: 설계의 표에 있는 내용과 `pauseActions`의 버튼. 작업 폴더가 없으면 `중단`만 나온다
  - 끝난 실행: `dock.ended.<결과>`와 걸린 시간, `보고 읽기`(보고가 있을 때), `카드 닫기`(카드가 있을 때), 정리할 작업 폴더나 브랜치가 있으면 `작업 폴더 정리`, 종료를 확인하지 못한 호출이 있으면 `해제하러 가기`. 뒤의 둘은 Task 8에서 붙인다. 노란색을 쓰지 않는다
- 규칙(검토 이력): 승인할 문서를 만든 단계와 이 승인 단계 사이에 놓인 검토 단계의 회차만 보인다. 문서를 만든 단계보다 앞으로 되돌린 적이 있으면 그 전 회차는 뺀다. 판정은 지휘자의 `findings` 기록에서 읽되, 같은 회차에 사람의 판정이 있으면 그것만 적는다. 사람이 고칠 점을 써서 되돌렸으면 회차 사이에 `sentBack`을 넣는다. `after`는 그 회차 뒤에 고른 `proceed`와 `extra_rework`다. 건너뛴 검토는 `--note` 색이고, 답한 의견이 있으면 읽을 수 있다
- 규칙(보내기):
  - 보내는 동안 그 실행의 모든 버튼을 끈다(D19). 거절되면 이유를 오류 줄에 적고 쓰던 글과 고른 값을 남긴다. 다음 답을 보내거나 정지가 바뀌면 오류 줄을 지운다
  - 연결이 끊겼으면 보내지 않고 `fail.noHub`를 적는다. `flow_decision`을 보낸 뒤 답이 오기 전에 끊기면, 다시 연결했을 때 `dock.unsure`를 적는다. 끊긴 동안 버튼은 꺼지고 글은 쓸 수 있으며, 이 자리 위에 세션의 대화처럼 `app.reconnecting`이 나온다
  - 실행을 옮겨도 쓰던 글은 실행마다 남는다(`state.drafts['run:<id>']`, `state.fixes`). 새로고침하면 사라진다
- 규칙(읽기 창에서 승인, 목업 ㉙): 지금 승인을 기다리는 바로 그 문서의 그 버전이면 아래에 `승인`과 `고칠 점 쓰기`가 나온다. 고칠 점은 창 안에서 쓰고, 글은 답하는 자리의 것과 같다. 읽는 동안 정지가 풀렸으면 `dock.gone`을 보인다. 승인되면 창을 닫는다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('each stop offers its buttons and names the stop it answers', async () => {
  const resolve = (action: string) => ['/api/flows/runs/r1/resolve', { nodeId: 'plan', action, visit: 3 }];
  const decision = (action: string) => ({ type: 'flow_decision', runId: 'r1', nodeId: 'plan', visit: 3, action });
  const stops: [object, Record<string, unknown>][] = [
    [{ kind: 'failure', error: 'x' }, { retry: resolve('retry'), skip: resolve('skip'), abort: resolve('abort') }],
    [{ kind: 'repo_changed', before: 'a', after: 'b' }, { continue: decision('continue'), abort: resolve('abort') }],
    [{ kind: 'review_exhausted', findings: [], reworkCount: 2, maxRework: 2 }, { proceed: decision('proceed'), extra_rework: decision('extra_rework'), abort: resolve('abort') }],
    [{ kind: 'loop_max', rounds: 5, remaining: ['x'] }, { loop_more: decision('loop_more'), abort: resolve('abort') }],
    [{ kind: 'recovery', reason: 'x' }, { retry: resolve('retry'), skip: resolve('skip'), abort: resolve('abort'), recheck: resolve('recheck') }],
  ];
  for (const [pause, answers] of stops) {
    for (const [act, expected] of Object.entries(answers)) {
      const page = await openRoutines({ runs: [stoppedRun(pause)] });
      await page.click('[data-id="run:r1"]');
      await press(page, `#runCards [data-act="${act}"]`);
      if (act === 'abort') await press(page, '#runCards [data-act="abort"]'); // it asks once more
      assert.deepEqual(lastAnswer(page), expected, `${(pause as any).kind} ${act}`);
    }
  }
});

test('an approval sends the version on screen, waits for the hub and keeps a refusal in sight', async () => {
  const run = sddRun();
  const page = await openRoutines({ runs: [run] });
  await page.click('[data-id="run:r1"]');
  await press(page, '#runCards [data-act="approve"]');
  assert.deepEqual(page.sent.at(-1), { type: 'flow_decision', runId: 'r1', nodeId: 'approve', visit: 3, action: 'approve', artifactVersion: 1 });
  assert.equal(page.$('#runCards [data-act="approve"]').disabled, true);
  await page.receive({ type: 'flow_decision_result', runId: 'r1', nodeId: 'approve', ok: false, error: '정지가 바뀌었음' });
  assert.equal(page.text('#runError'), '정지가 바뀌었음');
  assert.equal(page.$('#runCards [data-act="approve"]').disabled, false);
});

test('what is being written survives updates, a refusal and another run', async () => {
  const run = sddRun();
  const page = await openRoutines({ runs: [run, sddRun({ id: 'r2' })] });
  await page.click('[data-id="run:r1"]');
  await press(page, '#runCards [data-act="fix"]');
  page.type('#fixInput', 'T2를 나눌 것');
  page.$('#fixInput').setSelectionRange(2, 2);
  const box = page.$('#fixInput');
  await page.push({ ...run, rev: run.rev + 1 });
  same(page.$('#fixInput'), box);
  assert.deepEqual([box.value, box.selectionStart], ['T2를 나눌 것', 2]);
  await page.click('[data-id="run:r2"]');
  assert.equal(page.$('#fixInput').value, '');
  await page.click('[data-id="run:r1"]');
  assert.equal(page.$('#fixInput').value, 'T2를 나눌 것');
});
```

  (`stoppedRun`은 계획 단계가 멈춘 실행이다. 설계 문서가 있어 건너뛸 수 있다. `lastAnswer`는 마지막 POST를 `[주소, 본문]`으로, 소켓으로 보낸 것이면 그 메시지를 준다. `press`는 `dashboard-rail`의 도우미처럼 0.4초를 보낸 뒤 누른다)

  - `'a press right after the document has changed approves nothing'`: 새 버전이 온 직후의 누름은 보내지 않고, 0.4초 뒤에는 새 `visit`와 새 버전을 보낸다
  - `'a chat answer goes with Enter, not while a syllable is composed or the key is held'`, `'confirming asks for nothing that was not written'`
  - `'an answer cut off by a lost connection is not taken as given'`
  - `'no key alone answers a stop'`: 실행의 대화에서 `Enter`와 `Esc`를 눌러도 아무것도 보내지 않는다
  - `'a run the conductor looks at can still be answered and is not yellow'`, `'without its folder a run can only be stopped'`, `'a finished run offers its report and is not yellow'`
  - `'the document that waits can be approved where it is read, and says so when it is over'`
  - 검토 이력(`dashboard-run-timeline`): 반려 뒤 다시 돈 회차, 지휘자와 사람의 판정이 함께 있으면 사람의 것만, 사람이 되돌림, 한 번 더 허용, 일부만 답하고 건너뜀, 답 없이 건너뜀, 설계까지 되돌리면 그 전 회차가 빠짐, 지휘자가 없는 루틴
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#runDock`이 비어 있어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실제 실행 파일로 확인.** `reviewHistory`에 `mxzntt0a-3900cfcf`의 계획 승인 단계를 넣으면 다섯 회차가 나온다: 지적 7·7·7·7·5건, 판정 고침 7·7·6·5·0, 둠 0·0·1·2·5, 3회와 4회 뒤에 지휘자가 `한 번 더`를 골랐다. 설계 검토는 나오지 않는다
- [ ] **Step 5: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 6: 브라우저로 확인.** 실제 키보드로 한글을 쓰는 중에 갱신이 오게 해 조합이 끊기지 않는지, 목업의 "승인"과 "끝난 실행"을 나란히 보기(끝난 실행의 질문 칸은 없다), 390px에서 버튼이 보이는지
- [ ] **Step 7: 커밋.** `git commit -m "feat(dashboard): answer the stops of a run in one place"`

### Task 7: 한도 대기, 지적 판정, 작업마다의 정지

의존: Task 6

**Files:**
- Create: `js/run-limits.js`, `js/routine-meta.js`, `test/dashboard-run-limits.test.ts`
- Modify: `js/run-dock.js`, `js/state.js`, `js/main.js`, `js/strings.js`, `css/run.css`

**Interfaces:**
- Consumes: `limitWaitView`, `taskPauseActions`, `rulingsReady`, `rulingValue`, `chooseLimit`, `state.usageLimits`
- Produces:

```js
// routine-meta.js: GET /api/flows/meta, read when something on screen needs it, and again after flow_config
export function needMeta();        // state.routineMeta: { value, error, reading }
// run-limits.js
export function limitHtml(view, busy); export function rulingsHtml(pause);
export function fillRulings(card, pause, picks);  // writes the picked buttons into the card that is there
// state.js: limitPicks: {} and rulingPicks: {}, both by the key of the wait (FlowWait.key)
```

- 규칙:
  - 한도 대기(목업 ⑰⑱): 허브가 보낸 이유와 기준, 지금 기준이 다르면 그 줄, 자동으로 잇기(초기화 시각을 알 때만 켜고 끌 수 있음), `다른 모델로`(막힌 담당마다 고르는 칸)·`한도 무시하고`·`이번 검토 건너뛰기`(검토 단계만), `다시 확인`, `중단`. 고를 수 있는 모델, 막힌 이유, 문장은 `limitWaitView`의 결과 그대로다. 모두 `visit`를 보내고, 작업의 정지면 `taskId`도 보낸다
  - 고르는 칸을 쓰는 동안 카드를 다시 그리지 않는다(D20). 모델 목록이나 사용량이 늦게 오면 그때 채운다. 고른 값은 그 기다림이 끝날 때까지 남는다. 모델 목록을 읽지 못하면 이유를 적고 나머지 선택지는 쓸 수 있다
  - 지적 판정: 지적마다 심각도, 제목, 내용, 파일, 지휘자의 이유와 `고침`·`둠` 버튼. 지휘자가 `고침`이나 `둠`으로 정한 것은 미리 골라 둔다. 모두 골라야 `판정 보내기`가 켜진다
  - 작업의 정지: 단계의 정지가 없으면 멈춘 작업마다 카드 하나를 계획의 순서로 쌓는다. 카드 위에 작업 id와 이름, 버튼은 `taskPauseActions`의 결과다. 둘 이상이면 노란 줄은 `dock.several`이다. 카드 아래에 다른 작업이 도는지와 `중단`이 실행 전체를 멈춘다는 것을 적는다. 하나에 답해도 다른 카드의 고른 값과 스크롤이 남는다
  - 1.20.0이 단계에 복사해 둔 한도 대기(`isCopiedWait`)는 작업의 카드로만 보인다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('going on with another model names the list, the stop and the task', async () => {
  const page = await openRoutines({ language: 'en', runs: [limitedTasks()] }); // T1 and T2 wait on the limit of Codex
  page.reply('GET /api/flows/meta', () => ({ body: meta() }));
  await page.click('[data-id="run:r1"]');
  const card = page.$('#runCards [data-task="T2"]');
  const pick = card.querySelector('select');
  pick.value = [...pick.options].find((o: any) => /Opus high/.test(o.textContent)).value;
  pick.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await press(page, card.querySelector('[data-act="use"]'));
  assert.deepEqual(lastAnswer(page), ['/api/flows/runs/r1/limit',
    { nodeId: 'implement', visit: 8, taskId: 'T2', action: 'use', picks: [{ list: 0, role: { ai: 'claude', model: 'opus', effort: 'high' } }] }]);
});

test('a card is not drawn anew under an open list', async () => {
  const page = await openWaiting();
  const pick = page.$('#runCards select');
  pick.focus();
  await page.receive(usage({ codex: 85 }));
  same(page.$('#runCards select'), pick);
  pick.blur();
  await settle();
  assert.match(page.text('#runCards'), /15%/);
});
```

  - `'each choice sends its own request'`: 자동으로 잇기 켜고 끄기, 한도 무시, 건너뛰기, 다시 확인
  - `'rulings are sent once every finding has one'`: 미리 고른 것, 바꾼 것, 보내는 값 `{ F1: 'fix', F2: 'keep' }`
  - `'stopped tasks stand in the order of the plan and are answered one by one'`
  - `'a write step has no skip'`, `'an unknown reset has no check box'`, `'models that arrive late fill the box'`, `'names and reasons are text'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `select`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 목업의 "한도 대기"와 "구현 중"을 나란히 본다. 고르는 칸을 편 채로 사용량을 바꿔 보낸다. 작업 셋이 멈춘 실행에서 390px
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): answer usage limits, rulings and stopped tasks"`

### Task 8: 지난 실행과 실행 상세

의존: Task 7

**Files:**
- Create: `js/reader-runs.js`, `test/dashboard-past-runs.test.ts`
- Modify: `index.html`, `js/reader.js`, `js/runs.js`, `js/run-view.js`, `js/run-dock.js`, `js/strings.js`, `css/reader.css`

**Interfaces:**
- Consumes: `openReader`, `needRun`, `runHistory`, `settingsRows`, `taskRows`, `conductorRows`, `openAttempts`, `runActions`, `releaseAction`, `cancelRun`, `cleanUp`, `decide`
- Produces: `openReader({ kind: 'runs' })`, `openReader({ kind: 'run', runId, nodeId? })`. `nodeId`가 없으면 지금 단계, 끝난 실행이면 마지막 단계다
- 규칙:
  - `지난 실행`(목록 아래 버튼, 목업 ㉚): 요청, 루틴, 저장소, 결과나 지금 상태, 시작, 걸린 시간. 최근 것이 위이고 저장소로 거를 수 있다. 도는 실행, 닫은 카드, 시작하지 못한 실행도 나온다. 읽지 못한 실행 파일이 있으면 위쪽에 이름을 적는다. 줄을 누르면 같은 창에서 실행 상세가 된다
  - 실행 상세(목업 ㉛~㉝): 단계 띠에서 고른 단계의 설정(`settingsRows`), 구현이면 작업 표나 바퀴 표, AI 호출 표(번호, 역할, 모델, 결과, 걸린 시간), 종료를 확인하지 못한 호출·이전 실행에서 남은 호출·해제한 호출, 다시 시도가 막힌 이유, 그 단계의 지휘자 판단(작업별 것 포함, 이유는 펼쳐 봄). 실행 전체로 실행 번호, 브랜치와 기준 커밋, 기록(`runHistory`, 산출물에는 `읽기`), `대화 보기`, `취소`, `정리`, `해제`
  - `대화 보기`는 창을 닫고 그 실행의 대화를 고른다. 정지에 답하는 버튼은 여기 두지 않는다
  - `해제`는 남은 호출과 설명을 보이고 다시 묻는다. 끝난 실행은 `pauseSeq`를, 멈춘 실행은 그 정지의 `visit`를 보낸다. `정리`가 막혔으면 이유를 적는다. 거절되면 이유가 이 창 안에 나온다
  - 대화 위쪽의 `실행 상세`, 단계 띠의 단계, 답하는 자리의 `작업 폴더 정리`·`해제하러 가기`, 오른쪽 칸의 단계(Task 9)가 이 창을 연다
  - 창에 연 실행이 갱신되면 바뀐 부분만 다시 그린다. 고른 단계, 펼친 이유, 스크롤이 남는다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('the past runs lead into one run and back', async () => {
  const page = await openRoutines({ language: 'en', runs: [sddRun({ id: 'r1' }), finishedRun({ id: 'r2', card: 'closed', repoId: 'other' })], sessions: two() });
  assert.equal(page.text('#pastButton'), 'Past runs 2');
  await page.click('#pastButton');
  assert.equal(rowsOfPast(page).length, 2);
  page.$('#pastRepo').value = 'other';
  page.$('#pastRepo').dispatchEvent(new page.window.Event('change', { bubbles: true }));
  assert.equal(rowsOfPast(page).length, 1);
  await page.click(rowsOfPast(page)[0]);
  assert.match(page.text('#readerBody'), /flow\/r2/);
  await page.click('#readerPath button');
  assert.equal(rowsOfPast(page).length, 1, 'the filter is kept');
});
```

  - `'releasing shows the calls that are left and names the run as it is'`: 끝난 실행은 `visit: pauseSeq`, 멈춘 실행은 정지의 `visit`
  - `'cleaning up asks once more and a refusal stays in the window'`
  - `'a run whose card was closed can be read again as a conversation'`
  - `'an update keeps the chosen step and what was opened'`
  - `'files that could not be read are named'`, `'texts of a run are text in the table and in the history'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#pastButton`을 눌러도 창이 열리지 않아 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 실제 실행 파일(호출 54개, 기록 200줄 안팎)을 연 상세에서 단계를 옮겨 다니고, 목업의 "지난 실행"·"실행 상세"와 맞춘다. 세 폭
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): look into past runs and the details of a run"`

### Task 9: 오른쪽 칸의 단계와 사용량 기준

의존: Task 8

**Files:**
- Create: `js/run-steps.js`
- Modify: `index.html`(`#steps`), `js/main.js`, `js/usage.js`, `js/context.js`, `js/strings.js`, `css/rail.css`, `test/dashboard-rail.test.ts`

**Interfaces:**
- 규칙:
  - 실행을 고르면 오른쪽 칸의 첫 구역은 단계다(목업 ⑫). 세션을 고르면 지금처럼 컨텍스트다. New·Routines·Settings를 연 동안에는 둘 다 없다
  - 단계마다 상태, 걸린 시간(도는 중이면 지금까지, 기다리면 `rail.now`), 실제로 일한 모델, 산출물(지금 것과 앞 버전), 메모다. 구현처럼 여러 모델이 일했으면 모델마다 작업 수를 적는다. 모델은 끝난 호출(지휘자와 도움 제외)에서 읽고, 시작 전이면 정해진 담당을 흐리게 적는다
  - 메모(`--note`): 한도 때문에 다른 모델이 일함, 한도를 무시함, 건너뜀, `rail.back`(그 단계로 되돌아온 횟수). 누르면 실행 상세가 그 단계로 열린다. 산출물을 누르면 문서가 열린다
  - 사용량: 작업 루틴이 보이는 대시보드에서 5시간 값은 그 AI의 멈춤 기준(`state.pauseAt`)부터, 아니면 90%부터 빨간색이다. 주간은 늘 90%부터다. 기준은 5시간 값에 마우스를 올리면 나온다. `flow_config`로 기준이 바뀌면 바로 따른다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('the five hours turn red where routines pause, the week where it is nearly used up', async () => {
  const limits = usage({ claude: { five: 80, week: 80 }, codex: { five: 79, week: 90 } });
  const hot = (page: any) => all(page, '#rail .usage .hot').map(clean);
  const routines = await openRoutines({ pauseAt: { claude: 80, codex: 80, gemini: 85 } });
  await routines.receive(limits);
  assert.deepEqual(hot(routines), ['80%', '90%']);
  await routines.receive({ type: 'flow_config', pauseAt: { claude: 95, codex: 70, gemini: 85 } });
  assert.deepEqual(hot(routines), ['79%', '90%']);
  const plain = await open();
  await plain.receive(limits);
  assert.deepEqual(hot(plain), ['90%']);
});
```

  - `'the steps say who worked, for how long and what came of it'`: 동시 구현에서 `Sonnet high 5개 · Opus high 1개`, 되돌아온 횟수, 건너뛴 검토
  - `'the steps give way to the context of a session and to the other views'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: 80%가 빨간색이 아니라 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 단계 여덟 개와 알림 열 개일 때의 스크롤, 1024px과 390px에서 칸을 열어 단계를 누르기
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): show the steps of a run and where routines pause"`

### Task 10: 새로 만들기에서 시작하기

의존: Task 9, 가의 Task 7

**Files:**
- Create: `js/new-routine.js`, `js/repo-add.js`, `test/dashboard-new-routine.test.ts`
- Modify: `index.html`, `js/new.js`, `js/settings.js`, `js/state.js`, `js/main.js`, `js/strings.js`, `css/pages.css`
- Test: `test/dashboard-new.test.ts`, `test/dashboard-settings.test.ts`

**Interfaces:**
- Consumes: `needMeta`, `runBlockedReasons`, `stepRoleText`, `selectRun`, `openSettings`, `request`
- Produces:

```js
// repo-add.js: the box for a path and the list of what was found inside a folder, for Settings and for New
export function initRepoAdd(place, { root, saved, add });  // root holds the elements by data-repo; add(body) sends and resolves to the answer
export function drawRepoAdd(place, { disabled });
// state.repoAdds: { settings: fresh, new: fresh }; state.newTab: 'routine' | 'claude' | 'codex' | undefined
// state.newRun: { defId, repoId, docDirId, starting, error, holders }
```

- 규칙:
  - 켠 대시보드에는 탭 셋이 있다: `작업 루틴`, `Claude`, `Codex`(쓸 수 있는 Codex가 없으면 없다). 처음에는 작업 루틴, 그 뒤에는 마지막에 본 탭이다. 방향키로 옮긴다. 끈 대시보드와 원격 대시보드는 지금처럼 탭 없이 Claude와 Codex가 위아래로 나온다
  - 작업 루틴 탭(목업 ㉒~㉕): 요청 칸(`Enter`는 줄 바꿈), 루틴 고르기, 저장소, 문서 폴더(둘 이상일 때만), `시작`. 루틴은 한 줄에 이름과 단계 수이고, 고르면 큰 단계마다 묶은 단계 이름이 펼쳐진다(검토는 빗금, 사람 확인은 `text` 바탕). 시작할 수 없는 루틴은 고를 수 없고 이유를 적는다. 이 대시보드에서 설정을 바꿀 수 있으면 `start.openSettings`가 설정의 작업 루틴 탭을 연다
  - 허브가 알린 문제(`problems`), 비어 있는 허용 목록, 정보를 읽지 못한 이유를 탭 위쪽에 적는다. 내용은 지금 예전 화면의 안내와 같다
  - 처음 고른 값은 마지막으로 시작한 루틴·저장소·문서 폴더(D24)이고, 없거나 쓸 수 없으면 첫째 것이다
  - 시작하면 버튼이 `start.going`이 되고, 되면 그 실행의 대화로 간다. 그사이 다른 화면으로 갔으면 옮겨 가지 않는다. 안 되면 이유를 적고 쓴 글을 남긴다. 같은 저장소에서 끝나지 않은 실행이 있으면 그 실행의 제목을 보이고, 누르면 그 대화로 간다. 되면 요청 칸을 비운다
  - 쓰던 요청은 다른 곳을 보고 와도 남고 새로고침하면 사라진다
  - 저장소 추가(목업 ㉞): `저장소 추가`를 누르면 그 자리에 경로 칸이 나온다. 저장소가 하나도 없으면 펼친 채로 시작한다. 설정을 바꿀 수 없는 대시보드에는 없다. 저장소 폴더면 바로 추가되고, 위쪽 폴더면 안의 저장소를 골라 추가한다. 추가하면 응답의 `ids` 가운데 목록에서 맨 위의 것이 골라진다. 이미 있는 저장소를 적으면 오류 대신 응답의 `id`를 고르고 칸을 닫는다
  - 설정의 저장소 줄도 `repo-add.js`를 쓴다. 지금 있는 id와 동작, 테스트는 그대로다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a routine starts from New and its conversation opens', async () => {
  const page = await openNewRoutine({ language: 'ko' }); // two routines, the second refused by its preflight; one repo; one docs folder
  assert.equal(page.$('#startDocs').hidden, true);
  assert.equal(page.$('#startGo').disabled, true);
  page.type('#startRequest', '버전 번호를 바꾼다\n자세한 내용');
  assert.equal(await page.key('Enter'), false, 'a new line');
  assert.equal(choice(page, 1).getAttribute('aria-disabled'), 'true');
  assert.match(choice(page, 1).textContent, /시작할 수 없음: .*꺼져 있음/);
  page.reply('POST /api/flows/runs', () => ({ status: 201, body: { run: sddRun({ id: 'new1' }) } }));
  await page.click('#startGo');
  assert.deepEqual(page.calls.find((c) => c.method === 'POST')!.body, { defId: 'sdd', instruction: '버전 번호를 바꾼다\n자세한 내용', repoId: 'app', docDirId: 'docs' });
  assert.deepEqual([page.state.view, page.state.selectedRun], ['run', 'new1']);
  assert.equal(page.$('#startRequest').value, '');
});

test('a repository in use names the run that holds it', async () => {
  const page = await openNewRoutine({ language: 'ko', runs: [sddRun({ id: 'r1', instruction: '먼저 하던 일' })] });
  page.type('#startRequest', '새 일');
  page.reply('POST /api/flows/runs', () => ({ status: 409, body: { error: '같은 저장소에서 끝나지 않은 실행이 있음: r1', runs: ['r1'] } }));
  await page.click('#startGo');
  assert.doesNotMatch(page.text('#startError'), /r1/);
  await page.click('#startError button');
  assert.equal(page.state.selectedRun, 'r1');
  assert.equal(page.$('#startRequest').value, '새 일');
});
```

  - `'an added repository is picked, the topmost of several, and one that is there already is picked too'`
  - `'the new screen without routines has no tabs'`, `'a dashboard that may not change settings offers no adding'`, `'without a repository the box is open'`
  - `'what was chosen last is chosen again unless it is gone'`
  - `'a start that ends after the person went elsewhere stays in the list'`
  - `'problems the hub tells are shown'`: 비어 있는 허용 목록, 깨진 정의, 읽지 못한 정보
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#startRequest`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS(`dashboard-settings`의 저장소 테스트 포함)
- [ ] **Step 5: 브라우저로 확인.** 목업의 "새로 만들기"를 나란히 본다. 실제 폴더에서 저장소 추가 세 가지(하나, 위쪽 폴더, 이미 있는 것). 390px
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): start a routine from New"`

### Task 11: 문서와 전체 확인

의존: Task 1~10

**Files:**
- Modify: `README.md`, `DESIGN.md`, `docs/dashboard-preview.png`
- 저장소 밖: `C:/workspace/design/README.md`의 claude-alarm 줄

- [ ] **Step 1: 문서.** README의 Dashboard와 Settings 절에 기다림 묶음, 실행의 카드와 대화, 답하는 자리, 읽기 창, 지난 실행, New의 작업 루틴 탭, 밖으로 나가는 알림을 적는다. 한도 대기의 선택지는 세션 화면의 자리로 고친다. `DESIGN.md`의 부품 표에 단계 띠, 기다림 묶음, 실행의 줄, 실행의 답하는 자리, 검토 이력, 읽기 창, 단계 구역, 루틴 고르기를 더하고, `scrim`과 `done`·`todo`·`fail`의 쓰임을 맞춘다. 화면 그림은 예시로 만든 이름과 내용만 써서 새로 찍는다
- [ ] **Step 2: 자동 확인.** `npm test`, `npx tsc --noEmit`, `npm run build`, `npm pack --dry-run`에 새 파일이 모두 있다. taste-skill의 `lint.mjs --app src/dashboard`와 `inspect.mjs --app <주소>`에 FAIL이 없다(검토 단계의 빗금만 예외)
- [ ] **Step 3: 눈으로 확인.** 홈을 격리한 허브에서 1440·1024·390px × 어두운·밝은 테마 × 한국어·영어로 목록, 대화, 정지 종류마다의 답하는 자리, 읽기 창, 지난 실행, 실행 상세, New를 찍어 목업과 나란히 놓고 맞춘다. 영어 화면에 남는 한국어는 단계·루틴 이름, 사람과 AI의 글, 허브가 보낸 이유뿐이다
- [ ] **Step 4: 실제 AI로 처음부터 끝까지.** 임시 git 저장소와 홈을 격리한 허브(포트 7990)에서 작은 일을 New로 시작해 **Routines를 열지 않고** 대화, 확정, 승인 칸에서 고칠 점 쓰기, 읽기 창에서 승인, 구현, 완료, 정리까지 마친다. 로그인 정보는 격리한 홈에 없으므로 허브를 띄울 때 `CLAUDE_CONFIG_DIR`과 `CODEX_HOME`에 실제 폴더의 절대 경로를 준다. 그 허브의 설정에는 텔레그램과 Webhook을 넣지 않는다. 함께 본다
  - Claude와 Codex를 부르는 동안 이 허브의 세션 목록에 카드가 생기지 않는다(가의 Task 9). 상시 허브(7900)에는 옛 버전이라 카드가 나올 수 있다
  - 멈추기 기준을 낮춰 한도 대기를 만들고 다른 모델로 잇는다. 끝나면 기준을 되돌린다
  - 구현하는 중에 허브를 정상으로 껐다 켜서 복구 대기의 알림이 한 번 오는지 본다
  - 구현 결과 문서와 작업별 리뷰의 지시문에 작업자의 보고가 있다
- [ ] **Step 5: agy 확인.** 사용자가 새 버전을 전역에 설치한 뒤에만 할 수 있다. 하지 못하면 테스트 문서로 넘긴다: Gemini가 검토하는 루틴 하나를 돌려 `gemini run` 카드가 생기지 않고, 답이 비지 않고, 사용량의 Gemini 값이 갱신되는지
- [ ] **Step 6: 설치와 재시작 사이.** 전역에 설치된 1.22.1의 `dist`를 임시 폴더에 복사해 `dashboard/`만 새것으로 바꾸고, 격리한 홈과 다른 포트로 띄운다. 작업 루틴을 켜고 멈춘 실행 하나를 둔 채, 세션의 대화와 설정, `Routines`의 실행 기록에서 대화 보내기까지 되는지 본다
- [ ] **Step 7: 기능 표 훑기.** 설계의 "지금 있는 기능의 새 자리"를 두 표 모두 줄마다 한 번씩 한다. 작업 루틴을 끄고 첫 번째 표를 한 번 더 한다. 다른 PC에서 허브 주소로 연 것처럼 원격으로 접속해 작업 루틴에 관한 것이 하나도 없는지 본다. 한글 입력은 실제 키보드로 한다
- [ ] **Step 8: 커밋.** `git commit -m "docs: describe routines in the session screen"`

---

## 배포

1. 최종 리뷰를 마치면 **사용자에게 문구 표를 보여 주고 고칠 것을 묻는다.** 바뀐 문구는 표와 `strings.js`·`hub-text.ts`를 함께 고친다
2. 병합, push, npm 배포는 각각 사용자가 말했을 때 한다. 상시 허브 재시작은 사용자가 한다
3. 업그레이드한 뒤 처음 켜면, 전에 끝난 실행은 목록에 나오지 않고 지난 실행에만 있다. 멈춰 있던 실행은 카드로 나오지만 알림은 보내지 않는다. 배포를 알릴 때 이것을 함께 적는다
4. 남은 확인(텔레그램 답장, agy 카드, 며칠 써 보면서 볼 것)은 볼트 `docs/tasks/test/`의 테스트 문서로 넘긴다. 사용자의 테스트는 4단계와 5단계를 모두 끝낸 뒤에 한다
5. 이어서 3번 배포(편집 화면)의 계획을 쓴다
