// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { HubServer } from '../src/hub/server.js';

const PORT = 7967;
const TOKEN = 'permission-delivery-test';
const SHORT_MS = 30;
const NO_TIMEOUT_MS = 60_000;
let hub: HubServer;
let fromOption: number;

const setAckTimeout = (ms: number) => { (hub as any).permissionAckTimeoutMs = ms; };
const attempts = () => (hub as any).permissionAttempts as Map<string, any>;

before(async () => {
  hub = new HubServer(
    { hub: { host: '127.0.0.1', port: PORT, token: TOKEN }, notifications: { desktop: false, sound: false } } as any,
    { permissionAckTimeoutMs: SHORT_MS },
  );
  fromOption = (hub as any).permissionAckTimeoutMs;
  await hub.start();
});
// Only the attempts a test means to time out get the short timeout, so a busy PC cannot fail the others early.
beforeEach(() => setAckTimeout(NO_TIMEOUT_MS));
after(async () => { await hub.stop(); });

const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

async function until(what: string, done: () => boolean) {
  const end = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > end) assert.fail(`waited in vain: ${what}`);
    await pause();
  }
}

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
      await until(type, () => inbox.some((m) => m.type === type));
      return inbox.splice(inbox.findIndex((m) => m.type === type), 1)[0];
    },
    rest: (type: string) => inbox.filter((m) => m.type === type),
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      const closed = new Promise((resolve) => ws.once('close', resolve));
      ws.close();
      await closed;
    },
  };
  clients.add(client);
  ws.once('close', () => clients.delete(client));
  return client;
}

const settle = async () => { for (let i = 0; i < 2; i++) for (const c of [...clients]) await c.flush(); };

async function channel(id: string, extra: object = { permissionDelivery: true }) {
  const ch = await connect('/ws/channel');
  ch.send({ type: 'register', session: { id, name: id, status: 'idle', connectedAt: 0, lastActivity: 0, cwd: `/w/${id}`, channelEnabled: true, ...extra } });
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
  await until('no attempt outlives its session', () => attempts().size === 0);
});

function telegram() {
  const calls: string[] = [];
  const record = (name: string) => async (...args: string[]) => { calls.push([name, ...args].join(' ')); };
  const bot: any = {
    sendPermissionRequest: async () => {},
    hasOpenPermission: () => true,
    markPermissionSending: record('sending'),
    resolvePermissionRequest: record('end'),
    reopenPermissionRequest: record('reopen'),
    stopPolling: () => {},
  };
  (hub as any).telegramBot = bot;
  (hub as any).wireTelegram(bot);
  return { bot, calls };
}

const request = (sessionId: string, extra: object = {}) =>
  ({ type: 'permission_request', sessionId, requestId: 'r1', toolName: 'Bash', description: 'list', inputPreview: '{"command":"ls"}', timestamp: 1000, ...extra });
const verdict = (sessionId: string, behavior: 'allow' | 'deny') => ({ type: 'permission_response', sessionId, requestId: 'r1', behavior });
const dismiss = (sessionId: string) => ({ type: 'permission_dismiss', sessionId, requestId: 'r1' });
const delivery = (sessionId: string, attemptId: string | undefined, ok = true, reason?: string) =>
  ({ type: 'permission_delivery', sessionId, requestId: 'r1', attemptId, ok, reason });
const resolved = (sessionId: string) => ({ type: 'permission_resolved', sessionId, requestId: 'r1', state: 'resolved' });
const rejected = (sessionId: string, reason: string) => ({ type: 'permission_rejected', sessionId, requestId: 'r1', reason });

const TIMED_OUT = 'the session did not confirm the answer in time';
const MOVED = 'the session reconnected before it confirmed the answer';
const BUSY = 'the request is already being answered';

const listed = async () => (await (await dashboard()).next('permission_pending')).requests.map((r: any) => r.requestId);

async function open(id: string) {
  const { bot, calls } = telegram();
  const claude = await channel(id);
  claude.send(request(id));
  const a = await dashboard();
  const b = await dashboard();
  return { bot, calls, claude, a, b };
}

async function press(dash: Client, claude: Client, id: string, behavior: 'allow' | 'deny'): Promise<string> {
  dash.send(verdict(id, behavior));
  const sent = await claude.next('permission_response');
  assert.equal(sent.behavior, behavior);
  assert.equal(typeof sent.attemptId, 'string');
  return sent.attemptId;
}

async function pressAndTimeOut(dash: Client, claude: Client, id: string, behavior: 'allow' | 'deny'): Promise<string> {
  setAckTimeout(fromOption);
  const attemptId = await press(dash, claude, id, behavior);
  setAckTimeout(NO_TIMEOUT_MS);
  assert.deepEqual(await dash.next('permission_rejected'), rejected(id, TIMED_OUT));
  return attemptId;
}

