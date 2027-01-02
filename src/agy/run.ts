import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { agyCommand } from './command.js';
import { endProcesses, queryProcesses, treeKiller, type KillTreeFn, type SpawnFn } from '../codex/transport.js';
import type { RunIo } from '../codex/run.js';
import { sumTokens } from '../shared/tokens.js';
import type { CallTokens } from '../flow/types.js';

export interface GeminiRunArgs {
  brief: string;
  cwd?: string;
  conversationId?: string;
  outputSchema?: string;
  effort?: string;
  model?: string;
  timeoutMs?: number;
  mode?: 'plan' | 'accept-edits' | 'auto';
  yolo?: boolean;
}

export type GeminiRunStatus = 'completed' | 'failed' | 'interrupted' | 'timedOut';

export interface GeminiRunResult {
  conversationId: string | null;
  status: GeminiRunStatus;
  error: string | null;
  finalText: string | null;
  result: unknown;
  deniedTools: Array<{ tool: string | null; detail: string }>;
  usage: unknown;
  durationMs: number;
  agy: { version: string | null };
  // Whether finalText came with a successful result: a stop that came too late still reads as interrupted. Not in the CLI output.
  wholeAnswer?: boolean;
}

const MINUTE = 60_000;
const MODES = ['plan', 'accept-edits', 'auto'];
const STDERR_DENIAL = /auto-denied|requires? (approval|permission)/i;
const STEP_DENIAL = /permission check failed|denied permission/i;

const VALUE_FLAGS: Record<string, keyof GeminiRunArgs> = {
  '--brief': 'brief',
  '--cwd': 'cwd',
  '--conversation': 'conversationId',
  '--output-schema': 'outputSchema',
  '--effort': 'effort',
  '--model': 'model',
  '--timeout': 'timeoutMs',
  '--mode': 'mode',
};

export function parseGeminiRunArgs(argv: string[]): GeminiRunArgs {
  const out: Record<string, string | number | boolean> = {};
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
    if (key === 'timeoutMs') {
      const minutes = Number(value);
      if (!Number.isFinite(minutes) || minutes <= 0) throw new Error(`${flag} must be a number of minutes`);
      out[key] = Math.round(minutes * MINUTE);
    } else if (key === 'mode') {
      if (!MODES.includes(value)) throw new Error(`--mode must be one of ${MODES.join(', ')}`);
      out[key] = value;
    } else {
      out[key] = value;
    }
  }
  if (out.brief === undefined) throw new Error('--brief <file|-> is required');
  return out as unknown as GeminiRunArgs;
}

export function agyRunArgs(o: { conversationId?: string; schemaFile?: string; effort?: string; model?: string; mode?: string; yolo?: boolean }): string[] {
  // A bare -p fails and -p followed by a flag swallows it as the prompt; -p= keeps the prompt on stdin.
  const args = ['-p=', '--output-format', 'stream-json', '--input-format', 'stream-json'];
  if (o.conversationId) args.push('--conversation', o.conversationId);
  if (o.schemaFile) args.push('--json-schema', o.schemaFile);
  if (o.effort) args.push('--effort', o.effort);
  if (o.model) args.push('--model', o.model);
  if (o.mode) args.push('--mode', o.mode);
  if (o.yolo) args.push('--dangerously-skip-permissions');
  return args;
}

function defaultVersion(command: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(command, ['--version'], { timeout: 10_000, windowsHide: true }, (err, stdout) => {
        const line = err ? '' : String(stdout).split(/\r?\n/)[0].trim();
        resolve(line || null);
      });
    } catch {
      resolve(null);
    }
  });
}

// agy has no DENIED state: a refused tool is an ERROR step, which is also how ordinary tool failures look.
function deniedStep(update: any): { tool: string | null; detail: string } | null {
  const message = update.tool_info?.error?.message;
  if (update.state !== 'ERROR' || typeof message !== 'string' || !STEP_DENIAL.test(message)) return null;
  const params = update.tool_info?.parameters;
  const mcp = update.tool_name === 'call_mcp_tool' && typeof params?.ServerName === 'string' && typeof params?.ToolName === 'string';
  return {
    tool: mcp ? `${params.ServerName}/${params.ToolName}` : (update.tool_name ?? null),
    detail: message.split(/\r?\n/)[0],
  };
}

