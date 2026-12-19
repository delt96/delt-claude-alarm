import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { HubServer } from '../src/hub/server.js';
import type { AgentLimits } from '../src/shared/types.js';

const PORT = 7976;
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const base = () => ({ claude: null, codex: null });
const newHub = (readGeminiLimits: () => Promise<AgentLimits | null>) =>
  new HubServer({ hub: { host: '127.0.0.1', port: PORT, token: 't' } } as any, {
    readUsageLimits: base,
    readGeminiLimits,
    geminiIntervalMs: 50,
  });

function connect(inbox: any[]): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/dashboard?token=t`);
    ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

const limitsMsgs = (inbox: any[]) => inbox.filter((m) => m.type === 'usage_limits');
const A: AgentLimits = { fiveHour: { usedPercent: 10, resetsAt: null }, updatedAt: 1 };
const B: AgentLimits = { fiveHour: { usedPercent: 20, resetsAt: null }, updatedAt: 2 };

test('gemini limits reach dashboards and change only when the reader\'s answer changes', async () => {
  let answer = A;
  let calls = 0;
  const hub = newHub(async () => { calls++; return answer; });
  await hub.start();
  try {
    await settle(20);
    assert.ok(calls >= 1, 'reader called at start');
    const inbox: any[] = [];
    const d = await connect(inbox);
    await settle();
    assert.deepEqual(limitsMsgs(inbox)[0].limits.gemini, A);
    const before = limitsMsgs(inbox).length;
    await settle(200);
    assert.equal(limitsMsgs(inbox).length, before);
    answer = B;
    await settle(200);
    const last = limitsMsgs(inbox).at(-1);
    assert.deepEqual(last.limits.gemini, B);
    assert.equal(limitsMsgs(inbox).length, before + 1);
    d.close();
  } finally {
    await hub.stop();
  }
});

test('the timer asks for a poll and a later null keeps the last gemini value', async () => {
  const modes: unknown[] = [];
  let answer: AgentLimits | null = A;
  const hub = newHub(async (mode?: unknown) => { modes.push(mode); return answer; });
  await hub.start();
  try {
    await settle(20);
    answer = null;
    await settle(200);
    const inbox: any[] = [];
    const d = await connect(inbox);
    await settle();
    assert.deepEqual(limitsMsgs(inbox).at(-1).limits.gemini, A);
    assert.ok(modes.length >= 2);
    assert.ok(modes.every((m) => m === 'poll'));
    d.close();
  } finally {
    await hub.stop();
  }
});

test('a slow reader is not started twice', async () => {
  let running = 0;
  let max = 0;
  const hub = newHub(async () => {
    max = Math.max(max, ++running);
    await settle(300);
    running--;
    return A;
  });
  await hub.start();
  try {
    await settle(500);
    assert.equal(max, 1);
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
