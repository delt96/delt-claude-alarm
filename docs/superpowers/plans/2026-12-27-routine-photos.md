---
title: 작업 루틴 사진 첨부 구현계획
project: claude_alarm
type: task
priority: medium
status: in-progress
startDate: 2026-12-27
progress: 0%
---

# 작업 루틴 사진 첨부 구현계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 작업 루틴의 시작 요청, 진행 중 대화, 고칠 점에 사진을 붙이고, 그 뒤 모든 단계의 AI가 파일 경로로 그 사진을 열어 보게 한다.

**Architecture:** 사진 파일은 새 모듈 `src/flow/photos.ts`가 `~/.claude-alarm/flows/photos` 아래에서 맡는다. 올리면 `pending`에 두고, 보내면 실행 폴더로 복사한 뒤 실행 기록에 적는다. 지시문은 `photosSection` 하나로 만들고, 파일이 있는지와 폴더 권한은 모든 AI 호출이 지나는 엔진의 `startCall`에서 처리한다. 화면은 세 자리가 `photos.js` 부품 하나를 함께 쓴다.

**Tech Stack:** TypeScript(ESM, tsup), 브라우저 ES 모듈(묶지 않음), `node:test` + tsx, happy-dom. 새 패키지 없음.

**Spec:** 볼트 [[2026-12-27-작업-루틴-사진-첨부-설계]]. 구현자는 설계와 이 계획을 함께 읽는다.

**목업:** `docs/superpowers/plans/2026-12-27-routine-photos-mockup.html`

## 시작 조건

- 여러 저장소 실행(`my5ewlks-bf3c63ae`)과 [[2026-12-27-목록-진행-표시-구현계획]]이 `main`에 병합된 뒤 시작한다. 새 worktree와 브랜치 `feat/routine-photos`에서 한다
- 이 계획은 여러 저장소 실행의 브랜치 71e60e4(작업 19개 중 6개 병합)를 읽고 썼다. 시작할 때 아래를 다시 확인하고, 다르면 계획을 먼저 고친다

| 다시 볼 곳 | 바꾸는 작업 | 볼 것 |
|---|---|---|
| `engine.ts`의 `start` | T6 | 저장소가 여럿일 때 기록을 만드는 순서와 실패 처리. pending은 두 경로 모두 끝까지 성공한 뒤에 지운다 |
| `engine.ts`의 `startCall`, `runAttempt` | T8~T10 | 모든 AI 호출이 아직 이 길을 지나는지, `readDirs`를 만드는 자리 |
| `steps.ts`, `loop.ts`, `parallel.ts`의 `BRIEF_HEAD` | T8~T13 | 새로 생긴 지시문이 Task 4의 표에 있는지 |
| `question-brief.ts`, `run-questions.ts` | T14 | `readable`, `gather`의 모양 |
| `flows.ts`의 시작 요청 | T15 | 받는 칸(`repoIds`, `repoGroupName`)에 `photos`를 더한다 |
| `new-routine.js`, `run-view.js`, `run-dock.js` | T17, T18 | `startBody`, `drawSay`, `drawFix`, `personHtml` |

- 2026-12-27에 두 작업이 병합된 `main` 44d98f3에서 위 표를 확인했다. AI 호출은 모두 `startCall`을 지난다(`run-questions.ts`만 예외, Task 5). 저장소가 여럿인 실행 때문에 달라진 것은 Task 3~5에 "저장소가 여럿이면"으로 적었다
- 같은 때 다른 세션의 브랜치 `feat/ai-work-step`(새 단계 종류)과 `feat/repeat-findings`가 `steps.ts`, `engine.ts`, `types.ts`, `flows.ts`, `settings.js`를 고치고 있다. 이 작업에서는 그 브랜치를 보거나 합치지 않는다. 먼저 병합된 것이 있으면 병합할 때 새 AI 호출의 지시문에도 `# 붙인 사진`이 있는지 확인한다
- 첫 커밋에 이 계획을 `docs/superpowers/plans/2026-12-27-routine-photos.md`로, 목업을 `docs/superpowers/plans/2026-12-27-routine-photos-mockup.html`로 넣는다. 병합 전에는 `main` 폴더에 파일을 만들지 않는다

## Global Constraints

