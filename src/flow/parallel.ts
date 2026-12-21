import { logger } from '../shared/logger.js';
import { DEFAULT_MAX_PARALLEL, idleStatus, pickStartable } from './schedule.js';
import {
  BRIEF_HEAD, REVIEW_DIFF_LIMIT, STALE, commitAttempt, fail, join, messageOf, notCompleted, reviewTask, sameThread, short, taskSection,
  type DistributiveOmit, type PauseBody, type Place, type StepContext, type StepOutcome,
} from './steps.js';
import type { PlanTask, StepState, TaskPause, TaskState } from './types.js';

type TaskPauseBody = DistributiveOmit<TaskPause, 'visit'>;

function taskStates(ctx: StepContext): Record<string, TaskState> {
  return ctx.run().steps[ctx.node.id].tasks ?? {};
}

function asTaskPause(body: PauseBody): { status: TaskState['status']; pause: TaskPauseBody } {
  switch (body.kind) {
    case 'limit_wait':
      return { status: 'limit_wait', pause: body };
    case 'review_exhausted':
      return { status: 'awaiting', pause: { kind: 'review_exhausted', findings: body.findings, reworkCount: body.reworkCount, maxRework: body.maxRework } };
    case 'failure':
      return { status: 'failed', pause: body };
    default:
      return { status: 'failed', pause: { kind: 'failure', error: `작업이 예상하지 못한 정지로 멈춤: ${body.kind}` } };
  }
}

function pauseTask(ctx: StepContext, taskId: string, status: TaskState['status'], pause: TaskPauseBody): boolean {
  return ctx.progress((s, r) => {
    const t = s.tasks![taskId];
    t.status = status;
    r.pauseSeq += 1;
    t.pause = { ...pause, visit: r.pauseSeq } as TaskPause;
  });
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

function folderSection(task: PlanTask): string {
  const files = task.files === undefined ? '정해지지 않음' : task.files.length === 0 ? '없음' : task.files.join(', ');
  return [
    '# 작업 폴더',
    '지금 폴더는 이 작업만을 위한 worktree다. 다른 작업이 각자의 worktree에서 동시에 돌고 있으니 이 작업의 범위 밖은 고치지 않는다.',
    `이 작업의 파일: ${files}`,
  ].join('\n');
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

async function runTask(ctx: StepContext, task: PlanTask, context: string): Promise<StepOutcome | null> {
  const node = ctx.node;
  const kept = await keepOldBranch(ctx, task);
  if (kept) return kept;
  let state = taskStates(ctx)[task.id];
  if (state.worktree === undefined || state.headBefore === undefined) {
    const limited = await ctx.checkLimit(node.ai!, node.model!, 'implement');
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
    const c = await ctx.callAgent({
      ai: node.ai!, model: node.model!, effort: node.effort!, limitKind: 'implement',
      brief: join([BRIEF_HEAD.implement, context, folderSection(task), taskSection(task), rework]), writes: true,
      taskId: task.id, headBefore, cwd: place.worktree, lane: task.id,
      threadRef: sameThread(ctx.run().steps[node.id], node, task.id), keepThread: true, commitMessage: message,
    });
    const bad = notCompleted(c);
    if (bad || c.type !== 'ok') return bad ?? STALE;
    const committed = await commitAttempt(ctx, c.attemptId, message, place);
    if (committed) return committed;
  }
  if (node.implement?.reviewEach) {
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
    merged = await ctx.wt.mergeTask(ctx.worktree, state.branch!, `Merge ${task.id}: ${task.title}`);
  } catch (err) {
    return failed('합치기 실패', err);
  }
  if (!merged.ok) {
    const files = merged.files;
    return ctx.progress((s, r) => {
      const t = s.tasks![task.id];
      t.status = 'awaiting';
      r.pauseSeq += 1;
      t.pause = { kind: 'merge_conflict', files, visit: r.pauseSeq };
      (s.taskEvents ??= []).push({ at: ctx.now(), taskId: task.id, kind: 'conflict', detail: files.join(', ') });
    }) ? null : STALE;
  }
  const commit = merged.commit;
  if (!ctx.progress((s) => recordMerged(s, task.id, ctx.now(), commit))) return STALE;
  await removeTaskWorktree(ctx, task.id);
  return null;
}

// Runs the plan's tasks in their own worktrees, at most maxParallel at once, and merges each finished task
// into the run worktree one at a time. null: every task is merged.
export async function runParallel(ctx: StepContext, tasks: PlanTask[], context: string): Promise<StepOutcome | null> {
  const max = ctx.node.implement?.maxParallel ?? DEFAULT_MAX_PARALLEL;
  const retries = ctx.node.onFail?.mode === 'retry' ? ctx.node.onFail.times : 0;
  const byId = new Map(tasks.map((task) => [task.id, task]));

  // No task of this step runs when the step is entered, so one left running or reviewing starts over from its stage.
  if (!ctx.progress((s) => {
    const all = (s.tasks ??= {});
    for (const task of tasks) {
      const t = (all[task.id] ??= { status: 'queued', failures: 0, conflictRounds: 0, keptBranches: [] });
      if (t.status === 'running' || t.status === 'reviewing') t.status = 'queued';
    }
  })) return STALE;

  const running = new Map<string, Promise<void>>();
  const queue: string[] = [];
  let stale = false;
  let crash: { error: unknown } | undefined;
  let ending = false;
  let includeLimited = !ctx.fresh;

  const finish = (task: PlanTask, result: StepOutcome | null) => {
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
    if (result.type === 'pause') {
      const { status, pause } = asTaskPause(result.pause);
      if (!pauseTask(ctx, task.id, status, pause)) stale = true;
      else if (status !== 'limit_wait') includeLimited = true;
      return;
    }
    const error = result.type === 'fail' ? result.error : `작업 ${task.id}: 예상하지 못한 결과(${result.type})`;
    const retry = taskStates(ctx)[task.id].failures < retries;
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
    const work = runTask(ctx, task, context)
      .catch((err: unknown) => fail(messageOf(err)))
      .then((result) => {
        running.delete(task.id);
        try {
          finish(task, result);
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
      for (const id of pickStartable(tasks, taskStates(ctx), max, { includeLimited })) {
        if (!start(byId.get(id)!)) return STALE;
      }
      includeLimited = false;
      const states = taskStates(ctx);
      // A task between its last write and its finish handler is queued by that handler.
      for (const task of tasks) {
        if (states[task.id]?.status === 'merge_wait' && !queue.includes(task.id) && !running.has(task.id)) queue.push(task.id);
      }
      if (queue.length > 0) {
        while (queue.length > 0) {
          if (!ctx.alive()) return STALE;
          const merged = await mergeOne(ctx, byId.get(queue.shift()!)!);
          if (merged) return merged;
        }
        continue;
      }
      if (running.size === 0) {
        const idle = idleStatus(tasks, states, max);
        if (idle === 'done') return null;
        if (idle === 'awaiting') return { type: 'idle' };
        const limited = tasks.map((task) => states[task.id]?.pause).find((p) => p?.kind === 'limit_wait');
        if (idle === 'limit_wait' && limited?.kind === 'limit_wait') {
          return { type: 'pause', pause: { kind: 'limit_wait', ai: limited.ai, reason: limited.reason, threshold: limited.threshold, resetsAt: limited.resetsAt } };
        }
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
