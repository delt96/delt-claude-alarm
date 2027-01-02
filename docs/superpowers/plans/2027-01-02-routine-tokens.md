# 작업 루틴 토큰 표시 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 작업 루틴이 부른 AI의 컨텍스트 크기를 실행 중에 보여 주고, 끝난 호출에는 컨텍스트 크기와 출력 토큰 합계를 남긴다.

**Architecture:** 세 AI의 실행 코드가 이미 받고 있는 출력에서 토큰 수를 읽어 `onTokens`로 알린다. 엔진은 실행 중 값을 메모리에 두고, 허브는 `flow_tokens`라는 작은 메시지로 최대 5초에 한 번 보낸다. 실행 파일에는 호출이 끝날 때 기존 저장에 얹어 한 번만 쓴다.

**Tech Stack:** TypeScript, node:test, 순수 JS 대시보드(happy-dom 테스트)

**Spec:** 볼트 `Projects/claude_alarm/docs/tasks/2027-01-02-작업-루틴-토큰-표시-설계.md`, 목업 `docs/superpowers/plans/2027-01-02-routine-tokens-mockup.html`

## Global Constraints

- 실행 중 값 때문에 `RunStore.update`를 부르지 않는다. 실행 파일은 1.7MB까지 커졌고, `rev`가 오르면 `run-answers.js`의 `runHasChanged`가 답이 처리된 것으로 본다.
- 컨텍스트 크기 = 마지막 응답의 입력 토큰 + 캐시 읽기 + 캐시 쓰기. 출력은 이번 호출의 합계다.
- 값이 없으면 추정하지 않는다. 표에는 `–`, 오른쪽 단계 목록에는 줄 자체를 넣지 않는다.
- 토큰을 읽거나 보내다 난 오류로 AI 호출이 실패하면 안 된다.
- 화면 문구: 컨텍스트 / Context, 출력 / Output. 숫자는 `formatTokens`로 쓴다.
- 코드 주석은 영어로, 코드만 보고 알 수 없는 것만 쓴다.
- 테스트 한 파일: `node --import tsx --import ./test/isolate-home.ts --test <파일>`. 전체 테스트는 `test-hub run`.

## Review Focus

1. 대화를 이어받은 Codex 호출: 이전 턴의 토큰 알림이 `turn/start` 앞에 다시 온다(2027-01-02 실측). 이번 호출의 값으로 쓰지 않는다. → Task 1
2. Claude 서브에이전트의 응답(`parent_tool_use_id`가 있음): 본 대화의 컨텍스트 크기를 덮지 않는다. → Task 1
3. 사용자가 답을 보내는 중에 토큰 수가 바뀜: 실행의 `rev`가 그대로여서 답 버튼이 먼저 풀리지 않는다. → Task 2
4. 실행 중에 대시보드를 새로 열거나 다시 연결함: 다음 응답을 기다리지 않고 지금 값이 바로 보인다. → Task 2
5. 단계 이름에 키보드 초점이 있을 때 숫자가 바뀜: 초점이 유지된다. → Task 3

---

### Task 1: 세 AI에서 토큰 수 읽기

**Files:**
- Modify: `src/flow/types.ts`, `src/flow/agents.ts`, `src/codex/run.ts`, `src/agy/run.ts`
- Modify: `test/fixtures/fake-claude.mjs`, `test/helpers/fake-agy.ts`
- Test: `test/flow-agents.test.ts`, `test/codex-run.test.ts`, `test/gemini-run.test.ts`

**Interfaces:**
- Produces: `export type CallTokens = { context?: number; output?: number }` (`src/flow/types.ts`)
- Produces: `onTokens?: (tokens: CallTokens) => void`를 `AgentRequest`, `CodexRunOptions`, `runGeminiTask`의 옵션에 추가한다. 매번 지금까지 아는 값을 모두 담아 부른다.

- [ ] **Step 1: 실패하는 테스트를 쓴다**

`fake-claude.mjs`에 `tokens` 시나리오를 넣는다. 차례대로 assistant(입력 2, 캐시 쓰기 100, 캐시 읽기 0), assistant(`parent_tool_use_id: 'tu-9'`, 입력 9000), assistant(입력 2, 캐시 쓰기 10, 캐시 읽기 100), `result({ usage: { output_tokens: 80 } })`. `fake-agy.ts`에는 `tokens` 시나리오로 `agent_response` DONE 두 번을 넣는다: `{ input_tokens: 12873, output_tokens: 1153, cache_read_tokens: 0 }`, `{ input_tokens: 2108, output_tokens: 183, cache_read_tokens: 11941 }`.

