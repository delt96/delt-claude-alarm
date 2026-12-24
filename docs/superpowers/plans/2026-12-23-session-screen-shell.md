# 세션 화면 1번 배포 구현계획: 새 틀과 새 디자인

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 지금 대시보드의 세션 기능과 Settings를 새 디자인(C 관제)의 세 칸 화면으로 모두 옮기고, 한국어·영어 언어 설정을 더한다.

**Architecture:** `index.html`은 뼈대만 남기고 CSS와 ES 모듈을 `src/dashboard/` 아래 작은 파일로 나눈다. 허브가 `/assets/`에서 이 파일들을 내준다. 옛 화면은 `old.html`로 옮겨 두고, 기능을 하나 옮길 때마다 그 테스트를 새 화면으로 옮긴 뒤 마지막에 지운다. 세션이 기다리는지는 허브가 보관한 권한 요청·질문·상태로 판단한다.

**Tech Stack:** TypeScript(ESM, tsup), 브라우저 ES 모듈(묶지 않음), `node:test` + tsx, 테스트에만 쓰는 happy-dom.

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-23-흐름-4단계-세션-화면-설계.md`. 이 계획은 그 문서 "배포 순서"의 1번만 다룬다.

**부록:** [문구 표](2026-12-23-session-screen-shell-strings.md)(화면과 알림에 나오는 모든 글), [확정 목업](2026-12-23-session-screen-mockup.html)(v11 사본. 위쪽 막대에서 "일반 세션", "새로 만들기", "설정", "작업 루틴: 사용 안 함"을 고르면 이번에 만들 화면이 나온다).

## 시작 조건

- 3단계(`worktree-flow-limit-wait`)가 `main`에 병합된 뒤에 시작한다. 두 작업 모두 Settings, `flow.html`, `src/hub/features.ts`를 고친다
- 이 계획의 코드 사실은 `main` 6d4f79c와 3단계 브랜치 ecec446에서 확인했다. 시작할 때 3단계가 병합된 커밋에서 파일과 함수 이름이 그대로인지 확인하고, 다르면 계획을 먼저 고친다
- 이 계획, 문구 표, 목업 사본은 브랜치의 첫 커밋에 넣는다

## Global Constraints

- 프레임워크와 새 빌드 도구를 들이지 않는다. 실행에 쓰는 패키지도 더하지 않는다. 테스트용 `happy-dom`(MIT) 하나만 devDependencies에 더한다
- 배치, 색 값, 글자 크기, 간격은 목업이 기준이다. 값은 목업 CSS의 `[data-look="desk"]`이고, 어두운 테마는 그 위에 `[data-tone="2"]`를 겹친 값이다. 다른 look과 tone, `.mockbar`, 번호 표시는 옮기지 않는다
- **노란색(`--wait`)은 나를 기다리는 것과 연결된 로고에만 쓴다.** 경고와 권장은 `--note`, 실패와 거절은 빨간색, 진행 중은 파란색이다. 읽지 않은 답은 숫자로만 보인다
- 그림자는 화면 위에 뜬 것에만 쓰고 그라데이션은 쓰지 않는다. 구역은 1px 선과 여백으로 나눈다. 숫자와 시각만 고정폭 글꼴이다
- 외부 주소에서 아무것도 받지 않는다. 글꼴 네 파일은 패키지에 넣는다
- 화면의 글은 모두 문구 표에서 온다. 표에 없는 글이 필요하면 표에 먼저 더한다. 화면에는 "Flow/흐름" 대신 "작업 루틴/Routine"을 쓰고, 코드 이름·`config.json`의 `flow`·`/api/flows`·명령은 그대로 둔다
- 브라우저 저장 열쇠 `claude-alarm-messages`, `claude-alarm-session-meta`, `claude-alarm-theme`와 그 모양을 바꾸지 않는다
- 폭 기준은 1180px과 720px이다. 720px 이하에서 누르는 것은 높이 44px 이상이다
- JS 모듈은 불러올 때 `document`·`window`·`localStorage`를 건드리지 않는다. 바뀌는 값은 모두 `state.js`의 `state`에 둔다. 그래야 테스트가 파일을 직접 불러오고 매번 처음 상태로 되돌릴 수 있다
- AI·사용자가 쓴 글과 이름을 HTML에 넣을 때는 `esc()`를 거친다. `t()`가 돌려주는 글도 같다
- taste-skill을 쓰고 impeccable은 쓰지 않는다. 화면을 만드는 작업(Task 7~13)은 시작할 때 taste-skill의 `references/app-screens.md`를 읽는다
- 주석은 영어로, 코드만 보고 알 수 없는 것만 쓴다
- 허브를 띄우는 확인은 HOME을 격리하고 7900 포트를 쓰지 않는다. 상시 허브와 남겨 둔 실행 `mxzntt0a-3900cfcf`를 건드리지 않는다. 프로세스는 자기 PID만 종료한다
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`(부하 때문에 실패하면 `--test-concurrency=6`으로 한 번 더), `npx tsc --noEmit`
- 커밋은 그 작업의 Files에 적은 파일만 이름으로 `git add`한다

## Review Focus

- 권한 요청이 떠 있을 때 `거절` 버튼에 초점을 두고 `Enter`를 누름, 이미지만 붙이고 `Enter`를 누름: 허용으로 보내지 않는다. 앞은 거절, 뒤는 이미지 보내기다 (Task 10)
- 허브를 업그레이드하고 재시작한 직후 대시보드가 먼저 연결됨: 세션이 아직 하나도 없는 목록을 받아도 저장된 이름·순서·대화를 지우지 않는다 (Task 8)
- 세션·도구 이름에 `<b>`, `{n}`, `$&`가 들어 있음: 글자 그대로 나오고 다른 자리의 값이 끼어들지 않는다 (Task 6)
- 휴대폰에서 목록을 보는 동안, 또는 Settings를 연 동안 고른 세션의 답이 옴: 읽은 것으로 치지 않고 안 읽은 수가 올라간다 (Task 9)
- 질문에 답을 쓰거나 한글을 조합하는 중에 언어가 바뀌거나 다른 요청이 옴: 쓰던 글, 커서, 고른 값이 남는다 (Task 10)

## 설계에서 더 정한 것

| 번호 | 정한 것 | 이유 |
|---|---|---|
| D1 | 터미널에서 답한 권한 요청은 Claude Code의 세션 파일(`~/.claude/sessions/<pid>.json`)의 `status`로 알아낸다. `waiting`이었다가 다른 값이 되면 답한 것이다. 설계에 적은 "답·상태를 보내거나 토큰 수가 바뀌면"은 쓰지 않는다 | 채널 서버는 토큰 수를 30초마다 읽는다. 그래서 권한을 요청한 바로 그 메시지의 토큰 수가 요청보다 늦게 도착할 수 있고, 그러면 답하지 않은 요청이 사라진다. `waiting`과 `permission prompt`는 `claude agents --json` 문서에 있는 값이다. 파일 형식은 문서에 없어 Task 5에서 먼저 재 본다 |
| D2 | `waiting_input`과 질문은 같은 파일의 `promptedAt`(사람이 마지막으로 입력한 시각)이 커지면 터미널에서 답한 것으로 본다 | 위와 같다 |
| D3 | 허브가 재시작되면 채널 서버가 답하지 않은 권한 요청을 다시 보낸다. 이때 텔레그램과 알림은 다시 보내지 않는다 | 허브가 보관하는 목록을 기준으로 삼으면, 재시작한 허브에는 목록이 없어 기다리는 요청이 사라진다 |
| D4 | `이미 답함`은 Claude의 권한 요청과 질문에 둔다. Codex 권한 요청에는 두지 않는다 | Codex는 다른 곳에서 답한 것을 어댑터가 알려 준다 |
| D5 | 저장된 이름·순서·대화는 세션이 사라진 지 60초가 지나야 지운다 | 허브가 재시작되면 대시보드는 3초, 세션은 5초 뒤에 다시 연결한다. 지금은 그사이에 모두 지워진다 |
| D6 | 쓰던 글을 대화마다 기억할 때 붙인 이미지도 함께 기억한다 | 글과 같은 이유로 다른 세션에 보내질 수 있다 |
| D7 | 권한 단축키는 입력칸이 비고 붙인 이미지가 없을 때만 듣는다. 초점이 버튼·링크·고르는 칸에 있으면 `Enter`는 그것을 누르는 키다 | 지금은 `Deny`에 초점을 두고 `Enter`를 눌러도 허용된다 |
| D8 | "보고 있는 대화"는 고른 세션이고 대화가 실제로 화면에 보일 때다. 안 읽은 수와 단축키가 이 기준을 쓴다 | 새 틀에서는 고른 채로 다른 화면을 볼 수 있다 |
| D9 | 마크다운 함수는 `js/markdown.js`로 옮기고 세션 화면이 쓴다. `flow.html`의 것은 2번 배포까지 남기고, 두 결과가 같은지 테스트로 묶는다 | `flow.html`은 3번 배포에서 없앤다. 그 안의 테스트 구조를 지금 바꾸지 않는다 |
| D10 | 허브가 대시보드에 보내는 알림(워크플로, agy 오류)은 그 대시보드의 언어로 만들어 보낸다. 대시보드가 연결할 때 자기 언어를 알린다 | 자동일 때 브라우저와 허브 PC의 언어가 다를 수 있다. 문구가 허브와 화면에 두 벌이 되지 않는다 |
| D11 | 대화의 시각은 목업처럼 `14:41`로 적는다. 오늘이 아니면 `12/22`이고, 마우스를 올리면 전체 날짜와 시각이 나온다 | 지금은 "3분 전"이다. 다시 그리지 않아도 된다 |
| D12 | 이미지가 10MB보다 크면 브라우저 창 대신 입력칸 아래에 적는다 | 다른 오류와 같은 자리 |

### 이번에 하지 않는 것