- 한 메시지에 10장, 한 장에 10MB(10 * 1024 * 1024바이트)까지. PNG, JPEG, GIF, WebP만 받는다. 형식은 파일 앞부분의 바이트로 판정한다
- **사진이 없는 실행의 지시문, `readDirs`, 보고서, 기록 파일은 지금과 한 글자도 다르지 않다.** 예외는 하나다: reject 결정에는 사진이 없어도 `artifactId`가 생긴다(설계)
- 기록에 더하는 칸은 모두 선택 항목이다. 1.25.0이 만든 파일을 그대로 연다
- 사진 파일은 저장소와 작업 폴더에 만들지 않는다. 다른 실행의 사진 폴더를 AI에게 주지 않는다
- 보내기가 거절되면 쓰던 글, 붙인 사진, pending 파일이 모두 남는다
- 일반 세션 대화의 첨부(`composer.js`), 끝난 실행의 질문 칸, 작업별 결정, `claude-alarm flow` 명령에는 사진 붙이기를 더하지 않는다
- AI에게 주는 지시문과 허브가 만드는 이유는 한국어다. 화면 문구는 `strings.js`에 한국어와 영어로 넣는다
- 색은 `css/tokens.css`의 변수만 쓴다. 720px 이하에서 누르는 것은 높이 44px 이상이다. 바뀌는 값은 `state.js`의 `state`에 둔다
- 주석은 영어로, 코드만 보고 알 수 없는 것만 쓴다
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`, `npx tsc --noEmit`
- 확인용 허브는 `HOME`과 `USERPROFILE`을 임시 폴더로 격리하고 7900 포트를 쓰지 않는다. 상시 허브는 건드리지 않는다
- 병합, push, npm 배포는 사용자에게 따로 묻는다

## 설계에서 더 정한 것

| 번호 | 정한 것 | 이유 |
|---|---|---|
| H1 | 허브가 `flow_photos` 기능을 알릴 때만 화면에 사진 붙이기를 보인다 | 허브만 옛 버전으로 되돌린 때에 보낼 수 없는 버튼이 남지 않는다. `flow_questions`와 같은 방식이다 |
| H2 | 복사는 기록을 쓰기 직전에 하고, 기록을 쓰지 못하면 그 복사본만 지운다 | 기록에 없는 파일이 실행 폴더에 남지 않는다 |
| H3 | 파일이 없는지는 `startCall` 한 곳에서 보고 `failure` 정지로 돌려준다 | 지휘자, 도움 모델, 리뷰가 모두 이 길을 지난다. 지휘자와 도움 호출의 실패는 지금 규칙대로 넘어가지만, 다음 단계 호출이 같은 이유로 멈춘다. 단, 작업마다 받는 지휘자 메모와 도움 답은 한 번 저장하면 다시 묻지 않으므로, 작업을 시작할 때 이 둘을 묻기 전에도 같은 검사를 한다 |
| H4 | 반려의 `artifactId`는 화면에서 받지 않고 허브가 `pause.artifactId`로 적는다 | 화면이 보낸 값을 믿지 않는다 |
| H5 | 같은 대화를 이어 가는 수정 호출(`reviewTask`의 `resumed`)에는 다시 넣지 않는다 | 그 대화가 처음 지시문에서 이미 받았다 |

## Review Focus

- 보내기가 거절된 뒤 다시 보냄: 같은 id로 성공하고 사진이 두 벌 생기지 않는다 (Task 3, 7)
- 보내는 동안 사진을 더 붙임: 보낸 것만 비우고 새로 붙인 것은 남는다 (Task 6, 7)
- 실행 도중 사진 파일이 사라짐: AI를 부르지 않고 어느 사진인지 알리며, 되돌리고 다시 시도하면 지휘자 메모와 도움 답까지 빠짐없이 이어진다 (Task 4)
- 사진을 올리는 도중 다른 실행을 열거나 그 사진을 뺌: 처음 붙인 자리에만 반영되고, 뺀 사진은 돌아오지 않는다 (Task 6, 7)
- 확장자만 `.png`인 다른 파일, 0바이트 파일, 10MB를 1바이트 넘는 파일: 저장하지 않고 이유를 준다 (Task 1, 2)
- 기록 파일의 사진 id가 `../` 같은 값: 실행을 읽지 못한 것으로 처리하고 경로를 만들지 않는다 (Task 1)

---

### Task 1: 사진 보관소와 기록의 모양

**Files:**
- Create: `src/flow/photos.ts`
- Modify: `src/flow/types.ts` (`Photo`, `FlowRun`), `src/flow/run-store.ts` (`hasRunShape`)
- Test: `test/flow-photos.test.ts`, `test/flow-run-store.test.ts`

**Interfaces — Produces:**

```ts
// types.ts
export type PhotoType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
export type Photo = { id: string; mimeType: PhotoType; size: number };
// FlowRun: instructionPhotos?: Photo[];  chat[]: photos?: Photo[];  decisions[]: photos?: Photo[]; artifactId?: string;

