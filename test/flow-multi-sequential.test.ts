// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest } from '../src/flow/agents.js';
import { BRIEF_HEAD, REVIEW_DIFF_LIMIT } from '../src/flow/steps.js';
import type { FlowDefinition, FlowRun, ImplementSetup, StepNode } from '../src/flow/types.js';
import { linearDef, ticketOf, type Role, type Script } from './helpers/flow-engine-fixture.js';
import { commitFile, git, restartMulti, setupMulti, type MultiFixture } from './helpers/flow-multi-fixture.js';

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const GEMINI_M = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } as const;
const REVIEWED: Partial<ImplementSetup> = { taskReview: { reviewers: [[{ ...CODEX_M }]] } };

const defOf = (implement: Partial<ImplementSetup> = {}, node: Partial<StepNode> = {}, plan = true): FlowDefinition => linearDef('sequential', [
  { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan } },
  { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], ...node, implement: { mode: 'sequential', ...implement } },
]);

const planOf = (repos: string[]) => ['# 계획', ...repos.flatMap((repo, i) => [
  `### T${i + 1}: 작업 ${i + 1}`, `본문 ${i + 1}`, `저장소: ${repo}`, '의존: 없음', '파일: src/a.ts', '완료 조건: 끝남',
])].join('\n');

const put = (folder: string, file: string, text: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  fs.writeFileSync(path.join(folder, file), text);
};
const taskOf = (req: AgentRequest) => /^# 작업 (T\d+):/m.exec(req.brief)?.[1];
const callsOf = (fx: MultiFixture, role: Role) => fx.agent.calls.filter((_req, i) => fx.agent.roles()[i] === role);
const REJECT = { structured: { verdict: 'reject', findings: [{ severity: 'important', title: '빠짐', detail: '고쳐라', file: null }] } };

/** Each implementation writes <task>.txt in the folder it was called in, unless work does something else. */
const script = (repos: string[], work: Script = () => undefined): Script => (req, role, index) => {
  if (role === 'plan') return { text: planOf(repos) };
  if (role === 'implement') put(req.cwd, `${taskOf(req)}.txt`, `${taskOf(req)}\n`);
  return work(req, role, index);
};

const start = (fx: MultiFixture, repoIds?: string[]) => fx.start({ defId: 'sequential', ...(repoIds && { repoIds }) });
const done = (fx: MultiFixture, runId: string) => fx.until(runId, (r) => r.status === 'done', 60_000);

async function stopError(fx: MultiFixture, runId: string, permission = true): Promise<string> {
  await fx.until(runId, (r) => r.steps.implement.pause !== undefined, 60_000);
  const pause = fx.pause(runId);
  assert.ok(pause.kind === 'failure', JSON.stringify(pause));
  assert.equal(pause.permission === true, permission, pause.error);
  return pause.error;
}

const attemptOf = (run: FlowRun, taskId: string, role = 'implement') => run.steps.implement.attempts.findLast((a) => a.taskId === taskId && a.role === role)!;

