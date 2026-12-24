# 세션 화면 2번 배포 구현계획 가: 엔진과 허브

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 작업 루틴을 세션 화면에 보일 때 필요한 값과 알림을 허브가 만들고, 실사용에서 나온 고칠 점과 이름을 함께 고친다.

**Architecture:** 실행 하나를 목록의 카드 하나로 줄이는 계산(`flowCard`)을 `src/flow/card.ts` 한 곳에 두고, 처음 목록과 갱신에 같은 모양으로 싣는다. 밖으로 나가는 알림(`FlowNotices`)도 이 카드만 보고 판단한다. 엔진은 정지가 생긴 시각, 사람이 한 일, 작업자의 보고를 기록에 더할 뿐이다. 동작이 바뀌는 것은 두 가지다. 지휘자가 되돌리기를 더 허용하는 횟수에 상한이 생기고, 리뷰와 문서 재검토의 지시문에 작업자의 보고와 앞선 판정이 들어간다.

**Tech Stack:** TypeScript(ESM, tsup), `node:test` + tsx. 새 패키지 없음.

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-23-흐름-4단계-세션-화면-설계.md`. 이 계획과 [나: 화면](2026-12-24-routine-session-screen.md)이 그 문서 "배포 순서"의 2번을 나눠 맡는다. 고칠 점의 근거는 `2026-12-23-흐름-실사용에서-나온-고칠-점.md`다.

**부록:** [문구 표](2026-12-24-routine-session-strings.md)(두 계획이 함께 쓴다)

## 시작 조건

- 기준은 `main` 04350ec(1.22.1)이다. 이 계획의 코드 사실은 그 커밋에서 확인했다. 시작할 때 `main`이 더 나가 있으면 여기 적힌 파일과 함수 이름이 그대로인지 먼저 확인한다
- 가를 모두 끝낸 뒤 같은 브랜치에서 나를 시작한다. 배포는 나까지 끝난 뒤 한 번 한다. 가만 끝난 상태도 돌아가는 허브다(예전 화면 + 밖으로 나가는 알림)
- 이 계획, 나, 문구 표는 브랜치의 첫 커밋에 넣는다

## Global Constraints

- 프레임워크, 새 빌드 도구, 새 패키지를 들이지 않는다
- 화면과 알림에서는 "흐름" 대신 "작업 루틴 / Routine"을 쓴다. 코드 이름, `config.json`의 `flow`, `/api/flows`, `claude-alarm flow ask`, 저장 폴더, 기본 루틴의 id(`flow`, `sdd`, `design-then-implement`)는 그대로 둔다
- AI에게 주는 지시문은 한국어 그대로다. 허브가 만드는 이유와 오류 문장은 지금 언어(흐름 쪽 한국어, 설정 쪽 영어) 그대로다
- 화면과 알림에 나오는 글은 문구 표에서 온다. 표에 없는 글이 필요하면 표에 먼저 더한다
- 실행 파일(`~/.claude-alarm/flows/runs/*.json`)에는 항목을 더하기만 한다. 더한 항목은 모두 없어도 되는 것(optional)이고, 1.22.1이 만든 파일을 그대로 열고 이어 갈 수 있어야 한다
- 작업 루틴에 관한 메시지는 이 PC에서 연 대시보드에만 보낸다(`sendToLocalDashboards`). 밖으로 나가는 알림에는 상황, 루틴 이름, 저장소 이름, 단계 이름만 넣는다. 요청과 오류 내용은 넣지 않는다
- 주석은 영어로, 코드만 보고 알 수 없는 것만 쓴다
- 허브를 띄우는 확인은 `HOME`과 `USERPROFILE`을 임시 폴더로 격리하고 7900 포트를 쓰지 않는다. 상시 허브는 건드리지 않는다. 프로세스는 자기 PID만 종료한다
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`, `npx tsc --noEmit`
- 커밋은 그 작업의 Files에 적은 파일만 이름으로 `git add`한다. 병합, push, npm 배포는 사용자에게 따로 묻는다

## Review Focus

- 1.22.1이 만든 실행(정지 시각, 카드 상태, 보고가 없음)을 열어 이어 감: 오류가 없고 카드가 나오며, 처음 켤 때 알림이 한꺼번에 나가지 않는다 (Task 6, 8)
- 한도 대기가 다시 확인할 때마다 새 정지가 됨: 기다린 시간이 이어지고 알림은 한 번이다. 그사이 AI 호출이 하나라도 끝났으면 새로 기다리는 것이다 (Task 6, 8)
- 작업자의 보고가 아주 길거나 코드 블록이 열린 채 끝남: 잘리고, 그 뒤의 다른 작업이 코드 블록에 묻히지 않는다 (Task 3)
- 허브가 정상으로 꺼졌다가 켜짐, 강제로 죽었다가 켜짐: 두 경우 모두 복구 대기 알림이 한 번 나간다 (Task 8)
- 허브를 재시작한 뒤 텔레그램에서 작업 루틴 알림에 답장함: 세션으로 가지 않는다. 봇이나 채팅을 바꾼 뒤 번호가 같은 메시지에 단 답장은 막지 않는다 (Task 8)

## 설계에서 더 정한 것

| 번호 | 정한 것 | 이유 |
|---|---|---|
| D1 | 카드 값의 단계 목록은 이름을 `path`로 한다. `steps`는 쓰지 않는다 | 예전 화면은 `steps`가 있는 것을 실행 전체로 본다(`flow.html`의 `mergeRun`). 같은 이름을 쓰면 카드가 실행 전체를 덮어쓴다 |
| D2 | 기다림마다 `key`를 붙인다. 한도 대기는 단계·작업·시작 시각으로, 나머지는 정지 번호로 만든다 | 한도 대기는 다시 확인할 때마다 정지 번호가 바뀐다. 알림을 한 번만 보내고 같은 기다림인지 가리는 데 쓴다 |
| D3 | 한도 대기의 시작 시각은 그 단계나 작업의 AI 호출이 하나라도 끝나면 지운다 | 지금 자동 잇기의 횟수(`limitAuto`)를 지우는 때와 같다. 순서대로 구현하는 단계가 작업을 끝낸 뒤 다시 한도에 걸리면 새 기다림이다 |
| D4 | 카드를 닫은 상태는 실행 파일의 `card`(`open`·`closed`)에 둔다. 새 실행은 `open`으로 만들고, 끝나지 않은 옛 실행은 읽을 때 `open`으로 본다 | 따로 파일을 두지 않아도 어느 브라우저에서나 같다. 업그레이드 전에 끝난 실행은 이 값이 없어 카드가 되지 않는다 |
| D5 | 대시보드의 알림 목록은 화면이 카드를 보고 만든다. 허브는 데스크톱, Webhook, 텔레그램만 보낸다 | 목록의 줄과 알림이 같은 값에서 나와 서로 어긋나지 않는다. 새로고침해도 답하지 않은 것이 다시 나온다 |
| D6 | 무엇을 알렸는지는 `flows/notices.json`에 실행마다 적는다. 이 파일이 없으면(업그레이드 뒤 처음) 지금 있는 기다림은 알리지 않고 적기만 한다 | 정상으로 꺼질 때 저장된 복구 대기와 이미 알린 기다림을 구분해야 한다. 업그레이드한 날 옛 정지가 한꺼번에 나가면 안 된다 |
| D7 | 흐름이 부른 Gemini의 채널 서버는 허브에 연결하지 않고 도구도 주지 않는다. Codex는 대화에 다른 표시(`claude-alarm-flow`)를 붙이고 어댑터가 그 대화를 따라가지 않는다 | 지금 Gemini가 `reply` 도구로 답하면 답이 대시보드로 가고 흐름에는 빈 답이 남을 수 있다. 사용량은 agy 훅이, 종료 확인은 `thread/turns/list`가 맡고 있어 둘 다 그대로 된다 |
| D8 | 기본 루틴의 이름은 `presets.ts`에 한국어로 둔다. 새 화면과 알림은 id로 두 언어의 이름을 고른다 | 예전 편집 화면은 3번 배포까지 한국어다. 이름이 `Flow`로 저장된 지난 실행도 새 이름으로 나온다 |
| D9 | 허브는 카드를 보낼 줄 안다는 표시 `flow_cards`를 `hub_info`에 더한다. 새 화면은 이 표시가 있을 때만 작업 루틴을 세션 화면에 보인다 | 새 버전을 설치하고 허브를 재시작하기 전에는 1.22.1 허브가 새 화면 파일을 내준다. 그 허브의 목록에는 `path`와 `waits`가 없고, 대화에 `visit`를 보내면 모르는 칸이라고 거절한다. 표시가 없으면 화면은 1.22.1과 같게 움직인다 |
| D10 | 작업자의 보고는 그 AI 호출 기록에 6,000자까지 저장한다 | 끝난 시각과 함께 한 번에 저장되어, 커밋 전에 허브가 죽어도 남는다. 실행 파일은 갱신마다 통째로 쓰인다 |

### 이번에 하지 않는 것

- 정의 파일(`def-store.ts`) 저장의 다시 시도. 저장 직전에 다른 편집기가 바꿨는지 다시 확인하는 파일이라, 기다리는 사이의 변경을 덮어쓸 수 있다. 지금처럼 "다른 프로그램이 열고 있음"을 보이고 사람이 다시 누른다
- 끝난 실행에 묻기(4번 배포), 편집 화면의 새 디자인(3번 배포)

## 파일 구조

| 파일 | 책임 |
|---|---|
| `src/flow/card.ts`(새 파일) | 실행을 카드 값으로 줄이기, 기다림 판단 |
| `src/hub/flow-notices.ts`(새 파일) | 무엇을 언제 한 번 알릴지, 알린 것 저장 |
| `src/hub/sent-messages.ts`(새 파일) | 텔레그램으로 보낸 알림의 메시지 번호 보관 |
| `src/flow/engine.ts`, `steps.ts`, `parallel.ts`, `limit-wait.ts`, `run-store.ts`, `types.ts` | 정지 시각, 카드 상태, 사람이 한 일 기록, 보고, 지휘자 상한 |
| `src/hub/flows.ts`, `features.ts`, `server.ts` | 카드 값 싣기, 카드 닫기, 응답에 id 더하기, 알림 보내기 |
| `src/hub/telegram.ts`, `src/shared/hub-text.ts` | 세션 없이 보내기, 답장 막기, 문구 |
| `src/agy/run.ts`, `serve-mode.ts`, `src/codex/run.ts`, `mapping.ts`, `src/channel/server.ts` | 흐름이 부른 호출 표시와 카드 숨기기 |

## 작업 순서

1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10이다. 2·3·4·6은 `engine.ts`와 `steps.ts`를, 7·8·10은 `server.ts`를 함께 고치므로 차례로 한다. 1, 5, 9는 앞뒤 작업과 파일이 겹치지 않아 다른 작업과 동시에 해도 된다. Task 4는 사용자가 넣기로 했을 때만 한다.

---

### Task 1: 저장이 잠깐 막히면 다시 시도하기

고칠 점 1번. 의존: 없음

**Files:**
- Modify: `src/shared/json-file.ts`
- Create: `test/json-file.test.ts`

**Interfaces:**
- Produces:

```ts
export interface RenameDeps { rename?: (from: string, to: string) => void; wait?: (ms: number) => void }
export function writeJsonAtomic(file: string, value: unknown, space?: number, mode?: number, deps?: RenameDeps): void;
```

- 규칙: 이름 바꾸기가 `EPERM`·`EBUSY`·`EACCES`로 실패하면 10, 25, 50, 100, 200ms를 기다리며 다섯 번 더 한다. 그래도 안 되면 마지막 오류를 그대로 던진다. 다른 오류는 바로 던진다. 어느 경우에도 임시 파일은 남지 않는다. 함수는 동기 그대로다(기본 `wait`는 `Atomics.wait`). 가장 길 때 허브가 0.4초 멈춘다
- 부르는 곳 여섯(`agy/install`, `mod/install`, `channel/session-control`, `flow/models`, `flow/run-store`, `shared/config`)은 고치지 않는다. 모두 결과만 보고, 실패하면 지금처럼 던진 오류를 받는다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
const busy = (code: string) => Object.assign(new Error(code), { code });

test('a rename held up by another program is tried again', () => {
  const waits: number[] = [];
  let left = 3;
  writeJsonAtomic(file, { a: 1 }, 2, undefined, {
    wait: (ms) => { waits.push(ms); },
    rename: (from, to) => { if (left-- > 0) throw busy('EPERM'); fs.renameSync(from, to); },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 });
  assert.deepEqual(waits, [10, 25, 50]);
});

test('a rename that stays blocked fails with its own error and leaves no temporary file', () => {
  let tries = 0;
  assert.throws(() => writeJsonAtomic(file, {}, 2, undefined, { wait: () => {}, rename: () => { tries++; throw busy('EBUSY'); } }), { code: 'EBUSY' });
  assert.equal(tries, 6);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
});
```

  - `'any other error is not tried again'`: `ENOSPC`는 한 번만 부르고 바로 던진다
- [ ] **Step 2: 실행해 실패 확인.** Expected: 다섯째 인자를 보지 않아 첫 테스트가 실제 이름 바꾸기로 끝나고 `waits`가 비어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `test/flow-run-store.test.ts`, `test/config-file.test.ts`, `test/mod-install.test.ts`, `test/agy-install.test.ts` PASS
- [ ] **Step 5: 커밋.** `git commit -m "fix: try a blocked rename again when saving JSON"`

### Task 2: 지휘자가 되돌리기를 더 허용하는 횟수의 상한

고칠 점 2번. 의존: 없음

**Files:**
- Modify: `src/flow/engine.ts`(`nextChoices`)
- Test: `test/flow-engine.test.ts`

**Interfaces:**
- 규칙: `const MAX_CONDUCTOR_EXTRA = 1`. `review_exhausted`에서 지휘자에게 주는 선택지는, 같은 자리(`nodeId`와 `taskId`)의 지휘자 기록에 `kind: 'review_exhausted'`, `decision: 'extra_rework'`, `applied: 'auto'`가 하나라도 있으면 `proceed`와 `ask`뿐이다. 사람이 그사이 `한 번 더`를 골라도 지휘자의 횟수는 다시 늘지 않는다. 사람의 선택은 제한하지 않는다
- 선택지에 없는 답을 하면 지금처럼 사람에게 넘어간다(`parseNext`)

- [ ] **Step 1: 테스트 고치기와 더하기.** 지금 `'a conductor cannot extend a final review forever'`는 지휘자가 세 번 연달아 `extra_rework`를 고르는 것을 확인한다. 상한에 맞게 바꾼다: 검토 호출 2번, 다음 수를 묻는 호출 2번, 결정은 `[['extra_rework', 'conductor']]` 하나, 마지막 의견은 `ask`

```ts
test('after its one extra rework the conductor may only go on or ask', async (t) => {
  const def = finalReviewDef('next-review-cap', 0);
  const fx = setup(t, { defs: [def] });
  const offered: string[][] = [];
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix']);
    if (isNext(req, role)) {
      offered.push([...req.brief.matchAll(/^- (proceed|extra_rework|ask):/gm)].map((m) => m[1]));
      return nextAnswer(offered.length === 1 ? 'extra_rework' : 'proceed');
    }
    if (role === 'review') return REJECT;
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(offered, [['proceed', 'extra_rework', 'ask'], ['proceed', 'ask']]);
});
```

  - `'a person may allow as many extra reworks as they want'`: 상한을 다 쓴 뒤 사람이 `extra_rework`를 두 번 연달아 보내도 받아들인다
  - `'the cap counts each task on its own'`: 작업 T1에서 한 번 쓴 것이 T2의 선택지를 줄이지 않는다
- [ ] **Step 2: 실행해 실패 확인.** Expected: 둘째 선택지에 `extra_rework`가 있어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `test/flow-conductor.test.ts`, `test/flow-parallel.test.ts` PASS
- [ ] **Step 5: 커밋.** `git commit -m "fix(flow): let the conductor allow one extra rework only"`

### Task 3: 작업자의 보고를 리뷰와 구현 결과에 넣기

고칠 점 4번. 의존: Task 2(같은 파일)

**Files:**
- Modify: `src/flow/types.ts`(`Attempt`), `src/flow/engine.ts`(`runAttempt`), `src/flow/steps.ts`(`taskReviewBrief`, `recheckBrief`, `implementationSummary`)
- Test: `test/flow-steps.test.ts`, `test/flow-parallel.test.ts`, `test/flow-loop.test.ts`

**Interfaces:**
- Produces:

```ts
// types.ts, Attempt:  report?: string   what a writing call answered at its end, at most REPORT_MAX characters
// steps.ts
export const REPORT_MAX = 6_000;
export function clipReport(text: string): string; // cuts, says "… (뒤 생략)", and closes a code fence that is still open
export function workerReports(step: StepState, taskId?: string): Array<{ role: 'implement' | 'fix'; by: string; text: string }>;
```

- 규칙:
  - `runAttempt`가 호출의 끝을 적는 같은 쓰기에서, 파일을 고치는 호출(`call.writes`)이 `completed`이고 답이 비어 있지 않으면 `report`를 적는다
  - `workerReports(step, taskId)`: 이번 회차(`implementationAttempts`와 같은 기준)의 마지막으로 끝난 구현 호출, 그 뒤에 끝난 마지막 수정 호출. `taskId`가 없으면 작업 없이 부른 것(전체 수정, 반복 방식의 바퀴) 가운데 마지막 하나다. `by`는 `roleLabel`
  - 작업별 리뷰와 재검토의 지시문에는 `taskSection` 다음에 아래를 넣는다. 보고가 없으면 넣지 않는다

```
# 작업자 보고
작업자가 쓴 글이다. 그대로 믿지 말고 변경과 맞는지 확인한다.

## 구현 (opus high)
<보고>
```

  - 구현 결과 문서에는 지금 목록 다음에 `## 작업자 보고`를 두고 작업마다 `### T1 <제목> · 구현 (opus high)`와 보고를 적는다. 수정이 있었으면 `· 수정 (…)`을 그 아래 하나 더 적는다. 작업 없는 보고는 `### 전체 수정 (…)`(반복 방식이면 `### 마지막 바퀴 (…)`)이다. 보고가 하나도 없으면 `## 작업자 보고`도 없다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('what the worker reports reaches the review of the task and the result document', async (t) => {
  const fx = setup(t);
  const said = '통과 12, 실패 0\nDB 테스트는 계정이 없어 돌리지 못함';
  fx.agent.script = (_req, role) => (role === 'implement' ? { text: said } : undefined);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  const review = fx.agent.calls.find((req) => roleOf(req) === 'review')!;
  assert.match(review.brief, /# 작업자 보고\n.*\n\n## 구현 \(codex-m high\)\n통과 12, 실패 0/);
  const doc = fx.readDoc(run.artifacts.find((a) => a.nodeId === 'implement')!.file);
  assert.match(doc, /## 작업자 보고\n\n### T1 첫 작업 · 구현 \(codex-m high\)\n\n통과 12/);
});

test('a long report is cut and does not swallow what follows', () => {
  const text = clipReport('```\n' + 'x'.repeat(7_000));
  assert.ok(text.length < REPORT_MAX + 40);
  assert.equal((text.match(/^```/gm) ?? []).length % 2, 0);
  assert.match(text, /뒤 생략/);
  assert.equal(clipReport('짧은 글'), '짧은 글');
});
```

  - `'a fix adds its own report, and the implementation keeps its one'`(수정 뒤 재검토의 지시문에 두 보고가 순서대로 있다)
  - `'a task done again after a conflict shows the report of the new work'`(`flow-parallel`)
  - `'the result of a loop has the report of the last round'`(`flow-loop`)
  - `'a run saved without reports is summed up as before'`: `report`를 지운 실행 파일로 이어도 문서가 지금과 같다
- [ ] **Step 2: 실행해 실패 확인.** Expected: 지시문에 `# 작업자 보고`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** 위 세 파일 PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): hand the worker's report to the review and the result"`

### Task 4: 문서 재검토에 직전 지적과 "둠" 판정 넘기기

고칠 점 3번. 사용자가 이번에 넣기로 정했다(2026-12-24). 의존: Task 3(같은 파일)

**Files:**
- Modify: `src/flow/types.ts`(`StepState`), `src/flow/steps.ts`(`reviewStep`, `documentInput`), `src/flow/engine.ts`(`rule_findings`, `reworkInPlace`)
- Test: `test/flow-steps.test.ts`

**Interfaces:**
- Produces: `StepState.ruled?: Array<{ finding: ReviewFinding; action: 'fix' | 'keep'; reason?: string; by: '지휘자' | '사람' | '검토자' }>`
- 규칙:
  - 문서를 보는 검토 단계에만 적용한다. 전체 검토는 그대로 유지한다
  - 지적이 있는 회차가 끝나면 적는다: 지휘자가 정했으면 지적마다 그 판정과 이유, 사람이 정했으면 사람의 판정, 지휘자가 없으면 반려한 지적 전부를 `fix`(`검토자`)로. `fix`는 매 회차 새것으로 바꾸고 `keep`은 회차를 넘어 쌓는다
  - 검토할 문서를 만든 단계보다 앞으로 되돌리면 지운다. 바뀌기 전 문서에 대한 판정이기 때문이다
  - 다음 회차의 지시문에 `REVIEW_FORMAT` 앞에 아래를 넣는다. 없는 묶음은 뺀다

```
# 앞선 검토
이 문서는 아래 지적을 받고 고친 것이다. 문서 전체를 다시 검토한다.

## 고치기로 한 지적
고쳐졌는지 먼저 확인한다.
- [critical] 제목: 내용

## 그대로 두기로 한 지적
새로 확인한 사실이 없으면 다시 적지 않는다.
- [minor] 제목: 내용 (이유: …)
```

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a document that comes back is reviewed with what was decided about it', async (t) => {
  const { fx, id } = await startPlanReview(t, { conductor: true }); // chat → plan → review of the plan → approve
  const rounds = reviewBriefs(fx);
  assert.doesNotMatch(rounds[0], /# 앞선 검토/);
  assert.match(rounds[1], /## 고치기로 한 지적\n고쳐졌는지 먼저 확인한다\.\n- \[critical\] 잠금 없음/);
  assert.match(rounds[1], /## 그대로 두기로 한 지적\n.*\n- \[minor\] 옛 스크립트: .* \(이유: 이번 범위 밖\)/);
  assert.match(rounds[2], /옛 스크립트/, 'a kept finding stays known in every later round');
  assert.doesNotMatch(rounds[2], /잠금 없음/);
  assert.ok(id);
});
```

  (`startPlanReview`와 `reviewBriefs`는 이 테스트 파일에 만든다. 1회차 지적 둘 가운데 하나를 `fix`, 하나를 `keep`, 2회차에 새 지적 하나를 `fix`로 정한다)

  - `'the ruling of a person is handed on too'`, `'sending the work back behind the document forgets the rulings'`, `'a review of code changes gets no such section'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: 2회차 지시문에 `# 앞선 검토`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `test/flow-engine.test.ts` PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): tell a document review what was already decided"`

### Task 5: 이름 바꾸기

의존: 없음

**Files:**
- Modify: `src/flow/presets.ts`, `src/dashboard/flow.html`, `src/flow/engine.ts`, `src/flow/def-store.ts`, `src/hub/flows.ts`, `src/cli.ts`, `README.md`
- Test: `test/dashboard-flow.test.ts`, `test/hub-flow.test.ts`, `test/flow-catalog.test.ts`

**Interfaces:**
- Produces: `PRESETS`의 이름. `flow` → `오케스트레이션`, `design-then-implement` → `설계 후 바로 구현`, `sdd`는 `SDD` 그대로. id와 단계는 바꾸지 않는다
- 규칙: 아래처럼 바꾼다. 낱말만 바꾸고 문장은 그대로 둔다

| 곳 | 지금 | 바꿀 글 |
|---|---|---|
| `flow.html` 목록 | 흐름 목록, 새 흐름, 내 흐름, 기본 흐름 | 작업 루틴 목록, 새 작업 루틴, 내 작업 루틴, 기본 작업 루틴 |
| `flow.html` 탭과 고르는 칸 | 흐름 편집, 흐름 | 작업 루틴 편집, 작업 루틴 |
| `flow.html` 구현 방식 | 동시에 (flow) | 동시에 (오케스트레이션) |
| `flow.html`의 나머지 "흐름"(확인 창, 오류, 안내, `aria-label`, 새로 만들 때의 이름) | 흐름 | 작업 루틴 |
| 허브와 CLI의 안내(`engine.ts` 364·367·375·2594행, `def-store.ts` 322행, `flows.ts` 225·476행, `cli.ts` 845행) | 흐름 | 작업 루틴 |

  - 바꾸지 않는 것: AI가 읽는 글(`conductor.ts` 41행, `steps.ts` 120행, `engine.ts` 691행), 영어 문장, 코드와 CSS의 이름
  - README의 `**흐름 편집**`은 `**작업 루틴 편집**`으로 바꾸고, 기본 루틴을 부르는 곳이 있으면 새 이름을 쓴다
  - 사용자가 만든 루틴의 이름이 새 기본 이름과 같으면 저장할 때 지금 규칙대로 "같은 이름"이라고 나온다. 이미 저장된 것은 그대로 돌고 고칠 수 있다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('no screen or notice calls a routine 흐름', () => {
  const AI_TEXT = ['src/flow/conductor.ts', 'src/flow/steps.ts'];
  const left = sources('src').filter(({ file }) => !AI_TEXT.includes(file)).flatMap(({ file, lines }) =>
    lines.filter((line) => line.includes('흐름') && !line.includes('이 흐름에는 지휘자가 없음')).map((line) => `${file}: ${line.trim()}`));
  assert.deepEqual(left, []);
});

test('the built-in routines have their new names under the old ids', () => {
  assert.deepEqual(PRESETS.map(({ id, name }) => [id, name]),
    [['design-then-implement', '설계 후 바로 구현'], ['sdd', 'SDD'], ['flow', '오케스트레이션']]);
});
```

  (`sources`는 폴더의 `.ts`·`.js`·`.html`을 저장소 기준 경로와 함께 읽는다. `test/dashboard-settings.test.ts`의 `'no old menu name is left'`에 같은 방식이 있다)
- [ ] **Step 2: 실행해 실패 확인.** Expected: `flow.html`의 줄이 나와 FAIL
- [ ] **Step 3: 구현.** 지금 테스트의 기대값 가운데 옛 글을 새 글로 바꾼다
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): call them routines and name the built-in ones"`

### Task 6: 정지가 생긴 시각, 사람이 한 일, 카드 상태

의존: Task 2, 3

**Files:**
- Modify: `src/flow/types.ts`, `src/flow/limit-wait.ts`, `src/flow/engine.ts`, `src/flow/parallel.ts`, `src/flow/run-store.ts`, `src/hub/flows.ts`(요청 칸), `src/dashboard/flow.html`(`sendAnswer`, `ACTION_NAMES`)
- Test: `test/flow-engine.test.ts`, `test/flow-limit-wait.test.ts`, `test/flow-parallel.test.ts`, `test/flow-run-store.test.ts`, `test/hub-flow.test.ts`

**Interfaces:**
- Produces:

```ts
// types.ts
// Pause, TaskPause:       since?: number        when the wait began; absent in runs saved before it was recorded
// StepState, TaskState:   limitSince?: number   when the limit wait began that no completed call has ended yet
// FlowRun:                card?: 'open' | 'closed'
// limit-wait.ts
export function sinceOf(spot: { limitSince?: number }, kind: string, now: number): number;
//   limit_wait: spot.limitSince, set now when it is missing. Any other kind clears limitSince and gives now.
// engine.ts
chatSend(runId: string, nodeId: string, text: string, visit?: number): Promise<void>;
chatConfirm(runId: string, nodeId: string, visit?: number): Promise<void>;
closeCard(runId: string): void;   // 409 '끝나지 않은 실행의 카드는 닫을 수 없음' while finishedAt is absent
```

- 규칙:
  - `since`를 붙이는 곳은 정지를 만드는 다섯 곳 모두다: 엔진의 `pauseStep`·`failTask`, `parallel.ts`의 `pauseTask`와 합치기 충돌, `run-store.ts`의 `pauseForRecovery`
  - `limitSince`는 `limitAuto`를 지우는 곳에서 함께 지운다(그 단계나 작업의 호출이 끝났을 때, 건너뛸 때). `reworkInPlace`에서도 지운다. 자동으로 잇기를 켜고 끌 때는 지우지 않는다
  - `card`: 새 실행은 `open`, 시작하지 못해 닫힌 실행(`closeStart`)은 `closed`. 읽을 때 끝나지 않았는데 값이 없으면 `open`으로 본다
  - 사람이 한 일을 `decisions`에 남긴다. 지금 없는 것만 더하고 `by`는 붙이지 않는다: `retry`(단계와 작업), `recheck`(한도 대기와 종료 확인), `cancel`(`nodeId`는 지금 단계, 없으면 마지막 단계). 지휘자가 다시 시도하게 한 것과 타이머가 다시 확인한 것은 남기지 않는다(각각 지휘자 기록과 `auto_resume`에 있다)
  - 이 기록은 엔진의 판단에 쓰이지 않는다. `confirm`, `skip`, `reworkTo`가 있는 것만 읽는 지금 코드를 그대로 둔다
  - `visit`를 주면 지금 정지의 번호와 같아야 한다. 다르면 지금 문장 `정지가 바뀌었음(오래된 화면이거나 이미 처리됨)`으로 409다. 주지 않으면 지금처럼 받는다. `POST …/chat`과 `…/chat/confirm`의 칸에 `visit`를 더하고, `resolve`는 이미 받는다
  - 예전 화면도 다시 시도와 중단에 `visit`를 보낸다(1.22.1 허브도 받는 칸이다). 기록에 `다시 확인`과 `취소`라는 이름이 나온다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a limit wait that comes back before any call completed keeps its start', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start();
  fx.limitValues.codex = { fiveHour: { usedPercent: 90, resetsAt: null }, updatedAt: 1 };
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'limit_wait');
  const first = fx.pause(id);
  await fx.engine.resolve(id, 'implement', 'recheck', { visit: first.visit });
  await fx.until(id, (r) => (r.steps.implement.pause?.visit ?? 0) > first.visit);
  assert.equal(typeof first.since, 'number');
  assert.equal(fx.pause(id).since, first.since);
  assert.deepEqual(fx.get(id).decisions.map((d) => [d.action, d.by]), [['confirm', undefined], ['recheck', undefined]]);
});

test('an answer to a stop that has gone is refused', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start();
  await fx.pauseOf(id, 'chat');
  const { visit } = fx.pause(id);
  await fx.engine.chatSend(id, 'chat', '첫 말', visit);
  await fx.until(id, (r) => (r.steps.chat.pause?.visit ?? 0) > visit);
  await assert.rejects(fx.engine.chatSend(id, 'chat', '늦은 말', visit), /정지가 바뀌었음/);
  await assert.rejects(fx.engine.chatConfirm(id, 'chat', visit), /정지가 바뀌었음/);
});
```

  - `'a limit wait after finished work begins anew'`: 순서대로 구현하는 단계에서 T1이 한도 대기 뒤 끝나고 T2가 다시 한도에 걸리면 `since`가 더 늦다
  - `'every kind of stop says when it began'`: 승인, 실패, 되돌릴 횟수 소진, 합치기 충돌, 작업 실패, 재시작 복구의 `since`가 숫자다
  - `'retry and cancel of a person are kept, those of the conductor are not repeated'`
  - `'a card is open from the start, closes once the run ended, and a start that failed has none'`
  - `flow-run-store`: `card`가 없는 파일 둘(끝난 것, 멈춘 것)을 읽으면 뒤의 것만 `open`이다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `since`가 `undefined`라 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `flow-*`, `hub-flow`, `dashboard-flow` 테스트 PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): keep when a stop began, what a person did and the state of the card"`

### Task 7: 카드 값과 주소

의존: Task 6

**Files:**
- Create: `src/flow/card.ts`, `test/flow-card.test.ts`
- Modify: `src/shared/types.ts`, `src/shared/constants.ts`, `src/hub/flows.ts`, `src/hub/features.ts`, `src/hub/server.ts`, `src/flow/errors.ts`, `src/flow/engine.ts`(시작 충돌), `src/dashboard/flow.html`(`sendChat`, `confirmChat`)
- Test: `test/hub-flow.test.ts`, `test/hub-flow-gate.test.ts`, `test/hub-features-flow-settings.test.ts`, `test/dashboard-flow.test.ts`

**Interfaces:**
- Consumes: `Pause.since`, `FlowRun.card`, `isCopiedWait`, `outOfChecks`, `mainPath`, `planTasksOf`
- Produces(`card.ts`):

```ts
export type StepFill = 'todo' | 'run' | 'wait' | 'done' | 'skip' | 'fail';
export interface FlowWait {
  key: string;                      // the same while it is the same wait: see D2
  kind: Pause['kind'] | 'merge_conflict';
  nodeId: string; taskId?: string;
  since: number;                    // run.updatedAt in runs saved before since was recorded
  permission?: true;                // failure: a permission check refused it
  resetsAt?: number | null; auto?: boolean; autoOff?: true;   // limit_wait only
}
export interface FlowCard {
  id: string; rev: number; defId: string; defName: string; repoId: string;
  status: RunStatus; current: string | null; createdAt: number; updatedAt: number; finishedAt?: number;
  title: string;
  path: Array<{ id: string; label: string; phase?: string; kind: StepKind; fill: StepFill }>;
  waits: FlowWait[];
  judging?: true;
  tasks?: { done: number; total: number };
  shown: boolean;
}
export function titleOf(instruction: string): string;
export function flowCard(run: FlowRun): FlowCard;
```

- 규칙:
  - `title`: 비어 있지 않은 첫 줄에서 앞의 `#`들과 공백을 빼고 200자까지. 모두 비면 실행 id
  - `path`: 큰길 순서. `fill`은 끝남 `done`, 건너뜀 `skip`, 시작 전 `todo`, 도는 중과 지휘자가 보는 중 `run`, 사람을 기다림 `wait`. 끝난 실행에서 실패하거나 중단된 단계는 `fail`, 취소된 단계는 `todo`
  - `waits`: 끝나지 않은 실행에서 지휘자가 보는 중이 아닌 정지. 단계의 것이 앞이고, 작업의 것은 계획의 순서다. `isCopiedWait`인 단계의 정지는 뺀다. 지휘자가 보는 정지만 있으면 `waits`는 비고 `judging: true`
  - `key`: 한도 대기는 `limit:<nodeId>:<taskId>:<since>`, 나머지와 `since`가 없는 것은 정지 번호. `autoOff`는 자동으로 잇기가 세 번 실패해 꺼진 때(`outOfChecks`이고 `autoResume`이 `false`)
  - `tasks`: 지금 단계가 구현이고 반복 방식이 아닐 때만. 동시 구현은 합친 작업 수, 아니면 끝난 작업 수
  - `shown`: `card === 'open'`이고, 작업 폴더를 만드는 중(`running`인데 `worktree`가 없고 끝나지 않음)이 아닐 때
- Produces(메시지와 주소):

```ts
// types.ts
//   { type: 'flow_runs'; runs: FlowCard[]; pauseAt: PauseAt; problems: string[] }   problems: run files that could not be read
//   { type: 'flow_run'; run: FlowRun; card: FlowCard }
//   { type: 'flow_config'; pauseAt?: PauseAt }                                      pauseAt when the settings changed
// FlowRunSummary is gone: FlowCard has all of its fields
// errors.ts:  FlowError(code, message, details?: Record<string, unknown>); details are spread next to `error` in the answer
```

  - `constants.ts`의 `FLOW_CARDS_FEATURE = 'flow_cards'`: `FLOW_FEATURE`를 보내는 대시보드에 함께 보낸다(D9). 예전 화면은 이 표시를 받았을 때만 대화와 확정에 `visit`를 보낸다
  - `POST /api/flows/runs/:id/close` → `{ ok: true }`. 본문 칸 없음
  - `POST /api/flows/runs`의 409(같은 저장소에서 끝나지 않은 실행이 있음)에 `runs: string[]`(그 실행의 id)
  - `GET /api/flows/meta`에 `allowFullAccess: boolean`
  - `POST /api/settings/features/flow/repos` → `{ ok: true, ids: string[] }`(목록에 놓인 순서). 이미 있는 저장소라 거절하는 409에 `id`(목록에 있는 것의 id)
  - `flow_run`은 지금처럼 100ms를 모아 보낸다. 카드는 보낼 때 계산한다. 작업 루틴을 켜면 지금처럼 `flow_runs`를 다시 보낸다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('the card says what waits for a person and since when', () => {
  const run = plannedRun(); // chat, plan, approve, implement(parallel T1..T3), review
  run.steps.implement.status = 'running';
  run.steps.implement.tasks = {
    T1: task('merged'), T2: task('awaiting', { visit: 7, kind: 'merge_conflict', files: ['a'], since: 50 }),
    T3: task('failed', { visit: 8, kind: 'failure', error: 'x', since: 60, judging: true }),
  };
  const card = flowCard(run);
  assert.deepEqual(card.waits, [{ key: '7', kind: 'merge_conflict', nodeId: 'implement', taskId: 'T2', since: 50 }]);
  assert.equal(card.path.find((s) => s.id === 'implement')!.fill, 'wait');
  assert.deepEqual(card.tasks, { done: 1, total: 3 });
  run.steps.implement.tasks.T2.pause!.judging = true;
  assert.deepEqual([flowCard(run).waits, flowCard(run).judging], [[], true]);
});

test('the title is the first line with something in it', () => {
  assert.equal(titleOf('\n\n## 버전 번호를 바꾼다\n본문'), '버전 번호를 바꾼다');
  assert.equal(titleOf('가'.repeat(300)).length, 200);
});
```

  - `'a limit wait keeps its key while it is checked again'`, `'three checks in a row that failed are told'`, `'a wait copied onto the step by 1.20.0 is not told twice'`
  - `'which runs have a card'`: 작업 폴더를 만드는 중, 시작 실패, 닫음, `card` 없이 끝난 옛 실행, 재시작으로 멈춘 실행 → `false`, `false`, `false`, `false`, `true`
  - `'fills of a run that ended'`: 완료, 취소, 중단
  - `hub-flow`: `flow_runs`와 `flow_run`의 카드 모양이 같다. 카드에 `steps`가 없다(D1). 닫으면 모든 대시보드가 `shown: false`인 카드를 받고, 도는 실행을 닫으면 409다. 같은 저장소에서 다시 시작하면 409와 `runs`가 온다. 원격 대시보드는 아무것도 받지 않는다
  - `hub-features-flow-settings`: 저장소 둘을 한 번에 더하면 `ids`가 둘이다. 이미 있는 것을 다른 경로(연결된 worktree)로 더하면 409와 있던 것의 `id`가 온다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `card.js`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실제 실행 파일로 확인.** `~/.claude-alarm/flows/runs/mxzntt0a-3900cfcf.json`을 임시 폴더에 복사해 `flowCard`를 돌린다. 단계 여덟 개가 모두 `done`이고, 제목이 `docmcp의 버전 번호를 소수 방식으로 바꾼다. …`이고, `shown`이 `false`다. 원본은 읽기만 한다
- [ ] **Step 5: 실행해 통과 확인.** 위 파일들과 `test/dashboard-flow.test.ts` PASS
- [ ] **Step 6: 커밋.** `git commit -m "feat(hub): send one card for each run and let it be closed"`

### Task 8: 밖으로 나가는 알림

의존: Task 7

**Files:**
- Create: `src/hub/flow-notices.ts`, `src/hub/sent-messages.ts`, `test/flow-notices.test.ts`, `test/hub-flow-notices.test.ts`(포트 7950)
- Modify: `src/hub/flows.ts`, `src/hub/server.ts`, `src/hub/telegram.ts`, `src/shared/hub-text.ts`
- Test: `test/telegram-delivery.test.ts`

**Interfaces:**
- Consumes: `FlowCard`, `FlowWait`
- Produces:

```ts
// flow-notices.ts
export interface FlowNotice { kind: FlowWait['kind'] | 'auto_off' | 'done'; defId: string; defName: string; repoId: string; step?: string; taskId?: string }
export class FlowNotices {
  constructor(file: string, send: (notice: FlowNotice) => void);
  start(cards: FlowCard[]): void;   // once, after the hub has marked what a restart cut off
  observe(card: FlowCard): void;    // with every flow_run that is sent
}
export function noticeText(notice: FlowNotice, language: Language): { title: string; message: string; level: NotifyLevel };
// sent-messages.ts
export class SentMessages { constructor(file: string, max?: number); add(key: string): void; has(key: string): boolean } // the newest 300, kept in the file
// telegram.ts
new TelegramBot(config, language, routineNotices?: SentMessages);
sendRoutineNotice(title: string, message: string): Promise<void>;
```

- 규칙:
  - 알리는 것: 새 `key`가 나타난 기다림(대화 `chat`은 뺀다), 자동으로 잇기가 꺼짐(`<key>:off`), 완료(`status: 'done'`으로 끝남). 취소와 중단은 알리지 않는다
  - 한 번 알린 `key`는 실행이 끝날 때까지 기억한다. 한도 대기를 다시 확인하는 동안 `waits`가 잠깐 비어도 다시 알리지 않는다. 실행이 끝나면 그 실행의 기록을 지운다
  - 파일은 `<flow 폴더>/notices.json`, 모양은 `{ [runId]: string[] }`이다. 없으면 `start()`가 끝날 때까지 적기만 하고 보내지 않는다. 읽을 수 없는 파일도 없는 것으로 본다. 쓰지 못하면 경고만 남기고 알림은 보낸다
  - `FlowManager`는 `flow_run`을 보낼 때 같은 카드로 `observe`를 부르고, 복구가 끝나면 `start`를 부른다. 정지와 지휘자의 판단 시작은 같은 순간에 저장되므로, 100ms 뒤의 카드에는 지휘자가 맡았는지가 이미 있다. 판단하는 동안은 `waits`가 비어 알리지 않는다
  - 제목은 `[<루틴 이름>] <상황>`, 내용은 `<저장소> · <단계>`이고 작업이면 ` · <작업 id>`를 붙인다. 루틴 이름은 기본 루틴이면 `preset.<id>`, 아니면 저장된 이름이다. 수준은 실패와 합치기 충돌이 `error`, 완료가 `success`, 나머지가 `warning`이다
  - 데스크톱과 Webhook은 `notifier.notifyWithSession(undefined, undefined, …)`, 텔레그램은 `sendRoutineNotice`로 보낸다. 언어는 허브의 언어다
  - 텔레그램: 보낸 메시지의 번호를 `<봇 id>:<채팅 id>:<메시지 번호>`로 `<flow 폴더>/telegram-messages.json`에 남긴다. 봇 id는 토큰의 `:` 앞부분이다(토큰은 저장하지 않는다). 그 메시지에 온 답장은 글이든 사진이든 세션에 넘기지 않고 `routine.answerThere`로 답한다. 이 확인은 `handleIncomingMessage`에서 채팅 확인 바로 다음에 한다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a wait is told once, also across a restart, and the end is told', () => {
  fs.writeFileSync(file, '{}');
  const first = open(file);
  first.notices.start([]);
  first.notices.observe(card({ waits: [limit(100)] }));
  first.notices.observe(card({ waits: [] }));           // it is being checked again
  first.notices.observe(card({ waits: [limit(100)] })); // still over the limit
  assert.deepEqual(first.sent.map((n) => n.kind), ['limit_wait']);
  const again = open(file);
  again.notices.start([card({ waits: [limit(100), recovery('9')] })]);
  assert.deepEqual(again.sent.map((n) => n.kind), ['recovery']);
  again.notices.observe(card({ waits: [], finishedAt: 5, status: 'done' }));
  assert.deepEqual(again.sent.map((n) => n.kind), ['recovery', 'done']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
});

test('a reply to a routine notice goes to no session, also after a restart', async (t) => {
  const { bot, calls, texts } = setup(t, [s('a')], true, new SentMessages(file));
  await bot.sendRoutineNotice('[SDD] 승인을 기다립니다', 'repo · 계획 승인');
  const later = setup(t, [s('a')], true, new SentMessages(file));
  await say(later.bot, '승인', { message_id: 2, reply_to_message: { message_id: 7 } });
  assert.deepEqual([texts, later.texts], [[], []]);
  assert.equal(sent(later.calls).at(-1), 'Answer routines in the dashboard.');
  assert.ok(calls.length);
});
```

  - `'the first start after an upgrade tells nothing that was there'`: 파일이 없으면 있던 기다림은 조용히 적고, `start` 뒤에 생긴 것부터 알린다
  - `'a chat answer, a cancelled run and one that was stopped are not told outside'`
  - `'automatic going on that gave up is told once more'`
  - `'a notice holds no text of the request or of an error'`: 요청과 오류에 `비밀`을 넣은 실행의 모든 알림에 그 글자가 없다
  - `'another bot or chat with the same message number is not held back'`
  - `hub-flow-notices`: 지휘자가 있는 흐름의 실패는 판단하는 동안 Webhook에 오지 않고, 사람에게 넘어오면 한 번 온다. 지휘자가 다시 시도해 풀리면 오지 않는다. Webhook은 테스트가 연 HTTP 서버로 받는다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `flow-notices.js`가 없어 FAIL
- [ ] **Step 3: 구현.** 문구는 표의 "허브가 밖으로 보내는 글"
- [ ] **Step 4: 실행해 통과 확인.** 위 파일들과 `test/hub-text.test.ts`, `grep -l TelegramBot test/*.ts`로 나온 파일 PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(hub): notify when a routine waits for a person or ends"`

### Task 9: 흐름이 부른 AI의 카드 숨기기

의존: 없음

**Files:**
- Modify: `src/agy/run.ts`, `src/agy/serve-mode.ts`, `src/channel/server.ts`, `src/codex/run.ts`, `src/codex/mapping.ts`, `src/flow/agents.ts`
- Test: `test/channel-agy.test.ts`, `test/codex-mapping.test.ts`, `test/codex-run.test.ts`, `test/codex-adapter.test.ts`, `test/flow-agents.test.ts`, `test/gemini-run.test.ts`
- Create: `test/channel-agy-flow.test.ts`

**Interfaces:**
- Produces:

```ts
// serve-mode.ts:  ServeMode + flow: boolean     CLAUDE_ALARM_AGY_RUN === 'flow'; run stays CLAUDE_ALARM_AGY_RUN === '1'
// run.ts (agy):   runGeminiTask({ …, owner?: 'run' | 'flow' })    default 'run' → '1'
// mapping.ts:     export const FLOW_THREAD_SOURCE = 'claude-alarm-flow'; isTrackable() is false for such a thread
// run.ts (codex): CodexRunOptions.threadSource?: string           default RUN_THREAD_SOURCE
```

- 규칙:
  - 흐름의 호출(`runGeminiAgent`, `runCodexAgent`)만 `owner: 'flow'`, `threadSource: FLOW_THREAD_SOURCE`를 준다. `claude-alarm gemini run`과 `codex run`은 지금 그대로다
  - `mode.flow`인 채널 서버는 허브에 연결하지 않고, 도구 목록이 비어 있고, `instructions`를 주지 않는다. MCP 연결은 정상으로 맺는다
  - `threadSource`는 대화를 만들 때만 붙는다. 업그레이드 전에 흐름이 만든 대화를 이어 부르면 그 실행이 끝날 때까지 지금처럼 카드가 나온다
  - 확인해 둔 사실(codex-cli 0.178.0): `thread/read`와 `thread/started`에는 `threadSource`가 있고 `thread/list`에는 없다. 어댑터는 앞의 둘로 대화를 받으므로 이 표시로 가를 수 있다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('an agy call of a routine leaves no card and has no tools', async () => {
  // the setup of channel-agy-run.test.ts with CLAUDE_ALARM_AGY_RUN: 'flow'
  assert.deepEqual((await client.listTools()).tools, []);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(connections, 0);
});

test('a conversation of a routine is not followed', () => {
  assert.equal(isTrackable(thread({ threadSource: FLOW_THREAD_SOURCE })), false);
  assert.equal(isTrackable(thread({ threadSource: RUN_THREAD_SOURCE })), true);
});
```

  - `codex-adapter`: 이 표시가 붙은 `thread/started`와 `thread/read`에 세션이 등록되지 않고, 표시가 없는 대화는 지금처럼 등록된다
  - `flow-agents`: 두 호출에 표시가 붙는다. `gemini-run`, `codex-run`: 직접 부른 것에는 지금 값이 붙는다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `flow`가 없어 허브에 연결해 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실제 CLI로 확인.** 임시 폴더에서 `npm run build`한 `dist`로 한다. 사용자의 `~/.gemini` 설정은 고치지 않는다
  1. `CLAUDE_ALARM_AGY_RUN=flow`로 `node dist/channel/server.js --agent agy`를 MCP 클라이언트로 열어 도구 목록이 비어 있는지 본다
  2. 전역 설치를 바꾸지 않고는 agy가 새 채널 서버를 쓰게 할 수 없다. 도구가 없는 MCP 서버를 agy가 문제 삼지 않는지는 나의 Task 11에서 실제 루틴을 돌릴 때 본다. 답이 비거나 오류가 나면 도구 목록은 지금대로 주고 연결만 하지 않는다
- [ ] **Step 5: 실행해 통과 확인.** 위 파일들 PASS
- [ ] **Step 6: 커밋.** `git commit -m "feat(flow): show no session card for the AIs a routine calls"`

### Task 10: "이미 답함"으로 치운 요청을 채널에 알리기

1번 배포에서 넘어온 것. 의존: Task 8(같은 파일)

**Files:**
- Modify: `src/shared/types.ts`, `src/hub/server.ts`(`dismissPermission`), `src/channel/server.ts`, `src/channel/terminal-answers.ts`
- Test: `test/hub-waiting.test.ts`, `test/terminal-answers.test.ts`

**Interfaces:**
- Produces: `{ type: 'permission_dismissed'; sessionId: string; requestId: string }`(허브 → 채널), `TerminalAnswers.dismissed(requestId: string): void`
- 규칙: 대시보드에서 `이미 답함`을 누르면 허브가 그 세션의 채널에 알린다. 채널은 그 요청을 다시 보낼 목록에서 뺀다. 그 뒤 재연결하거나 허브를 재시작해도 그 요청이 다시 뜨지 않는다. 실수로 치운 요청에 텔레그램에서 늦게 답하면 지금처럼 세션에 전달된다. 이 메시지를 모르는 옛 채널 서버는 지금처럼 다시 보낸다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a request that was marked as answered is not sent again', () => {
  const { sent, answers } = setup();
  answers.requested(request('r1'));
  answers.requested(request('r2'));
  answers.dismissed('r1');
  answers.resend();
  assert.deepEqual(sent.slice(2).map((m) => [m.type, m.requestId, m.restored]), [['permission_request', 'r2', true]]);
});
```

  - `hub-waiting`: `permission_dismiss`를 보내면 세션이 `permission_dismissed`를 받는다. 지금 `'dismissing sends nothing to the session and keeps the answer usable'`은 "답은 보내지 않는다"로 고치고, 늦은 `allow`가 전달되는 부분은 그대로 둔다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `dismissed`가 없어 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` PASS, `npx tsc --noEmit` 0, `npm run build` 성공
- [ ] **Step 5: 커밋.** `git commit -m "fix(channel): do not bring back a request that was marked as answered"`
