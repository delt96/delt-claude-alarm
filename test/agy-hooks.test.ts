import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgyConversations, agyHookEffect, readAgyHookReport } from '../src/hub/agy-hooks.js';
import type { SessionInfo } from '../src/shared/types.js';

const session = (id: string, agentKind: SessionInfo['agentKind'], agyPid?: number): SessionInfo => ({
  id, name: id, status: 'idle', connectedAt: 0, lastActivity: 0, agentKind, ...(agyPid === undefined ? {} : { agyPid }),
});
const report = (conversationId: string, agyPid?: number) => ({ event: 'PreInvocation' as const, conversationId, ...(agyPid === undefined ? {} : { agyPid }) });

test('readAgyHookReport accepts the three events', () => {
  for (const event of ['SessionStart', 'PreInvocation', 'Stop']) {
    assert.deepEqual(readAgyHookReport({ event, conversationId: 'c-1' }), { event, conversationId: 'c-1' });
  }
});

test('readAgyHookReport drops bad ids, odd PIDs, unknown events and stray fields', () => {
  assert.equal(readAgyHookReport({ event: 'Nope', conversationId: 'c' }), null);
  assert.equal(readAgyHookReport({ event: 'Stop', conversationId: 'a b' }), null);
  assert.equal(readAgyHookReport({ event: 'Stop', conversationId: 'x'.repeat(201) }), null);
  assert.equal(readAgyHookReport(null), null);
  assert.deepEqual(readAgyHookReport({ event: 'Stop', conversationId: 'c', agyPid: 1.5, extra: 1 }), { event: 'Stop', conversationId: 'c' });
  assert.deepEqual(readAgyHookReport({ event: 'Stop', conversationId: 'c', agyPid: 0 }), { event: 'Stop', conversationId: 'c' });
  const full = readAgyHookReport({ event: 'Stop', conversationId: 'c', cwd: '/w', fullyIdle: true, error: 'e'.repeat(3000), agyPid: 7 });
  assert.equal(full?.error?.length, 2000);
  assert.equal(full?.agyPid, 7);
  assert.equal(full?.cwd, '/w');
  assert.equal(full?.fullyIdle, true);
});

test('agyHookEffect maps events to status and error notice', () => {
  const stop = (extra: object) => ({ event: 'Stop' as const, conversationId: 'c', ...extra });
  assert.deepEqual(agyHookEffect(report('c')), { status: 'working' });
  assert.deepEqual(agyHookEffect(stop({ fullyIdle: false })), {});
  assert.deepEqual(agyHookEffect(stop({ fullyIdle: true })), { status: 'idle' });
  assert.deepEqual(agyHookEffect(stop({ error: '\n  boom  \nstack' })), { error: 'boom' });
  assert.equal(agyHookEffect(stop({ error: 'y'.repeat(400) })).error?.length, 300);
  assert.deepEqual(agyHookEffect(stop({ error: '  \n ' })), {});
  assert.deepEqual(agyHookEffect({ event: 'SessionStart', conversationId: 'c' }), {});
});

test('two agy windows bind their own conversations', () => {
  const book = new AgyConversations();
  const sessions = [session('A', 'agy', 10), session('B', 'agy', 20)];
  assert.deepEqual(book.route(report('c1', 10), sessions), { sessionId: 'A' });
  assert.deepEqual(book.route(report('c2', 20), sessions), { sessionId: 'B' });
  assert.deepEqual(book.route(report('c1'), sessions), { sessionId: 'A' });
  assert.deepEqual(book.route(report('c1', 20), sessions), { sessionId: 'A' });
});

test('a hook before the session registers binds on a later event without needPid', () => {
  const book = new AgyConversations();
  assert.deepEqual(book.route(report('c1', 10), []), { unknown: true });
  const sessions = [session('A', 'agy', 10)];
  assert.deepEqual(book.route(report('c1'), sessions), { sessionId: 'A' });
});

test('no pid, then pid with no match, then the session registers: an event without pid binds without needPid', () => {
  const book = new AgyConversations();
  assert.deepEqual(book.route(report('c1'), []), { needPid: true });
  assert.deepEqual(book.route(report('c1', 10), []), { unknown: true });
  assert.deepEqual(book.route(report('c1'), [session('A', 'agy', 10)]), { sessionId: 'A' });
  book.forget('A');
  assert.deepEqual(book.route(report('c1'), [session('A', 'agy', 10)]), { needPid: true });
});

test('a remembered pid that still matches nothing answers unknown, not needPid', () => {
  const book = new AgyConversations();
  assert.deepEqual(book.route(report('c1', 10), []), { unknown: true });
  assert.deepEqual(book.route(report('c1'), []), { unknown: true });
  assert.deepEqual(book.route(report('c1'), [session('K', 'codex', 10)]), { unknown: true });
});

test('remembered pids are capped, oldest dropped', () => {
  const book = new AgyConversations();
  for (let i = 0; i < 501; i++) book.route(report(`c${i}`, 10), []);
  assert.deepEqual(book.route(report('c0'), []), { needPid: true });
  assert.deepEqual(book.route(report('c500'), []), { unknown: true });
});

test('a disconnect forgets the conversation', () => {
  const book = new AgyConversations();
  const sessions = [session('A', 'agy', 10)];
  book.route(report('c1', 10), sessions);
  book.forget('A');
  assert.deepEqual(book.route(report('c1'), sessions), { needPid: true });
});

test('a Claude or Codex session with a matching agyPid is never chosen', () => {
  const book = new AgyConversations();
  const sessions = [session('K', 'codex', 10), session('L', undefined, 10)];
  assert.deepEqual(book.route(report('c1', 10), sessions), { unknown: true });
});

test('two agy sessions with the same agyPid are not guessed between', () => {
  const book = new AgyConversations();
  assert.deepEqual(book.route(report('c1', 10), [session('A', 'agy', 10), session('B', 'agy', 10)]), { unknown: true });
});

test('a binding to a vanished session is dropped', () => {
  const book = new AgyConversations();
  book.route(report('c1', 10), [session('A', 'agy', 10)]);
  assert.deepEqual(book.route(report('c1'), []), { needPid: true });
});
