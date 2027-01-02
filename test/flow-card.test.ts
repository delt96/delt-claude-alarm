import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flowCard, titleOf } from '../src/flow/card.js';
import type { FlowRun, LimitWait, Pause, Ruling, RunQuestion, StepStatus, TaskPause, TaskState, TaskStatus } from '../src/flow/types.js';
import { JOB_DONE, emptyStep, linearDef } from './helpers/flow-engine-fixture.js';

const task = (status: TaskStatus, pause?: TaskPause, over: Partial<TaskState> = {}): TaskState =>
  ({ status, failures: 0, conflictRounds: 0, keptBranches: [], ...(pause && { pause }), ...over });
const limit = (over: Partial<LimitWait> = {}): LimitWait =>
  ({ kind: 'limit_wait', ai: 'codex', reason: 'r', threshold: 't', resetsAt: 900, blocked: [], autoResume: true, ...over });

function plannedRun(over: Partial<FlowRun> = {}): FlowRun {
  const definition = linearDef('flow', [
    { id: 'chat', kind: 'chat', phase: '설계' }, { id: 'plan', kind: 'write' }, { id: 'approve', kind: 'approve' },
    { id: 'implement', kind: 'implement', implement: { mode: 'parallel' } }, { id: 'review', kind: 'review' },
  ]);
  const status = (id: string): StepStatus => (['chat', 'plan', 'approve'].includes(id) ? 'done' : 'pending');
  return {
    id: 'run1', rev: 3, defId: 'flow', defName: 'Flow', definition, instruction: '작업', repoId: 'repo', repoKey: 'k', docDirId: 'docs',
    worktree: 'wt', status: 'running', current: 'implement', card: 'open',
    steps: Object.fromEntries(definition.nodes.map(({ id }) => [id, emptyStep(id, { status: status(id) })])),
    artifacts: [{
      id: 'plan1', nodeId: 'plan', version: 1, file: 'f', kind: 'plan', active: true, createdAt: 1,
      tasks: ['T1', 'T2', 'T3'].map((id) => ({ id, title: id, body: '', done: '' })),
    }],
    chat: [], decisions: [], pauseSeq: 9, createdAt: 1, updatedAt: 40, ...over,
  };
}

function stopped(pause: Pause, over: Partial<FlowRun['steps'][string]> = {}): FlowRun {
  const run = plannedRun({ status: 'awaiting' });
  Object.assign(run.steps.implement, { status: pause.kind === 'limit_wait' ? 'limit_wait' : 'awaiting', pause, ...over });
  return run;
}
const finishedRun = (over: Partial<FlowRun> = {}) => plannedRun({ status: 'done', current: null, finishedAt: 50, ...over });
const question = (over: Partial<RunQuestion> = {}): RunQuestion => ({
  id: 'q1', text: '왜?', at: 60, ai: 'claude', model: 'claude-m', effort: 'low', status: 'done',
  read: { code: 'repo', changes: 'none' }, handles: [], termination: 'confirmed', ...over,
});
const fillOf = (run: FlowRun, id: string) => flowCard(run).path.find((step) => step.id === id)!.fill;

test('the card says what waits for a person and since when', () => {
  const run = plannedRun();
  run.steps.implement.status = 'running';
  run.steps.implement.tasks = {
    T3: task('failed', { visit: 8, kind: 'failure', error: 'x', since: 60, judging: true }),
    T1: task('merged'), T2: task('awaiting', { visit: 7, kind: 'merge_conflict', files: ['a'], since: 50 }),
  };
  const card = flowCard(run);
  assert.deepEqual(card.waits, [{ key: '7', kind: 'merge_conflict', nodeId: 'implement', taskId: 'T2', since: 50 }]);
  assert.equal(card.judging, undefined);
  assert.deepEqual(card.path.map((s) => s.fill), ['done', 'done', 'done', 'wait', 'todo']);
  assert.deepEqual(card.path[0], { id: 'chat', label: 'chat', phase: '설계', kind: 'chat', fill: 'done' });
  assert.deepEqual(card.tasks, { done: 1, total: 3 });

  delete run.steps.implement.tasks.T3.pause!.judging;
  assert.deepEqual(flowCard(run).waits.map((w) => w.taskId), ['T2', 'T3'], 'in the order of the plan');
  run.steps.implement.tasks.T3.pause!.judging = true;
  run.steps.implement.tasks.T2.pause!.judging = true;
  assert.deepEqual([flowCard(run).waits, flowCard(run).judging, fillOf(run, 'implement')], [[], true, 'run']);

  const own = stopped({ visit: 9, kind: 'failure', error: 'x', permission: true }, { tasks: { T1: task('awaiting', { visit: 5, kind: 'merge_conflict', files: [], since: 30 }) } });
  assert.deepEqual(flowCard(own).waits.map(({ key, since, permission }) => ({ key, since, permission })),
    [{ key: '9', since: 40, permission: true }, { key: '5', since: 30, permission: undefined }], 'the step comes first');
});

