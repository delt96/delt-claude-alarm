import type { OwnerState } from '../codex/instance-lock.js';
import { ConfigFileError, readConfigFile, updateConfig } from '../shared/config.js';
import { logger } from '../shared/logger.js';
import type { CodexStatus } from '../shared/types.js';
import { isRecord } from '../shared/usage-limits.js';
import type { CodexSupervisor } from './codex-supervisor.js';
import { SettingsError } from './features.js';

const KILLED_EXIT_MS = 2000;

export interface CodexControlDeps {
  enabled: boolean;
  /** undefined when the adapter files are missing */
  makeSupervisor: () => CodexSupervisor | undefined;
  owner: () => Promise<OwnerState>;
  installed: () => boolean;
  ready: () => boolean;
  stopping: () => boolean;
  changed: () => void;
}

export class CodexControl {
  private enabled: boolean;
  private supervisor?: CodexSupervisor;
  private halting = false;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: CodexControlDeps) {
    this.enabled = deps.enabled;
  }

  start(): void {
    if (!this.enabled) return;
    const supervisor = this.deps.makeSupervisor();
    if (supervisor) this.launch(supervisor);
    else logger.warn('Codex adapter is enabled but codex/main.js was not found next to the hub');
  }

  setEnabled(on: boolean): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed || this.deps.stopping()) throw new SettingsError(409, 'The hub is stopping');
      let next: CodexSupervisor | undefined;
      if (on && (!this.supervisor || this.supervisor.ended)) {
        next = this.deps.makeSupervisor();
        if (!next) throw new SettingsError(409, 'The Codex adapter files were not found next to the hub');
      }
      updateConfig((config) => {
        if (config.codex !== undefined && !isRecord(config.codex)) throw new SettingsError(409, 'codex in config.json must be an object');
        config.codex = { ...config.codex, enabled: on };
      });
      this.enabled = on;
      if (next) this.launch(next);
      if (!on) await this.halt();
      this.deps.changed();
    });
  }

  async status(): Promise<{ enabled: boolean; status: CodexStatus }> {
    const pidBefore = this.supervisor?.pid;
    const owner = await this.deps.owner();
    // The child can end or be replaced while its answer is on the way; neither makes it an outside adapter.
    const external = owner.state === 'running' && owner.pid !== pidBefore && owner.pid !== this.supervisor?.pid;
    return { enabled: this.enabled, status: this.statusNow(external) };
  }

  stop(): Promise<void> {
    this.closed = true;
    return this.enqueue(() => this.halt());
  }

  private statusNow(external: boolean): CodexStatus {
    if (this.halting) return 'stopping';
    if (external) return 'external';
    if (!this.enabled) return 'off';
    if (!this.supervisor || this.supervisor.ended) return 'stopped';
    if (this.deps.ready()) return 'running';
    return this.deps.installed() ? 'waiting' : 'not_found';
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const done = this.queue.then(task);
    this.queue = done.catch(() => {});
    return done;
  }

  private launch(supervisor: CodexSupervisor): void {
    this.supervisor = supervisor;
    supervisor.start();
    logger.info('Codex adapter started');
  }

  private async halt(): Promise<void> {
    const supervisor = this.supervisor;
    if (!supervisor) return;
    this.halting = true;
    this.deps.changed();
    await supervisor.stop();
    await supervisor.waitForExit(KILLED_EXIT_MS);
    this.supervisor = undefined;
    this.halting = false;
  }
}

/** `codex.command` as config.json has it now; while the file can't be read, the last one it had. */
export function codexCommandReader(startCommand: unknown): () => string {
  const commandOf = (value: unknown) => (typeof value === 'string' ? value : 'codex');
  let last = commandOf(startCommand);
  return () => {
    try {
      const { codex } = readConfigFile();
      last = commandOf(isRecord(codex) ? codex.command : undefined);
    } catch (err) {
      if (!(err instanceof ConfigFileError)) throw err;
    }
    return last;
  };
}