test('a verdict is final only once the session confirms it', async () => {
  const { calls, claude, a, b } = await open('ok');
  const id = await press(a, claude, 'ok', 'allow');
  await settle();
  assert.deepEqual([...a.rest('permission_response'), ...b.rest('permission_response')], []);
  assert.deepEqual(await listed(), ['r1']);
  assert.deepEqual(calls, ['sending ok r1']);

  claude.send(delivery('ok', id));
  for (const dash of [a, b]) assert.deepEqual(await dash.next('permission_response'), verdict('ok', 'allow'));
  assert.deepEqual(await listed(), []);
  assert.deepEqual(calls, ['sending ok r1', 'end ok r1 allow dashboard']);
  assert.equal(attempts().size, 0);
});

test('a verdict the session could not take leaves the request open, and only the dashboard that pressed is told', async () => {
  const { calls, claude, a, b } = await open('fail');
  const first = await press(a, claude, 'fail', 'allow');
  claude.send(delivery('fail', first, false, 'transport closed'));
  assert.deepEqual(await a.next('permission_rejected'), rejected('fail', 'transport closed'));
  assert.deepEqual(await listed(), ['r1']);
  assert.deepEqual(b.rest('permission_rejected'), []);
  assert.deepEqual(calls, ['sending fail r1', 'reopen fail r1 transport closed']);

  const second = await press(b, claude, 'fail', 'deny');
  assert.notEqual(second, first);
  claude.send(delivery('fail', second));
  assert.equal((await a.next('permission_response')).behavior, 'deny');
  assert.equal(calls.at(-1), 'end fail r1 deny dashboard');
});

test('a verdict from Telegram that fails is told to Telegram alone', async () => {
  const { bot, calls, claude, a, b } = await open('tgfail');
  assert.equal(bot.onPermissionVerdict('tgfail', 'r1', 'deny'), 'sending');
  const { attemptId } = await claude.next('permission_response');
  claude.send(delivery('tgfail', attemptId, false, 'no'));
  await settle();
  assert.deepEqual([...a.rest('permission_rejected'), ...b.rest('permission_rejected')], []);
  assert.deepEqual(calls, ['sending tgfail r1', 'reopen tgfail r1 no']);

  assert.equal(bot.onPermissionVerdict('tgfail', 'r1', 'deny'), 'sending');
  claude.send(delivery('tgfail', (await claude.next('permission_response')).attemptId));
  await a.next('permission_response');
  assert.equal(calls.at(-1), 'end tgfail r1 deny telegram');
});

test('a late confirmation of a timed out verdict wins over the opposite one on its way', async () => {
  const { calls, claude, a } = await open('late');
  const allowed = await pressAndTimeOut(a, claude, 'late', 'allow');
  assert.equal(calls.at(-1), `reopen late r1 ${TIMED_OUT}`);
  const denied = await press(a, claude, 'late', 'deny');
  claude.send(delivery('late', allowed));
  assert.equal((await a.next('permission_response')).behavior, 'allow');
  assert.equal(calls.at(-1), 'end late r1 allow dashboard');
  assert.equal(attempts().size, 0);

  const told = calls.length;
  claude.send(delivery('late', denied));
  claude.send(delivery('late', allowed));
  await settle();
  for (const type of ['permission_response', 'permission_resolved', 'permission_rejected']) assert.deepEqual(a.rest(type), []);
  assert.equal(calls.length, told);
});

test('a late failure of a timed out verdict leaves the one on its way alone', async () => {
  const { calls, claude, a } = await open('latefail');
  const allowed = await pressAndTimeOut(a, claude, 'latefail', 'allow');
  const denied = await press(a, claude, 'latefail', 'deny');
  const told = calls.length;
  claude.send(delivery('latefail', allowed, false, 'no'));
  await settle();
  assert.deepEqual(a.rest('permission_rejected'), []);
  assert.equal(calls.length, told);
  claude.send(delivery('latefail', denied));
  assert.equal((await a.next('permission_response')).behavior, 'deny');
});

test('the failure of one dashboard never reaches another that pressed after it', async () => {
  const { claude, a, b } = await open('two');
  await pressAndTimeOut(a, claude, 'two', 'allow');
  const denied = await press(b, claude, 'two', 'deny');
  await settle();
  assert.deepEqual(b.rest('permission_rejected'), []);
  claude.send(delivery('two', denied, false, 'no'));
  assert.deepEqual(await b.next('permission_rejected'), rejected('two', 'no'));
  await settle();
  assert.deepEqual(a.rest('permission_rejected'), []);
});

