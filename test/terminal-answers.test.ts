import './isolate-home.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TerminalAnswers, readSessionActivity } from '../src/channel/terminal-answers.js';
import { until } from './helpers/fake-codex-daemon.js';

function setup(features = ['terminal_answers']) {
  const sent: any[] = [];
  const link = { features, waitsEnded: 0, result: 'sent' };
  const answers = new TerminalAnswers({
    supports: (f) => link.features.includes(f),
    send: (m) => { sent.push(m); return link.result; },
    endWaiting: () => { link.waitsEnded++; },
  }, 's1');
  return { sent, answers, link };
}

const request = (requestId: string, timestamp = 1000) =>
  ({ sessionId: 's1', requestId, toolName: 'Bash', description: 'list', inputPreview: '{"command":"ls"}', timestamp });
const resolved = (requestId: string) => ({ type: 'permission_resolved', sessionId: 's1', requestId, state: 'resolved' });

test('a request answered in the terminal is reported once the session stops waiting', () => {
  const { sent, answers } = setup();
  answers.requested(request('r1'));
  answers.observe({ status: 'busy' }); // read before the prompt is on screen
  answers.observe({ status: 'waiting' });
  answers.observe(null);
  assert.deepEqual(sent.map((m) => m.type), ['permission_request']);
  answers.observe({ status: 'busy' });
  answers.observe({ status: 'busy' });
  assert.deepEqual(sent.slice(1), [{ type: 'permission_resolved', sessionId: 's1', requestId: 'r1', state: 'resolved' }]);
});

test('a request that was never seen waiting stays, however long the session is busy', () => {
  const { sent, answers } = setup();
  answers.requested(request('r1'));
  for (const status of ['busy', 'busy', 'idle', 'shell']) answers.observe({ status });
  assert.deepEqual(sent, [{ type: 'permission_request', ...request('r1') }]);
  assert.equal(answers.hasOpen(), true);
});

test('a wait that breaks off for one read takes no request down', () => {
  const { sent, answers } = setup();
  answers.requested(request('r1'));
  answers.requested(request('r2'));
  answers.observe({ status: 'waiting' });
  answers.observe({ status: 'busy' });
  answers.observe({ status: 'waiting' });
  answers.observe({ status: 'busy' });
  answers.observe(null);
  answers.observe({});
  assert.equal(sent.length, 2);
  answers.observe({ status: 'idle' });
  assert.deepEqual(sent.slice(2), [resolved('r1'), resolved('r2')]);
  assert.equal(answers.hasOpen(), false);
});

test('only idle and busy count as the end of a wait', () => {
  const { sent, answers } = setup();
  answers.requested(request('r1'));
  for (const status of ['waiting', 'shell', 'shell', 'something-new', 'busy', 'shell']) answers.observe({ status });
  assert.equal(sent.length, 1);
  answers.observe({ status: 'idle' });
  assert.deepEqual(sent.slice(1), [resolved('r1')]);
});

test('a request the hub answered is not reported again', () => {
  const { sent, answers } = setup();
  answers.requested(request('r1'));
  answers.observe({ status: 'waiting' });
  answers.answered('r1');
  assert.equal(answers.hasOpen(), false);
  answers.observe({ status: 'busy' });
  answers.observe({ status: 'busy' });
  assert.equal(sent.length, 1);
});

test('typing in the terminal is told apart from a message the hub delivered', () => {
  const { sent, answers } = setup();
  answers.observe({ status: 'idle', promptedAt: 100 });
  answers.delivered();
  answers.observe({ status: 'busy', promptedAt: 200 });
  assert.deepEqual(sent, []);
  answers.observe({ status: 'busy', promptedAt: 300 });
  assert.deepEqual(sent, [{ type: 'terminal_prompt', sessionId: 's1' }]);
});

test('a message delivered earlier does not hide a later answer typed in the terminal', () => {
  const { sent, answers } = setup();
  answers.observe({ status: 'idle', promptedAt: 100 });
  answers.delivered();
  answers.observe(null);
  answers.observe({ status: 'busy', promptedAt: 100 });
  answers.observe({ status: 'busy', promptedAt: 200 });
  answers.observe({ status: 'busy', promptedAt: 200 });
  assert.deepEqual(sent, [{ type: 'terminal_prompt', sessionId: 's1' }]);
});

test('the first prompt ever typed in a session is an answer too', () => {
  const { sent, answers } = setup();
  answers.observe({ status: 'idle' });
  answers.delivered();
  answers.observe({ status: 'busy' });
  answers.observe({ status: 'busy', promptedAt: 100 });
  assert.deepEqual(sent, [{ type: 'terminal_prompt', sessionId: 's1' }]);
  answers.observe({ status: 'busy' });
  answers.observe({ status: 'busy', promptedAt: 100 });
  assert.equal(sent.length, 1);
});

