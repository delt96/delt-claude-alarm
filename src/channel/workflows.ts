import fs from 'node:fs';
import path from 'node:path';
import type { WorkflowInfo, WorkflowPhase, WorkflowStatus } from '../shared/workflows.js';
import { resolveClaudeSession, sessionDir } from './context-tokens.js';
import { claudeConfigDir } from './peer-name.js';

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

interface Usage {
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

interface AgentLog {
  offset: number;
  leftover?: Buffer;
  skipping: boolean;
  firstLineSeen: boolean;
  firstTs?: number;
  usage: Map<string, Usage>;
  repos: Map<string, number>;
}

interface RepoCount {
  spelling: string;
  count: number;
}

interface RunState {
  journal?: Cached<ParsedJournal>;
  json?: Cached<ParsedJson | null>;
  script?: Cached<ScriptMeta> & { file: string };
  scriptMtimeMs?: number;
  seenRunning?: boolean;
  frozen?: boolean;
  agents?: Map<string, AgentLog>;
  repos?: Map<string, RepoCount>;
  bestRepo?: string;
}

interface Classified {
  runId: string;
  runDir: string;
  jsonFile: string;
  journalFile: string;
  journalStat?: FileStat;
  jsonStat?: FileStat;
  entries: string[];
  agentStats: Map<string, FileStat>;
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
const READ_CHUNK_BYTES = 1024 * 1024;
const LEFTOVER_MAX_BYTES = 4 * 1024 * 1024;
const NEWLINE = 0x0a;
// Most bytes of an agent log are request blobs; only assistant lines carry usage and tool calls.
const ASSISTANT_MARK = Buffer.from('"type":"assistant"');
const EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'NotebookEdit']);

