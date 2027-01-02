// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { confirmEnded, endHandle, type AgentRequest, type AgentResult } from '../src/flow/agents.js';
import { resolveDefinition } from '../src/flow/catalog.js';
import { aiOffReason, FlowPolicy } from '../src/flow/policy.js';
import { PRESETS } from '../src/flow/presets.js';
import { RunStore } from '../src/flow/run-store.js';
import { BRIEF_HEAD, EXECUTORS, commitBase, reworkNotes } from '../src/flow/steps.js';
import { PLAN_TASK_FORMAT } from '../src/flow/tasks.js';
import { markFormatLine } from '../src/flow/tiers.js';
import type { ConductorSetup, FlowDefinition, FlowRun, HelperRule, ImplementSetup, Pause, Photo, RoleList, StepNode, TaskReview, TierSetup } from '../src/flow/types.js';
import type { ProcessIdentity } from '../src/codex/transport.js';
import { writeJsonAtomic } from '../src/shared/json-file.js';
import {
  ALL_CAPS, COMBOS, PLAN_TEXT, FakeAgent, deferred, emptyStep, linearDef, rejectsWith, roleOf, seedRun, settle, setup, ticketOf,
  type Script, type SetupOptions,
} from './helpers/flow-engine-fixture.js';

const FAIL = (error: string, over: Partial<AgentResult> = {}): Partial<AgentResult> => ({ status: 'failed', text: null, error, ...over });
const REJECT = { structured: { verdict: 'reject', findings: [{ severity: 'important', title: '고칠 것', detail: '이 부분을 고쳐라', file: null }] } };
const BUSY_CODEX = { fiveHour: { usedPercent: 90, resetsAt: null }, updatedAt: 0 };

const FILE_TIERS: TierSetup = {
  order: ['하', '상'],
  rules: [{ tier: '상', when: [[{ kind: 'files', op: 'gte', value: 2 }]] }],
  rest: '하',
  roles: { 상: [{ ai: 'codex' }], 하: [{ ai: 'claude' }] },
};
const TWO_FILE_PLAN = '### T1: 첫 작업\n완료 조건: 첫 작업이 끝남\n파일: a.txt, b.txt';
const ONE_FILE_REPLAN = '### T1: 첫 작업\n완료 조건: 첫 작업이 끝남\n파일: a.txt';

function resolvedDef(defId: string) {
  const result = resolveDefinition(PRESETS.find((p) => p.id === defId)!, new FlowPolicy({ combos: COMBOS.map((c) => ({ ...c })) }));
  if (!result.ok) throw new Error(result.reasons.join(' '));
  return result.def;
}

async function seededRun(id: string, defId: string, over: Partial<FlowRun>): Promise<FlowRun> {
  const definition = resolvedDef(defId);
  return {
    id, rev: 0, defId, defName: definition.name, definition, instruction: '할 일', repoId: 'repo', repoKey: 'unused',
    docDirId: 'docs', status: 'running', current: definition.nodes[0].id,
    steps: Object.fromEntries(definition.nodes.map((n) => [n.id, emptyStep(n.id)])),
    artifacts: [], chat: [], decisions: [], pauseSeq: 0, createdAt: 1, updatedAt: 1,
    ...over,
  };
}

function seededRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-engine-seed-'));
  fs.mkdirSync(path.join(root, 'repo'));
  fs.mkdirSync(path.join(root, 'docs'));
  return root;
}

function repoKeyOf(dir: string): string {
  const real = fs.realpathSync.native(dir);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

test('(a) design-then-implement runs chat, implement, review and report with the settings the catalog resolved', async (t) => {
  const fx = setup(t);
  let worktreeAtFirstCall: boolean | undefined;
  fx.agent.script = (req) => {
    worktreeAtFirstCall ??= fs.existsSync(req.cwd);
    return undefined;
  };
  const started = await fx.start();
  assert.equal(started.status, 'running');
  assert.ok(started.worktree);
  await fx.confirmChat(started.id);
  const run = await fx.until(started.id, (r) => r.status === 'done');

  const resolved = fx.catalog.resolve('design-then-implement');
  assert.ok(resolved.ok);
  assert.deepEqual(run.definition, resolved.def);
  const node = (id: string) => resolved.def.nodes.find((n) => n.id === id)!;
  assert.deepEqual(fx.agent.calls.map((c) => [roleOf(c), c.ai, c.model, c.effort, c.writes]), [
    ['chat', 'claude', node('chat').roles![0].model, node('chat').roles![0].effort, false],
    ['summary', 'claude', node('chat').roles![0].model, node('chat').roles![0].effort, false],
    ['implement', 'codex', node('implement').roles![0].model, node('implement').roles![0].effort, true],
    ['review', 'codex', node('review').roles![0].model, node('review').roles![0].effort, false],
  ]);
  assert.equal(node('chat').roles![0].model, 'claude-m');
  assert.equal(worktreeAtFirstCall, true);
  for (const call of fx.agent.calls) assert.equal(call.cwd, run.worktree);
  assert.deepEqual(Object.values(run.steps).map((s) => [s.nodeId, s.status]), [
    ['chat', 'done'], ['implement', 'done'], ['review', 'done'], ['report', 'done'],
  ]);
  assert.ok(run.finishedAt);
  assert.equal(run.current, null);
  assert.deepEqual(run.artifacts.map((a) => [a.nodeId, a.kind, a.version, a.active]), [
    ['chat', 'doc', 1, true], ['implement', 'doc', 1, true], ['review', 'doc', 1, true], ['report', 'report', 1, true],
  ]);
});

test('(b) a failure with onFail ask stops at a failure pause', async (t) => {
  const fx = setup(t);
  fx.agent.script = (_req, role) => (role === 'implement' ? FAIL('boom') : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  const run = await fx.pauseOf(id, 'failure');
  assert.equal(run.status, 'failed');
  assert.equal(run.steps.implement.status, 'failed');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && /boom/.test(pause.error) && !pause.permission);
  assert.equal(run.steps.implement.attempts.at(-1)!.outcome, 'failed');
  // Skipping the only implementation would leave the review with nothing done before it.
  await rejectsWith(fx.engine.resolve(id, 'implement', 'skip'), 'bad_request', /건너뛰면 다음 검토 단계 앞에 완료된 구현이 없어짐/);
});

test('(b) onFail skip hands the skipped step input to the next step', async (t) => {
  const def = linearDef('skip-draft', [
    { id: 'chat', kind: 'chat', ai: 'claude' },
    { id: 'draft', kind: 'write', ai: 'claude', onFail: { mode: 'skip' } },
    { id: 'final', kind: 'write', ai: 'claude' },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def] });
  const briefs: string[] = [];
  fx.agent.script = (req, role) => {
    if (role !== 'write') return undefined;
    briefs.push(req.brief);
    return briefs.length === 1 ? FAIL('draft broke') : undefined;
  };
  const { id } = await fx.start({ defId: 'skip-draft' });
  await fx.confirmChat(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(run.steps.draft.status, 'skipped');
  assert.equal(briefs.length, 2);
  for (const brief of briefs) {
    assert.match(brief, /# 직전 산출물: chat v1/);
    assert.match(brief, /대화 요약/);
  }
});

test('(b) a manual skip goes on with the skipped step input when the next step still has what it needs', async (t) => {
  const fx = setup(t);
  fx.agent.script = (_req, role) => (role === 'plan' ? FAIL('plan broke') : undefined);
  const { id } = await fx.start({ defId: 'sdd', startKind: 'write', priorArtifact: '세션에서 끝낸 설계' });
  await fx.pauseOf(id, 'failure');
  await fx.engine.resolve(id, 'plan', 'skip');
  const run = await fx.pauseOf(id, 'approve');
  assert.equal(run.steps.plan.status, 'skipped');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'approve');
  assert.equal(run.artifacts.find((a) => a.id === pause.artifactId)!.kind, 'prior');
});

test('(b) skip is refused for an approval and when the next approval would have nothing to show', async (t) => {
  const fx = setup(t);
  fx.agent.script = (_req, role) => (role === 'plan' ? FAIL('plan broke') : undefined);
  // From the plan step without a prior artifact the approval could only show the plan.
  const { id } = await fx.start({ defId: 'sdd', startKind: 'write' });
  await fx.pauseOf(id, 'failure');
  await rejectsWith(fx.engine.resolve(id, 'plan', 'skip'), 'bad_request', /사람 확인.*산출물/);

  // An approval that is waiting after a restart (between steps) cannot be skipped either.
  fx.agent.script = () => undefined;
  await fx.engine.resolve(id, 'plan', 'retry');
  await fx.pauseOf(id, 'approve');
  fx.store.update(id, (r) => {
    r.status = 'running';
    r.steps.approve.status = 'pending';
    delete r.steps.approve.pause;
  });
  await fx.engine.stop();
  const fx2 = fx.restart();
  await fx2.engine.recover();
  const run = fx2.get(id);
  assert.equal(run.steps.approve.pause?.kind, 'recovery');
  await rejectsWith(fx2.engine.resolve(id, 'approve', 'skip'), 'bad_request', /사람 확인 단계/);
});

test('(c) onFail retry 2 tries three times and then stops at a failure', async (t) => {
  const def = linearDef('retry-write', [
    { id: 'draft', kind: 'write', ai: 'claude', onFail: { mode: 'retry', times: 2 } },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def] });
  fx.agent.script = () => FAIL('nope');
  const { id } = await fx.start({ defId: 'retry-write' });
  const run = await fx.pauseOf(id, 'failure');
  assert.equal(fx.agent.calls.length, 3);
  assert.deepEqual(run.steps.draft.attempts.map((a) => a.outcome), ['failed', 'failed', 'failed']);
  assert.equal(run.status, 'failed');
});

test('(d) a blocked limit waits without calling the agent and recheck goes on once the window allows it', async (t) => {
  const fx = setup(t);
  fx.limitValues.codex = BUSY_CODEX;
  const { id } = await fx.startWaiting();
  await fx.confirmChat(id);
  let run = await fx.pauseOf(id, 'limit_wait');
  assert.equal(run.status, 'awaiting');
  assert.equal(run.steps.implement.status, 'limit_wait');
  const first = fx.pause(id);
  assert.ok(first.kind === 'limit_wait' && first.ai === 'codex' && /Codex/.test(first.reason));
  assert.deepEqual(fx.agent.roles(), ['summary']);

  await fx.engine.resolve(id, 'implement', 'recheck');
  run = await fx.until(id, (r) => r.steps.implement.pause?.kind === 'limit_wait' && r.steps.implement.pause.visit > first.visit);
  assert.deepEqual(fx.agent.roles(), ['summary']);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'skip'), 'bad_request', /한도/);

  fx.limitValues.codex = { fiveHour: { usedPercent: 10, resetsAt: null }, updatedAt: 0 };
  await fx.engine.resolve(id, 'implement', 'recheck');
  run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.roles(), ['summary', 'implement', 'review']);
  const implement = run.steps.implement.attempts[0];
  assert.equal(implement.limitBefore?.limits?.fiveHour?.usedPercent, 10);
  assert.equal(implement.limitAfter?.ai, 'codex');
});

test('a lowered percentage applies to the next call without a restart', async (t) => {
  const def = linearDef('two-writes', [
    { id: 'first', kind: 'write', ai: 'codex' },
    { id: 'second', kind: 'write', ai: 'codex' },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def] });
  fx.limitValues.codex = busy(30);
  let aborted: boolean | undefined;
  fx.agent.script = (req) => {
    if (fx.agent.calls.length === 1) {
      fx.setPolicy({ pauseAt: { codex: 20 } });
      aborted = req.signal.aborted;
    }
    return undefined;
  };
  const { id } = await fx.start({ defId: def.id });
  let run = await fx.pauseOf(id, 'limit_wait');
  assert.equal(aborted, false);
  assert.equal(run.current, 'second');
  assert.equal(run.steps.first.attempts[0].outcome, 'completed');
  assert.equal(fx.agent.calls.length, 1);

  fx.setPolicy({ pauseAt: { codex: 90 } });
  await settle();
  assert.equal(fx.get(id).steps.second.status, 'limit_wait');
  assert.equal(fx.agent.calls.length, 1);

  await fx.engine.resolve(id, 'second', 'recheck');
  run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(fx.agent.calls.length, 2);
});

test('(d) limits are read for each attempt, retry and per-task review with that call (ai, model)', async (t) => {
  const fx = setup(t);
  let failedOnce = false;
  fx.agent.script = (_req, role) => {
    if (role === 'implement' && !failedOnce) {
      failedOnce = true;
      return FAIL('first try');
    }
    return undefined;
  };
  const { id } = await fx.startWaiting({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  await fx.pauseOf(id, 'failure');
  await fx.engine.resolve(id, 'implement', 'retry');
  const run = await fx.until(id, (r) => r.status === 'done');
  const attempts = Object.values(run.steps).flatMap((s) => s.attempts).sort((a, b) => a.startedAt - b.startedAt);
  assert.deepEqual(attempts.map((a) => roleOfAttempt(run, a.id)), ['summary', 'plan', 'implement', 'implement', 'review', 'implement', 'review', 'review']);
  assert.deepEqual(attempts.map((a) => a.role ?? '-'), ['-', '-', 'implement', 'implement', 'review', 'implement', 'review', 'review']);
  assert.deepEqual(fx.limitCalls, attempts.flatMap((a) => [[a.ai, a.model], [a.ai, a.model]]));
  const reviewEach = run.definition.nodes.find((n) => n.id === 'implement')!.implement!.taskReview!.reviewers[0][0];
  const taskReview = run.steps.implement.attempts.find((a) => a.ai === reviewEach.ai && a.taskId === 'T1' && !a.checkpoint.headBefore)!;
  assert.equal(taskReview.limitBefore?.model, reviewEach.model);
  for (const a of attempts) {
    assert.deepEqual([a.limitBefore?.ai, a.limitBefore?.model], [a.ai, a.model]);
    assert.deepEqual([a.limitAfter?.ai, a.limitAfter?.model], [a.ai, a.model]);
  }
});

function roleOfAttempt(run: FlowRun, attemptId: string): string {
  for (const step of Object.values(run.steps)) {
    const a = step.attempts.find((x) => x.id === attemptId);
    if (!a) continue;
    const kind = run.definition.nodes.find((n) => n.id === step.nodeId)!.kind;
    if (kind === 'chat') return 'summary';
    if (kind === 'write') return 'plan';
    if (kind === 'implement') return a.checkpoint.headBefore ? 'implement' : 'review';
    return kind;
  }
  return 'missing';
}

test('(e) a second start on the same repository, also through a junction, goes on while the first creates its worktree', async (t) => {
  const root = seededRoot();
  const alias = path.join(root, 'alias');
  fs.symlinkSync(path.join(root, 'repo'), alias, 'junction');
  const fx = setup(t, { root, extraRepos: [{ id: 'alias', path: alias }] });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gate = deferred();
  fx.wt.createGate = gate.promise;
  const first = fx.start();
  fx.wt.createGate = null;
  const others = [await fx.start(), await fx.start({ repoId: 'alias' })];
  for (const { id } of others) await fx.pauseOf(id, 'chat');
  gate.resolve();
  const run = await first;
  await fx.pauseOf(run.id, 'chat');
  assert.deepEqual([run, ...others].map((r) => r.repoKey), Array(3).fill(repoKeyOf(path.join(root, 'repo'))));
  assert.equal(new Set([run, ...others].map((r) => r.worktree)).size, 3);
});

test('(e) a failed worktree creation closes the run and a later start works', async (t) => {
  const fx = setup(t);
  fx.wt.createError = new Error('disk full');
  await assert.rejects(fx.start(), /disk full/);
  const [closed] = fx.store.list();
  assert.equal(closed.status, 'aborted');
  assert.ok(closed.finishedAt);
  fx.wt.createError = null;
  const run = await fx.start();
  assert.equal(run.status, 'running');
});

test('(f) cancel aborts the running call and a late success leaves no artifact, chat reply or progress', async (t) => {
  const fx = setup(t);
  const late = deferred<Partial<AgentResult>>();
  let signal: AbortSignal | undefined;
  fx.agent.script = (req, role) => {
    if (role !== 'chat') return undefined;
    signal = req.signal;
    return late.promise;
  };
  const { id } = await fx.startWaiting();
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'chat', '안녕');
  await fx.waitFor(() => signal !== undefined);
  await fx.engine.cancel(id);
  assert.equal(signal!.aborted, true);
  let run = fx.get(id);
  assert.equal(run.status, 'cancelled');
  assert.ok(run.finishedAt);
  late.resolve({ status: 'completed', text: '늦은 답' });
  run = await fx.until(id, (r) => r.steps.chat.attempts[0]?.outcome === 'stale');
  assert.deepEqual(run.chat.map((m) => m.role), ['user']);
  assert.equal(run.artifacts.length, 0);
  assert.equal(run.steps.chat.status, 'cancelled');
  assert.equal(run.status, 'cancelled');
  assert.equal(run.current, 'chat');
});

test('(g) start is refused with the reason when the allow-list is empty or the preset cannot be resolved', async (t) => {
  const fx = setup(t);
  fx.policyBox.current = new FlowPolicy(undefined);
  await rejectsWith(fx.start(), 'bad_request', /허용 목록이 비어 있음/);
  fx.setPolicy({ combos: [{ ...COMBOS[0] }] });
  const err = await rejectsWith(fx.start(), 'bad_request');
  const resolved = fx.catalog.resolve('design-then-implement');
  assert.ok(!resolved.ok);
  for (const reason of resolved.reasons) assert.ok(err.message.includes(reason), reason);
  assert.equal(fx.store.list().length, 0);
});

test('(h) startKind: implement after an approval is refused, write skips the chat and feeds it the prior artifact, a missing kind is refused', async (t) => {
  const fx = setup(t);
  await rejectsWith(fx.start({ defId: 'sdd', startKind: 'implement' }), 'bad_request', /사람 확인/);
  await rejectsWith(fx.start({ defId: 'design-then-implement', startKind: 'write' }), 'bad_request', /write/);
  const { id } = await fx.start({ defId: 'sdd', startKind: 'write', priorArtifact: '# 앞 설계\n세션에서 끝낸 설계' });
  const run = await fx.pauseOf(id, 'approve');
  assert.equal(run.steps.chat.status, 'skipped');
  const prior = run.artifacts.find((a) => a.kind === 'prior')!;
  assert.equal(path.basename(prior.file), `${id}-prior-v1.md`);
  assert.equal(fx.readDoc(prior.file), '# 앞 설계\n세션에서 끝낸 설계');
  assert.deepEqual(fx.agent.roles(), ['plan']);
  assert.match(fx.agent.calls[0].brief, /세션에서 끝낸 설계/);
});

test('(i) removing a combination during a pause turns the resume into a permission failure that cannot be skipped', async (t) => {
  const fx = setup(t);
  fx.limitValues.codex = BUSY_CODEX;
  const { id } = await fx.startWaiting();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'limit_wait');
  fx.setPolicy({ combos: [{ ...COMBOS[0] }, { ...COMBOS[2] }] });
  fx.limitValues.codex = null;
  await fx.engine.resolve(id, 'implement', 'recheck');
  const run = await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && pause.permission === true);
  assert.match(pause.error, /codex/);
  assert.equal(run.steps.implement.status, 'failed');
  assert.deepEqual(fx.agent.roles(), ['summary']);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'skip'), 'bad_request', /권한/);
});

test('preflight allows a Claude implementation only with full access and still refuses a Gemini one', async (t) => {
  const caps = { ...ALL_CAPS, claude: { readOnly: true, containedWrite: false }, gemini: { readOnly: true, containedWrite: false } };
  const fx = setup(t, { caps });
  const resolved = fx.catalog.resolve('sdd');
  assert.ok(resolved.ok);
  const withAi = (ai: 'claude' | 'gemini') => {
    const def = structuredClone(resolved.def);
    const node = def.nodes.find((n) => n.kind === 'implement')!;
    const combo = COMBOS.find((c) => c.ai === ai)!;
    node.roles = [{ ai, model: combo.model, effort: combo.effort }];
    return def;
  };
  const claudeProblems = fx.engine.preflight(withAi('claude'), 'implement').filter((r) => r.includes('(claude)') && r.includes('단계 "Implement"'));
  assert.deepEqual(claudeProblems, []);
  assert.ok(fx.engine.preflight(withAi('gemini'), 'implement').some((r) => r.includes('(gemini)')));
  fx.setPolicy({ allowFullAccessImplement: false });
  assert.ok(fx.engine.preflight(withAi('claude'), 'implement').some((r) => r.includes('(claude)') && r.includes('전체 권한이 꺼져 있음')));
});

test('a gemini implementation is allowed only with full access and a measured write', async (t) => {
  const def = linearDef('gemini-implement', [
    { id: 'implement', kind: 'implement', ai: 'gemini', implement: { mode: 'sequential' } },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def] });
  const { id } = await fx.start({ defId: def.id });
  await fx.until(id, (r) => r.status !== 'running');
  const implement = fx.agent.calls.filter((req) => roleOf(req) === 'implement');
  assert.ok(implement.length > 0);
  assert.ok(implement.every((req) => req.ai === 'gemini' && req.fullAccess));

  fx.setPolicy({ allowFullAccessImplement: false });
  await rejectsWith(fx.start({ defId: def.id }), 'bad_request', /구현 단계 전체 권한이 꺼져 있음/);

  const unmeasured = setup(t, { defs: [def], caps: { ...ALL_CAPS, gemini: { ...ALL_CAPS.gemini, fullWrite: false } } });
  await rejectsWith(unmeasured.start({ defId: def.id }), 'bad_request', /구현 쓰기를 실측으로 확인하지 못함/);
});

test('(i) a step start rechecks the policy, and preflight reports combinations and capabilities', async (t) => {
  const fx = setup(t, { caps: { ...ALL_CAPS, claude: { readOnly: false, containedWrite: false } } });
  const resolved = fx.catalog.resolve('sdd');
  assert.ok(resolved.ok);
  const reasons = fx.engine.preflight(resolved.def, 'chat');
  assert.ok(reasons.some((r) => r.includes('단계 "Design"') && r.includes('claude')), reasons.join('\n'));
  assert.ok(reasons.some((r) => r.includes('단계 "Write plan"')), reasons.join('\n'));
  assert.deepEqual(fx.engine.preflight(resolved.def, 'implement'), []);
  await rejectsWith(fx.start({ defId: 'sdd' }), 'bad_request', /단계 "Design"/);

  const fx2 = setup(t);
  const hold = deferred<Partial<AgentResult>>();
  fx2.agent.script = (_req, role) => (role === 'summary' ? hold.promise : undefined);
  const { id } = await fx2.startWaiting();
  await fx2.confirmChat(id);
  await fx2.waitFor(() => fx2.agent.calls.length === 1);
  fx2.setPolicy({ allowFullAccessImplement: false });
  hold.resolve({});
  await fx2.pauseOf(id, 'failure');
  const pause = fx2.pause(id);
  assert.ok(pause.kind === 'failure' && pause.permission === true && /전체 권한/.test(pause.error), JSON.stringify(pause));
  const run = fx2.get(id);
  assert.equal(run.current, 'implement');
  assert.equal(run.steps.chat.status, 'done');
  assert.deepEqual(fx2.agent.roles(), ['summary']);
});

test('an answer that a permission check stopped is refused, and what was said in a chat is kept', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'approve');
  const { visit } = fx.pause(id);
  fx.setPolicy({ allowFullAccessImplement: false });
  const rejection = { nodeId: 'approve', visit, action: 'reject', artifactVersion: 1, comment: '고칠 점' } as const;
  await rejectsWith(fx.engine.decide(id, rejection), 'conflict', /답을 적용하지 못함/);
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && pause.permission === true);
  assert.equal(fx.get(id).decisions.some(({ action }) => action === 'reject'), false);
  fx.setPolicy({});
  await fx.engine.resolve(id, 'approve', 'retry', { visit: pause.visit });
  await fx.pauseOf(id, 'approve');

  const def = linearDef('write-only', [{ id: 'write', kind: 'write', ai: 'claude' }, { id: 'report', kind: 'report' }]);
  const written = setup(t, { defs: [def] });
  written.agent.script = () => FAIL('x');
  const failed = await written.start({ defId: def.id });
  await written.pauseOf(failed.id, 'failure');
  written.setPolicy({ repos: [] });
  await rejectsWith(written.engine.resolve(failed.id, 'write', 'skip'), 'conflict', /답을 적용하지 못함/);
  assert.equal(written.get(failed.id).steps.write.status, 'failed');

  const chat = setup(t);
  const talk = await chat.start();
  await chat.pauseOf(talk.id, 'chat');
  chat.setPolicy({ disabledAis: ['codex', 'gemini'], combos: [] });
  await chat.engine.chatSend(talk.id, 'chat', '이어서');
  await chat.pauseOf(talk.id, 'failure');
  assert.equal(chat.get(talk.id).chat.at(-1)?.text, '이어서', 'a retry answers it, so sending it again would say it twice');
});

test('a run stops with the reason when its AI was turned off meanwhile', async (t) => {
  const fx = setup(t);
  const { id } = await fx.startWaiting();
  await fx.pauseOf(id, 'chat');
  fx.setPolicy({ disabledAis: ['codex'] });
  await fx.engine.chatConfirm(id, 'chat');
  await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && pause.permission === true, JSON.stringify(pause));
  assert.match(pause.error, /\(codex\): Codex\(GPT\)가 꺼져 있음/);
  assert.equal(fx.get(id).current, 'implement');
  assert.deepEqual(fx.agent.roles(), ['summary']);

  const template = PRESETS.find((p) => p.id === 'design-then-implement')!;
  const reasons = fx.engine.preflight(template, 'implement');
  assert.deepEqual(reasons, ['Implement', 'Review'].map((name) =>
    `단계 "${name}" roles(codex): Codex(GPT)가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)`));
});

test('a permission turned off while the call is being prepared stops it', async (t) => {
  for (const [change, reason] of [
    [{ allowFullAccessImplement: false }, /구현 단계 전체 권한이 꺼져 있음\(설정 > 작업 루틴의 "구현 허용"에서 켬\)/],
    [{ disabledAis: ['codex'] }, /Codex\(GPT\)가 꺼져 있음/],
  ] as const) {
    const gate = deferred();
    // The limit lookup comes after the step has read HEAD, so this gate holds only the HEAD read that prepares the call.
    const fx = setup(t, { limitsFor: (ai) => {
      if (ai === 'codex') fx.wt.headGate = gate.promise;
      return null;
    } });
    const { id } = await fx.startWaiting();
    await fx.confirmChat(id);
    await fx.waitFor(() => fx.wt.headWaiting);
    fx.setPolicy(change);
    gate.resolve();
    await fx.until(id, (r) => r.status !== 'running');
    const pause = fx.pause(id);
    assert.ok(pause.kind === 'failure' && pause.permission === true, JSON.stringify(pause));
    assert.match(pause.error, reason);
    assert.deepEqual(fx.agent.roles(), ['summary']);
    assert.deepEqual(fx.get(id).steps.implement.attempts, []);
  }
});

test('a run cancelled while the call is being prepared stays cancelled when its AI is turned off', async (t) => {
  const gate = deferred();
  const fx = setup(t, { limitsFor: (ai) => {
    if (ai === 'codex') fx.wt.headGate = gate.promise;
    return null;
  } });
  const { id } = await fx.startWaiting();
  await fx.confirmChat(id);
  await fx.waitFor(() => fx.wt.headWaiting);
  await fx.engine.cancel(id);
  fx.setPolicy({ disabledAis: ['codex'] });
  gate.resolve();
  await settle();
  const run = fx.get(id);
  assert.equal(run.status, 'cancelled');
  assert.equal(run.steps.implement.pause, undefined);
  assert.deepEqual(fx.agent.roles(), ['summary']);
});

test('turning an AI off leaves a call in progress alone', async (t) => {
  const fx = setup(t);
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'implement' ? hold.promise : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.waitFor(() => fx.agent.roles().includes('implement'));
  fx.setPolicy({ disabledAis: ['codex'], allowFullAccessImplement: false });
  await settle();
  const call = fx.agent.calls.at(-1)!;
  assert.equal(call.signal.aborted, false);
  hold.resolve({ text: '구현 결과' });
  const run = await fx.pauseOf(id, 'failure');
  assert.equal(call.signal.aborted, false);
  assert.equal(run.current, 'review');
  assert.equal(run.steps.implement.status, 'done');
  assert.equal(run.steps.implement.attempts[0].outcome, 'completed');
  assert.ok(run.artifacts.some((a) => a.nodeId === 'implement' && fx.readDoc(a.file).includes('구현 결과')));
});

test('(j) an unconfirmed end blocks retry until recheck confirms it', async (t) => {
  let state: 'ended' | 'running' | 'unknown' = 'unknown';
  const fx = setup(t, { confirmEnded: async () => state });
  fx.agent.script = (req, role) => {
    if (role !== 'implement') return undefined;
    if (state === 'ended') return undefined;
    req.onHandle({ kind: 'process', pid: 4242, parentPid: 1, creationTime: 'ct' });
    return FAIL('lost', { terminationConfirmed: false });
  };
  const { id } = await fx.start();
  await fx.confirmChat(id);
  let run = await fx.pauseOf(id, 'failure');
  assert.equal(run.steps.implement.attempts[0].termination, 'unconfirmed');
  assert.deepEqual(run.steps.implement.attempts[0].handles, [{ kind: 'process', pid: 4242, parentPid: 1, creationTime: 'ct' }]);
  assert.ok(run.steps.implement.retryBlockedReason);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'retry'), 'conflict', /종료/);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'skip'), 'conflict', /종료/);

  await fx.engine.resolve(id, 'implement', 'recheck');
  assert.equal(fx.get(id).steps.implement.attempts[0].termination, 'unconfirmed');
  state = 'ended';
  await fx.engine.resolve(id, 'implement', 'recheck');
  run = fx.get(id);
  assert.equal(run.steps.implement.attempts[0].termination, 'confirmed');
  assert.equal(run.steps.implement.retryBlockedReason, undefined);
  await fx.engine.resolve(id, 'implement', 'retry');
  await fx.until(id, (r) => r.status === 'done');
});

test('(j) an aborted run cannot be cleaned up while the end is unconfirmed, until a recheck on the closed run confirms it', async (t) => {
  let state: 'ended' | 'unknown' = 'unknown';
  const fx = setup(t, { confirmEnded: async () => state });
  fx.agent.script = (req, role) => {
    if (role !== 'implement') return undefined;
    req.onHandle({ kind: 'process', pid: 4242, parentPid: 1, creationTime: 'ct' });
    return FAIL('lost', { terminationConfirmed: false });
  };
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'failure');
  await fx.engine.resolve(id, 'implement', 'abort');
  const closed = fx.get(id);
  assert.equal(closed.status, 'aborted');
  assert.ok(closed.finishedAt);
  await rejectsWith(fx.engine.cleanup(id), 'conflict', /종료를 확인하지 못한/);
  assert.deepEqual(fx.wt.removed, []);
  state = 'ended';
  await fx.engine.resolve(id, 'implement', 'recheck');
  assert.equal(fx.get(id).steps.implement.attempts[0].termination, 'confirmed');
  await fx.engine.cleanup(id);
  assert.deepEqual(fx.wt.removed, [id]);
});

test('(j) recover() ends a live process by its recorded identity, takes a reused pid as ended and leaves an unreadable Codex turn unconfirmed', async (t) => {
  const root = seededRoot();
  let rows: ProcessIdentity[] = [
    { pid: 100, parentPid: 1, creationTime: 'A' },
    { pid: 101, parentPid: 100, creationTime: 'B' },
    { pid: 200, parentPid: 1, creationTime: 'NEW' },
  ];
  const ended: ProcessIdentity[][] = [];
  const deps = {
    queryProcesses: async () => rows,
    endProcesses: async (targets: ProcessIdentity[]) => {
      ended.push(targets);
      rows = rows.filter((r) => !targets.some((x) => x.pid === r.pid));
    },
    codexDaemon: async () => 'up' as const,
    codexRequest: async () => { throw new Error('turn list failed'); },
  };
  const attempt = (no: number, handles: FlowRun['steps'][string]['attempts'][number]['handles']) => ({
    no, id: `a${no}`, ai: 'codex' as const, model: 'codex-m', effort: 'high', startedAt: no, handles,
    termination: 'running' as const, checkpoint: { commits: [], artifactIds: [] },
  });
  seedRun(path.join(root, 'runs'), await seededRun('r1', 'design-then-implement', {
    worktree: path.join(root, 'wt'), baseCommit: 'base0', current: 'implement',
    steps: {
      chat: emptyStep('chat', { status: 'done' }),
      implement: emptyStep('implement', {
        status: 'running',
        currentAttemptId: 'a3',
        attempts: [
          attempt(1, [{ kind: 'process', pid: 100, parentPid: 1, creationTime: 'A' }]),
          attempt(2, [{ kind: 'process', pid: 200, parentPid: 1, creationTime: 'OLD' }]),
          attempt(3, [{ kind: 'codex-turn', threadId: 'th', turnId: 'tu' }]),
        ],
      }),
      review: emptyStep('review'),
      report: emptyStep('report'),
    },
  }));
  fs.mkdirSync(path.join(root, 'wt'));
  const fx = setup(t, { root, confirmEnded: (h) => confirmEnded(h, deps), endHandle: (h) => endHandle(h, deps) });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await fx.engine.recover();
  const run = fx.get('r1');
  assert.equal(run.status, 'aborted');
  assert.equal(run.steps.implement.pause?.kind, 'recovery');
  assert.deepEqual(run.steps.implement.attempts.map((a) => a.termination), ['confirmed', 'confirmed', 'unconfirmed']);
  assert.deepEqual(ended, [[{ pid: 101, parentPid: 100, creationTime: 'B' }, { pid: 100, parentPid: 1, creationTime: 'A' }]]);
  assert.match(run.steps.implement.retryBlockedReason ?? '', /Codex/);
  await rejectsWith(fx.engine.resolve('r1', 'implement', 'retry'), 'conflict', /종료/);
});

test('(j) an unconfirmed attempt without any handle stays unconfirmed on recheck and only release lets it go', async (t) => {
  const fx = setup(t, { confirmEnded: async () => 'ended' });
  fx.agent.script = (_req, role) => (role === 'implement' ? FAIL('turn/start was not answered', { terminationConfirmed: false }) : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'failure');
  await fx.engine.resolve(id, 'implement', 'recheck');
  const run = fx.get(id);
  assert.equal(run.steps.implement.attempts[0].termination, 'unconfirmed');
  assert.match(run.steps.implement.retryBlockedReason ?? '', /핸들/);
  assert.equal(fx.confirmCalls.length, 0);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'retry'), 'conflict', /종료/);
  const pause = fx.pause(id);
  await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'release' });
  assert.equal(fx.get(id).steps.implement.attempts[0].termination, 'abandoned');
  await fx.engine.cleanup(id);
  assert.deepEqual(fx.wt.removed, [id]);
});

