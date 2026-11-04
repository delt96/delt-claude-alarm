import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { SpawnFn } from '../src/codex/transport.js';
import { startDaemon } from '../src/codex/daemon-start.js';

const fake = (script: string, seen?: string[][]): SpawnFn => (_command, args) => {
  seen?.push(args);
  return spawn(process.execPath, ['-e', script], { stdio: 'pipe' });
};

test('runs codex app-server daemon start and reports the status it prints', async () => {
  const seen: string[][] = [];
  const result = await startDaemon('codex', fake(`console.log(JSON.stringify({ status: 'started', pid: 1 }))`, seen));
  assert.deepEqual(seen, [['app-server', 'daemon', 'start']]);
  assert.deepEqual(result, { ok: true, status: 'started' });
});

test('a daemon that is already running is reported as such', async () => {
  const result = await startDaemon('codex', fake(`process.stderr.write('note\\n'); console.log(JSON.stringify({ status: 'alreadyRunning' }))`));
  assert.deepEqual(result, { ok: true, status: 'alreadyRunning' });
});

test('output that is not JSON still counts as started when the command succeeds', async () => {
  const result = await startDaemon('codex', fake(`console.log('ok')`));
  assert.deepEqual(result, { ok: true, status: 'unknown' });
});

test('a failing start reports the Error line from stderr', async () => {
  const result = await startDaemon('codex', fake(
    `process.stderr.write('Installing daemon...\\nError: app server did not become ready on X\\n\\nCaused by:\\n    boom\\n'); process.exit(1)`,
  ));
  assert.deepEqual(result, { ok: false, error: 'app server did not become ready on X', notFound: false });
});

test('a failing start without an Error line reports the exit code', async () => {
  const result = await startDaemon('codex', fake(`process.exit(2)`));
  assert.deepEqual(result, { ok: false, error: 'exited with code 2', notFound: false });
});

test('a missing codex is reported as not found', async () => {
  const result = await startDaemon('codex', () => spawn('C:/no/such/codex-binary.exe', [], { stdio: 'pipe' }));
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.notFound, true);
});

test('a start that runs too long is given up on and its process ended', async () => {
  let killed = false;
  const started = Date.now();
  const result = await startDaemon('codex', fake(`setInterval(() => {}, 1000)`), 300, async (child) => {
    killed = true;
    child.kill();
  });
  assert.deepEqual(result, { ok: false, error: 'did not finish within 0.3s', notFound: false });
  assert.ok(killed);
  assert.ok(Date.now() - started < 5000);
});
