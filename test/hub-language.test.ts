// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import WebSocket from 'ws';
import { HubServer } from '../src/hub/server.js';
import { ensureConfigDir, readConfigFile } from '../src/shared/config.js';
import { CONFIG_FILE } from '../src/shared/constants.js';
import { hubLanguage, readLanguageSetting, system } from '../src/shared/language.js';

const PORT = 7947;
const TOKEN = 'language-test';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
let hub: HubServer;
const sockets: WebSocket[] = [];

before(async () => {
  ensureConfigDir();
  hub = new HubServer(
    { hub: { host: '127.0.0.1', port: PORT, token: TOKEN }, notifications: { desktop: false, sound: false } } as any,
    { readGeminiLimits: async () => null },
  );
  await hub.start();
});

after(async () => {
  for (const ws of sockets) ws.terminate();
  await hub.stop();
});

beforeEach(async () => {
  fs.writeFileSync(CONFIG_FILE, '{}');
  await post('/api/language', { language: 'auto' });
});

function post(path: string, body: unknown, headers: Record<string, string> = AUTH): Promise<Response> {
  return fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Connection: 'close', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
}

async function until<T>(read: () => T | undefined): Promise<T> {
  const end = Date.now() + 3000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    assert.ok(Date.now() < end, 'timed out waiting for a dashboard message');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function dashboard() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/dashboard`, { headers: AUTH });
  sockets.push(ws);
  const inbox: any[] = [];
  ws.on('message', (data) => inbox.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  await until(() => inbox.find((m) => m.type === 'hub_info'));
  let seen = inbox.length;
  return {
    inbox,
    async next(type: string): Promise<any> {
      const found = await until(() => inbox.slice(seen).find((m) => m.type === type));
      seen = inbox.indexOf(found) + 1;
      return found;
    },
  };
}

test('the language is saved, sent first to a new dashboard and pushed to the open ones', async () => {
  const open = await dashboard();
  assert.deepEqual(open.inbox[0], { type: 'language', setting: 'auto' });
  assert.equal((await post('/api/language', { language: 'ko' })).status, 200);
  assert.deepEqual(await open.next('language'), { type: 'language', setting: 'ko' });
  assert.equal(readConfigFile().language, 'ko');
  assert.deepEqual((await dashboard()).inbox[0], { type: 'language', setting: 'ko' });
  const read = await fetch(`http://127.0.0.1:${PORT}/api/language`, { headers: { ...AUTH, Connection: 'close' } });
  assert.deepEqual(await read.json(), { language: 'ko' });
});

test('only the three known values are saved', async () => {
  const bytes = fs.readFileSync(CONFIG_FILE);
  for (const language of ['fr', '', null, {}]) {
    const res = await post('/api/language', { language });
    assert.equal(res.status, 400, JSON.stringify(language));
    assert.deepEqual(await res.json(), { error: 'Invalid language' });
  }
  assert.equal((await post('/api/language', { language: 'ko' }, {})).status, 401);
  assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
});

test('a language is not saved over a config.json that cannot be read', async () => {
  fs.writeFileSync(CONFIG_FILE, '{ broken');
  const res = await post('/api/language', { language: 'ko' });
  assert.equal(res.status, 409);
  assert.match((await res.json() as { error: string }).error, /^config\.json can't be read: /);
  assert.equal(fs.readFileSync(CONFIG_FILE, 'utf8'), '{ broken');
});

test('a hand-written language that is not known counts as auto', () => {
  assert.equal(readLanguageSetting('Korean'), 'auto');
  assert.equal(readLanguageSetting(undefined), 'auto');
  assert.equal(readLanguageSetting('ko'), 'ko');
  assert.equal(readLanguageSetting('en'), 'en');
});

test('auto follows the PC', (t) => {
  const original = system.locale;
  t.after(() => { system.locale = original; });
  const read = ['ko-KR', 'ko', 'en-US', 'kok-IN'].map((locale) => {
    system.locale = () => locale;
    return hubLanguage('auto');
  });
  assert.deepEqual(read, ['ko', 'ko', 'en', 'en']);
  system.locale = () => 'ko-KR';
  assert.equal(hubLanguage('en'), 'en');
});