test('(n) recover() blocks retry while index.lock remains and notes a moved HEAD and uncommitted changes, which the retried brief mentions', async (t) => {
  const root = seededRoot();
  const wt = path.join(root, 'wt');
  const gitDir = path.join(root, 'gitdir');
  fs.mkdirSync(wt);
  fs.mkdirSync(gitDir);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitDir}\n`);
  fs.writeFileSync(path.join(gitDir, 'index.lock'), '');
  seedRun(path.join(root, 'runs'), await seededRun('r1', 'design-then-implement', {
    worktree: wt, baseCommit: 'base0', current: 'implement', repoKey: repoKeyOf(path.join(root, 'repo')),
    steps: {
      chat: emptyStep('chat', { status: 'done' }),
      implement: emptyStep('implement', {
        status: 'running',
        attempts: [{
          no: 1, id: 'a1', ai: 'codex', model: 'codex-m', effort: 'high', taskId: 'T1', startedAt: 1,
          handles: [{ kind: 'process', pid: 5, parentPid: 1, creationTime: 'c' }], termination: 'running',
          checkpoint: { headBefore: 'base0', commits: [], artifactIds: [] },
        }],
      }),
      review: emptyStep('review'), report: emptyStep('report'),
    },
  }));
  const fx = setup(t, { root });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fx.wt.head = 'c9';
  fx.wt.dirty = true;
  await fx.engine.recover();
  let run = fx.get('r1');
  const pause = run.steps.implement.pause;
  assert.ok(pause?.kind === 'recovery');
  assert.match(pause.reason, /허브 재시작으로 중단/);
  assert.match(pause.reason, /HEAD\(c9\).*base0/);
  assert.match(pause.reason, /커밋되지 않은 변경/);
  assert.equal(run.steps.implement.attempts[0].termination, 'confirmed');
  assert.match(run.steps.implement.retryBlockedReason ?? '', /index\.lock/);
  await rejectsWith(fx.engine.resolve('r1', 'implement', 'retry'), 'conflict', /index\.lock/);

  fs.rmSync(path.join(gitDir, 'index.lock'));
  await fx.engine.resolve('r1', 'implement', 'recheck');
  run = fx.get('r1');
  assert.equal(run.steps.implement.retryBlockedReason, undefined);
  assert.equal(run.steps.implement.pause?.visit, pause.visit);
  await fx.engine.resolve('r1', 'implement', 'retry');
  await fx.until('r1', (r) => r.status === 'done');
  const brief = fx.agent.calls.find((c) => roleOf(c) === 'implement')!.brief;
  assert.match(brief, /이전 시도가 남긴 상태/);
  assert.match(brief, /HEAD\(c9\)/);
  assert.match(brief, /커밋되지 않은 변경/);
});

test('(k) chatSend and chatConfirm at once: one of them is a conflict', async (t) => {
  const fx = setup(t);
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'chat' ? hold.promise : undefined);
  const { id } = await fx.startWaiting();
  await fx.pauseOf(id, 'chat');
  const results = await Promise.allSettled([fx.engine.chatSend(id, 'chat', '안녕'), fx.engine.chatConfirm(id, 'chat')]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
  assert.equal(rejected.reason.code, 'conflict');
  hold.resolve({});
});

test('(k) the same decision sent twice at once succeeds only once', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'approve');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'approve');
  const d = { nodeId: 'approve', visit: pause.visit, action: 'approve' as const, artifactVersion: pause.artifactVersion };
  const results = await Promise.allSettled([fx.engine.decide(id, d), fx.engine.decide(id, d)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(fx.get(id).decisions.filter((x) => x.action === 'approve').length, 1);
});

test('(k) retry while a recheck holds the run is a conflict', async (t) => {
  const gate = deferred<'ended'>();
  let checks = 0;
  const fx = setup(t, { confirmEnded: async () => (++checks === 1 ? gate.promise : 'ended') });
  fx.agent.script = (req, role) => {
    if (role !== 'implement') return undefined;
    req.onHandle({ kind: 'process', pid: 7, parentPid: 1, creationTime: 'ct' });
    return FAIL('lost', { terminationConfirmed: false });
  };
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'failure');
  const recheck = fx.engine.resolve(id, 'implement', 'recheck');
  await rejectsWith(fx.engine.resolve(id, 'implement', 'retry'), 'conflict', /처리하는 중/);
  gate.resolve('ended');
  await recheck;
  assert.equal(fx.get(id).steps.implement.attempts[0].termination, 'confirmed');
});

test('(l) cleanup is refused for an unfinished run and removes the worktree once it ended', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start();
  await fx.pauseOf(id, 'chat');
  await rejectsWith(fx.engine.cleanup(id), 'conflict');
  await fx.engine.cancel(id);
  await fx.engine.cleanup(id);
  assert.deepEqual(fx.wt.removed, [id]);
});

test('cleaning up keeps the last commit, and goes on when it cannot be read', async (t) => {
  const fx = setup(t);
  const cleaned = async (unreadable: boolean) => {
    const { id } = await fx.start();
    const { worktree } = await fx.pauseOf(id, 'chat');
    await fx.engine.cancel(id);
    fx.wt.head = 'tip1';
    if (unreadable) fx.wt.headErrors.add(worktree!);
    await fx.engine.cleanup(id);
    assert.ok(fx.wt.removed.includes(id));
    return fx.get(id);
  };
  const kept = await cleaned(false);
  assert.deepEqual([kept.lastCommit, kept.worktree], ['tip1', undefined]);
  await fx.engine.cleanup(kept.id);
  assert.equal(fx.get(kept.id).lastCommit, 'tip1');
  const unread = await cleaned(true);
  assert.deepEqual(['lastCommit' in unread, unread.worktree], [false, undefined]);
});

test('a second cleanup keeps the last commit the first one saved', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start();
  await fx.pauseOf(id, 'chat');
  await fx.engine.cancel(id);
  fx.wt.head = 'tip1';
  const { removedFrom } = fx.wt;
  Object.defineProperty(fx.wt, 'removedFrom', { get: () => { throw new Error('folder in use'); }, configurable: true });
  await assert.rejects(fx.engine.cleanup(id), /folder in use/);
  assert.deepEqual([fx.get(id).lastCommit, fx.get(id).worktree !== undefined], ['tip1', true]);
  Object.defineProperty(fx.wt, 'removedFrom', { value: removedFrom });
  fx.wt.head = 'around';
  await fx.engine.cleanup(id);
  assert.deepEqual([fx.get(id).lastCommit, fx.get(id).worktree], ['tip1', undefined]);
});

test('(m) changes made while an agent call is pending survive the call ending', async (t) => {
  const fx = setup(t);
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'summary' ? hold.promise : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.waitFor(() => fx.agent.calls.length === 1);
  fx.store.update(id, (r) => { r.chat.push({ nodeId: 'chat', role: 'user', text: '끼어든 기록', at: 1, attemptId: '' }); });
  hold.resolve({});
  const run = await fx.until(id, (r) => r.steps.chat.status === 'done');
  assert.ok(run.chat.some((m) => m.text === '끼어든 기록'));
  assert.equal(run.artifacts.filter((a) => a.nodeId === 'chat').length, 1);
});

test('(m) a cancel during an agent call is not undone when the call ends', async (t) => {
  const fx = setup(t);
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'implement' ? hold.promise : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.waitFor(() => fx.agent.roles().includes('implement'));
  await fx.engine.cancel(id);
  hold.resolve({});
  const run = await fx.until(id, (r) => r.steps.implement.attempts[0]?.outcome === 'stale');
  await settle();
  const after = fx.get(id);
  assert.equal(after.status, 'cancelled');
  assert.equal(after.steps.implement.status, 'cancelled');
  assert.equal(after.steps.review.status, 'pending');
  assert.deepEqual(fx.wt.commits, []);
  assert.equal(run.artifacts.filter((a) => a.nodeId === 'implement').length, 0);
});

test('(n) recover() marks a run that was creating its worktree and a run between steps; the first can only be aborted and cleaned', async (t) => {
  const root = seededRoot();
  const runs = path.join(root, 'runs');
  seedRun(runs, await seededRun('creating', 'design-then-implement', { repoKey: repoKeyOf(path.join(root, 'repo')) }));
  seedRun(runs, await seededRun('between', 'design-then-implement', {
    worktree: path.join(root, 'wt'), baseCommit: 'base0', current: 'implement',
    steps: { chat: emptyStep('chat', { status: 'done' }), implement: emptyStep('implement'), review: emptyStep('review'), report: emptyStep('report') },
  }));
  fs.mkdirSync(path.join(root, 'wt'));
  const fx = setup(t, { root });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await fx.engine.recover();

  const creating = fx.get('creating');
  assert.equal(creating.status, 'aborted');
  assert.ok(creating.steps.chat.pause?.kind === 'recovery' && /worktree 생성 중/.test(creating.steps.chat.pause.reason));
  const between = fx.get('between');
  assert.equal(between.status, 'aborted');
  assert.ok(between.steps.implement.pause?.kind === 'recovery' && /단계 사이/.test(between.steps.implement.pause.reason));

  await rejectsWith(fx.engine.resolve('creating', 'chat', 'retry'), 'bad_request', /worktree/);
  await rejectsWith(fx.engine.resolve('creating', 'chat', 'skip'), 'bad_request', /worktree/);
  await rejectsWith(fx.engine.cleanup('creating'), 'conflict');
  await fx.engine.resolve('creating', 'chat', 'abort');
  assert.ok(fx.get('creating').finishedAt);
  await fx.engine.cleanup('creating');
  assert.deepEqual(fx.wt.removed, ['creating']);
});

test('(n) a run waiting in chat when the hub died accepts chatSend after a restart', async (t) => {
  const root = seededRoot();
  seedRun(path.join(root, 'runs'), {
    ...(await seededRun('waiting', 'design-then-implement', {
      worktree: path.join(root, 'wt'), baseCommit: 'base0', status: 'awaiting', pauseSeq: 1, repoKey: repoKeyOf(path.join(root, 'repo')),
      steps: {
        chat: emptyStep('chat', { status: 'awaiting', pause: { visit: 1, kind: 'chat' }, startedAt: 1 }),
        implement: emptyStep('implement'), review: emptyStep('review'), report: emptyStep('report'),
      },
    })),
    busy: true,
  });
  fs.mkdirSync(path.join(root, 'wt'));
  const fx = setup(t, { root });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await fx.engine.recover();
  assert.equal(fx.get('waiting').status, 'awaiting');
  await fx.engine.chatSend('waiting', 'chat', '다시 왔다');
  await fx.until('waiting', (r) => r.chat.some((m) => m.role === 'ai'));
});

test('(n) stop() first saves what markInterrupted() would, then records the runner result', async (t) => {
  const fx = setup(t);
  fx.agent.script = (req, role) => (role === 'chat' ? FakeAgent.untilAborted(req, { terminationConfirmed: true }) : undefined);
  const { id } = await fx.startWaiting();
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'chat', '안녕');
  await fx.until(id, (r) => r.steps.chat.attempts.length === 1);

  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-mark-'));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  const before = fx.get(id);
  delete before.steps.chat.currentAttemptIds;
  seedRun(copy, before);
  const [expected] = new RunStore(copy).markInterrupted();

  const events: FlowRun[] = [];
  fx.engine.on('run', (r: FlowRun) => events.push(r));
  await fx.engine.stop();
  const saved = events.find((r) => r.status === 'aborted');
  assert.ok(saved);
  saved.steps.chat.pause!.since = expected.steps.chat.pause!.since;
  const shape = (r: FlowRun) => ({ status: r.status, current: r.current, pauseSeq: r.pauseSeq, steps: r.steps, finishedAt: r.finishedAt });
  assert.deepEqual(shape(saved), shape(expected));
  assert.equal(saved.steps.chat.attempts[0].termination, 'running');
  const final = fx.get(id);
  assert.equal(final.steps.chat.attempts[0].termination, 'confirmed');
  assert.equal(final.steps.chat.attempts[0].outcome, 'stale');
  assert.equal(final.status, 'aborted');
});

test('(o) decide() returns before the next step runs and that step failing stays a failure pause', async (t) => {
  const fx = setup(t);
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'implement' ? hold.promise : undefined);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  assert.notEqual(fx.get(id).steps.implement.status, 'failed');
  hold.resolve(FAIL('after approval'));
  await fx.pauseOf(id, 'failure');
  assert.equal(fx.get(id).steps.approve.status, 'done');
});

test('(o) proceed on a review_exhausted raised in the middle of implementation succeeds and goes to the next task', async (t) => {
  const fx = setup(t);
  fx.agent.script = (req, role) => (role === 'review' && req.brief.includes('# 작업 T1:') ? REJECT : undefined);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  await fx.pauseOf(id, 'review_exhausted');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'review_exhausted' && pause.taskId === 'T1');
  await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'proceed' });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.implement.tasksDone, ['T1', 'T2']);
});

test('(o) chatSend returns before the AI turn, a second send during the turn is a conflict and the late answer is kept', async (t) => {
  const fx = setup(t);
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'chat' ? hold.promise : undefined);
  const { id } = await fx.startWaiting();
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'chat', '첫 메시지');
  assert.equal(fx.get(id).steps.chat.status, 'running');
  await rejectsWith(fx.engine.chatSend(id, 'chat', '둘째'), 'conflict');
  await settle();
  hold.resolve({ text: '늦은 답' });
  const run = await fx.pauseOf(id, 'chat');
  assert.deepEqual(run.chat.map((m) => [m.role, m.text]), [['user', '첫 메시지'], ['ai', '늦은 답']]);
});

test('(p) a final review that always rejects stops after two fixes and one more allows exactly one more fix', async (t) => {
  const fx = setup(t);
  fx.agent.script = (_req, role) => (role === 'review' ? REJECT : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'review_exhausted');
  let pause = fx.pause(id);
  assert.ok(pause.kind === 'review_exhausted' && pause.reworkCount === 2 && pause.maxRework === 2 && pause.taskId === undefined);
  assert.equal(fx.agent.roles().filter((r) => r === 'fix').length, 2);
  assert.equal(fx.get(id).steps.review.reworkCount, 2);

  await fx.engine.decide(id, { nodeId: 'review', visit: pause.visit, action: 'extra_rework' });
  await fx.until(id, (r) => r.steps.review.pause?.kind === 'review_exhausted' && r.steps.review.pause.visit > pause.visit);
  pause = fx.pause(id);
  assert.ok(pause.kind === 'review_exhausted' && pause.reworkCount === 3 && pause.maxRework === 3);
  assert.equal(fx.agent.roles().filter((r) => r === 'fix').length, 3);
  const run = fx.get(id);
  assert.equal(run.steps.review.reworkExtra, 1);
  assert.deepEqual(fx.wt.commits.map((c) => c.subject), ['flow: T1 전체 작업', 'fix: review round 1', 'fix: review round 2', 'fix: review round 3']);
});

test('(p) per-task review counts are per task: task 2 still has two reworks after task 1 used two', async (t) => {
  const fx = setup(t);
  const rejects: Record<string, number> = { T1: 2, T2: 2 };
  fx.agent.script = (req, role) => {
    if (role !== 'review' || req.brief.includes('최종 리뷰')) return undefined;
    const task = req.brief.includes('# 작업 T1:') ? 'T1' : 'T2';
    if (rejects[task] > 0) {
      rejects[task] -= 1;
      return REJECT;
    }
    return undefined;
  };
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.implement.taskRework, { T1: { count: 2, extra: 0 }, T2: { count: 2, extra: 0 } });
  assert.equal(fx.agent.roles().filter((r) => r === 'fix').length, 4);
});

test('each task runs with the list of its tier', async (t) => {
  const def = linearDef('tiered', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'implement', kind: 'implement', ai: 'gemini', implement: { mode: 'sequential', tiers: FILE_TIERS } },
  ]);
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (_req, role) => role === 'plan'
    ? { text: `${TWO_FILE_PLAN}\n### T2: 둘째 작업\n완료 조건: 둘째 작업이 끝남\n파일: c.txt` }
    : undefined;
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  const calls = fx.agent.calls.filter((req) => roleOf(req) === 'implement');
  assert.deepEqual(calls.map((req) => [/^# 작업 (T\d+):/m.exec(req.brief)?.[1], req.model]), [
    ['T1', 'codex-m'], ['T2', 'claude-m'],
  ]);
  const step = run.steps.implement;
  assert.deepEqual(step.taskTiers, { T1: { tier: '상', by: 'rule' }, T2: { tier: '하', by: 'rule' } });
  assert.deepEqual(step.attempts.map((a) => [a.taskId, a.tier]), [['T1', '상'], ['T2', '하']]);
});

test('a whole fix after a final review rejection uses fixAll, else the top tier', async (t) => {
  const cases: Array<{ tiers: TierSetup; fixAll?: RoleList; model: string }> = [
    { tiers: FILE_TIERS, fixAll: [{ ai: 'claude' }], model: 'claude-m' },
    { tiers: FILE_TIERS, model: 'codex-m' },
    {
      tiers: { order: ['하', 'constructor'], rules: [], rest: '하', roles: { 하: FILE_TIERS.roles.하 } },
      model: 'gemini-4-neon-low',
    },
  ];
  for (const { tiers, fixAll, model } of cases) {
    const def = linearDef('tiered-fix', [
      { id: 'implement', kind: 'implement', ai: 'gemini', implement: { mode: 'sequential', tiers, fixAll } },
      { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement' } },
    ], [['review', 'implement']]);
    const fx = setup(t, { defs: [def] });
    let rejected = false;
    fx.agent.script = (_req, role) => {
      if (role === 'review' && !rejected) {
        rejected = true;
        return REJECT;
      }
      return undefined;
    };
    const { id } = await fx.start({ defId: def.id });
    const run = await fx.until(id, (r) => r.status === 'done');
    assert.deepEqual(fx.agent.roles(), ['implement', 'review', 'fix', 'review']);
    const fix = fx.agent.calls.find((req) => roleOf(req) === 'fix');
    assert.equal(fix?.model, model);
    const attempt = run.steps.implement.attempts.find((a) => a.role === 'fix');
    assert.ok(attempt);
    assert.equal(attempt.taskId, undefined);
  }
});

test('the plan brief asks for 표시 lines when a later implementation uses marks', async (t) => {
  const markedTiers: TierSetup = { ...FILE_TIERS, rules: [{ tier: '상', when: [[{ kind: 'mark', word: '화면' }]] }] };
  const markLine = markFormatLine(['화면']);
  for (const tiers of [FILE_TIERS, markedTiers]) {
    const def = linearDef('marked-plan', [
      { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
      { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
      { id: 'implement', kind: 'implement', ai: 'codex', implement: { mode: 'sequential', tiers } },
    ], [['approve', 'plan']]);
    const fx = setup(t, { defs: [def] });
    const { id } = await fx.start({ defId: def.id });
    await fx.pauseOf(id, 'approve');
    const brief = fx.agent.calls[0].brief;
    const format = tiers === markedTiers ? `${markLine}\n${PLAN_TASK_FORMAT}` : PLAN_TASK_FORMAT;
    assert.equal(brief.slice(brief.indexOf('# 계획 형식')), `# 계획 형식\n${format}`);
  }
});

test('a plan redone after a rejection picks the tiers again', async (t) => {
  const def = linearDef('redo-tiered', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'implement', kind: 'implement', ai: 'gemini', implement: { mode: 'sequential', tiers: FILE_TIERS } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['approve', 'plan']]);
  const fx = setup(t, { defs: [def] });
  let plans = 0;
  fx.agent.script = (_req, role) => role === 'plan' ? { text: plans++ === 0 ? TWO_FILE_PLAN : ONE_FILE_REPLAN } : undefined;

  const { id } = await fx.start({ defId: def.id });
  const first = await fx.pauseOf(id, 'approve');
  const visit = fx.pause(id).visit;
  await fx.engine.decide(id, { nodeId: 'approve', visit, action: 'reject', comment: '파일 하나만 고치기' });
  const redone = await fx.until(id, (r) => (r.steps.approve.pause?.visit ?? 0) > visit);
  assert.equal(redone.steps.implement.taskTiers?.T1?.tier, '하');
  assert.equal(first.steps.implement.taskTiers?.T1?.tier, '상');
  assert.deepEqual(redone.steps.implement.attempts.map((a) => a.tier), ['상', '하']);
});

test('(p) a retry after task 2 failed sends only task 2 and keeps the task 1 commit', async (t) => {
  const fx = setup(t);
  let failed = false;
  fx.agent.script = (req, role) => {
    if (role === 'implement' && req.brief.includes('# 작업 T2:') && !failed) {
      failed = true;
      return FAIL('task 2 broke');
    }
    return undefined;
  };
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  await fx.pauseOf(id, 'failure');
  const before = fx.agent.calls.length;
  await fx.engine.resolve(id, 'implement', 'retry');
  const run = await fx.until(id, (r) => r.status === 'done');
  const implementCalls = fx.agent.calls.slice(before).filter((c) => roleOf(c) === 'implement');
  assert.equal(implementCalls.length, 1);
  assert.match(implementCalls[0].brief, /# 작업 T2: 둘째 작업/);
  assert.doesNotMatch(implementCalls[0].brief, /# 작업 T1:/);
  assert.deepEqual(fx.wt.commits.map((c) => c.subject), ['flow: T1 첫 작업', 'flow: T2 둘째 작업']);
  assert.deepEqual(run.steps.implement.tasksDone, ['T1', 'T2']);
});

test('(q) a handle without a creation time whose pid is gone counts as ended', async (t) => {
  const fx = setup(t, { confirmEnded: (h) => confirmEnded(h, { queryProcesses: async () => [{ pid: 1, parentPid: 0, creationTime: 'x' }] }) });
  fx.agent.script = (req, role) => {
    if (role !== 'implement') return undefined;
    req.onHandle({ kind: 'process', pid: 555, parentPid: 1, creationTime: null });
    return FAIL('lost', { terminationConfirmed: false });
  };
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'failure');
  await fx.engine.resolve(id, 'implement', 'recheck');
  assert.equal(fx.get(id).steps.implement.attempts[0].termination, 'confirmed');
});

test('(q) release abandons an attempt that stays unknown; retry stays refused and cleanup works', async (t) => {
  const fx = setup(t, { confirmEnded: async () => 'unknown' });
  fx.agent.script = (req, role) => {
    if (role !== 'implement') return undefined;
    req.onHandle({ kind: 'codex-turn', threadId: 'th', turnId: 'tu' });
    return FAIL('lost', { terminationConfirmed: false });
  };
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'failure');
  await fx.engine.resolve(id, 'implement', 'recheck');
  assert.equal(fx.get(id).steps.implement.attempts[0].termination, 'unconfirmed');
  const pause = fx.pause(id);
  await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'release' });
  const run = fx.get(id);
  assert.equal(run.steps.implement.attempts[0].termination, 'abandoned');
  assert.equal(run.status, 'aborted');
  assert.ok(run.finishedAt);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'retry'), 'conflict');
  await fx.engine.cleanup(id);
  assert.deepEqual(fx.wt.removed, [id]);
});

test('(q) release lets a finished run whose attempt has no handle be cleaned up, after abort and after cancel', async (t) => {
  for (const close of ['abort', 'cancel'] as const) {
    const fx = setup(t, { confirmEnded: async () => 'ended' });
    fx.agent.script = (_req, role) => (role === 'implement' ? FAIL('turn/start was not answered', { terminationConfirmed: false }) : undefined);
    const { id } = await fx.start();
    await fx.confirmChat(id);
    await fx.pauseOf(id, 'failure');
    if (close === 'abort') await fx.engine.resolve(id, 'implement', 'abort');
    else await fx.engine.cancel(id);
    const closed = fx.get(id);
    assert.ok(closed.finishedAt);
    await fx.engine.resolve(id, 'implement', 'recheck');
    assert.equal(fx.get(id).steps.implement.attempts[0].termination, 'unconfirmed');
    assert.deepEqual(fx.get(id).decisions.slice(1).map((d) => [d.action, d.nodeId, d.visit]), [[close, 'implement', closed.pauseSeq], ['recheck', 'implement', closed.pauseSeq]]);
    await rejectsWith(fx.engine.cleanup(id), 'conflict', /종료를 확인하지 못한/);

    await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit: closed.pauseSeq - 1, action: 'release' }), 'conflict', /오래된/);
    await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit: closed.pauseSeq, action: 'proceed' }), 'conflict', /끝난/);
    await fx.engine.decide(id, { nodeId: 'implement', visit: closed.pauseSeq, action: 'release' });
    const released = fx.get(id);
    assert.equal(released.steps.implement.attempts[0].termination, 'abandoned');
    assert.equal(released.status, close === 'abort' ? 'aborted' : 'cancelled');
    assert.equal(released.finishedAt, closed.finishedAt);
    assert.deepEqual(released.decisions.at(-1) && { action: released.decisions.at(-1)!.action, visit: released.decisions.at(-1)!.visit }, { action: 'release', visit: closed.pauseSeq });
    await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit: closed.pauseSeq, action: 'release' }), 'bad_request', /종료 미확인/);
    await rejectsWith(fx.engine.resolve(id, 'implement', 'retry'), 'conflict');
    await fx.engine.cleanup(id);
    assert.deepEqual(fx.wt.removed, [id]);
  }
});

test('(q) release on a finished run without an unconfirmed attempt is refused', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start();
  await fx.pauseOf(id, 'chat');
  await fx.engine.cancel(id);
  const run = fx.get(id);
  await rejectsWith(fx.engine.decide(id, { nodeId: 'chat', visit: run.pauseSeq, action: 'release' }), 'bad_request', /종료 미확인/);
  await rejectsWith(fx.engine.decide(id, { nodeId: 'nope', visit: run.pauseSeq, action: 'release' }), 'bad_request');
});

test('(q) release is refused for a pause without an unconfirmed attempt', async (t) => {
  const fx = setup(t);
  fx.agent.script = (_req, role) => (role === 'implement' ? FAIL('plain failure') : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'release' }), 'bad_request', /종료 미확인/);
  assert.equal(fx.get(id).status, 'failed');
});

test('(r) a run started while recover() waits on its first termination check goes on and leaves the old run alone', async (t) => {
  const root = seededRoot();
  seedRun(path.join(root, 'runs'), await seededRun('old', 'design-then-implement', {
    worktree: path.join(root, 'wt'), baseCommit: 'base0', current: 'chat', repoKey: repoKeyOf(path.join(root, 'repo')),
    steps: {
      chat: emptyStep('chat', {
        status: 'running',
        attempts: [{ no: 1, id: 'a1', ai: 'claude', startedAt: 1, handles: [{ kind: 'process', pid: 9, parentPid: 1, creationTime: 'c' }], termination: 'running', checkpoint: { commits: [], artifactIds: [] } }],
      }),
      implement: emptyStep('implement'), review: emptyStep('review'), report: emptyStep('report'),
    },
  }));
  fs.mkdirSync(path.join(root, 'wt'));
  const gate = deferred<'ended'>();
  const fx = setup(t, { root, confirmEnded: () => gate.promise });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recovering = fx.engine.recover();
  const { id } = await fx.start();
  await fx.pauseOf(id, 'chat');
  // Before the check finishes the old attempt is still 'running', so retrying could start a second writer.
  await rejectsWith(fx.engine.resolve('old', 'chat', 'retry'), 'conflict', /종료/);
  gate.resolve('ended');
  await recovering;
  assert.equal(fx.get('old').status, 'aborted');
  await rejectsWith(fx.engine.cleanup('old'), 'conflict', /끝나지 않은 실행/);
  await fx.engine.resolve('old', 'chat', 'abort');
  await fx.engine.cleanup('old');
  assert.deepEqual(fx.wt.removed, ['old']);
  assert.equal(fx.pause(id).kind, 'chat');
  await fx.confirmChat(id);
  await fx.until(id, (r) => r.status === 'done');
});

test('(s) a missing repository path or a folder that is not a git repository is a bad_request with the reason', async (t) => {
  const missing = setup(t, { repoPath: path.join(os.tmpdir(), 'flow-no-such-repo-xyz') });
  await rejectsWith(missing.start(), 'bad_request', /저장소 경로 없음: repo/);

  const fx = setup(t, { realRepositoryKey: true });
  try {
    execFileSync('git', ['rev-parse', '--git-dir'], { cwd: fx.repo, stdio: 'pipe' });
    t.skip('the temp folder is inside a git repository');
    return;
  } catch {}
  await rejectsWith(fx.start(), 'bad_request', /git 저장소가 아님: repo/);
  assert.deepEqual(fx.store.list(), []);
});

test('(s) a missing documents folder prevents start with the folder id in the reason', async (t) => {
  const docs = path.join(os.tmpdir(), 'flow-no-such-docs-xyz');
  const fx = setup(t, { docDirPath: docs });
  await rejectsWith(fx.start(), 'bad_request', /문서 폴더 경로 없음: docs/);
  assert.equal(fs.existsSync(docs), false);
});

test('cancel during worktree creation holds cleanup until creation settles, and another run starts meanwhile', async (t) => {
  const fx = setup(t);
  const gate = deferred<void>();
  fx.wt.createGate = gate.promise;
  const starting = fx.start({ priorArtifact: 'must never be written' });
  try {
    const [run] = fx.store.list();
    await fx.engine.cancel(run.id);
    await rejectsWith(fx.engine.cleanup(run.id), 'conflict', /worktree 생성 중/);
    fx.wt.createGate = null;
    const other = await fx.start();
    await fx.pauseOf(other.id, 'chat');
    await rejectsWith(fx.engine.cleanup(run.id), 'conflict', /worktree 생성 중/);
    gate.resolve();
    const cancelled = await starting;
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(cancelled.worktree && cancelled.branch);
    assert.deepEqual(fs.readdirSync(fx.docs), []);
    await fx.engine.cleanup(run.id);
    assert.deepEqual(fx.wt.removed, [run.id]);
    assert.equal(fx.pause(other.id).kind, 'chat');
  } finally {
    gate.resolve();
  }
});

test('an unconfirmed completed implementation waits to commit and resumes without a duplicate call', async (t) => {
  const fx = setup(t);
  let implementations = 0;
  fx.agent.script = (req, role) => {
    if (role !== 'implement' || implementations++ !== 0) return undefined;
    req.onHandle({ kind: 'process', pid: 123, parentPid: 0, creationTime: null });
    return { terminationConfirmed: false };
  };
  const { id } = await fx.start({ defId: 'sdd', startKind: 'write' });
  await fx.approve(id);
  const paused = await fx.pauseOf(id, 'failure');
  assert.match(fx.pause(id).kind === 'failure' ? JSON.stringify(fx.pause(id)) : '', /종료를 확인하지 못함/);
  assert.deepEqual(fx.wt.commits, []);
  assert.deepEqual(fx.agent.roles(), ['plan', 'implement']);
  await fx.engine.resolve(id, paused.current!, 'recheck');
  await fx.until(id, (r) => r.status === 'done');
  assert.equal(fx.agent.roles().filter((r) => r === 'implement').length, 2);
  assert.deepEqual(fx.wt.commits.map((c) => c.subject.match(/T\d/)?.[0]), ['T1', 'T2']);
});

test('a withdrawn reviewer or retry combination is checked immediately before dispatch', async (t) => {
  for (const retry of [false, true]) {
    const def = linearDef('policy-change', [
      { id: 'implement', kind: 'implement', ai: 'codex', onFail: { mode: 'retry', times: 2 },
        implement: { mode: 'sequential', ...(retry ? {} : { reviewEach: { ai: 'claude' } }) } },
      { id: 'report', kind: 'report' },
    ]);
    const fx = setup(t, { defs: [def] });
    const held = deferred<Partial<AgentResult>>();
    fx.agent.script = () => held.promise;
    const { id } = await fx.start({ defId: def.id });
    await fx.waitFor(() => fx.agent.calls.length === 1);
    fx.policyBox.current = new FlowPolicy({
      combos: COMBOS.filter((c) => c.ai !== (retry ? 'codex' : 'claude')).map((c) => ({ ...c })),
      repos: [{ id: 'repo', path: fx.repo }], docDirs: [{ id: 'docs', path: fx.docs }],
    });
    held.resolve(retry ? FAIL('retry me') : {});
    await fx.pauseOf(id, 'failure');
    const pause = fx.pause(id);
    assert.ok(pause.kind === 'failure' && pause.permission && pause.error.includes(retry ? aiOffReason('codex') : aiOffReason('claude')), JSON.stringify(pause));
    assert.deepEqual(fx.agent.roles(), ['implement']);
    await rejectsWith(fx.engine.resolve(id, 'implement', 'skip'), 'bad_request', /권한/);
  }
});

test('reassigned repo and docs ids refuse resume and cleanup uses the recorded repository', async (t) => {
  const fx = setup(t);
  const { id } = await fx.startWaiting();
  await fx.pauseOf(id, 'chat');
  const other = fs.mkdtempSync(path.join(path.dirname(fx.repo), 'other-'));
  fx.policyBox.current = new FlowPolicy({
    combos: COMBOS.map((c) => ({ ...c })),
    repos: [{ id: 'repo', path: other }], docDirs: [{ id: 'docs', path: other }],
  });
  await fx.engine.chatSend(id, 'chat', 'should never be sent');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && pause.permission);
  assert.match(pause.error, /저장소 경로가 바뀌었거나 없음/);
  assert.match(pause.error, /문서 폴더 경로가 바뀌었거나 없음/);
  assert.deepEqual(fx.agent.calls, []);
  await fx.engine.cancel(id);
  await fx.engine.cleanup(id);
  assert.deepEqual(fx.wt.removedFrom, [fs.realpathSync.native(fx.repo)]);
});

test('runs on a checkout, its subfolder and its linked worktree share a repository key and go on independently', async (t) => {
  const root = seededRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const sub = path.join(repo, 'sub');
  const linked = path.join(root, 'linked');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.name=Flow Test', '-c', 'user.email=flow@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
  fs.mkdirSync(sub);
  git('worktree', 'add', '--detach', linked);
  const fx = setup(t, { root, realRepositoryKey: true, extraRepos: [{ id: 'sub', path: sub }, { id: 'linked', path: linked }] });
  const runs = [await fx.start(), await fx.start({ repoId: 'sub' }), await fx.start({ repoId: 'linked' })];
  assert.equal(new Set(runs.map((r) => r.repoKey)).size, 1);
  for (const { id } of runs) await fx.pauseOf(id, 'chat');
  const [cancelled, ...others] = runs;
  await fx.engine.cancel(cancelled.id);
  await fx.engine.cleanup(cancelled.id);
  assert.deepEqual(fx.wt.removed, [cancelled.id]);
  for (const { id } of others) {
    await fx.confirmChat(id);
    await fx.until(id, (r) => r.status === 'done');
  }
});

