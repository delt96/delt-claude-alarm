import './isolate-home.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { until } from './helpers/fake-codex-daemon.js';

let wss: WebSocketServer;
const fromChannel: any[] = [];
let client: Client;

before(async () => {
  wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  wss.on('connection', (ws) => {
    ws.on('message', (d) => fromChannel.push(JSON.parse(String(d))));
  });
  const port = (wss.address() as { port: number }).port;
  client = new Client({ name: 'channel-agy-run-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', path.join('src', 'channel', 'server.ts'), '--agent', 'agy'],
    env: {
      ...process.env,
      CLAUDE_ALARM_AGY_RUN: '1',
      CLAUDE_ALARM_HUB_HOST: '127.0.0.1',
      CLAUDE_ALARM_HUB_PORT: String(port),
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

test('a gemini run card is titled and keeps its notices on the dashboard', async () => {
  const reg = fromChannel.find((m) => m.type === 'register').session;
  assert.equal(reg.agentKind, 'agy');
  assert.equal(reg.title, 'gemini run');
  assert.equal(reg.quietNotices, true);
  await client.callTool({ name: 'notify', arguments: { title: 'Done', message: 'ok' } });
  await client.callTool({ name: 'reply', arguments: { content: 'hello' } });
  const notify = await until(() => fromChannel.find((m) => m.type === 'notify'));
  const reply = await until(() => fromChannel.find((m) => m.type === 'reply'));
  assert.equal(notify.to, 'dashboard');
  assert.equal(reply.quiet, true);
});
