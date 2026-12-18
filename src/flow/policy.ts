import path from 'node:path';
import { isSafeId } from '../shared/control-protocol.js';
import type { FlowConfigInput } from '../shared/types.js';
import { isRecord } from '../shared/usage-limits.js';
import { isBlank } from './text.js';
import type { Ai } from './types.js';

type ModelEffort = { model: string; effort: string };

export class FlowPolicy {
  private readonly combos: Array<ModelEffort & { ai: Ai }> = [];
  private readonly repos: Map<string, string>;
  private readonly docDirs: Map<string, string>;
  private readonly fullAccess: boolean;
  private readonly configProblems: string[] = [];

  constructor(cfg: FlowConfigInput | undefined) {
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
    this.repos = this.readPaths('repos', cfg?.repos);
    this.docDirs = this.readPaths('docDirs', cfg?.docDirs);
    const fullAccess = cfg?.allowFullAccessImplement;
    this.fullAccess = fullAccess === undefined || fullAccess === true;
    if (fullAccess !== undefined && typeof fullAccess !== 'boolean') {
      this.configProblems.push('allowFullAccessImplement must be a boolean.');
    }
  }

  private readList(field: string, value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    if (value !== undefined) this.configProblems.push(`${field} must be an array.`);
    return [];
  }

  private readPaths(field: string, value: unknown): Map<string, string> {
    const paths = new Map<string, string>();
    for (const [index, raw] of this.readList(field, value).entries()) {
      if (!isRecord(raw) || !isSafeId(raw.id)) {
        this.configProblems.push(`${field}[${index}] must have a safe id.`);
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

  comboAllowed(ai: Ai, model: string, effort: string): boolean {
    return this.combos.some((combo) => combo.ai === ai && combo.model === model && combo.effort === effort);
  }

  combosFor(ai: Ai): ModelEffort[] {
    return this.combos.filter((combo) => combo.ai === ai).map(({ model, effort }) => ({ model, effort }));
  }

  defaultsFor(ai: Ai): ModelEffort | null {
    const combo = this.combos.find((combo) => combo.ai === ai);
    return combo ? { model: combo.model, effort: combo.effort } : null;
  }

  effortInModelName(_ai: Ai, model: string, effort: string): boolean {
    return model.endsWith(`-${effort}`);
  }

  repoPath(id: string): string | null { return this.repos.get(id) ?? null; }
  docDirPath(id: string): string | null { return this.docDirs.get(id) ?? null; }
  repoIds(): string[] { return [...this.repos.keys()]; }
  docDirIds(): string[] { return [...this.docDirs.keys()]; }

  isEmpty(): boolean {
    return this.combos.length === 0 && this.repos.size === 0 && this.docDirs.size === 0;
  }

  allowFullAccess(): boolean { return this.fullAccess; }
  problems(): string[] { return [...this.configProblems]; }
}
