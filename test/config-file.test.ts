// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { CONFIG_DIR, CONFIG_FILE } from '../src/shared/constants.js';
import { ConfigFileError, readConfigFile, setCodexEnabled, updateConfig } from '../src/shared/config.js';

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
