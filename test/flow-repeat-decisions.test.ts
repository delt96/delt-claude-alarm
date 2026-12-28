// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { GUIDE_MARK } from '../src/flow/guide.js';
import type { FlowDefinition, FlowRun, RuledFinding } from '../src/flow/types.js';
import { linearDef, roleOf, setup, type Fixture } from './helpers/flow-engine-fixture.js';
import { ROUNDS, found, playRounds, repeatDef, type Round } from './helpers/repeat-findings.js';

type Picks = Record<string, 'fix' | 'keep'>;

async function startRounds(t: TestContext, rounds: Round[], { maxRework, next = 'ask' }: { maxRework?: number; next?: 'ask' | 'proceed' } = {}) {
  const def = repeatDef('repeats', { maxRework });
  const fx = setup(t, { defs: [def] });
  playRounds(fx, rounds, (_req, role) => (role === 'conductor' ? { text: JSON.stringify({ decision: next, reason: '범위 밖' }) } : undefined));
  const { id } = await fx.start({ defId: def.id });
  await fx.approve(id);
  return { fx, id };
}

async function rule(fx: Fixture, id: string, rulings: Picks, via?: 'telegram'): Promise<void> {
  await fx.pauseOf(id, 'conductor_ask');
  await fx.engine.decide(id, { nodeId: 'review', visit: fx.pause(id).visit, action: 'rule_findings', rulings, ...(via && { via }) });
}

const reached = (node: string) => (r: FlowRun) => r.steps[node].pause !== undefined;
const rowsOf = (list: RuledFinding[] | undefined) => list!.map((r) => [r.id, r.finding.title, r.action, r.by, r.rounds]);
const fixBriefs = (fx: Fixture) => fx.agent.calls.filter((c) => roleOf(c) === 'fix').map((c) => c.brief);
const reworkBriefs = (fx: Fixture) => fx.agent.calls
  .filter((c) => !['review', 'conductor'].includes(roleOf(c)) && c.brief.includes('# 반려 의견'))
  .map((c) => c.brief.slice(c.brief.indexOf('# 반려 의견')).split('\n\n# ')[0]);
const questions = (fx: Fixture) => fx.agent.calls.filter((c) => roleOf(c) === 'conductor' && c.brief.includes('리뷰 지적 판정')).map((c) => c.brief);
const personEntries = (run: FlowRun) => run.conductor!.log.filter((e) => e.applied === 'person');

test('a finding a person let be is not asked about again in any later round', async (t) => {
  const { fx, id } = await startRounds(t, ROUNDS);
  await rule(fx, id, { F1: 'keep', F2: 'keep', F3: 'keep', F4: 'fix' });
  const run = await fx.until(id, (r) => r.steps.review.status === 'done');
  assert.equal(run.decisions.filter(({ action }) => action === 'rule_findings').length, 1);
  assert.deepEqual(run.steps.review.ruled!.map((r) => [r.id, r.by, r.rounds]),
    [['K1', '사람', [1, 2, 3, 4]], ['K2', '사람', [1, 2, 4]], ['K3', '사람', [1, 3]], ['K4', '지휘자', [4]]]);
});

const TWINS: Round = {
  findings: [found('대표'), found('겹침')],
  rulings: [{ id: 'F1', action: 'ask' }, { id: 'F2', action: 'keep', dupOf: 'F1' }],
};

