import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { agyFailure, agyFiles, agyLaunch, agySetup, installAgy, uninstallAgy, type AgyFiles, type AgyInstallResult, type AgyLaunch } from '../agy/install.js';
import type { OwnerState } from '../codex/instance-lock.js';
import { aiInstalled } from '../flow/agents.js';
import type { FlowPolicy, RepoGroup, SwitchableAi } from '../flow/policy.js';
import {
  addRepo, addRepoGroup, defaultFlowConfig, removeRepo, removeRepoGroup, setAiEnabled, setPauseAt, updateRepoGroup,
} from '../flow/settings.js';
import { trimBlank } from '../flow/text.js';
import { readRepositoryKey, repositoryKey, repositoryRoot } from '../flow/worktree.js';
import { ConfigFileError, readConfigFile, updateConfig } from '../shared/config.js';
import { CONFIG_DIR } from '../shared/constants.js';
import { isSafeId } from '../shared/control-protocol.js';
import { logger } from '../shared/logger.js';
import type { FeatureState, FlowConfigInput, LoginStates, RepoCandidates } from '../shared/types.js';
import { isRecord } from '../shared/usage-limits.js';
import { codexCommandReader, type CodexControl } from './codex-control.js';
import type { CodexSupervisor } from './codex-supervisor.js';
import { readFlowBody, type FlowManager } from './flows.js';
import { loginCommands, readLogins } from './logins.js';
import { findRepositories } from './repo-search.js';

export interface FeatureHost {
  codex: CodexControl;
  flow(): FlowManager | undefined;
  startFlow(config: FlowConfigInput): void;
  stopFlow(): Promise<void>;
  flowConfigChanged(): void;
  changed(): void;
  stopping(): boolean;
}

export interface FeatureOptions {
  docDir?: string;
  /** Stands in for the check in flow/agents.ts, here and in the Flow start check. */
  aiInstalled?: (ai: SwitchableAi) => boolean;
  repositoryRoot?: (dir: string) => Promise<string>;
  makeCodexSupervisor?: (onChange: () => void) => CodexSupervisor | undefined;
  /** Who answers on the Codex adapter's control pipe */
  codexOwner?: () => Promise<OwnerState>;
  agyFiles?: AgyFiles;
  agyLaunch?: AgyLaunch;
  readLogins?: () => Promise<LoginStates>;
}

export class SettingsError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string, readonly details?: RepoCandidates | { id: string }) {
    super(message);
  }
}

class NotARepositoryError extends SettingsError {
  constructor(readonly dir: string) {
    super(400, `Not a git repository: ${dir}`);
  }
}

interface Repository {
  dir: string;
  root: string;
  key: string;
}

const FEATURES = '/api/settings/features';
const LOGINS = '/api/settings/logins';
const MAX_PATHS = 100;
const LOOKUPS_AT_ONCE = 8;
const CLI_NAMES: Record<SwitchableAi, string> = { codex: 'Codex', gemini: 'agy' };

// readFlowBody explains itself in Korean for the routine screens; what the hub says to the settings screen is in English.
export async function settingsBody(req: IncomingMessage, fields: readonly string[]): Promise<Record<string, unknown>> {
  try {
    return await readFlowBody(req, fields);
  } catch {
    throw new SettingsError(400, 'Invalid request body');
  }
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new SettingsError(400, `Invalid ${field}`);
  return value;
}

function savedFlow(config: Record<string, unknown>): Record<string, unknown> | undefined {
  if (config.flow === undefined) return undefined;
  if (!isRecord(config.flow)) throw new SettingsError(409, 'flow in config.json must be an object');
  return config.flow;
}

// Explorer's "Copy as path" puts quotes around the path.
function cleanPath(typed: string): string {
  const text = typed.trim();
  return (/^"(.*)"$/s.exec(text)?.[1] ?? text).trim();
}

function isFullPath(dir: string): boolean {
  // path.isAbsolute also accepts \folder on Windows, which means whatever drive the hub was started on.
  return process.platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(dir) : path.isAbsolute(dir);
}

function gitProblem(err: unknown, dir: string): SettingsError {
  const { code, stderr, message } = err as { code?: unknown; stderr?: unknown; message: string };
  if (code === 'ENOENT') return new SettingsError(409, 'Git was not found on this PC');
  const detail = (typeof stderr === 'string' && stderr.trim()) || message;
  if (/not a git repository/i.test(detail)) return new NotARepositoryError(dir);
  if (/must be run in a work tree/i.test(detail)) return new SettingsError(400, `This repository has no working tree: ${dir}`);
  return new SettingsError(409, detail.split(/\r?\n/)[0]);
}

