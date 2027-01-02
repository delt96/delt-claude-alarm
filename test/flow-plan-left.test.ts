// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRequest } from '../src/flow/agents.js';
import { leftOf } from '../src/flow/kept.js';
import { LATE_REASON, conductorWords, leftAtApproval, planLeftSection } from '../src/flow/recheck.js';
import { planTasksOf } from '../src/flow/steps.js';
import type { FlowDefinition, FlowRun, ImplementSetup, ReviewFinding, RuledFinding } from '../src/flow/types.js';
import { linearDef, roleOf, setup } from './helpers/flow-engine-fixture.js';
// @ts-expect-error plain browser module without types
import * as model from '../src/dashboard/js/flow-model.js';

const HEAD = '# 계획 검토에서 남은 것\n계획을 쓴 뒤 고치지 못한 지적이다. 이 작업에 해당하면 구현하면서 반영하고, 반영하지 않았으면 이유를 보고에 적는다.';
const LEFT_HEAD = '# 검토에서 남은 지적';
const finding = (title: string, over: Partial<ReviewFinding> = {}): ReviewFinding => ({ severity: 'important', title, detail: '내용', ...over });
const left = (title: string, over: Partial<ReviewFinding> = {}): RuledFinding => ({ finding: finding(title, over), action: 'keep', by: '검토자', left: true });
const late = (title: string): RuledFinding => ({ finding: finding(title, { why: 'other' }), action: 'keep', by: '지휘자', reason: '첫 검토 뒤에 찾은 것' });
const letBe = (title: string): RuledFinding => ({ finding: finding(title), action: 'keep', by: '지휘자', reason: '범위 밖' });

