# 한도 대기에서 고르기 (3단계) 구현계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 흐름이 한도 대기로 멈췄을 때 다른 모델로 진행, 한도 무시, 검토 건너뛰기를 고를 수 있게 하고, 기다리기로 하면 초기화 뒤 스스로 이어지게 한다. 사용률 기준은 설정 화면에서 바꾼다.

**Architecture:** 저장된 흐름 사본(`run.definition`)은 고치지 않는다. 단계 상태에 "이 담당 목록은 이렇게 부른다"는 기록(`overrides`)을 두고, 부를 모델을 고르는 `pickRole` 한 곳과 권한 검사가 이 기록을 읽는다. 한도 대기에는 막힌 담당 목록을 함께 적는다. 자동으로 잇기는 엔진이 가진 타이머 하나가 맡고, 시각은 실행 파일에서 다시 계산한다.

**Tech Stack:** TypeScript(ESM, tsup), `node:test` + tsx, `src/dashboard/flow.html`과 `src/dashboard/index.html`의 인라인 스크립트.

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2026-12-23-흐름-3단계-한도-대기와-산출물-크게-보기-설계.md`(2026-12-23 사용자 승인). 상위 설계 `2026-12-22-흐름을-웹에서-끝까지-돌리기-설계.md`와 다르면 앞 문서가 우선한다.

**목업:** [한도 대기 목업](2026-12-23-flow-limit-wait-mockup.html)의 A(①~④)와 E(⑪). 같은 파일의 B·C·D는 4단계 것이라 만들지 않는다.

## Global Constraints

- 기준 코드: `main` 6d4f79c(1.20.0). 1.20.0에서 저장한 흐름과 실행이 그대로 열리고, 업그레이드한 것만으로 멈춘 실행이 움직이지 않는다
- 사용자가 고르지 않았는데 다른 모델을 부르거나 기준을 넘겨 부르지 않는다. 지휘자는 이 선택을 대신하지 않는다
- 지휘자와 도움 호출(`call.side`)에는 담당 바꾸기와 무시를 적용하지 않는다
- 기준의 처음 값은 Claude 80, GPT(codex) 80, Gemini 85다. 1~100의 정수이고, 사용률이 이 값 이상이면 멈춘다
- 자동 잇기: 초기화 시각 + 1분, 자동 확인 사이 최소 5분, 성공한 호출 없이 3번 이어지면 끈다
- 이번에 하지 않는 것: 세션 화면, 마크다운 대화, 산출물 팝업, 회차별 검토 이력, 구현의 작업별 리뷰 건너뛰기, 텔레그램·원격에서 고르기
- Flow 화면 문구는 한국어, Settings 문구는 영어다. 주석은 영어로, 코드에서 역추론할 수 없는 것만 쓴다. 새 의존 패키지 없음
- 테스트에서 실제 `codex`·`claude`·`agy`를 실행하지 않는다. 허브를 띄우는 확인은 HOME을 격리하고 7900 포트를 쓰지 않는다. 프로세스는 자기 PID만 종료한다
- 남겨 둔 실행 `mxzntt0a-3900cfcf`는 이 계획에서 건드리지 않는다(배포 뒤 확인에 쓴다)
- 파일 하나 테스트: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 확인: `npm test`(부하 때문에 실패하면 `--test-concurrency=6`으로 한 번 더), `npx tsc --noEmit`
- 커밋은 그 작업의 Files에 적은 파일만 이름으로 `git add`한다. 이 계획과 목업은 브랜치의 첫 커밋에 넣는다

## Review Focus

- 모델을 고르는 사이 초기화 시각이 지나 자동으로 이어짐: 늦게 누른 `진행`은 "정지가 바뀌었음"으로 거절되고 AI를 두 번 부르지 않는다 (Task 6)
- PC가 절전에 들어갔다가 초기화 시각을 넘겨 깨어남: 타이머가 처음 계산한 시간만큼 더 기다리지 않고 1분 안에 이어진다 (Task 6)
- 검토자 둘이 서로 다른 AI의 한도에 걸렸는데 하나만 모델을 고름: 고른 쪽만 진행하고, 남은 쪽만 막힌 목록으로 다시 멈춘다 (Task 3)
- `config.json`의 기준을 손으로 잘못 적음(`"80%"`, `0`, `101`, 하나만 적음): 잘못된 AI만 처음 값을 쓰고 문제를 알린다. 흐름은 계속 돈다 (Task 1)
- 모델을 고르는 중에 같은 실행의 새 소식이 와서 화면을 다시 그림: 고른 값이 그대로 남는다 (Task 8)

## 설계에서 더 정한 것

| 번호 | 정한 것 | 이유 |
|---|---|---|
| D1 | 기록은 `StepState.overrides`에 둔다. 되돌림(`reworkInPlace`)은 단계 상태를 새로 만들지 않으므로 다시 검토할 때도 남는다 | 설계의 "그 실행이 끝날 때까지 같은 단계에서" |
| D2 | 같은 담당 목록인지는 ai·model·effort와 순서가 모두 같은지로 본다. 수정 담당이나 반복처럼 목록의 뒷부분만 부르는 호출은 그 뒷부분을 원래 목록으로 본다 | 그때 실제로 막힌 목록이다 |
| D3 | 자동 잇기를 끈 자리(사용자가 끔, 3번 이어져 꺼짐)는 `다시 확인` 뒤 또 막혀도 꺼진 채로 둔다. 성공한 호출이 있거나 사용자가 다시 켜면 처음으로 돌아간다 | 끈 것이 누르자마자 다시 켜지면 뜻과 다르다 |
| D4 | 검토자들의 정지가 섞이면 무효 → 실패·권한 정지 → 한도 대기(모두 합침) → 일반 실패 순서로 고른다. 종료 미확인이 있으면 지금처럼 실패가 먼저다 | 무시한 호출의 실패가 한도 대기에 묻히면 자동으로 다시 불린다 |
| D5 | 건너뛸 때 답한 검토자가 한 명이라도 있으면 판정 "건너뜀(일부 검토)"인 산출물을 새로 만들고 앞의 것을 비활성으로 바꾼다. 모두 답한 뒤(예: 지휘자 판정 중 재시작) 건너뛴 때도 같다 | "통과"로 적힌 산출물이 승인 칸에 남지 않게 한다 |
| D6 | 주간 100% 규칙은 모든 AI에 더하되, 화면 위쪽의 "기준" 문구에는 넣지 않고 걸렸을 때만 보인다. Gemini 대화는 지금의 주간 규칙이 이미 더 엄격해 더하지 않는다 | 늘 보이는 문구가 길어지지 않게 한다 |
| D7 | 단계의 `다시 확인`·`건너뛰기`도 화면이 `visit`을 함께 보낸다. 값이 있으면 지금 정지와 같은지 본다. 없으면 지금처럼 받는다 | 자동 잇기 때문에 화면을 보는 사이 정지가 바뀔 수 있다 |
| D8 | 1.20.0의 동시 구현 실행에 남은 "단계로 복사된 한도 대기"는 고치지 않고 읽을 때만 무시한다. 작업의 정지를 기준으로 삼는다 | 저장된 실행 파일을 바꾸지 않는다 |

### 옛 흐름과 실행에서 달라지는 것

- Gemini는 5시간 사용률이 정확히 85%일 때도 멈춘다. 문구는 "잔여"가 아니라 "사용"으로 나온다(설계에서 정함)
- 주간 사용률이 100%면 세 AI 모두 멈추거나 목록의 다음 모델로 넘어간다(설계에서 정함)
- 동시 구현의 작업이 모두 한도에 걸리면 단계 상태는 `limit_wait`이지만 `step.pause`가 없다. 단계 전체의 `다시 확인` 대신 작업마다 누른다(설계에서 정함)

## 파일 구조

| 파일 | 책임 |
|---|---|
| `src/flow/limits.ts` | 기준 값, 막히는지 판단, 실제로 바닥났는지 판단 |
| `src/flow/limit-wait.ts` (새 파일) | 담당 기록 찾기·쓰기, 막힌 목록 합치기, 옛 한도 대기 읽기, 자동 잇기 시각. 모두 실행 데이터만 다루는 함수라 엔진 없이 테스트한다 |
| `src/flow/engine.ts` | 고른 것을 적용해 부르기, 권한 검사, 고르기·건너뛰기 요청, 타이머 |
| `src/flow/steps.ts`, `parallel.ts`, `schedule.ts` | 검토자들의 정지 합치기, 건너뛴 검토의 산출물과 승인, 작업별 한도 대기 |
| `src/flow/policy.ts`, `settings.ts`, `src/hub/features.ts`, `src/hub/flows.ts` | 기준 읽기·저장, 요청 받기 |
| `src/dashboard/index.html` | Settings의 "Pause before the limit" |
| `src/dashboard/flow.html` | 한도 대기 칸, 승인 칸, 단계 정보와 기록 |

## 작업 순서

1 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10이 차례다(3~7이 모두 `engine.ts`를, 8·9가 `flow.html`을 고친다). 2는 1 뒤에 3~7과 동시에 할 수 있다.

---

### Task 1: 사용률 기준을 설정값으로 읽기, 주간 100%

의존: 없음

**Files:**
- Modify: `src/flow/types.ts`, `src/flow/limits.ts`, `src/flow/policy.ts`, `src/flow/engine.ts`(`pickRole`), `src/hub/flows.ts`(meta), `src/shared/types.ts`(`FlowConfigInput`), `src/dashboard/flow.html`(`limitRules`·`limitView`·`renderLimits`)
- Test: `test/flow-limits.test.ts`, `test/flow-policy.test.ts`, `test/flow-engine.test.ts`, `test/flow-parallel.test.ts`, `test/hub-flow.test.ts`, `test/dashboard-flow.test.ts`

**Interfaces:**
- Produces:
  - `type PauseAt = Record<Ai, number>`(`types.ts`), `DEFAULT_PAUSE_AT: PauseAt = { claude: 80, codex: 80, gemini: 85 }`(`limits.ts`)
  - `checkLimit(snap: LimitSnapshot, kind: StepKind, now: number, pauseAt: PauseAt = DEFAULT_PAUSE_AT): LimitCheck`
  - `FlowPolicy.pauseAt(): PauseAt`, `FlowConfigInput.pauseAt?: unknown`, `/api/flows/meta` 응답의 `pauseAt`
  - 화면: `limitView(ai, snapshot, kind, now, pauseAt)`. `pauseAt`이 없으면(옛 허브, 읽기 전) 처음 값
- 규칙:
  - 5시간: `used >= pauseAt[ai]`. 이유 `5시간 <n>% 사용`, 기준 `5시간 사용 <pauseAt>% 이상`. 세 AI가 같은 문구다
  - Gemini 대화의 주간 규칙(잔여 30% 미만)과 문구는 그대로다
  - 그 밖의 모든 호출: 주간 `used >= 100`. 이유 `주간 100% 사용`, 기준 `주간 사용 100%`. 초기화 시각이 지난 창은 지금처럼 0%다
  - 정책: `pauseAt`이 객체가 아니면 `pauseAt must be an object.`, 값이 1~100의 정수가 아니면 `pauseAt.<ai> must be an integer from 1 to 100.`을 문제로 남기고 그 AI만 처음 값을 쓴다. 없는 키는 문제없이 처음 값이다
  - `pickRole`은 부를 때마다 `this.deps.policy().pauseAt()`을 읽는다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('each AI pauses at the percentage it is given', () => {
  const at = { claude: 50, codex: 100, gemini: 20 };
  const check = (ai: Ai, used: number) => checkLimit(snap(ai, { fiveHour: win(used), updatedAt: NOW }), 'write', NOW, at);
  assert.deepEqual([check('claude', 49).ok, check('claude', 50).ok], [true, false]);
  assert.deepEqual([check('codex', 99).ok, check('codex', 100).ok], [true, false]);
  const gemini = check('gemini', 20);
  assert.ok(!gemini.ok);
  assert.equal(gemini.reason, 'Gemini 5시간 20% 사용 (그룹 한도)');
  assert.equal(gemini.threshold, '5시간 사용 20% 이상이면 차단');
});

test('a used-up week blocks every AI until the weekly reset', () => {
  for (const ai of ['claude', 'codex', 'gemini'] as const) {
    const full = checkLimit(snap(ai, { fiveHour: win(10), sevenDay: win(100, later + HOUR), updatedAt: NOW }), 'write', NOW);
    assert.ok(!full.ok, ai);
    assert.match(full.reason, /주간 100% 사용/);
    assert.equal(full.resetsAt, later + HOUR);
    assert.equal(checkLimit(snap(ai, { fiveHour: win(10), sevenDay: win(99), updatedAt: NOW }), 'write', NOW).ok, true, ai);
    assert.equal(checkLimit(snap(ai, { fiveHour: win(10), sevenDay: win(100, NOW - 1), updatedAt: NOW }), 'write', NOW).ok, true, ai);
  }
});
```

  - `'Gemini blocks at 85% used by default'`: 85는 막히고 84는 통과한다(지금 테스트의 85 통과를 바꾼다)
  - `'a wrong pauseAt value keeps the default of that AI and is reported'`(`flow-policy`): `{ claude: '80%', codex: 0, gemini: 40 }` → `{ claude: 80, codex: 80, gemini: 40 }`과 문제 2개. `{ codex: 30 }`은 문제 0개. `[]`와 `101`, `50.5`도 본다
  - `'a lowered percentage applies to the next call without a restart'`(`flow-engine`): codex 30% 사용. 첫 codex 호출이 도는 중에 `fx.setPolicy({ pauseAt: { codex: 20 } })` → 그 호출은 끊기지 않고 끝나고, 다음 codex 호출은 불리지 않고 `limit_wait`. 다시 90으로 올려도 스스로 움직이지 않고, `recheck`하면 이어진다
  - `'the page uses the percentages of the hub'`(`dashboard-flow`): `limitView('codex', 30% 사용, 'write', NOW, { …, codex: 20 })`이 막히고 `limitCellText`에 `기준 5시간 사용 20% 이상`이 있다. 주간 100%면 막히지만, 막히지 않았을 때의 `기준`에는 주간 100%가 없다
  - `hub-flow`: meta의 `pauseAt`이 설정 값과 같다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `checkLimit`이 넷째 값을 쓰지 않아 FAIL
