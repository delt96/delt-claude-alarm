import path from 'node:path';
import { ConfigFileError } from '../shared/config.js';
import { isRecord } from '../shared/usage-limits.js';
import { FlowPolicy, type RepoGroup, type SwitchableAi } from './policy.js';
import { isReservedName } from './run-repos.js';
import { trimBlank } from './text.js';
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

function listOf(flow: Record<string, unknown>, key: 'combos' | 'repos' | 'repoGroups'): unknown[] {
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
  // Ids become folder names side by side, and Windows does not tell BE from be.
  const used = new Set([...taken].map((entry) => entry.toLowerCase()));
  let id = base;
  for (let n = 2; used.has(id.toLowerCase()) || isReservedName(id); n++) id = `${base}-${n}`;
  return id;
}

function idsIn(list: unknown[]): Set<string> {
  return new Set(list.flatMap((entry) => (isRecord(entry) && typeof entry.id === 'string' ? [entry.id] : [])));
}

export function addRepo(flow: Record<string, unknown>, root: string): string {
  const repos = listOf(flow, 'repos');
  // Entries the policy refuses count too: a new entry with the id of one of them would clash once it is fixed.
  const id = repoIdFor(root, idsIn(repos));
  repos.push({ id, path: root });
  return id;
}

/**
 * Also takes the repository out of the groups in use, and drops a group that this leaves empty.
 * `root` is the path FlowPolicy uses for the id, which is how the entry in use is told from the ones it refuses.
 */
export function removeRepo(flow: Record<string, unknown>, id: string, root: string): boolean {
  if (!Array.isArray(flow.repos)) return false;
  const index = flow.repos.findIndex((entry) => isRecord(entry) && entry.id === id && typeof entry.path === 'string'
    && path.isAbsolute(entry.path) && path.resolve(entry.path) === root);
  if (index < 0) return false;
  // Read before the removal: without the repository the policy refuses every group that lists it.
  const groups = new FlowPolicy(flow).repoGroups().filter((group) => group.repoIds.includes(id));
  flow.repos.splice(index, 1);
  for (const group of groups) {
    const repoIds = group.repoIds.filter((repoId) => repoId !== id);
    if (repoIds.length > 0) updateRepoGroup(flow, group, { name: group.name, repoIds });
    else removeRepoGroup(flow, group);
  }
  return true;
}

export function addRepoGroup(flow: Record<string, unknown>, group: Omit<RepoGroup, 'id'>): string {
  const groups = listOf(flow, 'repoGroups');
  const taken = idsIn(groups);
  let n = 1;
  while (taken.has(`group-${n}`)) n++;
  const id = `group-${n}`;
  groups.push({ id, name: group.name, repoIds: [...group.repoIds] });
  return id;
}

// Several entries can share an id. The first one with the same content is the one FlowPolicy uses: it would refuse a copy only for coming later.
function groupIndex(groups: unknown[], group: RepoGroup): number {
  return groups.findIndex((entry) => isRecord(entry) && entry.id === group.id
    && typeof entry.name === 'string' && trimBlank(entry.name) === group.name
    && Array.isArray(entry.repoIds) && entry.repoIds.length === group.repoIds.length
    && entry.repoIds.every((repoId, i) => repoId === group.repoIds[i]));
}

/** `current` is the group as FlowPolicy reads it. */
export function updateRepoGroup(flow: Record<string, unknown>, current: RepoGroup, next: Omit<RepoGroup, 'id'>): boolean {
  const groups = listOf(flow, 'repoGroups');
  const index = groupIndex(groups, current);
  if (index < 0) return false;
  groups[index] = { ...groups[index] as Record<string, unknown>, name: next.name, repoIds: [...next.repoIds] };
  return true;
}

/** `current` is the group as FlowPolicy reads it. */
export function removeRepoGroup(flow: Record<string, unknown>, current: RepoGroup): boolean {
  const groups = listOf(flow, 'repoGroups');
  const index = groupIndex(groups, current);
  if (index < 0) return false;
  groups.splice(index, 1);
  return true;
}
