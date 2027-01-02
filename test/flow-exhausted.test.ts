// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { leftOf } from '../src/flow/kept.js';
import { decisionsAt } from '../src/flow/push-decisions.js';
import { LATE_REASON, leftAtApproval } from '../src/flow/recheck.js';
import type { FindingWhy, FlowDefinition, FlowRun, RuledFinding, Ruling } from '../src/flow/types.js';
import { linearDef, roleOf, setup, type Fixture, type SetupOptions } from './helpers/flow-engine-fixture.js';
import { implementNode, jobNode, setupJob } from './helpers/flow-job-fixture.js';
import { rulingsText } from './helpers/repeat-findings.js';

type Severity = 'critical' | 'important' | 'minor';
type Said = { title: string; why?: FindingWhy; severity?: Severity };
type Ruled = Partial<Ruling> & { id: string; action: Ruling['action'] };
type Answers = {
  found: (round: number) => Said[];
  verdict?: (round: number) => 'pass' | 'reject';
  // Anything but a list is an answer the hub cannot read.
  rule?: (round: number) => Ruled[] | null;
  next?: (nth: number) => string;
};

const planDef = (conductor?: FlowDefinition['conductor']): FlowDefinition => ({
  ...linearDef('plan-out', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'plan', maxRework: 2 } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'implement', kind: 'implement', ai: 'codex' },
  ], [['review', 'plan'], ['approve', 'plan']]),
  ...(conductor && { conductor }),
});
const pushDef = (conductor?: FlowDefinition['conductor'], maxRework = 2): FlowDefinition => ({
  ...linearDef('push-out', [
    implementNode(), { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement', maxRework } }, jobNode('test', false),
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } }, jobNode('push', true),
  ], [['review', 'implement'], ['approve', 'implement']]),
  ...(conductor && { conductor }),
});
const CONDUCTOR = { roles: [{ ai: 'gemini' as const }] };
const nextText = (decision: string) => JSON.stringify({ decision, reason: `${decision} 이유` });
const danger = (round: number): Said[] => [{ title: `문제 ${round}`, why: 'danger' }];
const fixAll = (): Ruled[] => [{ id: 'F1', action: 'fix' }];

function play(fx: Pick<Fixture, 'agent'>, { found, verdict = () => 'reject', rule = fixAll, next = () => nextText('to_approval') }: Answers) {
  const work = fx.agent.script;
  let rounds = 0;
  const asked: string[] = [];
  fx.agent.script = (req, role, index) => {
    if (role === 'review') {
      rounds += 1;
      const findings = found(rounds).map(({ severity = 'important', ...said }) => ({ severity, detail: `${said.title} 내용`, file: null, ...said }));
      return { structured: { verdict: verdict(rounds), findings } };
    }
    if (role !== 'conductor') return work(req, role, index);
    if (req.brief.includes('리뷰 지적 판정')) {
      const rulings = rule(rounds);
      return rulings ? rulingsText(...rulings) : { text: '판정 아님' };
    }
    if (!req.brief.includes('# 물음: 다음 수')) return undefined;
    asked.push(req.brief);
    return { text: next(asked.length) };
  };
  return { asked, rounds: () => rounds };
}

async function playPlan(t: TestContext, answers: Answers, conductor?: FlowDefinition['conductor'], limitsFor?: SetupOptions['limitsFor']) {
  const fx = setup(t, { defs: [planDef(conductor)], ...(limitsFor && { limitsFor }) });
  const told = play(fx, answers);
  const { id } = await fx.start({ defId: 'plan-out' });
  const run = await fx.until(id, (r) => r.current !== null && r.steps[r.current].pause !== undefined);
  return { fx, id, run, ...told };
}