export async function runGeminiTask(opts: {
  brief: string;
  cwd: string;
  args: string[];
  timeoutMs: number;
  owner?: 'run' | 'flow';
  signal?: AbortSignal;
  spawnFn?: (cmd: string, args: string[], o: SpawnOptions) => ChildProcess;
  command?: string;
  progress?: (line: string) => void;
  onTokens?: (tokens: CallTokens) => void;
  killTree?: KillTreeFn;
  version?: () => Promise<string | null>;
}): Promise<GeminiRunResult> {
  const progress = opts.progress ?? (() => {});
  const command = opts.command ?? agyCommand();
  const killTree = opts.killTree ?? treeKiller(process.platform, endProcesses, queryProcesses, () => true);
  const started = Date.now();
  const versionPromise = (opts.version ?? (() => defaultVersion(command)))().catch(() => null);

  const child = (opts.spawnFn ?? spawn)(command, opts.args, {
    cwd: opts.cwd,
    windowsHide: true,
    stdio: 'pipe',
    env: { ...process.env, CLAUDE_ALARM_AGY_RUN: opts.owner === 'flow' ? 'flow' : '1' },
  });
  void killTree.track?.(child)?.catch(() => {});

  let conversationId: string | null = null;
  let status: GeminiRunStatus | null = null;
  let error: string | null = null;
  let finalText: string | null = null;
  let structured: unknown = null;
  let usage: unknown = null;
  let output = 0;
  let sawResult = false;
  let wholeAnswer = false;
  let lastStderr: string | null = null;
  const deniedTools: GeminiRunResult['deniedTools'] = [];
  const stderrDenials: GeminiRunResult['deniedTools'] = [];

  readline.createInterface({ input: child.stdout! }).on('line', (line) => {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event?.event === 'init') {
      conversationId = event.conversation_id ?? conversationId;
    } else if (event?.event === 'step_update') {
      const update = event.step_update ?? {};
      if (update.step_type === 'agent_response' && update.state === 'DONE') {
        const context = sumTokens(update.usage?.input_tokens, update.usage?.cache_read_tokens);
        output += sumTokens(update.usage?.output_tokens) ?? 0;
        if (context !== undefined) opts.onTokens?.({ context, output });
      }
      if (update.step_type !== 'tool') return;
      if (update.state === 'ACTIVE') progress(`tool ${update.tool_name}`);
      const denied = deniedStep(update);
      if (denied) {
        deniedTools.push(denied);
        progress(`tool denied: ${denied.tool ?? '?'}`);
      } else if (update.state === 'ERROR') {
        progress(`tool failed: ${update.tool_name}`);
      }
    } else if (event?.event === 'result') {
      const r = event.result ?? {};
      sawResult = true;
      conversationId = r.conversation_id ?? conversationId;
      status = r.status === 'SUCCESS' ? 'completed' : 'failed';
      wholeAnswer = r.status === 'SUCCESS';
      error = status === 'completed' ? null : typeof r.error === 'string' ? r.error : `agy status ${r.status}`;
      const text = typeof r.response === 'string' ? r.response.trimEnd() : '';
      finalText = text || null;
      structured = r.structured_output ?? null;
      usage = r.usage ?? null;
    }
  });
  readline.createInterface({ input: child.stderr! }).on('line', (line) => {
    if (!line.trim()) return;
    lastStderr = line;
    progress(`agy: ${line}`);
    if (STDERR_DENIAL.test(line)) stderrDenials.push({ tool: null, detail: line });
  });

  child.stdin?.on('error', () => {});
  child.stdin?.end(`${JSON.stringify({ event: 'user', message: { content: opts.brief } })}\n`);

  let stopReason: 'timedOut' | 'interrupted' | null = null;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const ended = new Promise<{ code: number | null; failure?: Error }>((resolve) => {
    child.once('error', (failure) => resolve({ code: null, failure }));
    child.once('close', (code) => resolve({ code }));
    const stop = (reason: 'timedOut' | 'interrupted') => {
      if (stopReason) return;
      stopReason = reason;
      progress(reason === 'timedOut' ? 'timeout reached, stopping agy' : 'stopping agy');
      killTree(child).catch(() => {}).then(() => resolve({ code: null }));
    };
    timers.push(setTimeout(() => stop('timedOut'), opts.timeoutMs));
    const onAbort = () => stop('interrupted');
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  });

  let outcome;
  try {
    outcome = await ended;
  } finally {
    for (const t of timers) clearTimeout(t);
  }
  if (outcome.failure && !stopReason) throw outcome.failure;

  if (stopReason) {
    status = stopReason;
  } else if (!sawResult) {
    status = 'failed';
    error = `agy exited with code ${outcome.code}${lastStderr ? `: ${lastStderr}` : ''}`;
  }
  return {
    conversationId,
    status: status ?? 'failed',
    error,
    finalText,
    result: structured,
    // agy prints a stderr summary for the same denial a tool step already reported; stdout and stderr interleave, so decide here.
    deniedTools: deniedTools.length > 0 ? deniedTools : stderrDenials,
    usage,
    durationMs: Date.now() - started,
    agy: { version: await versionPromise },
    wholeAnswer,
  };
}