function savedPaths(policy: FlowPolicy): string[] {
  return policy.repoIds().map((id) => policy.repoPath(id)!);
}

// The folder of a saved repository may be gone; it then has no key.
const keyOf = (dir: string) => readRepositoryKey(dir).catch(() => undefined);

function keyOfNow(dir: string): string | undefined {
  try {
    return repositoryKey(dir);
  } catch {
    return undefined;
  }
}

async function readSavedKeys(policy: FlowPolicy): Promise<Map<string, string | undefined>> {
  const paths = savedPaths(policy);
  const keys = await lookUpAll(paths, keyOf);
  return new Map(paths.map((saved, i) => [saved, keys[i]]));
}

type SavedRepo = { id: string; path: string };

/** Blocks on git only for a path that is not in `read`: each blocking call stops the whole hub for a moment. */
function savedByKey(policy: FlowPolicy, read: ReadonlyMap<string, string | undefined>): Map<string, SavedRepo> {
  const saved = new Map<string, SavedRepo>();
  for (const id of policy.repoIds()) {
    const dir = policy.repoPath(id)!;
    const key = read.has(dir) ? read.get(dir) : keyOfNow(dir);
    if (key !== undefined && !saved.has(key)) saved.set(key, { id, path: dir });
  }
  return saved;
}

/** Rejects with the first failure in the order of the list. */
async function lookUpAll<T, R>(items: readonly T[], lookUp: (item: T) => Promise<R>): Promise<R[]> {
  const found: R[] = [];
  for (let i = 0; i < items.length; i += LOOKUPS_AT_ONCE) {
    for (const result of await Promise.allSettled(items.slice(i, i + LOOKUPS_AT_ONCE).map(lookUp))) {
      if (result.status === 'rejected') throw result.reason;
      found.push(result.value);
    }
  }
  return found;
}

