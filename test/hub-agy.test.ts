import './isolate-home.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { HubServer } from '../src/hub/server.js';
import { AGY_NO_MESSAGES } from '../src/shared/constants.js';
import { until } from './helpers/fake-codex-daemon.js';

const PORT = 7977;
const TOKEN = 't';
const BASE = `http://127.0.0.1:${PORT}`;
let hub: HubServer;

before(async () => {
  hub = new HubServer({ hub: { host: '127.0.0.1', port: PORT, token: TOKEN }, notifications: { desktop: false, sound: false } } as any);
  await hub.start();
});
after(async () => { await hub.stop(); });

function open(path: string): Promise<{ ws: WebSocket; inbox: any[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}?token=${TOKEN}`);
    const inbox: any[] = [];
    ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve({ ws, inbox }));
    ws.on('error', reject);
  });
}

async function post(body: unknown, auth = true): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}/api/agy/hook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

const statusOf = (dash: { inbox: any[] }) => dash.inbox.filter((m) => m.type === 'session_updated' && m.session.id === 'agy-1').at(-1)?.session.status;
const settle = () => new Promise((r) => setTimeout(r, 150));

test('agy hooks bind to their session, drive status, notify errors and refuse messages', async () => {
  const dash = await open('/ws/dashboard');
  const korean = await open('/ws/dashboard');
  korean.ws.send(JSON.stringify({ type: 'dashboard_language', language: 'ko' }));
  const ch = await open('/ws/channel');
  ch.ws.send(JSON.stringify({
    type: 'register',
    session: { id: 'agy-1', name: 'agy-1', status: 'idle', connectedAt: 0, lastActivity: 0, cwd: 'C:\\w\\gemini', agentKind: 'agy', agyPid: 4242, channelEnabled: false },
  }));
  await until(() => hubHas());

  const ev = (event: string, extra: object = {}) => ({ event, conversationId: 'conv-1', ...extra });

  assert.deepEqual((await post(ev('PreInvocation'))).json, { needPid: true });
  const bound = await post(ev('PreInvocation', { agyPid: 4242 }));
  assert.deepEqual(bound.json, { ok: true });
  await until(() => statusOf(dash) === 'working');

  assert.deepEqual((await post(ev('Stop', { fullyIdle: false }))).json, { ok: true });
  await settle();
  assert.equal(statusOf(dash), 'working');
  await post(ev('Stop', { fullyIdle: true }));
  await until(() => statusOf(dash) === 'idle');

  await post(ev('Stop', { error: 'boom\nat x' }));
  const note = await until(() => dash.inbox.find((m) => m.type === 'notification' && m.sessionId === 'agy-1'));
  assert.equal(note.title, 'agy turn ended with an error');
  assert.equal(note.message, 'boom');
  assert.equal(note.level, 'warning');
  const translated = await until(() => korean.inbox.find((m) => m.type === 'notification' && m.sessionId === 'agy-1'));
  assert.deepEqual([translated.title, translated.message], ['agy가 오류로 멈췄습니다', 'boom']);
  korean.ws.close();

  assert.deepEqual((await post({ event: 'PreInvocation', conversationId: 'conv-2', agyPid: 999 })).json, { ok: false });
  assert.equal((await post(ev('Stop'), false)).status, 401);
  assert.equal((await post({ event: 'Nope', conversationId: 'conv-1' })).status, 400);

  const received: any[] = [];
  ch.ws.on('message', (d) => received.push(JSON.parse(d.toString())));
  dash.ws.send(JSON.stringify({ type: 'message_to_session', sessionId: 'agy-1', content: 'hi' }));
  const rejected = await until(() => dash.inbox.find((m) => m.type === 'message_rejected' && m.sessionId === 'agy-1'));
  assert.equal(rejected.reason, AGY_NO_MESSAGES);
  const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
  dash.ws.send(JSON.stringify({ type: 'image_upload', sessionId: 'agy-1', imageData: png, mimeType: 'image/png' }));
  const upload = await until(() => dash.inbox.find((m) => m.type === 'upload_rejected' && m.sessionId === 'agy-1'));
  assert.equal(upload.reason, AGY_NO_MESSAGES);
  const send = await fetch(`${BASE}/api/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ sessionId: 'agy-1', content: 'hi' }),
  });
  assert.equal(send.status, 409);
  assert.deepEqual(await send.json(), { error: AGY_NO_MESSAGES });
  await settle();
  assert.deepEqual(received.filter((m) => m.type === 'message_to_session' || m.type === 'image_to_session'), []);

  ch.ws.close();
  await until(async () => (await post(ev('PreInvocation'))).json.needPid === true);
  dash.ws.close();
});