- 흐름 카드, `Waiting for you` 묶음, `Past runs`, 읽기 창, New의 탭과 Routine 시작, 흐름 알림, 흐름이 부른 AI의 카드 숨기기, 사용량의 멈춤 기준 빨간색: 2번 배포
- Routines 편집 화면의 디자인과 언어: 3번 배포. 이번에는 지금 화면이 iframe으로 열린다
- 허브가 만드는 이유·오류 문장의 번역. 메뉴 이름이 든 문장만 새 이름으로 고친다

## 파일 구조

### 허브와 채널

| 파일 | 책임 |
|---|---|
| `src/hub/assets.ts`(새 파일) | `/assets/` 경로 검사와 파일 내주기 |
| `src/shared/language.ts`(새 파일) | 언어 값 읽기, 자동일 때 허브 PC의 언어 |
| `src/shared/hub-text.ts`(새 파일) | 허브가 밖으로 보내는 글의 두 언어 표 |
| `src/channel/terminal-answers.ts`(새 파일) | 답하지 않은 권한 요청 기억, 터미널에서 답한 것 알아내기 |
| `src/hub/server.ts`, `session-manager.ts` | 권한 요청 보관, 기다림이 풀리는 때, 언어 주소 |
| `src/hub/telegram.ts`, `workflows.ts`, `src/shared/workflows.ts` | 문구를 언어에 맞게 |
| `scripts/copy-dashboard.mjs`(새 파일) | 빌드 때 `dist/dashboard`로 복사 |

### 대시보드(`src/dashboard/`)

| 파일 | 책임 | 지금 코드에서 옮기는 것 |
|---|---|---|
| `index.html` | 뼈대, 파일을 읽지 못했을 때의 안내 | `<body>`의 고정된 부분 |
| `css/tokens.css`, `base.css` | 글꼴·색·크기 변수, 버튼·입력칸·탭·스위치 | |
| `css/layout.css`, `list.css`, `chat.css`, `rail.css`, `pages.css` | 틀과 폭, 목록, 대화와 답하는 자리와 마크다운, 오른쪽 칸, New·Settings·로그인 | |
| `fonts/` | 글꼴 네 파일과 라이선스 세 파일 | |
| `js/boot.js`, `main.js` | 시작, 모듈 연결 | 파일 끝의 시작 코드 |
| `js/state.js` | `state`, 브라우저 저장 | `saveMessages` ~ `pruneSessionData` |
| `js/dom.js` | 바뀐 것만 다시 그리는 함수 | |
| `js/render.js` | 화면 부분의 이름과 다시 그리기 | |
| `js/text.js`, `markdown.js`, `format.js` | 글자 처리, 마크다운, 숫자·시각 | `esc` ~ `linkify`, `flow.html`의 `renderMarkdown` 묶음, `formatTokens`·`formatDuration` |
| `js/strings.js`, `i18n.js` | 문구 표, 언어 고르기 | |
| `js/socket.js`, `login.js`, `theme.js`, `views.js` | 연결, 토큰, 테마, 가운데에 열리는 화면과 폭 | `connect`, `checkAuth`, `toggleTheme`, `showView`·`applyFlowFeature` |
| `js/waiting.js` | 세션이 무엇을 언제부터 기다리는지 | |
| `js/sessions.js` | 목록의 줄, 이름, 순서, 닫기 | `renderSessions` ~ `reorderSessions`, `onCloseClick` |
| `js/conversation.js`, `composer.js`, `mentions.js`, `commands.js` | 대화, 입력칸과 이미지, 언급, `/compact`·`/clear` | `renderMessages`, `sendMessage`, `buildRouting` 묶음, `pressControl` |
| `js/permissions.js`, `questions.js`, `dock.js` | 권한 요청, 질문, 답하는 자리와 단축키 | "Permission relay", "Questions" 묶음 |
| `js/notifications.js`, `usage.js`, `workflows.js`, `context.js` | 오른쪽 칸 | `renderNotifications`·`flashTitle`, `renderUsagePanel`, `renderWorkflows`, 토큰 칩의 계산 |
| `js/new.js`, `settings.js`, `settings-notify.js` | New, Settings의 앞 두 탭, 뒤 두 탭 | "+" 창, "Settings screen" 묶음 |

## 작업 순서

1 → 2 → 3, 4 → 5, 6 → 7 → 8 → 9 → 10 → 11 → 12 → 13 → 14다. 2는 1과 같은 파일(`server.ts`)을 고치므로 차례로 한다. 6은 1~5와 동시에 할 수 있다. 8~13은 모두 `index.html`과 `main.js`에 자기 부분을 더하므로 차례로 한다.

---

### Task 1: 허브가 화면 파일을 내주기, 글꼴, 빌드

의존: 없음

**Files:**
- Create: `src/hub/assets.ts`, `scripts/copy-dashboard.mjs`, `src/dashboard/fonts/`(아래 일곱 파일), `test/hub-assets.test.ts`(포트 7946)
- Modify: `src/hub/server.ts`(`handleHttp`, `serveDashboard`, 생성자 options), `package.json`(`build`, `files`, devDependencies)

**Interfaces:**
- Produces:
  - `assetName(pathname: string): string | null`. `/assets/js/main.js` → `js/main.js`. 규칙은 `/^(css|js|fonts)\/[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*\.(css|js|woff2|txt)$/` 하나이고, 풀어 읽지(decode) 않는다. 맞지 않으면 `null`
  - `serveAsset(req: IncomingMessage, res: ServerResponse, dir: string | undefined, name: string): void`
  - `HubServer` options의 `dashboardDir?: string`(테스트용). 없으면 `dashboardDirs()` 가운데 `index.html`이 있는 첫 폴더. `/`와 `/assets/`는 늘 같은 폴더를 쓴다
- 규칙:
  - `GET /assets/…`은 로그인 전에도 준다. 다른 출처 검사(`isCrossOrigin`) 뒤, 인증 검사 앞에 둔다
  - 200: 확장자에 맞는 `Content-Type`(글자 파일은 `charset=utf-8`, 글꼴은 `font/woff2`), `X-Content-Type-Options: nosniff`, `Cache-Control: no-cache`, 내용으로 만든 `ETag`. `If-None-Match`가 같으면 304
  - 이름이 맞지 않거나 파일이 없으면 404. 파일은 `containedRealPath(dir, name, { mustExist: true })`로 찾는다. `/`에도 `Cache-Control: no-cache`를 붙인다
- 글꼴: 임시 폴더에서 `npm pack`으로 받아 풀고 아래 파일만 옮긴다. 셋 다 OFL 1.1이다

| 패키지 | 옮길 파일 → `src/dashboard/fonts/` | 크기 |
|---|---|---|
| `pretendard@1.3.9` | `dist/web/static/woff2-subset/Pretendard-Regular.subset.woff2` → `Pretendard-Regular.woff2` | 267,096 |
| | `dist/web/static/woff2-subset/Pretendard-Bold.subset.woff2` → `Pretendard-Bold.woff2` | 270,784 |
| | `dist/LICENSE.txt` → `Pretendard-LICENSE.txt` | 4,419 |
| `@fontsource-variable/public-sans@5.3.1` | `files/public-sans-latin-wght-normal.woff2` → `PublicSans.woff2`, `LICENSE` → `PublicSans-LICENSE.txt` | 26,832 |
| `@fontsource-variable/jetbrains-mono@5.3.1` | `files/jetbrains-mono-latin-wght-normal.woff2` → `JetBrainsMono.woff2`, `LICENSE` → `JetBrainsMono-LICENSE.txt` | 40,404 |

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('dashboard files are served before login and checked again on every load', async () => {
  const url = BASE + '/assets/js/main.js';
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  assert.equal(await first.text(), 'export const a = 1;');
  const again = await fetch(url, { headers: { 'If-None-Match': first.headers.get('etag')! } });
  assert.equal(again.status, 304);
  fs.writeFileSync(path.join(dir, 'js', 'main.js'), 'export const a = 2;');
  assert.equal(await (await fetch(url, { headers: { 'If-None-Match': first.headers.get('etag')! } })).text(), 'export const a = 2;');
});

