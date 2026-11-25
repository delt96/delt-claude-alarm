import './isolate-home.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowScanner, parseScriptMeta } from '../src/channel/workflows.js';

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
  const scanner = newScanner(() => T);
  const spy = spyOpens();
  try {
    scanner.scan(sessionDir);
    const hidden = spy.paths.filter((p) => /wf_f-(6|7|13)/.test(p));
    assert.deepEqual(hidden, []);
    assert.ok(spy.paths.length > 0);
    spy.paths.length = 0;
    scanner.scan(sessionDir);
    assert.deepEqual(spy.paths, []);
  } finally {
    spy.restore();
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
    journal: 'not json\n' + JSON.stringify({ type: 'started', agentId: 'a1', label: 'x', phase: 'P1' }) + '\n' + JSON.stringify({ type: 'result', agentId: 'a1' }),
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