- [ ] **Step 3: 구현.** 문구가 바뀐 기존 확인만 고친다: `flow-limits`의 Gemini 테스트들, `flow-engine` 2898행, `flow-parallel` 1121행, `dashboard-flow` 472행 테스트와 732행
- [ ] **Step 4: 실행해 통과 확인.** 위 파일 PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): read the pause percentage of each AI from the config and stop at a used-up week"`

### Task 2: Settings의 "Pause before the limit"

의존: Task 1

**Files:**
- Modify: `src/flow/settings.ts`, `src/hub/features.ts`, `src/shared/types.ts`(`FeatureState`), `src/dashboard/index.html`
- Test: `test/flow-settings.test.ts`, `test/hub-features-flow-settings.test.ts`, `test/dashboard-settings.test.ts`

**Interfaces:**
- Consumes: `PauseAt`, `FlowPolicy.pauseAt()`
- Produces:
  - `setPauseAt(flow: Record<string, unknown>, at: PauseAt): void`(`settings.ts`)
  - `POST /api/settings/features/flow/pause-at`, 본문 `{ claude, codex, gemini }`(셋 다 필요). 틀리면 400 `Enter a whole number from 1 to 100`이고 파일을 바꾸지 않는다
  - `FeatureState.flow.pauseAt: PauseAt`(Flow가 켜져 있을 때)
