import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AiModels } from '../src/flow/models.js';
import { aiOffReason, FlowPolicy } from '../src/flow/policy.js';
import type { Ai } from '../src/flow/types.js';

function modelList(lists: Partial<Record<Ai, Array<[model: string, effort: string]>>>) {
  const view = (ai: Ai): AiModels => {
    const options = lists[ai]?.map(([model, effort]) => ({ model, effort }));
    return options ? { list: [{ name: ai, options }], readAt: 1 } : { list: [], readAt: null };
  };
  const has = (ai: Ai, model: string, effort: string) =>
    view(ai).list.some(({ options }) => options.some((option) => option.model === model && option.effort === effort));
  return { has, view };
}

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

test('AI tasks are allowed only when the setting is true', () => {
  for (const cfg of [undefined, { enabled: true }, { allowAiWork: false }]) {
    const policy = new FlowPolicy(cfg);
    assert.equal(policy.allowAiWork(), false, JSON.stringify(cfg));
    assert.deepEqual(policy.problems(), []);
  }
  assert.equal(new FlowPolicy({ allowAiWork: true }).allowAiWork(), true);
  for (const value of ['true', 1, 'no', null]) {
    const policy = new FlowPolicy({ allowAiWork: value });
    assert.equal(policy.allowAiWork(), false, JSON.stringify(value));
    assert.deepEqual(policy.problems(), ['allowAiWork must be a boolean.']);
  }
});

