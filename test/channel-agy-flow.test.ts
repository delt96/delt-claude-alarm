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
let jobClient: Client;

async function connect(args: string[], env: Record<string, string>): Promise<Client> {
  const port = (wss.address() as { port: number }).port;
  const connected = new Client({ name: 'channel-agy-flow-test', version: '0.0.0' });
  await connected.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', path.join('src', 'channel', 'server.ts'), ...args],
    env: { ...process.env, CLAUDE_ALARM_HUB_HOST: '127.0.0.1', CLAUDE_ALARM_HUB_PORT: String(port), ...env } as Record<string, string>,
    stderr: 'ignore',
  }));
  return connected;
}

before(async () => {
  wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  wss.on('connection', () => { connections++; });
  [client, jobClient] = await Promise.all([
    connect(['--agent', 'agy'], { CLAUDE_ALARM_AGY_RUN: 'flow' }),
    connect([], { CLAUDE_ALARM_FLOW_JOB: '1' }),
  ]);
});

after(async () => {
  await Promise.all([client.close(), jobClient.close()]);
  for (const ws of wss.clients) ws.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
});

test('an agy call of a routine leaves no card and has no tools', async () => {
  assert.deepEqual((await client.listTools()).tools, []);
  assert.equal(client.getInstructions(), undefined);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(connections, 0);
});

test('a channel server started by a job never connects to the hub', async () => {
  assert.deepEqual((await jobClient.listTools()).tools, []);
  assert.equal(jobClient.getInstructions(), undefined);
  assert.equal(jobClient.getServerCapabilities()?.experimental, undefined);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(connections, 0);
});
