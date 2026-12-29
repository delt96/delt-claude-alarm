import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRequest, AgentResult } from '../src/flow/agents.js';
import { FakeAgent, deferred, linearDef, setup, ticketOf, type Fixture } from './helpers/flow-engine-fixture.js';

type Reply = Partial<AgentResult>;

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;

const idle = (fx: Fixture) => fx.waitFor(() => !fx.engine.hasLiveWork());

async function callInChat(fx: Fixture): Promise<string> {
  const { id } = await fx.startWaiting();
  await fx.pauseOf(id, 'chat');
  await fx.engine.chatSend(id, 'chat', '안녕');
  await fx.waitFor(() => fx.agent.calls.length === 1);
  return id;
}

test('a run waiting for a person is not live work', async (t) => {
  const fx = setup(t);
  assert.equal(fx.engine.hasLiveWork(), false);
  const { id } = await fx.start({ defId: 'sdd' });
  await fx.pauseOf(id, 'chat');
  await idle(fx);

  await fx.confirmChat(id);
  await fx.pauseOf(id, 'approve');
  await idle(fx);
});

test('a call in progress is live work', async (t) => {
  const fx = setup(t);
  const answer = deferred<Reply>();
  fx.agent.script = () => answer.promise;
  const id = await callInChat(fx);
  assert.equal(fx.engine.hasLiveWork(), true);

  answer.resolve({});
  await fx.pauseOf(id, 'chat');
  await idle(fx);
});

test('a cancelled run is live work until its call has ended', async (t) => {
  const fx = setup(t);
  const answer = deferred<Reply>();
  fx.agent.script = () => answer.promise;
  const id = await callInChat(fx);

  await fx.engine.cancel(id);
  assert.equal(fx.get(id).status, 'cancelled');
  assert.equal(fx.engine.hasLiveWork(), true);

  answer.resolve({});
  await idle(fx);
});

test('a helper call outlives the run loop', async (t) => {
  const def = linearDef('asking', [{
    id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }],
    implement: { mode: 'sequential', askable: [{ name: 'design', about: '디자인', roles: [{ ...CODEX_M }] }] },
  }]);
  const fx = setup(t, { defs: [def] });
  const answer = deferred<Reply>();
  let building: AgentRequest | undefined;
  let helping: AgentRequest | undefined;
  fx.agent.script = (req, role) => {
    if (role === 'implement') {
      building = req;
      return FakeAgent.untilAborted(req);
    }
    helping = req;
    return answer.promise;
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.waitFor(() => building !== undefined);
  const asking = fx.engine.ask({ ticket: ticketOf(building!)!, helper: 'design', brief: '질문' }, new AbortController().signal);
  await fx.waitFor(() => helping !== undefined);

  await fx.engine.cancel(id);
  assert.equal(helping!.signal.aborted, true);
  assert.equal((await asking).ok, false);
  // The implementation call waits a few seconds for its helper before the loop gives up on it.
  const { loops } = fx.engine as unknown as { loops: Map<string, unknown> };
  await fx.waitFor(() => loops.size === 0, 15_000);
  assert.equal(fx.engine.hasLiveWork(), true);

  answer.resolve({});
  await idle(fx);
});

test('a conductor judging a pause is live work', async (t) => {
  const def = {
    ...linearDef('conducted', [{ id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'sequential' } }]),
    conductor: { roles: [{ ...CODEX_M }] },
  };
  const fx = setup(t, { defs: [def] });
  const judging = deferred<Reply>();
  let asked = false;
  fx.agent.script = (req, role) => {
    if (role === 'implement') return { status: 'failed', text: null, error: '빌드 실패' };
    if (!req.brief.includes('# 물음: 다음 수')) return undefined;
    asked = true;
    return judging.promise;
  };
  const { id } = await fx.start({ defId: def.id });
  await fx.waitFor(() => asked);
  await fx.pauseOf(id, 'failure');
  assert.equal(fx.engine.hasLiveWork(), true);

  judging.resolve({});
  await idle(fx);
});

function conducted() {
  return {
    ...linearDef('conducted', [{ id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'sequential' } }]),
    conductor: { roles: [{ ...CODEX_M }] },
  };
}

