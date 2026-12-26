# 세션 화면 4번 배포 구현계획: 끝난 실행에 물어보기

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 완료, 취소, 중단으로 끝난 실행에 나중에 물으면, 그 실행의 기록과 코드를 읽기만 하는 AI가 답하고 질문과 답이 실행의 대화에 이어지게 한다.

**Architecture:** 질문은 단계의 AI 호출(`steps[].attempts`)과 따로 실행 파일의 `questions`에 저장한다. 그래서 실행의 결과와 저장소 예약에 영향을 주지 않는다. 허브가 저장된 기록과 코드 변경을 모아 지시문을 만들고(`question-brief.ts`), 질문의 시작부터 끝, 멈추기, 재시작 뒤 확인을 한 클래스(`run-questions.ts`)가 맡는다. 화면은 실행 전체와 카드로 오는 지금의 갱신을 그대로 쓴다.

**Tech Stack:** TypeScript(ESM, tsup), 브라우저 ES 모듈(묶지 않음), `node:test` + tsx, 테스트에만 쓰는 happy-dom. 새 패키지 없음.

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-23-흐름-4단계-세션-화면-설계.md`의 "끝난 실행에 물어보기 (㊶)", "답하는 자리"의 끝난 실행, "알림", "흐름이 부른 AI의 세션 카드", "확인 방법"

**부록:** [문구 표](2026-12-26-ask-finished-run-strings.md), [확정 목업](2026-12-23-session-screen-mockup.html)(위쪽 막대에서 끝난 실행을 고른다. 번호 ㊶)

## 시작 조건

- 코드의 사실은 `main` 1a4d053(1.24.0)에서 확인했다. 다르면 계획을 먼저 고친다
- `main`이 아니라 새 worktree와 브랜치 `feat/ask-finished-run`에서 한다. 이 계획과 문구 표를 첫 커밋에 넣는다

## Global Constraints

- 프레임워크, 새 빌드 도구, 새 패키지를 들이지 않는다
- **질문하는 AI는 읽기만 한다.** 모든 호출은 `writes: false`, `fullAccess: false`다. 저장소와 작업 폴더에 파일을 만들지 않는다. 허브가 주는 파일은 `runDir` 아래에만 쓴다
- **질문은 실행의 `status`, `finishedAt`, `current`, `steps`, `artifacts`, `decisions`를 바꾸지 않는다.** 예외는 사람이 누른 `해제`의 기록 하나다
- 실행 파일에는 없어도 되는 항목(optional)만 더한다. 1.24.0이 만든 파일을 그대로 열고 물을 수 있어야 한다
- 끝난 실행만 받는다. 기준은 `finishedAt !== undefined`다. 실패나 재시작으로 멈춘 실행은 거절한다
- 답은 나를 기다리는 것이 아니다. 카드의 `waits`에 넣지 않고 노란색(`--wait`)을 쓰지 않는다. 데스크톱, Webhook, 텔레그램으로 보내지 않는다
- 화면의 글은 문구 표에서 오고 `t()`로 그릴 때 읽는다. 표에 없는 글이 필요하면 표에 먼저 더한다. AI에게 주는 지시문과 허브가 만드는 이유는 한국어 그대로다
- AI의 답은 `readingHtml()`로만 그리고, 질문·이유·모델 이름은 `esc()`를 거친다
- 바뀌는 값은 `state.js`의 `state`에 둔다. 모듈은 불러올 때 `document`·`window`·`localStorage`를 건드리지 않는다. 색은 `css/tokens.css`의 변수만 쓴다. 720px 이하에서 누르는 것은 높이 44px 이상이다
- 주석은 영어로, 코드만 보고 알 수 없는 것만 쓴다
- 허브를 띄우는 확인은 `HOME`과 `USERPROFILE`을 임시 폴더로 격리하고 7900 포트를 쓰지 않는다. 상시 허브는 건드리지 않는다. 프로세스는 자기 PID만 종료한다
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`, `npx tsc --noEmit`
- 커밋은 그 작업의 Files에 적은 파일만 이름으로 `git add`한다. 병합, push, npm 배포는 사용자에게 따로 묻는다

## Review Focus

- 동시 구현을 하고 1.24.0에서 이미 정리한 실행에 물음: 마지막 합치기까지 든 코드 변경을 찾아서 준다. 작업 브랜치 하나의 변경만 주지 않는다 (Task 1)
- 문서와 코드 변경이 아주 큰 실행: 지시문이 정한 길이를 넘지 않고, 무엇을 줄였는지와 전체가 든 파일을 AI가 안다 (Task 1)
- 답하는 동안 허브가 꺼지거나 죽음: 질문이 "답하는 중"으로 남지 않고, 남은 프로세스를 끝내며, `다시 물어보기`가 된다 (Task 2)
- 멈추기를 누른 순간 답이 도착함: 온 답을 버리지 않는다 (Task 2)
- 대화를 확정하지 않고 취소한 실행에 쓰다 만 대화 글이 있음: 그 글이 질문 칸에 나타나지 않는다. 질문을 쓰는 중에 답이나 갱신이 와도 글, 커서, 고른 모델이 남는다 (Task 5)

## 설계에서 더 정한 것

번호는 3번 배포에서 이어진다.

