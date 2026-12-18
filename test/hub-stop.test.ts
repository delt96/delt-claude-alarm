import './isolate-home.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { waitForHub } from '../src/hub/readiness.js';

const PORT = 7987;
const TOKEN = 'isolated-hub-stop-token';
// The existing Telegram settings test binds this port on IPv4.
const BASE = `http://[::1]:${PORT}`;
const HUB = { host: '::1', port: PORT, token: TOKEN };

function sandbox(t: TestContext) {
  assert.equal(os.homedir(), process.env.HOME);
  const tmp = fs.mkdtempSync(path.join(os.homedir(), 'hub-stop-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: tmp, USERPROFILE: tmp };
  delete env.CLAUDE_ALARM_HUB_HOST;
  delete env.CLAUDE_ALARM_HUB_PORT;
  delete env.CLAUDE_ALARM_HUB_TOKEN;
  const pidFile = execFileSync(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e',
    "import { PID_FILE } from './src/shared/constants.ts'; process.stdout.write(PID_FILE)",
  ], { env, encoding: 'utf8', windowsHide: true });
  const relative = path.relative(tmp, pidFile);
  assert.equal(relative, path.join('.claude-alarm', 'hub.pid'));
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(pidFile), 'config.json'), JSON.stringify({
    hub: HUB,
    notifications: { desktop: false, sound: false },
  }));
  return { env, pidFile };
}

test('the real CLI stops an isolated daemon gracefully, closes the port and removes its PID file', { timeout: 40_000 }, async (t) => {
  const { env, pidFile } = sandbox(t);
  await assert.rejects(fetch(`${BASE}/api/status`), 'the isolated port must be free before starting');
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/hub/server.ts'], {
    env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  });
  assert.ok(child.pid);
  const pid = child.pid;
  let daemonErr = '';
  child.stderr.setEncoding('utf8').on('data', (data) => { daemonErr += data; });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  fs.writeFileSync(pidFile, String(pid));
  assert.equal(await waitForHub({
    url: `${BASE}/api/status`, token: TOKEN, pid, isAlive: () => child.exitCode === null && child.signalCode === null,
  }), 'ready', daemonErr);

  const cli = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'hub', 'stop'], {
    env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let out = '';
  let err = '';
  cli.stdout.setEncoding('utf8').on('data', (data) => { out += data; });
  cli.stderr.setEncoding('utf8').on('data', (data) => { err += data; });
  const closed = once(cli, 'close');
  t.after(async () => {
    if (cli.exitCode === null && cli.signalCode === null) cli.kill();
    await closed;
  });
  assert.deepEqual(await closed, [0, null], err);
  assert.deepEqual(await exited, [0, null], daemonErr);
  assert.match(out, new RegExp(`Hub stopped \\(PID: ${pid}\\)`));
  assert.match(daemonErr, /Hub server stopped/);
  assert.equal(fs.existsSync(pidFile), false);
  await assert.rejects(fetch(`${BASE}/api/status`));
});

async function cliStop(t: TestContext) {
  const { hubStop } = await import('../src/cli.js');
  assert.equal(typeof hubStop, 'function');
  const dir = fs.mkdtempSync(path.join(os.homedir(), 'hub-stop-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'hub.pid');
  fs.writeFileSync(pidFile, '42');
  const killed: number[] = [];
  const messages: string[] = [];
  const deps = {
    pidFile, hub: HUB, env: {}, isAlive: () => true,
    kill: (pid: number) => { killed.push(pid); },
    out: (message: string) => { messages.push(message); },
    err: (message: string) => { messages.push(message); },
  };
  return { hubStop, deps, killed, messages };
}

test('a status PID mismatch skips shutdown, skips process lookup and preserves the PID file', async (t) => {
  const { hubStop, deps, killed } = await cliStop(t);
  const requests: string[] = [];
  const code = await hubStop({
    ...deps,
    fetch: async (url) => {
      requests.push(String(url));
      return Response.json({ pid: 21 });
    },
    ownerPid: async () => { assert.fail('unexpected port owner lookup'); },
  });
  assert.equal(code, 1);
  assert.deepEqual(requests, [`${BASE}/api/status`]);
  assert.deepEqual(killed, []);
  assert.equal(fs.readFileSync(deps.pidFile, 'utf8'), '42');
});

for (const denial of [
  { route: '/api/status', status: 401, requests: ['/api/status'] },
  { route: '/api/shutdown', status: 404, requests: ['/api/status', '/api/shutdown'] },
]) {
  test(`${denial.route} returning ${denial.status} requires a matching port owner to stop the hub`, async (t) => {
    for (const owner of [21, undefined, 42]) {
      const { hubStop, deps, killed, messages } = await cliStop(t);
      const requests: string[] = [];
      const ports: number[] = [];
      const code = await hubStop({
        ...deps,
        fetch: async (url) => {
          const route = new URL(String(url)).pathname;
          requests.push(route);
          if (route === denial.route) return new Response(null, { status: denial.status });
          assert.equal(route, '/api/status');
          return Response.json({ pid: 42 });
        },
        ownerPid: async (port) => {
          ports.push(port);
          return owner;
        },
      });
      assert.deepEqual(requests, denial.requests);
      assert.deepEqual(ports, [PORT]);
      if (owner === 42) {
        assert.equal(code, 0);
        assert.deepEqual(killed, [42]);
        assert.equal(fs.existsSync(deps.pidFile), false);
      } else {
        assert.equal(code, 1);
        assert.deepEqual(killed, []);
        assert.equal(fs.readFileSync(deps.pidFile, 'utf8'), '42');
        assert.equal(messages.at(-1), `Unable to verify the hub. No process was stopped (PID: 42, port: ${PORT}).`);
      }
    }
  });
}

test('fallback refuses a missing or different port owner and leaves the PID file intact', async (t) => {
  const { hubStop, deps, killed, messages } = await cliStop(t);
  for (const owner of [21, undefined]) {
    const code = await hubStop({
      ...deps,
      fetch: async () => { throw new Error('connection refused'); },
      ownerPid: async (port) => { assert.equal(port, PORT); return owner; },
    });
    assert.equal(code, 1);
    assert.deepEqual(killed, []);
    assert.equal(fs.readFileSync(deps.pidFile, 'utf8'), '42');
    assert.equal(messages.at(-1), `Unable to verify the hub. No process was stopped (PID: 42, port: ${PORT}).`);
  }
});

test('fallback signals only the PID that owns the port and preserves a replacement PID file', async (t) => {
  const { hubStop, deps, killed } = await cliStop(t);
  const code = await hubStop({
    ...deps,
    fetch: async () => { throw new Error('connection refused'); },
    ownerPid: async (port) => { assert.equal(port, PORT); return 42; },
    kill: (pid) => {
      deps.kill(pid);
      fs.writeFileSync(deps.pidFile, '43');
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(killed, [42]);
  assert.equal(fs.readFileSync(deps.pidFile, 'utf8'), '43');
});

test('a PID that has no process is removed without contacting the hub', async (t) => {
  const { hubStop, deps, killed, messages } = await cliStop(t);
  const code = await hubStop({
    ...deps,
    isAlive: () => false,
    fetch: async () => { assert.fail('unexpected hub request'); },
    ownerPid: async () => { assert.fail('unexpected owner lookup'); },
  });
  assert.equal(code, 0);
  assert.deepEqual(messages, ['Hub process not found']);
  assert.deepEqual(killed, []);
  assert.equal(fs.existsSync(deps.pidFile), false);
});