/** The run waits at the approval, and nothing stopped it before. */
function onlyApproval(run: FlowRun): void {
  assert.equal(run.steps.approve.pause?.kind, 'approve', JSON.stringify(run.steps.review.pause));
  assert.equal(run.pauseSeq, 1);
}
const rows = (list: RuledFinding[] | undefined) => (list ?? []).map(({ finding, action, reason, by }) => [finding.title, action, reason, by]);
const logOf = (run: FlowRun) => (run.conductor?.log ?? []).filter(({ kind }) => kind === 'review_exhausted').map(({ nodeId, decision, applied }) => [nodeId, decision, applied]);

test('a plan review out of rounds goes to the approval without a stop', async (t) => {
  const { run, rounds } = await playPlan(t, { found: danger });
  onlyApproval(run);
  assert.deepEqual([rounds(), run.steps.review.reworkCount, run.steps.review.status], [3, 2, 'done']);
  assert.deepEqual(rows(leftOf(run.steps.review)), [['문제 3', 'keep', undefined, '검토자']]);
});

test('a minor late finding beside what is left is let be as before', async (t) => {
  const { run } = await playPlan(t, { found: (round) => [...danger(round), { title: '나중 것', why: 'other', severity: 'minor' }] });
  assert.deepEqual(rows(leftOf(run.steps.review)), [['문제 3', 'keep', undefined, '검토자']]);
  assert.equal(run.steps.review.ruled!.find(({ finding }) => finding.title === '나중 것')!.left, undefined);
});

test('the conductor may allow one more round, then it goes on', async (t) => {
  const { run, rounds, asked } = await playPlan(t, { found: danger, next: () => nextText('extra_rework') }, CONDUCTOR);
  onlyApproval(run);
  assert.deepEqual([rounds(), asked.length, run.steps.review.reworkCount, run.steps.review.reworkExtra], [4, 1, 3, 1]);
  assert.match(asked[0], /문제 3/);
  assert.deepEqual(logOf(run), [['review', 'extra_rework', 'auto']]);
  assert.deepEqual(rows(run.steps.review.ruled), [['문제 4', 'keep', 'F1 이유', '지휘자']]);
  assert.equal(leftOf(run.steps.review).length, 1);
});

test('proceed is not offered, and an answer that cannot be read goes on', async (t) => {
  for (const [answer, applied] of [[nextText('to_approval'), 'auto'], [nextText('proceed'), 'failed'], ['모르겠음', 'failed']] as const) {
    const { run, rounds, asked } = await playPlan(t, { found: danger, next: () => answer }, CONDUCTOR);
    onlyApproval(run);
    assert.match(asked[0], /- extra_rework: 한 번 더 고침\n- to_approval: 남은 지적을 승인 화면에 올리고 넘어감/);
    assert.doesNotMatch(asked[0], /- (proceed|ask):/);
    assert.deepEqual([rounds(), logOf(run)], [3, [['review', 'to_approval', applied]]], answer);
    assert.deepEqual(rows(leftOf(run.steps.review)), [['문제 3', 'keep', 'F1 이유', '지휘자']]);
  }
});

test('a conductor over its limit does not stop it', async (t) => {
  let over = false;
  const { run, asked } = await playPlan(t, { found: danger, rule: (round) => { over = round === 3; return fixAll(); } }, CONDUCTOR,
    (ai) => (ai === 'gemini' && over ? { fiveHour: { usedPercent: 99, resetsAt: null }, updatedAt: 0 } : null));
  onlyApproval(run);
  assert.deepEqual([asked.length, logOf(run), leftOf(run.steps.review).length], [0, [['review', 'to_approval', 'failed']], 1]);
});

test('rulings that cannot be read leave every new finding, and no one let it be', async (t) => {
  const { run, asked } = await playPlan(t, {
    found: (round) => [...danger(round), ...(round === 3 ? [{ title: '나중 것', why: 'other' as const, severity: 'minor' as const }] : [])], rule: (round) => (round === 3 ? null : fixAll()),
  }, CONDUCTOR);
  onlyApproval(run);
  assert.equal(asked.length, 0);
  assert.deepEqual(rows(leftOf(run.steps.review)), [['문제 3', 'keep', undefined, '검토자']]);
});