test('nothing outside the three folders is served', () => {
  for (const bad of ['/assets/', '/assets/index.html', '/assets/js/', '/assets/js/../index.html', '/assets/js/%2e%2e/index.html',
    '/assets/js/..%5cindex.html', '/assets/js/sub/a.js', '/assets/js/a.js.map', '/assets/js/.a.js', '/assets/js/a.js::$DATA', '/assets/data/a.js']) {
    assert.equal(assetName(bad), null, bad);
  }
  assert.equal(assetName('/assets/fonts/Pretendard-Regular.woff2'), 'fonts/Pretendard-Regular.woff2');
});
```

  - 없는 파일은 404, 다른 출처의 `Origin`은 403, 폴더 밖을 가리키는 링크(junction)는 404
  - `'the build copies every dashboard file'`: 임시 폴더에 `scripts/copy-dashboard.mjs <from> <to>`를 돌리면 하위 폴더까지 같고 `old.html`만 빠지며, 전에 있던 파일은 남지 않는다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `assets.js`를 찾지 못해 FAIL
- [ ] **Step 3: 구현.** `build`는 `tsup && node scripts/copy-dashboard.mjs`(인자가 없으면 `src/dashboard` → `dist/dashboard`). `files`에서 `src/dashboard/index.html`을 뺀다. `dist`에 모두 들어 있고, 하나만 남기면 짝이 맞지 않는 화면이 된다. `npm i -D happy-dom@21.0.4`
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `test/hub-flow-gate.test.ts` PASS. `npm run build && npm pack --dry-run`에 `dist/dashboard/fonts/` 일곱 파일이 있다
- [ ] **Step 5: 커밋.** `git commit -m "feat(hub): serve the dashboard's css, js and fonts"`

### Task 2: 언어 설정을 허브에 저장하고 알리기

의존: Task 1

**Files:**
- Create: `src/shared/language.ts`, `test/hub-language.test.ts`(포트 7947)
- Modify: `src/hub/server.ts`, `src/shared/types.ts`(`AppConfig.language?: unknown`, `ChannelMessage`), `test/isolate-home.ts`

**Interfaces:**
- Produces(`language.ts`):

```ts
export type Language = 'ko' | 'en';
export type LanguageSetting = 'auto' | Language;
export const system = { locale: (): string => Intl.DateTimeFormat().resolvedOptions().locale };
export function readLanguageSetting(value: unknown): LanguageSetting; // anything else is 'auto'
export function hubLanguage(setting: LanguageSetting): Language;      // 'auto': Korean when system.locale() is ko or ko-*, else English
```

- Produces(허브):
  - `GET /api/language` → `{ language: LanguageSetting }`, `POST /api/language` 본문 `{ language }` → `{ ok: true }`. 로그인한 대시보드면 원격에서도 된다. 셋 밖의 값은 400 `Invalid language`, `config.json`을 읽지 못하면 지금의 다른 저장처럼 409
  - `{ type: 'language'; setting: LanguageSetting }`: 허브 → 대시보드. 연결하면 가장 먼저(`sessions_list` 앞) 보내고, 바뀌면 모두에게 보낸다
  - `{ type: 'dashboard_language'; language: Language }`: 대시보드 → 허브. `dashboardSocketInfo`에 `language`로 적는다. 오기 전에는 허브의 언어다
  - `HubServer`의 `private language(): Language`(지금 설정으로 매번 계산)

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('the language is saved, sent first to a new dashboard and pushed to the open ones', async () => {
  const open = await dashboard();
  assert.deepEqual(open.inbox[0], { type: 'language', setting: 'auto' });
  assert.equal((await post('/api/language', { language: 'ko' })).status, 200);
  assert.deepEqual(await open.next('language'), { type: 'language', setting: 'ko' });
  assert.equal(readConfigFile().language, 'ko');
  assert.deepEqual((await dashboard()).inbox[0], { type: 'language', setting: 'ko' });
});
```

  - `'only the three known values are saved'`: `'fr'`, `''`, `null`, `{}`은 400이고 파일이 그대로다. 토큰이 없으면 401
  - `'a hand-written language that is not known counts as auto'`: `readLanguageSetting('Korean')`은 `'auto'`
  - `'auto follows the PC'`: `system.locale`을 `ko-KR`·`ko`·`en-US`·`kok-IN`으로 바꾸면 차례로 ko, ko, en, en
- [ ] **Step 2: 실행해 실패 확인.** Expected: 첫 메시지가 `sessions_list`라 FAIL
- [ ] **Step 3: 구현.** `isolate-home.ts`에서 `system.locale = () => 'en-US'`로 고정한다. 이 PC가 한국어라 그대로 두면 영어 문구를 확인하는 지금 테스트가 모두 바뀐다. `language.ts`는 홈 폴더를 읽는 모듈(`constants.ts`, `config.ts`)을 불러오면 안 된다
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `test/hub-flow-gate.test.ts`, `test/isolation.test.ts` PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(hub): keep the display language in the hub"`

### Task 3: 허브가 보내는 글을 두 언어로

의존: Task 2

**Files:**
- Create: `src/shared/hub-text.ts`, `test/hub-text.test.ts`
- Modify: `src/hub/telegram.ts`, `src/hub/workflows.ts`(`workflowNotice`), `src/hub/server.ts`, `src/shared/workflows.ts`(`formatDuration`)
- Test: `test/hub-workflows-book.test.ts`, `test/hub-questions.test.ts`, `test/hub-agy.test.ts`, 텔레그램 테스트 파일들

**Interfaces:**
- Consumes: `Language`, `hubLanguage`, `dashboardSocketInfo.language`
- Produces:
  - `HUB_TEXT: Record<string, readonly [ko: string, en: string]>`(문구 표의 "허브가 밖으로 보내는 글" 그대로), `type HubTextKey`, `hubText(language: Language, key: HubTextKey, params?: Record<string, string | number>): string`. 값은 한 번만 바꿔 넣는다(넣은 값 안의 `{n}`은 그대로)
  - `new TelegramBot(config, language: () => Language = () => 'en')`
  - `workflowNotice(event: WorkflowEvent, language: Language)`, `formatDuration(ms: unknown, language: Language = 'en')`. CLI는 영어 그대로다
  - `HubServer`의 `private broadcastNotice(sessionId: string, level: NotifyLevel, text: (language: Language) => { title: string; message: string }): void`: 대시보드마다 그 언어로 `notification`을 보낸다(D10). 워크플로 알림과 agy 오류가 쓴다. Claude가 직접 보낸 `notify`의 제목과 내용은 바꾸지 않는다
- 텔레그램의 이모지, 굵은 글씨, 버튼의 `callback_data`는 그대로다. 언어를 바꾼 뒤에 고쳐 쓰는 메시지는 새 언어로 나와도 된다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('every hub text has both languages with the same parameters', () => {
  const names = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const [key, [ko, en]] of Object.entries(HUB_TEXT)) {
    assert.ok(ko.trim() && en.trim(), key);
    assert.deepEqual(names(ko), names(en), key);
  }
});

