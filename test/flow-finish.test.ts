// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finishOf, finishSummary, finishTitleText, type FinishLeft, type FinishStage } from '../src/flow/finish.js';
import { buildReport } from '../src/flow/steps.js';
import type { ArtifactRecord, FlowRun, JobAnswer, JobRemaining, PushStatus, RepoMerge, StepState } from '../src/flow/types.js';
import { logger } from '../src/shared/logger.js';
import { JOB_DONE, emptyStep, linearDef } from './helpers/flow-engine-fixture.js';
import { FINISH, implementNode, jobNode, reportOf, setupJob } from './helpers/flow-job-fixture.js';
// @ts-expect-error plain browser module without types
import * as model from '../src/dashboard/js/flow-model.js';

type Side = {
  answer?: Partial<JobAnswer>;
  merges?: RepoMerge[];
  /** null: the hub has not found out */
  push?: PushStatus[] | null;
  status?: StepState['status'];
  /** Whether a call went out, where no answer is given */
  called?: boolean;
};

const REPOS = ['be', 'fe'];
const DEPLOY: JobRemaining = { repoId: 'be', kind: 'deploy', label: 'npm 배포', detail: '병합한 뒤' };
const RESTART: JobRemaining = { repoId: 'be', kind: 'restart', label: '허브 재시작', detail: '배포한 뒤' };
const OTHER: JobRemaining = { repoId: 'fe', kind: 'other', label: '설정 켜기', detail: '' };
const PASSED = { repoId: 'be', name: '단위', result: 'pass', note: '' } as const;
const FAILED = { ...PASSED, name: '통합', result: 'fail' } as const;
const NOT_RUN = { ...PASSED, name: '화면', result: 'not_run' } as const;
const merge = (merged: boolean, conflicts = 0, repoId = 'be'): RepoMerge => ({ repoId, merged, conflicts });

const pushOf = (statuses: PushStatus[]) => statuses.map((status, i) => ({ repoId: REPOS[i], status, head: `${REPOS[i]}-head`, remote: null }));

/** A step whose answer is given has its document, unless it was skipped: then only the step has the answer. */
function runOf({ test: tested = { answer: {} }, push = {}, definition = FINISH, over = {} }: { test?: Side; push?: Side; definition?: FlowRun['definition']; over?: Partial<FlowRun> } = {}): FlowRun {
  const artifacts: ArtifactRecord[] = [];
  const stepOf = (nodeId: string, { answer, merges, push: statuses, status = 'done', called = answer !== undefined }: Side): StepState => {
    const said = answer && { ...structuredClone(JOB_DONE), ...answer };
    const found = statuses ? pushOf(statuses) : undefined;
    if (said && status === 'done') {
      artifacts.push({
        id: `${nodeId}1`, nodeId, version: 1, file: `${nodeId}.md`, kind: 'doc', active: true, createdAt: 1,
        job: { answer: said, push: found ?? [], merges: merges ?? [], review: { verdict: 'none', findings: 0 } },
      });
    }
    return emptyStep(nodeId, { status, ...(called && { job: { startHeads: {}, ...(said && { answer: said }), ...(merges && { merges }), ...(found && { push: found }) } }) });
  };
  const steps = Object.fromEntries(definition.nodes.map(({ id }) => [id, emptyStep(id, { status: 'done' })]));
  if (steps.test) steps.test = stepOf('test', tested);
  if (steps.push) steps.push = stepOf('push', { answer: {}, push: ['pushed'], ...push });
  return {
    id: 'run1', rev: 1, defId: definition.id, defName: '내 방식', definition, instruction: '작업', repoId: 'be', repoKey: 'k', docDirId: 'docs',
    repos: REPOS.map((repoId) => ({ repoId, repoKey: repoId, repoPath: repoId, state: 'ready', target: { remote: 'origin', branch: 'main' } })),
    status: 'done', current: null, steps, artifacts, chat: [], decisions: [], pauseSeq: 1, createdAt: 1, updatedAt: 2, finishedAt: 2, ...over,
  };
}

const stage = <K extends FinishStage['kind']>(run: FlowRun, kind: K) => finishSummary(run)!.stages.find((one) => one.kind === kind) as Extract<FinishStage, { kind: K }>;
const titleOf = (push: Side) => {
  const { title } = finishSummary(runOf({ push }))!;
  return [title.push, title.pushed, title.total, finishTitleText('ko', title)];
};

