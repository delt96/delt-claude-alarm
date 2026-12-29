import './isolate-home.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PermissionRelay, normalizePermissionRequest } from '../src/channel/permission-relay.js';
import { until } from './helpers/fake-codex-daemon.js';

type Behavior = 'allow' | 'deny';

function setup({ held = false } = {}) {
  const notified: string[] = [];
  const answered: string[] = [];
  const sent: any[] = [];
  const settle: Array<(err?: unknown) => void> = [];
  const relay = new PermissionRelay('s1', {
    notify: (requestId, behavior) => {
      notified.push(`${requestId}:${behavior}`);
      if (!held) return Promise.resolve();
      return new Promise((resolve, reject) => settle.push((err) => (err ? reject(err) : resolve())));
    },
    answered: (requestId) => { answered.push(requestId); },
    send: (msg) => { sent.push(msg); },
  });
  const verdict = (requestId: string, behavior: Behavior, attemptId?: string) =>
    relay.relayPermissionVerdict({ type: 'permission_response', sessionId: 's1', requestId, behavior, ...(attemptId ? { attemptId } : {}) });
  return { relay, notified, answered, sent, settle, verdict };
}

const delivered = (requestId: string, attemptId?: string) =>
  ({ type: 'permission_delivery', sessionId: 's1', requestId, ...(attemptId ? { attemptId } : {}), ok: true });
const failed = (requestId: string, attemptId: string, reason: string) =>
  ({ type: 'permission_delivery', sessionId: 's1', requestId, attemptId, ok: false, reason });
const tick = () => new Promise((r) => setImmediate(r));

test('a missing or null field of a request reads as empty text, and any other value as JSON', () => {
  const base = { request_id: 'r1', tool_name: 'Bash' };
  assert.deepEqual(normalizePermissionRequest(base), { ...base, description: '', input_preview: '' });
  assert.deepEqual(normalizePermissionRequest({ ...base, description: null, input_preview: null }), { ...base, description: '', input_preview: '' });
  assert.deepEqual(
    normalizePermissionRequest({ ...base, description: 7, input_preview: { command: 'ls' } }),
    { ...base, description: '7', input_preview: '{"command":"ls"}' },
  );
  assert.deepEqual(normalizePermissionRequest({ ...base, description: 'list', input_preview: '{}' }), { ...base, description: 'list', input_preview: '{}' });
});

test('a verdict that reached the session is confirmed with its attempt', async () => {
  const { relay, notified, answered, sent, verdict } = setup();
  relay.requested('r1');
  await verdict('r1', 'allow', 'a1');
  assert.deepEqual(notified, ['r1:allow']);
  assert.deepEqual(answered, ['r1']);
  assert.deepEqual(sent, [delivered('r1', 'a1')]);
});

test('a verdict that failed is reported with its attempt and the reason, and the request stays open', async () => {
  const { answered, sent, settle, verdict } = setup({ held: true });
  const first = verdict('r1', 'allow', 'a1');
  await tick();
  settle[0](new Error('Not connected'));
  await first;
  const second = verdict('r1', 'allow', 'a2');
  await tick();
  settle[1]('gone');
  await second;
  assert.deepEqual(answered, []);
  assert.deepEqual(sent, [failed('r1', 'a1', 'Not connected'), failed('r1', 'a2', 'gone')]);
});

test('an older hub sends no attempt: the field is left out, and a second verdict is still held back', async () => {
  const { notified, sent, verdict } = setup();
  await verdict('r1', 'allow');
  await verdict('r1', 'deny');
  assert.deepEqual(notified, ['r1:allow']);
  assert.deepEqual(sent, [delivered('r1'), delivered('r1')]);
  assert.equal('attemptId' in sent[0], false);
  assert.equal('attemptId' in sent[1], false);
});

test('a second verdict is answered with the first attempt and does not reach the session', async () => {
  const { notified, answered, sent, verdict } = setup();
  await verdict('r1', 'allow', 'a1');
  await verdict('r1', 'deny', 'a2');
  assert.deepEqual(notified, ['r1:allow']);
  assert.deepEqual(answered, ['r1']);
  assert.deepEqual(sent, [delivered('r1', 'a1'), delivered('r1', 'a1')]);
});

test('a verdict that comes while the first is on its way waits for it', async () => {
  const { notified, sent, settle, verdict } = setup({ held: true });
  const all = [verdict('r1', 'allow', 'a1'), verdict('r1', 'deny', 'a2'), verdict('r1', 'deny', 'a3')];
  await tick();
  assert.deepEqual(notified, ['r1:allow']);
  assert.deepEqual(sent, []);
  settle[0]();
  await Promise.all(all);
  assert.deepEqual(notified, ['r1:allow']);
  assert.deepEqual(sent, [delivered('r1', 'a1'), delivered('r1', 'a1'), delivered('r1', 'a1')]);
});

