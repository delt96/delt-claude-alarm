// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentResult } from '../src/flow/agents.js';
import { runRepos } from '../src/flow/run-repos.js';
import { EXECUTORS, type AgentCall, type StepContext, type StepOutcome } from '../src/flow/steps.js';
import type { FlowDefinition, FlowRun, Pause, StepNode } from '../src/flow/types.js';
import { FLOW_DIR } from '../src/shared/constants.js';
import { COMBOS, deferred, linearDef, rejectsWith, setup, type Fixture, type SetupOptions } from './helpers/flow-engine-fixture.js';
import { trackRemote } from './helpers/flow-job-fixture.js';
import { git, setupMulti, type MultiFixture } from './helpers/flow-multi-fixture.js';

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CLAUDE_X = { ai: 'claude', model: 'claude-x', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const WIDE = { combos: [...COMBOS.map((c) => ({ ...c })), { ...CLAUDE_X }] };
const BUSY = { fiveHour: { usedPercent: 90, resetsAt: null }, updatedAt: 0 };
const TARGET = { remote: 'origin', branch: 'main' };
const AI_WORK_OFF = /AI 작업이 꺼져 있음\(설정 > 작업 루틴의 "AI 작업 허용"에서 켬\)/;

const implement = { id: 'implement', kind: 'implement', roles: [{ ...CODEX_M }] } as const;
const review = { id: 'review', kind: 'review', roles: [{ ...CODEX_M }] } as const;
const report = { id: 'report', kind: 'report' } as const;
const jobNode = (id: string, push: boolean, over: Partial<StepNode> = {}) =>
  ({ id, kind: 'job' as const, roles: [{ ...CLAUDE_M }], instruction: '마무리한다', job: { push }, ...over });

const FULL = linearDef('finish', [
  { ...implement }, { ...review }, jobNode('test', false), { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } }, jobNode('push', true), { ...report },
], [['approve', 'implement']]);
const SHORT = linearDef('short', [{ ...implement }, { ...review }, jobNode('test', false), { ...report }]);
const PLAIN = linearDef('plain', [{ ...implement }, { ...report }]);

const CALL: AgentCall = { roles: [{ ...CLAUDE_M }], limitKind: 'job', brief: 'AI 작업', writes: true, everyRepo: true, keepThread: true, job: { mcpConfig: 'mcp.json' } };

function setJob(t: TestContext, job: (ctx: StepContext) => Promise<StepOutcome>): void {
  const original = EXECUTORS.job;
  t.after(() => { EXECUTORS.job = original; });
  EXECUTORS.job = job;
}

async function callOnly(ctx: StepContext, call: AgentCall = CALL): Promise<StepOutcome> {
  const c = await ctx.callAgent(call);
  if (c.type !== 'ok') return c.type === 'pause' ? c : { type: 'stale' };
  return c.result.status === 'completed' ? { type: 'done' } : { type: 'fail', error: c.result.error ?? '' };
}

function setupJobs(t: TestContext, defs: FlowDefinition[], opts: SetupOptions = {}, policy: Record<string, unknown> = {}): Fixture {
  const fx = setup(t, { defs, remote: { readTarget: async () => TARGET }, ...opts });
  fx.setPolicy({ allowAiWork: true, ...policy });
  return fx;
}

function failureOf(run: FlowRun) {
  const pause = run.steps[run.current!].pause;
  assert.ok(pause?.kind === 'failure', JSON.stringify(pause));
  return pause;
}

async function waitOf(fx: Fixture, id: string, nodeId = 'test') {
  const run = await fx.pauseOf(id, 'limit_wait');
  const pause = run.steps[nodeId].pause;
  assert.ok(pause?.kind === 'limit_wait');
  return pause;
}

function assertNothingMade(fx: MultiFixture): void {
  assert.deepEqual(fs.existsSync(fx.runsDir) ? fs.readdirSync(fx.runsDir) : [], []);
  assert.equal(fx.calls.some(({ op }) => op === 'makeFlowFolder' || op === 'createRunWorktree'), false);
}