test('the title says how far the push came', () => {
  assert.deepEqual(titleOf({ push: ['pushed', 'none'] }), ['all', 1, 1, '원격 push까지 완료']);
  const skipped = { status: 'skipped', answer: undefined, called: true } as const;
  assert.deepEqual(titleOf({ ...skipped, push: ['pushed', 'not_pushed'] }), ['some', 1, 2, '저장소 2개 중 1개만 push됨']);
  assert.deepEqual(titleOf({ ...skipped, push: ['not_pushed'] }), ['skipped', 0, 1, 'push 안 함']);
  assert.deepEqual(titleOf({ ...skipped, push: null, called: false }), ['skipped', 0, 0, 'push 안 함']);
  assert.deepEqual(titleOf({ push: ['pushed', 'unread'] }), ['unread', 1, 2, 'push 확인 못 함']);
  assert.deepEqual(titleOf({ ...skipped, push: null }), ['unread', 0, 2, 'push 확인 못 함']);
  assert.deepEqual(titleOf({ push: ['none', 'none'] }), ['nothing', 0, 0, 'push할 변경 없음']);
  assert.equal(finishTitleText('en', { push: 'some', pushed: 1, total: 2, left: ['npm publish'] }), 'Only 1 of 2 repositories pushed · Left to do: npm publish');
});

test('the state of the push says which commit went where, and is done only when all are there', () => {
  const run = runOf({ push: { push: ['pushed', 'none'] } });
  run.repos![0].pushed = 'approved';
  assert.deepEqual(stage(run, 'push'), { kind: 'push', state: 'done', repos: [
    { repoId: 'be', status: 'pushed', target: 'origin main', commit: 'approved' }, { repoId: 'fe', status: 'none', target: 'origin main' },
  ] });
  const states = [['pushed', 'not_pushed'], ['pushed', 'unread'], ['not_pushed'], ['none']].map((push) =>
    stage(runOf({ push: { push: push as PushStatus[] } }), 'push').state);
  assert.deepEqual(states, ['failed', 'unknown', 'skipped', 'none']);
});

const early = (...hashes: string[]) => hashes.map((hash) => ({ hash, subject: hash }));

test('commits that nobody approved keep the push from being done, in the title and in its stage', () => {
  const run = runOf({ push: { push: ['pushed', 'none'] } });
  // Kept at the stop, again with what the hub read, and by the step before: one and the same.
  Object.assign(run.steps.push.job!, { unapproved: { fe: early('a', 'b') } });
  run.steps.push.job!.push![1].unapproved = early('a', 'b');
  Object.assign(run.steps.test.job!, { unapproved: { fe: early('a', 'c') }, push: [{ ...pushOf(['pushed'])[0], unapproved: early('d') }] });
  assert.deepEqual(stage(run, 'push'), { kind: 'push', state: 'unapproved', repos: [
    { repoId: 'be', status: 'pushed', target: 'origin main', commit: 'be-head', unapproved: 1 }, { repoId: 'fe', status: 'none', target: 'origin main', unapproved: 3 },
  ] });
  const { title } = finishSummary(run)!;
  assert.deepEqual(title, { push: 'all', pushed: 1, total: 1, unapproved: true, left: [] });
  assert.equal(finishTitleText('ko', { ...title, left: ['npm 배포'] }), '원격 push까지 완료 · 승인하지 않은 커밋이 올라가 있음 · 남음: npm 배포');
  assert.equal(finishTitleText('en', title), 'Pushed to the remote · with commits nobody approved');
  const report = buildReport(run, results);
  assert.match(report, /\n원격 push까지 완료 · 승인하지 않은 커밋이 올라가 있음\n/);
  assert.match(report, /- 원격 push: 승인하지 않은 커밋이 올라가 있음\n {2}- be: 올라감, 승인하지 않은 커밋 1개가 올라가 있음 \(origin main, be-head\)\n {2}- fe: 승인하지 않은 커밋 3개가 올라가 있음 \(origin main\)\n/);
  assert.match(report, /\| fe \| origin main \| 승인하지 않은 커밋 3개가 올라가 있음 \|/, 'the table counts them the same way');
});

