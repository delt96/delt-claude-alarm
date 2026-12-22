// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { OwnerState } from '../src/codex/instance-lock.js';
import { CodexControl, codexCommandReader } from '../src/hub/codex-control.js';
import type { CodexSupervisor } from '../src/hub/codex-supervisor.js';
import { SettingsError } from '../src/hub/features.js';
import { ConfigFileError } from '../src/shared/config.js';
import { CONFIG_FILE } from '../src/shared/constants.js';
import { logger } from '../src/shared/logger.js';
import { deferred } from './helpers/flow-engine-fixture.js';
import { flush } from './helpers/shutdown-clock.js';

class FakeSupervisor {
  pid?: number;
  ended = false;
  stops = 0;
  waits: number[] = [];
  stopGate?: Promise<void>;
  exitGate?: Promise<void>;
  constructor(private readonly nextPid: number) {}
  start(): void { this.pid = this.nextPid; }
  async stop(): Promise<void> {
    this.stops++;
    await this.stopGate;
  }
  async waitForExit(ms: number): Promise<void> {
    this.waits.push(ms);
    await this.exitGate;
    this.pid = undefined;
  }
  stoppedByCli(): void {
    this.pid = undefined;
    this.ended = true;
  }
}

const writeConfig = (content: unknown) => {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, typeof content === 'string' ? content : JSON.stringify(content));
};
const savedCodex = () => JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).codex;

function setup(t: TestContext, enabled = false) {
  t.mock.method(logger, 'info', () => {});
  writeConfig({ hub: { token: 'keep' }, codex: { command: 'my-codex', enabled } });
  const made: FakeSupervisor[] = [];
  const fx = {
    made,
    owner: async (): Promise<OwnerState> => ({ state: 'absent' }),
    installed: true,
    ready: false,
    hubStopping: false,
    files: true,
    changes: 0,
    onChanged: () => {},
    running: () => made.filter((s) => s.pid !== undefined),
    ownedBy: (pid: number) => { fx.owner = async () => ({ state: 'running', pid }); },
    status: async () => (await control.status()).status,
  };
  const control = new CodexControl({
    enabled,
    makeSupervisor: () => {
      if (!fx.files) return undefined;
      const supervisor = new FakeSupervisor(100 + made.length);
      made.push(supervisor);
      return supervisor as unknown as CodexSupervisor;
    },
    owner: () => fx.owner(),
    installed: () => fx.installed,
    ready: () => fx.ready,
    stopping: () => fx.hubStopping,
    changed: () => { fx.changes++; fx.onChanged(); },
  });
  return { fx, control };
}

const HUB_STOPPING = new SettingsError(409, 'The hub is stopping');

test('a switch that is off starts nothing and shows off', async (t) => {
  const { fx, control } = setup(t);
  fx.installed = false;
  control.start();
  assert.deepEqual(await control.status(), { enabled: false, status: 'off' });
  assert.equal(fx.made.length, 0);
});

test('an adapter that is ready shows running', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  fx.ownedBy(100);
  fx.ready = true;
  fx.installed = false;
  assert.deepEqual(await control.status(), { enabled: true, status: 'running' });
});

test('an adapter that is not ready yet shows waiting, also while the control pipe gives no clear answer', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  assert.deepEqual(await control.status(), { enabled: true, status: 'waiting' });
  fx.owner = async () => ({ state: 'unknown', error: 'no answer within 1000ms' });
  assert.equal(await fx.status(), 'waiting');
});

test('a missing Codex shows not_found', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  fx.installed = false;
  assert.deepEqual(await control.status(), { enabled: true, status: 'not_found' });
});

test('an adapter ended by codex stop, or one whose files are missing, shows stopped', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  fx.made[0].stoppedByCli();
  fx.ready = true;
  assert.deepEqual(await control.status(), { enabled: true, status: 'stopped' });

  const warn = t.mock.method(logger, 'warn', () => {});
  const other = setup(t, true);
  other.fx.files = false;
  other.control.start();
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(await other.control.status(), { enabled: true, status: 'stopped' });
});

test('an adapter the hub did not start shows external whether the switch is on or off', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  fx.ownedBy(4242);
  fx.ready = true;
  assert.deepEqual(await control.status(), { enabled: true, status: 'external' });
  await control.setEnabled(false);
  assert.deepEqual(await control.status(), { enabled: false, status: 'external' });
  await control.setEnabled(true);
  assert.equal(fx.running().length, 1);
  assert.deepEqual(await control.status(), { enabled: true, status: 'external' });
});

test('a child that changes while the owner is looked up is not taken for an outside adapter', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  const answer = deferred<OwnerState>();
  fx.owner = () => answer.promise;
  const before = control.status();
  fx.made[0].pid = 555;
  answer.resolve({ state: 'running', pid: 100 });
  assert.equal((await before).status, 'waiting');

  const later = deferred<OwnerState>();
  fx.owner = () => later.promise;
  const after = control.status();
  fx.made[0].pid = 666;
  later.resolve({ state: 'running', pid: 666 });
  assert.equal((await after).status, 'waiting');
});

