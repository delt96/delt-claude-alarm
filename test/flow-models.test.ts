import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { makeModelSources, ModelBook, parseAgyModels, parseCodexModels, type ModelEntry, type ModelSources } from '../src/flow/models.js';
import { logger } from '../src/shared/logger.js';

const CODEX = { models: [
  { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list',
    supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }, { effort: 'persistent' }] },
  { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide', supported_reasoning_levels: [{ effort: 'low' }] },
] };
const AGY = 'Fetching available models...\r\ngemini-4-neon-high\tGemini Neon (High)\r\ngemini-4-neon-low\tGemini Neon (Low)\r\n'
  + 'gemini-pro-orchestrator\tOrchestrator (Carbon)\r\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\r\n';

const codexList = [{ name: 'GPT-6.3-Astra', options: [
  { model: 'gpt-6.3-astra', effort: 'low' }, { model: 'gpt-6.3-astra', effort: 'high' },
] }];
const geminiList = [{ name: 'Gemini Neon', options: [
  { model: 'gemini-4-neon-low', effort: 'low' }, { model: 'gemini-4-neon-high', effort: 'high' },
] }];
const sources: ModelSources = { codex: async () => codexList, gemini: async () => geminiList };
const minute = 60_000;

function modelsFile(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'models.json');
}

function openBook(file: string, opts: Partial<ConstructorParameters<typeof ModelBook>[0]> = {}): ModelBook {
  return new ModelBook({ file, sources, wanted: () => true, installed: () => true, onChange: () => {}, ...opts });
}

function deferList() {
  let finish!: (list: ModelEntry[]) => void;
  const promise = new Promise<ModelEntry[]>((resolve) => { finish = resolve; });
  return { promise, finish };
}

test('codex models leave out hidden ones and efforts a step cannot use', () => {
  assert.deepEqual(parseCodexModels(CODEX), [{ name: 'GPT-6.3-Astra', options: [
    { model: 'gpt-6.3-astra', effort: 'low' }, { model: 'gpt-6.3-astra', effort: 'high' }] }]);
  for (const bad of [null, [], {}, { models: 'x' }, { models: [null, { slug: 1 }] }]) assert.deepEqual(parseCodexModels(bad), []);
});

test('agy models are grouped by name with efforts from low to max', () => {
  assert.deepEqual(parseAgyModels(AGY), [{ name: 'Gemini Neon', options: [
    { model: 'gemini-4-neon-low', effort: 'low' }, { model: 'gemini-4-neon-high', effort: 'high' }] }]);
  assert.deepEqual(parseAgyModels(AGY + [
    'gemini-3.5-neon-max\tGemini Neon (Max)',
    'gemini-3.5-neon-xhigh\tGemini Neon (Extra High)',
    'gemini-3.5-neon-medium\tNeon (Medium)',
    'gemini-4-neon-ultra\tGemini Neon (Ultra)',
  ].join('\n')), [
    { ...geminiList[0], name: 'Gemini Neon 4' },
    { name: 'Gemini Neon 3.5', options: [
      { model: 'gemini-3.5-neon-medium', effort: 'medium' },
      { model: 'gemini-3.5-neon-xhigh', effort: 'xhigh' },
      { model: 'gemini-3.5-neon-max', effort: 'max' },
    ] },
  ]);
});

