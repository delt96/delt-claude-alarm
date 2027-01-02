// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest } from '../src/flow/agents.js';
import type { FlowDefinition, FlowRun, ImplementSetup, StepNode } from '../src/flow/types.js';
import { CommitRefused } from '../src/flow/worktree.js';
import { FakeAgent, linearDef, rejectsWith, setup, type Fixture, type Role, type Script } from './helpers/flow-engine-fixture.js';
import { FAILED, implementNode, jobNode, setupJob } from './helpers/flow-job-fixture.js';
import { git, restartMulti, setupMulti, type MultiFixture, type MultiOptions } from './helpers/flow-multi-fixture.js';

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const CONDUCTOR = { conductor: { roles: [{ ...CODEX_M }] } };
const HEAD = '# 앞선 시도가 실패한 이유';
const LEFT = '그 시도의 변경이 커밋되지 않은 채 폴더에 남아 있을 수 있다. 지우지 말고 확인해 이어서 한다.';
const REVIEWED: Partial<ImplementSetup> = { taskReview: { reviewers: [[{ ...CODEX_M }]], fixRounds: [{ upTo: 2, by: 'same' }], maxRework: 2 } };
const REJECT = { structured: { verdict: 'reject', findings: [{ severity: 'important', title: '빠짐', detail: '고쳐라', file: null }] } };
const BROKEN = { status: 'failed', text: null, structured: null, error: '연결이 끊김' } as const;

const defOf = (implement: Partial<ImplementSetup> = {}, node: Partial<StepNode> = {}, over: Partial<FlowDefinition> = {}): FlowDefinition => ({
  ...linearDef('retry', [
    { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan: true } },
    { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], ...node, implement: { mode: 'sequential', ...implement } },
  ]),
  ...over,
});
const planOf = (repos: string[], named = repos.length > 1) => ['# 계획', ...repos.flatMap((repo, i) => [
  `### T${i + 1}: 작업 ${i + 1}`, `본문 ${i + 1}`, ...(named ? [`저장소: ${repo}`] : []), '의존: 없음', `파일: T${i + 1}.txt`, '완료 조건: 끝남',
])].join('\n');

type Any = Pick<Fixture, 'agent'>;
const callsOf = (fx: Any, role: Role) => fx.agent.calls.filter((_req, i) => fx.agent.roles()[i] === role);
const taskOf = (req: AgentRequest) => /^# 작업 (T\d+):/m.exec(req.brief)?.[1];
const workOf = (run: FlowRun) => run.steps.implement.attempts.filter((a) => a.role === 'implement' || a.role === 'fix');
const isDone = (r: FlowRun) => r.status === 'done';
const reasonIn = (brief: string) => brief.slice(brief.indexOf(HEAD)).split('\n\n#')[0];

