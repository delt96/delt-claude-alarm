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
  const { id } = await fx.start();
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