test('a wait for a ruling says the round and how many are new', () => {
  const findings = ['F1', 'F2', 'F3', 'F4'].map((id) => ({ id, severity: 'minor' as const, title: id, detail: id }));
  const rulings: Ruling[] = [
    { id: 'F1', action: 'keep', reason: 'r', sameAs: 'K1' },
    { id: 'F2', action: 'keep', reason: '', dupOf: 'F1' },
    { id: 'F3', action: 'keep', reason: 'r', sameAs: 'K2', changed: '새로 확인함' },
    { id: 'F4', action: 'ask', reason: 'r' },
  ];
  const asked = (over: Ruling[]) => {
    const run = plannedRun({ status: 'awaiting', current: 'review' });
    run.artifacts.push({ id: 'r4', nodeId: 'review', version: 4, file: 'f', kind: 'review', active: true, createdAt: 2 });
    Object.assign(run.steps.review, { status: 'awaiting', pause: { visit: 7, kind: 'conductor_ask', findings, rulings: over, summary: 's' } });
    return flowCard(run).waits[0];
  };
  assert.deepEqual(asked(rulings).ruling, { visit: 7, round: 4, fresh: 2, repeats: 2 });
  assert.deepEqual(asked(findings.map(({ id }) => ({ id, action: 'ask', reason: '' }))).ruling,
    { visit: 7, round: 4, fresh: 4, repeats: 0, unjudged: true });
  assert.equal(asked(findings.map(({ id }, i) => (i === 0 ? { id, action: 'keep', reason: 'r', unasked: true } : { id, action: 'ask', reason: '' }))).ruling?.unjudged, true);
  assert.equal(flowCard(stopped({ visit: 9, kind: 'failure', error: 'x' })).waits[0].ruling, undefined);
});

test('a wait for an approval names the document it is about', () => {
  assert.deepEqual(flowCard(stopped({ visit: 9, since: 30, kind: 'approve', artifactId: 'plan1', artifactVersion: 2 })).waits,
    [{ key: '9', kind: 'approve', nodeId: 'implement', since: 30, approval: { visit: 9, artifactId: 'plan1', artifactVersion: 2 } }]);
  assert.equal('approval' in flowCard(stopped({ visit: 9, kind: 'failure', error: 'x' })).waits[0], false);
});

test('a stop of an AI task says why, and nothing the AI wrote', () => {
  const definition = linearDef('flow', [{ id: 'finish', kind: 'job', job: { push: true } }]);
  const waitOf = (pause: Pause) => {
    const run = plannedRun({ status: 'awaiting', current: 'finish', definition, steps: { finish: emptyStep('finish', { status: 'awaiting', pause }) } });
    return flowCard(run).waits[0];
  };
  const push = [{ repoId: 'be', status: 'not_pushed' as const, head: 'h', remote: null }];
  for (const why of ['stopped', 'not_pushed', 'pushed_early', 'rewritten'] as const) {
    assert.deepEqual(waitOf({ visit: 7, since: 30, kind: 'job', why, reason: '비밀', push }), { key: '7', kind: 'job', nodeId: 'finish', since: 30, why });
  }
  assert.equal('why' in waitOf({ visit: 8, kind: 'failure', error: 'x' }), false);
});