| 번호 | 정한 것 | 이유 |
|---|---|---|
| D35 | 질문의 AI 호출을 `attempts`에 넣지 않고 `questions`의 항목마다 핸들과 종료 상태를 둔다 | `attempts`에 넣으면 `holdsRepo`가 저장소를 잡아 새 실행을 막고, 단계의 호출 수와 보고도 바뀐다 |
| D36 | 기록은 지시문에 줄여 넣고, 코드 변경 전체는 `runDir/<실행 id>/question/changes.diff`에 써서 Claude와 Gemini가 읽게 한다. 파일은 답이 끝나면 지운다 | 실제 실행 하나가 문서 13만 자, 대화 6만 자, 코드 변경 21만 자였다. 다 넣으면 AI의 한도를 넘는다. Codex는 파일을 읽지 못해 지시문에 든 앞부분만 본다 |
| D37 | 작업 폴더를 정리할 때 그 실행의 마지막 커밋을 `lastCommit`으로 저장한다. 이 값이 없는 옛 실행은 실행 브랜치의 커밋들(작업별 `mergeCommit`, `lane`이 없는 호출의 커밋) 가운데 나머지를 모두 조상으로 둔 것을 찾는다 | 정리하면 브랜치가 없어진다. 실제로 정리한 실행에서 커밋은 저장소에 남아 있었지만, `lastCheckpoint()`는 작업 브랜치의 커밋을 가리켜 실행의 끝이 아니었다 |
| D38 | 커밋을 지키는 브랜치나 태그는 만들지 않는다. git이 커밋을 지웠으면 "코드 변경은 되살리지 못함"이라고 적는다 | 정리는 브랜치를 지우겠다는 사용자의 선택이다. 병합한 실행의 커밋은 지워지지 않는다 |
| D39 | `다시 물어보기`는 같은 글로 새 질문을 만든다. 실패한 질문은 대화에 남는다 | 종료를 확인하지 못한 호출의 기록을 잃지 않는다. 답이 없는 질문은 다음 지시문에 넣지 않는다 |
| D40 | 질문 칸은 허브가 `flow_questions`를 알릴 때만 나온다 | 새 버전을 설치하고 재시작하지 않은 1.24.0 허브에는 이 주소가 없다. 표시가 없으면 화면은 1.24.0과 같다 |
| D41 | 한도에 걸린 모델도 고를 수 있고 그 이유를 바로 아래에 보인다. 막는 것은 허브다 | 화면의 사용량은 늦게 바뀔 수 있다. 허브가 부르기 직전에 읽은 값으로 정한다 |
| D42 | 답하지 못한 것도 알림에 넣는다. 사용자가 멈춘 것은 넣지 않는다 | 다른 곳을 보며 기다리는 사람은 실패한 것을 알 길이 없다 |
| D43 | 질문 하나의 시간 제한은 20분이다 | 대화 단계와 같다 |

### 이번에 하지 않는 것

- 도는 실행이나 멈춘 실행에 묻기, 물어보다가 코드를 고치기, 질문에 이미지 붙이기
- 한도에 걸린 질문을 자동으로 잇거나 다른 모델로 넘기기
- 목록의 줄에 답하는 중이라는 표시. 그 실행의 대화에만 보인다
- 볼트 `2026-12-26-작업-루틴-저장-거절과-수정-담당.md`의 두 문제

## 파일 구조

`js/…`, `css/…`, `index.html`은 모두 `src/dashboard/` 아래다.

| 파일 | 책임 |
|---|---|
| `src/flow/question-brief.ts`(새 파일) | 코드 변경 찾기, 기록을 줄여 지시문으로 만들기 |
| `src/flow/run-questions.ts`(새 파일) | 질문 하나의 시작, 끝, 멈추기, 재시작 뒤 확인 |
| `src/flow/engine.ts` | 위 클래스를 만들고 잇기. 정리, 해제, 복구, 종료에 질문을 넣기 |
| `src/flow/types.ts`, `run-store.ts`, `card.ts`, `steps.ts` | `RunQuestion`, 파일 검사, 카드의 `asked`, 함께 쓰는 함수 내보내기 |
| `src/hub/flows.ts`, `server.ts`, `src/shared/constants.ts` | 주소 둘, `flow_questions` |
| `js/run-ask.js`(새 파일) | 질문 칸: 글, 모델, 보내기, 멈추기, 다시 물어보기 |
| `js/run-timeline.js`, `run-view.js`, `reader.js` | 대화와 읽기 창의 질문과 답 |
| `js/runs.js`, `notifications.js` | 답이 왔다는 알림과 안 읽은 수 |
| `js/flow-rules.js`, `reader-runs.js` | 답하는 동안 정리 막기, 해제 |

## 작업 순서

1 → 2 → 3 → 4 → 5 → 6. Task 4와 5는 `strings.js`와 `state.js`를 함께 고치므로 차례로 한다.

---

### Task 1: 질문에 줄 기록과 코드 변경

의존: 없음

**Files:**
- Create: `src/flow/question-brief.ts`, `test/flow-question-brief.test.ts`
- Modify: `src/flow/types.ts`, `src/flow/steps.ts`(`BRIEF_HEAD`, `clipReport`, `implementationSummary` 내보내기), `src/flow/engine.ts`(`cleanup`)
- Test: `test/flow-engine.test.ts`, `test/helpers/flow-engine-fixture.ts`

**Interfaces:**
- Produces:

```ts
// types.ts
export type QuestionRead = {
  // ai: this AI cannot read files. gone: the repository is off the list, moved or missing.
  code: 'worktree' | 'repo' | 'ai' | 'gone';
  // none: the run changed nothing. lost: its commits could not be found.
  changes: 'whole' | 'cut' | 'none' | 'lost';
  docsMissing?: number;
};
export type RunQuestion = {
  id: string; text: string; at: number;
  ai: Ai; model: string; effort: string;
  status: 'running' | 'done' | 'failed' | 'stopped';
  read: QuestionRead;
  answer?: string; error?: string; endedAt?: number;
  handles: AgentHandle[];
  termination: Attempt['termination'];
};
// FlowRun: questions?: RunQuestion[]; lastCommit?: string

// steps.ts
export function clipReport(text: string, max = REPORT_MAX): string;
// BRIEF_HEAD.question

// question-brief.ts
export type RunChanges = { kind: 'none' } | { kind: 'lost' } | { kind: 'found'; diff: string; stat: string; whole: boolean };
export async function readChanges(wt: WorktreeOps, run: FlowRun, at: { worktree?: string; repo?: string }): Promise<RunChanges>;
export function questionBrief(run: FlowRun, about: {
  text: string; read: QuestionRead; changes: RunChanges; changesFile?: string; readDoc: (record: ArtifactRecord) => string | null;
}): string;
```

