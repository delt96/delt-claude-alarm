import { roleLists } from './roles.js';
import type { Assignee, FlowRun, LimitAuto, LimitBlock, LimitWait, Pause, RoleList, RoleOverride, StepState, TaskPause } from './types.js';

const AFTER_RESET_MS = 60_000;
const CHECK_GAP_MS = 5 * 60_000;
const MAX_CHECKS = 3;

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

// A fix and a loop call just the rest of a writing list, so a choice for that rest stands in for it.
export function servingEach(roles: RoleList, step: StepState | undefined): RoleList {
  const chosen = roles.map((_, i) => roles.slice(i)).filter((rest) => overrideFor(step, rest));
  if (chosen.length === 0) return roles;
  return [...roles.slice(0, -chosen[0].length), ...chosen.flatMap((rest) => servingRoles(rest, overrideFor(step, rest)))];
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

export const outOfChecks = (auto: LimitAuto): boolean => auto.checks >= MAX_CHECKS;

export function openWait(spot: { limitAuto?: LimitAuto }, wait: LimitWait): LimitWait {
  const auto = spot.limitAuto;
  if (auto && outOfChecks(auto)) auto.off = true;
  return { ...wait, autoResume: !auto?.off };
}

// When the stop being made began. A check that finds the limit still in the way makes a new stop but not a new wait.
export function sinceOf(spot: { limitSince?: number }, kind: string, now: number): number {
  if (kind === 'limit_wait') return (spot.limitSince ??= now);
  delete spot.limitSince;
  return now;
}

// 1.20.0 copied the wait of a task onto its step, without lists. A step waits for itself only once every task is merged.
export function isCopiedWait(step: StepState): boolean {
  return step.pause?.kind === 'limit_wait' && !step.pause.blocked && Object.values(step.tasks ?? {}).some(({ pause }) => pause?.kind === 'limit_wait');
}

export type DueWait = { nodeId: string; taskId?: string; visit: number; dueAt: number };

// The waits that end by themselves and when. Whatever else stops the step waits for a person, and so do its tasks.
export function dueWaits(run: FlowRun): DueWait[] {
  const step = run.finishedAt === undefined && run.current !== null ? run.steps[run.current] : undefined;
  if (!step) return [];
  const due = ({ pause, limitAuto }: { pause?: Pause | TaskPause; limitAuto?: LimitAuto }, taskId?: string): DueWait[] => {
    if (pause?.kind !== 'limit_wait' || pause.autoResume !== true || pause.resetsAt === null) return [];
    const dueAt = Math.max(pause.resetsAt + AFTER_RESET_MS, limitAuto?.lastAt === undefined ? 0 : limitAuto.lastAt + CHECK_GAP_MS);
    return [{ nodeId: step.nodeId, ...(taskId !== undefined && { taskId }), visit: pause.visit, dueAt }];
  };
  if (step.pause && !isCopiedWait(step)) return step.status === 'limit_wait' ? due(step) : [];
  if (step.status !== 'running' && step.status !== 'awaiting' && step.status !== 'limit_wait') return [];
  return Object.entries(step.tasks ?? {}).flatMap(([taskId, task]) => due(task, taskId));
}