test('a conductor that only gives opinions leaves every new finding', async (t) => {
  const fx = setup(t, { defs: [planDef({ ...CONDUCTOR, autoProceed: false })] });
  const { asked } = play(fx, {
    found: (round) => (round < 3 ? danger(round) : [{ title: '둔 것', why: 'danger' }, { title: '고칠 것', why: 'danger' }, { title: '둘 것', why: 'ask' }, { title: '작은 것', why: 'other', severity: 'minor' }]),
    rule: (round) => (round < 3 ? fixAll() : [{ id: 'F1', action: 'keep', sameAs: 'K1' }, { id: 'F2', action: 'fix' }, { id: 'F3', action: 'keep' }]),
  });
  const { id } = await fx.start({ defId: 'plan-out' });
  for (const visit of [1, 2]) {
    await fx.until(id, (r) => r.steps.review.pause?.visit === visit);
    if (visit === 1) {
      fx.store.update(id, (r) => {
        r.steps.review.ruled = [{ id: 'K1', finding: { severity: 'important', title: '둔 것', detail: '둔 것 내용' }, action: 'keep', reason: '범위 밖', by: '사람', rounds: [1] }];
        r.steps.review.keptSeq = 1;
      });
    }
    await fx.engine.decide(id, { nodeId: 'review', visit, action: 'rule_findings', rulings: { F1: 'fix' } });
  }
  const run = await fx.pauseOf(id, 'approve');
  assert.deepEqual([run.pauseSeq, asked.length], [3, 0]);
  assert.deepEqual(rows(leftOf(run.steps.review)), [['고칠 것', 'keep', 'F2 이유', '지휘자'], ['둘 것', 'keep', 'F3 이유', '지휘자']]);
  const kept = run.steps.review.ruled!.find(({ id: no }) => no === 'K1')!;
  assert.deepEqual([kept.by, kept.reason, kept.left], ['사람', '범위 밖', undefined]);
});

test('a question at the last round goes to the approval with its reason', async (t) => {
  const { run, asked } = await playPlan(t, {
    found: (round) => (round < 3 ? danger(round) : [...danger(round), { title: '정할 것', why: 'ask' }, { title: '둘 것', why: 'ask' }]),
    rule: (round) => (round < 3 ? fixAll() : [...fixAll(), { id: 'F2', action: 'ask', reason: '어느 쪽인가요?' }, { id: 'F3', action: 'keep', reason: '범위 밖' }]),
  }, CONDUCTOR);
  onlyApproval(run);
  assert.equal(asked.length, 0);
  assert.deepEqual(rows(leftOf(run.steps.review)), [['문제 3', 'keep', 'F1 이유', '지휘자'], ['정할 것', 'keep', '어느 쪽인가요?', '지휘자']]);
  assert.deepEqual(rows(run.steps.review.ruled!.filter(({ left }) => !left)), [['둘 것', 'keep', '범위 밖', '지휘자']]);
});

test('a question with rounds left still stops', async (t) => {
  const { run } = await playPlan(t, { found: danger, rule: () => [{ id: 'F1', action: 'ask' }] }, CONDUCTOR);
  assert.equal(run.steps.review.pause?.kind, 'conductor_ask');
});

test('a danger the last round passes is left all the same', async (t) => {
  const answers: Answers = { found: danger, verdict: (round) => (round === 3 ? 'pass' : 'reject') };
  const { run } = await playPlan(t, answers);
  onlyApproval(run);
  assert.deepEqual(leftAtApproval(run, 'approve').map(({ finding }) => finding.title), ['문제 3']);

  const fx = setupJob(t, { repoIds: ['be'], defs: [pushDef()] });
  play(fx, answers);
  const pushing = await fx.runTo('test');
  onlyApproval(pushing);
  assert.deepEqual(decisionsAt(pushing, 'approve')!.items.map(({ title, ruled }) => [title, ruled?.left]), [['문제 3', true]]);
});

