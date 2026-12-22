// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { HubServer } from '../src/hub/server.js';
import { Notifier } from '../src/hub/notifier.js';
import { TelegramBot } from '../src/hub/telegram.js';
import { CONFIG_FILE } from '../src/shared/constants.js';

const PORT = 7940;
const TOKEN = 'settings-save-token';
const FULL = '8662133800:AAH-not-a-real-token';
const BROKEN = '{"hub":{"token":"keep",';

const hub = new HubServer({
  hub: { host: '127.0.0.1', port: PORT, token: TOKEN },
  notifications: { desktop: false, sound: false },
} as any);

before(() => hub.start());
after(() => hub.stop());
beforeEach(() => { put({ hub: { token: 'keep' } }); });

function put(content: unknown): Buffer {
  fs.writeFileSync(CONFIG_FILE, typeof content === 'string' ? content : JSON.stringify(content));
  return fs.readFileSync(CONFIG_FILE);
}

const saved = (): any => JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));

async function call(path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(3000),
  });
  return { status: res.status, body: await res.json() };
}

function watchNotifier(t: TestContext): () => object[] {
  t.mock.method(TelegramBot.prototype, 'startPolling', () => {});
  const configure = t.mock.method(Notifier.prototype, 'configure');
  return () => configure.mock.calls.map((c) => c.arguments[0]).filter((o) => 'webhooks' in o || 'telegramBot' in o);
}

test('opening the notification settings never rewrites a broken config', async () => {
  const bytes = put(BROKEN);
  for (const path of ['/api/webhooks', '/api/telegram']) {
    const r = await call(path);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /^config\.json can't be read: /);
    assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
  }
});

test('saving webhooks or Telegram is refused while the config is broken', async (t) => {
  const applied = watchNotifier(t);
  const bytes = put(BROKEN);
  const requests: [string, unknown][] = [
    ['/api/webhooks', { webhooks: [{ url: 'http://127.0.0.1:9/hook' }] }],
    ['/api/telegram', { telegram: { botToken: FULL, chatId: '1', enabled: true } }],
    ['/api/telegram', { telegram: { botToken: '86621338...', chatId: '1', enabled: true } }],
  ];
  for (const [path, body] of requests) {
    const r = await call(path, body);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /^config\.json can't be read: /);
    assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
  }
  assert.deepEqual(applied(), []);
});

test('malformed Telegram values get an answer', async (t) => {
  const applied = watchNotifier(t);
  const bytes = put({ hub: { token: 'keep' }, telegram: { botToken: 12345, chatId: '1', enabled: false } });
  const malformed: unknown[] = [
    undefined, null, 'x', [],
    { chatId: '1', enabled: true },
    { botToken: 12345, chatId: '1', enabled: true },
    { botToken: FULL, chatId: 1, enabled: true },
    { botToken: FULL, chatId: '1', enabled: 'yes' },
  ];
  for (const telegram of malformed) {
    const r = await call('/api/telegram', { telegram });
    assert.deepEqual(r, { status: 400, body: { error: 'Invalid Telegram settings' } }, JSON.stringify(telegram));
  }
  assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
  assert.deepEqual(applied(), []);

  const read = await call('/api/telegram');
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.telegram, { botToken: '', chatId: '1', enabled: false });

  const masked = await call('/api/telegram', { telegram: { botToken: '12345...', chatId: '1', enabled: true } });
  assert.equal(masked.status, 400);
  assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
});

test('saving webhooks keeps the other keys', async (t) => {
  const applied = watchNotifier(t);
  const original = { hub: { token: 'keep', extra: 1 }, unknown: { a: 1 } };
  put(original);
  const webhooks = [{ url: 'http://127.0.0.1:9/hook' }];
  assert.equal((await call('/api/webhooks', { webhooks })).status, 200);
  assert.deepEqual(saved(), { ...original, webhooks });
  assert.deepEqual(applied(), [{ webhooks }]);
  assert.deepEqual((await call('/api/webhooks')).body, { webhooks });
  await call('/api/webhooks', { webhooks: [] });
});

test('saving Telegram keeps the other keys and restores the masked token', async (t) => {
  const applied = watchNotifier(t);
  const original = { hub: { token: 'keep', extra: 1 }, telegram: { botToken: FULL, chatId: '1', enabled: false }, unknown: { a: 1 } };
  put(original);
  const { botToken } = (await call('/api/telegram')).body.telegram;
  assert.equal(botToken, '86621338...');
  assert.equal((await call('/api/telegram', { telegram: { botToken, chatId: '2', enabled: true } })).status, 200);
  assert.deepEqual(saved(), { ...original, telegram: { botToken: FULL, chatId: '2', enabled: true } });
  assert.equal(applied().length, 1);
  assert.equal((await call('/api/telegram', { telegram: { botToken, chatId: '2', enabled: false } })).status, 200);
});
