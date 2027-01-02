import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { findAgy } from '../agy/command.js';
import { agyRunArgs, runGeminiTask } from '../agy/run.js';
import { FLOW_THREAD_SOURCE } from '../codex/mapping.js';
import { RpcClient } from '../codex/rpc.js';
import { runCodexTask, TurnStartUnconfirmed } from '../codex/run.js';
import { closeWithinLimit } from '../codex/shutdown.js';
import {
  codexInstalled,
  connectProxy,
  descendantsOf,
  endProcesses as defaultEndProcesses,
  queryProcesses as defaultQueryProcesses,
  resolveCommand,
  treeKiller,
  type KillTreeFn,
  type ProcessEndFn,
  type ProcessIdentity,
  type ProcessQueryFn,
} from '../codex/transport.js';
import { CHANNEL_SERVER_VERSION } from '../shared/constants.js';
import { logger } from '../shared/logger.js';
import { sumTokens } from '../shared/tokens.js';
import { FlowPolicy, type SwitchableAi } from './policy.js';
import type { AgentHandle, Ai, CallTokens } from './types.js';

export interface AgentRequest {
  ai: Ai;
  model: string;
  effort: string;
  brief: string;
  cwd: string;
  readDirs: string[];
  writes: boolean;
  fullAccess: boolean;
  /** An AI task: Claude runs with the user's own settings, tools and MCP servers, plus the servers of this file. */
  job?: { mcpConfig?: string };
  threadRef?: { ai: Ai; id: string };
  outputSchema?: object;
  timeoutMs: number;
  signal: AbortSignal;
  onProgress: (line: string) => void;
  onHandle: (h: AgentHandle) => void;
  /** Told after every answer, each time with all that is known so far. */
  onTokens?: (tokens: CallTokens) => void;
}

export interface AgentResult {
  status: 'completed' | 'failed' | 'interrupted' | 'timedOut';
  text: string | null;
  structured: unknown;
  error: string | null;
  threadRef: { ai: Ai; id: string } | null;
  durationMs: number;
  terminationConfirmed: boolean;
  denied: Array<{ tool: string | null; detail: string }>;
  /** Whether text is the finished answer, whatever the status: a stop can come after it and before the call ends. */
  wholeAnswer?: boolean;
}

export type AgentRunner = (req: AgentRequest) => Promise<AgentResult>;
export type ClaudeSpawnFn = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;
export type Termination = 'ended' | 'running' | 'unknown';
export type DaemonState = 'up' | 'down' | 'unknown';

export interface TerminationDeps {
  queryProcesses?: ProcessQueryFn;
  endProcesses?: ProcessEndFn;
  codexDaemon?: () => Promise<DaemonState>;
  codexRequest?: (method: string, params: object) => Promise<unknown>;
}

export interface AgentRunnerDeps {
  runCodex?: typeof runCodexTask;
  runGemini?: typeof runGeminiTask;
  spawnClaude?: ClaudeSpawnFn;
  queryProcesses?: ProcessQueryFn;
  killTree?: KillTreeFn;
  confirm?: typeof confirmEnded;
  tmpDir?: string;
}

// readOnly: a non-writing call cannot write, new or resumed. containedWrite: an implementation writes only inside the worktree.
// fullWrite: with full access an implementation writes files and runs shell commands in its folder.
// Values come from the real calls of Task 8 Step 3; the plan's decision record says why each is what it is.
// gemini fullWrite (agy 1.6.1, 2026-12-21): accept-edits alone wrote the file but auto-denied run_command headless; with --dangerously-skip-permissions both ran.
// Its write calls deny MCP and URL reads, but search_web, send_message, schedule, manage_inbox and run_workflow have no permission kind to deny and stay reachable.
export const AGENT_CAPS: Record<Ai, { readOnly: boolean; containedWrite: boolean; fullWrite: boolean }> = {
  claude: { readOnly: true, containedWrite: false, fullWrite: true },
  codex: { readOnly: true, containedWrite: false, fullWrite: true },
  gemini: { readOnly: true, containedWrite: false, fullWrite: true },
};