const LATE: Said = { title: '늦은 것', why: 'other', severity: 'critical' };

test('a critical late finding of a passed final review is left', async (t) => {
  for (const conductor of [undefined, CONDUCTOR]) {
    const fx = setupJob(t, { repoIds: ['be'], defs: [pushDef(conductor)] });
    play(fx, { found: (round) => (round === 1 ? danger(round) : [LATE, { title: '중요한 것', why: 'other' }]), verdict: (round) => (round === 1 ? 'reject' : 'pass'),
      rule: (round) => (round === 1 ? fixAll() : [{ id: 'F1', action: 'keep', reason: LATE_REASON }, { id: 'F2', action: 'keep' }]) });
    const run = await fx.runTo('test');
    onlyApproval(run);
    assert.deepEqual(rows(leftOf(run.steps.review)), [['늦은 것', 'keep', LATE_REASON, conductor ? '지휘자' : '검토자']]);
    assert.equal(run.steps.review.ruled!.length, 2);
  }
  const { run } = await playPlan(t, { found: (round) => (round === 1 ? danger(round) : [LATE]) });
  assert.deepEqual([run.steps.review.ruled!.length, leftOf(run.steps.review).length], [1, 0]);
});

test('a critical late finding the person had let be is not left again', async (t) => {
  const fx = setupJob(t, { repoIds: ['be'], defs: [pushDef()] });
  play(fx, { found: (round) => {
    if (round === 1) return danger(round);
    fx.store.update(fx.run().id, (r) => {
      r.steps.review.ruled = [{ id: 'K1', finding: { severity: 'critical', title: LATE.title, detail: `${LATE.title} 내용` }, action: 'keep', by: '사람', rounds: [1] }];
      r.steps.review.keptSeq = 1;
    });
    return [LATE];
  } });
  const run = await fx.runTo('test');
  assert.deepEqual([run.steps.review.ruled!.length, leftOf(run.steps.review).length], [1, 0]);
});

const TURNED = '종류가 바뀐 것';
/** Let be in the second round as found late, and called a danger in the same words from the third on */
const turned = (until: number) => (round: number): Said[] => {
  if (round > until) return [];
  if (round === 1) return danger(round);
  return round === 2 ? [...danger(round), { title: TURNED, why: 'other' }] : [{ title: TURNED, why: 'danger' }];
};

test('a danger let be before as a late finding is left at the last round and listed at the push', async (t) => {
  // The conductor cannot be read in the last round.
  for (const conductor of [undefined, CONDUCTOR]) {
    const fx = setupJob(t, { repoIds: ['be'], defs: [pushDef(conductor)] });
    play(fx, { found: turned(3), rule: (round) => (round === 1 ? fixAll() : round === 2 ? [...fixAll(), { id: 'F2', action: 'keep' }] : null) });
    const run = await fx.runTo('test');
    onlyApproval(run);
    assert.deepEqual(run.steps.review.ruled!.map(({ finding, left }) => [finding.title, finding.why, left]), [[TURNED, 'danger', true]]);
    assert.deepEqual(decisionsAt(run, 'approve')!.items.map(({ title, ruled }) => [title, ruled?.left]), [[TURNED, true]]);
  }
});

test('with rounds left it is sent back', async (t) => {
  const fx = setupJob(t, { repoIds: ['be'], defs: [pushDef(undefined, 3)] });
  const { rounds } = play(fx, { found: turned(3) });
  const run = await fx.runTo('test');
  onlyApproval(run);
  assert.deepEqual([rounds(), run.steps.review.reworkCount, run.steps.review.ruled], [4, 3, []]);
});

