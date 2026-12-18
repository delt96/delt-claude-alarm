import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkLimit } from '../src/flow/limits.js';
import type { Ai, LimitSnapshot } from '../src/flow/types.js';
import type { AgentLimits } from '../src/shared/types.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const later = NOW + HOUR;

const snap = (ai: Ai, limits: AgentLimits | null, readAt = NOW): LimitSnapshot =>
  ({ ai, model: ai === 'gemini' ? 'gemini-4-neon-high' : 'm', readAt, limits, ...(limits ? {} : { error: 'read failed' }) });
const win = (usedPercent: number, resetsAt: number | null = later) => ({ usedPercent, resetsAt });

test('Gemini blocks below 15% left in the five-hour window', () => {
  const blocked = checkLimit(snap('gemini', { fiveHour: win(86), sevenDay: win(10), updatedAt: NOW }), 'write', NOW);
  assert.equal(blocked.ok, false);
  if (blocked.ok) return;
  assert.equal(blocked.resetsAt, later);
  assert.match(blocked.reason, /14%/);
  assert.match(blocked.reason, /그룹 한도/);
  assert.match(blocked.threshold, /15%/);
  assert.deepEqual(checkLimit(snap('gemini', { fiveHour: win(85), sevenDay: win(10), updatedAt: NOW }), 'write', NOW),
    { ok: true, unknown: [] });
});

test('Gemini weekly below 30% left blocks only chat', () => {
  const limits = { fiveHour: win(10), sevenDay: win(71, later + HOUR), updatedAt: NOW };
  const chat = checkLimit(snap('gemini', limits), 'chat', NOW);
  assert.equal(chat.ok, false);
  if (!chat.ok) {
    assert.equal(chat.resetsAt, later + HOUR);
    assert.match(chat.threshold, /30%/);
  }
  assert.equal(checkLimit(snap('gemini', limits), 'write', NOW).ok, true);
  assert.equal(checkLimit(snap('gemini', { ...limits, sevenDay: win(70) }), 'chat', NOW).ok, true);
});

test('Codex and Claude block at 80% used in the five-hour window', () => {
  for (const ai of ['codex', 'claude'] as const) {
    const blocked = checkLimit(snap(ai, { fiveHour: win(80), sevenDay: win(99), updatedAt: NOW }), 'implement', NOW);
    assert.equal(blocked.ok, false, ai);
    if (!blocked.ok) {
      assert.match(blocked.reason, /80%/);
      assert.match(blocked.threshold, /80%/);
    }
    assert.equal(checkLimit(snap(ai, { fiveHour: win(79), sevenDay: win(99), updatedAt: NOW }), 'implement', NOW).ok, true, ai);
  }
});

test('each window expires on its own', () => {
  const fiveExpired = { fiveHour: win(95, NOW), sevenDay: win(71), updatedAt: NOW - HOUR };
  assert.equal(checkLimit(snap('gemini', fiveExpired), 'write', NOW).ok, true);
  const chat = checkLimit(snap('gemini', fiveExpired), 'chat', NOW);
  assert.equal(chat.ok, false);
  if (!chat.ok) assert.equal(chat.resetsAt, later);
  assert.equal(checkLimit(snap('codex', { fiveHour: win(95, NOW - 1), updatedAt: NOW }), 'review', NOW).ok, true);
  const weeklyExpired = checkLimit(snap('gemini', { fiveHour: win(90), sevenDay: win(99, NOW - 1), updatedAt: NOW }), 'write', NOW);
  assert.equal(weeklyExpired.ok, false);
  assert.equal(checkLimit(snap('gemini', { fiveHour: win(10), sevenDay: win(99, NOW - 1), updatedAt: NOW }), 'chat', NOW).ok, true);
});

test('a missing window is unknown and does not block', () => {
  assert.deepEqual(checkLimit(snap('gemini', { sevenDay: win(10), updatedAt: NOW }), 'chat', NOW), { ok: true, unknown: ['fiveHour'] });
  assert.deepEqual(checkLimit(snap('codex', { sevenDay: win(99), updatedAt: NOW }), 'implement', NOW), { ok: true, unknown: ['fiveHour'] });
});

test('a failed read is unknown for both windows', () => {
  for (const ai of ['claude', 'codex', 'gemini'] as const)
    assert.deepEqual(checkLimit(snap(ai, null), 'chat', NOW), { ok: true, unknown: ['fiveHour', 'sevenDay'] });
});

test('a block keeps a null reset time as null', () => {
  const blocked = checkLimit(snap('codex', { fiveHour: win(90, null), updatedAt: NOW }), 'implement', NOW);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.resetsAt, null);
});

test('when both Gemini windows block, the wait lasts until the later reset', () => {
  const both = { fiveHour: win(90, later), sevenDay: win(80, later + 5 * HOUR), updatedAt: NOW };
  const blocked = checkLimit(snap('gemini', both), 'chat', NOW);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.resetsAt, later + 5 * HOUR);
    assert.match(blocked.reason, /5시간/);
    assert.match(blocked.reason, /주간/);
  }
  const unknownReset = checkLimit(snap('gemini', { ...both, sevenDay: win(80, null) }), 'chat', NOW);
  assert.equal(unknownReset.ok ? 'ok' : unknownReset.resetsAt, null);
});

test('a Claude value older than ten minutes carries its update time', () => {
  const updatedAt = NOW - 10 * 60_000 - 1;
  assert.deepEqual(checkLimit(snap('claude', { fiveHour: win(10), sevenDay: win(10), updatedAt }), 'chat', NOW),
    { ok: true, unknown: [], staleSince: updatedAt });
  assert.deepEqual(checkLimit(snap('claude', { fiveHour: win(10), sevenDay: win(10), updatedAt: NOW - 10 * 60_000 }), 'chat', NOW),
    { ok: true, unknown: [] });
  assert.deepEqual(checkLimit(snap('codex', { fiveHour: win(10), sevenDay: win(10), updatedAt }), 'review', NOW),
    { ok: true, unknown: [] });
});