test('a routine with an AI task does not start while the switch is off', async (t) => {
  let reads = 0;
  const fx = setupJobs(t, [FULL], { remote: { readTarget: async () => { reads += 1; return TARGET; } } }, { allowAiWork: undefined });
  const error = await rejectsWith(fx.start({ defId: 'finish' }), 'bad_request', AI_WORK_OFF);
  assert.deepEqual(error.message.split('\n').map((line) => /단계 "(\w+)"/.exec(line)?.[1]), ['test', 'push']);
  assert.deepEqual([fx.store.list(), fx.wt.created, reads], [[], [], 0]);

  const resolved = fx.catalog.resolve('finish');
  assert.ok(resolved.ok);
  assert.equal(fx.engine.preflight(resolved.def, 'implement').filter((problem) => AI_WORK_OFF.test(problem)).length, 2);
  fx.setPolicy({ allowAiWork: true });
  assert.deepEqual(fx.engine.preflight(resolved.def, 'implement'), []);
});

test('it starts with implementation switched off when only AI tasks are left', async (t) => {
  setJob(t, callOnly);
  const def = linearDef('late', [{ ...implement }, { id: 'write', kind: 'write', roles: [{ ...CODEX_M }] }, jobNode('test', false), { ...report }]);
  const fx = setupJobs(t, [def], {}, { allowFullAccessImplement: false });
  await rejectsWith(fx.start({ defId: 'late' }), 'bad_request', /"구현 허용"에서 켬/);
  const { id } = await fx.start({ defId: 'late', startKind: 'write' });
  await fx.until(id, (r) => r.status === 'done');
  const [call] = fx.agent.calls.filter((req) => req.writes);
  assert.deepEqual([call.ai, call.fullAccess, call.job], ['claude', true, { mcpConfig: 'mcp.json' }]);
});

test('a repository without a remote upstream is refused by name', async (t) => {
  const fx = setupMulti(t, { repoIds: ['tracked', 'alone', 'local'], defs: [SHORT] });
  fx.setPolicy({ allowAiWork: true });
  trackRemote(fx, 'tracked');
  git(fx.paths.local, 'branch', 'parent');
  git(fx.paths.local, 'branch', '--set-upstream-to=parent');
  assert.equal(git(fx.paths.local, 'config', '--get-regexp', '^branch\\..*\\.remote$').split(' ')[1], '.');

  const error = await rejectsWith(fx.start({ defId: 'short' }), 'bad_request', /원격 브랜치를 upstream으로 두고 있지 않아/);
  assert.deepEqual(error.message.split('\n').map((line) => /저장소 (\w+):/.exec(line)?.[1]), ['alone', 'local']);
  for (const repoId of ['alone', 'local']) {
    await rejectsWith(fx.start({ defId: 'short', repoIds: [repoId] }), 'bad_request', new RegExp(`저장소 ${repoId}: .*upstream`));
  }
  git(fx.paths.tracked, 'checkout', '-q', '--detach');
  await rejectsWith(fx.start({ defId: 'short', repoIds: ['tracked'] }), 'bad_request', /저장소 tracked: .*브랜치가 아닌 커밋/);
  assertNothingMade(fx);
});

test('a target that cannot be read is told with its reason', async (t) => {
  const fx = setupJobs(t, [SHORT], { remote: { readTarget: async () => { throw new Error('config is broken'); } } });
  await rejectsWith(fx.start({ defId: 'short' }), 'bad_request', /저장소 repo: .*config is broken/);
  assert.deepEqual([fx.store.list(), fx.wt.created], [[], []]);
});