```ts
// flow-agents.test.ts
test('a Claude call tells the size of its own context after every answer, and its output at the end', async () => {
  const { runner } = claudeRunner('tokens');
  const seen: CallTokens[] = [];
  const [req] = request({ ai: 'claude', model: 'opus', onTokens: (t) => seen.push(t) });
  assert.equal((await runner(req)).status, 'completed');
  assert.deepEqual(seen, [{ context: 102 }, { context: 112 }, { context: 112, output: 80 }]);
});

test('a call goes on when onTokens throws', async () => {
  const { runner } = claudeRunner('tokens');
  const [req] = request({ ai: 'claude', model: 'opus', onTokens: () => { throw new Error('x'); } });
  assert.equal((await runner(req)).status, 'completed');
});

// codex-run.test.ts
const usage = (turnId: string, input: number, output: number, total: number) => ({
  threadId: THREAD, turnId, tokenUsage: { last: { inputTokens: input, outputTokens: output }, total: { outputTokens: total } },
});
test('a resumed thread tells the tokens of this turn only', async () => {
  const seen: unknown[] = [];
  const d = await startDaemon((dd) => {
    dd.notify('thread/tokenUsage/updated', usage('turn-0', 16315, 20, 117));
    dd.notify('thread/tokenUsage/updated', usage('turn-1', 16355, 42, 159));
    setTimeout(() => dd.notify('thread/tokenUsage/updated', usage('turn-1', 16548, 21, 180)), 10);
    finishTurn(dd, 'turn-1', 'done', 'completed', null, 30);
  });
  await run(d, { threadId: THREAD, onTokens: (t) => seen.push(t) });
  assert.deepEqual(seen, [{ context: 16355, output: 42 }, { context: 16548, output: 63 }]);
});

// gemini-run.test.ts
test('the tokens of every answer are told while agy runs', async () => {
  const seen: unknown[] = [];
  await runGeminiTask({ ...base, spawnFn: fakeSpawn('tokens'), onTokens: (t) => seen.push(t) });
  assert.deepEqual(seen, [{ context: 12873, output: 1153 }, { context: 14049, output: 1336 }]);
});
```

- [ ] **Step 2: 실패를 확인한다**

Run: `node --import tsx --import ./test/isolate-home.ts --test test/flow-agents.test.ts test/codex-run.test.ts test/gemini-run.test.ts`
Expected: 새 테스트만 FAIL(`seen`이 빈 배열)

- [ ] **Step 3: 구현한다**

- Claude(`runClaudeAgent`): `assistant`에 `message.usage`가 있고 `parent_tool_use_id`가 비어 있을 때만 `context`를 바꾼다. `message.model === '<synthetic>'`은 건너뛴다. `result.usage.output_tokens`가 숫자면 `output`을 넣어 한 번 더 부른다.
- Codex(`runCodexTask`): `thread/tokenUsage/updated`를 받는다. `context = last.inputTokens`(캐시가 이미 들어 있다). `output`은 이 턴의 첫 알림에서 `total.outputTokens - last.outputTokens`를 기준으로 잡고 `total`에서 뺀 값이다. `turn/start`의 답보다 먼저 온 알림은 `completions`처럼 턴별로 모아 두었다가 `ownTurnId`가 정해지면 그 턴의 것만 알린다.
- Gemini(`runGeminiTask`): `step_type === 'agent_response'`, `state === 'DONE'`이고 `usage`가 있을 때 `context = input_tokens + cache_read_tokens`, `output`은 더해 간다.
- `agents.ts`에서 `onTokens`를 한 번 감싸 예외를 `logger.warn`으로 남기고, 감싼 함수를 세 실행 코드에 넘긴다. 숫자가 아닌 항목은 0으로 세고, 입력 항목이 하나도 숫자가 아니면 알리지 않는다.

- [ ] **Step 4: 통과를 확인한다**

Run: Step 2와 같은 명령, 그리고 `npx tsc --noEmit`
Expected: 모두 PASS, 타입 오류 없음

- [ ] **Step 5: 커밋한다**

```bash
git add src/flow/types.ts src/flow/agents.ts src/codex/run.ts src/agy/run.ts test/flow-agents.test.ts test/codex-run.test.ts test/gemini-run.test.ts test/fixtures/fake-claude.mjs test/helpers/fake-agy.ts
git commit -m "feat(flow): the calls of a routine tell their tokens while they run"
```

---

### Task 2: 실행 중 값 전달과 끝난 값 저장

**Files:**
- Modify: `src/flow/types.ts`, `src/flow/engine.ts`(`runAttempt`), `src/hub/flows.ts`, `src/hub/server.ts:587,1153`, `src/shared/types.ts:107`
- Test: `test/flow-engine.test.ts`, `test/hub-flow.test.ts`