test('a duplicate a person keeps beside a fix is not saved and shows again', async (t) => {
  const { fx, id } = await startRounds(t, [TWINS, { findings: [found('겹침')], rulings: [{ id: 'F1', action: 'ask' }] }]);
  await rule(fx, id, { F1: 'fix', F2: 'keep' });
  await fx.waitFor(() => questions(fx).length === 2);
  const run = await fx.until(id, reached('review'));
  assert.equal(fx.pause(id).kind, 'conductor_ask');
  assert.deepEqual(run.steps.review.ruled!.map((r) => [r.finding.title, r.action]), [['대표', 'fix']]);
  assert.doesNotMatch(questions(fx)[1], /# 이미 두기로 한 지적/);
});

test('a duplicate fixed alone drops the K entry', async (t) => {
  const { fx, id } = await startRounds(t, [
    { findings: [found('둘 것'), found('고칠 것')], rulings: [{ id: 'F1', action: 'keep' }, { id: 'F2', action: 'fix' }] },
    {
      findings: [found('둘 것'), found('겹침'), found('새 것')],
      rulings: [{ id: 'F1', action: 'ask', sameAs: 'K1' }, { id: 'F2', action: 'keep', dupOf: 'F1' }, { id: 'F3', action: 'ask' }],
    },
  ]);
  await rule(fx, id, { F1: 'keep', F2: 'fix', F3: 'keep' });
  const run = await fx.until(id, reached('accept'));
  // The pass after the fix keeps what was let be and forgets the fix.
  assert.deepEqual(rowsOf(run.steps.review.ruled), [['K2', '새 것', 'keep', '사람', [2]]]);
});

test('a repeat turned into a fix leaves the kept list and lowers the count', async (t) => {
  const { fx, id } = await startRounds(t, [
    {
      findings: [found('둘 것'), found('또 둘 것'), found('고칠 것')],
      rulings: [{ id: 'F1', action: 'keep' }, { id: 'F2', action: 'keep' }, { id: 'F3', action: 'fix' }],
    },
    {
      findings: [found('둘 것'), found('또 둘 것'), found('새 것')],
      rulings: [{ id: 'F1', action: 'keep', sameAs: 'K1' }, { id: 'F2', action: 'keep', sameAs: 'K2' }, { id: 'F3', action: 'ask' }],
    },
  ]);
  await rule(fx, id, { F1: 'fix', F2: 'keep', F3: 'keep' });
  const run = await fx.until(id, reached('accept'));
  assert.deepEqual(rowsOf(run.steps.review.ruled), [['K2', '또 둘 것', 'keep', '지휘자', [1, 2]], ['K3', '새 것', 'keep', '사람', [2]]]);
  assert.match(reworkBriefs(fx).at(-1)!, /- F1 \[minor\] 둘 것 — codex-m high: 둘 것 내용$/);
  const decision = run.decisions.find((d) => d.action === 'rule_findings')!;
  assert.equal(decision.repeats, 1);
  assert.equal(Object.hasOwn(decision, 'via'), false);
  assert.deepEqual(personEntries(run).map((e) => [e.decision, e.repeats]), [['고침 1 · 둠 2', 1]]);
});

const THREE: Round = {
  findings: [found('둘 것'), found('물을 것'), found('고칠 것', 'important')],
  rulings: [{ id: 'F1', action: 'keep' }, { id: 'F2', action: 'ask' }, { id: 'F3', action: 'fix', reason: '저장 순서를 바꾼다' }],
};

test('a kept or asked finding that a person fixes carries no reason of the conductor', async (t) => {
  const { fx, id } = await startRounds(t, [THREE]);
  await rule(fx, id, { F1: 'fix', F2: 'fix', F3: 'fix' });
  const run = await fx.until(id, reached('accept'));
  const [section] = reworkBriefs(fx);
  assert.equal(section.split(GUIDE_MARK).length, 2, section);
  assert.ok(section.includes(`고칠 것 내용${GUIDE_MARK}저장 순서를 바꾼다`), section);
  assert.doesNotMatch(section, /F[12] 이유/);
  assert.deepEqual(run.steps.review.ruled, []);
  const decision = run.decisions.find((d) => d.action === 'rule_findings')!;
  assert.equal(Object.hasOwn(decision, 'repeats'), false);
});

test('the way to fix is the same from the dashboard and from Telegram', async (t) => {
  const round: Round = {
    findings: [found('함께 고칠 것'), found('고칠 것', 'important')],
    rulings: [{ id: 'F1', action: 'fix', reason: '검사를 안내로 대신한다' }, { id: 'F2', action: 'fix', reason: '저장 순서를 바꾼다' }],
  };
  const results: Array<{ section: string; comment?: string; via?: string }> = [];
  for (const via of [undefined, 'telegram'] as const) {
    const def = repeatDef('repeats', { autoProceed: false });
    const fx = setup(t, { defs: [def] });
    playRounds(fx, [round]);
    const { id } = await fx.start({ defId: def.id });
    await fx.approve(id);
    await rule(fx, id, { F1: 'keep', F2: 'fix' }, via);
    const run = await fx.until(id, reached('accept'));
    const decision = run.decisions.find((d) => d.action === 'rule_findings')!;
    results.push({ section: reworkBriefs(fx)[0], comment: decision.comment, via: decision.via });
  }
  const [dashboard, telegram] = results;
  assert.ok(dashboard.section.includes(`${GUIDE_MARK}저장 순서를 바꾼다 지휘자가 함께 고치라고 한 F1(함께 고칠 것)는 사용자가 두기로 했다.`), dashboard.section);
  assert.equal(telegram.section, dashboard.section);
  assert.equal(telegram.comment, dashboard.comment);
  assert.deepEqual([dashboard.via, telegram.via], [undefined, 'telegram']);
});

test('a ruling of a person ends the carrying of rejection comments', async (t) => {
  const { fx, id } = await startRounds(t, [
    { findings: [found('둘 것')], rulings: [{ id: 'F1', action: 'keep' }] },
    { findings: [found('새 것')], rulings: [{ id: 'F1', action: 'ask' }] },
  ]);
  await fx.until(id, reached('accept'));
  await fx.engine.decide(id, { nodeId: 'accept', visit: fx.pause(id).visit, action: 'reject', comment: '둔 것을 고쳐라', reworkTo: 'implement' });
  const stopped = await fx.until(id, reached('review'));
  assert.deepEqual(stopped.steps.review.rejects, ['둔 것을 고쳐라']);
  await rule(fx, id, { F1: 'keep' });
  const run = await fx.until(id, reached('accept'));
  assert.equal(run.steps.review.rejects, undefined);
  assert.deepEqual(rowsOf(run.steps.review.ruled), [['K1', '둘 것', 'keep', '지휘자', [1]], ['K2', '새 것', 'keep', '사람', [2]]]);
});

test('a stop saved before the update can be ruled on', async (t) => {
  const { fx, id } = await startRounds(t, [THREE]);
  await fx.pauseOf(id, 'conductor_ask');
  fx.store.update(id, (r) => {
    const step = r.steps.review;
    delete step.ruled;
    delete step.keptSeq;
    assert.ok(step.pause?.kind === 'conductor_ask');
    step.pause.rulings = step.pause.rulings.map(({ id: finding, action, reason }) => ({ id: finding, action, reason }));
  });
  await rule(fx, id, { F1: 'keep', F2: 'keep', F3: 'keep' });
  const run = await fx.until(id, reached('accept'));
  assert.deepEqual(rowsOf(run.steps.review.ruled), [
    ['K1', '둘 것', 'keep', '사람', [1]], ['K2', '물을 것', 'keep', '사람', [1]], ['K3', '고칠 것', 'keep', '사람', [1]],
  ]);
  assert.deepEqual(run.steps.review.ruled!.map((r) => r.reason), ['F1 이유', undefined, undefined]);
});

const MODES = ['sequential', 'parallel'] as const;
type Mode = (typeof MODES)[number];

function tasksDef(mode: Mode, maxRework: number): FlowDefinition {
  const def = linearDef('tasks', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'implement', kind: 'implement', ai: 'codex', implement: { mode, taskReview: { reviewers: [[{ ai: 'codex' }]], maxRework } } },
    { id: 'accept', kind: 'approve', approve: { reworkTo: 'implement' } },
  ], [['approve', 'plan'], ['accept', 'implement']]);
  return { ...def, conductor: { roles: [{ ai: 'claude' }] } };
}