// photos.ts
export const PHOTOS_MAX = 10;
export const PHOTO_BYTES_MAX = 10 * 1024 * 1024;
export function photoTypeOf(bytes: Buffer): PhotoType | null;
export function photosOf(run: FlowRun): Photo[];           // request, chat, decisions
export class PhotoStore {
  constructor(dir: string, deps?: { now?: () => number; newId?: () => string });
  save(bytes: Buffer): Photo;                              // into pending
  pending(ids: unknown): Photo[];                          // throws bad_request; undefined gives []
  copy(runId: string, photos: Photo[]): void;              // removes what it copied when one fails; bad_request when a pending file is gone
  dropCopies(runId: string, photos: Photo[]): void;
  dropPending(photos: Photo[]): void;                      // never throws
  folder(runId: string): string;
  file(runId: string, photo: Photo): string;
  missing(run: FlowRun): Photo[];
  sweep(): void;                                           // pending older than 24 hours; never throws
}
```

- [x] **Step 1: 형식 확인.** 코드를 쓰기 전에 PNG, GIF, WebP 한 장씩(글자와 도형이 든 480x200)을 작업 폴더 밖에 두고 Claude, Codex, Gemini의 읽기 호출로 내용을 묻는다. Claude와 Codex는 쓰기 호출로도 PNG를 묻는다. 결과를 이 문서에 표로 적는다. 어느 한 AI라도 못 읽는 형식은 `PhotoType`, 화면 안내, 이 계획의 형식 목록에서 뺀다. 쓰기 호출이 못 읽으면 멈추고 사용자에게 알린다

  결과(2026-12-27, claude-alarm main `5335e2c`의 `src/flow/agents.ts` 호출 함수 그대로, 작업 폴더 밖의 480x200 사진, 글자·도형·색을 모두 맞혀야 통과):

  | AI | 읽기 PNG | 읽기 GIF | 읽기 WebP | 읽기 JPEG | 쓰기 PNG |
  |---|---|---|---|---|---|
  | Claude haiku low | 맞음 | 맞음 | 맞음 | 맞음 | 맞음 |
  | gpt-6.2-sol low | 맞음 | 맞음 | 맞음 | 맞음 | 맞음 |
  | gemini-helium-low | 맞음 | 맞음 | 맞음 | 맞음 | 이번에는 하지 않음(설계의 실측에서 맞음) |

  뺄 형식이 없다. JPEG는 최종 리뷰 뒤 2026-12-28에 같은 방법으로 한 장씩 읽혀 확인했다
- [ ] **Step 2: 실패하는 테스트 쓰기**
  - `photoTypeOf`: PNG `89 50 4E 47 0D 0A 1A 0A`, JPEG `FF D8 FF`, `GIF87a`/`GIF89a`, `RIFF????WEBP`를 알아보고, SVG 글, PDF, 빈 `Buffer`, `RIFF????WAVE`는 `null`
  - `save`: 다른 형식과 `PHOTO_BYTES_MAX + 1`바이트는 `bad_request`이고 폴더에 파일이 없다. 딱 10MB는 받는다
  - `pending`: 11개, 겹친 id, 없는 id, 문자열이 아닌 값, `'../x'`를 거절한다. 없는 id의 이유에는 `사진을 다시 붙여야 함`이 든다. 순서는 받은 id의 순서다
  - `copy`: 두 번째 파일이 없으면 `사진을 다시 붙여야 함`이 든 `bad_request`를 던지고 첫 번째 복사본이 남지 않는다
  - `sweep`: 24시간이 지난 것만 지우고 실행 폴더는 건드리지 않는다
  - `RunStore`: 사진 칸이 없는 기록을 읽는다. `instructionPhotos`, `chat[].photos`, `decisions[].photos` 세 자리 모두에서 id `'../x'`, 모르는 `mimeType`, 숫자가 아닌 `size`, 배열이 아닌 값이면 `problems()`에 나온다. 문자열이 아닌 `artifactId`도 같다
- [ ] **Step 3: 실패 확인.** `node --import tsx --import ./test/isolate-home.ts --test test/flow-photos.test.ts test/flow-run-store.test.ts`가 모듈이 없어 FAIL
- [ ] **Step 4: 구현.** 파일은 `pending/<id>.<ext>`, `<runId>/<id>.<ext>`이고 확장자는 `mimeType`에서 정한다(`png`, `jpg`, `gif`, `webp`). `pending()`은 파일에서 형식과 크기를 다시 읽는다. id는 `isSafeId`를 지난 것만 경로에 쓴다
- [ ] **Step 5: 통과 확인** 뒤 커밋: `feat(flow): keep photos for runs`

### Task 2: 올리기와 보기

**Files:**
- Modify: `src/hub/server.ts` (415 검사), `src/hub/auth.ts` (`isPhotoUpload`), `src/hub/flows.ts` (`handleHttp`, `handleRead`, 생성자), `src/shared/constants.ts` (`FLOW_PHOTOS_FEATURE = 'flow_photos'`), 기능 목록을 보내는 곳(`FLOW_QUESTIONS_FEATURE`를 쓰는 자리), `src/flow/engine.ts` (`FlowEngineDeps.photos`), `test/helpers/flow-engine-fixture.ts`
- Test: `test/hub-flow.test.ts`, `test/hub-flow-gate.test.ts`

**Interfaces:**
- Consumes: Task 1의 `PhotoStore`
- Produces: `POST /api/flows/photos` → 201 `{ id }`, `GET /api/flows/photos/<runId>/<photoId>`. `FlowManager`가 `PhotoStore(path.join(dir, 'photos'))`를 만들어 엔진의 `deps.photos`로 준다

- [ ] **Step 1: 실패하는 테스트 쓰기**
  - `application/octet-stream`으로 PNG를 올리면 201이고 `pending`에 파일이 하나 생긴다
  - 같은 경로에 `text/plain`, `image/png`, `multipart/form-data`, `Content-Type` 없음은 415
  - 다른 경로(`/api/flows/runs`, `/api/login`)에 `application/octet-stream`은 여전히 415
  - 토큰이 없으면 401, 다른 `Origin`이면 403, 작업 루틴이 꺼져 있으면 404
  - 10MB를 넘으면 400이고 파일이 남지 않으며, 같은 연결의 다음 요청이 된다. `Content-Length`가 없는 요청도 같다
  - 보기: 그 실행의 기록에 있으면 200, `Content-Type`은 판정한 형식, `X-Content-Type-Options: nosniff`. 다른 실행의 사진 id, pending의 id, 기록에는 있으나 파일이 없는 것은 404
  - 허브가 시작할 때와 새 사진을 올릴 때 24시간이 지난 pending이 지워진다
- [ ] **Step 2: 실패 확인** (위 두 파일)
- [ ] **Step 3: 구현**
  - `isPhotoUpload(req, pathname)`: `POST`, 경로가 정확히 `/api/flows/photos`, 형식이 `application/octet-stream`일 때만 참. `server.ts`는 이때만 JSON 검사를 건너뛴다. 교차 출처와 토큰 검사는 그대로 지난다
  - 본문 읽기는 `readFlowBody`와 같은 방식(`destroyOnReturn: false`, 넘으면 `req.resume()`)에 제한만 `PHOTO_BYTES_MAX`로 둔다
  - 올리기도 `requireWritable()`을 지난다
- [ ] **Step 4: 통과 확인** 뒤 커밋: `feat(hub): take and show photos of runs`

### Task 3: 시작, 대화, 고칠 점에 싣기

**Files:**
- Modify: `src/flow/engine.ts` (`StartInput`, `DecisionInput`, `start`, `chatSend`, `decideNow`의 reject), `src/hub/flows.ts` (시작, `chat`, `decide`), `src/shared/types.ts` (필요하면)
- Modify: `test/helpers/flow-engine-fixture.ts` (`deps.photos`), `test/helpers/flow-multi-fixture.ts` (필요하면)
- Test: `test/flow-engine.test.ts`, `test/flow-multi-start.test.ts`, `test/hub-flow.test.ts`

**Interfaces:**
- Consumes: `PhotoStore.pending / copy / dropCopies / dropPending`
- Produces: `StartInput.photos?: string[]`, `chatSend(runId, nodeId, text, visit?, photos?: string[])`, `DecisionInput.photos?: string[]`

- [ ] **Step 1: 실패하는 테스트 쓰기**
  - 사진 2장으로 시작하면 `run.instructionPhotos`의 id가 보낸 순서이고, 실행 폴더에 파일이 있고, pending이 비었다
  - worktree를 만들지 못한 시작: 던지고, 기록은 `aborted`이며 복사본이 있고, pending이 남아 같은 id로 다시 시작할 수 있다
  - 저장소가 여럿이면: 성공한 시작은 pending이 비고, 두 번째 저장소의 worktree를 만들지 못한 시작은 위의 실패한 시작과 같다. 시작하는 동안 취소되거나 엔진이 멈춰 `aborted`로 돌아온 시작도 pending을 남긴다
  - `chatSend(id, 'chat', '', visit, [photo])`는 `text: ''`와 `photos`로 저장한다. 사진 없이 빈 글이면 지금처럼 거절한다. 사진이 있고 글이 `isBlank()`이면(예: `' \u00a0\u3000'`) 엔진이 `''`로 바꿔 저장한다
  - 기록을 쓰지 못한 `chatSend`: pending이 남고 복사본이 없다
  - 이미 보낸 id로 다시 보내면 거절하고 대화가 늘지 않는다. pending 파일을 지우지 못해 남아 있어도 그 실행의 `photosOf(run)`에 있는 id면 거절하고, 앞 메시지의 복사본은 그대로다. reject도 같다
  - 저장소를 읽는 사이에 pending 파일이 사라진 시작은 500이 아니라 `사진을 다시 붙여야 함`이 든 `bad_request`다
  - reject에 사진을 실으면 결정에 `photos`와 `artifactId`(승인을 기다리던 문서)가 있다. 사진 없는 reject에도 `artifactId`가 있다
  - `approve` 등 다른 결정에 `photos`가 오면 `bad_request`이고 정지가 그대로다. 끝난 실행의 `release`와 `taskId`가 있는 결정도 같다
  - HTTP와 웹소켓: `photos`가 문자열 배열이 아니면 거절한다. 사진 없는 요청은 지금과 같은 기록을 만든다(reject의 `artifactId`만 예외)
- [ ] **Step 2: 실패 확인**
- [ ] **Step 3: 구현.** 순서는 언제나 `pending()` → 나머지 검사 → `copy()` → 기록 쓰기 → `dropPending()`이다. 기록 쓰기가 던지면 `dropCopies()` 뒤 다시 던진다. `start`는 `store.create` 전에 복사하고, `dropPending`은 `wake` 직전에 한다. 저장소가 여럿이면 `makeRepos`가 끝까지 만든 뒤의 `wake` 직전이다(`start`의 `wake`를 지나지 않는다). `photos`가 비면 칸을 만들지 않는다
- [ ] **Step 4: 통과 확인** 뒤 커밋: `feat(flow): take photos with a request, an answer and a rejection`

### Task 4: 지시문과 권한

**Files:**
- Modify: `src/flow/photos.ts` (`photosSection`), `src/flow/steps.ts`, `src/flow/loop.ts`, `src/flow/parallel.ts`, `src/flow/conductor.ts`, `src/flow/engine.ts` (`startCall`, `runAttempt`, `consult`, `askHelper`, 단계 컨텍스트)
- Test: `test/flow-photos.test.ts`, `test/flow-steps.test.ts`, `test/flow-loop.test.ts`, `test/flow-conductor.test.ts`, `test/flow-engine.test.ts`, `test/flow-multi-steps.test.ts`

**Interfaces — Produces:**

```ts
// '' when there is no photo. at: only the message of the chat sent at that time.
export function photosSection(run: FlowRun, fileOf: (photo: Photo) => string, opts?: { at?: number; exists?: (file: string) => boolean }): string;
// StepContext
photos(at?: number): string;
photoDir(): string | undefined;        // undefined when the run has no photo
photosMissing(): StepOutcome | null;   // the same failure pause as startCall
// steps.ts
function inputText(ctx: StepContext, run: FlowRun, allBodies: boolean, withPhotos = true): string;
// conductor.ts
conductorBrief(run, kind, question, { fresh, photos }: { fresh: boolean; photos: string })
```

절의 글(정해진 문구):

```
# 붙인 사진
사용자가 붙인 사진이다. 맡은 일과 관련된 사진은 시작하기 전에 파일을 연다. 열지 못한 사진이 있으면 내용을 짐작하지 않는다. 그 사실을 글로 답하면 답에, 문서를 쓰면 "확인하지 못한 것"에, 리뷰면 지적으로, 정해진 JSON으로 답하면 이유 칸에 적는다.

