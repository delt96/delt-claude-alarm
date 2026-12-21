import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { HubServer } from '../src/hub/server.js';
import type { AgentLimits } from '../src/shared/types.js';

const PORT = 7976;
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const base = () => ({ claude: null, codex: null });
const newHub = (readGeminiLimits: () => Promise<AgentLimits | null>, geminiMinGapMs = 60_000) =>
  new HubServer({ hub: { host: '127.0.0.1', port: PORT, token: 't' } } as any, {
    readUsageLimits: base,
    readGeminiLimits,
    geminiMinGapMs,
  });

function connect(inbox: any[]): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/dashboard?token=t`);
    ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

async function hook(event: string, extra: Record<string, unknown> = {}): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/agy/hook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
    body: JSON.stringify({ event, conversationId: 'c1', ...extra }),
  });
  assert.equal(res.status, 200);
}

const limitsMsgs = (inbox: any[]) => inbox.filter((m) => m.type === 'usage_limits');
const A: AgentLimits = { fiveHour: { usedPercent: 10, resetsAt: null }, updatedAt: 1 };
const B: AgentLimits = { fiveHour: { usedPercent: 20, resetsAt: null }, updatedAt: 2 };

test('the hub reads gemini once at start and not again on its own', async () => {
  let calls = 0;
  const hub = newHub(async () => { calls++; return A; });
  await hub.start();
  try {
    const inbox: any[] = [];
    const d = await connect(inbox);
    await settle(300);
    assert.equal(calls, 1);
    assert.deepEqual(limitsMsgs(inbox).at(-1).limits.gemini, A);
    d.close();
  } finally {
    await hub.stop();
  }
});

test('SessionStart and a fully idle Stop read gemini and reach dashboards', async () => {
  let answer = A;
  let calls = 0;
  const hub = newHub(async () => { calls++; return answer; });
  await hub.start();
  try {
    await settle(50);
    const inbox: any[] = [];
    const d = await connect(inbox);
    answer = B;
    await hook('SessionStart');
    await settle();
    assert.equal(calls, 2);
    assert.deepEqual(limitsMsgs(inbox).at(-1).limits.gemini, B);
    await hook('Stop', { fullyIdle: true });
    await settle();
    assert.equal(calls, 3);
    d.close();
  } finally {
    await hub.stop();
  }
});

test('a Stop that is not fully idle does not read', async () => {
  let calls = 0;
  const hub = newHub(async () => { calls++; return A; });
  await hub.start();
  try {
    await settle(50);
    await hook('Stop', { fullyIdle: false });
    await hook('Stop');
    await settle();
    assert.equal(calls, 1);
  } finally {
    await hub.stop();
  }
});

test('PreInvocation reads only when the gap since the last read has passed', async () => {
  let calls = 0;
  const hub = newHub(async () => { calls++; return A; }, 300);
  await hub.start();
  try {
    await settle(50);
    await hook('PreInvocation');
    await settle(50);
    assert.equal(calls, 1, 'too soon after the start read');
    await settle(300);
    await hook('PreInvocation');
    await settle(50);
    assert.equal(calls, 2);
    await hook('PreInvocation');
    await settle(50);
    assert.equal(calls, 2, 'too soon after the previous read');
  } finally {
    await hub.stop();
  }
});

test('the second report of a hook, carrying agyPid, does not read again', async () => {
  let calls = 0;
  const hub = newHub(async () => { calls++; return A; });
  await hub.start();
  try {
    await settle(50);
    await hook('SessionStart', { agyPid: 4242 });
    await hook('Stop', { fullyIdle: true, agyPid: 4242 });
    await settle();
    assert.equal(calls, 1);
  } finally {
    await hub.stop();
  }
});

test('requests during a read run one at a time and fold into one more read', async () => {
  let running = 0;
  let max = 0;
  let calls = 0;
  const hub = newHub(async () => {
    calls++;
    max = Math.max(max, ++running);
    await settle(200);
    running--;
    return A;
  });
  await hub.start();
  try {
    await settle(20);
    await hook('SessionStart');
    await hook('Stop', { fullyIdle: true });
    await hook('SessionStart');
    await settle(600);
    assert.equal(max, 1);
    assert.equal(calls, 2);
  } finally {
    await hub.stop();
  }
});

test('a later null keeps the last gemini value', async () => {
  let answer: AgentLimits | null = A;
  const hub = newHub(async () => answer);
  await hub.start();
  try {
    await settle(50);
    answer = null;
    await hook('SessionStart');
    await settle();
    const inbox: any[] = [];
    const d = await connect(inbox);
    await settle();
    assert.deepEqual(limitsMsgs(inbox).at(-1).limits.gemini, A);
    d.close();
  } finally {
    await hub.stop();
  }
});

test('a failing reader leaves gemini null', async () => {
  const hub = newHub(async () => { throw new Error('boom'); });
  await hub.start();
  try {
    const inbox: any[] = [];
    const d = await connect(inbox);
    await hook('SessionStart');
    await settle(200);
    assert.equal(limitsMsgs(inbox).at(-1).limits.gemini, null);
    const res = await fetch(`http://127.0.0.1:${PORT}/api/status`, { headers: { Authorization: 'Bearer t' } });
    assert.equal(res.status, 200);
    d.close();
  } finally {
    await hub.stop();
  }
});

test('a read that ends after stop changes nothing', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  const hub = newHub(async () => { await settle(200); return A; });
  await hub.start();
  await settle(20);
  const internals = hub as any;
  const broadcasts: unknown[] = [];
  const original = internals.broadcastToDashboards.bind(hub);
  internals.broadcastToDashboards = (msg: unknown) => { broadcasts.push(msg); original(msg); };
  await hub.stop();
  await settle(400);
  process.off('unhandledRejection', onUnhandled);
  assert.deepEqual(unhandled, []);
  assert.equal(internals.geminiLimits, null);
  assert.deepEqual(broadcasts, []);
});
