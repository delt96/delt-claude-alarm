import { logger } from '../shared/logger.js';
import { openWait, sameRoles, sinceOf } from './limit-wait.js';
import { taskReviewOf } from './roles.js';
import { DEFAULT_MAX_PARALLEL, idleStatus, pickStartable } from './schedule.js';
import {
  BRIEF_HEAD, REVIEW_DIFF_LIMIT, STALE, commitAttempt, fail, folderSection, implementRoles, join, messageOf, notCompleted, reviewTask, sameThread, short,
  taskBriefNote, taskHelperNotes, taskSection, taskTier, waitOrFailure,
  type DistributiveOmit, type PauseBody, type Place, type StepContext, type StepOutcome,
} from './steps.js';
import type { Attempt, LimitWait, PlanTask, RoleOverride, StepState, TaskPause, TaskState } from './types.js';

type TaskPauseBody = DistributiveOmit<TaskPause, 'visit'>;

const unended = (a: Attempt) => a.termination === 'running' || a.termination === 'unconfirmed' || a.termination === 'abandoned';

// A task's own unconfirmed calls and recorded reason hold back that task only, never the step or the other tasks.
export function taskRetryBlock(step: StepState, taskId: string, liveSide?: ReadonlySet<string>): string | null {
  const open = step.attempts.filter((a) => a.lane === taskId && unended(a) && !liveSide?.has(a.id)).map((a) => `호출 ${a.no}`);
  const reason = step.tasks?.[taskId]?.retryBlockedReason;
  if (open.length > 0) return `작업 ${taskId}의 이전 AI 호출 종료를 확인하지 못함(${open.join(', ')})${reason ? `: ${reason}` : ''}`;
  return reason ?? null;
}

// Told by the time of a choice, not its content: an ignoreLimit that ran out is dropped without anyone choosing again.
function chosenSince(before: RoleOverride[], step: StepState, wait: LimitWait): boolean {
  return (step.overrides ?? []).some((o) => !before.some(({ at }) => at === o.at) && wait.blocked?.some(({ roles }) => sameRoles(roles, o.roles)));
}

function taskStates(ctx: StepContext): Record<string, TaskState> {
  return ctx.run().steps[ctx.node.id].tasks ?? {};
}

function asTaskPause(body: PauseBody): { status: TaskState['status']; pause: TaskPauseBody } {
  switch (body.kind) {
    case 'limit_wait':
      return { status: 'limit_wait', pause: body };
    case 'review_exhausted':
      return { status: 'awaiting', pause: { kind: 'review_exhausted', findings: body.findings, reworkCount: body.reworkCount, maxRework: body.maxRework } };
    case 'conductor_ask':
      return { status: 'awaiting', pause: { kind: 'conductor_ask', findings: body.findings, rulings: body.rulings, summary: body.summary } };
    case 'failure':
      return { status: 'failed', pause: body };
    default:
      return { status: 'failed', pause: { kind: 'failure', error: `작업이 예상하지 못한 정지로 멈춤: ${body.kind}` } };
  }
}

function pauseTask(ctx: StepContext, taskId: string, status: TaskState['status'], pause: TaskPauseBody): boolean {
  const paused = ctx.progress((s, r) => {
    const t = s.tasks![taskId];
    t.status = status;
    r.pauseSeq += 1;
    t.pause = { ...(pause.kind === 'limit_wait' ? openWait(t, pause) : pause), visit: r.pauseSeq, since: sinceOf(t, pause.kind, ctx.now()) } as TaskPause;
  });
  if (paused) ctx.pausedTask(taskId);
  return paused;
}

function recordMerged(s: StepState, taskId: string, at: number, mergeCommit: string | null): void {
  const t = s.tasks![taskId];
  t.status = 'merged';
  if (mergeCommit) t.mergeCommit = mergeCommit;
  else t.empty = true;
  delete t.worktree;
  delete t.branch;
  delete t.stage;
  if (!s.tasksDone.includes(taskId)) s.tasksDone.push(taskId);
  (s.taskEvents ??= []).push(mergeCommit
    ? { at, taskId, kind: 'merged', detail: short(mergeCommit) }
    : { at, taskId, kind: 'merged_empty', detail: '' });
}