## 요청: <글의 앞부분>
- 사진 1: <전체 경로>
- 사진 2: <전체 경로>

## <단계 이름>의 대화: <글의 앞부분 또는 (사진만 보냄)>
- 사진 1: <전체 경로>

## <문서 이름> v<n>의 고칠 점: <글의 앞부분>
- 사진 1: <전체 경로>
```

- 글의 앞부분은 내용이 있는 첫 줄을 80자에서 자른 것(`titleOf`의 줄 고르기와 같음). 묶음은 요청이 먼저, 나머지는 시각순이다. `active: false`인 반려는 `이전 고칠 점`이라고 적는다. 문서를 못 찾으면 단계 이름만 적는다

들어가는 자리:

| 지시문 | 자리 |
|---|---|
| `inputText`를 쓰는 것(대화의 첫 부름, 정리, 작성, 구현, 수정, 문서 검토, 최종 리뷰. 말이 오간 대화를 이어서 정리할 때처럼 `inputText`를 넣지 않는 호출에는 이 절도 없다) | `# 작업 지시` 바로 뒤 |
| 반복 구현(`loop.ts`의 `BRIEF_HEAD.loop`) | 역할 안내 바로 뒤 한 번. `context`는 `withPhotos: false`로 만든다 |
| 판정(`BRIEF_HEAD.judge`), `taskReviewBrief`, `recheckBrief`, `taskHelperNotes`, `askHelper` | 역할 안내 바로 뒤 |
| 지휘자(`conductorBrief`) | 새로 부르면 `# 흐름 실행` 바로 뒤, 이어 가면 역할 안내 바로 뒤. 언제나 전체 목록 |
| 이어 가는 대화에서 새 메시지만 보낼 때(`chatStep`의 `withContext`가 거짓) | 메시지 뒤에 그 메시지의 사진만(`ctx.photos(last.at)`) |

