// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import WebSocket from 'ws';
import { controlEndpoint, listenControl } from '../src/codex/instance-lock.js';
import { CodexSupervisor } from '../src/hub/codex-supervisor.js';
import type { FeatureOptions } from '../src/hub/features.js';
import { CONFIG_DIR } from '../src/shared/constants.js';
import { logger } from '../src/shared/logger.js';
import { deferred } from './helpers/flow-engine-fixture.js';
import { AUTH, FEATURES, REMOTE, TOKEN, featureHub, until } from './helpers/hub-features-fixture.js';

const PORT = 7943;
const CODEX = `${FEATURES}/codex`;
const NOT_THERE = 'C:/x/codex.exe';

class FakeChild extends EventEmitter {
  exited = false;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = Object.assign(new EventEmitter(), { end: () => { void this.finish(); } });
  constructor(readonly pid: number, private readonly gate?: Promise<void>) { super(); }
  kill() { return true; }
  exit(code: number) {
    this.exited = true;
    this.emit('exit', code, null);
  }
  private async finish() {
    await this.gate;
    this.exit(0);
  }
}

async function startHub(t: TestContext, codex?: unknown, features: FeatureOptions = {}) {
  t.mock.method(logger, 'info', () => {});
  const fx = featureHub(t, PORT);
  const children: FakeChild[] = [];
  const control = { exitGate: undefined as Promise<void> | undefined };
  const hub = await fx.start({
    config: codex === undefined ? {} : { codex },
    features: {
      makeCodexSupervisor: (onChange) => new CodexSupervisor('/fake/main.js', {
        spawnFn: () => {
          const child = new FakeChild(900_000_000 + children.length, control.exitGate);
          children.push(child);
          return child as any;
        },
        minDelayMs: 60_000,
        onChange,
      }),
      ...features,
    },
  });
  const codexState = async () => {
    const res = await fx.get(FEATURES);
    assert.equal(res.status, 200, res.text);
    return res.json.codex;
  };
  const turn = (enabled: unknown) => fx.post(CODEX, { enabled });
  const alive = () => children.filter((child) => !child.exited);
  return { fx, hub, children, control, codexState, turn, alive };
}