test('a value is put in as it is', () => {
  assert.equal(hubText('en', 'workflowDone', { name: '$& {n} <b>' }), 'Workflow done: $& {n} <b>');
});
```

  - `'each dashboard gets a workflow notice in its own language'`: 두 대시보드가 `dashboard_language`로 ko와 en을 보낸 뒤 워크플로가 끝나면 제목이 `워크플로 완료: review`와 `Workflow done: review`다. 데스크톱·Webhook에는 허브의 언어로 한 번 나간다
  - `'the bot speaks the language of the hub'`: ko로 만든 봇에서 권한 요청 버튼이 `✅ 허용`·`❌ 거절`, 세션이 없을 때 `연결된 세션이 없습니다.`, 질문의 답장 안내가 `이 메시지에 답장으로 답을 써 주세요.`
  - `telegram.ts`에 표에 있는 영어 문구가 직접 적혀 있지 않다(파일을 읽어 확인)
- [ ] **Step 2: 실행해 실패 확인.** Expected: `hub-text.js`가 없어 FAIL
- [ ] **Step 3: 구현.** `/api/telegram/test`의 문구도 `hubText`로 바꾼다. 영어 문구가 표에서 바뀐 곳(`Not delivered` 뒤의 이유, `…(truncated)` 등)은 지금 테스트의 기대값을 표에 맞춘다
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `grep -l TelegramBot test/*.ts`로 나온 파일 모두 PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(hub): send notifications and Telegram messages in Korean or English"`

### Task 4: 허브가 기다리는 것을 기억하고 내리기

의존: Task 2

**Files:**
- Modify: `src/hub/server.ts`, `src/hub/session-manager.ts`, `src/shared/types.ts`, `src/shared/constants.ts`(`HUB_FEATURES`에 `'terminal_answers'`), `src/hub/telegram.ts`(`finalHtml`)
- Create: `test/hub-waiting.test.ts`(포트 7948)
- Test: `test/hub-permission-choices.test.ts`, `test/session-manager.test.ts`, `test/hub-questions.test.ts`

**Interfaces:**
- Produces(`types.ts`):

```ts
export interface PendingPermission { // replaces PendingChoiceRequest
  sessionId: string; requestId: string; toolName: string; description: string; inputPreview: string; timestamp: number;
  choices?: PermissionChoice[]; // Codex only
}
// SessionInfo:                waitingSince?: number        set by the hub while status is waiting_input
// QuestionState:              + 'dismissed'
// permission_request:         + restored?: true            the channel server sent it again after a reconnect
// permission_resolved.state:  + 'dismissed'
// new messages:
//   { type: 'permission_dismiss'; sessionId; requestId }   dashboard -> hub
//   { type: 'question_dismiss'; sessionId; requestId }     dashboard -> hub
//   { type: 'terminal_prompt'; sessionId }                 channel -> hub: the person typed in the terminal
```

- 규칙:
  - 허브는 Claude와 Codex의 권한 요청을 한 목록에 두고 `permission_pending`으로 모두 보낸다. 세션 연결이 끊기면 `expired`로 내린다
  - 대시보드나 텔레그램의 허용·거절이 세션에 전달되면 목록에서 빼고 `permission_response`를 모든 대시보드에 보낸다. 목록에 없는 요청의 답도 지금처럼 세션에 전달한다. 실수로 치운 요청에 알림이나 텔레그램에서 답할 수 있다
  - 채널이 보낸 `permission_resolved`는 Claude 요청에도 적용한다. `permission_dismiss`는 `choices`가 없는 요청만 빼고 `dismissed`로 알린다. 세션에는 아무것도 보내지 않는다
  - `restored` 요청이 목록에 있으면 무시하고, 없으면 넣고 `restored`를 붙여 대시보드에 보낸다. 텔레그램에는 보내지 않는다
  - `question_dismiss`는 질문을 빼고 `dismissed`로 알린다. 보내는 중인 질문은 그대로 둔다
  - `waitingSince`는 `waiting_input`이 된 때이고 다른 상태가 되면 없앤다. 같은 세션이 다시 등록해도 이어진다
  - `waiting_input`인 세션은 메시지·이미지가 전달되거나(대시보드, 텔레그램, `/api/send`), 질문을 치우거나, `terminal_prompt`가 오면 `working`으로 바꾼다. 지금 `resumeAfterAnswers`의 조건(Codex 제외, 남은 질문이 있으면 그대로)을 함께 쓴다
  - `terminal_prompt`는 열린 질문을 `closed`로 닫는다. 대시보드에서 메시지를 보낸 것과 같다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a Claude permission request survives a reload and leaves every dashboard once answered', async () => {
  const claude = await channel('s1');
  claude.send({ type: 'permission_request', sessionId: 's1', requestId: 'r1', toolName: 'Bash', description: 'list', inputPreview: '{"command":"ls"}', timestamp: 1000 });
  const a = await dashboard();
  const b = await dashboard();
  assert.deepEqual((await b.next('permission_pending')).requests.map((r: any) => [r.requestId, r.timestamp]), [['r1', 1000]]);
  a.send({ type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow' });
  assert.equal((await claude.next('permission_response')).behavior, 'allow');
  assert.equal((await b.next('permission_response')).behavior, 'allow');
  assert.deepEqual((await (await dashboard()).next('permission_pending')).requests, []);
});
```

  - `'dismissing sends nothing to the session and keeps the answer usable'`: `permission_dismiss` → 두 대시보드가 `dismissed`를 받고 세션은 아무것도 받지 않는다. 그 뒤 온 `allow`는 세션에 전달된다. Codex 요청의 `permission_dismiss`는 무시된다
  - `'a request sent again is not announced twice'`: `restored` 두 번이면 대시보드에는 한 번, 텔레그램에는 0번
  - `'a message, an image or typing in the terminal ends waiting_input'`: 길마다 `session_updated`의 `status`가 `working`이고 `waitingSince`가 없다. Codex 세션은 그대로다
  - `'typing in the terminal closes open questions but not one being answered'`
  - `session-manager`: `waiting_input`이 되면 `waitingSince`가 생기고, 같은 상태가 또 와도 바뀌지 않는다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `permission_pending.requests`가 비어 있어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** 위 파일들과 `test/hub-codex.test.ts`, `test/hub-message-source.test.ts` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋.** `git commit -m "feat(hub): keep permission requests and drop them once answered"`

### Task 5: 터미널에서 답한 것 알아내기

의존: Task 4

**Files:**
- Create: `src/channel/terminal-answers.ts`, `test/terminal-answers.test.ts`
- Modify: `src/channel/server.ts`

**Interfaces:**
- Consumes: `PendingPermission`, `terminal_prompt`, `restored`, `hubClient.supports('terminal_answers')`, `readSessionRecords`·`claudeConfigDir`(`peer-name.ts`)
- Produces:

```ts
export interface SessionActivity { status?: string; promptedAt?: number }
export function readSessionActivity(env?: NodeJS.ProcessEnv): SessionActivity | null; // same record as readPeerName finds; null when missing or unreadable
export class TerminalAnswers {
  constructor(hub: { supports(feature: string): boolean; send(msg: ChannelMessage): unknown }, sessionId: string);
  requested(request: PendingPermission): void; // sends permission_request and remembers it
  answered(requestId: string): void;           // the hub delivered a verdict
  delivered(): void;                           // a message or an answer from the hub went into the session
  observe(activity: SessionActivity | null): void;
  resend(): void;                              // hub_info arrived: send what is still open, with restored: true
}
```

- 규칙:
  - `waiting`을 한 번 본 요청은 `status`가 다른 값이 되면 `permission_resolved`(`resolved`)로 알리고 잊는다. `waiting`을 보기 전의 `busy`·`idle`로는 내리지 않는다. `null`이나 `status`가 없는 값은 아무것도 바꾸지 않는다
  - `promptedAt`이 전보다 커지면 `terminal_prompt`를 보낸다. 처음 읽은 값은 기준으로만 쓴다. 그사이 `delivered()`가 있었으면 한 번은 보내지 않는다. 채널로 들어온 메시지를 사람이 쓴 것으로 잘못 보면 열린 질문이 닫힌다
  - 허브가 `terminal_answers`를 모르면(옛 허브) `permission_request`만 보낸다
  - 읽는 간격은 2초(`POLL_MS`)이고, 답하지 않은 요청이 있는 동안은 0.5초다

- [ ] **Step 1: 실제 세션으로 재 보기.** 지휘하는 세션이 직접 한다(서브에이전트에게 맡기지 않는다). 스크래치패드의 스크립트로 `~/.claude/sessions/<pid>.json`의 `status`·`waitingFor`·`promptedAt`이 바뀔 때마다 시각과 함께 찍는다. 신뢰된 폴더에서 새 창으로 `claude --permission-mode default --dangerously-load-development-channels server:claude-alarm`을 열어 아래를 한 번씩 한다. 결과는 볼트 설계 문서의 "빌더에게 남기는 것" 아래에 적는다

| 해 볼 것 | 예상 | 다르면 |
|---|---|---|
| 가. Bash 권한 요청을 터미널에서 허용, 거절 | 기다리는 동안 `waiting`, 답하면 곧 다른 값 | 권한 요청을 저절로 내리는 규칙을 빼고 `이미 답함`만 둔다 |
| 나. 앞에서 도는 서브에이전트의 권한 요청 | 가와 같음 | `waiting`이 되지 않으면 그대로 둔다. 규칙이 내리지 않으므로 안전하다 |
| 다. 백그라운드 서브에이전트의 요청을 둔 채 본 세션에 말을 걸기 | 답하기 전에는 `waiting`이 풀리지 않음 | 풀리면 가와 같이 규칙을 뺀다 |
| 라. 터미널에 입력, 대시보드에서 메시지 보내기 | `promptedAt`은 터미널 입력에만 커짐 | 둘 다 커지면 계획대로 `delivered()`로 거른다. 터미널 입력에도 그대로면 `terminal_prompt`를 만들지 않는다 |

- [ ] **Step 2: 실패하는 테스트 작성**

```ts
test('a request answered in the terminal is reported once the session stops waiting', () => {
  const { sent, answers } = setup();
  answers.requested(request('r1'));
  answers.observe({ status: 'busy' }); // read before the prompt is on screen
  answers.observe({ status: 'waiting' });
  answers.observe(null);
  assert.deepEqual(sent.map((m) => m.type), ['permission_request']);
  answers.observe({ status: 'busy' });
  answers.observe({ status: 'busy' });
  assert.deepEqual(sent.slice(1), [{ type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'resolved' }]);
});

test('typing in the terminal is told apart from a message the hub delivered', () => {
  const { sent, answers } = setup();
  answers.observe({ status: 'idle', promptedAt: 100 });
  answers.delivered();
  answers.observe({ status: 'busy', promptedAt: 200 });
  assert.deepEqual(sent, []);
  answers.observe({ status: 'busy', promptedAt: 300 });
  assert.deepEqual(sent, [{ type: 'terminal_prompt', sessionId: 's1' }]);
});
```

  - `'after a reconnect only the open requests are sent again, marked as restored'`: 셋 가운데 하나는 `answered`, 하나는 터미널에서 답함 → `resend()`는 하나만, 처음 `timestamp` 그대로
  - `'an older hub gets permission requests only'`
  - `readSessionActivity`: 메시징 소켓, 세션 id 순으로 찾는다. 파일이 깨졌거나 `status`가 글자가 아니면 그 값만 뺀다
- [ ] **Step 3: 실행해 실패 확인.** Expected: 모듈이 없어 FAIL
- [ ] **Step 4: 구현**
- [ ] **Step 5: 실행해 통과 확인.** 위 파일과 `test/channel-status.test.ts`, `test/channel-ask.test.ts` PASS
- [ ] **Step 6: 커밋.** `git commit -m "feat(channel): tell the hub when a request was answered in the terminal"`

### Task 6: 함께 쓰는 함수, 문구, 마크다운

의존: 없음(1~5와 동시에 할 수 있다)

**Files:**
- Create: `src/dashboard/js/`의 `state.js`, `text.js`, `markdown.js`, `format.js`, `strings.js`, `i18n.js`, `test/dashboard-text.test.ts`, `test/dashboard-markdown.test.ts`
- Test: `test/dashboard-links.test.ts`(`index.html` 부분을 `js/markdown.js`로 바꾼다), `test/dashboard-flow-markdown.test.ts`(입력 목록을 `test/helpers/markdown-cases.ts`로 뺀다)

**Interfaces:**
- Produces:

```js
// state.js   every value that changes lives here
export const state;              // the fields of the old state object, plus the ones below
export function resetState();    // back to the values of a fresh page
// language: 'ko'|'en', languageSetting: 'auto'|'ko'|'en', connected: boolean, view: 'chat'|'new'|'routines'|'settings',
// pane: 'list'|'main', railOpen: boolean, unseenNotifications: number, drafts: { [sessionId]: { text, image } }
export function loadStored(); export function saveMessages(); export function saveSessionMeta();

// text.js
export function esc(value);      // & < > " ' ; safe in text and in attributes
export function stripMarkdown(s); export function readableUrl(url); export function linkify(text, keep);

// markdown.js
export function renderMarkdown(text); export function inlineMarkdown(text);

// format.js   now is always a parameter
export function formatTokens(n); export function formatDuration(ms); export function formatClock(ms);
export function agoText(ms, now); export function waitingText(since, now);  // '2분째' / '2m'
export function messageTime(at, now);  // { text: '14:41' or '12/22', title: full date and time in the current language }

// i18n.js
export function t(key, params = {}); // plain text; the caller escapes it. Throws on an unknown key
export function resolveLanguage(setting, browserLanguage); // 'auto': 'ko' for ko or ko-*, else 'en'
export function setLanguageSetting(setting);               // sets state and <html lang>; returns true when the language changed
export function applyLanguage(root);                       // data-t (text), data-t-title, data-t-label (aria-label), data-t-placeholder
```

- 규칙:
  - `strings.js`는 `export const STRINGS = { 'app.connected': ['허브에 연결됨', 'Connected to the hub'], … }` 하나다. 문구 표에서 그대로 옮긴다
  - `markdown.js`는 `flow.html`의 `inlineMarkdown` ~ `renderMarkdown`을 그대로 옮기고 파일 링크만 더한다(D9)
  - 파일 링크: `[이름](file:///경로#L줄)`은 `<span class="fref" title="경로">…</span>`이 된다. 경로는 `%`를 풀고 `esc`한다(풀 수 없으면 그대로). 보이는 글은 `파일이름:46`, 범위는 `파일이름:10-20`, 줄이 없으면 `파일이름`이다. 링크의 이름(백틱은 뺀 글자)이 파일 이름이거나 `파일이름:숫자`로 시작하면 이름을 따로 붙이지 않고, 다르면 이름을 앞에 두고 한 칸 띄워 붙인다. 꺾쇠나 따옴표가 든 이름도 글자로만 나온다. 대괄호 없이 적은 `file:///`은 글자 그대로다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('file links show the name and the line and cannot be followed', () => {
  const span = (title: string, text: string) => '<p><span class="fref" title="' + title + '">' + text + '</span></p>';
  const P = 'C:/w/src/engine.ts';
  assert.equal(renderMarkdown('[engine.ts](file:///C:/w/src/engine.ts#L46)'), span(P, 'engine.ts:46'));
  assert.equal(renderMarkdown('[engine.ts:10](file:///C:/w/src/engine.ts#L10-L20)'), span(P, 'engine.ts:10-20'));
  assert.equal(renderMarkdown('[정지 처리](file:///C:/w/src/engine.ts#L46)'), span(P, '정지 처리 engine.ts:46'));
  assert.equal(renderMarkdown('[a](file:///C:/w/%EC%84%A4%EA%B3%84.md)'), span('C:/w/설계.md', 'a 설계.md'));
  assert.doesNotMatch(renderMarkdown('[x](file:///C:/"onmouseover="alert(1).md)'), /"onmouseover/);
});

test('values are put in once and as they are', () => {
  setLanguageSetting('en');
  assert.equal(t('row.waitPermission', { tool: '{tool} $& <b>' }), 'Permission: {tool} $& <b>');
  assert.throws(() => t('row.nothing'));
});

test('every screen text has both languages with the same parameters', () => { /* same check as HUB_TEXT in test/hub-text.test.ts, on STRINGS */ });
```

  - `'the session markdown equals the Flow page'`: `markdown-cases.ts`의 모든 입력에서 `js/markdown.js`와 `flow.html`의 결과가 같다(`file:///` 링크가 든 입력은 뺀다). 허용한 태그만 나오는지 보는 지금 검사에 `<span class="fref" title="…">` 하나를 더해 같은 입력에 돌린다
  - `dashboard-links`의 지금 기대값 가운데 달라지는 것: `*기울임*`은 글자 그대로, `# 제목`은 `<h1>`, 문단은 `<p>`로 감싸고 코드 안의 줄 바꿈은 `\n`이다. 링크 규칙 목록(`LINK_CASES`)과 속도 테스트는 그대로 통과한다
  - `resolveLanguage`: `auto`와 `ko-KR`·`en-US`·`ja`·`undefined` → ko, en, en, en
  - `messageTime`: 같은 날, 어제, 자정 직전과 직후
  - `'nothing touches the page while it loads'`: `js/`의 모든 파일(`boot.js` 제외)을 전역 `document` 없이 불러와도 오류가 없다. 뒤 작업이 파일을 더해도 이 테스트가 본다
