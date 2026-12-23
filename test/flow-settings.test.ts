import './isolate-home.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { addRepo, removeRepo, repoIdFor, setAiEnabled, setPauseAt } from '../src/flow/settings.js';
import { ConfigFileError } from '../src/shared/config.js';
import { isSafeId } from '../src/shared/control-protocol.js';

type Flow = Record<string, unknown>;

const DRIVE = path.parse(process.cwd()).root;
const APP = path.join(DRIVE, 'work', 'app');
const DEFAULT_CODEX = { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' };
const OWN_COMBOS = [
  { ai: 'claude', model: 'opus', effort: 'low' },
  { ai: 'codex', model: 'my-own', effort: 'low' },
];

const none = new Set<string>();
const mustBeArray = (key: string) => (err: unknown) =>
  err instanceof ConfigFileError && err.message === `flow.${key} in config.json must be an array`;

test('a repository id comes from the folder name', () => {
  for (const [folder, id] of [
    [path.join(DRIVE, 'work', 'my app'), 'my-app'],
    [path.join(DRIVE, 'work', '(old)  app!!'), 'old-app'],
    [path.join(DRIVE, 'work', 'a--b_C'), 'a-b_C'],
    [path.join(DRIVE, '일', '흐름'), 'repo'],
    [path.join(DRIVE, '일', '흐름2'), '2'],
    [DRIVE, 'repo'],
  ]) assert.equal(repoIdFor(folder, none), id, folder);
});

test('a taken repository id gets a number', () => {
  const folder = path.join(DRIVE, 'work', 'my app');
  assert.equal(repoIdFor(folder, new Set(['my-app'])), 'my-app-2');
  assert.equal(repoIdFor(folder, new Set(['my-app', 'my-app-2'])), 'my-app-3');
});

test('a very long folder name still makes a usable id', () => {
  const folder = path.join(DRIVE, 'a'.repeat(200));
  const id = repoIdFor(folder, none);
  assert.equal(id, 'a'.repeat(100));
  assert.ok(isSafeId(repoIdFor(folder, new Set([id]))));
});

test('the pause percentages replace the saved ones and keep every other key', () => {
  const flow: Flow = { enabled: true, custom: { a: 1 }, pauseAt: '80%' };
  const at = { claude: 70, codex: 20, gemini: 100 };
  setPauseAt(flow, at);
  assert.deepEqual(flow, { enabled: true, custom: { a: 1 }, pauseAt: at });
  at.claude = 1;
  assert.deepEqual(flow.pauseAt, { claude: 70, codex: 20, gemini: 100 });
});

test('turning an AI off and on again keeps the combos and every other key', () => {
  const flow: Flow = { enabled: true, custom: { a: 1 }, combos: structuredClone(OWN_COMBOS), disabledAis: ['later'] };
  const before = structuredClone(flow);
  setAiEnabled(flow, 'codex', false);
  assert.deepEqual(flow, { ...before, disabledAis: ['later', 'codex'] });
  setAiEnabled(flow, 'codex', false);
  assert.deepEqual(flow.disabledAis, ['later', 'codex']);
  setAiEnabled(flow, 'codex', true);
  assert.deepEqual(flow, before);
});

test('the default combo is added only for an AI without a usable one', () => {
  const claude = { ai: 'claude', model: 'opus', effort: 'low' };
  const blank = { ai: 'codex', model: '', effort: 'high' };
  for (const [combos, expected] of [
    [[claude], [claude, DEFAULT_CODEX]],
    [[], [DEFAULT_CODEX]],
    [undefined, [DEFAULT_CODEX]],
    [[blank], [blank, DEFAULT_CODEX]],
    [OWN_COMBOS, OWN_COMBOS],
  ]) {
    const flow: Flow = { disabledAis: ['codex', 'gemini'], ...(combos && { combos: structuredClone(combos) }) };
    setAiEnabled(flow, 'codex', true);
    assert.deepEqual(flow, { disabledAis: ['gemini'], combos: expected });
  }
});

test('the default combo is a copy, so a later change cannot reach the defaults', () => {
  const first: Flow = {};
  setAiEnabled(first, 'codex', true);
  (first.combos as Array<{ model: string }>)[0].model = 'changed';
  const second: Flow = {};
  setAiEnabled(second, 'codex', true);
  assert.deepEqual(second, { combos: [DEFAULT_CODEX] });
});

test('a disabledAis that is not an array is replaced', () => {
  const off: Flow = { combos: [], disabledAis: 'codex' };
  setAiEnabled(off, 'gemini', false);
  assert.deepEqual(off, { combos: [], disabledAis: ['gemini'] });
  const on: Flow = { combos: structuredClone(OWN_COMBOS), disabledAis: { codex: true } };
  setAiEnabled(on, 'codex', true);
  assert.deepEqual(on, { combos: OWN_COMBOS, disabledAis: [] });
});

test('combos and repos that are not arrays are left for the person to fix', () => {
  for (const value of [null, {}, 'x']) {
    assert.throws(() => setAiEnabled({ combos: value }, 'codex', true), mustBeArray('combos'));
    assert.throws(() => addRepo({ repos: value }, APP), mustBeArray('repos'));
    const flow: Flow = { combos: value };
    setAiEnabled(flow, 'codex', false);
    assert.deepEqual(flow, { combos: value, disabledAis: ['codex'] });
  }
});

test('a repository is added with an id nothing in the file uses, even an entry the policy refuses', () => {
  const flow: Flow = {};
  assert.equal(addRepo(flow, APP), 'app');
  assert.deepEqual(flow, { repos: [{ id: 'app', path: APP }] });

  const refused = [{ id: 'app', path: 'relative' }, { id: 'app-2' }, 'junk', { id: 3, path: APP }];
  const busy: Flow = { repos: structuredClone(refused) };
  assert.equal(addRepo(busy, APP), 'app-3');
  assert.deepEqual(busy, { repos: [...refused, { id: 'app-3', path: APP }] });
});

test('only the entry the policy uses is removed', () => {
  const other = path.join(DRIVE, 'work', 'other');
  const shadowed = { id: 'app', path: other };
  const flow: Flow = { custom: 1, repos: [{ id: 'app' }, { id: 'app', path: APP }, shadowed, { id: 'second', path: APP }] };
  assert.equal(removeRepo(flow, 'app', APP), true);
  assert.deepEqual(flow, { custom: 1, repos: [{ id: 'app' }, shadowed, { id: 'second', path: APP }] });
  assert.equal(removeRepo(flow, 'app', APP), false);
  assert.equal(removeRepo({}, 'app', APP), false);
  assert.equal(removeRepo({ repos: 'x' }, 'app', APP), false);
});

test('a relative path that happens to point at the repository is not the entry the policy uses', () => {
  const here = path.join(process.cwd(), 'src');
  const flow: Flow = { repos: [{ id: 'src', path: 'src' }, { id: 'src', path: here }] };
  assert.equal(removeRepo(flow, 'src', here), true);
  assert.deepEqual(flow, { repos: [{ id: 'src', path: 'src' }] });
});

test('a path written another way is still found when removing', () => {
  for (const written of [`${APP}${path.sep}.`, `${APP}${path.sep}`]) {
    const flow: Flow = { repos: [{ id: 'app', path: written }] };
    assert.equal(removeRepo(flow, 'app', APP), true, written);
    assert.deepEqual(flow, { repos: [] });
  }
});