/** Every commit with a file bad.txt in it is refused. */
function hooked(t: TestContext, opts: MultiOptions): MultiFixture {
  const fx = setupMulti(t, opts);
  for (const repo of Object.values(fx.paths)) {
    fs.mkdirSync(path.join(repo, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nif [ -f bad.txt ]; then echo "lint failed" >&2; exit 1; fi\n', { mode: 0o755 });
  }
  return fx;
}
const put = (folder: string, file: string, text = `${file}\n`) => fs.writeFileSync(path.join(folder, file), text);

/** The first call in the role for the task leaves bad.txt, and the next one has to find it there. */
function badOnce(plan: string, role: Role, taskId: string, folderOf = (cwd: string) => cwd): { script: Script; found: () => boolean[] } {
  const found: boolean[] = [];
  let reviews = 0;
  return {
    found: () => found,
    script: (req, as) => {
      if (as === 'plan') return { text: plan };
      if (as === 'review') return role === 'fix' && ++reviews === 1 ? REJECT : undefined;
      if (as === 'implement') put(folderOf(req.cwd), `${taskOf(req)}.txt`);
      if (as !== role || taskOf(req) !== taskId) return undefined;
      const bad = path.join(folderOf(req.cwd), 'bad.txt');
      found.push(fs.existsSync(bad));
      if (found.length === 1) fs.writeFileSync(bad, 'bad\n');
      else fs.rmSync(bad);
      if (as === 'fix') put(folderOf(req.cwd), `fix${found.length}.txt`);
      return undefined;
    },
  };
}

describe('a commit that a hook refuses', { concurrency: 4 }, () => {
  const cases: Array<{ name: string; repoIds: string[]; repos: string[]; implement: Partial<ImplementSetup>; role: 'implement' | 'fix'; taskId: string }> = [
    { name: 'one after the other', repoIds: ['repo'], repos: ['repo', 'repo'], implement: {}, role: 'implement', taskId: 'T1' },
    { name: 'side by side', repoIds: ['repo'], repos: ['repo', 'repo'], implement: { mode: 'parallel' }, role: 'implement', taskId: 'T1' },
    { name: 'several repositories', repoIds: ['backend', 'frontend'], repos: ['backend', 'frontend', 'backend'], implement: {}, role: 'implement', taskId: 'T2' },
    { name: 'several repositories side by side', repoIds: ['backend', 'frontend'], repos: ['backend', 'frontend'], implement: { mode: 'parallel' }, role: 'implement', taskId: 'T1' },
    { name: 'the fix of a task', repoIds: ['repo'], repos: ['repo'], implement: REVIEWED, role: 'fix', taskId: 'T1' },
    { name: 'the fix of a task in one of several repositories', repoIds: ['backend', 'frontend'], repos: ['backend', 'frontend'], implement: REVIEWED, role: 'fix', taskId: 'T1' },
  ];
  for (const { name, repoIds, repos, implement, role, taskId } of cases) {
    test(`has the AI called again with the reason: ${name}`, async (t) => {
      const fx = hooked(t, { repoIds, defs: [defOf(implement)] });
      const { script, found } = badOnce(planOf(repos, repoIds.length > 1), role, taskId);
      fx.agent.script = script;
      const { id } = await fx.start({ defId: 'retry' });
      const lane = implement.mode === 'parallel' ? taskId : undefined;
      const pauseIn = (r: FlowRun) => (lane === undefined ? r.steps.implement.pause : r.steps.implement.tasks?.[lane]?.pause);
      const stopped = await fx.until(id, (r) => pauseIn(r) !== undefined, 60_000);
      const pause = pauseIn(stopped)!;
      assert.ok(pause.kind === 'failure' && !pause.permission, JSON.stringify(pause));
      assert.match(pause.error, /^AI의 변경을 커밋하지 못함: (저장소 \w+: )?lint failed\n다시 시도하면 AI에게 이 이유를 알리고 고치게 한다\.$/);
      const last = workOf(stopped).findLast((a) => a.taskId === taskId)!;
      assert.deepEqual([last.outcome, last.pendingCommit, last.refused, last.checkpoint.commits], ['failed', undefined, true, []]);
      if (lane === undefined) await rejectsWith(fx.engine.resolve(id, 'implement', 'skip'), 'bad_request', /커밋이 남아 있음/);

      await fx.engine.resolve(id, 'implement', 'retry', { visit: pause.visit, ...(lane !== undefined && { taskId: lane }) });
      const run = await fx.until(id, isDone, 60_000);
      assert.deepEqual(found(), [false, true]);
      const [first, second, ...more] = callsOf(fx, role).filter((req) => taskOf(req) === taskId);
      assert.deepEqual([more.length, first.brief.includes(HEAD)], [0, false]);
      assert.match(reasonIn(second.brief), /lint failed/);
      assert.ok(second.brief.includes(LEFT));
      if (role === 'fix') {
        assert.ok(second.brief.includes('고쳐라'));
        assert.equal(run.steps.implement.taskRework[taskId].count, 1);
        const again = callsOf(fx, 'review').filter((req) => taskOf(req) === taskId).at(-1)!.brief;
        assert.ok(again.includes('fix1.txt') && again.includes('fix2.txt'), again);
      }
      assert.ok(run.steps.implement.attempts.every((a) => a.refused === undefined));
      for (const req of fx.agent.calls) if (req !== second) assert.ok(!req.brief.includes(HEAD), req.brief);
      for (const repoId of repoIds) {
        const worktree = repoIds.length > 1 ? fx.look(id, repoId).worktree : run.worktree!;
        assert.equal(git(worktree, 'status', '--porcelain'), '');
        assert.ok(repos.every((repo, i) => repo !== repoId || fs.existsSync(path.join(worktree, `T${i + 1}.txt`))));
      }
    });
  }

  test('in one of several repositories of one call leaves the commits of the others, and the check of the fix sees them', async (t) => {
    const def = linearDef('retry', [
      { id: 'design', kind: 'write', roles: [{ ...CLAUDE_M }] },
      { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'sequential', ...REVIEWED } },
    ]);
    const fx = hooked(t, { defs: [def] });
    let fixes = 0;
    let reviews = 0;
    fx.agent.script = (req, role) => {
      if (role === 'review') return ++reviews === 1 ? REJECT : undefined;
      if (role === 'implement') put(path.join(req.cwd, 'backend'), 'T1.txt');
      if (role !== 'fix') return undefined;
      fixes += 1;
      if (fixes === 1) for (const file of ['backend/fixed-be.txt', 'frontend/fixed-fe.txt', 'frontend/bad.txt']) put(req.cwd, file);
      else fs.rmSync(path.join(req.cwd, 'frontend', 'bad.txt'));
      return undefined;
    };
    const { id } = await fx.start({ defId: 'retry' });
    const stopped = await fx.until(id, (r) => r.steps.implement.pause !== undefined, 60_000);
    const refused = workOf(stopped).at(-1)!;
    assert.deepEqual([refused.repoWork!.backend.status, refused.repoWork!.frontend.status, refused.refused], ['committed', 'pending', true]);
    assert.equal(fx.repo(id, 'backend').confirmedHead, fx.look(id, 'backend').head);

    await fx.engine.resolve(id, 'implement', 'retry');
    await fx.until(id, isDone, 60_000);
    assert.match(reasonIn(callsOf(fx, 'fix')[1].brief), /저장소 frontend: lint failed/);
    assert.deepEqual([fx.look(id, 'backend').commits.length, fx.look(id, 'frontend').commits.length, fixes], [2, 1, 2]);
    const again = callsOf(fx, 'review').at(-1)!.brief;
    assert.ok(again.includes('fixed-be.txt') && again.includes('fixed-fe.txt') && !again.includes('T1.txt'), again);
  });

  test('is not lost with the worktree of its task when the hub dies in the next call', async (t) => {
    const fx = hooked(t, { defs: [defOf({ mode: 'parallel' }, { onFail: { mode: 'retry', times: 1 } })] });
    const plan = planOf(['backend'], true);
    let calls = 0;
    fx.agent.script = (req, role) => {
      if (role === 'plan') return { text: plan };
      if (++calls === 2) {
        req.onHandle({ kind: 'process', pid: 1, parentPid: 0, creationTime: null });
        fx.die();
        return FakeAgent.untilAborted(req);
      }
      for (const file of ['T1.txt', 'bad.txt']) put(req.cwd, file);
      return undefined;
    };
    const { id } = await fx.start({ defId: 'retry' });
    await fx.waitFor(() => calls === 2, 60_000);

    const next = restartMulti(t, fx);
    let found = false;
    next.agent.script = (req) => {
      found = fs.existsSync(path.join(req.cwd, 'T1.txt'));
      fs.rmSync(path.join(req.cwd, 'bad.txt'), { force: true });
      return undefined;
    };
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    await next.until(id, isDone, 60_000);
    assert.equal(found, true);
    assert.equal(next.calls.filter(({ op }) => op === 'createTaskWorktree').length, 0);
  });
});

test('a hub that died during the commit still begins with the commit', async (t) => {
  const fx = setupMulti(t, { repoIds: ['repo'], defs: [defOf()] });
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: planOf(['repo'], false) };
    put(req.cwd, 'T1.txt');
    return undefined;
  };
  let died = false;
  fx.at('before', 'commitAll', () => { fx.die(); died = true; });
  const { id } = await fx.start({ defId: 'retry' });
  await fx.waitFor(() => died, 60_000);
  const next = restartMulti(t, fx);
  await next.engine.recover();
  await next.engine.resolve(id, 'implement', 'retry');
  const run = await next.until(id, isDone, 60_000);
  assert.equal(next.agent.calls.length, 0);
  assert.equal(workOf(run)[0].checkpoint.commits.length, 1);
});