test('tasks are counted only while an implementation that has them is the current step', () => {
  const run = plannedRun();
  run.steps.implement.tasksDone = ['T1', 'T2'];
  const { implement } = run.definition.nodes[3];
  implement!.mode = 'sequential';
  assert.deepEqual(flowCard(run).tasks, { done: 2, total: 3 });
  implement!.mode = 'loop';
  assert.equal(flowCard(run).tasks, undefined);
  implement!.mode = 'sequential';
  run.current = 'review';
  assert.equal(flowCard(run).tasks, undefined);
});

test('without a plan, several repositories are one task that a parallel step counts as done by the step', () => {
  const repos = ['be', 'fe'].map((id) => ({ repoId: id, repoKey: id, repoPath: id, state: 'ready' as const }));
  const run = plannedRun({ repos, artifacts: [] });
  assert.deepEqual(flowCard(run).tasks, { done: 0, total: 1 });
  run.steps.implement.tasksDone = ['T1'];
  assert.deepEqual(flowCard(run).tasks, { done: 1, total: 1 });
  delete run.repos;
  assert.deepEqual(flowCard(run).tasks, { done: 0, total: 1 }, 'a single run counts its merges');
});

test('the title is the first line with something in it', () => {
  assert.equal(titleOf('\n\n## 버전 번호를 바꾼다\n본문'), '버전 번호를 바꾼다');
  assert.equal(titleOf(' ###\r\n 다음 줄 \r\n'), '다음 줄');
  assert.equal(titleOf('가'.repeat(300)).length, 200);
  assert.equal(titleOf(`${'가'.repeat(199)}😀`), '가'.repeat(199));
  assert.equal(flowCard(plannedRun({ instruction: '#\n' })).title, 'run1');
});

test('a limit wait keeps its key while it is checked again', () => {
  const first = flowCard(stopped({ visit: 5, since: 30, ...limit() })).waits;
  assert.deepEqual(first, [{ key: 'limit:implement::30', kind: 'limit_wait', nodeId: 'implement', since: 30, resetsAt: 900, auto: true }]);
  assert.equal(flowCard(stopped({ visit: 8, since: 30, ...limit() })).waits[0].key, first[0].key);
  assert.notEqual(flowCard(stopped({ visit: 8, since: 31, ...limit() })).waits[0].key, first[0].key);

  const run = plannedRun();
  run.steps.implement.status = 'running';
  run.steps.implement.tasks = { T1: task('limit_wait', { visit: 5, since: 30, ...limit() }) };
  assert.equal(flowCard(run).waits[0].key, 'limit:implement:T1:30');

  const old = flowCard(stopped({ visit: 5, ...limit({ autoResume: undefined }) })).waits[0];
  assert.deepEqual([old.key, old.since, old.auto], ['5', 40, false], 'saved before the start was recorded');
});

test('three checks in a row that failed are told', () => {
  const wait = (autoResume: boolean, checks: number) =>
    flowCard(stopped({ visit: 5, since: 30, ...limit({ autoResume }) }, { limitAuto: { checks } })).waits[0];
  assert.deepEqual([wait(false, 3).auto, wait(false, 3).autoOff], [false, true]);
  assert.equal(wait(false, 2).autoOff, undefined, 'a person turned it off');
  assert.equal(wait(true, 3).autoOff, undefined, 'a person turned it on again');
});

test('a wait copied onto the step by 1.20.0 is not told twice', () => {
  const pause = limit({ blocked: undefined });
  const run = stopped({ visit: 5, ...pause }, { tasks: { T1: task('limit_wait', { visit: 4, ...pause }) } });
  assert.deepEqual(flowCard(run).waits.map((w) => w.taskId), ['T1']);
  assert.equal(fillOf(run, 'implement'), 'wait');
});

