import { mainPath } from './definition.js';
import { finishOf, type FinishTitle } from './finish.js';
import { isUnjudged, repeatCount, roundOf } from './kept.js';
import { isCopiedWait, outOfChecks } from './limit-wait.js';
import { runRepos } from './run-repos.js';
import { planTasksOf, runsSideBySide } from './steps.js';
import { isBlank, trimBlank } from './text.js';
import type { FlowRun, LimitAuto, Pause, RunQuestion, RunStatus, StepKind, StepState, TaskPause } from './types.js';

const TITLE_MAX = 200;

export type StepFill = 'todo' | 'run' | 'wait' | 'done' | 'skip' | 'fail';

export interface FlowWait {
  /** Stays the same while it is the same wait: checking a limit again makes a new stop with a new visit, but not a new wait. */
  key: string;
  kind: Pause['kind'] | 'merge_conflict';
  nodeId: string;
  taskId?: string;
  /** When the run last changed, in runs saved before the start of a stop was recorded */
  since: number;
  /** failure only: a permission check refused it */
  permission?: true;
  /** job only */
  why?: Extract<Pause, { kind: 'job' }>['why'];
  /** These three are on a limit_wait only. */
  resetsAt?: number | null;
  auto?: boolean;
  autoOff?: true;
  /** On a conductor_ask only. taskId is the task to name in a step done in order; a parallel task is the taskId above. */
  ruling?: { visit: number; round: number; fresh: number; repeats: number; unjudged?: true; taskId?: string };
  /** On an approve only */
  approval?: { visit: number; artifactId: string; artifactVersion: number };
}

export interface FlowCard {
  id: string;
  rev: number;
  defId: string;
  defName: string;
  /** The first of repoIds */
  repoId: string;
  repoIds: string[];
  repoGroupName?: string;
  status: RunStatus;
  current: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  title: string;
  /** Not named `steps`: the page of 1.22.1 takes anything with `steps` for a whole run. */
  path: Array<{ id: string; label: string; phase?: string; kind: StepKind; fill: StepFill }>;
  waits: FlowWait[];
  judging?: true;
  tasks?: { done: number; total: number };
  /** The last question about the ended run */
  asked?: { id: string; status: RunQuestion['status'] };
  /** Only of a finished run with a push step. The rest of the summary comes with the run itself. */
  finish?: FinishTitle;
  shown: boolean;
}

type Spot = { pause?: Pause | TaskPause; limitAuto?: LimitAuto };
type Stop = { nodeId: string; taskId?: string; spot: Spot; pause: Pause | TaskPause };