- [ ] **Step 2: 실행해 실패 확인.** Expected: 모듈이 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** 위 파일들 PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(dashboard): add shared text, markdown and language modules"`

### Task 7: 새 틀, 디자인, 로그인, 연결 상태

의존: Task 1, 2, 6

**Files:**
- Move: `src/dashboard/index.html` → `src/dashboard/old.html`(`git mv`). 이 파일을 읽던 테스트의 경로만 `old.html`로 바꾼다
- Create: 새 `index.html`, `css/tokens.css`·`base.css`·`layout.css`·`pages.css`, `js/boot.js`·`main.js`·`dom.js`·`render.js`·`socket.js`·`login.js`·`theme.js`·`views.js`, `DESIGN.md`, `test/helpers/dashboard.ts`, `test/dashboard-shell.test.ts`

**Interfaces:**
- Produces:

```js
// dom.js
export function $(selector); export function setText(el, text);   // writes only when it differs
export function keyed(container, items, { key, html, busy });
//   One child per key(item). A child is replaced only when html(item) gives other markup than last time and busy(child) is not true;
//   a child already in the right place is never moved. Markup holds no relative time: put data-ago or data-wait instead.
export function refreshTimes(root, now); // fills [data-ago] and [data-wait]; also called by keyed for new children and by a 30 s timer

// render.js
export function register(name, draw); export function refresh(...names); export function refreshAll(); // refreshAll after a language change

// socket.js
export function connect(); export function send(message); // false when not connected: nothing was sent
export function on(type, handler);                        // several handlers per type, called in the order they were added

// views.js
export function openView(name);        // 'new' | 'routines' | 'settings'; false when the Routines page keeps an unsaved edit
export function closeView();           // the × button: back to the conversation, on a phone to the list
export function showConversation();    // a row was picked: leaves an open view, on a phone shows the conversation
export function conversationVisible(); // D8: view is chat, and not hidden by the list or by the opened right column
export function onView(name, opened);  // called each time that view opens

// main.js
export function start();
```

- Produces(테스트, `test/helpers/dashboard.ts`): happy-dom에 `index.html`의 `<body>`를 넣고 `WebSocket`·`fetch`를 가짜로 바꾼 뒤 `start()`를 부른다

```ts
export function openDashboard(options?: {
  language?: 'ko' | 'en'; browser?: string; width?: number; features?: string[]; sessions?: object[]; storage?: Record<string, unknown>;
}): Promise<{
  window: any; document: any; state: any; $(selector: string): any; text(selector: string): string;
  receive(message: object): Promise<void>; sent: any[]; drop(): Promise<void>; reconnect(): Promise<void>;
  calls: { method: string; url: string; body?: any }[]; reply(route: string, answer: () => { status?: number; body?: unknown }): void;
  click(target: any): Promise<void>; type(target: any, text: string): void;
  key(name: string, init?: object): Promise<boolean>; // on the focused element; true when the page took it
}>;
export function session(over?: object): object; // { id: 's1', name: 'app', status: 'idle', agentKind: 'claude', isLocal: true, … }
```

- 규칙:
  - `index.html`에는 고정된 구조와 `data-t` 표시만 둔다. 구역은 `#side`(로고, `#newButton`, `#sessionsList`, 접힌 폭의 사용량, 맨 아래 줄), `#chatView`(`#chatHead`, `#messagesList`, `#dock`), `#newView`, `#routinesView`, `#settingsView`, `#rail`, `#loginView`다. 뒤 작업이 자기 구역 안을 채운다
  - 테스트가 쓰는 이름: 로고 `#logo`(`data-on`), 끊긴 글 `#lost`, 버튼 `#newButton`·`#routinesButton`·`#settingsButton`·`#themeButton`·`#railOpen`·`#back`, 화면의 × `[data-close]`, 세션 줄 `[data-id]`, 입력칸 `#msgInput`, 권한 버튼 `.perm-allow`·`.perm-deny`(`data-req-id`), 언어 `#language`, 사용량 `.usage`
  - 스크립트는 `<script type="module" src="/assets/js/boot.js">` 하나이고, 스타일시트와 스크립트에 모두 `onerror`를 건다. 어느 하나라도 읽지 못하면 화면 대신 재시작 안내(문구 표 머리말)를 보인다. 이 함수와 안내의 모양은 `index.html` 안에 직접 쓰고, 파일들보다 앞에 둔다
  - 폭: 1180px 초과는 세 칸, 721~1180px은 목록과 가운데(오른쪽 칸은 `#railOpen`으로 열고 그 칸의 ×로 닫음), 720px 이하는 목록과 가운데가 번갈아 나온다. 목업의 `@container`를 `@media`로 바꾼다
  - 열려 있는 화면의 버튼에 `aria-current="page"`를 붙인다. `#routinesButton`은 허브가 `flow`를 알린 대시보드에만 나온다
  - 로고: `state.connected`면 노란색으로 채우고, 아니면 테두리만 남기고 `app.disconnected`를 보인다. 깜빡이지 않고, 상태는 `role="status"`로도 알린다. 연결되기 전 첫 1초는 끊긴 글을 보이지 않는다
  - 다시 연결하기 3초, 401이면 로그인 화면으로 가는 것, 테마 저장은 지금과 같다. 로그인 화면은 브라우저 언어를 따른다
  - `language` 메시지를 받으면 `setLanguageSetting` → `applyLanguage(document)` → `refreshAll()` 순으로 부르고 `dashboard_language`로 답한다. 입력칸은 새로 만들지 않는다
  - `DESIGN.md`: 색 변수의 이름·값·뜻(두 테마), 글꼴과 크기, 간격, 줄·버튼·탭·스위치·답하는 자리의 모양, "하지 않는 것"(색 띠 카드, 같은 상자 격자, 아이콘으로 단계 나타내기, 장식용 노란색)을 표로 적는다. 앞부분은 `C:/workspace/design/README.md`가 정한 YAML 형식이다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('the logo is the connection light', async () => {
  const page = await openDashboard({ language: 'ko' });
  assert.equal(page.$('#logo').dataset.on, 'true');
  assert.equal(page.$('#lost').hidden, true);
  await page.drop();
  assert.equal(page.$('#logo').dataset.on, 'false');
  assert.equal(page.text('#lost'), '연결 끊김');
});

test('keyed keeps the nodes that did not change', () => {
  const draw = (items: [string, string][]) => keyed(box, items, { key: (i: any) => i[0], html: (i: any) => '<p>' + i[1] + '</p>' });
  draw([['a', '1'], ['b', '2']]);
  const [a, b] = box.children;
  draw([['c', '0'], ['a', '1'], ['b', '3']]);
  assert.equal(box.children[1], a);
  assert.notEqual(box.children[2], b);
  assert.deepEqual([...box.children].map((n: any) => n.textContent), ['0', '1', '3']);
});
```

  - `'a language change keeps what is being typed'`: 입력칸에 글을 쓰고 커서를 가운데 둔 채 `language`를 받으면 같은 요소, 같은 글, 같은 커서이고 버튼 글만 바뀐다
  - `'the hub language wins over the browser, except on the login screen'`, `'auto follows the browser and tells the hub'`(보낸 것에 `dashboard_language`)
  - `'a wrong token stays on the login screen'`, `'a refused socket with a valid login does not ask for the token'`
  - `'× goes back to the conversation, on a phone to the list'`(폭 1440, 390)
  - `'every file has a fallback'`: `index.html`의 모든 `<link rel="stylesheet">`와 `<script src>`에 `onerror`가 있고, 안내에 두 언어와 두 명령이 있으며, 외부 주소가 없다
  - `css/`의 모든 파일에 `http`로 시작하는 `url()`과 `gradient`가 없다(긴 답의 끝을 흐리는 것은 2번 배포에서 더한다)
- [ ] **Step 2: 실행해 실패 확인.** Expected: `main.js`가 없어 FAIL
- [ ] **Step 3: 구현.** `main.js`는 뒤 작업이 더할 모듈을 아직 부르지 않는다. 빈 구역이 있어도 오류가 없어야 한다
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS(옛 테스트는 `old.html`로 그대로 통과한다)
- [ ] **Step 5: 브라우저로 확인.** 격리한 허브에서 1440·1024·390px, 두 테마로 틀을 목업과 나란히 본다. `hub stop`으로 끊었을 때 로고가 바뀐다
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): start the new shell with its design, login and language"`

