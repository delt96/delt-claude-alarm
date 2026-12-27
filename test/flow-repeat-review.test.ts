// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { GUIDE_MARK, GUIDE_RULE } from '../src/flow/guide.js';
import type { FlowDefinition, FlowRun, RuledFinding } from '../src/flow/types.js';
import { writeJsonAtomic } from '../src/shared/json-file.js';
import { FakeAgent, linearDef, roleOf, setup, type Fixture, type SetupOptions } from './helpers/flow-engine-fixture.js';
import { ROUNDS, found, playRounds, repeatDef, rulingsText, type Round } from './helpers/repeat-findings.js';

const PASSED: Round = { findings: [], rulings: [] };
const SETTLED: Round[] = [{ ...ROUNDS[0], rulings: [{ id: 'F1', action: 'keep' }, ...ROUNDS[0].rulings.slice(1)] }, ...ROUNDS.slice(1)];
const REJECTS_HEAD = '# 사람이 반려하며 쓴 의견';

const briefsOf = (fx: Fixture, role: string) => fx.agent.calls.filter((c) => roleOf(c) === role).map((c) => c.brief);
const questionsOf = (fx: Fixture) => briefsOf(fx, 'conductor').filter((b) => b.includes('리뷰 지적 판정'));
const findingsLog = (run: FlowRun) => run.conductor!.log.filter((e) => e.kind === 'findings');
const reached = (node: string) => (r: FlowRun) => r.steps[node].pause !== undefined;

async function startRounds(t: TestContext, rounds: Round[], opts: Parameters<typeof repeatDef>[1] & SetupOptions = {}) {
  const fx = setup(t, { ...opts, defs: [repeatDef('repeat', opts)] });
  playRounds(fx, rounds);
  const { id } = await fx.start({ defId: 'repeat' });
  await fx.pauseOf(id, 'approve');
  return { fx, id, go: () => fx.approve(id) };
}

const LABEL_KEPT: RuledFinding = {
  id: 'K1', finding: { severity: 'minor', title: '닫기 버튼 이름이 비어 있음', detail: '닫기 아이콘 아래 글자가 없다' }, action: 'keep', reason: '범위 밖', by: '사람', rounds: [1],
};
const seedKept = (fx: Fixture, id: string, nodeId = 'review') => fx.store.update(id, (r) => {
  r.steps[nodeId].ruled = [structuredClone(LABEL_KEPT)];
  r.steps[nodeId].keptSeq = 1;
});

async function reject(fx: Fixture, id: string, reworkTo: string, comment = '다시', nodeId = 'accept') {
  await fx.until(id, reached(nodeId));
  await fx.engine.decide(id, { nodeId, visit: fx.pause(id).visit, action: 'reject', comment, reworkTo });
}

