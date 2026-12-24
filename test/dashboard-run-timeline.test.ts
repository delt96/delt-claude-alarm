import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ArtifactRecord, ConductorEntry, FlowRun } from '../src/flow/types.js';
import { callOf, sddRun } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import { countsOf, timeline } from '../src/dashboard/js/run-timeline.js';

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