- 규칙, 코드 변경:
  - `baseCommit`이 없으면 `none`이다. `worktree`를 주면 `diffSince(worktree, base)`로 커밋하지 않은 변경까지 읽는다. 아니면 `repo`에서 `diffRange(repo, base, 마지막 커밋)`이다. 둘 다 없으면 `lost`다
  - 마지막 커밋은 `lastCommit`, 없으면 D37의 방법으로 찾는다. 후보가 하나도 없으면 `none`, 모두를 조상으로 둔 후보가 없거나 git이 실패하면 `lost`다
  - 2,000,000자까지 읽고, 그 길이를 채웠으면 `whole: false`다. `stat`은 `diffSummary`의 것이다. 변경이 비었으면 `none`이다
- 규칙, 정리: `cleanup`은 폴더를 지우기 전에 `headOf(worktree)`를 읽어 `lastCommit`에 저장한다. 읽지 못하면 저장하지 않고 정리를 계속한다
- 규칙, 지시문: 아래 순서다. 내용이 없는 절은 뺀다. 줄인 곳에는 줄였다고 적는다

| 절 | 내용 | 최대 글자 |
|---|---|---|
| (첫 문단) | `BRIEF_HEAD.question` | |
| `# 읽을 수 있는 것` | `read.code`의 문장, 코드 변경 전체가 든 파일의 경로, 읽지 못한 문서 수 | |
| `# 실행` | 루틴 이름, 저장소, 결과, 시작과 끝, 기준 커밋. 단계마다 이름, 상태, 일한 모델 | |
| `# 요청` | `instruction` | 10,000 |
| `# 문서` | 모든 산출물의 이름, 버전, 활성 여부, 파일 경로. 이어서 활성 문서의 본문(보고 제외). 뒤 단계의 문서부터 넣고, 넘치는 문서는 목록에만 남긴다. 구현을 시작했지만 결과 문서가 없는 단계는 `implementationSummary`를 넣는다 | 하나에 12,000, 합쳐서 40,000 |
| `# 대화` | `chat`. 최근 것부터 들어가는 만큼 | 하나에 4,000, 합쳐서 15,000 |
| `# 결정과 오류` | 사람과 지휘자의 결정과 이유, 실패한 호출의 오류. 시각순, 최근 것부터 들어가는 만큼 | 하나에 500, 합쳐서 10,000 |
| `# 보고` | 마지막 보고 | 10,000 |
| `# 코드 변경` | `stat`(5,000자)과 diff의 앞부분 | 20,000 |
| `# 앞선 질문과 답` | `status: 'done'`인 것만. 최근 것부터 | 답 하나에 8,000, 합쳐서 20,000 |
| `# 질문` | `text`. 줄이지 않는다 | |

- 정해진 문장:

```
BRIEF_HEAD.question = '끝난 실행에 대한 질문이다. 아래 기록과 읽을 수 있는 파일을 보고 답한다. 파일을 만들거나 고치지 않는다. 확인한 것과 짐작한 것을 구분하고, 알 수 없는 것은 알 수 없다고 적는다.'
worktree: 지금 폴더는 이 실행의 작업 폴더다. 실행이 끝난 때의 코드가 있다.
repo: 지금 폴더는 저장소의 지금 코드다. 실행이 끝난 뒤에 바뀌었을 수 있다.
ai: 파일을 읽을 수 없다. 아래 기록만 보고 답한다.
gone: 저장소를 읽을 수 없다. 아래 기록만 보고 답한다.
changesFile: 코드 변경 전체는 <경로>에 있다. 크면 나눠 읽거나 검색한다.
lost: 이 실행의 코드 변경을 되살리지 못했다.
```

- [ ] **Step 1: 실패하는 테스트 작성.** 저장소가 필요한 것은 `flow-worktree.test.ts`처럼 임시 git 저장소를 만든다

```ts
test('a parallel run that was cleaned up before the last commit was kept shows all of its changes', async (t) => {
  const { repo, run } = await cleanedParallelRun(t); // T1 and T2 merged in this order; T2's own commit came last
  delete run.lastCommit;
  const changes = await readChanges(realOps, run, { repo });
  assert.ok(changes.kind === 'found' && changes.whole);
  assert.match(changes.diff, /t1\.txt/);
  assert.match(changes.diff, /t2\.txt/);
  assert.equal((await readChanges(realOps, { ...run, lastCommit: 'f'.repeat(40) }, { repo })).kind, 'lost');
});

test('the record stays within its size and says what was left out', () => {
  const long = 'x'.repeat(300_000);
  const run = finishedRun({ instruction: long, chat: Array.from({ length: 50 }, (_, i) => said(i, long)) });
  const brief = questionBrief(run, {
    text: '왜 이렇게 했나요?', read: { code: 'worktree', changes: 'whole' }, changesFile: 'C:/x/changes.diff',
    changes: { kind: 'found', diff: long, stat: ' 1 file changed', whole: true }, readDoc: () => long,
  });
  assert.ok(brief.length < 140_000, String(brief.length));
  assert.ok(brief.startsWith(BRIEF_HEAD.question));
  assert.ok(brief.endsWith('# 질문\n왜 이렇게 했나요?'));
  assert.match(brief, /C:\/x\/changes\.diff/);
  assert.match(brief, /생략/);
});
```

  - `'uncommitted work of a cancelled run is part of its changes'`: 작업 폴더에 커밋하지 않은 파일과 추적되지 않은 파일이 있으면 둘 다 나온다
  - `'a run without a base commit or without commits changed nothing'`: `none`
  - `'an answered question is in the next brief, a failed one is not'`
  - `'a run cancelled while it was implementing brings the reports of its workers'`
  - `'a document that cannot be read keeps its line in the list'`: `readDoc`이 `null`이면 목록에는 있고 본문은 없다
  - `flow-engine`: `'cleaning up keeps the last commit, and goes on when it cannot be read'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `question-brief.ts`가 없어 FAIL
- [ ] **Step 3: 구현.** 도우미의 `Role`과 `SIDE_ROLES`에 `question`을 더한다(`BRIEF_HEAD.question`으로 시작하는 지시문)
- [ ] **Step 4: 실행해 통과 확인.** `test/flow-question-brief.test.ts`, `test/flow-engine.test.ts`, `test/flow-steps.test.ts` PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): gather what a finished run left behind for a question"`

