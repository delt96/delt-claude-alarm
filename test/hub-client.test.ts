// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { HubServer } from '../src/hub/server.js';
import { HubClient } from '../src/channel/hub-client.js';
import { until } from './helpers/fake-codex-daemon.js';

const PORT = 7993;
const TOKEN = 'client-test';
const config = { hub: { host: '127.0.0.1', port: PORT, token: TOKEN }, notifications: { desktop: false, sound: false } } as any;
let hub: HubServer;

before(async () => { hub = new HubServer(config); await hub.start(); });
after(async () => { await hub.stop(); });

async function sessions(): Promise<any[]> {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/sessions`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  return ((await res.json()) as any).sessions;
}

async function sessionsOrEmpty(): Promise<any[]> {
  try { return await sessions(); } catch { return []; }
}

test('registration extras are sent and can be refreshed', async () => {
  let title = 'First';
  const client = new HubClient('x1', 'x1', '127.0.0.1', PORT, TOKEN, () => undefined, () => ({ agentKind: 'codex', title, cwd: 'C:\\w\\proj', status: 'working' }));
  client.connect();
  try {
    const first = await until(async () => (await sessions()).find((s) => s.id === 'x1'));
    assert.equal(first.agentKind, 'codex');
    assert.equal(first.displayName, 'First');
    assert.equal(first.cwd, 'C:\\w\\proj');
    assert.equal(first.status, 'working');
    title = 'Second';
    client.reregister();
    await until(async () => (await sessions()).find((s) => s.id === 'x1' && s.displayName === 'Second'));
  } finally {
    client.disconnect();
  }
});

test('registering again keeps the last status until something answers the session', async () => {
  const id = 'st1';
  const client = new HubClient(id, id, '127.0.0.1', PORT, TOKEN);
  const seen = () => (hub as any).sessions.get(id);
  // Sent on the channel socket directly, so the hub itself does not end the wait.
  const deliver = (msg: object) => (hub as any).channelSockets.get(id).send(JSON.stringify(msg));
  const got: any[] = [];
  client.onMessage((m) => { got.push(m); });
  const infos = () => got.filter((m) => m.type === 'hub_info').length;
  const again = async () => {
    const before = infos();
    client.reregister();
    await until(() => infos() > before);
    return seen();
  };
  client.connect();
  try {
    await until(() => infos() === 1);
    assert.equal(seen().status, 'idle');
    client.send({ type: 'status', sessionId: id, status: 'waiting_input' });
    const { status, waitingSince } = await again();
    assert.equal(status, 'waiting_input');
    assert.equal(typeof waitingSince, 'number');
    assert.equal((await again()).waitingSince, waitingSince);

    client.send({ type: 'question_delivery', sessionId: id, requestId: 'q', ok: false });
    deliver({ type: 'message_to_session', sessionId: 'someone-else', content: 'hi' });
    await until(() => got.some((m) => m.type === 'message_to_session'));
    assert.equal((await again()).status, 'waiting_input');

    const ways: Array<[string, () => void]> = [
      ['message', () => deliver({ type: 'message_to_session', sessionId: id, content: 'hi' })],
      ['image', () => deliver({ type: 'image_to_session', sessionId: id, imagePath: 'x.png', mimeType: 'image/png' })],
      ['answer', () => client.send({ type: 'question_delivery', sessionId: id, requestId: 'q', ok: true })],
      ['terminal', () => client.send({ type: 'terminal_prompt', sessionId: id })],
      ['away', () => client.endWaiting()],
    ];
    for (const [name, act] of ways) {
      client.send({ type: 'status', sessionId: id, status: 'waiting_input' });
      const count = got.length;
      act();
      if (name === 'message' || name === 'image') await until(() => got.length > count);
      assert.equal((await again()).status, 'working', name);
    }

    client.send({ type: 'status', sessionId: id, status: 'idle' });
    client.endWaiting();
    client.disconnect();
    client.connect();
    const before = infos();
    await until(() => infos() > before);
    assert.equal(seen().status, 'idle');
  } finally {
    client.disconnect();
  }
});

test('a registration with its own status is not changed by the statuses that were sent', async () => {
  const id = 'codex:st2';
  const client = new HubClient(id, id, '127.0.0.1', PORT, TOKEN, () => undefined, () => ({ agentKind: 'codex', status: 'idle' }));
  let infos = 0;
  client.onMessage((m) => { if (m.type === 'hub_info') infos++; });
  client.connect();
  try {
    await until(() => infos === 1);
    client.send({ type: 'status', sessionId: id, status: 'waiting_input' });
    client.reregister();
    await until(() => infos === 2);
    assert.equal((hub as any).sessions.get(id).status, 'idle');
  } finally {
    client.disconnect();
  }
});

test('disconnect does not schedule a reconnect', async () => {
  const client = new HubClient('x2', 'x2', '127.0.0.1', PORT, TOKEN);
  client.connect();
  await until(async () => (await sessions()).find((s) => s.id === 'x2'));
  client.disconnect();
  await until(async () => !(await sessions()).some((s) => s.id === 'x2'));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((client as any).reconnectTimer, null);
});

test('a hub restart re-registers the session with its extras', async () => {
  const client = new HubClient('x3', 'x3', '127.0.0.1', PORT, TOKEN, () => undefined, () => ({ title: 'Kept' }));
  client.connect();
  try {
    await until(async () => (await sessions()).find((s) => s.id === 'x3'));
    await hub.stop();
    hub = new HubServer(config);
    await hub.start();
    const back = await until(async () => (await sessionsOrEmpty()).find((s) => s.id === 'x3'), 9000);
    assert.equal(back.displayName, 'Kept');
  } finally {
    client.disconnect();
  }
});

test('reconnecting right after disconnect leaves no stale reconnect', async () => {
  const client = new HubClient('x4', 'x4', '127.0.0.1', PORT, TOKEN);
  client.connect();
  try {
    await until(async () => (await sessions()).find((s) => s.id === 'x4'));
    client.disconnect();
    client.connect();
    await until(async () => (await sessions()).find((s) => s.id === 'x4'));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((client as any).reconnectTimer, null);
    assert.equal((client as any).connected, true);
  } finally {
    client.disconnect();
  }
});

test('the hub tells the client it supports questions, and the client forgets it on disconnect', async () => {
  const client = new HubClient('x5', 'x5', '127.0.0.1', PORT, TOKEN);
  assert.equal(client.supports('questions'), false);
  client.connect();
  try {
    assert.equal(await client.waitForSupport('questions', 5000), true);
    assert.equal(client.supports('questions'), true);
    assert.equal(client.supports('time-travel'), false);
    assert.equal(await client.waitForSupport('time-travel', 5000), false);
  } finally {
    client.disconnect();
  }
  assert.equal(client.supports('questions'), false);
});

test('a hub that never says what it supports leaves questions unsupported once the wait runs out', async () => {
  (hub as any).sendHubInfo = () => {};
  const client = new HubClient('x6', 'x6', '127.0.0.1', PORT, TOKEN);
  client.connect();
  try {
    await until(async () => (await sessions()).find((s) => s.id === 'x6'));
    const started = Date.now();
    assert.equal(await client.waitForSupport('questions', 300), false);
    assert.equal(Date.now() - started >= 250, true);
    assert.equal(client.supports('questions'), false);
  } finally {
    client.disconnect();
    delete (hub as any).sendHubInfo;
  }
});

test('a hub that lists other features answers the wait at once with false', async () => {
  (hub as any).sendHubInfo = (ws: any) => ws.send(JSON.stringify({ type: 'hub_info', features: ['something-else'] }));
  const client = new HubClient('x7', 'x7', '127.0.0.1', PORT, TOKEN);
  client.connect();
  try {
    const started = Date.now();
    assert.equal(await client.waitForSupport('questions', 10000), false);
    assert.equal(Date.now() - started < 5000, true);
  } finally {
    client.disconnect();
    delete (hub as any).sendHubInfo;
  }
});

test('send reports whether a message went out, was queued, or was dropped because the queue is full', () => {
  const client = new HubClient('x9', 'x9', '127.0.0.1', PORT, TOKEN);
  const msg = { type: 'status', sessionId: 'x9', status: 'idle' } as const;
  for (let i = 0; i < 100; i++) assert.equal(client.send(msg), 'queued');
  assert.equal(client.send(msg), 'dropped');
});

test('after the hub token changes, a client given a token source reconnects with the new token', async () => {
  let token = TOKEN;
  const client = new HubClient('x9', 'x9', '127.0.0.1', PORT, () => token);
  client.connect();
  const renamed = { ...config, hub: { ...config.hub, token: 'client-test-new' } };
  try {
    await until(async () => (await sessionsOrEmpty()).find((s) => s.id === 'x9'), 9000);
    await hub.stop();
    hub = new HubServer(renamed);
    await hub.start();
    token = 'client-test-new';
    await until(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/api/sessions`, { headers: { Authorization: 'Bearer client-test-new' } });
        return ((await res.json()) as any).sessions.find((s: any) => s.id === 'x9');
      } catch { return undefined; }
    }, 9000);
  } finally {
    client.disconnect();
    await hub.stop();
    hub = new HubServer(config);
    await hub.start();
  }
});