async function reworkSection(ctx: StepContext, rework: NonNullable<TaskState['rework']>, worktree: string): Promise<string> {
  const { files, keptBranch, keptBase } = rework;
  if (keptBranch === undefined) return '';
  let diff = '';
  if (keptBase !== undefined) {
    try {
      diff = await ctx.wt.diffRange(worktree, keptBase, keptBranch, REVIEW_DIFF_LIMIT + 1);
    } catch (err) {
      diff = `(앞선 변경을 읽지 못함: ${messageOf(err)})`;
    }
  }
  const cut = diff.length > REVIEW_DIFF_LIMIT ? `${diff.slice(0, REVIEW_DIFF_LIMIT)}\n… (나머지는 위 명령으로 확인)` : diff;
  return join([
    [
      '# 합치기 충돌 뒤 다시 하기',
      '이 작업의 앞선 결과는 실행 브랜치에 합칠 때 충돌해 합치지 않았다. 이미 합쳐진 다른 작업 위에서 이 작업을 다시 한다.',
      `충돌 파일: ${files.join(', ')}`,
      `앞선 결과를 남긴 브랜치: ${keptBranch}`,
      keptBase !== undefined ? `앞선 변경은 git diff ${keptBase}..${keptBranch} 로 볼 수 있다.` : '',
    ].filter((line) => line !== '').join('\n'),
    keptBase !== undefined ? `## 앞선 변경\n${cut || '(변경 없음)'}` : '',
  ]);
}

// A task sent back after a merge conflict keeps its old branch and starts over in a new worktree on a new thread.
async function keepOldBranch(ctx: StepContext, task: PlanTask): Promise<StepOutcome | null> {
  const state = taskStates(ctx)[task.id];
  if (state.rework === undefined || state.rework.keptBranch !== undefined || state.worktree === undefined) return null;
  if (!ctx.alive()) return STALE;
  let kept: string;
  try {
    kept = await ctx.wt.keepTaskBranch(ctx.repoPath, ctx.runId, task.id, state.conflictRounds);
  } catch (err) {
    return fail(`작업 ${task.id}의 앞선 브랜치를 남기지 못함: ${messageOf(err)}`);
  }
  const keptBase = state.headBefore;
  return ctx.progress((s) => {
    const t = s.tasks![task.id];
    t.keptBranches.push(kept);
    t.rework = { files: t.rework!.files, keptBranch: kept, ...(keptBase !== undefined && { keptBase }) };
    delete t.worktree;
    delete t.branch;
    delete t.headBefore;
    delete t.stage;
  }) ? null : STALE;
}

