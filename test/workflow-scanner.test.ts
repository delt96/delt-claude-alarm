import './isolate-home.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowScanner, gitRoot, parseScriptMeta, readWorkflows } from '../src/channel/workflows.js';
import { WorkflowBook } from '../src/hub/workflows.js';

interface RunFixture {
  journal?: object[] | string;
  journalMtime?: number;
  json?: object | string;
  jsonMtime?: number;
  script?: string;
  scriptName?: string;
  agentLogs?: Record<string, string>;
  agentMtimes?: Record<string, number>;
  metas?: Record<string, number>;
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function makeSessionDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-scan-'));
  dirs.push(d);
  return d;
}

function setMtime(file: string, ms: number): void {
  fs.utimesSync(file, new Date(ms), new Date(ms));
}

function makeRun(dir: string, runId: string, f: RunFixture): void {
  const runDir = path.join(dir, 'subagents', 'workflows', runId);
  if (f.journal !== undefined || f.agentLogs || f.metas) fs.mkdirSync(runDir, { recursive: true });
  if (f.json !== undefined) {
    fs.mkdirSync(path.join(dir, 'workflows'), { recursive: true });
    const file = path.join(dir, 'workflows', `${runId}.json`);
    fs.writeFileSync(file, typeof f.json === 'string' ? f.json : JSON.stringify(f.json));
    if (f.jsonMtime !== undefined) setMtime(file, f.jsonMtime);
  }
  if (f.journal !== undefined) {
    const file = path.join(runDir, 'journal.jsonl');
    const text = typeof f.journal === 'string' ? f.journal : f.journal.map((l) => JSON.stringify(l) + '\n').join('');
    fs.writeFileSync(file, text);
    if (f.journalMtime !== undefined) setMtime(file, f.journalMtime);
  }
  if (f.script !== undefined) {
    fs.mkdirSync(path.join(dir, 'workflows', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'workflows', 'scripts', `${f.scriptName ?? 'demo'}-${runId}.js`), f.script);
  }
  for (const [agentId, text] of Object.entries(f.agentLogs ?? {})) {
    const file = path.join(runDir, `agent-${agentId}.jsonl`);
    fs.writeFileSync(file, text);
    const m = f.agentMtimes?.[agentId];
    if (m !== undefined) setMtime(file, m);
  }
  for (const [agentId, ms] of Object.entries(f.metas ?? {})) {
    const file = path.join(runDir, `agent-${agentId}.meta.json`);
    fs.writeFileSync(file, '{}');
    setMtime(file, ms);
  }
}

function spyOpens(): { paths: string[]; restore: () => void } {
  const paths: string[] = [];
  const origRead = fs.readFileSync;
  const origOpen = fs.openSync;
  (fs as any).readFileSync = (p: any, ...rest: any[]) => {
    paths.push(String(p));
    return (origRead as any)(p, ...rest);
  };
  (fs as any).openSync = (p: any, ...rest: any[]) => {
    paths.push(String(p));
    return (origOpen as any)(p, ...rest);
  };
  return {
    paths,
    restore: () => {
      (fs as any).readFileSync = origRead;
      (fs as any).openSync = origOpen;
    },
  };
}

function wholeSecond(): number {
  return Math.floor(Date.now() / 1000) * 1000;
}

function newScanner(now: () => number = () => Date.now()): WorkflowScanner {
  return new WorkflowScanner({
    configDir: path.join(os.tmpdir(), 'wf-scan-config-unused'),
    tmpDir: path.join(os.tmpdir(), 'wf-scan-tmp-unused'),
    now,
    readBudgetBytes: 16 * 1024 * 1024,
  });
}

const SCRIPT = `export const meta = {\n  name: 'demo',\n  phases: [{ title: 'P1' }, { title: 'P2' }, { title: 'P3' }],\n}\n`;

test('parseScriptMeta reads name and phase titles', () => {
  const meta = parseScriptMeta(`export const meta = {\n  name: 'law-secretary-demo-build',\n  description: 'x',\n  phases: [\n    { title: 'Backend core', detail: 'Task 1-9' },\n    { title: "Frontend" },\n  ],\n}\nphase('Backend core')\nagent('x', { title: 'not a phase' })`);
  assert.deepEqual(meta, { name: 'law-secretary-demo-build', phases: ['Backend core', 'Frontend'] });
  assert.deepEqual(parseScriptMeta('no meta here'), { phases: [] });
  const tail = `\nagent('x', { title: 'not a phase' })`;
  assert.deepEqual(parseScriptMeta(`export const meta = {\n  name: 'a',\n  phases: [{ title: 'P1' }],\n};${tail}`), { name: 'a', phases: ['P1'] });
  assert.deepEqual(parseScriptMeta(`export const meta = {\r\n  name: 'a',\r\n  phases: [{ title: 'P1' }],\r\n}\r\nagent('x', { title: 'not a phase' })`), { name: 'a', phases: ['P1'] });
  assert.deepEqual(parseScriptMeta('export const meta = {\n  name: `tick`,\n  phases: [{ title: `B` }],\n}\n'), { name: 'tick', phases: ['B'] });
});

test('parseScriptMeta bounds quoted keys and phase titles to their containers', () => {
  assert.deepEqual(parseScriptMeta(`export const meta = { "name": "q", "phases": [{ "title": "P1" }] }
agent('x', { title: 'not a phase' })`), { name: 'q', phases: ['P1'] });
  assert.deepEqual(parseScriptMeta("export const meta = /* { */ { description: { name: 'nested', title: 'skip' }, // }\n"
    + "'name': `q }`, phases: [{ 'title': 'P1', detail: 'it\\'s }' }, /* ] } */ { title: 'P2' }] }"),
  { name: 'q }', phases: ['P1', 'P2'] });
  assert.deepEqual(parseScriptMeta(`export const meta = { name: 'partial', phases: [{ title: 'P1' }, { title: 'cut`),
    { name: 'partial', phases: ['P1'] });
});