const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const WRITE_TOOLS = [...READ_TOOLS, 'Edit', 'Write', 'Bash'];
const DAEMON_CHECK_TIMEOUT_MS = 10_000;
const CODEX_REQUEST_TIMEOUT_MS = 10_000;
const TURN_LIST_LIMIT = 20;
const DETAIL_MAX = 200;

const NAMING = new FlowPolicy(undefined);
// --mode plan alone let write_file through (measured 2026-12-18); these rules are what stop writes. read_file stays allowed:
// a read agy would otherwise ask about is auto-denied headless, and that kind of denial ends its turn with an empty answer.
// command(*) is denied for the same reason: measured 2026-12-23 with gemini-helium-low, with the rule the model is told of the
// refusal and still answers (3 of 3), without it the answer is empty (1 of 1).
const GEMINI_DENY_WRITES = JSON.stringify({ permissions: { deny: ['write_file(*)', 'edit_file(*)', 'command(*)'], allow: ['read_file(*)'] } });
// agy 1.6.1, measured 2026-12-21: deny rules still refuse mcp(...) under --dangerously-skip-permissions; a search_web(*) rule did not stop search_web.
const GEMINI_DENY_OUTWARD = JSON.stringify({ permissions: { deny: ['mcp(*)', 'read_url(*)', 'execute_url(*)'] } });

