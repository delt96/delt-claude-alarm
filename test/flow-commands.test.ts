import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { deferred } from './helpers/flow-engine-fixture.js';

type CommandOptions = Parameters<typeof import('../src/flow/commands.js').runAllowedCommand>[1];

async function runCommand(run: string[], overrides: Partial<CommandOptions> = {}, timeoutMs = 600000) {
  const { runAllowedCommand } = await import('../src/flow/commands.js');
  return runAllowedCommand({ id: 'test', label: 'Run tests', run, cwd: 'repo', needsApprove: false, timeoutMs }, {
    cwd: process.cwd(), vars: {}, signal: new AbortController().signal, ...overrides,
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

test('a command runs without a shell in the given folder and passes on exit 0', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'flow command cwd-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const run = [process.execPath, '-e', 'process.stdout.write(process.cwd())'];
  const spawnFn = new Proxy(spawn, {
    apply(target, thisArg, args) {
      assert.deepEqual(args, [run[0], run.slice(1), { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }]);
      return Reflect.apply(target, thisArg, args);
    },
  });
  assert.deepEqual(await runCommand(run, { cwd, spawnFn }), {
    ok: true, code: 0, tail: cwd, timedOut: false,
  });
});

test('placeholders are replaced', async () => {
  const script = 'process.stdout.write(JSON.stringify({ args: process.argv.slice(1) }))';
  const run = [process.execPath, '-e', script, '{runId}/{branch}/{baseCommit}', '{branch}', '{}'];
  const vars = { runId: 'run-1', branch: 'topic with spaces & {runId}', baseCommit: '123abc' };
  const result = await runCommand(run, { vars });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(result.tail), {
    args: [`${vars.runId}/${vars.branch}/${vars.baseCommit}`, vars.branch, '{}'],
  });
});

test('a nonzero exit fails and keeps the output tail', async () => {
  const script = 'process.stderr.write("a".repeat(4997) + "end"); process.exitCode = 7;';
  const result = await runCommand([process.execPath, '-e', script]);
  assert.deepEqual(result, { ok: false, code: 7, tail: 'a'.repeat(3997) + 'end', timedOut: false });
});

test('a timeout ends the process tree and reports timedOut', { skip: process.platform !== 'win32', timeout: 15_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-command-tree-'));
  const pidFile = path.join(dir, 'pids.json');
  t.after(() => {
    try {
      if (fs.existsSync(pidFile)) {
        const pids: number[] = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
        for (const pid of pids) if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) process.kill(pid);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const script = `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
      { stdio: 'ignore', windowsHide: true });
    require('node:fs').writeFileSync(process.argv[1], JSON.stringify([child.pid, process.pid]));
    setInterval(() => {}, 1000);
  `;
  const result = await runCommand([process.execPath, '-e', script, pidFile], {}, 1000);
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  const pids: number[] = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pids.every((pid) => Number.isInteger(pid) && pid > 0));
  assert.deepEqual(pids.filter(isAlive), []);
  fs.unlinkSync(pidFile);
});

test('a missing executable fails with a reason', async () => {
  const result = await runCommand([path.resolve('flow-test-executable-does-not-exist')]);
  assert.equal(result.ok, false);
  assert.equal(result.code, null);
  assert.equal(result.timedOut, false);
  assert.match(result.tail, /^명령을 실행하지 못함: .*ENOENT/);
});

test('an aborted signal does not start the command', async () => {
  const signal = AbortSignal.abort();
  const spawnFn = new Proxy(spawn, { apply: () => assert.fail('spawn was called') });
  assert.deepEqual(await runCommand([process.execPath], { signal, spawnFn }), {
    ok: false, code: null, tail: '시작 전에 취소됨', timedOut: false,
  });
});

test('output split inside a Korean character reads whole', async () => {
  const script = `
    const text = Buffer.from('한');
    process.stdout.write(text.subarray(0, 1));
    setTimeout(() => process.stdout.write(text.subarray(1)), 100);
  `;
  const result = await runCommand([process.execPath, '-e', script]);
  assert.equal(result.ok, true);
  assert.equal(result.tail, '한');
});

test('an abort waits for close and reports a process cleanup failure', async () => {
  const controller = new AbortController();
  const child = new ChildProcess();
  const spawnFn = new Proxy(spawn, { apply: () => child });
  const tracked = deferred();
  let killed = false;
  const killTree = Object.assign(async (target: ChildProcess) => {
    assert.equal(target, child);
    killed = true;
    throw new Error('cleanup refused');
  }, {
    track: async (target: ChildProcess) => {
      assert.equal(target, child);
      tracked.resolve();
      controller.abort();
    },
  });
  let settled = false;
  const pending = runCommand([process.execPath], { signal: controller.signal, spawnFn, killTree }, 1000)
    .finally(() => { settled = true; });
  await Promise.race([pending, tracked.promise]);
  await setImmediate();
  assert.equal(killed, true);
  assert.equal(settled, false);
  child.emit('close', 0);
  assert.deepEqual(await pending, { ok: false, code: 0, tail: '\n(프로세스 정리 실패: cleanup refused)', timedOut: false });
});