test('unlabelled agents still count without taking a running label slot', () => {
  const sessionDir = makeSessionDir();
  makeRun(sessionDir, 'wf_labels-1', { journal: [
    { type: 'started', agentId: 'a', phase: 'P1' },
    { type: 'started', agentId: 'b', label: 'b', phase: 'P1' },
  ] });
  const [w] = newScanner().scan(sessionDir)!;
  assert.equal(w.agentsStarted, 2);
  assert.deepEqual(w.phases, [{ title: 'P1', started: 2, finished: 0 }]);
  assert.deepEqual(w.runningLabels, ['b']);
});

test('a running run counts agents per phase and lists running labels', () => {
  const sessionDir = makeSessionDir();
  makeRun(sessionDir, 'wf_run-1', {
    script: SCRIPT,
    journal: [
      { type: 'launched' },
      { type: 'started', agentId: 'a1', label: 'T1 impl', phase: 'P1' },
      { type: 'result', agentId: 'a1' },
      { type: 'started', agentId: 'a2', label: 'T2 impl', phase: 'P1' },
      { type: 'started', agentId: 'a3', label: 'T3 review', phase: 'P2' },
    ],
  });
  const [w] = newScanner().scan(sessionDir);
  assert.equal(w.status, 'running');
  assert.equal(w.name, 'demo');
  assert.deepEqual(w.phases, [{ title: 'P1', started: 2, finished: 1 }, { title: 'P2', started: 1, finished: 0 }, { title: 'P3', started: 0, finished: 0 }]);
  assert.equal(w.currentPhase, 'P2');
  assert.equal(w.agentsStarted, 3);
  assert.equal(w.agentsFinished, 1);
  assert.deepEqual(w.runningLabels, ['T2 impl', 'T3 review']);
});

test('journal phases missing from the script are appended and running labels keep the last 5', () => {
  const sessionDir = makeSessionDir();
  const journal: object[] = [{ type: 'launched' }];
  for (let i = 1; i <= 7; i++) journal.push({ type: 'started', agentId: `a${i}`, label: `L${i}` + 'x'.repeat(i === 7 ? 100 : 0), phase: i > 5 ? 'Extra' : 'P1' });
  journal.push({ type: 'started', agentId: 'a1', label: 'L1', phase: 'P1' });
  makeRun(sessionDir, 'wf_run-2', { script: SCRIPT, journal });
  const [w] = newScanner().scan(sessionDir);
  assert.deepEqual(w.phases.map((p) => p.title), ['P1', 'P2', 'P3', 'Extra']);
  assert.deepEqual(w.phases[0], { title: 'P1', started: 5, finished: 0 });
  assert.equal(w.agentsStarted, 7);
  assert.equal(w.runningLabels.length, 5);
  assert.deepEqual(w.runningLabels.slice(0, 4), ['L3', 'L4', 'L5', 'L6']);
  assert.equal(w.runningLabels[4].length, 80);
});

test('a status json ends the run', () => {
  const sessionDir = makeSessionDir();
  const T = wholeSecond();
  makeRun(sessionDir, 'wf_done-1', {
    json: { status: 'failed', error: 'Error: boom\n    at x', durationMs: 4600, startTime: 1000, workflowName: 'from-json' },
    jsonMtime: T,
    journal: [{ type: 'launched' }],
    journalMtime: T - 10,
  });
  const [w] = newScanner(() => T).scan(sessionDir);
  assert.equal(w.status, 'failed');
  assert.equal(w.error, 'Error: boom');
  assert.equal(w.durationMs, 4600);
  assert.equal(w.startedAt, 1000);
  assert.equal(w.finishedAt, T);
  assert.equal(w.name, 'from-json');
});

test('json phases are used when there is no script, and completed runs carry no error', () => {
  const sessionDir = makeSessionDir();
  const T = wholeSecond();
  makeRun(sessionDir, 'wf_done-2', {
    json: { status: 'completed', error: 'ignored', phases: [{ title: 'J1' }, { title: 'J2' }] },
    jsonMtime: T,
  });
  const [w] = newScanner(() => T).scan(sessionDir);
  assert.equal(w.status, 'completed');
  assert.equal(w.error, undefined);
  assert.equal(w.name, 'wf_done-2');
  assert.deepEqual(w.phases, [{ title: 'J1', started: 0, finished: 0 }, { title: 'J2', started: 0, finished: 0 }]);
});

test('agent logs written after the status json do not keep a run running', () => {
  const sessionDir = makeSessionDir();
  const T = wholeSecond();
  makeRun(sessionDir, 'wf_done-3', {
    json: { status: 'completed' },
    jsonMtime: T,
    journal: [{ type: 'launched' }],
    journalMtime: T - 10,
    agentLogs: { a1: '{}\n' },
    agentMtimes: { a1: T + 150 },
  });
  assert.equal(newScanner(() => T).scan(sessionDir)[0].status, 'completed');
});