### Task 8: 세션 목록

의존: Task 4, 7

**Files:**
- Create: `js/waiting.js`, `js/sessions.js`, `js/permissions.js`와 `js/questions.js`(허브의 메시지를 받아 `state`에 두는 부분까지. 화면은 Task 10), `css/list.css`, `test/dashboard-sessions.test.ts`
- Modify: `index.html`, `js/main.js`, `js/state.js`
- 옮기고 지울 테스트: `dashboard-agy`(줄의 종류 표시), `dashboard-codex`(닫기 두 번 누르기), `dashboard-context-tokens`(줄의 토큰), `dashboard-workflows`(줄의 워크플로 수). 옮긴 확인만 옛 파일에서 뺀다

**Interfaces:**
- Produces:

```js
// waiting.js
export function waitingOf(id); // null or { kind: 'permission' | 'question' | 'input', since: number, text: string }
// sessions.js
export function selectSession(id); export function displayName(session); export function agentName(session);
export function closeStep(armedAt, now); // 'arm' | 'wait' | 'close', as today
```

- 규칙:
  - 줄: 이름, 상태, 그 아래 `종류 · 폴더 · 토큰 수 · 워크플로 수 · 안내`를 한 줄로. 폴더에 마우스를 올리면 전체 경로가 나온다. 안내는 자동 압축이 가까우면 `row.left`, 아니면 Advisor가 권할 때 `row.advice`이고 `--note` 색이다. 수준 계산은 지금 `tokenLevel` 그대로다
  - 기다리는 세션은 제자리에서 상태 자리만 노란색이고 `row.wait…`와 기다린 시간을 보인다. 여러 개가 겹치면 권한 요청, 질문, `waiting_input` 순으로 하나만 적고, 시간은 가운데 가장 이른 것부터 센다. 답을 보내고 결과를 기다리는 것(보내는 중인 질문, 고른 Codex 선택지)은 뺀다
  - 이름 바꾸기, 손잡이로 순서 바꾸기, Codex 닫기의 동작과 거절 조건은 지금과 같다. 이름을 고치는 줄은 갱신이 와도 다시 그리지 않는다
  - `sessions_list`와 `session_disconnected`에서 바로 지우던 이름·순서·대화는, 그 세션이 60초 동안 없을 때 지운다(D5). 목록에서는 바로 빠진다
  - 닫기 버튼은 마우스를 올리거나 초점이 갔을 때 나오고, 터치 화면에서는 늘 보인다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a waiting session says what it waits for, in place', async () => {
  const page = await openDashboard({ language: 'ko', sessions: [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })] });
  await page.receive({ type: 'permission_request', sessionId: 's2', requestId: 'r1', toolName: 'Bash', description: '', inputPreview: '{}', timestamp: Date.now() - 125_000 });
  const rows = [...page.$('#sessionsList').children];
  assert.deepEqual(rows.map((r: any) => r.classList.contains('wait')), [false, true]);
  assert.match(rows[1].textContent, /권한 요청: Bash/);
  assert.match(rows[1].textContent, /2분째/);
  await page.receive({ type: 'permission_resolved', sessionId: 's2', requestId: 'r1', state: 'resolved' });
  assert.equal(page.$('#sessionsList').children[1].classList.contains('wait'), false);
});
```

  - `'one line for several waits, timed from the earliest'`: `waiting_input`(10분 전), 질문(5분 전), 권한 요청(1분 전) → 권한 요청, `10분째`
  - `'saved names, order and messages survive a hub restart'`: 저장된 값이 있는 채로 빈 `sessions_list`를 받고, 10초 뒤 세션이 등록되면 이름과 순서가 그대로다. 60초가 지나도 오지 않은 세션의 것만 지워진다(가짜 타이머)
  - `'renaming goes on while the list changes'`: 이름을 고치는 중에 다른 세션의 갱신이 와도 같은 입력칸이고 글이 남는다
  - `'unread replies are a number and not a wait'`, `'names are text'`(`<img onerror>`가 든 이름·폴더)
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#sessionsList`가 비어 있어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 끌어서 순서 바꾸기, 두 번 눌러 이름 바꾸기, 터치 폭에서 닫기 버튼
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): show sessions in the new list and what each one waits for"`

### Task 9: 대화와 입력칸

의존: Task 8

**Files:**
- Create: `js/conversation.js`, `js/composer.js`, `js/mentions.js`, `js/commands.js`, `css/chat.css`, `test/dashboard-conversation.test.ts`, `test/dashboard-composer.test.ts`
- Modify: `index.html`, `js/main.js`, `js/sessions.js`(`selectSession`에서 쓰던 글을 바꿔 끼움)
- 옮기고 지울 테스트: `dashboard-images`, `dashboard-mention`, `dashboard-message-rejected`, `dashboard-upload-rejected`, `dashboard-scroll`, `dashboard-session-control`, `dashboard-agy`의 나머지

**Interfaces:**
- Consumes: `send`, `keyed`, `conversationVisible`, `renderMarkdown`, `selectSession`
- Produces: `composer.js`의 `sendMessage()`, `composerIsEmpty()`(글과 붙인 이미지가 모두 없음), `showBoxError(text | null)`. `conversation.js`의 `addMessage(sessionId, message)`(저장, 안 읽은 수, 다시 그리기를 함께 한다)
- 규칙:
  - 대화 위쪽: 이름, `종류 · 전체 경로 · 연결한 시각`, `/compact`·`/clear`(조건, 두 번 누르기, 40초 제한은 지금과 같음)
  - 대화: 시각은 왼쪽 한 줄(D11), 내 글은 적은 그대로, 세션의 답은 마크다운, 이미지와 답 기다리는 표시는 지금과 같다. 새 메시지가 와도 앞의 메시지를 다시 만들지 않는다
  - 맨 아래에서 150px 안을 보고 있을 때만 따라 내려간다. 그 밖의 스크롤 규칙은 `settleMessagesScroll` 그대로다
  - 안 읽은 수: 답이나 질문이 왔을 때 그 세션이 고른 세션이고 `conversationVisible()`이면 0, 아니면 하나 올린다. 대화가 다시 보이면 0으로 한다
  - 쓰던 글과 이미지는 세션마다 `state.drafts`에 두고 고를 때 바꿔 끼운다(D6). 보내면 지운다. 저장하지 않는다
  - `Enter`는 보내기, `Shift+Enter`는 줄 바꿈이고, 한글을 조합하는 중(`isComposing`)의 `Enter`는 아무것도 하지 않는다. 언급 목록의 키는 지금과 같다
  - 끊기면 보내기·이미지·명령 버튼을 끄고 입력칸 위에 `app.reconnecting`을 보인다. 글은 계속 쓸 수 있다. `send()`가 `false`면 글을 지우지 않고 대화에도 넣지 않는다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('each conversation keeps its own unsent text', async () => {
  const page = await openDashboard({ sessions: [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })] });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', 'for one');
  await page.click('[data-id="s2"]');
  assert.equal(page.$('#msgInput').value, '');
  page.type('#msgInput', 'for two');
  await page.key('Enter');
  assert.deepEqual(page.sent.filter((m) => m.type === 'message_to_session').map((m) => [m.sessionId, m.content]), [['s2', 'for two']]);
  await page.click('[data-id="s1"]');
  assert.equal(page.$('#msgInput').value, 'for one');
});

test('a reply that is not on screen counts as unread', async () => {
  const page = await openDashboard({ width: 390, sessions: [session()] });
  await page.click('[data-id="s1"]');
  await page.click('#back');
  await page.receive({ type: 'reply_from_session', sessionId: 's1', content: 'done', timestamp: Date.now() });
  assert.equal(page.state.unread.s1, 1);
  await page.click('[data-id="s1"]');
  assert.equal(page.state.unread.s1, 0);
});
```

  - 같은 확인을 1440px에서 Settings를 연 동안에도 한다
  - `'nothing is lost when the hub is gone'`: `drop()` 뒤 글을 쓰면 버튼이 꺼져 있고 `Enter`로도 보내지 않으며 글이 남는다. 다시 연결하면 같은 글을 보낼 수 있다
  - `'an image goes with the text it was attached to'`: s1에 붙인 이미지는 s2에서 보이지 않고 s1로 돌아오면 나온다
  - `'an earlier message keeps its node when a new one comes'`, `'a message with markup is text'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#msgInput`에 아무 일도 일어나지 않아 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 실제 키보드로 한글을 쓰는 중에 답이 오게 해 조합이 끊기지 않는지, 이미지 붙여 넣기와 끌어다 놓기, 긴 표와 코드가 그 안에서만 옆으로 스크롤되는지 본다
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): move the conversation and the message box"`

### Task 10: 답하는 자리: 권한 요청, 질문, 단축키

의존: Task 9

**Files:**
- Create: `js/dock.js`, `test/dashboard-dock.test.ts`
- Modify: `js/permissions.js`, `js/questions.js`, `index.html`, `js/main.js`, `js/waiting.js`, `css/chat.css`
- 옮기고 지울 테스트: `dashboard-permissions`, `dashboard-questions`, `dashboard-restored-approvals`, `dashboard-settings`의 "Enter and Esc" 두 개

