import assert from 'node:assert/strict';
import { test } from 'node:test';
import { heldRepos, idleStatus, openAnswers, pickStartable, stepIdle } from '../src/flow/schedule.js';
import type { PlanTask, StrayPause, TaskState } from '../src/flow/types.js';

function task(id: string, files?: string[], deps?: string[]): PlanTask {
  const t: PlanTask = { id, title: id, body: '', done: 'x' };
  if (files) t.files = files;
  if (deps) t.deps = deps;
  return t;
}

function state(status: TaskState['status'], extra: Partial<TaskState> = {}): TaskState {
  return { status, failures: 0, conflictRounds: 0, keptBranches: [], ...extra };
}

const none = { includeLimited: false };

test('picks independent tasks in plan order up to maxParallel', () => {
  const tasks = ['a', 'b', 'c', 'd'].map((f, i) => task('T' + (i + 1), [f], []));
  assert.deepEqual(pickStartable(tasks, {}, 3, none), ['T1', 'T2', 'T3']);
});

test('a task waits until every dependency is merged', () => {
  const tasks = [task('T1', ['a'], []), task('T2', ['b'], []), task('T3', ['c'], ['T1', 'T2'])];
  assert.deepEqual(pickStartable(tasks, { T1: state('merged') }, 3, none), ['T2']);
  assert.deepEqual(pickStartable(tasks, { T1: state('merged'), T2: state('merged') }, 3, none), ['T3']);
});

test('a plan without 의존 lines runs in order', () => {
  const tasks = [task('T1', ['a']), task('T2', ['b']), task('T3', ['c'])];
  assert.deepEqual(pickStartable(tasks, {}, 3, none), ['T1']);
  assert.deepEqual(pickStartable(tasks, { T1: state('merged') }, 3, none), ['T2']);
});

test('a task without 파일 runs alone', () => {
  const tasks = [task('T1', undefined, []), task('T2', ['b'], [])];
  assert.deepEqual(pickStartable(tasks, {}, 3, none), ['T1']);
  assert.deepEqual(pickStartable(tasks, { T1: state('running', { worktree: 'w' }) }, 3, none), []);
});

test('a paused task keeps its files but frees its slot', () => {
  const tasks = [task('T1', ['a'], []), task('T2', ['a'], []), task('T3', ['c'], []), task('T4', ['d'], [])];
  const states = { T1: state('awaiting', { worktree: 'w' }) };
  assert.deepEqual(pickStartable(tasks, states, 2, none), ['T3', 'T4']);
});

test('tasks in different repositories never overlap, with the same path or without 파일', () => {
  const inRepo = (repoId: string, t: PlanTask): PlanTask => ({ ...t, repoId });
  const tasks = [
    inRepo('be', task('T1', ['src/a.ts'], [])),
    inRepo('fe', task('T2', ['src/a.ts'], [])),
    inRepo('be', task('T3', ['src/a.ts'], [])),
    inRepo('lcom', task('T4', undefined, [])),
  ];
  assert.deepEqual(pickStartable(tasks, {}, 4, none), ['T1', 'T2', 'T4']);
  const states = { T1: state('running', { worktree: 'w' }) };
  assert.deepEqual(pickStartable(tasks, states, 4, none), ['T2', 'T4']);
});

test('a dependency in another repository still has to be merged first', () => {
  const tasks: PlanTask[] = [
    { ...task('T1', ['a'], []), repoId: 'be' },
    { ...task('T2', ['b'], ['T1']), repoId: 'fe' },
    { ...task('T3', ['c']), repoId: 'lcom' },
  ];
  assert.deepEqual(pickStartable(tasks, {}, 3, none), ['T1']);
  for (const status of ['running', 'reviewing', 'merge_wait'] as const) {
    assert.deepEqual(pickStartable(tasks, { T1: state(status, { worktree: 'w' }) }, 3, none), []);
  }
  assert.deepEqual(pickStartable(tasks, { T1: state('merged') }, 3, none), ['T2']);
  assert.deepEqual(pickStartable(tasks, { T1: state('merged'), T2: state('merged') }, 3, none), ['T3']);
});

