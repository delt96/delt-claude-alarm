import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { FlowPolicy } from '../src/flow/policy.js';

test('allows exact combinations and uses the first valid combination for each AI', () => {
  const high = { model: 'gpt-5.4', effort: 'high' };
  const low = { model: 'gpt-5.4-mini', effort: 'low' };
  const neon = { model: 'gemini-4-neon-high', effort: 'high' };
  const policy = new FlowPolicy({ combos: [
    { ai: 'gemini', ...neon }, { ai: 'codex', ...high }, { ai: 'codex', ...low },
  ] });

  assert.deepEqual(policy.combosFor('codex'), [high, low]);
  assert.deepEqual(policy.defaultsFor('codex'), high);
  assert.equal(policy.defaultsFor('claude'), null);
  assert.equal(policy.comboAllowed('codex', high.model, high.effort), true);
  assert.equal(policy.comboAllowed('codex', high.model, low.effort), false);
  assert.equal(policy.comboAllowed('claude', high.model, high.effort), false);
  assert.equal(policy.comboAllowed('gemini', neon.model, neon.effort), true);
  assert.equal(policy.comboAllowed('gemini', 'gemini-4-neon', 'high'), false);
  assert.equal(policy.comboAllowed('gemini', neon.model, 'low'), false);
  assert.equal(policy.effortInModelName('gemini', neon.model, neon.effort), true);
  assert.equal(policy.effortInModelName('gemini', 'gemini-high-neon', 'high'), false);
  assert.equal(policy.effortInModelName('codex', 'model-high', 'high'), true);
});

test('normalizes listed absolute paths and returns null for unknown IDs', () => {
  const repo = `${path.resolve('projects')}/../alarm`;
  const docs = `${path.resolve('docs')}/./alarm`;
  const policy = new FlowPolicy({
    repos: [{ id: 'alarm', path: repo }],
    docDirs: [{ id: 'vault-alarm', path: docs }],
  });

  assert.deepEqual(policy.repoIds(), ['alarm']);
  assert.deepEqual(policy.docDirIds(), ['vault-alarm']);
  assert.equal(policy.repoPath('alarm'), path.resolve(repo));
  assert.equal(policy.docDirPath('vault-alarm'), path.resolve(docs));
  assert.equal(policy.repoPath('vault-alarm'), null);
  assert.equal(policy.docDirPath('alarm'), null);
  assert.equal(policy.isEmpty(), false);
});

test('drops relative paths and paths with leading spaces from both allow-lists', () => {
  const entries = [
    { id: 'relative', path: 'relative/dir' },
    { id: 'leading-space', path: ' C:/workspace/x' },
  ];
  const policy = new FlowPolicy({ repos: entries, docDirs: entries });

  assert.deepEqual(policy.repoIds(), []);
  assert.deepEqual(policy.docDirIds(), []);
  assert.deepEqual(policy.problems(), [
    'repos[0] must have an absolute path.',
    'repos[1] must have an absolute path.',
    'docDirs[0] must have an absolute path.',
    'docDirs[1] must have an absolute path.',
  ]);
});

test('omitted policy lists are empty and implementation full access can be disabled', () => {
  for (const cfg of [undefined, { enabled: true }]) {
    const policy = new FlowPolicy(cfg);
    for (const ai of ['claude', 'codex', 'gemini'] as const) {
      assert.deepEqual(policy.combosFor(ai), []);
      assert.equal(policy.defaultsFor(ai), null);
    }
    assert.deepEqual(policy.repoIds(), []);
    assert.deepEqual(policy.docDirIds(), []);
    assert.equal(policy.isEmpty(), true);
    assert.equal(policy.allowFullAccess(), true);
    assert.deepEqual(policy.problems(), []);
  }
  assert.equal(new FlowPolicy({ allowFullAccessImplement: true }).allowFullAccess(), true);
  assert.equal(new FlowPolicy({ allowFullAccessImplement: false }).allowFullAccess(), false);
});

test('disables implementation full access and reports any non-boolean setting', () => {
  for (const value of ['false', 0, 'no', null]) {
    const policy = new FlowPolicy({ allowFullAccessImplement: value });
    assert.equal(policy.allowFullAccess(), false, JSON.stringify(value));
    assert.deepEqual(policy.problems(), ['allowFullAccessImplement must be a boolean.']);
  }
});

test('reports non-array lists and treats them as empty', () => {
  const policy = new FlowPolicy({ combos: {}, repos: 'alarm', docDirs: null });
  assert.equal(policy.isEmpty(), true);
  for (const field of ['combos', 'repos', 'docDirs']) {
    assert.ok(policy.problems().some((problem) => problem.includes(field) && /array/i.test(problem)));
  }
});

test('skips malformed entries and keeps the first valid entry for a duplicate ID', () => {
  const policy = new FlowPolicy({
    combos: [
      { ai: 'codex', model: 'missing-effort' },
      { ai: 'other', model: 'unknown-ai', effort: 'high' },
      { ai: 'codex', model: 'gpt-5.4', effort: 'high' },
    ],
    repos: [{ id: '../repo', path: path.resolve('bad') }, { id: 'no-path' },
      { id: 'alarm', path: path.resolve('first') }, { id: 'alarm', path: path.resolve('second') }],
    docDirs: [{ id: 'bad doc', path: path.resolve('bad') }, { id: 'vault', path: path.resolve('vault') },
      { id: 'vault', path: path.resolve('other-vault') }],
  });

  assert.deepEqual(policy.combosFor('codex'), [{ model: 'gpt-5.4', effort: 'high' }]);
  assert.deepEqual(policy.repoIds(), ['alarm']);
  assert.deepEqual(policy.docDirIds(), ['vault']);
  assert.equal(policy.repoPath('alarm'), path.resolve('first'));
  assert.equal(policy.docDirPath('vault'), path.resolve('vault'));
  const problems = policy.problems();
  for (const [entry, reason] of [
    ['combos[0]', /effort/i], ['combos[1]', /ai/i],
    ['repos[0]', /id/i], ['repos[1]', /path/i], ['repos[3]', /duplicate/i],
    ['docDirs[0]', /id/i], ['docDirs[2]', /duplicate/i],
  ] as const) {
    assert.ok(problems.some((problem) => problem.startsWith(entry) && reason.test(problem)), problems.join('\n'));
  }
});
