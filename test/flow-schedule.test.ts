import assert from 'node:assert/strict';
import { test } from 'node:test';
import { idleStatus, pickStartable } from '../src/flow/schedule.js';
import type { PlanTask, TaskState } from '../src/flow/types.js';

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
