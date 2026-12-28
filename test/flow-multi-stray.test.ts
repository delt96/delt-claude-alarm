// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest } from '../src/flow/agents.js';
import type { FlowDefinition, FlowRun, ImplementSetup, StrayPause, TaskState } from '../src/flow/types.js';
import { deferred, linearDef, type Role, type Script } from './helpers/flow-engine-fixture.js';
import { commitFile, git, restartMulti, setupMulti, type MultiFixture } from './helpers/flow-multi-fixture.js';

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const REPOS = ['backend', 'frontend', 'portal'];

const defOf = (mode: 'parallel' | 'sequential', implement: Partial<ImplementSetup> = {}): FlowDefinition => linearDef(mode, [
  { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan: true } },
  { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode, ...implement } },
]);

type Spec = [repo: string, deps?: string];
const planOf = (specs: Spec[]) => ['# 계획', ...specs.flatMap(([repo, deps = '없음'], i) => [
  `### T${i + 1}: 작업 ${i + 1}`, `본문 ${i + 1}`, ...(repo ? [`저장소: ${repo}`] : []), `의존: ${deps}`, `파일: T${i + 1}.txt`, '완료 조건: 끝남',
])].join('\n');

const put = (folder: string, file: string, text: string) => fs.writeFileSync(path.join(folder, file), text);
const taskOf = (req: AgentRequest) => /^# 작업 (T\d+):/m.exec(req.brief)?.[1];
const callsOf = (fx: MultiFixture, role: Role) => fx.agent.calls.filter((_req, i) => fx.agent.roles()[i] === role);

/** Each implementation writes <task>.txt in the folder it was called in, and then does what work has for its task. */
const script = (specs: Spec[], work: Record<string, (req: AgentRequest) => unknown> = {}): Script => async (req, role) => {
  if (role === 'plan') return { text: planOf(specs) };
  if (role !== 'implement') return undefined;
  put(req.cwd, `${taskOf(req)}.txt`, `${taskOf(req)}\n`);
  await work[taskOf(req)!]?.(req);
  return undefined;
};

const done = (fx: MultiFixture, runId: string) => fx.until(runId, (r) => r.status === 'done', 60_000);
const taskIn = (run: FlowRun, taskId: string): TaskState => run.steps.implement.tasks![taskId];
const firstRun = (fx: MultiFixture) => fx.store.list()[0].id;
const wtOf = (fx: MultiFixture, repoId: string) => fx.location(firstRun(fx), repoId).worktree;
const count = (fx: MultiFixture, op: string) => fx.calls.filter((call) => call.op === op).length;
const pauseAt = (run: FlowRun, taskId?: string) => (taskId === undefined ? run.steps.implement.pause : run.steps.implement.tasks?.[taskId]?.pause);

async function strayOf(fx: MultiFixture, runId: string, taskId?: string, after = 0): Promise<StrayPause & { visit: number }> {
  const run = await fx.until(runId, (r) => (pauseAt(r, taskId)?.visit ?? 0) > after, 60_000);
  const pause = pauseAt(run, taskId)!;
  assert.ok(pause.kind === 'stray_changes', JSON.stringify(pause));
  return pause;
}
const accept = (fx: MultiFixture, runId: string, visit: number, taskId?: string) =>
  fx.engine.decide(runId, { nodeId: 'implement', visit, action: 'commit_changes', ...(taskId !== undefined && { taskId }) });
const recheck = (fx: MultiFixture, runId: string, visit: number, taskId?: string) => fx.engine.resolve(runId, 'implement', 'recheck', { visit, taskId });

const partsOf = (folder: string, commit = 'HEAD') => git(folder, 'log', '-1', '--format=%T %P', commit).split(' ');
const indexOf = (folder: string) => fs.readFileSync(path.resolve(folder, git(folder, 'rev-parse', '--git-path', 'index')));