test('what was let be before does not stop the review again', async (t) => {
  const { fx, id, go } = await startRounds(t, SETTLED);
  await go();
  const run = await fx.until(id, (r) => r.steps.review.status === 'done');
  assert.equal(run.decisions.some(({ action }) => action === 'rule_findings'), false);
  assert.deepEqual(run.steps.review.ruled!.map((r) => [r.id, r.rounds]), [['K1', [1, 2, 3, 4]], ['K2', [1, 2, 4]], ['K3', [1, 3]], ['K4', [4]]]);
  const log = findingsLog(run);
  assert.deepEqual(log.map((e) => e.repeats ?? 0), [0, 2, 2, 2]);
  assert.equal(log[1].decision, '고침 1 · 둠 2 · 사람에게 0');
  const questions = questionsOf(fx);
  assert.doesNotMatch(questions[0], /# 이미 두기로 한 지적/);
  assert.match(questions[1], /\n# 지적\n[\s\S]*\n# 이미 두기로 한 지적\n- K1 \[minor\] 닫기 버튼 이름이 비어 있음/);
});

test('with nothing new the step goes on, also when the conductor only gives opinions', async (t) => {
  const { fx, id, go } = await startRounds(t, [{ findings: [found('닫기 버튼에 글자가 없음', 'important')], rulings: [{ id: 'F1', action: 'ask', sameAs: 'K1' }] }], { autoProceed: false });
  seedKept(fx, id);
  await go();
  const run = await fx.until(id, reached('accept'));
  assert.equal(run.steps.review.status, 'done');
  assert.equal(run.steps.review.reworkCount, 0);
  assert.deepEqual(findingsLog(run).map((e) => [e.applied, e.repeats]), [['auto', 1]]);
  assert.deepEqual(run.steps.review.ruled!.map((r) => [r.id, r.rounds, r.reason]), [['K1', [1], '범위 밖']]);
});

test('opinions stop the step only for something new', async (t) => {
  const { fx, id, go } = await startRounds(t, [{
    findings: [found('닫기 버튼에 글자가 없음'), found('이름이 길어 잘림')], rulings: [{ id: 'F1', action: 'keep', sameAs: 'K1' }, { id: 'F2', action: 'keep' }],
  }], { autoProceed: false });
  seedKept(fx, id);
  await go();
  const run = await fx.pauseOf(id, 'conductor_ask');
  assert.deepEqual(findingsLog(run).map((e) => [e.applied, e.repeats]), [['opinion', 1]]);
  assert.deepEqual(run.steps.review.ruled, [LABEL_KEPT]);
});

test('a finding to fix that comes back is shown', async (t) => {
  const same = found('저장이 빠짐', 'important');
  const { fx, id, go } = await startRounds(t, [
    { findings: [same], rulings: [{ id: 'F1', action: 'fix' }] },
    { findings: [same], rulings: [{ id: 'F1', action: 'ask', sameAs: 'K1' }] },
  ]);
  await go();
  await fx.pauseOf(id, 'conductor_ask');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'conductor_ask');
  assert.deepEqual(pause.rulings.map((r) => [r.action, r.sameAs]), [['ask', undefined]]);
  assert.match(questionsOf(fx)[1], /# 지난번에 고치기로 한 지적\n- \[important\] 저장이 빠짐/);
});

test('a new fact about a kept one is asked', async (t) => {
  const { fx, id, go } = await startRounds(t, [{ findings: [found('닫기 버튼에 글자가 없음')], rulings: [{ id: 'F1', action: 'ask', sameAs: 'K1', changed: '작은 화면에서는 아이콘도 보이지 않음' }] }]);
  seedKept(fx, id);
  await go();
  const run = await fx.pauseOf(id, 'conductor_ask');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'conductor_ask');
  assert.deepEqual(pause.rulings.map((r) => [r.action, r.sameAs, r.changed]), [['ask', 'K1', '작은 화면에서는 아이콘도 보이지 않음']]);
  assert.equal(findingsLog(run)[0].repeats, undefined);
});

test('a conductor that fails shows everything and says so', async (t) => {
  const NOTE = '이미 두기로 한 지적을 가리지 못해 모두 보입니다';
  for (const kept of [true, false]) {
    const { fx, id, go } = await startRounds(t, []);
    fx.agent.script = (_req, role) => (role === 'review' ? { structured: { verdict: 'reject', findings: [found('닫기 버튼에 글자가 없음')] } }
      : role === 'conductor' ? { text: '판정 아님', structured: null } : undefined);
    if (kept) seedKept(fx, id);
    await go();
    const run = await fx.pauseOf(id, 'conductor_ask');
    const pause = fx.pause(id);
    assert.ok(pause.kind === 'conductor_ask');
    assert.deepEqual(pause.rulings.map((r) => [r.action, r.sameAs]), [['ask', undefined]]);
    assert.match(pause.summary, /^지휘자 판정 실패: /);
    assert.equal(pause.summary.includes(NOTE), kept, pause.summary);
    assert.deepEqual(findingsLog(run).map((e) => [e.applied, e.repeats]), [['failed', undefined]]);
  }
});

test('the way to fix reaches the worker and the next reviewer, with the duplicate', async (t) => {
  const { fx, id, go } = await startRounds(t, [
    {
      findings: [found('날짜 형식이 다름', 'important'), found('날짜의 연도 위치가 다름')],
      rulings: [{ id: 'F1', action: 'fix', reason: '날짜를 연도부터 표시한다' }, { id: 'F2', action: 'keep', dupOf: 'F1' }],
    },
  ]);
  await go();
  await fx.until(id, reached('accept'));
  const [fix] = briefsOf(fx, 'fix');
  assert.ok(fix.includes(`${GUIDE_MARK}날짜를 연도부터 표시한다`), fix);
  assert.match(fix, / \/ 같은 문제를 적은 다른 지적: F2 \[minor\] 날짜의 연도 위치가 다름: 날짜의 연도 위치가 다름 내용/);
  assert.equal(fix.split(GUIDE_RULE).length, 2, fix);
  const [first, second] = briefsOf(fx, 'review');
  assert.doesNotMatch(first, /# 앞선 검토/);
  assert.ok(second.includes('- [important] 날짜 형식이 다름: 날짜 형식이 다름 내용 (고치는 방향: 날짜를 연도부터 표시한다) (같은 문제를 적은 다른 지적: [minor] 날짜의 연도 위치가 다름: 날짜의 연도 위치가 다름 내용)'), second);
  assert.doesNotMatch(second, /## 그대로 두기로 한 지적/);
  assert.ok(second.indexOf('# 앞선 검토') < second.indexOf('# 커밋'), second);
});

test('a reason of several lines is one thing left in a loop', async (t) => {
  const def: FlowDefinition = {
    ...linearDef('looped', [
      {
        id: 'implement', kind: 'implement', ai: 'claude',
        implement: { mode: 'loop', loop: { goal: { text: '목표' }, judge: [{ ai: 'codex' }], maxRounds: 5 } },
      },
      { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
    ], [['review', 'implement']]),
    conductor: { roles: [{ ai: 'claude' }] },
  };
  const fx = setup(t, { defs: [def] });
  let remaining: string[] | undefined;
  let id = '';
  playRounds(fx, [{ findings: [found('저장 순서')], rulings: [{ id: 'F1', action: 'fix', reason: '먼저 읽는다\n그다음 저장한다\r\n마지막에 알린다' }] }], (_req, role) => {
    if (role === 'loop' && fx.get(id).steps.review.reworkCount === 1) remaining = fx.get(id).steps.implement.loop!.remaining;
    return undefined;
  });
  ({ id } = await fx.start({ defId: 'looped' }));
  await fx.until(id, (r) => r.status === 'done');
  assert.equal(questionsOf(fx).length, 1);
  assert.equal(briefsOf(fx, 'loop').length, 2);
  const again = briefsOf(fx, 'loop')[1];
  assert.equal(again.split(GUIDE_RULE).length, 2, again);
  assert.ok(again.includes(`${GUIDE_MARK}먼저 읽는다 그다음 저장한다 마지막에 알린다`), again);
  assert.equal(remaining?.length, 1, JSON.stringify(remaining));
  assert.ok(remaining![0].endsWith(`${GUIDE_MARK}먼저 읽는다 그다음 저장한다 마지막에 알린다`), remaining![0]);
});

test('sent back to the implementation the rulings stay, to the plan they go', async (t) => {
  const first: Round = { findings: [found('둘 것'), found('고칠 것', 'important')], rulings: [{ id: 'F1', action: 'keep' }, { id: 'F2', action: 'fix' }] };
  for (const middle of [undefined, 'write'] as const) {
    const { fx, id, go } = await startRounds(t, [first], { middle });
    await go();
    await fx.until(id, reached('accept'));
    for (const reworkTo of middle ? ['implement', 'notes'] : ['implement']) {
      const before = briefsOf(fx, 'review').length;
      await reject(fx, id, reworkTo);
      assert.deepEqual(fx.get(id).steps.review.ruled?.map((r) => r.id), ['K1'], reworkTo);
      await fx.until(id, reached('accept'));
      const briefs = briefsOf(fx, 'review');
      // Sent back to a step after the implementation the changes are the same, yet the step is entered again.
      assert.equal(briefs.length, before + 1, reworkTo);
      assert.match(briefs.at(-1)!, /## 그대로 두기로 한 지적\n.*\n- \[minor\] 둘 것: 둘 것 내용/);
      assert.ok(briefs.at(-1)!.includes(`${REJECTS_HEAD}\n`), reworkTo);
    }
    const before = briefsOf(fx, 'review').length;
    await reject(fx, id, 'plan');
    assert.equal(fx.get(id).steps.review.ruled, undefined);
    assert.equal(fx.get(id).steps.review.rejects, undefined);
    await go();
    await fx.until(id, reached('accept'));
    assert.doesNotMatch(briefsOf(fx, 'review')[before], /# 앞선 검토|# 사람이 반려하며 쓴 의견/);
  }
});

test('a rejection is told to the next review and the conductor until that review ends', async (t) => {
  const { fx, id, go } = await startRounds(t, [PASSED, { findings: [found('잠금 없음', 'important')], rulings: [{ id: 'F1', action: 'fix' }] }]);
  await go();
  await reject(fx, id, 'implement', '잠금을 넣어 달라');
  await fx.until(id, reached('accept'));
  const briefs = briefsOf(fx, 'review');
  assert.equal(briefs.length, 3);
  assert.ok(briefs[1].includes(`${REJECTS_HEAD}\n이 의견이 고치라고 한 문제가 고쳐졌는지 확인한다.\n잠금을 넣어 달라`), briefs[1]);
  assert.ok(questionsOf(fx)[0].includes(`${REJECTS_HEAD}\n잠금을 넣어 달라\n이 의견이 고치라고 한 문제는 sameAs를 비운다.`), questionsOf(fx)[0]);
  assert.doesNotMatch(briefs[2], /# 사람이 반려하며 쓴 의견/);
  assert.equal(fx.get(id).steps.review.rejects, undefined);
});

test('a rejection reaches every review after the step it goes back to, also one with none to go back to', async (t) => {
  const def: FlowDefinition = linearDef('two-reviews', [
    { id: 'implement', kind: 'implement', ai: 'codex' },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
    { id: 'accept', kind: 'approve', approve: { reworkTo: 'implement' } },
    { id: 'look', kind: 'review', ai: 'codex' },
    { id: 'last', kind: 'approve', approve: { reworkTo: 'implement' } },
  ], [['review', 'implement'], ['accept', 'implement'], ['last', 'implement']]);
  const fx = setup(t, { defs: [def] });
  const { id } = await fx.start({ defId: 'two-reviews' });
  await reject(fx, id, 'implement', '첫 의견');
  assert.deepEqual([fx.get(id).steps.review.rejects, fx.get(id).steps.look.rejects], [['첫 의견'], ['첫 의견']]);
  await fx.approve(id, 'accept');
  await fx.until(id, reached('last'));
  assert.deepEqual([fx.get(id).steps.review.rejects, fx.get(id).steps.look.rejects], [undefined, undefined]);
  const briefs = briefsOf(fx, 'review');
  assert.equal(briefs.length, 3);
  assert.ok(briefs[1].includes('첫 의견') && briefs[2].includes('첫 의견'), briefs[2]);
  await reject(fx, id, 'implement', '둘째 의견', 'last');
  assert.deepEqual([fx.get(id).steps.review.rejects, fx.get(id).steps.look.rejects], [['둘째 의견'], ['둘째 의견']]);
});

test('a document review starts without a rejection of an earlier document', async (t) => {
  const def = linearDef('manual', [
    { id: 'plan', kind: 'write', ai: 'claude' },
    { id: 'accept', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'manual', kind: 'write', ai: 'claude' },
    { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'manual' } },
    { id: 'publish', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['accept', 'plan'], ['check', 'manual'], ['publish', 'plan']]);
  const fx = setup(t, { defs: [def] });
  const { id } = await fx.start({ defId: def.id });
  const comment = 'Make the date format explicit in the plan.';
  await reject(fx, id, 'plan', comment);
  assert.equal(fx.get(id).steps.check.rejects, undefined);
  await fx.approve(id, 'accept');
  await fx.until(id, reached('publish'));
  assert.ok(!briefsOf(fx, 'review')[0].includes(comment));

  await reject(fx, id, 'plan', comment, 'publish');
  assert.equal(fx.get(id).steps.check.rejects, undefined);
  await fx.approve(id, 'accept');
  await fx.until(id, reached('publish'));
  assert.ok(!briefsOf(fx, 'review')[1].includes(comment));
});

test('the rulings are saved with the change of state', async (t) => {
  const saves: FlowRun[] = [];
  const storeWrite: typeof writeJsonAtomic = (file, value, ...rest) => {
    saves.push(structuredClone(value) as FlowRun);
    writeJsonAtomic(file, value, ...rest);
  };
  const { fx, id, go } = await startRounds(t, SETTLED, { storeWrite });
  await go();
  await fx.until(id, reached('accept'));
  const steps = saves.map((r) => r.steps.review);
  const changed = steps.flatMap((step, i) => (i > 0 && JSON.stringify(step.ruled) !== JSON.stringify(steps[i - 1].ruled) ? [[steps[i - 1].status, step.status]] : []));
  assert.deepEqual(changed, [['running', 'pending'], ['running', 'pending'], ['running', 'pending'], ['running', 'done']]);
});

test('a hub that died while the conductor ruled counts the round once', async (t) => {
  const { fx, id, go } = await startRounds(t, []);
  seedKept(fx, id);
  fx.agent.script = (_req, role) => (role === 'review' ? { structured: { verdict: 'reject', findings: [found('닫기 버튼에 글자가 없음')] } }
    : role === 'conductor' && _req.brief.includes('리뷰 지적 판정') ? FakeAgent.untilAborted(_req) : undefined);
  fx.store.update(id, (r) => { r.steps.review.ruled![0].rounds = [0]; });
  await go();
  await fx.waitFor(() => questionsOf(fx).length === 1);
  await fx.engine.stop();
  assert.deepEqual(fx.get(id).steps.review.ruled![0].rounds, [0]);
  const again = fx.restart();
  again.wt.head = fx.wt.head;
  again.agent.script = (_req, role) => (role === 'conductor' ? rulingsText({ id: 'F1', action: 'keep', sameAs: 'K1' }) : undefined);
  await again.engine.recover();
  await again.engine.resolve(id, 'review', 'retry');
  const run = await again.until(id, reached('accept'));
  assert.deepEqual(run.steps.review.ruled!.map((r) => [r.id, r.rounds]), [['K1', [0, 1]]]);
});

test('old rulings without a number get theirs with the stop', async (t) => {
  const def: FlowDefinition = {
    ...linearDef('old-rulings', [
      { id: 'plan', kind: 'write', ai: 'claude' },
      { id: 'check', kind: 'review', ai: 'codex', review: { reworkTo: 'plan' } },
    ], [['check', 'plan']]),
    conductor: { roles: [{ ai: 'claude' }] },
  };
  const fx = setup(t, { defs: [def] });
  const { id: _none, rounds: _rounds, ...old } = LABEL_KEPT;
  playRounds(fx, [{ findings: [found('이름이 길어 잘림')], rulings: [{ id: 'F1', action: 'ask' }] }], (_req, role) => {
    if (role === 'write') fx.store.update(fx.store.list()[0].id, (r) => { r.steps.check.ruled = [structuredClone(old)]; });
    return undefined;
  });
  const { id } = await fx.start({ defId: 'old-rulings' });
  await fx.pauseOf(id, 'conductor_ask');
  assert.match(questionsOf(fx)[0], /# 이미 두기로 한 지적\n- K1 \[minor\] 닫기 버튼 이름이 비어 있음/);
  const saved = JSON.parse(fs.readFileSync(path.join(fx.runsDir, `${id}.json`), 'utf8')) as FlowRun;
  assert.deepEqual([saved.steps.check.ruled, saved.steps.check.keptSeq], [[{ ...old, id: 'K1' }], 1]);
});

test('the report lists what was let be', async (t) => {
  const def: FlowDefinition = {
    ...linearDef('reported', [
      { id: 'implement', kind: 'implement', ai: 'codex' },
      { id: 'review', kind: 'review', ai: 'codex', label: '마지막 검토', review: { reworkTo: 'implement' } },
      { id: 'report', kind: 'report' },
    ], [['review', 'implement']]),
    conductor: { roles: [{ ai: 'claude' }] },
  };
  const fx = setup(t, { defs: [def] });
  playRounds(fx, [{ findings: [found('둘 것')], rulings: [{ id: 'F1', action: 'keep', reason: '범위 밖' }] }]);
  const { id } = await fx.start({ defId: 'reported' });
  const run = await fx.until(id, (r) => r.status === 'done');
  const report = fx.readDoc(run.artifacts.find((a) => a.kind === 'report')!.file);
  assert.ok(report.includes('## 남겨 둔 지적\n\n### 마지막 검토\n\n- [사소] 둘 것\n  1회차에 지휘자가 둠 · 1회차에 나옴 · 이유: 범위 밖\n\n## 한도 (계정 값)'), report);
});
