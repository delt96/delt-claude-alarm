import path from 'node:path';
import { findOnPath } from '../codex/transport.js';
import { isSafeId } from '../shared/control-protocol.js';
import type { FlowConfigInput } from '../shared/types.js';
import { isRecord } from '../shared/usage-limits.js';
import { DEFAULT_PAUSE_AT } from './limits.js';
import type { ModelBook } from './models.js';
import { isReservedName } from './run-repos.js';
import { isBlank, trimBlank } from './text.js';
import type { Ai, PauseAt } from './types.js';

type ModelEffort = { model: string; effort: string };

export type SwitchableAi = 'codex' | 'gemini';

const SWITCHABLE_NAMES: Record<SwitchableAi, string> = { codex: 'Codex(GPT)', gemini: 'Gemini' };

export function aiOffReason(ai: Ai): string {
  if (ai === 'claude') return 'Claude 조합이 없음(config.json의 flow.combos)';
  return `${SWITCHABLE_NAMES[ai]}가 꺼져 있음(설정 > 작업 루틴의 "일을 맡길 AI"에서 켬)`;
}

export function aiMissingReason(ai: SwitchableAi): string {
  return `${SWITCHABLE_NAMES[ai]}가 이 PC에 설치되어 있지 않음`;
}

export type AllowedCommand = {
  id: string;
  label: string;
  run: string[];
  cwd: 'worktree' | 'repo';
  needsApprove: boolean;
  timeoutMs: number;
};

export type RepoGroup = { id: string; name: string; repoIds: string[] };

export const COMMAND_PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
const COMMAND_VARS = new Set(['runId', 'branch', 'baseCommit']);
const SCRIPT_EXTENSION = /\.(cmd|bat)$/i;

function needsShell(file: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  if (SCRIPT_EXTENSION.test(file)) return true;
  if (platform !== 'win32' || /[\\/]/.test(file) || path.win32.extname(file)) return false;
  return SCRIPT_EXTENSION.test(findOnPath(file, platform, env) ?? '');
}

function unknownPlaceholder(run: string[]): string | undefined {
  for (const arg of run) {
    for (const [, name] of arg.matchAll(COMMAND_PLACEHOLDER)) {
      if (!COMMAND_VARS.has(name)) return name;
    }
  }
}

export class FlowPolicy {
  private readonly combos: Array<ModelEffort & { ai: Ai }> = [];
  private readonly disabled = new Set<SwitchableAi>();
  private readonly repos: Map<string, string>;
  private readonly groups: Map<string, RepoGroup>;
  private readonly docDirs: Map<string, string>;
  private readonly commands: Map<string, AllowedCommand>;
  private readonly fullAccess: boolean;
  private readonly aiWork: boolean;
  private readonly pausePercents: PauseAt;
  private readonly models?: Pick<ModelBook, 'has' | 'view'>;
  private readonly configProblems: string[] = [];

  constructor(
    cfg: FlowConfigInput | undefined,
    { platform = process.platform, env = process.env, models }: {
      platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; models?: Pick<ModelBook, 'has' | 'view'>;
    } = {},
  ) {
    this.models = models;
    for (const [index, raw] of this.readList('combos', cfg?.combos).entries()) {
      if (!isRecord(raw)) {
        this.configProblems.push(`combos[${index}] must be an object.`);
        continue;
      }
      const { ai, model, effort } = raw;
      if (ai !== 'claude' && ai !== 'codex' && ai !== 'gemini') {
        this.configProblems.push(`combos[${index}] must have an ai of claude, codex or gemini.`);
      } else if (typeof model !== 'string' || isBlank(model) || typeof effort !== 'string' || isBlank(effort)) {
        this.configProblems.push(`combos[${index}] must have nonblank model and effort strings.`);
      } else {
        this.combos.push({ ai, model, effort });
      }
    }
    for (const [index, ai] of this.readList('disabledAis', cfg?.disabledAis).entries()) {
      if (ai === 'codex' || ai === 'gemini') this.disabled.add(ai);
      else this.configProblems.push(`disabledAis[${index}] must be codex or gemini.`);
    }
    this.repos = this.readPaths('repos', cfg?.repos, isReservedName);
    this.groups = this.readRepoGroups(cfg?.repoGroups);
    this.docDirs = this.readPaths('docDirs', cfg?.docDirs);
    this.commands = this.readCommands(cfg?.commands, platform, env);
    this.pausePercents = this.readPauseAt(cfg?.pauseAt);
    const fullAccess = cfg?.allowFullAccessImplement;
    this.fullAccess = fullAccess === undefined || fullAccess === true;
    if (fullAccess !== undefined && typeof fullAccess !== 'boolean') {
      this.configProblems.push('allowFullAccessImplement must be a boolean.');
    }
    const aiWork = cfg?.allowAiWork;
    this.aiWork = aiWork === true;
    if (aiWork !== undefined && typeof aiWork !== 'boolean') this.configProblems.push('allowAiWork must be a boolean.');
  }