const planDef = (implement?: ImplementSetup): FlowDefinition => linearDef('plan-left', [
  { id: 'spec', kind: 'write', ai: 'claude' },
  { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
  { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'plan', maxRework: 0 } },
  { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  { id: 'implement', kind: 'implement', ai: 'codex', ...(implement && { implement }) },
], [['review', 'plan'], ['approve', 'plan']]);

const planText = (ids: string[]) => ['# 계획', ...ids.flatMap((id) => [`### ${id}: 작업 ${id}`, `${id} 본문`, `완료 조건: ${id} 끝`, '의존: 없음', `파일: ${id}.txt`])].join('\n');
const sectionOf = (brief: string, head: string) => {
  const at = brief.indexOf(head);
  return at < 0 ? '' : brief.slice(at).split('\n\n')[0];
};

/** Waits at the approval of a plan with tasks T1, T2 and T20, whose review could not get these fixed. */
async function planned(t: TestContext, found: string[], implement?: ImplementSetup, goal = '') {
  const fx = setup(t, { defs: [planDef(implement)] });
  const work = fx.agent.script;
  const findings = found.map((title) => ({ severity: 'important', title, detail: '첫 줄\n둘째 줄', file: null }));
  fx.agent.script = (req, role, index) => {
    if (role === 'plan') return { text: `${goal}${planText(['T1', 'T2', 'T20'])}` };
    return role === 'review' ? { structured: { verdict: 'reject', findings } } : work(req, role, index);
  };
  const { id } = await fx.start({ defId: 'plan-left' });
  const run = await fx.pauseOf(id, 'approve');
  const calls = (role: string): AgentRequest[] => fx.agent.calls.filter((call) => roleOf(call) === role);
  return { fx, id, run, calls };
}

/** A run with these rulings of the plan review */
async function ruledRun(t: TestContext, ruled: RuledFinding[]): Promise<FlowRun> {
  const run = structuredClone((await planned(t, [])).run);
  run.steps.review.ruled = ruled;
  return run;
}
const told = (run: FlowRun) => {
  const titles = run.steps.review.ruled!.map(({ finding: { title } }) => title);
  return Object.fromEntries(planTasksOf(run, 'implement').map((task) => {
    const text = planLeftSection(run, 'implement', task);
    return [task.id, titles.filter((title) => text.includes(title))];
  }));
};

test('a finding that names a task goes to that task only', async (t) => {
  const run = await ruledRun(t, [left('T2의 순서가 틀림')]);
  assert.deepEqual(told(run), { T1: [], T2: ['T2의 순서가 틀림'], T20: [] });
  assert.equal(planLeftSection(run, 'implement', planTasksOf(run, 'implement')[0]), '');
  for (const title of ['T1에서 오류가 남', 'T1에서 3번 실패함']) {
    run.steps.review.ruled = [left(title)];
    assert.deepEqual(told(run), { T1: [title], T2: [], T20: [] });
  }
  run.steps.review.ruled = [left('순서가 틀림', { detail: '(T20)과 T1을 바꾼다. 10-20줄' })];
  assert.deepEqual(told(run), { T1: ['순서가 틀림'], T2: [], T20: ['순서가 틀림'] });
});

test('a finding of no task or of a range goes to all', async (t) => {
  for (const title of ['오류 처리 없음', 'T1~T3', 'T1-T2 순서', 'T1 ~ 2', 'T1부터 T20까지', 'T1에서 T20까지', 'XT1과 T9']) {
    const run = await ruledRun(t, [left(title)]);
    assert.deepEqual(told(run), { T1: [title], T2: [title], T20: [title] }, title);
  }
});

test('without a task all of it is told, each finding on one line', async (t) => {
  const run = await ruledRun(t, [left('T2의 순서가 틀림', { detail: '첫 줄\n둘째 줄', file: 'a.ts' }), letBe('둔 것'), late('늦은 것')]);
  assert.equal(planLeftSection(run, 'implement'), `${HEAD}\n- [important] T2의 순서가 틀림 (a.ts): 첫 줄 둘째 줄\n- [important] 늦은 것: 내용`);
});

test('what the conductor said of a finding is told on its line, and the words of the hub are not', async (t) => {
  const said = (title: string, reason: string): RuledFinding => ({ ...left(title), by: '지휘자', reason });
  const run = await ruledRun(t, [
    said('물을 것', '어느 쪽인가요?\n하나만 고르세요'), said('빈 것', ' '), said('허브의 말', LATE_REASON), late('늦은 것'), { ...late('범위 밖의 늦은 것'), reason: '범위 밖' },
  ]);
  assert.equal(planLeftSection(run, 'implement'), [HEAD,
    '- [important] 물을 것: 내용 / 지휘자의 판단: 어느 쪽인가요? 하나만 고르세요', '- [important] 빈 것: 내용', '- [important] 허브의 말: 내용',
    '- [important] 늦은 것: 내용', '- [important] 범위 밖의 늦은 것: 내용 / 지휘자의 판단: 범위 밖',
  ].join('\n'));
  for (const entry of run.steps.review.ruled!) assert.equal(model.conductorWords(entry), conductorWords(entry));
});

test('late findings reach the work also when the plan review passed', async (t) => {
  const run = await ruledRun(t, [late('늦은 것'), letBe('둔 것')]);
  run.artifacts.find(({ nodeId }) => nodeId === 'review')!.review!.verdict = 'pass';
  assert.deepEqual(told(run), { T1: ['늦은 것'], T2: ['늦은 것'], T20: ['늦은 것'] });
  assert.deepEqual(leftAtApproval(run, 'approve'), []);
});

test('a review that was skipped or sent back leaves nothing', async (t) => {
  const run = await ruledRun(t, [left('남은 것'), late('늦은 것')]);
  const doc = run.artifacts.find(({ nodeId }) => nodeId === 'review')!;
  const none = () => {
    assert.equal(planLeftSection(run, 'implement'), '');
    assert.deepEqual(leftAtApproval(run, 'approve'), []);
    assert.deepEqual(model.leftAtApproval(run, 'approve'), []);
  };
  doc.review!.verdict = 'skipped';
  none();
  Object.assign(doc, { active: false, review: { ...doc.review!, verdict: 'reject' } });
  none();
});

test('the approval has what the reviews of its document left, in the dashboard as in the hub', async (t) => {
  const run = await ruledRun(t, [left('남은 것'), letBe('둔 것'), late('늦은 것')]);
  const titles = (list: RuledFinding[]) => list.map(({ finding: { title } }) => title);
  assert.deepEqual(titles(leftAtApproval(run, 'approve')), ['남은 것']);
  assert.deepEqual(model.leftAtApproval(run, 'approve'), leftAtApproval(run, 'approve'));

  // The review now looks at the document before the one that is approved.
  const order = ['spec', 'review', 'plan', 'approve', 'implement'];
  run.definition.edges = order.slice(1).map((to, i) => ({ from: order[i], to, kind: 'next' }));
  assert.deepEqual([leftAtApproval(run, 'approve'), model.leftAtApproval(run, 'approve')], [[], []]);
});

test('the approval of a push has none: they are among what is to decide', async (t) => {
  const run = await ruledRun(t, []);
  Object.assign(run.definition.nodes.at(-1)!, { kind: 'job', job: { push: true } });
  run.steps.review.ruled = [left('남은 것')];
  assert.deepEqual([leftAtApproval(run, 'approve'), model.leftAtApproval(run, 'approve')], [[], []]);
});

test('side by side and one after another are told the same', async (t) => {
  const briefs = async (implement?: ImplementSetup) => {
    const { fx, id, calls } = await planned(t, ['T2의 순서가 틀림', '오류 처리 없음'], implement);
    await fx.approve(id);
    await fx.until(id, (r) => r.finishedAt !== undefined);
    return Object.fromEntries(calls('implement').map(({ brief }) => [/^# 작업 (T\d+):/m.exec(brief)![1], sectionOf(brief, '# 계획 검토에서 남은 것')]));
  };
  const inOrder = await briefs();
  const all = `${HEAD}\n- [important] 오류 처리 없음: 첫 줄 둘째 줄`;
  assert.deepEqual(inOrder, {
    T1: all, T2: `${HEAD}\n- [important] T2의 순서가 틀림: 첫 줄 둘째 줄\n- [important] 오류 처리 없음: 첫 줄 둘째 줄`, T20: all,
  });
  assert.deepEqual(await briefs({ mode: 'parallel', maxParallel: 3 }), inOrder);
});

test('a loop is told all of it', async (t) => {
  const { fx, id, calls } = await planned(t, ['T2의 순서가 틀림'], { mode: 'loop', loop: { goal: { text: '모두 통과' }, judge: [{ ai: 'claude' }], maxRounds: 1 } });
  await fx.approve(id);
  await fx.waitFor(() => fx.agent.calls.some(({ brief }) => brief.includes('# 성공 목표')));
  const { brief } = [...calls('implement'), ...fx.agent.calls].find((call) => call.brief.includes('# 성공 목표'))!;
  assert.match(sectionOf(brief, '# 계획 검토에서 남은 것'), /T2의 순서가 틀림/);
});

test('a rejection takes what was left along', async (t) => {
  for (const reworkTo of ['plan', 'spec']) {
    const { fx, id, run, calls } = await planned(t, ['남은 것']);
    assert.equal(leftOf(run.steps.review).length, 1);
    await fx.engine.decide(id, { nodeId: 'approve', visit: run.steps.approve.pause!.visit, action: 'reject', comment: '사용자의 글', reworkTo });
    const next = await fx.until(id, (r) => r.steps.approve.pause !== undefined && r.steps.approve.pause.visit !== run.steps.approve.pause!.visit);
    const decision = next.decisions.find(({ action }) => action === 'reject')!;
    assert.deepEqual(decision.left, [{ severity: 'important', title: '남은 것', detail: '첫 줄\n둘째 줄' }]);
    const brief = fx.agent.calls.map((call) => call.brief).filter((text) => text.includes('# 반려 의견') && text.includes(LEFT_HEAD));
    assert.equal(brief.length, 1, reworkTo);
    assert.match(brief[0], /# 반려 의견\n사용자의 글\n\n# 검토에서 남은 지적\n/);
    assert.match(sectionOf(brief[0], LEFT_HEAD), /\n- \[important\] 남은 것: 첫 줄 둘째 줄$/);
    assert.equal(calls('plan').at(-1)!.brief.includes(LEFT_HEAD), reworkTo === 'plan');
  }
});

test('a loop sent back has each finding left as one thing to do', async (t) => {
  const fx = setup(t, { defs: [linearDef('loop-left', [
    { id: 'loop', kind: 'implement', ai: 'claude', implement: { mode: 'loop', loop: { goal: { text: '모두 통과' }, judge: [{ ai: 'codex' }], maxRounds: 3 } } },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'loop' } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'loop' } },
  ], [['review', 'loop'], ['approve', 'loop']])] });
  const work = fx.agent.script;
  fx.agent.script = (req, role, index) => (role === 'judge' ? { structured: { achieved: true, remaining: [] } } : work(req, role, index));
  const { id } = await fx.start({ defId: 'loop-left' });
  const { visit } = (await fx.pauseOf(id, 'approve')).steps.approve.pause!;
  fx.store.update(id, (r) => { r.steps.review.ruled = [left('남은 것', { detail: '첫 줄\n둘째 줄' })]; });
  await fx.engine.decide(id, { nodeId: 'approve', visit, action: 'reject', comment: '- 하나\n둘' });
  await fx.until(id, (r) => r.steps.approve.pause !== undefined && r.steps.approve.pause.visit !== visit);
  const brief = fx.agent.calls.map((call) => call.brief).find((text) => text.includes('# 남은 것\n'))!;
  assert.equal(sectionOf(brief, '# 남은 것\n'), '# 남은 것\n- 하나\n- 둘\n- [important] 남은 것: 첫 줄 둘째 줄');
});

test('a rejection with nothing left is told as before', async (t) => {
  const { fx, id, run, calls } = await planned(t, []);
  await fx.engine.decide(id, { nodeId: 'approve', visit: run.steps.approve.pause!.visit, action: 'reject', comment: '사용자의 글' });
  await fx.until(id, () => calls('plan').length === 2);
  assert.equal(fx.get(id).decisions.find(({ action }) => action === 'reject')!.left, undefined);
  assert.ok(!calls('plan')[1].brief.includes(LEFT_HEAD));
});
