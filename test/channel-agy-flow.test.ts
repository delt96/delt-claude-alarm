import './isolate-home.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

let wss: WebSocketServer;
let connections = 0;
let client: Client;

before(async () => {
  wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  wss.on('connection', () => { connections++; });
  const port = (wss.address() as { port: number }).port;
  client = new Client({ name: 'channel-agy-flow-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', path.join('src', 'channel', 'server.ts'), '--agent', 'agy'],
    env: {
      ...process.env,
      CLAUDE_ALARM_AGY_RUN: 'flow',
      CLAUDE_ALARM_HUB_HOST: '127.0.0.1',
      CLAUDE_ALARM_HUB_PORT: String(port),
    } as Record<string, string>,
    stderr: 'ignore',
  }));
});

after(async () => {
  await client.close();
  for (const ws of wss.clients) ws.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
});

test('an agy call of a routine leaves no card and has no tools', async () => {
  assert.deepEqual((await client.listTools()).tools, []);
  assert.equal(client.getInstructions(), undefined);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(connections, 0);
});
