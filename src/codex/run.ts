import path from 'node:path';
import { closeWithinLimit } from './shutdown.js';
import { connectProxy, defaultSpawn, type SpawnFn } from './transport.js';
import { RpcClient, RpcError, type RpcId } from './rpc.js';
import { RUN_THREAD_SOURCE, finalAnswer, type AgentMessage } from './mapping.js';
import { CHANNEL_SERVER_VERSION } from '../shared/constants.js';
import { sumTokens } from '../shared/tokens.js';
import type { CallTokens } from '../flow/types.js';

export interface CodexRunOptions {
  brief: string;
  cwd: string;
  threadId?: string;
  name?: string;
  threadSource?: string;
  outputSchema?: unknown;
  yolo?: boolean;
  readOnly?: boolean;
  mcpOff?: boolean;
  effort?: string;
  model?: string;
  approvalTimeoutMs?: number;
  timeoutMs?: number;
  interruptGraceMs?: number;
  signal?: AbortSignal;
  command?: string;
  spawnFn?: SpawnFn;
  progress?: (line: string) => void;
  onTurn?: (ids: { threadId: string; turnId: string }) => void;
  onTokens?: (tokens: CallTokens) => void;
}

export type CodexRunStatus = 'completed' | 'failed' | 'interrupted' | 'timedOut';

export interface ApprovalRecord {
  kind: string;
  summary: string;
  outcome: 'unanswered' | 'answered-elsewhere' | 'timeout-declined' | 'auto-declined';
}

export interface CodexRunResult {
  threadId: string;
  turnId: string;
  status: CodexRunStatus;
  error: string | null;
  result: unknown;
  finalText: string | null;
  approvals: ApprovalRecord[];
  durationMs: number;
  codex: { userAgent: string | null };
  // True when no turn started or turn/completed arrived.
  turnEnded: boolean;
  // Whether finalText is the answer of a turn that was done: a stop that came too late still reads as interrupted. Not in the CLI output.
  wholeAnswer?: boolean;
}

// turn/start was sent but no reply came (lost connection, timeout): the daemon may have started the turn.
export class TurnStartUnconfirmed extends Error {
  constructor(readonly threadId: string, cause: Error) {
    super(`turn/start got no answer (${cause.message}); the turn may still be running on thread ${threadId}`);
    this.name = 'TurnStartUnconfirmed';
  }
}

interface Turn {
  id: string;
  status: string;
  error?: { message?: string } | null;
  items?: Array<{ type: string } & AgentMessage>;
}

const MINUTE = 60_000;
const SUMMARY_MAX = 200;

