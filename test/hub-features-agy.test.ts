// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { agyFiles, type AgyLaunch } from '../src/agy/install.js';
import { FeatureSettings, type FeatureOptions } from '../src/hub/features.js';
import { COOKIE, FEATURES, REMOTE, featureHub, until } from './helpers/hub-features-fixture.js';

const PORT = 7944;
const AGY = `${FEATURES}/agy`;
const NAME = 'claude-alarm';
const RULE = 'mcp(claude-alarm/*)';
const LAUNCH: AgyLaunch = { node: 'C:/node/node.exe', cli: 'C:/npm/claude-alarm/dist/cli.js', hook: 'C:/npm/claude-alarm/dist/agy/hook.js' };

const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const put = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
};

async function startHub(t: TestContext, features: FeatureOptions = {}) {
  const fx = featureHub(t, PORT);
  const files = agyFiles(path.join(fx.dir, 'home'));
  const all = [files.mcpConfig, files.hooks, files.settings];
  const hub = await fx.start({ features: { agyFiles: files, agyLaunch: LAUNCH, aiInstalled: () => true, ...features } });
  const others = {
    mcp: { mcpServers: { other: { command: 'x', args: [] } } },
    hooks: { mine: { PreToolUse: [{ type: 'command', command: 'y' }] } },
    settings: { permissions: { deny: ['run(rm *)'], allow: ['read_file(*)'] }, trustedWorkspaces: ['C:/work'] },
  };
  put(files.mcpConfig, others.mcp);
  put(files.hooks, others.hooks);
  put(files.settings, others.settings);
  const agyState = async () => {
    const res = await fx.get(FEATURES);
    assert.equal(res.status, 200, res.text);
    return res.json.agy;
  };
  const turn = (enabled: unknown) => fx.post(AGY, { enabled });
  const accepted = async (enabled: boolean) => {
    const res = await turn(enabled);
    assert.deepEqual([res.status, res.json], [200, { ok: true }], res.text);
  };
  const bytes = () => all.map((file) => fs.readFileSync(file));
  const refused = async (enabled: unknown, status: number, error: string) => {
    const before = bytes();
    const res = await turn(enabled);
    assert.deepEqual([res.status, res.json], [status, { error }]);
    assert.deepEqual(bytes(), before);
    assert.deepEqual(all.filter((file) => fs.existsSync(`${file}.bak`)), []);
  };
  return { fx, hub, files, others, agyState, turn, accepted, refused, bytes };
}

test('agy turns on, repairs a partial setup and turns off, keeping other entries', async (t) => {
  const { fx, files, others, agyState, accepted } = await startHub(t);
  const config = fx.bytes();
  assert.deepEqual(await agyState(), { enabled: false, installed: true, setup: 'off' });
  const { inbox } = await fx.socket();
  const remote = await fx.socket(REMOTE);
  const news = () => inbox.filter((m) => m.type === 'features_changed').length;

  await accepted(true);
  await until(() => news() === 1);
  assert.deepEqual(await agyState(), { enabled: true, installed: true, setup: 'on' });
  assert.deepEqual(read(files.mcpConfig).mcpServers, { ...others.mcp.mcpServers, [NAME]: { command: LAUNCH.node, args: [LAUNCH.cli, 'serve', '--agent', 'agy'] } });
  assert.deepEqual(read(files.hooks).mine, others.hooks.mine);
  assert.deepEqual(read(files.settings).permissions, { deny: ['run(rm *)'], allow: ['read_file(*)', RULE] });

  const hooks = read(files.hooks);
  const whole = structuredClone(hooks);
  delete hooks[NAME].Stop;
  put(files.hooks, hooks);
  assert.deepEqual(await agyState(), { enabled: false, installed: true, setup: 'partial' });
  await accepted(true);
  assert.deepEqual(read(files.hooks), whole);
  assert.deepEqual(await agyState(), { enabled: true, installed: true, setup: 'on' });

  await accepted(false);
  await until(() => news() === 3);
  assert.deepEqual(await agyState(), { enabled: false, installed: true, setup: 'off' });
  assert.deepEqual([read(files.mcpConfig), read(files.hooks), read(files.settings)], [others.mcp, others.hooks, others.settings]);
  assert.deepEqual(fx.bytes(), config);
  assert.equal(remote.inbox.some((m) => m.type === 'features_changed'), false);
});