test('commits that nobody approved are told beside whatever else became of the push', () => {
  const told = (push: Side) => {
    const run = runOf({ push });
    Object.assign(run.steps.test.job!, { unapproved: { fe: early('a') } });
    const { state, repos } = stage(run, 'push');
    return [finishTitleText('ko', finishSummary(run)!.title), state, repos.find(({ repoId }) => repoId === 'fe')?.unapproved];
  };
  const skipped = { status: 'skipped', answer: undefined, called: true } as const;
  assert.deepEqual(told({ push: ['none', 'none'] }), ['push할 변경 없음 · 승인하지 않은 커밋이 올라가 있음', 'unapproved', 1]);
  assert.deepEqual(told({ ...skipped, push: ['pushed', 'not_pushed'] }), ['저장소 2개 중 1개만 push됨 · 승인하지 않은 커밋이 올라가 있음', 'failed', 1]);
  assert.deepEqual(told({ push: ['pushed', 'unread'] }), ['push 확인 못 함 · 승인하지 않은 커밋이 올라가 있음', 'unknown', 1]);
  // Skipped before its first call, nobody has looked at the remotes since.
  assert.deepEqual(told({ ...skipped, push: null, called: false }), ['push 확인 못 함 · 승인하지 않은 커밋이 올라가 있음', 'unknown', 1]);
});

test('a skipped push does not hide that an earlier pass has pushed', () => {
  const run = runOf({ push: { status: 'skipped', answer: undefined, push: null } });
  run.repos![0].pushed = 'before';
  assert.equal(finishSummary(run)!.title.push, 'unread');
});

test('only deploy and restart are named after it', () => {
  const run = runOf({ push: { answer: { remaining: [DEPLOY, OTHER, RESTART, { ...DEPLOY, repoId: 'fe' }] } } });
  const { title, stages, left } = finishSummary(run)!;
  assert.equal(finishTitleText('ko', title), '원격 push까지 완료 · 남음: npm 배포, 허브 재시작');
  assert.deepEqual(stages.slice(3), [
    { kind: 'deploy', state: 'todo', label: 'npm 배포' }, { kind: 'restart', state: 'todo', label: '허브 재시작' }, { kind: 'deploy', state: 'todo', label: 'npm 배포' },
  ]);
  assert.deepEqual(left.map((one) => one.kind === 'todo' && [one.repoId, one.label, one.detail]),
    [['be', 'npm 배포', '병합한 뒤'], ['fe', '설정 켜기', ''], ['be', '허브 재시작', '배포한 뒤'], ['fe', 'npm 배포', '병합한 뒤']]);
});

test('what is left has a short name in the title, and one of its kind where the AI gave none', () => {
  const emoji = '👨‍👩‍👧';
  const long = `${'가'.repeat(35)}${emoji} 배포`;
  const run = runOf({ push: { answer: { remaining: [
    { ...DEPLOY, label: ' ' }, { ...RESTART, label: '\n' }, { ...OTHER, label: '', detail: '설정을\n켠다' }, { ...OTHER, label: '', detail: '나'.repeat(50) }, { ...DEPLOY, label: long },
    { ...OTHER, label: ' ', detail: ' ' }, { ...DEPLOY, label: '' },
  ] } } });
  const { title, stages, left } = finishSummary(run)!;
  const short = `${'가'.repeat(35)}…`;
  assert.deepEqual(title.left, [{ kind: 'deploy' }, { kind: 'restart' }, short, { kind: 'deploy' }]);
  assert.equal(finishTitleText('ko', title), `원격 push까지 완료 · 남음: 배포, 재시작, ${short}`);
  assert.equal(finishTitleText('en', title), `Pushed to the remote · Left to do: deployment, restart, ${short}`);
  assert.equal(finishTitleText('ko', { ...title, left: ['배포', { kind: 'deploy' }] }), '원격 push까지 완료 · 남음: 배포');
  assert.deepEqual(stages.slice(3).map((one) => 'label' in one && [one.kind, one.label]), [['deploy', ''], ['restart', ''], ['deploy', long], ['deploy', '']]);
  assert.deepEqual(left.map((one) => one.kind === 'todo' && [one.todo, one.label, one.detail]), [
    ['deploy', '', '병합한 뒤'], ['restart', '', '배포한 뒤'], ['other', '설정을 켠다', ''], ['other', `${'나'.repeat(39)}…`, '나'.repeat(50)], ['deploy', long, '병합한 뒤'],
    ['other', '', ' '], ['deploy', '', '병합한 뒤'],
  ]);
  const report = buildReport(run, results);
  assert.match(report, /- 직접 하실 일: 배포\n- 직접 하실 일: 재시작\n/);
  assert.match(report, /- be: 배포 \(병합한 뒤\)\n- be: 재시작 \(배포한 뒤\)\n[^]*- fe: 내용 없음\n/);
  const exact = '다'.repeat(40);
  assert.deepEqual(finishSummary(runOf({ push: { answer: { remaining: [{ ...DEPLOY, label: exact }] } } }))!.title.left, [exact]);
});

