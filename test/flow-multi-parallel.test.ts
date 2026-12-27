// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest } from '../src/flow/agents.js';
import type { FlowDefinition, FlowRun, ImplementSetup, StepNode, TaskState } from '../src/flow/types.js';
import { taskLocation, tasksFolder } from '../src/flow/worktree.js';
import { deferred, linearDef, ticketOf, type Role, type Script } from './helpers/flow-engine-fixture.js';
import { commitFile, git, restartMulti, setupMulti, type MultiFixture } from './helpers/flow-multi-fixture.js';

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const GEMINI_M = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } as const;
const REVIEWED: Partial<ImplementSetup> = { taskReview: { reviewers: [[{ ...CODEX_M }]] } };

const defOf = (implement: Partial<ImplementSetup> = {}, node: Partial<StepNode> = {}): FlowDefinition => linearDef('parallel', [
  { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan: true } },
  { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], ...node, implement: { mode: 'parallel', ...implement } },
]);

type Spec = [repo: string, deps?: string, files?: string];
const planOf = (specs: Spec[]) => ['# 계획', ...specs.flatMap(([repo, deps = '없음', files = 'src/a.ts'], i) => [
  `### T${i + 1}: 작업 ${i + 1}`, `본문 ${i + 1}`, `저장소: ${repo}`, `의존: ${deps}`, `파일: ${files}`, '완료 조건: 끝남',
])].join('\n');

const put = (folder: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  fs.writeFileSync(path.join(folder, file), text);
};
const taskOf = (req: AgentRequest) => /^# 작업 (T\d+):/m.exec(req.brief)?.[1];
const callsOf = (fx: MultiFixture, role: Role) => fx.agent.calls.filter((_req, i) => fx.agent.roles()[i] === role);
const REJECT = { structured: { verdict: 'reject', findings: [{ severity: 'important', title: '빠짐', detail: '고쳐라', file: null }] } };

/** Each implementation writes src/a.ts and <task>.txt in the folder it was called in, before work runs. */
const script = (specs: Spec[], work: Script = () => undefined): Script => (req, role, index) => {
  if (role === 'plan') return { text: planOf(specs) };
  if (role === 'implement') {
    put(req.cwd, 'src/a.ts', `${taskOf(req)}\n`);
    put(req.cwd, `${taskOf(req)}.txt`, `${taskOf(req)}\n`);
  }
  return work(req, role, index);
};

const start = (fx: MultiFixture) => fx.start({ defId: 'parallel' });
const done = (fx: MultiFixture, runId: string) => fx.until(runId, (r) => r.status === 'done', 60_000);
const taskIn = (run: FlowRun, taskId: string): TaskState => run.steps.implement.tasks![taskId];
const firstRun = (fx: MultiFixture) => fx.store.list()[0].id;
const wtOf = (fx: MultiFixture, repoId: string) => fx.location(firstRun(fx), repoId).worktree;
const mergesOf = (fx: MultiFixture, taskId: string) => fx.calls.filter(({ op, args }) => op === 'mergeTask' && String(args[1]).endsWith(`-${taskId}`)).length;
const isMergeOf = (taskId: string) => (_worktree: string, branch: string) => branch.endsWith(`-${taskId}`);

async function taskError(fx: MultiFixture, runId: string, taskId: string, permission = true): Promise<string> {
  const run = await fx.until(runId, (r) => r.steps.implement.tasks?.[taskId]?.pause !== undefined, 60_000);
  const pause = taskIn(run, taskId).pause!;
  assert.ok(pause.kind === 'failure', JSON.stringify(pause));
  assert.equal(pause.permission === true, permission, pause.error);
  return pause.error;
}

async function strayOf(fx: MultiFixture, runId: string, taskId: string, after = 0) {
  const run = await fx.until(runId, (r) => (r.steps.implement.tasks?.[taskId]?.pause?.visit ?? 0) > after, 60_000);
  const pause = taskIn(run, taskId).pause!;
  assert.ok(pause.kind === 'stray_changes', JSON.stringify(pause));
  return pause;
}