test('start and cleanup wait out a git file that another process is writing', async (t) => {
  const root = seededRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const linked = path.join(root, 'linked');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.name=Flow Test', '-c', 'user.email=flow@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
  git('worktree', 'add', '--detach', linked);
  const commondir = path.join(repo, '.git', 'worktrees', 'linked', 'commondir');
  const content = fs.readFileSync(commondir, 'utf8');
  // The key is read synchronously, so only another process can finish the file meanwhile.
  const whileWritten = async (run: () => Promise<unknown>) => {
    const script = 'process.stdin.once("data", () => setTimeout(() => { require("fs").writeFileSync(process.argv[1], process.argv[2]); process.exit(); }, 350)); console.log("ready")';
    const writer = spawn(process.execPath, ['-e', script, commondir, content], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    const exited = once(writer, 'exit');
    await once(writer.stdout, 'data');
    fs.writeFileSync(commondir, '');
    await new Promise<void>((resolve) => { writer.stdin.write('go', () => resolve()); });
    try {
      await run();
    } finally {
      await exited;
    }
  };
  const fx = setup(t, { root, realRepositoryKey: true, extraRepos: [{ id: 'linked', path: linked }] });
  let id = '';
  await whileWritten(async () => { ({ id } = await fx.start({ repoId: 'linked' })); });
  await fx.pauseOf(id, 'chat');
  await fx.engine.cancel(id);
  await whileWritten(() => fx.engine.cleanup(id));
  assert.deepEqual(fx.wt.removed, [id]);
});

test('every writing call records the worktree HEAD it started from and commits from there', async (t) => {
  const fx = setup(t);
  let finalReviews = 0;
  let headAtFix: string | undefined;
  fx.agent.script = (req, role) => {
    if (role === 'fix') headAtFix = fx.wt.head;
    if (role === 'review' && req.brief.includes('# 최종 리뷰')) return ++finalReviews === 1 ? REJECT : undefined;
    return undefined;
  };
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  const fix = run.steps.implement.attempts.find((a) => a.taskId === undefined)!;
  assert.ok(headAtFix);
  assert.equal(fix.checkpoint.base, headAtFix);
  const fixCommit = fx.wt.commits.find((c) => c.subject === 'fix: review round 1')!;
  assert.deepEqual(fix.checkpoint.commits, [fixCommit.hash]);
  for (const a of run.steps.implement.attempts) {
    const writes = a.taskId === undefined || a.checkpoint.headBefore !== undefined;
    assert.equal(a.checkpoint.base !== undefined, writes, `attempt ${a.no}`);
  }
});

test('an implementation call runs in the worktree the call names', async (t) => {
  const fx = setup(t);
  let finalReviews = 0;
  fx.agent.script = (req, role) => (role === 'review' && req.brief.includes('# 최종 리뷰') && ++finalReviews === 1 ? REJECT : undefined);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(run.worktree, path.join(fx.root, `wt-${id}`));
  assert.ok(fx.agent.roles().includes('implement') && fx.agent.roles().includes('fix'));
  for (const call of fx.agent.calls) assert.equal(call.cwd, run.worktree);
});

test('a sequential retry also records the commit the failed attempt\'s AI made itself', async (t) => {
  const fx = setup(t);
  let implementCalls = 0;
  fx.agent.script = (_req, role) => {
    if (role !== 'implement' || ++implementCalls > 1) return undefined;
    fx.wt.head = 'ai1';
    fx.wt.commits.push({ hash: 'ai1', subject: 'AI committed by itself' });
    return FAIL('broke after committing');
  };
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'failure');
  await fx.engine.resolve(id, 'implement', 'retry');
  const run = await fx.until(id, (r) => r.status === 'done');
  const [failed, retry] = run.steps.implement.attempts.filter((a) => a.checkpoint.headBefore !== undefined);
  assert.equal(failed.outcome, 'failed');
  assert.deepEqual(failed.checkpoint.commits, []);
  assert.equal(retry.checkpoint.base, 'ai1');
  const own = fx.wt.commits.find((c) => c.subject === 'flow: T1 전체 작업')!;
  assert.deepEqual(retry.checkpoint.commits, ['ai1', own.hash]);
});

test('commitBase uses the attempt base only in a parallel run', () => {
  const attempt = (id: string, over: Partial<FlowRun['steps'][string]['attempts'][number]> = {}) => ({
    no: 1, id, startedAt: 1, handles: [], termination: 'confirmed' as const, checkpoint: { commits: [] as string[], artifactIds: [] as string[] }, ...over,
  });
  const done = attempt('a0', { checkpoint: { commits: ['c1'], artifactIds: [] } });
  const own = attempt('a1', { checkpoint: { base: 'b1', commits: [], artifactIds: [] } });
  const runOf = (step: FlowRun['steps'][string]) => ({ baseCommit: 'base0', steps: { implement: step } }) as unknown as FlowRun;
  assert.equal(commitBase(runOf(emptyStep('implement', { attempts: [done, own] })), own), 'c1');
  assert.equal(commitBase(runOf(emptyStep('implement', { attempts: [own] })), own), 'base0');
  assert.equal(commitBase(runOf(emptyStep('implement', { attempts: [done, own], tasks: {} })), own), 'b1');
  const laned = { ...own, lane: 'T1' };
  assert.equal(commitBase(runOf(emptyStep('implement', { attempts: [done, laned] })), laned), 'b1');
  const old = attempt('a2', { lane: 'T2' });
  assert.equal(commitBase(runOf(emptyStep('implement', { attempts: [done, old] })), old), 'c1');
});

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const busy = (usedPercent: number, resetsAt: number | null = null) => ({ fiveHour: { usedPercent, resetsAt }, updatedAt: 0 });

test('a node with two models falls back to the second when the first is over its limit', async (t) => {
  const def = linearDef('fallback', [
    { id: 'draft', kind: 'write', roles: [{ ...CLAUDE_M }, { ...CODEX_M }] },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def], limitsFor: (ai) => (ai === 'claude' ? busy(85) : null) });
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.calls.map((req) => [req.ai, req.model, req.effort]), [['codex', 'codex-m', 'high']]);
  assert.equal(run.steps.draft.status, 'done');
  const [attempt] = run.steps.draft.attempts;
  assert.deepEqual([attempt.ai, attempt.model, attempt.effort, attempt.roleIndex], ['codex', 'codex-m', 'high', 1]);
  assert.equal(attempt.limitBefore?.ai, 'codex');
  assert.equal(attempt.fellBack?.length, 1);
  const [skipped] = attempt.fellBack!;
  assert.deepEqual([skipped.ai, skipped.model, skipped.effort], ['claude', 'claude-m', 'low']);
  assert.match(skipped.reason, /5시간 85% 사용/);
});

test('every model of a list over its limit waits with the earliest reset', async (t) => {
  const def = linearDef('all-limited', [
    { id: 'draft', kind: 'write', roles: [{ ...CLAUDE_M }, { ...CODEX_M }] },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def], limitsFor: (ai) => (ai === 'claude' ? busy(85, 9_000_000) : busy(90, 5_000_000)) });
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.pauseOf(id, 'limit_wait');
  assert.equal(run.steps.draft.status, 'limit_wait');
  assert.deepEqual(run.steps.draft.attempts, []);
  assert.deepEqual(fx.agent.calls, []);
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'limit_wait');
  assert.equal(pause.ai, 'claude');
  assert.equal(pause.reason, 'claude-m low: Claude 5시간 85% 사용 / codex-m high: Codex 5시간 90% 사용');
  assert.equal(pause.threshold, '5시간 사용 80% 이상이면 차단');
  assert.equal(pause.resetsAt, 5_000_000);
});

test('a fallback starts a new conversation with the transcript', async (t) => {
  let claudeBusy = false;
  const def = linearDef('talk', [
    { id: 'chat', kind: 'chat', roles: [{ ...CLAUDE_M }, { ...CODEX_M }] },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def], limitsFor: (ai) => (ai === 'claude' && claudeBusy ? busy(85) : null) });
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'chat', '첫 메시지');
  await fx.until(id, (r) => r.chat.length === 2 && r.steps.chat.status === 'awaiting');
  claudeBusy = true;
  await fx.engine.chatSend(id, 'chat', '둘째 메시지');
  const run = await fx.until(id, (r) => r.chat.length === 4 && r.steps.chat.status === 'awaiting');
  const [first, second] = fx.agent.calls;
  assert.deepEqual([first.ai, second.ai], ['claude', 'codex']);
  assert.equal(second.threadRef, undefined);
  assert.ok(second.brief.startsWith(BRIEF_HEAD.chat));
  assert.match(second.brief, /# 지금까지의 대화\n## 사용자\n첫 메시지\n\n## AI\nchat answer 0/);
  assert.match(second.brief, /# 사용자 메시지\n둘째 메시지$/);
  assert.deepEqual(run.steps.chat.threadRef, { ai: 'codex', id: 'thread-1', model: 'codex-m', effort: 'high' });
});

test('a fallback thread goes on while the fallback runs and ends when the first model is back', async (t) => {
  let firstBusy = false;
  const CLAUDE_S = { ai: 'claude', model: 'claude-s', effort: 'low' } as const;
  const def = linearDef('talk-same-ai', [
    { id: 'chat', kind: 'chat', roles: [{ ...CLAUDE_M }, { ...CLAUDE_S }] },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, {
    defs: [def], combos: [...COMBOS, CLAUDE_S],
    limitsFor: (_ai, model) => (model === 'claude-m' && firstBusy ? busy(85) : null),
  });
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'chat');
  const send = async (text: string, turn: number) => {
    await fx.engine.chatSend(id, 'chat', text);
    return fx.until(id, (r) => r.chat.length === turn * 2 && r.steps.chat.status === 'awaiting');
  };
  await send('첫 메시지', 1);
  firstBusy = true;
  await send('둘째 메시지', 2);
  await send('셋째 메시지', 3);
  firstBusy = false;
  const run = await send('넷째 메시지', 4);

  const calls = fx.agent.calls;
  assert.deepEqual(calls.map((req) => req.model), ['claude-m', 'claude-s', 'claude-s', 'claude-m']);
  assert.equal(calls[1].threadRef, undefined);
  assert.match(calls[1].brief, /# 지금까지의 대화/);
  assert.equal(calls[2].threadRef?.id, 'thread-1');
  assert.equal(calls[2].brief, '셋째 메시지');
  assert.equal(calls[3].threadRef, undefined);
  assert.match(calls[3].brief, /# 지금까지의 대화[\s\S]*셋째 메시지\n\n## AI\nchat answer 2/);
  assert.deepEqual(run.steps.chat.attempts.map((a) => [a.roleIndex, a.fellBack?.length ?? 0]), [[0, 0], [1, 1], [1, 1], [0, 0]]);
});

test('a combo outside the allowed list anywhere in the definition refuses a new start but not the run already going', async (t) => {
  const outside = { ai: 'claude', model: 'claude-x', effort: 'low' } as const;
  const tiers = {
    order: ['상', '하'], rest: '상',
    rules: [{ tier: '하', when: [[{ kind: 'files' as const, op: 'gte' as const, value: 3 }]] }],
    roles: { 상: [{ ...CODEX_M }, { ...outside }], 하: [{ ...CODEX_M }] },
  };
  const def = linearDef('tiered', [
    { id: 'implement', kind: 'implement', roles: [{ ...CODEX_M }], implement: { mode: 'sequential', tiers } },
    { id: 'report', kind: 'report' },
  ]);
  let claudeBusy = true;
  const fx = setup(t, { defs: [def], combos: [...COMBOS, outside], limitsFor: (ai) => (ai === 'codex' || claudeBusy ? busy(90) : null) });
  const resolved = fx.catalog.resolve(def.id);
  assert.ok(resolved.ok);
  assert.deepEqual(fx.engine.preflight(resolved.def, 'implement'), []);
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'limit_wait');

  fx.setPolicy({ combos: COMBOS.map((c) => ({ ...c })) });
  const problems = fx.engine.preflight(resolved.def, 'implement');
  assert.deepEqual(problems, ['단계 "implement" implement.tiers.roles.상(claude): 모델 목록을 아직 읽지 못해 claude-x low를 확인할 수 없음']);
  await rejectsWith(fx.start({ defId: def.id }), 'bad_request', /단계 "implement"\(claude\): 모델 목록을 아직 읽지 못해 claude-x low를 확인할 수 없음/);

  claudeBusy = false;
  await fx.engine.resolve(id, 'implement', 'recheck');
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.calls.map(({ ai, model, effort }) => ({ ai, model, effort })), [outside]);
});

function listedPolicy(fx: ReturnType<typeof setup>, listed: ReadonlyArray<{ ai: string; model: string; effort: string }>, over: Record<string, unknown> = {}) {
  const models = {
    has: (ai: string, model: string, effort: string) => listed.some((c) => c.ai === ai && c.model === model && c.effort === effort),
    view: () => ({ list: [], readAt: 1 }),
  };
  return new FlowPolicy({ ...fx.config, ...over }, { models });
}

test('a start names the step and the model that left the list', async (t) => {
  const astra = { ai: 'codex', model: 'gpt-6.1-astra', effort: 'high' } as const;
  const def = linearDef('left-list', [
    { id: 'plan-step', label: '계획 쓰기', kind: 'write', roles: [{ ...astra }] },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def] });
  fx.policyBox.current = listedPolicy(fx, [astra]);
  const resolved = fx.catalog.resolve(def.id);
  assert.ok(resolved.ok);
  assert.deepEqual(fx.engine.preflight(resolved.def, 'plan-step'), []);

  fx.policyBox.current = listedPolicy(fx, []);
  const refused = await rejectsWith(fx.start({ defId: def.id }), 'bad_request');
  assert.ok(refused.message.includes('단계 "계획 쓰기"'), refused.message);
  assert.ok(refused.message.includes('이 PC의 모델 목록에 없는 모델: gpt-6.1-astra high'), refused.message);
  assert.deepEqual(fx.engine.preflight(resolved.def, 'plan-step'),
    ['단계 "계획 쓰기" roles(codex): 이 PC의 모델 목록에 없는 모델: gpt-6.1-astra high']);
  assert.equal(fx.store.list().length, 0);
});

test('a run already going is not stopped by the model list', async (t) => {
  const astra = { ai: 'codex', model: 'gpt-6.3-astra', effort: 'high' } as const;
  const def = linearDef('list-changes', [
    { id: 'implement', kind: 'implement', roles: [{ ...astra }], implement: { mode: 'sequential' } },
    { id: 'review', kind: 'review', roles: [{ ...astra }], review: { reworkTo: 'implement' } },
    { id: 'report', kind: 'report' },
  ], [['review', 'implement']]);
  const fx = setup(t, { defs: [def] });
  fx.policyBox.current = listedPolicy(fx, [astra]);
  const held = deferred<Partial<AgentResult>>();
  fx.agent.script = () => (fx.agent.calls.length === 1 ? held.promise : undefined);
  const { id } = await fx.start({ defId: def.id });
  await fx.waitFor(() => fx.agent.calls.length === 1);

  fx.policyBox.current = listedPolicy(fx, []);
  held.resolve(FAIL('한 번 실패'));
  await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && !pause.permission, JSON.stringify(pause));
  await fx.engine.resolve(id, 'implement', 'retry');
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.roles(), ['implement', 'implement', 'review']);
  for (const { ai, model, effort } of fx.agent.calls) assert.deepEqual({ ai, model, effort }, astra);
});

test('an AI without a combination is reported as off', async (t) => {
  for (const [ai, reason] of [['gemini', aiOffReason('gemini')], ['claude', 'Claude 조합이 없음(config.json의 flow.combos)']] as const) {
    const def = linearDef('no-combination', [
      { id: 'talk', label: '이야기', kind: 'chat', roles: [{ ai }, { ai, model: 'some-model', effort: 'high' }] },
      { id: 'report', kind: 'report' },
    ]);
    const fx = setup(t, { defs: [def], combos: COMBOS.filter((c) => c.ai !== ai) });
    const refused = await rejectsWith(fx.start({ defId: def.id }), 'bad_request');
    assert.equal(refused.message, `작업 루틴을 쓸 수 없음: 단계 "이야기"(${ai}): ${reason}`);
    assert.deepEqual(fx.engine.preflight(def, 'talk'), Array(2).fill(`단계 "이야기" roles(${ai}): ${reason}`));
  }
});

test('a run already going stops when its AI is turned off', async (t) => {
  const astra = { ai: 'codex', model: 'gpt-6.3-astra', effort: 'high' } as const;
  const def = linearDef('turned-off', [
    { id: 'plan-step', label: '계획 쓰기', kind: 'write', roles: [{ ...astra }] },
    { id: 'chat', label: '이야기', kind: 'chat', roles: [{ ...astra }] },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def] });
  fx.policyBox.current = listedPolicy(fx, [astra]);
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'chat');
  const calls = fx.agent.calls.length;
  fx.policyBox.current = listedPolicy(fx, [astra], { disabledAis: ['codex'] });
  await fx.engine.chatSend(id, 'chat', '안녕');
  await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && pause.permission === true, JSON.stringify(pause));
  assert.equal(pause.error, `단계 "이야기" roles(codex): ${aiOffReason('codex')}`);
  assert.equal(fx.agent.calls.length, calls);
});

test('an old run file whose nodes carry ai, model and effort still runs', async (t) => {
  const legacy = structuredClone(PRESETS.find((p) => p.id === 'sdd')!);
  const comboOf = (ai: string) => COMBOS.find((c) => c.ai === ai)!;
  for (const node of legacy.nodes) {
    if (node.ai) Object.assign(node, { model: comboOf(node.ai).model, effort: comboOf(node.ai).effort });
    const each = node.implement?.reviewEach;
    if (each) Object.assign(each, { model: comboOf(each.ai).model, effort: comboOf(each.ai).effort });
  }
  const root = seededRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  seedRun(path.join(root, 'runs'), {
    id: 'old', rev: 0, defId: 'sdd', defName: legacy.name, definition: legacy, instruction: '할 일', repoId: 'repo',
    repoKey: repoKeyOf(path.join(root, 'repo')), docDirId: 'docs', worktree: path.join(root, 'wt'), baseCommit: 'base0',
    status: 'running', current: 'chat', steps: Object.fromEntries(legacy.nodes.map((n) => [n.id, emptyStep(n.id)])),
    artifacts: [], chat: [], decisions: [], pauseSeq: 0, createdAt: 1, updatedAt: 1,
  });
  fs.mkdirSync(path.join(root, 'wt'));
  const fx = setup(t, { root });
  await fx.engine.recover();
  assert.equal(fx.get('old').steps.chat.pause?.kind, 'recovery');
  await fx.engine.resolve('old', 'chat', 'retry');
  await fx.confirmChat('old');
  await fx.approve('old');
  const run = await fx.until('old', (r) => r.status === 'done');
  const implement = run.definition.nodes.find((n) => n.id === 'implement')!;
  assert.deepEqual([implement.roles, implement.ai, implement.implement?.reviewEach?.ai], [undefined, 'codex', 'codex']);

  const fresh = setup(t);
  const { id } = await fresh.start({ defId: 'sdd' });
  await fresh.confirmChat(id);
  await fresh.approve(id);
  await fresh.until(id, (r) => r.status === 'done');
  const callsOf = (agent: FakeAgent) => agent.calls.map((req) => [roleOf(req), req.ai, req.model, req.effort, req.writes]);
  assert.deepEqual(callsOf(fx.agent), callsOf(fresh.agent));
});

test('a side call does not replace the open attempt of its lane', async (t) => {
  const def = linearDef('side-call', [{ id: 'draft', kind: 'write', roles: [{ ...CLAUDE_M }] }, { id: 'report', kind: 'report' }]);
  const fx = setup(t, { defs: [def] });
  const original = EXECUTORS.write;
  t.after(() => { EXECUTORS.write = original; });
  const held = deferred<Partial<AgentResult>>();
  const open: Record<'afterSide' | 'duringSlot', string[] | undefined> = { afterSide: undefined, duringSlot: undefined };
  fx.agent.script = (req) => {
    if (req.brief === 'slot') open.duringSlot = fx.store.list()[0].steps.draft.currentAttemptIds;
    return req.brief === 'main' ? held.promise : undefined;
  };
  EXECUTORS.write = async (ctx) => {
    const roles = [{ ...CLAUDE_M }];
    const main = ctx.callAgent({ roles, limitKind: 'write', brief: 'main', writes: false, keepThread: false, role: 'implement' });
    await fx.waitFor(() => fx.agent.calls.length === 1);
    const mainId = ctx.run().steps.draft.attempts[0].id;
    const side = await ctx.callAgent({
      roles, limitKind: 'review', brief: 'side', writes: false, side: { parent: mainId }, keepThread: true, commitMessage: 'never kept', role: 'helper',
    });
    open.afterSide = ctx.run().steps.draft.currentAttemptIds;
    const slot = await ctx.callAgent({ roles, limitKind: 'review', brief: 'slot', writes: false, slot: 'r1', keepThread: false, role: 'review' });
    held.resolve({});
    const results = [side, slot, await main];
    return results.every((c) => c.type === 'ok') ? { type: 'done' } : { type: 'fail', error: results.map((c) => c.type).join(',') };
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  const [main, side, slot] = run.steps.draft.attempts;
  assert.deepEqual(open.afterSide, [main.id]);
  assert.deepEqual(open.duringSlot, [main.id, slot.id]);
  assert.deepEqual([main.outcome, main.side], ['completed', undefined]);
  assert.deepEqual([side.side, side.parent, side.outcome, side.pendingCommit], [true, main.id, 'completed', undefined]);
  assert.deepEqual([slot.slot, slot.outcome], ['r1', 'completed']);
  assert.equal(run.steps.draft.threadRef, undefined);
});

test('a loop check command must be an allowed worktree command without a person check', async (t) => {
  const def = linearDef('looped', [
    { id: 'loop', kind: 'implement', roles: [{ ...CODEX_M }], implement: { mode: 'loop', loop: { goal: { text: '목표' }, command: 'check' } } },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def] });
  const resolved = fx.catalog.resolve(def.id);
  assert.ok(resolved.ok, resolved.ok ? '' : resolved.reasons.join(' '));
  const refusal = '단계 "loop": 반복의 확인 명령 check를 쓸 수 없음(허용 목록에 없거나 worktree 명령이 아니거나 사람 확인이 필요함)';
  const command = (over: Record<string, unknown>) => ({ commands: [{ id: 'check', label: '검사', run: ['node', '-v'], cwd: 'worktree', needsApprove: false, ...over }] });
  assert.deepEqual(fx.engine.preflight(resolved.def, 'loop'), [refusal]);
  fx.setPolicy(command({ cwd: 'repo' }));
  assert.deepEqual(fx.engine.preflight(resolved.def, 'loop'), [refusal]);
  fx.setPolicy(command({ needsApprove: true }));
  assert.deepEqual(fx.engine.preflight(resolved.def, 'loop'), [refusal]);
  fx.setPolicy(command({}));
  assert.deepEqual(fx.engine.preflight(resolved.def, 'loop'), []);
});


const findingOf = (title: string) => ({ structured: { verdict: 'reject', findings: [{ severity: 'important', title, detail: `${title} 내용`, file: null }] } });
// A resumed call answers on the thread it was given, as a real agent does.
const echoThread = (req: AgentRequest) => (req.threadRef ? { threadRef: req.threadRef } : undefined);
const RECHECK_HEAD = '# 재검토\n아래 직전 지적이 고쳐졌는지만 본다. 고쳐지지 않은 지적만 findings에 다시 적는다.';
const UP_TIERS: TierSetup = { order: ['하', '상'], rules: [], rest: '하', roles: { 하: [{ ai: 'claude' }], 상: [{ ai: 'codex' }] } };

function reviewedDef(id: string, implement: Partial<ImplementSetup>, node: Partial<StepNode> = {}) {
  return linearDef(id, [{ id: 'implement', kind: 'implement', ai: 'claude', ...node, implement: { mode: 'sequential', ...implement } }]);
}

const callsOfRole = (fx: { agent: FakeAgent }, role: string) => fx.agent.calls.filter((req) => roleOf(req) === role);

const THREE_TASK_PLAN = `${PLAN_TEXT}\n### T3: 셋째 작업\n셋째 작업 본문\n완료 조건: 셋째 작업이 끝남`;
const INDEPENDENT_TASK_PLAN = PLAN_TEXT
  .replace('완료 조건: 첫 작업이 끝남', '완료 조건: 첫 작업이 끝남\n의존: 없음\n파일: a.txt')
  .replace('완료 조건: 둘째 작업이 끝남', '완료 조건: 둘째 작업이 끝남\n의존: 없음\n파일: b.txt');

function conductorDef(id: string, mode: 'sequential' | 'parallel' = 'sequential', roles: RoleList = [{ ...CLAUDE_M }]) {
  return {
    ...linearDef(id, [
      { id: 'plan', kind: 'write', roles: [{ ...CODEX_M }], write: { plan: true } },
      { id: 'implement', kind: 'implement', roles: [{ ...CODEX_M }], implement: { mode } },
    ]),
    conductor: { roles, autoProceed: false },
  };
}

test('the conductor adds a note to each task brief once and keeps one thread', async (t) => {
  const def = conductorDef('conductor-brief');
  const fx = setup(t, { defs: [def] });
  const isBrief = (req: AgentRequest) => req.brief.includes('# 물음: 작업 브리프 보강');
  let failT2 = true;
  fx.agent.script = (req, role) => {
    if (role === 'conductor' && !isBrief(req)) return { text: '{"decision":"ask","reason":"작업 실패 확인"}', threadRef: req.threadRef };
    if (role === 'conductor') return { text: '{"addition":"앞 작업 확인"}', threadRef: req.threadRef ?? { ai: 'claude', id: 'conductor-thread' } };
    if (role === 'implement' && failT2 && req.brief.includes('# 작업 T2:')) return FAIL('retry T2');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'failure');
  failT2 = false;
  await fx.engine.resolve(id, 'implement', 'retry');
  const run = await fx.until(id, (r) => r.status === 'done');
  const calls = callsOfRole(fx, 'conductor').filter(isBrief);
  assert.deepEqual(fx.agent.calls.filter((req) => roleOf(req) !== 'conductor' || isBrief(req)).map(roleOf),
    ['plan', 'conductor', 'implement', 'conductor', 'implement', 'implement']);
  assert.deepEqual(calls.map((c) => [c.ai, c.model, c.effort, c.cwd, c.writes, c.threadRef?.id]), [
    ['claude', 'claude-m', 'low', run.worktree, false, undefined],
    ['claude', 'claude-m', 'low', run.worktree, false, 'conductor-thread'],
  ]);
  assert.match(calls[0].brief, /# 물음: 작업 브리프 보강[\s\S]+T1 첫 작업[\s\S]+T2 둘째 작업[\s\S]+# 작업 T1: 첫 작업/);
  assert.match(calls[1].brief, /# 작업 T2: 둘째 작업[\s\S]+T1 첫 작업: 완료, 커밋 c1/);
  for (const c of callsOfRole(fx, 'implement')) assert.match(c.brief, /# 지휘자 메모\n앞 작업 확인/);
  assert.deepEqual(run.steps.implement.briefNotes, { T1: '앞 작업 확인', T2: '앞 작업 확인' });
  assert.deepEqual(run.conductor?.log.filter((e) => e.kind === 'brief')
    .map(({ nodeId, taskId, kind, decision, reason, by, applied }) => [nodeId, taskId, kind, decision, reason, by, applied]), [
    ['implement', 'T1', 'brief', '메모 더함', '앞 작업 확인', 'claude-m low', 'auto'],
    ['implement', 'T2', 'brief', '메모 더함', '앞 작업 확인', 'claude-m low', 'auto'],
  ]);
});

test('conductor calls of one run never overlap', async (t) => {
  const def = conductorDef('conductor-queue', 'parallel');
  const fx = setup(t, { defs: [def] });
  const gate = deferred();
  let active = 0;
  let peak = 0;
  fx.agent.script = async (req, role) => {
    if (role === 'plan') return { text: INDEPENDENT_TASK_PLAN };
    if (role !== 'conductor') return;
    peak = Math.max(peak, ++active);
    await gate.promise;
    active--;
    return echoThread(req);
  };
  const { id } = await fx.start({ defId: def.id });
  try {
    await fx.until(id, (r) => r.status === 'done' || (callsOfRole(fx, 'conductor').length >= 1 && fx.wt.taskCreated.length === 2));
    await settle();
    assert.equal(callsOfRole(fx, 'conductor').length, 1);
    assert.equal(callsOfRole(fx, 'implement').length, 0);
  } finally {
    gate.resolve();
  }
  const run = await fx.until(id, (r) => r.status === 'done');
  const calls = callsOfRole(fx, 'conductor');
  assert.equal(peak, 1);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.cwd === run.worktree));
  assert.equal(calls[1].threadRef?.id, `thread-${fx.agent.calls.indexOf(calls[0])}`);
  assert.deepEqual(run.steps.implement.attempts.filter((a) => a.role === 'conductor').map((a) => [a.side, a.lane]).sort(), [[true, 'T1'], [true, 'T2']]);
  assert.deepEqual(run.conductor?.log.map((e) => e.decision), ['더할 것 없음', '더할 것 없음']);
});

test('a failed or limited brief note lets the task go on and is logged', async (t) => {
  const def = conductorDef('conductor-optional');
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: THREE_TASK_PLAN };
    if (role === 'conductor' && req.brief.includes('# 작업 T1:')) return FAIL('지휘자 호출 실패');
    if (role === 'conductor') return { text: '{"addition":123}' };
    if (role === 'implement' && req.brief.includes('# 작업 T2:')) fx.limitValues.claude = busy(95);
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(callsOfRole(fx, 'conductor').length, 2);
  assert.equal(callsOfRole(fx, 'implement').length, 3);
  assert.ok(callsOfRole(fx, 'implement').every((c) => !c.brief.includes('# 지휘자 메모')));
  assert.deepEqual(run.steps.implement.briefNotes, { T1: '', T2: '', T3: '' });
  const log = run.conductor?.log ?? [];
  assert.deepEqual(log.map((e) => [e.taskId, e.decision, e.applied]), [['T1', '실패', 'failed'], ['T2', '실패', 'failed'], ['T3', '실패', 'failed']]);
  assert.match(log[0].reason, /지휘자 호출 실패/);
  assert.match(log[1].reason, /형식/);
  assert.match(log[2].reason, /claude-m low: Claude 5시간 95% 사용/);
});

