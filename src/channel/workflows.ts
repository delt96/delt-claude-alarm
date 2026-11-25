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

interface JournalLog extends ParsedJournal {
  offset: number;
  leftover?: Buffer;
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
  editIds: Set<string>;
  repos: Map<string, number>;
}

interface RepoCount {
  spelling: string;
  count: number;
}

interface RunState {
  journal?: JournalLog;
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
  agentFiles?: { entries: string[]; stats: Map<string, FileStat>; lastWrite: number };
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

function listDir(dir: string, required = false): string[] {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (required && code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
    return [];
  }
}

function isFiniteNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

function literalValue(token: string | undefined): string | undefined {
  return token && token.length > 1 && ['"', "'", '`'].includes(token[0]) && token.endsWith(token[0])
    ? token.slice(1, -1) : undefined;
}

export function parseScriptMeta(text: string): ScriptMeta {
  const meta: ScriptMeta = { phases: [] };
  const tokens: string[] = [];
  for (const match of text.matchAll(/\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1|(?<unterminated>["'`][\s\S]*$)|[\w$]+|\S/g)) {
    if (match.groups?.unterminated) break;
    const [token] = match;
    if (!token.startsWith('//') && !token.startsWith('/*')) tokens.push(token);
  }
  const declaration = tokens.findIndex((token, i) => token === 'export' && tokens[i + 1] === 'const' && tokens[i + 2] === 'meta');
  if (declaration < 0) return meta;
  const start = tokens.indexOf('{', declaration + 3);
  if (start < 0) return meta;
  const stack = ['{'];
  let phasesAt = -1;
  let hasName = false;
  for (let i = start + 1; i < tokens.length && stack.length; i++) {
    const token = tokens[i];
    if ((tokens[i - 1] === '{' || tokens[i - 1] === ',') && stack.at(-1) === '{' && tokens[i + 1] === ':') {
      const key = token.startsWith('`') ? token : literalValue(token) ?? token;
      const value = literalValue(tokens[i + 2]);
      if (stack.length === 1 && key === 'name' && !hasName) {
        hasName = true;
        if (value !== undefined) meta.name = value;
      }
      if (stack.length === 1 && key === 'phases' && tokens[i + 2] === '[') phasesAt = i + 2;
      if (phasesAt >= 0 && i > phasesAt && key === 'title' && value !== undefined) meta.phases.push(value);
    }
    if (token === '{' || token === '[' || token === '(') stack.push(token);
    if ((token === '}' && stack.at(-1) === '{') || (token === ']' && stack.at(-1) === '[') || (token === ')' && stack.at(-1) === '(')) {
      stack.pop();
      if (stack.length === 1 && token === ']') phasesAt = -1;
    }
  }
  return meta;
}

function parseJournalLine(j: ParsedJournal, line: Buffer): void {
  let e: any;
  try {
    e = JSON.parse(line.toString('utf8'));
  } catch {
    return;
  }
  if (!e || typeof e !== 'object' || typeof e.agentId !== 'string') return;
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

  scan(sessionDir: string, sessionStartedAt?: number): WorkflowInfo[] | undefined {
    try {
      return this.scanUnsafe(sessionDir, sessionStartedAt);
    } catch {
      return undefined;
    }
  }

  private scanUnsafe(sessionDir: string, sessionStartedAt?: number): WorkflowInfo[] {
    const runsRoot = path.join(sessionDir, 'subagents', 'workflows');
    const jsonRoot = path.join(sessionDir, 'workflows');
    const ids = new Set<string>();
    for (const name of listDir(runsRoot, true)) if (RUN_ID.test(name)) ids.add(name);
    for (const name of listDir(jsonRoot, true)) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (RUN_ID.test(id)) ids.add(id);
    }

    const classified: Classified[] = [];
    for (const runId of ids) {
      const c = this.classify(runId, runsRoot, jsonRoot, sessionStartedAt);
      if (c) classified.push(c);
    }

    const now = this.options.now();
    const running = classified.filter((c) => c.status === 'running');
    const ended = classified
      .filter((c) => c.status !== 'running' && (c.finishedAt ?? 0) >= now - FINISHED_KEEP_MS)
      .sort(compareReturned)
      .slice(0, FINISHED_MAX);
    const returned = [...running, ...ended];
    const sameSession = this.sessionDir === sessionDir;
    const nextRuns = new Map<string, RunState>();
    if (!sameSession) this.gitCache = new Map();
    for (const [dir, root] of this.gitCache) if (root === null) this.gitCache.delete(dir);
    this.budgetLeft = Math.max(0, this.options.readBudgetBytes);
    const scripts = listDir(path.join(jsonRoot, 'scripts'));
    for (const c of returned) {
      const state = { ...(sameSession ? this.runs.get(c.runId) : undefined) };
      nextRuns.set(c.runId, state);
      const json = c.jsonStat ? this.loadJson(state, c.jsonFile, c.jsonStat) : undefined;
      if (c.status === 'finished' && !json) this.classifyWithoutJson(c, sessionStartedAt);
      if (c.journalStat) this.loadJournal(state, c.journalFile, c.journalStat.size);
    }
    const infos = new Map<string, WorkflowInfo>();
    for (const c of returned) {
      const state = nextRuns.get(c.runId)!;
      const meta = this.loadScript(state, jsonRoot, scripts, c.runId);
      this.readAgentLogs(state, c, now);
      if (c.status === 'running') c.startedAt = this.runningStartedAt(state, c);
      const info = this.build(c, c.jsonStat ? state.json?.value ?? undefined : undefined, c.journalStat ? state.journal : undefined, meta);
      this.addAgentFacts(info, state);
      infos.set(c.runId, info);
    }
    returned.sort(compareReturned);
    const list = returned.map((c) => infos.get(c.runId)!);
    this.runs = nextRuns;
    this.sessionDir = sessionDir;
    return list;
  }

  private classify(
    runId: string,
    runsRoot: string,
    jsonRoot: string,
    sessionStartedAt: number | undefined,
  ): Classified | undefined {
    const runDir = path.join(runsRoot, runId);
    const journalFile = path.join(runDir, 'journal.jsonl');
    const jsonFile = path.join(jsonRoot, `${runId}.json`);
    const journalStat = statFile(journalFile);
    const jsonStat = statFile(jsonFile);
    if (!journalStat && !jsonStat) return undefined;
    const c: Classified = { runId, runDir, jsonFile, journalFile, journalStat, jsonStat, status: 'running' };
    if (jsonStat && (journalStat?.mtimeMs ?? 0) <= jsonStat.mtimeMs + FINISHED_SLACK_MS) {
      c.status = 'finished';
      c.finishedAt = jsonStat.mtimeMs;
    } else {
      this.classifyWithoutJson(c, sessionStartedAt);
    }
    return c;
  }

  private classifyWithoutJson(c: Classified, sessionStartedAt: number | undefined): void {
    const { lastWrite } = this.agentFiles(c);
    const stopped = isFiniteNumber(sessionStartedAt) && lastWrite < sessionStartedAt;
    c.status = stopped ? 'stopped' : 'running';
    c.finishedAt = stopped ? lastWrite : undefined;
  }

  private agentFiles(c: Classified): NonNullable<Classified['agentFiles']> {
    if (c.agentFiles) return c.agentFiles;
    let lastWrite = c.journalStat?.mtimeMs ?? 0;
    const entries = listDir(c.runDir);
    const stats = new Map<string, FileStat>();
    for (const name of entries) {
      if (!name.startsWith('agent-') || !name.endsWith('.jsonl')) continue;
      const s = statFile(path.join(c.runDir, name));
      if (!s) continue;
      stats.set(name, s);
      if (s.mtimeMs > lastWrite) lastWrite = s.mtimeMs;
    }
    return c.agentFiles = { entries, stats, lastWrite };
  }

  private loadJson(state: RunState, file: string, s: FileStat): ParsedJson | null {
    if (sameStat(state.json, s)) return state.json.value;
    const text = readText(file);
    if (text === undefined) {
      state.json = undefined;
      return null;
    }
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

  private loadJournal(state: RunState, file: string, size: number): void {
    const prev = state.journal && size >= state.journal.offset ? state.journal : undefined;
    if (prev && (prev.offset === size || this.budgetLeft <= 0)) return;
    const j: JournalLog = {
      offset: prev?.offset ?? 0,
      leftover: prev?.leftover,
      phaseOrder: [...(prev?.phaseOrder ?? [])],
      phaseAgents: new Map(Array.from(prev?.phaseAgents ?? [], ([phase, agents]) => [phase, new Set(agents)])),
      startOrder: [...(prev?.startOrder ?? [])],
      labels: new Map(prev?.labels),
      results: new Set(prev?.results),
      currentPhase: prev?.currentPhase,
    };
    this.readChunks(j, file, size, (chunk) => {
      const data = j.leftover ? Buffer.concat([j.leftover, chunk]) : chunk;
      let start = 0;
      for (let nl = data.indexOf(NEWLINE); nl >= 0; nl = data.indexOf(NEWLINE, start)) {
        parseJournalLine(j, data.subarray(start, nl));
        start = nl + 1;
      }
      j.leftover = start < data.length ? Buffer.from(data.subarray(start)) : undefined;
    });
    state.journal = j;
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

  private readAgentLogs(state: RunState, c: Classified, now: number): void {
    if (c.status === 'running') {
      state.seenRunning = true;
      state.frozen = false;
    }
    if (!state.seenRunning || state.frozen) return;
    const previousAgents = state.agents;
    const { stats } = this.agentFiles(c);
    let allAtEnd = true;
    for (const [name, stat] of stats) {
      const prev = previousAgents?.get(name);
      const offset = prev?.offset ?? 0;
      if (stat.size === offset) continue;
      if (stat.size > offset && this.budgetLeft <= 0) {
        allAtEnd = false;
        continue;
      }
      if (state.agents === previousAgents) {
        state.agents = new Map(previousAgents);
        if (state.repos) state.repos = new Map(Array.from(state.repos, ([key, repo]) => [key, { ...repo }]));
      }
      const a: AgentLog = {
        offset, skipping: false, firstLineSeen: false, ...prev,
        usage: new Map(prev?.usage), repos: new Map(prev?.repos), editIds: new Set(prev?.editIds),
      };
      state.agents!.set(name, a);
      if (stat.size < a.offset) this.resetAgent(state, a);
      this.readChunks(a, path.join(c.runDir, name), stat.size, (chunk) => this.consume(state, a, chunk));
      if (a.offset < stat.size) allAtEnd = false;
    }
    if (allAtEnd && (c.status === 'stopped' || (c.status === 'finished' && now >= c.jsonStat!.mtimeMs + FINISHED_SLACK_MS))) {
      state.frozen = true;
    }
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
    a.editIds.clear();
  }

  private readChunks(log: { offset: number }, file: string, size: number, consume: (chunk: Buffer) => void): void {
    if (log.offset >= size || this.budgetLeft <= 0) return;
    let fd: number;
    try {
      fd = fs.openSync(file, 'r');
    } catch {
      return;
    }
    try {
      while (log.offset < size && this.budgetLeft > 0) {
        const len = Math.min(READ_CHUNK_BYTES, this.budgetLeft, size - log.offset);
        const buf = Buffer.allocUnsafe(len);
        let n: number;
        try {
          n = fs.readSync(fd, buf, 0, len, log.offset);
        } catch {
          break;
        }
        if (n <= 0) break;
        log.offset += n;
        this.budgetLeft -= n;
        consume(buf.subarray(0, n));
      }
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
      const id = typeof item.id === 'string' ? item.id : undefined;
      if (id !== undefined && a.editIds.has(id)) continue;
      const counted = this.countEdit(state, a, item.input.file_path ?? item.input.notebook_path);
      if (counted && id !== undefined) a.editIds.add(id);
    }
  }

  private countEdit(state: RunState, a: AgentLog, p: unknown): boolean {
    if (typeof p !== 'string' || !path.isAbsolute(p)) return false;
    const resolved = path.resolve(p);
    const fileKey = caseKey(resolved);
    if (this.skipKeys.some((base) => isUnder(base, fileKey))) return false;
    const root = gitRoot(path.dirname(resolved), this.gitCache);
    if (!root) return false;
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
    return true;
  }

  private runningStartedAt(state: RunState, c: Classified): number | undefined {
    if (state.scriptMtimeMs !== undefined) return state.scriptMtimeMs;
    let meta: number | undefined;
    for (const name of this.agentFiles(c).entries) {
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
      .filter(Boolean)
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
