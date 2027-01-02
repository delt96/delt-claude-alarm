import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Window } from 'happy-dom';
import { PRESETS } from '../src/flow/presets.js';
// @ts-expect-error plain browser module without types
import { loadStored, resetState, saveMessages, saveSessionMeta, state } from '../src/dashboard/js/state.js';
// @ts-expect-error plain browser module without types
import { esc, stripMarkdown } from '../src/dashboard/js/text.js';
// @ts-expect-error plain browser module without types
import { agoText, formatClock, formatDuration, formatTokens, messageTime, waitingText } from '../src/dashboard/js/format.js';
// @ts-expect-error plain browser module without types
import { applyLanguage, resolveLanguage, setLanguageSetting, t } from '../src/dashboard/js/i18n.js';
// @ts-expect-error plain browser module without types
import { STRINGS } from '../src/dashboard/js/strings.js';

beforeEach(() => resetState());

test('values are put in once and as they are', () => {
  setLanguageSetting('en');
  assert.equal(t('row.waitPermission', { tool: '{tool} $& <b>' }), 'Permission: {tool} $& <b>');
  assert.throws(() => t('row.nothing'));
});

test('an English word follows its count', () => {
  setLanguageSetting('en');
  assert.deepEqual([0, 1, 2].map((n) => t('talk.findings', { n })), ['0 findings', '1 finding', '2 findings']);
  assert.equal(t('info.taskReviewText', { n: 1, m: 2 }), '1 reviewer · 2 reworks');
  assert.equal(t('limit.skipKeeps', { text: 'x', n: '1' }), 'x. The 1 answer so far is kept');
});

test('every screen text has both languages with the same parameters', () => {
  const names = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const [key, [ko, en]] of Object.entries(STRINGS as Record<string, [string, string]>)) {
    assert.ok(ko.trim() && en.trim(), key);
    assert.deepEqual(names(ko), names(en), key);
    for (const [, counted] of en.matchAll(/\{(\w+):/g)) assert.ok(names(en).includes(counted), key);
  }
});

const codeOf = (path: string) => fs.readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');

/** What stands in quotes in the part of a file that the pattern finds */
function quotedIn(path: string, part: RegExp): string[] {
  const found = [...codeOf(path).matchAll(new RegExp(part, 'g'))].flatMap(([text]) => [...text.matchAll(/'([\w-]+)'/g)].map(([, value]) => value));
  assert.ok(found.length, `${path}: ${part}`);
  return found;
}
const FLOW = 'flow/types.ts';
const SHARED = 'shared/types.ts';
const pauses = ['limit_wait', ...quotedIn(FLOW, /type (?:Task)?Pause = [^]+?\n\);/)];
const jobStops = quotedIn(FLOW, /kind: 'job'; why: [^;]+/);
// A decision is saved as any text, so these are all the words of the engine.
const decided = quotedIn('flow/engine.ts', /'[a-z_]+'/);