### Task 2: 질문을 보내고 멈추고 되살리기

의존: Task 1

**Files:**
- Create: `src/flow/run-questions.ts`, `test/flow-run-questions.test.ts`
- Modify: `src/flow/engine.ts`(`cleanup`, `recoverRuns`, `stop`, `releaseFinished`, `abandonCalls`, `runPaths`), `src/flow/run-store.ts`(`hasRunShape`)
- Test: `test/flow-run-store.test.ts`

**Interfaces:**
- Consumes: `readChanges`, `questionBrief`, `RunQuestion`
- Produces:

```ts
// engine.ts
export type QuestionInput = { text: string; ai: Ai; model: string; effort: string };
askRun(runId: string, input: QuestionInput): Promise<string>;      // resolves to the question's id once it is saved and the AI was called
stopQuestion(runId: string, questionId: string): void;

// run-questions.ts
export const isAsking = (run: FlowRun) => boolean;                 // a question is 'running'
export const isOpenQuestion = (q: RunQuestion) => boolean;         // not 'running', but its call is 'running' or 'unconfirmed'
export class RunQuestions { ask(...); stop(...); stopAll(): Promise<unknown>[]; recover(run: FlowRun): Promise<void> }
```

- 규칙, 보내기:
  - `acquire(runId)`를 잡은 채 아래를 차례로 하고, 저장하고 AI를 부른 뒤 놓는다. 정리와 겹치면 지금의 "같은 실행의 다른 요청을 처리하는 중"으로 거절된다
  - 거절하고 아무것도 저장하지 않는 것: 끝나지 않은 실행(`conflict`, "끝난 실행에만 물을 수 있음"), 답하는 중인 질문이 있음(`conflict`, "앞의 질문에 답하는 중"), 빈 글(`bad_request`), 쓸 수 없는 모델(`bad_request`, `assigneeProblems('질문', …)`의 이유. `starting`은 `true`), 한도(`conflict`, `checkLimit(…, 'review', …)`의 이유)
  - 읽을 곳: Codex면 `ai`다. 저장소가 허용 목록에 없거나 경로가 바뀌었거나 없으면 `gone`이고 git도 부르지 않는다(`changes: 'lost'`). 작업 폴더가 디스크에 있으면 `worktree`, 아니면 `repo`다. Codex도 저장소를 쓸 수 있으면 코드 변경은 허브가 읽어 지시문에 넣는다
  - 작업하는 폴더(`cwd`)는 `worktree`와 `repo`면 그 폴더, 나머지는 `runDir/<실행 id>/question`이다. `readDirs`는 이 폴더와, 읽을 수 있으면 문서 폴더다
  - `changes`는 AI가 볼 수 있는 만큼으로 적는다. Codex는 diff가 20,000자를 넘으면 `cut`, 다른 AI는 `whole: false`일 때만 `cut`이다
- 규칙, 끝:
  - 답이 비어 있지 않으면 `done`. 실패하면 `failed`와 이유(빈 답은 `refusedError(denied, 'AI 답이 비어 있음')`, 나머지는 `error ?? CALL_FAILURE[status]`). 멈추기를 눌렀고 답이 없으면 `stopped`. 멈추기를 눌렀어도 온전한 답이 왔으면 `done`이다
  - `endedAt`과 `termination`을 같은 쓰기에서 적는다. `question` 폴더의 `changes.diff`는 끝나면 지운다. 지우지 못해도 결과는 바뀌지 않는다
  - 호출은 엔진의 `calls`에 넣는다. 그래서 답하는 동안 작업 루틴을 끌 수 없다
- 규칙, 허브 종료와 재시작: `stop()`은 질문의 호출도 끊고 기다린다. 이때와 `recover()`에서 `running`인 질문은 `failed`, "허브 재시작으로 끊김"이 된다. `recover()`는 열린 호출마다 `confirmAttempt`와 같은 방법으로 끝내고 확인한다
- 규칙, 정리와 해제: 답하는 중이면 정리를 거절한다("질문에 답하는 중에는 정리할 수 없음"). 열린 질문이 있어도 거절한다(지금의 종료 미확인 이유). `release`는 열린 질문도 `abandoned`로 바꾼다. 질문만 해제했으면 단계의 `retryBlockedReason`은 적지 않는다. `holdsRepo`는 고치지 않는다
- 규칙, 파일 검사: `questions`가 있으면 배열이고 항목마다 `id`·`text`·`status`가 문자열, `handles`가 배열이어야 한다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
/** finished(t): a design-then-implement run of the fixture that is done, with its worktree. HANDLE: a process handle */
const ASK = { text: '왜 이렇게 했나요?', ai: 'claude', model: 'claude-m', effort: 'low' } as const;