test('limited tasks are picked only when asked, and only those that go on by themselves', () => {
  const tasks = ['a', 'b', 'c'].map((f, i) => task('T' + (i + 1), [f], []));
  const waiting = (autoResume?: boolean) => state('limit_wait', {
    pause: { visit: 1, kind: 'limit_wait', ai: 'codex', reason: 'r', threshold: 't', resetsAt: null, ...(autoResume !== undefined && { autoResume }) },
  });
  const states = { T1: waiting(true), T2: waiting(false), T3: waiting() };
  assert.deepEqual(pickStartable(tasks, states, 3, none), []);
  assert.deepEqual(pickStartable(tasks, states, 3, { includeLimited: true }), ['T1']);
});

test('idleStatus prefers awaiting over limit_wait and is null while anything can run', () => {
  const tasks = [task('T1', ['a'], []), task('T2', ['b'], []), task('T3', ['c'], [])];
  assert.equal(idleStatus(tasks, { T1: state('merged'), T2: state('merged'), T3: state('merged') }, 3), 'done');
  assert.equal(idleStatus(tasks, { T1: state('running') }, 3), null);
  assert.equal(idleStatus(tasks, {}, 3), null);
  const stuck = { T1: state('limit_wait'), T2: state('awaiting', { worktree: 'w' }), T3: state('merged') };
  assert.equal(idleStatus(tasks, stuck, 3), 'awaiting');
  assert.equal(idleStatus(tasks, { T1: state('limit_wait'), T2: state('merged'), T3: state('merged') }, 3), 'limit_wait');
});

const strayIn = (...repoIds: string[]): StrayPause & { visit: number } => ({
  kind: 'stray_changes', visit: 1, running: [],
  repos: repoIds.map((repoId) => ({ repoId, worktree: 'w', confirmed: 'c', files: [], fileCount: 0, commits: [], commitCount: 0 })),
});
const inRepo = (id: string, repoId: string, deps: string[] = []): PlanTask => ({ ...task(id, [id], deps), repoId });

test('repositories are held from the stop until the answer is carried out', () => {
  const tasks = { T1: state('awaiting', { pause: strayIn('be') }), T2: state('merge_wait') };
  assert.deepEqual([...heldRepos({ tasks })], ['be']);
  const strayAnswers = [{ repoId: 'fe', taskId: 'T1', running: [] }, { repoId: 'portal', running: [] }];
  assert.deepEqual([...heldRepos({ tasks, strayAnswers, pause: strayIn('docs') })].toSorted(), ['be', 'docs', 'fe', 'portal']);
  assert.deepEqual([...heldRepos({})], []);
  assert.deepEqual(openAnswers({ tasks, strayAnswers }).map(({ repoId }) => repoId), ['portal'], 'the task of the other one has stopped again');
});

test('no new task starts in a held repository, and one on its way goes on', () => {
  const tasks = [inRepo('T1', 'be'), inRepo('T2', 'be'), inRepo('T3', 'be'), inRepo('T4', 'fe')];
  const states = { T2: state('queued', { worktree: 'w', stage: 'review' }), T3: state('queued', { worktree: 'w', rework: { files: [] } }) };
  assert.deepEqual(pickStartable(tasks, states, 4, { includeLimited: false, held: new Set(['be']) }), ['T2', 'T4']);
  assert.deepEqual(pickStartable(tasks, states, 4, { includeLimited: false }), ['T1', 'T2', 'T3', 'T4']);
});

test('a step with nothing but held tasks left waits for the person, and goes on for an answer', () => {
  const tasks = [inRepo('T1', 'fe'), inRepo('T2', 'be'), inRepo('T3', 'be')];
  const states = { T1: state('awaiting', { worktree: 'w', pause: strayIn('be') }), T2: state('merge_wait', { worktree: 'w' }) };
  assert.equal(stepIdle({ tasks: states }, tasks, 3), 'awaiting');
  assert.equal(idleStatus(tasks, states, 3), null, 'not held, T2 is about to be merged');
  const answered = { ...states, T1: state('merge_wait', { worktree: 'w' }) };
  assert.equal(stepIdle({ tasks: answered, strayAnswers: [{ repoId: 'be', taskId: 'T1', running: [] }] }, tasks, 3), null);
  const merged = { T1: state('merged'), T2: state('merged'), T3: state('merged') };
  assert.equal(stepIdle({ tasks: merged }, tasks, 3), 'done');
  assert.equal(stepIdle({ tasks: merged, strayAnswers: [{ repoId: 'be', running: [] }] }, tasks, 3), null);
});