describe('changes outside the tasks of a parallel implementation', { concurrency: 4 }, () => {
  test('one task asks about a repository while the others merge or wait, and only what was shown is committed', async (t) => {
    const def = defOf('parallel', { maxParallel: 4 });
    const fx = setupMulti(t, { repoIds: REPOS, defs: [{ ...def, conductor: { roles: [{ ...CODEX_M }] } }] });
    const wandered = deferred();
    const asked = deferred();
    let index: Buffer | undefined;
    fx.agent.script = script([['backend'], ['frontend'], ['portal'], ['portal', 'T3'], ['frontend', 'T3']], {
      T1: () => {
        const frontend = wtOf(fx, 'frontend');
        commitFile(frontend, 'own.txt', 'own\n', 'own commit');
        put(frontend, 'README.md', 'changed\n');
        put(frontend, 'new 파일.txt', 'new\n');
        git(frontend, 'add', 'README.md');
        index = indexOf(frontend);
        wandered.resolve();
      },
      T2: () => asked.promise,
      T3: () => asked.promise,
    });
    const { id } = await fx.start({ defId: 'parallel' });
    const first = await strayOf(fx, id, 'T1');
    const frontend = wtOf(fx, 'frontend');
    const { baseCommit } = fx.repo(id, 'frontend');
    const [stray] = first.repos;
    assert.deepEqual([first.repos.length, first.foundBy, first.running.toSorted()], [1, 'T1', ['T2', 'T3']]);
    assert.deepEqual([stray.repoId, stray.worktree, stray.confirmed, stray.head], ['frontend', frontend, baseCommit, git(frontend, 'rev-parse', 'HEAD')]);
    assert.deepEqual(stray.files, [{ change: 'changed', path: 'README.md' }, { change: 'added', path: 'new 파일.txt' }]);
    assert.deepEqual([stray.fileCount, stray.commits, stray.commitCount], [2, [{ hash: stray.head, subject: 'own commit' }], 1]);
    assert.ok(indexOf(frontend).equals(index!), 'the shared index is as it was');
    assert.deepEqual(git(frontend, 'status', '--porcelain', '-uall').split('\n').length, 2);

    // More of it does not ask once more, and neither does the task that would merge there.
    put(frontend, 'later.txt', 'later\n');
    asked.resolve();
    const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting', 60_000);
    assert.deepEqual(['T1', 'T2', 'T3', 'T4', 'T5'].map((taskId) => [taskIn(waiting, taskId).status, taskIn(waiting, taskId).pause?.kind]), [
      ['awaiting', 'stray_changes'], ['merge_wait', undefined], ['merged', undefined], ['merged', undefined], ['queued', undefined],
    ]);
    assert.equal(waiting.status, 'awaiting');
    assert.equal(waiting.pauseSeq, first.visit);

    await accept(fx, id, first.visit, 'T1');
    const second = await strayOf(fx, id, 'T1', first.visit);
    assert.deepEqual([second.repos[0].fileCount, second.repos[0].head, fx.repo(id, 'frontend').confirmedHead], [3, stray.head, baseCommit]);
    await assert.rejects(accept(fx, id, first.visit, 'T1'), /정지가 바뀌었음/);
    await assert.rejects(fx.engine.resolve(id, 'implement', 'skip', { taskId: 'T1', visit: second.visit }), /건너뛸 수 없음/);
    assert.equal(count(fx, 'commitTree'), 0);

    await accept(fx, id, second.visit, 'T1');
    const run = await done(fx, id);
    const judged = callsOf(fx, 'conductor').filter(({ brief }) => brief.includes('# 물음: 다음 수'));
    assert.deepEqual([count(fx, 'commitTree'), callsOf(fx, 'implement').length, judged.length], [1, 5, 0]);
    const look = fx.look(id, 'frontend');
    assert.deepEqual(look.commits.toSorted(), ['Merge T2: 작업 2', 'Merge T5: 작업 5', 'flow: T2 작업 2', 'flow: T5 작업 5', 'flow: 확인한 변경 (T1 뒤에 발견)', 'own commit']);
    assert.deepEqual([look.status, look.head], [[], fx.repo(id, 'frontend').confirmedHead]);
    const taken = git(frontend, 'log', '--format=%H', '--grep', '확인한 변경');
    assert.deepEqual(partsOf(frontend, taken), [second.repos[0].tree, second.repos[0].head]);
    assert.equal(taskIn(run, 'T5').headBefore !== baseCommit, true, 'the new task began from the approved changes or later');
    assert.equal(run.steps.implement.strayAnswers?.length, 0);
    assert.deepEqual(run.decisions.filter(({ action }) => action === 'commit_changes').map(({ taskId }) => taskId), ['T1', 'T1']);
  });

  test('changes in one more repository make a stop with that repository only', async (t) => {
    const fx = setupMulti(t, { repoIds: REPOS, defs: [defOf('parallel')] });
    const asked = deferred();
    fx.agent.script = script([['backend'], ['portal']], {
      T1: () => put(wtOf(fx, 'frontend'), 'one.txt', '1\n'),
      T2: async () => {
        await asked.promise;
        put(wtOf(fx, 'backend'), 'two.txt', '2\n');
      },
    });
    const { id } = await fx.start({ defId: 'parallel' });
    const first = await strayOf(fx, id, 'T1');
    asked.resolve();
    const second = await strayOf(fx, id, 'T2');
    assert.deepEqual([first, second].map(({ repos }) => repos.map(({ repoId }) => repoId)), [['frontend'], ['backend']]);

    fs.rmSync(path.join(wtOf(fx, 'backend'), 'two.txt'));
    await recheck(fx, id, second.visit, 'T2');
    await fx.until(id, (r) => taskIn(r, 'T2').status === 'merged' && r.steps.implement.status === 'awaiting', 60_000);
    // Not one of the hub's own any more, and neither that nor the answer about another one holds back the rest.
    git(wtOf(fx, 'frontend'), 'checkout', '-q', '--detach');
    await recheck(fx, id, first.visit, 'T1');
    const blocked = await strayOf(fx, id, 'T1', first.visit);
    assert.match(blocked.repos[0].blocked!, /저장소 frontend: 브랜치에 붙어 있지 않음/);
    await assert.rejects(accept(fx, id, blocked.visit, 'T1'), /커밋하고 계속할 수 없음: 저장소 frontend/);
    git(wtOf(fx, 'frontend'), 'checkout', '-q', `flow/${id}`);
    await recheck(fx, id, blocked.visit, 'T1');
    const last = await strayOf(fx, id, 'T1', blocked.visit);
    await accept(fx, id, last.visit, 'T1');
    await done(fx, id);
    assert.deepEqual(fx.look(id, 'frontend').commits, ['flow: 확인한 변경 (T1 뒤에 발견)']);
  });

  test('what is staged after the last look is not committed with it, and is asked about next', async (t) => {
    const fx = setupMulti(t, { defs: [defOf('parallel')] });
    fx.agent.script = script([['backend']], { T1: () => put(wtOf(fx, 'frontend'), 'shown.txt', 'shown\n') });
    fx.at('before', 'commitTree', () => {
      put(wtOf(fx, 'frontend'), 'shown.txt', 'other\n');
      put(wtOf(fx, 'frontend'), 'sneaked.txt', 'sneaked\n');
      git(wtOf(fx, 'frontend'), 'add', '-A');
    });
    const { id } = await fx.start({ defId: 'parallel' });
    const first = await strayOf(fx, id, 'T1');
    await accept(fx, id, first.visit, 'T1');
    const second = await strayOf(fx, id, 'T1', first.visit);
    const frontend = wtOf(fx, 'frontend');
    assert.deepEqual(partsOf(frontend), [first.repos[0].tree, first.repos[0].head]);
    assert.equal(fx.repo(id, 'frontend').confirmedHead, git(frontend, 'rev-parse', 'HEAD'));
    assert.deepEqual(second.repos[0].files, [{ change: 'changed', path: 'shown.txt' }, { change: 'added', path: 'sneaked.txt' }]);
    assert.deepEqual([fs.readFileSync(path.join(frontend, 'shown.txt'), 'utf8'), git(frontend, 'diff', '--cached', '--name-only')], ['other\n', '']);
    await accept(fx, id, second.visit, 'T1');
    await done(fx, id);
  });

  for (const reverted of [false, true]) {
    test(`staged content that is in no file is not lost by an approval${reverted ? ', even with the file as it was' : ''}`, async (t) => {
      const fx = setupMulti(t, { defs: [defOf('parallel')] });
      fx.agent.script = script([['backend']], {
        T1: () => {
          const frontend = wtOf(fx, 'frontend');
          put(frontend, 'README.md', 'staged\n');
          git(frontend, 'add', 'README.md');
          put(frontend, 'README.md', reverted ? 'base\n' : 'newer\n');
        },
      });
      const { id } = await fx.start({ defId: 'parallel' });
      const first = await strayOf(fx, id, 'T1');
      const frontend = wtOf(fx, 'frontend');
      assert.match(first.repos[0].blocked!, /저장소 frontend: 스테이징한 내용이 .*README\.md/);
      assert.equal(first.repos[0].fileCount, reverted ? 0 : 1);
      await assert.rejects(accept(fx, id, first.visit, 'T1'), /커밋하고 계속할 수 없음/);
      assert.equal(git(frontend, 'show', ':README.md'), 'staged');

      git(frontend, 'add', 'README.md');
      await recheck(fx, id, first.visit, 'T1');
      if (!reverted) await accept(fx, id, (await strayOf(fx, id, 'T1', first.visit)).visit, 'T1');
      await done(fx, id);
      assert.equal(git(frontend, 'show', 'HEAD:README.md'), reverted ? 'base' : 'newer');
    });
  }

  test('content staged and changed again after the commit stays staged, and the approval ends once it is dealt with', async (t) => {
    const fx = setupMulti(t, { defs: [defOf('parallel')] });
    fx.agent.script = script([['backend']], { T1: () => put(wtOf(fx, 'frontend'), 'shown.txt', 'shown\n') });
    fx.at('after', 'commitTree', () => {
      put(wtOf(fx, 'frontend'), 'README.md', 'staged\n');
      git(wtOf(fx, 'frontend'), 'add', 'README.md');
      put(wtOf(fx, 'frontend'), 'README.md', 'base\n');
    });
    const { id } = await fx.start({ defId: 'parallel' });
    await accept(fx, id, (await strayOf(fx, id, 'T1')).visit, 'T1');
    const failed = await fx.until(id, (r) => taskIn(r, 'T1').pause?.kind === 'failure', 60_000);
    assert.match(JSON.stringify(taskIn(failed, 'T1').pause), /스테이징한 내용이 .*README\.md/);
    const frontend = wtOf(fx, 'frontend');
    assert.equal(git(frontend, 'show', ':README.md'), 'staged');
    git(frontend, 'add', 'README.md');
    await fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: taskIn(failed, 'T1').pause!.visit });
    await done(fx, id);
    assert.deepEqual([fx.look(id, 'frontend').commits, fx.look(id, 'frontend').status], [['flow: 확인한 변경 (T1 뒤에 발견)'], []]);
  });

  test('a commit that moves the branch after the last look refuses the one of the hub', async (t) => {
    const fx = setupMulti(t, { defs: [defOf('parallel')] });
    fx.agent.script = script([['backend']], { T1: () => put(wtOf(fx, 'frontend'), 'shown.txt', 'shown\n') });
    let moved = '';
    fx.at('before', 'commitTree', () => { moved = commitFile(wtOf(fx, 'frontend'), 'moved.txt', 'moved\n'); });
    const { id } = await fx.start({ defId: 'parallel' });
    const first = await strayOf(fx, id, 'T1');
    await accept(fx, id, first.visit, 'T1');
    const second = await strayOf(fx, id, 'T1', first.visit);
    assert.deepEqual([second.repos[0].head, second.repos[0].commits.map(({ hash }) => hash)], [moved, [moved]]);
    assert.equal(fx.repo(id, 'frontend').confirmedHead, fx.repo(id, 'frontend').baseCommit);
  });

  const MOMENTS: Array<{ name: string; commit: boolean; dieAt: (fx: MultiFixture) => void }> = [
    { name: 'new commits, right after the answer was saved', commit: true, dieAt: (fx) => fx.atSave('after', (r) => r.steps.implement.strayAnswers?.length === 1, fx.die) },
    { name: 'new commits, before they were saved as confirmed', commit: true, dieAt: (fx) => fx.atSave('before', (r) => r.steps.implement.strayAnswers?.length === 0, fx.die) },
    { name: 'new commits, right after they were saved as confirmed', commit: true, dieAt: (fx) => fx.atSave('after', (r) => r.steps.implement.strayAnswers?.length === 0, fx.die) },
    { name: 'uncommitted files, before the commit', commit: false, dieAt: (fx) => fx.at('before', 'commitTree', fx.die) },
    { name: 'uncommitted files, between the commit and the index', commit: false, dieAt: (fx) => fx.at('after', 'commitTree', fx.die) },
    { name: 'uncommitted files, before the commit was saved', commit: false, dieAt: (fx) => fx.at('after', 'matchIndex', fx.die) },
  ];
  for (const { name, commit, dieAt } of MOMENTS) {
    test(`a hub that dies on an approval does not ask again: ${name}`, async (t) => {
      const fx = setupMulti(t, { defs: [defOf('parallel')] });
      const specs: Spec[] = [['backend']];
      fx.agent.script = script(specs, {
        T1: () => (commit ? commitFile(wtOf(fx, 'frontend'), 'own.txt', 'own\n', 'own commit') : put(wtOf(fx, 'frontend'), 'own.txt', 'own\n')),
      });
      const { id } = await fx.start({ defId: 'parallel' });
      const { visit, repos: [stray] } = await strayOf(fx, id, 'T1');
      let died = false;
      const die = fx.die;
      dieAt({ ...fx, die: () => { die(); died = true; } });
      await accept(fx, id, visit, 'T1').catch(() => {});
      await fx.waitFor(() => died, 60_000);

      const next = restartMulti(t, fx);
      next.agent.script = script(specs);
      await next.engine.recover();
      if (next.get(id).steps.implement.pause) await next.engine.resolve(id, 'implement', 'retry');
      const run = await next.until(id, (r) => r.status === 'done' || pauseAt(r) !== undefined || pauseAt(r, 'T1') !== undefined, 60_000);
      assert.equal(run.status, 'done', JSON.stringify(run.steps.implement));
      const { commits, status, head, worktree } = next.look(id, 'frontend');
      assert.deepEqual([commits, status], [[commit ? 'own commit' : 'flow: 확인한 변경 (T1 뒤에 발견)'], []]);
      assert.deepEqual([partsOf(worktree)[0], next.repo(id, 'frontend').confirmedHead], [stray.tree, head]);
      assert.equal(next.agent.calls.length, 0);
    });
  }

  test('an approval that cannot be carried out stays for the next try and goes on holding the repository', async (t) => {
    const fx = setupMulti(t, { defs: [defOf('parallel')] });
    const gate = deferred();
    fx.agent.script = script([['backend'], ['frontend']], { T1: () => put(wtOf(fx, 'frontend'), 'own.txt', 'own\n'), T2: () => gate.promise });
    const { id } = await fx.start({ defId: 'parallel' });
    const { visit } = await strayOf(fx, id, 'T1');
    fx.at('before', 'commitTree', () => { throw new Error('디스크 오류'); });
    await accept(fx, id, visit, 'T1');
    const failed = await fx.until(id, (r) => taskIn(r, 'T1').pause?.kind === 'failure', 60_000);
    assert.match(JSON.stringify(taskIn(failed, 'T1').pause), /저장소 frontend: 확인한 변경을 처리하지 못함: 디스크 오류/);
    gate.resolve();
    const waiting = await fx.until(id, (r) => r.steps.implement.status === 'awaiting', 60_000);
    assert.equal(taskIn(waiting, 'T2').status, 'merge_wait');
    await fx.engine.resolve(id, 'implement', 'retry', { taskId: 'T1', visit: taskIn(waiting, 'T1').pause!.visit });
    await done(fx, id);
    assert.equal(callsOf(fx, 'implement').length, 2);
  });

  test('changes that come after the last merge stop the step before it ends', async (t) => {
    const fx = setupMulti(t, { defs: [defOf('parallel')] });
    fx.agent.script = script([['backend']]);
    fx.at('after', 'removeTaskWorktree', () => put(wtOf(fx, 'backend'), 'late.txt', 'late\n'));
    const { id } = await fx.start({ defId: 'parallel' });
    const stop = await strayOf(fx, id);
    assert.deepEqual([stop.foundBy, stop.running, stop.repos.map(({ repoId }) => repoId)], [undefined, [], ['backend']]);
    await assert.rejects(fx.engine.resolve(id, 'implement', 'skip', { visit: stop.visit }), /실패·복구 정지에서만/);
    await accept(fx, id, stop.visit);
    await done(fx, id);
    assert.deepEqual([fx.look(id, 'backend').commits.at(-1), callsOf(fx, 'implement').length], ['flow: 확인한 변경', 1]);
  });
});

