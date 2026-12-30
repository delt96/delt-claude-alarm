// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, before, after, afterEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { HubServer } from '../src/hub/server.js';
import { TelegramBot } from '../src/hub/telegram.js';

const PORT = 7948;
const TOKEN = 'waiting-test';
let hub: HubServer;

before(async () => {
  hub = new HubServer({ hub: { host: '127.0.0.1', port: PORT, token: TOKEN }, notifications: { desktop: false, sound: false } } as any);
  await hub.start();
});
after(async () => { await hub.stop(); });

const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

type Client = Awaited<ReturnType<typeof connect>>;
const clients = new Set<Client>();

async function connect(path: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}?token=${TOKEN}`);
  const inbox: any[] = [];
  ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const client = {
    ws,
    send: (msg: object) => ws.send(JSON.stringify(msg)),
    // The hub answers a ping only after it handled everything sent before it.
    async flush() {
      let answered = false;
      ws.once('pong', () => { answered = true; });
      ws.ping();
      while (!answered && ws.readyState === WebSocket.OPEN) await pause();
    },
    async next(type: string): Promise<any> {
      const end = Date.now() + 5_000;
      for (;;) {
        const at = inbox.findIndex((m) => m.type === type);
        if (at >= 0) return inbox.splice(at, 1)[0];
        if (Date.now() > end) assert.fail(`no ${type} message`);
        await pause();
      }
    },
    rest: (type: string) => inbox.filter((m) => m.type === type),
    async close() {
      const closed = new Promise((resolve) => ws.once('close', resolve));
      ws.close();
      await closed;
    },
  };
  clients.add(client);
  // The hub drops the old connection of a session that registers on a new one.
  ws.once('close', () => clients.delete(client));
  return client;
}

const settle = async () => { for (let i = 0; i < 2; i++) for (const c of [...clients]) await c.flush(); };

const session = (id: string, extra: object = {}) =>
  ({ id, name: id, status: 'idle', connectedAt: 0, lastActivity: 0, cwd: `/w/${id}`, channelEnabled: true, ...extra });

async function channel(id: string, extra: object = {}) {
  const ch = await connect('/ws/channel');
  ch.send({ type: 'register', session: session(id, extra) });
  await ch.next('hub_info');
  return ch;
}

async function dashboard() {
  await settle();
  const dash = await connect('/ws/dashboard');
  await dash.flush();
  return dash;
}

afterEach(async () => {
  (hub as any).telegramBot = undefined;
  (hub as any).notifier.telegramBot = undefined;
  for (const c of [...clients]) await c.close();
});

function telegram() {
  const calls: string[] = [];
  const record = (name: string) => async (...args: unknown[]) => { calls.push([name, ...args.filter((a) => typeof a === 'string')].join(' ')); };
  const bot: any = Object.fromEntries(
    [
      'sendNotification', 'sendPermissionRequest', 'markPermissionSending', 'resolvePermissionRequest', 'reopenPermissionRequest',
      'sendChoiceRequest', 'resolveChoiceRequest', 'sendQuestion', 'resolveQuestion', 'reopenQuestion',
    ].map((name) => [name, record(name)]),
  );
  const open = new Set<string>();
  const { sendPermissionRequest, resolvePermissionRequest } = bot;
  bot.sendPermissionRequest = (sessionId: string, label: string, requestId: string, ...rest: unknown[]) => {
    open.add(`${sessionId} ${requestId}`);
    return sendPermissionRequest(sessionId, label, requestId, ...rest);
  };
  bot.resolvePermissionRequest = (sessionId: string, requestId: string, ...rest: unknown[]) => {
    open.delete(`${sessionId} ${requestId}`);
    return resolvePermissionRequest(sessionId, requestId, ...rest);
  };
  bot.hasOpenPermission = (sessionId: string, requestId: string) => open.has(`${sessionId} ${requestId}`);
  (hub as any).telegramBot = bot;
  (hub as any).wireTelegram(bot);
  return { bot, calls, open };
}

const request = (sessionId: string, requestId: string, extra: object = {}) =>
  ({ type: 'permission_request', sessionId, requestId, toolName: 'Bash', description: 'list', inputPreview: '{"command":"ls"}', timestamp: 1000, ...extra });
const choices = [{ id: '0', label: 'Allow once' }, { id: '1', label: 'Cancel task' }];

const questions = [{ id: 'q1', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }], allowOther: false }];
const ask = (sessionId: string, requestId: string) => ({ type: 'question', sessionId, requestId, questions, timestamp: 1 });
const answer = (sessionId: string, requestId: string) => ({ type: 'question_answer', sessionId, requestId, answers: { q1: 'Red' } });
const waiting = (sessionId: string) => ({ type: 'status', sessionId, status: 'waiting_input' });

const sentFor = (calls: string[], sessionId: string) => calls.filter((c) => c.startsWith(`sendPermissionRequest ${sessionId} `)).length;
const ended = (calls: string[]) => calls.filter((c) => c.startsWith('resolve'));
const allow = (sessionId: string, requestId: string) => ({ type: 'permission_response', sessionId, requestId, behavior: 'allow' });

const listed = async () => (await (await dashboard()).next('permission_pending')).requests.map((r: any) => r.requestId);
const statusNow = (id: string) => (hub as any).sessions.get(id)?.status;

test('a Claude permission request survives a reload and leaves every dashboard once answered', async () => {
  const claude = await channel('s1');
  claude.send({ type: 'permission_request', sessionId: 's1', requestId: 'r1', toolName: 'Bash', description: 'list', inputPreview: '{"command":"ls"}', timestamp: 1000 });
  const a = await dashboard();
  const b = await dashboard();
  assert.deepEqual((await b.next('permission_pending')).requests.map((r: any) => [r.requestId, r.timestamp]), [['r1', 1000]]);
  a.send({ type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow' });
  assert.equal((await claude.next('permission_response')).behavior, 'allow');
  assert.equal((await b.next('permission_response')).behavior, 'allow');
  assert.deepEqual((await (await dashboard()).next('permission_pending')).requests, []);
});

test('Claude and Codex requests share one list, and only Codex ones carry choices', async () => {
  const claude = await channel('mix-claude');
  const codex = await channel('codex:mix', { agentKind: 'codex' });
  claude.send(request('mix-claude', 'r1'));
  await claude.flush();
  codex.send(request('codex:mix', 'r2', { choices }));
  const { requests } = await (await dashboard()).next('permission_pending');
  const { type: _type, ...shown } = request('mix-claude', 'r1');
  assert.deepEqual(requests.map(({ askId, ...rest }: any) => rest), [shown, { ...shown, sessionId: 'codex:mix', requestId: 'r2', choices }]);
});

test('an answer from Telegram clears the request everywhere too', async () => {
  const { bot } = telegram();
  const claude = await channel('tg1');
  const dash = await dashboard();
  claude.send(request('tg1', 'r1'));
  assert.deepEqual(await listed(), ['r1']);
  bot.onPermissionVerdict('tg1', 'r1', 'deny');
  assert.equal((await claude.next('permission_response')).behavior, 'deny');
  assert.deepEqual(await dash.next('permission_response'), { type: 'permission_response', sessionId: 'tg1', requestId: 'r1', behavior: 'deny' });
  assert.deepEqual(await listed(), []);
});

test('when two dashboards answer at once, the first answer is the one every dashboard shows', async () => {
  const claude = await channel('two');
  claude.send(request('two', 'r1'));
  const a = await dashboard();
  const b = await dashboard();
  a.send({ type: 'permission_response', sessionId: 'two', requestId: 'r1', behavior: 'allow' });
  await a.flush();
  b.send({ type: 'permission_response', sessionId: 'two', requestId: 'r1', behavior: 'deny' });
  await settle();
  assert.deepEqual(claude.rest('permission_response').map((m) => m.behavior), ['allow']);
  for (const dash of [a, b]) assert.deepEqual(dash.rest('permission_response').map((m) => m.behavior), ['allow']);
});

test('an answer that cannot reach the session leaves the request in the list', async () => {
  const { bot } = telegram();
  const claude = await channel('lost');
  claude.send(request('lost', 'r1'));
  const dash = await dashboard();
  const sockets = (hub as any).channelSockets as Map<string, unknown>;
  const live = sockets.get('lost');
  sockets.set('lost', { readyState: WebSocket.CLOSING });
  try {
    dash.send({ type: 'permission_response', sessionId: 'lost', requestId: 'r1', behavior: 'allow' });
    await dash.flush();
    bot.onPermissionVerdict('lost', 'r1', 'allow');
    await settle();
  } finally {
    sockets.set('lost', live);
  }
  assert.deepEqual(claude.rest('permission_response'), []);
  assert.deepEqual(dash.rest('permission_response'), []);
  assert.deepEqual(await listed(), ['r1']);
});

test('a Claude request answered in the terminal leaves the dashboards, and a late answer changes nothing there', async () => {
  const { bot } = telegram();
  const claude = await channel('term');
  const dash = await dashboard();
  claude.send(request('term', 'r1'));
  claude.send({ type: 'permission_resolved', sessionId: 'term', requestId: 'r1', state: 'resolved' });
  assert.deepEqual(await dash.next('permission_resolved'), { type: 'permission_resolved', sessionId: 'term', requestId: 'r1', state: 'resolved' });
  assert.deepEqual(await listed(), []);
  assert.equal(bot.onPermissionVerdict('term', 'r1', 'allow'), 'rejected');
  await settle();
  assert.deepEqual(dash.rest('permission_response'), []);
  assert.deepEqual(claude.rest('permission_response'), []);
});

test('Telegram is told once how each Claude request ended', async () => {
  const { bot, calls } = telegram();
  const claude = await channel('ends');
  const dash = await dashboard();
  for (const id of ['by-dash', 'by-tg', 'by-term', 'by-dismiss', 'by-close']) claude.send(request('ends', id));
  await claude.flush();
  assert.equal(bot.hasOpenPermission('ends', 'by-dash'), true);
  dash.send(allow('ends', 'by-dash'));
  await dash.flush();
  assert.equal(bot.onPermissionVerdict('ends', 'by-tg', 'deny'), 'confirmed');
  claude.send({ type: 'permission_resolved', sessionId: 'ends', requestId: 'by-term', state: 'resolved' });
  await claude.flush();
  dash.send({ type: 'permission_dismiss', sessionId: 'ends', requestId: 'by-dismiss' });
  await dash.flush();
  await claude.close();
  await dash.next('session_disconnected');
  assert.deepEqual(ended(calls), [
    'resolvePermissionRequest ends by-dash allow dashboard',
    'resolvePermissionRequest ends by-tg deny telegram',
    'resolvePermissionRequest ends by-term resolved',
    'resolvePermissionRequest ends by-dismiss dismissed',
    'resolvePermissionRequest ends by-close expired',
  ]);
});

test('deleting a session tells Telegram its requests expired, each through the message it was sent as', async () => {
  const { calls } = telegram();
  const claude = await channel('del');
  const codex = await channel('codex:del', { agentKind: 'codex' });
  claude.send(request('del', 'r1'));
  codex.send(request('codex:del', 'r2', { choices }));
  await settle();
  for (const id of ['del', 'codex:del']) {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/sessions/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
  }
  assert.deepEqual(ended(calls), ['resolvePermissionRequest del r1 expired', 'resolveChoiceRequest codex:del r2 expired']);
});

test('a terminal answer whose report was lost with the old connection closes the request when it is reported again', async () => {
  const { bot, calls } = telegram();
  const first = await channel('relost');
  first.send(request('relost', 'r1'));
  const dash = await dashboard();
  const second = await channel('relost');
  assert.deepEqual(await listed(), ['r1']);
  const report = { type: 'permission_resolved', sessionId: 'relost', requestId: 'r1', state: 'resolved' };
  second.send(report);
  second.send(report);
  await settle();
  assert.deepEqual(dash.rest('permission_resolved'), [report]);
  assert.deepEqual(ended(calls), ['resolvePermissionRequest relost r1 resolved']);
  assert.equal(bot.onPermissionVerdict('relost', 'r1', 'allow'), 'rejected');
});

test('only the dashboard that pressed is told that its verdict was refused, and why', async () => {
  const claude = await channel('refuse');
  const codex = await channel('codex:refuse', { agentKind: 'codex' });
  claude.send(request('refuse', 'r1'));
  codex.send(request('codex:refuse', 'r2', { choices }));
  const a = await dashboard();
  const b = await dashboard();
  a.send(allow('refuse', 'r1'));
  await a.flush();
  b.send(allow('refuse', 'r1'));
  b.send(allow('refuse', 'unknown'));
  b.send(allow('nobody', 'r1'));
  b.send(allow('codex:refuse', 'r2'));
  b.send(allow('codex:refuse', 'unknown'));
  b.send({ type: 'permission_response', sessionId: 'codex:refuse', requestId: 'r2', choiceId: '7' });
  await settle();
  assert.deepEqual(b.rest('permission_rejected'), [
    { type: 'permission_rejected', sessionId: 'refuse', requestId: 'r1', reason: 'the request was already answered' },
    { type: 'permission_rejected', sessionId: 'refuse', requestId: 'unknown', reason: 'the request is no longer open' },
    { type: 'permission_rejected', sessionId: 'nobody', requestId: 'r1', reason: 'the session is not connected' },
  ]);
  assert.deepEqual(a.rest('permission_rejected'), []);
  assert.deepEqual(claude.rest('permission_response').map((m) => m.requestId), ['r1']);
  assert.deepEqual(codex.rest('permission_response'), []);
});

test('a dismissed request takes one more verdict, also after its session moved to a new connection', async () => {
  const { bot, calls } = telegram();
  const first = await channel('dismove');
  for (const id of ['r1', 'r2', 'ended']) first.send(request('dismove', id));
  const dash = await dashboard();
  for (const id of ['r1', 'r2', 'ended']) dash.send({ type: 'permission_dismiss', sessionId: 'dismove', requestId: id });
  await dash.flush();
  assert.equal(bot.onPermissionVerdict('dismove', 'r1', 'deny'), 'confirmed');
  assert.equal(bot.onPermissionVerdict('dismove', 'r1', 'allow'), 'rejected');
  assert.equal((await first.next('permission_response')).behavior, 'deny');
  first.send({ type: 'permission_resolved', sessionId: 'dismove', requestId: 'ended', state: 'resolved' });
  await first.flush();

  const second = await channel('dismove');
  assert.equal(bot.onPermissionVerdict('dismove', 'ended', 'allow'), 'rejected');
  dash.send(allow('dismove', 'r2'));
  dash.send(allow('dismove', 'r2'));
  await settle();
  assert.deepEqual(second.rest('permission_response').map((m) => m.requestId), ['r2']);
  assert.equal(dash.rest('permission_rejected').length, 1);
  assert.equal(calls.filter((c) => c === 'resolvePermissionRequest dismove r2 allow dashboard').length, 1);
});

test('a new request with the id of a dismissed one starts over', async () => {
  const { bot } = telegram();
  const claude = await channel('reuse');
  const dash = await dashboard();
  claude.send(request('reuse', 'r1'));
  await claude.flush();
  dash.send({ type: 'permission_dismiss', sessionId: 'reuse', requestId: 'r1' });
  await dash.flush();
  claude.send(request('reuse', 'r1'));
  assert.deepEqual(await listed(), ['r1']);
  assert.equal((hub as any).dismissedOn((hub as any).channelSockets.get('reuse')).has('r1'), false);
  assert.equal(bot.onPermissionVerdict('reuse', 'r1', 'allow'), 'confirmed');
  assert.deepEqual(await listed(), []);
});

test('dismissing sends the session no answer, tells it the request is gone and keeps the answer usable', async () => {
  const claude = await channel('dis');
  const codex = await channel('codex:dis', { agentKind: 'codex' });
  claude.send(request('dis', 'r1'));
  codex.send(request('codex:dis', 'r2', { choices }));
  const a = await dashboard();
  const b = await dashboard();
  a.send({ type: 'permission_dismiss', sessionId: 'dis', requestId: 'r1' });
  for (const dash of [a, b]) {
    assert.deepEqual(await dash.next('permission_resolved'), { type: 'permission_resolved', sessionId: 'dis', requestId: 'r1', state: 'dismissed' });
  }
  a.send({ type: 'permission_dismiss', sessionId: 'codex:dis', requestId: 'r2' });
  a.send({ type: 'permission_dismiss', sessionId: 'dis', requestId: 'r1' });
  assert.deepEqual(await claude.next('permission_dismissed'), { type: 'permission_dismissed', sessionId: 'dis', requestId: 'r1' });
  await settle();
  for (const c of [claude, codex]) assert.deepEqual([...c.rest('permission_response'), ...c.rest('permission_resolved')], []);
  assert.deepEqual([...claude.rest('permission_dismissed'), ...codex.rest('permission_dismissed')], []);
  for (const dash of [a, b]) assert.deepEqual(dash.rest('permission_resolved'), []);
  assert.deepEqual(await listed(), ['r2']);

  a.send({ type: 'permission_response', sessionId: 'dis', requestId: 'r1', behavior: 'allow' });
  assert.equal((await claude.next('permission_response')).behavior, 'allow');
  assert.equal((await b.next('permission_response')).behavior, 'allow');
});

test('a session that disconnects expires its Claude requests', async () => {
  const claude = await channel('gone');
  claude.send(request('gone', 'r1'));
  const dash = await dashboard();
  await claude.close();
  assert.deepEqual(await dash.next('permission_resolved'), { type: 'permission_resolved', sessionId: 'gone', requestId: 'r1', state: 'expired' });
  assert.deepEqual(await listed(), []);
});

test('a request sent again is not announced twice', async () => {
  const { calls } = telegram();
  const claude = await channel('again');
  const dash = await dashboard();
  claude.send(request('again', 'r1', { restored: true }));
  claude.send(request('again', 'r1', { restored: true }));
  await settle();
  assert.deepEqual(dash.rest('permission_request').map(({ askId, ...rest }) => rest), [request('again', 'r1', { restored: true })]);
  assert.equal(sentFor(calls, 'again'), 1);
  const { requests } = await (await dashboard()).next('permission_pending');
  assert.deepEqual(requests.map((r: any) => [r.requestId, 'restored' in r]), [['r1', false]]);
});

test('a request that expired with the connection comes back when the session sends it again', async () => {
  const { calls } = telegram();
  const first = await channel('back');
  first.send(request('back', 'r1'));
  const dash = await dashboard();
  await first.close();
  assert.equal((await dash.next('permission_resolved')).state, 'expired');
  const second = await channel('back');
  second.send(request('back', 'r1', { restored: true }));
  assert.equal((await dash.next('permission_request')).restored, true);
  assert.deepEqual(await listed(), ['r1']);
  assert.equal(sentFor(calls, 'back'), 2);
});

test('a request sent again after its session moved goes to Telegram only when the bot no longer has it', async () => {
  const { calls, open } = telegram();
  const first = await channel('tgmove');
  first.send(request('tgmove', 'r1'));
  const dash = await dashboard();
  const second = await channel('tgmove');
  second.send(request('tgmove', 'r1', { restored: true }));
  await second.flush();
  assert.equal(sentFor(calls, 'tgmove'), 1);

  open.clear();
  second.send(request('tgmove', 'r1', { restored: true }));
  second.send(request('tgmove', 'r1', { restored: true }));
  await settle();
  assert.equal(sentFor(calls, 'tgmove'), 2);
  assert.deepEqual(dash.rest('permission_request'), []);
  assert.deepEqual(await listed(), ['r1']);
});

test('a dismissed request sent again on a new connection stays away, tells the session so and still takes a verdict', async () => {
  const { calls } = telegram();
  const first = await channel('disagain');
  first.send(request('disagain', 'r1'));
  const dash = await dashboard();
  dash.send({ type: 'permission_dismiss', sessionId: 'disagain', requestId: 'r1' });
  await dash.next('permission_resolved');
  const second = await channel('disagain');
  await settle();
  assert.deepEqual(second.rest('permission_dismissed'), []);

  for (let i = 0; i < 2; i++) {
    second.send(request('disagain', 'r1', { restored: true }));
    assert.deepEqual(await second.next('permission_dismissed'), { type: 'permission_dismissed', sessionId: 'disagain', requestId: 'r1' });
  }
  await settle();
  assert.deepEqual([...dash.rest('permission_request'), ...dash.rest('permission_resolved')], []);
  assert.deepEqual(await listed(), []);
  assert.equal(sentFor(calls, 'disagain'), 1);
  assert.deepEqual(ended(calls), ['resolvePermissionRequest disagain r1 dismissed']);

  dash.send(allow('disagain', 'r1'));
  assert.equal((await second.next('permission_response')).behavior, 'allow');
  assert.equal((await dash.next('permission_response')).behavior, 'allow');
});

test('Codex choices sent again reach the dashboards but not Telegram', async () => {
  const { calls } = telegram();
  const codex = await channel('codex:again', { agentKind: 'codex' });
  const dash = await dashboard();
  codex.send(request('codex:again', 'r1', { choices, restored: true }));
  codex.send(request('codex:again', 'r1', { choices, restored: true }));
  await settle();
  assert.equal(dash.rest('permission_request').length, 1);
  assert.deepEqual(calls, []);
});

test('a request stays listed while its session moves to a new connection, and an answer lost with the old one can be given again', async () => {
  const first = await channel('move');
  first.send(request('move', 'kept'));
  first.send(request('move', 'lost'));
  const dash = await dashboard();
  dash.send({ type: 'permission_response', sessionId: 'move', requestId: 'lost', behavior: 'allow' });
  await dash.next('permission_response');
  const second = await channel('move');
  assert.deepEqual(await listed(), ['kept']);
  second.send(request('move', 'kept', { restored: true }));
  second.send(request('move', 'lost', { restored: true }));
  assert.equal((await dash.next('permission_request')).requestId, 'lost');
  await settle();
  assert.deepEqual(dash.rest('permission_request'), []);
  assert.deepEqual(dash.rest('permission_resolved'), []);
  dash.send({ type: 'permission_response', sessionId: 'move', requestId: 'lost', behavior: 'allow' });
  assert.equal((await second.next('permission_response')).requestId, 'lost');
  assert.equal((await dash.next('permission_response')).requestId, 'lost');
});

test('a request sent again that crosses its answer on the way does not come back', async () => {
  const { calls } = telegram();
  const claude = await channel('cross');
  claude.send(request('cross', 'r1'));
  const dash = await dashboard();
  dash.send({ type: 'permission_response', sessionId: 'cross', requestId: 'r1', behavior: 'allow' });
  await dash.next('permission_response');
  claude.send(request('cross', 'r1', { restored: true }));
  await settle();
  assert.deepEqual(dash.rest('permission_request'), []);
  assert.deepEqual(await listed(), []);
  assert.equal(sentFor(calls, 'cross'), 1);

  claude.send(request('cross', 'r1'));
  assert.equal((await dash.next('permission_request')).requestId, 'r1');
  assert.deepEqual(await listed(), ['r1']);
  dash.send({ type: 'permission_response', sessionId: 'cross', requestId: 'r1', behavior: 'deny' });
  assert.equal((await dash.next('permission_response')).behavior, 'deny');
  assert.deepEqual(await listed(), []);
});

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const WAYS: Array<[name: string, act: (id: string, ch: Client, dash: Client, bot: any) => unknown]> = [
  ['a dashboard message', (id, _ch, dash) => dash.send({ type: 'message_to_session', sessionId: id, content: 'hi' })],
  ['a dashboard image', (id, _ch, dash) => dash.send({ type: 'image_upload', sessionId: id, imageData: PNG, mimeType: 'image/png' })],
  ['a Telegram message', (id, _ch, _dash, bot) => bot.onMessageToSession(id, 'hi')],
  ['a Telegram photo', (id, _ch, _dash, bot) => bot.onImageToSession(id, 'C:/x.png', 'image/png')],
  ['/api/send', async (id) => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: id, content: 'hi' }),
    });
    assert.equal(res.status, 200);
  }],
  ['typing in the terminal', (id, ch) => ch.send({ type: 'terminal_prompt', sessionId: id })],
];

test('a message, an image or typing in the terminal ends waiting_input', async () => {
  const { bot } = telegram();
  const claude = await channel('w');
  const codex = await channel('codex:w', { agentKind: 'codex', status: 'waiting_input' });
  const dash = await dashboard();
  for (const [name, act] of WAYS) {
    const from = Date.now();
    claude.send(waiting('w'));
    const asked = (await dash.next('session_updated')).session;
    assert.equal(asked.status, 'waiting_input', name);
    assert.ok(asked.waitingSince >= from && asked.waitingSince <= Date.now(), name);
    await act('w', claude, dash, bot);
    const resumed = (await dash.next('session_updated')).session;
    assert.equal(resumed.status, 'working', name);
    assert.equal('waitingSince' in resumed, false, name);

    await act('codex:w', codex, dash, bot);
    await settle();
    assert.deepEqual(dash.rest('session_updated'), [], name);
    assert.equal(statusNow('codex:w'), 'waiting_input', name);
  }
});

test('a session that is not waiting keeps its status when a message arrives', async () => {
  const claude = await channel('idle');
  const dash = await dashboard();
  dash.send({ type: 'message_to_session', sessionId: 'idle', content: 'hi' });
  await claude.next('message_to_session');
  await settle();
  assert.deepEqual(dash.rest('session_updated'), []);
  assert.equal(statusNow('idle'), 'idle');
});

test('typing in the terminal closes open questions but not one being answered', async () => {
  const claude = await channel('typed');
  const dash = await dashboard();
  claude.send(ask('typed', 'open-one'));
  claude.send(ask('typed', 'sending-one'));
  claude.send(waiting('typed'));
  await dash.next('session_updated');
  dash.send(answer('typed', 'sending-one'));
  await claude.next('question_answer');
  claude.send({ type: 'terminal_prompt', sessionId: 'typed' });
  await settle();
  assert.deepEqual(dash.rest('question_resolved'), [{ type: 'question_resolved', sessionId: 'typed', requestId: 'open-one', state: 'closed' }]);
  assert.equal(statusNow('typed'), 'waiting_input');
  claude.send({ type: 'question_delivery', sessionId: 'typed', requestId: 'sending-one', ok: true });
  assert.equal((await dash.next('session_updated')).session.status, 'working');
});

test('another connection cannot say that someone typed in this session', async () => {
  const claude = await channel('mine');
  const other = await channel('other');
  claude.send(waiting('mine'));
  await claude.flush();
  other.send({ type: 'terminal_prompt', sessionId: 'mine' });
  await settle();
  assert.equal(statusNow('mine'), 'waiting_input');
});

test('dismissing a question tells every dashboard and ends the wait once none is open', async () => {
  const claude = await channel('qd');
  const a = await dashboard();
  const b = await dashboard();
  for (const id of ['q-open', 'q-sending', 'q-last']) claude.send(ask('qd', id));
  claude.send(waiting('qd'));
  await a.next('session_updated');
  a.send(answer('qd', 'q-sending'));
  await claude.next('question_answer');

  a.send({ type: 'question_dismiss', sessionId: 'qd', requestId: 'q-sending' });
  a.send({ type: 'question_dismiss', sessionId: 'qd', requestId: 'q-open' });
  for (const dash of [a, b]) {
    assert.deepEqual(await dash.next('question_resolved'), { type: 'question_resolved', sessionId: 'qd', requestId: 'q-open', state: 'dismissed' });
  }
  claude.send({ type: 'question_delivery', sessionId: 'qd', requestId: 'q-sending', ok: true });
  assert.equal((await a.next('question_resolved')).state, 'answered');
  assert.equal(statusNow('qd'), 'waiting_input');

  a.send({ type: 'question_dismiss', sessionId: 'qd', requestId: 'q-last' });
  assert.equal((await a.next('session_updated')).session.status, 'working');
  await settle();
  assert.deepEqual([...claude.rest('question_answer'), ...claude.rest('question_dismiss'), ...claude.rest('question_resolved')], []);
});

test('Telegram marks a dismissed question as already answered', async (t) => {
  const edits: string[] = [];
  const real = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (!String(url).startsWith('https://api.telegram.org/')) return real(url, init);
    if (String(url).endsWith('/editMessageText')) edits.push(JSON.parse(String(init!.body)).text);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));
  });
  (hub as any).telegramBot = new TelegramBot({ botToken: 'x', chatId: '111', enabled: true });
  const claude = await channel('tgq');
  const dash = await dashboard();
  claude.send(ask('tgq', 'r1'));
  await dash.next('question');
  await settle();
  dash.send({ type: 'question_dismiss', sessionId: 'tgq', requestId: 'r1' });
  await dash.next('question_resolved');
  await settle();
  assert.equal(edits.length, 1);
  assert.match(edits[0], /Which color\?[^]*<i>Marked as already answered<\/i>$/);
});

test('registering again on another connection tells dashboards how long the session has been waiting', async () => {
  const first = await channel('codex:re', { agentKind: 'codex', status: 'waiting_input' });
  const dash = await dashboard();
  const since = (await dash.next('sessions_list')).sessions.find((s: any) => s.id === 'codex:re').waitingSince;
  assert.equal(typeof since, 'number');
  await pause();
  first.send({ type: 'register', session: session('codex:re', { agentKind: 'codex', status: 'waiting_input', title: 'New title' }) });
  const { title, waitingSince } = (await dash.next('session_updated')).session;
  assert.deepEqual([title, waitingSince], ['New title', since]);
  await channel('codex:re', { agentKind: 'codex', status: 'waiting_input' });
  assert.equal((await dash.next('session_updated')).session.waitingSince, since);
});

const BOT_TOKEN = '8662133800:AAH-not-a-real-token';

function telegramApi(t: TestContext) {
  const real = globalThis.fetch;
  const calls: { method: string; body: any }[] = [];
  t.mock.method(TelegramBot.prototype, 'startPolling', () => {});
  t.mock.method(globalThis, 'fetch', async (url: any, init?: any) => {
    if (!String(url).startsWith('https://api.telegram.org/')) return real(url, init);
    calls.push({ method: String(url).split('/').pop()!, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 100 + calls.length } }));
  });
  const save = async (chatId: string, botToken = BOT_TOKEN, enabled = true) => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/telegram`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ telegram: { botToken, chatId, enabled } }),
    });
    assert.equal(res.status, 200);
  };
  const of = (method: string) => calls.filter((c) => c.method === method).map((c) => c.body);
  const edited = async () => {
    const end = Date.now() + 5_000;
    while (of('editMessageText').length === 0) {
      if (Date.now() > end) assert.fail('no edit');
      await pause();
    }
    return of('editMessageText');
  };
  return { save, edited, sent: () => of('sendMessage') };
}

