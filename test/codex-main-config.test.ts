// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { codexCommand } from '../src/shared/config.js';
import { until } from './helpers/fake-codex-daemon.js';

const TOKEN = 'codex-main-config-token';
const ADAPTER = path.join('src', 'codex', 'main.ts');
const CHANNEL = path.join('src', 'channel', 'server.ts');

// The only codex these processes can find writes down its arguments and fails.
function sandbox(t: TestContext, port: number, config: unknown) {
  const home = fs.mkdtempSync(path.join(os.homedir(), 'codex-main-config-'));
  const bin = path.join(home, 'bin');
  const log = path.join(home, 'codex-calls.txt');
  const file = path.join(home, '.claude-alarm', 'config.json');
  const children: ChildProcess[] = [];
  fs.mkdirSync(bin);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, typeof config === 'string' ? config : JSON.stringify(config));
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), '@echo off\r\necho %*>>"%CODEX_CALLS%"\r\nexit /b 1\r\n');
  else fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\necho "$*" >> "$CODEX_CALLS"\nexit 1\n', { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(path|appdata|localappdata|claude_alarm_hub_.*)$/i.test(name)) env[name] = value;
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, CODEX_CALLS: log,
    PATH: [bin, ...(process.platform === 'win32' ? [path.join(process.env.SystemRoot!, 'System32')] : ['/usr/bin', '/bin'])].join(path.delimiter),
    CLAUDE_ALARM_HUB_HOST: '127.0.0.1', CLAUDE_ALARM_HUB_PORT: String(port),
  });
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      child.kill();
      await once(child, 'exit');
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
    file, home,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : []),
    run(script: string, args: string[] = [], preload: string[] = []) {
      const child = spawn(process.execPath, ['--import', 'tsx', ...preload.flatMap((url) => ['--import', url]), script, ...args], {
        env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true,
      });
      children.push(child);
      const seen = { out: '', inbox: [] as any[] };
      child.stdout!.setEncoding('utf8').on('data', (data) => { seen.out += data; });
      child.stderr!.setEncoding('utf8').on('data', (data) => { seen.out += data; });
      child.on('message', (message) => seen.inbox.push(message));
      return { child, seen };
    },
  };
}

/** A hub that turns everyone away and remembers the token each connection carried. */
async function refusingHub(t: TestContext) {
  const tokens: Array<string | null> = [];
  const server = http.createServer((_req, res) => { res.writeHead(401).end(); });
  server.on('upgrade', (req, socket) => {
    tokens.push(new URL(req.url!, 'http://hub').searchParams.get('token'));
    // The other side may reset the connection, and an upgraded socket has no error listener of its own.
    socket.on('error', () => {});
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port: (server.address() as AddressInfo).port, tokens };
}

test('a codex.command that is not a string means codex', () => {
  for (const command of [5, null, undefined, true, {}, ['codex']]) assert.equal(codexCommand(command), 'codex');
  for (const command of ['codex', 'C:/tools/codex.exe', 'my-codex']) assert.equal(codexCommand(command), command);
});

test('the adapter runs codex when codex.command is a number, and leaves the file alone', { timeout: 60_000 }, async (t) => {
  const hub = await refusingHub(t);
  const box = sandbox(t, hub.port, { hub: { token: TOKEN }, codex: { command: 5 } });
  const bytes = fs.readFileSync(box.file);
  const { seen } = box.run(ADAPTER);
  const report = await until(() => seen.inbox.find((m) => m.type === 'codex-first-connect'), 30_000);
  assert.equal(report.notFound, false, seen.out);
  assert.deepEqual(box.calls().slice(0, 2), ['app-server daemon start', 'app-server proxy']);
  assert.deepEqual(fs.readFileSync(box.file), bytes);
});

test('codex start names the command the adapter runs', { timeout: 60_000 }, async (t) => {
  const hub = await refusingHub(t);
  for (const [command, name] of [[5, 'codex'], ['my-codex', 'my-codex']]) {
    const box = sandbox(t, hub.port, { hub: { token: TOKEN }, codex: { command } });
    const bytes = fs.readFileSync(box.file);
    // Run from the source tree there is no built adapter, so this one stands in for it and reports codex as missing.
    const adapter = path.join(box.home, 'adapter.mjs');
    const preload = path.join(box.home, 'preload.mjs');
    fs.writeFileSync(adapter, "process.send({ type: 'codex-first-connect', connected: false, error: 'ENOENT', notFound: true });\nprocess.on('disconnect', () => {});\n");
    fs.writeFileSync(preload, `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const { spawn } = childProcess;
childProcess.spawn = (command, args, options) => spawn(command, String(args?.[0]).endsWith('main.js') ? [${JSON.stringify(adapter)}] : args, options);
syncBuiltinESMExports();
`);
    const { child, seen } = box.run(path.join('src', 'cli.ts'), ['codex', 'start'], [pathToFileURL(preload).href]);
    await once(child, 'close');
    assert.match(seen.out, new RegExp(`Codex daemon: "${name}" not found`));
    assert.deepEqual(fs.readFileSync(box.file), bytes);
  }
});

for (const [name, script] of [['the adapter', ADAPTER], ['the channel server', CHANNEL]]) {
  test(`${name} keeps running on a broken config.json and picks the token up once it is repaired`, { timeout: 60_000 }, async (t) => {
    const hub = await refusingHub(t);
    const box = sandbox(t, hub.port, '{"hub":{"token":"keep",');
    const bytes = fs.readFileSync(box.file);
    const { child, seen } = box.run(script);
    await until(() => hub.tokens.length > 0, 30_000);
    assert.deepEqual(new Set(hub.tokens), new Set([null]), seen.out);
    assert.deepEqual(fs.readFileSync(box.file), bytes);
    fs.writeFileSync(box.file, JSON.stringify({ hub: { token: TOKEN } }));
    await until(() => hub.tokens.includes(TOKEN), 30_000);
    assert.equal(child.exitCode, null, seen.out);
  });
}
