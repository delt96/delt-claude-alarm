import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ArtifactRecord, ConductorEntry, FlowRun } from '../src/flow/types.js';
import { callOf, endedRun, questionOf, sddRun } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import { countsOf, reviewHistory, timeline } from '../src/dashboard/js/run-timeline.js';

const log = (at: number, over: Partial<ConductorEntry>): ConductorEntry =>
  ({ at, nodeId: 'implement', kind: 'failure', decision: 'retry', reason: '', by: 'opus high', applied: 'auto', ...over });
const decision = (at: number, over: Partial<FlowRun['decisions'][number]>): FlowRun['decisions'][number] =>
  ({ nodeId: 'plan-review', visit: 1, action: 'review_reject', active: true, at, ...over });
const doc = (at: number, id: string, over: Partial<ArtifactRecord> = {}): ArtifactRecord => {
  const [, nodeId, version] = /^(.+)-v(\d+)$/.exec(id)!;
  return { id, nodeId, version: Number(version), kind: 'doc', file: `${id}.md`, active: true, createdAt: at, ...over };
};
const lines = (run: FlowRun, ...types: string[]): any[] => timeline(run).filter(({ type }: any) => types.includes(type));

test('the conversation tells what was done and leaves the many small rulings out', () => {
  const run = sddRun();
  run.conductor = { log: [
    log(10, { nodeId: 'plan-review', kind: 'findings', decision: '고침 6 · 둠 1 · 사람에게 0', applied: 'auto' }),
    log(20, { nodeId: 'implement', taskId: 'T1', kind: 'brief', decision: '메모 더함', applied: 'auto' }),
    log(30, { nodeId: 'implement', taskId: 'T1', kind: 'findings', decision: '고침 0 · 둠 3 · 사람에게 0', applied: 'auto' }),
    log(40, { nodeId: 'implement', taskId: 'T1', kind: 'failure', decision: 'retry', applied: 'auto' }),
    log(50, { nodeId: 'implement', taskId: 'T2', kind: 'failure', decision: 'retry', applied: 'person' }),
  ] };
  assert.deepEqual(lines(run, 'conductor').map((e) => [e.at, e.taskId, e.counts]), [[10, undefined, { fix: 6, keep: 1, ask: 0 }], [40, 'T1', null]]);
  assert.deepEqual(countsOf('고침 2 · 둠 3'), { fix: 2, keep: 3, ask: 0 }, 'what a person ruled has no third number');
});

test('a step that ran again has a line for each time', () => {
  const run = sddRun({ createdAt: 1 });
  run.definition.nodes.splice(2, 0, { id: 'plan-review', kind: 'review', label: 'Plan review', x: 0, y: 0, ai: 'codex', review: { reworkTo: 'plan' } });
  const by = ['gpt-6.2-sol xhigh', 'opus high'];
  run.artifacts = [
    doc(5, 'chat-v1'),
    doc(10, 'plan-v1', { kind: 'plan', active: false }),
    doc(20, 'plan-review-v1', { active: false, review: { verdict: 'reject', findings: 7, by } }),
    doc(30, 'plan-v2', { kind: 'plan' }),
    doc(40, 'plan-review-v2', { review: { verdict: 'pass', findings: 0, by } }),
    doc(50, 'prior-v1', { kind: 'prior' }),
    doc(60, 'report-v1', { kind: 'report' }),
  ];
  run.decisions = [decision(4, { nodeId: 'chat', action: 'confirm' }), decision(21, { reworkTo: 'plan', active: false })];
  run.steps.plan.attempts = [callOf('a1', { checkpoint: { commits: [], artifactIds: ['plan-v1'] } }), callOf('a2', { model: 'sonnet', checkpoint: { commits: [], artifactIds: ['plan-v2'] } })];
  const told = lines(run, 'step');
  assert.deepEqual(told.map((e) => [e.artifactId, e.review?.verdict, e.review?.round, e.back]), [
    ['chat-v1', undefined, undefined, undefined], ['plan-v1', undefined, undefined, undefined], ['plan-review-v1', 'reject', 1, 'plan'],
    ['plan-v2', undefined, undefined, undefined], ['plan-review-v2', 'pass', 2, undefined],
  ]);
  assert.deepEqual(told.map((e) => e.roles.map(({ model }: any) => model)), [[], ['opus'], ['gpt-6.2-sol', 'opus'], ['sonnet'], ['gpt-6.2-sol', 'opus']]);
  assert.deepEqual(told.map((e) => e.confirmed), [true, undefined, undefined, undefined, undefined]);
  assert.deepEqual(lines(run, 'report', 'person').map((e) => [e.type, e.artifactId]), [['report', 'report-v1']]);
});