test('an adapter being stopped shows stopping and tells the screen before and after', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  fx.ownedBy(100);
  const gate = deferred();
  fx.made[0].stopGate = gate.promise;
  const seen: Promise<unknown>[] = [];
  fx.onChanged = () => { seen.push(control.status()); };
  const off = control.setEnabled(false);
  await flush();
  assert.equal(fx.changes, 1);
  assert.deepEqual(savedCodex(), { command: 'my-codex', enabled: false });
  assert.deepEqual(await control.status(), { enabled: false, status: 'stopping' });
  fx.owner = async () => ({ state: 'absent' });
  gate.resolve();
  await off;
  assert.equal(fx.changes, 2);
  assert.deepEqual(fx.made[0].waits, [2000]);
  assert.deepEqual(await Promise.all(seen), [{ enabled: false, status: 'stopping' }, { enabled: false, status: 'off' }]);
});

test('turning off an adapter that has already ended tells the screen', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  fx.made[0].stoppedByCli();
  await control.setEnabled(false);
  assert.ok(fx.changes >= 1);
  assert.deepEqual(await control.status(), { enabled: false, status: 'off' });

  const none = setup(t);
  await none.control.setEnabled(false);
  assert.equal(none.fx.changes, 1);
});

test('off then on while the adapter is stopping leaves exactly one adapter', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  const stop = deferred();
  const exit = deferred();
  fx.made[0].stopGate = stop.promise;
  fx.made[0].exitGate = exit.promise;
  const off = control.setEnabled(false);
  const on = control.setEnabled(true);
  await flush();
  assert.equal(fx.made.length, 1);
  stop.resolve();
  await flush();
  assert.equal(fx.made.length, 1);
  exit.resolve();
  await Promise.all([off, on]);
  assert.equal(fx.made.length, 2);
  assert.deepEqual(fx.running(), [fx.made[1]]);
  assert.equal(savedCodex().enabled, true);
  assert.deepEqual(await control.status(), { enabled: true, status: 'waiting' });
});

test('on starts a new adapter after codex stop and none next to a live one', async (t) => {
  const { fx, control } = setup(t);
  await control.setEnabled(true);
  await control.setEnabled(true);
  assert.equal(fx.made.length, 1);
  fx.made[0].stoppedByCli();
  await control.setEnabled(true);
  assert.equal(fx.made.length, 2);
  assert.deepEqual(fx.running(), [fx.made[1]]);
  assert.equal(await fx.status(), 'waiting');
});

test('without the adapter files nothing is saved', async (t) => {
  const { fx, control } = setup(t);
  fx.files = false;
  await assert.rejects(control.setEnabled(true), new SettingsError(409, 'The Codex adapter files were not found next to the hub'));
  assert.equal(savedCodex().enabled, false);
  assert.deepEqual(await control.status(), { enabled: false, status: 'off' });
});

test('a config that cannot be saved leaves the adapter as it is and the next request works', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  writeConfig('{');
  await assert.rejects(control.setEnabled(false), ConfigFileError);
  assert.equal(fx.made[0].stops, 0);
  assert.deepEqual(await control.status(), { enabled: true, status: 'waiting' });
  writeConfig({ codex: 'on' });
  await assert.rejects(control.setEnabled(false), new SettingsError(409, 'codex in config.json must be an object'));
  assert.equal(fx.made[0].stops, 0);
  writeConfig({});
  await control.setEnabled(false);
  assert.deepEqual(savedCodex(), { enabled: false });
  assert.deepEqual(fx.running(), []);
});

test('the hub waits for an adapter that is stopping', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  const gate = deferred();
  fx.made[0].stopGate = gate.promise;
  const off = control.setEnabled(false);
  await flush();
  let stopped = false;
  const stop = control.stop().then(() => { stopped = true; });
  await flush();
  assert.equal(stopped, false);
  gate.resolve();
  await Promise.all([off, stop]);
  assert.equal(fx.made[0].stops, 1);
});

test('the hub stop ends a running adapter and refuses later requests', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  await control.stop();
  assert.equal(fx.made[0].stops, 1);
  assert.deepEqual(fx.running(), []);
  await assert.rejects(control.setEnabled(true), HUB_STOPPING);
  assert.equal(fx.made.length, 1);
  assert.equal(savedCodex().enabled, true);
});

test('a request queued behind the hub stop starts nothing', async (t) => {
  const { fx, control } = setup(t, true);
  control.start();
  const gate = deferred();
  fx.made[0].stopGate = gate.promise;
  const off = control.setEnabled(false);
  const on = assert.rejects(control.setEnabled(true), HUB_STOPPING);
  await flush();
  fx.hubStopping = true;
  gate.resolve();
  await Promise.all([off, on]);
  assert.equal(fx.made.length, 1);
  assert.equal(savedCodex().enabled, false);
});

test('the command comes from the file, or from the last readable one', () => {
  writeConfig({ codex: { command: 'one' } });
  const command = codexCommandReader('start');
  assert.equal(command(), 'one');
  writeConfig('{');
  assert.equal(command(), 'one');
  assert.equal(codexCommandReader('start')(), 'start');
  assert.equal(codexCommandReader(5)(), 'codex');
  for (const codex of [{ command: 5 }, true, undefined]) {
    writeConfig({ codex });
    assert.equal(command(), 'codex');
  }
});