test('a prompt typed before the session file was first read is no answer', () => {
  const { sent, answers } = setup();
  answers.observe(null);
  answers.observe({ status: 'busy', promptedAt: 100 });
  answers.observe({ status: 'busy' });
  answers.observe({ status: 'busy', promptedAt: 100 });
  assert.deepEqual(sent, []);
});

test('after a reconnect only the open requests are sent again, marked as restored, after what the terminal answered', () => {
  const { sent, answers } = setup();
  answers.requested(request('hub', 1));
  answers.requested(request('terminal', 2));
  answers.observe({ status: 'waiting' });
  answers.answered('hub');
  answers.observe({ status: 'busy' });
  answers.observe({ status: 'busy' });
  answers.requested(request('open', 3));
  sent.length = 0;
  answers.resend();
  assert.deepEqual(sent, [resolved('terminal'), { type: 'permission_request', ...request('open', 3), restored: true }]);
});

test('a request answered in the terminal while the hub was away is reported when it is back', () => {
  const { sent, answers, link } = setup();
  answers.requested(request('r1'));
  answers.requested(request('r2'));
  answers.observe({ status: 'waiting' });
  link.features = [];
  answers.answered('r2');
  answers.observe({ status: 'busy' });
  answers.observe({ status: 'busy' });
  assert.equal(sent.length, 2);
  link.features = ['terminal_answers'];
  answers.resend();
  answers.resend();
  assert.deepEqual(sent.slice(2), [resolved('r1'), resolved('r1')]);
});

const answerInTerminal = (answers: TerminalAnswers, ...requestIds: string[]) => {
  for (const id of requestIds) answers.requested(request(id));
  for (const status of ['waiting', 'busy', 'busy']) answers.observe({ status });
};

test('a report the hub never got is sent again on every reconnect', () => {
  const { sent, answers, link } = setup();
  link.result = 'dropped';
  answerInTerminal(answers, 'r1');
  link.result = 'sent';
  sent.length = 0;
  answers.resend();
  answers.resend();
  assert.deepEqual(sent, [resolved('r1'), resolved('r1')]);
});

test('a new request with the id of a reported one is not reported by that old answer', () => {
  const { sent, answers } = setup();
  answerInTerminal(answers, 'r1');
  answers.requested(request('r1', 2));
  sent.length = 0;
  answers.resend();
  assert.deepEqual(sent, [{ type: 'permission_request', ...request('r1', 2), restored: true }]);
});

test('a new request with the id of a report that waits for the hub is not reported either', () => {
  const { sent, answers, link } = setup([]);
  answerInTerminal(answers, 'r1');
  answers.requested(request('r1', 2));
  link.features = ['terminal_answers'];
  sent.length = 0;
  answers.resend();
  assert.deepEqual(sent, [{ type: 'permission_request', ...request('r1', 2), restored: true }]);
});

test('a reported request that is marked as answered is not reported again', () => {
  const { sent, answers } = setup();
  answerInTerminal(answers, 'r1', 'r2');
  answers.dismissed('r1');
  sent.length = 0;
  answers.resend();
  assert.deepEqual(sent, [resolved('r2')]);
});

const ids = (count: number) => Array.from({ length: count }, (_, i) => `r${i + 1}`);

test('only the last 50 reports are sent again', () => {
  const { sent, answers } = setup();
  answerInTerminal(answers, ...ids(51));
  for (let i = 0; i < 2; i++) {
    sent.length = 0;
    answers.resend();
    assert.deepEqual(sent, ids(51).slice(1).map(resolved));
  }
});

test('reports that were never sent all go out once, however many there are', () => {
  const { sent, answers, link } = setup();
  answerInTerminal(answers, 'before');
  link.features = [];
  answerInTerminal(answers, ...ids(60));
  link.features = ['terminal_answers'];
  sent.length = 0;
  answers.resend();
  assert.deepEqual(sent, ['before', ...ids(60)].map(resolved));
  sent.length = 0;
  answers.resend();
  assert.deepEqual(sent, ids(60).slice(10).map(resolved));
});

test('a request that comes in after one read without a wait starts the count again', () => {
  const { sent, answers } = setup();
  answers.requested(request('r1'));
  answers.observe({ status: 'waiting' });
  answers.observe({ status: 'busy' });
  answers.requested(request('r2'));
  answers.observe({ status: 'busy' });
  assert.equal(sent.length, 2);
  answers.observe({ status: 'busy' });
  assert.deepEqual(sent.slice(2), [resolved('r1')]);
  assert.equal(answers.hasOpen(), true);
});

