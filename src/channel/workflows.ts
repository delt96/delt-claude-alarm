import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowInfo, WorkflowPhase, WorkflowStatus } from '../shared/workflows.js';

export interface ScanOptions {
  configDir: string;
  tmpDir: string;
  now: () => number;
  readBudgetBytes: number;
}

interface FileStat {
  size: number;
  mtimeMs: number;
}

interface ScriptMeta {
  name?: string;
  phases: string[];
}

interface ParsedJournal {
  phaseOrder: string[];
  phaseAgents: Map<string, Set<string>>;
  startOrder: string[];
  labels: Map<string, string>;
  results: Set<string>;
  currentPhase?: string;
}

interface ParsedJson {
  status?: unknown;
  error?: unknown;
  durationMs?: unknown;
  startTime?: unknown;
  workflowName?: unknown;
  phases?: unknown;
}

interface Cached<T> {
  size: number;
  mtimeMs: number;
  value: T;
}

interface RunState {
  journal?: Cached<ParsedJournal>;
  json?: Cached<ParsedJson | null>;
  script?: Cached<ScriptMeta> & { file: string };
}

interface Classified {
  runId: string;
  runDir: string;
  jsonFile: string;
  journalFile: string;
  journalStat?: FileStat;
  jsonStat?: FileStat;
  lastWrite: number;
  status: 'finished' | 'stopped' | 'running';
  finishedAt?: number;
  startedAt?: number;
}

const RUN_ID = /^wf_[A-Za-z0-9-]+$/;
const FINISHED_KEEP_MS = 12 * 60 * 60 * 1000;
const FINISHED_MAX = 5;
const RUNNING_LABELS_MAX = 5;
const LABEL_MAX = 80;
const NAME_MAX = 120;
const ERROR_MAX = 300;
const SCRIPT_READ_BYTES = 8 * 1024;
// Claude Code writes the journal's last line just before the status json; a resume appends far later.
const FINISHED_SLACK_MS = 2000;
const TERMINAL: ReadonlySet<string> = new Set(['completed', 'failed', 'killed']);

function statFile(file: string): FileStat | undefined {
  try {
    const s = fs.statSync(file);
    if (!s.isFile()) return undefined;
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return undefined;
  }
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function isFiniteNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

function stringLiteral(block: string, key: string, global: boolean): string[] {
  const re = new RegExp(`\\b${key}\\s*:\\s*(['"\`])((?:\\\\.|(?!\\1)[^\\\\])*?)\\1`, global ? 'g' : '');
  const out: string[] = [];
  let m: RegExpExecArray | null;
  if (!global) {
    m = re.exec(block);
    if (m) out.push(m[2]);
    return out;
  }
  while ((m = re.exec(block)) !== null) out.push(m[2]);
  return out;
}

export function parseScriptMeta(text: string): ScriptMeta {
  const start = text.indexOf('export const meta');
  if (start < 0) return { phases: [] };
  const lines = text.slice(start).split('\n');
  const kept: string[] = [lines[0]];
  for (let i = 1; i < lines.length; i++) {
    kept.push(lines[i]);
    if (/^\};?\s*$/.test(lines[i])) break;
  }
  const block = kept.join('\n');
  const meta: ScriptMeta = { phases: stringLiteral(block, 'title', true) };
  const [name] = stringLiteral(block, 'name', false);
  if (name !== undefined) meta.name = name;
  return meta;
}

function parseJournal(text: string): ParsedJournal {
  const j: ParsedJournal = {
    phaseOrder: [],
    phaseAgents: new Map(),
    startOrder: [],
    labels: new Map(),
    results: new Set(),
  };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e || typeof e !== 'object' || typeof e.agentId !== 'string') continue;
    if (e.type === 'started') {
      if (!j.labels.has(e.agentId)) {
        j.startOrder.push(e.agentId);
        j.labels.set(e.agentId, typeof e.label === 'string' ? e.label : '');
      }
      if (typeof e.phase === 'string') {
        const title = e.phase.slice(0, LABEL_MAX);
        let set = j.phaseAgents.get(title);
        if (!set) {
          set = new Set();
          j.phaseAgents.set(title, set);
          j.phaseOrder.push(title);
        }
        set.add(e.agentId);
        j.currentPhase = title;
      } else {
        j.currentPhase = undefined;
      }
    } else if (e.type === 'result') {
      j.results.add(e.agentId);
    }
  }
  return j;
}