test('what the person let be stays so whatever it is called later', async (t) => {
  const fx = setupJob(t, { repoIds: ['be'], defs: [pushDef()] });
  play(fx, { found: (round) => {
    if (round === 3) fx.store.update(fx.run().id, (r) => { r.steps.review.ruled!.find(({ finding }) => finding.title === TURNED)!.by = '사람'; });
    return turned(3)(round);
  } });
  const run = await fx.runTo('test');
  onlyApproval(run);
  assert.equal(run.steps.review.ruled!.length, 1);
  assert.equal(leftOf(run.steps.review).length, 0);
});

test('a conductor that only gives opinions does not let such a danger be either', async (t) => {
  const fx = setup(t, { defs: [planDef({ ...CONDUCTOR, autoProceed: false })] });
  // What is shown at a stop is let be by the person, so the earlier one is put in the run.
  play(fx, { found: (round) => (round < 3 ? danger(round) : turned(3)(round)), rule: (round) => (round < 3 ? fixAll() : [{ id: 'F1', action: 'keep', sameAs: 'K1' }]) });
  const { id } = await fx.start({ defId: 'plan-out' });
  for (const visit of [1, 2]) {
    await fx.until(id, (r) => r.steps.review.pause?.visit === visit);
    if (visit === 2) {
      fx.store.update(id, (r) => {
        r.steps.review.ruled = [{ id: 'K1', finding: { severity: 'important', title: TURNED, detail: `${TURNED} 내용`, why: 'other' }, action: 'keep', reason: LATE_REASON, by: '지휘자', rounds: [1] }];
        r.steps.review.keptSeq = 1;
      });
    }
    await fx.engine.decide(id, { nodeId: 'review', visit, action: 'rule_findings', rulings: { F1: 'fix' } });
  }
  const run = await fx.pauseOf(id, 'approve');
  assert.deepEqual(leftAtApproval(run, 'approve').map(({ finding }) => [finding.title, finding.why]), [[TURNED, 'danger']]);
});