test('a journal newer than the status json means running again', () => {
  const sessionDir = makeSessionDir();
  const T = wholeSecond();
  makeRun(sessionDir, 'wf_res-1', {
    json: { status: 'completed' },
    jsonMtime: T,
    journal: [{ type: 'launched' }],
    journalMtime: T + 5000,
  });
  const scanner = newScanner(() => T);
  assert.equal(scanner.scan(sessionDir)[0].status, 'running');
  const journal = path.join(sessionDir, 'subagents', 'workflows', 'wf_res-1', 'journal.jsonl');
  setMtime(journal, T + 2000);
  assert.equal(scanner.scan(sessionDir)[0].status, 'completed');
  setMtime(journal, T + 2001);
  assert.equal(scanner.scan(sessionDir)[0].status, 'running');
});

test('running runs are ordered by start time, then runId', () => {
  const sessionDir = makeSessionDir();
  makeRun(sessionDir, 'wf_r-b', { journal: [{ type: 'launched' }] });
  makeRun(sessionDir, 'wf_r-a', { journal: [{ type: 'launched' }] });
  assert.deepEqual(newScanner().scan(sessionDir).map((w) => w.runId), ['wf_r-a', 'wf_r-b']);
});

test('logs older than the session start without a json are stopped', () => {
  const sessionDir = makeSessionDir();
  const t = wholeSecond();
  makeRun(sessionDir, 'wf_old-1', { journal: [{ type: 'launched' }], journalMtime: t - 60_000 });
  const [w] = newScanner().scan(sessionDir, t - 30_000);
  assert.equal(w.status, 'stopped');
  assert.equal(w.finishedAt, t - 60_000);
});

const HOUR = 60 * 60 * 1000;

function makeManyRuns(sessionDir: string, T: number): void {
  makeRun(sessionDir, 'wf_r-0', { journal: [{ type: 'launched' }] });
  for (const k of [1, 2, 3, 4, 5, 6, 7, 13]) {
    makeRun(sessionDir, `wf_f-${k}`, {
      json: { status: 'completed' },
      jsonMtime: T - k * HOUR,
      journal: [{ type: 'launched' }],
      journalMtime: T - k * HOUR - 10,
    });
  }
}

test('finished runs: last 12 h, newest first, at most 5, after every running one', () => {
  const sessionDir = makeSessionDir();
  const T = wholeSecond();
  makeManyRuns(sessionDir, T);
  const list = newScanner(() => T).scan(sessionDir);
  assert.equal(list[0].runId, 'wf_r-0');
  assert.deepEqual(list.slice(1).map((w) => w.runId), ['wf_f-1', 'wf_f-2', 'wf_f-3', 'wf_f-4', 'wf_f-5']);
});

test('runs that are not returned are classified by stat only', () => {
  const sessionDir = makeSessionDir();
  const T = wholeSecond();
  makeManyRuns(sessionDir, T);
  makeRun(sessionDir, 'wf_f-13', { agentLogs: { a1: '{}\n' } });
  makeRun(sessionDir, 'wf_r-0', { agentLogs: { a1: assistantLine('m1', usage(1)) } });
  const scanner = newScanner(() => T);
  scanner.scan(sessionDir);
  makeRun(sessionDir, 'wf_r-0', { json: { status: 'completed' }, jsonMtime: T - 5000, journalMtime: T - 5000, journal: [{ type: 'launched' }] });
  scanner.scan(sessionDir);
  const spy = spyOpens();
  const listed: string[] = [];
  const stats: string[] = [];
  const readdir = fs.readdirSync;
  const stat = fs.statSync;
  fs.readdirSync = ((p: string, ...args: []) => {
    listed.push(String(p));
    return readdir(p, ...args);
  }) as typeof fs.readdirSync;
  fs.statSync = ((p: string, ...args: []) => {
    stats.push(String(p));
    return stat(p, ...args);
  }) as typeof fs.statSync;
  try {
    const runs = ['wf_f-5', 'wf_f-6', 'wf_f-7', 'wf_f-13', 'wf_r-0'];
    const list = scanner.scan(sessionDir)!;
    assert.equal(list.find((w) => w.runId === 'wf_r-0')?.outputTokens, 1);
    assert.deepEqual(spy.paths, []);
    for (const id of runs) {
      assert.ok(!listed.some((p) => p.endsWith(id)), id);
      assert.deepEqual(stats.filter((p) => p.includes(id)).map((p) => path.basename(p)).sort(), ['journal.jsonl', `${id}.json`], id);
    }
  } finally {
    spy.restore();
    fs.readdirSync = readdir;
    fs.statSync = stat;
  }
});

test('a changed journal is read again', () => {
  const sessionDir = makeSessionDir();
  makeRun(sessionDir, 'wf_chg-1', { journal: [{ type: 'started', agentId: 'a1', label: 'one', phase: 'P1' }] });
  const scanner = newScanner();
  assert.equal(scanner.scan(sessionDir)[0].agentsStarted, 1);
  const journal = path.join(sessionDir, 'subagents', 'workflows', 'wf_chg-1', 'journal.jsonl');
  fs.appendFileSync(journal, JSON.stringify({ type: 'started', agentId: 'a2', label: 'two', phase: 'P1' }) + '\n');
  assert.equal(scanner.scan(sessionDir)[0].agentsStarted, 2);
});