// An answer that cannot be used is mostly the refusal's doing, so the tool comes first. agy's stderr line names only the permission.
export function refusedError(denied: AgentResult['denied'], error: string): string;
export function refusedError(denied: AgentResult['denied'], error?: string | null): string | null;
export function refusedError(denied: AgentResult['denied'], error?: string | null): string | null {
  if (denied.length === 0) return error ?? null;
  const tools = denied.map(({ tool, detail }) => tool ?? /the "([^"]+)" permission/.exec(detail)?.[1] ?? '?');
  return `거부된 도구를 쓰려 함: ${[...new Set(tools)].join(', ')}${error ? ` (${error})` : ''}`;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const clip = (text: string) => (text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX)}…` : text);

type ProcessHandle = Extract<AgentHandle, { kind: 'process' }>;

async function snapshotOf(query: ProcessQueryFn): Promise<ProcessIdentity[] | null> {
  try {
    return await query();
  } catch (err) {
    logger.debug(`flow process query failed: ${messageOf(err)}`);
    return null;
  }
}

// The recorded identity finds descendants even after the root died. A pid held by another process now must not lend us its later children.
function recordedTree(h: ProcessHandle & { creationTime: string }, rows: ProcessIdentity[]) {
  const root: ProcessIdentity = { pid: h.pid, parentPid: h.parentPid, creationTime: h.creationTime };
  const holder = rows.find((row) => row.pid === h.pid);
  const rootAlive = holder?.creationTime === h.creationTime;
  const bornBefore = holder && !rootAlive ? holder.creationTime : undefined;
  return { root, rootAlive, descendants: descendantsOf(root, rows, bornBefore) };
}

const hasCreationTime = (h: ProcessHandle): h is ProcessHandle & { creationTime: string } => h.creationTime !== null;

// codex-cli 0.178: `version` prints {"status":"running",...} while the daemon runs; without one it exits 1 with
// "Error: failed to connect to <control socket>" on stderr. Anything else is not read as either.
export function codexDaemonStateOf(code: number | null, output: string): DaemonState {
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      if ((JSON.parse(line) as { status?: unknown } | null)?.status === 'running') return 'up';
    } catch {}
  }
  if (code !== 0 && /^Error: failed to connect to /m.test(output)) return 'down';
  return 'unknown';
}

/** Whether flows can call the AI. They always run plain `codex`, whatever `codex.command` says. */
export function aiInstalled(ai: SwitchableAi): boolean {
  return ai === 'codex' ? codexInstalled('codex') : findAgy() !== undefined;
}

export function codexDaemonState(command = 'codex'): Promise<DaemonState> {
  const { file, shell } = resolveCommand(command);
  return new Promise((resolve) => {
    try {
      const done = (err: Error | null, stdout: string, stderr: string) => {
        const exitCode = (err as { code?: unknown } | null)?.code;
        const code = err ? (typeof exitCode === 'number' ? exitCode : null) : 0;
        resolve(codexDaemonStateOf(code, `${stdout}\n${stderr}`));
      };
      const options = { timeout: DAEMON_CHECK_TIMEOUT_MS, windowsHide: true };
      if (shell) execFile(`"${file}" app-server daemon version`, { ...options, shell: true }, done);
      else execFile(file, ['app-server', 'daemon', 'version'], options, done);
    } catch (err) {
      logger.debug(`codex daemon check failed: ${messageOf(err)}`);
      resolve('unknown');
    }
  });
}

export async function codexRequest(method: string, params: object): Promise<unknown> {
  const conn = await connectProxy('codex');
  try {
    const rpc = new RpcClient(conn.ws, CODEX_REQUEST_TIMEOUT_MS);
    await rpc.request('initialize', { clientInfo: { name: 'claude-alarm-flow', version: CHANNEL_SERVER_VERSION } });
    rpc.notify('initialized');
    return await rpc.request(method, params);
  } finally {
    try {
      await closeWithinLimit(() => conn.close());
    } catch (err) {
      logger.debug(`codex proxy cleanup failed: ${messageOf(err)}`);
    }
  }
}

export async function confirmEnded(h: AgentHandle, deps: TerminationDeps = {}): Promise<Termination> {
  if (h.kind === 'codex-turn') {
    // The turn runs only inside the daemon, so no daemon means no turn.
    const daemon = await (deps.codexDaemon ?? codexDaemonState)();
    if (daemon !== 'up') return daemon === 'down' ? 'ended' : 'unknown';
    try {
      const page = (await (deps.codexRequest ?? codexRequest)('thread/turns/list', {
        threadId: h.threadId,
        limit: TURN_LIST_LIMIT,
        sortDirection: 'desc',
        itemsView: 'notLoaded',
      })) as { data?: Array<{ id?: unknown; status?: unknown }> } | null;
      const turns = page?.data;
      if (!Array.isArray(turns) || turns.length === 0) return 'unknown';
      const own = turns.find((t) => t?.id === h.turnId);
      if (own) return own.status === 'inProgress' ? 'running' : 'ended';
      // Missing from a full page, newer turns pushed it out (a thread runs one turn at a time); missing from a short list proves nothing.
      return turns.length >= TURN_LIST_LIMIT ? 'ended' : 'unknown';
    } catch (err) {
      logger.debug(`thread/turns/list ${h.threadId} failed: ${messageOf(err)}`);
      return 'unknown';
    }
  }
  const rows = await snapshotOf(deps.queryProcesses ?? defaultQueryProcesses);
  if (!rows) return 'unknown';
  // Without a creation time a live pid cannot be told from a reused one, and descendants cannot be found safely.
  if (!hasCreationTime(h)) return rows.some((row) => row.pid === h.pid) ? 'unknown' : 'ended';
  const { rootAlive, descendants } = recordedTree(h, rows);
  return rootAlive || descendants.length ? 'running' : 'ended';
}

// Whether this worked is decided only by a later confirmEnded: endProcesses logs its failures and may return before a process exits.
export async function endHandle(h: AgentHandle, deps: TerminationDeps = {}): Promise<void> {
  if (h.kind === 'codex-turn') {
    try {
      await (deps.codexRequest ?? codexRequest)('turn/interrupt', { threadId: h.threadId, turnId: h.turnId });
    } catch (err) {
      logger.debug(`turn/interrupt ${h.turnId} failed: ${messageOf(err)}`);
    }
    return;
  }
  if (!hasCreationTime(h)) return;
  const rows = await snapshotOf(deps.queryProcesses ?? defaultQueryProcesses);
  if (!rows) return;
  const { root, rootAlive, descendants } = recordedTree(h, rows);
  const targets: ProcessIdentity[] = [...descendants].sort((a, b) => b.depth - a.depth).map(({ depth, ...identity }) => identity);
  if (rootAlive) targets.push(root);
  if (!targets.length) return;
  try {
    await (deps.endProcesses ?? defaultEndProcesses)(targets);
  } catch (err) {
    logger.debug(`ending flow processes failed: ${messageOf(err)}`);
  }
}

// The default shell test ends only the direct child of a spawn it did not make, which would leave what claude.exe started (Bash, builds, tests).
export const processTreeKiller = (query: ProcessQueryFn = defaultQueryProcesses, make: typeof treeKiller = treeKiller): KillTreeFn =>
  make(process.platform, defaultEndProcesses, query, () => true);

const CMD_META = /[()\][%!^"`<>&|;, *?]/g;