const clip = (text: string) => (text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX)}…` : text);

const MCP_PAGE_LIMIT = 50;
type McpServerRow = { name: string; pluginId?: string | null; runtimeStatus?: string | null };

async function mcpServers(rpc: RpcClient, threadId?: string): Promise<McpServerRow[]> {
  const rows: McpServerRow[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MCP_PAGE_LIMIT; page++) {
    const res: { data?: McpServerRow[]; nextCursor?: string | null } = await rpc.request('mcpServerStatus/list', {
      ...(threadId ? { threadId } : {}),
      ...(cursor ? { cursor } : {}),
    });
    rows.push(...(res?.data ?? []));
    cursor = res?.nextCursor ?? null;
    if (!cursor) return rows;
  }
  throw new Error('mcpServerStatus/list kept returning more pages');
}

// A read-only sandbox does not reach MCP servers, and approvalPolicy 'never' runs their tools without asking.
// codex_apps (the ChatGPT apps connector) is not a config entry: naming it under mcp_servers fails thread/start
// with "invalid transport", so features.apps turns it off; plugin servers are left to features.plugins.
async function mcpOffConfig(rpc: RpcClient) {
  const servers = (await mcpServers(rpc)).filter((s) => s.name !== 'codex_apps' && !s.pluginId);
  return {
    features: { apps: false, plugins: false },
    mcp_servers: Object.fromEntries(servers.map((s) => [s.name, { enabled: false }])),
  };
}

const mcpLeftOn = async (rpc: RpcClient, threadId: string) =>
  (await mcpServers(rpc, threadId)).filter((s) => s.runtimeStatus !== 'disabled').map((s) => s.name);

// Only these requests reach the dashboard through the adapter, so only these are worth waiting on.
function relayed(method: string, params: any): { kind: string; summary: string; decline: unknown } | null {
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const command = params.command ?? (params.commandActions ?? []).map((a: { command: string }) => a.command).join('\n');
      return { kind: 'command', summary: clip(String(command || params.reason || '')), decline: { decision: 'decline' } };
    }
    case 'item/fileChange/requestApproval':
      return { kind: 'file change', summary: clip(String(params.reason ?? '')), decline: { decision: 'decline' } };
    case 'mcpServer/elicitation/request':
      if (params._meta?.codex_approval_kind !== 'mcp_tool_call') return null;
      return { kind: 'MCP tool', summary: clip(`${params.serverName ?? ''}: ${params.message ?? ''}`), decline: { action: 'decline' } };
    default:
      return null;
  }
}

function unrelayed(method: string, params: any): { kind: string; summary: string; answer: unknown } | null {
  switch (method) {
    case 'item/permissions/requestApproval':
      return { kind: 'permissions', summary: clip(String(params.reason ?? '')), answer: { permissions: {} } };
    case 'item/tool/requestUserInput':
      return {
        kind: 'question',
        summary: clip((params.questions ?? []).map((q: { question?: string }) => q.question ?? '').join(' / ')),
        answer: { answers: {} },
      };
    case 'mcpServer/elicitation/request':
      return { kind: 'MCP form', summary: clip(String(params.message ?? '')), answer: { action: 'decline' } };
    default:
      return null;
  }
}

export async function runCodexTask(opts: CodexRunOptions): Promise<CodexRunResult> {
  const progress = opts.progress ?? (() => {});
  const approvalTimeoutMs = opts.approvalTimeoutMs ?? 10 * MINUTE;
  const started = Date.now();
  const interrupted = (): CodexRunResult => ({
    threadId: opts.threadId ?? '', turnId: '', status: 'interrupted', error: null, result: null,
    finalText: null, approvals: [], durationMs: Date.now() - started, codex: { userAgent: null }, turnEnded: true,
  });
  if (opts.signal?.aborted) return interrupted();
  const conn = await connectProxy(opts.command ?? 'codex', opts.spawnFn ?? defaultSpawn, undefined, undefined, opts.signal)
    .catch((err) => {
      if (!opts.signal?.aborted) throw err;
      return null;
    });
  if (!conn) return interrupted();
  const rpc = new RpcClient(conn.ws);
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const mcpOff = opts.readOnly || opts.mcpOff;
  const abortSetup = () => conn.ws.terminate();
  let turnSent = false;
  opts.signal?.addEventListener('abort', abortSetup, { once: true });
  try {
    if (opts.signal?.aborted) return interrupted();
    const init = await rpc.request<{ userAgent?: string }>('initialize', {
      clientInfo: { name: 'claude-alarm-run', version: CHANNEL_SERVER_VERSION },
    });
    rpc.notify('initialized');

    const access = opts.readOnly
      ? { sandbox: 'read-only', approvalPolicy: 'never' }
      : opts.yolo
        ? { sandbox: 'danger-full-access', approvalPolicy: 'never' }
        : null;
    const config = mcpOff ? { config: await mcpOffConfig(rpc) } : {};
    let threadId: string;
    if (opts.threadId) {
      // Without --yolo or readOnly the thread keeps its own settings: resume fields override them.
      await rpc.request('thread/resume', { threadId: opts.threadId, ...access, ...config });
      threadId = opts.threadId;
    } else {
      const res = await rpc.request<{ thread: { id: string } }>('thread/start', {
        cwd: opts.cwd,
        threadSource: opts.threadSource ?? RUN_THREAD_SOURCE,
        ...(access ?? { sandbox: 'workspace-write', approvalPolicy: 'on-request' }),
        ...config,
      });
      threadId = res.thread.id;
      if (opts.name) {
        await rpc.request('thread/name/set', { threadId, name: opts.name }).catch(() => {});
      }
    }
    progress(`thread ${threadId}`);
    if (mcpOff) {
      // A thread the daemon already holds keeps the config it was loaded with, so the thread itself is checked.
      const on = await mcpLeftOn(rpc, threadId);
      if (on.length) throw new Error(`MCP servers stay on for this thread: ${on.join(', ')}`);
    }

    const messages = new Map<string, AgentMessage[]>();
    // Only the turn/start reply names this turn, so completions seen before it are kept rather than dropped.
    const completions = new Map<string, Turn>();
    let ownTurnId: string | undefined;
    // A resumed thread repeats the counts of its earlier turns before the reply, so those wait for the turn id as well.
    const earlyUsage: any[] = [];
    let outputBefore: number | undefined;
    const tellTokens = ({ turnId, tokenUsage }: any) => {
      if (turnId !== ownTurnId) return;
      const context = sumTokens(tokenUsage?.last?.inputTokens);
      if (context === undefined) return;
      const total = sumTokens(tokenUsage.total?.outputTokens);
      if (total !== undefined) outputBefore ??= total - (sumTokens(tokenUsage.last.outputTokens) ?? 0);
      opts.onTokens?.({ context, ...(total !== undefined && { output: total - outputBefore! }) });
    };
    const approvals: ApprovalRecord[] = [];
    const waiting = new Map<RpcId, ApprovalRecord>();
    let finish!: (turn: Turn) => void;
    let lose!: (err: Error) => void;
    const completed = new Promise<Turn>((resolve, reject) => {
      finish = resolve;
      lose = reject;
    });
    // Closing the connection after a failed turn/start rejects this with nobody waiting on it.
    completed.catch(() => {});

    rpc.on('close', () => lose(new Error('connection to the Codex daemon closed')));
    rpc.on('notification', (method: string, params: any) => {
      if (params?.threadId !== threadId) return;
      if (method === 'item/completed') {
        const item = params.item ?? {};
        if (item.type === 'agentMessage') {
          const list = messages.get(params.turnId) ?? [];
          list.push({ text: item.text, phase: item.phase });
          messages.set(params.turnId, list);
        } else if (item.type === 'commandExecution') {
          progress(`ran ${clip(String(item.command ?? ''))} (exit ${item.exitCode ?? '?'})`);
        }
      } else if (method === 'serverRequest/resolved') {
        const record = waiting.get(params.requestId);
        if (record) {
          waiting.delete(params.requestId);
          record.outcome = 'answered-elsewhere';
          progress(`approval answered elsewhere: ${record.kind}`);
        }
      } else if (method === 'thread/tokenUsage/updated') {
        if (ownTurnId === undefined) earlyUsage.push(params);
        else tellTokens(params);
      } else if (method === 'turn/completed') {
        const done = params.turn as Turn | undefined;
        if (!done) return;
        if (ownTurnId === undefined) completions.set(done.id, done);
        else if (done.id === ownTurnId) finish(done);
      }
    });
    rpc.on('request', (id: RpcId, method: string, params: any) => {
      if (params?.threadId !== threadId) return;
      const wait = relayed(method, params);
      if (wait) {
        const record: ApprovalRecord = { kind: wait.kind, summary: wait.summary, outcome: 'unanswered' };
        approvals.push(record);
        waiting.set(id, record);
        progress(`approval pending (${Math.round(approvalTimeoutMs / 1000)}s): ${wait.kind} ${wait.summary}`);
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (!waiting.delete(id)) return;
          record.outcome = 'timeout-declined';
          rpc.respond(id, wait.decline);
          progress(`approval declined after timeout: ${wait.kind}`);
        }, approvalTimeoutMs);
        timers.add(timer);
        return;
      }
      const answer = unrelayed(method, params);
      if (answer) {
        approvals.push({ kind: answer.kind, summary: answer.summary, outcome: 'auto-declined' });
        rpc.respond(id, answer.answer);
        progress(`declined at once: ${answer.kind}`);
      }
    });

    const turnStart: Record<string, unknown> = { threadId, input: [{ type: 'text', text: opts.brief }] };
    if (opts.outputSchema !== undefined) turnStart.outputSchema = opts.outputSchema;
    // Codex validates the value against the efforts the model advertises, so it is not checked here.
    if (opts.effort !== undefined) turnStart.effort = opts.effort;
    if (opts.model !== undefined) turnStart.model = opts.model;
    if (opts.signal?.aborted) return interrupted();
    opts.signal?.removeEventListener('abort', abortSetup);
    turnSent = true;
    let turn: { id: string };
    try {
      ({ turn } = await rpc.request<{ turn: { id: string } }>('turn/start', turnStart));
    } catch (err) {
      // An error reply is the daemon refusing the turn; anything else leaves it possibly started.
      if (err instanceof RpcError) throw err;
      throw new TurnStartUnconfirmed(threadId, err as Error);
    }
    const turnId = turn.id;
    ownTurnId = turnId;
    earlyUsage.forEach(tellTokens);
    const early = completions.get(turnId);
    if (early) finish(early);
    try {
      opts.onTurn?.({ threadId, turnId });
    } catch (err) {
      progress(`warning: onTurn failed: ${(err as Error).message}`);
    }
    progress(`turn ${turnId} started`);

    let stopReason: 'timedOut' | 'interrupted' | null = null;
    let interruptRequested!: () => void;
    const stopped = new Promise<void>((resolve) => (interruptRequested = resolve));
    const stop = (reason: 'timedOut' | 'interrupted') => {
      if (stopReason) return;
      stopReason = reason;
      progress(reason === 'timedOut' ? 'timeout reached, interrupting the turn' : 'interrupting the turn');
      rpc.request('turn/interrupt', { threadId, turnId }).catch(() => {});
      interruptRequested();
    };
    const deadline = setTimeout(() => stop('timedOut'), opts.timeoutMs ?? 60 * MINUTE);
    timers.add(deadline);
    const onAbort = () => stop('interrupted');
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const grace = stopped.then(
      () =>
        new Promise<null>((resolve) => {
          const t = setTimeout(() => resolve(null), opts.interruptGraceMs ?? 15_000);
          timers.add(t);
        }),
    );
    let ended: Turn | null;
    let lost: string | null = null;
    try {
      ended = await Promise.race([completed, grace]);
    } catch (err) {
      ended = null;
      lost = (err as Error).message;
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
    }

    let status: CodexRunStatus;
    let error: string | null = null;
    if (stopReason) status = stopReason;
    else if (lost) {
      status = 'failed';
      error = lost;
    } else if (ended?.status === 'failed' || ended?.error) {
      status = 'failed';
      error = ended?.error?.message ?? 'the turn failed';
    } else if (ended?.status === 'interrupted') status = 'interrupted';
    else status = 'completed';
    if (mcpOff && status === 'completed') {
      let on: string[];
      try {
        on = await mcpLeftOn(rpc, threadId);
      } catch (err) {
        on = [`(check failed: ${(err as Error).message})`];
      }
      if (on.length) {
        status = 'failed';
        error = `MCP servers were on for this turn: ${on.join(', ')}`;
      }
    }

    // turn/completed may carry only a summary of the items, so prefer what was collected live.
    const collected = messages.get(turnId) ?? [];
    const fromTurn = (ended?.items ?? []).filter((i) => i.type === 'agentMessage');
    const finalText = finalAnswer(collected.length ? collected : fromTurn);
    let result: unknown = null;
    if (opts.outputSchema !== undefined && finalText) {
      try {
        result = JSON.parse(finalText);
      } catch {
        result = null;
      }
    }
    return {
      threadId,
      turnId,
      status,
      error,
      result,
      finalText,
      approvals,
      durationMs: Date.now() - started,
      codex: { userAgent: init.userAgent ?? null },
      turnEnded: ended !== null,
      wholeAnswer: ended?.status === 'completed' && !ended.error,
    };
  } catch (err) {
    if (!turnSent && opts.signal?.aborted) return interrupted();
    throw err;
  } finally {
    opts.signal?.removeEventListener('abort', abortSetup);
    for (const t of timers) clearTimeout(t);
    try {
      await closeWithinLimit(() => conn.close());
    } catch (err) {
      try { progress(`warning: Codex proxy cleanup failed: ${(err as Error).message}`); }
      catch {}
    }
  }
}

const VALUE_FLAGS: Record<string, keyof RunArgs> = {
  '--brief': 'brief',
  '--cwd': 'cwd',
  '--thread': 'threadId',
  '--name': 'name',
  '--output-schema': 'outputSchema',
  '--effort': 'effort',
  '--model': 'model',
  '--approval-timeout': 'approvalTimeoutMs',
  '--timeout': 'timeoutMs',
};

export interface RunArgs {
  brief: string;
  yolo?: boolean;
  cwd?: string;
  threadId?: string;
  name?: string;
  outputSchema?: string;
  effort?: string;
  model?: string;
  approvalTimeoutMs?: number;
  timeoutMs?: number;
}

export function parseRunArgs(argv: string[]): RunArgs {
  const out: Partial<Record<keyof RunArgs, string | number | boolean>> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--yolo') {
      out.yolo = true;
      continue;
    }
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown option: ${flag}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (key === 'approvalTimeoutMs' || key === 'timeoutMs') {
      const minutes = Number(value);
      if (!Number.isFinite(minutes) || minutes <= 0) throw new Error(`${flag} must be a number of minutes`);
      out[key] = Math.round(minutes * MINUTE);
    } else {
      out[key] = value;
    }
  }
  if (out.brief === undefined) throw new Error('--brief <file|-> is required');
  return out as unknown as RunArgs;
}

export interface RunIo {
  readFile(path: string): Promise<string>;
  readStdin(): Promise<string>;
  out(text: string): void;
  err(text: string): void;
  cwd: string;
  signal?: AbortSignal;
  spawnFn?: SpawnFn;
}

export const RUN_HELP = `Usage: claude-alarm codex run --brief <file|-> [options]