test('a final review out of rounds goes on to the merge, and a rejection has what was left checked', async (t) => {
  const fx = setupJob(t, { repoIds: ['be'], defs: [pushDef(undefined, 0)] });
  play(fx, { found: (round) => (round === 1 ? danger(round) : []) });
  let run = await fx.runTo('test');
  onlyApproval(run);
  assert.equal(leftOf(run.steps.review).length, 1);
  await fx.decide('approve', 'reject', { artifactVersion: (run.steps.approve.pause as { artifactVersion: number }).artifactVersion, comment: '고쳐라' });
  run = await fx.goOn('test');
  const last = fx.agent.calls.findLast((call) => roleOf(call) === 'review')!.brief;
  assert.match(last, /## 고치기로 한 지적\n[^\n]*\n- \[important\] 문제 1/);
  assert.doesNotMatch(last, /고치지 못하고 남은/);
  assert.deepEqual(run.steps.review.ruled, []);
});

test('elsewhere the review still stops', async (t) => {
  for (const conductor of [undefined, CONDUCTOR]) {
    const def: FlowDefinition = {
      ...linearDef('elsewhere', [
        { id: 'implement', kind: 'implement', ai: 'codex' },
        { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement', maxRework: 0 } },
        { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } },
      ], [['review', 'implement'], ['approve', 'implement']]),
      ...(conductor && { conductor }),
    };
    const fx = setup(t, { defs: [def] });
    const { asked } = play(fx, { found: danger, next: () => nextText('ask') });
    const { id } = await fx.start({ defId: def.id });
    const run = await fx.until(id, (r) => r.steps.review.pause !== undefined && (!conductor || r.steps.review.pause.opinion !== undefined));
    assert.equal(run.steps.review.pause!.kind, 'review_exhausted');
    if (conductor) assert.match(asked[0], /- proceed: /);
  }
});

test('after a rejection of the person the rounds and the extra are counted anew', async (t) => {
  const { fx, id, rounds, asked } = await playPlan(t, { found: danger, next: () => nextText('extra_rework') }, CONDUCTOR);
  assert.deepEqual([rounds(), asked.length], [4, 1]);
  await fx.engine.decide(id, { nodeId: 'approve', visit: fx.pause(id).visit, action: 'reject', comment: '다시' });
  const run = await fx.until(id, (r) => r.pauseSeq === 2);
  assert.equal(run.steps.approve.pause?.kind, 'approve');
  assert.deepEqual([rounds(), asked.length], [8, 2]);
  assert.deepEqual(rows(leftOf(run.steps.review)), [['문제 8', 'keep', 'F1 이유', '지휘자']]);
  assert.deepEqual([run.steps.review.reworkCount, run.steps.review.reworkExtra], [6, 4]);
});

test('a task of an implementation that starts over counts its fixes anew', async (t) => {
  const def: FlowDefinition = {
    ...linearDef('tasks', [
      { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
      { id: 'implement', kind: 'implement', ai: 'codex', implement: { mode: 'sequential', taskReview: { reviewers: [[{ ai: 'codex' }]], maxRework: 1 } } as never },
      { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    ], [['approve', 'plan']]),
    conductor: CONDUCTOR,
  };
  const fx = setup(t, { defs: [def] });
  // Each time the first task is fixed twice, and the second one passes.
  const isRejected = (round: number) => [1, 2, 5, 6].includes(round);
  const { asked } = play(fx, { found: (round) => (isRejected(round) ? danger(round) : []), verdict: (round) => (isRejected(round) ? 'reject' : 'pass'), next: () => nextText('extra_rework') });
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'approve');
  assert.deepEqual(fx.get(id).steps.implement.taskRework.T1, { count: 2, extra: 1 });
  await fx.engine.decide(id, { nodeId: 'approve', visit: fx.pause(id).visit, action: 'reject', comment: '다시' });
  const run = await fx.until(id, (r) => r.steps.approve.pause !== undefined && r.decisions.length > 1);
  assert.deepEqual(run.steps.implement.taskRework.T1, { count: 2, extra: 1 });
  assert.deepEqual(asked.map((brief) => brief.includes('- extra_rework:')), [true, true]);
});

// The shape of a routine people use: a conductor, and both reviews before the approval they feed.
const WHOLE: FlowDefinition = {
  ...linearDef('whole', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'plan', maxRework: 2 } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    implementNode(), { id: 'final', kind: 'review', ai: 'codex', review: { reworkTo: 'implement', maxRework: 2 } }, jobNode('test', false),
    { id: 'ship', kind: 'approve', approve: { reworkTo: 'implement' } }, jobNode('push', true),
  ], [['review', 'plan'], ['approve', 'plan'], ['final', 'implement'], ['ship', 'implement']]),
  conductor: CONDUCTOR,
};

test('both reviews out of rounds stop the person only at the two approvals, which show what is left', async (t) => {
  const fx = setupJob(t, { repoIds: ['be'], defs: [WHOLE] });
  const { asked, rounds } = play(fx, { found: danger });
  fx.acts.push = () => { fx.pushAll(); };
  let run = await fx.runTo('review');
  assert.equal(run.current, 'approve', JSON.stringify(run.steps[run.current!]));
  assert.equal(run.pauseSeq, 1);
  assert.deepEqual(leftAtApproval(run, 'approve').map(({ finding }) => finding.title), ['문제 3']);

  await fx.approve(run.id);
  run = await fx.goOn('test');
  assert.equal(run.current, 'ship', JSON.stringify(run.steps[run.current!]));
  assert.equal(run.pauseSeq, 2);
  assert.deepEqual(decisionsAt(run, 'ship')!.items.map(({ title, ruled }) => [title, ruled?.left]), [['문제 6', true]]);

  await fx.approve(run.id, 'ship');
  run = await fx.goOn('push');
  assert.deepEqual([run.status, run.pauseSeq], ['done', 2]);
  assert.deepEqual([rounds(), asked.length], [6, 2]);
  assert.deepEqual(logOf(run), [['review', 'to_approval', 'auto'], ['final', 'to_approval', 'auto']]);
});
