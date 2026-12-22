import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../shared/logger.js';
import { SUPERVISOR_STOP_GRACE_MS } from '../codex/shutdown.js';

export type SupervisorSpawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

const HEALTHY_RUN_MS = 60_000;

// dist/hub/server.js runs standalone, but dist/cli.js bundles the hub inline, so both layouts occur.
export function resolveAdapterScript(baseDir: string): string | undefined {
  return [path.join(baseDir, '..', 'codex', 'main.js'), path.join(baseDir, 'codex', 'main.js')].find((p) => fs.existsSync(p));
}

export interface SupervisorOptions {
  spawnFn?: SupervisorSpawn;
  minDelayMs?: number;
  maxDelayMs?: number;
  stopGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  onChange?: () => void;
}

// An adapter the hub starts must reach this hub, not one named by CLAUDE_ALARM_HUB_* in the shell; its token comes from config.json, not the environment.
export function adapterEnv(base: NodeJS.ProcessEnv, hub: { host: string; port: number }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, CLAUDE_ALARM_HUB_HOST: hub.host, CLAUDE_ALARM_HUB_PORT: String(hub.port) };
  delete env.CLAUDE_ALARM_HUB_TOKEN;
  return env;
}

export class CodexSupervisor {
  private child?: ChildProcess;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private endedByItself = false;
  private delay: number;
  private readonly spawnFn: SupervisorSpawn;
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly stopGraceMs: number;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly onChange?: () => void;

  constructor(private script: string, opts: SupervisorOptions = {}) {
    this.spawnFn = opts.spawnFn ?? spawn;
    this.minDelayMs = opts.minDelayMs ?? 2000;
    this.maxDelayMs = opts.maxDelayMs ?? 60_000;
    this.stopGraceMs = opts.stopGraceMs ?? SUPERVISOR_STOP_GRACE_MS;
    this.env = opts.env;
    this.onChange = opts.onChange;
    this.delay = this.minDelayMs;
  }

  /** The child it started, until that child has exited. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** The adapter exited cleanly without being asked by the hub, as after `codex stop`; it is not started again. */
  get ended(): boolean {
    return this.endedByItself;
  }

  start(): void {
    this.stopped = false;
    this.endedByItself = false;
    this.launch();
  }

  stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const child = this.child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(force);
        child.removeListener('exit', done);
        resolve();
      };
      const force = setTimeout(() => {
        logger.warn(`Codex adapter did not exit within ${this.stopGraceMs}ms of stop; killing it`);
        child.kill();
        done();
      }, this.stopGraceMs);
      force.unref();
      child.once('exit', done);
      child.stdin?.end();
    });
  }

  /** stop() settles right after its kill; this waits for the killed child to be gone. */
  waitForExit(ms: number): Promise<void> {
    const child = this.child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        child.removeListener('exit', done);
        resolve();
      };
      const timer = setTimeout(() => {
        logger.warn(`Codex adapter (PID: ${child.pid}) is still running ${ms}ms after it was killed`);
        done();
      }, ms);
      child.once('exit', done);
    });
  }

  private launch(): void {
    const startedAt = Date.now();
    // Detached: on Windows a non-detached child shares the hub's kill-on-close job and dies before it can shut down cleanly. Piped: a detached child cannot write to the hub's console (EBADF).
    const child = this.spawnFn(process.execPath, [this.script, '--watch-stdin'], {
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(this.env ? { env: this.env } : {}),
    });
    this.child = child;
    child.stdout?.on('data', (d) => process.stdout.write(d));
    child.stderr?.on('data', (d) => process.stderr.write(d));
    child.stdin?.on('error', () => {});
    const restart = (reason: string) => {
      if (Date.now() - startedAt > HEALTHY_RUN_MS) this.delay = this.minDelayMs;
      logger.warn(`${reason}; restarting in ${this.delay}ms`);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        if (!this.stopped) this.launch();
      }, this.delay);
      this.delay = Math.min(this.delay * 2, this.maxDelayMs);
    };
    child.on('error', (err) => {
      logger.warn(`Codex adapter failed to start: ${err.message}`);
      // A process the OS could not start has no PID and never emits 'exit'.
      if (child.pid !== undefined || this.child !== child) return;
      this.child = undefined;
      this.onChange?.();
      if (!this.stopped) restart('Codex adapter has no process');
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = undefined;
      this.endedByItself = !this.stopped && code === 0;
      this.onChange?.();
      if (this.stopped || code === 0) return;
      restart(`Codex adapter exited (${signal ?? code})`);
    });
    this.onChange?.();
  }
}
