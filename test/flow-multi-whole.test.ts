// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { flowCard } from '../src/flow/card.js';
import { BRIEF_HEAD, REVIEW_DIFF_LIMIT } from '../src/flow/steps.js';
import type { FlowDefinition, FlowRun, ImplementSetup, StepNode } from '../src/flow/types.js';
import { linearDef, ticketOf, type Role, type Script } from './helpers/flow-engine-fixture.js';
import { commitFile, git, restartMulti, setupMulti, type MultiFixture } from './helpers/flow-multi-fixture.js';

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const ALL = ['backend', 'frontend', 'portal'];
const MESSAGE = 'flow: T1 전체 작업';

/** Design, then one implementation over all repositories, then an approval that can send it back */
const defOf = (implement: Partial<ImplementSetup> = {}, node: Partial<StepNode> = {}, plan = false): FlowDefinition => linearDef('whole', [
  { id: 'design', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan } },
  { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], ...node, implement: { mode: 'sequential', ...implement } },
  { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } },
], [['approve', 'implement']]);

const put = (root: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const callsOf = (fx: MultiFixture, role: Role) => fx.agent.calls.filter((_req, i) => fx.agent.roles()[i] === role);
const start = (fx: MultiFixture) => fx.start({ defId: 'whole' });
const built = (fx: MultiFixture, runId: string) => fx.until(runId, (r) => r.steps.approve.pause !== undefined, 60_000);
const workOf = (run: FlowRun, role = 'implement') => run.steps.implement.attempts.findLast((a) => a.role === role)!;
const statuses = (run: FlowRun, role?: string) => Object.fromEntries(Object.entries(workOf(run, role).repoWork!).map(([id, { status }]) => [id, status]));
const commitsBy = (fx: MultiFixture, runId: string) => Object.fromEntries(fx.repoIds.map((id) => [id, fx.look(runId, id).commits]));
const inRepo = (fx: MultiFixture, repoId: string) => (worktree: string) => path.basename(worktree) === repoId && worktree.startsWith(fx.location(fx.store.list()[0].id).worktree);

/** The implementation changes the first two repositories. */
const script = (work: Script = () => undefined): Script => (req, role, index) => {
  if (role === 'implement') for (const repoId of ['backend', 'frontend']) put(req.cwd, `${repoId}/new.txt`, `${repoId}\n`);
  return work(req, role, index);
};

async function stopError(fx: MultiFixture, runId: string, permission = true): Promise<string> {
  await fx.until(runId, (r) => r.steps.implement.pause !== undefined, 60_000);
  const pause = fx.pause(runId);
  assert.ok(pause.kind === 'failure', JSON.stringify(pause));
  assert.equal(pause.permission === true, permission, pause.error);
  return pause.error;
}

/** Each commit of the run branches is recorded once, for its own repository. */
function checkRecorded(fx: MultiFixture, run: FlowRun): void {
  for (const { repoId, baseCommit, confirmedHead } of run.repos!) {
    const { worktree, head, status } = fx.look(run.id, repoId);
    const made = git(worktree, 'log', '--reverse', '--format=%H', `${baseCommit}..HEAD`).split('\n').filter(Boolean);
    const recorded = run.steps.implement.attempts.flatMap(({ repoWork }) => repoWork?.[repoId].commits ?? []);
    assert.deepEqual([recorded, confirmedHead, status], [made, head, []], repoId);
  }
  assert.deepEqual(run.steps.implement.attempts.flatMap(({ checkpoint }) => checkpoint.commits), []);
}

async function reject(fx: MultiFixture, runId: string, comment: string): Promise<void> {
  const pause = (await built(fx, runId)).steps.approve.pause!;
  assert.ok(pause.kind === 'approve');
  await fx.engine.decide(runId, { nodeId: 'approve', visit: pause.visit, artifactVersion: pause.artifactVersion, action: 'reject', comment });
}

describe('one call over several repositories', { concurrency: 4 }, () => {
  for (const mode of ['sequential', 'parallel'] as const) {
    test(`without a plan, ${mode}: one call from the folder around them, and a commit only where something changed`, async (t) => {
      const fx = setupMulti(t, { repoIds: ALL, defs: [defOf({ mode, askable: [{ name: 'design', roles: [{ ...CODEX_M }], about: '설계' }] })] });
      let during: FlowRun | undefined;
      fx.agent.script = script(async (req, role) => {
        if (role !== 'implement') return undefined;
        during = fx.store.list()[0];
        assert.equal((await fx.engine.ask({ ticket: ticketOf(req)!, helper: 'design', brief: '이름은?' }, new AbortController().signal)).ok, true);
        return undefined;
      });
      const { id } = await start(fx);
      const run = await built(fx, id);
      const [call, ...more] = callsOf(fx, 'implement');
      assert.deepEqual([more.length, call.cwd], [0, run.worktree]);
      assert.deepEqual(commitsBy(fx, id), { backend: [MESSAGE], frontend: [MESSAGE], portal: [] });
      assert.deepEqual(statuses(run), { backend: 'committed', frontend: 'committed', portal: 'unchanged' });
      checkRecorded(fx, run);

      const asked = workOf(during!);
      assert.deepEqual(asked.repoWork, Object.fromEntries(run.repos!.map((r) => [r.repoId, { headBefore: r.baseCommit, status: 'pending', commits: [] }])));
      const attempt = workOf(run);
      assert.deepEqual([attempt.outcome, attempt.pendingCommit, attempt.repoId, attempt.checkpoint.headBefore], ['completed', undefined, undefined, undefined]);
      assert.ok(call.brief.includes('# 참여 저장소\n') && call.brief.includes('참여 저장소를 모두 고칠 수 있다'), call.brief);
      assert.ok(call.brief.startsWith(BRIEF_HEAD.implementRepos) && call.brief.includes('파일은 위 저장소 폴더 안에만 만든다'), call.brief);
      assert.ok(!call.brief.includes('# 작업 저장소') && !call.brief.includes('다른 저장소는 읽기만 한다'));
      assert.ok(callsOf(fx, 'helper')[0].brief.includes('# 참여 저장소\n'));

      assert.deepEqual([run.steps.implement.tasks, run.steps.implement.tasksDone], [undefined, ['T1']]);
      assert.deepEqual(fx.calls.filter(({ op }) => op === 'createTaskWorktree' || op === 'mergeTask'), []);
      assert.deepEqual(flowCard({ ...run, current: 'implement' }).tasks, { done: 1, total: 1 });
      const summary = fx.readDoc(run.artifacts.findLast(({ nodeId }) => nodeId === 'implement')!.file);
      const hash = (repoId: string) => fx.look(id, repoId).head!.slice(0, 12);
      assert.ok(summary.includes(`- T1 전체 작업: 완료, 커밋 backend ${hash('backend')} / frontend ${hash('frontend')}\n`), summary);
    });
  }

  test('a commit that fails in one repository leaves only that one for the retry', async (t) => {
    const fx = setupMulti(t, { repoIds: ALL, defs: [defOf()] });
    fx.agent.script = script((req, role) => {
      if (role === 'implement') put(req.cwd, 'portal/new.txt', 'portal\n');
      return undefined;
    });
    fx.at('before', 'commitAll', () => { throw new Error('디스크가 가득 참'); }, (worktree) => inRepo(fx, 'frontend')(worktree));
    const { id } = await start(fx);
    assert.match(await stopError(fx, id, false), /AI의 변경을 커밋하지 못함: 저장소 frontend: 커밋하지 못함: 디스크가 가득 참\n바로잡고/);
    const stopped = fx.get(id);
    assert.deepEqual(statuses(stopped), { backend: 'committed', frontend: 'pending', portal: 'committed' });
    assert.deepEqual([workOf(stopped).pendingCommit, workOf(stopped).outcome], [MESSAGE, 'failed']);
    assert.equal(fx.repo(id, 'backend').confirmedHead, fx.look(id, 'backend').head);

    // Only the repository still to be committed can hold the retry back.
    const lockIn = (repoId: string) => path.join(git(fx.look(id, repoId).worktree, 'rev-parse', '--absolute-git-dir'), 'index.lock');
    fs.writeFileSync(lockIn('backend'), '');
    fs.writeFileSync(lockIn('frontend'), '');
    const commits = fx.calls.filter(({ op }) => op === 'commitAll').length;
    await fx.engine.resolve(id, 'implement', 'recheck');
    assert.match(fx.get(id).steps.implement.retryBlockedReason!, /^저장소 frontend: worktree에 index\.lock이 남아 있음: [^\n]+$/);
    fs.rmSync(lockIn('frontend'));
    await fx.engine.resolve(id, 'implement', 'recheck');
    const run = await built(fx, id);
    fs.rmSync(lockIn('backend'));

    assert.equal(callsOf(fx, 'implement').length, 1);
    assert.deepEqual(fx.calls.filter(({ op }) => op === 'commitAll').slice(commits).map(({ args }) => path.basename(String(args[0]))), ['frontend']);
    assert.deepEqual(commitsBy(fx, id), { backend: [MESSAGE], frontend: [MESSAGE], portal: [MESSAGE] });
    assert.deepEqual([workOf(run).outcome, workOf(run).error, workOf(run).pendingCommit], ['completed', undefined, undefined]);
    checkRecorded(fx, run);
  });

  const deaths: Array<[string, (fx: MultiFixture) => void]> = [
    ['after the first repository was recorded', (fx) => fx.atSave('after', (r) => r.steps.implement.attempts[0]?.repoWork?.backend.status === 'committed', fx.die)],
    ['between a commit and its record', (fx) => fx.at('after', 'commitAll', fx.die, (worktree) => inRepo(fx, 'backend')(worktree))],
    ['after the last repository was recorded', (fx) => fx.atSave('after', (r) => r.steps.implement.attempts[0]?.repoWork?.portal.status === 'unchanged', fx.die)],
  ];
  for (const [when, arrange] of deaths) {
    test(`a hub that died ${when} neither calls nor commits again`, async (t) => {
      const fx = setupMulti(t, { repoIds: ALL, defs: [defOf()] });
      let died = false;
      fx.agent.script = script();
      arrange({ ...fx, die: () => { died = true; fx.die(); } });
      const { id } = await start(fx);
      await fx.waitFor(() => died, 60_000);

      const next = restartMulti(t, fx);
      await next.engine.recover();
      assert.equal(next.pause(id).kind, 'recovery');
      await next.engine.resolve(id, 'implement', 'retry');
      const run = await built(next, id);
      assert.equal(next.agent.calls.length, 0);
      assert.deepEqual(commitsBy(next, id), { backend: [MESSAGE], frontend: [MESSAGE], portal: [] });
      assert.deepEqual(statuses(run), { backend: 'committed', frontend: 'committed', portal: 'unchanged' });
      checkRecorded(next, run);
    });
  }

  test('commits the AI made are taken in with what it left uncommitted, also those of a call that failed', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    let calls = 0;
    fx.agent.script = script((req, role) => {
      if (role !== 'implement') return undefined;
      const n = ++calls;
      commitFile(path.join(req.cwd, 'backend'), `own${n}.txt`, 'own\n', `own ${n}`);
      put(req.cwd, 'backend/rest.txt', `rest ${n}\n`);
      return n === 1 ? { status: 'failed', text: null, error: '끊김' } : undefined;
    });
    const { id } = await start(fx);
    assert.match(await stopError(fx, id, false), /끊김/);
    await fx.engine.resolve(id, 'implement', 'retry');
    const run = await built(fx, id);
    assert.deepEqual(commitsBy(fx, id), { backend: ['own 1', 'own 2', MESSAGE], frontend: [MESSAGE] });
    checkRecorded(fx, run);
    const { brief } = callsOf(fx, 'implement')[1];
    assert.match(brief, /# 이전 시도가 남긴 상태\n저장소 backend:\nHEAD\(\w+\)가 마지막 체크포인트\(\w+\)와 다르다\.\n커밋되지 않은 변경이 남아 있다\.\n저장소 frontend:\n커밋되지 않은 변경이 남아 있다\.\n이 변경을/);
  });

  test('a repository on another branch, or no longer going on from its start, is not taken in while the others are', async (t) => {
    const cases: Array<{ spoil: (worktree: string) => void; repair: (worktree: string, runId: string) => void; error: RegExp }> = [
      {
        spoil: (worktree) => { git(worktree, 'checkout', '-q', '-b', 'elsewhere'); commitFile(worktree, 'own.txt', 'own\n', 'own'); },
        repair: (worktree, runId) => { git(worktree, 'checkout', '-q', `flow/${runId}`); git(worktree, 'merge', '-q', '--ff-only', 'elsewhere'); },
        error: /저장소 backend: 다른 브랜치를 쓰고 있음/,
      },
      {
        spoil: (worktree) => {
          git(worktree, 'tag', 'start');
          git(worktree, 'reset', '-q', '--hard', 'HEAD~1');
          commitFile(worktree, 'own.txt', 'own\n', 'own');
        },
        repair: (worktree) => { git(worktree, 'rebase', '-q', 'start'); },
        error: /저장소 backend: 실행 브랜치가 마지막으로 기록한 커밋\([0-9a-f]{12}\)에서 이어지지 않음/,
      },
    ];
    for (const { spoil, repair, error } of cases) {
      const fx = setupMulti(t, { defs: [defOf({}, { onFail: { mode: 'retry', times: 3 } })] });
      commitFile(fx.paths.backend, 'second.txt', 'second\n');
      fx.agent.script = script((req, role) => {
        if (role === 'implement') spoil(path.join(req.cwd, 'backend'));
        return undefined;
      });
      const { id } = await start(fx);
      assert.match(await stopError(fx, id), error);
      const { worktree, head } = fx.look(id, 'backend');
      const { baseCommit, confirmedHead } = fx.repo(id, 'backend');
      assert.deepEqual([confirmedHead, statuses(fx.get(id))], [baseCommit, { backend: 'pending', frontend: 'committed' }]);
      assert.deepEqual(fx.look(id, 'frontend').commits, [MESSAGE]);

      await fx.engine.resolve(id, 'implement', 'retry');
      assert.match(await stopError(fx, id), error);
      assert.equal(fx.look(id, 'backend').head, head);
      repair(worktree, id);
      await fx.engine.resolve(id, 'implement', 'retry');
      const run = await built(fx, id);
      assert.equal(callsOf(fx, 'implement').length, 1);
      assert.deepEqual([fx.look(id, 'backend').commits.includes('own'), workOf(run).error], [true, undefined]);
      checkRecorded(fx, run);
    }
  });

  test('no call is made while one of the repositories is not as the hub left it', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script();
    fx.at('after', 'snapshotRepo', () => git(fx.look(fx.store.list()[0].id, 'frontend').worktree, 'checkout', '-q', '--detach'));
    const { id } = await start(fx);
    assert.match(await stopError(fx, id), /^저장소 frontend: 브랜치에 붙어 있지 않음/);
    assert.deepEqual([callsOf(fx, 'implement').length, fx.get(id).steps.implement.attempts], [0, []]);
  });

  test('the review of the task has every repository, and its recheck only what the fix changed in each', async (t) => {
    const taskReview = { reviewers: [[{ ...CODEX_M }]], fixRounds: [{ upTo: 2, by: 'same' as const }], maxRework: 2 };
    const fx = setupMulti(t, { repoIds: ALL, defs: [defOf({ mode: 'parallel', taskReview })] });
    const long = `${'x'.repeat(REVIEW_DIFF_LIMIT)}\nlast line\n`;
    const whole: string[] = [];
    let reviews = 0;
    fx.agent.script = script((req, role) => {
      if (role === 'implement') put(req.cwd, 'backend/long.txt', long);
      if (role === 'fix') put(req.cwd, 'frontend/fixed.txt', 'fixed\n');
      if (role !== 'review') return undefined;
      const file = /^(.+\.diff)$/m.exec(req.brief)?.[1];
      if (file) whole.push(file, fs.readFileSync(file, 'utf8'));
      return ++reviews === 1
        ? { structured: { verdict: 'reject', findings: [{ severity: 'important', title: '빠짐', detail: '고쳐라', file: 'frontend/new.txt' }] } } : undefined;
    });
    const { id } = await start(fx);
    const run = await built(fx, id);
    const folder = path.join(fx.runDir, id, 'review.implement.T1');
    const [first, again] = callsOf(fx, 'review');
    assert.deepEqual([first.cwd, again.cwd], [run.worktree, run.worktree]);
    assert.deepEqual([first.readDirs.slice(1), again.readDirs.slice(1)], [[folder], []]);
    assert.equal(fs.existsSync(folder), false);

    const sections = (brief: string) => Object.fromEntries(brief.split(/^## 저장소: /m).slice(1).map((text) => [text.split('\n')[0], text]));
    const all = sections(first.brief);
    assert.deepEqual(Object.keys(all), ALL);
    assert.ok(all.backend.includes('### 변경 통계') && !all.backend.includes('last line'), all.backend);
    assert.ok(all.frontend.includes('+frontend') && all.portal.includes('(변경 없음)'));
    assert.ok(first.brief.length < REVIEW_DIFF_LIMIT + 5_000);
    assert.equal(whole.length, 2);
    assert.ok(path.basename(whole[0]) === 'backend.diff' && whole[1].includes('+last line'));
    assert.ok(first.brief.includes('<저장소 id>/경로') && first.brief.includes('# 참여 저장소\n'));

    const recheck = sections(again.brief);
    assert.ok(again.brief.includes('# 재검토\n'));
    assert.ok(recheck.frontend.includes('fixed.txt') && !recheck.frontend.includes('new.txt'), recheck.frontend);
    assert.ok(recheck.backend.includes('(변경 없음)') && recheck.portal.includes('(변경 없음)'));

    const [fix] = callsOf(fx, 'fix');
    assert.deepEqual([fix.cwd, fix.threadRef?.id], [run.worktree, `thread-${fx.agent.calls.indexOf(callsOf(fx, 'implement')[0])}`]);
    assert.deepEqual(commitsBy(fx, id), { backend: [MESSAGE], frontend: [MESSAGE, 'fix: review round 1'], portal: [] });
    assert.deepEqual(statuses(run, 'fix'), { backend: 'unchanged', frontend: 'committed', portal: 'unchanged' });
    assert.deepEqual([run.steps.implement.taskRework.T1.pendingFix, run.steps.implement.taskRework.T1.count], [undefined, 1]);
    checkRecorded(fx, run);
  });

  test('a fix by another model is told the range of each repository, and answers are not used again once one repository moved', async (t) => {
    const taskReview = { reviewers: [[{ ...CODEX_M }], [{ ...CLAUDE_M }]], fixRounds: [{ upTo: 2, by: [{ ...CODEX_M }] }], maxRework: 2 };
    const fx = setupMulti(t, { defs: [defOf({ taskReview })] });
    let failed = false;
    let rejected = false;
    fx.agent.script = script(async (req, role) => {
      if (role !== 'review') return undefined;
      if (req.ai === 'codex') {
        if (!failed || rejected) return undefined;
        rejected = true;
        return { structured: { verdict: 'reject', findings: [{ severity: 'important', title: '빠짐', detail: '고쳐라', file: null }] } };
      }
      if (failed) return undefined;
      await fx.until(fx.store.list()[0].id, (r) => r.steps.implement.reviewRounds?.T1.results[0] !== null);
      failed = true;
      return { status: 'failed', text: null, error: '끊김' };
    });
    const { id } = await start(fx);
    await stopError(fx, id, false);
    const { head } = fx.get(id).steps.implement.reviewRounds!.T1;
    assert.equal(head, `backend:${fx.look(id, 'backend').head} frontend:${fx.look(id, 'frontend').head}`);
    const moved = commitFile(fx.look(id, 'frontend').worktree, 'more.txt', 'more\n');
    fx.store.update(id, (r) => {
      r.repos![1].confirmedHead = moved;
      r.steps.implement.attempts[0].repoWork!.frontend.commits.push(moved);
    });
    await fx.engine.resolve(id, 'implement', 'retry');
    const run = await built(fx, id);
    // Two at first, both again after the move, and both again after the fix.
    assert.equal(callsOf(fx, 'review').length, 6);
    const [fix] = callsOf(fx, 'fix');
    assert.equal(fix.threadRef, undefined);
    for (const { repoId, baseCommit } of run.repos!) assert.ok(fix.brief.includes(`- ${repoId}: ${baseCommit}..HEAD`), fix.brief);
    assert.ok(fix.brief.startsWith(BRIEF_HEAD.fixRepos) && fix.brief.includes('참여 저장소를 모두 고칠 수 있다'));
    checkRecorded(fx, run);
  });

  test('finished work that is sent back is fixed in all repositories by one call, and a restart goes on with its commits', async (t) => {
    const plan = ['# 계획', ...['backend', 'frontend'].flatMap((repo, i) => [
      `### T${i + 1}: 작업 ${i + 1}`, '본문', `저장소: ${repo}`, '의존: 없음', '파일: new.txt', '완료 조건: 끝남'])].join('\n');
    const fx = setupMulti(t, { defs: [defOf({}, {}, true)] });
    fx.agent.script = (req, role) => {
      if (role === 'plan') return { text: plan };
      if (role === 'implement') put(req.cwd, 'new.txt', 'new\n');
      if (role === 'fix') for (const repoId of ['backend', 'frontend']) put(req.cwd, `${repoId}/fixed.txt`, 'fixed\n');
      return undefined;
    };
    const { id } = await start(fx);
    await built(fx, id);
    let died = false;
    fx.at('after', 'commitAll', () => { died = true; fx.die(); }, (_worktree, message) => message.startsWith('fix:'));
    await reject(fx, id, '둘 다 고쳐라');
    await fx.waitFor(() => died, 60_000);
    const [fix] = callsOf(fx, 'fix');
    assert.ok(fix.brief.startsWith(BRIEF_HEAD.fixRepos) && fix.brief.includes('둘 다 고쳐라') && fix.brief.includes('참여 저장소를 모두 고칠 수 있다'));
    assert.deepEqual([fix.cwd, fix.threadRef], [fx.location(id).worktree, undefined]);
    for (const repoId of ['backend', 'frontend']) assert.ok(fix.brief.includes(`- ${repoId}: ${fx.repo(id, repoId).baseCommit}..HEAD`));

    const next = restartMulti(t, fx);
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    const run = await built(next, id);
    assert.equal(next.agent.calls.length, 0);
    assert.deepEqual(commitsBy(next, id), {
      backend: ['flow: T1 작업 1', 'fix: rework round 1'], frontend: ['flow: T2 작업 2', 'fix: rework round 1'],
    });
    assert.deepEqual(statuses(run, 'fix'), { backend: 'committed', frontend: 'committed' });
    const hash = (repoId: string) => next.look(id, repoId).head!.slice(0, 12);
    const summary = next.readDoc(run.artifacts.findLast(({ nodeId }) => nodeId === 'implement')!.file);
    assert.ok(summary.includes(`- 수정 커밋: backend ${hash('backend')} / frontend ${hash('frontend')}\n`), summary);
  });
});
