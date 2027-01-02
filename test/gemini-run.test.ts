import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { agyRunArgs, parseGeminiRunArgs, runGeminiTask, geminiRunFromCli, GEMINI_RUN_HELP } from '../src/agy/run.js';
import type { RunIo } from '../src/codex/run.js';

const FAKE = path.resolve('test/helpers/fake-agy.ts');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-run-'));
let logCount = 0;

function fakeSpawn(scenario: string, log?: string, children: ChildProcess[] = []) {
  return (_cmd: string, _args: string[], o: any) => {
    const child = spawn(process.execPath, ['--import', 'tsx', FAKE, scenario], {
      ...o,
      env: { ...o.env, ...(log ? { FAKE_AGY_LOG: log } : {}) },
    });
    children.push(child);
    return child;
  };
}

const base = { brief: 'Do the task', cwd: process.cwd(), args: ['-p='], timeoutMs: 30_000, version: async () => '1.5.27' };

test('agyRunArgs puts -p= first and maps every option', () => {
  assert.deepEqual(agyRunArgs({}), ['-p=', '--output-format', 'stream-json', '--input-format', 'stream-json']);
  assert.deepEqual(
    agyRunArgs({ conversationId: 'c1', schemaFile: '/s.json', effort: 'low', model: 'm', mode: 'plan', yolo: true }),
    ['-p=', '--output-format', 'stream-json', '--input-format', 'stream-json', '--conversation', 'c1', '--json-schema', '/s.json', '--effort', 'low', '--model', 'm', '--mode', 'plan', '--dangerously-skip-permissions'],
  );
});

test('parseGeminiRunArgs errors', () => {
  assert.throws(() => parseGeminiRunArgs([]), /--brief/);
  assert.throws(() => parseGeminiRunArgs(['--brief', 'b', '--mode', 'fast']), /--mode/);
  assert.throws(() => parseGeminiRunArgs(['--brief', 'b', '--timeout', '0']), /--timeout/);
  assert.throws(() => parseGeminiRunArgs(['--brief', 'b', '--nope']), /Unknown option/);
  assert.deepEqual(parseGeminiRunArgs(['--brief', 'b', '--timeout', '2', '--mode', 'auto', '--yolo']), { brief: 'b', timeoutMs: 120_000, mode: 'auto', yolo: true });
});

test('a finished task returns the answer and marks the run for the dashboard', async () => {
  const log = path.join(tmp, `log-${logCount++}.jsonl`);
  const lines: string[] = [];
  const r = await runGeminiTask({ ...base, spawnFn: fakeSpawn('ok', log), progress: (l) => lines.push(l) });
  assert.equal(r.status, 'completed');
  assert.equal(r.finalText, 'done');
  assert.equal(r.conversationId, 'conv-1');
  assert.ok(r.usage);
  assert.equal(r.agy.version, '1.5.27');
  assert.ok(lines.includes('tool run_command'));
  const entry = JSON.parse(fs.readFileSync(log, 'utf-8').trim());
  assert.equal(entry.stdinLine, '{"event":"user","message":{"content":"Do the task"}}');
  assert.equal(entry.env.CLAUDE_ALARM_AGY_RUN, '1');
});

test('a call of a routine is marked as one', async () => {
  const log = path.join(tmp, `log-${logCount++}.jsonl`);
  await runGeminiTask({ ...base, owner: 'flow', spawnFn: fakeSpawn('ok', log) });
  assert.equal(JSON.parse(fs.readFileSync(log, 'utf-8').trim()).env.CLAUDE_ALARM_AGY_RUN, 'flow');
});

test('a schema answer lands in result', async () => {
  const r = await runGeminiTask({ ...base, args: ['-p=', '--json-schema', 'x'], spawnFn: fakeSpawn('schema') });
  assert.deepEqual(r.result, { answer: '4' });
});

test('an agy error is a failed run', async () => {
  const r = await runGeminiTask({ ...base, spawnFn: fakeSpawn('fail') });
  assert.equal(r.status, 'failed');
  assert.equal(r.error, 'quota');
});

test('exiting without a result is a failed run', async () => {
  const r = await runGeminiTask({ ...base, spawnFn: fakeSpawn('noresult') });
  assert.equal(r.status, 'failed');
  assert.equal(r.error, 'agy exited with code 3: boom');
});

test('denied tools are listed', async () => {
  const r = await runGeminiTask({ ...base, spawnFn: fakeSpawn('denied') });
  assert.equal(r.status, 'completed');
  assert.equal(r.finalText, null);
  assert.equal(r.deniedTools.length, 1);
  assert.deepEqual(r.deniedTools[0], {
    tool: 'claude-alarm/status',
    detail: 'permission check failed for mcp "claude-alarm/status": user denied permission for mcp(claude-alarm/status)',
  });
});

test('a stderr denial line counts when no tool step was denied', async () => {
  const r = await runGeminiTask({ ...base, spawnFn: fakeSpawn('denied-stderr-only') });
  assert.equal(r.deniedTools.length, 1);
  assert.equal(r.deniedTools[0].tool, null);
  assert.match(r.deniedTools[0].detail, /^jetski: no output produced.*auto-denied/);
});