test('a verdict unconfirmed when the session moves to a new connection fails, and its late confirmation still wins', async () => {
  const { calls, claude, a, b } = await open('move');
  const allowed = await press(a, claude, 'move', 'allow');
  const moved = await channel('move');
  assert.deepEqual(await a.next('permission_rejected'), rejected('move', MOVED));
  assert.equal(calls.at(-1), `reopen move r1 ${MOVED}`);
  assert.deepEqual(await listed(), ['r1']);
  await press(b, moved, 'move', 'deny');
  moved.send(delivery('move', allowed));
  assert.equal((await a.next('permission_response')).behavior, 'allow');
  assert.equal(calls.at(-1), 'end move r1 allow dashboard');
  assert.deepEqual(await listed(), []);
});

test('a confirmation lost with the old connection closes the request when it is sent again, without another verdict', async () => {
  const { bot, calls, claude, a } = await open('resent');
  assert.equal(bot.onPermissionVerdict('resent', 'r1', 'deny'), 'sending');
  const { attemptId } = await claude.next('permission_response');
  const moved = await channel('resent');
  moved.send(delivery('resent', attemptId));
  moved.send(delivery('resent', attemptId));
  assert.equal((await a.next('permission_response')).behavior, 'deny');
  await settle();
  assert.deepEqual(a.rest('permission_response'), []);
  assert.deepEqual(calls, ['sending resent r1', `reopen resent r1 ${MOVED}`, 'end resent r1 deny telegram']);
  assert.deepEqual(await listed(), []);
});

test('a session that disconnects expires a request whose verdict was on its way', async () => {
  const { calls, claude, a } = await open('gone');
  await press(a, claude, 'gone', 'allow');
  await claude.close();
  assert.equal((await a.next('permission_resolved')).state, 'expired');
  await settle();
  assert.deepEqual(a.rest('permission_rejected'), []);
  assert.deepEqual(calls, ['sending gone r1', 'end gone r1 expired']);
  assert.equal(attempts().size, 0);
});

test('a confirmation of an attempt the hub no longer knows ends the open request as handled', async () => {
  const { calls, claude, a } = await open('unknown');
  const forgotten = await press(a, claude, 'unknown', 'allow');
  await claude.close();
  await a.next('permission_resolved');
  const back = await channel('unknown');
  back.send(request('unknown', { restored: true }));
  await a.next('permission_request');
  await press(a, back, 'unknown', 'deny');
  back.send(delivery('unknown', forgotten));
  assert.deepEqual(await a.next('permission_resolved'), resolved('unknown'));
  assert.equal(calls.at(-1), 'end unknown r1 resolved');
  assert.equal(attempts().size, 0);
  back.send(request('unknown', { restored: true }));
  assert.deepEqual(await listed(), []);
});

test('a confirmation without an attempt id ends an open request as handled, but a failure without one changes nothing', async () => {
  const { claude, a } = await open('noid');
  claude.send(delivery('noid', undefined, false, 'no'));
  assert.deepEqual(await listed(), ['r1']);
  claude.send(delivery('noid', undefined));
  assert.deepEqual(await a.next('permission_resolved'), resolved('noid'));
});

test('an answer in the terminal ends a request whose verdict is on its way, and the confirmation after it changes nothing', async () => {
  const { calls, claude, a } = await open('term');
  const id = await press(a, claude, 'term', 'allow');
  claude.send(resolved('term'));
  assert.equal((await a.next('permission_resolved')).state, 'resolved');
  assert.equal(attempts().size, 0);
  claude.send(delivery('term', id));
  await settle();
  for (const type of ['permission_response', 'permission_resolved', 'permission_rejected']) assert.deepEqual(a.rest(type), []);
  assert.deepEqual(calls, ['sending term r1', 'end term r1 resolved']);
});

test('while a verdict from Telegram is on its way, a dashboard can neither answer nor dismiss', async () => {
  const { bot, calls, claude, a, b } = await open('busy');
  assert.equal(bot.onPermissionVerdict('busy', 'r1', 'allow'), 'sending');
  assert.equal(bot.onPermissionVerdict('busy', 'r1', 'deny'), 'rejected');
  a.send(verdict('busy', 'deny'));
  a.send(dismiss('busy'));
  await settle();
  assert.deepEqual(a.rest('permission_rejected'), [rejected('busy', BUSY), rejected('busy', BUSY)]);
  assert.deepEqual([...b.rest('permission_rejected'), ...b.rest('permission_resolved'), ...claude.rest('permission_dismissed')], []);
  assert.equal(claude.rest('permission_response').length, 1);
  assert.deepEqual(calls, ['sending busy r1']);
});