test('which runs have a card', () => {
  const recovery: Pause = { visit: 1, kind: 'recovery', reason: 'x' };
  const restarted = { ...stopped(recovery, { status: 'aborted' }), status: 'aborted' as const, worktree: undefined };
  const shown = [
    plannedRun({ worktree: undefined }),
    plannedRun({ worktree: undefined, status: 'aborted', finishedAt: 5, card: 'closed' }),
    plannedRun({ status: 'done', finishedAt: 5, card: 'closed' }),
    plannedRun({ status: 'done', finishedAt: 5, card: undefined }),
    restarted,
    plannedRun({ worktree: undefined, status: 'cancelled', finishedAt: 5 }),
  ].map((run) => flowCard(run).shown);
  assert.deepEqual(shown, [false, false, false, false, true, true]);
});

test('fills of a run that ended', () => {
  const ended = (status: FlowRun['status'], step: StepStatus) => {
    const run = plannedRun({ status, finishedAt: 50 });
    run.steps.plan.status = 'skipped';
    run.steps.implement.status = step;
    const { path, waits, finishedAt } = flowCard(run);
    assert.deepEqual([waits, finishedAt], [[], 50]);
    return path.map((s) => s.fill);
  };
  assert.deepEqual(ended('done', 'done'), ['done', 'skip', 'done', 'done', 'todo']);
  assert.deepEqual(ended('cancelled', 'cancelled'), ['done', 'skip', 'done', 'todo', 'todo']);
  assert.deepEqual(ended('aborted', 'aborted'), ['done', 'skip', 'done', 'fail', 'todo']);
  assert.deepEqual(ended('aborted', 'failed'), ['done', 'skip', 'done', 'fail', 'todo']);
});

test('an answer changes the card but does not make it wait', () => {
  const run = finishedRun({ questions: [question({ status: 'running' }), question({ id: 'q2', status: 'done', answer: 'x' })] });
  const card = flowCard(run);
  assert.deepEqual(card.asked, { id: 'q2', status: 'done' });
  assert.deepEqual(card.waits, []);
  assert.equal(flowCard(finishedRun()).asked, undefined);
});

test('the card names every repository of the run', () => {
  const { repoId, repoIds, ...single } = flowCard(plannedRun());
  assert.deepEqual([repoId, repoIds, 'repoGroupName' in single], ['repo', ['repo'], false]);

  const repos = ['be', 'fe', 'portal'].map((id) => ({ repoId: id, repoKey: id, repoPath: id, state: 'ready' as const }));
  const multi = flowCard(plannedRun({ repoId: 'be', repos }));
  assert.deepEqual([multi.repoId, multi.repoIds, 'repoGroupName' in multi], ['be', ['be', 'fe', 'portal'], false]);
  assert.equal(flowCard(plannedRun({ repoId: 'be', repos, repoGroupName: '상원 전체' })).repoGroupName, '상원 전체');
});

test('the card has the title only', () => {
  const job = { roles: [{ ai: 'claude', model: 'm', effort: 'low' }], instruction: 'x' } as const;
  const definition = linearDef('finish', [{ id: 'implement', kind: 'implement' }, { id: 'approve', kind: 'approve' }, { id: 'push', kind: 'job', ...job, roles: [...job.roles], job: { push: true } }]);
  const push = [{ repoId: 'repo', status: 'pushed' as const, head: 'h', remote: 'h' }];
  const answer = { ...JOB_DONE, remaining: [{ repoId: 'repo', kind: 'deploy' as const, label: 'npm 배포', detail: '' }] };
  const run = finishedRun({
    definition, steps: Object.fromEntries(definition.nodes.map(({ id }) => [id, emptyStep(id, { status: 'done', ...(id === 'push' && { job: { startHeads: {}, answer, push } }) })])),
    artifacts: [{ id: 'a1', nodeId: 'push', version: 1, file: 'f', kind: 'doc', active: true, createdAt: 1, job: { answer, push, merges: [], review: { verdict: 'none', findings: 0 } } }],
  });
  assert.deepEqual(flowCard(run).finish, { push: 'all', pushed: 1, total: 1, left: ['npm 배포'] });
  for (const status of ['cancelled', 'aborted', 'running'] as const) assert.equal('finish' in flowCard({ ...run, status }), false, status);
  assert.equal('finish' in flowCard(finishedRun()), false, 'without a push');
});
