import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseQuotaSummary, readOpenAgyLimits, readGeminiLimitsNow } from '../src/agy/usage.js';
import type { AgentLimits } from '../src/shared/types.js';

const SUMMARY = { response: { groups: [
  { displayName: 'Gemini Models', buckets: [
    { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.8194706, resetTime: '2026-12-23T02:17:48Z' },
    { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: '2026-12-19T06:47:47Z' } ] },
  { displayName: 'Claude and GPT models', buckets: [
    { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.1 } ] } ] } };

test('parseQuotaSummary maps the Gemini group of the language server answer', () => {
  const l = parseQuotaSummary(SUMMARY, 7)!;
  assert.equal(l.fiveHour!.usedPercent, 0);
  assert.equal(l.fiveHour!.resetsAt, Date.parse('2026-12-19T06:47:47Z'));
  assert.equal(Math.round(l.sevenDay!.usedPercent * 100) / 100, 18.05);
  assert.equal(l.sevenDay!.resetsAt, Date.parse('2026-12-23T02:17:48Z'));
  assert.equal(l.updatedAt, 7);
});

test('parseQuotaSummary finds the group by display name when bucket ids change', () => {
  const renamed = { response: { groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'g5', window: '5h', remainingFraction: 0.5 }] }] } };
  assert.equal(parseQuotaSummary(renamed, 1)!.fiveHour!.usedPercent, 50);
});

test('parseQuotaSummary rejects odd shapes', () => {
  for (const bad of [null, {}, { response: {} }, { response: { groups: [] } },
    { response: { groups: [SUMMARY.response.groups[1]] } },
    { response: { groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 'x' }] }] } }])
    assert.equal(parseQuotaSummary(bad, 1), null);
});

function daemonDir(files: Record<string, unknown>, mtimes: Record<string, number> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-daemon-'));
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
    if (mtimes[name] !== undefined) fs.utimesSync(file, mtimes[name], mtimes[name]);
  }
  return dir;
}

const entry = (pid: number, port: number, token = `tok-${port}`) => ({ pid, httpsPort: 0, httpPort: port, lsVersion: '1.6.1', csrfToken: token, subclientType: 'cli' });

test('readOpenAgyLimits asks the language server of an open agy with its CSRF token', async () => {
  const dir = daemonDir({ 'cli_58030.json': entry(11, 58030, 'secret') });
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const l = await readOpenAgyLimits({
    dir, now: () => 9, alive: () => true,
    post: async (url, headers) => { calls.push({ url, headers }); return SUMMARY; },
  });
  assert.equal(l!.updatedAt, 9);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:58030/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary');
  assert.equal(calls[0].headers['x-codeium-csrf-token'], 'secret');
});

test('readOpenAgyLimits tries the newest live agy first and falls through failures', async () => {
  const dir = daemonDir({
    'cli_1.json': entry(1, 1001),
    'cli_2.json': entry(2, 1002),
    'cli_3.json': entry(3, 1003),
    'broken.json': '{not json',
    'cli_4.json': { pid: 4, httpPort: 0, csrfToken: 'x' },
  }, { 'cli_1.json': 1000, 'cli_2.json': 3000, 'cli_3.json': 2000 });
  const tried: number[] = [];
  const l = await readOpenAgyLimits({
    dir, alive: (pid) => pid !== 2,
    post: async (url) => {
      const port = Number(new URL(url).port);
      tried.push(port);
      if (port === 1003) throw new Error('ECONNREFUSED');
      return SUMMARY;
    },
  });
  assert.notEqual(l, null);
  assert.deepEqual(tried, [1003, 1001]);
});

test('readOpenAgyLimits returns null when no agy is open', async () => {
  let posted = false;
  const post = async () => { posted = true; return SUMMARY; };
  assert.equal(await readOpenAgyLimits({ dir: path.join(os.tmpdir(), 'no-such-agy-daemon-dir'), post }), null);
  assert.equal(await readOpenAgyLimits({ dir: daemonDir({ 'cli_9.json': entry(9, 9009) }), alive: () => false, post }), null);
  assert.equal(posted, false);
  assert.equal(await readOpenAgyLimits({ dir: daemonDir({ 'cli_9.json': entry(9, 9009) }), alive: () => true, post: async () => ({ code: 'unauthenticated' }) }), null);
});

test('readOpenAgyLimits by default reads the daemon folder under the home directory', async () => {
  assert.equal(await readOpenAgyLimits(), null);
});

const L: AgentLimits = { fiveHour: { usedPercent: 1, resetsAt: null }, updatedAt: 1 };

test('readGeminiLimitsNow runs agy usage only when no agy is open', async () => {
  let ran = 0;
  const cli = async () => { ran++; return L; };
  assert.equal(await readGeminiLimitsNow({ open: async () => L, cli }), L);
  assert.equal(ran, 0);
  assert.equal(await readGeminiLimitsNow({ open: async () => null, cli }), L);
  assert.equal(ran, 1);
});