test('merges of both steps count, and tests are those of the last merge', () => {
  const tested = { answer: { tests: [PASSED, PASSED] }, merges: [merge(true, 2)] };
  const none = runOf({ test: tested, push: { answer: { tests: [PASSED] }, merges: [merge(false)] } });
  assert.deepEqual(stage(none, 'merge'), { kind: 'merge', state: 'done', conflicts: 2 });
  assert.deepEqual(stage(none, 'test'), { kind: 'test', state: 'done', passed: 2, failed: 0, notRun: 0, open: [] });

  const again = runOf({ test: tested, push: { answer: { tests: [PASSED] }, merges: [merge(true, 1, 'fe')] } });
  assert.deepEqual(stage(again, 'merge'), { kind: 'merge', state: 'done', conflicts: 3 });
  assert.equal(stage(again, 'test').passed, 1);

  assert.equal(stage(runOf({ test: { answer: {}, merges: [merge(false)] }, push: { merges: [merge(false)] } }), 'merge').state, 'none');
  assert.equal(stage(runOf({ test: { status: 'skipped' } }), 'merge').state, 'skipped');
  // The push was skipped after it had merged: only the step tells of that, and nobody has tested it.
  const left = runOf({ test: tested, push: { status: 'skipped', answer: undefined, called: true, merges: [merge(true)], push: ['not_pushed'] } });
  assert.deepEqual([stage(left, 'merge').state, stage(left, 'test').state], ['done', 'unknown']);

  const alone = linearDef('alone', [implementNode(), { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } }, jobNode('push', true)], [['approve', 'implement']]);
  assert.equal(stage(runOf({ definition: alone, push: { answer: { tests: [PASSED] } } }), 'test').state, 'done');
});

test('failed, missing and unrun tests are never done', () => {
  const testsOf = (tests: JobAnswer['tests']) => { const { state, passed, failed, notRun } = stage(runOf({ test: { answer: { tests } } }), 'test'); return [state, passed, failed, notRun]; };
  assert.deepEqual(testsOf([PASSED, FAILED, NOT_RUN]), ['failed', 1, 1, 1]);
  assert.deepEqual(testsOf([]), ['unknown', 0, 0, 0]);
  assert.deepEqual(testsOf([PASSED, NOT_RUN]), ['unknown', 1, 0, 1]);
  assert.equal(stage(runOf({ test: { status: 'skipped' } }), 'test').state, 'skipped');
});

test('what the push step could not pass counts too, also when it merged nothing', () => {
  const tested = { answer: { tests: [PASSED, NOT_RUN] }, merges: [merge(true)] };
  const own = { ...FAILED, repoId: 'fe', note: '2개' };
  const none = runOf({ test: tested, push: { answer: { tests: [PASSED, own] }, merges: [merge(false)] } });
  assert.deepEqual(stage(none, 'test'), { kind: 'test', state: 'failed', passed: 1, failed: 1, notRun: 1, open: [own, NOT_RUN] });
  const unrun = runOf({ test: { answer: { tests: [PASSED] } }, push: { answer: { tests: [NOT_RUN] } } });
  assert.deepEqual(stage(unrun, 'test'), { kind: 'test', state: 'unknown', passed: 1, failed: 0, notRun: 1, open: [NOT_RUN] });
  // Merged anew, the tests before it tell nothing any more.
  const again = runOf({ test: { answer: { tests: [FAILED] } }, push: { answer: { tests: [PASSED, NOT_RUN] }, merges: [merge(true)] } });
  assert.deepEqual(stage(again, 'test').open, [NOT_RUN]);
  assert.equal(stage(runOf({ test: { status: 'skipped' }, push: { answer: { tests: [FAILED] } } }), 'test').state, 'failed');
});