저장소가 여럿이면 지시문에 저장소 안내(`reposSection`, `taskRepoSection`)가 있다. `# 붙인 사진`은 그 안내보다 앞에 둔다: 역할 안내 바로 뒤라고 적은 것은 역할 안내와 저장소 안내 사이, 새로 부른 지휘자는 `# 흐름 실행`과 저장소 안내 사이다. `inputText`를 쓰는 것은 `inputText` 안의 `# 작업 지시` 바로 뒤라 따로 할 일이 없다. 사진 폴더는 저장소 수와 상관없이 실행마다 하나다.

- [ ] **Step 1: 실패하는 테스트 쓰기**
  - `photosSection`: 위 모양 그대로, 사진이 없으면 `''`, 이전 고칠 점 표시, 시각순, `at`이면 그 메시지만
  - **빠진 곳 찾기 테스트**: 지휘자, 도움 모델, 작업별 리뷰, 재검토, 최종 리뷰가 모두 있는 루틴을 사진 1장으로 끝까지 돌린다. 가짜 AI가 받은 모든 `brief`에 `# 붙인 사진`이 정확히 한 번 있고, 읽기 호출의 `readDirs`에 그 실행의 사진 폴더가 있다. 반복 구현 루틴, 병렬 구현 루틴, 저장소가 둘인 루틴(차례대로와 병렬)에서도 같은 것을 본다. 예외는 셋이다: H5의 수정 호출, 이어 가는 대화(그 메시지의 사진만, 없으면 절도 없음), 말이 오간 대화를 이어서 하는 정리
  - **사진 없는 실행**: 같은 루틴의 `brief`와 `readDirs` 전체가 이 작업 전과 같다. 바꾸기 전 코드로 받은 값을 고정한 기대값과 비교한다
  - 이어 가는 대화의 두 번째 메시지: 새 메시지의 사진만 있고 요청의 사진은 없다. 글이 비면 `(사진만 보냄)`이 있다. 대화를 새로 시작하면 전체 목록이 있고, `transcript`의 빈 글도 `(사진만 보냄)`이다
  - 사진 파일을 지우고 다음 단계로 가면 AI를 부르지 않고 `failure`로 멈추며, 오류에 `붙인 사진 파일이 없음`과 경로가 있다. 되돌리고 다시 시도하면 이어진다
  - 지휘자와 도움 규칙이 있는 구현 단계 전에 파일을 지운다(차례대로와 병렬 모두): 지휘자도 도움 모델도 부르지 않고 `failure`로 멈추며 `briefNotes`와 `helperNotes`에 아무것도 저장하지 않는다. 되돌리고 다시 시도하면 둘 다 부르고, 구현 지시문에 `도움 호출 실패`가 없다. 지휘자가 메모를 답하는 동안 파일을 지워도 같다: `helperNotes`를 저장하지 않고 멈추며, 되돌리고 다시 시도하면 도움 모델을 부른다