async function runTask(ctx: StepContext, tasks: PlanTask[], task: PlanTask, context: string): Promise<StepOutcome | null> {
  const node = ctx.node;
  const tier = await taskTier(ctx, tasks, task);
  const roles = implementRoles(node, tier);
  const kept = await keepOldBranch(ctx, task);
  if (kept) return kept;
  let state = taskStates(ctx)[task.id];
  if (state.worktree === undefined || state.headBefore === undefined) {
    const limited = await ctx.checkLimit(roles, 'implement');
    if (limited) return { type: 'pause', pause: limited };
    let head: string;
    let made: { worktree: string; branch: string };
    if (!ctx.alive()) return STALE;
    try {
      head = await ctx.wt.headOf(ctx.worktree);
      if (!ctx.alive()) return STALE;
      made = await ctx.wt.createTaskWorktree(ctx.repoPath, ctx.runId, task.id, head);
    } catch (err) {
      return fail(`작업 ${task.id}의 worktree를 만들지 못함: ${messageOf(err)}`);
    }
    if (!ctx.progress((s) => {
      const t = s.tasks![task.id];
      t.worktree = made.worktree;
      t.branch = made.branch;
      t.headBefore = head;
      t.stage = 'implement';
    })) return STALE;
    state = taskStates(ctx)[task.id];
  }
  const place: Place = { worktree: state.worktree!, lane: task.id };
  const headBefore = state.headBefore!;

  if (state.stage !== 'review') {
    const message = `flow: ${task.id} ${task.title}`;
    const rework = state.rework ? await reworkSection(ctx, state.rework, place.worktree) : '';
    const note = await taskBriefNote(ctx, tasks, task, task.id);
    const help = await taskHelperNotes(ctx, tasks, task, place);
    if (help === null) return STALE;
    const c = await ctx.callAgent({
      roles, limitKind: 'implement', tier: tier ?? undefined,
      brief: join([BRIEF_HEAD.implement, context, folderSection(task), taskSection(task), rework, note, help]), writes: true,
      taskId: task.id, headBefore, cwd: place.worktree, lane: task.id,
      threadRef: sameThread(ctx.run().steps[node.id], task.id), keepThread: true, commitMessage: message, role: 'implement', withAsk: true,
    });
    const bad = notCompleted(c);
    if (bad || c.type !== 'ok') return bad ?? STALE;
    const committed = await commitAttempt(ctx, c.attemptId, message, place);
    if (committed) return committed;
  }
  if (taskReviewOf(node.implement)) {
    if (!ctx.progress((s) => {
      const t = s.tasks![task.id];
      t.status = 'reviewing';
      t.stage = 'review';
    })) return STALE;
    const reviewed = await reviewTask(ctx, task, headBefore, place);
    if (reviewed) return reviewed;
  }
  return ctx.progress((s) => {
    const t = s.tasks![task.id];
    t.status = 'merge_wait';
    delete t.stage;
  }) ? null : STALE;
}

async function removeTaskWorktree(ctx: StepContext, taskId: string): Promise<void> {
  try {
    await ctx.wt.removeTaskWorktree(ctx.repoPath, ctx.runId, taskId);
  } catch (err) {
    // The merge is recorded already; the run cleanup removes a task worktree left behind.
    logger.warn(`flow could not remove the worktree of ${ctx.runId} ${taskId}: ${messageOf(err)}`);
  }
}

async function mergeOne(ctx: StepContext, task: PlanTask): Promise<StepOutcome | null> {
  if (!ctx.alive()) return STALE;
  const state = taskStates(ctx)[task.id];
  if (state.status !== 'merge_wait') return null;
  const failed = (what: string, err: unknown) =>
    (pauseTask(ctx, task.id, 'failed', { kind: 'failure', error: `작업 ${task.id} ${what}: ${messageOf(err)}` }) ? null : STALE);
  let commits: Array<{ hash: string; subject: string }>;
  try {
    commits = await ctx.wt.commitsSince(state.worktree!, state.headBefore!);
  } catch (err) {
    return failed('합치기 전 커밋을 읽지 못함', err);
  }
  if (commits.length === 0) {
    if (!ctx.progress((s) => recordMerged(s, task.id, ctx.now(), null))) return STALE;
    await removeTaskWorktree(ctx, task.id);
    return null;
  }
  let merged: Awaited<ReturnType<StepContext['wt']['mergeTask']>>;
  try {
    // A conflict whose merge --abort failed leaves MERGE_HEAD, which would make this merge fail as a non-conflict.
    await ctx.wt.abortLeftoverMerge(ctx.worktree);
    merged = await ctx.wt.mergeTask(ctx.worktree, state.branch!, `Merge ${task.id}: ${task.title}`);
  } catch (err) {
    return failed('합치기 실패', err);
  }
  if (!merged.ok) {
    const files = merged.files;
    const paused = ctx.progress((s, r) => {
      const t = s.tasks![task.id];
      t.status = 'awaiting';
      r.pauseSeq += 1;
      t.pause = { kind: 'merge_conflict', files, visit: r.pauseSeq, since: sinceOf(t, 'merge_conflict', ctx.now()) };
      (s.taskEvents ??= []).push({ at: ctx.now(), taskId: task.id, kind: 'conflict', detail: files.join(', ') });
    });
    if (paused) ctx.pausedTask(task.id);
    return paused ? null : STALE;
  }
  const commit = merged.commit;
  if (!ctx.progress((s) => recordMerged(s, task.id, ctx.now(), commit))) return STALE;
  await removeTaskWorktree(ctx, task.id);
  return null;
}