- 화면 규칙:
  - "Models in Flow" 줄 바로 아래. 제목 `Pause before the limit`, 설명 `Flow stops calling a model when its 5-hour usage reaches this`. 숫자 칸 셋(`Claude`, `GPT`, `Gemini`, 뒤에 `%`)과 `Save`. id는 `pauseAtClaude`·`pauseAtCodex`·`pauseAtGemini`·`pauseAtSave`, 줄 이름은 `pauseAt`
  - `Save`는 값이 저장된 것과 다르고 셋 다 1~100의 정수일 때만 켜진다. 저장 중에는 칸과 버튼을 끈다
  - 고치던 값은 `features_changed`로 다시 그려도 남는다. 저장에 성공하면 저장된 값으로 맞춘다. 실패하면 고치던 값을 두고 줄 아래에 이유를 보인다
  - 폭 390에서 숫자 칸이 다음 줄로 내려가고 잘리지 않는다

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('the pause percentages are saved and used without a restart', async (t) => {
  const { fx, config } = await startHub(t);
  assert.deepEqual((await flowState(fx)).pauseAt, { claude: 80, codex: 80, gemini: 85 });
  const at = { claude: 70, codex: 20, gemini: 100 };
  await accepted(fx, `${FEATURES}/flow/pause-at`, at);
  assert.deepEqual(fx.saved().flow, { ...config, pauseAt: at });
  assert.deepEqual((await flowState(fx)).pauseAt, at);
  assert.deepEqual((await fx.get(META)).json.pauseAt, at);
});
```

  - `'a wrong percentage changes nothing'`: `0`, `101`, `50.5`, `'80'`, 키가 빠진 본문은 위 문구로 400(`refused`). 모르는 키는 지금처럼 `Invalid request body`. 원격 접속은 다른 설정과 같은 방법으로 거절된다
  - `'the percentages show, and Save waits for a valid change'`(`dashboard-settings`): 처음에는 꺼짐, 20으로 고치면 켜짐, 0이면 꺼짐, 누르면 셋이 한 요청으로 간다
  - `'a push does not overwrite a percentage being typed'`, `'a refused save keeps what was typed and says why'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `pauseAt`이 `undefined`라 FAIL
- [ ] **Step 3: 구현.** 저장은 지금의 `changeFlow`를 쓴다(허브가 정책을 다시 읽고 Flow 화면에 `flow_config`를 보낸다). 테스트의 `featureState()`에 `pauseAt`을 더한다
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `test/hub-features-flow.test.ts` PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(settings): set where Flow pauses before each limit"`

### Task 3: 막힌 담당을 다른 모델로 바꾸기, 한도 무시

의존: Task 1

**Files:**
- Create: `src/flow/limit-wait.ts`, `test/flow-limit-wait.test.ts`
- Modify: `src/flow/types.ts`, `src/flow/engine.ts`(`pickRole`·`startCall`·`nodeCallProblems`·`problemsFrom`·`nodeProblems`·새 `chooseLimit`), `src/flow/steps.ts`(`reviewRound`·`buildReport`), `src/hub/flows.ts`
- Test: `test/flow-steps.test.ts`, `test/flow-engine.test.ts`, `test/hub-flow.test.ts`

**Interfaces:**
- Produces(`types.ts`):

```ts
export type LimitBlock = { roles: RoleList; writes: boolean }; // roles: the list as the call named it, before any override
export type LimitWait = { kind: 'limit_wait'; ai: Ai; reason: string; threshold: string; resetsAt: number | null; blocked?: LimitBlock[]; autoResume?: boolean };
export type RoleOverride = { roles: RoleList; use?: Assignee; ignoreLimit?: true; by: 'person'; at: number };
// StepState: overrides?: RoleOverride[]
// Attempt: insteadOf?: Assignee; ignoredLimit?: true
// FlowRun.decisions[]: detail?: string
```

  `Pause`와 `TaskPause`의 `limit_wait`는 모두 `LimitWait`를 쓴다. `autoResume`은 Task 6에서 채운다
- Produces(`limit-wait.ts`):
  - `sameRoles(a: RoleList, b: RoleList): boolean`(D2)
  - `overrideFor(step: StepState | undefined, roles: RoleList): RoleOverride | undefined`
  - `servingRoles(roles: RoleList, override?: RoleOverride): RoleList`: `use`가 있으면 `[use]`, 무시만 있으면 `[roles[0]]`, 없으면 `roles`
  - `putOverride(step: StepState, next: RoleOverride): void`: 같은 목록의 기록을 갈아 끼운다
  - `mergeWaits(waits: LimitWait[]): LimitWait`: `ai`는 첫째, 이유와 기준은 겹치지 않게 ` / `로 잇고, `resetsAt`은 아는 값 중 가장 이른 것, `blocked`는 겹치지 않게 합친다
  - `waitLists(run: FlowRun, nodeId: string, pause: LimitWait): LimitBlock[] | null`: `pause.blocked`. 없으면(1.20.0) `roleLists(run.definition)`에서 이 단계의 목록을 `helpers`·`askable`을 빼고 겹치지 않게 모아, 하나뿐이면 그것, 아니면 `null`
- Produces(엔진과 허브):
  - `FlowEngine.chooseLimit(runId: string, nodeId: string, choice: LimitChoice): Promise<void>`

```ts
export type LimitChoice = { visit: number; taskId?: string } & (
  | { action: 'use'; picks: Array<{ list: number; role: { ai: Ai; model: string; effort: string } }> }
  | { action: 'ignore' });
```

  - `POST /api/flows/runs/<id>/limit`, 본문 `{ nodeId, visit, taskId?, action, picks? }`. `list`는 `waitLists`의 순번이다. 이 작업에서 `taskId`가 있으면 `bad_request`로 거절한다(Task 5에서 연다)
- 규칙:
  - 부르기: `pickRole`은 원래 목록으로 기록을 찾아 `servingRoles`만 살핀다. 무시면 한도를 읽어 `limitBefore`에만 남기고 막지 않는다. 막히면 `blocked: [{ roles: 원래 목록, writes }]`를 넣는다. 한도를 읽는 사이 그 목록의 기록이 바뀌었으면 처음부터 다시 고른다. `ctx.checkLimit`도 같은 길을 쓴다(`implement`면 `writes: true`)
  - 호출 기록: `use`로 불렀으면 `insteadOf`에 원래 목록의 맨 앞, 무시로 불렀으면 `ignoredLimit`. `roleIndex`는 0이다
  - 고르기: `visit`이 지금 정지와 다르면 `conflict`(`정지가 바뀌었음(오래된 화면이거나 이미 처리됨)`), 한도 대기가 아니면 `bad_request`, `waitLists`가 `null`이면 `막힌 담당을 알 수 없음. 다시 확인을 누르세요`
  - `use`: `picks`는 1개 이상, 순번은 겹치지 않고 범위 안이다. 고른 모델은 `callProblems(…, starting: true)`와 설치 확인을 거친다. 쓰기 여부는 막힌 목록의 `writes`이거나, 이 단계에서 같은 목록을 쓰기로도 부르면 참이다. 하나라도 안 되면 아무것도 저장하지 않고 이유를 `bad_request`로 돌려준다. 저장할 때 그 목록의 앞선 `use`와 무시는 사라진다
  - `ignore`: 칸의 막힌 목록 모두에 건다. 앞서 고른 `use`는 남는다
  - 결정 기록: `action`은 `use_model` 또는 `ignore_limit`. `detail`은 목록마다 `<원래 맨 앞> → <고른 모델>` 또는 `<부를 모델>`(`roleLabel`)이고 `, `로 잇는다
  - 저장한 뒤 지금의 `recheck`와 같은 길(`blockResume` → `resumeStep`)로 잇는다
  - 권한 검사: `problemsFrom`과 `nodeProblems`는 그 단계의 기록을 적용한 `servingRoles`로 본다. `startCall`의 검사도 실제로 부를 목록으로 본다. 새로 시작할 때(`start`·`preflight`)는 지금 그대로다
  - `reviewRound`: 여러 정지를 D4 순서로 고르고 한도 대기는 `mergeWaits`로 합친다. 끝난 검토자의 답은 지금처럼 다시 부르지 않는다(저장된 `reviewers`는 원래 목록이다)
  - 보고: 단계의 호출 표 아래에 `- 호출 <n>: 한도 때문에 <원래> 대신 <부른 모델>(사용자)`, `- 호출 <n>: 한도 기준을 무시하고 부름(사용자)`