test('agy that is not installed can only be turned off', async (t) => {
  let installed = true;
  const { files, others, agyState, accepted, refused } = await startHub(t, { aiInstalled: () => installed });
  await accepted(true);
  installed = false;
  assert.deepEqual(await agyState(), { enabled: true, installed: false, setup: 'on' });
  await accepted(false);
  assert.deepEqual(await agyState(), { enabled: false, installed: false, setup: 'off' });
  assert.deepEqual(read(files.hooks), others.hooks);
  for (const file of [files.mcpConfig, files.hooks, files.settings]) fs.rmSync(`${file}.bak`);
  await refused(true, 409, 'agy is not installed on this PC');
});

test('an npx copy and a broken settings file are refused with the reason', async (t) => {
  const launch = { ...LAUNCH };
  const { files, agyState, refused } = await startHub(t, { agyLaunch: launch });
  launch.cli = 'C:/npm-cache/_npx/abc/node_modules/@delt/claude-alarm/dist/cli.js';
  await refused(true, 409, 'Install claude-alarm globally first (npm i -g @delt/claude-alarm); an npx copy can move.');
  launch.cli = LAUNCH.cli;

  put(files.settings, '{nope');
  const problem = `${files.settings} is not valid JSON; nothing was changed.`;
  await refused(true, 409, problem);
  await refused(false, 409, problem);
  assert.deepEqual(await agyState(), { enabled: false, installed: true, setup: 'unreadable', file: files.settings });
});

test('a write that fails half-way is reported as partly set up', async (t) => {
  const { fx, files, agyState, turn, accepted } = await startHub(t);
  const { inbox } = await fx.socket();
  const seen = inbox.length;
  const blocker = `${files.hooks}.bak`;
  fs.mkdirSync(blocker);
  const res = await turn(true);
  assert.equal(res.status, 409);
  assert.match(res.json.error, /^agy settings could not be changed: \S/);
  await until(() => inbox.slice(seen).some((m) => m.type === 'features_changed'));
  assert.deepEqual(await agyState(), { enabled: false, installed: true, setup: 'partial' });

  fs.rmdirSync(blocker);
  await accepted(true);
  assert.deepEqual(await agyState(), { enabled: true, installed: true, setup: 'on' });
});

test('without the build files the switch says so', async (t) => {
  const { refused, accepted } = await startHub(t, { agyLaunch: undefined });
  await refused(true, 409, 'The claude-alarm build files were not found next to the hub');
  await accepted(false);
});

test('bad bodies and a remote dashboard change nothing', async (t) => {
  const { fx, refused, bytes } = await startHub(t);
  for (const enabled of [undefined, null, 'true', 1]) await refused(enabled, 400, 'Invalid enabled');
  const before = bytes();
  assert.equal((await fx.post(AGY, { enabled: true, extra: 1 })).status, 400);
  assert.equal((await fx.post(AGY, { enabled: true }, REMOTE)).status, 403);
  assert.deepEqual(bytes(), before);
});

test('a request whose body arrives after the hub began to stop changes nothing', async (t) => {
  const { hub, bytes } = await startHub(t);
  const before = bytes();
  const handled = t.mock.method(FeatureSettings.prototype, 'handleHttp');
  const req = http.request({
    host: '127.0.0.1', port: PORT, path: AGY, method: 'POST', agent: false,
    headers: { ...COOKIE, 'Content-Type': 'application/json' },
  });
  const answered = once(req, 'response');
  req.write('{"enabled":');
  await until(() => handled.mock.callCount() === 1);
  const stopped = hub.stop();
  req.end('true}');
  const [res] = await answered;
  assert.equal(res.statusCode, 409);
  assert.deepEqual(JSON.parse(Buffer.concat(await res.toArray()).toString()), { error: 'The hub is stopping' });
  await stopped;
  assert.deepEqual(bytes(), before);
});