// Quoting as the program behind an npm .cmd shim parses it, then carets for cmd.exe twice: the shim's batch file reads %* once more.
function quoteForShim(arg: string): string {
  let quoted = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      slashes++;
      continue;
    }
    quoted += '\\'.repeat(ch === '"' ? slashes * 2 + 1 : slashes) + ch;
    slashes = 0;
  }
  quoted += `${'\\'.repeat(slashes * 2)}"`;
  return quoted.replace(CMD_META, '^$&').replace(CMD_META, '^$&');
}

export const spawnClaudeProcess: ClaudeSpawnFn = (cmd, args, opts) =>
  opts.shell ? spawn([`"${cmd}"`, ...args.map(quoteForShim)].join(' '), [], opts) : spawn(cmd, args, opts);

interface Resolved {
  runCodex: typeof runCodexTask;
  runGemini: typeof runGeminiTask;
  spawnClaude: ClaudeSpawnFn;
  query: ProcessQueryFn;
  killTree: KillTreeFn;
  confirm: typeof confirmEnded;
  tmpDir: string;
}

function failed(error: string, started: number, terminationConfirmed = true): AgentResult {
  return { status: 'failed', text: null, structured: null, error, threadRef: null, durationMs: Date.now() - started, terminationConfirmed, denied: [] };
}

const resumeId = (req: AgentRequest) => (req.threadRef?.ai === req.ai ? req.threadRef.id : undefined);

function emitter(req: AgentRequest, handles: AgentHandle[]) {
  return (h: AgentHandle) => {
    handles.push(h);
    try {
      req.onHandle(h);
    } catch (err) {
      logger.warn(`flow onHandle failed: ${messageOf(err)}`);
    }
  };
}

function tokenTeller(req: AgentRequest) {
  return (tokens: CallTokens) => {
    try {
      req.onTokens?.(tokens);
    } catch (err) {
      logger.warn(`flow onTokens failed: ${messageOf(err)}`);
    }
  };
}

async function reportProcess(child: ChildProcess, query: ProcessQueryFn, emit: (h: AgentHandle) => void): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  const rows = await snapshotOf(query);
  const creationTime = rows?.find((row) => row.pid === pid && row.parentPid === process.pid)?.creationTime ?? null;
  emit({ kind: 'process', pid, parentPid: process.pid, creationTime });
}

async function allEnded(handles: AgentHandle[], d: Resolved): Promise<boolean> {
  const states = await Promise.all(handles.map((h) => d.confirm(h, { queryProcesses: d.query }).catch(() => 'unknown' as const)));
  return states.every((state) => state === 'ended');
}

async function runCodexAgent(req: AgentRequest, d: Resolved): Promise<AgentResult> {
  const started = Date.now();
  const emit = emitter(req, []);
  if (req.writes && !req.fullAccess) return failed('구현 단계 전체 권한이 꺼져 있음', started);
  try {
    const r = await d.runCodex({
      brief: req.brief,
      cwd: req.cwd,
      threadId: resumeId(req),
      threadSource: FLOW_THREAD_SOURCE,
      model: req.model,
      effort: req.effort,
      outputSchema: req.outputSchema,
      ...(req.writes ? { yolo: true, mcpOff: true } : { readOnly: true }),
      signal: req.signal,
      progress: req.onProgress,
      timeoutMs: req.timeoutMs,
      onTurn: (ids) => emit({ kind: 'codex-turn', ...ids }),
      onTokens: tokenTeller(req),
    });
    return {
      status: r.status,
      text: r.finalText,
      structured: r.result,
      error: r.error,
      threadRef: { ai: 'codex', id: r.threadId },
      durationMs: Date.now() - started,
      terminationConfirmed: r.turnEnded,
      denied: [],
      wholeAnswer: r.wholeAnswer,
    };
  } catch (err) {
    if (err instanceof TurnStartUnconfirmed) return { ...failed(err.message, started, false), threadRef: { ai: 'codex', id: err.threadId } };
    // Any other throw comes before turn/start was sent or is the daemon refusing it, so no turn exists.
    return failed(messageOf(err), started);
  }
}