test('a commit that failed for another reason is made again without the AI', async (t) => {
  const fx = setup(t, { defs: [defOf({}, { onFail: { mode: 'retry', times: 1 } })] });
  fx.wt.commitErrors = [new Error('disk full')];
  fx.agent.script = (_req, role) => (role === 'plan' ? { text: planOf(['repo'], false) } : undefined);
  const { id } = await fx.start({ defId: 'retry' });
  await fx.until(id, isDone);
  assert.equal(callsOf(fx, 'implement').length, 1);
});

test('a round of a loop is told why its commit was refused', async (t) => {
  const fx = setup(t, { defs: [linearDef('retry', [
    { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], onFail: { mode: 'retry', times: 1 },
      implement: { mode: 'loop', loop: { goal: { text: '다 된다' }, judge: [{ ...CODEX_M }] } } },
  ])] });
  fx.wt.commitErrors = [new CommitRefused('lint failed')];
  const { id } = await fx.start({ defId: 'retry' });
  await fx.until(id, isDone);
  const rounds = callsOf(fx, 'loop');
  assert.deepEqual(rounds.map(({ brief }) => brief.includes(HEAD)), [false, true]);
  assert.match(reasonIn(rounds[1].brief), /lint failed/);
});

test('a fix of the whole work is told why its commit was refused, and a later visit is not', async (t) => {
  const def = linearDef('retry', [
    { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], onFail: { mode: 'retry', times: 1 } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } },
  ], [['approve', 'implement']]);
  const fx = setup(t, { defs: [def] });
  const { id } = await fx.start({ defId: 'retry' });
  const reject = async (comment: string) => {
    const pause = (await fx.pauseOf(id, 'approve')).steps.approve.pause!;
    assert.ok(pause.kind === 'approve');
    await fx.engine.decide(id, { nodeId: 'approve', visit: pause.visit, artifactVersion: pause.artifactVersion, action: 'reject', comment });
  };
  await fx.pauseOf(id, 'approve');
  fx.wt.commitErrors = [new CommitRefused('lint failed')];
  await reject('첫 반려');
  await fx.until(id, (r) => callsOf(fx, 'fix').length === 2 && r.steps.approve.pause !== undefined);
  await reject('둘째 반려');
  await fx.until(id, (r) => callsOf(fx, 'fix').length === 3 && r.steps.approve.pause !== undefined);
  const fixes = callsOf(fx, 'fix').map(({ brief }) => brief);
  assert.deepEqual(fixes.map((brief) => brief.includes(HEAD)), [false, true, false]);
  assert.ok(fixes[1].includes('첫 반려') && fixes[1].includes('lint failed'));
});