function readText(file: string, maxBytes?: number): string | undefined {
  try {
    if (maxBytes === undefined) return fs.readFileSync(file, 'utf8');
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const n = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function sameStat<T>(c: Cached<T> | undefined, s: FileStat): c is Cached<T> {
  return !!c && c.size === s.size && c.mtimeMs === s.mtimeMs;
}

function compareReturned(a: Classified, b: Classified): number {
  const ar = a.status === 'running';
  const br = b.status === 'running';
  if (ar !== br) return ar ? -1 : 1;
  if (ar) {
    const d = (b.startedAt ?? 0) - (a.startedAt ?? 0);
    if (d !== 0) return d;
  } else {
    const d = (b.finishedAt ?? 0) - (a.finishedAt ?? 0);
    if (d !== 0) return d;
  }
  return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
}

export class WorkflowScanner {
  private readonly options: ScanOptions;
  private sessionDir?: string;
  private runs = new Map<string, RunState>();

  constructor(options: ScanOptions) {
    this.options = options;
  }

  scan(sessionDir: string, sessionStartedAt?: number): WorkflowInfo[] {
    try {
      return this.scanUnsafe(sessionDir, sessionStartedAt);
    } catch {
      return [];
    }
  }

  private scanUnsafe(sessionDir: string, sessionStartedAt?: number): WorkflowInfo[] {
    if (this.sessionDir !== sessionDir) {
      this.sessionDir = sessionDir;
      this.runs = new Map();
    }
    const runsRoot = path.join(sessionDir, 'subagents', 'workflows');
    const jsonRoot = path.join(sessionDir, 'workflows');
    const ids = new Set<string>();
    for (const name of listDir(runsRoot)) if (RUN_ID.test(name)) ids.add(name);
    for (const name of listDir(jsonRoot)) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (RUN_ID.test(id)) ids.add(id);
    }

    const classified: Classified[] = [];
    for (const runId of ids) {
      const c = this.classify(runId, runsRoot, jsonRoot, sessionStartedAt, true);
      if (c) classified.push(c);
    }

    const now = this.options.now();
    const running = classified.filter((c) => c.status === 'running');
    const ended = classified
      .filter((c) => c.status !== 'running' && (c.finishedAt ?? 0) >= now - FINISHED_KEEP_MS)
      .sort(compareReturned)
      .slice(0, FINISHED_MAX);
    const returned = [...running, ...ended];
    const keep = new Set(returned.map((c) => c.runId));
    for (const id of [...this.runs.keys()]) if (!keep.has(id)) this.runs.delete(id);

    const scripts = listDir(path.join(jsonRoot, 'scripts'));
    const infos = new Map<string, WorkflowInfo>();
    for (let c of returned) {
      const state = this.runs.get(c.runId) ?? {};
      this.runs.set(c.runId, state);
      const json = c.jsonStat ? this.loadJson(state, c.jsonFile, c.jsonStat) : undefined;
      if (c.status === 'finished' && !json) {
        const again = this.classify(c.runId, runsRoot, jsonRoot, sessionStartedAt, false);
        if (again) Object.assign(c, again);
      }
      const journal = c.journalStat ? this.loadJournal(state, c.journalFile, c.journalStat) : undefined;
      const meta = this.loadScript(state, jsonRoot, scripts, c.runId);
      infos.set(c.runId, this.build(c, json ?? undefined, journal, meta));
    }
    returned.sort(compareReturned);
    return returned.map((c) => infos.get(c.runId)!);
  }

  private classify(
    runId: string,
    runsRoot: string,
    jsonRoot: string,
    sessionStartedAt: number | undefined,
    useJson: boolean,
  ): Classified | undefined {
    const runDir = path.join(runsRoot, runId);
    const journalFile = path.join(runDir, 'journal.jsonl');
    const jsonFile = path.join(jsonRoot, `${runId}.json`);
    const journalStat = statFile(journalFile);
    const jsonStat = statFile(jsonFile);
    if (!journalStat && !jsonStat) return undefined;
    let lastWrite = journalStat?.mtimeMs ?? 0;
    for (const name of listDir(runDir)) {
      if (!name.startsWith('agent-') || !name.endsWith('.jsonl')) continue;
      const s = statFile(path.join(runDir, name));
      if (s && s.mtimeMs > lastWrite) lastWrite = s.mtimeMs;
    }
    const base = { runId, runDir, jsonFile, journalFile, journalStat, jsonStat, lastWrite };
    const journalMtime = journalStat?.mtimeMs ?? 0;
    if (useJson && jsonStat && journalMtime <= jsonStat.mtimeMs + FINISHED_SLACK_MS) {
      return { ...base, status: 'finished', finishedAt: jsonStat.mtimeMs };
    }
    if (isFiniteNumber(sessionStartedAt) && lastWrite < sessionStartedAt) {
      return { ...base, status: 'stopped', finishedAt: lastWrite };
    }
    return { ...base, status: 'running', finishedAt: undefined };
  }

  private loadJson(state: RunState, file: string, s: FileStat): ParsedJson | null {
    if (sameStat(state.json, s)) return state.json.value;
    const text = readText(file);
    if (text === undefined) return null;
    let value: ParsedJson | null = null;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed;
    } catch {
      value = null;
    }
    state.json = { size: s.size, mtimeMs: s.mtimeMs, value };
    return value;
  }

  private loadJournal(state: RunState, file: string, s: FileStat): ParsedJournal | undefined {
    if (sameStat(state.journal, s)) return state.journal.value;
    const text = readText(file);
    if (text === undefined) return undefined;
    const value = parseJournal(text);
    state.journal = { size: s.size, mtimeMs: s.mtimeMs, value };
    return value;
  }

  private loadScript(state: RunState, jsonRoot: string, entries: string[], runId: string): ScriptMeta | undefined {
    const suffix = `-${runId}.js`;
    let best: { file: string; stat: FileStat } | undefined;
    for (const name of entries) {
      if (!name.endsWith(suffix)) continue;
      const file = path.join(jsonRoot, 'scripts', name);
      const stat = statFile(file);
      if (stat && (!best || stat.mtimeMs > best.stat.mtimeMs)) best = { file, stat };
    }
    if (!best) {
      state.script = undefined;
      return undefined;
    }
    if (state.script && state.script.file === best.file && sameStat(state.script, best.stat)) return state.script.value;
    const text = readText(best.file, SCRIPT_READ_BYTES);
    if (text === undefined) return undefined;
    const value = parseScriptMeta(text);
    state.script = { file: best.file, size: best.stat.size, mtimeMs: best.stat.mtimeMs, value };
    return value;
  }

  private build(c: Classified, json: ParsedJson | undefined, journal: ParsedJournal | undefined, meta: ScriptMeta | undefined): WorkflowInfo {
    let status: WorkflowStatus;
    if (c.status === 'finished') {
      status = typeof json?.status === 'string' && TERMINAL.has(json.status) ? (json.status as WorkflowStatus) : 'stopped';
    } else {
      status = c.status;
    }

    const jsonName = typeof json?.workflowName === 'string' && json.workflowName ? json.workflowName : undefined;
    const name = (meta?.name || jsonName || c.runId).slice(0, NAME_MAX);

    let titles = meta && meta.phases.length > 0 ? meta.phases : [];
    if (titles.length === 0 && Array.isArray(json?.phases)) {
      titles = json.phases.flatMap((p: any) => (p && typeof p.title === 'string' ? [p.title] : []));
    }
    const order: string[] = [];
    for (const t of titles) {
      const title = t.slice(0, LABEL_MAX);
      if (!order.includes(title)) order.push(title);
    }
    for (const t of journal?.phaseOrder ?? []) if (!order.includes(t)) order.push(t);

    const results = journal?.results ?? new Set<string>();
    const phases: WorkflowPhase[] = order.map((title) => {
      const agents = journal?.phaseAgents.get(title);
      let finished = 0;
      for (const a of agents ?? []) if (results.has(a)) finished++;
      return { title, started: agents?.size ?? 0, finished };
    });

    const startOrder = journal?.startOrder ?? [];
    const runningLabels = startOrder
      .filter((a) => !results.has(a))
      .map((a) => (journal?.labels.get(a) ?? '').slice(0, LABEL_MAX))
      .slice(-RUNNING_LABELS_MAX);

    const info: WorkflowInfo = {
      runId: c.runId,
      name,
      status,
      phases,
      agentsStarted: startOrder.length,
      agentsFinished: startOrder.filter((a) => results.has(a)).length,
      runningLabels,
    };
    if (journal?.currentPhase !== undefined) info.currentPhase = journal.currentPhase;

    if (c.status === 'finished') {
      info.finishedAt = c.finishedAt;
      if (isFiniteNumber(json?.durationMs)) info.durationMs = json.durationMs;
      if (isFiniteNumber(json?.startTime)) info.startedAt = json.startTime;
      if ((status === 'failed' || status === 'killed') && typeof json?.error === 'string') {
        info.error = json.error.split('\n')[0].replace(/\r$/, '').slice(0, ERROR_MAX);
      }
    } else if (c.status === 'stopped') {
      info.finishedAt = c.finishedAt;
    }
    if (c.startedAt !== undefined && info.startedAt === undefined) info.startedAt = c.startedAt;
    return info;
  }
}
