import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkLimit, limitReached } from '../src/flow/limits.js';
import type { Ai, LimitSnapshot } from '../src/flow/types.js';
import type { AgentLimits } from '../src/shared/types.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const later = NOW + HOUR;

const snap = (ai: Ai, limits: AgentLimits | null, readAt = NOW): LimitSnapshot =>
  ({ ai, model: ai === 'gemini' ? 'gemini-4-neon-high' : 'm', readAt, limits, ...(limits ? {} : { error: 'read failed' }) });
const win = (usedPercent: number, resetsAt: number | null = later) => ({ usedPercent, resetsAt });

test('Gemini blocks at 85% used by default', () => {
  const blocked = checkLimit(snap('gemini', { fiveHour: win(85), sevenDay: win(10), updatedAt: NOW }), 'write', NOW);
  assert.equal(blocked.ok, false);
  if (blocked.ok) return;
  assert.equal(blocked.resetsAt, later);
  assert.equal(blocked.reason, 'Gemini 5시간 85% 사용 (그룹 한도)');
  assert.equal(blocked.threshold, '5시간 사용 85% 이상이면 차단');
  assert.deepEqual(checkLimit(snap('gemini', { fiveHour: win(84), sevenDay: win(10), updatedAt: NOW }), 'write', NOW),
    { ok: true, unknown: [] });
});

test('each AI pauses at the percentage it is given', () => {
  const at = { claude: 50, codex: 100, gemini: 20 };
  const check = (ai: Ai, used: number) => checkLimit(snap(ai, { fiveHour: win(used), updatedAt: NOW }), 'write', NOW, at);
  assert.deepEqual([check('claude', 49).ok, check('claude', 50).ok], [true, false]);
  assert.deepEqual([check('codex', 99).ok, check('codex', 100).ok], [true, false]);
  const gemini = check('gemini', 20);
  assert.ok(!gemini.ok);
  assert.equal(gemini.reason, 'Gemini 5시간 20% 사용 (그룹 한도)');
  assert.equal(gemini.threshold, '5시간 사용 20% 이상이면 차단');
});

test('a used-up week blocks every AI until the weekly reset', () => {
  for (const ai of ['claude', 'codex', 'gemini'] as const) {
    const full = checkLimit(snap(ai, { fiveHour: win(10), sevenDay: win(100, later + HOUR), updatedAt: NOW }), 'write', NOW);
    assert.ok(!full.ok, ai);
    assert.match(full.reason, /주간 100% 사용/);
    assert.equal(full.resetsAt, later + HOUR);
    assert.equal(checkLimit(snap(ai, { fiveHour: win(10), sevenDay: win(99), updatedAt: NOW }), 'write', NOW).ok, true, ai);
    assert.equal(checkLimit(snap(ai, { fiveHour: win(10), sevenDay: win(100, NOW - 1), updatedAt: NOW }), 'write', NOW).ok, true, ai);
  }
});

test('a used-up week adds nothing to the stricter weekly rule of a Gemini chat', () => {
  const blocked = checkLimit(snap('gemini', { fiveHour: win(10), sevenDay: win(100), updatedAt: NOW }), 'chat', NOW);
  assert.ok(!blocked.ok);
  assert.equal(blocked.reason, 'Gemini 주간 잔여 0% (그룹 한도)');
  assert.equal(blocked.threshold, '대화 단계는 주간 잔여 30% 미만이면 차단');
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

test('a week that ran out counts, an expired window does not', () => {
  const week = limitReached(snap('claude', { fiveHour: win(50), sevenDay: win(100, later + HOUR), updatedAt: NOW }), NOW);
  assert.deepEqual(week, { ok: false, reason: 'Claude 주간 100% 사용', threshold: '주간 사용 100%이면 차단', resetsAt: later + HOUR });
  const five = limitReached(snap('codex', { fiveHour: win(100), sevenDay: win(40), updatedAt: NOW }), NOW);
  assert.deepEqual([five?.reason, five?.resetsAt], ['Codex 5시간 100% 사용', later]);
  assert.equal(limitReached(snap('codex', { fiveHour: win(100, null), updatedAt: NOW }), NOW)?.resetsAt, null);
  assert.equal(limitReached(snap('codex', { fiveHour: win(100, NOW), sevenDay: win(99), updatedAt: NOW }), NOW), null);
  assert.equal(limitReached(snap('gemini', { fiveHour: win(99), sevenDay: win(99), updatedAt: NOW }), NOW), null);
  assert.equal(limitReached(snap('claude', null), NOW), null);
});