- [ ] **Step 1: 실패하는 테스트 작성** (`flow-steps`)

```ts
const GEMINI_ROLE = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } as const;

test('a waiting reviewer is handed to another model for the rest of the step', async (t) => {
  const fx = setup(t, { defs: [PLAN_REVIEW] });
  fx.limitValues.codex = BUSY;
  let reviews = 0;
  fx.agent.script = (_req, role) => (role === 'review' && ++reviews === 1 ? REJECT('빠진 작업') : undefined);
  const { id } = await fx.start({ defId: 'plan-review' });
  await fx.pauseOf(id, 'limit_wait');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'limit_wait');
  assert.deepEqual(pause.blocked, [{ roles: [{ ai: 'codex', model: 'codex-m', effort: 'high' }], writes: false }]);
  await fx.engine.chooseLimit(id, 'check', { visit: pause.visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });

  const next = await fx.until(id, (r) => r.steps.implement.pause?.kind === 'limit_wait');
  const calls = next.steps.check.attempts.map((a) => [a.ai, a.insteadOf?.model]);
  assert.deepEqual(calls.slice(0, 2), [['claude', undefined], ['gemini', 'codex-m']]);
  assert.deepEqual(calls.slice(2).toSorted(), [['claude', undefined], ['gemini', 'codex-m']]);
  assert.deepEqual(next.definition.nodes.find((n) => n.id === 'check')!.roles, [{ ai: 'codex', model: 'codex-m', effort: 'high' }]);
  assert.deepEqual(next.decisions.filter((d) => d.action === 'use_model').map((d) => d.detail), ['codex-m high → gemini-4-neon-low']);
});
```

  구현 단계도 codex라 다시 멈춘다. 다른 단계의 같은 목록에는 적용되지 않는다는 확인이다.
  - `'two blocked reviewers show in one wait and only the picked one goes on'`: 두 검토자(codex, claude)가 모두 막힘 → `blocked` 2개, `resetsAt`은 이른 쪽. 순번 1만 고름 → 고른 쪽만 불리고 다시 `limit_wait`, `blocked`는 codex 하나
  - `'reviewers with the same list are both handed over'`: `blocked` 1개, 호출 2회 모두 바꾼 모델
  - `'ignoring calls the head of the list past the percentage'`: `[codex, claude]`가 모두 막힘 → 무시 → codex가 불리고 `ignoredLimit`, `limitBefore`는 90%
  - `'ignoring after a pick calls the picked model, and a new pick ends the ignoring'`: `use` gemini(막힘) → `ignore` → gemini 호출. 다음 방문에 다른 모델을 고르면 `ignoreLimit`이 없다
  - `'permissions look at the model that will be called'`(`flow-engine`): 바꾼 뒤 codex를 정책에서 빼도 이어진다. 바꾼 모델의 AI를 빼면 권한 정지다. 정책에 없는 모델을 고르면 `bad_request`이고 실행의 `rev`가 그대로다. 쓰기 단계에서 `fullWrite`가 없는 Gemini를 고르면 거절한다
  - `'a stale or impossible choice is refused'`: 옛 `visit`, 한도 대기가 아닌 정지, 범위 밖·겹친 순번, 빈 `picks`
  - `'a wait saved by 1.20.0 takes a choice when only one list can be meant'`: `blocked` 없는 실행을 `seedRun`으로 넣는다. 검토자가 하나면 고를 수 있고, 둘이면 위 문구로 거절하고, `recheck`는 둘 다 된다
  - `'a conductor over its limit is not handed over'`: 지휘자와 검토 담당의 목록이 같아도 지휘자 호출에는 기록이 적용되지 않는다
  - `'the report says who worked instead of whom'`
  - `flow-limit-wait`: `mergeWaits`(시각을 하나도 모를 때 `null` 포함), `waitLists`의 세 경우, `servingRoles`의 네 경우
  - `hub-flow`: 길·본문 검사(모르는 필드, `picks`의 모양, 글자가 아닌 `model`은 400), 성공 200
- [ ] **Step 2: 실행해 실패 확인.** Expected: `pause.blocked`가 `undefined`라 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `flow-parallel`·`flow-loop`·`flow-conductor`·`flow-e2e` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): go on from a limit wait with another model or past the limit"`

### Task 4: 무시한 호출이 실패했을 때

의존: Task 3

**Files:**
- Modify: `src/flow/limits.ts`, `src/flow/limit-wait.ts`, `src/flow/types.ts`(실패 정지), `src/flow/engine.ts`(`runAttempt`·`judgePause`)
- Test: `test/flow-limits.test.ts`, `test/flow-engine.test.ts`, `test/flow-steps.test.ts`

**Interfaces:**
- Produces:
  - `limitReached(snap: LimitSnapshot, now: number): Extract<LimitCheck, { ok: false }> | null`: 초기화 시각이 지나지 않은 5시간·주간 창 가운데 100%에 닿은 것이 있으면 이유·기준·시각, 없거나 읽지 못했으면 `null`
  - 실패 정지에 `person?: true`(`Pause`와 `TaskPause`): 지휘자에게 묻지 않고 사람에게 넘긴다
- 규칙(무시로 부른 호출이 `failed`로 끝났고 종료가 확인된 때만. 시간 초과·중단·종료 미확인은 지금 그대로다):
  - 호출 뒤에 읽은 값(`limitAfter`)이 100%면 그 기록에서 `ignoreLimit`만 지우고(`use`가 없으면 기록째 지운다) 한도 대기로 멈춘다. `blocked`에는 원래 목록이 들어간다. 그 사이 사용자가 같은 목록의 기록을 바꿨으면(`at`이 다름) 지우지 않는다
  - 아니면 `{ kind: 'failure', person: true, error: '한도를 무시하고 부른 호출이 실패함: <원래 오류>' }`로 멈춘다. `CallResult`의 `pause`로 돌려주므로 `onFail`의 다시 시도와 건너뛰기, 작업별 다시 시도를 거치지 않는다
  - `judgePause`는 `person`인 실패를 `permission`처럼 지나간다. 사람이 누르는 `다시 시도`·`건너뛰기`는 된다

- [ ] **Step 1: 실패하는 테스트 작성** (`flow-engine`)

```ts
test('a call past the limit that really ran out waits again and keeps the picked model', async (t) => {
  const def = linearDef('draft-only', [
    { id: 'draft', kind: 'write', roles: [{ ...CODEX_M }], onFail: { mode: 'retry', times: 2 } }, { id: 'report', kind: 'report' },
  ]);
  const used = { claude: 90, codex: 90 };
  const fx = setup(t, { defs: [def], limitsFor: (ai) => busy(ai === 'claude' ? used.claude : used.codex, 5_000_000) });
  fx.agent.script = () => { used.claude = 100; return FAIL('usage limit reached'); };
  const { id } = await fx.start({ defId: def.id });
  const visit = async (after = 0) => {
    const run = await fx.until(id, (r) => r.steps.draft.pause?.kind === 'limit_wait' && r.steps.draft.pause.visit > after);
    return run.steps.draft.pause!.visit;
  };
  const first = await visit();
  await fx.engine.chooseLimit(id, 'draft', { visit: first, action: 'use', picks: [{ list: 0, role: CLAUDE_M }] });
  const second = await visit(first);
  await fx.engine.chooseLimit(id, 'draft', { visit: second, action: 'ignore' });
  await visit(second);
  const step = fx.get(id).steps.draft;
  assert.equal(fx.agent.calls.length, 1);
  assert.equal(step.attempts[0].ignoredLimit, true);
  assert.deepEqual(step.overrides?.map((o) => [o.use?.model, o.ignoreLimit]), [['claude-m', undefined]]);
  assert.ok(step.pause?.kind === 'limit_wait' && /100% 사용/.test(step.pause.reason));
});
```

  - `'a failure past the limit goes to a person at once'`: 실패 뒤에도 90%면 `failure`이고 `person: true`, 호출 1회. `onFail`이 `retry`·`skip`일 때와 지휘자가 있을 때(지휘자 호출 0회) 모두 같다. 사람이 다시 시도하면 한 번 더 부른다
  - `'a timeout past the limit is handled as before'`: `timedOut`이면 `onFail: retry`가 돈다
  - `'a week that ran out counts, an expired window does not'`(`flow-limits`): 5시간 50%·주간 100% → 걸림. 5시간 100%인데 초기화 시각이 지남 → `null`. 읽지 못함 → `null`
  - `'a reviewer that failed past the limit is not hidden by one that waits'`(`flow-steps`): 한 명은 무시하고 실패, 한 명은 새로 한도에 걸림 → `failure`로 멈춘다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `onFail`이 다시 불러 호출이 3회라 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `flow-parallel`·`flow-loop` PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): stop for a person when a call past the limit fails"`