test('verdicts that wait go out one at a time, and only after the one before has failed', async () => {
  const { notified, answered, sent, settle, verdict } = setup({ held: true });
  const all = [verdict('r1', 'allow', 'a1'), verdict('r1', 'deny', 'a2'), verdict('r1', 'allow', 'a3')];
  await tick();
  settle[0](new Error('no'));
  await tick();
  assert.deepEqual(notified, ['r1:allow', 'r1:deny']);
  settle[1]();
  await Promise.all(all);
  assert.deepEqual(notified, ['r1:allow', 'r1:deny']);
  assert.deepEqual(answered, ['r1']);
  assert.deepEqual(sent, [failed('r1', 'a1', 'no'), delivered('r1', 'a2'), delivered('r1', 'a2')]);
});

test('a verdict on its way holds up no other request', async () => {
  const { sent, settle, verdict } = setup({ held: true });
  const first = verdict('r1', 'allow', 'a1');
  const other = verdict('r2', 'deny', 'b1');
  await tick();
  settle[1]();
  await other;
  assert.deepEqual(sent, [delivered('r2', 'b1')]);
  settle[0]();
  await first;
});

test('the first verdict is remembered however many requests follow', async () => {
  const { relay, notified, sent, verdict } = setup();
  await verdict('r1', 'allow', 'a1');
  for (let i = 0; i < 250; i++) {
    relay.requested(`other-${i}`);
    await verdict(`other-${i}`, 'allow', `o-${i}`);
  }
  await verdict('r1', 'deny', 'a2');
  assert.equal(notified.filter((n) => n.startsWith('r1:')).length, 1);
  assert.deepEqual(sent.at(-1), delivered('r1', 'a1'));
});

for (const outcome of ['delivered', 'failed'] as const) {
  test(`a new request with the same id takes nothing from a verdict on its way that ends up ${outcome}`, async () => {
    const { relay, notified, answered, sent, settle, verdict } = setup({ held: true });
    relay.requested('r1');
    const old = [verdict('r1', 'allow', 'a1'), verdict('r1', 'deny', 'a2')];
    await tick();
    relay.requested('r1');
    const fresh = verdict('r1', 'deny', 'b1');
    await tick();
    assert.deepEqual(notified, ['r1:allow', 'r1:deny'], 'the new request does not wait for the old verdict');
    settle[0](outcome === 'failed' ? new Error('no') : undefined);
    await Promise.all(old);
    assert.deepEqual(answered, []);
    assert.deepEqual(sent, []);
    settle[1]();
    await fresh;
    await verdict('r1', 'allow', 'b2');
    assert.deepEqual(notified, ['r1:allow', 'r1:deny']);
    assert.deepEqual(answered, ['r1']);
    assert.deepEqual(sent, [delivered('r1', 'b1'), delivered('r1', 'b1')]);
  });
}

test('a new request with the id of one already answered can be answered again', async () => {
  const { relay, notified, sent, verdict } = setup();
  await verdict('r1', 'allow', 'a1');
  relay.requested('r1');
  await verdict('r1', 'deny', 'b1');
  assert.deepEqual(notified, ['r1:allow', 'r1:deny']);
  assert.deepEqual(sent, [delivered('r1', 'a1'), delivered('r1', 'b1')]);
});