test('a disabled AI has no combos but stays in the file settings', () => {
  const combos = [
    { ai: 'codex', model: 'gpt-5.4', effort: 'high' },
    { ai: 'claude', model: 'claude-opus-4-6', effort: 'high' },
    { ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' },
  ];
  const policy = new FlowPolicy({ combos, disabledAis: ['codex', 'codex'] });

  assert.deepEqual(policy.disabledAis(), ['codex']);
  assert.equal(policy.aiDisabled('codex'), true);
  assert.equal(policy.comboAllowed('codex', 'gpt-5.4', 'high'), false);
  assert.deepEqual(policy.combosFor('codex'), []);
  assert.equal(policy.defaultsFor('codex'), null);
  for (const { ai, model, effort } of combos.slice(1) as Array<{ ai: 'claude' | 'gemini'; model: string; effort: string }>) {
    assert.equal(policy.aiDisabled(ai), false);
    assert.equal(policy.comboAllowed(ai, model, effort), true);
    assert.deepEqual(policy.combosFor(ai), [{ model, effort }]);
    assert.deepEqual(policy.defaultsFor(ai), { model, effort });
  }
  assert.deepEqual(policy.problems(), []);
  assert.equal(new FlowPolicy({ combos: combos.slice(0, 1), disabledAis: ['codex'] }).isEmpty(), false);
  assert.deepEqual(new FlowPolicy({ combos }).disabledAis(), []);
  assert.equal(aiOffReason('codex'), 'Codex(GPT)가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)');
  assert.equal(aiOffReason('gemini'), 'Gemini가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)');
});

test('a listed model is allowed only while its AI is on', () => {
  const combos = [{ ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' }];
  const models = modelList({ codex: [['gpt-6.3-astra', 'high']] });
  const on = new FlowPolicy({ combos }, { models });
  assert.equal(on.aiOn('codex'), true);
  assert.equal(on.comboAllowed('codex', 'gpt-6.3-astra', 'high'), true);
  assert.equal(on.comboProblem('codex', 'gpt-6.3-astra', 'high'), null);
  assert.equal(on.comboAllowed('codex', 'gpt-6.2-sol', 'high'), true, 'a combination outside the list stays allowed');
  assert.equal(on.comboAllowed('codex', 'gpt-6.3-astra', 'low'), false);
  assert.deepEqual(on.combosFor('codex'), [{ model: 'gpt-6.2-sol', effort: 'high' }]);
  assert.deepEqual(on.defaultsFor('codex'), { model: 'gpt-6.2-sol', effort: 'high' });

  for (const off of [new FlowPolicy({ combos, disabledAis: ['codex'] }, { models }), new FlowPolicy({ combos: [] }, { models })]) {
    assert.equal(off.aiOn('codex'), false);
    assert.equal(off.comboAllowed('codex', 'gpt-6.3-astra', 'high'), false);
    assert.equal(off.comboProblem('codex', 'gpt-6.3-astra', 'high'), aiOffReason('codex'));
  }
});

test('the reason tells an unread list from a missing model', () => {
  const combos = [
    { ai: 'claude', model: 'opus', effort: 'high' },
    { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
    { ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' },
  ];
  const policy = new FlowPolicy({ combos }, { models: modelList({ codex: [['gpt-6.3-astra', 'high']] }) });
  assert.equal(policy.comboProblem('codex', 'gpt-6.1-astra', 'high'), '이 PC의 모델 목록에 없는 모델: gpt-6.1-astra high');
  assert.equal(policy.comboProblem('gemini', 'gemini-4-neon-low', 'low'), '모델 목록을 아직 읽지 못해 gemini-4-neon-low low를 확인할 수 없음');
  assert.equal(new FlowPolicy({ combos }).comboProblem('codex', 'gpt-6.1-astra', 'high'), '모델 목록을 아직 읽지 못해 gpt-6.1-astra high를 확인할 수 없음');
  assert.equal(new FlowPolicy({ combos: combos.slice(1) }).comboProblem('claude', 'opus', 'high'), 'Claude 조합이 없음(config.json의 flow.combos)');
});

test('bad disabledAis entries are reported and ignored', () => {
  const combos = [{ ai: 'claude', model: 'claude-opus-4-6', effort: 'high' }, { ai: 'codex', model: 'gpt-5.4', effort: 'high' }];
  const entries = new FlowPolicy({ combos, disabledAis: ['claude', 'x', 'gemini'] });
  assert.deepEqual(entries.problems(), ['disabledAis[0] must be codex or gemini.', 'disabledAis[1] must be codex or gemini.']);
  assert.deepEqual(entries.disabledAis(), ['gemini']);
  assert.equal(entries.combosFor('claude').length, 1);

  const text = new FlowPolicy({ combos, disabledAis: 'codex' });
  assert.deepEqual(text.problems(), ['disabledAis must be an array.']);
  assert.deepEqual(text.disabledAis(), []);
  assert.equal(text.combosFor('codex').length, 1);
});

test('a wrong pauseAt value keeps the default of that AI and is reported', () => {
  const mixed = new FlowPolicy({ pauseAt: { claude: '80%', codex: 0, gemini: 40 } });
  assert.deepEqual(mixed.pauseAt(), { claude: 80, codex: 80, gemini: 40 });
  assert.deepEqual(mixed.problems(), [
    'pauseAt.claude must be an integer from 1 to 100.',
    'pauseAt.codex must be an integer from 1 to 100.',
  ]);

  const partial = new FlowPolicy({ pauseAt: { codex: 30 } });
  assert.deepEqual(partial.pauseAt(), { claude: 80, codex: 30, gemini: 85 });
  assert.deepEqual(partial.problems(), []);

  const list = new FlowPolicy({ pauseAt: [] });
  assert.deepEqual(list.pauseAt(), { claude: 80, codex: 80, gemini: 85 });
  assert.deepEqual(list.problems(), ['pauseAt must be an object.']);

  const outside = new FlowPolicy({ pauseAt: { claude: 101, codex: 50.5, gemini: 100 } });
  assert.deepEqual(outside.pauseAt(), { claude: 80, codex: 80, gemini: 100 });
  assert.equal(outside.problems().length, 2);

  assert.deepEqual(new FlowPolicy(undefined).pauseAt(), { claude: 80, codex: 80, gemini: 85 });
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

test('commands are read with defaults and bad entries are reported', () => {
  const valid = {
    id: 'test', label: 'Run tests', run: [process.execPath, '-e', '({ a: 1 })', '{runId}/{branch}/{baseCommit}'],
    cwd: 'worktree', needsApprove: false,
  };
  const explicit = { ...valid, id: 'lint', cwd: 'repo', needsApprove: true, timeoutMs: 1000 };
  const policy = new FlowPolicy({ commands: [
    valid,
    explicit,
    { ...valid, id: '../test' },
    { ...valid, label: ' ' },
    { ...valid, run: [] },
    { ...valid, run: [process.execPath, 123] },
    { ...valid, cwd: 'other' },
    { ...valid, needsApprove: 'false' },
    { ...valid, timeoutMs: 999 },
    { ...valid, timeoutMs: 1000.5 },
    { ...valid, timeoutMs: 3600001 },
    valid,
    { ...valid, id: 'npm', run: ['npm.cmd'] },
    { ...valid, id: 'bat', run: ['x.BAT'] },
    { ...valid, id: 'unknown', run: [process.execPath, '{unknown_value}'] },
  ] });

  const defaulted = { ...valid, timeoutMs: 600000 };
  assert.deepEqual(policy.command('test'), defaulted);
  assert.equal(policy.command('missing'), null);
  assert.deepEqual(policy.commandList(), [defaulted, explicit]);
  assert.equal(policy.isEmpty(), true);
  assert.deepEqual(policy.problems(), [
    'commands[2] must have a safe id, a label and a nonempty run array of strings.',
    'commands[3] must have a safe id, a label and a nonempty run array of strings.',
    'commands[4] must have a safe id, a label and a nonempty run array of strings.',
    'commands[5] must have a safe id, a label and a nonempty run array of strings.',
    'commands[6] must have cwd worktree or repo.',
    'commands[7].needsApprove must be a boolean.',
    'commands[8].timeoutMs must be an integer from 1000 to 3600000.',
    'commands[9].timeoutMs must be an integer from 1000 to 3600000.',
    'commands[10].timeoutMs must be an integer from 1000 to 3600000.',
    'commands[11] has duplicate id "test".',
    'commands[12].run[0] needs a shell (.cmd or .bat); give an executable.',
    'commands[13].run[0] needs a shell (.cmd or .bat); give an executable.',
    'commands[14].run uses an unknown placeholder {unknown_value}.',
  ]);
  assert.deepEqual(new FlowPolicy({ commands: null }).problems(), ['commands must be an array.']);
});

test('a bare command found only as a .cmd on PATH needs a shell', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-command-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opts = { platform: 'win32', env: { PATH: dir } } as const;
  const command = { id: 'test', label: 'Run tests', run: ['x', 'test'], cwd: 'repo', needsApprove: true };
  const missing = { ...command, id: 'missing', run: ['not-on-path'] };
  const config = { commands: [command, missing] };

  fs.writeFileSync(path.join(dir, 'x.cmd'), '');
  const shim = new FlowPolicy(config, opts);
  assert.deepEqual(shim.problems(), ['commands[0].run[0] needs a shell (.cmd or .bat); give an executable.']);
  assert.deepEqual(shim.commandList().map(({ id }) => id), ['missing']);

  fs.writeFileSync(path.join(dir, 'x.exe'), '');
  const executable = new FlowPolicy(config, opts);
  assert.deepEqual(executable.problems(), []);
  assert.deepEqual(executable.commandList().map(({ id }) => id), ['test', 'missing']);
});

test('a repository id cannot be a name Windows reserves, but other ids can', () => {
  const entries = ['CON', 'aux', 'com1', 'console'].map((id) => ({ id, path: path.resolve(id) }));
  const command = { id: 'nul', label: 'Test', run: ['node'], cwd: 'repo', needsApprove: false };
  const policy = new FlowPolicy({ repos: entries, docDirs: entries, commands: [command] });
  assert.deepEqual(policy.repoIds(), ['console']);
  assert.deepEqual(policy.docDirIds(), ['CON', 'aux', 'com1', 'console']);
  assert.equal(policy.command('nul')?.id, 'nul');
  assert.deepEqual(policy.problems(), [
    'repos[0] has an id that Windows reserves: "CON".',
    'repos[1] has an id that Windows reserves: "aux".',
    'repos[2] has an id that Windows reserves: "com1".',
  ]);
});

test('repository groups are read and bad ones are reported and left out', () => {
  const repos = ['be', 'BE', 'fe', 'con'].map((id) => ({ id, path: path.resolve(id) }));
  const policy = new FlowPolicy({ repos, repoGroups: [
    'junk',
    { id: 'bad id', name: 'A', repoIds: ['be'] },
    { id: 'g', name: ' \u200b ', repoIds: ['be'] },
    { id: 'g', name: 'A', repoIds: 'be' },
    { id: 'g', name: 'A', repoIds: [] },
    { id: 'g', name: 'A', repoIds: ['be', 1] },
    { id: 'g', name: 'A', repoIds: ['be', 'be'] },
    { id: 'g', name: 'A', repoIds: ['be', 'gone', 'con'] },
    { id: 'g', name: ' 상원 BE+FE ', repoIds: ['fe', 'be'] },
    { id: 'g', name: 'Later', repoIds: ['be'] },
    { id: 'same-letters', name: '상원 BE+FE', repoIds: ['be', 'BE'] },
  ] });
  const groups = [
    { id: 'g', name: '상원 BE+FE', repoIds: ['fe', 'be'] },
    { id: 'same-letters', name: '상원 BE+FE', repoIds: ['be', 'BE'] },
  ];
  assert.deepEqual(policy.repoGroups(), groups);
  assert.deepEqual(policy.problems(), [
    'repos[3] has an id that Windows reserves: "con".',
    'repoGroups[0] must have a safe id.',
    'repoGroups[1] must have a safe id.',
    'repoGroups[2] must have a nonblank name string.',
    'repoGroups[3] must have a nonempty repoIds array of strings.',
    'repoGroups[4] must have a nonempty repoIds array of strings.',
    'repoGroups[5] must have a nonempty repoIds array of strings.',
    'repoGroups[6] lists the same repository twice.',
    'repoGroups[7] lists repositories that are not in repos: gone, con.',
    'repoGroups[9] has duplicate id "g".',
  ]);
  policy.repoGroups()[0].repoIds.push('changed');
  assert.deepEqual(policy.repoGroups(), groups);
});

test('repoGroups can be left out, and a value that is not an array is reported', () => {
  assert.deepEqual(new FlowPolicy({}).repoGroups(), []);
  const policy = new FlowPolicy({ repoGroups: { id: 'g' } });
  assert.deepEqual(policy.repoGroups(), []);
  assert.deepEqual(policy.problems(), ['repoGroups must be an array.']);
});