test('a conductor over its limit falls back on a new thread and keeps it while the first model is limited', async (t) => {
  const def = conductorDef('conductor-fallback', 'sequential', [{ ...CLAUDE_M }, { ...CODEX_M }]);
  const fx = setup(t, { defs: [def] });
  fx.limitValues.claude = busy(95);
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: THREE_TASK_PLAN };
    if (role === 'implement' && req.brief.includes('# 작업 T2:')) fx.limitValues.claude = null;
    if (role === 'conductor') return echoThread(req);
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  const calls = callsOfRole(fx, 'conductor');
  assert.deepEqual(calls.map((c) => [c.model, c.threadRef?.id]), [['codex-m', undefined], ['codex-m', 'thread-1'], ['claude-m', undefined]]);
  assert.match(calls[0].brief, /# 지금까지의 판단/);
  assert.doesNotMatch(calls[1].brief, /# 지금까지의 판단/);
  assert.match(calls[2].brief, /# 지금까지의 판단\n- \[brief\] 더할 것 없음 — /);
  assert.deepEqual(run.conductor?.threadRef, { ai: 'claude', model: 'claude-m', effort: 'low', id: 'thread-5' });
});

test('without a conductor nothing calls one', async (t) => {
  const fx = setup(t);
  const { id } = await fx.startWaiting({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.roles(), ['summary', 'plan', 'implement', 'review', 'implement', 'review', 'review']);
  assert.equal(run.conductor, undefined);
  assert.equal(run.steps.implement.briefNotes, undefined);
});

test('two reviewers run at once and any rejection sends both findings to the fix', async (t) => {
  const def = reviewedDef('two-reviewers', { taskReview: { reviewers: [[{ ai: 'claude' }], [{ ai: 'codex' }]] } });
  const fx = setup(t, { defs: [def] });
  const gate = deferred();
  fx.agent.script = async (req, role) => {
    if (role !== 'review' || callsOfRole(fx, 'fix').length > 0) return undefined;
    await gate.promise;
    return req.ai === 'claude' ? findingOf('첫째 지적') : findingOf('둘째 지적');
  };
  const { id } = await fx.start({ defId: def.id });
  try {
    await fx.waitFor(() => callsOfRole(fx, 'review').length === 2);
  } finally {
    gate.resolve();
  }
  const run = await fx.until(id, (r) => r.status === 'done');
  const fixes = callsOfRole(fx, 'fix');
  assert.equal(fixes.length, 1);
  assert.match(fixes[0].brief, /- F1 \[important\] 첫째 지적 — claude-m low: 첫째 지적 내용\n- F2 \[important\] 둘째 지적 — codex-m high: 둘째 지적 내용/);
  const reviews = run.steps.implement.attempts.filter((a) => a.role === 'review');
  assert.deepEqual(reviews.map((a) => `${a.slot}:${a.reviewer}:${a.model}`).toSorted(), [
    'r0:0:claude-m', 'r0:0:claude-m', 'r1:1:codex-m', 'r1:1:codex-m',
  ]);
  assert.equal(run.steps.implement.reviewRounds?.T1, undefined);
  assert.deepEqual(run.steps.implement.taskRework.T1, { count: 1, extra: 0 });
});

test('fix rounds 1 to 3 continue the implementation thread and round 4 starts a new one on the tier above', async (t) => {
  const def = reviewedDef('fix-rounds', {
    tiers: UP_TIERS,
    taskReview: { reviewers: [[{ ai: 'gemini' }]], maxRework: 5, fixRounds: [{ upTo: 3, by: 'same' }, { upTo: 5, by: 'tierUp' }] },
  });
  const fx = setup(t, { defs: [def] });
  let rejects = 4;
  fx.agent.script = (req, role) => (role === 'review' ? (rejects-- > 0 ? REJECT : undefined) : echoThread(req));
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  const [implement] = callsOfRole(fx, 'implement');
  assert.equal(implement.model, 'claude-m');
  assert.deepEqual(callsOfRole(fx, 'fix').map((req) => [req.model, req.threadRef?.id]), [
    ['claude-m', 'thread-0'], ['claude-m', 'thread-0'], ['claude-m', 'thread-0'], ['codex-m', undefined],
  ]);
  assert.deepEqual(run.steps.implement.attempts.filter((a) => a.role === 'fix').map((a) => a.round), [1, 2, 3, 4]);
  assert.deepEqual(fx.wt.commits.map((c) => c.subject).slice(1), [
    'fix: review round 1', 'fix: review round 2', 'fix: review round 3', 'fix: review round 4',
  ]);
});

test('a same-thread fix whose implementer is limited moves to the next model of the tier on a new thread', async (t) => {
  let claudeBusy = false;
  const def = reviewedDef('fix-limited', { taskReview: { reviewers: [[{ ai: 'gemini' }]], maxRework: 2, fixRounds: [{ upTo: 2, by: 'same' }] } }, {
    roles: [{ ...CLAUDE_M }, { ...CODEX_M }],
  });
  const fx = setup(t, { defs: [def], limitsFor: (ai) => (ai === 'claude' && claudeBusy ? busy(85) : null) });
  fx.agent.script = (req, role) => {
    if (role !== 'review' || claudeBusy) return echoThread(req);
    claudeBusy = true;
    return REJECT;
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  const [fix] = callsOfRole(fx, 'fix');
  assert.deepEqual([callsOfRole(fx, 'implement')[0].model, fix.model, fix.threadRef], ['claude-m', 'codex-m', undefined]);
  const attempt = run.steps.implement.attempts.find((a) => a.role === 'fix')!;
  assert.deepEqual([attempt.roleIndex, attempt.fellBack?.length, attempt.round], [1, 1, 1]);
});

test('a fix on a new thread gets the plan, the run input and the task range; a resumed fix does not', async (t) => {
  const def = linearDef('fix-context', [
    { id: 'plan', kind: 'write', roles: [{ ...CODEX_M }], write: { plan: true } },
    {
      id: 'implement', kind: 'implement', ai: 'claude', implement: {
        mode: 'sequential', tiers: UP_TIERS,
        taskReview: { reviewers: [[{ ai: 'gemini' }]], maxRework: 5, fixRounds: [{ upTo: 3, by: 'same' }, { upTo: 5, by: 'tierUp' }] },
      },
    },
  ]);
  const fx = setup(t, { defs: [def] });
  let rejects = 4;
  fx.agent.script = (req, role) => {
    if (role === 'review') return req.brief.includes('# 작업 T1:') && rejects-- > 0 ? REJECT : undefined;
    return echoThread(req);
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.until(id, (r) => r.status === 'done');
  const fixes = callsOfRole(fx, 'fix');
  assert.deepEqual(fixes.map((req) => [req.model, req.threadRef !== undefined]), [
    ['claude-m', true], ['claude-m', true], ['claude-m', true], ['codex-m', false],
  ]);
  const head = fx.get(id).steps.implement.attempts.find((a) => a.role === 'implement' && a.taskId === 'T1')!.checkpoint.headBefore!;
  for (const req of fixes.slice(0, 3)) {
    assert.doesNotMatch(req.brief, /# 앞 단계 산출물: plan/);
    assert.doesNotMatch(req.brief, /# 이 작업의 변경/);
  }
  const fresh = fixes[3].brief;
  assert.ok(fresh.startsWith(`${BRIEF_HEAD.fix}\n\n# 작업 지시\n할 일\n\n# 앞 단계 산출물: plan v1\n${PLAN_TEXT}`), fresh);
  assert.ok(fresh.includes(`# 이 작업의 변경\n이 작업의 커밋은 ${head}..HEAD 범위다.`), fresh);
  assert.match(fresh, /# 작업 T1: 첫 작업\n[^]*# 리뷰 지적\n- F1 \[important\] 고칠 것/);
  assert.doesNotMatch(fresh, /# 작업 폴더/);
});

test('a fallback fix keeps the implementer\'s thread: the next same-thread round goes back to it', async (t) => {
  let claudeBusy = false;
  const def = reviewedDef('fix-own-thread', { taskReview: { reviewers: [[{ ai: 'gemini' }]], maxRework: 2, fixRounds: [{ upTo: 2, by: 'same' }] } }, {
    roles: [{ ...CLAUDE_M }, { ...CODEX_M }],
  });
  const fx = setup(t, { defs: [def], limitsFor: (ai) => (ai === 'claude' && claudeBusy ? busy(85) : null) });
  let reviews = 0;
  fx.agent.script = (req, role) => {
    if (role === 'review') {
      reviews += 1;
      if (reviews === 1) claudeBusy = true;
      return reviews <= 2 ? REJECT : undefined;
    }
    if (role === 'fix') claudeBusy = false;
    return echoThread(req);
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  const [implement] = callsOfRole(fx, 'implement');
  const implementThread = `thread-${fx.agent.calls.indexOf(implement)}`;
  const fixes = callsOfRole(fx, 'fix');
  assert.deepEqual(fixes.map((req) => [req.model, req.threadRef?.id]), [['codex-m', undefined], ['claude-m', implementThread]]);
  const fallback = `thread-${fx.agent.calls.indexOf(fixes[0])}`;
  assert.deepEqual(run.steps.implement.taskThreads?.T1.map((r) => [r.model, r.id]).toSorted(), [['claude-m', implementThread], ['codex-m', fallback]]);
});

test('an exhausted recheck keeps its scope when the step comes back at the same HEAD without a fix', async (t) => {
  const def = reviewedDef('recheck-exhausted', {
    taskReview: { reviewers: [[{ ai: 'codex' }]], recheck: [{ ai: 'gemini' }], maxRework: 1, fixRounds: [{ upTo: 1, by: 'same' }] },
  });
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (role !== 'review') return undefined;
    return req.ai === 'gemini' ? findingOf('남은 지적') : REJECT;
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'review_exhausted');
  const first = fx.pause(id);
  assert.ok(first.kind === 'review_exhausted');
  assert.equal(first.findings[0].title, '남은 지적');
  const exhausted = fx.get(id).steps.implement;
  assert.equal(exhausted.taskRework.T1.recheckOf?.[0].title, '고칠 것');
  assert.equal(exhausted.reviewRounds?.T1.scope, 'recheck');
  const reviewsBefore = callsOfRole(fx, 'review').length;

  fx.setPolicy({ combos: COMBOS.filter((c) => c.ai !== 'codex').map((c) => ({ ...c })) });
  await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit: first.visit, action: 'proceed' }), 'conflict', /답을 적용하지 못함/);
  const blocked = fx.pause(id);
  assert.ok(blocked.kind === 'failure' && blocked.permission === true);
  fx.setPolicy({});
  await fx.engine.resolve(id, 'implement', 'retry');
  await fx.until(id, (r) => r.steps.implement.pause?.kind === 'review_exhausted' && r.steps.implement.pause.visit > blocked.visit);
  const again = fx.pause(id);
  assert.ok(again.kind === 'review_exhausted');
  assert.deepEqual(again.findings.map((f) => f.title), ['남은 지적']);
  const after = callsOfRole(fx, 'review').slice(reviewsBefore);
  assert.ok(after.every((req) => req.ai === 'gemini' && req.brief.includes(RECHECK_HEAD)), JSON.stringify(after.map((req) => req.ai)));
  assert.equal(callsOfRole(fx, 'fix').length, 1);

  await fx.engine.decide(id, { nodeId: 'implement', visit: again.visit, action: 'proceed' });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(done.steps.implement.taskRework.T1.recheckOf, undefined);
});

test('with a recheck list only that list rereads the last findings', async (t) => {
  const def = reviewedDef('recheck-list', { taskReview: { reviewers: [[{ ai: 'codex' }], [{ ai: 'gemini' }]], recheck: [{ ai: 'claude' }] } });
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => (role === 'review' && req.ai === 'codex' && callsOfRole(fx, 'fix').length === 0 ? REJECT : undefined);
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  const fixAt = fx.agent.calls.findIndex((req) => roleOf(req) === 'fix');
  const before = fx.agent.calls.slice(0, fixAt).filter((req) => roleOf(req) === 'review');
  const after = fx.agent.calls.slice(fixAt + 1).filter((req) => roleOf(req) === 'review');
  assert.deepEqual(before.map((req) => req.model).toSorted(), ['codex-m', 'gemini-4-neon-low']);
  for (const req of before) assert.ok(!req.brief.includes('# 재검토'));
  assert.deepEqual(after.map((req) => req.model), ['claude-m']);
  assert.ok(after[0].brief.includes(RECHECK_HEAD));
  assert.match(after[0].brief, /- F1 \[important\] 고칠 것 — codex-m high: 이 부분을 고쳐라/);
  assert.match(after[0].brief, /DIFF c1\.\.c2/);
  const step = run.steps.implement;
  assert.equal(step.taskRework.T1.recheckOf, undefined);
  assert.equal(step.taskRework.T1.pendingFix, undefined);
});

test('without a recheck list the original reviewers recheck only the last findings', async (t) => {
  const def = reviewedDef('recheck-same', {
    taskReview: { reviewers: [[{ ai: 'codex' }], [{ ai: 'gemini' }]], maxRework: 2, fixRounds: [{ upTo: 2, by: 'same' }] },
  });
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => (role === 'review' && req.ai === 'gemini' && callsOfRole(fx, 'fix').length === 0 ? REJECT : undefined);
  const { id } = await fx.start({ defId: def.id });
  await fx.until(id, (r) => r.status === 'done');
  const fixAt = fx.agent.calls.findIndex((req) => roleOf(req) === 'fix');
  const after = fx.agent.calls.slice(fixAt + 1).filter((req) => roleOf(req) === 'review');
  assert.deepEqual(after.map((req) => req.model).toSorted(), ['codex-m', 'gemini-4-neon-low']);
  for (const req of after) {
    assert.ok(req.brief.includes(RECHECK_HEAD));
    assert.match(req.brief, /- F1 \[important\] 고칠 것 — gemini-4-neon-low: 이 부분을 고쳐라/);
  }
});

test('a legacy reviewEach keeps two rounds on the same thread', async (t) => {
  const fx = setup(t);
  fx.agent.script = (req, role) => (role === 'review' && req.brief.includes('# 작업 T1:') ? REJECT : echoThread(req));
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.approve(id);
  await fx.pauseOf(id, 'review_exhausted');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'review_exhausted' && pause.taskId === 'T1' && pause.reworkCount === 2 && pause.maxRework === 2);
  const implementAt = fx.agent.calls.findIndex((req) => roleOf(req) === 'implement' && req.brief.includes('# 작업 T1:'));
  const fixes = callsOfRole(fx, 'fix');
  assert.deepEqual(fixes.map((req) => req.threadRef?.id), [`thread-${implementAt}`, `thread-${implementAt}`]);
  const reviews = callsOfRole(fx, 'review').filter((req) => req.brief.includes('# 작업 T1:'));
  assert.equal(reviews.length, 3);
  for (const req of reviews) {
    assert.ok(!req.brief.includes('# 재검토\n'));
    assert.match(req.brief, /# 작업별 리뷰/);
  }
});

test('a same-thread fix after a fallback implementation stays with the fallback model', async (t) => {
  let claudeBusy = true;
  const def = reviewedDef('fix-after-fallback', { taskReview: { reviewers: [[{ ai: 'gemini' }]] } }, { roles: [{ ...CLAUDE_M }, { ...CODEX_M }] });
  const fx = setup(t, { defs: [def], limitsFor: (ai) => (ai === 'claude' && claudeBusy ? busy(85) : null) });
  let rejected = false;
  fx.agent.script = (req, role) => {
    if (role === 'implement') claudeBusy = false;
    if (role !== 'review' || rejected) return echoThread(req);
    rejected = true;
    return REJECT;
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.until(id, (r) => r.status === 'done');
  const [implement] = callsOfRole(fx, 'implement');
  const [fix] = callsOfRole(fx, 'fix');
  assert.deepEqual([implement.model, fix.model, fix.threadRef?.id], ['codex-m', 'codex-m', 'thread-0']);
});

test('a fix that commits nothing still gets a new review round', async (t) => {
  const cases: Array<{ review: TaskReview; person: boolean }> = [
    { review: { reviewers: [[{ ai: 'codex' }]], maxRework: 2, fixRounds: [{ upTo: 2, by: 'same' }] }, person: false },
    { review: { reviewers: [[{ ai: 'codex' }]], maxRework: 0, fixRounds: [] }, person: true },
  ];
  for (const { review, person } of cases) {
    const def = reviewedDef('empty-fix', { taskReview: review });
    const fx = setup(t, { defs: [def] });
    let rejected = false;
    fx.agent.script = (_req, role) => {
      if (role === 'fix') fx.wt.nothingToCommit = true;
      if (role !== 'review' || rejected) return undefined;
      rejected = true;
      return REJECT;
    };
    const { id } = await fx.start({ defId: def.id });
    if (person) {
      await fx.pauseOf(id, 'review_exhausted');
      await fx.engine.decide(id, { nodeId: 'implement', visit: fx.pause(id).visit, action: 'extra_rework' });
    }
    const run = await fx.until(id, (r) => r.status === 'done');
    const reviews = callsOfRole(fx, 'review');
    assert.equal(reviews.length, 2);
    assert.ok(reviews[1].brief.includes(RECHECK_HEAD));
    const fix = run.steps.implement.attempts.find((a) => a.role === 'fix')!;
    assert.deepEqual([fix.outcome, fix.checkpoint.commits], ['completed', []]);
  }
});

test('maxRework 0 with an empty fixRounds fixes on the same thread after a person allows one more', async (t) => {
  const def = reviewedDef('zero-rework', { taskReview: { reviewers: [[{ ai: 'codex' }]], maxRework: 0, fixRounds: [] } });
  const fx = setup(t, { defs: [def] });
  let rejected = false;
  fx.agent.script = (req, role) => {
    if (role !== 'review' || rejected) return echoThread(req);
    rejected = true;
    return REJECT;
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'review_exhausted');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'review_exhausted' && pause.reworkCount === 0 && pause.maxRework === 0);
  await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'extra_rework' });
  const run = await fx.until(id, (r) => r.status === 'done');
  const [fix] = callsOfRole(fx, 'fix');
  assert.deepEqual([fix.model, fix.threadRef?.id], ['claude-m', 'thread-0']);
  assert.deepEqual(run.steps.implement.taskRework.T1, { count: 1, extra: 1 });
});


const JUDGE = '# 물음: 리뷰 지적 판정';
const reviewWith = (verdict: 'pass' | 'reject', ...titles: string[]) => ({
  structured: { verdict, findings: titles.map((title) => ({ severity: 'important', title, detail: `${title} 내용`, file: null })) },
});
type RulingSpec = [id: string, action: 'fix' | 'keep' | 'ask', dupOf?: string];
const rulingsAnswer = (...rulings: RulingSpec[]) => ({
  text: JSON.stringify({ rulings: rulings.map(([id, action, dupOf = '']) => ({ id, action, reason: `${id} 이유`, dupOf })), summary: '판정 요약' }),
});
const isJudge = (req: AgentRequest, role: string) => role === 'conductor' && req.brief.includes(JUDGE);

function judgedDef(id: string, review: Partial<TaskReview> = {}, autoProceed?: boolean) {
  return {
    ...reviewedDef(id, { taskReview: { reviewers: [[{ ai: 'codex' }]], ...review } }),
    conductor: { roles: [{ ...CLAUDE_M }], ...(autoProceed !== undefined && { autoProceed }) },
  };
}

function finalReviewDef(id: string, maxRework?: number) {
  return {
    ...linearDef(id, [
      { id: 'implement', kind: 'implement', ai: 'claude', implement: { mode: 'sequential' } },
      { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement', ...(maxRework !== undefined && { maxRework }) } },
    ], [['review', 'implement']]),
    conductor: { roles: [{ ...CLAUDE_M }] },
  };
}

const judgeLog = (run: FlowRun) => (run.conductor?.log ?? []).filter((e) => e.kind === 'findings')
  .map(({ nodeId, taskId, decision, findingIds, by, applied }) => [nodeId, taskId, decision, findingIds, by, applied]);

test('the conductor fixes only the findings it rules fix', async (t) => {
  const def = judgedDef('judge-fix');
  const fx = setup(t, { defs: [def] });
  let rejected = false;
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix'], ['F2', 'keep'], ['F3', 'keep']);
    if (role !== 'review' || rejected) return undefined;
    rejected = true;
    return reviewWith('reject', '첫째', '둘째', '셋째');
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  const [question] = fx.agent.calls.filter((req) => isJudge(req, roleOf(req)));
  assert.match(question.brief, /# 물음: 리뷰 지적 판정\n\n# 작업 T1: 전체 작업/);
  assert.match(question.brief, /- F1 \[important\] 첫째 — codex-m high: 첫째 내용\n- F2 \[important\] 둘째 — codex-m high: 둘째 내용\n- F3 /);
  assert.ok(question.brief.includes('같은 문제를 다른 검토자가 적었으면 하나를 대표로 판정하고 나머지는 dupOf에 대표 id를 적고 keep으로 둔다.'));
  const fixes = callsOfRole(fx, 'fix');
  assert.equal(fixes.length, 1);
  assert.match(fixes[0].brief, /- F1 \[important\] 첫째/);
  assert.doesNotMatch(fixes[0].brief, /둘째|셋째/);
  assert.deepEqual(judgeLog(run), [['implement', 'T1', '고침 1 · 둠 2 · 사람에게 0', ['F1', 'F2', 'F3'], 'claude-m low', 'auto']]);
  assert.equal(run.conductor?.log.at(-1)?.reason, '판정 요약');
});

test('all pass with findings still goes to the conductor and keep-all passes', async (t) => {
  const def = judgedDef('judge-pass', { reviewers: [[{ ai: 'codex' }], [{ ai: 'gemini' }]] });
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'keep']);
    if (role === 'review' && req.ai === 'gemini') return reviewWith('pass', '참고할 점');
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(fx.agent.calls.filter((req) => isJudge(req, roleOf(req))).length, 1);
  assert.equal(callsOfRole(fx, 'fix').length, 0);
  assert.deepEqual(run.steps.implement.tasksDone, ['T1']);
  assert.equal(run.steps.implement.reviewRounds?.T1, undefined);
  assert.deepEqual(judgeLog(run), [['implement', 'T1', '고침 0 · 둠 1 · 사람에게 0', ['F1'], 'claude-m low', 'auto']]);
});

test('any ask pauses as conductor_ask and the person rulings drive the fix', async (t) => {
  const def = judgedDef('judge-ask');
  const fx = setup(t, { defs: [def] });
  let rejected = false;
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix'], ['F2', 'ask']);
    if (role !== 'review' || rejected) return undefined;
    rejected = true;
    return reviewWith('reject', '첫째', '둘째');
  };
  const { id } = await fx.start({ defId: def.id });
  const paused = await fx.pauseOf(id, 'conductor_ask');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'conductor_ask');
  assert.equal(pause.taskId, 'T1');
  assert.equal(pause.summary, '판정 요약');
  assert.deepEqual(pause.findings.map((f) => [f.id, f.title, f.by]), [['F1', '첫째', 'codex-m high'], ['F2', '둘째', 'codex-m high']]);
  assert.deepEqual(pause.rulings, [{ id: 'F1', action: 'fix', reason: 'F1 이유' }, { id: 'F2', action: 'ask', reason: 'F2 이유' }]);
  assert.equal(paused.steps.implement.status, 'awaiting');
  assert.equal(paused.steps.implement.reviewRounds?.T1.results.length, 1);
  assert.equal(callsOfRole(fx, 'fix').length, 0);

  await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'rule_findings', rulings: { F1: 'fix', F2: 'keep' } });
  const run = await fx.until(id, (r) => r.status === 'done');
  const fixes = callsOfRole(fx, 'fix');
  assert.equal(fixes.length, 1);
  assert.match(fixes[0].brief, /- F1 \[important\] 첫째/);
  assert.doesNotMatch(fixes[0].brief, /둘째/);
  const decision = run.decisions.find((d) => d.action === 'rule_findings');
  assert.deepEqual(decision?.rulings, { F1: 'fix', F2: 'keep' });
  assert.deepEqual(judgeLog(run), [
    ['implement', 'T1', '고침 1 · 둠 0 · 사람에게 1', ['F1', 'F2'], 'claude-m low', 'auto'],
    ['implement', 'T1', '고침 1 · 둠 1', ['F1', 'F2'], '사람', 'person'],
  ]);
  assert.deepEqual(run.steps.implement.taskRework.T1, { count: 1, extra: 0 });
});

test('an unreadable conductor answer asks the person about every finding', async (t) => {
  const def = judgedDef('judge-unreadable');
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return { text: '{"rulings":[{"id":"F9","action":"fix","reason":"","dupOf":""}],"summary":""}' };
    if (role === 'review') return reviewWith('reject', '첫째', '둘째');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'conductor_ask');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'conductor_ask');
  assert.deepEqual(pause.rulings.map((r) => [r.id, r.action]), [['F1', 'ask'], ['F2', 'ask']]);
  assert.match(pause.summary, /^지휘자 판정 실패: /);
  assert.equal(judgeLog(fx.get(id)).at(-1)?.[5], 'failed');
});

test('with autoProceed off every judged review stops for the person', async (t) => {
  const def = judgedDef('judge-opinion', {}, false);
  const fx = setup(t, { defs: [def] });
  let rejected = false;
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'keep']);
    if (role !== 'review' || rejected) return undefined;
    rejected = true;
    return reviewWith('reject', '첫째');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'conductor_ask');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'conductor_ask');
  assert.deepEqual(pause.rulings.map((r) => [r.id, r.action]), [['F1', 'keep']]);
  assert.equal(judgeLog(fx.get(id)).at(-1)?.[5], 'opinion');
  await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'rule_findings', rulings: { F1: 'keep' } });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(callsOfRole(fx, 'fix').length, 0);
  assert.deepEqual(run.steps.implement.tasksDone, ['T1']);
  assert.equal(run.steps.implement.reviewRounds?.T1, undefined);
});

test('a keep-all task ruling ignores a sent comment and reworkTo, so no whole fix starts', async (t) => {
  const def = judgedDef('judge-keep-comment', {}, false);
  const fx = setup(t, { defs: [def] });
  let rejected = false;
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'keep']);
    if (role !== 'review' || rejected) return undefined;
    rejected = true;
    return reviewWith('reject', '첫째');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'conductor_ask');
  const pause = fx.pause(id);
  await fx.engine.decide(id, {
    nodeId: 'implement', visit: pause.visit, action: 'rule_findings', rulings: { F1: 'keep' }, comment: '전부 다시 고쳐라', reworkTo: 'implement',
  });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(callsOfRole(fx, 'fix').length, 0);
  const decision = run.decisions.find((d) => d.action === 'rule_findings')!;
  assert.deepEqual([decision.comment, decision.reworkTo], [undefined, undefined]);
  assert.deepEqual(reworkNotes(run, 'implement'), []);
});

test('only a rejection keeps a sent comment and reworkTo', async (t) => {
  const stray = { comment: '전부 다시 고쳐라', reworkTo: 'implement' };
  const decisionOf = (run: FlowRun, action: string) => {
    const decision = run.decisions.find((d) => d.action === action)!;
    return [decision.comment, decision.reworkTo];
  };

  const fx = setup(t);
  fx.agent.script = (_req, role) => (role === 'review' ? REJECT : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'review_exhausted');
  await fx.engine.decide(id, { nodeId: 'review', visit: fx.pause(id).visit, action: 'proceed', ...stray });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(decisionOf(done, 'proceed'), [undefined, undefined]);
  assert.ok(reworkNotes(done, 'implement').every((d) => d.action === 'review_reject'));

  const def = linearDef('approve-stray', [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'implement', kind: 'implement', ai: 'codex', implement: { mode: 'sequential' } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['approve', 'plan']]);
  const fx2 = setup(t, { defs: [def] });
  const second = await fx2.start({ defId: def.id });
  await fx2.pauseOf(second.id, 'approve');
  const pause = fx2.pause(second.id);
  assert.ok(pause.kind === 'approve');
  await fx2.engine.decide(second.id, { nodeId: 'approve', visit: pause.visit, action: 'approve', artifactVersion: pause.artifactVersion, ...stray });
  assert.deepEqual(decisionOf(fx2.get(second.id), 'approve'), [undefined, undefined]);
});

test('a final review judged by the conductor reworks with the fix findings only', async (t) => {
  const def = finalReviewDef('judge-final');
  const fx = setup(t, { defs: [def] });
  let rejected = false;
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix'], ['F2', 'keep']);
    if (role !== 'review' || rejected) return undefined;
    rejected = true;
    return reviewWith('reject', '첫째', '둘째');
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  const rework = run.decisions.find((d) => d.action === 'review_reject')!;
  assert.equal(rework.reworkTo, 'implement');
  assert.match(rework.comment!, /^- F1 \[important\] 첫째 — codex-m high: 첫째 내용 \/ 고치는 방향\(지휘자\): F1 이유$/);
  const fixes = callsOfRole(fx, 'fix');
  assert.equal(fixes.length, 1);
  assert.match(fixes[0].brief, /# 반려 의견\n- F1 \[important\] 첫째/);
  assert.doesNotMatch(fixes[0].brief, /둘째/);
  assert.deepEqual(judgeLog(run), [['review', undefined, '고침 1 · 둠 1 · 사람에게 0', ['F1', 'F2'], 'claude-m low', 'auto']]);
  assert.equal(run.steps.review.reworkCount, 1);
});

test('repeated conductor rejections of a final review reach review_exhausted', async (t) => {
  const def = finalReviewDef('judge-final-exhausted', 1);
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix'], ['F2', 'keep']);
    if (role === 'review') return reviewWith('reject', '첫째', '둘째');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'review_exhausted');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'review_exhausted');
  assert.deepEqual([pause.reworkCount, pause.maxRework, pause.taskId], [1, 1, undefined]);
  assert.deepEqual(pause.findings.map((f) => [f.id, f.title]), [['F1', '첫째']]);
  assert.equal(callsOfRole(fx, 'fix').length, 1);
  assert.equal(fx.agent.calls.filter((req) => isJudge(req, roleOf(req))).length, 2);
});

const isNext = (req: AgentRequest, role: string) => role === 'conductor' && req.brief.includes('# 물음: 다음 수');
const nextAnswer = (decision: string) => ({ text: JSON.stringify({ decision, reason: '다음 수의 이유' }) });
const nextLog = (run: FlowRun) => (run.conductor?.log ?? []).filter((e) => ['failure', 'review_exhausted', 'merge_conflict'].includes(e.kind));

const NEXT_TIERS: TierSetup = {
  order: ['하', '중', '상'], rules: [], rest: '하',
  roles: { 하: [{ ...CLAUDE_M }], 중: [{ ...COMBOS[2] }], 상: [{ ...CODEX_M }] },
};

function nextDef(id: string, { autoProceed = true, mode = 'sequential', tiers, onFail, taskReview }: {
  autoProceed?: boolean;
  mode?: 'sequential' | 'parallel';
  tiers?: TierSetup;
  onFail?: StepNode['onFail'];
  taskReview?: TaskReview;
} = {}) {
  return {
    ...linearDef(id, [
      { id: 'plan', kind: 'write', roles: [{ ...CODEX_M }], write: { plan: true } },
      { id: 'implement', kind: 'implement', roles: [{ ...CODEX_M }], onFail, implement: { mode, tiers, taskReview } },
    ]),
    conductor: { roles: [{ ...CLAUDE_M }], autoProceed },
  };
}

test('after a failure the conductor retries once and the step goes on', async (t) => {
  const def = nextDef('next-retry');
  const fx = setup(t, { defs: [def] });
  let implementations = 0;
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: ONE_FILE_REPLAN };
    if (role === 'implement' && ++implementations === 1) return FAIL('첫 구현 실패');
    if (isNext(req, role)) return nextAnswer('retry');
  };
  const { id } = await fx.start({ defId: def.id });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(implementations, 2);
  assert.equal(done.steps.implement.status, 'done');
  assert.deepEqual(done.decisions, []);
  assert.deepEqual(nextLog(done).map((e) => [e.kind, e.taskId, e.decision, e.applied]), [['failure', 'T1', 'retry', 'auto']]);
  const judge = done.steps.implement.attempts.filter((a) => a.role === 'conductor').at(-1);
  assert.deepEqual([judge?.taskId, judge?.lane, judge?.side], ['T1', undefined, true]);
  const question = fx.agent.calls.find((req) => isNext(req, roleOf(req)))!.brief;
  assert.match(question, /failure/);
  assert.match(question, /첫 구현 실패/);
  assert.match(question, /retry: 같은 담당으로 다시 시도/);
});

test('tier_up moves the task to the chosen higher tier and retries', async (t) => {
  const def = nextDef('next-tier-up', { tiers: NEXT_TIERS });
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: ONE_FILE_REPLAN };
    if (role === 'implement' && req.model === 'claude-m') return FAIL('하 실패');
    if (isNext(req, role)) return nextAnswer('tier_up:상');
  };
  const { id } = await fx.start({ defId: def.id });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(done.steps.implement.taskTiers?.T1, { tier: '상', by: 'conductor' });
  assert.deepEqual(callsOfRole(fx, 'implement').map((req) => req.model), ['claude-m', 'codex-m']);
  const question = fx.agent.calls.find((req) => isNext(req, roleOf(req)))!.brief;
  assert.match(question, /^- tier_up:중: 그 등급 담당으로 다시$/m);
  assert.match(question, /^- tier_up:상: 그 등급 담당으로 다시$/m);
  assert.deepEqual(nextLog(done).map((e) => [e.decision, e.applied]), [['tier_up:상', 'auto']]);
});

test('tier_up is not offered at the top tier or for a failure during review and such an answer is treated as unreadable', async (t) => {
  for (const where of ['top', 'review']) {
    await t.test(where, async (t) => {
      const def = nextDef('next-no-tier-up', {
        tiers: { ...NEXT_TIERS, rest: where === 'top' ? '상' : '하' },
        ...(where === 'review' && { taskReview: { reviewers: [[{ ai: 'codex' }]] } }),
      });
      const fx = setup(t, { defs: [def] });
      fx.agent.script = (req, role) => {
        if (role === 'plan') return { text: ONE_FILE_REPLAN };
        if (role === (where === 'top' ? 'implement' : 'review')) return FAIL('진행 실패');
        if (isNext(req, role)) return nextAnswer('tier_up:상');
      };
      const { id } = await fx.start({ defId: def.id });
      const stopped = await fx.until(id, (r) => r.steps.implement.pause?.opinion !== undefined);
      const question = fx.agent.calls.find((req) => isNext(req, roleOf(req)))!.brief;
      assert.doesNotMatch(question, /tier_up:/);
      assert.deepEqual(stopped.steps.implement.pause?.opinion, { decision: 'ask', reason: '지휘자 응답 형식 오류', by: '지휘자' });
      assert.equal(callsOfRole(fx, 'implement').length, 1);
    });
  }
});

test('onFail retry runs before the conductor is asked', async (t) => {
  const def = nextDef('next-on-fail', { onFail: { mode: 'retry', times: 1 } });
  const fx = setup(t, { defs: [def] });
  let implementations = 0;
  const askedAfter: number[] = [];
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: ONE_FILE_REPLAN };
    if (role === 'implement' && ++implementations <= 2) return FAIL('구현 실패');
    if (isNext(req, role)) {
      askedAfter.push(implementations);
      return nextAnswer('retry');
    }
  };
  const { id } = await fx.start({ defId: def.id });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(implementations, 3);
  assert.deepEqual(askedAfter, [2]);
  assert.equal(nextLog(done).length, 1);
});

test('a permission failure and an unconfirmed call never go to the conductor', async (t) => {
  const def = nextDef('next-ineligible');
  const fx = setup(t, { defs: [def], confirmEnded: async () => 'ended' });
  let implementations = 0;
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: ONE_FILE_REPLAN };
    if (role === 'implement') {
      if (++implementations === 1) {
        req.onHandle({ kind: 'process', pid: 4242, parentPid: 1, creationTime: 'ct' });
        return FAIL('종료 미확인', { terminationConfirmed: false });
      }
      if (implementations === 2) return FAIL('다시 시도 가능한 실패');
    }
    if (isNext(req, role)) return nextAnswer('retry');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'failure');
  await settle();
  assert.equal(fx.get(id).steps.implement.attempts.find((a) => a.role === 'implement')?.termination, 'unconfirmed');
  assert.equal(fx.agent.calls.filter((req) => isNext(req, roleOf(req))).length, 0);
  await fx.engine.resolve(id, 'implement', 'recheck');
  fx.setPolicy({ combos: COMBOS.filter((c) => c.ai !== 'codex') });
  await fx.engine.resolve(id, 'implement', 'retry');
  await settle();
  const permission = fx.pause(id);
  assert.ok(permission.kind === 'failure' && permission.permission);
  assert.equal(fx.agent.calls.filter((req) => isNext(req, roleOf(req))).length, 0);
  fx.setPolicy({});
  await fx.engine.resolve(id, 'implement', 'retry');
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(nextLog(done).filter((e) => e.applied !== 'person').map((e) => [e.decision, e.applied]), [['retry', 'auto']]);
});

test('three decisions at the same spot hand the fourth to the person', async (t) => {
  const def = nextDef('next-streak');
  const fx = setup(t, { defs: [def] });
  let implementations = 0;
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: ONE_FILE_REPLAN };
    if (role === 'implement' && ++implementations <= 5) return FAIL('구현 실패');
    if (isNext(req, role)) return nextAnswer('retry');
  };
  const { id } = await fx.start({ defId: def.id });
  const handedOff = await fx.until(id, (r) => r.steps.implement.pause?.opinion?.decision === 'ask');
  assert.equal(implementations, 4);
  assert.deepEqual(handedOff.steps.implement.pause?.opinion, { decision: 'ask', reason: '같은 자리에서 3번 결정해 사람에게 넘김', by: '지휘자' });
  assert.deepEqual(nextLog(handedOff).map((e) => e.applied), ['auto', 'auto', 'auto']);
  await fx.engine.resolve(id, 'implement', 'retry');
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(implementations, 6);
  assert.deepEqual(nextLog(done).map((e) => e.applied), ['auto', 'auto', 'auto', 'person', 'auto']);
});

const offeredNext = (brief: string) => [...brief.matchAll(/^- (proceed|extra_rework|ask):/gm)].map((m) => m[1]);
const ALL_NEXT = ['proceed', 'extra_rework', 'ask'];
const CAPPED_NEXT = ['proceed', 'ask'];

test('a conductor cannot extend a final review forever', async (t) => {
  const def = finalReviewDef('next-review-streak', 0);
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix']);
    if (isNext(req, role)) return nextAnswer('extra_rework');
    if (role === 'review') return REJECT;
  };
  const { id } = await fx.start({ defId: def.id });
  const waiting = await fx.until(id, (r) => r.steps.review.pause?.opinion?.decision === 'ask');
  assert.equal(waiting.steps.review.pause?.kind, 'review_exhausted');
  assert.equal(fx.agent.calls.filter((req) => isNext(req, roleOf(req))).length, 2);
  assert.equal(callsOfRole(fx, 'review').length, 2);
  assert.deepEqual(waiting.decisions.map((d) => [d.action, d.by]), [['extra_rework', 'conductor']]);
});

test('after its one extra rework the conductor may only go on or ask', async (t) => {
  const def = finalReviewDef('next-review-cap', 0);
  const fx = setup(t, { defs: [def] });
  const offered: string[][] = [];
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix']);
    if (isNext(req, role)) {
      offered.push(offeredNext(req.brief));
      return nextAnswer(offered.length === 1 ? 'extra_rework' : 'proceed');
    }
    if (role === 'review') return REJECT;
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(offered, [ALL_NEXT, CAPPED_NEXT]);
});

test('a person may allow as many extra reworks as they want', async (t) => {
  const def = finalReviewDef('next-review-person', 0);
  const fx = setup(t, { defs: [def] });
  const offered: string[][] = [];
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix']);
    if (isNext(req, role)) {
      offered.push(offeredNext(req.brief));
      return nextAnswer(offered.length === 1 ? 'extra_rework' : 'ask');
    }
    if (role === 'review') return REJECT;
  };
  const { id } = await fx.start({ defId: def.id });
  let visit = 0;
  for (let i = 0; i < 2; i++) {
    const waiting = await fx.until(id, (r) => r.steps.review.pause?.opinion?.decision === 'ask' && r.steps.review.pause.visit > visit);
    visit = waiting.steps.review.pause!.visit;
    await fx.engine.decide(id, { nodeId: 'review', visit, action: 'extra_rework' });
  }
  await fx.until(id, (r) => r.steps.review.pause?.opinion?.decision === 'ask' && r.steps.review.pause.visit > visit);
  assert.deepEqual(offered, [ALL_NEXT, CAPPED_NEXT, CAPPED_NEXT, CAPPED_NEXT]);
  assert.equal(callsOfRole(fx, 'review').length, 4);
});