- [ ] **Step 2: 실패 확인**
- [ ] **Step 3: 구현.** 작업마다 `taskBriefNote`와 `taskHelperNotes`를 부르기 전에 `ctx.photosMissing()`을 보고, 있으면 그 결과로 멈춘다(`runInOrder`와 `parallel.ts`). 묻는 동안 사라질 수도 있으므로 `briefNotes`와 `helperNotes`를 저장하기 바로 전에도 다시 보고, 있으면 저장하지 않고 멈춘다. `startCall`은 시도를 기록하기 전에 `missing(run)`을 보고 `{ type: 'pause', pause: { kind: 'failure', error } }`를 돌려준다. `runAttempt`의 `readDirs` 끝에 `photosOf(run).length > 0`일 때만 폴더를 더한다. 쓰기 호출에 넘어가도 `agents.ts`가 쓰지 않는다
- [ ] **Step 4: 통과 확인** 뒤 커밋: `feat(flow): tell every AI of a run about its photos`

### Task 5: 끝난 실행의 질문과 보고

**Files:**
- Modify: `src/flow/question-brief.ts` (`questionBrief`, `readable`, `readableRepos`), `src/flow/run-questions.ts` (`gather`, `deps.photos`), `src/flow/steps.ts` (`buildReport`, `reportStep`은 `ctx.photoDir()`을 넘긴다), `src/flow/engine.ts` (`RunQuestions`에 `photos`를 넘김)
- Test: `test/flow-question-brief.test.ts`, `test/flow-run-questions.test.ts`, `test/flow-multi-questions.test.ts`, `test/flow-steps.test.ts`

**Interfaces:**
- Consumes: `photosSection(run, fileOf, { exists })`. `exists`를 주면 없는 파일의 줄 끝에 ` (파일이 없음)`을 붙인다
- Produces: `questionBrief(run, { …, photos?: string })`, `buildReport(run, results, photoDir?: string)`

- [ ] **Step 1: 실패하는 테스트 쓰기**
  - `# 붙인 사진`이 `# 요청` 바로 뒤에 있고, `maxBytes`로 줄여도 그대로 남는다
  - 사진이 있고 `read.code`가 `ai`나 `gone`이면 `저장소는 읽을 수 없지만 붙인 사진은 열 수 있다`가 있다. 사진이 없으면 지금 문구 그대로다. 저장소가 여럿인 실행(`readableRepos`)도 전체의 `read.code`로 똑같이 정한다
  - `readDirs`에 사진 폴더가 있다(사진이 없으면 없다). 파일이 없어진 사진은 `(파일이 없음)`으로 적고 질문은 진행된다. 사진 폴더 자체가 없어졌으면 `readDirs`에 넣지 않는다(없는 폴더를 `--add-dir`로 주지 않는다)
  - 대화 기록의 빈 글은 `(사진만 보냄)`
  - 보고: 작업 지시 아래에 `붙인 사진: 3장 (<폴더>)`. 0장이면 줄이 없고 지금과 같다
- [ ] **Step 2: 실패 확인** → **Step 3: 구현** → **Step 4: 통과 확인**
- [ ] **Step 5: 커밋.** `feat(flow): keep the photos within reach of questions and the report`

### Task 6: 붙이는 부품과 시작 화면

**Files:**
- Create: `src/dashboard/js/photos.js`, `src/dashboard/css/photos.css`
- Modify: `src/dashboard/index.html`, `src/dashboard/js/new-routine.js`, `src/dashboard/js/request.js`(`upload`), `src/dashboard/js/state.js`, `src/dashboard/js/strings.js`, `src/dashboard/js/main.js`(`state.canAttachPhotos`), CSS와 정적 파일을 등록하는 곳
- Test: `test/dashboard-photos.test.ts`, `test/dashboard-new-routine.test.ts`

**Interfaces — Produces:**

```js
// One photo: { key, name, url, file, status: 'sending' | 'ready' | 'failed', id, error }; file is what Retry sends again
addPhotos(place, files)          // place: { read(): Photo[], write(photos), tell(notices), redraw() }, fixed to one run or to state.newRun when it is made
drawPhotos(root, photos, { notices })   // thumbnails, 'photo n' names, remove and retry buttons, the count
photosReady(photos)              // true when every one is 'ready', also for []
idsOf(photos)
withoutSent(now, sentIds)        // what was attached after sending began
initPhotos({ placeNow })         // paste, drop, picker, one listener each on the document
upload(url, file)                // request.js: octet-stream, answers like request()
```

- 시작 화면의 사진은 `state.newRun.photos`에 둔다
- `place`는 붙이는 순간의 실행(또는 시작 화면)에 고정한다. 나중에 `state.selectedRun`을 다시 보지 않는다. 올리기의 답은 그 자리의 지금 목록에서 같은 `key`를 찾아 그 사진만 바꾸고, 없으면(뺐으면) 아무것도 하지 않는다
- 허브가 올린 파일을 400으로 거절하면(확장자만 사진, 0바이트, 너무 큼) 그 사진을 빼고 이유(`photo.type`, `photo.tooBig`)를 적는다. 연결 실패와 그 밖의 오류만 `failed`로 남겨 다시 올리기를 보인다
- 뺀 이유(`notices`)도 사진처럼 자리마다 둔다: `state.newRun`, `state.drafts['run:<id>']`, `state.fixes[id]`의 `photoNotices`. 그 자리에 다음 사진을 붙이거나 보내기에 성공하면 지운다. 이유만 있는 자리는 보내지 않은 것으로 치지 않는다
- 문구: `photo.add`(사진 붙이기), `photo.name`(사진 {n}), `photo.count`({n} / 10장), `photo.remove`(사진 {n} 빼기), `photo.open`(사진 {n} 크게 보기), `photo.sending`(올리는 중…), `photo.again`(다시 올리기), `photo.tooMany`(한 번에 10장까지 붙일 수 있습니다. {name}은 빠졌습니다), `photo.tooBig`(한 장에 10MB까지입니다. {name}은 빠졌습니다), `photo.type`(PNG, JPEG, GIF, WebP만 붙일 수 있습니다. {name}은 빠졌습니다), `photo.gone`(사진을 찾지 못함), `photo.unsent`(보내지 않은 사진이 있습니다. 보내거나 뺀 뒤 확정하세요). 영어도 함께 넣는다