const PLAN = ['# 계획', '### T1: 작업 1', 'T1 본문', '완료 조건: T1 끝', '의존: 없음', '파일: f1.txt'].join('\n');

async function startTask(t: TestContext, mode: Mode, rounds: Round | Round[], maxRework: number, next: 'ask' | 'proceed' = 'ask') {
  const fx = setup(t, { defs: [tasksDef(mode, maxRework)] });
  playRounds(fx, Array.isArray(rounds) ? rounds : [rounds], (_req, role) => {
    if (role === 'plan') return { text: PLAN };
    if (role === 'conductor') return { text: JSON.stringify({ decision: next, reason: '범위 밖' }) };
    return undefined;
  });
  const { id } = await fx.start({ defId: 'tasks' });
  await fx.approve(id);
  return { fx, id };
}

// Parallel tasks stop by themselves, a task done in order stops the step.
const taskStop = (run: FlowRun, mode: Mode) => (mode === 'parallel' ? run.steps.implement.tasks?.T1?.pause : run.steps.implement.pause);

async function decideOnTask(fx: Fixture, id: string, mode: Mode, decision: { action: 'proceed' | 'rule_findings'; rulings?: Picks; via?: 'telegram' }) {
  const run = await fx.until(id, (r) => taskStop(r, mode) !== undefined);
  await fx.engine.decide(id, { nodeId: 'implement', visit: taskStop(run, mode)!.visit, ...(mode === 'parallel' && { taskId: 'T1' }), ...decision });
}