async function recoverActive(ctx: StepContext, task: PlanTask): Promise<StepOutcome | null> {
  const step = ctx.run().steps[ctx.node.id];
  const state = step.tasks![task.id];
  const failed = (error: string) => (pauseTask(ctx, task.id, 'failed', { kind: 'failure', error }) ? null : STALE);
  const blocked = taskRetryBlock(step, task.id, ctx.liveSideIds());
  if (blocked) return failed(blocked);
  const pending = step.attempts.find((a) => a.lane === task.id && a.pendingCommit !== undefined);
  if (pending && state.worktree !== undefined) {
    if (!ctx.progress((s) => {
      s.currentAttemptIds = [...(s.currentAttemptIds ?? []).filter((id) => id !== pending.id), pending.id];
    })) return STALE;
    const committed = await commitAttempt(ctx, pending.id, pending.pendingCommit!, { worktree: state.worktree, lane: task.id });
    if (committed) return committed.type === 'fail' ? failed(committed.error) : STALE;
    return ctx.progress((s) => {
      const t = s.tasks![task.id];
      t.status = 'queued';
      t.stage = 'review';
      s.currentAttemptIds = (s.currentAttemptIds ?? []).filter((id) => id !== pending.id);
    }) ? null : STALE;
  }
  // keepOldBranch still has to move the old branch away (again, if a death cut it short), so its worktree stays.
  const keepPending = state.rework !== undefined && state.rework.keptBranch === undefined && state.worktree !== undefined;
  if (state.status === 'reviewing' || keepPending) {
    return ctx.progress((s) => {
      const t = s.tasks![task.id];
      t.status = 'queued';
      if (state.status === 'reviewing') t.stage = 'review';
    }) ? null : STALE;
  }
  // Commits on the task branch are kept: settled ones from a finished implement call go on to review, and any others
  // (the AI's own, from a cut call) stay under a new implement call in the same worktree.
  let head: string | undefined;
  if (state.worktree !== undefined && state.headBefore !== undefined) {
    try {
      head = await ctx.wt.headOf(state.worktree);
    } catch (err) {
      // Removing the worktree deletes its branch, so a HEAD we cannot read could hold commits that would be lost.
      return failed(`작업 ${task.id}의 worktree HEAD를 읽지 못함: ${messageOf(err)}`);
    }
  }
  if (head !== undefined && head !== state.headBefore) {
    const built = step.attempts.some((a) => a.lane === task.id && a.outcome === 'completed'
      && a.checkpoint.headBefore === state.headBefore && a.checkpoint.commits.length > 0);
    return ctx.progress((s) => {
      const t = s.tasks![task.id];
      t.status = 'queued';
      if (built) t.stage = 'review';
    }) ? null : STALE;
  }
  // Removed by location, not by the recorded path: a death between making the worktree and recording it leaves one unrecorded.
  try {
    await ctx.wt.removeTaskWorktree(ctx.repoPath, ctx.runId, task.id);
  } catch (err) {
    return failed(`작업 ${task.id}의 남은 worktree를 지우지 못함: ${messageOf(err)}`);
  }
  return ctx.progress((s) => {
    const t = s.tasks![task.id];
    t.status = 'queued';
    delete t.worktree;
    delete t.branch;
    delete t.headBefore;
    delete t.stage;
    for (const a of s.attempts) if (a.lane === task.id) delete a.pendingCommit;
  }) ? null : STALE;
}

