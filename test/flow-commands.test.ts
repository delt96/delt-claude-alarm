import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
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

async function waitUntil(pred: () => boolean, ms: number): Promise<boolean> {
  const started = Date.now();
  while (!pred()) {
    if (Date.now() - started > ms) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

test('a timeout ends the process tree and reports timedOut', { skip: process.platform !== 'win32', timeout: 30_000 }, async (t) => {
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
  // Cold node starts under a loaded full suite can take seconds; the limit only has to outlast writing the PID file.
  const limitMs = 5000;
  const running = runCommand([process.execPath, '-e', script, pidFile], {}, limitMs);
  assert.ok(await waitUntil(() => fs.existsSync(pidFile), limitMs), 'the command never wrote its PID file');
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  const pids: number[] = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pids.every((pid) => Number.isInteger(pid) && pid > 0));
  // Windows reports a killed process gone a little after taskkill returns.
  await waitUntil(() => !pids.some(isAlive), 3000);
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

test('a timeout returns when both cleanup and close stall', { timeout: 2000 }, async () => {
  const child = Object.assign(new ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const spawnFn = new Proxy(spawn, { apply: () => child });
  let cleanupStarted = false;
  const killTree = async (target: ChildProcess) => {
    assert.equal(target, child);
    cleanupStarted = true;
    target.emit('exit', 7);
    return new Promise<void>(() => {});
  };
  const result = await runCommand([process.execPath], { spawnFn, killTree, closeGraceMs: 25 }, 10);
  assert.equal(cleanupStarted, true);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.deepEqual(result, {
    ok: false, code: 7, tail: '\n(프로세스 정리 실패: 정리 뒤 25ms 안에 끝나지 않음)', timedOut: true,
  });
});

test('an abort returns when a grandchild holds stdout open after the command exits', { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-command-inherited-stdout-'));
  const pidFile = path.join(dir, 'grandchild.pid');
  const controller = new AbortController();
  let command: ChildProcess | undefined;
  t.after(() => {
    try {
      if (command && command.exitCode === null && command.signalCode === null) command.kill();
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) process.kill(pid);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const grandchildScript = `
    require('node:fs').writeFileSync(process.argv[1], String(process.pid));
    process.stdout.write('ready');
    setTimeout(() => {}, 20000);
  `;
  // Give the grandchild an independent lifetime on Windows while it inherits stdout.
  const script = `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}, process.argv[1]],
      { stdio: ['ignore', 'inherit', 'ignore'], windowsHide: true, detached: true });
    setInterval(() => {}, 1000);
  `;
  const spawnFn = new Proxy(spawn, {
    apply(target, thisArg, args) {
      const child: ChildProcess = Reflect.apply(target, thisArg, args);
      command = child;
      child.stdout?.once('data', () => controller.abort());
      return child;
    },
  });
  let stdoutHeldOpen = false;
  const killTree = async (child: ChildProcess) => {
    const exited = once(child, 'exit');
    assert.equal(child.kill(), true);
    await exited;
    stdoutHeldOpen = child.stdout?.destroyed === false;
  };
  const result = await runCommand([process.execPath, '-e', script, pidFile], {
    signal: controller.signal, spawnFn, killTree, closeGraceMs: 250,
  });
  assert.equal(isAlive(Number(fs.readFileSync(pidFile, 'utf8'))), true, 'grandchild survived the direct-child kill');
  assert.equal(stdoutHeldOpen, true, JSON.stringify(result));
  assert.equal(command?.stdout?.destroyed, true);
  assert.deepEqual(result, {
    ok: false, code: command?.exitCode, tail: 'ready\n(프로세스 정리 실패: 정리 뒤 250ms 안에 끝나지 않음)', timedOut: false,
  });
});
