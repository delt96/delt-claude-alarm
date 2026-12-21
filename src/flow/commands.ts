import { spawn, type ChildProcess } from 'node:child_process';
import type { KillTreeFn } from '../codex/transport.js';
import { processTreeKiller } from './agents.js';
import { COMMAND_PLACEHOLDER, type AllowedCommand } from './policy.js';

export type CommandResult = { ok: boolean; code: number | null; tail: string; timedOut: boolean };
type ExitOutcome = { code: number | null; error?: Error };

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const failed = (tail: string): CommandResult => ({ ok: false, code: null, tail, timedOut: false });

export async function runAllowedCommand(cmd: AllowedCommand, opts: {
  cwd: string;
  vars: Record<string, string>;
  signal: AbortSignal;
  spawnFn?: typeof spawn;
  killTree?: KillTreeFn;
  closeGraceMs?: number;
}): Promise<CommandResult> {
  const { signal, cwd, vars, spawnFn = spawn, closeGraceMs = 5000 } = opts;
  if (signal.aborted) return failed('시작 전에 취소됨');
  const [file, ...args] = cmd.run.map((arg) =>
    arg.replace(COMMAND_PLACEHOLDER, (placeholder, name: string) => Object.hasOwn(vars, name) ? vars[name] : placeholder));
  const killTree = opts.killTree ?? processTreeKiller();
  let child: ChildProcess;
  try {
    child = spawnFn(file, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    return failed(`명령을 실행하지 못함: ${messageOf(error)}`);
  }
  void killTree.track?.(child)?.catch(() => {});

  let tail = '';
  const keepTail = (text: string) => { tail = (tail + text).slice(-4000); };
  child.stdout?.setEncoding('utf8').on('data', keepTail);
  child.stderr?.setEncoding('utf8').on('data', keepTail);

  let stopReason: 'timeout' | 'abort' | undefined;
  let cleanup: Promise<void> | undefined;
  let cleanupError: string | undefined;
  let exitCode: number | null = null;
  const ended = new Promise<ExitOutcome>((resolve) => {
    child.once('exit', (code) => { exitCode = code; });
    child.once('close', (code) => {
      exitCode = code;
      resolve({ code });
    });
    child.once('error', (error) => {
      if (stopReason && child.pid !== undefined) cleanupError = messageOf(error);
      else resolve({ code: null, error });
    });
  });
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let expireGrace!: (outcome: ExitOutcome) => void;
  const graceExpired = new Promise<ExitOutcome>((resolve) => { expireGrace = resolve; });
  const stop = (reason: 'timeout' | 'abort') => {
    if (stopReason) return;
    stopReason = reason;
    graceTimer = setTimeout(() => {
      cleanupError ??= `정리 뒤 ${closeGraceMs}ms 안에 끝나지 않음`;
      child.stdout?.destroy();
      child.stderr?.destroy();
      expireGrace({ code: exitCode });
    }, closeGraceMs);
    cleanup = (async () => {
      try { await killTree(child); }
      catch (error) { cleanupError = messageOf(error); }
    })();
  };
  const onAbort = () => stop('abort');
  const timer = setTimeout(() => stop('timeout'), cmd.timeoutMs);
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });

  const { code, error } = await Promise.race([
    ended.then(async (outcome) => {
      await cleanup;
      return outcome;
    }),
    graceExpired,
  ]);
  clearTimeout(timer);
  clearTimeout(graceTimer);
  signal.removeEventListener('abort', onAbort);
  if (error) return failed(`명령을 실행하지 못함: ${messageOf(error)}`);
  if (cleanupError !== undefined) tail += `\n(프로세스 정리 실패: ${cleanupError})`;
  return { ok: !stopReason && code === 0, code, tail, timedOut: stopReason === 'timeout' };
}
