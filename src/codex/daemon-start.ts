import type { ChildProcess } from 'node:child_process';
import { defaultSpawn, killTree, type KillTreeFn, type SpawnFn } from './transport.js';

// Measured on Windows with Codex 0.159.3: 0.1s when already running, about 2s to start, about 13s to give up on a daemon that never gets ready.
export const DAEMON_START_TIMEOUT_MS = 20_000;

export type DaemonStart = { ok: true; status: string } | { ok: false; error: string; notFound: boolean };

function statusOf(stdout: string): string {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    try {
      const status = (JSON.parse(line) as { status?: unknown } | null)?.status;
      if (typeof status === 'string') return status;
    } catch {}
  }
  return 'unknown';
}

const errorOf = (stderr: string) => stderr.split(/\r?\n/).find((line) => line.startsWith('Error: '))?.slice('Error: '.length);

// `codex app-server proxy` never starts the daemon, so without this the adapter only retries until someone runs it by hand.
export function startDaemon(
  command: string,
  spawnFn: SpawnFn = defaultSpawn,
  timeoutMs = DAEMON_START_TIMEOUT_MS,
  killTreeFn: KillTreeFn = killTree,
): Promise<DaemonStart> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: DaemonStart) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ChildProcess;
    try {
      child = spawnFn(command, ['app-server', 'daemon', 'start']);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      resolve({ ok: false, error: e.message, notFound: e.code === 'ENOENT' });
      return;
    }
    const timer = setTimeout(() => {
      finish({ ok: false, error: `did not finish within ${timeoutMs / 1000}s`, notFound: false });
      void killTreeFn(child);
    }, timeoutMs);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => (stdout += d));
    child.stderr?.on('data', (d) => (stderr += d));
    child.stdin?.on('error', () => {});
    child.stdin?.end();
    child.on('error', (err: NodeJS.ErrnoException) => finish({ ok: false, error: err.message, notFound: err.code === 'ENOENT' }));
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true, status: statusOf(stdout) });
      else finish({ ok: false, error: errorOf(stderr) ?? `exited with code ${code}`, notFound: false });
    });
  });
}