// These are put together from the name of the group and one of its values: t(`wait.${kind}`), nameIn('kind', …).
const JOINED: Record<string, string[]> = {
  action: [...decided, ...quotedIn('flow/steps.ts', /parseNext\(answer\.value, \[[^\]]+/)], did: decided,
  ask: ['sending', ...quotedIn(SHARED, /type QuestionState = [^;]+/)],
  'ask.changes': ['lost', 'cut'], 'ask.read': quotedIn(FLOW, /code: 'worktree'[^;]+/),
  codex: quotedIn(SHARED, /type CodexStatus = [^;]+/),
  dock: pauses, 'dock.job': jobStops, 'push.status': quotedIn(FLOW, /type PushStatus = [^;]+/), pause: pauses, wait: [...pauses, 'auto_off', 'permission'], 'wait.job': jobStops,
  'dock.ended': ['done', 'cancelled', 'aborted'],
  finish: quotedIn('flow/finish.ts', /type FinishTitle = [^;]+/),
  issue: quotedIn('flow/definition.ts', /type DefErrorCode =[^;]+/),
  kind: quotedIn(FLOW, /type StepKind = [^;]+/),
  lane: ['error', 'warning'],
  login: quotedIn(SHARED, /type LoginState = [^;]+/), 'routine.claude': quotedIn(SHARED, /type LoginState = [^;]+/),
  outcome: quotedIn(FLOW, /outcome\?: 'completed'[^;]+/),
  past: quotedIn('dashboard/js/reader-runs.js', /const head = .+/),
  preset: PRESETS.map(({ id }) => id),
  role: quotedIn(FLOW, /type AttemptRole = [^;]+/),
  rule: ['fix', 'keep'],
  sev: quotedIn(FLOW, /severity: [^;]+/),
  source: quotedIn(SHARED, /type MessageSource = [^;]+/),
  step: quotedIn(FLOW, /type StepStatus = [^;]+/),
  table: quotedIn('dashboard/js/run-view.js', /const columns = .+/),
  task: quotedIn(FLOW, /type TaskStatus = [^;]+/),
  workflow: ['killed', 'stopped'],
};

test('every screen text is used', () => {
  const root = new URL('../src/dashboard/', import.meta.url);
  const sources = fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.(js|html)$/.test(name) && !name.endsWith('strings.js'))
    .map((name) => fs.readFileSync(new URL(name.replaceAll('\\', '/'), root), 'utf8'));
  assert.ok(sources.length > 30, 'the folder is read');
  const written = new Set(sources.flatMap((source) => [...source.matchAll(/['"`]([\w.-]+)['"`]/g)].map(([, name]) => name)));
  const isJoined = (key: string, dot = key.lastIndexOf('.')) => JOINED[key.slice(0, dot)]?.includes(key.slice(dot + 1));
  const unused = Object.keys(STRINGS).filter((key) => !written.has(key) && !isJoined(key));
  assert.deepEqual(unused, []);
});

test('the automatic language is Korean only for a Korean browser', () => {
  assert.deepEqual(['ko-KR', 'en-US', 'ja', undefined].map((l) => resolveLanguage('auto', l)), ['ko', 'en', 'en', 'en']);
  assert.equal(resolveLanguage('auto', 'ko'), 'ko');
  assert.equal(resolveLanguage('auto', 'kok-IN'), 'en');
  assert.equal(resolveLanguage('ko', 'en-US'), 'ko');
  assert.equal(resolveLanguage('en', 'ko-KR'), 'en');
});

test('setting the language reports a change once', () => {
  assert.equal(setLanguageSetting('ko'), true);
  assert.equal(setLanguageSetting('ko'), false);
  assert.equal(state.language, 'ko');
  assert.equal(state.languageSetting, 'ko');
});

test('applyLanguage fills the marked texts and attributes', () => {
  setLanguageSetting('en');
  const { document } = new Window();
  document.body.innerHTML = '<b data-t="common.save"></b><i data-t-title="common.close" data-t-label="common.back" data-t-placeholder="auth.token"></i>';
  applyLanguage(document);
  const i = document.querySelector('i')!;
  assert.equal(document.querySelector('b')!.textContent, 'Save');
  assert.deepEqual(['title', 'aria-label', 'placeholder'].map((n) => i.getAttribute(n)), ['Close', 'Back to the list', 'Token']);
});

test('messageTime shows the clock today and the date on other days', () => {
  setLanguageSetting('en');
  const now = new Date(2026, 11, 23, 14, 0).getTime();
  const at = (d: number, h: number, m: number) => new Date(2026, 11, d, h, m).getTime();
  assert.equal(messageTime(at(23, 9, 5), now).text, '09:05');
  assert.equal(messageTime(at(22, 14, 0), now).text, '12/22');
  assert.equal(messageTime(at(22, 23, 59), now).text, '12/22');
  assert.equal(messageTime(at(23, 0, 0), now).text, '00:00');
  assert.equal(messageTime(at(23, 23, 59), at(24, 0, 0)).text, '12/23');
  const en = messageTime(at(22, 14, 41), now).title;
  setLanguageSetting('ko');
  const ko = messageTime(at(22, 14, 41), now).title;
  assert.match(en, /2026/);
  assert.match(ko, /2026\. 12\. 22\./);
});

test('durations and ages are written in the current language', () => {
  const now = new Date(2026, 11, 23, 14, 0).getTime();
  setLanguageSetting('ko');
  assert.deepEqual([5000, 60_000, 3_900_000].map(formatDuration), ['5초', '1분', '1시간 5분']);
  assert.deepEqual([0, 4600, 59_499, 59_500, 750_000, 6_566_009].map(formatDuration), ['0초', '5초', '59초', '1분', '12분', '1시간 49분']);
  assert.deepEqual([undefined, null, -1, '5', NaN].map(formatDuration), ['', '', '', '', '']);
  assert.equal(waitingText(now - 120_000, now), '2분째');
  assert.deepEqual([-90_000, 1000, 30_000, 120_000, 7_200_000].map((d) => agoText(now - d, now)), ['방금', '방금', '30초 전', '2분 전', '2시간 전']);
  assert.equal(agoText(undefined, now), '시각 모름');
  setLanguageSetting('en');
  assert.equal(waitingText(now - 120_000, now), '2m');
  assert.equal(agoText(now - 120_000, now), '2m ago');
});

test('tokens and clock keep the old form', () => {
  assert.deepEqual([0, 850, 999, 1500, 132_854, 999_499, 999_500, 1_234_567].map(formatTokens), ['', '850', '999', '2k', '133k', '999k', '1.0M', '1.2M']);
  assert.deepEqual([undefined, null, -5, '12', NaN].map(formatTokens), ['', '', '', '', '']);
  assert.equal(formatClock(new Date(2026, 0, 1, 7, 3).getTime()), '07:03');
  assert.deepEqual([undefined, '5', NaN].map(formatClock), ['', '', '']);
});

test('esc is safe in text and attributes and stripMarkdown leaves plain text', () => {
  assert.equal(esc('<a b="1" c=\'2\'>&'), '&lt;a b=&quot;1&quot; c=&#39;2&#39;&gt;&amp;');
  assert.equal(esc(null), '');
  assert.equal(stripMarkdown('## 제목\n\n**굵게** `x`\n- 하나'), '제목\n굵게 x\n· 하나');
});

test('stored messages and session names keep their keys and shape', (tc) => {
  const store = new Map<string, string>();
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
  });
  tc.after(() => {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete (globalThis as any).localStorage;
  });
  state.messages = { a: Array.from({ length: 7 }, (_, n) => ({ text: String(n) })), b: [], c: [{ imageData: 'x', imageName: 'p.png' }] };
  state.sessionMeta = { names: { a: 'A' }, order: ['c', 'a'] };
  saveMessages();
  saveSessionMeta();
  const saved = JSON.parse(store.get('claude-alarm-messages')!);
  assert.deepEqual(Object.keys(saved), ['a', 'c']);
  assert.deepEqual(saved.a.map((m: { text: string }) => m.text), ['2', '3', '4', '5', '6']);
  assert.deepEqual(saved.c, [{ imageData: null, imageName: '[image] p.png' }]);
  assert.equal(store.get('claude-alarm-session-meta'), '{"names":{"a":"A"},"order":["c","a"]}');

  resetState();
  loadStored();
  assert.deepEqual(Object.keys(state.messages), ['a', 'c']);
  assert.deepEqual(state.sessionMeta, { names: { a: 'A' }, order: ['c', 'a'] });

  resetState();
  store.set('claude-alarm-messages', '{broken');
  store.set('claude-alarm-session-meta', '{"names":null}');
  loadStored();
  assert.deepEqual(state.messages, {});
  assert.deepEqual(state.sessionMeta, { names: {}, order: [] });
});

test('resetState makes new objects', () => {
  state.messages.a = [1];
  state.sessionMeta.order.push('a');
  state.drafts.a = { text: 'x', image: null };
  state.extra = 1;
  resetState();
  assert.deepEqual([state.messages, state.sessionMeta, state.drafts, 'extra' in state], [{}, { names: {}, order: [] }, {}, false]);
  assert.deepEqual([state.view, state.pane, state.connected, state.railOpen, state.notifications, state.languageSetting], ['chat', 'list', false, false, [], 'auto']);
});

test('nothing touches the page while it loads', async (tc) => {
  const names = ['document', 'window', 'localStorage'] as const;
  const before = names.map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)] as const);
  for (const n of names) {
    Object.defineProperty(globalThis, n, { configurable: true, get: () => { throw new Error(`${n} read while loading`); } });
  }
  tc.after(() => {
    for (const [n, d] of before) {
      if (d) Object.defineProperty(globalThis, n, d);
      else delete (globalThis as any)[n];
    }
  });
  const dir = new URL('../src/dashboard/js/', import.meta.url);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && f !== 'boot.js');
  assert.ok(files.length >= 6);
  // The query makes each file run again instead of coming from the module cache.
  for (const f of files) await import(`${new URL(f, dir).href}?fresh`);
});