test('an error after the session was told is not reported as a failed delivery', async () => {
  const sent: any[] = [];
  let notified = 0;
  let broken = true;
  const relay = new PermissionRelay('s1', {
    notify: async () => { notified++; },
    answered: () => {},
    send: (msg) => {
      if (broken) throw new Error('socket');
      sent.push(msg);
    },
  });
  const msg = { type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow', attemptId: 'a1' } as const;
  await relay.relayPermissionVerdict(msg);
  broken = false;
  await relay.relayPermissionVerdict({ ...msg, behavior: 'deny', attemptId: 'a2' });
  assert.equal(notified, 1);
  assert.deepEqual(sent, [delivered('r1', 'a1')]);
});

test('after a reconnect the confirmations go again, with the first attempt and without telling the session', async () => {
  const { relay, notified, sent, verdict } = setup();
  await verdict('r1', 'allow', 'a1');
  await verdict('r1', 'deny', 'a2');
  await verdict('r2', 'deny');
  sent.length = 0;
  relay.resend();
  relay.resend();
  assert.deepEqual(sent, [delivered('r1', 'a1'), delivered('r2'), delivered('r1', 'a1'), delivered('r2')]);
  assert.deepEqual(notified, ['r1:allow', 'r2:deny']);
});

test('only the last 50 confirmations go again, but an older request still takes no second verdict', async () => {
  const { relay, notified, sent, verdict } = setup();
  for (let i = 1; i <= 51; i++) await verdict(`r${i}`, 'allow', `a${i}`);
  sent.length = 0;
  relay.resend();
  assert.deepEqual(sent, Array.from({ length: 50 }, (_, i) => delivered(`r${i + 2}`, `a${i + 2}`)));
  sent.length = 0;
  await verdict('r1', 'deny', 'late');
  assert.equal(notified.length, 51);
  assert.deepEqual(sent, [delivered('r1', 'a1')]);
});

test('a confirmation does not go again once a new request took its id, and a new answer counts as recent', async () => {
  const { relay, sent, verdict } = setup();
  await verdict('r1', 'allow', 'a1');
  relay.requested('r1');
  sent.length = 0;
  relay.resend();
  assert.deepEqual(sent, []);
  for (let i = 1; i <= 50; i++) await verdict(`other-${i}`, 'allow', `o${i}`);
  await verdict('r1', 'deny', 'b1');
  sent.length = 0;
  relay.resend();
  assert.equal(sent.length, 50);
  assert.deepEqual(sent.at(-1), delivered('r1', 'b1'));
});

describe('the channel server', () => {
  let wss: WebSocketServer;
  let hubSocket: WebSocket;
  let client: Client;
  let sessionId: string;
  const fromChannel: any[] = [];
  const verdicts: any[] = [];

  before(async () => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    wss.on('connection', (ws) => {
      hubSocket = ws;
      ws.on('message', (d) => {
        const msg = JSON.parse(String(d));
        fromChannel.push(msg);
        if (msg.type === 'register') ws.send(JSON.stringify({ type: 'hub_info', features: ['questions', 'terminal_answers'] }));
      });
    });
    client = new Client({ name: 'channel-permission-test', version: '0.0.0' });
    client.setNotificationHandler(
      z.object({ method: z.literal('notifications/claude/channel/permission'), params: z.object({}).passthrough() }),
      (n) => { verdicts.push(n.params); },
    );
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', path.join('src', 'channel', 'server.ts')],
      env: { ...process.env, CLAUDE_ALARM_HUB_HOST: '127.0.0.1', CLAUDE_ALARM_HUB_PORT: String((wss.address() as { port: number }).port) } as Record<string, string>,
      stderr: 'ignore',
    }));
    const register: any = await until(() => fromChannel.find((m) => m.type === 'register'), 20_000);
    sessionId = register.session.id;
  });

  after(async () => {
    await client.close();
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  const ask = (params: object) => client.notification({ method: 'notifications/claude/channel/permission_request', params } as any);
  const answer = (requestId: string, behavior: Behavior, attemptId: string) =>
    hubSocket.send(JSON.stringify({ type: 'permission_response', sessionId, requestId, behavior, attemptId }));
  const of = (type: string, requestId: string) => fromChannel.filter((m) => m.type === type && m.requestId === requestId);

  test('a Claude session says that it confirms verdicts', () => {
    assert.equal(fromChannel.find((m) => m.type === 'register').session.permissionDelivery, true);
  });

  test('a request with fields missing or not text still reaches the hub', async () => {
    await ask({ request_id: 'bare', tool_name: 'Bash' });
    await ask({ request_id: 'object', tool_name: 'Bash', description: null, input_preview: { command: 'ls' } });
    const [bare] = await until(() => of('permission_request', 'bare').length && of('permission_request', 'bare'));
    const [object] = await until(() => of('permission_request', 'object').length && of('permission_request', 'object'));
    assert.deepEqual([bare.toolName, bare.description, bare.inputPreview], ['Bash', '', '']);
    assert.deepEqual([object.description, object.inputPreview], ['', '{"command":"ls"}']);
  });

  test('a verdict reaches the session once, and its confirmation comes again after a reconnect, before the open requests', async () => {
    await ask({ request_id: 'r1', tool_name: 'Bash', description: 'list', input_preview: '{}' });
    await until(() => of('permission_request', 'r1').length === 1);
    answer('r1', 'allow', 'a1');
    await until(() => of('permission_delivery', 'r1').length === 1);
    answer('r1', 'deny', 'a2');
    await until(() => of('permission_delivery', 'r1').length === 2);
    const confirmed = { type: 'permission_delivery', sessionId, requestId: 'r1', attemptId: 'a1', ok: true };
    assert.deepEqual(of('permission_delivery', 'r1'), [confirmed, confirmed]);

    await ask({ request_id: 'still-open', tool_name: 'Bash', description: '', input_preview: '' });
    await until(() => of('permission_request', 'still-open').length === 1);
    const seen = fromChannel.length;
    hubSocket.terminate();
    await until(() => of('permission_request', 'still-open').length === 2, 20_000);
    const again = fromChannel.slice(seen).filter((m) => m.type.startsWith('permission_'));
    assert.deepEqual(again[0], confirmed);
    assert.equal(again.some((m) => m.type === 'permission_request' && m.requestId === 'r1'), false);

    // A request sent again is still the same request, so its first verdict must stay remembered.
    answer('r1', 'deny', 'a3');
    await until(() => of('permission_delivery', 'r1').length === 4);
    assert.deepEqual(of('permission_delivery', 'r1').at(-1), confirmed);
    assert.deepEqual(verdicts, [{ request_id: 'r1', behavior: 'allow' }]);
  });
});