async function runGeminiAgent(req: AgentRequest, d: Resolved): Promise<AgentResult> {
  const started = Date.now();
  if (req.writes && !req.fullAccess) return failed('구현 단계 전체 권한이 꺼져 있음', started);
  if (req.writes && !AGENT_CAPS.gemini.fullWrite) return failed('구현 쓰기를 실측으로 확인하지 못함', started);
  const handles: AgentHandle[] = [];
  const reports: Promise<void>[] = [];
  const emit = emitter(req, handles);
  let schemaDir: string | undefined;
  try {
    let schemaFile: string | undefined;
    if (req.outputSchema !== undefined) {
      schemaDir = fs.mkdtempSync(path.join(d.tmpDir, 'flow-schema-'));
      schemaFile = path.join(schemaDir, 'schema.json');
      fs.writeFileSync(schemaFile, JSON.stringify(req.outputSchema));
    }
    const args = [
      ...agyRunArgs({
        conversationId: resumeId(req),
        schemaFile,
        model: req.model,
        effort: NAMING.effortInModelName('gemini', req.model, req.effort) ? undefined : req.effort,
        mode: req.writes ? 'accept-edits' : 'plan',
        yolo: req.writes,
      }),
      // In accept-edits an added directory is also writable, so read folders go only to calls that do not write.
      ...(req.writes ? ['--settings', GEMINI_DENY_OUTWARD] : ['--settings', GEMINI_DENY_WRITES, ...req.readDirs.flatMap((dir) => ['--add-dir', dir])]),
    ];
    const r = await d.runGemini({
      brief: req.brief,
      cwd: req.cwd,
      args,
      owner: 'flow',
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      progress: req.onProgress,
      onTokens: tokenTeller(req),
      spawnFn: (cmd, spawnArgs, opts) => {
        const child = spawn(cmd, spawnArgs, opts);
        reports.push(reportProcess(child, d.query, emit));
        return child;
      },
    });
    await Promise.all(reports);
    // agy finishes a write call whose refused tool it worked around, so the work may be missing what that tool would have done.
    const refused = req.writes && r.deniedTools.length > 0;
    return {
      status: refused ? 'failed' : r.status,
      text: r.finalText,
      structured: r.result,
      error: refused ? refusedError(r.deniedTools) : r.status === 'failed' ? refusedError(r.deniedTools, r.error) : r.error,
      threadRef: r.conversationId ? { ai: 'gemini', id: r.conversationId } : null,
      durationMs: Date.now() - started,
      terminationConfirmed: await allEnded(handles, d),
      denied: r.deniedTools,
      wholeAnswer: r.wholeAnswer,
    };
  } catch (err) {
    await Promise.all(reports);
    return failed(messageOf(err), started, await allEnded(handles, d));
  } finally {
    if (schemaDir) fs.rmSync(schemaDir, { recursive: true, force: true });
  }
}

function claudeArgs(req: AgentRequest, tools: string[]): string[] {
  const resume = resumeId(req);
  return [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', req.model,
    '--effort', req.effort,
    ...(resume ? ['--resume', resume] : []),
    ...(req.job
      ? req.job.mcpConfig !== undefined ? ['--mcp-config', req.job.mcpConfig] : []
      : ['--strict-mcp-config', '--tools', tools.join(',')]),
    // An implementation runs with full access like Codex's yolo: the user chose to allow writes outside the worktree. Always explicit: left out, the user's defaultMode (auto on this PC) would approve tool calls by classifier.
    ...(req.writes
      ? ['--permission-mode', 'bypassPermissions']
      : ['--permission-mode', 'dontAsk', ...req.readDirs.flatMap((dir) => ['--add-dir', dir])]),
    ...(req.outputSchema !== undefined ? ['--json-schema', JSON.stringify(req.outputSchema)] : []),
  ];
}