test('the cap counts each task on its own', async (t) => {
  const def = nextDef('next-cap-tasks', { taskReview: { reviewers: [[{ ai: 'codex' }]], maxRework: 0 } });
  const fx = setup(t, { defs: [def] });
  const offered: [string | undefined, string[]][] = [];
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: `${ONE_FILE_REPLAN}\n\n### T2: 둘째 작업\n완료 조건: 둘째 작업이 끝남\n파일: b.txt` };
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix']);
    if (isNext(req, role)) {
      const taskId = /^작업: (T\d+)$/m.exec(req.brief)?.[1];
      const first = !offered.some(([id]) => id === taskId);
      offered.push([taskId, offeredNext(req.brief)]);
      return nextAnswer(first ? 'extra_rework' : 'proceed');
    }
    if (role === 'review') return reviewWith('reject', '첫째');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(offered, [['T1', ALL_NEXT], ['T1', CAPPED_NEXT], ['T2', ALL_NEXT], ['T2', CAPPED_NEXT]]);
});

test('final review exhaustion: the conductor proceeds and the log says auto', async (t) => {
  const def = finalReviewDef('next-review-proceed', 0);
  def.nodes.push({ id: 'report', kind: 'report', label: 'report', x: 200, y: 0 });
  def.edges.push({ from: 'review', to: 'report', kind: 'next' });
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix']);
    if (isNext(req, role)) return nextAnswer('proceed');
    if (role === 'review') return REJECT;
  };
  const { id } = await fx.start({ defId: def.id });
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(done.steps.review.status, 'done');
  assert.equal(done.steps.report.status, 'done');
  assert.deepEqual(nextLog(done).map((e) => [e.kind, e.decision, e.applied]), [['review_exhausted', 'proceed', 'auto']]);
  assert.deepEqual(done.decisions.map((d) => [d.action, d.by]), [['proceed', 'conductor']]);
});

test('release ignores a running conductor call', async (t) => {
  const def = nextDef('next-release');
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (role === 'implement') return FAIL('작업 실패');
    if (isNext(req, role)) return FakeAgent.untilAborted(req);
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.waitFor(() => fx.agent.calls.some((req) => isNext(req, roleOf(req))));
  const paused = fx.pause(id);
  assert.equal(paused.judging, true);
  await rejectsWith(fx.engine.resolve(id, 'implement', 'recheck'), 'bad_request', /다시 확인할 것이 없음/);
  await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit: paused.visit, action: 'release' }), 'bad_request', /종료 미확인 AI 호출이 없어 해제할 것이 없음/);
  assert.equal(fx.get(id).steps.implement.attempts.at(-1)?.termination, 'running');
});

test('a person deciding first wins over a conductor still judging', async (t) => {
  for (const mode of ['sequential', 'parallel'] as const) {
    await t.test(mode, async (t) => {
      const def = nextDef('next-person', { mode });
      const late = deferred<Partial<AgentResult>>();
      const answer = deferred<Partial<AgentResult>>();
      t.after(() => { late.resolve(nextAnswer('retry')); answer.resolve(nextAnswer('ask')); });
      const fx = setup(t, { defs: [def] });
      let implementations = 0;
      let judgments = 0;
      fx.agent.script = (req, role) => {
        if (role === 'plan') return { text: INDEPENDENT_TASK_PLAN.split('### T2:')[0] };
        if (role === 'implement') return FAIL(++implementations === 1 ? '첫 실패' : '새 실패');
        if (isNext(req, role)) return ++judgments === 1 ? late.promise : answer.promise;
      };
      const { id } = await fx.start({ defId: def.id });
      const pauseOf = (r: FlowRun) => mode === 'parallel' ? r.steps.implement.tasks?.T1.pause : r.steps.implement.pause;
      const waiting = await fx.until(id, (r) => pauseOf(r)?.judging === true && judgments === 1);
      const visit = pauseOf(waiting)!.visit;
      await fx.engine.resolve(id, 'implement', 'retry', mode === 'parallel' ? { taskId: 'T1', visit } : undefined);
      const retried = await fx.until(id, (r) => (pauseOf(r)?.visit ?? 0) > visit && pauseOf(r)?.judging === true);
      const newPause = pauseOf(retried);
      late.resolve(nextAnswer('retry'));
      const logged = await fx.until(id, (r) => nextLog(r).some((e) => e.applied === 'opinion'));
      assert.equal(implementations, 2);
      assert.deepEqual(pauseOf(logged), newPause);
      assert.deepEqual(nextLog(logged).map((e) => [e.decision, e.applied]), [['retry', 'person'], ['retry', 'opinion']]);
      const attempt = logged.steps.implement.attempts.find((a) => a.role === 'conductor' && a.taskId === 'T1' && a.endedAt !== undefined);
      assert.equal(attempt?.lane, mode === 'parallel' ? 'T1' : undefined);
      answer.resolve(nextAnswer('ask'));
      await fx.until(id, (r) => pauseOf(r)?.opinion?.decision === 'ask');
    });
  }
});

test('an applied decision refused by a policy check is logged as failed', async (t) => {
  for (const decision of ['retry', 'tier_up:상']) {
    await t.test(decision, async (t) => {
      const def = nextDef('next-permission', { tiers: NEXT_TIERS });
      const late = deferred<Partial<AgentResult>>();
      t.after(() => late.resolve(nextAnswer(decision)));
      const fx = setup(t, { defs: [def] });
      fx.agent.script = (req, role) => {
        if (role === 'implement') return FAIL('첫 실패');
        if (isNext(req, role)) return late.promise;
      };
      const { id } = await fx.start({ defId: def.id });
      await fx.waitFor(() => fx.agent.calls.some((req) => isNext(req, roleOf(req))));
      fx.setPolicy({ combos: COMBOS.filter((c) => c.ai !== 'codex') });
      late.resolve(nextAnswer(decision));
      const stopped = await fx.until(id, (r) => nextLog(r).some((e) => e.applied === 'failed'));
      const pause = stopped.steps.implement.pause;
      assert.ok(pause?.kind === 'failure' && pause.permission && !pause.judging);
      assert.deepEqual(stopped.steps.implement.taskTiers?.T1, { tier: '하', by: 'rule' });
      assert.deepEqual(nextLog(stopped).map((e) => [e.decision, e.applied]), [[decision, 'failed']]);
      assert.match(nextLog(stopped)[0].reason, /failure/);
      assert.equal(callsOfRole(fx, 'implement').length, 1);
    });
  }
});

test('cancel during a conductor call aborts it and drops a queued one', async (t) => {
  const def = nextDef('next-cancel', { mode: 'parallel' });
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: INDEPENDENT_TASK_PLAN };
    if (role === 'implement') return FAIL('작업 실패');
    if (isNext(req, role)) return FakeAgent.untilAborted(req);
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.until(id, (r) => ['T1', 'T2'].every((taskId) => r.steps.implement.tasks?.[taskId].pause?.judging));
  const calls = () => fx.agent.calls.filter((req) => isNext(req, roleOf(req)));
  await fx.waitFor(() => calls().length === 1);
  const [judging] = calls();
  await fx.engine.cancel(id);
  assert.equal(judging.signal.aborted, true);
  const cancelled = await fx.until(id, (r) => r.steps.implement.attempts.some((a) => a.side && a.outcome === 'stale'));
  await settle();
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(calls().length, 1);
});

test('with autoProceed off the opinion is shown and nothing is applied', async (t) => {
  const def = nextDef('next-opinion', { autoProceed: false });
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (role === 'implement') return FAIL('구현 실패');
    if (isNext(req, role)) return nextAnswer('retry');
  };
  const { id } = await fx.start({ defId: def.id });
  const waiting = await fx.until(id, (r) => r.steps.implement.pause?.opinion !== undefined);
  assert.ok(!waiting.steps.implement.pause?.judging);
  assert.deepEqual(waiting.steps.implement.pause?.opinion, { decision: 'retry', reason: '다음 수의 이유', by: 'claude-m low' });
  assert.deepEqual(nextLog(waiting).map((e) => [e.decision, e.applied]), [['retry', 'opinion']]);
  assert.equal(callsOfRole(fx, 'implement').length, 1);
  assert.deepEqual(waiting.decisions, []);
});

test('a judging mark left by a restart becomes an ask opinion', async (t) => {
  const fx = setup(t);
  const run = await seededRun('next-restart', 'design-then-implement', {
    status: 'failed', current: 'implement', pauseSeq: 2,
    steps: {
      implement: emptyStep('implement', {
        status: 'failed', pause: { kind: 'failure', error: '단계 실패', visit: 2, judging: true },
        tasks: { T1: { status: 'failed', failures: 0, conflictRounds: 0, keptBranches: [], pause: {
          kind: 'failure', error: '작업 실패', visit: 1, judging: true,
        } } },
      }),
    },
  });
  fx.store.create(run);
  await fx.engine.stop();
  const restarted = fx.restart();
  await restarted.engine.recover();
  const step = restarted.get(run.id).steps.implement;
  for (const pause of [step.pause, step.tasks?.T1.pause]) {
    assert.ok(pause && !pause.judging);
    assert.deepEqual(pause.opinion, { decision: 'ask', reason: '허브 재시작으로 지휘자 판단이 끊김', by: '지휘자' });
  }
  assert.equal(step.attempts.length, 0);
});

test('two reviewers reporting the same issue send it to the fix once', async (t) => {
  for (const autoProceed of [true, false]) {
    const def = judgedDef('judge-duplicate', { reviewers: [[{ ai: 'codex' }], [{ ai: 'gemini' }]] }, autoProceed);
    const fx = setup(t, { defs: [def] });
    let reviews = 0;
    fx.agent.script = (req, role) => {
      if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix'], ['F2', 'keep', 'F1']);
      if (role === 'review' && ++reviews <= 2) return reviewWith('reject', '같은 문제');
    };
    const { id } = await fx.start({ defId: def.id });
    if (!autoProceed) {
      await fx.pauseOf(id, 'conductor_ask');
      const pause = fx.pause(id);
      assert.ok(pause.kind === 'conductor_ask');
      assert.deepEqual(pause.rulings.map((r) => [r.id, r.action, r.dupOf]), [['F1', 'fix', undefined], ['F2', 'keep', 'F1']]);
      await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'rule_findings', rulings: { F1: 'fix', F2: 'keep' } });
    }
    await fx.until(id, (r) => r.status === 'done');
    const fixes = callsOfRole(fx, 'fix');
    assert.equal(fixes.length, 1);
    assert.match(fixes[0].brief, /- F1 \[important\] 같은 문제 — codex-m high/);
    assert.doesNotMatch(fixes[0].brief, /- F2 /);
  }
});

test('rulings are bounded by maxRework, not by the same-spot limit', async (t) => {
  const def = judgedDef('judge-bounded', { maxRework: 5 });
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix']);
    if (role === 'review') return reviewWith('reject', '첫째');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'review_exhausted');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'review_exhausted');
  assert.deepEqual([pause.reworkCount, pause.maxRework, pause.taskId], [5, 5, 'T1']);
  assert.equal(callsOfRole(fx, 'fix').length, 5);
  const run = fx.get(id);
  assert.equal(judgeLog(run).length, 6);
  assert.ok(judgeLog(run).every((line) => line[5] === 'auto'));
});

test('a fix after rule_findings that commits nothing is reviewed again', async (t) => {
  const def = judgedDef('judge-empty-fix');
  const fx = setup(t, { defs: [def] });
  let rejected = false;
  fx.agent.script = (req, role) => {
    if (role === 'fix') fx.wt.nothingToCommit = true;
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix'], ['F2', 'ask']);
    if (role !== 'review' || rejected) return undefined;
    rejected = true;
    return reviewWith('reject', '첫째', '둘째');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'conductor_ask');
  await fx.engine.decide(id, { nodeId: 'implement', visit: fx.pause(id).visit, action: 'rule_findings', rulings: { F1: 'fix', F2: 'keep' } });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(callsOfRole(fx, 'review').length, 2);
  assert.equal(fx.agent.calls.filter((req) => isJudge(req, roleOf(req))).length, 1);
  const fix = run.steps.implement.attempts.find((a) => a.role === 'fix')!;
  assert.deepEqual([fix.outcome, fix.checkpoint.commits], ['completed', []]);
});

test('a person ruling on a final review names the whole fix commit as a review round', async (t) => {
  const def = finalReviewDef('judge-final-person');
  const fx = setup(t, { defs: [def] });
  let rejected = false;
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'ask']);
    if (role !== 'review' || rejected) return undefined;
    rejected = true;
    return reviewWith('reject', '첫째');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'conductor_ask');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'conductor_ask' && pause.taskId === undefined);
  await fx.engine.decide(id, { nodeId: 'review', visit: pause.visit, action: 'rule_findings', rulings: { F1: 'fix' } });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.wt.commits.map((c) => c.subject), ['flow: T1 전체 작업', 'fix: review round 1']);
  const decision = run.decisions.find((d) => d.action === 'rule_findings')!;
  assert.deepEqual([decision.reworkTo, decision.rulings], ['implement', { F1: 'fix' }]);
  assert.match(decision.comment!, /^- F1 \[important\] 첫째/);
  assert.deepEqual([run.steps.review.reworkCount, run.steps.review.reworkExtra], [1, 0]);
  assert.deepEqual(judgeLog(run).at(-1), ['review', undefined, '고침 1 · 둠 0', ['F1'], '사람', 'person']);
});

test('rule_findings refuses missing, null and extra rulings', async (t) => {
  const def = judgedDef('judge-refuse');
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'ask'], ['F2', 'keep']);
    if (role === 'review') return reviewWith('reject', '첫째', '둘째');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.pauseOf(id, 'conductor_ask');
  const before = JSON.stringify(fx.get(id));
  const { visit } = fx.pause(id);
  const tries: unknown[] = [undefined, null, { F1: 'fix' }, { F1: 'fix', F2: 'keep', F9: 'fix' }, { F1: 'fix', F2: undefined }, { F1: 'fix', F2: 'maybe' }];
  for (const rulings of tries) {
    await rejectsWith(fx.engine.decide(id, {
      nodeId: 'implement', visit, action: 'rule_findings', ...(rulings !== undefined && { rulings: rulings as Record<string, 'fix' | 'keep'> }),
    }), 'bad_request', /모든 지적에 고침·둠을 골라야 함/);
  }
  await rejectsWith(fx.engine.decide(id, { nodeId: 'implement', visit, action: 'proceed' }), 'bad_request');
  assert.equal(JSON.stringify(fx.get(id)), before);
});


const GEMINI_M = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } as const;
const DESIGN = { name: 'design', roles: [{ ...CODEX_M }], about: '디자인' };
const ASK_GONE = '이 표가 없거나 끝난 호출의 것임';
const ASKED_CONDUCTOR = '# 물음: 구현 AI의 질문';
const MARKED_PLAN = PLAN_TEXT.replace('완료 조건: 첫 작업이 끝남', '완료 조건: 첫 작업이 끝남\n표시: 화면');
const SCREEN_HELP: HelperRule = { when: [[{ kind: 'mark', word: '화면' }]], roles: [{ ...CODEX_M }], task: '화면 구성을 검토' };
const anySignal = () => new AbortController().signal;
// Like a real process, the cut call takes a moment to exit after the abort.
const slowExit = (req: AgentRequest) => new Promise<Partial<AgentResult>>((resolve) => {
  req.signal.addEventListener('abort', () => setTimeout(() => resolve({ status: 'interrupted', text: null, error: 'interrupted' }), 50), { once: true });
});

function helpedDef(id: string, helpers: HelperRule[]) {
  return linearDef(id, [
    { id: 'plan', kind: 'write', roles: [{ ...CODEX_M }], write: { plan: true } },
    { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'sequential', helpers } },
  ]);
}

function askDef(id: string, implement: Partial<ImplementSetup> = {}, conductor?: ConductorSetup, node: Partial<StepNode> = {}) {
  return {
    ...linearDef(id, [{ id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], ...node, implement: { mode: 'sequential', askable: [DESIGN], ...implement } }]),
    ...(conductor && { conductor }),
  };
}

function askSection(command: string, ticket: string, names: string[], limit: number): string {
  return [
    '# 다른 모델에게 묻기',
    '작업 중 다른 모델의 의견이 필요하면 질문을 UTF-8 파일로 써서 아래 명령으로 묻는다. 답은 명령 출력으로 온다. 몇 분 걸릴 수 있으니 명령 실행 시간 제한을 600000ms로 둔다.',
    `PowerShell: & ${command} flow ask --ticket ${ticket} --helper <이름> --brief <질문 파일>`,
    `bash·cmd: ${command} flow ask --ticket ${ticket} --helper <이름> --brief <질문 파일>`,
    '쓸 수 있는 이름:',
    ...names,
    `이 작업에서 최대 ${limit}번 물을 수 있다.`,
  ].join('\n');
}

// The first implementation call waits for release; its brief holds the ticket the test asks with.
async function heldImplementation(t: Parameters<typeof setup>[0], def: ReturnType<typeof askDef>, opts: SetupOptions = {}, script?: Script) {
  const fx = setup(t, { defs: [def], ...opts });
  const release = deferred<Partial<AgentResult>>();
  let first: AgentRequest | undefined;
  fx.agent.script = (req, role, index) => {
    if (role === 'implement' && !first) {
      first = req;
      return release.promise;
    }
    return script?.(req, role, index);
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.waitFor(() => first !== undefined);
  const ticket = ticketOf(first!)!;
  const attemptId = () => fx.get(id).steps.implement.attempts.find((a) => a.role === 'implement')!.id;
  const ask = (helper: string, brief = '버튼 색은?') => fx.engine.ask({ ticket, helper, brief }, anySignal());
  return { fx, id, ticket, release, attemptId, ask };
}

test('a matching helper rule asks its model before the implementation', async (t) => {
  const def = helpedDef('helped', [SCREEN_HELP]);
  const fx = setup(t, { defs: [def] });
  fx.agent.script = (_req, role) => {
    if (role === 'plan') return { text: MARKED_PLAN };
    if (role === 'helper') return { text: '버튼은 위에 둔다' };
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.roles(), ['plan', 'helper', 'implement', 'implement']);
  const [help] = callsOfRole(fx, 'helper');
  assert.deepEqual([help.ai, help.model, help.writes, help.cwd, help.outputSchema], ['codex', 'codex-m', false, run.worktree, undefined]);
  assert.ok(help.brief.startsWith(`${BRIEF_HEAD.helper}\n\n# 할 일\n화면 구성을 검토\n\n# 계획의 작업 목록\n- T1 첫 작업\n- T2 둘째 작업\n\n# 작업 T1: 첫 작업\n`), help.brief);
  const note = '## codex-m high — 화면 구성을 검토\n버튼은 위에 둔다';
  const [t1, t2] = callsOfRole(fx, 'implement');
  assert.ok(t1.brief.includes(`# 도움 모델의 답\n${note}`), t1.brief);
  assert.doesNotMatch(t2.brief, /# 도움 모델의 답/);
  assert.deepEqual(run.steps.implement.helperNotes, { T1: [note], T2: [] });
  const helper = run.steps.implement.attempts.find((a) => a.role === 'helper')!;
  assert.deepEqual([helper.side, helper.parent, helper.taskId, helper.lane, helper.outcome], [true, undefined, 'T1', undefined, 'completed']);
});

test('a failed helper does not stop the task', async (t) => {
  const def = helpedDef('helper-fails', [SCREEN_HELP, { ...SCREEN_HELP, roles: [{ ...GEMINI_M }], task: '접근성 검토' }]);
  const fx = setup(t, { defs: [def] });
  fx.limitValues.gemini = busy(90);
  fx.agent.script = (_req, role) => {
    if (role === 'plan') return { text: MARKED_PLAN };
    if (role === 'helper') return FAIL('도움 모델 오류');
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.roles(), ['plan', 'helper', 'implement', 'implement']);
  const notes = [
    '## codex-m high — 화면 구성을 검토\n(도움 호출 실패: 도움 모델 오류)',
    '## gemini-4-neon-low — 접근성 검토\n(도움 호출 실패: gemini-4-neon-low: Gemini 5시간 90% 사용 (그룹 한도))',
  ];
  assert.deepEqual(run.steps.implement.helperNotes, { T1: notes, T2: [] });
  assert.ok(callsOfRole(fx, 'implement')[0].brief.includes(`# 도움 모델의 답\n${notes.join('\n\n')}`));
  assert.deepEqual(run.steps.implement.tasksDone, ['T1', 'T2']);
});

test('an implementation brief carries a ticket and the helper names', async (t) => {
  const reviewed = linearDef('ask-brief', [
    { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'sequential', askable: [DESIGN], askLimit: 2, taskReview: { reviewers: [[{ ...CODEX_M }]] } } },
    { id: 'review', kind: 'review', roles: [{ ...CODEX_M }], review: { reworkTo: 'implement' } },
  ], [['review', 'implement']]);
  const fx = setup(t, { defs: [reviewed], askCommand: ['node', 'C:\\tools\\cli.js'] });
  let rejected = false;
  fx.agent.script = (req, role) => {
    if (role === 'review' && !req.brief.includes('최종 리뷰') && !rejected) {
      rejected = true;
      return REJECT;
    }
  };
  const { id } = await fx.start({ defId: reviewed.id });
  await fx.until(id, (r) => r.status === 'done');
  const command = '"node" "C:\\tools\\cli.js"';
  const writing = fx.agent.calls.filter((req) => req.writes);
  assert.deepEqual(writing.map(roleOf), ['implement', 'fix']);
  const tickets = writing.map((req) => ticketOf(req)!);
  assert.notEqual(tickets[0], tickets[1]);
  writing.forEach((req, i) => {
    assert.ok(req.brief.endsWith(`\n\n${askSection(command, tickets[i], ['- design: 디자인 (codex-m high)'], 2)}`), req.brief);
  });
  const reviews = callsOfRole(fx, 'review');
  assert.equal(reviews.length, 3);
  for (const req of reviews) assert.doesNotMatch(req.brief, /# 다른 모델에게 묻기/);

  const conducted = { ...linearDef('ask-brief-conductor', [{ id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'sequential' } }]), conductor: { roles: [{ ...CLAUDE_M }] } };
  const other = setup(t, { defs: [conducted] });
  const started = await other.start({ defId: conducted.id });
  await other.until(started.id, (r) => r.status === 'done');
  const [built] = callsOfRole(other, 'implement');
  assert.ok(built.brief.endsWith(`\n\n${askSection('"claude-alarm"', ticketOf(built)!, ['- conductor: 이 실행의 지휘자'], 3)}`), built.brief);
  for (const req of callsOfRole(other, 'conductor')) assert.doesNotMatch(req.brief, /# 다른 모델에게 묻기/);
});

test('ask runs the named helper as a child call of the asking attempt', async (t) => {
  const { fx, id, release, attemptId, ask } = await heldImplementation(t, askDef('ask-child'), {}, (_req, role) => (role === 'helper' ? { text: '파란색' } : undefined));
  assert.deepEqual(await ask('design', '버튼 색은?'), { ok: true, answer: '파란색' });
  const run = fx.get(id);
  const step = run.steps.implement;
  const helper = step.attempts.find((a) => a.role === 'helper')!;
  assert.deepEqual([helper.side, helper.parent, helper.taskId, helper.ai, helper.model, helper.outcome], [true, attemptId(), 'T1', 'codex', 'codex-m', 'completed']);
  assert.deepEqual(step.currentAttemptIds, [attemptId()]);
  assert.deepEqual(step.asks, { T1: 1 });
  const [call] = callsOfRole(fx, 'helper');
  assert.deepEqual([call.writes, call.cwd, call.brief], [false, run.worktree, `${BRIEF_HEAD.helper}\n\n# 질문\n버튼 색은?`]);
  release.resolve({});
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(done.steps.implement.attempts.find((a) => a.role === 'implement')!.outcome, 'completed');
});

test('ask refuses unknown tickets, unknown names, the conductor without one and calls over the limit', async (t) => {
  const { fx, id, release, ask } = await heldImplementation(t, askDef('ask-refusals', { askLimit: 1 }));
  assert.deepEqual(await fx.engine.ask({ ticket: 'f'.repeat(48), helper: 'design', brief: '질문' }, anySignal()), { ok: false, error: ASK_GONE });
  assert.deepEqual(await ask('nobody'), { ok: false, error: '허락 목록에 없는 이름: nobody (쓸 수 있는 이름: design)' });
  assert.deepEqual(await ask('conductor'), { ok: false, error: '이 흐름에는 지휘자가 없음' });
  assert.deepEqual(await ask('design', ' \n'), { ok: false, error: '질문이 비어 있음' });
  assert.equal((await ask('design')).ok, true);
  assert.deepEqual(await ask('design'), { ok: false, error: '이 작업에서 물을 수 있는 1번을 다 씀' });
  assert.equal(callsOfRole(fx, 'helper').length, 1);
  release.resolve({});
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.implement.asks, { T1: 1 });
  assert.deepEqual(run.steps.implement.tasksDone, ['T1']);
});

test('a ticket dies with its attempt', async (t) => {
  const def = askDef('ask-dies', {}, undefined, { onFail: { mode: 'retry', times: 1 } });
  const fx = setup(t, { defs: [def] });
  const release = deferred<Partial<AgentResult>>();
  const builds: AgentRequest[] = [];
  fx.agent.script = (req, role) => {
    if (role !== 'implement') return undefined;
    builds.push(req);
    return builds.length === 1 ? FAIL('첫 시도 실패') : release.promise;
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.waitFor(() => builds.length === 2);
  const [old, current] = builds.map((req) => ticketOf(req)!);
  assert.notEqual(old, current);
  const ask = (ticket: string) => fx.engine.ask({ ticket, helper: 'design', brief: '질문' }, anySignal());
  assert.deepEqual(await ask(old), { ok: false, error: ASK_GONE });
  assert.equal((await ask(current)).ok, true);
  release.resolve({});
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(await ask(current), { ok: false, error: ASK_GONE });
  assert.equal(callsOfRole(fx, 'helper').length, 1);
});

test('a cut ask does not keep a failed sequential parent from retrying', async (t) => {
  const def = askDef('ask-cut', {}, undefined, { onFail: { mode: 'retry', times: 1 } });
  const fx = setup(t, { defs: [def] });
  const helping = deferred();
  const builds: AgentRequest[] = [];
  fx.agent.script = async (req, role) => {
    if (role === 'helper') {
      helping.resolve();
      return slowExit(req);
    }
    if (role !== 'implement') return undefined;
    builds.push(req);
    if (builds.length > 1) return undefined;
    await helping.promise;
    return FAIL('구현 실패');
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.waitFor(() => builds.length === 1);
  const answer = await fx.engine.ask({ ticket: ticketOf(builds[0])!, helper: 'design', brief: '질문' }, anySignal());
  assert.deepEqual(answer, { ok: false, error: '묻던 호출이 끝나 끊김' });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(builds.length, 2);
  const [first, helper] = run.steps.implement.attempts;
  assert.deepEqual([first.role, first.outcome], ['implement', 'failed']);
  assert.deepEqual([helper.role, helper.parent, helper.termination], ['helper', first.id, 'confirmed']);
});

test('ask conductor answers from the conductor thread and is logged', async (t) => {
  const def = { ...linearDef('ask-conductor', [{ id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'sequential' } }]), conductor: { roles: [{ ...CLAUDE_M }] } };
  const { fx, id, release, attemptId, ask } = await heldImplementation(t, def, {}, (req, role) => {
    if (role !== 'conductor') return undefined;
    if (req.brief.includes(ASKED_CONDUCTOR)) return { text: '지휘자 답', threadRef: req.threadRef };
    return { threadRef: req.threadRef ?? { ai: 'claude', id: 'conductor-thread' } };
  });
  assert.deepEqual(await ask('conductor', '이 방향이 맞나?'), { ok: true, answer: '지휘자 답' });
  const run = fx.get(id);
  const asked = fx.agent.calls.find((req) => req.brief.includes(ASKED_CONDUCTOR))!;
  assert.deepEqual([asked.threadRef?.id, asked.cwd, asked.writes], ['conductor-thread', run.worktree, false]);
  assert.ok(asked.brief.includes(`${ASKED_CONDUCTOR}\n작업: T1\n이 방향이 맞나?`), asked.brief);
  const attempt = run.steps.implement.attempts.filter((a) => a.role === 'conductor').at(-1)!;
  assert.deepEqual([attempt.side, attempt.parent, attempt.taskId], [true, attemptId(), 'T1']);
  assert.deepEqual(run.conductor?.log.filter((e) => e.kind === 'ask').map(({ nodeId, taskId, decision, reason, by, applied }) => [nodeId, taskId, decision, reason, by, applied]),
    [['implement', 'T1', '답함', '이 방향이 맞나?', 'claude-m low', 'auto']]);
  assert.deepEqual(run.steps.implement.asks, { T1: 1 });
  release.resolve({});
  await fx.until(id, (r) => r.status === 'done');
});

test('two asks at the last allowed slot: one runs, one is refused', async (t) => {
  const answering = deferred<Partial<AgentResult>>();
  const { fx, id, release, ask } = await heldImplementation(t, askDef('ask-race', { askLimit: 1 }), {}, (_req, role) => (role === 'helper' ? answering.promise : undefined));
  const first = ask('design', '하나');
  const second = ask('design', '둘');
  assert.deepEqual(await second, { ok: false, error: '이 작업에서 물을 수 있는 1번을 다 씀' });
  await fx.waitFor(() => callsOfRole(fx, 'helper').length === 1);
  answering.resolve({ text: '답' });
  assert.deepEqual(await first, { ok: true, answer: '답' });
  assert.equal(callsOfRole(fx, 'helper').length, 1);
  assert.deepEqual(fx.get(id).steps.implement.asks, { T1: 1 });
  release.resolve({});
  await fx.until(id, (r) => r.status === 'done');
});

test('a queued conductor ask is dropped when its parent ends', async (t) => {
  const def = {
    ...linearDef('ask-queued', [
      { id: 'plan', kind: 'write', roles: [{ ...CODEX_M }], write: { plan: true } },
      { id: 'implement', kind: 'implement', roles: [{ ...CODEX_M }], implement: { mode: 'parallel' } },
    ]),
    conductor: { roles: [{ ...CLAUDE_M }] },
  };
  const fx = setup(t, { defs: [def] });
  const judging = deferred();
  const building = deferred<Partial<AgentResult>>();
  let notes = 0;
  let held: AgentRequest | undefined;
  fx.agent.script = async (req, role) => {
    if (role === 'plan') return { text: INDEPENDENT_TASK_PLAN };
    if (role === 'conductor' && ++notes === 2) await judging.promise;
    if (role === 'implement' && !held) {
      held = req;
      return building.promise;
    }
    return undefined;
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.waitFor(() => held !== undefined && notes === 2);
  const taskId = /^# 작업 (T[0-9]+):/m.exec(held!.brief)![1];
  const asking = fx.engine.ask({ ticket: ticketOf(held!)!, helper: 'conductor', brief: '이 방향이 맞나?' }, anySignal());
  await settle();
  building.resolve({});
  await fx.until(id, (r) => r.steps.implement.attempts.some((a) => a.role === 'implement' && a.taskId === taskId && a.endedAt !== undefined));
  await settle();
  judging.resolve();
  assert.deepEqual(await asking, { ok: false, error: ASK_GONE });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.equal(fx.agent.calls.filter((req) => req.brief.includes(ASKED_CONDUCTOR)).length, 0);
  assert.equal(run.steps.implement.asks?.[taskId], undefined);
  assert.deepEqual(run.conductor?.log.filter((e) => e.kind === 'ask'), []);
});

test('an ask past its deadline fails and the parent goes on', async (t) => {
  const { fx, id, release, attemptId, ask } = await heldImplementation(t, askDef('ask-deadline'), { helperTimeoutMs: 40 },
    (req, role) => (role === 'helper' ? FakeAgent.untilAborted(req) : undefined));
  assert.deepEqual(await ask('design'), { ok: false, error: '도움 호출 시간 초과' });
  const [call] = callsOfRole(fx, 'helper');
  assert.deepEqual([call.timeoutMs, call.signal.aborted], [40, true]);
  const during = fx.get(id).steps.implement;
  assert.deepEqual(during.currentAttemptIds, [attemptId()]);
  assert.deepEqual(during.asks, { T1: 1 });
  release.resolve({});
  const run = await fx.until(id, (r) => r.status === 'done');
  const helper = run.steps.implement.attempts.find((a) => a.role === 'helper')!;
  assert.deepEqual([helper.outcome, helper.termination], ['interrupted', 'confirmed']);
  assert.equal(run.steps.implement.attempts.find((a) => a.role === 'implement')!.outcome, 'completed');
});

test('all models limited refuses the ask and gives the count back', async (t) => {
  const { fx, id, release, ask } = await heldImplementation(t, askDef('ask-limited'), {}, (_req, role) => (role === 'helper' ? { text: '답' } : undefined));
  assert.equal((await ask('design')).ok, true);
  fx.limitValues.codex = busy(95);
  assert.deepEqual(await ask('design'), { ok: false, error: '모든 모델이 한도에 막힘: codex-m high: Codex 5시간 95% 사용' });
  assert.equal(callsOfRole(fx, 'helper').length, 1);
  assert.deepEqual(fx.get(id).steps.implement.asks, { T1: 1 });
  fx.limitValues.codex = null;
  release.resolve({});
  await fx.until(id, (r) => r.status === 'done');
});

test('a helper or conductor without an answer after a refused tool names the tool', async (t) => {
  const denied = [{ tool: 'run_command', detail: 'x' }];
  const { fx, id, release, ask } = await heldImplementation(t, askDef('ask-refused', {}, { roles: [{ ...CLAUDE_M }] }), {},
    (_req, role) => (role === 'helper' || role === 'conductor' ? { text: '', structured: null, denied } : undefined));
  assert.deepEqual(await ask('design'), { ok: false, error: '도움 호출 실패: 거부된 도구를 쓰려 함: run_command (AI 답이 비어 있음)' });
  assert.match((await ask('conductor') as { error: string }).error, /거부된 도구를 쓰려 함: run_command \(지휘자 응답 형식 오류\)/);
  release.resolve({});
  await fx.until(id, (r) => r.status === 'done');

  const def = helpedDef('helper-refused', [SCREEN_HELP]);
  const noted = setup(t, { defs: [def] });
  noted.agent.script = (_req, role) => (role === 'plan' ? { text: MARKED_PLAN } : role === 'helper' ? { text: '', denied } : undefined);
  const run = await noted.start({ defId: def.id });
  const done = await noted.until(run.id, (r) => r.status === 'done');
  assert.match(done.steps.implement.helperNotes!.T1[0], /\(도움 호출 실패: 거부된 도구를 쓰려 함: run_command \(AI 답이 비어 있음\)\)$/);
});

test('a helper failure keeps the count and a permission refusal gives it back', async (t) => {
  const { fx, id, release, ask } = await heldImplementation(t, askDef('ask-failures'), {}, (_req, role) => (role === 'helper' ? FAIL('도움 모델 오류') : undefined));
  assert.deepEqual(await ask('design'), { ok: false, error: '도움 호출 실패: 도움 모델 오류' });
  assert.deepEqual(fx.get(id).steps.implement.asks, { T1: 1 });
  fx.setPolicy({ combos: COMBOS.filter((c) => c.ai !== 'codex').map((c) => ({ ...c })) });
  const refused = await ask('design');
  assert.ok(!refused.ok && refused.error.startsWith('권한 문제로 부를 수 없음: '), JSON.stringify(refused));
  assert.ok(!refused.ok && refused.error.endsWith(`(codex): ${aiOffReason('codex')}`), JSON.stringify(refused));
  assert.equal(callsOfRole(fx, 'helper').length, 1);
  assert.deepEqual(fx.get(id).steps.implement.asks, { T1: 1 });
  fx.setPolicy({});
  release.resolve({});
  await fx.until(id, (r) => r.status === 'done');
});


test('a whole fix asks under its own key', async (t) => {
  const def = linearDef('ask-whole-fix', [
    { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'sequential', askable: [DESIGN] } },
    { id: 'review', kind: 'review', roles: [{ ...CODEX_M }], review: { reworkTo: 'implement' } },
  ], [['review', 'implement']]);
  const fx = setup(t, { defs: [def] });
  const answers: unknown[] = [];
  let rejected = false;
  fx.agent.script = async (req, role) => {
    if (role === 'review' && !rejected) {
      rejected = true;
      return REJECT;
    }
    if (role === 'fix') answers.push(await fx.engine.ask({ ticket: ticketOf(req)!, helper: 'design', brief: '고칠 방향은?' }, anySignal()));
    if (role === 'helper') return { text: '이렇게 고친다' };
  };
  const { id } = await fx.start({ defId: def.id });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(answers, [{ ok: true, answer: '이렇게 고친다' }]);
  assert.deepEqual(run.steps.implement.asks, { fix: 1 });
  const helper = run.steps.implement.attempts.find((a) => a.role === 'helper')!;
  const fix = run.steps.implement.attempts.find((a) => a.role === 'fix')!;
  assert.deepEqual([helper.parent, helper.taskId], [fix.id, undefined]);
});

test('a plan redone after a rejection asks the helpers again and resets the ask counts', async (t) => {
  const def = linearDef('redo-helped', [
    { id: 'plan', kind: 'write', roles: [{ ...CODEX_M }], write: { plan: true } },
    { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: {
      mode: 'sequential', askable: [DESIGN], helpers: [{ when: [[{ kind: 'files', op: 'gte', value: 1 }]], roles: [{ ...CODEX_M }], task: '살펴보기' }],
    } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['approve', 'plan']]);
  const fx = setup(t, { defs: [def] });
  let helps = 0;
  fx.agent.script = async (req, role) => {
    if (role === 'plan') return { text: TWO_FILE_PLAN };
    if (role === 'helper') return { text: `도움 ${++helps}` };
    if (role === 'implement') await fx.engine.ask({ ticket: ticketOf(req)!, helper: 'design', brief: '질문' }, anySignal());
  };
  const { id } = await fx.start({ defId: def.id });
  const first = await fx.pauseOf(id, 'approve');
  assert.deepEqual(first.steps.implement.asks, { T1: 1 });
  assert.deepEqual(first.steps.implement.helperNotes, { T1: ['## codex-m high — 살펴보기\n도움 1'] });
  const visit = fx.pause(id).visit;
  await fx.engine.decide(id, { nodeId: 'approve', visit, action: 'reject', comment: '다시' });
  const redone = await fx.until(id, (r) => (r.steps.approve.pause?.visit ?? 0) > visit);
  assert.equal(callsOfRole(fx, 'implement').length, 2);
  assert.deepEqual(redone.steps.implement.asks, { T1: 1 });
  assert.deepEqual(redone.steps.implement.helperNotes, { T1: ['## codex-m high — 살펴보기\n도움 3'] });
});


// A parallel run whose second brief note holds the conductor queue while the first task's implementation runs.
async function queuedBehindNote(t: Parameters<typeof setup>[0], opts: SetupOptions = {}) {
  const def = {
    ...linearDef('ask-queue-cut', [
      { id: 'plan', kind: 'write', roles: [{ ...CODEX_M }], write: { plan: true } },
      { id: 'implement', kind: 'implement', roles: [{ ...CODEX_M }], implement: { mode: 'parallel' } },
    ]),
    conductor: { roles: [{ ...CLAUDE_M }] },
  };
  const fx = setup(t, { defs: [def], ...opts });
  const judging = deferred();
  const building = deferred<Partial<AgentResult>>();
  let notes = 0;
  let held: AgentRequest | undefined;
  fx.agent.script = async (req, role) => {
    if (role === 'plan') return { text: INDEPENDENT_TASK_PLAN };
    if (role === 'conductor' && ++notes === 2) await judging.promise;
    if (role === 'implement' && !held) {
      held = req;
      return building.promise;
    }
    return undefined;
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.waitFor(() => held !== undefined && notes === 2);
  const taskId = /^# 작업 (T[0-9]+):/m.exec(held!.brief)![1];
  const parentId = fx.get(id).steps.implement.attempts.find((a) => a.role === 'implement' && a.taskId === taskId)!.id;
  const ask = (signal: AbortSignal) => fx.engine.ask({ ticket: ticketOf(held!)!, helper: 'conductor', brief: '이 방향이 맞나?' }, signal);
  const release = async () => {
    judging.resolve();
    building.resolve({});
    const run = await fx.until(id, (r) => r.status === 'done');
    assert.equal(fx.agent.calls.filter((req) => req.brief.includes(ASKED_CONDUCTOR)).length, 0);
    assert.deepEqual(run.steps.implement.attempts.filter((a) => a.parent === parentId), []);
    assert.deepEqual(run.conductor?.log.filter((e) => e.kind === 'ask'), []);
  };
  return { fx, id, taskId, ask, release };
}

const stillWaiting = (ms: number) => new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), ms));

test('a queued conductor ask gives up at its deadline and gives the count back', async (t) => {
  const { fx, id, taskId, ask, release } = await queuedBehindNote(t, { helperTimeoutMs: 40 });
  const answer = await Promise.race([ask(anySignal()), stillWaiting(2_000)]);
  assert.deepEqual(answer, { ok: false, error: '도움 호출 시간 초과' });
  assert.equal(fx.get(id).steps.implement.asks?.[taskId], undefined);
  await release();
  assert.equal(fx.get(id).steps.implement.asks?.[taskId], undefined);
});

test('a queued conductor ask whose request ends answers at once and gives the count back', async (t) => {
  const { fx, id, taskId, ask, release } = await queuedBehindNote(t);
  const request = new AbortController();
  const asking = ask(request.signal);
  await settle();
  assert.equal(fx.get(id).steps.implement.asks?.[taskId], 1);
  request.abort();
  const answer = await Promise.race([asking, stillWaiting(2_000)]);
  assert.deepEqual(answer, { ok: false, error: '묻기 요청이 끊김' });
  assert.equal(fx.get(id).steps.implement.asks?.[taskId], undefined);
  await release();
  assert.equal(fx.get(id).steps.implement.asks?.[taskId], undefined);
});

// The limit lookup an ask makes before launching its call is held by limitGate.
async function askDuringLookup(t: Parameters<typeof setup>[0], def: ReturnType<typeof askDef>, opts: SetupOptions = {}) {
  const held = await heldImplementation(t, def, opts);
  const lookup = deferred();
  held.fx.limitGate.current = lookup.promise;
  const asked = held.fx.limitCalls.length;
  const lookingUp = () => held.fx.limitCalls.length > asked;
  const finish = async () => {
    lookup.resolve();
    held.fx.limitGate.current = null;
    await settle();
    held.release.resolve({});
    return held.fx.until(held.id, (r) => r.status === 'done');
  };
  return { ...held, lookingUp, finish };
}

const sideAttempts = (run: FlowRun) => run.steps.implement.attempts.filter((a) => a.side);

test('an ask whose deadline passes during the limit lookup answers at the deadline and launches nothing', async (t) => {
  const { fx, id, ask, lookingUp, finish } = await askDuringLookup(t, askDef('ask-lookup-deadline'), { helperTimeoutMs: 40 });
  const asking = ask('design');
  await fx.waitFor(lookingUp);
  assert.deepEqual(await Promise.race([asking, stillWaiting(2_000)]), { ok: false, error: '도움 호출 시간 초과' });
  assert.equal(fx.get(id).steps.implement.asks, undefined);
  const run = await finish();
  assert.deepEqual(sideAttempts(run), []);
  assert.equal(callsOfRole(fx, 'helper').length, 0);
  assert.equal(run.steps.implement.asks, undefined);
});

test('an ask whose request ends during the limit lookup launches nothing and gives the count back', async (t) => {
  const { fx, id, ticket, lookingUp, finish } = await askDuringLookup(t, askDef('ask-lookup-request'));
  const request = new AbortController();
  const asking = fx.engine.ask({ ticket, helper: 'design', brief: '버튼 색은?' }, request.signal);
  await fx.waitFor(lookingUp);
  request.abort();
  assert.deepEqual(await Promise.race([asking, stillWaiting(2_000)]), { ok: false, error: '묻기 요청이 끊김' });
  assert.equal(fx.get(id).steps.implement.asks, undefined);
  const run = await finish();
  assert.deepEqual(sideAttempts(run), []);
  assert.equal(callsOfRole(fx, 'helper').length, 0);
  assert.equal(run.steps.implement.asks, undefined);
});

test('a conductor ask whose deadline passes during the limit lookup answers at the deadline and launches nothing', async (t) => {
  const def = askDef('ask-lookup-conductor', {}, { roles: [{ ...CODEX_M }] });
  const { fx, id, ask, lookingUp, finish } = await askDuringLookup(t, def, { helperTimeoutMs: 40 });
  const before = sideAttempts(fx.get(id)).length;
  const asking = ask('conductor');
  await fx.waitFor(lookingUp);
  assert.deepEqual(await Promise.race([asking, stillWaiting(2_000)]), { ok: false, error: '도움 호출 시간 초과' });
  assert.equal(fx.get(id).steps.implement.asks, undefined);
  const run = await finish();
  assert.equal(sideAttempts(run).length, before);
  assert.equal(fx.agent.calls.filter((req) => req.brief.includes('# 물음: 구현 AI의 질문')).length, 0);
  assert.equal(run.steps.implement.asks, undefined);
});

test('a step cannot be skipped when the next review would have nothing to read', async (t) => {
  const fx = setup(t, { defs: [
    linearDef('first-draft', [{ id: 'draft', kind: 'write', ai: 'claude' }, { id: 'check', kind: 'review', ai: 'codex' }]),
    linearDef('second-draft', [
      { id: 'design', kind: 'write', ai: 'claude' },
      { id: 'draft', kind: 'write', ai: 'claude' },
      { id: 'check', kind: 'review', ai: 'codex' },
    ]),
    linearDef('only-review-left', [
      { id: 'design', kind: 'write', ai: 'claude' },
      { id: 'check', kind: 'review', ai: 'codex' },
      { id: 'draft', kind: 'write', ai: 'claude' },
      { id: 'approve', kind: 'approve', approve: { reworkTo: 'design' } },
    ], [['approve', 'design']]),
  ] });
  let writes = 0;
  const failFrom = (first: number) => {
    writes = 0;
    fx.agent.script = (_req, role) => (role === 'write' && ++writes >= first ? FAIL('draft broke') : undefined);
  };

  failFrom(1);
  const first = (await fx.start({ defId: 'first-draft' })).id;
  await fx.pauseOf(first, 'failure');
  await rejectsWith(fx.engine.resolve(first, 'draft', 'skip'), 'bad_request', /건너뛰면 다음 검토 단계가 볼 산출물이 없어짐/);
  await fx.engine.cancel(first);

  failFrom(2);
  const second = (await fx.start({ defId: 'second-draft' })).id;
  await fx.pauseOf(second, 'failure');
  await fx.engine.resolve(second, 'draft', 'skip');
  const done = await fx.until(second, (r) => r.status === 'done');
  assert.equal(done.steps.draft.status, 'skipped');

  failFrom(2);
  const third = (await fx.start({ defId: 'only-review-left' })).id;
  await fx.pauseOf(third, 'failure');
  fx.store.update(third, (r) => { r.artifacts.find((a) => a.nodeId === 'design')!.active = false; });
  await rejectsWith(fx.engine.resolve(third, 'draft', 'skip'), 'bad_request', /다음 사람 확인 단계가 보여 줄 산출물이 없어짐/);
});

const GEMINI_ROLE = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } as const;
const NO_CODEX = { combos: COMBOS.filter((c) => c.ai !== 'codex').map((c) => ({ ...c })) };