  private readPauseAt(value: unknown): PauseAt {
    const pauseAt = { ...DEFAULT_PAUSE_AT };
    if (value === undefined) return pauseAt;
    if (!isRecord(value)) {
      this.configProblems.push('pauseAt must be an object.');
      return pauseAt;
    }
    for (const ai of Object.keys(pauseAt) as Ai[]) {
      const percent = value[ai];
      if (percent === undefined) continue;
      if (typeof percent === 'number' && Number.isInteger(percent) && percent >= 1 && percent <= 100) pauseAt[ai] = percent;
      else this.configProblems.push(`pauseAt.${ai} must be an integer from 1 to 100.`);
    }
    return pauseAt;
  }

  private readList(field: string, value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    if (value !== undefined) this.configProblems.push(`${field} must be an array.`);
    return [];
  }

  private readPaths(field: string, value: unknown, reserved: (id: string) => boolean = () => false): Map<string, string> {
    const paths = new Map<string, string>();
    for (const [index, raw] of this.readList(field, value).entries()) {
      if (!isRecord(raw) || !isSafeId(raw.id)) {
        this.configProblems.push(`${field}[${index}] must have a safe id.`);
      } else if (reserved(raw.id)) {
        this.configProblems.push(`${field}[${index}] has an id that Windows reserves: "${raw.id}".`);
      } else if (typeof raw.path !== 'string' || isBlank(raw.path)) {
        this.configProblems.push(`${field}[${index}] must have a nonblank path string.`);
      } else if (!path.isAbsolute(raw.path)) {
        this.configProblems.push(`${field}[${index}] must have an absolute path.`);
      } else if (paths.has(raw.id)) {
        this.configProblems.push(`${field}[${index}] has duplicate id "${raw.id}".`);
      } else {
        paths.set(raw.id, path.resolve(raw.path));
      }
    }
    return paths;
  }

  private readRepoGroups(value: unknown): Map<string, RepoGroup> {
    const groups = new Map<string, RepoGroup>();
    for (const [index, raw] of this.readList('repoGroups', value).entries()) {
      const field = `repoGroups[${index}]`;
      const { id, name, repoIds } = isRecord(raw) ? raw : {};
      if (!isSafeId(id)) {
        this.configProblems.push(`${field} must have a safe id.`);
      } else if (typeof name !== 'string' || isBlank(name)) {
        this.configProblems.push(`${field} must have a nonblank name string.`);
      } else if (!Array.isArray(repoIds) || repoIds.length === 0 || !repoIds.every((repoId) => typeof repoId === 'string')) {
        this.configProblems.push(`${field} must have a nonempty repoIds array of strings.`);
      } else if (new Set(repoIds).size < repoIds.length) {
        this.configProblems.push(`${field} lists the same repository twice.`);
      } else if (!repoIds.every((repoId) => this.repos.has(repoId))) {
        const unknown = repoIds.filter((repoId) => !this.repos.has(repoId));
        this.configProblems.push(`${field} lists repositories that are not in repos: ${unknown.join(', ')}.`);
      } else if (groups.has(id)) {
        this.configProblems.push(`${field} has duplicate id "${id}".`);
      } else {
        groups.set(id, { id, name: trimBlank(name), repoIds: [...repoIds] });
      }
    }
    return groups;
  }