describe('sequential implementation over several repositories', { concurrency: 4 }, () => {
  test('tasks alternate between the repositories: each commits to its own only, and reads what the others left', async (t) => {
    const fx = setupMulti(t, {
      defs: [defOf({
        ...REVIEWED,
        helpers: [{ when: [[{ kind: 'files', op: 'gte', value: 1 }]], roles: [{ ...GEMINI_M }], task: '살펴보기' }],
        askable: [{ name: 'design', roles: [{ ...CODEX_M }], about: '설계' }],
      })],
    });
    let seen: string | undefined;
    fx.agent.script = script(['backend', 'frontend', 'backend', 'frontend'], async (req, role) => {
      if (role !== 'implement') return undefined;
      if (taskOf(req) === 'T2') {
        const backend = /^- backend: (.+)$/m.exec(req.brief)![1];
        seen = fs.readFileSync(path.join(backend, 'T1.txt'), 'utf8');
        const answer = await fx.engine.ask({ ticket: ticketOf(req)!, helper: 'design', brief: '이름은?' }, new AbortController().signal);
        assert.equal(answer.ok, true);
      }
      return undefined;
    });
    const { id } = await start(fx);
    const run = await done(fx, id);
    const root = run.worktree!;
    const [backend, frontend] = ['backend', 'frontend'].map((repoId) => fx.look(id, repoId));

    assert.deepEqual([backend.commits, frontend.commits], [['flow: T1 작업 1', 'flow: T3 작업 3'], ['flow: T2 작업 2', 'flow: T4 작업 4']]);
    assert.deepEqual([backend.status, frontend.status], [[], []]);
    assert.deepEqual([fx.repo(id, 'backend').confirmedHead, fx.repo(id, 'frontend').confirmedHead], [backend.head, frontend.head]);
    assert.equal(seen, 'T1\n');
    for (const repoId of ['backend', 'frontend']) assert.equal(git(fx.paths[repoId], 'status', '--porcelain'), '');

    const folders: Record<string, string> = { backend: backend.worktree, frontend: frontend.worktree };
    const owner: Record<string, string> = { T1: 'backend', T2: 'frontend', T3: 'backend', T4: 'frontend' };
    const work = run.steps.implement.attempts;
    assert.deepEqual([...new Set(work.map(({ role }) => role))].sort(), ['helper', 'implement', 'review']);
    for (const a of work) assert.equal(a.repoId, owner[a.taskId!], `${a.taskId} ${a.role}`);
    for (const role of ['implement', 'review', 'helper'] as const) {
      const calls = callsOf(fx, role);
      // T2 also asks a helper from inside its call, whose brief names no task.
      assert.equal(calls.length, role === 'helper' ? 5 : 4);
      for (const req of calls) {
        const repoId = owner[taskOf(req) ?? 'T2'];
        assert.equal(req.cwd, folders[repoId]);
        assert.deepEqual(req.readDirs.slice(1), role === 'implement' ? [] : [root]);
        const other = repoId === 'backend' ? 'frontend' : 'backend';
        assert.ok(req.brief.includes(`이 작업의 저장소는 ${repoId}이고`), req.brief);
        assert.ok(req.brief.includes(`- ${other}: ${folders[other]}\n다른 저장소는 읽기만 한다.`), req.brief);
      }
    }
    const summary = fx.readDoc(run.artifacts.findLast(({ nodeId }) => nodeId === 'implement')!.file);
    assert.ok(summary.includes(`- T2 작업 2 (저장소 frontend): 완료, 커밋 ${attemptOf(run, 'T2').checkpoint.commits[0].slice(0, 12)}\n`), summary);
  });

  test('a branch the AI changed is not committed to, and the retry begins at the commit', async (t) => {
    const fx = setupMulti(t, { defs: [defOf({}, { onFail: { mode: 'retry', times: 3 } })] });
    fx.agent.script = script(['backend', 'frontend'], (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T2') git(req.cwd, 'checkout', '-q', '-b', 'elsewhere');
      return undefined;
    });
    const { id } = await start(fx);
    const error = await stopError(fx, id);
    assert.match(error, /저장소 frontend: 다른 브랜치를 쓰고 있음/);
    const { worktree, commits } = fx.look(id, 'frontend');
    const stopped = attemptOf(fx.get(id), 'T2');
    assert.deepEqual([stopped.pendingCommit, stopped.outcome, stopped.checkpoint.commits, commits], ['flow: T2 작업 2', 'failed', [], []]);
    assert.equal(git(worktree, 'rev-parse', 'elsewhere'), fx.repo(id, 'frontend').baseCommit);

    const calls = fx.agent.calls.length;
    await fx.engine.resolve(id, 'implement', 'retry');
    await stopError(fx, id);
    git(worktree, 'checkout', '-q', `flow/${id}`);
    await fx.engine.resolve(id, 'implement', 'retry');
    const run = await done(fx, id);
    assert.equal(fx.agent.calls.length, calls);
    assert.deepEqual(fx.look(id, 'frontend').commits, ['flow: T2 작업 2']);
    const ended = attemptOf(run, 'T2');
    assert.deepEqual([ended.pendingCommit, ended.outcome, ended.checkpoint.commits], [undefined, 'completed', [fx.repo(id, 'frontend').confirmedHead]]);
  });

  test('a worktree that lost its .git leaves the repository around it alone', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    let around = '';
    fx.agent.script = script(['backend', 'frontend'], (req, role) => {
      if (role !== 'implement' || taskOf(req) !== 'T1') return undefined;
      const root = path.dirname(req.cwd);
      git(root, 'init', '-q');
      git(root, 'config', 'user.name', 'Flow test');
      git(root, 'config', 'user.email', 'flow-test@example.invalid');
      around = commitFile(root, 'around.txt', 'around\n');
      fs.renameSync(path.join(req.cwd, '.git'), path.join(fx.root, 'saved.git'));
      return undefined;
    });
    const { id } = await start(fx);
    assert.match(await stopError(fx, id), /저장소 backend: git 연결이 끊김/);
    const root = fx.location(id).worktree;
    assert.equal(git(root, 'rev-parse', 'HEAD'), around);
    assert.equal(git(root, 'diff', '--cached', '--name-only'), '');
    assert.deepEqual([fx.look(id, 'backend').commits, fx.look(id, 'frontend').commits], [[], []]);

    fs.renameSync(path.join(fx.root, 'saved.git'), path.join(fx.look(id, 'backend').worktree, '.git'));
    await fx.engine.resolve(id, 'implement', 'retry');
    await done(fx, id);
    assert.deepEqual([fx.look(id, 'backend').commits, fx.look(id, 'frontend').commits], [['flow: T1 작업 1'], ['flow: T2 작업 2']]);
    assert.equal(git(root, 'rev-parse', 'HEAD'), around);
  });

  test('a run branch that no longer goes on from the recorded commit is not committed to', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script(['backend', 'backend'], (req, role) => {
      if (role === 'implement' && taskOf(req) === 'T2') git(req.cwd, 'reset', '-q', '--soft', 'HEAD~1');
      return undefined;
    });
    const { id } = await start(fx);
    assert.match(await stopError(fx, id), /저장소 backend: 실행 브랜치가 마지막으로 기록한 커밋\([0-9a-f]{12}\)에서 이어지지 않음/);
    const recorded = attemptOf(fx.get(id), 'T1').checkpoint.commits;
    assert.deepEqual([fx.repo(id, 'backend').confirmedHead, fx.look(id, 'backend').commits], [recorded[0], []]);
    git(fx.look(id, 'backend').worktree, 'reset', '-q', '--soft', recorded[0]);
    await fx.engine.resolve(id, 'implement', 'retry');
    await done(fx, id);
    assert.deepEqual(fx.look(id, 'backend').commits, ['flow: T1 작업 1', 'flow: T2 작업 2']);
  });

  test('a branch changed between the check and the commit is found after it, and nothing is recorded', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script(['backend']);
    fx.at('before', 'commitAll', (() => git(fx.look(fx.store.list()[0].id, 'backend').worktree, 'checkout', '-q', '-b', 'elsewhere')));
    const { id } = await start(fx);
    assert.match(await stopError(fx, id), /저장소 backend: 다른 브랜치를 쓰고 있음/);
    const { worktree, commits } = fx.look(id, 'backend');
    const { baseCommit, confirmedHead } = fx.repo(id, 'backend');
    assert.deepEqual([commits, confirmedHead, attemptOf(fx.get(id), 'T1').checkpoint.commits], [[], baseCommit, []]);

    git(worktree, 'checkout', '-q', `flow/${id}`);
    git(worktree, 'merge', '-q', '--ff-only', 'elsewhere');
    await fx.engine.resolve(id, 'implement', 'retry');
    const run = await done(fx, id);
    assert.deepEqual(attemptOf(run, 'T1').checkpoint.commits, [fx.look(id, 'backend').head]);
    assert.equal(callsOf(fx, 'implement').length, 1);
  });

  test('a branch changed after the step began stops the next call before it is made', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script(['backend', 'frontend']);
    fx.atSave('after', (r) => r.steps.implement.tasksDone.length === 1, () => git(fx.look(fx.store.list()[0].id, 'frontend').worktree, 'checkout', '-q', '--detach'));
    const { id } = await start(fx);
    assert.match(await stopError(fx, id), /저장소 frontend: 브랜치에 붙어 있지 않음/);
    assert.deepEqual(callsOf(fx, 'implement').map(taskOf), ['T1']);
  });

  test('commits the AI made itself are recorded, and a hub that died after the commit neither calls nor commits again', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script(['backend', 'frontend'], (req, role) => {
      if (role === 'implement') commitFile(req.cwd, 'own.txt', 'own\n', 'own commit');
      if (role === 'implement') put(req.cwd, 'rest.txt', 'rest\n');
      return undefined;
    });
    fx.at('after', 'commitAll', fx.die, (_worktree, message) => message.includes('T2'));
    const { id } = await start(fx);
    await fx.waitFor(() => fx.calls.some(({ op, args }) => op === 'commitAll' && String(args[1]).includes('T2')), 60_000);
    await fx.waitFor(() => fx.look(id, 'frontend').commits.length === 2, 60_000);

    const next = restartMulti(t, fx);
    await next.engine.recover();
    assert.equal(next.pause(id).kind, 'recovery');
    await next.engine.resolve(id, 'implement', 'retry');
    const run = await done(next, id);
    assert.equal(next.agent.calls.length, 0);
    for (const [taskId, repoId] of [['T1', 'backend'], ['T2', 'frontend']]) {
      const { commits, head, worktree } = next.look(id, repoId);
      assert.deepEqual(commits, ['own commit', `flow: ${taskId} 작업 ${taskId.slice(1)}`]);
      assert.deepEqual(attemptOf(run, taskId).checkpoint.commits, git(worktree, 'log', '--reverse', '--format=%H', `${next.repo(id, repoId).baseCommit}..HEAD`).split('\n'));
      assert.equal(next.repo(id, repoId).confirmedHead, head);
    }
  });

  test('a restart names the repositories with something left and a locked one, and tells a task of its own only', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    const repos = ['backend', 'frontend', 'backend'];
    fx.agent.script = script(repos, async (req, role) => {
      if (role !== 'implement' || taskOf(req) !== 'T2') return undefined;
      put(path.join(path.dirname(req.cwd), 'backend'), 'stray.txt', 'stray\n');
      fx.die();
      return new Promise(() => {});
    });
    const { id } = await start(fx);
    await fx.waitFor(() => callsOf(fx, 'implement').length === 2 && fs.existsSync(path.join(fx.look(id, 'backend').worktree, 'stray.txt')), 60_000);
    const lock = path.join(git(fx.look(id, 'frontend').worktree, 'rev-parse', '--absolute-git-dir'), 'index.lock');

    const next = restartMulti(t, fx);
    next.agent.script = script(repos);
    // The dead hub saved no handle of its call.
    next.store.update(id, (r) => { r.steps.implement.attempts.at(-1)!.termination = 'confirmed'; });
    fs.writeFileSync(lock, '');
    await next.engine.recover();
    const pause = next.pause(id);
    assert.ok(pause.kind === 'recovery');
    assert.match(pause.reason, /저장소 backend: worktree에 커밋되지 않은 변경이 있음/);
    assert.match(pause.reason, /저장소 frontend: worktree에 커밋되지 않은 변경이 있음/);
    assert.match(next.get(id).steps.implement.retryBlockedReason!, /^저장소 frontend: worktree에 index\.lock이 남아 있음: /);

    fs.rmSync(lock);
    await next.engine.resolve(id, 'implement', 'recheck');
    await next.engine.resolve(id, 'implement', 'retry');
    await done(next, id);
    const [second, third] = callsOf(next, 'implement');
    assert.match(second.brief, /# 이전 시도가 남긴 상태\n저장소 frontend:\n커밋되지 않은 변경이 남아 있다\./);
    assert.match(third.brief, /# 이전 시도가 남긴 상태\n저장소 backend:\n/);
    assert.ok(!second.brief.includes('저장소 backend:\n') && !third.brief.includes('저장소 frontend:\n'));
  });

  test('a rejected task is fixed and checked again in its repository', async (t) => {
    const fx = setupMulti(t, { defs: [defOf({ taskReview: { reviewers: [[{ ...CODEX_M }]], fixRounds: [{ upTo: 2, by: [{ ...GEMINI_M }] }], maxRework: 2 } })] });
    let reviews = 0;
    fx.agent.script = script(['backend', 'frontend'], (req, role) => {
      if (role === 'fix') put(req.cwd, 'fixed.txt', 'fixed\n');
      return role === 'review' && taskOf(req) === 'T2' && ++reviews === 1 ? REJECT : undefined;
    });
    const { id } = await start(fx);
    const run = await done(fx, id);
    const { worktree, commits } = fx.look(id, 'frontend');
    assert.deepEqual([commits, fx.look(id, 'backend').commits], [['flow: T2 작업 2', 'fix: review round 1'], ['flow: T1 작업 1']]);
    const [fix] = callsOf(fx, 'fix');
    assert.deepEqual([fix.cwd, fix.threadRef], [worktree, undefined]);
    assert.ok(fix.brief.includes(`- backend: ${fx.look(id, 'backend').worktree}`));
    const again = callsOf(fx, 'review').at(-1)!;
    assert.ok(again.brief.includes('fixed.txt') && !again.brief.includes('T2.txt'), again.brief);
    assert.deepEqual([attemptOf(run, 'T2', 'fix').repoId, attemptOf(run, 'T2', 'fix').checkpoint.commits], ['frontend', [fx.repo(id, 'frontend').confirmedHead]]);
  });

  test('reviewers get a change past the limit whole, in a file that goes once all of them are done', async (t) => {
    const fx = setupMulti(t, { defs: [defOf({ taskReview: { reviewers: [[{ ...CODEX_M }], [{ ...CLAUDE_M }]] } })] });
    const old = Array.from({ length: 3000 }, (_, i) => `old line ${i}`).join('\n');
    commitFile(fx.paths.backend, 'z-old.txt', `${old}\n`);
    const read: Array<{ req: AgentRequest; text: string }> = [];
    const kept: boolean[] = [];
    let failed = false;
    fx.agent.script = script(['backend'], async (req, role) => {
      if (role === 'implement') {
        put(req.cwd, 'a-new.txt', `${'x'.repeat(REVIEW_DIFF_LIMIT)}\nlast new line\n`);
        put(req.cwd, 'image.bin', Buffer.from([0, 1, 2, 3, 0, 255]));
        fs.rmSync(path.join(req.cwd, 'z-old.txt'));
      }
      if (role !== 'review') return undefined;
      const file = /^(.+\.diff)$/m.exec(req.brief)![1];
      read.push({ req, text: fs.readFileSync(file, 'utf8') });
      if (req.ai === 'codex') return undefined;
      // The other reviewer has answered by now.
      await fx.until(fx.store.list()[0].id, (r) => r.steps.implement.reviewRounds?.T1.results[0] !== null);
      kept.push(fs.existsSync(file));
      if (failed) return undefined;
      failed = true;
      return { status: 'failed', text: null, error: '끊김' };
    });
    const { id } = await start(fx);
    const folder = path.join(fx.runDir, id, 'review.implement.T1');
    assert.match(await stopError(fx, id, false), /끊김/);
    assert.equal(fs.existsSync(folder), false);

    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'left.diff'), 'of a hub that died');
    await fx.engine.resolve(id, 'implement', 'retry');
    const run = await done(fx, id);
    assert.equal(fs.existsSync(folder), false);
    assert.deepEqual([read.length, kept], [3, [true, true]]);
    for (const { req, text } of read) {
      assert.deepEqual(req.readDirs.slice(1), [run.worktree, folder]);
      assert.ok(!req.brief.includes('last new line') && !req.brief.includes('git diff'));
      assert.ok(text.includes('+last new line') && text.includes('-old line 0\n') && text.includes('-old line 2999\n'));
      assert.ok(text.includes('Binary files /dev/null and b/image.bin differ') && !text.includes('GIT binary patch'));
    }
  });

  test('a review does not begin on a cut change whose file cannot be made', async (t) => {
    const fx = setupMulti(t, { defs: [defOf(REVIEWED)] });
    fx.agent.script = script(['backend'], (req, role) => {
      if (role === 'implement') put(req.cwd, 'big.txt', 'x'.repeat(REVIEW_DIFF_LIMIT + 1));
      return undefined;
    });
    fx.at('before', 'writeDiff', () => { throw new Error('디스크가 가득 참'); });
    const { id } = await start(fx);
    assert.match(await stopError(fx, id, false), /리뷰용 변경 파일을 만들지 못함: 디스크가 가득 참/);
    assert.equal(callsOf(fx, 'review').length, 0);
    assert.equal(fs.existsSync(path.join(fx.runDir, id, 'review.implement.T1')), false);
    await fx.engine.resolve(id, 'implement', 'retry');
    await done(fx, id);
    assert.equal(callsOf(fx, 'review').length, 1);
  });

  test('work on all repositories at once, and in parallel, is still refused', async (t) => {
    const cannot = /^단계 "implement": 여러 저장소 실행에서는 아직 할 수 없음$/;
    const parallel = setupMulti(t, { defs: [defOf({ mode: 'parallel' })] });
    parallel.agent.script = script(['backend', 'frontend']);
    assert.match(await stopError(parallel, (await start(parallel)).id), cannot);
    const planless = setupMulti(t, { defs: [defOf({}, {}, false)] });
    assert.match(await stopError(planless, (await start(planless)).id), cannot);

    // A rejection of the finished work comes back as one fix of everything.
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script(['backend', 'frontend']);
    fx.at('before', 'snapshotRepo', () => { throw new Error('끊김'); }, () => fx.store.list()[0].steps.implement.tasksDone.length === 2);
    const { id } = await start(fx);
    await stopError(fx, id, false);
    fx.store.update(id, (r) => {
      r.decisions.push({ nodeId: 'implement', visit: 0, action: 'reject', comment: '다시', reworkTo: 'implement', active: true, at: 1 });
    });
    const calls = fx.agent.calls.length;
    await fx.engine.resolve(id, 'implement', 'retry');
    assert.match(await stopError(fx, id), cannot);
    assert.equal(fx.agent.calls.length, calls);
  });

  test('a run over one repository records and is told nothing of this', async (t) => {
    const fx = setupMulti(t, { defs: [defOf(REVIEWED)] });
    fx.agent.script = (req, role) => {
      if (role === 'plan') return { text: planOf(['backend']).replace('저장소: backend\n', '') };
      if (role === 'implement') put(req.cwd, 'big.txt', 'x'.repeat(REVIEW_DIFF_LIMIT + 1));
      return undefined;
    };
    const { id } = await start(fx, ['backend']);
    const run = await done(fx, id);
    assert.equal(run.steps.implement.attempts.length, 2);
    for (const a of run.steps.implement.attempts) assert.equal('repoId' in a, false);
    const [review] = callsOf(fx, 'review');
    assert.deepEqual([review.readDirs, review.cwd], [[run.docDirPath], run.worktree]);
    assert.ok(review.brief.startsWith(`${BRIEF_HEAD.review}\n\n# 작업별 리뷰\n이 작업 하나의 변경만 본다.\n\n# 작업 T1`));
    assert.ok(review.brief.includes('\ngit diff --binary --no-ext-diff --no-textconv '));
    assert.equal(fx.agent.calls.some(({ brief }) => brief.includes('# 작업 저장소')), false);
  });
});