### Task 5: 동시 구현의 작업마다 고르기

의존: Task 4

**Files:**
- Modify: `src/flow/parallel.ts`(`runParallel`의 끝), `src/flow/engine.ts`(`applyOutcome`의 `idle`·`chooseLimit`)
- Test: `test/flow-parallel.test.ts`, `test/hub-flow.test.ts`

**Interfaces:**
- Consumes: `chooseLimit`, `waitLists`, `putOverride`
- Produces: `chooseLimit`의 `taskId`. 단계가 모두 한도에 걸리면 `step.status === 'limit_wait'`, `run.status === 'awaiting'`, `step.pause === undefined`
- 규칙:
  - `runParallel`은 할 일이 없으면 `awaiting`이든 `limit_wait`이든 `{ type: 'idle' }`을 돌려준다. `applyOutcome`은 `idleStatus`의 값을 단계 상태로 적는다
  - 작업에서 고르면 기록은 단계의 `overrides`에 들어가고, 고른 목록이 막힌 목록에 있는 다른 한도 대기 작업도 `queued`로 돌리고 정지를 지운다. 다른 목록으로 막힌 작업은 그대로다
  - 권한 문제가 있으면 지금의 작업별 `recheck`처럼 `permissionStop`을 그 작업에만 적는다. 검사는 기록을 적용한 뒤의 상태로 한다
  - 1.20.0에서 저장한 복사된 단계 정지(D8)가 있어도 작업에서 고르고 `recheck`할 수 있다(`changeTask`가 이미 `limit_wait` 정지를 지운다)

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('a choice on one waiting task also frees the tasks that wait on the same list', async (t) => {
  const { fx, id } = await startParallel(t, T1_T2, { before: (f) => { f.limitValues.codex = BUSY_CODEX; } });
  const waiting = await fx.until(id, (r) => r.steps.implement.status === 'limit_wait');
  assert.equal(waiting.status, 'awaiting');
  assert.equal(waiting.steps.implement.pause, undefined);
  const { visit } = taskPause(waiting, 'T1');
  await fx.engine.chooseLimit(id, 'implement', {
    taskId: 'T1', visit, action: 'use', picks: [{ list: 0, role: { ai: 'claude', model: 'claude-m', effort: 'low' } }],
  });
  const done = await fx.until(id, (r) => ['T1', 'T2'].every((x) => r.steps.implement.tasks?.[x].status === 'merged'));
  assert.deepEqual(done.steps.implement.attempts.filter((a) => a.role === 'implement').map((a) => a.model), ['claude-m', 'claude-m']);
});
```

  - `'a task that waits on another list stays'`: 등급이 달라 목록이 다른 두 작업 중 하나에서 고르면 다른 하나는 `limit_wait` 그대로이고 정지의 `visit`도 같다
  - `'a fix goes on with the model that was picked for the implementation'`: 바꾼 모델이 구현 → 리뷰 반려 → 수정도 바꾼 모델이고 같은 대화(`threadRef`)다
  - `'a wait copied to the step by 1.20.0 does not get in the way'`: `step.pause`와 작업의 정지가 함께 있는 실행을 넣고 작업에서 고르면 이어진다
  - `'a choice on a task in a running step leaves the step running'`: 다른 작업이 도는 동안 골라도 그 작업의 호출이 끊기지 않는다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `step.pause`가 있어 FAIL
- [ ] **Step 3: 구현.** 단계 정지를 기다리던 기존 테스트만 고친다: `flow-parallel` 718행, 733행 테스트(단계 `recheck`를 작업 `recheck`로), 758·1068·1084행의 `pauseOf`
- [ ] **Step 4: 실행해 통과 확인.** `flow-parallel`·`flow-engine`·`flow-schedule`·`hub-flow` PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): choose per task when parallel work hits a limit"`

### Task 6: 초기화되면 자동으로 잇기

의존: Task 5

**Files:**
- Modify: `src/flow/types.ts`, `src/flow/limit-wait.ts`, `src/flow/engine.ts`, `src/flow/parallel.ts`(`pauseTask`), `src/flow/schedule.ts`(`pickStartable`), `src/hub/flows.ts`, `test/helpers/flow-engine-fixture.ts`
- Test: `test/flow-limit-wait.test.ts`, `test/flow-engine.test.ts`, `test/flow-parallel.test.ts`, `test/flow-schedule.test.ts`, `test/hub-flow.test.ts`

**Interfaces:**
- Produces:
  - `LimitAuto = { checks: number; lastAt?: number; off?: true }`. `StepState.limitAuto?`와 `TaskState.limitAuto?`(작업의 정지는 작업에 둔다)
  - `openWait(spot: { limitAuto?: LimitAuto }, wait: LimitWait): LimitWait`: 새 한도 대기에 `autoResume`을 정한다. `off`면 `false`, `checks`가 3 이상이면 `off`를 적고 `false`, 아니면 `true`. `pauseStep`과 `pauseTask`가 함께 쓴다
  - `dueWaits(run: FlowRun): Array<{ nodeId: string; taskId?: string; visit: number; dueAt: number }>`: `dueAt = max(resetsAt + 60_000, lastAt + 300_000)`
  - `LimitChoice`에 `{ action: 'auto'; on: boolean }`(본문 `on`)
  - `FlowEngineDeps.timer?: (run: () => void, ms: number) => () => void`: 취소 함수를 돌려준다. 기본은 `unref`한 `setTimeout`
  - 결정 기록 `action: 'auto_resume'`, `by: 'auto'`(`by`의 타입에 `'auto'`를 더한다)
  - 테스트 도우미 `fx.passTime(to: number): void`: `clock.value = to`로 옮기고 걸려 있는 타이머를 한 번 부른다. `fx.timerMs(): number | null`