test('a request the full queue dropped is sent again after the reconnect', () => {
  const { sent, answers, link } = setup([]);
  link.result = 'dropped';
  answers.requested(request('r1'));
  assert.equal(answers.hasOpen(), true);
  link.features = ['terminal_answers'];
  link.result = 'sent';
  answers.resend();
  assert.deepEqual(sent.slice(1), [{ type: 'permission_request', ...request('r1'), restored: true }]);
});

test('typing while the hub is away sends nothing but ends the wait that would be registered', () => {
  const { sent, answers, link } = setup([]);
  answers.observe({ promptedAt: 100 });
  assert.equal(link.waitsEnded, 0);
  answers.observe({ promptedAt: 200 });
  assert.equal(link.waitsEnded, 1);
  link.features = ['terminal_answers'];
  answers.resend();
  answers.observe({ promptedAt: 200 });
  assert.deepEqual(sent, []);
});

test('an older hub gets permission requests only', () => {
  const { sent, answers } = setup(['questions']);
  answers.requested(request('r1'));
  answers.requested(request('r2'));
  answers.observe({ status: 'waiting', promptedAt: 1 });
  answers.answered('r2');
  answers.resend();
  answers.observe({ status: 'busy', promptedAt: 2 });
  answers.observe({ status: 'busy', promptedAt: 3 });
  answers.resend();
  assert.deepEqual(sent, [
    { type: 'permission_request', ...request('r1') },
    { type: 'permission_request', ...request('r2') },
  ]);
});

test('a request that was marked as answered is not sent again', () => {
  const { sent, answers } = setup();
  answers.requested(request('r1'));
  answers.requested(request('r2'));
  answers.dismissed('r1');
  answers.resend();
  assert.deepEqual(sent.slice(2).map((m) => [m.type, m.requestId, m.restored]), [['permission_request', 'r2', true]]);
});

test('a request marked as answered while its report waits for the hub is not reported either', () => {
  const { sent, answers, link } = setup([]);
  answers.requested(request('r1'));
  for (const status of ['waiting', 'busy', 'busy']) answers.observe({ status });
  answers.dismissed('r1');
  link.features = ['terminal_answers'];
  answers.resend();
  assert.equal(sent.length, 1);
});

const configDirs: string[] = [];
function configDir(files: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-answers-'));
  configDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'sessions'));
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, 'sessions', name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return dir;
}
after(() => { for (const dir of configDirs) fs.rmSync(dir, { recursive: true, force: true }); });

const recA = { sessionId: 'sid-a', messagingSocketPath: 'sock-a', status: 'waiting', promptedAt: 11 };
const recB = { sessionId: 'sid-b', messagingSocketPath: 'sock-b', status: 'idle', promptedAt: 22 };

test('the activity is read from the record of this session: by messaging socket, then by session id', () => {
  const dir = configDir({ '1.json': recA, '2.json': recB, '3.json': { sessionId: 'sid-c', status: 'busy', promptedAt: 33 } });
  const read = (env: Record<string, string>) => readSessionActivity({ CLAUDE_CONFIG_DIR: dir, ...env });
  assert.deepEqual(read({ CLAUDE_CODE_MESSAGING_SOCKET: 'sock-b', CLAUDE_CODE_SESSION_ID: 'sid-a' }), { status: 'idle', promptedAt: 22 });
  assert.deepEqual(read({ CLAUDE_CODE_MESSAGING_SOCKET: 'gone', CLAUDE_CODE_SESSION_ID: 'sid-c' }), { status: 'busy', promptedAt: 33 });
  assert.deepEqual(read({ CLAUDE_CODE_SESSION_ID: 'sid-b' }), { status: 'idle', promptedAt: 22 });
  assert.equal(read({ CLAUDE_CODE_MESSAGING_SOCKET: 'gone', CLAUDE_CODE_SESSION_ID: 'gone' }), null);
  assert.equal(read({}), null);
});

test('a record with this session id but the socket of another window is not read', () => {
  const env = { CLAUDE_CONFIG_DIR: configDir({ '1.json': '', '2.json': recB }), CLAUDE_CODE_MESSAGING_SOCKET: 'sock-a', CLAUDE_CODE_SESSION_ID: 'sid-b' };
  assert.equal(readSessionActivity(env), null);
});

test('a broken session file reads as nothing, and a value of the wrong type is left out', () => {
  const env = (dir: string) => ({ CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_MESSAGING_SOCKET: 'sock-a' });
  assert.equal(readSessionActivity(env(configDir({ '1.json': '{"messagingSocketPath":"sock-a","sta', '2.json': recB }))), null);
  assert.equal(readSessionActivity(env(path.join(os.tmpdir(), 'terminal-answers-none'))), null);
  assert.deepEqual(readSessionActivity(env(configDir({ '1.json': { ...recA, status: 7 } }))), { promptedAt: 11 });
  assert.deepEqual(readSessionActivity(env(configDir({ '1.json': { ...recA, promptedAt: 'soon' } }))), { status: 'waiting' });
  assert.deepEqual(readSessionActivity(env(configDir({ '1.json': 'null', '2.json': { messagingSocketPath: 'sock-a' } }))), {});
});