test('a question is answered by a call that only reads, and the result of the run stays', async (t) => {
  const { fx, id } = await finished(t);
  const { questions: _, rev: _r, updatedAt: _u, ...before } = fx.get(id);
  const asked = await fx.engine.askRun(id, ASK);
  const run = await fx.until(id, (r) => r.questions?.at(-1)?.status === 'done');
  const call = fx.agent.calls.at(-1)!;
  assert.deepEqual([call.writes, call.fullAccess, call.cwd, call.threadRef], [false, false, run.worktree, undefined]);
  assert.deepEqual(run.questions!.map((q) => [q.id, q.read.code, q.termination]), [[asked, 'worktree', 'confirmed']]);
  assert.match(run.questions![0].answer!, /^question answer/);
  const { questions: _q, rev: _r2, updatedAt: _u2, ...after } = run;
  assert.deepEqual(after, before);
});

test('another run can use the repository while a question is being answered', async (t) => {
  const { fx, id } = await finished(t);
  fx.agent.script = (req, role) => (role === 'question' ? FakeAgent.untilAborted(req) : undefined);
  await fx.engine.askRun(id, ASK);
  await rejectsWith(fx.engine.askRun(id, ASK), 'conflict', /앞의 질문에 답하는 중/);
  await rejectsWith(fx.engine.cleanup(id), 'conflict', /질문에 답하는 중/);
  assert.equal(fx.engine.hasLiveWork(), true);
  assert.equal((await fx.start()).status, 'running');
});

test('a restart ends the question and what is left of its call', async (t) => {
  const { fx, id } = await finished(t);
  await fx.engine.stop();
  fx.store.update(id, (r) => { r.questions = [{ ...ASK, id: 'q1', at: 1, status: 'running', read: { code: 'repo', changes: 'none' }, termination: 'running', handles: [HANDLE] }]; });
  let alive = true;
  const fx2 = fx.restart({ confirmEnded: async () => (alive ? 'running' : 'ended'), endHandle: async () => { alive = false; } });
  await fx2.engine.recover();
  const [q] = fx2.get(id).questions!;
  assert.deepEqual([q.status, q.error, q.termination], ['failed', '허브 재시작으로 끊김', 'confirmed']);
  await fx2.engine.askRun(id, ASK);
});
```

  - `'a run that only stopped is not asked'`: 실패로 멈춘 실행과 도는 실행은 `conflict`, 취소한 실행과 사람이 중단한 실행은 받는다
  - `'a model over its limit is not called'`: 이유에 `Codex 5시간 90% 사용`이 있고, `questions`가 생기지 않고, 다른 모델은 받는다. 주간 100%도 같다
  - `'a cleaned up run is answered from the repository, one that is off the list from its record'`: `read.code`가 `repo`와 `gone`이고 `gone`일 때 `cwd`가 저장소 밖이다
  - `'Codex is told that it cannot read files'`: `read.code`가 `ai`이고 `cwd`가 저장소 밖이며 지시문에 `changes.diff`의 경로가 없다
  - `'the next question knows the answer before it'`
  - `'stopping ends the call, and an answer that made it is kept'`: 두 경우의 `status`가 `stopped`와 `done`
  - `'a call whose end is not known holds back the cleanup until it is released'`: 해제 뒤 `abandoned`이고 정리가 되며 단계의 `retryBlockedReason`이 없다
  - `'the file with the changes is gone after the answer'`
  - `'an empty answer is a failure that names the refused tool'`
  - `flow-run-store`: `'a run with damaged questions is reported and not loaded'`, `'a run from before questions loads as it is'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `askRun`이 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `test/flow-engine.test.ts`, `test/flow-live-work.test.ts` PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): answer questions about a finished run"`

### Task 3: 허브의 주소와 카드

의존: Task 2

**Files:**
- Modify: `src/hub/flows.ts`, `src/hub/server.ts`(`hub_info`), `src/shared/constants.ts`, `src/flow/card.ts`
- Test: `test/hub-flow.test.ts`, `test/flow-card.test.ts`, `test/hub-flow-notices.test.ts`, `test/hub-flow-gate.test.ts`

**Interfaces:**
- Consumes: `askRun`, `stopQuestion`
- Produces:

```ts
// constants.ts:  export const FLOW_QUESTIONS_FEATURE = 'flow_questions';   sent together with FLOW_CARDS_FEATURE
// card.ts, FlowCard:  asked?: { id: string; status: RunQuestion['status'] }   the last question
// POST /api/flows/runs/<id>/question       { text, ai, model, effort }  -> 202 { id }
// POST /api/flows/runs/<id>/question/stop  { questionId }               -> 200 { ok: true }
```