async function limitWaitOf(fx: ReturnType<typeof setup>, id: string, nodeId: string, after = 0) {
  const run = await fx.until(id, (r) => r.steps[nodeId].pause?.kind === 'limit_wait' && r.steps[nodeId].pause.visit > after);
  const pause = run.steps[nodeId].pause!;
  assert.ok(pause.kind === 'limit_wait');
  return pause;
}
const oneNode = (id: string, node: Partial<StepNode> & Pick<StepNode, 'kind'>) =>
  linearDef(id, [{ id: 'work', roles: [{ ...CODEX_M }], ...node }, { id: 'report', kind: 'report' }]);

test('permissions look at the model that will be called', async (t) => {
  for (const [name, off, goesOn] of [['replaced', NO_CODEX, true], ['picked', { disabledAis: ['gemini'] }, false]] as const) {
    const fx = setup(t, { defs: [oneNode('draft-only', { kind: 'write' })] });
    Object.assign(fx.limitValues, { codex: BUSY_CODEX, gemini: BUSY_CODEX });
    const { id } = await fx.start({ defId: 'draft-only' });
    const first = await limitWaitOf(fx, id, 'work');
    await fx.engine.chooseLimit(id, 'work', { visit: first.visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });
    await limitWaitOf(fx, id, 'work', first.visit);
    fx.setPolicy(off);
    fx.limitValues.gemini = null;
    await fx.engine.resolve(id, 'work', 'recheck');
    if (goesOn) {
      const run = await fx.until(id, (r) => r.status === 'done');
      assert.deepEqual(run.steps.work.attempts.map((a) => a.ai), ['gemini'], name);
    } else {
      await fx.pauseOf(id, 'failure');
      const pause = fx.pause(id);
      assert.ok(pause.kind === 'failure' && pause.permission === true && /gemini/.test(pause.error), JSON.stringify(pause));
      assert.deepEqual(fx.agent.calls, []);
    }
  }
});

test('a talk goes on with the picked model after the replaced one left the policy', async (t) => {
  const fx = setup(t, { defs: [oneNode('talk-only', { kind: 'chat' })] });
  fx.limitValues.codex = BUSY_CODEX;
  const { id } = await fx.start({ defId: 'talk-only' });
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'work', '첫 메시지');
  const { visit } = await limitWaitOf(fx, id, 'work');
  await fx.engine.chooseLimit(id, 'work', { visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });
  await fx.pauseOf(id, 'chat');
  fx.setPolicy(NO_CODEX);
  await fx.engine.chatSend(id, 'work', '둘째 메시지');
  const run = await fx.until(id, (r) => r.chat.length === 4 && r.steps.work.pause !== undefined);
  assert.equal(run.steps.work.pause?.kind, 'chat');
  assert.deepEqual(fx.agent.calls.map((c) => c.ai), ['gemini', 'gemini']);
});

test('a model the policy or the capabilities refuse is not saved', async (t) => {
  const caps = { ...ALL_CAPS, gemini: { ...ALL_CAPS.gemini, fullWrite: false } };
  const reviewed = { mode: 'sequential' as const, taskReview: { reviewers: [[{ ...CODEX_M }], [{ ...CLAUDE_M }]] } };
  const unlisted = { ai: 'claude', model: 'claude-x', effort: 'low' } as const;
  const picks = (...roles: Array<{ ai: 'claude' | 'codex' | 'gemini'; model: string; effort: string }>) => roles.map((role, list) => ({ list, role }));
  for (const [node, chosen, message] of [
    [{ kind: 'write' }, picks(unlisted), /claude-x low를 확인할 수 없음/],
    [{ kind: 'implement' }, picks(GEMINI_ROLE), /gemini 구현 쓰기를 실측으로 확인하지 못함/],
    [{ kind: 'review', review: { more: [[{ ...CLAUDE_M }]] } }, picks(GEMINI_ROLE, unlisted), /claude-x low를 확인할 수 없음/],
  ] as const) {
    const def = linearDef('refused', [{ id: 'plan', kind: 'write', roles: [{ ...GEMINI_ROLE }] }, { id: 'work', roles: [{ ...CODEX_M }], ...structuredClone(node) as Pick<StepNode, 'kind' | 'review'> }]);
    const fx = setup(t, { defs: [def], caps });
    Object.assign(fx.limitValues, { codex: BUSY_CODEX, claude: BUSY_CODEX });
    const { id } = await fx.start({ defId: 'refused' });
    const { visit } = await limitWaitOf(fx, id, 'work');
    const before = fx.get(id);
    await rejectsWith(fx.engine.chooseLimit(id, 'work', { visit, action: 'use', picks: [...chosen] }), 'bad_request', message);
    assert.deepEqual(fx.get(id), before);
    assert.equal(fx.get(id).rev, before.rev);
  }

  // The reviewer's list also builds the task, so the picked model must be able to write.
  const both = setup(t, { defs: [oneNode('build-and-review', { kind: 'implement', implement: reviewed })], caps });
  both.agent.script = (_req, role) => {
    if (role === 'implement') both.limitValues.codex = BUSY_CODEX;
    return undefined;
  };
  const { id } = await both.start({ defId: 'build-and-review' });
  const pause = await limitWaitOf(both, id, 'work');
  assert.deepEqual(pause.blocked, [{ roles: [{ ...CODEX_M }], writes: false }]);
  await rejectsWith(both.engine.chooseLimit(id, 'work', { visit: pause.visit, action: 'use', picks: picks(GEMINI_ROLE) }), 'bad_request', /gemini 구현 쓰기/);
  await both.engine.chooseLimit(id, 'work', { visit: pause.visit, action: 'use', picks: picks(CLAUDE_M) });
  await both.until(id, (r) => r.status === 'done');
});

test('a fix by the model that built the task counts as a write of its list', async (t) => {
  const caps = { ...ALL_CAPS, gemini: { ...ALL_CAPS.gemini, fullWrite: false } };
  // Built by the second model, so the fix is called with the rest of the list: [codex].
  const def = oneNode('fallback-fix', {
    kind: 'implement', roles: [{ ...CLAUDE_M }, { ...CODEX_M }], implement: { mode: 'sequential', taskReview: { reviewers: [[{ ...CODEX_M }]] } },
  });
  const fx = setup(t, { defs: [def], caps });
  fx.limitValues.claude = BUSY_CODEX;
  fx.agent.script = (_req, role) => {
    if (role === 'implement') fx.limitValues.codex = BUSY_CODEX;
    return undefined;
  };
  const { id } = await fx.start({ defId: 'fallback-fix' });
  const { visit } = await limitWaitOf(fx, id, 'work');
  await rejectsWith(fx.engine.chooseLimit(id, 'work', { visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] }), 'bad_request', /gemini 구현 쓰기/);
});

test('a stale or impossible choice is refused', async (t) => {
  const fx = setup(t, { defs: [linearDef('stale', [
    { id: 'plan', kind: 'write', roles: [{ ...GEMINI_ROLE }] },
    { id: 'work', kind: 'review', roles: [{ ...CODEX_M }], review: { more: [[{ ...CLAUDE_M }]] } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  ], [['approve', 'plan']])] });
  Object.assign(fx.limitValues, { codex: BUSY_CODEX, claude: BUSY_CODEX });
  const { id } = await fx.start({ defId: 'stale' });
  const first = await limitWaitOf(fx, id, 'work');
  await fx.engine.resolve(id, 'work', 'recheck');
  const { visit } = await limitWaitOf(fx, id, 'work', first.visit);
  const before = fx.get(id);
  const pick = (list: number) => ({ list, role: GEMINI_ROLE });
  const stale = /정지가 바뀌었음\(오래된 화면이거나 이미 처리됨\)/;
  await rejectsWith(fx.engine.chooseLimit(id, 'work', { visit: first.visit, action: 'ignore' }), 'conflict', stale);
  for (const picks of [[], [pick(2)], [pick(-1)], [pick(0.5)], [pick(0), pick(0)]]) {
    await rejectsWith(fx.engine.chooseLimit(id, 'work', { visit, action: 'use', picks }), 'bad_request');
  }
  await rejectsWith(fx.engine.chooseLimit(id, 'work', { visit, taskId: 'T1', action: 'ignore' }), 'conflict', /이 작업에는 기다리는 결정이 없음/);
  await rejectsWith(fx.engine.chooseLimit(id, 'work', { visit, action: 'other' as 'ignore' }), 'bad_request', /알 수 없는 동작/);
  await rejectsWith(fx.engine.chooseLimit(id, 'missing', { visit, action: 'ignore' }), 'bad_request', /단계가 없음/);
  await rejectsWith(fx.engine.chooseLimit('missing', 'work', { visit, action: 'ignore' }), 'not_found');
  assert.deepEqual(fx.get(id), before);

  await fx.engine.chooseLimit(id, 'work', { visit, action: 'ignore' });
  await rejectsWith(fx.engine.chooseLimit(id, 'work', { visit, action: 'ignore' }), 'conflict', stale);
  await fx.pauseOf(id, 'approve');
  await rejectsWith(fx.engine.chooseLimit(id, 'approve', { visit: fx.pause(id).visit, action: 'ignore' }), 'bad_request', /한도 대기 정지가 아님/);
  assert.deepEqual(fx.agent.calls.map((c) => c.ai).toSorted(), ['claude', 'codex', 'gemini']);
  await fx.engine.cancel(id);
  await rejectsWith(fx.engine.chooseLimit(id, 'work', { visit, action: 'ignore' }), 'conflict', /이미 끝난 실행/);
});

test('a wait saved by 1.20.0 takes a choice when only one list can be meant', async (t) => {
  for (const reviewers of [1, 2]) {
    for (const action of ['use', 'recheck'] as const) {
      const root = seededRoot();
      const definition = linearDef('old-review', [
        { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }] },
        { id: 'check', kind: 'review', roles: [{ ...CODEX_M }], review: { target: 'artifact', ...(reviewers === 2 && { more: [[{ ...CLAUDE_M }]] }) } },
      ]);
      const file = path.join(root, 'docs', 'old-plan-v1.md');
      fs.writeFileSync(file, '# 계획');
      const worktree = path.join(root, 'wt');
      fs.mkdirSync(worktree);
      seedRun(path.join(root, 'runs'), await seededRun('old', 'design-then-implement', {
        definition, defId: 'old-review', status: 'awaiting', current: 'check', worktree, baseCommit: 'base0', pauseSeq: 1, repoKey: repoKeyOf(path.join(root, 'repo')),
        artifacts: [{ id: 'plan-v1', nodeId: 'plan', version: 1, file: fs.realpathSync.native(file), kind: 'doc', active: true, createdAt: 1 }],
        steps: {
          plan: emptyStep('plan', { status: 'done' }),
          check: emptyStep('check', { status: 'limit_wait', pause: { visit: 1, kind: 'limit_wait', ai: 'codex', reason: 'r', threshold: 't', resetsAt: null } }),
        },
      }));
      const fx = setup(t, { root });
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      await fx.engine.recover();
      await settle();
      assert.equal(fx.get('old').rev, 0, 'opening the run does not move it');
      const use = () => fx.engine.chooseLimit('old', 'check', { visit: 1, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });
      if (action === 'use' && reviewers === 2) {
        await rejectsWith(use(), 'bad_request', /막힌 담당을 알 수 없음\. 다시 확인을 누르세요/);
        assert.equal(fx.get('old').rev, 0);
        continue;
      }
      if (action === 'use') await use();
      else await fx.engine.resolve('old', 'check', 'recheck');
      const run = await fx.until('old', (r) => r.status === 'done');
      const expected = action === 'use' ? ['gemini'] : ['claude', 'codex'].slice(2 - reviewers);
      assert.deepEqual(run.steps.check.attempts.map((a) => a.ai!).toSorted(), expected);
    }
  }
});

test('a choice saved while a call is being prepared decides that call', async (t) => {
  const choose = (fx: ReturnType<typeof setup>) => fx.store.update(fx.store.list()[0].id, (r) => {
    r.steps.work.overrides = [{ roles: [{ ...CODEX_M }], use: { ...GEMINI_ROLE }, by: 'person', at: 1 }];
  });
  for (const codexBusy of [true, false]) {
    let chosen = false;
    const fx = setup(t, {
      defs: [oneNode('draft-only', { kind: 'write' })],
      limitsFor: (ai) => {
        if (ai === 'codex' && !chosen) {
          chosen = true;
          choose(fx);
        }
        return ai === 'codex' && codexBusy ? BUSY_CODEX : null;
      },
    });
    const { id } = await fx.start({ defId: 'draft-only' });
    await fx.until(id, (r) => r.status === 'done');
    assert.deepEqual(fx.agent.calls.map((c) => c.ai), ['gemini']);
  }

  const gate = deferred();
  const fx = setup(t, {
    defs: [oneNode('build-only', { kind: 'implement' })],
    limitsFor: (ai) => {
      if (ai === 'codex') fx.wt.headGate = gate.promise;
      return null;
    },
  });
  const { id } = await fx.start({ defId: 'build-only' });
  await fx.waitFor(() => fx.wt.headWaiting);
  choose(fx);
  gate.resolve();
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.work.attempts.map((a) => [a.ai, a.insteadOf?.model]), [['gemini', 'codex-m']]);
});

test('a pause percentage lowered while a writing call is being prepared holds the call back', async (t) => {
  const gate = deferred();
  const fx = setup(t, {
    defs: [oneNode('build-only', { kind: 'implement' })],
    limitsFor: () => {
      fx.wt.headGate = gate.promise;
      return busy(70);
    },
  });
  const { id } = await fx.start({ defId: 'build-only' });
  await fx.waitFor(() => fx.wt.headWaiting);
  fx.setPolicy({ pauseAt: { codex: 60 } });
  gate.resolve();
  const pause = await limitWaitOf(fx, id, 'work');
  assert.equal(pause.threshold, '5시간 사용 60% 이상이면 차단');
  assert.deepEqual(fx.agent.calls, []);
  assert.deepEqual(fx.get(id).steps.work.attempts, []);
  fx.setPolicy({ pauseAt: { codex: 80 } });
  await fx.engine.resolve(id, 'work', 'recheck');
  await fx.until(id, (r) => r.status === 'done');
  assert.equal(fx.agent.calls.length, 1);
});

test('a choice for the rest of a list counts in the permission check', async (t) => {
  const roles = [{ ...CODEX_M }, { ...GEMINI_ROLE }];
  const def = oneNode('fallback-fix', { kind: 'implement', roles, implement: { mode: 'sequential', taskReview: { reviewers: [[{ ...CLAUDE_M }]] } } });
  for (const [off, goesOn] of [['gemini', true], ['codex', false]] as const) {
    const used = { claude: 5, codex: 90, gemini: 5 };
    const fx = setup(t, { defs: [def], limitsFor: (ai) => busy(used[ai]) });
    let reviews = 0;
    fx.agent.script = (_req, role) => {
      if (role === 'implement') used.gemini = 90;
      return role === 'review' && ++reviews === 1 ? REJECT : undefined;
    };
    const { id } = await fx.start({ defId: def.id });
    const pause = await limitWaitOf(fx, id, 'work');
    assert.deepEqual(pause.blocked, [{ roles: [{ ...GEMINI_ROLE }], writes: true }]);
    fx.setPolicy({ disabledAis: [off] });
    await fx.engine.chooseLimit(id, 'work', { visit: pause.visit, action: 'use', picks: [{ list: 0, role: CLAUDE_M }] });
    const run = await fx.until(id, (r) => r.status === 'done' || r.steps.work.pause !== undefined);
    if (goesOn) {
      assert.equal(run.status, 'done', JSON.stringify(run.steps.work.pause));
      assert.deepEqual(callsOfRole(fx, 'fix').map((c) => c.ai), ['claude']);
    } else {
      const stop = run.steps.work.pause!;
      assert.ok(stop.kind === 'failure' && stop.permission === true && /roles\(codex\)/.test(stop.error), JSON.stringify(stop));
    }
  }
});

test('a helper with the same list as the replaced model is not handed over', async (t) => {
  for (const action of ['use', 'ignore'] as const) {
    const always: HelperRule = { ...SCREEN_HELP, when: [[{ kind: 'deps', op: 'gte', value: 0 }]] };
    const fx = setup(t, { defs: [oneNode('helped-codex', { kind: 'implement', implement: { mode: 'sequential', helpers: [always] } })] });
    fx.limitValues.codex = BUSY_CODEX;
    const { id } = await fx.start({ defId: 'helped-codex' });
    const { visit } = await limitWaitOf(fx, id, 'work');
    fx.store.update(id, (r) => { delete r.steps.work.helperNotes; });
    await fx.engine.chooseLimit(id, 'work', action === 'use' ? { visit, action, picks: [{ list: 0, role: GEMINI_ROLE }] } : { visit, action });
    const run = await fx.until(id, (r) => r.status === 'done');
    assert.deepEqual(fx.agent.roles(), ['implement']);
    assert.match(run.steps.work.helperNotes!.T1[0], /도움 호출 실패: codex-m high: Codex 5시간 90% 사용/);
  }

  const denied = setup(t, { defs: [oneNode('helped-denied', { kind: 'implement', implement: { mode: 'sequential', helpers: [SCREEN_HELP] } })] });
  denied.limitValues.codex = BUSY_CODEX;
  const { id } = await denied.start({ defId: 'helped-denied' });
  const { visit } = await limitWaitOf(denied, id, 'work');
  denied.setPolicy(NO_CODEX);
  await denied.engine.chooseLimit(id, 'work', { visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });
  const pause = denied.pause(id);
  assert.ok(pause.kind === 'failure' && pause.permission === true, JSON.stringify(pause));
  assert.deepEqual(pause.error.split('\n').map((line) => /implement\.helpers\[0\]\.roles\(codex\)/.test(line)), [true]);
});

test('a call past the limit that really ran out waits again and keeps the picked model', async (t) => {
  const def = linearDef('draft-only', [
    { id: 'draft', kind: 'write', roles: [{ ...CODEX_M }], onFail: { mode: 'retry', times: 2 } }, { id: 'report', kind: 'report' },
  ]);
  const used = { claude: 90, codex: 90 };
  const fx = setup(t, { defs: [def], limitsFor: (ai) => busy(ai === 'claude' ? used.claude : used.codex, 5_000_000) });
  fx.agent.script = () => { used.claude = 100; return FAIL('usage limit reached'); };
  const { id } = await fx.start({ defId: def.id });
  const first = await limitWaitOf(fx, id, 'draft');
  await fx.engine.chooseLimit(id, 'draft', { visit: first.visit, action: 'use', picks: [{ list: 0, role: CLAUDE_M }] });
  const second = await limitWaitOf(fx, id, 'draft', first.visit);
  await fx.engine.chooseLimit(id, 'draft', { visit: second.visit, action: 'ignore' });
  await limitWaitOf(fx, id, 'draft', second.visit);
  const step = fx.get(id).steps.draft;
  assert.equal(fx.agent.calls.length, 1);
  assert.equal(step.attempts[0].ignoredLimit, true);
  assert.deepEqual([step.attempts[0].outcome, step.attempts[0].error], ['failed', 'usage limit reached']);
  assert.deepEqual(step.overrides?.map((o) => [o.use?.model, o.ignoreLimit]), [['claude-m', undefined]]);
  assert.ok(step.pause?.kind === 'limit_wait' && /100% 사용/.test(step.pause.reason));
});

test('a list that ran out past its limit is named whole and goes back to its own order', async (t) => {
  const roles = [{ ...CODEX_M }, { ...CLAUDE_M }];
  const used = { claude: 90, codex: 90 };
  const fx = setup(t, { defs: [oneNode('two-models', { kind: 'write', roles })], limitsFor: (ai) => busy(ai === 'claude' ? used.claude : used.codex, 5_000_000) });
  fx.agent.script = (req) => {
    if (req.ai !== 'codex') return undefined;
    used.codex = 100;
    return FAIL('usage limit reached');
  };
  const { id } = await fx.start({ defId: 'two-models' });
  const first = await limitWaitOf(fx, id, 'work');
  await fx.engine.chooseLimit(id, 'work', { visit: first.visit, action: 'ignore' });
  const again = await limitWaitOf(fx, id, 'work', first.visit);
  assert.deepEqual(again, {
    visit: again.visit, since: first.since, kind: 'limit_wait', ai: 'codex',
    reason: 'codex-m high: Codex 5시간 100% 사용 / claude-m low: Claude 5시간 90% 사용', threshold: '5시간 사용 100% 이상이면 차단',
    resetsAt: 5_000_000, blocked: [{ roles, writes: false }], autoResume: true,
  });
  assert.deepEqual(fx.get(id).steps.work.overrides, []);
  used.claude = 10;
  await fx.engine.resolve(id, 'work', 'recheck');
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.calls.map((c) => c.ai), ['codex', 'claude']);
});

test('a list that ran out past its limit goes on as soon as any of its models may', async (t) => {
  const reset = 5_000_000;
  const ranOut = 'codex-m high: Codex 5시간 100% 사용';
  for (const [name, claude, reason] of [
    ['resets first', busy(90, reset), `${ranOut} / claude-m low: Claude 5시간 90% 사용`],
    ['free already', busy(5), ranOut],
  ] as const) {
    let ran = false;
    const roles = [{ ...CODEX_M }, { ...CLAUDE_M }];
    const fx = setup(t, {
      defs: [oneNode('two-models', { kind: 'write', roles })],
      limitsFor: (ai) => (ai === 'codex' ? busy(ran ? 100 : 90) : ran ? claude : busy(90)),
    });
    fx.agent.script = (req) => {
      if (req.ai !== 'codex') return undefined;
      ran = true;
      return FAIL('usage limit reached');
    };
    const { id } = await fx.start({ defId: 'two-models' });
    const first = await limitWaitOf(fx, id, 'work');
    assert.equal(first.resetsAt, null);
    await fx.engine.chooseLimit(id, 'work', { visit: first.visit, action: 'ignore' });
    const again = await limitWaitOf(fx, id, 'work', first.visit);
    await settle();
    assert.deepEqual(again, {
      visit: again.visit, since: first.since, kind: 'limit_wait', ai: 'codex', reason, threshold: '5시간 사용 100% 이상이면 차단',
      resetsAt: again.resetsAt, blocked: [{ roles, writes: false }], autoResume: true,
    }, name);
    if (claude.fiveHour.usedPercent === 90) assert.equal(again.resetsAt, reset);
    else assert.ok(again.resetsAt! > 1_000 && again.resetsAt! <= fx.get(id).steps.work.attempts[0].endedAt! + 10, String(again.resetsAt));
    assert.deepEqual(fx.agent.calls.map((c) => c.ai), ['codex'], name);
    assert.ok(fx.timerMs()! <= 60_000, name);
    fx.passTime(again.resetsAt! + 60_000);
    await fx.until(id, (r) => r.status === 'done');
    assert.deepEqual(fx.agent.calls.map((c) => c.ai), ['codex', 'claude'], name);
  }
});