- 규칙:
  - `dueWaits`가 빼는 것: 끝난 실행, `autoResume !== true`(1.20.0에서 저장한 것 포함), `resetsAt`이 `null`, 지금 단계(`run.current`)가 아닌 것. 단계의 정지는 `limit_wait` 상태일 때만, 작업의 정지는 단계에 정지가 없거나 복사된 `limit_wait`이고 단계가 `running`·`awaiting`·`limit_wait`일 때만 넣는다(복구 대기·실패·중단이면 빠진다)
  - 엔진은 실행마다 가장 이른 `dueAt`을 `afterWrite`에서 다시 계산해 메모리에 두고, 타이머는 하나만 건다. 기다리는 시간은 최대 60초로 자른다(PC가 절전에서 깨어났을 때 늦지 않게). `recover()`가 도는 동안은 걸지 않고, 끝나면 모든 실행을 다시 계산해 건다. `stop()`에서 지운다
  - 때가 되면 `acquire`하고, 자리의 `checks`를 1 올리고 `lastAt`과 `auto_resume` 기록을 남긴 뒤 사람의 `recheck`와 같은 길로 잇는다. 다른 요청을 처리하는 중이면 5초 뒤 다시 한다. 그 사이 정지가 바뀌었으면 아무 일도 하지 않는다
  - 도움·지휘자가 아닌 호출이 `completed`로 끝나면 그 자리의 `limitAuto`를 지운다
  - `auto`: 켜면 `autoResume: true`로 하고 `limitAuto`를 지운다. 끄면 `false`와 `off`를 적는다. 단계를 움직이지 않고 `visit`도 그대로다. 초기화 시각을 모르면 켜기를 `초기화 시각을 알 수 없어 자동으로 이을 수 없음`으로 거절한다. `blocked`가 없는 옛 정지에서도 된다
  - `pickStartable`의 `includeLimited`는 `autoResume === true`인 작업만 넣는다. 초기화 시각을 모르는 새 정지도 `true`라서 지금처럼 다른 작업이 끝날 때 다시 시도된다

- [ ] **Step 1: 실패하는 테스트 작성** (`flow-engine`)

```ts
const RESET = 5_000_000;
const DRAFT = linearDef('auto-draft', [{ id: 'draft', kind: 'write', roles: [{ ...CODEX_M }] }, { id: 'report', kind: 'report' }]);

test('a waiting step goes on by itself a minute after the reset', async (t) => {
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
  const { id } = await fx.start({ defId: DRAFT.id });
  await fx.pauseOf(id, 'limit_wait');
  assert.ok(fx.timerMs()! <= 60_000);
  fx.passTime(RESET + 50_000);
  await settle();
  assert.equal(fx.get(id).steps.draft.status, 'limit_wait');
  fx.passTime(RESET + 60_000);
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(done.decisions.map((d) => [d.action, d.by]), [['auto_resume', 'auto']]);
  assert.equal(done.steps.draft.limitAuto, undefined);
});

test('three checks in a row without an answer turn it off', async (t) => {
  let reset = RESET;
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, reset) });
  const { id } = await fx.start({ defId: DRAFT.id });
  let { visit } = (await fx.pauseOf(id, 'limit_wait')).steps.draft.pause!;
  let at = RESET + 60_000;
  for (let n = 1; n <= 3; n++) {
    reset = at + 10_000;
    fx.passTime(at);
    const run = await fx.until(id, (r) => (r.steps.draft.pause?.visit ?? 0) > visit);
    const pause = run.steps.draft.pause!;
    assert.ok(pause.kind === 'limit_wait');
    assert.equal(pause.autoResume, n < 3);
    visit = pause.visit;
    at += 300_100;
  }
  assert.equal(fx.timerMs(), null);
  assert.deepEqual(fx.agent.calls, []);
});
```

  - `'checks are at least five minutes apart'`: 새 초기화 시각이 10초 뒤여도 `lastAt + 5분` 전에는 움직이지 않는다
  - `'a hub that was off at the reset goes on when it starts'`: `stop()` → 시계를 지난 시각으로 → `restart()` → `recover()` → 이어진다. `recover()`가 끝나기 전에는 타이머가 없다
  - `'a wait saved by 1.20.0 stays until it is turned on'`: `autoResume` 없는 실행은 시각이 지나도 그대로다. `auto`를 켜면 이어진다
  - `'turned off, it waits for a person and stays off after a recheck'`(D3)
  - `'the reset beats a late choice'`: 자동으로 이어진 뒤 옛 `visit`으로 `use`를 보내면 `conflict`이고 호출은 1회다
  - `'another request in progress only delays it'`: `limitGate`로 사람의 요청이 도는 중에 때가 되면 다음 타이머에서 처리한다
  - `'an ended or cancelled run has no timer'`
  - `flow-parallel`: `'a due task goes on while the step waits on a failed task'`, `'a due task stays while the step is in recovery'`, `'a task that was turned off is not started when another finishes'`, `'an unknown reset is retried when another task finishes'`(지금 동작)
  - `flow-schedule` 50행 테스트: `autoResume`이 `true`인 정지는 뽑고, `false`나 없는 것은 뽑지 않는다
  - `hub-flow`: `action: 'auto'`에 `on`이 불리언이 아니면 400
- [ ] **Step 2: 실행해 실패 확인.** Expected: `timerMs`가 `null`이라 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `flow-steps`·`flow-live-work`·`hub-features-flow` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): resume by itself after a limit resets"`

### Task 7: 검토 건너뛰기와 그 기록

의존: Task 6

**Files:**
- Modify: `src/flow/types.ts`, `src/flow/engine.ts`(`resolveNow`·`resolveTask`·`skipRefusal`·`applyOutcome`), `src/flow/steps.ts`(`approveStep`·`reviewDoc`·`buildReport`), `src/hub/flows.ts`(`resolve`의 `visit`), `src/dashboard/flow.html`(`skipRefusal`)
- Test: `test/flow-engine.test.ts`, `test/flow-steps.test.ts`, `test/flow-parallel.test.ts`, `test/hub-flow.test.ts`, `test/dashboard-flow.test.ts`

**Interfaces:**
- Produces:
  - `ArtifactRecord.review.verdict: 'pass' | 'reject' | 'skipped'`
  - 승인 대기에 `skipped?: Array<{ nodeId: string; detail: string }>`(없으면 키를 두지 않는다)
  - 결정 기록 `action: 'skip'`, `detail`: 한도 대기 `한도로 건너뜀(<정지의 이유>)`, 실패 `실패해 건너뜀(<오류 첫 줄>)`, 복구 `중단된 뒤 건너뜀(<이유 첫 줄>)`, 단계 설정 `실패해 자동으로 건너뜀(<오류 첫 줄>)`(`by: 'auto'`)
  - 엔진의 `skipStep` 한 곳을 `resolveNow`와 `applyOutcome`이 함께 쓴다
- 규칙:
  - `skipRefusal`: 한도 대기는 검토 단계면 막지 않는다. 다른 종류는 지금 문구 그대로다. 나머지 검사와 순서는 그대로다. 테스트가 `this` 없이 부르므로 `this`를 쓰지 않는다. `flow.html`의 같은 함수도 함께 고친다
  - 검토 단계를 건너뛰면 이번 방문의 `reviewRounds['']`에서 답한 결과를 모은다. 하나라도 있으면 산출물을 만든다: `# 리뷰: <이름>`, `판정: 건너뜀(일부 검토)`, `이유: <detail>`, 답한 검토자마다 `- <모델>: 통과|반려`, `## 지적`(`mergeVerdicts`의 지적). `review`는 `{ verdict: 'skipped', findings, by }`. 앞의 살아 있는 검토 산출물은 비활성으로 바꾼다. 답이 없으면 만들지 않는다
  - 산출물을 쓰지 못하면 건너뛰지 않는다. 사람이 누른 것이면 `conflict`로 이유를 알리고, 단계 설정이면 실패로 멈춘다
  - `approveStep`: `workBefore`의 작업물 뒤에 있는 검토 단계 가운데 `skipped` 상태이고 살아 있는 `skip` 기록이 있는 것을 단계 순서로 `skipped`에 넣는다. 중간부터 시작해 지나온 단계에는 기록이 없으므로 들어가지 않는다
  - 보고: 건너뛴 단계의 제목 아래에 `- <detail>` 한 줄
  - 단계의 `resolve`에 `visit`이 있으면 지금 정지와 같아야 한다(D7). 다르거나 정지가 없으면 `conflict`

- [ ] **Step 1: 실패하는 테스트 작성** (`flow-steps`)