const recheck = (fx: MultiFixture, runId: string, taskId: string) =>
  fx.engine.resolve(runId, 'implement', 'recheck', { taskId, visit: taskIn(fx.get(runId), taskId).pause!.visit });
const commitChanges = (fx: MultiFixture, runId: string, taskId: string) =>
  fx.engine.decide(runId, { nodeId: 'implement', taskId, visit: taskIn(fx.get(runId), taskId).pause!.visit, action: 'commit_changes' });

const retry = (fx: MultiFixture, runId: string, taskId: string) =>
  fx.engine.resolve(runId, 'implement', 'retry', { taskId, visit: taskIn(fx.get(runId), taskId).pause!.visit });

/** Nothing of the run is left once it is cleaned up, the folders around the task worktrees included. */
async function cleansUp(fx: MultiFixture, runId: string): Promise<void> {
  await fx.engine.cleanup(runId);
  const run = fx.get(runId);
  assert.deepEqual([run.worktree, run.branch, run.folderIds, run.leftovers], [undefined, undefined, undefined, undefined]);
  assert.deepEqual([fs.existsSync(fx.location(runId).worktree), fs.existsSync(tasksFolder(runId))], [false, false]);
  for (const repoId of fx.repoIds) {
    assert.deepEqual(fx.look(runId, repoId).branches, []);
    assert.equal(git(fx.paths[repoId], 'worktree', 'list', '--porcelain').match(/^worktree /gm)!.length, 1);
  }
}