test('a picked model that ran out waits for its own reset', async (t) => {
  const reset = 5_000_000;
  let ran = false;
  const fx = setup(t, {
    defs: [oneNode('two-models', { kind: 'write', roles: [{ ...CODEX_M }, { ...CLAUDE_M }] })],
    limitsFor: (ai) => (ai === 'gemini' ? busy(ran ? 100 : 90, reset) : ran ? null : busy(90)),
  });
  fx.agent.script = () => { ran = true; return FAIL('usage limit reached'); };
  const { id } = await fx.start({ defId: 'two-models' });
  const first = await limitWaitOf(fx, id, 'work');
  await fx.engine.chooseLimit(id, 'work', { visit: first.visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });
  const second = await limitWaitOf(fx, id, 'work', first.visit);
  await fx.engine.chooseLimit(id, 'work', { visit: second.visit, action: 'ignore' });
  const { reason, resetsAt } = await limitWaitOf(fx, id, 'work', second.visit);
  assert.deepEqual([reason, resetsAt], ['gemini-4-neon-low: Gemini 5시간 100% 사용 (그룹 한도)', reset]);
});

test('a choice made again while the call past the limit ran is kept', async (t) => {
  const used = { codex: 90 };
  const fx = setup(t, { defs: [oneNode('draft-only', { kind: 'write' })], limitsFor: () => busy(used.codex) });
  const { id } = await fx.start({ defId: 'draft-only' });
  const { visit } = await limitWaitOf(fx, id, 'work');
  fx.agent.script = () => {
    fx.store.update(id, (r) => { r.steps.work.overrides![0].at = 999_999; });
    used.codex = 100;
    return FAIL('usage limit reached');
  };
  await fx.engine.chooseLimit(id, 'work', { visit, action: 'ignore' });
  await limitWaitOf(fx, id, 'work', visit);
  assert.deepEqual(fx.get(id).steps.work.overrides?.map((o) => [o.ignoreLimit, o.at]), [[true, 999_999]]);
});

test('a failure past the limit goes to a person at once', async (t) => {
  for (const [name, onFail, conductor] of [
    ['retry', { mode: 'retry', times: 2 }, undefined],
    ['skip', { mode: 'skip' }, undefined],
    ['conductor', { mode: 'ask' }, { roles: [{ ...CLAUDE_M }] }],
  ] as const) {
    const fx = setup(t, { defs: [{ ...oneNode('draft-only', { kind: 'write', onFail }), ...(conductor && { conductor }) }] });
    fx.limitValues.codex = BUSY_CODEX;
    fx.agent.script = (_req, role) => (role === 'write' ? FAIL('boom') : undefined);
    const { id } = await fx.start({ defId: 'draft-only' });
    const { visit } = await limitWaitOf(fx, id, 'work');
    await fx.engine.chooseLimit(id, 'work', { visit, action: 'ignore' });
    const stopped = async (after: number) => {
      const run = await fx.until(id, (r) => r.steps.work.pause?.kind === 'failure' && r.steps.work.pause.visit > after);
      await settle();
      const pause = run.steps.work.pause!;
      assert.deepEqual(fx.pause(id), { visit: pause.visit, since: pause.since, kind: 'failure', person: true, error: '한도를 무시하고 부른 호출이 실패함: boom' }, name);
      return pause.visit;
    };
    const first = await stopped(visit);
    assert.deepEqual(fx.agent.roles(), ['write'], name);
    assert.deepEqual(fx.get(id).steps.work.overrides, [], name);

    await fx.engine.resolve(id, 'work', 'retry');
    const again = await limitWaitOf(fx, id, 'work', first);
    assert.deepEqual(fx.agent.roles(), ['write'], name);
    await fx.engine.chooseLimit(id, 'work', { visit: again.visit, action: 'ignore' });
    await stopped(again.visit);
    assert.deepEqual(fx.agent.roles(), ['write', 'write'], name);
    assert.deepEqual(fx.get(id).steps.work.attempts.map((a) => a.ignoredLimit), [true, true], name);
    await fx.engine.resolve(id, 'work', 'skip');
    const run = await fx.until(id, (r) => r.status === 'done');
    assert.equal(run.steps.work.status, 'skipped', name);
  }
});

test('a retry after a failure past the limit takes the model that is free', async (t) => {
  const used = { claude: 90, codex: 90, gemini: 90 };
  const roles = [{ ...CODEX_M }, { ...CLAUDE_M }];
  const fx = setup(t, { defs: [oneNode('two-models', { kind: 'write', roles })], limitsFor: (ai) => busy(used[ai]) });
  fx.agent.script = (req) => (req.ai === 'claude' ? undefined : FAIL('boom'));
  const { id } = await fx.start({ defId: 'two-models' });
  const first = await limitWaitOf(fx, id, 'work');
  await fx.engine.chooseLimit(id, 'work', { visit: first.visit, action: 'use', picks: [{ list: 0, role: GEMINI_ROLE }] });
  const second = await limitWaitOf(fx, id, 'work', first.visit);
  await fx.engine.chooseLimit(id, 'work', { visit: second.visit, action: 'ignore' });
  await fx.pauseOf(id, 'failure');
  assert.deepEqual(fx.get(id).steps.work.overrides?.map((o) => [o.use?.model, o.ignoreLimit]), [['gemini-4-neon-low', undefined]]);

  await fx.engine.resolve(id, 'work', 'retry');
  const third = await limitWaitOf(fx, id, 'work', second.visit);
  assert.match(third.reason, /^gemini-4-neon-low: /);
  await fx.engine.chooseLimit(id, 'work', { visit: third.visit, action: 'use', picks: [{ list: 0, role: CODEX_M }] });
  const fourth = await limitWaitOf(fx, id, 'work', third.visit);
  fx.store.update(id, (r) => { r.steps.work.overrides = []; });
  await fx.engine.chooseLimit(id, 'work', { visit: fourth.visit, action: 'ignore' });
  await fx.until(id, (r) => r.steps.work.pause?.kind === 'failure');
  used.claude = 5;
  await fx.engine.resolve(id, 'work', 'retry');
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.calls.map((c) => c.ai), ['gemini', 'codex', 'claude']);
});

test('a task that fails past the limit is not called again on its own', async (t) => {
  const def = {
    ...oneNode('parallel-build', { kind: 'implement', onFail: { mode: 'retry', times: 2 }, implement: { mode: 'parallel' } }),
    conductor: { roles: [{ ...CLAUDE_M }] },
  };
  const fx = setup(t, {
    defs: [def],
    limitsFor: (ai) => {
      if (ai !== 'codex') return null;
      fx.store.update(fx.store.list()[0].id, (r) => { r.steps.work.overrides ??= [{ roles: [{ ...CODEX_M }], ignoreLimit: true, by: 'person', at: 1 }]; });
      return BUSY_CODEX;
    },
  });
  fx.agent.script = (_req, role) => (role === 'implement' ? FAIL('boom') : undefined);
  const { id } = await fx.start({ defId: 'parallel-build' });
  await fx.until(id, (r) => r.steps.work.tasks?.T1?.pause !== undefined);
  await settle();
  const task = fx.get(id).steps.work.tasks!.T1;
  assert.deepEqual(task.pause, { visit: task.pause!.visit, since: task.pause!.since, kind: 'failure', person: true, error: '한도를 무시하고 부른 호출이 실패함: boom' });
  assert.deepEqual([task.status, task.failures], ['failed', 0]);
  assert.equal(fx.agent.roles().filter((role) => role === 'implement').length, 1);
  assert.deepEqual(fx.get(id).conductor?.log.filter((entry) => entry.kind === 'failure') ?? [], []);
});

test('a timeout past the limit is handled as before', async (t) => {
  const used = { codex: 90 };
  const fx = setup(t, { defs: [oneNode('draft-only', { kind: 'write', onFail: { mode: 'retry', times: 1 } })], limitsFor: () => busy(used.codex) });
  fx.agent.script = (_req, _role, index) => {
    used.codex = 100;
    return index === 0 ? { status: 'timedOut', text: null } : undefined;
  };
  const { id } = await fx.start({ defId: 'draft-only' });
  const { visit } = await limitWaitOf(fx, id, 'work');
  await fx.engine.chooseLimit(id, 'work', { visit, action: 'ignore' });
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.work.attempts.map((a) => [a.outcome, a.ignoredLimit]), [['timedOut', true], ['completed', true]]);
});

test('a failure past the limit whose end is not confirmed is handled as before', async (t) => {
  const used = { codex: 90 };
  const fx = setup(t, { defs: [oneNode('draft-only', { kind: 'write', onFail: { mode: 'retry', times: 2 } })], limitsFor: () => busy(used.codex) });
  fx.agent.script = () => {
    used.codex = 100;
    return FAIL('boom', { terminationConfirmed: false });
  };
  const { id } = await fx.start({ defId: 'draft-only' });
  const { visit } = await limitWaitOf(fx, id, 'work');
  await fx.engine.chooseLimit(id, 'work', { visit, action: 'ignore' });
  await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  assert.deepEqual(pause, { visit: pause.visit, since: pause.since, kind: 'failure', error: 'AI 호출 실패: boom' });
  assert.equal(fx.agent.calls.length, 1);
  assert.equal(fx.get(id).steps.work.overrides?.[0].ignoreLimit, true);
});

test('after ignoring, a call the limit would not have stopped is an ordinary one', async (t) => {
  for (const limits of [busy(10), null]) {
    const fx = setup(t, { defs: [oneNode('draft-only', { kind: 'write', onFail: { mode: 'retry', times: 1 } })] });
    fx.limitValues.codex = BUSY_CODEX;
    fx.agent.script = (_req, _role, index) => (index === 0 ? FAIL('boom') : undefined);
    const { id } = await fx.start({ defId: 'draft-only' });
    const { visit } = await limitWaitOf(fx, id, 'work');
    fx.limitValues.codex = limits;
    await fx.engine.chooseLimit(id, 'work', { visit, action: 'ignore' });
    const run = await fx.until(id, (r) => r.status === 'done');
    assert.deepEqual(run.steps.work.attempts.map((a) => [a.outcome, a.ignoredLimit]), [['failed', undefined], ['completed', undefined]]);
    assert.equal(run.steps.work.overrides?.[0].ignoreLimit, true);
  }
});

test('a build that ran out past the limit is built and committed once the limit comes down', async (t) => {
  const used = { codex: 90 };
  const fx = setup(t, { defs: [oneNode('build-only', { kind: 'implement' })], limitsFor: () => busy(used.codex) });
  fx.agent.script = () => {
    if (used.codex < 90) return undefined;
    used.codex = 100;
    return FAIL('usage limit reached');
  };
  const { id } = await fx.start({ defId: 'build-only' });
  const first = await limitWaitOf(fx, id, 'work');
  await fx.engine.chooseLimit(id, 'work', { visit: first.visit, action: 'ignore' });
  const again = await limitWaitOf(fx, id, 'work', first.visit);
  assert.deepEqual(again.blocked, [{ roles: [{ ...CODEX_M }], writes: true }]);
  assert.deepEqual(fx.wt.commits, []);
  used.codex = 10;
  await fx.engine.resolve(id, 'work', 'recheck');
  const run = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(run.steps.work.attempts.map((a) => [a.outcome, a.ignoredLimit, a.checkpoint.commits]), [['failed', true, []], ['completed', undefined, ['c1']]]);
  assert.deepEqual(fx.wt.commits.map((c) => c.hash), ['c1']);
});

const LOST = { kind: 'process', pid: 7, parentPid: 1, creationTime: 'c' } as const;

test('a build over its limit fails while the end of its helper is not confirmed', async (t) => {
  const used = { claude: 90 };
  const fx = setup(t, { defs: [askDef('asked')], confirmEnded: async () => 'unknown', limitsFor: (ai) => (ai === 'claude' ? busy(used.claude) : null) });
  fx.agent.script = async (req, role) => {
    if (role === 'helper') {
      req.onHandle(LOST);
      return { terminationConfirmed: false };
    }
    if (role !== 'implement' || used.claude < 90) return undefined;
    await fx.engine.ask({ ticket: ticketOf(req)!, helper: 'design', brief: '질문' }, anySignal());
    used.claude = 100;
    return FAIL('usage limit reached');
  };
  const { id } = await fx.start({ defId: 'asked' });
  const { visit } = await limitWaitOf(fx, id, 'implement');
  await fx.engine.chooseLimit(id, 'implement', { visit, action: 'ignore' });
  const run = await fx.until(id, (r) => r.steps.implement.pause !== undefined && r.steps.implement.pause.visit > visit);
  const pause = run.steps.implement.pause!;
  assert.ok(pause.kind === 'failure', JSON.stringify(pause));
  assert.match(pause.error, /^claude-m low: Claude 5시간 100% 사용\n이전 AI 호출의 종료를 확인하지 못함\(implement 호출 2\)/);
  assert.equal(run.steps.implement.status, 'failed');
  await fx.engine.resolve(id, 'implement', 'recheck');
  await rejectsWith(fx.engine.resolve(id, 'implement', 'retry'), 'conflict', /종료를 확인하지 못함/);
  assert.deepEqual(fx.agent.roles(), ['implement', 'helper']);

  fx.termination.confirmEnded = async () => 'ended';
  await fx.engine.resolve(id, 'implement', 'recheck');
  await fx.engine.resolve(id, 'implement', 'retry');
  await limitWaitOf(fx, id, 'implement', pause.visit);
  assert.deepEqual(fx.agent.roles(), ['implement', 'helper']);
  used.claude = 10;
  await fx.engine.resolve(id, 'implement', 'recheck');
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(fx.agent.roles(), ['implement', 'helper', 'implement']);
});

test('a task review over a limit fails while the end of another reviewer is not confirmed', async (t) => {
  for (const [past, percent] of [[true, 100], [false, 90]] as const) {
    const def = oneNode('reviewed-build', { kind: 'implement', implement: { mode: 'sequential', taskReview: { reviewers: [[{ ...CLAUDE_M }], [{ ...GEMINI_ROLE }]] } } });
    const fx = setup(t, { defs: [def], confirmEnded: async () => 'unknown' });
    fx.limitValues.gemini = BUSY_CODEX;
    let lost = false;
    fx.agent.script = (req, role) => {
      if (role === 'implement' && past) {
        fx.store.update(fx.store.list()[0].id, (r) => { r.steps.work.overrides = [{ roles: [{ ...GEMINI_ROLE }], ignoreLimit: true, by: 'person', at: 1 }]; });
      }
      if (role !== 'review' || (lost && req.ai === 'claude')) return undefined;
      if (req.ai === 'claude') {
        lost = true;
        req.onHandle(LOST);
        return FAIL('끊김', { terminationConfirmed: false });
      }
      if (fx.limitValues.gemini === null) return undefined;
      fx.limitValues.gemini = busy(100);
      return FAIL('usage limit reached');
    };
    const { id } = await fx.start({ defId: 'reviewed-build' });
    const run = await fx.until(id, (r) => r.steps.work.pause !== undefined);
    const pause = run.steps.work.pause!;
    assert.ok(pause.kind === 'failure', JSON.stringify(pause));
    assert.ok(pause.error.startsWith(`gemini-4-neon-low: Gemini 5시간 ${percent}% 사용 (그룹 한도)\n이전 AI 호출의 종료를 확인하지 못함(work 호출 2)`), pause.error);
    await rejectsWith(fx.engine.resolve(id, 'work', 'retry'), 'conflict', /종료를 확인하지 못함/);
    const reviewers = () => callsOfRole(fx, 'review').map((c) => c.ai);
    assert.deepEqual(reviewers(), past ? ['claude', 'gemini'] : ['claude']);

    fx.termination.confirmEnded = async () => 'ended';
    fx.limitValues.gemini = null;
    await fx.engine.resolve(id, 'work', 'recheck');
    await fx.engine.resolve(id, 'work', 'retry');
    await fx.until(id, (r) => r.status === 'done');
    assert.deepEqual(reviewers(), [...(past ? ['claude', 'gemini'] : ['claude']), 'claude', 'gemini']);
  }
});

const RESET = 5_000_000;
const DRAFT = linearDef('auto-draft', [{ id: 'draft', kind: 'write', roles: [{ ...CODEX_M }] }, { id: 'report', kind: 'report' }]);
const autoResumes = (run: FlowRun) => run.decisions.filter((d) => d.action === 'auto_resume').map((d) => [d.nodeId, d.visit, d.by]);

test('a waiting step goes on by itself a minute after the reset', async (t) => {
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
  const { id } = await fx.start({ defId: DRAFT.id });
  await fx.pauseOf(id, 'limit_wait');
  assert.ok(fx.timerMs()! <= 60_000);
  fx.passTime(RESET + 50_000);
  await settle();
  assert.equal(fx.get(id).steps.draft.status, 'limit_wait');
  fx.passTime(RESET + 60_000);
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(done.decisions.map((d) => [d.action, d.by]), [['auto_resume', 'auto']]);
  assert.equal(done.steps.draft.limitAuto, undefined);
});

test('three checks in a row without an answer turn it off', async (t) => {
  let reset = RESET;
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, reset) });
  const { id } = await fx.start({ defId: DRAFT.id });
  let { visit } = (await fx.pauseOf(id, 'limit_wait')).steps.draft.pause!;
  let at = RESET + 60_000;
  for (let n = 1; n <= 3; n++) {
    reset = at + 10_000;
    fx.passTime(at);
    const run = await fx.until(id, (r) => (r.steps.draft.pause?.visit ?? 0) > visit);
    const pause = run.steps.draft.pause!;
    assert.ok(pause.kind === 'limit_wait');
    assert.equal(pause.autoResume, n < 3);
    visit = pause.visit;
    at += 300_100;
  }
  assert.equal(fx.timerMs(), null);
  assert.deepEqual(fx.agent.calls, []);
});

test('checks are at least five minutes apart', async (t) => {
  let reset = RESET;
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, reset) });
  const { id } = await fx.start({ defId: DRAFT.id });
  const first = await limitWaitOf(fx, id, 'draft');
  const at = RESET + 60_000;
  reset = at + 10_000;
  fx.passTime(at);
  const second = await limitWaitOf(fx, id, 'draft', first.visit);
  const { lastAt } = fx.get(id).steps.draft.limitAuto!;
  assert.ok(lastAt! >= at && lastAt! < at + 1_000);
  fx.passTime(lastAt! + 299_000);
  await settle();
  assert.deepEqual(fx.pause(id), second);
  assert.ok(fx.timerMs()! <= 1_000);
  fx.passTime(lastAt! + 300_000);
  await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(autoResumes(fx.get(id)), [['draft', first.visit, 'auto'], ['draft', second.visit, 'auto']]);
});

test('a check that a person asks for is not counted', async (t) => {
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
  const { id } = await fx.start({ defId: DRAFT.id });
  let { visit } = await limitWaitOf(fx, id, 'draft');
  for (let n = 0; n < 4; n++) {
    await fx.engine.resolve(id, 'draft', 'recheck');
    const next = await limitWaitOf(fx, id, 'draft', visit);
    assert.equal(next.autoResume, true);
    visit = next.visit;
  }
  const run = fx.get(id);
  assert.equal(run.steps.draft.limitAuto, undefined);
  assert.deepEqual(autoResumes(run), []);
});

test('an answer of the conductor does not start the count over', async (t) => {
  const fx = setup(t, {
    defs: [{ ...oneNode('noted', { kind: 'implement' }), conductor: { roles: [{ ...CLAUDE_M }] } }],
    limitsFor: (ai) => {
      if (ai !== 'claude') return busy(90, RESET);
      fx.store.update(fx.store.list()[0].id, (r) => { r.steps.work.limitAuto = { checks: 2, lastAt: 1 }; });
      return null;
    },
  });
  const { id } = await fx.start({ defId: 'noted' });
  await limitWaitOf(fx, id, 'work');
  assert.deepEqual(fx.agent.roles(), ['conductor']);
  assert.deepEqual(fx.get(id).steps.work.limitAuto, { checks: 2, lastAt: 1 });
});

test('a call that failed does not start the count over', async (t) => {
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
  fx.agent.script = () => FAIL('boom');
  const { id } = await fx.start({ defId: DRAFT.id });
  await limitWaitOf(fx, id, 'draft');
  fx.passTime(RESET + 60_000);
  const run = await fx.pauseOf(id, 'failure');
  assert.equal(run.steps.draft.limitAuto?.checks, 1);
  assert.equal(fx.timerMs(), null);
});

test('a hub that was off at the reset goes on when it starts', async (t) => {
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
  const { id } = await fx.start({ defId: DRAFT.id });
  const { visit } = await limitWaitOf(fx, id, 'draft');
  await fx.engine.stop();
  assert.equal(fx.timerMs(), null);

  // Both runs have a call to check at the start: the first is answered at once and saved, the second holds the recovery open.
  const openCall = (pid: number) => ({
    no: 1, id: `lost${pid}`, side: true as const, startedAt: 1, handles: [{ ...LOST, pid }], termination: 'unconfirmed' as const, checkpoint: { commits: [], artifactIds: [] },
  });
  const waiting = fx.store.update(id, (r) => { r.steps.draft.attempts.push(openCall(7)); });
  const closed = structuredClone(waiting);
  closed.steps.draft.attempts = [openCall(8)];
  delete closed.steps.draft.pause;
  seedRun(fx.runsDir, { ...closed, id: 'zz', status: 'cancelled', finishedAt: 1 });

  const late = RESET + 3_600_000;
  const gate = deferred<'ended'>();
  const fx2 = fx.restart({ clock: { value: late }, confirmEnded: async (h) => (h.kind === 'process' && h.pid === 8 ? gate.promise : 'ended') });
  assert.equal(fx2.timerMs(), null);
  const recovering = fx2.engine.recover();
  await fx2.waitFor(() => fx2.confirmCalls.length === 2);
  assert.equal(fx2.get(id).steps.draft.attempts[0].termination, 'confirmed');
  assert.equal(fx2.timerMs(), null);
  gate.resolve('ended');
  await recovering;
  assert.equal(fx2.timerMs(), 0);
  assert.equal(fx2.get(id).steps.draft.status, 'limit_wait');
  fx2.passTime(late);
  const done = await fx2.until(id, (r) => r.status === 'done');
  assert.deepEqual(autoResumes(done), [['draft', visit, 'auto']]);
  assert.equal(fx2.agent.calls.length, 1);
});

test('a wait saved by 1.20.0 stays until it is turned on', async (t) => {
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
  const { id } = await fx.start({ defId: DRAFT.id });
  const { visit } = await limitWaitOf(fx, id, 'draft');
  await fx.engine.stop();
  const saved = fx.store.update(id, (r) => {
    const pause = r.steps.draft.pause!;
    assert.ok(pause.kind === 'limit_wait');
    delete pause.autoResume;
    delete pause.blocked;
  });
  const late = RESET + 3_600_000;
  const fx2 = fx.restart({ clock: { value: late } });
  await fx2.engine.recover();
  assert.equal(fx2.timerMs(), null);
  fx2.passTime(late + 3_600_000);
  await settle();
  assert.deepEqual(fx2.get(id), saved);

  await fx2.engine.chooseLimit(id, 'draft', { visit, action: 'auto', on: true });
  const on = fx2.get(id);
  assert.deepEqual([on.status, on.steps.draft.status], [saved.status, 'limit_wait']);
  assert.deepEqual(on.steps.draft.pause, { ...saved.steps.draft.pause, autoResume: true });
  assert.deepEqual(on.decisions, []);
  assert.equal(fx2.timerMs(), 0);
  fx2.passTime(late + 3_600_000);
  const done = await fx2.until(id, (r) => r.status === 'done');
  assert.deepEqual(autoResumes(done), [['draft', visit, 'auto']]);
});

test('turned off, it waits for a person and stays off after a recheck', async (t) => {
  let limits: ReturnType<typeof busy> | null = busy(90, RESET);
  const fx = setup(t, { defs: [linearDef('two-drafts', [
    { id: 'draft', kind: 'write', roles: [{ ...CODEX_M }] }, { id: 'again', kind: 'write', roles: [{ ...CODEX_M }] }, { id: 'report', kind: 'report' },
  ])], limitsFor: () => limits });
  const { id } = await fx.start({ defId: 'two-drafts' });
  const first = await limitWaitOf(fx, id, 'draft');
  await fx.engine.chooseLimit(id, 'draft', { visit: first.visit, action: 'auto', on: false });
  assert.deepEqual(fx.pause(id), { ...first, autoResume: false });
  assert.equal(fx.timerMs(), null);
  fx.passTime(RESET + 3_600_000);
  await settle();
  assert.deepEqual(fx.pause(id), { ...first, autoResume: false });

  limits = busy(90, RESET + 7_200_000);
  await fx.engine.resolve(id, 'draft', 'recheck');
  const second = await limitWaitOf(fx, id, 'draft', first.visit);
  assert.equal(second.autoResume, false);
  assert.equal(fx.timerMs(), null);
  await fx.engine.chooseLimit(id, 'draft', { visit: second.visit, action: 'auto', on: true });
  assert.deepEqual(fx.pause(id), { ...second, autoResume: true });
  assert.equal(fx.get(id).steps.draft.limitAuto, undefined);
  assert.equal(fx.timerMs(), 60_000);

  await fx.engine.chooseLimit(id, 'draft', { visit: second.visit, action: 'auto', on: false });
  limits = null;
  fx.agent.script = () => { limits = busy(90, RESET + 7_200_000); return undefined; };
  await fx.engine.resolve(id, 'draft', 'recheck');
  const next = await limitWaitOf(fx, id, 'again');
  assert.equal(fx.get(id).steps.draft.limitAuto, undefined, 'an answer starts over');
  assert.equal(next.autoResume, true);
});

test('a wait without a reset time cannot be turned on, and a stale switch changes nothing', async (t) => {
  const fx = setup(t, { defs: [DRAFT] });
  fx.limitValues.codex = busy(90);
  const { id } = await fx.start({ defId: DRAFT.id });
  const { visit, autoResume } = await limitWaitOf(fx, id, 'draft');
  assert.equal(autoResume, true);
  assert.equal(fx.timerMs(), null);
  await fx.engine.chooseLimit(id, 'draft', { visit, action: 'auto', on: false });
  const off = fx.get(id);
  await rejectsWith(fx.engine.chooseLimit(id, 'draft', { visit, action: 'auto', on: true }), 'bad_request', /^초기화 시각을 알 수 없어 자동으로 이을 수 없음$/);
  await rejectsWith(fx.engine.chooseLimit(id, 'draft', { visit: visit - 1, action: 'auto', on: false }), 'conflict', /정지가 바뀌었음/);
  assert.deepEqual(fx.get(id), off);
});

test('the reset beats a late choice', async (t) => {
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
  const { id } = await fx.start({ defId: DRAFT.id });
  const { visit } = await limitWaitOf(fx, id, 'draft');
  fx.passTime(RESET + 60_000);
  await rejectsWith(fx.engine.chooseLimit(id, 'draft', { visit, action: 'use', picks: [{ list: 0, role: CLAUDE_M }] }), 'conflict', /정지가 바뀌었음/);
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(done.steps.draft.attempts.map((a) => a.model), ['codex-m']);
  assert.equal(done.steps.draft.overrides, undefined);
});

test('a recheck under way when the time comes is the only one', async (t) => {
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
  const { id } = await fx.start({ defId: DRAFT.id });
  await limitWaitOf(fx, id, 'draft');
  const reading = deferred();
  fx.limitGate.current = reading.promise;
  await fx.engine.resolve(id, 'draft', 'recheck');
  await fx.waitFor(() => fx.limitCalls.length === 2);
  assert.equal(fx.timerMs(), null);
  fx.passTime(RESET + 60_000);
  reading.resolve();
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.deepEqual(autoResumes(done), []);
  assert.equal(fx.agent.calls.length, 1);
});

test('an ended or cancelled run has no timer', async (t) => {
  for (const [ending, end] of Object.entries({
    cancelled: (fx: ReturnType<typeof setup>, id: string) => fx.engine.cancel(id),
    aborted: (fx: ReturnType<typeof setup>, id: string) => fx.engine.resolve(id, 'draft', 'abort'),
    done: async (fx: ReturnType<typeof setup>, id: string) => {
      const { visit } = await limitWaitOf(fx, id, 'draft');
      await fx.engine.chooseLimit(id, 'draft', { visit, action: 'ignore' });
      await fx.until(id, (r) => r.status === 'done');
    },
    stopped: (fx: ReturnType<typeof setup>) => fx.engine.stop(),
  })) {
    const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
    const { id } = await fx.start({ defId: DRAFT.id });
    await limitWaitOf(fx, id, 'draft');
    assert.equal(fx.timerMs(), 60_000, ending);
    await end(fx, id);
    assert.equal(fx.timerMs(), null, ending);
  }
});

test('one timer serves every run and is never set past a minute', async (t) => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-engine-other-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  let reset = RESET;
  const fx = setup(t, { defs: [DRAFT], extraRepos: [{ id: 'other', path: other }], limitsFor: () => busy(90, reset) });
  const early = (await fx.start({ defId: DRAFT.id })).id;
  await limitWaitOf(fx, early, 'draft');
  reset = RESET + 1_000_000;
  const later = (await fx.start({ defId: DRAFT.id, repoId: 'other' })).id;
  await limitWaitOf(fx, later, 'draft');
  assert.equal(fx.timerMs(), 60_000);
  fx.passTime(RESET + 59_000);
  assert.ok(fx.timerMs()! > 900 && fx.timerMs()! <= 1_000, String(fx.timerMs()));
  // As after a sleep: both are long past when the timer fires at last.
  fx.passTime(RESET + 9_000_000);
  for (const id of [early, later]) {
    const done = await fx.until(id, (r) => r.status === 'done');
    assert.equal(autoResumes(done).length, 1);
  }
  assert.equal(fx.timerMs(), null);
});

test('going on by itself stops on a permission problem without a call', async (t) => {
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
  const { id } = await fx.start({ defId: DRAFT.id });
  await limitWaitOf(fx, id, 'draft');
  fx.setPolicy(NO_CODEX);
  fx.passTime(RESET + 60_000);
  await settle();
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure' && pause.permission === true, JSON.stringify(pause));
  assert.deepEqual(fx.agent.calls, []);
  assert.equal(fx.timerMs(), null);
});

test('a write that fails when the time comes is tried again later', async (t) => {
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
  const { id } = await fx.start({ defId: DRAFT.id });
  const before = await limitWaitOf(fx, id, 'draft');
  const broken = t.mock.method(fx.store, 'update', () => { throw new Error('disk full'); });
  fx.passTime(RESET + 60_000);
  broken.mock.restore();
  assert.deepEqual(fx.pause(id), before);
  assert.ok(fx.timerMs()! > 4_900 && fx.timerMs()! <= 5_000, String(fx.timerMs()));
  fx.passTime(RESET + 65_100);
  const done = await fx.until(id, (r) => r.status === 'done');
  assert.equal(autoResumes(done).length, 1);
});

test('a check that keeps breaking off is turned off after three', async (t) => {
  const fx = setup(t, { defs: [DRAFT], limitsFor: () => busy(90, RESET) });
  const { id } = await fx.start({ defId: DRAFT.id });
  const waiting = await limitWaitOf(fx, id, 'draft');
  const broken = t.mock.method(fx.policyBox.current, 'repoPath', () => { throw new Error('policy broken'); });
  let at = RESET + 60_000;
  for (const checks of [1, 2, 3]) {
    fx.passTime(at);
    assert.equal(fx.get(id).steps.draft.limitAuto?.checks, checks);
    assert.deepEqual(fx.pause(id), waiting);
    at += 301_000;
  }
  fx.passTime(at);
  const { limitAuto } = fx.get(id).steps.draft;
  assert.deepEqual(limitAuto, { checks: 3, lastAt: limitAuto?.lastAt, off: true });
  assert.deepEqual(fx.pause(id), { ...waiting, autoResume: false });
  assert.equal(autoResumes(fx.get(id)).length, 3);
  assert.equal(fx.timerMs(), null);

  broken.mock.restore();
  await fx.engine.chooseLimit(id, 'draft', { visit: waiting.visit, action: 'auto', on: true });
  fx.passTime(at + 60_000);
  await fx.until(id, (r) => r.status === 'done');
});

test('nothing goes on from a limit wait while an earlier call may still run', async (t) => {
  for (const going of ['recheck', 'use', 'ignore', 'timer'] as const) {
    const fx = setup(t, { defs: [DRAFT], limitsFor: (ai) => (ai === 'codex' ? busy(90, RESET) : null), confirmEnded: async () => 'unknown' });
    const { id } = await fx.start({ defId: DRAFT.id });
    const { visit } = await limitWaitOf(fx, id, 'draft');
    // As when a conductor or helper call that outlived the wait ends without its end being confirmed.
    fx.store.update(id, (r) => {
      const s = r.steps.draft;
      s.attempts.push({ no: 1, id: 'lost', side: true, startedAt: 1, handles: [{ ...LOST }], termination: 'unconfirmed', checkpoint: { commits: [], artifactIds: [] } });
      s.retryBlockedReason = 'AI 호출 1의 종료를 확인하지 못함';
    });
    if (going === 'recheck') await fx.engine.resolve(id, 'draft', 'recheck');
    else if (going === 'use') await fx.engine.chooseLimit(id, 'draft', { visit, action: 'use', picks: [{ list: 0, role: CLAUDE_M }] });
    else if (going === 'ignore') await fx.engine.chooseLimit(id, 'draft', { visit, action: 'ignore' });
    else fx.passTime(RESET + 60_000);
    await settle();
    const stopped = fx.get(id);
    const pause = fx.pause(id);
    assert.deepEqual(pause, {
      visit: pause.visit, since: pause.since, kind: 'failure',
      error: 'codex-m high: Codex 5시간 90% 사용\n이전 AI 호출의 종료를 확인하지 못함(draft 호출 1): AI 호출 1의 종료를 확인하지 못함',
    }, going);
    assert.ok(pause.visit > visit);
    assert.deepEqual([stopped.status, stopped.steps.draft.status], ['failed', 'failed'], going);
    assert.deepEqual(fx.agent.calls, [], going);
    assert.equal(fx.timerMs(), null, going);
    await rejectsWith(fx.engine.resolve(id, 'draft', 'retry'), 'conflict', /종료를 확인하지 못함/);

    // The choice is kept, so it answers the call once the end is confirmed.
    fx.termination.confirmEnded = async () => 'ended';
    await fx.engine.resolve(id, 'draft', 'recheck');
    await fx.engine.resolve(id, 'draft', 'retry');
    const after = await fx.until(id, (r) => r.status === 'done' || (r.steps.draft.pause?.visit ?? 0) > pause.visit);
    const model = { recheck: undefined, use: 'claude-m', ignore: 'codex-m', timer: 'codex-m' }[going];
    assert.deepEqual(after.steps.draft.attempts.slice(1).map((a) => a.model), model ? [model] : [], going);
  }
});

const REVIEW_WAIT = linearDef('review-wait', [
  { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }] },
  { id: 'check', kind: 'review', roles: [{ ...CODEX_M }] },
  { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
], [['approve', 'plan']]);
const codexBusy = (ai: string) => (ai === 'codex' ? busy(90, RESET) : null);

test('a review skipped at a limit wait does not go on by itself later', async (t) => {
  const fx = setup(t, { defs: [REVIEW_WAIT], limitsFor: codexBusy });
  const { id } = await fx.start({ defId: REVIEW_WAIT.id });
  await limitWaitOf(fx, id, 'check');
  assert.equal(fx.timerMs(), 60_000);
  await fx.engine.resolve(id, 'check', 'skip');
  assert.equal(fx.timerMs(), null);
  await fx.pauseOf(id, 'approve');
  assert.equal(fx.timerMs(), null);
  const waiting = fx.get(id);
  fx.passTime(RESET + 3_600_000);
  await settle();
  assert.deepEqual(fx.get(id), waiting);
  assert.deepEqual(autoResumes(waiting), []);
  assert.deepEqual(fx.agent.roles(), ['write']);
});