describe('the channel server', { concurrency: true }, () => {
  let wss: WebSocketServer;
  const received = new Map<string, any[]>();
  const sockets = new Map<string, WebSocket>();
  const children: Client[] = [];

  before(async () => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    wss.on('connection', (ws) => {
      let name = '';
      ws.on('message', (d) => {
        const msg = JSON.parse(String(d));
        if (msg.type === 'register') {
          name = msg.session.agentKind ?? 'claude';
          sockets.set(name, ws);
          ws.send(JSON.stringify({ type: 'hub_info', features: ['questions', 'terminal_answers'] }));
        }
        received.set(name, [...(received.get(name) ?? []), msg]);
      });
    });
  });

  after(async () => {
    for (const c of children) await c.close();
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  async function start(args: string[], env: Record<string, string>): Promise<Client> {
    const client = new Client({ name: 'terminal-answers-test', version: '0.0.0' });
    children.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', path.join('src', 'channel', 'server.ts'), ...args],
      env: { ...process.env, CLAUDE_ALARM_HUB_HOST: '127.0.0.1', CLAUDE_ALARM_HUB_PORT: String((wss.address() as { port: number }).port), ...env } as Record<string, string>,
      stderr: 'ignore',
    }));
    return client;
  }

  const of = (name: string, type: string) => (received.get(name) ?? []).filter((m) => m.type === type);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test('a Claude session reports terminal answers, and comes back with its open request and its status', async () => {
    const dir = configDir({});
    const record = (fields: object) => fs.writeFileSync(path.join(dir, 'sessions', '1.json'), JSON.stringify({ messagingSocketPath: 'sock-a', ...fields }));
    record({ status: 'busy', promptedAt: 1 });
    const client = await start([], { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_MESSAGING_SOCKET: 'sock-a', CLAUDE_CODE_SESSION_ID: 'sid-a' });
    const [first] = await until(() => of('claude', 'register').length && of('claude', 'register'), 20_000);
    assert.equal(first.session.status, 'idle');
    const ask = (id: string) => client.notification({
      method: 'notifications/claude/channel/permission_request',
      params: { request_id: id, tool_name: 'Bash', description: 'list', input_preview: '{}' },
    } as any);

    await ask('r1');
    await until(() => of('claude', 'permission_request').length === 1, 10_000);
    const answered = () => of('claude', 'permission_resolved').length > 0;
    await until(async () => {
      record({ status: 'waiting', promptedAt: 1 });
      await sleep(1_000);
      record({ status: 'busy', promptedAt: 1 });
      await sleep(1_500);
      return answered();
    }, 30_000);
    assert.deepEqual(of('claude', 'permission_resolved').map((m) => [m.requestId, m.state]), [['r1', 'resolved']]);

    record({ status: 'busy', promptedAt: 2 });
    await until(() => of('claude', 'terminal_prompt').length === 1, 10_000);

    await ask('r2');
    await client.callTool({ name: 'status', arguments: { status: 'waiting_input' } });
    const [, asked] = await until(() => of('claude', 'permission_request').length === 2 && of('claude', 'permission_request'), 10_000);
    await until(() => of('claude', 'status').length === 1, 10_000);
    await ask('r3');
    await until(() => of('claude', 'permission_request').length === 3, 10_000);
    sockets.get('claude')!.send(JSON.stringify({ type: 'permission_dismissed', sessionId: first.session.id, requestId: 'r3' }));
    // The session answers a ping only after it has read what was sent before it.
    const read = once(sockets.get('claude')!, 'pong');
    sockets.get('claude')!.ping();
    await read;
    sockets.get('claude')!.terminate();
    const [, again] = await until(() => of('claude', 'register').length === 2 && of('claude', 'register'), 20_000);
    assert.equal(again.session.status, 'waiting_input');
    await until(() => of('claude', 'permission_request')[3], 10_000);
    await sleep(500);
    assert.deepEqual(of('claude', 'permission_request').slice(3), [{ ...asked, restored: true }]);
  });

  test('an agy session still registers again as idle', async () => {
    const client = await start(['--agent', 'agy'], {});
    await until(() => of('agy', 'register').length === 1, 20_000);
    await client.callTool({ name: 'status', arguments: { status: 'waiting_input' } });
    await until(() => of('agy', 'status').length === 1, 10_000);
    sockets.get('agy')!.terminate();
    const [, again] = await until(() => of('agy', 'register').length === 2 && of('agy', 'register'), 20_000);
    assert.equal(again.session.status, 'idle');
  });
});