describe('parallel implementation over several repositories', { concurrency: 4 }, () => {
  test('tasks on the same path of two repositories overlap, and a later one reads what was merged before it', async (t) => {
    const fx = setupMulti(t, {
      defs: [defOf({
        ...REVIEWED,
        helpers: [{ when: [[{ kind: 'files', op: 'gte', value: 1 }]], roles: [{ ...GEMINI_M }], task: '살펴보기' }],
        askable: [{ name: 'design', roles: [{ ...CODEX_M }], about: '설계' }],
      })],
    });
    const specs: Spec[] = [['backend'], ['frontend'], ['frontend', 'T1, T2']];
    const both = { T1: deferred(), T2: deferred() };
    let seen: string | undefined;
    fx.agent.script = script(specs, async (req, role) => {
      if (role !== 'implement') return undefined;
      const taskId = taskOf(req)!;
      if (taskId === 'T1' || taskId === 'T2') {
        both[taskId].resolve();
        await both[taskId === 'T1' ? 'T2' : 'T1'].promise;
        return undefined;
      }
      seen = fs.readFileSync(path.join(/^- backend: (.+)$/m.exec(req.brief)![1], 'src/a.ts'), 'utf8');
      assert.equal(fs.existsSync(path.join(req.cwd, 'T2.txt')), true);
      assert.equal((await fx.engine.ask({ ticket: ticketOf(req)!, helper: 'design', brief: '이름은?' }, new AbortController().signal)).ok, true);
      return undefined;
    });
    const { id } = await start(fx);
    const run = await done(fx, id);
    assert.equal(seen, 'T1\n');
    const [backend, frontend] = ['backend', 'frontend'].map((repoId) => fx.look(id, repoId));
    assert.deepEqual([backend.commits.toSorted(), frontend.commits.toSorted()], [
      ['Merge T1: 작업 1', 'flow: T1 작업 1'], ['Merge T2: 작업 2', 'Merge T3: 작업 3', 'flow: T2 작업 2', 'flow: T3 작업 3'],
    ]);
    assert.deepEqual([backend.status, frontend.status], [[], []]);
    assert.deepEqual([fx.repo(id, 'backend').confirmedHead, fx.repo(id, 'frontend').confirmedHead], [backend.head, frontend.head]);
    assert.deepEqual([taskIn(run, 'T1').mergeCommit, taskIn(run, 'T3').mergeCommit], [backend.head, frontend.head]);
    assert.equal(taskIn(run, 'T3').headBefore, taskIn(run, 'T2').mergeCommit);
    for (const repoId of fx.repoIds) assert.equal(git(fx.paths[repoId], 'status', '--porcelain'), '');

    for (const a of run.steps.implement.attempts) {
      const repoId = a.taskId === 'T1' ? 'backend' : 'frontend';
      assert.equal(a.repoId, repoId);
      if (a.role === 'implement') assert.deepEqual([a.checkpoint.base, a.checkpoint.commits.length], [taskIn(run, a.taskId!).headBefore, 1]);
    }
    for (const role of ['implement', 'review', 'helper'] as const) {
      for (const req of callsOf(fx, role)) {
        const taskId = taskOf(req) ?? 'T3'; // The brief of an ask names no task.
        const repoId = taskId === 'T1' ? 'backend' : 'frontend';
        assert.equal(req.cwd, taskLocation(id, taskId, repoId).worktree);
        assert.deepEqual(req.readDirs.slice(1), role === 'implement' ? [] : [run.worktree]);
        const mine = (other: string) => (other === repoId ? ' (이 작업의 저장소)' : '');
        assert.ok(req.brief.includes(`- backend: ${backend.worktree}${mine('backend')}\n- frontend: ${frontend.worktree}${mine('frontend')}\n`), req.brief);
        assert.ok(req.brief.includes(`실행 worktree는 ${repoId}의 것도 읽기만 한다`));
      }
    }
    // Only the folders around the task worktrees are left for the cleanup.
    const left = Object.keys(run.folderIds!).filter((folder) => folder.startsWith(tasksFolder(id)));
    assert.deepEqual(left.toSorted(), [tasksFolder(id), tasksFolder(id, 'backend'), tasksFolder(id, 'frontend')]);
    await cleansUp(fx, id);
  });

  test('a conflict is done again in its own repository while the other goes on', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const specs: Spec[] = [['backend', '없음', 'a.txt'], ['backend', '없음', 'b.txt'], ['frontend'], ['frontend', 'T3']];
    const ready = deferred();
    const gate = deferred();
    fx.agent.script = script(specs, async (req, role) => {
      if (role !== 'implement' || req.brief.includes('# 합치기 충돌 뒤 다시 하기')) return undefined;
      if (taskOf(req) === 'T2') {
        ready.resolve();
        await gate.promise;
      } else if (taskOf(req) === 'T1') await ready.promise;
      return undefined;
    });
    const { id } = await start(fx);
    await fx.until(id, (r) => r.steps.implement.tasks?.T1.status === 'merged', 60_000);
    const backend = fx.look(id, 'backend').head;
    gate.resolve();
    const run = await fx.until(id, (r) => r.steps.implement.status === 'awaiting', 60_000);
    assert.deepEqual(['T1', 'T2', 'T3', 'T4'].map((taskId) => taskIn(run, taskId).status), ['merged', 'awaiting', 'merged', 'merged']);
    const pause = taskIn(run, 'T2').pause!;
    assert.ok(pause.kind === 'merge_conflict');
    assert.deepEqual([pause.files, fx.look(id, 'backend').head, fx.repo(id, 'backend').confirmedHead], [['src/a.ts'], backend, backend]);
    const frontend = fx.look(id, 'frontend');

    const old = run.folderIds![taskLocation(id, 'T2', 'backend').worktree];
    fx.at('before', 'mergeTask', () => assert.notEqual(fx.get(id).folderIds![taskLocation(id, 'T2', 'backend').worktree], old), isMergeOf('T2'));
    await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'rework_task', taskId: 'T2' });
    const ended = await done(fx, id);
    assert.deepEqual([taskIn(ended, 'T2').headBefore, taskIn(ended, 'T2').keptBranches], [backend, [`flow/${id}-T2-r1`]]);
    assert.match(callsOf(fx, 'implement').at(-1)!.brief, /## 앞선 변경\n[^]*\+T2/);
    assert.deepEqual([fx.look(id, 'frontend').head, fx.look(id, 'frontend').branches], [frontend.head, frontend.branches]);
    assert.equal(fx.repo(id, 'backend').confirmedHead, fx.look(id, 'backend').head);
    assert.equal(fs.readFileSync(path.join(wtOf(fx, 'backend'), 'src/a.ts'), 'utf8'), 'T2\n');
    await cleansUp(fx, id);
  });

  test('a commit that got under a merge is not confirmed, and the task merges once it is gone', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script([['backend'], ['frontend'], ['frontend', 'T2']]);
    let stray = '';
    fx.at('before', 'mergeTask', () => { stray = commitFile(wtOf(fx, 'backend'), 'stray.txt', 'stray\n'); }, isMergeOf('T1'));
    const { id } = await start(fx);
    const first = await strayOf(fx, id, 'T1');
    const { baseCommit } = fx.repo(id, 'backend');
    const merge = fx.look(id, 'backend').head!;
    assert.deepEqual(git(wtOf(fx, 'backend'), 'log', '-1', '--format=%P').split(' ')[0], stray);
    const [found] = first.repos;
    assert.deepEqual([first.repos.length, found.repoId, found.confirmed, found.head, found.fileCount], [1, 'backend', baseCommit, merge, 0]);
    assert.deepEqual(found.commits, [{ hash: stray, subject: 'add stray.txt' }, { hash: merge, subject: 'Merge T1: 작업 1', merge: 'T1' }]);
    const stopped = await fx.until(id, (r) => r.steps.implement.status === 'awaiting', 60_000);
    assert.deepEqual([taskIn(stopped, 'T1').mergeCommit, taskIn(stopped, 'T3').status], [undefined, 'merged']);
    assert.equal(fx.repo(id, 'backend').confirmedHead, baseCommit);

    await recheck(fx, id, 'T1');
    assert.deepEqual((await strayOf(fx, id, 'T1', first.visit)).repos, first.repos);
    assert.deepEqual([mergesOf(fx, 'T1'), fx.look(id, 'backend').head], [1, merge]);

    git(wtOf(fx, 'backend'), 'reset', '-q', '--hard', baseCommit!);
    await recheck(fx, id, 'T1');
    const run = await done(fx, id);
    const { head, commits } = fx.look(id, 'backend');
    assert.deepEqual([commits.toSorted(), taskIn(run, 'T1').mergeCommit, fx.repo(id, 'backend').confirmedHead], [['Merge T1: 작업 1', 'flow: T1 작업 1'], head, head]);
    assert.equal(callsOf(fx, 'implement').length, 3);
    await cleansUp(fx, id);
  });

  test('a merge within the approved commits is recorded without another one', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script([['backend'], ['frontend']]);
    fx.at('before', 'mergeTask', () => commitFile(wtOf(fx, 'backend'), 'stray.txt', 'stray\n'), isMergeOf('T1'));
    const { id } = await start(fx);
    const { visit } = await strayOf(fx, id, 'T1');
    const merge = fx.look(id, 'backend').head!;
    const later = commitFile(wtOf(fx, 'backend'), 'later.txt', 'later\n');
    await commitChanges(fx, id, 'T1');
    assert.deepEqual((await strayOf(fx, id, 'T1', visit)).repos[0].commits.map(({ hash, merge: of }) => [hash, of]).slice(1), [[merge, 'T1'], [later, undefined]]);
    assert.equal(fx.repo(id, 'backend').confirmedHead, fx.repo(id, 'backend').baseCommit);
    await commitChanges(fx, id, 'T1');
    const run = await done(fx, id);
    assert.deepEqual([taskIn(run, 'T1').mergeCommit, taskIn(run, 'T1').empty, fx.repo(id, 'backend').confirmedHead], [merge, undefined, later]);
    assert.deepEqual([fx.look(id, 'backend').head, mergesOf(fx, 'T1')], [later, 1]);
  });

  test('task commits put on the run branch without a merge are merged only as far as they are approved', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script([['backend'], ['frontend']]);
    fx.at('before', 'mergeTask', () => { git(wtOf(fx, 'backend'), 'merge', '-q', '--ff-only', `flow/${firstRun(fx)}-T1`); }, isMergeOf('T1'));
    const { id } = await start(fx);
    const tip = (await strayOf(fx, id, 'T1')).repos[0].head!;
    await commitChanges(fx, id, 'T1');
    const run = await done(fx, id);
    assert.deepEqual([taskIn(run, 'T1').mergeCommit, taskIn(run, 'T1').empty, fx.look(id, 'backend').head], [undefined, undefined, tip]);
    assert.deepEqual(run.steps.implement.taskEvents!.filter(({ taskId }) => taskId === 'T1').map(({ kind, detail }) => [kind, detail]), [['merged', tip.slice(0, 12)]]);
  });

  test('unconfirmed commits are told before the conflict they cause, and refuse a merge that has not begun', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const gate = deferred();
    fx.agent.script = script([['backend'], ['frontend']], async (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T2') await gate.promise;
      return undefined;
    });
    fx.at('before', 'mergeTask', () => commitFile(wtOf(fx, 'backend'), 'src/a.ts', 'other\n'), isMergeOf('T1'));
    const { id } = await start(fx);
    const [inBackend] = (await strayOf(fx, id, 'T1')).repos;
    assert.deepEqual(inBackend.commits.map(({ subject, merge }) => [subject, merge]), [['add src/a.ts', undefined]]);
    commitFile(wtOf(fx, 'frontend'), 'stray.txt', 'stray\n');
    gate.resolve();
    assert.deepEqual((await strayOf(fx, id, 'T2')).repos.map(({ repoId }) => repoId), ['frontend']);
    assert.equal(mergesOf(fx, 'T2'), 0);
    for (const repoId of fx.repoIds) {
      assert.equal(fx.repo(id, repoId).confirmedHead, fx.repo(id, repoId).baseCommit);
      assert.deepEqual(fx.look(id, repoId).status, []);
    }
  });

  test('a new task branches off from the confirmed commit, not from what else is on the run branch', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script([['frontend'], ['backend', 'T1']]);
    fx.at('after', 'mergeTask', () => commitFile(wtOf(fx, 'backend'), 'stray.txt', 'stray\n'), isMergeOf('T1'));
    const { id } = await start(fx);
    await strayOf(fx, id, 'T2');
    const { headBefore, worktree } = taskIn(fx.get(id), 'T2');
    assert.deepEqual([headBefore, fs.existsSync(path.join(worktree!, 'stray.txt'))], [fx.repo(id, 'backend').baseCommit, false]);
  });

  for (const stray of [false, true]) {
    test(`a hub that died right after a merge ${stray ? 'on top of an unconfirmed commit does not take it' : 'records it, up to the merge only'}`, async (t) => {
      const fx = setupMulti(t, { defs: [defOf()] });
      const specs: Spec[] = [['backend'], ['frontend', 'T1'], ['backend', 'T2']];
      fx.agent.script = script(specs);
      if (stray) fx.at('before', 'mergeTask', () => commitFile(wtOf(fx, 'backend'), 'stray.txt', 'stray\n'));
      let merge = '';
      let died = false;
      fx.at('after', 'mergeTask', () => {
        merge = git(wtOf(fx, 'backend'), 'rev-parse', 'HEAD');
        if (!stray) commitFile(wtOf(fx, 'backend'), 'after.txt', 'after\n');
        fx.die();
        died = true;
      });
      const { id } = await start(fx);
      await fx.waitFor(() => died, 60_000);
      const frontend = fx.look(id, 'frontend').head;

      const next = restartMulti(t, fx);
      next.agent.script = script(specs);
      await next.engine.recover();
      await next.engine.resolve(id, 'implement', 'retry');
      const { baseCommit } = next.repo(id, 'backend');
      if (stray) {
        assert.deepEqual((await strayOf(next, id, 'T1')).repos[0].commits.at(-1), { hash: merge, subject: 'Merge T1: 작업 1', merge: 'T1' });
        assert.equal(next.repo(id, 'backend').confirmedHead, baseCommit);
        assert.deepEqual([next.look(id, 'backend').head, next.look(id, 'frontend').head], [merge, frontend]);
        assert.equal(next.agent.calls.length, 0);
      } else {
        // The commit on top of the merge stays unconfirmed: the next task that is done asks about it, and not about the merge.
        const [found] = (await strayOf(next, id, 'T2')).repos;
        assert.deepEqual([found.confirmed, found.commits.map(({ subject }) => subject)], [merge, ['add after.txt']]);
        const run = next.get(id);
        assert.deepEqual([taskIn(run, 'T1').mergeCommit, next.repo(id, 'backend').confirmedHead, taskIn(run, 'T3').status], [merge, merge, 'queued']);
        assert.deepEqual(callsOf(next, 'implement').map(taskOf), ['T2']);
      }
      assert.equal(mergesOf(next, 'T1'), 0);
    });
  }

  test('a restart takes the merge of a later task for its own, not for an unconfirmed commit under an earlier one', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const gate = deferred();
    fx.agent.script = script([['backend', '없음', 'a.txt'], ['backend', '없음', 'b.txt']], async (req, role) => {
      if (role !== 'implement') return undefined;
      fs.rmSync(path.join(req.cwd, 'src'), { recursive: true }); // The two must not conflict.
      if (taskOf(req) === 'T1') await gate.promise;
      return undefined;
    });
    fx.at('before', 'mergeTask', async () => {
      gate.resolve();
      await fx.until(firstRun(fx), (r) => taskIn(r, 'T1').status === 'merge_wait', 60_000);
    }, isMergeOf('T2'));
    let merge = '';
    fx.at('after', 'mergeTask', () => {
      merge = git(wtOf(fx, 'backend'), 'rev-parse', 'HEAD');
      fx.die();
    }, isMergeOf('T2'));
    const { id } = await start(fx);
    await fx.waitFor(() => merge !== '', 60_000);

    const next = restartMulti(t, fx);
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    const run = await next.until(id, (r) => r.status === 'done' || r.steps.implement.tasks!.T1.pause !== undefined, 60_000);
    assert.equal(taskIn(run, 'T1').pause, undefined);
    const { head } = next.look(id, 'backend');
    assert.deepEqual([taskIn(run, 'T1').mergeCommit, taskIn(run, 'T2').mergeCommit, next.repo(id, 'backend').confirmedHead], [head, merge, head]);
    assert.deepEqual([next.agent.calls.length, mergesOf(next, 'T1'), mergesOf(next, 'T2')], [0, 1, 0]);
  });

  test('a merge left half done in one repository is undone there, and the task is merged again', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const specs: Spec[] = [['backend'], ['frontend']];
    fx.agent.script = script(specs);
    let died = false;
    fx.at('before', 'mergeTask', (() => {
      git(wtOf(fx, 'backend'), 'merge', '-q', '--no-ff', '--no-commit', `flow/${firstRun(fx)}-T1`);
      fx.die();
      died = true;
    }), isMergeOf('T1'));
    const { id } = await start(fx);
    await fx.waitFor(() => died, 60_000);
    const next = restartMulti(t, fx);
    next.agent.script = script(specs);
    // The dead hub saved no handle of a call that may still have been running.
    next.store.update(id, (r) => { for (const a of r.steps.implement.attempts) a.termination = 'confirmed'; });
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    const run = await done(next, id);
    const { head, status, commits } = next.look(id, 'backend');
    assert.deepEqual([commits.toSorted(), status, taskIn(run, 'T1').mergeCommit], [['Merge T1: 작업 1', 'flow: T1 작업 1'], [], head]);
    await cleansUp(next, id);
  });

  test('nothing is merged into a run worktree that is not as the hub made it', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const gate = deferred();
    fx.agent.script = script([['backend'], ['frontend']], async (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T2') await gate.promise;
      if (role === 'implement' && taskOf(req) === 'T1') git(wtOf(fx, 'backend'), 'checkout', '-q', '-b', 'elsewhere');
      return undefined;
    });
    const { id } = await start(fx);
    const [found] = (await strayOf(fx, id, 'T1')).repos;
    assert.match(found.blocked!, /^저장소 backend: 다른 브랜치를 쓰고 있음/);
    assert.deepEqual([found.head, found.tree], [undefined, undefined]);
    await assert.rejects(commitChanges(fx, id, 'T1'), /다른 브랜치를 쓰고 있음/);
    const { baseCommit } = fx.repo(id, 'backend');
    assert.deepEqual([mergesOf(fx, 'T1'), git(wtOf(fx, 'backend'), 'rev-parse', 'elsewhere')], [0, baseCommit]);
    gate.resolve();
    await fx.until(id, (r) => r.steps.implement.status === 'awaiting', 60_000);
    assert.equal(taskIn(fx.get(id), 'T2').status, 'merged');
    git(wtOf(fx, 'backend'), 'checkout', '-q', `flow/${id}`);
    await recheck(fx, id, 'T1');
    await done(fx, id);
    assert.equal(callsOf(fx, 'implement').length, 2);
  });

  for (const restarted of [false, true]) {
    test(`a task worktree on another branch is not committed to; the AI is not called again${restarted ? ' after a restart' : ''}`, async (t) => {
      const fx = setupMulti(t, { defs: [defOf(REVIEWED, { onFail: { mode: 'retry', times: 2 } })] });
      const specs: Spec[] = [['backend'], ['frontend']];
      fx.agent.script = script(specs, (req, role) => {
        if (role === 'implement' && taskOf(req) === 'T1') git(req.cwd, 'checkout', '-q', '-b', 'elsewhere');
        return undefined;
      });
      const { id } = await start(fx);
      assert.match(await taskError(fx, id, 'T1'), /저장소 backend: 다른 브랜치를 쓰고 있음/);
      const stopped = await fx.until(id, (r) => r.steps.implement.status === 'awaiting', 60_000);
      const attempt = stopped.steps.implement.attempts.find((a) => a.taskId === 'T1')!;
      assert.deepEqual([attempt.pendingCommit, attempt.checkpoint.commits], ['flow: T1 작업 1', []]);
      assert.equal(taskIn(stopped, 'T2').status, 'merged');
      git(taskLocation(id, 'T1', 'backend').worktree, 'checkout', '-q', `flow/${id}-T1`);

      let on = fx;
      if (restarted) {
        await fx.engine.stop();
        on = restartMulti(t, fx);
        on.agent.script = script(specs);
        await on.engine.recover();
      }
      await retry(on, id, 'T1');
      const run = await done(on, id);
      assert.equal(callsOf(fx, 'implement').length + (restarted ? callsOf(on, 'implement').length : 0), 2);
      const ended = run.steps.implement.attempts.find((a) => a.taskId === 'T1' && a.role === 'implement')!;
      assert.deepEqual([ended.pendingCommit, ended.outcome, ended.checkpoint.commits.length], [undefined, 'completed', 1]);
      assert.ok(callsOf(on, 'review').some((req) => taskOf(req) === 'T1'));
      assert.deepEqual(on.look(id, 'backend').commits.toSorted(), ['Merge T1: 작업 1', 'flow: T1 작업 1']);
    });
  }

  test('a hub that died between a call and its commit commits in the task worktree, and confirmedHead waits for the merge', async (t) => {
    const fx = setupMulti(t, { defs: [defOf({ taskReview: { reviewers: [[{ ...CODEX_M }]], fixRounds: [{ upTo: 2, by: 'same' }], maxRework: 2 } })] });
    const specs: Spec[] = [['backend']];
    fx.agent.script = script(specs);
    let died = false;
    fx.at('before', 'commitAll', () => { fx.die(); died = true; });
    const { id } = await start(fx);
    await fx.waitFor(() => died, 60_000);
    const next = restartMulti(t, fx);
    let reviews = 0;
    const confirmed: Array<string | undefined> = [];
    next.agent.script = script(specs, (req, role) => {
      confirmed.push(next.repo(id, 'backend').confirmedHead);
      if (role === 'fix') put(req.cwd, 'fixed.txt', 'fixed\n');
      return role === 'review' && ++reviews === 1 ? REJECT : undefined;
    });
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    const run = await done(next, id);
    const { baseCommit } = next.repo(id, 'backend');
    assert.deepEqual([next.agent.roles(), confirmed], [['review', 'fix', 'review'], [baseCommit, baseCommit, baseCommit]]);
    const [built, fixed] = ['implement', 'fix'].map((role) => run.steps.implement.attempts.find((a) => a.role === role)!);
    assert.deepEqual([built.checkpoint.commits.length, fixed.checkpoint.base, fixed.checkpoint.commits.length], [1, built.checkpoint.commits[0], 1]);
    const again = callsOf(next, 'review').at(-1)!;
    assert.ok(again.brief.includes('fixed.txt') && !again.brief.includes('T1.txt'), again.brief);
    assert.equal(next.repo(id, 'backend').confirmedHead, next.look(id, 'backend').head);
  });

  for (const moved of [false, true]) {
    test(`a task worktree made but not recorded is ${moved ? 'kept when someone has committed there' : 'made again'}`, async (t) => {
      const fx = setupMulti(t, { defs: [defOf()] });
      const specs: Spec[] = [['backend']];
      fx.agent.script = script(specs);
      let died = false;
      fx.at('after', 'createTaskWorktree', () => { fx.die(); died = true; });
      const { id } = await start(fx);
      await fx.waitFor(() => died, 60_000);
      const { worktree } = taskLocation(id, 'T1', 'backend');
      const saved = JSON.parse(fs.readFileSync(path.join(fx.runsDir, `${id}.json`), 'utf8')) as FlowRun;
      assert.deepEqual([taskIn(saved, 'T1').worktree, taskIn(saved, 'T1').headBefore], [undefined, saved.repos![0].baseCommit]);
      for (const folder of [tasksFolder(id), tasksFolder(id, 'backend'), worktree]) assert.ok(saved.folderIds![folder], folder);
      if (moved) commitFile(worktree, 'own.txt', 'own\n', 'own commit');

      const next = restartMulti(t, fx);
      let failed = !moved;
      next.agent.script = script(specs, (_req, role) => {
        if (role !== 'implement' || failed) return undefined;
        failed = true;
        return { status: 'failed', text: null, error: '끊김' };
      });
      await next.engine.recover();
      await next.engine.resolve(id, 'implement', 'retry');
      if (moved) {
        assert.match(await taskError(next, id, 'T1', false), /끊김/);
        await retry(next, id, 'T1'); // Calls the AI again: what is on the branch is not the task's work.
      }
      await done(next, id);
      assert.equal(callsOf(next, 'implement').length, moved ? 2 : 1);
      assert.deepEqual(next.look(id, 'backend').commits.toSorted(), ['Merge T1: 작업 1', 'flow: T1 작업 1', ...(moved ? ['own commit'] : [])]);
      assert.equal(next.calls.filter(({ op }) => op === 'createTaskWorktree').length, moved ? 0 : 1);
      await cleansUp(next, id);
    });
  }

  test('a task that changed nothing is not merged, and a folder that could not be removed is left to the cleanup', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script([['backend'], ['frontend']], (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T1') {
        fs.rmSync(path.join(req.cwd, 'src'), { recursive: true });
        fs.rmSync(path.join(req.cwd, 'T1.txt'));
      }
      return undefined;
    });
    fx.at('before', 'removeTaskWorktree', () => { throw new Error('사용 중'); }, (_repo, _run, taskId) => taskId === 'T2');
    const { id } = await start(fx);
    const run = await done(fx, id);
    assert.deepEqual([taskIn(run, 'T1').empty, mergesOf(fx, 'T1'), fx.look(id, 'backend').commits], [true, 0, []]);
    const left = taskLocation(id, 'T2', 'frontend').worktree;
    assert.deepEqual([fs.existsSync(left), run.folderIds![left] !== undefined], [true, true]);
    await cleansUp(fx, id);
  });
});