function beyondAllowed(init: any, tools: string[], withSchema: boolean): string[] {
  if (!Array.isArray(init.tools) || !Array.isArray(init.mcp_servers)) return ['(init 이벤트에 도구·MCP 서버 목록 없음)'];
  // Claude Code 2.1.352 adds StructuredOutput to the tools whenever --json-schema is given.
  const allowed = new Set(withSchema ? [...tools, 'StructuredOutput'] : tools);
  const extraTools = init.tools.filter((name: unknown) => typeof name !== 'string' || !allowed.has(name)).map(String);
  const servers = init.mcp_servers.map((s: any) => `MCP 서버 ${typeof s?.name === 'string' ? s.name : JSON.stringify(s)}`);
  return [...extraTools, ...servers];
}

// One forward pass over the fences; no regular expression that could backtrack on a long answer.
export function jsonFromText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {}
  let at = 0;
  for (;;) {
    const open = text.indexOf('```', at);
    if (open < 0) return null;
    const lineEnd = text.indexOf('\n', open);
    if (lineEnd < 0) return null;
    const close = text.indexOf('```', lineEnd + 1);
    if (close < 0) return null;
    const lang = text.slice(open + 3, lineEnd).trim().toLowerCase();
    if (lang === '' || lang === 'json') {
      try {
        return JSON.parse(text.slice(lineEnd + 1, close));
      } catch {}
    }
    at = close + 3;
  }
}

function deniedOf(result: any): AgentResult['denied'] {
  if (!Array.isArray(result?.permission_denials)) return [];
  return result.permission_denials.map((d: any) => ({
    tool: typeof d?.tool_name === 'string' ? d.tool_name : null,
    detail: clip(JSON.stringify(d?.tool_input ?? {})),
  }));
}