async function recoverMerge(ctx: StepContext, task: PlanTask): Promise<StepOutcome | null> {
  const state = taskStates(ctx)[task.id];
  if (state.worktree === undefined || state.headBefore === undefined) return null;
  let commit: string | null;
  try {
    const tip = await ctx.wt.headOf(state.worktree);
    if (!(await ctx.wt.isAncestor(ctx.worktree, tip, 'HEAD'))) return null;
    commit = await ctx.wt.mergeCommitOf(ctx.worktree, tip, state.headBefore);
  } catch (err) {
    // Merging again without knowing could record an "already up to date" HEAD as this task's merge commit.
    return pauseTask(ctx, task.id, 'failed', { kind: 'failure', error: `작업 ${task.id}이 이미 합쳐졌는지 확인하지 못함: ${messageOf(err)}` }) ? null : STALE;
  }
  if (!ctx.progress((s) => recordMerged(s, task.id, ctx.now(), commit))) return STALE;
  await removeTaskWorktree(ctx, task.id);
  return null;
}

// Runs on re-entry before any task starts. No task of this step runs then, so each one is put back by its recorded state.
async function recoverTasks(ctx: StepContext, tasks: PlanTask[]): Promise<StepOutcome | null> {
  if (!ctx.alive()) return STALE;
  try {
    await ctx.wt.abortLeftoverMerge(ctx.worktree);
  } catch (err) {
    return fail(`실행 worktree에 남은 합치기를 되돌리지 못함: ${messageOf(err)}`);
  }
  for (const task of tasks) {
    if (!ctx.alive()) return STALE;
    const status = taskStates(ctx)[task.id].status;
    const out = status === 'running' || status === 'reviewing' ? await recoverActive(ctx, task)
      : status === 'merge_wait' ? await recoverMerge(ctx, task) : null;
    if (out) return out;
  }
  return null;
}