**Interfaces:**
- Consumes: Task 1의 `CallTokens`, `AgentRequest.onTokens`
- Produces: `Attempt.tokens?: CallTokens`(끝난 호출만)
- Produces: `FlowEngine.liveTokens(): Record<string, Record<string, number>>`(실행 id → 호출 id → 컨텍스트), 바뀔 때 `engine.emit('tokens')`
- Produces: `ChannelMessage`에 `{ type: 'flow_tokens'; tokens: Record<string, Record<string, number>> }`. 언제나 지금 값 전체를 담는다.
- Produces: `FlowManager.tokensMessage()`, `FlowManagerOptions.tokensEveryMs?: number`(기본 5000)

- [ ] **Step 1: 실패하는 테스트를 쓴다**

```ts
// flow-engine.test.ts
test('the tokens of a call are live while it runs and are saved once, when it ends', async (t) => {
  const fx = setup(t);
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'implement' ? hold.promise : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.waitFor(() => fx.agent.roles().includes('implement'));
  await settle();
  const { rev } = fx.get(id);
  const { onTokens } = fx.agent.calls.at(-1)!;
  onTokens!({ context: 100 });
  onTokens!({ context: 250, output: 9 });
  const call = fx.get(id).steps.implement.attempts[0];
  assert.deepEqual(fx.engine.liveTokens(), { [id]: { [call.id]: 250 } });
  assert.equal(call.tokens, undefined);
  assert.equal(fx.get(id).rev, rev);
  hold.resolve({ text: '구현 결과' });
  const run = await fx.until(id, (r) => r.steps.implement.attempts[0].endedAt !== undefined);
  assert.deepEqual(run.steps.implement.attempts[0].tokens, { context: 250, output: 9 });
  assert.deepEqual(fx.engine.liveTokens(), {});
});
```

같은 파일에 `a call that fails or is stopped keeps the tokens it told`를 넣는다. `onTokens({ context: 70 })` 뒤 `FAIL('lost')`로 끝난 호출의 `tokens`가 `{ context: 70 }`인지 확인한다.

`hub-flow.test.ts`에는 그 파일의 허브·로컬 연결 도우미로 두 테스트를 넣는다(`tokensEveryMs: 50`).
- `live tokens go to local dashboards at most once per interval, with the last value`: 연달아 세 번(10, 20, 30) 알린 뒤 로컬에 온 `flow_tokens`가 두 개 이하이고 마지막 값이 30이다. 원격 연결에는 오지 않는다.
- `a dashboard that connects during a call gets its tokens at once`: 값을 알린 뒤 새로 연결한 로컬 대시보드가 `flow_runs` 다음에 그 값을 담은 `flow_tokens`를 받는다.

- [ ] **Step 2: 실패를 확인한다**

Run: `node --import tsx --import ./test/isolate-home.ts --test test/flow-engine.test.ts test/hub-flow.test.ts`
Expected: 새 테스트만 FAIL

- [ ] **Step 3: 구현한다**

- `runAttempt`: 마지막 `CallTokens`를 지역 변수에 두고, `context`가 바뀌면 메모리 값을 고치고 `tokens`를 알린다. 호출이 끝난 뒤의 기존 `this.write` 안에서 `a.tokens`를 `counted` 판단보다 먼저 넣는다. 메모리 값은 그 저장이 끝난 뒤, 저장이 실패해도 지운다.
- `FlowManager`: 첫 값은 바로 보내고 그 뒤로는 간격마다 마지막 값을 보낸다. `stop()`에서 타이머와 이벤트 연결을 정리한다.
- `server.ts`: `snapshot()`을 보내는 두 곳에서 이어서 `tokensMessage()`를 보낸다.

- [ ] **Step 4: 통과를 확인한다**

Run: Step 2와 같은 명령, 그리고 `npx tsc --noEmit`
Expected: 모두 PASS, 타입 오류 없음

- [ ] **Step 5: 커밋한다**

```bash
git add src/flow/types.ts src/flow/engine.ts src/hub/flows.ts src/hub/server.ts src/shared/types.ts test/flow-engine.test.ts test/hub-flow.test.ts
git commit -m "feat(hub): dashboards follow the tokens of running calls without saving the run"
```

---

### Task 3: 화면

**Files:**
- Modify: `src/dashboard/js/state.js`, `src/dashboard/js/runs.js`, `src/dashboard/js/run-steps.js`, `src/dashboard/js/reader-runs.js`, `src/dashboard/js/strings.js`
- Modify: `src/dashboard/css/rail.css`, `src/dashboard/css/run.css`, `DESIGN.md:408`, `README.md:110`
- Test: `test/dashboard-rail.test.ts`, `test/dashboard-past-runs.test.ts`