- 규칙: 이미 끝난 질문을 멈추면 `conflict`("이미 끝난 질문"), 없는 id면 `not_found`다. 모르는 필드는 지금처럼 400이다. 원격 접속, 작업 루틴을 끈 허브, 복구 중의 거절은 지금 `/api/flows/`의 규칙 그대로다. `waits`, `fillOf`, `FlowNotices`는 고치지 않는다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('an answer changes the card but does not make it wait', () => {
  const run = finishedRun({ questions: [question({ status: 'running' }), question({ id: 'q2', status: 'done', answer: 'x' })] });
  const card = flowCard(run);
  assert.deepEqual(card.asked, { id: 'q2', status: 'done' });
  assert.deepEqual(card.waits, []);
  assert.equal(flowCard(finishedRun()).asked, undefined);
});
```

  - `hub-flow`: `'a question goes to the engine and its answer comes with the run'`(202, 이어서 온 `flow_run`에 `questions`와 `card.asked`), `'a question with an unknown field or without a model is refused'`, `'a question is stopped by its id'`
  - `hub-flow-notices`: `'an answer to a question goes to no desktop, webhook or Telegram'`. 완료 알림도 다시 나가지 않는다
  - `hub-flow-gate`: `flow_questions`는 `flow_cards`와 같은 연결에만 간다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `asked`가 없고 주소가 404라 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** 위 네 파일 PASS, `npx tsc --noEmit` 오류 없음
- [ ] **Step 5: 커밋.** `git commit -m "feat(hub): take questions about a finished run"`

### Task 4: 대화, 읽기 창, 알림, 실행 상세

의존: Task 3

**Files:**
- Modify: `js/run-timeline.js`, `js/run-view.js`, `js/reader.js`, `js/runs.js`, `js/notifications.js`, `js/flow-rules.js`, `js/strings.js`, `css/run.css`
- Test: `test/dashboard-run-timeline.test.ts`, `test/dashboard-run-view.test.ts`, `test/dashboard-reader.test.ts`, `test/dashboard-routines-list.test.ts`, `test/dashboard-past-runs.test.ts`, `test/flow-rules.test.ts`, `test/dashboard-text.test.ts`, `test/helpers/routines.ts`

**Interfaces:**
- Consumes: `run.questions`, `card.asked`
- Produces:

```js
// timeline(run) also gives, after what the run did:
//   { key: 'ask:<id>', at, type: 'asked', text }
//   { key: 'reply:<id>', at: endedAt, type: 'reply', id, role, status, read, text?, error?, live }   live: the last one. Not while it is 'running'
// reader page: { kind: 'reply', runId, id }
// flow-rules.js
export function leftQuestions(run);   // [{ no, q }] as isOpenQuestion in src/flow/run-questions.ts; no counts from 1
```

```ts
// helpers/routines.ts
/** The same run, done a minute after it was last changed, with these questions */
export function endedRun(over?: Partial<FlowRun>): FlowRun;
export function questionOf(id: string, over?: Partial<RunQuestion>): RunQuestion; // answered by claude opus high
```

- 규칙:
  - 질문은 내가 쓴 글과 같은 모양이다. 답은 `ask.answer`와 모델, `크게 보기`, 그 아래 `muted` 한 줄(`ask.read.<code>`, 이어서 `changes`가 `lost`나 `cut`이면 `ask.changes.*`, `docsMissing`이 있으면 `ask.docs`), 마크다운 순이다. 마지막 답은 전부 펴고 앞의 답은 접는다
  - 실패는 `ask.failed`(`bad-text` 색), 멈춘 것은 `ask.stopped` 한 줄이다
  - 알림: 같은 `asked.id`가 `running`에서 `done`이나 `failed`로 바뀌었을 때 한 번 만든다(`takeRun`과 `takeRuns` 모두). 제목은 `note.answered`(`info`)나 `note.askFailed`(`error`)이고, 그 실행의 대화를 보고 있으면 만들지 않는다. `isOver`는 주지 않는다. 그래서 대화를 열면 사라진다
  - 안 읽은 수: 보고 있지 않은 실행의 답마다 `state.unread['run:<id>']`에 1을 더하고, 끝난 실행의 줄에 세션과 같은 `.row-unread`로 보인다. `markRunRead`와 `dropRunNotes`가 지운다. 닫은 카드는 알림에만 나오고 다시 만들지 않는다
  - `runActions`: 답하는 중이면 정리를 `block.asking`으로 막는다. 열린 질문은 `release`의 대상과 이유(`block.question`)에 넣는다. 질문만 열려 있으면 `nodeId`는 `run.current`, 없으면 경로의 마지막 단계다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('an answer tells what was read and which model gave it', async () => {
  const run = endedRun({ questions: [
    questionOf('q1', { answer: '첫 답' }),
    questionOf('q2', { answer: '**둘째** <img src=x onerror=alert(1)>', read: { code: 'repo', changes: 'lost' } }),
  ] });
  const page = await openRoutines({ language: 'ko', runs: [run] });
  await page.click('[data-id="run:r1"]');
  const last = page.$('#runEntries').lastElementChild;
  assert.match(last.textContent, /질문의 답.*Opus high.*저장소의 지금 코드를 읽음 · 코드 변경은 되살리지 못함/s);
  assert.equal(last.querySelector('img'), null);
  assert.equal(last.querySelector('strong').textContent, '둘째');
  assert.equal(last.querySelector('.clip'), null);
});

test('an answer that comes while another run is looked at is counted and told once, without yellow', async () => {
  const run = endedRun({ questions: [questionOf('q1', { status: 'running', answer: undefined, endedAt: undefined })] });
  const page = await openRoutines({ language: 'ko', runs: [run, sddRun({ id: 'r2' })] });
  await page.click('[data-id="run:r2"]');
  const done = { ...run, rev: run.rev + 1, questions: [questionOf('q1')] };
  await page.push(done);
  await page.push({ ...done, rev: done.rev + 1 });
  assert.equal(page.state.notifications.filter(({ runId }: any) => runId === 'r1').length, 1);
  assert.equal(page.text('[data-id="run:r1"] .row-unread'), '1');
  assert.equal(page.$('[data-id="run:r1"]').classList.contains('wait'), false);
  await page.click('[data-id="run:r1"]');
  assert.equal(page.$('[data-id="run:r1"] .row-unread').hidden, true);
  assert.equal(page.state.notifications.some(({ runId }: any) => runId === 'r1'), false);
});
```

  - `'a question stands after the report, and one that is being answered has no reply yet'`(`timeline`)
  - `'an answer opens in the reader, as written too'`(`원문` 단추도 된다)
  - `'the answer to a run whose card is closed is only a notification'`: 줄이 생기지 않고, 알림을 누르면 그 대화가 열린다
  - `'a question stopped by the person makes no notification, a failed one does'`
  - `'the folder cannot be cleaned up while a question is answered, and a call that is left can be released'`
  - `dashboard-text`의 이어 붙여 읽는 묶음에 `ask.read.`, `ask.changes.`를 더한다
