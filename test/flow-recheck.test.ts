// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { isUnjudged } from '../src/flow/kept.js';
import { LATE_REASON, RECHECK_RULES, isRecheck } from '../src/flow/recheck.js';
import { RECHECK_SCHEMA, REVIEW_SCHEMA, parseReview } from '../src/flow/steps.js';
import type { FindingWhy, FlowDefinition, FlowRun, RuledFinding, Ruling } from '../src/flow/types.js';
import { FakeAgent, emptyStep, linearDef, roleOf, setup, type Fixture } from './helpers/flow-engine-fixture.js';
import { REVIEWED, approvalOf, docOf, playMergeReviews, setupJob, solve } from './helpers/flow-job-fixture.js';
import { found, rulingsText } from './helpers/repeat-findings.js';

const TWO_REVIEWS = linearDef('two-reviews', [
  { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
  { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'plan' } },
  { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  { id: 'implement', kind: 'implement', ai: 'codex' },
  { id: 'final', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
  { id: 'accept', kind: 'approve', approve: { reworkTo: 'implement' } },
], [['review', 'plan'], ['approve', 'plan'], ['final', 'implement'], ['accept', 'implement']]);

function sentBack(...pairs: Array<[from: string, to: string]>): FlowRun {
  const decisions = pairs.map(([nodeId, reworkTo], at) => ({ nodeId, visit: at, action: 'reject', reworkTo, active: false, at }));
  const steps = Object.fromEntries(TWO_REVIEWS.nodes.map(({ id }) => [id, emptyStep(id)]));
  return { definition: TWO_REVIEWS, steps, decisions } as unknown as FlowRun;
}

test('a review that sent its own work back looks again', () => {
  const run = sentBack(['review', 'plan']);
  assert.deepEqual([isRecheck(run, 'review'), isRecheck(run, 'final')], [true, false]);
  assert.equal(isRecheck(sentBack(['final', 'implement']), 'final'), true);
});

test('a plan the person rejected is reviewed as new', () => {
  assert.equal(isRecheck(sentBack(['review', 'plan'], ['approve', 'plan']), 'review'), false);
  assert.equal(isRecheck(sentBack(['review', 'plan'], ['approve', 'plan'], ['review', 'plan']), 'review'), true);
});

test('changes the person rejected are looked at again, those of a new plan are not', () => {
  assert.equal(isRecheck(sentBack(['accept', 'implement']), 'final'), true);
  assert.equal(isRecheck(sentBack(['final', 'implement'], ['accept', 'plan']), 'final'), false);
  // That rejection does not reach back to the plan.
  assert.equal(isRecheck(sentBack(['review', 'plan'], ['accept', 'implement']), 'review'), true);
});

test('a task is looked at again after its first fix', () => {
  const run = sentBack();
  for (const [count, again] of [[0, false], [1, true]] as const) {
    run.steps.implement.taskRework = { T1: { count, extra: 0 } };
    assert.deepEqual([isRecheck(run, 'implement', 'T1'), isRecheck(run, 'implement', 'T2')], [again, false]);
  }
});

test('the merge of an AI task is looked at again once something was to be fixed', () => {
  const run = { ...sentBack(), definition: REVIEWED, steps: { test: emptyStep('test') } } as FlowRun;
  assert.equal(isRecheck(run, 'test'), false);
  run.steps.test.ruled = [{ finding: found('둔 것') as never, action: 'keep', by: '사람' }];
  assert.equal(isRecheck(run, 'test'), false);
  run.steps.test.ruled.push({ finding: found('고칠 것') as never, action: 'fix', by: '검토자' });
  assert.equal(isRecheck(run, 'test'), true);
});

test('an old run without decisions is a first review', () => {
  const run = sentBack();
  assert.deepEqual(['review', 'final'].map((id) => isRecheck(run, id)), [false, false]);
});

test('why is read where it is known and left out where it is not', () => {
  const one = (why: unknown) => parseReview({ verdict: 'reject', findings: [{ severity: 'minor', title: 'a', detail: 'b', file: null, why }] })!.findings[0];
  for (const why of ['unfixed', 'caused', 'danger', 'ask', 'other']) assert.equal(one(why).why, why);
  for (const why of [undefined, null, 'later', 3]) assert.equal('why' in one(why), false);
});

test('only the answer to a second review needs the kind', () => {
  const items = ({ properties }: typeof REVIEW_SCHEMA) => properties.findings.items;
  assert.equal('why' in items(REVIEW_SCHEMA).properties, false);
  const again = items(RECHECK_SCHEMA);
  assert.deepEqual([...again.required].sort(), Object.keys(again.properties).sort());
  assert.ok(again.required.includes('why'));
});

type Said = ReturnType<typeof kind>;
const kind = (title: string, why?: FindingWhy, severity: 'minor' | 'important' = 'minor') => ({ ...found(title, severity), ...(why && { why }) });
type Answer = { verdict?: 'pass' | 'reject'; findings: Said[]; rulings?: Array<Partial<Ruling> & { id: string; action: Ruling['action'] }> };

const FIRST: Answer = { findings: [kind('처음 것', undefined, 'important')], rulings: [{ id: 'F1', action: 'fix' }] };
const routine = (conducted: boolean, over: { autoProceed?: false } = {}): FlowDefinition => ({
  ...linearDef('again', [
    { id: 'implement', kind: 'implement', ai: 'codex' },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement', maxRework: 5 } },
  ], [['review', 'implement']]),
  ...(conducted && { conductor: { roles: [{ ai: 'claude' }], ...over } }),
});

const callsOf = (fx: Fixture, role: string) => fx.agent.calls.filter((call) => roleOf(call) === role);
const questionsOf = (fx: Fixture) => callsOf(fx, 'conductor').map(({ brief }) => brief).filter((brief) => brief.includes('리뷰 지적 판정'));
const ruledOf = (run: FlowRun) => run.steps.review.ruled!.map(({ finding, action, reason, by }) => [finding.title, action, reason, by]);
const settled = (r: FlowRun) => r.status === 'done' || r.steps.review.pause !== undefined;

/** A review whose rounds answer as told, and pass with nothing after the last of them */
async function play(t: TestContext, answers: Answer[], def: FlowDefinition) {
  const fx = setup(t, { defs: [def] });
  let reviews = 0;
  fx.agent.script = (req, role) => {
    if (role === 'review') {
      const answer = answers[reviews++];
      return answer && { structured: { verdict: answer.verdict ?? 'reject', findings: answer.findings } };
    }
    if (role !== 'conductor' || !req.brief.includes('리뷰 지적 판정')) return undefined;
    const { rulings } = answers[reviews - 1];
    return rulings ? rulingsText(...rulings) : { text: '판정 아님' };
  };
  const { id } = await fx.start({ defId: def.id });
  return { fx, id, run: await fx.until(id, settled) };
}

test('only other findings pass, also when the reviewer rejects', async (t) => {
  for (const verdict of ['reject', 'pass'] as const) {
    const { run } = await play(t, [FIRST, { verdict, findings: [kind('작은 것', 'other'), kind('큰 것', 'other', 'important')] }], routine(false));
    assert.deepEqual([run.steps.review.status, run.steps.review.reworkCount], ['done', 1]);
    assert.deepEqual(ruledOf(run), [['작은 것', 'keep', LATE_REASON, '검토자'], ['큰 것', 'keep', LATE_REASON, '검토자']]);
    assert.equal(run.steps.review.ruled![0].finding.why, 'other');
  }
});

test('a finding of a kind that may be sent back is, also when the reviewer passes', async (t) => {
  for (const why of ['unfixed', 'caused', 'danger', 'ask'] as const) {
    const { run } = await play(t, [FIRST, { verdict: 'pass', findings: [kind('위험한 것', why), kind('나중 것', 'other'), kind('종류 없는 것')] }], routine(false));
    assert.equal(run.steps.review.reworkCount, 2, why);
    const sent = run.decisions.filter(({ action }) => action === 'review_reject').at(-1)!.comment!;
    assert.match(sent, /위험한 것/);
    assert.doesNotMatch(sent, /나중 것|종류 없는 것/);
  }
  const { run: unnamed } = await play(t, [FIRST, { verdict: 'pass', findings: [kind('종류 없는 것')] }], routine(false));
  assert.deepEqual([unnamed.steps.review.reworkCount, unnamed.steps.review.ruled], [1, []]);
  const { run: first } = await play(t, [{ verdict: 'pass', findings: [kind('위험한 것', 'danger')] }], routine(false));
  assert.equal(first.steps.review.reworkCount, 0);
});

test('a whole task is sent back for a danger its second review passes', async (t) => {
  const def = linearDef('task', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'implement', kind: 'implement', ai: 'codex', implement: { mode: 'sequential', reviewEach: { ai: 'codex' } } },
  ]);
  const fx = setup(t, { defs: [def] });
  const answers = [{ verdict: 'reject', findings: FIRST.findings }, { verdict: 'pass', findings: [kind('위험한 것', 'danger')] }];
  fx.agent.script = (_req, role) => {
    const answer = role === 'review' ? answers.shift() : undefined;
    return answer && { structured: answer };
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(run.steps.implement.taskRework.T1.count, 2);
});

test('the document of a second review has the verdict its kinds give, and what each reviewer said', async (t) => {
  const def = routine(false);
  def.nodes[1].review = { ...def.nodes[1].review, more: [[{ ai: 'claude' }]] };
  for (const [findings, verdict] of [[[kind('나중 것', 'other')], 'pass'], [[], 'pass'], [[kind('종류 없는 것')], 'reject']] as const) {
    const fx = setup(t, { defs: [def] });
    let reviews = 0;
    fx.agent.script = (_req, role) => {
      if (role !== 'review') return undefined;
      const round = Math.floor(reviews++ / 2);
      return round > 1 ? undefined : { structured: { verdict: 'reject', findings: round === 0 ? [kind('처음 것', 'other')] : [...findings] } };
    };
    const { id } = await fx.start({ defId: def.id });
    const run = await fx.until(id, settled);
    const [first, second] = run.artifacts.filter(({ nodeId }) => nodeId === 'review');
    assert.deepEqual([first.review!.verdict, second.review!.verdict], ['reject', verdict]);
    const text = fx.engine.readArtifact(id, second.id)!;
    assert.match(text, verdict === 'pass' ? /\n판정: 통과\n/ : /\n판정: 반려\n/);
    assert.equal(text.match(/^- .+: 반려$/gm)?.length, 2, text);
  }
});

test('a restart while a late finding is ruled on keeps the one document', async (t) => {
  const def: FlowDefinition = {
    ...linearDef('doc', [
      { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
      { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'plan' } },
      { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
      { id: 'implement', kind: 'implement', ai: 'codex' },
    ], [['review', 'plan'], ['approve', 'plan']]),
    conductor: { roles: [{ ai: 'gemini' }] },
  };
  const fx = setup(t, { defs: [def] });
  let reviews = 0;
  fx.agent.script = (req, role) => {
    if (role === 'review') return { structured: { verdict: 'reject', findings: ++reviews === 1 ? FIRST.findings : [kind('큰 것', 'other', 'important')] } };
    if (role !== 'conductor') return undefined;
    return reviews === 1 ? rulingsText({ id: 'F1', action: 'fix' }) : FakeAgent.untilAborted(req);
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.waitFor(() => questionsOf(fx).length === 2);
  await fx.engine.stop();
  const again = fx.restart();
  again.agent.script = (_req, role) => (role === 'conductor' ? rulingsText({ id: 'F1', action: 'keep' }) : undefined);
  await again.engine.recover();
  await again.engine.resolve(id, 'review', 'retry');
  const run = await again.pauseOf(id, 'approve');
  assert.deepEqual(again.agent.roles(), ['conductor']);
  assert.deepEqual(run.artifacts.filter(({ nodeId }) => nodeId === 'review').map(({ version, review }) => [version, review!.verdict]), [[1, 'reject'], [2, 'pass']]);
});

test('the first review can send back whatever it finds', async (t) => {
  const { run } = await play(t, [{ findings: [kind('처음부터 있던 것', 'other')] }], routine(false));
  assert.equal(run.steps.review.reworkCount, 1);
});

test('a rejection without findings passes the second time', async (t) => {
  for (const conducted of [false, true]) {
    const { run } = await play(t, [FIRST, { findings: [] }], routine(conducted));
    assert.deepEqual([run.steps.review.status, run.steps.review.reworkCount], ['done', 1]);
  }
});

test('a look at only the fix that rejects without findings still sends the task back', async (t) => {
  for (const conducted of [false, true]) {
    const def: FlowDefinition = {
      ...linearDef('fix-only', [
        { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
        { id: 'implement', kind: 'implement', ai: 'codex', implement: { mode: 'sequential', taskReview: { reviewers: [[{ ai: 'codex' }]], recheck: [{ ai: 'codex' }] } } as never },
      ]),
      ...(conducted && { conductor: { roles: [{ ai: 'claude' }] } }),
    };
    const fx = setup(t, { defs: [def] });
    const answers = [FIRST.findings, []];
    fx.agent.script = (req, role) => {
      const findings = role === 'review' ? answers.shift() : undefined;
      if (findings) return { structured: { verdict: 'reject', findings } };
      return req.brief.includes('리뷰 지적 판정') ? rulingsText({ id: 'F1', action: 'fix' }) : undefined;
    };
    const { id } = await fx.start({ defId: def.id });
    const run = await fx.until(id, (r) => r.status === 'done');
    assert.equal(run.steps.implement.taskRework.T1.count, 2);
  }
});

test('one danger sends it back with the others let be', async (t) => {
  const { fx, run } = await play(t, [FIRST, { findings: [kind('위험한 것', 'danger'), kind('나중 것', 'other', 'important')] }], routine(false));
  assert.equal(run.steps.review.reworkCount, 2);
  const sent = run.decisions.filter(({ action }) => action === 'review_reject').at(-1)!.comment!;
  assert.match(sent, /위험한 것/);
  assert.doesNotMatch(sent, /나중 것/);
  const last = callsOf(fx, 'review').at(-1)!.brief;
  assert.match(last, /## 고치기로 한 지적\n[^\n]*\n- \[minor\] 위험한 것/);
  assert.match(last, /## 그대로 두기로 한 지적\n[^\n]*\n- \[important\] 나중 것/);
});

test('a finding without a kind can still be sent back', async (t) => {
  const { run } = await play(t, [FIRST, { findings: [kind('종류 없는 것')] }], routine(false));
  assert.equal(run.steps.review.reworkCount, 2);
});

test('minor others are not asked of the conductor', async (t) => {
  for (const over of [{}, { autoProceed: false }] as const) {
    const fixed = { ...routine(true, over) };
    const fx = setup(t, { defs: [fixed] });
    let reviews = 0;
    fx.agent.script = (req, role) => (role === 'review'
      ? { structured: [{ verdict: 'reject', findings: FIRST.findings }, { verdict: 'pass', findings: [kind('작은 것', 'other')] }][reviews++] }
      : req.brief.includes('리뷰 지적 판정') ? rulingsText({ id: 'F1', action: 'fix' }) : undefined);
    const { id } = await fx.start({ defId: fixed.id });
    if ('autoProceed' in over) {
      await fx.pauseOf(id, 'conductor_ask');
      await fx.engine.decide(id, { nodeId: 'review', visit: fx.pause(id).visit, action: 'rule_findings', rulings: { F1: 'fix' } });
    }
    const run = await fx.until(id, (r) => r.status === 'done');
    assert.equal(questionsOf(fx).length, 1);
    assert.deepEqual(ruledOf(run), [['작은 것', 'keep', LATE_REASON, '지휘자']]);
  }
});

test('the conductor can name an important other a danger, and nothing else makes it a fix', async (t) => {
  const late = kind('큰 것', 'other', 'important');
  for (const why of ['danger', 'ask'] as const) {
    const { fx, run } = await play(t, [FIRST, { findings: [late], rulings: [{ id: 'F1', action: 'fix', why }] }], routine(true));
    assert.equal(run.steps.review.reworkCount, 2, why);
    assert.match(questionsOf(fx)[1], /# 첫 검토 뒤에 새로 찾은 지적\nF1/);
    assert.doesNotMatch(questionsOf(fx)[0], /# 첫 검토 뒤에 새로 찾은 지적/);
  }
  for (const action of ['fix', 'ask'] as const) {
    const { run } = await play(t, [FIRST, { findings: [late], rulings: [{ id: 'F1', action }] }], routine(true));
    assert.deepEqual([run.steps.review.status, run.steps.review.reworkCount], ['done', 1], action);
    assert.deepEqual(ruledOf(run), [['큰 것', 'keep', LATE_REASON, '지휘자']]);
    assert.equal(run.conductor!.log.at(-1)!.decision, '고침 0 · 둠 1 · 사람에게 0');
  }
});

test('a stop shows the late ones too, in the order they were found', async (t) => {
  const { fx, id, run } = await play(t, [FIRST, {
    findings: [kind('작은 것', 'other'), kind('고장 난 것', 'caused')], rulings: [{ id: 'F2', action: 'ask', reason: '어느 쪽인가요?' }],
  }], routine(true));
  const pause = run.steps.review.pause!;
  assert.ok(pause.kind === 'conductor_ask');
  assert.deepEqual(pause.findings.map((f) => [f.id, f.why]), [['F1', 'other'], ['F2', 'caused']]);
  assert.deepEqual(pause.rulings.map((r) => [r.id, r.action, r.reason]), [['F1', 'keep', LATE_REASON], ['F2', 'ask', '어느 쪽인가요?']]);
  assert.doesNotMatch(questionsOf(fx)[1], /작은 것/);
  await fx.engine.decide(id, { nodeId: 'review', visit: pause.visit, action: 'rule_findings', rulings: { F1: 'fix', F2: 'keep' } });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(done.steps.review.reworkCount, 2);
});

test('a conductor that fails leaves an important late one to the person', async (t) => {
  const { run } = await play(t, [FIRST, { findings: [kind('큰 것', 'other', 'important')] }], routine(true));
  const pause = run.steps.review.pause!;
  assert.ok(pause.kind === 'conductor_ask');
  assert.deepEqual(pause.rulings.map(({ action }) => action), ['ask']);
});

test('a stop over a failed conductor reads as unjudged though a minor late one is let be', async (t) => {
  const { fx, id, run } = await play(t, [FIRST, { findings: [kind('작은 것', 'other'), kind('고장 난 것', 'caused')] }], routine(true));
  const pause = run.steps.review.pause!;
  assert.ok(pause.kind === 'conductor_ask');
  assert.deepEqual(pause.rulings.map(({ action }) => action), ['keep', 'ask']);
  assert.equal(isUnjudged(pause.rulings), true);
  await fx.engine.decide(id, { nodeId: 'review', visit: pause.visit, action: 'rule_findings', rulings: { F1: 'keep', F2: 'keep' } });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(ruledOf(done).map(([title, action]) => [title, action]), [['작은 것', 'keep'], ['고장 난 것', 'keep']]);
});

test('a late one with a new fact about one let be before leaves who let it be and why', async (t) => {
  const kept: RuledFinding = { id: 'K1', finding: { severity: 'minor', title: '둔 것', detail: '둔 것 내용' }, action: 'keep', reason: '범위 밖', by: '사람', rounds: [1] };
  for (const action of ['fix', 'ask'] as const) {
    const def = routine(true);
    const fx = setup(t, { defs: [def] });
    let reviews = 0;
    fx.agent.script = (req, role) => {
      if (role === 'review' && ++reviews <= 2) {
        if (reviews === 2) fx.store.update(fx.store.list()[0].id, (r) => { Object.assign(r.steps.review, { ruled: [structuredClone(kept)], keptSeq: 1 }); });
        return { structured: { verdict: 'reject', findings: reviews === 1 ? FIRST.findings : [kind('다르게 적은 것', 'other', 'important')] } };
      }
      if (!req.brief.includes('리뷰 지적 판정')) return undefined;
      return rulingsText(reviews === 1 ? { id: 'F1', action: 'fix' } : { id: 'F1', action, sameAs: 'K1', changed: '새 사실' });
    };
    const { id } = await fx.start({ defId: def.id });
    const run = await fx.until(id, settled);
    assert.equal(run.status, 'done', action);
    assert.deepEqual(run.steps.review.ruled, [{ ...kept, rounds: [1, 2] }], action);
  }
});

test('a late one that stands for one that may be sent back is fixed', async (t) => {
  const { run } = await play(t, [FIRST, {
    findings: [kind('큰 것', 'other', 'important'), kind('아직 그대로', 'unfixed')],
    rulings: [{ id: 'F1', action: 'fix' }, { id: 'F2', action: 'keep', dupOf: 'F1' }],
  }], routine(true));
  assert.equal(run.steps.review.reworkCount, 2);
});

test('a late one that says what was let be before leaves the earlier reason', async (t) => {
  for (const conducted of [false, true]) {
    const fx = setup(t, { defs: [routine(conducted)] });
    let reviews = 0;
    fx.agent.script = (req, role) => {
      if (role === 'review') {
        reviews += 1;
        if (reviews > 2) return undefined;
        if (reviews === 2) {
          fx.store.update(fx.store.list()[0].id, (r) => {
            r.steps.review.ruled = [{ id: 'K1', finding: { severity: 'minor', title: '둔 것', detail: '둔 것 내용' }, action: 'keep', reason: '범위 밖', by: '사람', rounds: [1] }];
            r.steps.review.keptSeq = 1;
          });
        }
        return { structured: { verdict: 'reject', findings: reviews === 1 ? FIRST.findings : [kind('둔 것', 'other')] } };
      }
      return req.brief.includes('리뷰 지적 판정') ? rulingsText({ id: 'F1', action: 'fix' }) : undefined;
    };
    const { id } = await fx.start({ defId: 'again' });
    const run = await fx.until(id, (r) => r.status === 'done');
    assert.deepEqual(run.steps.review.ruled!.map(({ id, reason, by, rounds }) => [id, reason, by, rounds]), [['K1', '범위 밖', '사람', [1, 2]]]);
  }
});

const reviewBriefs = (fx: Fixture) => callsOf(fx, 'review').map(({ brief, outputSchema }) => [brief.includes(RECHECK_RULES), outputSchema === RECHECK_SCHEMA]);

test('a second review of the document and of the changes is told what it may send back', async (t) => {
  const fx = setup(t, { defs: [TWO_REVIEWS] });
  let reviews = 0;
  fx.agent.script = (_req, role) => (role === 'review' && [0, 2].includes(reviews++) ? { structured: { verdict: 'reject', findings: FIRST.findings } } : undefined);
  const { id } = await fx.start({ defId: TWO_REVIEWS.id });
  await fx.approve(id);
  await fx.until(id, (r) => r.steps.accept.pause !== undefined);
  assert.deepEqual(reviewBriefs(fx), [[false, false], [true, true], [false, false], [true, true]]);
  const [first, again] = callsOf(fx, 'review').map(({ brief }) => brief);
  assert.doesNotMatch(first, /"why"/);
  assert.match(again, /"file":"경로 또는 null","why":"unfixed"\|"caused"\|"danger"\|"ask"\|"other"\}/);
});

test('a second look at a whole task is told too, a look at only the fix is not', async (t) => {
  for (const [implement, told] of [[{ reviewEach: { ai: 'codex' } }, true], [{ taskReview: { reviewers: [[{ ai: 'codex' }]], recheck: [{ ai: 'codex' }] } }, false]] as const) {
    const def = linearDef('task', [
      { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
      { id: 'implement', kind: 'implement', ai: 'codex', implement: { mode: 'sequential', ...implement } as never },
    ]);
    const fx = setup(t, { defs: [def] });
    let reviews = 0;
    fx.agent.script = (_req, role) => (role === 'review' && reviews++ === 0 ? { structured: { verdict: 'reject', findings: FIRST.findings } } : undefined);
    const { id } = await fx.start({ defId: def.id });
    await fx.until(id, (r) => r.status === 'done');
    // The last one is the first look at the second task.
    assert.deepEqual(reviewBriefs(fx), [[false, false], [told, told], [false, false]]);
  }
});

test('the second review of a merge lets late findings be', async (t) => {
  for (const [findings, review] of [[[kind('나중 것', 'other', 'important')], { verdict: 'left', findings: 1 }], [[], { verdict: 'pass', findings: 0 }]] as const) {
    const fx = setupJob(t, { repoIds: ['be'], defs: [REVIEWED] });
    fx.teammate('be', 'be.txt', 'theirs\n');
    const { reviews } = playMergeReviews(fx);
    const other = fx.agent.script;
    fx.agent.script = (req, role, index) => {
      const answer = other(req, role, index);
      if (role !== 'review' || fx.run().current !== 'test') return answer;
      return { structured: { verdict: 'reject', findings: reviews.length === 1 ? FIRST.findings : [...findings] } };
    };
    const run = await fx.runTo('test', { job: (_req, nth) => { if (nth === 0) solve(fx, 'be'); else fx.commit('be', 'be.txt', 'fixed\n'); } });
    approvalOf(run);
    assert.deepEqual(reviews.map(({ brief, outputSchema }) => [brief.includes(RECHECK_RULES), outputSchema === RECHECK_SCHEMA]), [[false, false], [true, true]]);
    assert.deepEqual(docOf(run, 'test').job!.review, review);
  }
});

test('a danger in a merge is fixed although its second review passes', async (t) => {
  const fx = setupJob(t, { repoIds: ['be'], defs: [REVIEWED] });
  fx.teammate('be', 'be.txt', 'theirs\n');
  const { reviews } = playMergeReviews(fx);
  const other = fx.agent.script;
  fx.agent.script = (req, role, index) => {
    const answer = other(req, role, index);
    if (role !== 'review' || fx.run().current !== 'test' || reviews.length > 2) return answer;
    return { structured: reviews.length === 1 ? { verdict: 'reject', findings: FIRST.findings } : { verdict: 'pass', findings: [kind('위험한 것', 'danger')] } };
  };
  const run = await fx.runTo('test', { job: (_req, nth) => { if (nth === 0) solve(fx, 'be'); else fx.commit('be', 'be.txt', `fixed ${nth}\n`); } });
  approvalOf(run);
  assert.equal(fx.jobCalls().length, 3);
  assert.match(fx.jobCalls()[2].brief, /위험한 것/);
});

test('the second review over several repositories is told too', async (t) => {
  const def = { ...REVIEWED, nodes: REVIEWED.nodes.map((node) => (node.id === 'review' ? { ...node, review: { reworkTo: 'implement' } } : node)),
    edges: [...REVIEWED.edges, { from: 'review', to: 'implement', kind: 'reject' as const }] };
  const fx = setupJob(t, { defs: [def] });
  const other = fx.agent.script;
  let reviews = 0;
  fx.agent.script = (req, role, index) => (role === 'review' && reviews++ === 0
    ? { structured: { verdict: 'reject', findings: FIRST.findings } } : other(req, role, index));
  await fx.runTo('test');
  assert.deepEqual(reviewBriefs(fx), [[false, false], [true, true]]);
  assert.match(callsOf(fx, 'review')[1].brief, /저장소끼리 맞지 않는 곳/);
});
