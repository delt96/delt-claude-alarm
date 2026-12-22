// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { CONFIG_DIR, CONFIG_FILE } from '../src/shared/constants.js';
import {
  ConfigFileError, getOrCreateToken, hubTokenSource, currentToken, loadConfig, readConfigFile, readSavedToken, setCodexEnabled, setHubToken, updateConfig,
} from '../src/shared/config.js';

const BROKEN = ['{"hub":{"token":"keep",', '[]', ''];

const put = (text: string): Buffer => {
  fs.writeFileSync(CONFIG_FILE, text);
  return fs.readFileSync(CONFIG_FILE);
};
const saved = (): unknown => JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
const refusal = (start: string) => (err: unknown): boolean => {
  assert.ok(err instanceof ConfigFileError);
  assert.ok(err.message.startsWith(start), err.message);
  return true;
};

beforeEach(() => {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.rmSync(CONFIG_FILE, { force: true });
});

test('updateConfig changes one key and keeps everything else', () => {
  const original = {
    hub: { token: 'tok-0123456789abcdef', port: 7940, extra: 1 },
    telegram: { botToken: '123:abc', chatId: '1', enabled: false },
    flow: { enabled: false, custom: ['x'] },
    unknown: { a: 1 },
  };
  put(JSON.stringify(original));
  updateConfig((c) => { c.webhooks = []; });
  assert.deepEqual(saved(), { ...original, webhooks: [] });
});

for (const text of BROKEN) {
  test(`a broken file is refused and its bytes stay the same: ${JSON.stringify(text)}`, () => {
    const bytes = put(text);
    let called = false;
    assert.throws(() => readConfigFile(), refusal("config.json can't be read: "));
    assert.throws(() => updateConfig(() => { called = true; }), refusal("config.json can't be read: "));
    assert.equal(called, false);
    assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
  });
}

for (const text of BROKEN) {
  test(`loadConfig gives defaults without a token and never saves over ${JSON.stringify(text)}`, () => {
    const bytes = put(text);
    const config = loadConfig();
    assert.equal(config.hub.token, undefined);
    assert.equal(config.hub.port, 7900);
    assert.throws(() => setHubToken('my-own-token-value-123'), refusal("config.json can't be read: "));
    assert.throws(() => setHubToken(), refusal("config.json can't be read: "));
    assert.throws(() => getOrCreateToken(), refusal("config.json can't be read: "));
    assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);

    const source = hubTokenSource(undefined, config.hub.token);
    assert.equal(currentToken(source), undefined);
    put('{"hub":{"token":"repaired"}}');
    assert.equal(currentToken(source), 'repaired');
  });

  test(`the hub does not start and no token is made with ${JSON.stringify(text)}`, () => {
    const bytes = put(text);
    // If a hub got this far it would use the default port, where the real one may be.
    const guard = path.join(CONFIG_DIR, 'no-listen.mjs');
    fs.writeFileSync(guard, "import net from 'node:net';\nnet.Server.prototype.listen = () => { console.error('LISTENED'); process.exit(70); };\n");
    const runs = [['src/hub/server.ts'], ['src/cli.ts', 'hub', 'start']];
    // The rest read the file through the same function, so one kind of damage is enough for them.
    if (text === BROKEN[0]) {
      for (const args of [['hub', 'start', '-d'], ['token'], ['token', 'new'], ['token', 'set', 'my-own-token-value-123']]) runs.push(['src/cli.ts', ...args]);
    }
    for (const args of runs) {
      const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(guard).href, ...args], {
        encoding: 'utf8', timeout: 30_000, windowsHide: true,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1, args.join(' ') + result.stderr);
      assert.match(result.stderr, /config\.json can't be read: [^\n]+\n$/, args.join(' '));
      assert.doesNotMatch(result.stderr, /\n\s+at /, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
      assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes, args.join(' '));
    }
  });
}

