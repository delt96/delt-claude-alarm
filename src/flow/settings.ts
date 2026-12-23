import path from 'node:path';
import { ConfigFileError } from '../shared/config.js';
import { isRecord } from '../shared/usage-limits.js';
import { FlowPolicy, type SwitchableAi } from './policy.js';
import type { Ai, PauseAt } from './types.js';

export const DEFAULT_COMBOS: ReadonlyArray<{ ai: Ai; model: string; effort: string }> = [
  { ai: 'claude', model: 'opus', effort: 'high' },
  { ai: 'claude', model: 'sonnet', effort: 'high' },
  { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
  { ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' },
];

export function defaultFlowConfig(docDir: string): Record<string, unknown> {
  return {
    enabled: true,
    combos: DEFAULT_COMBOS.map((combo) => ({ ...combo })),
    repos: [],
    docDirs: [{ id: 'flow-docs', path: docDir }],
    // A block without this key counts as allowed, so the default has to say no.
    allowFullAccessImplement: false,
  };
}

function listOf(flow: Record<string, unknown>, key: 'combos' | 'repos'): unknown[] {
  const list = flow[key] === undefined ? [] : flow[key];
  if (!Array.isArray(list)) throw new ConfigFileError(`flow.${key} in config.json must be an array`);
  flow[key] = list;
  return list;
}

export function setAiEnabled(flow: Record<string, unknown>, ai: SwitchableAi, on: boolean): void {
  const disabled: unknown[] = Array.isArray(flow.disabledAis) ? flow.disabledAis : [];
  if (!on) {
    flow.disabledAis = disabled.includes(ai) ? disabled : [...disabled, ai];
    return;
  }
  if (flow.disabledAis !== undefined) flow.disabledAis = disabled.filter((entry) => entry !== ai);
  if (new FlowPolicy(flow).combosFor(ai).length > 0) return;
  listOf(flow, 'combos').push(...DEFAULT_COMBOS.filter((combo) => combo.ai === ai).map((combo) => ({ ...combo })));
}

export function setPauseAt(flow: Record<string, unknown>, at: PauseAt): void {
  flow.pauseAt = { ...at };
}

export function repoIdFor(root: string, taken: ReadonlySet<string>): string {
  const base = path.basename(root).replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 100) || 'repo';
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

export function addRepo(flow: Record<string, unknown>, root: string): string {
  const repos = listOf(flow, 'repos');
  // Entries the policy refuses count too: a new entry with the id of one of them would clash once it is fixed.
  const taken = new Set(repos.flatMap((entry) => (isRecord(entry) && typeof entry.id === 'string' ? [entry.id] : [])));
  const id = repoIdFor(root, taken);
  repos.push({ id, path: root });
  return id;
}

/** `root` is the path FlowPolicy uses for the id, which is how the entry in use is told from the ones it refuses. */
export function removeRepo(flow: Record<string, unknown>, id: string, root: string): boolean {
  if (!Array.isArray(flow.repos)) return false;
  const index = flow.repos.findIndex((entry) => isRecord(entry) && entry.id === id && typeof entry.path === 'string'
    && path.isAbsolute(entry.path) && path.resolve(entry.path) === root);
  if (index < 0) return false;
  flow.repos.splice(index, 1);
  return true;
}
