import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexSupervisor, adapterEnv, resolveAdapterScript } from '../src/hub/codex-supervisor.js';
import { logger } from '../src/shared/logger.js';

class FakeChild extends EventEmitter {
  ended = false;
  killed = false;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = Object.assign(new EventEmitter(), { end: () => { this.ended = true; } });
  kill() { this.killed = true; return true; }
}

function harness(graceMs = 3000, env?: NodeJS.ProcessEnv) {
  const children: FakeChild[] = [];
  const args: string[][] = [];
  const options: any[] = [];
  const sup = new CodexSupervisor('/x/codex/main.js', {
    spawnFn: (_cmd, a, o) => {
      args.push(a);
      options.push(o);
      const c = new FakeChild();
      children.push(c);
      return c as any;
    },
    minDelayMs: 10,
    maxDelayMs: 40,
    stopGraceMs: graceMs,
    env,
  });
  return { sup, children, args, options };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('launches the adapter with stdin watching', () => {
  const { sup, args } = harness();
  sup.start();
  assert.deepEqual(args[0], ['/x/codex/main.js', '--watch-stdin']);
  sup.stop();
});

test('restarts after a crash', async () => {
  const { sup, children } = harness();
  sup.start();
  children[0].emit('exit', 1, null);
  await sleep(30);
  assert.equal(children.length, 2);
  sup.stop();
});

test('a clean exit is not restarted', async () => {
  const { sup, children } = harness();
  sup.start();
  children[0].emit('exit', 0, null);
  await sleep(30);
  assert.equal(children.length, 1);
  sup.stop();
});

test('spawns detached with piped stdio', () => {
  const { sup, options } = harness();
  sup.start();
  assert.equal(options[0].detached, true);
  assert.deepEqual(options[0].stdio, ['pipe', 'pipe', 'pipe']);
  sup.stop();
});

test('stop closes stdin without killing, then kills after the grace period', async () => {
  const { sup, children } = harness(50);
  sup.start();
  sup.stop();
  assert.equal(children[0].ended, true);
  assert.equal(children[0].killed, false);
  await sleep(120);
  assert.equal(children[0].killed, true);
});

test('a child that exits within the grace period is never killed', async () => {
  const { sup, children } = harness(50);
  sup.start();
  sup.stop();
  children[0].emit('exit', 0, null);
  await sleep(120);
  assert.equal(children[0].killed, false);
});

test('an exit after stop never restarts', async () => {
  const { sup, children } = harness(50);
  sup.start();
  sup.stop();
  children[0].emit('exit', 1, null);
  await sleep(40);
  assert.equal(children.length, 1);
});

test('a clean exit is reported as ended until the next start', () => {
  const { sup, children } = harness();
  sup.start();
  assert.equal(sup.ended, false);
  children[0].emit('exit', 0, null);
  assert.equal(sup.ended, true);
  sup.start();
  assert.equal(sup.ended, false);
  children[1].emit('exit', 1, null);
  assert.equal(sup.ended, false);
  sup.stop();
});

test('an exit the hub asked for is not reported as ended', async () => {
  const { sup, children } = harness();
  sup.start();
  const stopped = sup.stop();
  children[0].emit('exit', 0, null);
  await stopped;
  assert.equal(sup.ended, false);
});

test('pid follows the current child', async () => {
  const { sup, children } = harness();
  assert.equal(sup.pid, undefined);
  sup.start();
  Object.assign(children[0], { pid: 11 });
  assert.equal(sup.pid, 11);
  children[0].emit('exit', 1, null);
  assert.equal(sup.pid, undefined);
  await sleep(30);
  Object.assign(children[1], { pid: 22 });
  assert.equal(sup.pid, 22);
  const stopped = sup.stop();
  assert.equal(sup.pid, 22);
  children[1].emit('exit', 0, null);
  await stopped;
  assert.equal(sup.pid, undefined);
});

test('waitForExit resolves when a killed child exits', async () => {
  const { sup, children } = harness(10);
  sup.start();
  Object.assign(children[0], { pid: 11 });
  // The kill timer does not keep the process alive on its own.
  await Promise.all([sup.stop(), sleep(30)]);
  assert.equal(children[0].killed, true);
  assert.equal(sup.pid, 11);
  let gone = false;
  const waiting = sup.waitForExit(5000).then(() => { gone = true; });
  await sleep(20);
  assert.equal(gone, false);
  children[0].emit('exit', null, 'SIGTERM');
  await waiting;
  assert.equal(sup.pid, undefined);
  await sup.waitForExit(5000);
});

test('waitForExit warns and gives up on a child that never exits', async (t) => {
  const warn = t.mock.method(logger, 'warn', () => {});
  const { sup, children } = harness(10);
  sup.start();
  Object.assign(children[0], { pid: 11 });
  await Promise.all([sup.stop(), sleep(30)]);
  await sup.waitForExit(20);
  assert.equal(warn.mock.calls.at(-1)!.arguments[0], 'Codex adapter (PID: 11) is still running 20ms after it was killed');
  assert.equal(children[0].listenerCount('exit'), 1);
});

test('every start and exit is reported after the state has changed', async () => {
  const children: FakeChild[] = [];
  const seen: Array<[pid: number | undefined, ended: boolean]> = [];
  const sup: CodexSupervisor = new CodexSupervisor('/x/codex/main.js', {
    spawnFn: () => {
      const child = Object.assign(new FakeChild(), { pid: children.length + 1 });
      children.push(child);
      return child as any;
    },
    minDelayMs: 10,
    onChange: () => { seen.push([sup.pid, sup.ended]); },
  });
  sup.start();
  children[0].emit('exit', 1, null);
  await sleep(30);
  children[1].emit('exit', 0, null);
  assert.deepEqual(seen, [[1, false], [undefined, false], [2, false], [undefined, true]]);
});

test('a process that could not be started is tried again, and stop has nothing to wait for', async (t) => {
  t.mock.method(logger, 'warn', () => {});
  const children: FakeChild[] = [];
  let changes = 0;
  const sup = new CodexSupervisor('/x/codex/main.js', {
    spawnFn: () => {
      const child = new FakeChild();
      children.push(child);
      return child as any;
    },
    minDelayMs: 10,
    maxDelayMs: 40,
    onChange: () => { changes += 1; },
  });
  sup.start();
  assert.equal(changes, 1);
  children[0].emit('error', new Error('spawn EPERM'));
  assert.equal(changes, 2);
  assert.equal(sup.ended, false);
  await sleep(30);
  assert.equal(children.length, 2, 'started again after the delay');

  children[1].emit('error', new Error('spawn EPERM'));
  const settled = await Promise.race([
    Promise.all([sup.stop(), sup.waitForExit(5000)]).then(() => 'stopped'),
    sleep(200).then(() => 'still waiting'),
  ]);
  assert.equal(settled, 'stopped');
  await sleep(80);
  assert.equal(children.length, 2, 'no restart after stop');
});

test('an error from a running child or from an earlier one changes nothing', async (t) => {
  t.mock.method(logger, 'warn', () => {});
  const { sup, children } = harness(10);
  sup.start();
  Object.assign(children[0], { pid: 11 });
  children[0].emit('error', new Error('kill EPERM'));
  await sleep(30);
  assert.equal(sup.pid, 11);
  assert.equal(children.length, 1);
  children[0].emit('exit', 1, null);
  await sleep(30);
  Object.assign(children[1], { pid: 22 });
  Object.assign(children[0], { pid: undefined });
  children[0].emit('error', new Error('late'));
  await sleep(30);
  assert.equal(sup.pid, 22);
  assert.equal(children.length, 2);
  sup.stop();
});

test('resolveAdapterScript finds the adapter next to the hub or the bundled CLI', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-dist-'));
  fs.mkdirSync(path.join(root, 'hub'));
  assert.equal(resolveAdapterScript(path.join(root, 'hub')), undefined);
  fs.mkdirSync(path.join(root, 'codex'));
  fs.writeFileSync(path.join(root, 'codex', 'main.js'), '');
  assert.equal(resolveAdapterScript(path.join(root, 'hub')), path.join(root, 'codex', 'main.js'));
  assert.equal(resolveAdapterScript(root), path.join(root, 'codex', 'main.js'));
});

test('the adapter gets the environment it was given', () => {
  const env = { CLAUDE_ALARM_HUB_HOST: '127.0.0.1', CLAUDE_ALARM_HUB_PORT: '7900' };
  const { sup, options } = harness(3000, env);
  sup.start();
  assert.deepEqual(options[0].env, env);
  sup.stop();
});

test('without an environment the adapter inherits the hub one', () => {
  const { sup, options } = harness();
  sup.start();
  assert.equal('env' in options[0], false);
  sup.stop();
});

test('adapterEnv points at the hub itself and keeps the token out of the environment', () => {
  const base = {
    PATH: '/bin',
    CLAUDE_ALARM_HUB_HOST: 'other-pc',
    CLAUDE_ALARM_HUB_PORT: '9999',
    CLAUDE_ALARM_HUB_TOKEN: 'other-token',
  };
  const env = adapterEnv(base, { host: '0.0.0.0', port: 7900 });
  assert.deepEqual(env, { PATH: '/bin', CLAUDE_ALARM_HUB_HOST: '0.0.0.0', CLAUDE_ALARM_HUB_PORT: '7900' });
  assert.equal(base.CLAUDE_ALARM_HUB_TOKEN, 'other-token');
});