async function runClaudeAgent(req: AgentRequest, d: Resolved): Promise<AgentResult> {
  const started = Date.now();
  if (req.writes && !req.fullAccess) return failed('구현 단계 전체 권한이 꺼져 있음', started);
  const tools = req.writes ? WRITE_TOOLS : READ_TOOLS;
  const { file, shell } = resolveCommand('claude');
  const handles: AgentHandle[] = [];
  const emit = emitter(req, handles);
  let child: ChildProcess;
  try {
    child = d.spawnClaude(file, claudeArgs(req, tools), {
      cwd: req.cwd,
      windowsHide: true,
      stdio: 'pipe',
      shell,
      // The user's setup can include claude-alarm itself; its channel server stays off the dashboard when it sees this.
      ...(req.job && { env: { ...process.env, CLAUDE_ALARM_FLOW_JOB: '1' } }),
    });
  } catch (err) {
    return failed(`Claude를 시작하지 못함: ${messageOf(err)}`, started);
  }
  const report = reportProcess(child, d.query, emit);
  void d.killTree.track?.(child)?.catch(() => {});

  const tellTokens = tokenTeller(req);
  let context: number | undefined;
  let init: any = null;
  let result: any = null;
  let notJson: string | null = null;
  let violation: string | null = null;
  let lastStderr: string | null = null;
  let stopReason: 'timedOut' | 'interrupted' | 'violation' | null = null;
  let stop!: (reason: 'timedOut' | 'interrupted' | 'violation') => void;
  const ended = new Promise<{ code: number | null; failure?: Error }>((resolve) => {
    child.once('error', (failure) => resolve({ code: null, failure }));
    child.once('close', (code) => resolve({ code }));
    stop = (reason) => {
      if (stopReason) return;
      stopReason = reason;
      req.onProgress(reason === 'timedOut' ? 'timeout reached, stopping claude' : 'stopping claude');
      d.killTree(child).catch(() => {}).then(() => resolve({ code: null }));
    };
  });

  readline.createInterface({ input: child.stdout! }).on('line', (line) => {
    if (!line.trim()) return;
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      notJson ??= clip(line);
      return;
    }
    if (event?.type === 'system' && event.subtype === 'init' && !init) {
      init = event;
      const beyond = req.job ? [] : beyondAllowed(event, tools, req.outputSchema !== undefined);
      if (beyond.length) {
        violation = `Claude 도구 제한이 적용되지 않음: ${beyond.join(', ')}`;
        stop('violation');
      } else if (typeof event.session_id === 'string') {
        req.onProgress(`session ${event.session_id}`);
      }
    } else if (event?.type === 'assistant') {
      const { usage, model } = event.message ?? {};
      // A subagent has a context of its own, and the messages Claude Code makes itself count nothing.
      const size = event.parent_tool_use_id || model === '<synthetic>'
        ? undefined
        : sumTokens(usage?.input_tokens, usage?.cache_read_input_tokens, usage?.cache_creation_input_tokens);
      if (size !== undefined) tellTokens({ context: (context = size) });
      for (const block of event.message?.content ?? []) if (block?.type === 'tool_use') req.onProgress(`tool ${block.name}`);
    } else if (event?.type === 'result') {
      result = event;
      // The output counts of the assistant events are taken midway and add up to too little.
      const output = sumTokens(event.usage?.output_tokens);
      if (output !== undefined) tellTokens({ ...(context !== undefined && { context }), output });
    }
  });
  readline.createInterface({ input: child.stderr! }).on('line', (line) => {
    if (!line.trim()) return;
    lastStderr = line;
    req.onProgress(`claude: ${line}`);
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(req.brief);

  const deadline = setTimeout(() => stop('timedOut'), req.timeoutMs);
  const onAbort = () => stop('interrupted');
  if (req.signal.aborted) onAbort();
  else req.signal.addEventListener('abort', onAbort, { once: true });
  let outcome;
  try {
    outcome = await ended;
  } finally {
    clearTimeout(deadline);
    req.signal.removeEventListener('abort', onAbort);
  }
  await report;

  const text = typeof result?.result === 'string' ? result.result : null;
  const sessionId = result?.session_id ?? init?.session_id;
  const stderrNote = lastStderr ? `: ${lastStderr}` : '';
  let status: AgentResult['status'] = 'failed';
  let error: string | null = null;
  if (stopReason === 'timedOut' || stopReason === 'interrupted') status = stopReason;
  else if (violation) error = violation;
  else if (outcome.failure) error = `Claude를 시작하지 못함: ${outcome.failure.message}`;
  else if (notJson !== null) error = `Claude 출력에 JSON이 아닌 줄이 있음: ${notJson}`;
  else if (!init) error = req.job ? 'Claude init 이벤트가 없음' : 'Claude init 이벤트가 없어 도구 제한을 확인하지 못함';
  else if (!result) error = `claude가 결과 없이 끝남(종료 코드 ${outcome.code})${stderrNote}`;
  else if (outcome.code !== 0) error = `claude 종료 코드 ${outcome.code}${result.is_error && text ? `: ${text}` : stderrNote}`;
  else if (result.is_error) error = text || `claude 결과 오류(${result.subtype})`;
  else status = 'completed';

  let structured: unknown = null;
  if (req.outputSchema !== undefined && result) structured = result.structured_output ?? (text ? jsonFromText(text) : null);
  return {
    status,
    text,
    structured,
    error,
    threadRef: typeof sessionId === 'string' ? { ai: 'claude', id: sessionId } : null,
    durationMs: Date.now() - started,
    terminationConfirmed: await allEnded(handles, d),
    denied: deniedOf(result),
    wholeAnswer: result !== null && !result.is_error && violation === null,
  };
}

export function makeAgentRunner(deps: AgentRunnerDeps = {}): AgentRunner {
  const query = deps.queryProcesses ?? defaultQueryProcesses;
  const d: Resolved = {
    runCodex: deps.runCodex ?? runCodexTask,
    runGemini: deps.runGemini ?? runGeminiTask,
    spawnClaude: deps.spawnClaude ?? spawnClaudeProcess,
    query,
    killTree: deps.killTree ?? processTreeKiller(query),
    confirm: deps.confirm ?? confirmEnded,
    tmpDir: deps.tmpDir ?? os.tmpdir(),
  };
  return async (req) => {
    const started = Date.now();
    try {
      if (req.ai === 'codex') return await runCodexAgent(req, d);
      if (req.ai === 'gemini') return await runGeminiAgent(req, d);
      return await runClaudeAgent(req, d);
    } catch (err) {
      return failed(messageOf(err), started, false);
    }
  };
}