test('the target is saved for one repository and for several', async (t) => {
  setJob(t, async () => ({ type: 'done' }));
  const fx = setupMulti(t, { defs: [SHORT] });
  fx.setPolicy({ allowAiWork: true });
  for (const repoId of fx.repoIds) trackRemote(fx, repoId);

  const several = await fx.start({ defId: 'short' });
  assert.deepEqual(runRepos(several).map(({ repoId, target }) => [repoId, target]), [['backend', TARGET], ['frontend', TARGET]]);
  assert.equal(several.repoGit, undefined);
  const one = await fx.start({ defId: 'short', repoIds: ['frontend'] });
  assert.deepEqual([one.repos, one.repoGit], [undefined, { target: TARGET }]);
  assert.deepEqual(runRepos(one)[0].target, TARGET);
  for (const { id } of [several, one]) await fx.until(id, (r) => r.status === 'done', 60_000);
});

test('a routine without an AI task starts with no upstream', async (t) => {
  let reads = 0;
  const fx = setup(t, { defs: [PLAIN], remote: { readTarget: async () => { reads += 1; return null; } } });
  const { id } = await fx.start({ defId: 'plain' });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual([reads, 'repoGit' in run], [0, false]);
});

test('a switch turned off while the target is read refuses the start', async (t) => {
  let act = () => {};
  const fx = setupJobs(t, [SHORT], { remote: { readTarget: async () => { act(); return TARGET; } } });
  act = () => fx.setPolicy({ allowAiWork: false });
  await rejectsWith(fx.start({ defId: 'short' }), 'bad_request', AI_WORK_OFF);
  assert.deepEqual([fx.store.list(), fx.wt.created], [[], []]);
});

test('nothing is made when the settings change or the engine stops while the target is read', async (t) => {
  let act = () => {};
  const fx = setupJobs(t, [SHORT], { remote: { readTarget: async () => { act(); return TARGET; } } });
  act = () => fx.setPolicy({ allowAiWork: true, repos: [] });
  await rejectsWith(fx.start({ defId: 'short' }), 'bad_request', /허용 목록에 없음: repo/);
  fx.setPolicy({ allowAiWork: true });
  act = () => { void fx.engine.stop(); };
  await rejectsWith(fx.start({ defId: 'short' }), 'conflict', /멈춰 있음/);
  assert.deepEqual([fx.store.list(), fx.wt.created], [[], []]);
});

test('switching it off pauses before the next step and leaves the running call', async (t) => {
  setJob(t, callOnly);
  const fx = setupJobs(t, [FULL]);
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (req) => (req.job ? hold.promise : undefined);
  const { id } = await fx.start({ defId: 'finish' });
  await fx.waitFor(() => fx.agent.calls.some((req) => req.job));
  fx.setPolicy({});
  hold.resolve({});
  const run = await fx.pauseOf(id, 'failure');
  assert.deepEqual([run.current, run.steps.test.status, run.steps.test.attempts[0].outcome], ['approve', 'done', 'completed']);
  assert.equal(fx.agent.calls.at(-1)!.signal.aborted, false);
  const pause = failureOf(run);
  assert.equal(pause.permission, true);
  assert.match(pause.error, AI_WORK_OFF);

  fx.setPolicy({ allowAiWork: true });
  await fx.engine.resolve(id, 'approve', 'retry', { visit: pause.visit });
  await fx.pauseOf(id, 'approve');
});

test('switching it off while the call is being prepared stops it', async (t) => {
  setJob(t, callOnly);
  const gate = deferred();
  const fx: Fixture = setupJobs(t, [SHORT], { limitsFor: (ai) => {
    if (ai === 'claude') fx.wt.headGate = gate.promise;
    return null;
  } });
  const { id } = await fx.start({ defId: 'short' });
  await fx.waitFor(() => fx.wt.headWaiting);
  fx.setPolicy({});
  gate.resolve();
  const run = await fx.pauseOf(id, 'failure');
  assert.deepEqual([run.current, failureOf(run).permission, run.steps.test.attempts], ['test', true, []]);
  assert.match(failureOf(run).error, AI_WORK_OFF);
});