test('a test that both steps name counts once', () => {
  const both = runOf({ test: { answer: { tests: [PASSED, FAILED, NOT_RUN] } }, push: { answer: { tests: [{ ...FAILED, note: '아직' }, NOT_RUN, { ...FAILED, repoId: 'fe' }, { ...FAILED, name: '화면' }] } } });
  assert.deepEqual(stage(both, 'test'), {
    kind: 'test', state: 'failed', passed: 1, failed: 3, notRun: 1, open: [FAILED, { ...FAILED, repoId: 'fe' }, { ...FAILED, name: '화면' }, NOT_RUN],
  });
});

const UNCHECKED = [{ repoId: 'be', item: '버튼', how: '눌러 본다' }];

test('a skipped push takes what is left from the step before', () => {
  const tested = { answer: { remaining: [DEPLOY], unchecked: UNCHECKED, decisions: [{ id: 'D1', repoId: 'be', title: '정한 것', impact: '', recommend: 'keep', why: '' }] } } satisfies Side;
  const left: FinishLeft[] = [{ kind: 'todo', todo: 'deploy', repoId: 'be', label: 'npm 배포', detail: '병합한 뒤' }, { kind: 'check', items: UNCHECKED }];
  const skipped = { status: 'skipped', push: ['not_pushed'] } satisfies Side;
  assert.deepEqual(finishSummary(runOf({ test: tested, push: { ...skipped, answer: undefined, called: true } }))!.left, left);
  // The answer of a skipped step is of a call whose work was left out.
  assert.deepEqual(finishSummary(runOf({ test: tested, push: { ...skipped, answer: { remaining: [RESTART] } } }))!.left, left);
  assert.deepEqual(finishSummary(runOf({ test: tested }))!.left, []);
});

test('what is left comes in one order', () => {
  const chosen = (['keep', 'fix'] as const).map((choice, i) => ({ id: `D${i + 1}`, artifactId: 'test1', repoId: 'be', title: `${choice} 문제`, impact: '가끔', choice }));
  const run = runOf({
    push: { answer: { remaining: [OTHER], unchecked: UNCHECKED, decisions: [{ id: 'D1', repoId: 'fe', title: '새 문제', impact: '늘', recommend: 'fix', why: '' }] } },
    over: { decisions: [{ nodeId: 'approve', visit: 1, action: 'approve', active: true, at: 1, chosen }] },
  });
  assert.deepEqual(finishSummary(run)!.left, [
    { kind: 'todo', todo: 'other', repoId: 'fe', label: '설정 켜기', detail: '' }, { kind: 'noticed', repoId: 'fe', title: '새 문제', impact: '늘' },
    { kind: 'check', items: UNCHECKED }, { kind: 'kept', repoId: 'be', title: 'keep 문제', impact: '가끔' },
  ]);
});

test('documents come from the push step, or else from the step before', () => {
  const docs = (...names: string[]) => names.map((name) => ({ title: name, path: `C:/v/${name}.md` }));
  const run = runOf({ test: { answer: { documents: docs('작업') } }, push: { answer: { documents: docs('작업', '메모') } } });
  const copy = (id: string, nodeId: string, version: number): ArtifactRecord => ({ id, nodeId, version, file: id, kind: 'doc', active: true, createdAt: 1, copyOf: 'C:/v/작업.md' });
  // Of the pass before, of the step before, and the right one.
  run.artifacts.find(({ id }) => id === 'push1')!.version = 3;
  run.artifacts.unshift({ ...run.artifacts.find(({ id }) => id === 'push1')!, id: 'push0', version: 1, active: false }, { ...copy('old', 'push', 2), active: false }, copy('early', 'test', 2));
  run.artifacts.push(copy('new', 'push', 4));
  const found = finishSummary(run)!.documents;
  assert.deepEqual(found, [{ title: '작업', path: 'C:/v/작업.md', artifactId: 'new' }, { title: '메모', path: 'C:/v/메모.md' }]);
  const result = run.artifacts.find(({ id }) => id === 'push1');
  assert.deepEqual(found.map(({ path }) => model.copyOf(run, result, path)?.id), found.map(({ artifactId }) => artifactId), 'as the dashboard finds them');

  run.artifacts.find(({ id }) => id === 'push1')!.job!.answer.documents = [];
  assert.deepEqual(finishSummary(run)!.documents, [{ title: '작업', path: 'C:/v/작업.md', artifactId: 'early' }]);
});