test('the newest matching script wins and invalid runIds are ignored', () => {
  const sessionDir = makeSessionDir();
  const T = wholeSecond();
  makeRun(sessionDir, 'wf_s-1', { journal: [{ type: 'launched' }], script: `export const meta = {\n  name: 'old-name',\n}\n`, scriptName: 'old-name' });
  makeRun(sessionDir, 'wf_s-1', { script: `export const meta = {\n  name: 'new-name',\n}\n`, scriptName: 'new-name' });
  setMtime(path.join(sessionDir, 'workflows', 'scripts', 'old-name-wf_s-1.js'), T - 60_000);
  setMtime(path.join(sessionDir, 'workflows', 'scripts', 'new-name-wf_s-1.js'), T);
  fs.mkdirSync(path.join(sessionDir, 'subagents', 'workflows', 'not-a-run'), { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'subagents', 'workflows', 'not-a-run', 'journal.jsonl'), '{}\n');
  fs.mkdirSync(path.join(sessionDir, 'subagents', 'workflows', 'wf_empty-1'), { recursive: true });
  const list = newScanner().scan(sessionDir);
  assert.deepEqual(list.map((w) => w.runId), ['wf_s-1']);
  assert.equal(list[0].name, 'new-name');
});

test('a new session dir drops the old state', () => {
  const a = makeSessionDir();
  const b = makeSessionDir();
  makeRun(a, 'wf_a-1', { journal: [{ type: 'launched' }] });
  makeRun(b, 'wf_b-1', { journal: [{ type: 'launched' }] });
  const scanner = newScanner();
  assert.deepEqual(scanner.scan(a).map((w) => w.runId), ['wf_a-1']);
  assert.deepEqual(scanner.scan(b).map((w) => w.runId), ['wf_b-1']);
  assert.deepEqual(scanner.scan(a).map((w) => w.runId), ['wf_a-1']);
});

test('odd files degrade to blank values', () => {
  const sessionDir = makeSessionDir();
  const t = wholeSecond();
  makeRun(sessionDir, 'wf_a-1', {
    journal: 'not json\n' + JSON.stringify({ type: 'started', agentId: 'a1', label: 'x', phase: 'P1' }) + '\n' + JSON.stringify({ type: 'result', agentId: 'a1' }) + '\n',
    journalMtime: t - 1000,
    json: '{',
    jsonMtime: t,
  });
  makeRun(sessionDir, 'wf_b-2', { json: { status: 'weird' }, jsonMtime: t });
  const scanner = newScanner(() => t);
  const list = scanner.scan(sessionDir);
  const a = list.find((w) => w.runId === 'wf_a-1');
  assert.equal(a?.status, 'running');
  assert.equal(a?.name, 'wf_a-1');
  assert.equal(a?.agentsStarted, 1);
  assert.equal(a?.agentsFinished, 1);
  assert.equal(list.find((w) => w.runId === 'wf_b-2')?.status, 'stopped');
  assert.equal(list[0].runId, 'wf_a-1');
  assert.doesNotThrow(() => scanner.scan(path.join(sessionDir, 'missing')));
  assert.deepEqual(scanner.scan(path.join(sessionDir, 'missing')), []);
});

function usage(output: number, cacheRead = 0, cacheCreation = 0): object {
  return { output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreation };
}

function assistantLine(id: string, u: object, content: object[] = []): string {
  return JSON.stringify({ type: 'assistant', message: { id, usage: u, content } }) + '\n';
}

function userLine(timestamp: string): string {
  return JSON.stringify({ type: 'user', timestamp, message: { content: 'go' } }) + '\n';
}

function toolUse(name: string, input: object): object {
  return { type: 'tool_use', name, input };
}

function agentFile(sessionDir: string, runId: string, agentId: string): string {
  return path.join(sessionDir, 'subagents', 'workflows', runId, `agent-${agentId}.jsonl`);
}

function scannerWith(o: Partial<{ configDir: string; tmpDir: string; readBudgetBytes: number; now: () => number }>): WorkflowScanner {
  return new WorkflowScanner({
    configDir: o.configDir ?? path.join(os.tmpdir(), 'wf-scan-config-unused'),
    tmpDir: o.tmpDir ?? path.join(os.tmpdir(), 'wf-scan-tmp-unused'),
    now: o.now ?? (() => Date.now()),
    readBudgetBytes: o.readBudgetBytes ?? 16 * 1024 * 1024,
  });
}

function spyAgentReads(match = /agent-[^\\/]*\.jsonl$/): { opened: string[]; bytes: () => number; reset: () => void; restore: () => void } {
  const opened: string[] = [];
  const fds = new Map<number, string>();
  let bytes = 0;
  const origOpen = fs.openSync;
  const origRead = fs.readSync;
  (fs as any).openSync = (p: any, ...rest: any[]) => {
    const fd = (origOpen as any)(p, ...rest);
    const s = String(p);
    fds.delete(fd);
    if (match.test(s)) {
      opened.push(s);
      fds.set(fd, s);
    }
    return fd;
  };
  (fs as any).readSync = (fd: any, ...rest: any[]) => {
    const n = (origRead as any)(fd, ...rest);
    if (fds.has(fd)) bytes += n;
    return n;
  };
  return {
    opened,
    bytes: () => bytes,
    reset: () => {
      bytes = 0;
      opened.length = 0;
    },
    restore: () => {
      (fs as any).openSync = origOpen;
      (fs as any).readSync = origRead;
    },
  };
}

test('tokens are summed once per message id', () => {
  const sessionDir = makeSessionDir();
  makeRun(sessionDir, 'wf_tok-1', {
    journal: [{ type: 'launched' }],
    agentLogs: {
      a1: userLine('2026-11-25T03:00:00.000Z') + assistantLine('m1', usage(10, 100, 5)) + assistantLine('m1', usage(10, 100, 5)) + assistantLine('m1', usage(12, 100, 5)) + assistantLine('m2', usage(3)),
    },
  });
  const [w] = newScanner().scan(sessionDir);
  assert.equal(w.outputTokens, 15);
  assert.equal(w.cacheReadTokens, 100);
  assert.equal(w.cacheCreationTokens, 5);
});