  private readCommands(value: unknown, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Map<string, AllowedCommand> {
    const commands = new Map<string, AllowedCommand>();
    for (const [index, raw] of this.readList('commands', value).entries()) {
      const field = `commands[${index}]`;
      const { id, label, run, cwd, needsApprove, timeoutMs = 600000 } = isRecord(raw) ? raw : {};
      if (!isSafeId(id) || typeof label !== 'string' || isBlank(label)
        || !Array.isArray(run) || run.length === 0 || !Array.from(run).every((arg) => typeof arg === 'string')) {
        this.configProblems.push(`${field} must have a safe id, a label and a nonempty run array of strings.`);
      } else if (cwd !== 'worktree' && cwd !== 'repo') {
        this.configProblems.push(`${field} must have cwd worktree or repo.`);
      } else if (typeof needsApprove !== 'boolean') {
        this.configProblems.push(`${field}.needsApprove must be a boolean.`);
      } else if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3600000) {
        this.configProblems.push(`${field}.timeoutMs must be an integer from 1000 to 3600000.`);
      } else if (commands.has(id)) {
        this.configProblems.push(`${field} has duplicate id "${id}".`);
      } else if (needsShell(run[0], platform, env)) {
        this.configProblems.push(`${field}.run[0] needs a shell (.cmd or .bat); give an executable.`);
      } else {
        const unknown = unknownPlaceholder(run);
        if (unknown) this.configProblems.push(`${field}.run uses an unknown placeholder {${unknown}}.`);
        else commands.set(id, { id, label, run: [...run], cwd, needsApprove, timeoutMs });
      }
    }
    return commands;
  }

  aiDisabled(ai: Ai): boolean { return ai !== 'claude' && this.disabled.has(ai); }
  disabledAis(): SwitchableAi[] { return [...this.disabled]; }
  aiOn(ai: Ai): boolean { return this.combosFor(ai).length > 0; }

  comboAllowed(ai: Ai, model: string, effort: string): boolean {
    return this.comboProblem(ai, model, effort) === null;
  }

  comboProblem(ai: Ai, model: string, effort: string): string | null {
    if (!this.aiOn(ai)) return aiOffReason(ai);
    if (this.combosFor(ai).some((combo) => combo.model === model && combo.effort === effort)) return null;
    if (!this.models || this.models.view(ai).readAt === null) return `모델 목록을 아직 읽지 못해 ${model} ${effort}를 확인할 수 없음`;
    return this.models.has(ai, model, effort) ? null : `이 PC의 모델 목록에 없는 모델: ${model} ${effort}`;
  }

  combosFor(ai: Ai): ModelEffort[] {
    if (this.aiDisabled(ai)) return [];
    return this.combos.filter((combo) => combo.ai === ai).map(({ model, effort }) => ({ model, effort }));
  }

  defaultsFor(ai: Ai): ModelEffort | null {
    return this.combosFor(ai)[0] ?? null;
  }

  effortInModelName(_ai: Ai, model: string, effort: string): boolean {
    return model.endsWith(`-${effort}`);
  }

  repoPath(id: string): string | null { return this.repos.get(id) ?? null; }
  docDirPath(id: string): string | null { return this.docDirs.get(id) ?? null; }
  repoIds(): string[] { return [...this.repos.keys()]; }
  repoGroups(): RepoGroup[] { return [...this.groups.values()].map((group) => ({ ...group, repoIds: [...group.repoIds] })); }
  docDirIds(): string[] { return [...this.docDirs.keys()]; }
  command(id: string): AllowedCommand | null { return this.commands.get(id) ?? null; }
  commandList(): AllowedCommand[] { return [...this.commands.values()]; }

  // Counts the combos as written: turning every listed AI off is a choice to undo, not a missing setup.
  isEmpty(): boolean {
    return this.combos.length === 0 && this.repos.size === 0 && this.docDirs.size === 0;
  }

  allowFullAccess(): boolean { return this.fullAccess; }
  allowAiWork(): boolean { return this.aiWork; }
  pauseAt(): PauseAt { return { ...this.pausePercents }; }
  problems(): string[] { return [...this.configProblems]; }
}