test('a cancelled run, one without a push and a run that goes on have no summary', () => {
  for (const status of ['cancelled', 'aborted', 'running', 'awaiting'] as const) assert.equal(finishOf(runOf({ over: { status } })), undefined, status);
  assert.equal(finishSummary(runOf({ definition: linearDef('plain', [implementNode(), jobNode('test', false)]) })), null);
  for (const status of ['pending', 'running', 'failed', 'aborted'] as const) assert.equal(finishSummary(runOf({ push: { status } })), null, status);
  // The report is written before the run has ended.
  assert.equal(finishSummary(runOf({ over: { status: 'running', finishedAt: undefined } }))!.title.push, 'all');
});

test('a run from before still says what it can', () => {
  const old = runOf({ push: { answer: { unchecked: UNCHECKED } } });
  for (const { job } of old.artifacts) { delete job!.answer.remaining; delete job!.answer.decisions; }
  assert.deepEqual([finishSummary(old)!.title, finishSummary(old)!.left], [{ push: 'all', pushed: 1, total: 1, left: [] }, [{ kind: 'check', items: UNCHECKED }]]);

  const older = runOf({ test: {}, push: { answer: undefined, push: null } });
  assert.deepEqual(older.artifacts, []);
  const { title, stages, left, documents } = finishSummary(older)!;
  assert.deepEqual([title.push, stages.map(({ state }) => state), left, documents], ['unread', ['skipped', 'unknown', 'unknown'], [], []]);
});

test('a run whose summary cannot be made goes without one', (t) => {
  const warn = t.mock.method(logger, 'warn', () => {});
  const broken = runOf();
  broken.artifacts[0].job!.answer.tests = 5 as never;
  assert.equal(finishOf(broken), undefined);
  assert.equal(warn.mock.callCount(), 1);
});

const results = Object.fromEntries(REPOS.map((id) => [id, { commits: [], notes: [], stat: '', sent: [] }]));

test('a report whose summary cannot be made is written without one', (t) => {
  const warn = t.mock.method(logger, 'warn', () => {});
  const broken = runOf();
  broken.artifacts[0].job!.answer.tests = 5 as never;
  assert.doesNotMatch(buildReport(broken, results), /어디까지 됐나|## 남은 일/);
  assert.equal(warn.mock.callCount(), 1);
  const unnamed = runOf({ test: { answer: { tests: [{ ...FAILED, note: undefined as never }] } } });
  assert.match(buildReport(unnamed, results), /## 작업 지시/);
});

test('the report begins with how far it came and what is left', async (t) => {
  const fx = setupJob(t);
  fx.acts.test = () => ({ tests: [PASSED, FAILED] });
  fx.acts.push = () => { fx.pushAll(); return { remaining: [DEPLOY], unchecked: UNCHECKED }; };
  const run = await fx.runTo('push');
  assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
  const report = reportOf(fx, run);
  const top = report.slice(report.indexOf('## 어디까지 됐나'), report.indexOf('## 작업 지시'));
  assert.equal(top, [
    '## 어디까지 됐나', '', '원격 push까지 완료 · 남음: npm 배포', '',
    '- 합치기: 합친 것 없음', '- 테스트(AI 보고): 실패 있음 (통과 1개, 실패 1개, 실행 못 함 0개)', '  - 실패: be: 통합',
    `- 원격 push: 완료\n  - be: 올라감 (origin main, ${fx.head('be').slice(0, 12)})\n  - fe: 푸시 안 함 (origin main)`, '- 직접 하실 일: npm 배포', '',
    '## 남은 일', '', '- be: npm 배포 (병합한 뒤)', '- 확인할 것 1가지', '  - be: 버튼 (확인 방법: 눌러 본다)', '', '',
  ].join('\n'));
  assert.ok(report.indexOf('## 어디까지 됐나') > report.indexOf('- 저장소: be, fe'));

  const unrun = buildReport(runOf({ test: { answer: { tests: [{ ...NOT_RUN, note: '브라우저\n없음' }] } } }), results);
  assert.match(unrun, /실행 못 함 1개\)\n  - 실행 못 함: be: 화면 \(브라우저 없음\)\n- 원격 push/);
  const nothing = buildReport(runOf(), results);
  assert.match(nothing, /## 남은 일\n\n\(AI가 알린 것 없음\)\n\n## 작업 지시/);
  assert.doesNotMatch(buildReport(runOf({ push: { status: 'pending' } }), results), /어디까지 됐나|## 남은 일/);
});