```ts
test('skipping a review that waits on a limit keeps the answers and tells the approval', async (t) => {
  const def = linearDef('skip-review', [
    { id: 'plan', kind: 'write', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex', review: { more: [[{ ai: 'claude' }]] } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['approve', 'plan']]);
  const fx = setup(t, { defs: [def] });
  fx.limitValues.codex = BUSY;
  fx.agent.script = (_req, role) => (role === 'review' ? REJECT('빠진 작업') : undefined);
  const { id } = await fx.start({ defId: def.id });
  const waiting = await fx.pauseOf(id, 'limit_wait');
  await fx.engine.resolve(id, 'check', 'skip', { visit: waiting.steps.check.pause!.visit });
  const run = await fx.pauseOf(id, 'approve');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'approve');
  assert.equal(pause.artifactId, 'plan-v1');
  assert.deepEqual(pause.reviews, ['check-v1']);
  assert.deepEqual(pause.skipped, [{ nodeId: 'check', detail: '한도로 건너뜀(codex-m high: Codex 5시간 90% 사용)' }]);
  const doc = run.artifacts.find((a) => a.id === 'check-v1')!;
  assert.deepEqual(doc.review, { verdict: 'skipped', findings: 1, by: ['claude-m low'] });
  assert.match(fx.readDoc(doc.file), /판정: 건너뜀\(일부 검토\)[\s\S]*빠진 작업/);
});
```

  - `'a skipped review without an answer leaves only the reason'`: 검토자 한 명 → 산출물 0개, `reviews` 없음, `skipped` 1개
  - `'every way of skipping a review is recorded'`: 실패 뒤 사람이 건너뜀, 복구 뒤 건너뜀, `onFail: skip`의 `detail`과 `by`
  - `'a review skipped after every answer does not read as passed'`(D5): 모두 통과로 답하고 지휘자를 기다리다 재시작 → 건너뜀 → 앞 산출물은 비활성, 새 산출물은 `skipped`
  - `'a skip that cannot save the answers does not skip'`: `docsWriter`가 던지면 정지가 그대로다
  - `'only a review can be skipped while it waits on a limit'`: 작성·구현은 `한도 대기는 건너뛸 수 없음`. 다음이 사람 확인인데 작업물이 없으면 지금 문구로 거절한다
  - `'a rejected approval reviews again and drops the skip'`: 반려해 계획부터 다시 돌면 `skipped`가 없다
  - `'a step answer with an old visit is refused'`: `resolve(…, 'skip', { visit: 옛 값 })`과 `recheck`가 `conflict`
  - `dashboard-flow`의 `'the page refuses a skip for the same reason as the hub'`에 검토 단계의 한도 대기(`null`)를 더한다
- [ ] **Step 2: 실행해 실패 확인.** Expected: `한도 대기는 건너뛸 수 없음`으로 FAIL
- [ ] **Step 3: 구현.** `visit`만 보내면 거절하던 기존 확인을 고친다: `flow-parallel` 536행(정지가 없으므로 `conflict`), `hub-flow` 639행(통과해 엔진에 `visit`이 전달됨)
- [ ] **Step 4: 실행해 통과 확인.** 위 파일과 `flow-e2e` PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋.** `git commit -m "feat(flow): skip a review that waits on a limit and record every skipped review"`

### Task 8: 한도 대기 칸

의존: Task 7

**Files:**
- Modify: `src/dashboard/flow.html`
- Test: `test/dashboard-flow.test.ts`

**Interfaces:**
- Consumes: `POST …/limit`, `resolve`의 `visit`, `meta.pauseAt`, `step.overrides`, `pause.blocked`·`autoResume`
- Produces(4단계가 세션 화면으로 옮길 수 있게 화면의 다른 상태를 읽지 않는 함수로 나눈다):
  - 도우미 구역: `waitLists(run, nodeId, pause)`(허브의 같은 이름 함수와 같은 판단), `modelChoices(rows, limitOf)`, `limitWaitView(run, step, pause, { taskId, meta, limits, writesAllowed, picks, now })`: 그릴 값만 담은 객체
  - 화면 구역: `limitWaitHtml(view, busy)`, `wireLimitWait(root, handlers)`. 단계와 작업의 칸이 함께 쓴다
  - `state.limitPicks: Map`: 열쇠는 `rulingKey`와 같은 모양. `mergeRun`이 `rulingPicks`처럼 지난 정지의 값을 지운다
- 화면 규칙:
  - 위에서부터 제목·이유·`기준`과 초기화 시각(지금 그대로) → ① → `기다리지 않고 진행` 아래 ②③④ → `다시 확인`·`중단`
  - ① 체크 칸 `<시각>에 초기화되면 자동으로 이어서 진행`. 값은 `autoResume === true`. 누르면 바로 `auto` 요청을 보낸다. 시각을 모르면 체크 칸 없이 `초기화 시각을 알 수 없음`. 초기화 시각이 오늘이 아니면 날짜도 적는다
  - ② `다른 모델로`: 막힌 목록마다 고르기 하나. 목록이 둘 이상이면 고르기 앞에 `roleListText`로 어느 담당인지 적고, 이미 바꾼 목록이면 `지금 <모델>`을 덧붙인다. 고르기는 AI별 묶음이고 모델은 `modelRows`에서 온다. 막히지 않은 AI가 앞이고, 막힌 AI의 묶음 이름은 `GPT · 한도 걸림(5시간 81% 사용)`처럼 적는다(AI 이름은 `AI_NAMES`). 처음 값은 `모델 고르기`이고, 하나도 고르지 않으면 `진행`이 꺼진다. 쓰기 권한이 없는 모델은 고를 수 없고 이유가 보인다
  - ③ `한도 무시하고`: `<부를 모델> · <AI>에 <n>% 남음. 바닥나면 다시 멈춤`. 5시간과 주간 중 적게 남은 쪽이고, 주간이면 `주간 <n>% 남음`이다. 읽지 못했으면 `남은 양을 알 수 없음`
  - ④ `이번 검토 건너뛰기`: 단계의 칸이고 검토 단계일 때만. `검토하지 않은 채 <다음 단계 이름> 단계로 넘어감`, 마지막 단계면 `검토하지 않은 채 끝남`. 답한 검토자가 있으면 `답한 <n>명의 의견은 남음`을 덧붙인다. `retryBlock`이나 `skipRefusal`의 이유가 있으면 버튼을 끄고 이유를 보인다
  - `waitLists`가 `null`이면 ②③ 대신 `이전 버전에서 멈춘 실행이라 막힌 담당을 알 수 없습니다. 다시 확인을 누르세요`
  - 요청을 보내는 동안 이 칸의 버튼을 모두 끄고, 거절되면 `setFlash`로 이유를 보인다. 고른 값은 남는다
  - 작업마다 멈춘 동시 구현에서 `step.pause`가 복사된 `limit_wait`이면 단계 칸을 그리지 않는다(D8)

- [ ] **Step 1: 실패하는 테스트 작성**