- [ ] **Step 1: 실패하는 테스트 쓰기**
  - 붙여넣기, 놓기, 파일 고르기로 두 장을 붙이면 `사진 1`, `사진 2`가 나오고 `2 / 10장`이 보인다. 0장이면 장수가 없다
  - 첫 장을 빼면 남은 것이 `사진 1`이 된다
  - 12개를 한 번에 붙이면 10장만 남고 이유가 나온다. 큰 파일과 PDF는 그 파일만 빠진다
  - 올리는 중과 실패한 사진이 있으면 시작을 누를 수 없다. 다시 올리면 풀린다. 빼도 풀린다
  - 올리는 중에 뺀 사진은 답이 와도 돌아오지 않는다
  - 올리기가 400으로 거절되면 사진이 빠지고 이유가 나오며 시작을 누를 수 있다. 500과 연결 실패는 다시 올리기를 보인다
  - 시작 요청 본문에 `photos: [id, id]`. 사진이 없으면 `photos` 칸이 없다
  - 시작이 거절되면 글과 사진이 남는다. 보내는 동안 붙인 사진은 성공 뒤에도 남는다
  - 글 없이 사진만 있으면 시작할 수 없다
  - 글을 붙여넣을 때는 끼어들지 않는다. 글 칸에 초점이 있고 클립보드에 `text/plain`과 사진이 함께 있으면(엑셀 칸, 워드 글) 글로 보고 브라우저에 맡긴다. `text/plain`만 글로 친다: 브라우저의 이미지 복사처럼 `text/html`과 `image/png`만 있으면 사진을 붙인다(둘 다 테스트한다). 붙일 자리가 없는 곳에 파일을 놓아도 `defaultPrevented`다. 일반 세션 화면의 붙여넣기는 지금처럼 `composer.js`가 받는다
  - `flow_photos`가 없는 허브에서는 버튼이 없고 붙여넣기도 받지 않는다
- [ ] **Step 2: 실패 확인** → **Step 3: 구현.** 배치는 목업 A. 뺀 사진과 보낸 사진의 `URL.createObjectURL`은 놓아준다 → **Step 4: 통과 확인**
- [ ] **Step 5: 커밋.** `feat(dashboard): attach photos to a new run`

### Task 7: 진행 중 대화와 고칠 점

**Files:**
- Modify: `src/dashboard/index.html`, `src/dashboard/js/run-drafts.js`, `src/dashboard/js/run-dock.js`, `src/dashboard/js/run-answers.js`(`say`), `src/dashboard/js/photos.js`(`placeNow`)
- Test: `test/dashboard-photos.test.ts`, `test/dashboard-run-dock.test.ts`, `test/dashboard-reader.test.ts`

**Interfaces:**
- Consumes: Task 6의 함수
- Produces: `state.drafts['run:<id>'] = { text, photos? }`, `state.fixes[id].photos?`, `say(runId, nodeId, visit, text, photos)`. `ask:<id>` 초안은 바뀌지 않는다

- [ ] **Step 1: 실패하는 테스트 쓰기**
  - 사진만으로 대화를 보낸다. 버튼과 Enter 모두 된다. 본문은 `text: ''`와 `photos`
  - 보내지 않은 사진이 있으면 확정이 잠기고 `photo.unsent` 문구가 나온다. 글도 있으면 지금 문구(`dock.unsent`)를 쓴다
  - AI가 답하는 중에도 붙일 수 있고, 그동안 보내기는 잠겨 있다
  - 글을 모두 지워도 사진은 남는다. 다른 실행을 보고 돌아와도 남는다
  - 실행 A에서 사진을 올리는 도중 실행 B를 연 뒤 답이 오면 B에는 사진이 없고 A의 사진이 준비됨으로 바뀐다. 올리는 중에 뺀 사진은 돌아오지 않는다. 대화와 고칠 점 모두 본다. B를 보는 동안 A의 사진이 400으로 거절되면 이유는 B에 나오지 않고 A에 나온다
  - 고칠 점은 글이 있어야 보낸다. 결정에 `photos`가 실린다. 거절되면 남고, 받아들여지면 비우되 그동안 붙인 것은 남긴다. 닫았다 열어도 남는다
  - 읽기 창으로 옮긴 고칠 점 칸에서 붙여넣으면 고칠 점에 붙는다. 읽기 창이 열려 있고 고칠 점 칸이 닫혀 있으면 뒤에 있는 대화 칸에 붙지 않는다
  - `#sayNext`와 `#fixAgain`은 사진 버튼 뒤에 그대로 있다