test('the default sources read the Codex cache and the agy command', async (t) => {
  const dir = path.dirname(modelsFile(t));
  const { CODEX_HOME, CLAUDE_ALARM_AGY_COMMAND } = process.env;
  t.after(() => {
    for (const [key, value] of Object.entries({ CODEX_HOME, CLAUDE_ALARM_AGY_COMMAND })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, { CODEX_HOME: dir, CLAUDE_ALARM_AGY_COMMAND: path.join(dir, 'agy-stand-in') });
  const exec = t.mock.fn(async (_file: string, _args: string[], _timeoutMs: number) => AGY);
  const read = makeModelSources(exec);
  await assert.rejects(read.codex(), { message: 'Codex 모델 목록 파일이 없음' });
  fs.writeFileSync(path.join(dir, 'models_cache.json'), JSON.stringify(CODEX));
  assert.deepEqual(await read.codex(), codexList);
  assert.equal(exec.mock.callCount(), 0);
  assert.deepEqual(await read.gemini(), geminiList);
  assert.deepEqual(exec.mock.calls.map((call) => call.arguments.slice(0, 2)), [[path.join(dir, 'agy-stand-in'), ['models']]]);
});

test('a source that cannot be read gives a short Korean reason and logs the original error', async (t) => {
  const dir = path.dirname(modelsFile(t));
  const { CODEX_HOME } = process.env;
  t.after(() => {
    if (CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = CODEX_HOME;
  });
  process.env.CODEX_HOME = dir;
  const warn = t.mock.method(logger, 'warn', () => {});
  const failure = (over: object) => Object.assign(new Error('Command failed: C:\\apps\\agy.exe models'), over);
  const reasonOf = async (source: () => Promise<ModelEntry[]>, original?: Error) => {
    warn.mock.resetCalls();
    let reason = '';
    await source().then(() => assert.fail('the read must fail'), (err: Error) => { reason = err.message; });
    assert.doesNotMatch(reason, /[\\/]|Command|failed|exe|EISDIR|JSON\.parse|Unexpected/);
    assert.equal(warn.mock.callCount(), 1);
    const logged = (warn.mock.calls[0].arguments as unknown[]).at(-1);
    if (original) assert.equal(logged, original);
    else assert.ok((logged as Error).message);
    return reason;
  };
  for (const [error, reason] of [
    [failure({ killed: true, code: null, signal: 'SIGTERM' }), 'agy가 제때 답하지 않음'],
    [failure({ killed: false, code: 'ENOENT' }), 'agy를 찾을 수 없음'],
    [failure({ killed: false, code: 1 }), 'agy 명령이 실패함'],
    [failure({ killed: true, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), 'agy 명령이 실패함'],
  ] as const) {
    assert.equal(await reasonOf(makeModelSources(async () => { throw error; }).gemini, error), reason);
  }

  const cache = path.join(dir, 'models_cache.json');
  const { codex } = makeModelSources(async () => assert.fail('agy is not called'));
  fs.mkdirSync(cache);
  assert.equal(await reasonOf(codex), 'Codex 모델 목록 파일을 읽을 수 없음');
  fs.rmdirSync(cache);
  fs.writeFileSync(cache, '{ "models": [');
  assert.equal(await reasonOf(codex), 'Codex 모델 목록 파일이 올바른 JSON이 아님');
});

test('a callback that throws does not fail a read', async (t) => {
  const error = t.mock.method(logger, 'error', () => {});
  const failure = new Error('broken callback');
  const book = openBook(modelsFile(t), { onChange: () => { throw failure; } });
  await book.refresh();
  assert.ok(book.has('codex', 'gpt-6.3-astra', 'high'));
  assert.ok(book.has('gemini', 'gemini-4-neon-high', 'high'));
  assert.equal(error.mock.callCount(), 2);
  assert.ok(error.mock.calls.every((call) => (call.arguments as unknown[]).includes(failure)));
});

test('a failed or empty read keeps the last list and says so', async (t) => {
  let now = 100;
  let readGemini = sources.gemini;
  let changes = 0;
  const book = openBook(modelsFile(t), {
    sources: { ...sources, gemini: () => readGemini() },
    wanted: (ai) => ai === 'gemini', now: () => now, onChange: () => { changes++; },
  });
  await book.refresh();
  assert.deepEqual(book.view('gemini'), { list: geminiList, readAt: 100 });
  assert.equal(changes, 1);
  const good = book.view('gemini');
  now++;
  readGemini = async () => { throw new Error('읽기 실패'); };
  await book.refresh();
  assert.deepEqual(book.view('gemini'), { ...good, error: '읽기 실패' });
  assert.equal(changes, 2);
  await book.refresh();
  assert.equal(changes, 2);

  readGemini = async () => [];
  await book.refresh();
  assert.ok(book.view('gemini').error);
  assert.deepEqual(book.view('gemini').list, good.list);
  assert.equal(book.view('gemini').readAt, good.readAt);
  assert.ok(book.has('gemini', 'gemini-4-neon-high', 'high'));
  readGemini = sources.gemini;
  await book.refresh();
  assert.deepEqual(book.view('gemini'), { list: geminiList, readAt: now });
  assert.equal(changes, 4);
});

test('the saved list is used after a restart', async (t) => {
  const file = modelsFile(t);
  const book = openBook(file, { now: () => 0 });
  const claude = book.view('claude');
  assert.equal(claude.readAt, 0);
  assert.deepEqual(claude.list.map(({ name, options }) => [name, options[0].model]), [
    ['Claude Opus', 'opus'], ['Claude Sonnet', 'sonnet'], ['Claude Haiku', 'haiku'], ['Claude Fable', 'fable'],
  ]);
  for (const { options } of claude.list) {
    assert.deepEqual(options.map(({ effort }) => effort), ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.ok(options.every(({ model }) => model === options[0].model));
  }
  await book.refresh();
  const reopened = openBook(file);
  assert.ok(reopened.has('codex', 'gpt-6.3-astra', 'high'));
  assert.equal(reopened.has('codex', 'gpt-6.3-astra', 'max'), false);
  assert.equal(reopened.view('codex').readAt, 0);
});

test('a broken models file is ignored', (t) => {
  const file = modelsFile(t);
  for (const text of ['{', '[]']) {
    fs.writeFileSync(file, text);
    const book = openBook(file);
    assert.deepEqual(book.view('codex'), { list: [], readAt: null });
    assert.deepEqual(book.view('gemini'), { list: [], readAt: null });
  }
});

test('only wanted AIs are read, one read at a time', async (t) => {
  const codex = deferList();
  const readCodex = t.mock.fn(() => codex.promise);
  const readGemini = t.mock.fn(sources.gemini);
  const book = openBook(modelsFile(t), {
    sources: { codex: readCodex, gemini: readGemini }, wanted: (ai) => ai === 'codex',
  });
  const first = book.refresh();
  let secondFinished = false;
  const second = book.refresh().then(() => { secondFinished = true; });
  await setImmediate();
  assert.equal(readCodex.mock.callCount(), 1);
  assert.equal(readGemini.mock.callCount(), 0);
  assert.equal(secondFinished, false);
  codex.finish(codexList);
  await Promise.all([first, second]);
  assert.ok(book.has('codex', 'gpt-6.3-astra', 'high'));
});

test('a list is read again after an hour, a failure after five minutes', async (t) => {
  let now = 0;
  let fail = false;
  const onChange = t.mock.fn();
  const readCodex = t.mock.fn(async () => {
    if (fail) throw new Error('읽기 실패');
    return structuredClone(codexList);
  });
  const book = openBook(modelsFile(t), {
    sources: { ...sources, codex: readCodex }, wanted: (ai) => ai === 'codex', now: () => now, onChange,
  });
  await book.refresh();
  for (const [elapsed, reads] of [[59, 1], [60, 2], [119, 2]] as const) {
    now = elapsed * minute;
    book.refreshIfStale();
    await setImmediate();
    assert.equal(readCodex.mock.callCount(), reads);
  }
  assert.equal(book.view('codex').readAt, 60 * minute);
  assert.equal(onChange.mock.callCount(), 1);

  fail = true;
  now = 120 * minute;
  book.refreshIfStale();
  await setImmediate();
  assert.equal(readCodex.mock.callCount(), 3);
  assert.equal(onChange.mock.callCount(), 2);
  for (const [elapsed, reads] of [[124, 3], [125, 4]] as const) {
    now = elapsed * minute;
    book.refreshIfStale();
    await setImmediate();
    assert.equal(readCodex.mock.callCount(), reads);
  }
  assert.equal(onChange.mock.callCount(), 2);
});

test('an answer after stop changes nothing', async (t) => {
  const file = modelsFile(t);
  const codex = deferList();
  const readCodex = t.mock.fn(() => codex.promise);
  const onChange = t.mock.fn();
  const book = openBook(file, {
    sources: { ...sources, codex: readCodex }, wanted: (ai) => ai === 'codex', onChange,
  });
  const pending = book.refresh();
  await setImmediate();
  book.stop();
  codex.finish(codexList);
  await pending;
  book.refreshIfStale();
  await book.refresh();
  assert.deepEqual(book.view('codex'), { list: [], readAt: null });
  assert.equal(readCodex.mock.callCount(), 1);
  assert.equal(onChange.mock.callCount(), 0);
  assert.equal(fs.existsSync(file), false);
});

test('without sources every list is empty', async (t) => {
  const file = modelsFile(t);
  await openBook(file).refresh();
  const book = openBook(file, { sources: undefined });
  book.refreshIfStale();
  await book.refresh();
  for (const ai of ['claude', 'codex', 'gemini'] as const) {
    assert.deepEqual(book.view(ai), { list: [], readAt: null });
  }
});

test('one broken AI in the file does not lose the other', (t) => {
  const file = modelsFile(t);
  const gemini = { readAt: 100, list: geminiList };
  for (const codex of [
    { readAt: 100, list: [{ name: 'x', options: 'y' }] },
    { readAt: 100, list: [null] },
    { readAt: 100, list: [{ name: 'x', options: [{ model: 'y', effort: 1 }] }] },
    { readAt: null, list: codexList },
  ]) {
    fs.writeFileSync(file, JSON.stringify({ version: 1, codex, gemini }));
    const book = openBook(file);
    assert.equal(book.has('codex', 'gpt-6.3-astra', 'high'), false);
    assert.deepEqual(book.view('gemini'), gemini);
  }
  fs.writeFileSync(file, JSON.stringify({ version: 2, codex: { readAt: 100, list: codexList }, gemini }));
  const book = openBook(file);
  assert.deepEqual(book.view('codex'), { list: [], readAt: null });
  assert.deepEqual(book.view('gemini'), { list: [], readAt: null });
});

test('two reads that end in either order are both kept', async (t) => {
  const file = modelsFile(t);
  const lists = { codex: codexList, gemini: geminiList };
  for (const [first, second] of [['codex', 'gemini'], ['gemini', 'codex']] as const) {
    fs.rmSync(file, { force: true });
    const reads = { codex: deferList(), gemini: deferList() };
    const book = openBook(file, { sources: { codex: () => reads.codex.promise, gemini: () => reads.gemini.promise } });
    const pending = book.refresh();
    reads[first].finish(lists[first]);
    await setImmediate();
    const partial = openBook(file);
    assert.deepEqual(partial.view(first).list, lists[first]);
    assert.deepEqual(partial.view(second).list, []);
    reads[second].finish(lists[second]);
    await pending;
    const reopened = openBook(file);
    assert.deepEqual(reopened.view('codex').list, codexList);
    assert.deepEqual(reopened.view('gemini').list, geminiList);
  }
});

test('a list that cannot be saved is still used', async (t) => {
  const parent = modelsFile(t);
  fs.writeFileSync(parent, 'blocks directory creation');
  const file = path.join(parent, 'models.json');
  const warn = t.mock.method(logger, 'warn', () => {});
  const book = openBook(file, { wanted: (ai) => ai === 'codex' });
  await book.refresh();
  assert.ok(book.has('codex', 'gpt-6.3-astra', 'high'));
  const background = openBook(file, { wanted: (ai) => ai === 'codex' });
  background.refreshIfStale();
  await setImmediate();
  assert.ok(background.has('codex', 'gpt-6.3-astra', 'high'));
  assert.equal(warn.mock.callCount(), 2);
});