Hands one task to Codex through the shared daemon, waits for the turn to end and
prints the result as JSON on stdout. Progress lines go to stderr. The conversation
shows on the claude-alarm dashboard while it runs.

Options:
  --brief <file|->          The task text, from a file or stdin (-). Required.
  --cwd <dir>               Working directory for Codex (default: the current one).
  --thread <id>             Continue an earlier conversation (a threadId from a
                            previous result), e.g. for a re-review.
  --name <title>            Title of a new conversation.
  --output-schema <file>    JSON Schema for the final answer; the parsed answer is
                            then in "result".
  --effort <level>          Reasoning effort for this turn, one the model offers
                            (e.g. low, medium, high, xhigh). It carries over to
                            later turns on the thread.
  --model <name>            Model for this turn (e.g. gpt-6.2-astra), in place of
                            the default in ~/.codex/config.toml. It carries over
                            to later turns on the thread.
  --timeout <min>           Interrupt the turn after this many minutes (default 60).
  --approval-timeout <min>  Without --yolo, how long an approval request waits for
                            an answer (on the dashboard, when the Codex adapter
                            runs) before it is declined (default 10).
  --yolo                    No sandbox and no approvals, like codex --yolo.
                            Needed on Windows for anything that starts processes
                            (git, tests, builds): Codex's sandbox fails them with
                            EPERM. For a review, say in the brief not to change
                            files.
  -h, --help                Show this help.