function adapterSocket(t: TestContext) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/codex`, { headers: AUTH });
  t.after(() => ws.terminate());
  const hello = (ready: boolean, host = 'some-pc') => ws.send(JSON.stringify({ type: 'adapter_hello', adapter: { id: 'a1', host, ready } }));
  return new Promise<{ ws: WebSocket; hello: typeof hello }>((resolve, reject) => {
    ws.once('open', () => resolve({ ws, hello }));
    ws.once('error', reject);
  });
}

test('Codex turns on and off without a restart', async (t) => {
  const { fx, turn, codexState, alive } = await startHub(t, { command: NOT_THERE, enabled: false });
  assert.deepEqual(await codexState(), { enabled: false, status: 'off' });
  const on = await turn(true);
  assert.deepEqual([on.status, on.json], [200, { ok: true }]);
  assert.deepEqual(fx.saved().codex, { command: NOT_THERE, enabled: true });
  assert.equal(fx.saved().hub.token, TOKEN);
  assert.equal(alive().length, 1);
  assert.deepEqual(await codexState(), { enabled: true, status: 'not_found' });

  const off = await turn(false);
  assert.deepEqual([off.status, off.json], [200, { ok: true }]);
  assert.deepEqual(fx.saved().codex, { command: NOT_THERE, enabled: false });
  assert.equal(alive().length, 0);
  assert.deepEqual(await codexState(), { enabled: false, status: 'off' });
});

test('a hub started with Codex on starts the adapter and stops it with the hub', async (t) => {
  const { hub, alive, codexState, fx } = await startHub(t, { command: NOT_THERE, enabled: true });
  assert.equal(alive().length, 1);
  const command = path.join(fx.dir, 'codex.exe');
  fs.writeFileSync(command, '');
  fx.write({ hub: { token: TOKEN }, codex: { command, enabled: true } });
  assert.deepEqual(await codexState(), { enabled: true, status: 'waiting' });
  await hub.stop();
  assert.equal(alive().length, 0);
});

test('a malformed codex block is refused and still readable', async (t) => {
  const { fx, turn, codexState, children } = await startHub(t);
  for (const codex of [true, null, []]) {
    fx.write({ hub: { token: TOKEN }, codex });
    const bytes = fx.bytes();
    const res = await turn(true);
    assert.deepEqual([res.status, res.json], [409, { error: 'codex in config.json must be an object' }]);
    assert.deepEqual(fx.bytes(), bytes);
    assert.deepEqual(await codexState(), { enabled: false, status: 'off' });
  }
  assert.equal(children.length, 0);
  fx.write({ hub: { token: TOKEN }, codex: { command: 5 } });
  assert.equal((await turn(true)).status, 200);
  assert.deepEqual(fx.saved().codex, { command: 5, enabled: true });
  assert.equal((await codexState()).enabled, true);
});

test('a broken config starts nothing', async (t) => {
  const { fx, turn, codexState, children } = await startHub(t);
  fx.write('{"codex":');
  const res = await turn(true);
  assert.equal(res.status, 409);
  assert.match(res.json.error, /^config\.json can't be read/);
  assert.equal(fx.bytes().toString(), '{"codex":');
  assert.equal(children.length, 0);
  assert.deepEqual(await codexState(), { enabled: false, status: 'off' });
});

test('without the adapter files the switch says so', async (t) => {
  const { fx, turn } = await startHub(t, undefined, { makeCodexSupervisor: undefined });
  const bytes = fx.bytes();
  const res = await turn(true);
  assert.deepEqual([res.status, res.json], [409, { error: 'The Codex adapter files were not found next to the hub' }]);
  assert.deepEqual(fx.bytes(), bytes);
});

test('the Codex switch takes only a boolean from a dashboard on this PC', async (t) => {
  const { fx, turn, children } = await startHub(t);
  const bytes = fx.bytes();
  for (const enabled of [undefined, 'true', 1]) {
    const res = await turn(enabled);
    assert.deepEqual([res.status, res.json], [400, { error: 'Invalid enabled' }]);
  }
  for (const headers of [AUTH, REMOTE]) assert.equal((await fx.post(CODEX, { enabled: true }, headers)).status, 403);
  assert.deepEqual(fx.bytes(), bytes);
  assert.equal(children.length, 0);
});

test('an adapter connection tells the settings screen', async (t) => {
  const { fx, codexState } = await startHub(t, { command: NOT_THERE, enabled: true });
  const { inbox } = await fx.socket();
  const told = async (act: () => void) => {
    const seen = inbox.length;
    act();
    await until(() => inbox.slice(seen).some((m) => m.type === 'features_changed'));
  };
  const link = await adapterSocket(t);
  await told(() => link.hello(false));
  assert.deepEqual(await codexState(), { enabled: true, status: 'not_found' });
  await told(() => link.hello(true));
  assert.deepEqual(await codexState(), { enabled: true, status: 'running' });
  await told(() => link.ws.close());
  assert.deepEqual(await codexState(), { enabled: true, status: 'not_found' });
});

test('an adapter seen from another address counts only when it runs on this PC', async (t) => {
  const { hub, codexState } = await startHub(t, { command: NOT_THERE, enabled: true });
  t.mock.method(hub as any, 'isLocalRequest', () => false);
  const link = await adapterSocket(t);
  link.hello(true, 'other-pc');
  await until(() => (hub as any).codexAdapterList().length === 1);
  assert.equal((await codexState()).status, 'not_found');
  link.hello(true, os.hostname());
  await until(codexState, (state) => state.status === 'running');
});

test('an adapter that ends by itself tells the settings screen', async (t) => {
  const { fx, children, codexState } = await startHub(t, { command: NOT_THERE, enabled: true });
  const { inbox } = await fx.socket();
  const seen = inbox.length;
  children[0].exit(0);
  await until(() => inbox.slice(seen).some((m) => m.type === 'features_changed'));
  assert.deepEqual(await codexState(), { enabled: true, status: 'stopped' });
});

test('the screen sees the adapter stopping, and an early turn-on leaves one adapter', async (t) => {
  const gate = deferred();
  const { fx, control, turn, codexState, alive, children } = await startHub(t);
  control.exitGate = gate.promise;
  assert.equal((await turn(true)).status, 200);
  control.exitGate = undefined;
  const { inbox } = await fx.socket();
  const seen = inbox.length;
  const off = turn(false);
  await until(() => inbox.slice(seen).some((m) => m.type === 'features_changed'));
  assert.deepEqual(await codexState(), { enabled: false, status: 'stopping' });
  const on = turn(true);
  gate.resolve();
  assert.deepEqual([(await off).status, (await on).status], [200, 200]);
  assert.equal(children.length, 2);
  assert.deepEqual(alive(), [children[1]]);
  assert.equal(fx.saved().codex.enabled, true);
});

test('an adapter started outside the hub is found through the control pipe', async (t) => {
  const { codexState } = await startHub(t);
  const lock = await listenControl(controlEndpoint(CONFIG_DIR), { pid: process.pid, token: TOKEN, onStop: () => {} });
  assert.equal(lock.kind, 'owner');
  try {
    assert.deepEqual(await codexState(), { enabled: false, status: 'external' });
  } finally {
    if (lock.kind === 'owner') await lock.close();
  }
  assert.deepEqual(await codexState(), { enabled: false, status: 'off' });
});