// Runs the plan's tasks in their own worktrees, at most maxParallel at once, and merges each finished task
// into the run worktree one at a time. null: every task is merged.
export async function runParallel(ctx: StepContext, tasks: PlanTask[], context: string): Promise<StepOutcome | null> {
  const max = ctx.node.implement?.maxParallel ?? DEFAULT_MAX_PARALLEL;
  const retries = ctx.node.onFail?.mode === 'retry' ? ctx.node.onFail.times : 0;
  const byId = new Map(tasks.map((task) => [task.id, task]));

  if (!ctx.progress((s) => {
    const all = (s.tasks ??= {});
    for (const task of tasks) all[task.id] ??= { status: 'queued', failures: 0, conflictRounds: 0, keptBranches: [] };
  })) return STALE;
  const mergedCount = () => Object.values(taskStates(ctx)).filter(({ status }) => status === 'merged').length;
  const mergedBefore = mergedCount();
  if (!ctx.fresh) {
    const recovered = await recoverTasks(ctx, tasks);
    if (recovered) return recovered;
  }

  const running = new Map<string, Promise<void>>();
  const queue: string[] = [];
  let stale = false;
  let crash: { error: unknown } | undefined;
  let ending = false;
  // A re-entry alone does not turn it on: a decision on one task must leave the waits of the others as they are.
  // Recovery can find a task merged already, and that task never reaches the merge below.
  let includeLimited = mergedCount() > mergedBefore;

  const finish = (task: PlanTask, result: StepOutcome | null, choices: RoleOverride[]) => {
    if (ending) return;
    if (result === null) {
      queue.push(task.id);
      includeLimited = true;
      return;
    }
    if (result.type === 'stale') {
      stale = true;
      return;
    }
    const step = ctx.run().steps[ctx.node.id];
    // A call whose end is unconfirmed may still be writing in the task worktree: a new call there must wait for a person.
    const blocked = taskRetryBlock(step, task.id, ctx.liveSideIds());
    if (result.type === 'pause') {
      const stop = waitOrFailure(result.pause, blocked);
      // A person may have chosen for this list on another task while this one still ran: that choice frees only tasks that wait already.
      if (stop.kind === 'limit_wait' && chosenSince(choices, step, stop)) {
        if (!ctx.progress((s) => { s.tasks![task.id].status = 'queued'; })) stale = true;
        return;
      }
      const { status, pause } = asTaskPause(stop);
      if (!pauseTask(ctx, task.id, status, pause)) stale = true;
      else if (status !== 'limit_wait') includeLimited = true;
      return;
    }
    const failure = result.type === 'fail' ? result.error : `작업 ${task.id}: 예상하지 못한 결과(${result.type})`;
    const error = blocked ? `${failure}\n${blocked}` : failure;
    const retry = !blocked && taskStates(ctx)[task.id].failures < retries;
    const recorded = retry
      ? ctx.progress((s) => {
        const t = s.tasks![task.id];
        t.failures += 1;
        t.status = 'queued';
      })
      : pauseTask(ctx, task.id, 'failed', { kind: 'failure', error });
    if (!recorded) stale = true;
    else includeLimited = true;
  };

  const start = (task: PlanTask): boolean => {
    if (!ctx.progress((s) => {
      const t = s.tasks![task.id];
      t.status = t.stage === 'review' ? 'reviewing' : 'running';
      delete t.pause;
    })) return false;
    const choices = ctx.run().steps[ctx.node.id].overrides ?? [];
    const work = runTask(ctx, tasks, task, context)
      .catch((err: unknown) => fail(messageOf(err)))
      .then((result) => {
        running.delete(task.id);
        try {
          finish(task, result, choices);
        } catch (error) {
          // Rethrown by the loop: a rejection here may have no awaiter once the task left `running`.
          crash ??= { error };
        }
      });
    running.set(task.id, work);
    return true;
  };

  try {
    for (;;) {
      if (crash) throw crash.error;
      if (stale) return STALE;
      let stopped = false;
      for (const id of pickStartable(tasks, taskStates(ctx), max, { includeLimited })) {
        const step = ctx.run().steps[ctx.node.id];
        const { pause } = step.tasks![id];
        const stop = pause?.kind === 'limit_wait' ? waitOrFailure(pause, taskRetryBlock(step, id, ctx.liveSideIds())) : undefined;
        if (stop?.kind === 'failure') {
          if (!pauseTask(ctx, id, 'failed', stop)) return STALE;
          stopped = true;
        } else if (!start(byId.get(id)!)) return STALE;
      }
      // The slot and the files a stopped task was picked with may let another task start.
      if (stopped) continue;
      includeLimited = false;
      const states = taskStates(ctx);
      // A task between its last write and its finish handler is queued by that handler.
      for (const task of tasks) {
        if (states[task.id]?.status === 'merge_wait' && !queue.includes(task.id) && !running.has(task.id)) queue.push(task.id);
      }
      if (queue.length > 0) {
        while (queue.length > 0) {
          if (!ctx.alive()) return STALE;
          const task = byId.get(queue.shift()!)!;
          const stopped = await mergeOne(ctx, task);
          if (stopped) return stopped;
          // A decision can send a task straight to its merge, without a run whose end would turn this on.
          if (taskStates(ctx)[task.id].status === 'merged') includeLimited = true;
        }
        continue;
      }
      if (running.size === 0) {
        const idle = idleStatus(tasks, states, max);
        if (idle === 'done') return null;
        if (idle !== null) return { type: 'idle' };
        return fail('시작할 수 있는 작업을 시작하지 못함');
      }
      await Promise.race([...running.values(), ctx.waitChange()]);
      if (!ctx.alive()) return STALE;
    }
  } catch (err) {
    // A step failure cuts every task call; the cut tasks record nothing and restart from their stage on re-entry.
    ending = true;
    ctx.abortAll();
    await Promise.allSettled(running.values());
    throw err;
  }
}