Result (stdout):
  {
    "threadId":   conversation id, for --thread
    "turnId":     this turn's id
    "status":     "completed" | "failed" | "interrupted" | "timedOut"
    "error":      why it failed, or null
    "finalText":  Codex's final answer as text (a review's body is here)
    "result":     finalText parsed as JSON with --output-schema, otherwise null
    "approvals":  approval requests during the turn and what happened to each
    "durationMs": run time
    "codex":      { "userAgent": the Codex build }
    "turnEnded":  true once Codex confirmed the turn ended; false means it may
                  still be running in the daemon (e.g. an unconfirmed interrupt)
  }

Exit codes:
  0  status is "completed"
  1  status is "failed", "interrupted" or "timedOut" (the JSON is still printed)
  2  bad arguments, unreadable brief or schema, or Codex could not be started

A long task (e.g. an xhigh review) can take more than 10 minutes; run it in the
background rather than under a short command timeout.
`;

export async function runFromCli(argv: string[], io: RunIo): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.out(RUN_HELP);
    return 0;
  }
  let task: CodexRunOptions;
  try {
    const args = parseRunArgs(argv);
    const brief = args.brief === '-' ? await io.readStdin() : await io.readFile(args.brief);
    if (!brief.trim()) throw new Error('the brief is empty');
    task = {
      brief,
      cwd: path.resolve(io.cwd, args.cwd ?? '.'),
      threadId: args.threadId,
      name: args.name,
      yolo: args.yolo,
      effort: args.effort,
      model: args.model,
      outputSchema: args.outputSchema === undefined ? undefined : JSON.parse(await io.readFile(args.outputSchema)),
      approvalTimeoutMs: args.approvalTimeoutMs,
      timeoutMs: args.timeoutMs,
      signal: io.signal,
      spawnFn: io.spawnFn,
      progress: (line) => io.err(`[codex run] ${line}\n`),
    };
  } catch (err) {
    io.err(`codex run: ${(err as Error).message}\n`);
    return 2;
  }
  try {
    const { wholeAnswer: _, ...result } = await runCodexTask(task);
    io.out(`${JSON.stringify(result, null, 2)}\n`);
    return result.status === 'completed' ? 0 : 1;
  } catch (err) {
    io.err(`codex run: could not start the task: ${(err as Error).message}\n`);
    return 2;
  }
}