**Interfaces:**
- Consumes: `composerIsEmpty`, `conversationVisible`, `send`, `keyed`, `waitingText`
- Produces: `permissions.js`의 `openPermissions(sessionId)`(오래된 것부터), `questions.js`의 `openQuestions(sessionId)`, `dock.js`의 `shortcutTarget(event): request | null`
- 규칙:
  - 기다리는 것이 있으면 입력칸 위에 노란 줄(무엇을 기다리는지, 기다린 시간)이 나오고, 그 아래에 권한 요청, 질문 순으로 쌓인다. 같은 종류는 오래된 것이 위다. 지금은 새 요청이 위라, 누르려는 순간 온 요청이 `Enter`를 받을 수 있다
  - 명령과 고칠 내용은 줄이지 않는다. 길면 그 칸 안에서 스크롤하고 버튼은 늘 보인다. 이 자리 전체는 화면 높이의 절반까지다. 내용은 지금처럼 코드 그대로이고, `notify`류만 마크다운이다
  - 권한 요청: `허용`·`거절`·`이미 답함`(D4). Codex는 받은 선택지 그대로다. `(Enter)`·`(Esc)`는 단축키가 듣는 요청 하나에만 적는다
  - 질문: 선택지, 직접 쓰기, 여러 개를 한 번에 보내기는 지금과 같고 `이미 답함`을 더한다. 답하거나 닫히면 이 자리에서 빠지고, 질문과 답이 대화에 그 질문이 온 시각으로 남는다
  - 단축키(`shortcutTarget`)는 아래를 모두 만족할 때만 요청을 돌려준다: 연결되어 있음, `conversationVisible()`, 고른 세션에 선택지가 없는 권한 요청이 있음(맨 위의 것), `composerIsEmpty()`, 조합 중이 아님, `Shift` 없음, 초점이 글이 든 다른 입력칸·이름 입력칸·버튼·링크·고르는 칸에 있지 않음. `Enter`는 허용, `Esc`는 거절이다
  - `permission_pending`을 받으면 목록에 없는 요청은 만료로 표시하고, 새로 알게 된 것은 알림 한 줄로 모아 알린다. `restored`가 붙은 `permission_request`도 새 알림을 만들지 않는다
  - 권한 요청이 왔는데 고른 세션이 없으면 그 세션을 고른다. 휴대폰에서는 목록을 보던 화면을 바꾸지 않는다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('Enter answers a request only when nothing is being written', async () => {
  const page = await openDashboard({ sessions: [session()] });
  await page.click('[data-id="s1"]');
  await page.receive(ask('r1'));
  const verdicts = () => page.sent.filter((m) => m.type === 'permission_response').map((m) => m.behavior);
  page.type('#msgInput', '잠깐');
  assert.equal(await page.key('Escape'), false);
  await page.key('Enter', { isComposing: true });
  await page.key('Enter');
  assert.deepEqual(verdicts(), []);
  assert.equal(page.sent.at(-1).content, '잠깐');
  await page.receive(ask('r2'));
  page.$('[data-req-id="r1"].perm-deny').focus();
  assert.equal(await page.key('Enter'), false);
  page.$('#msgInput').focus();
  await page.key('Enter');
  assert.deepEqual(page.sent.at(-1), { type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow' });
});
```

  (`ask(id)`는 s1에서 온 Claude의 Bash 권한 요청 메시지를 만든다)

  - `'no shortcut while the request is out of sight'`: Settings, New, 휴대폰의 목록, 이미지만 붙인 입력칸, 끊긴 상태, Codex 요청만 있을 때 모두 `key('Enter')`가 허용을 보내지 않는다
  - `'typing an answer survives everything around it'`: 직접 쓰는 칸에 글을 쓰고 커서를 가운데 둔 채 다른 권한 요청이 오고 언어가 바뀌어도 글, 커서, 다른 질문에서 고른 선택지가 남는다. 조합 중이면 그 칸을 다시 만들지 않는다
  - `'already answered clears the card everywhere and sends no verdict'`: `permission_dismiss`만 나가고, `dismissed`를 받으면 다른 대시보드에서도 빠진다
  - `'an answered question moves into the conversation'`, `'a request missing after a reconnect is marked expired'`
  - `'a long command is shown whole'`: 5,000줄짜리 `Write`의 마지막 줄이 화면에 있다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#dock`에 권한 요청이 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 긴 명령에서 버튼이 보이는지, 요청 셋과 질문 하나가 쌓였을 때 대화가 보이는지(1440, 390)
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): answer permission requests and questions in one place"`

### Task 11: 오른쪽 칸

의존: Task 10

**Files:**
- Create: `js/notifications.js`, `js/usage.js`, `js/workflows.js`, `js/context.js`, `css/rail.css`, `test/dashboard-rail.test.ts`
- Modify: `index.html`, `js/main.js`, `js/commands.js`, `js/composer.js`, `js/permissions.js`, `js/questions.js`(알림을 `notify`로 보냄)
- 옮기고 지울 테스트: `dashboard-usage-limits`, `dashboard-workflows`와 `dashboard-context-tokens`의 나머지

**Interfaces:**
- Produces: `notifications.js`의 `notify({ sessionId, title, message, level, time, permRequestId })`, `flashTitle(text)`
- 규칙:
  - 순서는 컨텍스트, 워크플로, 알림이고 사용량은 맨 아래에 고정한다. 나머지만 스크롤한다
  - 컨텍스트: 고른 세션의 토큰 수, 늘거나 준 양, 자동 압축까지 남은 양과 막대, Advisor의 권장. 토큰 수가 없으면 구역이 나오지 않는다. New·Routines·Settings를 연 동안에도 나오지 않는다
  - 워크플로와 알림의 내용·동작은 지금과 같다. 제목 깜빡임도 같다. 알림은 받은 때의 언어로 남고(다시 번역하지 않음) "3분 전"만 바뀐다
  - 사용량: AI마다 한 줄에 5시간, 초기화 시각, 주간. 90% 이상이면 빨간색이다. 초기화 시각이 지났으면 `usage.reset`. 주간의 초기화 날짜는 마우스를 올리면 나온다. 읽은 지 10분이 넘은 값이 있을 때만 `usage.readAt` 한 줄을 더한다
  - 1180px 이하: 사용량은 목록 아래에 나오고, 맨 아래 줄에 `알림`과 새 알림 수가 나온다. 누르면 오른쪽 칸이 열리고 수는 0이 된다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('the usage table turns red at 90% and says how old an old reading is', async () => {
  const page = await openDashboard({ language: 'ko' });
  const now = Date.now();
  await page.receive({ type: 'usage_limits', limits: {
    claude: { fiveHour: { usedPercent: 89.4, resetsAt: now + 3_600_000 }, sevenDay: { usedPercent: 90, resetsAt: now + 86_400_000 }, updatedAt: now - 12 * 60_000 },
    codex: { fiveHour: { usedPercent: 95, resetsAt: now - 1 }, updatedAt: now }, gemini: null } });
  assert.deepEqual([...page.$('#rail .usage').querySelectorAll('.hot')].map((n: any) => n.textContent), ['90%']);
  assert.match(page.text('#rail .usage'), /초기화됨/);
  assert.match(page.text('#rail .usage'), /마지막으로 읽음: Claude 12분 전/);
  assert.doesNotMatch(page.text('#rail .usage'), /Gemini/);
});
```

  - `'a folded column counts new notifications until it is opened'`(1024px)
  - `'allow and deny in a notification still answer the request'`, `'a click on a notification or a workflow opens its session'`(Settings를 연 채로도)
  - `'a notification keeps the language it came in'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#rail`이 비어 있어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 알림이 30개일 때 사용량이 고정되는지, 1024px과 390px에서 칸을 열고 닫기
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): move context, workflows, notifications and usage to the right column"`

### Task 12: New와 Routines

의존: Task 11

**Files:**
- Create: `js/new.js`, `test/dashboard-new.test.ts`
- Modify: `index.html`, `js/main.js`, `js/views.js`, `css/pages.css`
- 옮기고 지울 테스트: `dashboard-codex`의 나머지, `dashboard-flow`의 `INDEX_HTML` 두 개, `dashboard-settings`의 "one view at a time", "Flow going away" 셋

**Interfaces:**
- Consumes: `openView`, `closeView`, `onView`, `selectSession`
- Produces: `window.canOpenFeatureSettings()`, `window.openFeatureSettings()`(`flow.html`이 부르는 이름. Settings의 `routine` 탭을 연다)
- 규칙:
  - New에는 탭이 없다. 위에 Claude 연결 명령 두 개와 복사, 아래에 Codex 새 대화가 나온다. 쓸 수 있는 Codex가 없으면 아래쪽이 나오지 않는다. PC 고르기, 폴더 목록, 만들기, 오류의 동작은 지금과 같고 만들면 그 세션의 대화로 간다
  - Routines는 제목과 × 아래에 `/flow` iframe이 가운데와 오른쪽 자리를 채운다. 720px 이하에서는 화면 전체다. 처음 열 때 만들고, 흐름 기능이 꺼지면 없앤다
  - 저장하지 않은 편집이 있으면(`flowCanLeave`) ×, 목록의 세션, New, Settings, 알림을 눌렀을 때 지금처럼 먼저 묻는다. 남기로 하면 아무것도 바뀌지 않는다. 편집 중에 기능이 꺼지면 그 화면을 남긴다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('leaving Routines asks once and staying changes nothing', async () => {
  const page = await openDashboard({ features: ['flow'], sessions: [session()] });
  await page.click('#routinesButton');
  let asked = 0;
  page.setFlowPage({ flowCanLeave: () => { asked++; return false; }, flowHasUnsaved: () => true });
  await page.click('[data-id="s1"]');
  assert.equal(asked, 1);
  assert.equal(page.state.view, 'routines');
  assert.equal(page.state.selectedSession, null);
  await page.receive({ type: 'hub_info', features: [] });
  assert.equal(page.state.view, 'routines');
});
```

  (`setFlowPage`는 iframe의 `contentWindow`를 바꾸는 테스트 도우미로, 이 작업에서 `helpers/dashboard.ts`에 더한다)

  - `'a dashboard without the flow feature never asks for /flow'`: 버튼이 없고 iframe이 만들어지지 않는다
  - `'the new screen shows both ways to connect without tabs'`, `'a created Codex chat opens when its session arrives'`(등록이 답보다 먼저, 나중 두 경우)
  - `'what was typed in the folder box stays after looking elsewhere'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#newView`가 비어 있어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 격리한 허브에서 흐름 기능을 켜고 Routines에서 편집, 실행 기록, 테마 바꾸기가 되는지 본다
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): open New and Routines in the middle"`