**Interfaces:**
- Consumes: `flow_tokens` 메시지, `Attempt.tokens`
- Produces: `state.callTokens = {}`, `contextOf(runId, call)`(`runs.js`): `call.tokens?.context ?? state.callTokens[runId]?.[call.id]`

- [ ] **Step 1: 실패하는 테스트를 쓴다**

```ts
// dashboard-rail.test.ts, workedRun()의 't7'이 진행 중인 호출이다
test('a running call tells the size of its context, and the focus stays while it changes', async () => {
  const page = await openRoutines({ language: 'ko', runs: [workedRun()] });
  await page.click('[data-id="run:r1"]');
  assert.deepEqual(part(page, 'implement', '.live'), []);
  await page.receive({ type: 'flow_tokens', tokens: { r1: { t7: 198_000, t1: 5_000 } } });
  assert.deepEqual(part(page, 'implement', '.live'), ['T7 · Haiku high198k']);
  const name = stepOf(page, 'implement').querySelector('.nm');
  name.focus();
  await page.receive({ type: 'flow_tokens', tokens: { r1: { t7: 412_000 } } });
  assert.deepEqual(part(page, 'implement', '.live'), ['T7 · Haiku high412k']);
  same(focused(page), name);
});
```

`dashboard-past-runs.test.ts`에 `the calls of a step tell their context and output`을 넣는다. 단계 상세를 열어 다음을 확인한다.
- 머리글의 끝 두 칸이 `컨텍스트`, `출력`이다.
- `tokens: { context: 241_000, output: 76_000 }`인 끝난 호출은 `241k`, `76k`이다.
- `tokens`가 없는 옛 호출은 `–`, `–`이다.
- 진행 중인 호출은 `flow_tokens`로 받은 값과 `–`이다.

- [ ] **Step 2: 실패를 확인한다**

Run: `node --import tsx --import ./test/isolate-home.ts --test test/dashboard-rail.test.ts test/dashboard-past-runs.test.ts`
Expected: 새 테스트만 FAIL

- [ ] **Step 3: 구현한다**

- `runs.js`: `on('flow_tokens', …)`에서 `state.callTokens`를 통째로 바꾸고 `refresh('steps', 'reader')`. `offerRuns(false)`에서 비운다.
- `run-steps.js`: `callsOf(step)` 중 `endedAt`이 없고 `termination === 'running'`이며 값이 있는 호출마다 `<div class="live"><span>{작업} · {roleText}</span><b class="num"></b></div>`. 작업이 없으면 모델만 쓴다. 숫자는 시간(`.t`)처럼 `setText`로 따로 넣어야 `keyed`가 줄을 새로 만들지 않아 초점이 남는다.
- `reader-runs.js`: 표 끝에 두 열을 넣는다. 머리글 `detail.context`(`['컨텍스트', 'Context']`), `detail.output`(`['출력', 'Output']`), 값은 오른쪽 정렬한 `n num` 칸.
- CSS: `.sl .live`는 두 칸 그리드(`minmax(0, 1fr) auto`), 글은 `muted`, 숫자는 `text`. 새 색과 글자 크기는 만들지 않는다. 720px 이하에서 표가 화면보다 넓으면 표만 가로로 스크롤한다.
- `DESIGN.md`와 `README.md`에 진행 중인 호출의 컨텍스트 크기와 표의 두 열을 한 문장씩 적는다.

- [ ] **Step 4: 통과를 확인한다**

Run: Step 2와 같은 명령, 그리고 `node --import tsx --import ./test/isolate-home.ts --test test/dashboard-run-markup.test.ts test/dashboard-text.test.ts test/dashboard-reader.test.ts`
Expected: 모두 PASS

- [ ] **Step 5: 실제 화면을 확인한다**

`npm run build` 뒤 HOME을 격리한 허브를 7900이 아닌 포트에 띄우고, 시험용 저장소에서 Claude와 Codex가 들어간 작은 루틴을 한 번 돌린다. 1240px과 390px 폭에서 숫자가 바뀌는 것과 끝난 뒤 표의 값을 목업과 비교한다. 띄운 허브만 종료한다.

- [ ] **Step 6: 커밋한다**

```bash
git add src/dashboard DESIGN.md README.md test/dashboard-rail.test.ts test/dashboard-past-runs.test.ts
git commit -m "feat(dashboard): a routine shows the tokens of its calls"
```

---

## 끝난 뒤

브랜치를 push하고 `test-hub run`으로 전체 테스트를 한 번 돌린다. 병합, npm 배포, 허브 재시작은 사용자에게 확인받는다.