test('saving the Telegram settings unchanged keeps the messages of open requests', async (t) => {
  const { save, edited, sent } = telegramApi(t);
  await save('1');
  const claude = await channel('tg-same');
  claude.send(request('tg-same', 'r1'));
  const dash = await dashboard();
  assert.equal(sent().length, 1);
  const bot = (hub as any).telegramBot;

  await save('1');
  await save('1', `${BOT_TOKEN.slice(0, 8)}...`);
  await settle();
  assert.equal((hub as any).telegramBot, bot);
  assert.equal(bot.hasOpenPermission('tg-same', 'r1'), true);
  assert.equal(sent().length, 1);

  dash.send(allow('tg-same', 'r1'));
  const edits = await edited();
  assert.deepEqual(edits.map((e) => [e.chat_id, e.message_id]), [['1', 101]]);
  assert.match(edits[0].text, /✅/);
});

test('a bot with other settings gets the open Claude requests once', async (t) => {
  const { save, edited, sent } = telegramApi(t);
  await save('1');
  const claude = await channel('tg-moved');
  const codex = await channel('tg-moved-codex', { agentKind: 'codex' });
  claude.send(request('tg-moved', 'r1'));
  claude.send(request('tg-moved', 'r2'));
  claude.send(ask('tg-moved', 'q1'));
  codex.send(request('tg-moved-codex', 'c1', { choices }));
  const dash = await dashboard();
  dash.send(allow('tg-moved', 'r2'));
  await settle();
  const before = sent().length;
  assert.equal(before, 4);

  await save('2');
  await save('2');
  await settle();
  const again = sent().slice(before);
  assert.deepEqual(again.map((m) => m.chat_id), ['2']);
  assert.match(again[0].text, /tg-moved/);
  assert.equal((hub as any).telegramBot.hasOpenPermission('tg-moved', 'r1'), true);
  assert.deepEqual(dash.rest('permission_request'), []);

  dash.send(allow('tg-moved', 'r1'));
  const end = Date.now() + 5_000;
  while (!(await edited()).some((e) => e.chat_id === '2')) {
    if (Date.now() > end) assert.fail('the message of the new bot was not edited');
    await pause();
  }
});