- [ ] **Step 2: 실행해 실패 확인.** Expected: 대화에 질문과 답이 없어 FAIL
- [ ] **Step 3: 구현.** 문구 표의 글을 모두 `strings.js`에 넣는다. Task 5에서만 쓰는 글은 Task 5에서 넣는다
- [ ] **Step 4: 실행해 통과 확인.** 위 파일 PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(dashboard): show questions and answers in the talk of a run"`

### Task 5: 질문 칸

의존: Task 4

**Files:**
- Create: `js/run-ask.js`, `test/dashboard-run-ask.test.ts`
- Modify: `index.html`, `js/run-dock.js`, `js/run-answers.js`, `js/run-limits.js`(`whyNoModels` 내보내기), `js/main.js`, `js/state.js`, `js/strings.js`, `css/run.css`, `test/helpers/routines.ts`(`flow_questions`를 함께 알린다. `openRoutines({ canAsk: false })`면 알리지 않는다)

**Interfaces:**
- Consumes: `modelRows`, `modelChoices`, `limitView`, `needMeta`, `answer`의 잠금 방식, `isResting`
- Produces:

```js
// run-answers.js
export const askRun = (runId, text, role);              // POST question; isSlow, over once run.questions has one more
export const stopQuestion = (runId, questionId);        // over once that question is not 'running'
// run-ask.js
export function initAsk(); export function drawAsk(run); export function pressAsk(act);   // act: 'ask' | 'stopAsk' | 'askAgain'
// state.js:  canAsk: false            the hub takes questions
//            askRole: undefined       the model picked last, from localStorage 'claude-alarm-ask-model'
//            drafts['ask:<run id>']   apart from the talk of the run, 'run:<run id>'
```

- `index.html`: `#sayBox` 다음에 `#askBox`(`.dock-body.answerbox`). 안에 `#askInput`, `#askModel`, `#askNote`, `#askAgain`, `#askSend`를 둔다. 배치는 목업 ㊶이다
- 규칙:
  - `state.canAsk`이고 고른 실행이 끝났을 때만 나온다. 위의 끝난 실행 줄은 그대로다
  - 보내기는 `Enter`, 줄 바꿈은 `Shift+Enter`다. 한글 조합 중, 누르고 있어 반복되는 `Enter`, 단추가 쉬는 동안은 보내지 않는다(`#sayInput`과 같은 규칙). 허브가 받은 뒤에 보낸 글만 지우고, 거절되면 이유를 `#runError`에 보이고 글을 남긴다
  - 모델 목록은 읽기 호출의 것이다(`writes: false`). 처음 값은 차례로 `askRole`, 이 실행에서 가장 먼저 시작한 AI 호출의 모델, 목록의 맨 앞이다. 목록에 없는 것은 건너뛴다. 고르면 바로 저장한다. 고르는 칸에 초점이 있는 동안은 목록을 다시 만들지 않는다
  - `#askNote`는 하나만 보인다. 순서: 모델 목록을 읽지 못한 이유(`limit.modelsFailed`)나 `ask.noModel`, 한도에 걸린 이유(`ask.over`), Codex(`ask.noteCodex`), `ask.note`. 고를 모델이 없을 때만 보내기를 잠근다
  - 답하는 동안: `#runQuiet`에 `ask.answering`과 지난 시간을 보이고, 보내기 단추가 `멈추기`로 바뀐다. 다음 글은 쓸 수 있다. 바뀐 직후 0.4초는 듣지 않는다(`drawDock`의 `shown`에 마지막 질문의 id와 상태를 더한다)
  - 마지막 질문이 `failed`나 `stopped`면 `다시 물어보기`가 나온다. 그 질문의 글을 지금 고른 모델로 보낸다. 쓰던 글은 그대로 둔다
  - 연결이 끊기면 보내기, 멈추기, 다시 물어보기를 잠근다. `Esc`는 아무것도 하지 않는다

- [ ] **Step 1: 실패하는 테스트 작성.** `flowMeta()`(`helpers/editor.ts`)로 모델 목록을 답하게 한다. `openEnded(options)`는 이 파일의 도우미로, `endedRun()` 하나를 열어 고른다. 그 실행에서 가장 먼저 일한 모델은 Claude `opus` `high`이고 목록에도 있다