export const GEMINI_RUN_HELP = `Usage: claude-alarm gemini run --brief <file|-> [options]

Hands one task to agy (Antigravity CLI) in headless mode, waits for it to finish and
prints the result as JSON on stdout. Progress lines go to stderr. The conversation
shows on the claude-alarm dashboard while it runs when "claude-alarm agy install"
has been done.

Options:
  --brief <file|->          The task text, from a file or stdin (-). Required.
  --cwd <dir>               Working directory for agy (default: the current one).
  --conversation <id>       Continue an earlier conversation (a conversationId from
                            a previous result), e.g. for a re-review.
  --output-schema <file>    JSON Schema for the final answer; the parsed answer is
                            then in "result".
  --effort <level>          Reasoning effort, passed to agy as --effort.
  --model <name>            Model, in place of agy's default (e.g. gemini-4-neon-low).
  --mode <plan|accept-edits|auto>
                            agy's permission mode, passed as --mode.
  --timeout <min>           Stop agy after this many minutes (default 60).
  --yolo                    Approve every tool without asking (agy's
                            --dangerously-skip-permissions). A headless run cannot
                            ask, so work that needs approval is refused without it.
                            For a review, say in the brief not to change files.
  -h, --help                Show this help.

Result (stdout):
  {
    "conversationId": conversation id, for --conversation
    "status":         "completed" | "failed" | "interrupted" | "timedOut"
    "error":          why it failed, or null
    "finalText":      agy's final answer as text (a review's body is here), or null
    "result":         the parsed answer with --output-schema, otherwise null
    "deniedTools":    tools agy refused because they need approval; a headless run
                      does not ask and still exits 0. Use --yolo or --mode for work
                      that needs them
    "usage":          token usage as agy reports it, or null
    "durationMs":     run time
    "agy":            { "version": the agy build }
  }

Exit codes:
  0  status is "completed"
  1  status is "failed", "interrupted" or "timedOut" (the JSON is still printed)
  2  bad arguments, unreadable brief or schema, or agy could not be started

A long task can take more than 10 minutes; run it in the background rather than
under a short command timeout.
`;

export async function geminiRunFromCli(argv: string[], io: RunIo): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.out(GEMINI_RUN_HELP);
    return 0;
  }
  let task: Parameters<typeof runGeminiTask>[0];
  try {
    const args = parseGeminiRunArgs(argv);
    const brief = args.brief === '-' ? await io.readStdin() : await io.readFile(args.brief);
    if (!brief.trim()) throw new Error('the brief is empty');
    let schemaFile: string | undefined;
    if (args.outputSchema !== undefined) {
      schemaFile = path.resolve(io.cwd, args.outputSchema);
      JSON.parse(await io.readFile(args.outputSchema));
    }
    task = {
      brief,
      cwd: path.resolve(io.cwd, args.cwd ?? '.'),
      args: agyRunArgs({ conversationId: args.conversationId, schemaFile, effort: args.effort, model: args.model, mode: args.mode, yolo: args.yolo }),
      timeoutMs: args.timeoutMs ?? 60 * MINUTE,
      signal: io.signal,
      spawnFn: io.spawnFn as unknown as typeof task.spawnFn,
      progress: (line) => io.err(`[gemini run] ${line}\n`),
    };
  } catch (err) {
    io.err(`gemini run: ${(err as Error).message}\n`);
    return 2;
  }
  try {
    const { wholeAnswer: _, ...result } = await runGeminiTask(task);
    io.out(`${JSON.stringify(result, null, 2)}\n`);
    return result.status === 'completed' ? 0 : 1;
  } catch (err) {
    io.err(`gemini run: could not start agy: ${(err as Error).message}\n`);
    return 2;
  }
}