```ts
test('models of an AI that is not limited come first, and a limited AI says so', () => {
  const { modelChoices } = loadHelpers(FLOW_HTML);
  const row = (ai: string, model: string) => ({ ai, name: model, options: [{ model, effort: 'high', disabled: false, why: '' }] });
  const limitOf = (ai: string) => (ai === 'claude' ? { blocked: true, reason: 'Claude 5시간 85% 사용' } : { blocked: false, reason: '' });
  const groups = plain(modelChoices([row('claude', 'opus'), row('codex', 'gpt-6.2-sol'), row('gemini', 'gemini-4-neon-high')], limitOf));
  assert.deepEqual(groups.map((g: any) => [g.ai, g.limited]), [['codex', false], ['gemini', false], ['claude', true]]);
  assert.match(groups[2].label, /한도 걸림\(5시간 85% 사용\)/);
});
```

  - `'the page reads the waiting lists the way the hub does'`: 같은 실행을 허브의 `waitLists`와 화면의 `waitLists`에 넣어 비교한다(`blocked` 있음, 옛 정지에 검토자 1명·2명, 구현의 목록 여럿)
  - `'a limit wait offers another model, going past the limit and skipping'`(`loadFlowPage`): 네 요청의 주소와 본문을 확인한다. `use`는 `{ nodeId, visit, action: 'use', picks: [{ list: 0, role }] }`
  - `'a picked model stays while the run is updated'`: 같은 정지로 `flow_run`이 다시 와도 고른 값이 남고, 새 `visit`이면 비워진다
  - `'two waiting reviewers are picked in one box'`, `'a waiting task has the same box without the skip'`
  - `'a parallel step does not repeat the wait of its tasks'`
  - `'a write step has no skip, and a review that cannot be skipped says why'`
  - `'an unknown reset has no check box'`, `'a wait saved by an older version asks for a recheck'`
  - `'names and reasons in the limit box are escaped'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `modelChoices`가 없어 FAIL
- [ ] **Step 3: 구현.** `pauseActions`와 `taskPauseActions`의 한도 대기는 지금처럼 `다시 확인`·`중단`만 돌려준다(기존 테스트 562행이 그대로 통과한다)
- [ ] **Step 4: 실행해 통과 확인.** `dashboard-flow`·`dashboard-flow-markdown` PASS
- [ ] **Step 5: 커밋.** `git commit -m "feat(dashboard): choose how to go on from a limit wait"`

### Task 9: 승인 칸, 단계 정보, 기록

의존: Task 8

**Files:**
- Modify: `src/dashboard/flow.html`(`reviewResultsHtml`·`settingsRows`·`runHistory`·`taskWho`·`ACTION_NAMES`·`renderChat`)
- Test: `test/dashboard-flow.test.ts`

**Interfaces:**
- Consumes: 승인 대기의 `skipped`, `review.verdict: 'skipped'`, `step.overrides`, `Attempt.insteadOf`·`ignoredLimit`, 결정 기록의 `detail`
- 화면 규칙:
  - 승인 칸의 `검토 결과`: 산출물이 없는 건너뛴 검토는 `<단계 이름> · 하지 않음 · <detail>`, 일부만 답한 것은 `<단계 이름> · 건너뜀(일부 검토) · 지적 <n>건 · <모델들> · <detail>`과 `보기`. 둘 다 경고 색(`warn`)이다. `reviews`가 없고 `skipped`만 있어도 `검토 결과`를 그린다
  - 단계 정보(실행을 볼 때): 바꾼 목록마다 `한도 때문에 바꿈` = `<원래 맨 앞> 대신 <모델>(사용자)`, 무시한 목록마다 `한도 무시` = `<부를 모델>(사용자)`
  - 기록: 호출 아래에 `호출 <n>: 한도 때문에 <원래> 대신 <모델>(사용자)`, `호출 <n>: 한도 기준을 무시하고 부름(사용자)`. 결정은 `detail`이 있으면 `: <detail>`을 붙인다. 이름은 `use_model` = `다른 모델로 진행`, `ignore_limit` = `한도 무시하고 진행`, `auto_resume` = `초기화되어 자동으로 이음`, `skip` = `건너뜀`
  - 동시 구현 작업 표의 담당 칸 메모(`taskWho`)에도 같은 두 문장을 짧게 적는다: `<원래> 대신(사용자)`, `한도 무시(사용자)`
  - 대화의 AI 이름은 그 메시지의 `attemptId` 호출에서 읽는다. 호출을 찾지 못하면 지금처럼 단계의 첫 담당이다

- [ ] **Step 1: 실패하는 테스트 작성**
  - `'the approval warns about a review that was skipped'`: 위 두 문장이 `warn`으로 나오고 `통과`가 없다. `보기`는 일부 검토 산출물을 연다. 승인 요청은 계획의 버전 그대로다
  - `'an approval with only a skipped review still shows it'`
  - `'the step settings and history say who worked instead of whom'`: 단계 정보와 기록에 `Sol xhigh 대신 Opus xhigh(사용자)`가 있다. 실행 없이 흐름만 볼 때는 나오지 않는다
  - `'the history tells an automatic resume and a skip apart from a person'`
  - `'a chat answer is signed by the AI that gave it'`: 첫 담당은 Gemini이고 호출은 Claude → `Claude`
  - `'reasons in the approval and the history are escaped'`
- [ ] **Step 2: 실행해 실패 확인.** Expected: `skipped`가 `반려`로 나와 FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 실행해 통과 확인.** `npm test` 전체 PASS, `npx tsc --noEmit` 0
- [ ] **Step 5: 커밋.** `git commit -m "feat(dashboard): show skipped reviews and who worked past a limit"`

### Task 10: 끝까지 확인

의존: Task 2, 9

**Files:**
- Modify: `README.md`(78~83행의 Flow 설명), `test/hub-features-flow-settings.test.ts`
- 확인용 허브와 저장소는 스크래치패드에 둔다(커밋하지 않는다)

- [ ] **Step 1: 설정부터 완료까지 도는 테스트.** `'a lowered percentage stops the next call and another model finishes the run'`: 가짜 AI와 codex 30% 사용으로 허브를 띄우고, `pause-at`에서 codex를 20으로 저장 → codex 담당 작성 단계의 실행이 `limit_wait` → `…/limit`으로 claude를 고름 → 완료. 저장된 흐름 정의 파일이 그대로다. Expected: PASS(실패하면 원인 작업으로 돌아간다)
- [ ] **Step 2: README 수정**(영어). "three more settings show"를 네 개로 고치고 `Pause before the limit` 항목을 더한다: AI마다 5시간 사용률 기준, 멈추면 Flow 화면에서 기다리기·다른 모델·한도 무시·검토 건너뛰기를 고를 수 있음, 초기화 뒤 스스로 이어짐
- [ ] **Step 3: 격리한 허브에서 화면 확인.** 띄우는 방법은 [1단계 계획](2026-12-22-flow-web-editing.md) Task 8 Step 2와 같다. Settings에서 GPT와 Gemini 기준을 낮춰(이미 쓴 비율 아래로) 한도 대기를 만든다. Claude의 사용률은 홈의 `.claude-alarm/limits-claude.json`에서 읽으므로 격리한 홈에서는 막히지 않는다. ego-browser로 다음을 본다
  - 폭 1440과 390, 어두운 테마와 밝은 테마에서 한도 대기 칸(목록 하나, 둘), 승인 칸의 건너뛴 검토, Settings 줄이 잘리지 않고 읽힌다
  - 목업의 A·E와 나란히 놓고 순서, 문구, 간격을 맞춘다
  - 기준을 올려도 멈춘 실행이 스스로 움직이지 않고, `다시 확인`을 누르면 이어진다
- [ ] **Step 4: 실제 AI로 두 번 실행.** 임시 저장소에서 작성(`gpt-6.1-terra` low) → 검토(Helium low) → 사람 확인 흐름을 돌린다. GPT와 Gemini 기준을 이미 쓴 비율 아래로 낮춰 두 단계가 모두 멈추게 한다. 시작 전에 두 AI의 남은 양을 확인하고, 바닥났으면 그 부분은 확인하지 못한 것으로 적는다. 사용량을 쓰는 단계는 이것뿐이다
  - 첫째: 작성은 `다른 모델로` haiku low, 검토는 `한도 무시하고`. 단계 정보와 기록에 바꾼 모델과 무시한 사실이 있고, 고른 모델과 일한 모델이 같다
  - 둘째: 작성은 haiku low, 검토는 `건너뛰기`. 승인 칸에 건너뛴 이유가 경고 색으로 보인다
- [ ] **Step 5: 정리와 커밋.** 띄운 허브만 자기 PID로 끄고 임시 worktree와 폴더를 지운다. `git commit -m "docs: going on from a usage limit in a flow"`

배포는 이 계획에 넣지 않는다. 병합한 뒤 사용자에게 묻는다. 배포하면 남겨 둔 실행 `mxzntt0a-3900cfcf`에서 할 확인을 테스트 문서로 남긴다: 업그레이드 뒤 스스로 움직이지 않음, 옛 한도 대기에서 ①~④가 보임, 고른 것으로 끝까지 돌기.