function naming(err: unknown, dir: string): unknown {
  if (!(err instanceof SettingsError) || err.message.endsWith(`: ${dir}`)) return err;
  return new SettingsError(err.status, `${dir}: ${err.message}`, err.details);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

export class FeatureSettings {
  private readonly docDir: string;
  private readonly aiInstalled: (ai: SwitchableAi) => boolean;
  private readonly repositoryRoot: (dir: string) => Promise<string>;
  private readonly agyFiles: AgyFiles;
  private readonly agyLaunch: () => AgyLaunch | undefined;
  private readonly readLogins: () => Promise<LoginStates>;
  private loginsBeingRead?: Promise<LoginStates>;

  constructor(private readonly host: FeatureHost, options: FeatureOptions = {}) {
    this.docDir = options.docDir ?? path.join(CONFIG_DIR, 'flow-docs');
    this.aiInstalled = options.aiInstalled ?? aiInstalled;
    this.repositoryRoot = options.repositoryRoot ?? repositoryRoot;
    this.agyFiles = options.agyFiles ?? agyFiles();
    this.agyLaunch = () => options.agyLaunch ?? agyLaunch(path.dirname(fileURLToPath(import.meta.url)));
    const codexCommand = codexCommandReader(undefined);
    this.readLogins = options.readLogins ?? (() => readLogins(loginCommands(codexCommand())));
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    try {
      json(res, 200, await this.route(req, pathname));
    } catch (err) {
      if (err instanceof SettingsError) {
        json(res, err.status, { error: err.message, ...err.details });
      } else if (err instanceof ConfigFileError) {
        json(res, 409, { error: err.message });
      } else {
        logger.error('Settings request failed:', err);
        json(res, 500, { error: 'Unexpected error' });
      }
    }
  }

  private async route(req: IncomingMessage, pathname: string): Promise<unknown> {
    if (req.method === 'GET' && pathname === FEATURES) return this.state();
    if (req.method === 'GET' && pathname === LOGINS) return this.logins();
    if (req.method === 'POST') {
      this.requireRunning();
      const changed = await this.change(req, pathname);
      if (changed) return { ok: true, ...(changed !== true && changed) };
    }
    throw new SettingsError(404, 'Not found');
  }

  private async change(req: IncomingMessage, pathname: string): Promise<boolean | { ids: string[] } | { id: string }> {
    switch (pathname) {
      case `${FEATURES}/codex`: {
        const { enabled } = await settingsBody(req, ['enabled']);
        await this.host.codex.setEnabled(flag(enabled, 'enabled'));
        return true;
      }
      case `${FEATURES}/agy`: {
        const { enabled } = await settingsBody(req, ['enabled']);
        const on = flag(enabled, 'enabled');
        this.requireRunning();
        this.setAgy(on);
        return true;
      }
      case `${FEATURES}/flow`: {
        const { enabled } = await settingsBody(req, ['enabled']);
        const on = flag(enabled, 'enabled');
        this.requireRunning();
        if (on) this.turnFlowOn();
        else await this.turnFlowOff();
        return true;
      }
      case `${FEATURES}/flow/ai`:
        this.setAi(await this.flowBody(req, ['ai', 'enabled']));
        return true;
      case `${FEATURES}/flow/full-access`:
        this.setFullAccess(await this.flowBody(req, ['enabled', 'confirmed']));
        return true;
      case `${FEATURES}/flow/ai-work`:
        this.setAiWork(await this.flowBody(req, ['enabled', 'confirmed']));
        return true;
      case `${FEATURES}/flow/pause-at`:
        this.setPauses(await this.flowBody(req, ['claude', 'codex', 'gemini']));
        return true;
      case `${FEATURES}/flow/repos`:
        return { ids: await this.addRepositories(await this.flowBody(req, ['path', 'paths'])) };
      case `${FEATURES}/flow/repos/delete`:
        this.removeRepository(await this.flowBody(req, ['id']));
        return true;
      case `${FEATURES}/flow/repo-groups`:
        return { id: this.saveGroup(await this.flowBody(req, ['id', 'name', 'repoIds'])) };
      case `${FEATURES}/flow/repo-groups/delete`:
        this.removeGroup(await this.flowBody(req, ['id']));
        return true;
      default:
        return false;
    }
  }

  private logins(): Promise<LoginStates> {
    return this.loginsBeingRead ??= this.readLogins().finally(() => { this.loginsBeingRead = undefined; });
  }

  private async state(): Promise<FeatureState> {
    const codex = await this.host.codex.status();
    const state: FeatureState = { codex, agy: this.agyState(), flow: this.flowState() };
    try {
      readConfigFile();
    } catch (err) {
      if (!(err instanceof ConfigFileError)) throw err;
      state.configProblem = err.message;
    }
    return state;
  }

  private agyState(): FeatureState['agy'] {
    const { state, ...where } = agySetup(this.agyFiles);
    return { enabled: state === 'on', installed: this.aiInstalled('gemini'), setup: state, ...where };
  }

  private setAgy(on: boolean): void {
    let change = () => uninstallAgy(this.agyFiles);
    if (on) {
      if (!this.aiInstalled('gemini')) throw new SettingsError(409, 'agy is not installed on this PC');
      const launch = this.agyLaunch();
      if (!launch) throw new SettingsError(409, 'The claude-alarm build files were not found next to the hub');
      change = () => installAgy(this.agyFiles, launch);
    }
    let result: AgyInstallResult;
    try {
      result = change();
    } catch (err) {
      // The files before the failing one may already be saved.
      this.host.changed();
      throw new SettingsError(409, `agy settings could not be changed: ${(err as Error).message}`);
    }
    if (!result.ok) throw new SettingsError(409, agyFailure(result));
    this.host.changed();
  }

  private flowState(): FeatureState['flow'] {
    const policy = this.host.flow()?.currentPolicy();
    if (!policy) return { enabled: false };
    const ai = (name: SwitchableAi) => ({ on: policy.combosFor(name).length > 0, installed: this.aiInstalled(name) });
    return {
      enabled: true,
      ais: { codex: ai('codex'), gemini: ai('gemini') },
      fullAccess: policy.allowFullAccess(),
      aiWork: policy.allowAiWork(),
      pauseAt: policy.pauseAt(),
      repos: policy.repoIds().map((id) => ({ id, path: policy.repoPath(id)! })),
      repoGroups: policy.repoGroups(),
    };
  }

  // Call this again after every await that comes before a save.
  private requireRunning(): void {
    if (this.host.stopping()) throw new SettingsError(409, 'The hub is stopping');
  }

  private requireFlow(): FlowManager {
    const manager = this.host.flow();
    if (!manager) throw new SettingsError(409, 'Turn Routine on first');
    return manager;
  }

  private flowBody(req: IncomingMessage, fields: readonly string[]): Promise<Record<string, unknown>> {
    this.requireFlow();
    return settingsBody(req, fields);
  }

  private changeFlow(mutate: (flow: Record<string, unknown>) => void): void {
    this.requireRunning();
    this.requireFlow();
    updateConfig((config) => {
      const saved = savedFlow(config);
      // A block with only the changed key would count as full access allowed and keep the next turn-on from writing the defaults.
      if (!saved) throw new SettingsError(409, 'flow is missing from config.json. Turn Routine off and on again to write it');
      mutate(saved);
    });
    this.host.flowConfigChanged();
    this.host.changed();
  }

  private setAi({ ai, enabled }: Record<string, unknown>): void {
    if (ai !== 'codex' && ai !== 'gemini') throw new SettingsError(400, 'Invalid ai');
    const on = flag(enabled, 'enabled');
    if (on && !this.aiInstalled(ai)) throw new SettingsError(409, `${CLI_NAMES[ai]} is not installed on this PC`);
    this.changeFlow((flow) => setAiEnabled(flow, ai, on));
  }

  private setFullAccess({ enabled, confirmed = false }: Record<string, unknown>): void {
    const on = flag(enabled, 'enabled');
    if (!flag(confirmed, 'confirmed') && on) throw new SettingsError(400, 'Confirm full access first');
    this.changeFlow((flow) => { flow.allowFullAccessImplement = on; });
  }

  private setAiWork({ enabled, confirmed = false }: Record<string, unknown>): void {
    const on = flag(enabled, 'enabled');
    if (!flag(confirmed, 'confirmed') && on) throw new SettingsError(400, 'Confirm AI tasks first');
    this.changeFlow((flow) => { flow.allowAiWork = on; });
  }

  private setPauses({ claude, codex, gemini }: Record<string, unknown>): void {
    const percent = (value: unknown): number => {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100) return value;
      throw new SettingsError(400, 'Enter a whole number from 1 to 100');
    };
    const at = { claude: percent(claude), codex: percent(codex), gemini: percent(gemini) };
    this.changeFlow((flow) => setPauseAt(flow, at));
  }

  private async addRepositories(body: Record<string, unknown>): Promise<string[]> {
    const { path: typed, paths } = body;
    const many = 'paths' in body;
    if (many && 'path' in body) throw new SettingsError(400, 'Invalid request body');
    if (many && !(Array.isArray(paths) && paths.length > 0 && paths.length <= MAX_PATHS && paths.every((entry) => typeof entry === 'string'))) {
      throw new SettingsError(400, 'Invalid paths');
    }
    const found = many
      ? await lookUpAll(paths as string[], (entry) => this.lookUp(entry).catch((err) => { throw naming(err, cleanPath(entry)); }))
      : [await this.lookUp(typed).catch((err) => this.offerInside(err))];
    const read = await readSavedKeys(this.requireFlow().currentPolicy());
    // No await from here to the save: another request could add the same repository in between.
    const saved = savedByKey(this.requireFlow().currentPolicy(), read);
    const listed = new Set<string>();
    for (const { dir, key } of found) {
      const same = saved.get(key);
      const problem = same ? `Already added: ${same.path}`
        : listed.has(key) ? 'The same repository is in the list twice' : undefined;
      if (problem !== undefined) {
        const err = new SettingsError(409, problem, same && { id: same.id });
        throw many ? naming(err, dir) : err;
      }
      listed.add(key);
    }
    const ids: string[] = [];
    this.changeFlow((flow) => {
      for (const { root } of found) ids.push(addRepo(flow, root));
    });
    return ids;
  }

  private async lookUp(typed: unknown): Promise<Repository> {
    if (typeof typed !== 'string' || typed.includes('\0')) throw new SettingsError(400, 'Invalid path');
    const dir = cleanPath(typed);
    if (!isFullPath(dir)) throw new SettingsError(400, 'Enter a full path');
    const folder = await fs.promises.stat(dir).catch(() => undefined);
    if (!folder?.isDirectory()) throw new SettingsError(400, `Folder not found: ${dir}`);
    try {
      const root = await this.repositoryRoot(dir);
      return { dir, root, key: await readRepositoryKey(root) };
    } catch (err) {
      throw gitProblem(err, dir);
    }
  }

  private async offerInside(err: unknown): Promise<never> {
    if (!(err instanceof NotARepositoryError)) throw err;
    const { repos, note } = await findRepositories(err.dir);
    if (repos.length === 0) throw err;
    const saved = new Set((await readSavedKeys(this.requireFlow().currentPolicy())).values());
    saved.delete(undefined);
    const keys = saved.size > 0 ? await lookUpAll(repos, (repo) => keyOf(repo.path)) : [];
    throw new SettingsError(400, err.message, {
      candidates: repos.map((repo, i) => ({ ...repo, added: saved.has(keys[i]) })),
      note,
    });
  }

  private removeRepository({ id }: Record<string, unknown>): void {
    if (!isSafeId(id)) throw new SettingsError(400, 'Invalid id');
    const manager = this.requireFlow();
    const root = manager.currentPolicy().repoPath(id);
    if (root === null) throw new SettingsError(404, 'Repository not found');
    const users = manager.repoUsers(id);
    if (users.length > 0) throw new SettingsError(409, `Used by a run that is not finished: ${users.join(', ')}`);
    this.changeFlow((flow) => {
      if (!removeRepo(flow, id, root)) throw new SettingsError(404, 'Repository not found');
    });
  }

  private savedGroup(id: unknown): RepoGroup {
    if (!isSafeId(id)) throw new SettingsError(400, 'Invalid id');
    const group = this.requireFlow().currentPolicy().repoGroups().find((entry) => entry.id === id);
    if (!group) throw new SettingsError(404, 'Repository group not found');
    return group;
  }

  private saveGroup(body: Record<string, unknown>): string {
    const { name, repoIds } = body;
    const current = 'id' in body ? this.savedGroup(body.id) : undefined;
    if (typeof name !== 'string') throw new SettingsError(400, 'Invalid name');
    const label = trimBlank(name);
    if (!label) throw new SettingsError(400, 'Enter a name');
    if (!Array.isArray(repoIds) || !repoIds.every((id) => typeof id === 'string')) throw new SettingsError(400, 'Invalid repoIds');
    if (repoIds.length === 0) throw new SettingsError(400, 'Choose at least one repository');
    if (new Set(repoIds).size < repoIds.length) throw new SettingsError(400, 'The same repository is in the list twice');
    const policy = this.requireFlow().currentPolicy();
    const unknown = repoIds.find((id) => policy.repoPath(id) === null);
    if (unknown !== undefined) throw new SettingsError(400, `Repository not found: ${unknown}`);

    const next = { name: label, repoIds };
    let id = current?.id ?? '';
    this.changeFlow((flow) => {
      if (!current) id = addRepoGroup(flow, next);
      else if (!updateRepoGroup(flow, current, next)) throw new SettingsError(404, 'Repository group not found');
    });
    return id;
  }

  private removeGroup({ id }: Record<string, unknown>): void {
    const group = this.savedGroup(id);
    this.changeFlow((flow) => {
      if (!removeRepoGroup(flow, group)) throw new SettingsError(404, 'Repository group not found');
    });
  }

  private turnFlowOn(): void {
    if (this.host.flow()) return;
    let flow: Record<string, unknown> = {};
    updateConfig((config) => {
      const saved = savedFlow(config);
      if (!saved) this.makeDocDir();
      flow = saved ? { ...saved, enabled: true } : defaultFlowConfig(this.docDir);
      config.flow = flow;
    });
    this.host.startFlow(flow);
    this.host.changed();
  }

  private async turnFlowOff(): Promise<void> {
    const manager = this.host.flow();
    if (!manager) return;
    // No await from here until stopFlow() has detached the manager: a run could start in between and be cut.
    const problem = manager.offProblem();
    if (problem) throw new SettingsError(409, problem);
    updateConfig((config) => {
      const saved = savedFlow(config);
      // Without a block Flow is off already, and writing one would cost the next turn-on its defaults.
      if (saved) saved.enabled = false;
    });
    await this.host.stopFlow();
    this.host.changed();
  }

  private makeDocDir(): void {
    try {
      fs.mkdirSync(this.docDir, { recursive: true });
    } catch (err) {
      throw new SettingsError(409, `The document folder can't be created: ${(err as Error).message}`);
    }
  }
}
