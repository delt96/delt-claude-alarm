import './isolate-home.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { until } from './helpers/fake-codex-daemon.js';
import { AGY_INSTRUCTIONS, serveMode } from '../src/agy/serve-mode.js';

let wss: WebSocketServer;
const fromChannel: any[] = [];
let client: Client;

before(async () => {
  wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  wss.on('connection', (ws) => {
    ws.on('message', (d) => {
      const msg = JSON.parse(String(d));
      fromChannel.push(msg);
      if (msg.type === 'register') ws.send(JSON.stringify({ type: 'hub_info', features: ['questions'] }));
    });
  });
  const port = (wss.address() as { port: number }).port;
  client = new Client({ name: 'channel-agy-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', path.join('src', 'channel', 'server.ts'), '--agent', 'agy'],
    env: {
      ...process.env,
      CLAUDE_ALARM_HUB_HOST: '127.0.0.1',
      CLAUDE_ALARM_HUB_PORT: String(port),
      CLAUDE_ALARM_SESSION_NAME: 'ignored-name',
    } as Record<string, string>,
    stderr: 'ignore',
  }));
  await until(() => fromChannel.find((m) => m.type === 'register'), 15000);
});

after(async () => {
  await client.close();
  for (const ws of wss.clients) ws.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
});

test('serveMode reads --agent agy and who made the call', () => {
  assert.deepEqual(serveMode(['node', 'cli.js', 'serve', '--agent', 'agy'], {}), { agy: true, run: false, flow: false });
  assert.deepEqual(serveMode(['node', 'server.js', '--agent', 'agy'], { CLAUDE_ALARM_AGY_RUN: '1' }), { agy: true, run: true, flow: false });
  assert.deepEqual(serveMode(['node', 'server.js', '--agent', 'agy'], { CLAUDE_ALARM_AGY_RUN: 'flow' }), { agy: true, run: false, flow: true });
  assert.deepEqual(serveMode(['node', 'cli.js', 'serve'], { CLAUDE_ALARM_AGY_RUN: 'flow' }), { agy: false, run: false, flow: false });
  assert.deepEqual(serveMode(['node', 'cli.js', 'serve', '--agent'], {}), { agy: false, run: false, flow: false });
  assert.deepEqual(serveMode(['node', 'cli.js', 'serve'], { CLAUDE_ALARM_FLOW_JOB: '1' }), { agy: false, run: false, flow: true });
});

test('an agy window registers as an agy session named after its folder', async () => {
  const reg = (await until(() => fromChannel.find((m) => m.type === 'register'))).session;
  assert.equal(reg.agentKind, 'agy');
  assert.equal(reg.channelEnabled, false);
  assert.equal(reg.agyPid, process.pid);
  assert.equal(reg.name, path.basename(process.cwd()));
  assert.equal(reg.title, undefined);
  assert.equal(reg.quietNotices, undefined);
});

test('agy mode offers notify, reply and status with agy instructions and no channel capability', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['notify', 'reply', 'status']);
  assert.equal(client.getInstructions(), AGY_INSTRUCTIONS);
  assert.equal(client.getServerCapabilities()?.experimental, undefined);
  const byName = new Map(tools.map((t) => [t.name, t.description ?? '']));
  assert.match(byName.get('reply')!, /answer in the agy terminal\.$/);
  assert.match(byName.get('notify')!, / Call it when a task is done or fails\.$/);
  for (const [name, description] of byName) assert.doesNotMatch(description, /use ask|ask tool|`ask`/i, name);
});

test('ask is refused as an unknown tool in agy mode', async () => {
  const r: any = await client.callTool({ name: 'ask', arguments: { questions: [] } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Unknown tool: ask/);
});

test('notify and reply go out with their normal reach', async () => {
  await client.callTool({ name: 'notify', arguments: { title: 'Done', message: 'ok', level: 'success' } });
  await client.callTool({ name: 'reply', arguments: { content: 'hello' } });
  const notify = await until(() => fromChannel.find((m) => m.type === 'notify'));
  const reply = await until(() => fromChannel.find((m) => m.type === 'reply'));
  assert.equal('to' in notify, false);
  assert.equal('quiet' in reply, false);
});

test('agy mode sends no peer name, context tokens, workflows or session control', async () => {
  await new Promise((r) => setTimeout(r, 3000));
  assert.deepEqual(
    fromChannel.filter((m) => ['peer_name', 'context_tokens', 'workflows', 'session_control'].includes(m.type)),
    [],
  );
});
