import { effectiveDeps, filesOverlap } from './tasks.js';
import type { PlanTask, StepState, StrayAnswer, TaskState } from './types.js';

export const DEFAULT_MAX_PARALLEL = 3;

const ACTIVE = new Set(['running', 'reviewing', 'merge_wait']);
const QUEUED: Pick<TaskState, 'status' | 'pause'> = { status: 'queued' };

function conflicts(a: PlanTask, b: PlanTask): boolean {
  return a.repoId === b.repoId && filesOverlap(a.files, b.files);
}

type AnswersAndPauses = Pick<StepState, 'pause' | 'tasks' | 'strayAnswers'>;

/**
 * The repositories with changes a person still has to look at, or whose answer is not carried out yet. Nothing is merged into
 * them, no new task starts there and nobody is asked about them again.
 */
export function heldRepos({ pause, tasks = {}, strayAnswers = [] }: AnswersAndPauses): ReadonlySet<string> {
  const open = [pause, ...Object.values(tasks).map((task) => task.pause)].flatMap((stop) => (stop?.kind === 'stray_changes' ? stop.repos : []));
  return new Set([...open, ...strayAnswers].map(({ repoId }) => repoId));
}

/** The answers the step can carry out now. One whose task has stopped for another reason waits for that to be tried again. */
export function openAnswers({ tasks = {}, strayAnswers = [] }: AnswersAndPauses): StrayAnswer[] {
  return strayAnswers.filter(({ taskId }) => taskId === undefined || !tasks[taskId]?.pause);
}

// A task on its way goes on up to its merge. One that is built over after a conflict begins from the run branch again.
const isNew = ({ worktree, rework }: Partial<TaskState>) => worktree === undefined || (rework !== undefined && rework.keptBranch === undefined);

export function pickStartable(
  tasks: PlanTask[],
  states: Record<string, TaskState>,
  maxParallel: number,
  opts: { includeLimited: boolean; held?: ReadonlySet<string> },
): string[] {
  const deps = effectiveDeps(tasks);
  const busy = tasks.filter(task => {
    const status = states[task.id]?.status;
    return status === 'running' || status === 'reviewing';
  }).length;
  const picked: PlanTask[] = [];

  for (const task of tasks) {
    if (busy + picked.length >= maxParallel) break;
    const state = states[task.id] ?? QUEUED;
    const { status, pause } = state;
    if (status !== 'queued' && !(opts.includeLimited && pause?.kind === 'limit_wait' && pause.autoResume === true)) continue;
    if (task.repoId !== undefined && opts.held?.has(task.repoId) && isNew(state)) continue;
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
  held?: ReadonlySet<string>,
): 'done' | 'awaiting' | 'limit_wait' | null {
  const statuses = tasks.map(task => {
    const status = states[task.id]?.status ?? 'queued';
    // Held back from its merge, it waits for the same answer as the task that stopped.
    return status === 'merge_wait' && task.repoId !== undefined && held?.has(task.repoId) ? 'awaiting' : status;
  });
  if (statuses.every(status => status === 'merged')) return 'done';
  if (statuses.some(status => ACTIVE.has(status))) return null;
  if (pickStartable(tasks, states, maxParallel, { includeLimited: false, held }).length > 0) return null;
  if (statuses.some(status => status === 'awaiting' || status === 'failed')) return 'awaiting';
  if (statuses.includes('limit_wait')) return 'limit_wait';
  return 'awaiting';
}

/** idleStatus of a whole step, null also while an answer of a person is still to be carried out */
export function stepIdle(step: AnswersAndPauses, tasks: PlanTask[], maxParallel: number): ReturnType<typeof idleStatus> {
  return openAnswers(step).length > 0 ? null : idleStatus(tasks, step.tasks ?? {}, maxParallel, heldRepos(step));
}