for (const [name, chatId, enabled] of [['moved to another chat', '2', true], ['switched off', '1', false]] as const) {
  test(`the messages of open requests lose their buttons when Telegram is ${name}`, async (t) => {
    const { save, edited, sent } = telegramApi(t);
    await save('1');
    const id = `tg-left-${enabled}`;
    const claude = await channel(id);
    claude.send(request(id, 'r1'));
    const dash = await dashboard();
    assert.equal(sent().length, 1);

    await save(chatId, BOT_TOKEN, enabled);
    const edits = await edited();
    assert.deepEqual(edits.map((e) => [e.chat_id, e.message_id, e.reply_markup]), [['1', 101, undefined]]);
    assert.match(edits[0].text, /⌛/);
    await settle();
    assert.equal(sent().length, enabled ? 2 : 1);
    assert.deepEqual([dash.rest('permission_resolved'), dash.rest('permission_request')], [[], []]);
    assert.deepEqual(await listed(), ['r1']);
    dash.send(allow(id, 'r1'));
    assert.equal((await claude.next('permission_response')).behavior, 'allow');
  });
}

test('saving the Telegram settings does not wait for the old chat, where a refused edit is tried again', async (t) => {
  const { save, sent } = telegramApi(t);
  await save('1');
  const claude = await channel('tg-slow');
  claude.send(request('tg-slow', 'r1'));
  await settle();
  const old = (hub as any).telegramBot;
  let refuse = () => {};
  const api = globalThis.fetch;
  let edits = 0;
  t.mock.method(globalThis, 'fetch', (url: any, init?: any) => {
    if (!String(url).endsWith('/editMessageText')) return api(url, init);
    edits++;
    if (edits > 1) return Promise.resolve(new Response('{"ok":true,"result":true}'));
    return new Promise<Response>((resolve) => { refuse = () => resolve(new Response('{"ok":false}', { status: 500 })); });
  });
  await save('2');
  await settle();
  assert.deepEqual([edits, sent().map((m) => m.chat_id)], [1, ['1', '2']]);
  refuse();
  await settle();
  assert.deepEqual([edits, old.retryWaits.size], [1, 1]);
  for (const wake of [...old.retryWaits.keys()]) wake();
  await settle();
  assert.deepEqual([edits, old.retryWaits.size], [2, 0]);
});
