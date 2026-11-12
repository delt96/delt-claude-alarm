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
    ws.on('message', (d) => {
      const msg = JSON.parse(String(d));
      fromChannel.push(msg);
      if (msg.type === 'register') ws.send(JSON.stringify({ type: 'hub_info', features: ['questions'] }));
    });
  });
  const port = (wss.address() as { port: number }).port;
  client = new Client({ name: 'channel-status-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', path.join('src', 'channel', 'server.ts')],
    env: { ...process.env, CLAUDE_ALARM_HUB_HOST: '127.0.0.1', CLAUDE_ALARM_HUB_PORT: String(port) } as Record<string, string>,
    stderr: 'ignore',
  }));
  await until(() => fromChannel.find((m) => m.type === 'register'), 15000);
});

after(async () => {
  await client.close();
  for (const ws of wss.clients) ws.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
});

const textOf = (r: any) => r.content.map((c: any) => c.text).join('');

test('a valid status reaches the hub', async () => {
  const result: any = await client.callTool({ name: 'status', arguments: { status: 'working' } });
  assert.equal(result.isError, undefined);
  assert.equal(textOf(result), 'Status updated to "working".');
  const sent = await until(() => fromChannel.find((m) => m.type === 'status' && m.status === 'working'));
  assert.equal(sent.sessionId, fromChannel.find((m) => m.type === 'register').session.id);
});

test('a missing or unknown status is refused and nothing reaches the hub', async () => {
  const before = fromChannel.length;
  const wrongName: any = await client.callTool({ name: 'status', arguments: { state: 'idle' } });
  const noArgs: any = await client.callTool({ name: 'status', arguments: {} });
  const unknown: any = await client.callTool({ name: 'status', arguments: { status: 'done' } });
  const notText: any = await client.callTool({ name: 'status', arguments: { status: 1 } });
  for (const r of [wrongName, noArgs, unknown, notText]) {
    assert.equal(r.isError, true);
    assert.match(textOf(r), /^Status not updated: /);
    assert.match(textOf(r), /"idle", "working" or "waiting_input"/);
  }
  assert.match(textOf(wrongName), /the status argument is missing/);
  assert.match(textOf(unknown), /"done" is not a status/);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(fromChannel.slice(before), []);
});