test('a person sending it back is told apart from the hub doing so', () => {
  const run = sddRun();
  run.decisions = [
    decision(10, { reworkTo: 'plan' }),
    decision(20, { nodeId: 'approve', action: 'reject', reworkTo: 'plan', comment: 'split T2' }),
    decision(30, { action: 'extra_rework', reworkTo: 'plan', by: 'conductor' }),
    decision(40, { action: 'rule_findings', rulings: { F1: 'fix', F2: 'keep', F3: 'keep' } }),
  ];
  assert.deepEqual(lines(run, 'person').map((e) => [e.at, e.action, e.reworkTo, e.comment, e.counts]),
    [[20, 'reject', 'plan', 'split T2', undefined], [40, 'rule_findings', undefined, undefined, { fix: 1, keep: 2 }]]);
});

test('a retry of a person has a line, the same by the conductor another', () => {
  const run = sddRun();
  run.decisions = [
    decision(10, { nodeId: 'implement', taskId: 'T1', action: 'retry' }),
    decision(20, { nodeId: 'implement', taskId: 'T2', action: 'retry', by: 'conductor' }),
    decision(30, { nodeId: 'implement', action: 'auto_resume', by: 'auto' }),
    decision(40, { nodeId: 'final-review', action: 'skip', by: 'auto', detail: '실패해 자동으로 건너뜀(x)' }),
  ];
  run.conductor = { log: [log(10, { taskId: 'T1', applied: 'person' }), log(21, { taskId: 'T2' })] };
  assert.deepEqual(lines(run, 'person', 'conductor', 'auto').map((e) => [e.type, e.at, e.taskId, e.detail]), [
    ['person', 10, 'T1', undefined], ['conductor', 21, 'T2', undefined], ['auto', 30, undefined, undefined], ['auto', 40, undefined, '실패해 자동으로 건너뜀(x)'],
  ]);
});

test('a model that stepped in is told once', () => {
  const run = sddRun();
  const from = { ai: 'claude', model: 'haiku', effort: 'medium' } as const;
  const swapped = (id: string, over: object = {}) => callOf(id, { fellBack: [{ ...from, reason: 'x' }], startedAt: Number(id), ...over });
  run.steps.implement.attempts = [swapped('10'), swapped('20'), swapped('30', { model: 'sonnet' }), swapped('40', { role: 'conductor' }), swapped('50', { role: 'helper' })];
  run.steps['final-review'].attempts = [swapped('60')];
  assert.deepEqual(lines(run, 'swap').map((e) => [e.at, e.nodeId, e.from, e.to.model]),
    [[10, 'implement', [from], 'opus'], [30, 'implement', [from], 'sonnet'], [60, 'final-review', [from], 'opus']]);
});

test('the table of tasks stands where the implementation began last', () => {
  const run = sddRun({ createdAt: 1 });
  run.decisions = [decision(10, { nodeId: 'approve', action: 'approve' }), decision(30, { nodeId: 'final-review', reworkTo: 'implement' })];
  assert.equal(lines(run, 'tasks').length, 0, 'not begun');
  run.artifacts.push(doc(25, 'implement-v1', { active: false }));
  Object.assign(run.steps.implement, { startedAt: 40, tasksDone: ['T1', 'T2'] });
  const order = () => lines(run, 'person', 'step', 'tasks').filter(({ artifactId }) => artifactId !== 'plan-v1').map((e) => [e.type, e.at, e.tasks]);
  assert.deepEqual(order(), [['person', 10, undefined], ['step', 25, undefined], ['tasks', 40, undefined]], 'the older document does not get the count of now');
  run.artifacts.push(doc(50, 'implement-v2'));
  assert.deepEqual(order().at(-1), ['step', 50, 2]);
});