test('a usage field that is not a number counts as 0', () => {
  const sessionDir = makeSessionDir();
  makeRun(sessionDir, 'wf_tok-2', {
    journal: [{ type: 'launched' }],
    agentLogs: { a1: assistantLine('m1', { output_tokens: 'x', cache_read_input_tokens: null }) + assistantLine('m2', usage(4, 2, 1)) },
  });
  const [w] = newScanner().scan(sessionDir);
  assert.equal(w.outputTokens, 4);
  assert.equal(w.cacheReadTokens, 2);
  assert.equal(w.cacheCreationTokens, 1);
});

test('a partial last line is kept until its newline arrives', () => {
  const sessionDir = makeSessionDir();
  const line = assistantLine('m1', usage(7));
  const half = Math.floor(line.length / 2);
  makeRun(sessionDir, 'wf_part-1', { journal: [{ type: 'launched' }], agentLogs: { a1: line.slice(0, half) } });
  const scanner = newScanner();
  assert.equal(scanner.scan(sessionDir)[0].outputTokens, undefined);
  fs.appendFileSync(agentFile(sessionDir, 'wf_part-1', 'a1'), line.slice(half));
  assert.equal(scanner.scan(sessionDir)[0].outputTokens, 7);
});

test('a log bigger than the budget is read over several scans', () => {
  const sessionDir = makeSessionDir();
  const SIZE = 307_200;
  const filler = (n: number): string => {
    const head = '{"type":"user","pad":"';
    const tail = '"}\n';
    return head + 'x'.repeat(n - head.length - tail.length) + tail;
  };
  const last = assistantLine('m-last', usage(1000));
  let text = '';
  let full = 0;
  for (let i = 0; text.length < SIZE - last.length - 4000; i++) {
    text += filler(1500);
    if (i % 5 === 0) {
      text += assistantLine(`m${i}`, usage(1));
      full += 1;
    }
  }
  text += filler(SIZE - last.length - text.length);
  text += last;
  full += 1000;
  assert.equal(Buffer.byteLength(text), SIZE);
  makeRun(sessionDir, 'wf_big-1', { journal: [{ type: 'launched' }], agentLogs: { a1: text } });
  const scanner = scannerWith({ readBudgetBytes: 64 * 1024 });
  const spy = spyAgentReads();
  let total = 0;
  try {
    for (let scan = 1; scan <= 5; scan++) {
      spy.reset();
      const [w] = scanner.scan(sessionDir);
      assert.ok(spy.bytes() <= 65_536, `scan ${scan} read ${spy.bytes()}`);
      total += spy.bytes();
      if (scan < 5) assert.ok((w.outputTokens ?? 0) < full, `scan ${scan}`);
      else assert.equal(w.outputTokens, full);
    }
  } finally {
    spy.restore();
  }
  assert.equal(total, SIZE);
});

test('a line longer than 4 MiB is dropped and reading resumes at the next line', () => {
  const sessionDir = makeSessionDir();
  const huge = assistantLine('m-huge', { output_tokens: 999, pad: 'x'.repeat(5 * 1024 * 1024) });
  makeRun(sessionDir, 'wf_huge-1', { journal: [{ type: 'launched' }], agentLogs: { a1: huge + assistantLine('m2', usage(2)) } });
  assert.equal(newScanner().scan(sessionDir)[0].outputTokens, 2);
});

test('a run finished on first sight reads no agent log', () => {
  const sessionDir = makeSessionDir();
  const T = wholeSecond();
  makeRun(sessionDir, 'wf_fin-1', {
    json: { status: 'completed' },
    jsonMtime: T,
    journal: [{ type: 'launched' }],
    journalMtime: T - 10,
    agentLogs: { a1: assistantLine('m1', usage(5)) },
  });
  const spy = spyAgentReads();
  try {
    const [w] = newScanner(() => T).scan(sessionDir);
    assert.equal(w.status, 'completed');
    assert.equal(w.outputTokens, undefined);
    assert.equal(w.targetRepo, undefined);
    assert.deepEqual(spy.opened, []);
  } finally {
    spy.restore();
  }
});

test('the remaining log is read once when a watched run ends, then frozen until it runs again', () => {
  const sessionDir = makeSessionDir();
  const J = wholeSecond();
  makeRun(sessionDir, 'wf_frz-1', { journal: [{ type: 'launched' }], agentLogs: { a1: assistantLine('m1', usage(1)) } });
  let now = J;
  const scanner = newScanner(() => now);
  const first = scanner.scan(sessionDir)[0];
  assert.equal(first.status, 'running');
  assert.equal(first.outputTokens, 1);

  const journal = path.join(sessionDir, 'subagents', 'workflows', 'wf_frz-1', 'journal.jsonl');
  const a1 = agentFile(sessionDir, 'wf_frz-1', 'a1');
  fs.appendFileSync(a1, assistantLine('m2', usage(20)));
  makeRun(sessionDir, 'wf_frz-1', { json: { status: 'completed' }, jsonMtime: J });
  setMtime(journal, J - 10);
  const ended = scanner.scan(sessionDir)[0];
  assert.equal(ended.status, 'completed');
  assert.equal(ended.outputTokens, 21);

  now = J + 2000;
  assert.equal(scanner.scan(sessionDir)![0].outputTokens, 21);

  fs.appendFileSync(a1, assistantLine('m3', usage(300)));
  setMtime(a1, J + 150);
  const spy = spyAgentReads();
  try {
    const frozen = scanner.scan(sessionDir)[0];
    assert.equal(frozen.status, 'completed');
    assert.equal(frozen.outputTokens, 21);
    assert.deepEqual(spy.opened, []);
  } finally {
    spy.restore();
  }

  fs.appendFileSync(journal, JSON.stringify({ type: 'started', agentId: 'a9', label: 'again' }) + '\n');
  setMtime(journal, J + 5000);
  makeRun(sessionDir, 'wf_frz-1', { agentLogs: { a9: assistantLine('m9', usage(4000)) } });
  const resumed = scanner.scan(sessionDir)[0];
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.outputTokens, 4321);
});