test('an unrelated stderr line with "denied" is not a denial', async () => {
  const r = await runGeminiTask({ ...base, spawnFn: fakeSpawn('stderr-access-denied') });
  assert.deepEqual(r.deniedTools, []);
});

test('an ordinary tool error is not a denial', async () => {
  const r = await runGeminiTask({ ...base, spawnFn: fakeSpawn('denied') });
  assert.ok(!r.deniedTools.some((d) => d.tool === 'run_command' || /exit status/.test(d.detail)));
});

test('a timeout stops agy', async () => {
  const children: ChildProcess[] = [];
  const killed: ChildProcess[] = [];
  const killTree: any = async (c: ChildProcess) => { killed.push(c); c.kill(); };
  killTree.track = async () => {};
  const started = Date.now();
  try {
    const r = await runGeminiTask({ ...base, timeoutMs: 300, spawnFn: fakeSpawn('hang', undefined, children), killTree });
    assert.equal(r.status, 'timedOut');
    assert.equal(killed[0], children[0]);
    assert.ok(Date.now() - started < 5000);
  } finally {
    for (const c of children) c.kill();
  }
});

test('an abort is interrupted', async () => {
  const children: ChildProcess[] = [];
  const killTree: any = async (c: ChildProcess) => { c.kill(); };
  killTree.track = async () => {};
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 300);
  try {
    const r = await runGeminiTask({ ...base, signal: abort.signal, spawnFn: fakeSpawn('hang', undefined, children), killTree });
    assert.equal(r.status, 'interrupted');
  } finally {
    for (const c of children) c.kill();
  }
});

test('wholeAnswer tells a successful result from an error, also when agy was stopped after it', async () => {
  const stopped = async (scenario: string) => {
    const children: ChildProcess[] = [];
    const killTree: any = async (c: ChildProcess) => { c.kill(); };
    killTree.track = async () => {};
    const abort = new AbortController();
    try {
      const r = await runGeminiTask({
        ...base, signal: abort.signal, spawnFn: fakeSpawn(scenario, undefined, children), killTree,
        progress: (line) => { if (line === 'tool after_result') abort.abort(); },
      });
      return [r.status, r.finalText, r.wholeAnswer];
    } finally {
      for (const c of children) c.kill();
    }
  };
  assert.deepEqual(await stopped('result-hang'), ['interrupted', 'done', true]);
  assert.deepEqual(await stopped('error-hang'), ['interrupted', 'half', false]);
  assert.equal((await runGeminiTask({ ...base, spawnFn: fakeSpawn('noresult') })).wholeAnswer, false);
});

function makeIo(scenario: string, files: Record<string, string> = {}, stdin = 'Do the task'): RunIo & { stdout: string; stderr: string } {
  const io: any = {
    stdout: '',
    stderr: '',
    readFile: async (f: string) => { if (f in files) return files[f]; throw new Error(`no such file: ${f}`); },
    readStdin: async () => stdin,
    out: (t: string) => { io.stdout += t; },
    err: (t: string) => { io.stderr += t; },
    cwd: process.cwd(),
    spawnFn: fakeSpawn(scenario),
  };
  return io;
}

test('geminiRunFromCli exit codes', async () => {
  const help = makeIo('ok');
  assert.equal(await geminiRunFromCli(['--help'], help), 0);
  assert.equal(help.stdout, GEMINI_RUN_HELP);

  const empty = makeIo('ok', {}, '  \n');
  assert.equal(await geminiRunFromCli(['--brief', '-'], empty), 2);
  assert.match(empty.stderr, /^gemini run: /);

  const badSchema = makeIo('ok', { 's.json': '{nope' });
  assert.equal(await geminiRunFromCli(['--brief', '-', '--output-schema', 's.json'], badSchema), 2);

  const ok = makeIo('ok');
  assert.equal(await geminiRunFromCli(['--brief', '-'], ok), 0);
  assert.equal(JSON.parse(ok.stdout).status, 'completed');
  assert.deepEqual(Object.keys(JSON.parse(ok.stdout)), ['conversationId', 'status', 'error', 'finalText', 'result', 'deniedTools', 'usage', 'durationMs', 'agy']);
  assert.match(ok.stderr, /\[gemini run\] tool run_command/);

  const fail = makeIo('fail');
  assert.equal(await geminiRunFromCli(['--brief', '-'], fail), 1);
  assert.equal(JSON.parse(fail.stdout).status, 'failed');

  const enoent = makeIo('ok');
  enoent.spawnFn = () => {
    const child: any = spawn(process.execPath, ['-e', '']);
    setImmediate(() => child.emit('error', Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })));
    return child;
  };
  assert.equal(await geminiRunFromCli(['--brief', '-'], enoent), 2);
  assert.match(enoent.stderr, /gemini run: could not start agy: spawn agy ENOENT/);
});

test('the tokens of every answer are told while agy runs', async () => {
  const seen: unknown[] = [];
  await runGeminiTask({ ...base, spawnFn: fakeSpawn('tokens'), onTokens: (t) => seen.push(t) });
  assert.deepEqual(seen, [{ context: 12873, output: 1153 }, { context: 14049, output: 1336 }]);
});