/** SDD with a review between the plan and its approval, and one of the design before that */
function reviewedRun(...artifacts: ArtifactRecord[]): FlowRun {
  const run = sddRun({ createdAt: 1 });
  const review = (id: string) => ({ id, kind: 'review' as const, label: id, x: 0, y: 0, ai: 'codex' as const });
  run.definition.nodes.push(review('plan-review'), review('design-review'));
  run.definition.edges = run.definition.edges.filter(({ from, kind }) => kind !== 'next' || !['chat', 'plan'].includes(from));
  for (const [from, to] of [['chat', 'design-review'], ['design-review', 'plan'], ['plan', 'plan-review'], ['plan-review', 'approve']]) run.definition.edges.push({ from, to, kind: 'next' });
  run.artifacts = [doc(5, 'design-review-v1', { review: { verdict: 'reject', findings: 3, by: [] } }), ...artifacts];
  run.steps.approve.pause = { kind: 'approve', visit: 3, artifactId: artifacts.findLast(({ kind }) => kind === 'plan')!.id, artifactVersion: 1 };
  return run;
}
const plan = (at: number, version: number) => doc(at, `plan-v${version}`, { kind: 'plan' });
const reviewed = (at: number, version: number, verdict: 'pass' | 'reject' | 'skipped', findings: number) =>
  doc(at, `plan-review-v${version}`, { review: { verdict, findings, by: [] } });
const ruling = (at: number, text: string, applied: ConductorEntry['applied']) => log(at, { nodeId: 'plan-review', kind: 'findings', decision: text, applied });
const round = (version: number, verdict: string, findings: number, over: object = {}) =>
  ({ type: 'round', nodeId: 'plan-review', artifactId: `plan-review-v${version}`, round: version, verdict, findings, roles: [], ...over });