test('another model for a waiting AI task must be Claude', async (t) => {
  setJob(t, callOnly);
  const fx = setupJobs(t, [SHORT], { limitsFor: (_ai, model) => (model === 'claude-m' ? BUSY : null) }, WIDE);
  const { id } = await fx.start({ defId: 'short' });
  const { visit, blocked } = await waitOf(fx, id);
  assert.deepEqual(blocked, [{ roles: [{ ...CLAUDE_M }], writes: true }]);
  const use = (role: typeof CODEX_M | typeof CLAUDE_X) => fx.engine.chooseLimit(id, 'test', { visit, action: 'use', picks: [{ list: 0, role }] });
  await rejectsWith(use(CODEX_M), 'bad_request', /단계 "test"\(codex\): AI 작업은 Claude만 맡을 수 있음/);
  fx.setPolicy(WIDE);
  await rejectsWith(use(CLAUDE_X), 'bad_request', AI_WORK_OFF);
  assert.equal(fx.get(id).steps.test.overrides, undefined);

  fx.setPolicy({ ...WIDE, allowAiWork: true });
  await use(CLAUDE_X);
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.test.attempts.map(({ model }) => model), ['claude-x']);
});

// The reviewer's list is the end of the task's own list, which only an implementation ever calls by itself.
test('the merge review inside it takes any AI', async (t) => {
  let busy = false;
  const roles = [{ ...CLAUDE_M }, { ...CLAUDE_X }];
  setJob(t, async (ctx) => {
    if (!ctx.run().steps.test.attempts.some((a) => a.outcome === 'completed')) {
      const made = await callOnly(ctx, { ...CALL, roles });
      if (made.type !== 'done') return made;
      busy = true;
    }
    return callOnly(ctx, { roles: [{ ...CLAUDE_X }], limitKind: 'review', brief: '합치기 검토', writes: false, keepThread: false });
  });
  const def = linearDef('merge-review', [{ ...implement }, jobNode('test', false, { roles }), { ...report }]);
  const fx = setupJobs(t, [def], { limitsFor: (_ai, model) => (busy && model === 'claude-x' ? BUSY : null) }, WIDE);
  const { id } = await fx.start({ defId: 'merge-review' });
  const { visit, blocked } = await waitOf(fx, id);
  assert.deepEqual(blocked, [{ roles: [{ ...CLAUDE_X }], writes: false }]);
  await fx.engine.chooseLimit(id, 'test', { visit, action: 'use', picks: [{ list: 0, role: CODEX_M }] });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.test.attempts.map(({ ai }) => ai), ['claude', 'codex']);
});

test('only the task itself is called as an AI task, not what is read inside the step', async (t) => {
  setJob(t, async (ctx) => {
    const made = await callOnly(ctx);
    if (made.type !== 'done') return made;
    await ctx.consult('findings', '지적을 판정한다');
    return callOnly(ctx, { roles: [{ ...CLAUDE_M }], limitKind: 'review', brief: '합치기 검토', writes: false, keepThread: false });
  });
  const def = { ...SHORT, conductor: { roles: [{ ...CLAUDE_M }] } };
  const fx = setupJobs(t, [def], {}, { allowFullAccessImplement: true });
  const { id } = await fx.start({ defId: 'short' });
  await fx.until(id, (r) => r.status === 'done');
  const inside = fx.agent.calls.slice(fx.agent.calls.findIndex((req) => req.job));
  assert.deepEqual(inside.map(({ job, writes, fullAccess }) => [job, writes, fullAccess]), [
    [{ mcpConfig: 'mcp.json' }, true, true], [undefined, false, false], [undefined, false, false],
  ]);
  assert.equal(inside[0].timeoutMs, 120 * 60_000);
  assert.ok(fx.agent.calls.filter((req) => !inside.includes(req)).every((req) => !('job' in req)));
});