- [ ] **Step 2: 실패 확인** → **Step 3: 구현.** `placeNow()`는 읽기 창의 고칠 점 → 실행 화면의 고칠 점 → 대화 → 시작 화면 순으로, 지금 보이고 쓸 수 있는 자리를 하나 준다. 배치는 목업 B, C → **Step 4: 통과 확인**
- [ ] **Step 5: 커밋.** `feat(dashboard): attach photos to an answer and to requested changes`

### Task 8: 실행 기록에서 보기

**Files:**
- Modify: `src/dashboard/js/run-timeline.js` (`talkOf`, `decisionsOf`, 요청 항목에 `photos`), `src/dashboard/js/run-view.js` (`mineHtml`, `personHtml`), `src/dashboard/js/photos.js` (크게 보기), `src/dashboard/index.html` (`<dialog id="photoView">`), `src/dashboard/css/photos.css`, `DESIGN.md`
- Test: `test/dashboard-run-timeline.test.ts`, `test/dashboard-run-view.test.ts`, `test/dashboard-photos.test.ts`

- [ ] **Step 1: 실패하는 테스트 쓰기**
  - 요청, 대화, 반려 아래에 `/api/flows/photos/<runId>/<id>`를 쓰는 작은 사진이 번호와 함께 나온다
  - 글이 빈 메시지는 글 상자 없이 사진만 있다
  - 그림을 읽지 못하면 그 자리에 `사진을 찾지 못함`이 나온다
  - 누르면 크게 보이고, Esc와 닫기로 닫히며 누른 사진으로 초점이 돌아온다. 보내기 전의 사진도 같은 창에서 보인다
  - 새 갱신이 와도 이미 그려진 사진을 다시 읽지 않는다(항목의 key가 그대로)
- [ ] **Step 2: 실패 확인** → **Step 3: 구현.** 배치는 목업 D. 읽지 못함은 문서에 `error` 이벤트를 캡처로 하나 걸어 처리한다(`error`는 버블링되지 않는다) → **Step 4: 통과 확인.** `npm test`와 `npx tsc --noEmit`도 통과
- [ ] **Step 5: `DESIGN.md`에 새 부품(작은 사진, 사진 붙이기, 크게 보기)을 적고 커밋.** `feat(dashboard): show the photos of a run`

### Task 9: 실제로 돌려 보기

**Files:** Modify: `README.md` (작업 루틴 설명에 사진 붙이기 한 단락)

- [ ] **Step 1:** 격리한 허브와 버려도 되는 저장소에서, 글자가 든 화면 캡처를 붙여 시작한다. 대화와 고칠 점에 다른 사진을 한 장씩 더한다. 단계마다 다른 AI를 쓴다. 뒤 단계의 답, 리뷰, 구현 결과에 사진에만 있는 내용이 들어 있는지 본다
- [ ] **Step 2:** 끝난 실행에 Codex로 사진 내용을 묻는다. 보고의 장수를 본다. 작업 폴더를 정리한 뒤에도 기록의 사진이 보이는지 본다
- [ ] **Step 3:** 목업 A~D와 화면을 비교한다. 밝은 테마와 어두운 테마, 720px 이하, 영어, 실제 Chrome의 Ctrl+V와 끌어다 놓기를 본다
- [ ] **Step 4:** 저장소의 `git status`에 사진이 없는지 본다
- [ ] **Step 5:** 결과를 이 문서에 적고 커밋한다. `docs: photos in routines`

  결과(2026-12-28, 격리한 허브 7981, 버려도 되는 저장소): 실행 my63kao5-7f4e0fe7 — 대화 Claude haiku, 계획 gpt-6.2-sol low, 구현 Claude haiku, 작업 리뷰와 최종 리뷰 gemini-helium-low. 요청·대화·반려에 한 장씩 붙였고, 사진에만 있는 값(버튼 id·색·글자, 파일 이름, 안내 문구와 3초)이 답·계획·구현·리뷰에 들어갔다. 끝난 실행에 Codex로 물어 사진 내용을 맞게 답했다. 보고에 3장. 작업 폴더 정리 뒤에도 사진 3장이 보인다. 저장소 git status에 사진 없음. 따로: gemini-helium-low 계획 단계가 사진 있는 실행 4번 중 1번 계획 형식 오류(완료 조건 없음)로 멈췄고 다시 시도도 같았다. 사진 없는 2번은 통과. 원인은 확인하지 못함

  Step 3 결과(2026-12-28, 가짜 AI를 넣은 격리 허브, ego-browser): 목업 A~D, 두 테마, 1440·720·390px, 영어 문구, 파일 선택, 끌어다 놓기(CDP 이벤트), 크게 보기, 없어진 사진 표시를 확인했다. 찾아서 고친 것: 읽기 창의 고칠 점에 사진이 많으면 좁고 낮은 창에서 뒤쪽 사진이 가려지던 것, 폴더를 놓으면 허브 연결 오류로 나오던 것. 남긴 것: 좁고 낮은 창(390×667)에서 고칠 점에 사진을 2장 이상 붙이면 승인 카드의 '읽기'가 가려진다(칸을 닫으면 보인다). 실제 Ctrl+V는 PC가 잠겨 있어 확인하지 못했다(합성 이벤트로는 붙는다)

## 끝난 뒤

- 설계와 이 계획을 `obsidian_complete_note`로 옮긴다. 상시 허브를 재시작해야 볼 수 있는 확인은 테스트 문서로 넘긴다
