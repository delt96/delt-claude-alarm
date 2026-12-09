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