export function titleOf(instruction: string): string {
  const line = instruction.split('\n').map((text) => trimBlank(text.replace(/^[#\s]+/, ''))).find((text) => !isBlank(text)) ?? '';
  return line.slice(0, TITLE_MAX).replace(/[\uD800-\uDBFF]$/, '');
}

function stopsOf(run: FlowRun, order: string[]): Stop[] {
  if (run.finishedAt !== undefined) return [];
  const steps = order.flatMap((id) => run.steps[id] ?? []);
  const own = steps.flatMap((step): Stop[] => (step.pause && !isCopiedWait(step) ? [{ nodeId: step.nodeId, spot: step, pause: step.pause }] : []));
  return [...own, ...steps.flatMap((step) => taskStops(run, step))];
}

function taskStops(run: FlowRun, { nodeId, tasks }: StepState): Stop[] {
  if (!tasks) return [];
  const ids = new Set([...planTasksOf(run, nodeId).map(({ id }) => id), ...Object.keys(tasks)]);
  return [...ids].flatMap((taskId) => {
    const spot = tasks[taskId];
    return spot?.pause ? [{ nodeId, taskId, spot, pause: spot.pause }] : [];
  });
}

function rulingOf(run: FlowRun, { nodeId, taskId }: Stop, pause: Extract<Stop['pause'], { kind: 'conductor_ask' }>): NonNullable<FlowWait['ruling']> {
  const inOrder = 'taskId' in pause ? pause.taskId : undefined;
  const repeats = repeatCount(pause.rulings);
  return {
    visit: pause.visit, round: roundOf(run, nodeId, taskId ?? inOrder), fresh: pause.findings.length - repeats, repeats,
    ...(isUnjudged(pause.rulings) && { unjudged: true as const }),
    ...(inOrder !== undefined && { taskId: inOrder }),
  };
}

function waitOf(run: FlowRun, stop: Stop): FlowWait {
  const { nodeId, taskId, spot, pause } = stop;
  const limit = pause.kind === 'limit_wait' ? pause : undefined;
  return {
    key: limit && pause.since !== undefined ? `limit:${nodeId}:${taskId ?? ''}:${pause.since}` : String(pause.visit),
    kind: pause.kind, nodeId, ...(taskId !== undefined && { taskId }),
    since: pause.since ?? run.updatedAt,
    ...(pause.kind === 'failure' && pause.permission && { permission: true as const }),
    ...(pause.kind === 'job' && { why: pause.why }),
    ...(pause.kind === 'conductor_ask' && { ruling: rulingOf(run, stop, pause) }),
    ...(pause.kind === 'approve' && { approval: { visit: pause.visit, artifactId: pause.artifactId, artifactVersion: pause.artifactVersion } }),
    ...(limit && {
      resetsAt: limit.resetsAt, auto: limit.autoResume === true,
      ...(limit.autoResume === false && spot.limitAuto && outOfChecks(spot.limitAuto) && { autoOff: true as const }),
    }),
  };
}

function fillOf(run: FlowRun, step: StepState | undefined, waits: FlowWait[]): StepFill {
  if (!step || step.status === 'pending') return 'todo';
  if (step.status === 'done') return 'done';
  if (step.status === 'skipped') return 'skip';
  if (run.finishedAt !== undefined) return step.status === 'failed' || step.status === 'aborted' ? 'fail' : 'todo';
  return waits.some(({ nodeId }) => nodeId === step.nodeId) ? 'wait' : 'run';
}

function taskCount(run: FlowRun): FlowCard['tasks'] {
  const node = run.definition.nodes.find(({ id }) => id === run.current);
  const step = node && run.steps[node.id];
  if (!step || node.kind !== 'implement' || node.implement?.mode === 'loop') return undefined;
  const tasks = planTasksOf(run, node.id);
  const done = runsSideBySide(run, node, tasks)
    ? Object.values(step.tasks ?? {}).filter(({ status }) => status === 'merged').length
    : step.tasksDone.length;
  return { done, total: tasks.length };
}

export function flowCard(run: FlowRun): FlowCard {
  const { id, rev, defId, defName, repoId, repoGroupName, status, current, createdAt, updatedAt, finishedAt } = run;
  const order = mainPath(run.definition);
  const stops = stopsOf(run, order);
  const waits = stops.filter(({ pause }) => !pause.judging).map((stop) => waitOf(run, stop));
  const tasks = taskCount(run);
  const asked = run.questions?.at(-1);
  const finish = finishOf(run)?.title;
  const beingMade = status === 'running' && run.worktree === undefined && finishedAt === undefined;
  return {
    id, rev, defId, defName, repoId, repoIds: runRepos(run).map((repo) => repo.repoId), ...(repoGroupName !== undefined && { repoGroupName }),
    status, current, createdAt, updatedAt, ...(finishedAt !== undefined && { finishedAt }),
    title: titleOf(run.instruction) || id,
    path: order.map((nodeId) => {
      const { label, phase, kind } = run.definition.nodes.find((node) => node.id === nodeId)!;
      return { id: nodeId, label, ...(phase !== undefined && { phase }), kind, fill: fillOf(run, run.steps[nodeId], waits) };
    }),
    waits,
    ...(waits.length === 0 && stops.length > 0 && { judging: true as const }),
    ...(tasks && { tasks }),
    ...(asked && { asked: { id: asked.id, status: asked.status } }),
    ...(finish && { finish }),
    shown: run.card === 'open' && !beingMade,
  };
}