test('what a person rules on a task is saved and its way to fix goes to the worker', async (t) => {
  for (const mode of MODES) {
    for (const [picks, saved] of [
      [{ F1: 'keep', F2: 'keep', F3: 'fix' }, [['K1', '둘 것', 'keep', '사람', [1]], ['K2', '물을 것', 'keep', '사람', [1]]]],
      [{ F1: 'keep', F2: 'keep', F3: 'keep' }, [['K1', '둘 것', 'keep', '사람', [1]], ['K2', '물을 것', 'keep', '사람', [1]], ['K3', '고칠 것', 'keep', '사람', [1]]]],
    ] as const) {
      const what = `${mode} ${picks.F3}`;
      const { fx, id } = await startTask(t, mode, THREE, 2);
      await decideOnTask(fx, id, mode, { action: 'rule_findings', rulings: picks });
      const run = await fx.until(id, reached('accept'));
      const rows = rowsOf(run.steps.implement.taskRuled!.T1);
      assert.deepEqual(rows, saved, what);
      assert.equal(run.steps.implement.ruled, undefined, what);
      if (picks.F3 === 'fix') assert.ok(fixBriefs(fx)[0].includes(`${GUIDE_MARK}저장 순서를 바꾼다`), fixBriefs(fx)[0]);
      else assert.equal(fixBriefs(fx).length, 0, what);
    }
  }
});

test('a parallel task decision on Telegram records repeats in the decision and conductor log', async (t) => {
  const { fx, id } = await startTask(t, 'parallel', [
    {
      findings: [found('긴 버튼 이름'), found('빈 목록 안내 없음')],
      rulings: [{ id: 'F1', action: 'keep' }, { id: 'F2', action: 'fix' }],
    },
    {
      findings: [found('버튼 이름이 길다'), found('날짜 형식이 다름')],
      rulings: [{ id: 'F1', action: 'keep', sameAs: 'K1' }, { id: 'F2', action: 'ask' }],
    },
  ], 2);
  await decideOnTask(fx, id, 'parallel', { action: 'rule_findings', rulings: { F1: 'keep', F2: 'keep' }, via: 'telegram' });
  const run = await fx.until(id, reached('accept'));
  const decision = run.decisions.find(({ action }) => action === 'rule_findings')!;
  assert.deepEqual([decision.taskId, decision.repeats, decision.via], ['T1', 1, 'telegram']);
  assert.deepEqual(personEntries(run).map(({ taskId, repeats }) => [taskId, repeats]), [['T1', 1]]);
});

const LEFT: Round = {
  findings: [found('고칠 것', 'important'), found('겹친 것'), found('둘 것')],
  rulings: [{ id: 'F1', action: 'fix', reason: '저장 순서를 바꾼다' }, { id: 'F2', action: 'keep', dupOf: 'F1' }, { id: 'F3', action: 'keep' }],
};

function assertLeft(list: RuledFinding[] | undefined, by: '지휘자' | '사람', what: string) {
  assert.deepEqual(rowsOf(list), [['K1', '둘 것', 'keep', '지휘자', [1]], ['K2', '고칠 것', 'keep', by, [1]]], what);
  assert.equal(list![1].reason, by === '지휘자' ? '범위 밖' : undefined, what);
  assert.deepEqual(Object.keys(list![1].finding).sort(), ['detail', 'severity', 'title'], what);
}

test('going on with what is left keeps it under new numbers', async (t) => {
  for (const next of ['ask', 'proceed'] as const) {
    const by = next === 'proceed' ? '지휘자' : '사람';
    const { fx, id } = await startRounds(t, [LEFT], { maxRework: 0, next });
    if (next === 'ask') {
      await fx.pauseOf(id, 'review_exhausted');
      await fx.engine.decide(id, { nodeId: 'review', visit: fx.pause(id).visit, action: 'proceed' });
    }
    const run = await fx.until(id, reached('accept'));
    assertLeft(run.steps.review.ruled, by, `review ${next}`);

    for (const mode of MODES) {
      const task = await startTask(t, mode, LEFT, 0, next);
      if (next === 'ask') await decideOnTask(task.fx, task.id, mode, { action: 'proceed' });
      const done = await task.fx.until(task.id, reached('accept'));
      assertLeft(done.steps.implement.taskRuled?.T1, by, `${mode} ${next}`);
    }
  }
});
