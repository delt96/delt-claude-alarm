import { roleLists } from './roles.js';
import type { Assignee, FlowRun, LimitBlock, LimitWait, RoleList, RoleOverride, StepState } from './types.js';

const sameRole = (a: Assignee, b: Assignee) => a.ai === b.ai && a.model === b.model && a.effort === b.effort;

export function sameRoles(a: RoleList, b: RoleList): boolean {
  return a.length === b.length && a.every((role, i) => sameRole(role, b[i]));
}

export function overrideFor(step: StepState | undefined, roles: RoleList): RoleOverride | undefined {
  return step?.overrides?.find((o) => sameRoles(o.roles, roles));
}

export function servingRoles(roles: RoleList, override?: RoleOverride): RoleList {
  if (override?.use) return [override.use];
  return override?.ignoreLimit ? roles.slice(0, 1) : roles;
}

export function putOverride(step: StepState, next: RoleOverride): void {
  step.overrides = [...(step.overrides ?? []).filter((o) => !sameRoles(o.roles, next.roles)), next];
}

// A choice the person made again since then has another time and stays.
export function dropIgnore(step: StepState, made: RoleOverride): void {
  const saved = overrideFor(step, made.roles);
  if (saved?.at !== made.at) return;
  if (saved.use) delete saved.ignoreLimit;
  else step.overrides = step.overrides!.filter((o) => o !== saved);
}

// Helper calls are side calls: a person's choice for the step never applies to them, even with the same list.
export const isSideList = (path: string): boolean => /^implement\.(helpers|askable)\[/.test(path);

function distinctBlocks(blocks: LimitBlock[]): LimitBlock[] {
  const kept: LimitBlock[] = [];
  for (const { roles, writes } of blocks) {
    const same = kept.find((b) => sameRoles(b.roles, roles));
    if (same) same.writes ||= writes;
    else kept.push({ roles, writes });
  }
  return kept;
}

const distinctParts = (texts: string[]) => [...new Set(texts.flatMap((text) => text.split(' / ')))].join(' / ');

export function mergeWaits(waits: LimitWait[]): LimitWait {
  const resets = waits.flatMap(({ resetsAt }) => (resetsAt === null ? [] : [resetsAt]));
  const blocked = distinctBlocks(waits.flatMap((wait) => wait.blocked ?? []));
  return {
    kind: 'limit_wait', ai: waits[0].ai,
    reason: distinctParts(waits.map(({ reason }) => reason)),
    threshold: distinctParts(waits.map(({ threshold }) => threshold)),
    resetsAt: resets.length > 0 ? Math.min(...resets) : null,
    ...(blocked.length > 0 && { blocked }),
  };
}

// null: the wait was saved without its lists and the step has more than one, so which of them is blocked is unknown.
export function waitLists(run: FlowRun, nodeId: string, pause: LimitWait): LimitBlock[] | null {
  if (pause.blocked) return pause.blocked;
  const lists = distinctBlocks(roleLists(run.definition).filter((list) => list.nodeId === nodeId && !isSideList(list.path)));
  return lists.length === 1 ? lists : null;
}