test('loadConfig keeps the token and every key of a file with a BOM', () => {
  const original = { hub: { token: 'tok-0123456789abcdef', port: 7940, extra: 1 }, webhooks: [{ url: 'https://hooks.test/a' }], unknown: { a: 1 } };
  const bytes = put(String.fromCharCode(0xfeff) + JSON.stringify(original));
  const { hub, webhooks, unknown } = loadConfig() as unknown as typeof original;
  assert.deepEqual({ hub, webhooks, unknown }, { ...original, hub: { host: '127.0.0.1', ...original.hub } });
  assert.equal(readSavedToken(), 'tok-0123456789abcdef');
  assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
  setHubToken('my-own-token-value-123');
  assert.deepEqual((saved() as typeof original).unknown, { a: 1 });
});

test('a missing file, or a valid one without a token, still gets a token', () => {
  const made = loadConfig();
  assert.ok(made.hub.token);
  assert.deepEqual(saved(), JSON.parse(JSON.stringify(made)));
  put('{"hub":{"port":7940},"unknown":{"a":1}}');
  const { token } = loadConfig().hub;
  assert.ok(token);
  const file = saved() as { hub: unknown; unknown: unknown };
  assert.deepEqual([file.hub, file.unknown], [{ host: '127.0.0.1', port: 7940, token }, { a: 1 }]);
});

test('the reason never quotes the file, which holds tokens', () => {
  put('{"hub":{"token":secret-value}}');
  assert.throws(() => readConfigFile(), (err: Error) => {
    assert.match(err.message, /^config\.json can't be read: Unexpected token/);
    assert.doesNotMatch(err.message, /token":|secret/);
    return true;
  });
});

test('a BOM is accepted', () => {
  put(String.fromCharCode(0xfeff) + '{"hub":{"token":"keep"}}');
  assert.deepEqual(readConfigFile(), { hub: { token: 'keep' } });
  updateConfig((c) => { c.webhooks = []; });
  assert.deepEqual(saved(), { hub: { token: 'keep' }, webhooks: [] });
});

test('a missing file reads as an empty object', () => {
  assert.deepEqual(readConfigFile(), {});
  assert.equal(fs.existsSync(CONFIG_FILE), false);
  updateConfig((c) => { c.webhooks = []; });
  assert.deepEqual(saved(), { webhooks: [] });
});

test('nothing is written when mutate throws', () => {
  const bytes = put('{"hub":{"token":"keep"}}');
  const failure = new Error('no');
  assert.throws(() => updateConfig((c) => { c.hub = {}; throw failure; }), (err) => err === failure);
  assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
});

test('a failed write is reported and leaves the file and no temporary copy', (t) => {
  const bytes = put('{"hub":{"token":"keep"}}');
  t.mock.method(fs, 'renameSync', () => { throw new Error('EBUSY'); });
  assert.throws(() => updateConfig((c) => { c.webhooks = []; }), refusal("config.json can't be saved: EBUSY"));
  assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
  assert.deepEqual(fs.readdirSync(CONFIG_DIR).filter((name) => name.endsWith('.tmp')), []);
});

test('the temporary copy is created readable by the owner only', (t) => {
  const write = t.mock.method(fs, 'writeFileSync');
  updateConfig((c) => { c.webhooks = []; });
  assert.deepEqual(write.mock.calls.map((call) => (call.arguments[2] as { mode?: number } | undefined)?.mode), [0o600]);
});

test('setCodexEnabled leaves a broken file alone', () => {
  const bytes = put(BROKEN[0]);
  assert.throws(() => setCodexEnabled(true), ConfigFileError);
  assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
});

test('codex enable and disable report a broken file and exit with 1', () => {
  const bytes = put(BROKEN[0]);
  for (const sub of ['enable', 'disable']) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'codex', sub], {
      encoding: 'utf8', timeout: 20_000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /^config\.json can't be read: [^\n]+\n$/);
    assert.equal(result.stdout, '');
    assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
  }
});