describe('changes outside the tasks of a sequential implementation', { concurrency: 4 }, () => {
  test('they stop the step after the task, whose review is not called again', async (t) => {
    const fx = setupMulti(t, { repoIds: REPOS, defs: [defOf('sequential', { taskReview: { reviewers: [[{ ...CODEX_M }]] } })] });
    fx.agent.script = script([['backend'], ['frontend']], {
      T1: () => {
        put(wtOf(fx, 'frontend'), 'one.txt', '1\n');
        put(wtOf(fx, 'portal'), 'two.txt', '2\n');
      },
    });
    const { id } = await fx.start({ defId: 'sequential' });
    const first = await strayOf(fx, id);
    assert.deepEqual([first.foundBy, first.running, first.repos.map(({ repoId }) => repoId)], ['T1', [], ['frontend', 'portal']]);
    assert.deepEqual([fx.get(id).steps.implement.tasksDone, callsOf(fx, 'review').length], [['T1'], 1]);

    fs.rmSync(path.join(wtOf(fx, 'portal'), 'two.txt'));
    await recheck(fx, id, first.visit);
    const second = await strayOf(fx, id, undefined, first.visit);
    assert.deepEqual([second.foundBy, second.repos.map(({ repoId }) => repoId)], ['T1', ['frontend']]);
    await accept(fx, id, second.visit);
    await done(fx, id);
    assert.deepEqual(fx.look(id, 'frontend').commits, ['flow: 확인한 변경 (T1 뒤에 발견)', 'flow: T2 작업 2']);
    assert.deepEqual([fx.look(id, 'portal').commits, callsOf(fx, 'implement').length, callsOf(fx, 'review').length], [[], 2, 2]);
  });

  test('a hub that dies once the task is recorded finds them before the next one takes them for its own', async (t) => {
    const fx = setupMulti(t, { defs: [defOf('sequential')] });
    const specs: Spec[] = [['backend'], ['frontend']];
    fx.agent.script = script(specs, { T1: () => put(wtOf(fx, 'frontend'), 'one.txt', '1\n') });
    let died = false;
    fx.atSave('after', (r) => r.steps.implement.tasksDone.length === 1, () => { fx.die(); died = true; });
    const { id } = await fx.start({ defId: 'sequential' });
    await fx.waitFor(() => died, 60_000);
    const next = restartMulti(t, fx);
    next.agent.script = script(specs);
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    const stop = await strayOf(next, id, undefined, next.get(id).pauseSeq - 1);
    assert.deepEqual([stop.foundBy, stop.repos.map(({ repoId }) => repoId), next.agent.calls.length], [undefined, ['frontend'], 0]);
    await accept(next, id, stop.visit);
    await done(next, id);
  });

  test('a call of the plan that was sent back does not stand for one of the new plan', async (t) => {
    const check = { id: 'check', kind: 'approve' as const, approve: { reworkTo: 'plan' } };
    const fx = setupMulti(t, { defs: [linearDef('replanned', [...defOf('sequential').nodes, check], [['check', 'plan']])] });
    const specs: Spec[] = [['backend'], ['frontend']];
    fx.agent.script = script(specs);
    const { id } = await fx.start({ defId: 'replanned' });
    const pause = (await fx.until(id, (r) => r.steps.check.pause !== undefined, 60_000)).steps.check.pause!;
    assert.ok(pause.kind === 'approve');
    assert.deepEqual(fx.get(id).steps.implement.attempts.map(({ taskId }) => taskId), ['T1', 'T2']);

    fx.agent.script = script(specs, { T1: () => put(wtOf(fx, 'frontend'), 'one.txt', '1\n') });
    let died = false;
    fx.atSave('after', (r) => r.steps.implement.tasksDone.length === 1, () => { fx.die(); died = true; });
    await fx.engine.decide(id, { nodeId: 'check', visit: pause.visit, artifactVersion: pause.artifactVersion, action: 'reject', comment: '계획을 다시' });
    await fx.waitFor(() => died, 60_000);

    const next = restartMulti(t, fx);
    next.agent.script = script(specs);
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    const run = await next.until(id, (r) => r.steps.implement.pause !== undefined || r.steps.implement.status === 'done', 60_000);
    const stop = run.steps.implement.pause;
    assert.ok(stop?.kind === 'stray_changes', JSON.stringify(run.steps.implement.status));
    assert.deepEqual([stop.repos.map(({ repoId }) => repoId), next.agent.calls.length], [['frontend'], 0]);
    await accept(next, id, stop.visit);
    await next.until(id, (r) => r.steps.implement.status === 'done', 60_000);
    assert.ok(next.look(id, 'frontend').commits.includes('flow: 확인한 변경'));
  });

  test('a run over one repository is not looked at', async (t) => {
    const fx = setupMulti(t, { repoIds: ['backend'], defs: [defOf('sequential'), defOf('parallel')] });
    fx.agent.script = script([[''], ['']]);
    for (const defId of ['sequential', 'parallel']) {
      const { id } = await fx.start({ defId });
      const run = await done(fx, id);
      assert.equal(run.repos, undefined);
    }
    assert.deepEqual(['readChanges', 'commitParts', 'branchCommits', 'commitTree', 'matchIndex'].map((op) => count(fx, op)), [0, 0, 0, 0, 0]);
  });
});