type Consult = (runId: string, nodeId: string, req: { kind: string }) => Promise<unknown>;
type Inside = { busy: Set<string>; loops: Map<string, unknown>; calls: Set<unknown>; consult: Consult };
const inside = (fx: Fixture) => fx.engine as unknown as Inside;
// The conductor is also asked about the implement brief, before the step fails.
const asksNext = (req: AgentRequest) => req.brief.includes('# 물음: 다음 수');

test('a conductor is live work before its call starts', async (t) => {
  const gate = deferred();
  let reads = 0;
  const fx: Fixture = setup(t, { defs: [conducted()], limitsFor: (ai) => {
    // The limit is read before and after the implement call; the next read is for the judgment.
    if (ai === 'claude' && ++reads === 2) fx.limitGate.current = gate.promise;
    return null;
  } });
  fx.agent.script = (_req, role) => (role === 'implement' ? { status: 'failed', text: null, error: '빌드 실패' } : undefined);
  const { id } = await fx.start({ defId: 'conducted' });
  await fx.pauseOf(id, 'failure');
  await fx.waitFor(() => fx.limitCalls.at(-1)![0] === 'codex' && inside(fx).loops.size === 0);
  assert.equal(fx.agent.calls.some(asksNext), false, 'the conductor has not been called');
  assert.equal(inside(fx).calls.size, 0);
  assert.equal(fx.engine.hasLiveWork(), true);

  gate.resolve();
  await idle(fx);
  assert.equal(fx.agent.calls.filter(asksNext).length, 1);
});

test('a conductor answer that waits for another request is live work until it is recorded', async (t) => {
  const fx = setup(t, { defs: [conducted()] });
  const judging = deferred<Reply>();
  let asked = false;
  fx.agent.script = (req, role) => {
    if (role === 'implement') return { status: 'failed', text: null, error: '빌드 실패' };
    if (!asksNext(req)) return undefined;
    asked = true;
    return judging.promise;
  };
  const { id } = await fx.start({ defId: 'conducted' });
  await fx.waitFor(() => asked && inside(fx).loops.size === 0);
  inside(fx).busy.add(id);
  const text = JSON.stringify({ decision: 'ask', reason: '사람이 볼 일' });
  judging.resolve({ text, structured: JSON.parse(text) });
  await fx.waitFor(() => inside(fx).calls.size === 0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  inside(fx).busy.delete(id);
  const judgments = () => (fx.get(id).conductor?.log ?? []).filter((entry) => entry.kind === 'failure');
  assert.deepEqual(judgments(), [], 'the answer still waits');
  assert.equal(fx.engine.hasLiveWork(), true);

  await idle(fx);
  assert.deepEqual(judgments().map((entry) => entry.decision), ['ask']);
  const pause = fx.pause(id);
  assert.equal(pause.judging, undefined);
  assert.equal(pause.opinion?.reason, '사람이 볼 일');
});

test('a conductor judgment that fails stops being live work once the failure is recorded', async (t) => {
  const fx = setup(t, { defs: [conducted()] });
  const failing = deferred();
  let asked = false;
  const consult = inside(fx).consult.bind(fx.engine);
  inside(fx).consult = async (runId, nodeId, req) => {
    if (req.kind !== 'failure') return consult(runId, nodeId, req);
    asked = true;
    await failing.promise;
    throw new Error('지휘자 고장');
  };
  fx.agent.script = (_req, role) => (role === 'implement' ? { status: 'failed', text: null, error: '빌드 실패' } : undefined);
  const { id } = await fx.start({ defId: 'conducted' });
  await fx.waitFor(() => asked && inside(fx).loops.size === 0);
  assert.equal(fx.engine.hasLiveWork(), true);
  failing.resolve();
  await idle(fx);
  assert.deepEqual(fx.get(id).conductor!.log.filter((entry) => entry.kind === 'failure').map((entry) => entry.applied), ['failed']);
});

test('creating the worktree is live work', async (t) => {
  const fx = setup(t);
  const gate = deferred();
  fx.wt.createGate = gate.promise;
  const starting = fx.start();
  assert.equal(fx.engine.hasLiveWork(), true);

  gate.resolve();
  const { id } = await starting;
  await fx.pauseOf(id, 'chat');
  await idle(fx);
});