test('a shrunk agent log is read again from the start', () => {
  const sessionDir = makeSessionDir();
  makeRun(sessionDir, 'wf_shr-1', { journal: [{ type: 'launched' }], agentLogs: { a1: assistantLine('m1', usage(10)) + userLine('2026-11-25T03:00:00.000Z') } });
  const scanner = newScanner();
  assert.equal(scanner.scan(sessionDir)[0].outputTokens, 10);
  fs.writeFileSync(agentFile(sessionDir, 'wf_shr-1', 'a1'), assistantLine('m2', usage(3)));
  assert.equal(scanner.scan(sessionDir)[0].outputTokens, 3);
});

test('a finished run reads the final flush before freezing', () => {
  const dir = makeSessionDir();
  const J = wholeSecond();
  let now = J;
  const id = 'wf_flush-1';
  makeRun(dir, id, { journal: [{ type: 'launched' }], journalMtime: J - 1000, agentLogs: { a: assistantLine('m1', usage(1)) } });
  const scanner = newScanner(() => now);
  assert.equal(scanner.scan(dir)![0].outputTokens, 1);
  makeRun(dir, id, { json: { status: 'completed' }, jsonMtime: J });
  now = J + 100;
  assert.equal(scanner.scan(dir)![0].status, 'completed');
  const log = agentFile(dir, id, 'a');
  fs.appendFileSync(log, assistantLine('m2', usage(2)));
  setMtime(log, J + 150);
  now = J + 2500;
  assert.equal(scanner.scan(dir)![0].outputTokens, 3);
  fs.appendFileSync(log, assistantLine('m3', usage(3)));
  const spy = spyAgentReads();
  try {
    assert.equal(scanner.scan(dir)![0].outputTokens, 3);
    assert.deepEqual(spy.opened, []);
  } finally {
    spy.restore();
  }
});

test('a new edit detects a repository initialized between scans', () => {
  const dir = makeSessionDir();
  const repo = path.join(makeSessionDir(), 'new-repo');
  const edit = toolUse('Edit', { file_path: path.join(repo, 'a.ts') });
  const id = 'wf_init-1';
  makeRun(dir, id, { journal: [{ type: 'launched' }], agentLogs: { a: assistantLine('m1', usage(1), [edit]) } });
  const scanner = newScanner();
  assert.equal(scanner.scan(dir)![0].targetRepo, undefined);
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.appendFileSync(agentFile(dir, id, 'a'), assistantLine('m2', usage(1), [edit]));
  assert.equal(scanner.scan(dir)![0].targetRepo, repo);
});

test('repeated tool ids count once and become eligible again after a log shrinks', () => {
  const dir = makeSessionDir();
  const repoA = path.join(makeSessionDir(), 'a');
  const repoB = path.join(makeSessionDir(), 'b');
  for (const repo of [repoA, repoB]) fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const edit = (id: string, repo: string) => ({ ...toolUse('Edit', { file_path: path.join(repo, 'a.ts') }), id });
  const a = edit('t1', repoA);
  const id = 'wf_edits-1';
  makeRun(dir, id, { journal: [{ type: 'launched' }], agentLogs: { a: [
    assistantLine('m1', usage(1), [a]),
    assistantLine('m2', usage(1), [a]),
    assistantLine('m3', usage(1), [a, edit('t2', repoB), edit('t3', repoB)]),
  ].join('') } });
  const scanner = newScanner();
  assert.equal(scanner.scan(dir)![0].targetRepo, repoB);
  fs.writeFileSync(agentFile(dir, id, 'a'), assistantLine('m4', usage(1), [a]));
  assert.equal(scanner.scan(dir)![0].targetRepo, repoA);
});

test('an unavailable root listing preserves tokens and the completion transition', () => {
  const dir = makeSessionDir();
  const J = wholeSecond();
  const id = 'wf_retry-1';
  const roots = [path.join(dir, 'subagents', 'workflows'), path.join(dir, 'workflows')];
  const log = agentFile(dir, id, 'a');
  makeRun(dir, id, { journal: [{ type: 'launched' }], journalMtime: J - 1000, agentLogs: { a: assistantLine('m1', usage(7)) } });
  const scanner = newScanner(() => J);
  const book = new WorkflowBook();
  const report = () => {
    const list = scanner.scan(dir);
    return list && book.report('s1', 'app', list, J);
  };
  assert.deepEqual(report(), []);
  assert.equal(book.all(J)[0].outputTokens, 7);
  const readdir = fs.readdirSync;
  for (const root of roots) {
    fs.readdirSync = ((p: string, ...args: []) => {
      if (p === root) throw Object.assign(new Error('denied'), { code: 'EPERM' });
      return readdir(p, ...args);
    }) as typeof fs.readdirSync;
    try {
      assert.equal(report(), undefined);
    } finally {
      fs.readdirSync = readdir;
    }
  }
  makeRun(dir, id, { json: { status: 'completed' }, jsonMtime: J });
  const spy = spyAgentReads();
  try {
    assert.deepEqual(report()?.map((event) => event.kind), ['completed']);
    assert.equal(book.all(J)[0].outputTokens, 7);
    assert.ok(!spy.opened.includes(log));
    assert.deepEqual(report(), []);
  } finally {
    spy.restore();
  }
});

