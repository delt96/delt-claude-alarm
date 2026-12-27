import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  commitsIn, findRepo, folderNameProblems, hasLeftovers, isMultiRepo, isReservedName, isStarted, isStartUnfinished, lastCheckpoint, onlyRootLeft,
  repoCheckpoint, runRepos, setRepoGit, usesRepo,
} from '../src/flow/run-repos.js';
import { lastCheckpoint as fromSteps } from '../src/flow/steps.js';
import type { Attempt, FlowRun, RunRepo, StepState } from '../src/flow/types.js';

function attempt(id: string, startedAt: number, commits: string[], extra: Partial<Attempt> = {}): Attempt {
  return { no: 1, id, startedAt, handles: [], termination: 'confirmed', checkpoint: { commits, artifactIds: [] }, ...extra };
}

function step(nodeId: string, attempts: Attempt[]): StepState {
  return { nodeId, status: 'done', attempts, reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [] };
}

function single(extra: Partial<FlowRun> = {}): FlowRun {
  return {
    id: 'run-1', rev: 0, defId: 'd', defName: 'D', definition: { id: 'd', name: 'D', preset: true, nodes: [], edges: [] },
    instruction: 'do it', repoId: 'be', repoKey: 'c:/be/.git', repoPath: 'C:/be', docDirId: 'docs',
    worktree: 'C:/wt/run-1', branch: 'flow/run-1', baseCommit: 'base',
    status: 'running', current: null, steps: {}, artifacts: [], chat: [], decisions: [], pauseSeq: 0, createdAt: 0, updatedAt: 0,
    ...extra,
  };
}

function repo(repoId: string, extra: Partial<RunRepo> = {}): RunRepo {
  return {
    repoId, repoKey: `c:/${repoId}/.git`, repoPath: `C:/${repoId}`, state: 'ready',
    worktree: `C:/wt/run-1/${repoId}`, branch: 'flow/run-1', baseCommit: `${repoId}-base`, confirmedHead: `${repoId}-base`, ...extra,
  };
}

const cleaned = (repoId: string): RunRepo => {
  const { worktree, branch, ...rest } = repo(repoId, { state: 'cleaned', lastCommit: `${repoId}-last` });
  return rest;
};

const multi = (repos: RunRepo[] = [repo('be'), repo('fe')], extra: Partial<FlowRun> = {}): FlowRun => single({ baseCommit: undefined, repos, ...extra });

test('a single run reads as one repository made from its own fields', () => {
  const run = single({ lastCommit: 'last' });
  assert.equal(isMultiRepo(run), false);
  assert.deepEqual(runRepos(run), [{
    repoId: 'be', repoKey: 'c:/be/.git', repoPath: 'C:/be', state: 'ready',
    worktree: 'C:/wt/run-1', branch: 'flow/run-1', baseCommit: 'base', lastCommit: 'last',
  }]);
  assert.equal(run.repos, undefined);
});

test('an old single run without repoPath reads its path from repoKey', () => {
  const run = single({ repoKey: 'C:/old', repoPath: undefined });
  assert.equal(runRepos(run)[0].repoPath, 'C:/old');
  assert.equal(run.repoPath, undefined);
});

test('the state of a single run follows the fields it has', () => {
  const state = (extra: Partial<FlowRun>) => runRepos(single(extra))[0].state;
  assert.equal(state({}), 'ready');
  assert.equal(state({ baseCommit: undefined }), 'ready');
  assert.equal(state({ worktree: undefined, branch: undefined }), 'cleaned');
  assert.equal(state({ worktree: undefined, branch: undefined, baseCommit: undefined }), 'planned');
});

test('what is known of the remote is kept per repository in both kinds of run', () => {
  const target = { remote: 'origin', branch: 'release/1.0' };
  const one = single();
  setRepoGit(one, 'be', { target });
  setRepoGit(one, 'be', { pushed: 'abc' });
  assert.deepEqual(one.repoGit, { target, pushed: 'abc' });
  assert.deepEqual(findRepo(one, 'be'), { ...runRepos(single())[0], target, pushed: 'abc' });

  const several = multi();
  setRepoGit(several, 'fe', { target });
  setRepoGit(several, 'fe', { mergedUpstream: 'def' });
  assert.deepEqual(several.repos, [repo('be'), repo('fe', { target, mergedUpstream: 'def' })]);
  assert.equal(several.repoGit, undefined);

  for (const run of [one, several]) assert.throws(() => setRepoGit(run, 'gone', { target }), /gone/);
});

test('repositories are found by id in both kinds of run', () => {
  const both = multi();
  assert.equal(isMultiRepo(both), true);
  assert.deepEqual(runRepos(both), both.repos);
  assert.equal(findRepo(both, 'fe')?.repoPath, 'C:/fe');
  assert.equal(findRepo(both, 'other'), undefined);
  assert.equal(findRepo(single(), 'be')?.repoPath, 'C:/be');
  assert.deepEqual(['be', 'fe', 'other'].map((id) => usesRepo(both, id)), [true, true, false]);
  assert.deepEqual(['be', 'fe'].map((id) => usesRepo(single(), id)), [true, false]);
});