test('a dismissed request stays dismissed when a verdict for it fails, and takes the next one', async () => {
  const { calls, claude, a, b } = await open('dis');
  a.send(dismiss('dis'));
  await a.next('permission_resolved');
  const first = await press(b, claude, 'dis', 'allow');
  claude.send(delivery('dis', first, false, 'no'));
  assert.deepEqual(await b.next('permission_rejected'), rejected('dis', 'no'));
  assert.deepEqual(await listed(), []);
  assert.equal(calls.filter((c) => c === 'end dis r1 dismissed').length, 1);

  await press(b, claude, 'dis', 'deny');
  claude.send(delivery('dis', first));
  assert.equal((await a.next('permission_response')).behavior, 'allow');
  b.send(verdict('dis', 'deny'));
  assert.equal((await b.next('permission_rejected')).reason, 'the request was already answered');
});

test('a dismissed request forgets its verdicts when it ends any other way', async () => {
  const { claude, a, b } = await open('disend');
  const reopen = async () => {
    claude.send(request('disend'));
    await a.next('permission_request');
    a.send(dismiss('disend'));
    await a.next('permission_resolved');
  };
  const ends: Array<[string, (attemptId: string) => object]> = [
    ['an answer in the terminal', () => resolved('disend')],
    ['a new request with its id', () => request('disend')],
    ['an unknown confirmation', () => delivery('disend', 'forgotten')],
  ];
  await a.next('permission_pending');
  a.send(dismiss('disend'));
  await a.next('permission_resolved');
  for (const [name, end] of ends) {
    const id = await press(b, claude, 'disend', 'allow');
    claude.send(end(id));
    await claude.flush();
    assert.equal(attempts().size, 0, name);
    assert.deepEqual(b.rest('permission_rejected'), [], name);
    if (name === 'a new request with its id') {
      await a.next('permission_request');
      a.send(dismiss('disend'));
      await a.next('permission_resolved');
    } else await reopen();
  }
  await press(b, claude, 'disend', 'allow');
  await claude.close();
  await a.next('session_disconnected');
  assert.equal(attempts().size, 0);
  assert.deepEqual(b.rest('permission_rejected'), []);
});

test('an attempt that failed cannot be failed again by its late send error', async () => {
  const { claude, a, b } = await open('senderr');
  const live = (hub as any).channelSockets.get('senderr');
  let report: (err?: Error) => void = () => {};
  const send = live.send;
  live.send = (data: string, done: typeof report) => { report = done; send.call(live, data); };
  await press(a, claude, 'senderr', 'allow');
  delete live.send;
  report(new Error('write EPIPE'));
  assert.deepEqual(await a.next('permission_rejected'), rejected('senderr', 'write EPIPE'));
  const denied = await press(b, claude, 'senderr', 'deny');
  report(new Error('write EPIPE'));
  claude.send(delivery('senderr', denied));
  assert.equal((await b.next('permission_response')).behavior, 'deny');
  assert.deepEqual([...a.rest('permission_rejected'), ...b.rest('permission_rejected')], []);
});

test('a channel that does not confirm verdicts gets no attempt id, and its verdict is final at once', async () => {
  const { bot, calls } = telegram();
  const claude = await channel('old', {});
  claude.send(request('old'));
  await claude.flush();
  assert.equal(bot.onPermissionVerdict('old', 'r1', 'allow'), 'confirmed');
  assert.deepEqual(await claude.next('permission_response'), verdict('old', 'allow'));
  assert.deepEqual(calls, ['end old r1 allow telegram']);
  assert.equal(attempts().size, 0);
});

// Must stay last: it stops the hub the other tests share.
const REPLACED = 'a newer request replaced this one';
const askOf = async (dash: Client): Promise<string> => (await dash.next('permission_request')).askId;

test('a verdict pressed on an earlier request is not given to the new one with its id', async () => {
  const { claude, a } = await open('again');
  const old = (await a.next('permission_pending')).requests[0].askId;
  claude.send(request('again', { inputPreview: '{"command":"rm x"}' }));
  const current = await askOf(a);
  assert.notEqual(current, old);

  a.send({ ...verdict('again', 'allow'), askId: old });
  assert.deepEqual(await a.next('permission_rejected'), { ...rejected('again', REPLACED), askId: old });
  a.send({ ...dismiss('again'), askId: old });
  await settle();
  assert.deepEqual(claude.rest('permission_response'), []);
  assert.deepEqual(await listed(), ['r1']);

  a.send({ ...verdict('again', 'allow'), askId: current });
  assert.equal((await claude.next('permission_response')).behavior, 'allow');
});

test('a request the channel sends again keeps its askId', async () => {
  const { claude, a } = await open('same');
  const first = (await a.next('permission_pending')).requests[0].askId;
  await claude.close();
  const back = await channel('same');
  back.send(request('same', { restored: true }));
  assert.equal(await askOf(a), first);
});

test('stopping the hub leaves no attempt waiting', async () => {
  const { claude, a } = await open('stop');
  await press(a, claude, 'stop', 'allow');
  const { timer } = [...attempts().values()][0].sending;
  await hub.stop();
  assert.equal(attempts().size, 0);
  assert.equal(timer._destroyed, true);
});