test('the history of an approval has each round of the reviews before it and who ruled on them', () => {
  const run = reviewedRun(plan(10, 1), reviewed(20, 1, 'reject', 7), plan(30, 2), reviewed(40, 2, 'reject', 4), plan(50, 3), reviewed(60, 3, 'reject', 2), plan(70, 4), reviewed(80, 4, 'pass', 0));
  run.artifacts.at(-1)!.review!.by = ['gpt-6.2-sol xhigh'];
  const passed = round(4, 'pass', 0, { roles: [{ ai: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' }] });
  assert.deepEqual(reviewHistory(run, 'approve'), [round(1, 'reject', 7), round(2, 'reject', 4), round(3, 'reject', 2), passed], 'without a conductor');
  run.conductor = { log: [
    ruling(21, '고침 6 · 둠 1 · 사람에게 0', 'auto'),
    ruling(41, '고침 1 · 둠 1 · 사람에게 2', 'opinion'), ruling(45, '고침 1 · 둠 3', 'person'),
    ruling(61, '고침 2 · 둠 0 · 사람에게 0', 'failed'), log(62, { nodeId: 'plan-review', taskId: 'T1', kind: 'findings', decision: '고침 9 · 둠 9' }),
  ] };
  run.decisions = [
    decision(22, { reworkTo: 'plan' }), decision(46, { action: 'rule_findings', reworkTo: 'plan', rulings: { F1: 'fix' } }),
    decision(63, { action: 'extra_rework', reworkTo: 'plan', by: 'conductor' }),
  ];
  assert.deepEqual(reviewHistory(run, 'approve'), [
    round(1, 'reject', 7, { ruled: { by: 'conductor', fix: 6, keep: 1 } }),
    round(2, 'reject', 4, { ruled: { by: 'person', fix: 1, keep: 3 } }),
    round(3, 'reject', 2, { after: [{ action: 'extra_rework', by: 'conductor' }] }),
    passed,
  ]);
});

test('sending the plan back keeps the rounds before, sending the design back drops them', () => {
  const run = reviewedRun(plan(10, 1), reviewed(20, 1, 'pass', 1), plan(40, 2), reviewed(50, 2, 'pass', 0));
  run.decisions = [decision(30, { nodeId: 'approve', action: 'reject', reworkTo: 'plan', comment: 'x' })];
  assert.deepEqual(reviewHistory(run, 'approve'), [round(1, 'pass', 1), { type: 'sentBack', at: 30, reworkTo: 'plan' }, round(2, 'pass', 0)]);
  run.decisions[0].reworkTo = 'chat';
  assert.deepEqual(reviewHistory(run, 'approve'), [round(2, 'pass', 0)]);
});

test('a skipped review says why, with the answers it already had', () => {
  const run = reviewedRun(plan(10, 1), reviewed(20, 1, 'reject', 7), plan(30, 2), reviewed(40, 2, 'skipped', 2));
  run.decisions = [decision(41, { action: 'skip', detail: 'partly' })];
  const skipped = { type: 'skipped', nodeId: 'plan-review', detail: 'partly' };
  assert.deepEqual(reviewHistory(run, 'approve'), [round(1, 'reject', 7), { ...skipped, artifactId: 'plan-review-v2' }]);
  run.artifacts.pop();
  assert.deepEqual(reviewHistory(run, 'approve'), [round(1, 'reject', 7), skipped]);
});

test('an answer names the model that gave it, and none when its call is not known', () => {
  const run = sddRun();
  run.definition.nodes.find(({ id }) => id === 'chat')!.roles = [{ ai: 'gemini' }, { ai: 'claude' }];
  run.steps.chat.attempts = [callOf('a1')];
  run.chat = ['a1', 'gone'].map((attemptId, i) => ({ nodeId: 'chat', role: 'ai', text: 'x', at: i, attemptId }));
  assert.deepEqual(lines(run, 'answer').map(({ role }) => role), [{ ai: 'claude', model: 'opus', effort: 'high' }, null]);
});

test('a question stands after the report, and one that is being answered has no reply yet', () => {
  const run = endedRun({ createdAt: 1 });
  const at = run.finishedAt!;
  run.artifacts.push(doc(at, 'report-v1', { kind: 'report' }));
  run.questions = [
    questionOf('q1', { at, endedAt: at + 1 }),
    questionOf('q2', { at: at + 2, endedAt: at + 3, status: 'failed', answer: undefined, error: 'x' }),
    questionOf('q3', { at: at + 4, status: 'running', answer: undefined, endedAt: undefined }),
  ];
  assert.deepEqual(timeline(run).slice(-6).map(({ key, at: when, live }: any) => [key, when - at, live]), [
    ['doc:report-v1', 0, undefined], ['ask:q1', 0, undefined], ['reply:q1', 1, true], ['ask:q2', 2, undefined], ['reply:q2', 3, false], ['ask:q3', 4, undefined],
  ]);
  const [first, second] = lines(run, 'reply');
  assert.deepEqual([first.id, first.role, first.status, first.text, first.read], ['q1', { ai: 'claude', model: 'opus', effort: 'high' }, 'done', 'Because of the plan', { code: 'worktree', changes: 'whole' }]);
  assert.deepEqual([second.status, second.text, second.error], ['failed', undefined, 'x']);
  assert.deepEqual(lines(run, 'asked')[0].text, 'Why this way?');
  run.questions[1] = questionOf('q2', { at: at + 2, endedAt: at + 3 });
  assert.deepEqual(lines(run, 'reply').map(({ live }) => live), [false, true], 'the last answer stays open while the next one is made');
});

test('the request, a message and a rejection carry the photos they were sent with', () => {
  const run = sddRun({ createdAt: 1 });
  const photo = (id: string) => ({ id, mimeType: 'image/png' as const, size: 3 });
  run.instructionPhotos = [photo('a')];
  run.chat = [
    { nodeId: 'chat', role: 'user', text: '', at: 10, attemptId: '', photos: [photo('b'), photo('c')] },
    { nodeId: 'chat', role: 'user', text: 'x', at: 11, attemptId: '' },
  ];
  run.decisions = [decision(20, { nodeId: 'approve', action: 'reject', reworkTo: 'plan', comment: 'split T2', artifactId: 'plan-v1', photos: [photo('d')] })];
  const told = lines(run, 'request', 'me', 'person');
  assert.deepEqual(told.map((e) => [e.type, e.photos?.map(({ id }: any) => id)]), [['request', ['a']], ['me', ['b', 'c']], ['me', undefined], ['person', ['d']]]);
  assert.equal('photos' in told[2], false);
});