test('a plan in a wrong form is written again with the error', async (t) => {
  const fx = setup(t, { defs: [defOf({}, {}, { nodes: defOf().nodes.map((n) => (n.id === 'plan' ? { ...n, onFail: { mode: 'retry', times: 1 } } : n)) })] });
  let plans = 0;
  fx.agent.script = (_req, role) => (role === 'plan' ? { text: ++plans === 1 ? '작업이 없는 글' : planOf(['repo'], false) } : undefined);
  const { id } = await fx.start({ defId: 'retry' });
  await fx.until(id, isDone);
  const [first, second] = callsOf(fx, 'plan').map(({ brief }) => brief);
  assert.ok(!first.includes(HEAD));
  assert.match(reasonIn(second), /계획 형식 오류/);
  assert.ok(!second.includes(LEFT));
});

const retryWhy = (reason: string) => ({ text: JSON.stringify({ decision: 'retry', reason }), structured: { decision: 'retry', reason } });
const asksNext = (req: AgentRequest) => req.brief.includes('# 물음: 다음 수');

for (const mode of ['sequential', 'parallel'] as const) {
  test(`the conductor tells why it tries again, ${mode}`, async (t) => {
    const fx = setup(t, { defs: [defOf({ mode, ...REVIEWED }, {}, CONDUCTOR)] });
    let [built, fixed, reviews] = [0, 0, 0];
    fx.agent.script = (req, role) => {
      if (role === 'plan') return { text: planOf(['repo'], false) };
      if (role === 'conductor' && asksNext(req)) return fixed === 0 ? retryWhy('잠깐 끊긴 것이라 다시 한다') : { structured: { decision: 'ask', reason: '모르겠다' } };
      if (role === 'conductor' && req.brief.includes('# 물음: 리뷰 지적 판정')) {
        return { structured: { rulings: [{ id: 'F1', action: 'fix', reason: '맞다', dupOf: '', sameAs: '', changed: '', why: '' }], summary: '고친다' } };
      }
      if (role === 'implement' && ++built === 1) return { ...BROKEN };
      if (role === 'review' && ++reviews === 1) return REJECT;
      if (role === 'fix' && ++fixed === 1) return { ...BROKEN, status: 'timedOut', error: null };
      return undefined;
    };
    const { id } = await fx.start({ defId: 'retry' });
    const spot = (r: FlowRun) => (mode === 'parallel' ? r.steps.implement.tasks?.T1 : r.steps.implement);
    const stopped = await fx.until(id, (r) => fixed === 1 && spot(r)?.pause?.opinion !== undefined && !fx.engine.hasLiveWork());
    const second = callsOf(fx, 'implement')[1].brief;
    assert.match(reasonIn(second), /^# 앞선 시도가 실패한 이유\n연결이 끊김\n\n지휘자의 판단: 잠깐 끊긴 것이라 다시 한다\n\n그 시도의/);
    assert.equal(spot(stopped)!.retryNote, undefined);
    await fx.engine.resolve(id, 'implement', 'retry', { visit: spot(stopped)!.pause!.visit, ...(mode === 'parallel' && { taskId: 'T1' }) });
    await fx.until(id, isDone);
    const fix = callsOf(fx, 'fix')[1].brief;
    assert.match(reasonIn(fix), /^# 앞선 시도가 실패한 이유\nAI 호출 시간 초과\n\n그 시도의/);
  });
}

test('a retry by a person takes the reason of the conductor away', async (t) => {
  const fx = setup(t, { defs: [defOf({}, {}, CONDUCTOR)] });
  let [built, asked] = [0, 0];
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: planOf(['repo'], false) };
    if (role === 'conductor' && asksNext(req)) return ++asked === 1 ? retryWhy('다시 해 본다') : { structured: { decision: 'ask', reason: '모르겠다' } };
    return role === 'implement' && ++built <= 2 ? { ...BROKEN } : undefined;
  };
  const { id } = await fx.start({ defId: 'retry' });
  await fx.until(id, (r) => asked === 2 && r.steps.implement.pause?.opinion !== undefined && !fx.engine.hasLiveWork());
  assert.equal(fx.get(id).steps.implement.retryNote, '다시 해 본다');
  await fx.engine.resolve(id, 'implement', 'retry');
  await fx.until(id, isDone);
  assert.deepEqual(callsOf(fx, 'implement').map(({ brief }) => [brief.includes(HEAD), brief.includes('다시 해 본다')]), [[false, false], [true, true], [true, false]]);
});

test('an AI task that is tried again has the reason of the conductor', async (t) => {
  const def = { ...linearDef('tidying', [implementNode(), jobNode('tidy', false)]), ...CONDUCTOR };
  const fx = setupJob(t, { defs: [def] });
  const { script } = fx.agent;
  fx.agent.script = (req, role, index) => (role === 'conductor' ? retryWhy('연결만 다시 하면 된다') : script(req, role, index));
  fx.acts.tidy = (_req, nth) => (nth === 0 ? FAILED : undefined);
  const stopped = await fx.runTo('tidy');
  const run = await fx.until(stopped.id, isDone, 60_000);
  const [first, second] = callsOf(fx, 'job').map(({ brief }) => brief);
  assert.ok(!first.includes('지휘자의 판단'));
  assert.match(second, /연결이 끊김[\s\S]*지휘자의 판단: 연결만 다시 하면 된다/);
  assert.equal(run.steps.tidy.retryNote, undefined);
});