```ts
test('a question goes with Enter to the model that worked first, and the text stays until the hub took it', async () => {
  const page = await openEnded({ language: 'en' });
  assert.equal(page.$('#askModel').value, JSON.stringify({ ai: 'claude', model: 'opus', effort: 'high' }));
  wait();
  page.type('#askInput', 'Why two files?');
  await page.key('Enter', { isComposing: true });
  await page.key('Enter', { shiftKey: true });
  assert.equal(posts(page).length, 0);
  page.reply('/api/flows/runs/r1/question', () => ({ status: 409, body: { error: 'Codex 5시간 90% 사용' } }));
  await page.key('Enter');
  assert.deepEqual(posts(page).at(-1), ['/api/flows/runs/r1/question', { text: 'Why two files?', ai: 'claude', model: 'opus', effort: 'high' }]);
  assert.deepEqual([page.$('#askInput').value, page.text('#runError')], ['Why two files?', 'Codex 5시간 90% 사용']);
  page.reply('/api/flows/runs/r1/question', () => ({ status: 202, body: { id: 'q1' } }));
  wait();
  await page.key('Enter');
  assert.equal(page.$('#askInput').value, '');
});

test('what was left unsent in the talk of the run is not a question', async () => {
  const run = talkingRun('What for?');
  const page = await openRoutines({ language: 'en', runs: [run] });
  await page.click('[data-id="run:r1"]');
  page.type('#sayInput', 'half a thought');
  await page.push(cancelled(run));
  assert.deepEqual([page.$('#sayBox').hidden, page.$('#askBox').hidden, page.$('#askInput').value], [true, false, '']);
});
```

  - `'the field, the caret and the picked model stay while updates and the answer come'`
  - `'while it is answered the button stops it, and a press right after the change does nothing'`
  - `'a failed question is asked again with its own words and the picked model'`: 쓰던 글이 남는다
  - `'the model picked last is offered for the next run, and a gone one is passed over'`
  - `'a model over its limit says why and can still be tried'`, `'Codex is said to see only the record'`
  - `'without a model list the question cannot be sent and the reason shows'`
  - `'a hub from 1.24 shows no question box'`: `flow_questions`가 없으면 `#askBox`가 숨는다
  - `'a run that failed and waits has no question box'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#askBox`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `test/dashboard-run-ask.test.ts`, `test/dashboard-run-dock.test.ts`, `test/dashboard-text.test.ts` PASS
- [ ] **Step 5: 브라우저로 확인.** 1440·1024·390px에서 목업 ㊶과 나란히 본다. 답하는 자리가 화면의 절반을 넘지 않고, 390px에서 모델과 단추가 44px 높이로 겹치지 않는다
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): ask about a finished run"`

### Task 6: 문서와 전체 확인

의존: Task 1~5

**Files:**
- Modify: `README.md`, `DESIGN.md`

- [ ] **Step 1: 문서**
  - README의 Routines 절에 "Ask about a finished run"을 더한다: 어디서 묻는지, 읽기만 한다는 것, 무엇을 읽는지(작업 폴더, 저장소의 지금 코드, 기록만), Codex의 제한, 한도, 닫은 카드. Notices 문단에 답은 대시보드에만 나온다고 적는다. 재시작 안내(70줄)에 1.24 허브에서는 질문 칸이 나오지 않는다고 적는다
  - `DESIGN.md`: "실행의 답하는 자리"와 "실행의 대화" 행에 질문 칸과 답을, "알림이 사라지는 때"에 질문의 답을 더한다
- [ ] **Step 2: 자동 확인.** `npm test`, `npx tsc --noEmit`, `npm run build`, `npm pack --dry-run`에 `run-ask.js`가 있다. taste-skill의 `lint.mjs --app src/dashboard`와 `inspect.mjs --app <주소>`에 FAIL이 없다(검토 단계의 빗금만 예외)
- [ ] **Step 3: 눈으로 확인.** 격리한 허브에서 1440·1024·390px × 두 테마 × 두 언어로 질문 전, 답하는 중, 답한 뒤, 실패를 찍는다. 노란색이 없고, 영어 화면에 남는 한국어는 사람과 AI가 쓴 글, 단계 이름, 허브가 보낸 이유뿐이다
- [ ] **Step 4: 실제 AI로 확인(설계의 완료 기준).** 임시 git 저장소와 홈을 격리한 허브(포트 7990)에서 작은 실행을 끝낸다. `CLAUDE_CONFIG_DIR`과 `CODEX_HOME`에 실제 폴더의 절대 경로를 준다. 텔레그램과 Webhook은 넣지 않는다
  - 완료한 실행에 묻고 이어서 한 번 더 묻는다. 둘째 답이 첫 답을 안다
  - 작업 폴더를 정리한 뒤 같은 두 가지를 다시 한다. 코드 변경에 대한 물음에 맞게 답한다
  - Claude, Codex, Gemini에 한 번씩 묻는다. Gemini는 저장소 폴더를 `cwd`로 받는 것이 처음이라, 답이 비지 않고 폴더를 믿는지 묻느라 멈추지 않는지 본다
  - "이 파일을 고쳐 줘"라고 묻는다. 묻기 전후의 `git status`, `git rev-parse HEAD`, 파일 해시와 실행의 결과·걸린 시간이 같다
  - 답하는 중에 멈추기, 허브를 끄고 켜기, 같은 저장소에서 새 실행 시작하기를 한다
  - 세션 목록에 이 호출의 카드가 생기지 않는다
- [ ] **Step 5: 설치와 재시작 사이.** 전역에 설치된 1.24.0의 `dist`를 임시 폴더에 복사해 `dashboard/`만 새것으로 바꾸고, 격리한 홈과 다른 포트로 띄운다. 질문 칸이 없고 나머지는 1.24.0과 같다. 새 허브가 만든 질문이 든 실행 파일을 1.24.0이 오류 없이 연다
- [ ] **Step 6: 작업 루틴을 끈 대시보드.** 질문에 관한 것이 하나도 없고 세션을 쓰는 방법이 전과 같다
- [ ] **Step 7: 커밋.** `git commit -m "docs: describe questions about a finished run"`

---

## 배포

1. 최종 리뷰를 마치면 **사용자에게 문구 표를 보여 주고 고칠 것을 묻는다.** 바뀐 문구는 표와 `strings.js`를 함께 고친다
2. 병합, push, npm 배포(1.25.0)는 각각 사용자가 말했을 때 한다. 상시 허브 재시작은 사용자가 한다
3. 남은 확인은 볼트 `docs/tasks/test/`의 테스트 문서로 넘긴다. 사용자의 테스트는 4단계와 5단계를 모두 끝낸 뒤에 한다
4. 이것으로 4단계의 배포가 모두 끝난다. 다음은 5단계 설계다