test('start and cleanup state of a run', () => {
  const gone = { worktree: undefined, branch: undefined };
  const cases: Array<[string, FlowRun, { started: boolean; unfinished: boolean; leftovers: boolean; rootOnly: boolean }]> = [
    ['single, being made', single({ ...gone, baseCommit: undefined }), { started: false, unfinished: false, leftovers: false, rootOnly: false }],
    ['single, working', single(), { started: true, unfinished: false, leftovers: true, rootOnly: false }],
    ['single, cleaned', single(gone), { started: false, unfinished: false, leftovers: false, rootOnly: false }],
    ['multi, one planned', multi([repo('be'), repo('fe', { state: 'planned' })], { worktree: undefined }), { started: false, unfinished: true, leftovers: true, rootOnly: false }],
    ['multi, all ready before the start is saved', multi(undefined, { worktree: undefined }), { started: false, unfinished: true, leftovers: true, rootOnly: false }],
    ['multi, working', multi(), { started: true, unfinished: false, leftovers: true, rootOnly: false }],
    ['multi, one cleaned', multi([cleaned('be'), repo('fe')]), { started: true, unfinished: false, leftovers: true, rootOnly: false }],
    ['multi, only the root left', multi([cleaned('be'), cleaned('fe')]), { started: true, unfinished: false, leftovers: true, rootOnly: true }],
    ['multi, only the root of a failed start left', multi([cleaned('be'), cleaned('fe')], { worktree: undefined }), { started: false, unfinished: true, leftovers: true, rootOnly: true }],
    ['multi, cleaned', multi([cleaned('be'), cleaned('fe')], gone), { started: false, unfinished: false, leftovers: false, rootOnly: false }],
  ];
  for (const [name, run, expected] of cases) {
    assert.deepEqual({ started: isStarted(run), unfinished: isStartUnfinished(run), leftovers: hasLeftovers(run), rootOnly: onlyRootLeft(run) }, expected, name);
  }
});

test('commits of a call are read per repository', () => {
  const run = multi();
  const one = attempt('a1', 1, ['be-1'], { repoId: 'be' });
  assert.deepEqual([commitsIn(run, one, 'be'), commitsIn(run, one, 'fe')], [['be-1'], []]);

  const whole = attempt('a2', 2, [], {
    repoWork: { be: { headBefore: 'be-1', status: 'committed', commits: ['be-2', 'be-3'] }, fe: { headBefore: 'fe-base', status: 'pending', commits: [] } },
  });
  assert.deepEqual([commitsIn(run, whole, 'be'), commitsIn(run, whole, 'fe'), commitsIn(run, whole, 'constructor')], [['be-2', 'be-3'], [], []]);

  const old = attempt('a3', 3, ['c1', 'c2']);
  assert.deepEqual([commitsIn(single(), old, 'be'), commitsIn(single(), old, 'fe')], [['c1', 'c2'], []]);
  assert.deepEqual(commitsIn(run, old, 'be'), [], 'a call of a multi run that names no repository belongs to none');
});

test('the checkpoint of a single run is the latest commit, and of a multi run the confirmed head', () => {
  const steps = { a: step('a', [attempt('a1', 5, ['c1', 'c2']), attempt('a2', 9, [])]), b: step('b', [attempt('b1', 3, ['c0'])]) };
  assert.equal(lastCheckpoint(single({ steps })), 'c2');
  assert.equal(repoCheckpoint(single({ steps }), 'be'), 'c2');
  assert.equal(repoCheckpoint(single({ steps }), 'fe'), undefined);
  assert.equal(repoCheckpoint(single(), 'be'), undefined);
  assert.equal(fromSteps, lastCheckpoint);

  const run = multi([repo('be', { confirmedHead: 'be-7' }), repo('fe', { state: 'planned', confirmedHead: undefined })], { steps });
  assert.equal(repoCheckpoint(run, 'be'), 'be-7');
  assert.equal(repoCheckpoint(run, 'fe'), undefined);
  assert.equal(repoCheckpoint(run, 'other'), undefined);
});

test('folder names Windows cannot use or tell apart are explained', () => {
  assert.deepEqual(folderNameProblems(['uzbek-backend', 'uzbek-frontend', 'COM10', 'CONSOLE', 'com0']), []);
  for (const id of ['CON', 'prn', 'Aux', 'nul', 'COM1', 'com9', 'LPT1', 'lpt9']) {
    assert.equal(isReservedName(id), true, id);
    const problems = folderNameProblems(['be', id]);
    assert.equal(problems.length, 1, id);
    assert.match(problems[0], new RegExp(`Windows.*${id}$`));
  }
  assert.deepEqual(folderNameProblems(['be', 'fe', 'be', 'be']), ['같은 저장소를 두 번 이상 고름: be']);
  assert.deepEqual(folderNameProblems(['BE', 'fe', 'be']), ['대소문자만 다른 저장소 id는 함께 쓸 수 없음: BE, be']);
  assert.equal(folderNameProblems(['BE', 'be', 'BE', 'con']).length, 3);
});