test('an internal scan error leaves prior journal and agent offsets intact', () => {
  const dir = makeSessionDir();
  const id = 'wf_rollback-1';
  makeRun(dir, id, {
    journal: [{ type: 'started', agentId: 'a', label: 'a' }],
    agentLogs: { a: assistantLine('m1', usage(7)) },
  });
  const scanner = newScanner();
  assert.equal(scanner.scan(dir)![0].outputTokens, 7);
  const journal = path.join(dir, 'subagents', 'workflows', id, 'journal.jsonl');
  const result = JSON.stringify({ type: 'result', agentId: 'a' }) + '\n';
  fs.appendFileSync(journal, result);
  const extra = assistantLine('m2', usage(2));
  fs.appendFileSync(agentFile(dir, id, 'a'), extra);

  const internal = scanner as unknown as { addAgentFacts: (...args: unknown[]) => void };
  const addAgentFacts = internal.addAgentFacts;
  internal.addAgentFacts = () => { throw new Error('internal error'); };
  try {
    assert.equal(scanner.scan(dir), undefined);
  } finally {
    internal.addAgentFacts = addAgentFacts;
  }
  const spy = spyAgentReads(/\.jsonl$/);
  try {
    const [w] = scanner.scan(dir)!;
    assert.equal(w.outputTokens, 9);
    assert.equal(w.agentsFinished, 1);
    assert.deepEqual(spy.opened.map((file) => path.basename(file)), ['journal.jsonl', 'agent-a.jsonl']);
    assert.equal(spy.bytes(), Buffer.byteLength(result) + Buffer.byteLength(extra));
  } finally {
    spy.restore();
  }
});

test('a journal shares the read budget, reads only appended bytes and resets on shrink', () => {
  const dir = makeSessionDir();
  const id = 'wf_journal-1';
  const line = (agentId: string) => JSON.stringify({ type: 'started', agentId, label: agentId, phase: 'P1' }) + '\n';
  const initial = line('a') + (JSON.stringify({ type: 'result', agentId: 'a', result: 'x'.repeat(1000) }) + '\n').repeat(160);
  makeRun(dir, id, { journal: initial, agentLogs: { a: assistantLine('m1', usage(7)) } });
  const journal = path.join(dir, 'subagents', 'workflows', id, 'journal.jsonl');
  const budget = 128 * 1024;
  const scanner = scannerWith({ readBudgetBytes: budget });
  const spy = spyAgentReads(/journal\.jsonl$/);
  try {
    const first = scanner.scan(dir)![0];
    assert.equal(spy.bytes(), budget);
    assert.equal(first.agentsStarted, 1);
    assert.equal(first.outputTokens, undefined);
    assert.equal(scanner.scan(dir)![0].outputTokens, 7);
    assert.equal(spy.bytes(), Buffer.byteLength(initial));
    spy.reset();
    const append = line('b').slice(0, -1);
    fs.appendFileSync(journal, append);
    assert.equal(scanner.scan(dir)![0].agentsStarted, 1);
    assert.equal(spy.bytes(), Buffer.byteLength(append));
    spy.reset();
    fs.appendFileSync(journal, '\n');
    const grown = scanner.scan(dir)![0];
    assert.equal(spy.bytes(), 1);
    assert.deepEqual(grown.phases, [{ title: 'P1', started: 2, finished: 1 }]);
    fs.writeFileSync(journal, line('c'));
    const shrunk = scanner.scan(dir)![0];
    assert.deepEqual(shrunk.phases, [{ title: 'P1', started: 1, finished: 0 }]);
    assert.deepEqual(shrunk.runningLabels, ['c']);
  } finally {
    spy.restore();
  }
});