function hubHas(): boolean {
  return (hub as any).sessions.get('agy-1') !== undefined;
}

async function agyChannel(id: string, agyPid: number, extra: object = {}) {
  const ch = await open('/ws/channel');
  const received: any[] = [];
  ch.ws.on('message', (d) => received.push(JSON.parse(d.toString())));
  ch.ws.send(JSON.stringify({
    type: 'register',
    session: { id, name: id, status: 'idle', connectedAt: 0, lastActivity: 0, cwd: `C:\\w\\${id}`, agentKind: 'agy', agyPid, channelEnabled: false, ...extra },
  }));
  await until(() => (hub as any).sessions.get(id) !== undefined);
  return { ...ch, received };
}

const hookFor = (conversationId: string, event: string, extra: object = {}) => ({ event, conversationId, ...extra });

test('question answers and session commands are refused to agy sessions', async () => {
  const dash = await open('/ws/dashboard');
  const ch = await agyChannel('agy-q', 5001);
  const questions = [{ id: 'q1', question: 'Which?', options: [{ label: 'A' }], allowOther: false }];
  ch.ws.send(JSON.stringify({ type: 'question', sessionId: 'agy-q', requestId: 'r1', questions, timestamp: 1 }));
  await until(() => dash.inbox.find((m) => m.type === 'question' && m.sessionId === 'agy-q'));

  dash.ws.send(JSON.stringify({ type: 'question_answer', sessionId: 'agy-q', requestId: 'r1', answers: { q1: 'A' } }));
  const rejected = await until(() => dash.inbox.find((m) => m.type === 'question_rejected' && m.sessionId === 'agy-q'));
  assert.equal(rejected.reason, AGY_NO_MESSAGES);

  dash.ws.send(JSON.stringify({ type: 'session_command', sessionId: 'agy-q', requestId: 'c1', kind: 'compact' }));
  const result = await until(() => dash.inbox.find((m) => m.type === 'session_command_result' && m.sessionId === 'agy-q'));
  assert.deepEqual([result.ok, result.reason], [false, AGY_NO_MESSAGES]);

  await settle();
  assert.deepEqual(ch.received.filter((m) => m.type === 'question_answer' || m.type === 'session_command'), []);
  ch.ws.close();
  dash.ws.close();
});

test('an error notice always reaches the dashboard but skips the notifier for quiet sessions', async (t) => {
  const notify = t.mock.method((hub as any).notifier, 'notifyWithSession', async () => {});
  const dash = await open('/ws/dashboard');
  const quiet = await agyChannel('agy-quiet', 5002, { quietNotices: true });
  const loud = await agyChannel('agy-loud', 5003);

  for (const [conv, pid] of [['conv-quiet', 5002], ['conv-loud', 5003]] as const) {
    assert.deepEqual((await post(hookFor(conv, 'Stop', { agyPid: pid, error: 'boom' }))).json, { ok: true });
  }
  for (const id of ['agy-quiet', 'agy-loud']) {
    await until(() => dash.inbox.find((m) => m.type === 'notification' && m.sessionId === id));
  }
  assert.deepEqual(notify.mock.calls.map((c) => c.arguments[0]), ['agy-loud']);
  assert.deepEqual(notify.mock.calls[0].arguments.slice(2), ['[agy · agy-loud] agy turn ended with an error', 'boom', 'warning']);
  quiet.ws.close();
  loud.ws.close();
  dash.ws.close();
});

test('removing a session with DELETE forgets its conversations', async () => {
  const first = await agyChannel('agy-del', 5004);
  assert.deepEqual((await post(hookFor('conv-del', 'PreInvocation', { agyPid: 5004 }))).json, { ok: true });
  const res = await fetch(`${BASE}/api/sessions/agy-del`, { method: 'DELETE', headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.status, 200);
  const second = await agyChannel('agy-del', 5005);
  assert.deepEqual((await post(hookFor('conv-del', 'PreInvocation'))).json, { needPid: true });
  first.ws.close();
  second.ws.close();
});
