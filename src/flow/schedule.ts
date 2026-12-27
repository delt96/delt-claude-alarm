import { effectiveDeps, filesOverlap } from './tasks.js';
import type { PlanTask, TaskState } from './types.js';

export const DEFAULT_MAX_PARALLEL = 3;

const ACTIVE = new Set(['running', 'reviewing', 'merge_wait']);
const QUEUED: Pick<TaskState, 'status' | 'pause'> = { status: 'queued' };

function conflicts(a: PlanTask, b: PlanTask): boolean {
  return a.repoId === b.repoId && filesOverlap(a.files, b.files);
}

export function pickStartable(
  tasks: PlanTask[],
  states: Record<string, TaskState>,
  maxParallel: number,
  opts: { includeLimited: boolean },
): string[] {
  const deps = effectiveDeps(tasks);
  const busy = tasks.filter(task => {
    const status = states[task.id]?.status;
    return status === 'running' || status === 'reviewing';
  }).length;
  const picked: PlanTask[] = [];

  for (const task of tasks) {
    if (busy + picked.length >= maxParallel) break;
    const { status, pause } = states[task.id] ?? QUEUED;
    if (status !== 'queued' && !(opts.includeLimited && pause?.kind === 'limit_wait' && pause.autoResume === true)) continue;
    if (!(deps.get(task.id) ?? []).every(id => states[id]?.status === 'merged')) continue;
    const blocked = tasks.some(other => {
      if (other.id === task.id) return false;
      const state = states[other.id];
      if (!state || state.status === 'merged') return false;
      if (state.worktree === undefined && !ACTIVE.has(state.status)) return false;
      return conflicts(task, other);
    });
    if (blocked) continue;
    if (picked.some(other => conflicts(task, other))) continue;
    picked.push(task);
  }
  return picked.map(task => task.id);
}

export function idleStatus(
  tasks: PlanTask[],
  states: Record<string, TaskState>,
  maxParallel: number,
): 'done' | 'awaiting' | 'limit_wait' | null {
  const statuses = tasks.map(task => states[task.id]?.status ?? 'queued');
  if (statuses.every(status => status === 'merged')) return 'done';
  if (statuses.some(status => ACTIVE.has(status))) return null;
  if (pickStartable(tasks, states, maxParallel, { includeLimited: false }).length > 0) return null;
  if (statuses.some(status => status === 'awaiting' || status === 'failed')) return 'awaiting';
  if (statuses.includes('limit_wait')) return 'limit_wait';
  return 'awaiting';
}