test('a failure of the step that pushes is left to a person, one of the step before it is not', async (t) => {
  const outcomes: Record<string, StepOutcome> = {
    test: { type: 'fail', error: '합치지 못함' }, push: { type: 'fail', error: '올리지 못함' },
  };
  setJob(t, async (ctx) => outcomes[ctx.node.id]);
  const remote = { readTarget: async () => TARGET, readRemote: async () => ({ ok: true as const, commit: 'theirs' }) };
  const fx = setupJobs(t, [{ ...FULL, conductor: { roles: [{ ...CODEX_M }], autoProceed: false } }], { remote });
  const asked = () => fx.agent.roles().filter((role) => role === 'conductor').length;
  const { id } = await fx.start({ defId: 'finish' });
  const first = await fx.until(id, (r) => r.steps.test.pause?.opinion !== undefined);
  assert.equal(failureOf(first).person, undefined);
  const before = asked();
  assert.ok(before > 0);

  outcomes.test = { type: 'done' };
  await fx.engine.resolve(id, 'test', 'retry', { visit: failureOf(first).visit });
  const { visit, artifactVersion } = (await fx.pauseOf(id, 'approve')).steps.approve.pause as Extract<Pause, { kind: 'approve' }>;
  await fx.engine.decide(id, { nodeId: 'approve', visit, action: 'approve', artifactVersion, seen: { repo: { head: fx.wt.head, remote: 'theirs' } } });
  const failed = failureOf(await fx.pauseOf(id, 'failure'));
  assert.deepEqual([failed.error, failed.person], ['올리지 못함', true]);
  outcomes.push = { type: 'pause', pause: { kind: 'failure', error: '사진이 없음' } };
  await fx.engine.resolve(id, 'push', 'retry', { visit: failed.visit });
  const again = failureOf(await fx.until(id, (r) => (r.steps.push.pause?.visit ?? 0) > failed.visit));
  assert.deepEqual([again.error, again.person, again.opinion], ['사진이 없음', true, undefined]);
  assert.equal(asked(), before);
});

test('an AI task does not begin in a worktree that no longer goes on from the work of the run', async (t) => {
  let begun = 0;
  setJob(t, async () => { begun += 1; return { type: 'done' }; });
  const fx = setupMulti(t, { defs: [SHORT] });
  fx.setPolicy({ allowAiWork: true });
  for (const repoId of fx.repoIds) trackRemote(fx, repoId);
  fx.agent.script = (_req, role) => {
    if (role === 'review') git(path.join(fx.store.list()[0].worktree!, 'frontend'), 'commit', '-q', '--amend', '--allow-empty', '-m', 'another base');
    return undefined;
  };
  const { id } = await fx.start({ defId: 'short' });
  const run = await fx.pauseOf(id, 'failure');
  assert.deepEqual([run.current, failureOf(run).permission, begun], ['test', true, 0]);
  assert.match(failureOf(run).error, /저장소 frontend: .*이어지지 않음/);
});

test('files with MCP servers that a dead hub left are cleared before the runs are recovered', async (t) => {
  const dir = path.join(FLOW_DIR, 'job-mcp');
  let seen: Pick<StepContext, 'mcpDir' | 'remote'> | undefined;
  setJob(t, async (ctx) => { seen = ctx; return { type: 'done' }; });
  const fx = setupJobs(t, [SHORT]);
  fs.mkdirSync(dir, { recursive: true });
  const left = path.join(dir, 'old-run.json');
  fs.writeFileSync(left, '{}');
  const recovering = fx.engine.recover();
  assert.equal(fs.existsSync(left), false);
  await recovering;

  const { id } = await fx.start({ defId: 'short' });
  await fx.until(id, (r) => r.status === 'done');
  assert.equal(seen!.mcpDir, dir);
  assert.deepEqual(await seen!.remote.readTarget(fx.repo), TARGET);
});