function caseKey(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

// A plain prefix test would also treat ~/.claude-alarm/... as inside ~/.claude.
function isUnder(baseKey: string, pKey: string): boolean {
  const r = path.relative(baseKey, pKey);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

export function gitRoot(dir: string, cache: Map<string, string | null>): string | undefined {
  const visited: string[] = [];
  let found: string | null = null;
  let d = dir;
  for (;;) {
    const hit = cache.get(d);
    if (hit !== undefined) {
      found = hit;
      break;
    }
    visited.push(d);
    let exists = false;
    try {
      fs.statSync(path.join(d, '.git'));
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      found = d;
      break;
    }
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  for (const v of visited) cache.set(v, found);
  return found ?? undefined;
}

function finiteOrZero(n: unknown): number {
  return isFiniteNumber(n) ? n : 0;
}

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
  private readonly skipKeys: string[];
  private sessionDir?: string;
  private runs = new Map<string, RunState>();
  private gitCache = new Map<string, string | null>();
  private budgetLeft = 0;

  constructor(options: ScanOptions) {
    this.options = options;
    this.skipKeys = [options.configDir, options.tmpDir].map((d) => caseKey(path.resolve(d)));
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
      this.gitCache = new Map();
    }
    this.budgetLeft = Math.max(0, this.options.readBudgetBytes);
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
      this.readAgentLogs(state, c);
      if (c.status === 'running') c.startedAt = this.runningStartedAt(state, c);
      const info = this.build(c, json ?? undefined, journal, meta);
      this.addAgentFacts(info, state);
      infos.set(c.runId, info);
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
    const entries = listDir(runDir);
    const agentStats = new Map<string, FileStat>();
    for (const name of entries) {
      if (!name.startsWith('agent-') || !name.endsWith('.jsonl')) continue;
      const s = statFile(path.join(runDir, name));
      if (!s) continue;
      agentStats.set(name, s);
      if (s.mtimeMs > lastWrite) lastWrite = s.mtimeMs;
    }
    const base = { runId, runDir, jsonFile, journalFile, journalStat, jsonStat, entries, agentStats, lastWrite };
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
    state.scriptMtimeMs = best?.stat.mtimeMs;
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

  private readAgentLogs(state: RunState, c: Classified): void {
    if (c.status === 'running') {
      state.seenRunning = true;
      state.frozen = false;
    }
    if (!state.seenRunning || state.frozen) return;
    const agents = (state.agents ??= new Map());
    let allAtEnd = true;
    for (const [name, stat] of c.agentStats) {
      let a = agents.get(name);
      if (!a) {
        a = { offset: 0, skipping: false, firstLineSeen: false, usage: new Map(), repos: new Map() };
        agents.set(name, a);
      }
      if (stat.size < a.offset) this.resetAgent(state, a);
      if (stat.size > a.offset) this.readAgent(state, a, path.join(c.runDir, name), stat.size);
      if (a.offset < stat.size) allAtEnd = false;
    }
    if (c.status !== 'running' && allAtEnd) state.frozen = true;
  }

  private resetAgent(state: RunState, a: AgentLog): void {
    const repos = state.repos;
    if (repos && a.repos.size > 0) {
      for (const [key, n] of a.repos) {
        const t = repos.get(key);
        if (!t) continue;
        t.count -= n;
        if (t.count <= 0) repos.delete(key);
      }
      let best: string | undefined;
      let bestCount = 0;
      for (const [key, t] of repos) {
        if (t.count > bestCount) {
          best = key;
          bestCount = t.count;
        }
      }
      state.bestRepo = best;
    }
    a.offset = 0;
    a.leftover = undefined;
    a.skipping = false;
    a.firstLineSeen = false;
    a.firstTs = undefined;
    a.usage.clear();
    a.repos.clear();
  }

  private readAgent(state: RunState, a: AgentLog, file: string, size: number): void {
    if (this.budgetLeft <= 0) return;
    let fd: number;
    try {
      fd = fs.openSync(file, 'r');
    } catch {
      return;
    }
    try {
      while (a.offset < size && this.budgetLeft > 0) {
        const len = Math.min(READ_CHUNK_BYTES, this.budgetLeft, size - a.offset);
        const buf = Buffer.allocUnsafe(len);
        const n = fs.readSync(fd, buf, 0, len, a.offset);
        if (n <= 0) break;
        a.offset += n;
        this.budgetLeft -= n;
        this.consume(state, a, buf.subarray(0, n));
      }
    } catch {
      return;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }

  private consume(state: RunState, a: AgentLog, chunk: Buffer): void {
    let data = chunk;
    if (a.skipping) {
      const nl = data.indexOf(NEWLINE);
      if (nl < 0) return;
      data = data.subarray(nl + 1);
      a.skipping = false;
    } else if (a.leftover) {
      data = Buffer.concat([a.leftover, data]);
      a.leftover = undefined;
    }
    let start = 0;
    for (;;) {
      const nl = data.indexOf(NEWLINE, start);
      if (nl < 0) break;
      this.line(state, a, data.subarray(start, nl));
      start = nl + 1;
    }
    if (start >= data.length) return;
    if (data.length - start > LEFTOVER_MAX_BYTES) {
      a.skipping = true;
      a.firstLineSeen = true;
      return;
    }
    a.leftover = Buffer.from(data.subarray(start));
  }

  private line(state: RunState, a: AgentLog, buf: Buffer): void {
    const first = !a.firstLineSeen;
    a.firstLineSeen = true;
    const assistant = buf.includes(ASSISTANT_MARK);
    if (!first && !assistant) return;
    let e: any;
    try {
      e = JSON.parse(buf.toString('utf8'));
    } catch {
      return;
    }
    if (!e || typeof e !== 'object') return;
    if (first && typeof e.timestamp === 'string') {
      const t = Date.parse(e.timestamp);
      if (Number.isFinite(t)) a.firstTs = t;
    }
    if (!assistant || e.type !== 'assistant') return;
    const m = e.message;
    if (!m || typeof m !== 'object') return;
    if (typeof m.id === 'string' && m.usage && typeof m.usage === 'object') {
      a.usage.set(m.id, {
        output: finiteOrZero(m.usage.output_tokens),
        cacheRead: finiteOrZero(m.usage.cache_read_input_tokens),
        cacheCreation: finiteOrZero(m.usage.cache_creation_input_tokens),
      });
    }
    if (!Array.isArray(m.content)) return;
    for (const item of m.content) {
      if (!item || item.type !== 'tool_use' || !EDIT_TOOLS.has(item.name) || !item.input || typeof item.input !== 'object') continue;
      this.countEdit(state, a, item.input.file_path ?? item.input.notebook_path);
    }
  }

  private countEdit(state: RunState, a: AgentLog, p: unknown): void {
    if (typeof p !== 'string' || !path.isAbsolute(p)) return;
    const resolved = path.resolve(p);
    const fileKey = caseKey(resolved);
    if (this.skipKeys.some((base) => isUnder(base, fileKey))) return;
    const root = gitRoot(path.dirname(resolved), this.gitCache);
    if (!root) return;
    const key = caseKey(root);
    a.repos.set(key, (a.repos.get(key) ?? 0) + 1);
    const repos = (state.repos ??= new Map());
    let t = repos.get(key);
    if (!t) {
      t = { spelling: root, count: 0 };
      repos.set(key, t);
    }
    t.count++;
    const best = state.bestRepo !== undefined ? repos.get(state.bestRepo) : undefined;
    if (!best || t.count > best.count) state.bestRepo = key;
  }

  private runningStartedAt(state: RunState, c: Classified): number | undefined {
    if (state.scriptMtimeMs !== undefined) return state.scriptMtimeMs;
    let meta: number | undefined;
    for (const name of c.entries) {
      if (!name.startsWith('agent-') || !name.endsWith('.meta.json')) continue;
      const s = statFile(path.join(c.runDir, name));
      if (s && (meta === undefined || s.mtimeMs < meta)) meta = s.mtimeMs;
    }
    if (meta !== undefined) return meta;
    let first: number | undefined;
    for (const a of state.agents?.values() ?? []) {
      if (a.firstTs !== undefined && (first === undefined || a.firstTs < first)) first = a.firstTs;
    }
    return first;
  }

  private addAgentFacts(info: WorkflowInfo, state: RunState): void {
    let any = false;
    let output = 0;
    let cacheRead = 0;
    let cacheCreation = 0;
    for (const a of state.agents?.values() ?? []) {
      for (const u of a.usage.values()) {
        any = true;
        output += u.output;
        cacheRead += u.cacheRead;
        cacheCreation += u.cacheCreation;
      }
    }
    if (any) {
      info.outputTokens = output;
      info.cacheReadTokens = cacheRead;
      info.cacheCreationTokens = cacheCreation;
    }
    const repo = state.bestRepo !== undefined ? state.repos?.get(state.bestRepo) : undefined;
    if (repo) info.targetRepo = repo.spelling;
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

export function readWorkflows(
  scanner: Pick<WorkflowScanner, 'scan'>,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): WorkflowInfo[] | undefined {
  try {
    const session = resolveClaudeSession(env);
    if (!session) return undefined;
    const dir = sessionDir(claudeConfigDir(env), session.cwd ?? cwd, session.sessionId);
    if (!dir) return [];
    return scanner.scan(dir, session.startedAt);
  } catch {
    return undefined;
  }
}