test('target repo groups by git root, case-insensitively on Windows', () => {
  const sessionDir = makeSessionDir();
  const base = makeSessionDir();
  const repoA = path.join(base, 'repoA');
  const repoB = path.join(base, 'repoB');
  const noRepo = path.join(base, 'plain');
  const configDir = path.join(base, 'cfg');
  const tmpDir = path.join(base, 'tmp');
  const repoC = path.join(`${configDir}-alarm`, 'repoC');
  fs.mkdirSync(path.join(repoA, '.git'), { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.writeFileSync(path.join(repoB, '.git'), 'gitdir: elsewhere\n');
  fs.mkdirSync(noRepo, { recursive: true });
  fs.mkdirSync(path.join(configDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoC, '.git'), { recursive: true });
  const otherSpelling = process.platform === 'win32' ? 'c' + repoA.slice(1).replace(/\\/g, '/') : repoA;
  const edits = [
    toolUse('Edit', { file_path: path.join(repoA, 'src', 'a.ts') }),
    toolUse('Write', { file_path: `${otherSpelling}/src/b.ts` }),
    toolUse('NotebookEdit', { notebook_path: path.join(repoB, 'n.ipynb') }),
    toolUse('Edit', { file_path: path.join(repoB, 'm.ts') }),
    toolUse('Edit', { file_path: path.join(configDir, 'x.md') }),
    toolUse('Edit', { file_path: path.join(configDir, 'y.md') }),
    toolUse('Edit', { file_path: path.join(configDir, 'w.md') }),
    toolUse('Edit', { file_path: path.join(tmpDir, 'y.md') }),
    toolUse('Edit', { file_path: path.join(tmpDir, 'v.md') }),
    toolUse('Edit', { file_path: path.join(tmpDir, 'u.md') }),
    toolUse('Edit', { file_path: path.join(noRepo, 'z.ts') }),
    toolUse('Read', { file_path: path.join(repoB, 'r1.ts') }),
    toolUse('Read', { file_path: path.join(repoB, 'r2.ts') }),
    toolUse('Edit', { file_path: 'relative/q.ts' }),
  ];
  makeRun(sessionDir, 'wf_t-1', {
    journal: [{ type: 'launched' }],
    agentLogs: { a1: edits.map((c, i) => assistantLine(`m${i}`, usage(1), [c])).join('') },
  });
  const scanner = scannerWith({ configDir, tmpDir });
  const [w] = scanner.scan(sessionDir);
  assert.equal(w.targetRepo, path.resolve(repoA));
  makeRun(sessionDir, 'wf_c-2', {
    journal: [{ type: 'launched' }],
    agentLogs: { a1: assistantLine('c1', usage(1), [toolUse('Edit', { file_path: path.join(repoC, 'c.ts') })]) },
  });
  assert.equal(scanner.scan(sessionDir).find((x) => x.runId === 'wf_c-2')?.targetRepo, path.resolve(`${configDir}-alarm/repoC`));
});

test('gitRoot walks up to the folder holding .git and caches what it visited', () => {
  const base = makeSessionDir();
  const repo = path.join(base, 'r');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'a', 'b'), { recursive: true });
  const cache = new Map<string, string | null>();
  assert.equal(gitRoot(path.join(repo, 'a', 'b'), cache), repo);
  assert.equal(cache.get(path.join(repo, 'a')), repo);
  assert.equal(gitRoot(path.join(repo, 'a'), cache), repo);
});

test('startedAt is the script file, else the earliest agent meta file, else the first line of the earliest agent log', () => {
  const sessionDir = makeSessionDir();
  makeRun(sessionDir, 'wf_s-0', {
    journal: [{ type: 'launched' }],
    script: SCRIPT,
    metas: { a1: Date.parse('2026-11-25T03:45:45.000Z'), a2: Date.parse('2026-11-25T04:10:52.000Z') },
  });
  setMtime(path.join(sessionDir, 'workflows', 'scripts', 'demo-wf_s-0.js'), Date.parse('2026-11-25T04:10:50.000Z'));
  makeRun(sessionDir, 'wf_m-1', {
    journal: [{ type: 'launched' }],
    metas: { a1: Date.parse('2026-11-25T03:34:33.000Z'), a2: Date.parse('2026-11-25T03:40:00.000Z') },
    agentLogs: { a1: userLine('2026-11-25T03:34:34.500Z'), a2: userLine('2026-11-25T03:40:01.000Z') },
  });
  makeRun(sessionDir, 'wf_n-2', {
    journal: [{ type: 'launched' }],
    agentLogs: {
      a1: userLine('2026-11-25T03:40:00.000Z') + userLine('2026-11-25T03:00:00.000Z'),
      a2: userLine('2026-11-25T03:34:33.774Z'),
    },
  });
  const list = newScanner().scan(sessionDir);
  assert.equal(list.find((w) => w.runId === 'wf_s-0')?.startedAt, Date.parse('2026-11-25T04:10:50.000Z'));
  assert.equal(list.find((w) => w.runId === 'wf_m-1')?.startedAt, Date.parse('2026-11-25T03:34:33.000Z'));
  assert.equal(list.find((w) => w.runId === 'wf_n-2')?.startedAt, Date.parse('2026-11-25T03:34:33.774Z'));
  assert.deepEqual(list.map((w) => w.runId), ['wf_s-0', 'wf_n-2', 'wf_m-1']);
});

test('readWorkflows: no session, no session dir, a throwing scanner', () => {
  const dir = makeSessionDir();
  const scanner = new WorkflowScanner({ configDir: dir, tmpDir: os.tmpdir(), now: Date.now, readBudgetBytes: 16 * 1024 * 1024 });
  assert.equal(readWorkflows(scanner, { CLAUDE_CONFIG_DIR: dir }, 'C:\\w\\app'), undefined);
  assert.deepEqual(readWorkflows(scanner, { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_SESSION_ID: 'sid-none' }, 'C:\\w\\app'), []);
  fs.mkdirSync(path.join(dir, 'projects', 'C--w-app', 'sid-a'), { recursive: true });
  const throwing = { scan: () => { throw new Error('boom'); } } as unknown as WorkflowScanner;
  assert.equal(readWorkflows(throwing, { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_SESSION_ID: 'sid-a' }, 'C:\\w\\app'), undefined);
});

test('readWorkflows scans the session dir with the registry start time', () => {
  const dir = makeSessionDir();
  const sid = path.join(dir, 'projects', 'C--w-app', 'sid-a');
  fs.mkdirSync(sid, { recursive: true });
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sessions', '1.json'), JSON.stringify({ sessionId: 'sid-a', cwd: 'C:\\w\\app', startedAt: 1234 }));
  const calls: unknown[][] = [];
  const fake = { scan: (...args: unknown[]) => { calls.push(args); return []; } } as unknown as WorkflowScanner;
  assert.deepEqual(readWorkflows(fake, { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_SESSION_ID: 'sid-a' }, 'C:\\elsewhere'), []);
  assert.deepEqual(calls, [[sid, 1234]]);
});