### Task 13: Settings와 언어 고르기

의존: Task 3, 12

**Files:**
- Create: `js/settings.js`, `js/settings-notify.js`
- Modify: `index.html`, `js/main.js`, `css/pages.css`, `test/dashboard-settings.test.ts`(`old.html`을 잘라 읽던 것을 새 화면으로 바꾼다), `test/telegram-settings.test.ts`, `src/flow/policy.ts`(`aiOffReason`), `src/flow/engine.ts`(`problemsFrom`의 전체 권한 문장), `src/hub/features.ts`, `src/hub/server.ts`(403 문장), `src/dashboard/flow.html`
- Test: `test/flow-policy.test.ts`, `test/flow-catalog.test.ts`, `test/flow-engine.test.ts`, `test/dashboard-flow.test.ts`, `test/hub-features-*.test.ts`

**Interfaces:**
- Consumes: `/api/language`, 지금의 `/api/settings/…`, `/api/webhooks`, `/api/telegram…`
- Produces: `settings.js`의 `openSettings(tab)`. 탭 이름은 `general`·`routine`·`webhook`·`telegram`
- 규칙:
  - `General`, `Webhook`, `Telegram`은 늘 나온다. Codex·Gemini 줄과 `Routine` 탭은 허브가 `feature_settings`를 알린 대시보드에만 나온다. 그 탭을 보다가 권한이 없어지면 `General`로 간다. 처음 여는 탭은 `General`이고 그 뒤에는 마지막에 본 탭이다
  - 언어: `자동`, `한국어`, `English`. 고르면 바로 저장하고, 바뀐 화면은 허브가 보낸 `language`로 그린다. 실패하면 고른 값을 되돌리고 줄 아래에 이유를 보인다
  - 작업 루틴이 꺼져 있으면 `Routine` 탭에는 켜는 줄만 나온다. 켜면 일을 맡길 AI, 한도 전에 멈추기(3단계), 저장소, 구현 허용이 나온다
  - 스위치, 저장소 추가와 고르기, 한도 기준, Webhook, Telegram의 동작·오류·잠금은 지금(3단계까지)과 같다. `config.json`을 읽지 못한다는 안내는 앞 두 탭에 모두 나온다. 허브의 상태(`codex.…`, `agy.…`, `login.…`)는 문구 표로 적고, 허브가 보낸 오류 문장은 그대로 보인다
  - 메뉴 이름이 든 허브와 `flow.html`의 문장을 아래로 바꾼다. `flow.html`이 글자로 구분하는 정규식도 같은 문장으로 고친다

| 지금 | 새 문장 |
|---|---|
| `…가 꺼져 있음(설정 화면의 Models in Flow에서 켬)` | `…가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)` |
| `구현 단계 전체 권한이 꺼져 있음(설정 화면의 Allow implementation에서 켬)` | `구현 단계 전체 권한이 꺼져 있음(설정 > 작업 루틴의 "구현 허용"에서 켬)` |
| `등록된 저장소가 없습니다. 설정 화면의 Repositories에서 추가하세요.` | `등록된 저장소가 없습니다. 설정 > 작업 루틴의 "저장소"에서 추가하세요.` |
| `…실행하려면 설정 화면의 Allow implementation (full access)을 켜세요.` | `…실행하려면 설정 > 작업 루틴의 "구현 허용(전체 권한)"을 켜세요.` |
| `설정 화면의 Allow implementation (full access) 하나로 모든 구현 단계에 걸립니다.` | `설정 > 작업 루틴의 "구현 허용(전체 권한)" 하나로 모든 구현 단계에 걸립니다.` |
| `Flow가 꺼졌습니다. 대시보드의 Settings > Features에서 다시 켤 수 있습니다.` | `작업 루틴이 꺼졌습니다. 설정 > 작업 루틴에서 다시 켤 수 있습니다.` |
| `Turn Flow on first`, `Turn Flow off and on again to write it` | `Turn Routine on first`, `Turn Routine off and on again to write it` |
| `Features can be changed only in a dashboard opened on the hub PC` | `These settings can be changed only in a dashboard opened on the hub PC` |

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('choosing a language saves it and redraws without touching what is typed', async () => {
  const page = await openDashboard({ language: 'en', features: ['feature_settings'], sessions: [session()] });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', 'half a sentence');
  await page.click('#settingsButton');
  page.$('#language').value = 'ko';
  page.$('#language').dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await page.receive({ type: 'language', setting: 'ko' });
  assert.deepEqual(page.calls.find((c) => c.method === 'POST'), { method: 'POST', url: '/api/language', body: { language: 'ko' } });
  assert.equal(page.text('#settingsView h1'), '설정');
  await page.click('#settingsView [data-close]');
  assert.equal(page.$('#msgInput').value, 'half a sentence');
});
```

  - 지금 `dashboard-settings`의 나머지 테스트를 모두 새 화면으로 옮긴다. `featureView`의 문구를 보던 것은 문구 표의 영어로 바꾼다. 이름만 달라진다: `Features` → `general`·`routine`
  - `'a dashboard that may not change features sees three tabs'`, `'a broken config.json is told on both tabs'`
  - `'no old menu name is left'`: `src/`의 `.ts`, `.js`, `.html`(`old.html` 제외)에 `Models in Flow`와 `설정 화면의`가 없다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `#language`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 브라우저로 확인.** 격리한 허브에서 스위치마다 켜고 끄기, 위쪽 폴더로 저장소 고르기, Telegram 세 단계의 이동(실제 봇 토큰은 쓰지 않는다), 언어 바꾸기
- [ ] **Step 6: 커밋.** `git commit -m "feat(dashboard): split Settings into tabs and add the language"`

### Task 14: 옛 화면 없애기, 문서, 전체 확인

의존: Task 1~13

**Files:**
- Delete: `src/dashboard/old.html`과 이 파일을 읽는 테스트의 남은 부분
- Modify: `README.md`, `docs/dashboard-preview.png`, `scripts/copy-dashboard.mjs`(`old.html` 예외를 뺀다), `src/shared/links.ts`·`workflows.ts`의 `index.html`을 가리키는 주석
- 저장소 밖: `C:/workspace/design/README.md`의 표에 claude-alarm 한 줄

- [ ] **Step 1: 옛 테스트가 모두 옮겨졌는지 확인.** 분기한 커밋의 `test/<파일>`에 있던 테스트 이름마다 새 자리를 표로 적는다(18개 파일). 없앤 것은 이유를 적는다: 위쪽 사용량 줄, "+" 작은 창, 휴대폰 탭처럼 화면에서 없어진 것만 해당한다. 이 표를 볼트 설계 문서에 남긴다
- [ ] **Step 2: `old.html`을 지우고 `npm test`, `npx tsc --noEmit`, `npm run build` 통과 확인.** `grep -rn "old.html" src test scripts`가 0줄이다
- [ ] **Step 3: README 고치기.** Dashboard, Settings, Usage limits, Workflows, /compact and /clear 절을 새 자리와 이름으로 고친다. 언어 설정, `이미 답함`, 입력칸이 비었을 때만 듣는 단축키를 더한다. 화면 그림을 새로 찍는다(세션 이름과 내용은 예시로 만든 것만 쓴다)
- [ ] **Step 4: 눈으로 확인.** 홈 폴더를 격리한 허브에서 1440·1024·390px × 어두운·밝은 테마 × 한국어·영어로 대화, 권한 요청, 질문, New, Settings 네 탭, 로그인, 끊긴 상태를 찍어 목업과 나란히 놓고 맞춘다. taste-skill의 `lint.mjs --app src/dashboard`와 `inspect.mjs --app <주소>`에 FAIL이 없다
- [ ] **Step 5: 기능 표 훑기.** 설계 문서 "지금 있는 기능의 새 자리"의 첫 번째 표를 줄마다 브라우저에서 한 번씩 한다. 작업 루틴을 끈 채로 한 번, 켠 채로 한 번 한다. 실제 Claude 세션으로 권한 요청을 대시보드에서 허용, 터미널에서 허용, 새로고침한 뒤 거절, `이미 답함`으로 치우기를 해 본다. 한글 입력은 실제 키보드로 한다
- [ ] **Step 6: 설치와 재시작 사이.** 전역에 설치된 1.20.0의 `dist`를 임시 폴더에 복사해 `dashboard/`만 새것으로 바꾸고, 격리한 HOME과 다른 포트로 그 옛 허브를 띄운다. 로그인 전과 후 모두 빈 화면 대신 두 언어의 재시작 안내가 나온다
- [ ] **Step 7: 커밋.** `git commit -m "feat(dashboard): replace the old page and describe the new one"`

---

## 배포

1. 최종 리뷰를 마치고 `main`에 병합한 뒤, **사용자가 문구 표를 보고 고칠 수 있게 묻는다.** 바뀐 문구는 표와 `strings.js`·`hub-text.ts`를 함께 고친다
2. npm 배포와 push는 사용자가 말했을 때 한다. 상시 허브 재시작은 사용자가 한다
3. 남은 확인(며칠 써 보면서 노란색이 잘못 남거나 사라지는지, 텔레그램 문구, 휴대폰)은 볼트 `docs/tasks/test/`의 테스트 문서로 넘긴다
4. 써 본 뒤 2번 배포(흐름을 세션 화면에)의 계획을 쓴다