test('a skipped review starts its next wait with a new count', async (t) => {
  let reset = RESET;
  const fx = setup(t, { defs: [REVIEW_WAIT], limitsFor: (ai) => (ai === 'codex' ? busy(90, reset) : null) });
  const { id } = await fx.start({ defId: REVIEW_WAIT.id });
  let { visit } = await limitWaitOf(fx, id, 'check');
  let at = RESET + 60_000;
  const checkAgain = async () => {
    reset = at + 10_000;
    fx.passTime(at);
    at += 301_000;
    const pause = await limitWaitOf(fx, id, 'check', visit);
    ({ visit } = pause);
    return pause.autoResume;
  };
  for (const checks of [1, 2]) {
    assert.equal(await checkAgain(), true);
    assert.equal(fx.get(id).steps.check.limitAuto?.checks, checks);
  }
  await fx.engine.resolve(id, 'check', 'skip');
  await fx.pauseOf(id, 'approve');
  assert.equal(fx.get(id).steps.check.limitAuto, undefined);
  await fx.engine.decide(id, { nodeId: 'approve', visit: fx.pause(id).visit, action: 'reject', comment: '다시' });
  ({ visit } = await limitWaitOf(fx, id, 'check', visit));
  assert.equal(await checkAgain(), true);
  assert.equal(fx.get(id).steps.check.limitAuto?.checks, 1);
});

test('a choice that still applies stays active after a rejection', async (t) => {
  for (const action of ['use', 'ignore'] as const) {
    let reset = RESET;
    const fx = setup(t, { defs: [REVIEW_WAIT], limitsFor: (ai) => (ai === 'codex' ? busy(90, reset) : null) });
    const { id } = await fx.start({ defId: REVIEW_WAIT.id });
    const first = await limitWaitOf(fx, id, 'check');
    reset = RESET + 7_200_000;
    fx.passTime(RESET + 60_000);
    const { visit } = await limitWaitOf(fx, id, 'check', first.visit);
    await fx.engine.chooseLimit(id, 'check', action === 'use' ? { visit, action, picks: [{ list: 0, role: CLAUDE_M }] } : { visit, action });
    await fx.pauseOf(id, 'approve');
    const shown = fx.pause(id).visit;
    await fx.engine.decide(id, { nodeId: 'approve', visit: shown, action: 'reject', comment: '다시' });
    const run = await fx.until(id, (r) => (r.steps.approve.pause?.visit ?? 0) > shown);
    assert.equal(run.steps.check.overrides?.length, 1);
    const chosen = action === 'use' ? 'use_model' : 'ignore_limit';
    assert.deepEqual(run.decisions.map((d) => [d.action, d.active]), [['auto_resume', false], [chosen, true], ['reject', true]]);
    assert.equal(run.steps.check.attempts.length, 2);
    assert.ok(run.steps.check.attempts.every((a) => (action === 'use' ? a.insteadOf?.model === 'codex-m' : a.ignoredLimit)));
  }
});

test('a step answer with an old visit is refused', async (t) => {
  const fx = setup(t, { defs: [REVIEW_WAIT], limitsFor: codexBusy });
  const { id } = await fx.start({ defId: REVIEW_WAIT.id });
  const { visit } = await limitWaitOf(fx, id, 'check');
  await fx.engine.resolve(id, 'check', 'recheck', { visit });
  const next = await limitWaitOf(fx, id, 'check', visit);
  const waiting = fx.get(id);
  for (const action of ['skip', 'recheck', 'retry', 'abort'] as const) {
    await rejectsWith(fx.engine.resolve(id, 'check', action, { visit }), 'conflict', /^정지가 바뀌었음\(오래된 화면이거나 이미 처리됨\)$/);
    await rejectsWith(fx.engine.resolve(id, 'plan', action, { visit }), 'conflict', /^정지가 바뀌었음/);
  }
  assert.deepEqual(fx.get(id), waiting);
  await fx.engine.resolve(id, 'check', 'abort', { visit: next.visit });
  assert.equal(fx.get(id).status, 'aborted');
  await rejectsWith(fx.engine.resolve(id, 'check', 'recheck', { visit: next.visit }), 'conflict', /^정지가 바뀌었음/);
});

test('a limit wait that comes back before any call completed keeps its start', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start();
  fx.limitValues.codex = { fiveHour: { usedPercent: 90, resetsAt: null }, updatedAt: 1 };
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'limit_wait');
  const first = fx.pause(id);
  await fx.engine.resolve(id, 'implement', 'recheck', { visit: first.visit });
  await fx.until(id, (r) => (r.steps.implement.pause?.visit ?? 0) > first.visit);
  assert.equal(typeof first.since, 'number');
  assert.equal(fx.pause(id).since, first.since);
  assert.deepEqual(fx.get(id).decisions.map((d) => [d.action, d.by]), [['confirm', undefined], ['recheck', undefined]]);
});

test('a limit wait after finished work begins anew', async (t) => {
  const def = linearDef('two-tasks', [
    { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan: true } },
    { id: 'implement', kind: 'implement', roles: [{ ...CODEX_M }], implement: { mode: 'sequential' } },
    { id: 'report', kind: 'report' },
  ]);
  const fx = setup(t, { defs: [def] });
  fx.limitValues.codex = BUSY_CODEX;
  fx.agent.script = (_req, role) => {
    if (role === 'plan') return { text: PLAN_TEXT };
    fx.limitValues.codex = BUSY_CODEX;
    return undefined;
  };
  const { id } = await fx.start({ defId: def.id });
  const first = await limitWaitOf(fx, id, 'implement');
  fx.limitValues.codex = null;
  await fx.engine.resolve(id, 'implement', 'recheck', { visit: first.visit });
  const second = await limitWaitOf(fx, id, 'implement', first.visit);
  assert.deepEqual(fx.get(id).steps.implement.tasksDone, ['T1']);
  assert.ok(second.since! > first.since!);
});

test('every kind of stop says when it began', async (t) => {
  const since = async (fx: ReturnType<typeof setup>, id: string, kind: Pause['kind']) => {
    await fx.pauseOf(id, kind);
    assert.equal(typeof fx.pause(id).since, 'number', kind);
  };
  const def = finalReviewDef('stops', 0);
  const fx = setup(t, { defs: [REVIEW_WAIT, def] });
  const approval = await fx.start({ defId: REVIEW_WAIT.id });
  await since(fx, approval.id, 'approve');
  await fx.engine.cancel(approval.id);

  fx.agent.script = (req, role) => {
    if (isJudge(req, role)) return rulingsAnswer(['F1', 'fix']);
    if (isNext(req, role)) return nextAnswer('ask');
    return role === 'review' ? REJECT : undefined;
  };
  const reviewed = await fx.start({ defId: def.id });
  await since(fx, reviewed.id, 'review_exhausted');
  await fx.engine.cancel(reviewed.id);

  fx.agent.script = () => FAIL('boom');
  const { id } = await fx.start({ defId: REVIEW_WAIT.id });
  await since(fx, id, 'failure');
  fx.store.update(id, (r) => {
    r.status = 'running';
    r.steps.plan.status = 'running';
    delete r.steps.plan.pause;
  });
  await fx.engine.stop();
  const fx2 = fx.restart();
  await fx2.engine.recover();
  await since(fx2, id, 'recovery');
});

test('retry and cancel of a person are kept, those of the conductor are not repeated', async (t) => {
  const def = nextDef('person-did');
  const fx = setup(t, { defs: [def] });
  let judged = 0;
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: ONE_FILE_REPLAN };
    if (role === 'implement') return FAIL('구현 실패');
    if (isNext(req, role)) return nextAnswer(++judged === 1 ? 'retry' : 'ask');
  };
  const { id } = await fx.start({ defId: def.id });
  const asked = (after: number) => fx.until(id, (r) => r.steps.implement.pause?.opinion?.decision === 'ask' && r.steps.implement.pause.visit > after);
  const first = (await asked(0)).steps.implement.pause!.visit;
  assert.deepEqual(fx.get(id).decisions, []);
  await fx.engine.resolve(id, 'implement', 'retry', { visit: first });
  const second = (await asked(first)).steps.implement.pause!.visit;
  await fx.engine.cancel(id);
  assert.deepEqual(fx.get(id).decisions.map(({ at, ...d }) => d), [
    { nodeId: 'implement', visit: first, action: 'retry', active: true }, { nodeId: 'implement', visit: second, action: 'cancel', active: true },
  ]);

  const between = await fx.start();
  await fx.pauseOf(between.id, 'chat');
  fx.store.update(between.id, (r) => { r.current = null; });
  await fx.engine.cancel(between.id);
  assert.deepEqual(fx.get(between.id).decisions.map((d) => [d.action, d.nodeId]), [['cancel', 'report']]);
});

test('a card is open from the start, closes once the run ended, and a start that failed has none', async (t) => {
  const fx = setup(t);
  const { id, card } = await fx.start();
  assert.equal(card, 'open');
  assert.throws(() => fx.engine.closeCard(id), { code: 'conflict', message: '끝나지 않은 실행의 카드는 닫을 수 없음' });
  await fx.engine.cancel(id);
  assert.equal(fx.get(id).card, 'open');
  fx.engine.closeCard(id);
  assert.equal(fx.get(id).card, 'closed');

  fx.wt.createError = new Error('disk full');
  await assert.rejects(fx.start(), /disk full/);
  assert.equal(fx.store.list().find((r) => r.id !== id)!.card, 'closed');
});

test('an answer to a stop that has gone is refused', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start();
  await fx.pauseOf(id, 'chat');
  const { visit } = fx.pause(id);
  await fx.engine.chatSend(id, 'chat', '첫 말', visit);
  await fx.until(id, (r) => (r.steps.chat.pause?.visit ?? 0) > visit);
  await assert.rejects(fx.engine.chatSend(id, 'chat', '늦은 말', visit), /정지가 바뀌었음/);
  await assert.rejects(fx.engine.chatConfirm(id, 'chat', visit), /정지가 바뀌었음/);
});

test('what a person said over Telegram is recorded so, and nothing else is', async (t) => {
  for (const via of [undefined, 'telegram'] as const) {
    const fx = setup(t);
    const { id } = await fx.start();
    await fx.pauseOf(id, 'chat');
    const { visit } = fx.pause(id);
    await fx.engine.chatSend(id, 'chat', '첫 말', visit, undefined, via);
    await fx.until(id, (r) => (r.steps.chat.pause?.visit ?? 0) > visit);
    await fx.engine.chatConfirm(id, 'chat', fx.pause(id).visit, via);
    const run = await fx.until(id, (r) => r.status === 'done');
    assert.deepEqual(run.chat.filter((entry) => 'via' in entry).map(({ role, text, via: from }) => [role, text, from]), via ? [['user', '첫 말', via]] : []);
    assert.deepEqual(run.decisions.filter((d) => 'via' in d).map((d) => [d.action, d.via]), via ? [['confirm', via]] : []);
  }
});

const png = (id: string) => `${id}.png`;
const idsOf = (photos?: Photo[]) => photos?.map(({ id }) => id);

// The run file cannot be written while `failing` is on.
function failingStore() {
  const disk = { failing: false };
  const storeWrite: typeof writeJsonAtomic = (...args) => {
    if (disk.failing) throw new Error('disk full');
    return writeJsonAtomic(...args);
  };
  return { disk, storeWrite };
}

async function atApproval(fx: ReturnType<typeof setup>) {
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.confirmChat(id);
  await fx.pauseOf(id, 'approve');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'approve');
  return { id, pause, decision: { nodeId: 'approve', visit: pause.visit, artifactVersion: pause.artifactVersion } };
}

test('a start keeps its photos in the order they were sent and empties pending', async (t) => {
  const fx = setup(t);
  const sent = [fx.attach('first'), fx.attach('second')].sort().reverse();
  const waiting = fx.attach('not sent');
  const run = await fx.start({ photos: sent });
  assert.deepEqual(idsOf(run.instructionPhotos), sent);
  assert.deepEqual(run.instructionPhotos!.map(({ mimeType }) => mimeType), ['image/png', 'image/png']);
  assert.deepEqual(fx.get(run.id).instructionPhotos, run.instructionPhotos);
  assert.deepEqual(fx.photoFiles(run.id), sent.map(png).sort());
  assert.deepEqual(fx.photoFiles('pending'), [png(waiting)]);

  for (const photos of [undefined, []]) {
    const plain = await fx.start({ photos });
    assert.equal('instructionPhotos' in plain, false);
    assert.equal(fs.existsSync(path.join(fx.photosDir, plain.id)), false);
  }
});

test('overlapping single-repository starts cannot use the same pending photo', async (t) => {
  const fx = setup(t);
  const photo = fx.attach();
  const gate = deferred();
  fx.wt.createGate = gate.promise;
  const first = fx.start({ photos: [photo] });
  const second = rejectsWith(fx.start({ photos: [photo] }), 'conflict', /다른 실행에서 사용 중인 사진/);
  gate.resolve();
  const [run] = await Promise.all([first, second]);
  assert.deepEqual(fx.store.list().map(({ id }) => id), [run.id]);
  assert.deepEqual(fs.readdirSync(fx.photosDir).filter((name) => name !== 'pending'), [run.id]);
  assert.deepEqual([fx.photoFiles(run.id), fx.photoFiles('pending')], [[png(photo)], []]);
});

test('a chat or rejection cannot use a pending photo claimed by a start', async (t) => {
  const fx = setup(t);
  const { id: chatId } = await fx.start();
  await fx.pauseOf(chatId, 'chat');
  const { id: approvalId, decision } = await atApproval(fx);
  const chat = fx.get(chatId).chat;
  const decisions = fx.get(approvalId).decisions;
  const photo = fx.attach();
  const gate = deferred();
  fx.wt.createGate = gate.promise;
  const starting = fx.start({ photos: [photo] });

  try {
    await rejectsWith(fx.engine.chatSend(chatId, 'chat', '이렇게', fx.pause(chatId).visit, [photo]), 'conflict', /다른 실행에서 사용 중인 사진/);
    await rejectsWith(fx.engine.decide(approvalId, { ...decision, action: 'reject', comment: '다시', photos: [photo] }), 'conflict', /다른 실행에서 사용 중인 사진/);
    assert.deepEqual(fx.get(chatId).chat, chat);
    assert.deepEqual(fx.get(approvalId).decisions, decisions);
    assert.deepEqual([fx.photoFiles(chatId), fx.photoFiles(approvalId), fx.photoFiles('pending')], [[], [], [png(photo)]]);
  } finally {
    gate.resolve();
    await starting;
  }
});

test('a start that fails keeps its photos in pending, so the same ids start again', async (t) => {
  const fx = setup(t);
  const photos = [fx.attach()];
  fx.wt.createError = new Error('disk full');
  await assert.rejects(fx.start({ photos }), /disk full/);
  const [closed] = fx.store.list();
  assert.equal(closed.status, 'aborted');
  assert.deepEqual(idsOf(closed.instructionPhotos), photos);
  assert.deepEqual(fx.photoFiles(closed.id), photos.map(png));
  assert.deepEqual(fx.photoFiles('pending'), photos.map(png));

  fx.wt.createError = null;
  const run = await fx.start({ photos });
  assert.deepEqual(fx.photoFiles(run.id), photos.map(png));
  assert.deepEqual(fx.photoFiles('pending'), []);
});

test('a start cancelled or stopped on the way keeps its photos in pending', async (t) => {
  for (const end of ['cancel', 'stop'] as const) {
    const fx = setup(t);
    const gate = deferred();
    fx.wt.createGate = gate.promise;
    const photos = [fx.attach()];
    const starting = fx.start({ photos });
    const [{ id }] = fx.store.list();
    const ending = end === 'cancel' ? fx.engine.cancel(id) : fx.engine.stop();
    gate.resolve();
    assert.equal((await starting).status, end === 'cancel' ? 'cancelled' : 'aborted');
    await ending;
    assert.deepEqual(fx.photoFiles('pending'), photos.map(png), end);
    assert.deepEqual(fx.photoFiles(id), photos.map(png), end);
  }
});

test('a start that is refused or whose record cannot be written leaves no copy', async (t) => {
  const { disk, storeWrite } = failingStore();
  const fx = setup(t, { storeWrite });
  const photos = [fx.attach()];
  await rejectsWith(fx.start({ photos, instruction: ' ' }), 'bad_request', /작업 지시가 비어/);
  await rejectsWith(fx.start({ photos: [...photos, 'gone'] }), 'bad_request', /사진을 다시 붙여야 함/);
  disk.failing = true;
  await assert.rejects(fx.start({ photos }), /disk full/);
  assert.equal(fx.engine.hasLiveWork(), false);
  assert.deepEqual(fx.store.list(), []);
  assert.deepEqual(fs.readdirSync(fx.photosDir), ['pending']);
  assert.deepEqual(fx.photoFiles('pending'), photos.map(png));
  disk.failing = false;
  assert.deepEqual(idsOf((await fx.start({ photos })).instructionPhotos), photos);
});

test('a chat answer takes photos, alone or with a text', async (t) => {
  const fx = setup(t);
  const { id } = await fx.start();
  const said = async (text: string, photos?: string[]) => {
    await fx.pauseOf(id, 'chat');
    await fx.engine.chatSend(id, 'chat', text, fx.pause(id).visit, photos);
    return fx.get(id).chat.findLast(({ role }) => role === 'user')!;
  };
  for (const text of ['', ' \u00a0\u3000']) {
    for (const photos of [undefined, []]) await rejectsWith(said(text, photos), 'bad_request', /메시지가 비어/);
    const photo = fx.attach();
    const message = await said(text, [photo]);
    assert.equal(message.text, '');
    assert.deepEqual(idsOf(message.photos), [photo]);
    assert.ok(fx.photoFiles(id).includes(png(photo)));
    assert.deepEqual(fx.photoFiles('pending'), []);
  }
  const photo = fx.attach();
  const both = await said(' 이 화면 ', [photo]);
  assert.deepEqual([both.text, idsOf(both.photos)], [' 이 화면 ', [photo]]);
  assert.equal('photos' in await said('글만'), false);
  await fx.pauseOf(id, 'chat');
  await rejectsWith(fx.engine.chatSend(id, 'chat', 3 as unknown as string, undefined, [fx.attach()]), 'bad_request', /메시지가 비어/);
});

test('a chat answer that cannot be saved keeps its photo in pending and leaves no copy', async (t) => {
  const { disk, storeWrite } = failingStore();
  const fx = setup(t, { storeWrite });
  const first = fx.attach();
  const { id } = await fx.start({ photos: [first] });
  await fx.pauseOf(id, 'chat');
  const { visit } = fx.pause(id);
  const photo = fx.attach();
  disk.failing = true;
  await assert.rejects(fx.engine.chatSend(id, 'chat', '', visit, [photo]), /disk full/);
  disk.failing = false;
  assert.deepEqual(fx.photoFiles('pending'), [png(photo)]);
  assert.deepEqual(fx.photoFiles(id), [png(first)], 'the photos of an earlier message stay');
  await rejectsWith(fx.engine.chatSend(id, 'chat', '', visit + 1, [photo]), 'conflict', /정지가 바뀌었음/);
  assert.deepEqual([fx.photoFiles('pending'), fx.photoFiles(id)], [[png(photo)], [png(first)]]);
  await fx.engine.chatSend(id, 'chat', '', visit, [photo]);
  assert.deepEqual(fx.photoFiles(id), [first, photo].map(png).sort());
});

test('a photo already sent in the run is refused, also while its pending file is still there', async (t) => {
  const fx = setup(t);
  const { id, decision } = await atApproval(fx);
  const photo = fx.attach('original');
  await fx.engine.decide(id, { ...decision, action: 'reject', comment: '다시', reworkTo: 'chat', photos: [photo] });
  await fx.pauseOf(id, 'chat');
  const { chat, decisions } = fx.get(id);
  const copy = path.join(fx.photosDir, id, png(photo));
  const kept = fs.readFileSync(copy);
  const again = () => fx.engine.chatSend(id, 'chat', '또', fx.pause(id).visit, [photo]);
  await rejectsWith(again(), 'bad_request', /사진을 다시 붙여야 함/);

  const left = path.join(fx.photosDir, 'pending', png(photo));
  fs.writeFileSync(left, Buffer.concat([kept, Buffer.from('changed')]));
  await rejectsWith(again(), 'bad_request', /이미 보낸 사진/);
  assert.deepEqual(fx.get(id).chat, chat);

  await fx.confirmChat(id);
  await fx.pauseOf(id, 'approve');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'approve');
  await rejectsWith(fx.engine.decide(id, {
    nodeId: 'approve', visit: pause.visit, action: 'reject', comment: '다시', photos: [photo],
  }), 'bad_request', /이미 보낸 사진/);
  assert.deepEqual(fx.pause(id), pause);
  assert.equal(fx.get(id).decisions.filter(({ action }) => action === 'reject').length, decisions.filter(({ action }) => action === 'reject').length);
  assert.deepEqual(fs.readFileSync(copy), kept);
});

test('a rejection keeps its photos and the document it is about', async (t) => {
  const { disk, storeWrite } = failingStore();
  const fx = setup(t, { storeWrite });
  const { id, pause, decision } = await atApproval(fx);
  const photo = fx.attach();
  const reject = { ...decision, action: 'reject' as const, comment: '이렇게', photos: [photo] };
  await rejectsWith(fx.engine.decide(id, { ...reject, comment: ' ' }), 'bad_request', /사유/);
  disk.failing = true;
  await assert.rejects(fx.engine.decide(id, reject), /disk full/);
  disk.failing = false;
  assert.deepEqual([fx.photoFiles('pending'), fx.photoFiles(id)], [[png(photo)], []]);
  await fx.engine.decide(id, reject);
  const saved = fx.get(id).decisions.at(-1)!;
  assert.deepEqual([saved.action, idsOf(saved.photos), saved.artifactId], ['reject', [photo], pause.artifactId]);
  assert.deepEqual([fx.photoFiles('pending'), fx.photoFiles(id)], [[], [png(photo)]]);

  await fx.until(id, (r) => r.steps.approve.pause?.kind === 'approve' && r.steps.approve.pause.visit > pause.visit);
  const next = fx.pause(id);
  assert.ok(next.kind === 'approve');
  await fx.engine.decide(id, { nodeId: 'approve', visit: next.visit, action: 'reject', comment: '글만' });
  const plain = fx.get(id).decisions.at(-1)!;
  assert.deepEqual([plain.artifactId, 'photos' in plain], [next.artifactId, false]);
  assert.notEqual(plain.artifactId, saved.artifactId);
});

test('photos on any decision but a rejection of a step are refused and change nothing', async (t) => {
  const fx = setup(t);
  const { id, pause, decision } = await atApproval(fx);
  const photos = [fx.attach()];
  const refused = async (d: object) => {
    const before = fx.get(id);
    await rejectsWith(fx.engine.decide(id, { ...decision, photos, ...d } as Parameters<typeof fx.engine.decide>[1]), 'bad_request', /사진은 고칠 점이나 AI 작업의 물음에 대한 답에만/);
    assert.deepEqual(fx.get(id), before);
  };
  for (const action of ['approve', 'proceed', 'continue', 'release', 'loop_more']) await refused({ action });
  await refused({ action: 'rework_task', taskId: 'T1' });
  await refused({ action: 'reject', comment: '다시', taskId: 'T1' });
  assert.deepEqual(fx.pause(id), pause);
  await fx.engine.cancel(id);
  await refused({ action: 'release', visit: fx.get(id).pauseSeq });
  assert.deepEqual([fx.photoFiles('pending'), fx.photoFiles(id)], [photos.map(png), []]);
});

const PHOTO_SECTION = '# 붙인 사진\n';
const GONE = /^붙인 사진 파일이 없음/;

// Takes a copy of a run away and gives it back.
function hidden(fx: ReturnType<typeof setup>, runId: string, photo: string) {
  const file = path.join(fx.photosDir, runId, png(photo));
  return { file, hide: () => fs.renameSync(file, `${file}.away`), back: () => fs.renameSync(`${file}.away`, file) };
}

test('photos: a conversation that goes on is given those of the new message only, and a new one all of them', async (t) => {
  const fx = setup(t);
  const [first, second] = [fx.attach('first'), fx.attach('second')];
  const { id } = await fx.startWaiting({ photos: [first] });
  const say = async (text: string, photos?: string[]) => {
    await fx.pauseOf(id, 'chat');
    const { visit } = fx.pause(id);
    await fx.engine.chatSend(id, 'chat', text, visit, photos);
    await fx.until(id, (r) => (r.steps.chat.pause?.visit ?? 0) > visit);
    return fx.agent.calls.at(-1)!;
  };
  const opening = await say('첫 말');
  assert.match(opening.brief, /## 요청: 할 일\n- 사진 1: /);
  const only = await say('', [second]);
  const { nodes } = fx.get(id).definition;
  const { label } = nodes.find((node) => node.id === 'chat')!;
  const file = path.join(fx.photosDir, id, png(second));
  assert.match(only.brief, /^\(사진만 보냄\)\n\n# 붙인 사진\n/);
  assert.ok(only.brief.endsWith(`\n\n## ${label}의 대화: (사진만 보냄)\n- 사진 1: ${file}`), only.brief);
  assert.doesNotMatch(only.brief, /## 요청:/);
  assert.ok(only.readDirs.includes(path.join(fx.photosDir, id)), JSON.stringify(only.readDirs));
  assert.equal(fx.get(id).chat.at(-2)!.text, '');
  assert.equal((await say('글만')).brief, '글만');

  // No thread to go on with: the next call is told everything again.
  await fx.pauseOf(id, 'chat');
  fx.store.update(id, (r) => { delete r.steps.chat.threadRef; });
  const fresh = await say('', [fx.attach('third')]);
  assert.match(fresh.brief, /# 지금까지의 대화\n[\s\S]*## 사용자\n\(사진만 보냄\)\n/);
  assert.match(fresh.brief, /## 요청: 할 일\n- 사진 1: [\s\S]*의 대화: \(사진만 보냄\)\n- 사진 1: /);
  assert.ok(fresh.brief.endsWith('# 사용자 메시지\n(사진만 보냄)'), fresh.brief);
});

test('photos: a file that is gone stops the step before any AI is called, and it goes on once the file is back', async (t) => {
  const fx = setup(t);
  const photo = fx.attach();
  const { id } = await fx.start({ photos: [photo] });
  await fx.pauseOf(id, 'chat');
  const copy = hidden(fx, id, photo);
  copy.hide();
  const before = fx.agent.calls.length;
  await fx.engine.chatSend(id, 'chat', '봐 줘');
  await fx.pauseOf(id, 'failure');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'failure');
  assert.match(pause.error, GONE);
  assert.ok(pause.error.includes(copy.file), pause.error);
  assert.equal(fx.agent.calls.length, before);
  assert.equal(fx.get(id).steps.chat.attempts.length, before);

  copy.back();
  await fx.engine.resolve(id, 'chat', 'retry');
  await fx.pauseOf(id, 'chat');
  assert.equal(fx.agent.calls.length, before + 1);
});

const PHOTO_HELP: HelperRule = { when: [[{ kind: 'deps', op: 'gte', value: 0 }]], roles: [{ ...CODEX_M }], task: '조사' };

function preparedDef(mode: 'sequential' | 'parallel'): FlowDefinition {
  return {
    ...linearDef('prepared', [
      { id: 'plan', kind: 'write', roles: [{ ...CODEX_M }], write: { plan: true } },
      { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
      { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode, helpers: [PHOTO_HELP] } },
    ], [['approve', 'plan']]),
    conductor: { roles: [{ ...CLAUDE_M }] },
  };
}

const isNote = (req: AgentRequest) => req.brief.includes('# 물음: 작업 브리프 보강');

// when: the files go before the step, while the conductor writes the note, or while the helper answers.
for (const mode of ['sequential', 'parallel'] as const) {
  for (const when of ['before', 'note', 'helper'] as const) {
    test(`photos: a ${mode} task stores nothing asked for while its files are gone (${when})`, async (t) => {
      const def = preparedDef(mode);
      const fx = setup(t, { defs: [def] });
      const photo = fx.attach();
      let copy: ReturnType<typeof hidden>;
      let armed = when !== 'before';
      fx.agent.script = (req, role) => {
        if (armed && (when === 'note' ? isNote(req) : role === 'helper')) {
          armed = false;
          copy.hide();
        }
        if (role === 'conductor') return { text: JSON.stringify(isNote(req) ? { addition: '메모' } : { decision: 'person', reason: '' }) };
        return undefined;
      };
      const { id } = await fx.start({ defId: def.id, photos: [photo] });
      copy = hidden(fx, id, photo);
      await fx.pauseOf(id, 'approve');
      if (when === 'before') copy.hide();
      const planned = fx.agent.calls.length;
      await fx.approve(id);
      const taskPause = () => {
        const step = fx.get(id).steps.implement;
        return mode === 'parallel' ? step.tasks?.T1?.pause : step.pause;
      };
      // The conductor is asked about the failure too; with the files gone it is not called, and its opinion says why.
      await fx.until(id, () => taskPause()?.opinion !== undefined);
      const pause = taskPause()!;
      assert.ok(pause.kind === 'failure', JSON.stringify(pause));
      assert.match(pause.error, GONE);
      assert.ok(pause.error.includes(copy.file), pause.error);
      const asked = fx.agent.calls.slice(planned).map((req) => (isNote(req) ? 'note' : roleOf(req)));
      assert.deepEqual(asked, { before: [], note: ['note'], helper: ['note', 'helper'] }[when]);
      const step = fx.get(id).steps.implement;
      assert.deepEqual([step.briefNotes, step.helperNotes], [when === 'helper' ? { T1: '메모' } : undefined, undefined]);

      copy.back();
      const before = fx.agent.calls.length;
      await fx.engine.resolve(id, 'implement', 'retry', mode === 'parallel' ? { taskId: 'T1', visit: pause.visit } : undefined);
      await fx.until(id, (r) => r.status === 'done');
      const later = fx.agent.calls.slice(before);
      assert.equal(later.filter(isNote).length, when === 'helper' ? 1 : 2);
      assert.equal(later.filter((req) => roleOf(req) === 'helper').length, 2);
      for (const req of later.filter((call) => roleOf(call) === 'implement')) assert.doesNotMatch(req.brief, /도움 호출 실패/);
    });
  }
}

test('photos: a model asked in the middle of a task is told of them, and of a file that is gone', async (t) => {
  const def = askDef('asked-photos', { askLimit: 5 }, { roles: [{ ...CLAUDE_M }] });
  const fx = setup(t, { defs: [def] });
  const release = deferred<Partial<AgentResult>>();
  let building: AgentRequest | undefined;
  fx.agent.script = (req, role) => {
    if (role !== 'implement') return undefined;
    building = req;
    return release.promise;
  };
  const photo = fx.attach();
  const { id } = await fx.start({ defId: def.id, photos: [photo] });
  await fx.waitFor(() => building !== undefined);
  const ask = (helper: string) => fx.engine.ask({ ticket: ticketOf(building!)!, helper, brief: '버튼 색은?' }, anySignal());

  assert.equal((await ask('design')).ok, true);
  const helper = fx.agent.calls.at(-1)!;
  assert.ok(helper.brief.startsWith(`${BRIEF_HEAD.helper}\n\n${PHOTO_SECTION}`), helper.brief);
  assert.ok(helper.brief.endsWith('# 질문\n버튼 색은?'), helper.brief);
  assert.ok(helper.readDirs.includes(path.join(fx.photosDir, id)), JSON.stringify(helper.readDirs));
  await ask('conductor');
  assert.ok(fx.agent.calls.at(-1)!.brief.includes(PHOTO_SECTION));

  const copy = hidden(fx, id, photo);
  copy.hide();
  const before = fx.agent.calls.length;
  for (const name of ['design', 'conductor']) {
    const reply = await ask(name);
    assert.ok(!reply.ok && reply.error.includes(copy.file) && !reply.error.includes('권한'), JSON.stringify(reply));
  }
  assert.equal(fx.agent.calls.length, before);
  copy.back();
  release.resolve({});
  await fx.until(id, (r) => r.status === 'done');
});

test('the tokens of a call are live while it runs and are saved once, when it ends', async (t) => {
  const fx = setup(t);
  const hold = deferred<Partial<AgentResult>>();
  fx.agent.script = (_req, role) => (role === 'implement' ? hold.promise : undefined);
  const { id } = await fx.start();
  await fx.confirmChat(id);
  await fx.waitFor(() => fx.agent.roles().includes('implement'));
  await settle();
  const { rev } = fx.get(id);
  const { onTokens } = fx.agent.calls.at(-1)!;
  onTokens!({ context: 100 });
  onTokens!({ context: 250, output: 9 });
  const call = fx.get(id).steps.implement.attempts[0];
  assert.deepEqual(fx.engine.liveTokens(), { [id]: { [call.id]: 250 } });
  assert.equal(call.tokens, undefined);
  assert.equal(fx.get(id).rev, rev);
  hold.resolve({ text: '구현 결과' });
  const run = await fx.until(id, (r) => r.steps.implement.attempts[0].endedAt !== undefined);
  assert.deepEqual(run.steps.implement.attempts[0].tokens, { context: 250, output: 9 });
  assert.deepEqual(fx.engine.liveTokens(), {});
  onTokens!({ context: 300 });
  assert.deepEqual(fx.engine.liveTokens(), {});
});

test('a call that fails or is stopped keeps the tokens it told', async (t) => {
  const fx = setup(t);
  fx.agent.script = (req, role) => {
    if (role !== 'implement') return undefined;
    req.onTokens!({ context: 70 });
    return FAIL('lost');
  };
  const { id } = await fx.start();
  await fx.confirmChat(id);
  const failed = await fx.until(id, (r) => r.steps.implement.attempts[0]?.endedAt !== undefined);
  assert.deepEqual(failed.steps.implement.attempts[0].tokens, { context: 70 });

  const fx2 = setup(t);
  fx2.agent.script = (req, role) => {
    if (role !== 'implement') return undefined;
    req.onTokens!({ context: 80 });
    return FakeAgent.untilAborted(req, { terminationConfirmed: true });
  };
  const { id: stopped } = await fx2.start();
  await fx2.confirmChat(stopped);
  await fx2.waitFor(() => fx2.agent.roles().includes('implement'));
  await settle();
  await fx2.engine.cancel(stopped);
  const run = await fx2.until(stopped, (r) => r.steps.implement.attempts[0]?.endedAt !== undefined);
  assert.deepEqual(run.steps.implement.attempts[0].tokens, { context: 80 });
});

test('a call keeps its result when telling its tokens fails', async (t) => {
  const fx = setup(t);
  fx.engine.on('tokens', () => { throw new Error('closed socket'); });
  fx.agent.script = (req, role) => {
    if (role === 'implement') req.onTokens!({ context: 70 });
    return undefined;
  };
  const { id } = await fx.start();
  await fx.confirmChat(id);
  const run = await fx.until(id, (r) => r.steps.implement.attempts[0]?.endedAt !== undefined);
  const [call] = run.steps.implement.attempts;
  assert.deepEqual([call.outcome, call.tokens], ['completed', { context: 70 }]);
});
