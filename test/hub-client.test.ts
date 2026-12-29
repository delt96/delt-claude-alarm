// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { HubServer } from '../src/hub/server.js';
import { HubClient } from '../src/channel/hub-client.js';
import { TerminalAnswers } from '../src/channel/terminal-answers.js';
import type { ChannelMessage } from '../src/shared/types.js';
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

function terminal(id: string) {
  const client = new HubClient(id, id, '127.0.0.1', PORT, TOKEN);
  const answers = new TerminalAnswers(client, id);
  let infos = 0;
  client.onMessage((m) => { if (m.type === 'hub_info') { infos++; answers.resend(); } });
  return {
    client,
    answers,
    // The hub answers a registration only after it handled everything sent before it.
    async flush() {
      const before = infos;
      if (client.isConnected()) client.reregister();
      else client.connect();
      await until(() => infos > before);
    },
    ask(requestId: string) {
      client.send({ type: 'question', sessionId: id, requestId, timestamp: Date.now(), questions: [{ id: 'q1', question: 'Which?', options: null, allowOther: true }] });
      client.send({ type: 'status', sessionId: id, status: 'waiting_input' });
    },
    atHub: () => ({
      status: (hub as any).sessions.get(id).status,
      questions: (hub as any).questions.forSession(id).map((q: any) => q.request.requestId),
    }),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test('a wait that starts right after the user typed is not taken for answered', async () => {
  for (const [name, first] of [['typed before', { promptedAt: 1000 }], ['never typed', {}]] as const) {
    const id = `late-${name}`;
    const s = terminal(id);
    try {
      await s.flush();
      s.answers.observe(first);
      const typedAt = Date.now();
      await tick();
      s.ask('q');
      s.answers.observe({ promptedAt: typedAt });
      await s.flush();
      assert.deepEqual(s.atHub(), { status: 'waiting_input', questions: ['q'] }, name);

      await tick();
      s.answers.observe({ promptedAt: Date.now() });
      await s.flush();
      assert.deepEqual(s.atHub(), { status: 'working', questions: [] }, name);

      const typedAgainAt = Date.now();
      await tick();
      s.client.send({ type: 'status', sessionId: id, status: 'waiting_input' });
      s.answers.observe({ promptedAt: typedAgainAt });
      await s.flush();
      assert.equal(s.atHub().status, 'waiting_input', name);
    } finally {
      s.client.disconnect();
    }
  }
});

test('a wait answered in the terminal while the hub was away does not come back with the queue', async (t) => {
  const id = 'away-answered';
  const s = terminal(id);
  const received = t.mock.method(hub as any, 'handleChannelMessage');
  s.answers.observe({ promptedAt: 1000 });
  s.client.send({ type: 'status', sessionId: id, status: 'working' });
  s.client.send({ type: 'reply', sessionId: id, content: 'one' });
  s.ask('q');
  s.client.send({ type: 'notify', sessionId: id, title: 'two', message: 'x' });
  await tick();
  s.answers.observe({ promptedAt: Date.now() });
  try {
    await s.flush();
    assert.deepEqual(s.atHub(), { status: 'working', questions: [] });
    await s.flush();
    const types = received.mock.calls.map((c) => (c.arguments as any[])[2].type);
    assert.deepEqual(types, ['register', 'status', 'reply', 'notify', 'register']);
  } finally {
    s.client.disconnect();
  }
});

test('a wait that is still open while the hub is away reaches it with the queue', async () => {
  const id = 'away-open';
  const s = terminal(id);
  s.answers.observe({ promptedAt: 1000 });
  const typedAt = Date.now();
  await tick();
  s.ask('q2');
  s.answers.observe({ promptedAt: typedAt });
  s.client.send({ type: 'question_delivery', sessionId: id, requestId: 'q1', ok: true });
  try {
    await s.flush();
    assert.deepEqual(s.atHub(), { status: 'waiting_input', questions: ['q2'] });
  } finally {
    s.client.disconnect();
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

interface FakeConnection { ws: WebSocket; openedAt: number; closedAt?: number; pings: number; got: any[] }

// A hub that answers a ping only the way the test says.
async function fakeHub(onPing: (ws: WebSocket) => void = () => {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong: false });
  await new Promise((resolve) => server.once('listening', resolve));
  const connections: FakeConnection[] = [];
  server.on('connection', (ws) => {
    const connection: FakeConnection = { ws, openedAt: Date.now(), pings: 0, got: [] };
    connections.push(connection);
    ws.on('message', (data) => { connection.got.push(JSON.parse(data.toString())); });
    ws.on('ping', () => { connection.pings++; onPing(ws); });
    ws.on('close', () => { connection.closedAt = Date.now(); });
  });
  return {
    connections,
    client: (id: string, pingIntervalMs?: number) =>
      new HubClient(id, id, '127.0.0.1', (server.address() as AddressInfo).port, undefined, undefined, undefined, pingIntervalMs),
    async stop() {
      for (const { ws } of connections) ws.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// Keeps messages of one type from being written on the client's current socket; the test reports the failure itself.
function holdWrites(client: HubClient, type: string): Array<(err: Error) => void> {
  const ws = (client as any).ws;
  const send = ws.send.bind(ws);
  const held: Array<(err: Error) => void> = [];
  ws.send = (data: string, callback: (err?: Error) => void) => {
    if (JSON.parse(data).type === type) held.push(callback);
    else send(data, callback);
  };
  return held;
}

const note = (title: string) => ({ type: 'notify', sessionId: 'w', title, message: '' }) as const;

test('a silent connection and one that fails to write are ended, and opened again after the usual wait', async () => {
  const silentHub = await fakeHub();
  const failingHub = await fakeHub();
  const silent = silentHub.client('silent', 100);
  const failing = failingHub.client('failing');
  const reopened = async (connections: FakeConnection[]) => {
    const again = await until(() => connections[1], 9000);
    assert.equal(again.openedAt - connections[0].closedAt! > 4000, true);
    return again;
  };
  const endsSilent = async () => {
    const first = await until(() => silentHub.connections[0]);
    await until(() => first.closedAt);
    // The first interval sends the only ping and the second one ends the connection.
    assert.equal(first.pings, 1);
    await until(() => (silent as any).watchTimer === null);
    assert.equal(silent.isConnected(), false);
    await reopened(silentHub.connections);
  };
  const endsFailing = async () => {
    await until(() => failing.isConnected());
    const held = holdWrites(failing, 'notify');
    assert.equal(failing.send(note('lost')), 'sent');
    assert.equal(failing.send(note('lost too')), 'sent');
    held[0](new Error('write failed'));
    assert.equal(failing.send(note('kept')), 'queued');
    await until(() => failingHub.connections[0].closedAt);
    const { got } = await reopened(failingHub.connections);
    await until(() => got.length === 2);
    assert.deepEqual(got.map((m) => m.title ?? m.type), ['register', 'kept']);

    held[1](new Error('write failed'));
    assert.equal(failing.isConnected(), true, 'a late failure of the old socket ended the new one');
  };
  try {
    silent.connect();
    failing.connect();
    await Promise.all([endsSilent(), endsFailing()]);
  } finally {
    silent.disconnect();
    failing.disconnect();
    await silentHub.stop();
    await failingHub.stop();
  }
});

test('a failed write of a registration or a queued message ends the connection too', async () => {
  const cases: Array<[string, string, (client: HubClient) => void]> = [
    ['register', 'register', () => {}],
    ['queue', 'notify', () => {}],
    ['reregister', 'register', (client) => client.reregister()],
  ];
  for (const [name, type, act] of cases) {
    const fake = await fakeHub();
    const client = fake.client(name);
    try {
      if (name === 'queue') client.send(note('queued'));
      client.connect();
      if (name === 'reregister') await until(() => client.isConnected());
      const held = holdWrites(client, type);
      act(client);
      await until(() => held.length === 1);
      assert.equal(client.isConnected(), true, name);
      held[0](new Error('write failed'));
      assert.equal(client.isConnected(), false, name);
      await until(() => fake.connections[0].closedAt);
    } finally {
      client.disconnect();
      await fake.stop();
    }
  }
});

test('a connection stays open while anything arrives on it', async () => {
  const answers: Array<[string, (ws: WebSocket) => void]> = [
    ['pong', (ws) => ws.pong()],
    ['ping', (ws) => ws.ping()],
    ['message', (ws) => ws.send(JSON.stringify({ type: 'hub_info', features: [] }))],
  ];
  await Promise.all(answers.map(async ([name, answer]) => {
    const fake = await fakeHub(answer);
    const client = fake.client(name, 250);
    client.connect();
    try {
      await until(() => fake.connections[0]?.pings >= 4, 9000);
      assert.equal(fake.connections[0].closedAt, undefined, name);
      assert.equal(client.isConnected(), true, name);
    } finally {
      client.disconnect();
      await fake.stop();
    }
  }));
});

test('the connection watch ends with disconnect and starts over with the next connection', async () => {
  const fake = await fakeHub((ws) => ws.pong());
  const client = fake.client('watch', 250);
  const timer = () => (client as any).watchTimer;
  client.connect();
  try {
    await until(() => client.isConnected());
    assert.equal(timer().hasRef(), false);
    client.disconnect();
    assert.equal(timer(), null);

    client.connect();
    await until(() => fake.connections[1]?.pings >= 3, 9000);
    assert.equal(fake.connections[0].pings, 0);
    assert.equal(client.isConnected(), true);
    client.disconnect();
    assert.equal(timer(), null);
    const { pings } = fake.connections[1];
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(fake.connections[1].pings, pings);
    assert.equal(fake.connections.length, 2);
  } finally {
    client.disconnect();
    await fake.stop();
  }
});

const own = { sessionId: 'w' } as const;
const verdictMessages = (requestId: string): ChannelMessage[] => [
  { type: 'permission_request', ...own, requestId, toolName: 'Bash', description: '', inputPreview: '' } as ChannelMessage,
  { type: 'permission_delivery', ...own, requestId, ok: true },
  { type: 'permission_resolved', ...own, requestId, state: 'resolved' },
];
const question: ChannelMessage = { type: 'question', ...own, requestId: 'q', timestamp: 0, questions: [{ id: 'q1', question: 'Which?', options: null, allowOther: true }] };

test('a full queue gives up other messages for permission ones and keeps the order of the rest', async () => {
  const fake = await fakeHub();
  const client = fake.client('w');
  const states: ChannelMessage[] = [
    { type: 'workflows', ...own, workflows: [] },
    { type: 'status', ...own, status: 'working' },
    { type: 'peer_name', ...own },
    { type: 'session_control', ...own, control: null },
    { type: 'context_tokens', ...own, tokens: 1 },
  ];
  const delivery: ChannelMessage = { type: 'question_delivery', ...own, requestId: 'q0', ok: true };
  const reply: ChannelMessage = { type: 'reply', ...own, content: 'r' };
  const filler = Array.from({ length: 87 }, (_, i) => verdictMessages(`old${i}`)[i % 3]);
  const kept = [...verdictMessages('first'), question, ...filler];
  const queued = [delivery, question, ...states, reply, ...kept];
  assert.equal(queued.length, 99);
  queued.push(note('last'));
  try {
    for (const msg of queued) assert.equal(client.send(msg), 'queued');
    assert.equal(client.send(reply), 'dropped');
    assert.equal(client.send(question), 'dropped');
    assert.equal(client.send(states[1]), 'dropped');

    const queue = () => (client as any).queue as ChannelMessage[];
    const arrived: ChannelMessage[] = [];
    const urgent = [...verdictMessages('a'), ...verdictMessages('b'), ...verdictMessages('c')];
    // The states go first, oldest first, then the rest in their order.
    const givenUp = [...states, delivery, reply, note('last')];
    for (const [i, gone] of givenUp.entries()) {
      assert.equal(client.send(urgent[i]), 'queued', gone.type);
      arrived.push(urgent[i]);
      const left = givenUp.slice(i + 1);
      const expected = [...queued.filter((m) => !givenUp.some((g) => g.type === m.type) || left.some((g) => g.type === m.type)), ...arrived];
      assert.deepEqual(queue(), expected, gone.type);
    }
    assert.equal(client.send(urgent[8]), 'dropped');

    client.connect();
    const got = await until(() => fake.connections[0]?.got.length === 101 && fake.connections[0].got);
    assert.deepEqual(got.slice(1), [question, ...kept, ...arrived]);
  } finally {
    client.disconnect();
    await fake.stop();
  }
});
