import { logger } from '../shared/logger.js';
import { openWait, sameRoles, sinceOf } from './limit-wait.js';
import { planLeftSection } from './recheck.js';
import { taskReviewOf } from './roles.js';
import { findRepo, isMultiRepo, readRunHead, readTaskHead } from './run-repos.js';
import { DEFAULT_MAX_PARALLEL, heldRepos, openAnswers, pickStartable, stepIdle } from './schedule.js';
import {
  BRIEF_HEAD, REVIEW_DIFF_LIMIT, STALE, commitAttempt, fail, failedBefore, folderSection, implementRoles, join, messageOf, neededCalls, notCompleted, repoStop, reviewTask, sameThread, short,
  taskBriefNote, taskHelperNotes, taskSection, taskTier, waitOrFailure,
  taskRepoSection, type DistributiveOmit, type PauseBody, type Place, type SaveRulings, type StepContext, type StepOutcome,
} from './steps.js';
import { findStrays, readStray, settleAnswers, strayPause } from './stray.js';
import type { Attempt, LimitWait, PlanTask, RoleOverride, StepState, StrayRepo, TaskPause, TaskState } from './types.js';
import type { OwnedRepo } from './worktree.js';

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

// Only tasks of a run over several repositories have one.
const nameOf = ({ id, repoId }: PlanTask) => (repoId === undefined ? `작업 ${id}` : `작업 ${id}(저장소 ${repoId})`);

const laneOf = (task: PlanTask, worktree: string): Place => ({ worktree, lane: task.id, ...(task.repoId !== undefined && { repoId: task.repoId }) });

const repoPathOf = (ctx: StepContext, { repoId }: PlanTask) => (repoId === undefined ? ctx.repoPath : findRepo(ctx.run(), repoId)!.repoPath);

function ownedBy(ctx: StepContext, { repoId }: PlanTask): OwnedRepo | undefined {
  if (repoId === undefined) return undefined;
  const run = ctx.run();
  return { repoId, repoKey: findRepo(run, repoId)!.repoKey, folderIds: run.folderIds ?? {} };
}

// The path is used again after a conflict or a restart, where the identity of the folder removed here would refuse the next one.
function forgetFolder(ctx: StepContext, { id, repoId }: PlanTask): void {
  if (repoId !== undefined) ctx.saveFolder(ctx.wt.taskLocation(ctx.runId, id, repoId).worktree, undefined);
}

function asTaskPause(body: PauseBody): { status: TaskState['status']; pause: TaskPauseBody } {
  switch (body.kind) {
    case 'limit_wait':
      return { status: 'limit_wait', pause: body };
    case 'review_exhausted':
      return { status: 'awaiting', pause: { kind: 'review_exhausted', findings: body.findings, reworkCount: body.reworkCount, maxRework: body.maxRework } };
    case 'conductor_ask':
      return { status: 'awaiting', pause: { kind: 'conductor_ask', findings: body.findings, rulings: body.rulings, summary: body.summary } };
    case 'stray_changes':
      return { status: 'awaiting', pause: body };
    case 'needs_person':
      return { status: 'awaiting', pause: { kind: 'needs_person', need: body.need, without: body.without } };
    case 'failure':
      return { status: 'failed', pause: body };
    default:
      return { status: 'failed', pause: { kind: 'failure', error: `작업이 예상하지 못한 정지로 멈춤: ${body.kind}` } };
  }
}

function pauseTask(ctx: StepContext, taskId: string, status: TaskState['status'], pause: TaskPauseBody, save?: SaveRulings): boolean {
  const paused = ctx.progress((s, r) => {
    save?.(s);
    const t = s.tasks![taskId];
    t.status = status;
    r.pauseSeq += 1;
    t.pause = { ...(pause.kind === 'limit_wait' ? openWait(t, pause) : pause), visit: r.pauseSeq, since: sinceOf(t, pause.kind, ctx.now()) } as TaskPause;
  });
  if (paused) ctx.pausedTask(taskId);
  return paused;
}

// tip: the end of a task whose commits are on the run branch without a merge commit of their own.
function recordMerged(s: StepState, taskId: string, at: number, mergeCommit: string | null, tip?: string): void {
  const t = s.tasks![taskId];
  const commit = mergeCommit ?? tip;
  t.status = 'merged';
  if (mergeCommit) t.mergeCommit = mergeCommit;
  else if (!commit) t.empty = true;
  delete t.worktree;
  delete t.branch;
  delete t.stage;
  if (!s.tasksDone.includes(taskId)) s.tasksDone.push(taskId);
  (s.taskEvents ??= []).push(commit
    ? { at, taskId, kind: 'merged', detail: short(commit) }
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
    kept = await ctx.wt.keepTaskBranch(repoPathOf(ctx, task), ctx.runId, task.id, state.conflictRounds, ownedBy(ctx, task));
    forgetFolder(ctx, task);
  } catch (err) {
    return fail(`${nameOf(task)}의 앞선 브랜치를 남기지 못함: ${messageOf(err)}`);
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

type Made = { worktree: string; branch: string; headBefore: string };

async function makeWorktree(ctx: StepContext, task: PlanTask): Promise<Made | null> {
  const { runId } = ctx;
  const { id: taskId, repoId } = task;
  if (repoId === undefined) {
    const headBefore = await ctx.wt.headOf(ctx.worktree);
    if (!ctx.alive()) return null;
    return { ...await ctx.wt.createTaskWorktree(ctx.repoPath, runId, taskId, headBefore), headBefore };
  }
  // Not HEAD: a commit there that nobody has confirmed must not get into the task branch.
  const headBefore = findRepo(ctx.run(), repoId)!.confirmedHead!;
  // Saved first, so that a restart can tell a branch that has moved since from one that was only made.
  if (!ctx.progress((s) => { s.tasks![taskId].headBefore = headBefore; })) return null;
  const { worktree } = ctx.wt.taskLocation(runId, taskId, repoId);
  const save = (folder: string) => (folderId: string) => ctx.saveFolder(folder, folderId);
  // Nothing may be awaited here: tasks that start together share the outer folders, and one without a saved identity is refused and never removed.
  const [folderId] = [ctx.wt.tasksFolder(runId), ctx.wt.tasksFolder(runId, repoId), worktree].map((folder) => {
    const saved = ctx.run().folderIds?.[folder];
    const found = ctx.wt.makeFlowFolder(folder, saved);
    if (found !== saved) save(folder)(found);
    return found;
  }).slice(-1);
  const into = { repoId, folderId, onRemade: save(worktree) };
  return { ...await ctx.wt.createTaskWorktree(repoPathOf(ctx, task), runId, taskId, headBefore, into), headBefore };
}

const pendingOf = (step: StepState, taskId: string) => step.attempts.find((a) => a.lane === taskId && a.pendingCommit !== undefined);

// Commits what an ended call left, without calling the AI again. null: the task goes on from its review.
async function commitPending(ctx: StepContext, task: PlanTask, pending: Attempt, worktree: string, change?: (t: TaskState) => void): Promise<StepOutcome | null> {
  if (!ctx.progress((s) => {
    s.currentAttemptIds = [...(s.currentAttemptIds ?? []).filter((id) => id !== pending.id), pending.id];
  })) return STALE;
  const committed = await commitAttempt(ctx, pending.id, pending.pendingCommit!, laneOf(task, worktree));
  if (committed) return committed;
  return ctx.progress((s) => {
    const t = s.tasks![task.id];
    t.stage = 'review';
    change?.(t);
    s.currentAttemptIds = (s.currentAttemptIds ?? []).filter((id) => id !== pending.id);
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
    let made: Made | null;
    if (!ctx.alive()) return STALE;
    try {
      made = await makeWorktree(ctx, task);
    } catch (err) {
      return fail(`${nameOf(task)}의 worktree를 만들지 못함: ${messageOf(err)}`);
    }
    if (!made || !ctx.progress((s) => { Object.assign(s.tasks![task.id], made, { stage: 'implement' }); })) return STALE;
    state = taskStates(ctx)[task.id];
  }
  const place = laneOf(task, state.worktree!);
  const headBefore = state.headBefore!;
  const pending = task.repoId === undefined ? undefined : pendingOf(ctx.run().steps[node.id], task.id);
  if (pending) {
    const committed = await commitPending(ctx, task, pending, place.worktree);
    if (committed) return committed;
    state = taskStates(ctx)[task.id];
  }

  if (state.stage !== 'review') {
    const message = `flow: ${task.id} ${task.title}`;
    const rework = state.rework ? await reworkSection(ctx, state.rework, place.worktree) : '';
    const gone = ctx.photosMissing();
    if (gone) return gone;
    const note = await taskBriefNote(ctx, tasks, task, task.id);
    if (typeof note !== 'string') return note;
    const help = await taskHelperNotes(ctx, tasks, task, place);
    if (help === null) return STALE;
    if (typeof help !== 'string') return help;
    const c = await ctx.callAgent({
      roles, limitKind: 'implement', tier: tier ?? undefined,
      brief: join([BRIEF_HEAD.implement, context, folderSection(task), taskRepoSection(ctx.run(), task.repoId, task.id), taskSection(task), planLeftSection(ctx.run(), node.id, task), rework, failedBefore(ctx.run().steps[node.id], task.id, task.id), note, help]), writes: true,
      taskId: task.id, repoId: task.repoId, headBefore, cwd: place.worktree, lane: task.id,
      threadRef: sameThread(ctx.run().steps[node.id], task.id), keepThread: true, commitMessage: message, role: 'implement', withAsk: true,
    });
    const bad = notCompleted(c);
    if (bad || c.type !== 'ok') return bad ?? STALE;
    const committed = await commitAttempt(ctx, c.attemptId, message, place);
    if (committed) return committed;
  }
  const complete = (s: StepState) => {
    const t = s.tasks![task.id];
    t.status = 'merge_wait';
    delete t.stage;
  };
  if (taskReviewOf(node.implement)) {
    if (!ctx.progress((s) => {
      const t = s.tasks![task.id];
      t.status = 'reviewing';
      t.stage = 'review';
    })) return STALE;
    return reviewTask(ctx, task, headBefore, place, complete);
  }
  return ctx.progress(complete) ? null : STALE;
}

async function removeTaskWorktree(ctx: StepContext, task: PlanTask): Promise<void> {
  await ctx.wt.removeTaskWorktree(repoPathOf(ctx, task), ctx.runId, task.id, { owned: ownedBy(ctx, task) });
  forgetFolder(ctx, task);
}

async function removeMerged(ctx: StepContext, task: PlanTask): Promise<void> {
  try {
    await removeTaskWorktree(ctx, task);
  } catch (err) {
    // The merge is recorded already; the run cleanup removes a task worktree left behind.
    logger.warn(`flow could not remove the worktree of ${ctx.runId} ${task.id}: ${messageOf(err)}`);
  }
}

function pauseConflict(ctx: StepContext, taskId: string, files: string[]): StepOutcome | null {
  const paused = ctx.progress((s, r) => {
    const t = s.tasks![taskId];
    t.status = 'awaiting';
    r.pauseSeq += 1;
    t.pause = { kind: 'merge_conflict', files, visit: r.pauseSeq, since: sinceOf(t, 'merge_conflict', ctx.now()) };
    (s.taskEvents ??= []).push({ at: ctx.now(), taskId, kind: 'conflict', detail: files.join(', ') });
  });
  if (paused) ctx.pausedTask(taskId);
  return paused ? null : STALE;
}

type RepoTask = PlanTask & { repoId: string };
const inRepo = (task: PlanTask): task is RepoTask => task.repoId !== undefined;

// What Git has of a task's merge into the run branch of its repository.
type MergeCheck =
  | { type: 'open' } // Not merged, and nothing stands on the run branch that would get into the merge.
  | { type: 'empty' }
  // confirmedHead: where this merge moves it. Without one, a person has approved the merge with what came before it.
  | { type: 'merged'; tip: string; commit?: string; confirmedHead?: string }
  // Commits on the run branch that neither the hub made nor a person approved. merge: the hub's own, made on top of them.
  | { type: 'unconfirmed'; merge?: string }
  | { type: 'unsafe'; problem: string };

// Another task has full access while a merge is made and can commit to the run branch at any moment, so what the merge returned does
// not tell what it was made on. The normal way and a restart both go by this.
async function checkMerge(ctx: StepContext, task: RepoTask): Promise<MergeCheck> {
  const run = ctx.run();
  const { repoId } = task;
  const headBefore = taskStates(ctx)[task.id].headBefore!;
  const built = await readTaskHead(ctx.wt, run, { nodeId: ctx.node.id, taskId: task.id, repoId });
  if (!built.ok) return { type: 'unsafe', problem: built.problem };
  const tip = built.head;
  if (tip === headBefore) return { type: 'empty' };
  const at = await readRunHead(ctx.wt, run, repoId);
  if (!at.ok) return { type: 'unsafe', problem: at.problem };
  const { head } = at;
  const repo = findRepo(run, repoId)!;
  const worktree = repo.worktree!;
  const confirmed = repo.confirmedHead!;
  if (!(await ctx.wt.isAncestor(worktree, tip, head))) return head === confirmed ? { type: 'open' } : { type: 'unconfirmed' };
  const merge = await ctx.wt.findMerge(worktree, tip, headBefore, head);
  if (merge?.onto === confirmed) return { type: 'merged', tip, commit: merge.commit, confirmedHead: merge.commit };
  if (await ctx.wt.isAncestor(worktree, merge?.commit ?? tip, confirmed)) return { type: 'merged', tip, commit: merge?.commit };
  return { type: 'unconfirmed', merge: merge?.commit };
}

const askTask = (ctx: StepContext, taskId: string, strays: StrayRepo[]): StepOutcome | null =>
  (pauseTask(ctx, taskId, 'awaiting', strayPause(ctx, strays, taskId)) ? null : STALE);

async function settleMerge(ctx: StepContext, task: RepoTask, found: Exclude<MergeCheck, { type: 'open' }>): Promise<StepOutcome | null> {
  const { repoId } = task;
  if (found.type === 'unsafe') {
    return pauseTask(ctx, task.id, 'failed', { kind: 'failure', error: `${nameOf(task)}을 합치지 못함: ${found.problem}`, permission: true }) ? null : STALE;
  }
  if (found.type === 'unconfirmed') {
    // Approved, the merge is within the confirmed commits and the task is recorded as merged. Gone meanwhile, the task takes its turn again.
    const stray = await readStray(ctx, ctx.run(), repoId);
    return stray ? askTask(ctx, task.id, [stray]) : null;
  }
  if (!ctx.progress((s, r) => {
    if (found.type === 'empty') return recordMerged(s, task.id, ctx.now(), null);
    recordMerged(s, task.id, ctx.now(), found.commit ?? null, found.tip);
    if (found.confirmedHead !== undefined) findRepo(r, repoId)!.confirmedHead = found.confirmedHead;
  })) return STALE;
  await removeMerged(ctx, task);
  return null;
}

async function mergeInRepo(ctx: StepContext, task: RepoTask): Promise<StepOutcome | null> {
  const failed = (err: unknown) =>
    (pauseTask(ctx, task.id, 'failed', { kind: 'failure', error: `${nameOf(task)} 합치기 실패: ${messageOf(err)}` }) ? null : STALE);
  try {
    // A task tried again can be merged already, and Git would answer "already up to date" to one more merge.
    let found = await checkMerge(ctx, task);
    if (found.type === 'merged') return await settleMerge(ctx, task, found);
    // Also in the repository of the task, which was built in a worktree of its own.
    const strays = await findStrays(ctx);
    if (strays.length > 0) return askTask(ctx, task.id, strays);
    if (found.type !== 'open') return await settleMerge(ctx, task, found);
    if (!ctx.alive()) return STALE;
    const worktree = findRepo(ctx.run(), task.repoId)!.worktree!;
    let files: string[] | undefined;
    let problem: unknown = '합친 커밋을 실행 브랜치에서 찾지 못함';
    try {
      await ctx.wt.abortLeftoverMerge(worktree);
      const merged = await ctx.wt.mergeTask(worktree, taskStates(ctx)[task.id].branch!, `Merge ${task.id}: ${task.title}`);
      if (!merged.ok) files = merged.files;
    } catch (err) {
      problem = err;
      // What the hub's own merge left must not be taken for changes of someone else.
      await ctx.wt.abortLeftoverMerge(worktree).catch(() => {});
    }
    found = await checkMerge(ctx, task);
    if (found.type !== 'open') return await settleMerge(ctx, task, found);
    // Changes that came in after the check above can be why it was not merged.
    const stray = await readStray(ctx, ctx.run(), task.repoId);
    if (stray) return askTask(ctx, task.id, [stray]);
    return files ? pauseConflict(ctx, task.id, files) : failed(problem);
  } catch (err) {
    return failed(err);
  }
}

// Held back, a task stays in merge_wait without a stop of its own until the answer it waits for is carried out.
function canMerge(step: StepState, { id, repoId }: PlanTask): boolean {
  if (repoId === undefined) return true;
  return !heldRepos(step).has(repoId) && !openAnswers(step).some(({ taskId }) => taskId === id);
}

async function mergeOne(ctx: StepContext, task: PlanTask): Promise<StepOutcome | null> {
  if (!ctx.alive()) return STALE;
  const state = taskStates(ctx)[task.id];
  if (state.status !== 'merge_wait' || !canMerge(ctx.run().steps[ctx.node.id], task)) return null;
  if (inRepo(task)) return mergeInRepo(ctx, task);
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
    await removeMerged(ctx, task);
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
  if (!merged.ok) return pauseConflict(ctx, task.id, merged.files);
  const commit = merged.commit;
  if (!ctx.progress((s) => recordMerged(s, task.id, ctx.now(), commit))) return STALE;
  await removeMerged(ctx, task);
  return null;
}

// The worktree of a task whose hub died after making it and before recording it, when someone has committed there since.
async function movedUnrecorded(ctx: StepContext, task: RepoTask, headBefore: string): Promise<{ worktree: string; branch: string } | null> {
  const at = ctx.wt.taskLocation(ctx.runId, task.id, task.repoId);
  const { repoKey, folderIds } = ownedBy(ctx, task)!;
  if (await ctx.wt.checkOwnership(at.worktree, folderIds[at.worktree], repoKey, at.branch) !== 'ok') return null;
  return await ctx.wt.headOf(at.worktree) === headBefore ? null : at;
}

async function recoverActive(ctx: StepContext, task: PlanTask): Promise<StepOutcome | null> {
  const step = ctx.run().steps[ctx.node.id];
  const state = step.tasks![task.id];
  const failed = (error: string, permission?: true) =>
    (pauseTask(ctx, task.id, 'failed', { kind: 'failure', error, ...(permission && { permission }) }) ? null : STALE);
  const blocked = taskRetryBlock(step, task.id, ctx.liveSideIds());
  if (blocked) return failed(blocked);
  const pending = pendingOf(step, task.id);
  if (pending && state.worktree !== undefined) {
    const committed = await commitPending(ctx, task, pending, state.worktree, (t) => { t.status = 'queued'; });
    if (committed?.type === 'fail') return failed(committed.error);
    if (committed?.type === 'pause') {
      const { status, pause } = asTaskPause(committed.pause);
      return pauseTask(ctx, task.id, status, pause) ? null : STALE;
    }
    return committed;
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
  let found: { worktree: string; branch: string } | null = null;
  if (inRepo(task) && state.headBefore !== undefined) {
    if (state.worktree !== undefined) {
      const at = await readTaskHead(ctx.wt, ctx.run(), { nodeId: ctx.node.id, taskId: task.id, repoId: task.repoId });
      if (!at.ok) return failed(`작업 ${task.id}의 worktree를 확인하지 못함: ${at.problem}`, true);
      head = at.head;
    } else {
      try {
        found = await movedUnrecorded(ctx, task, state.headBefore);
      } catch (err) {
        return failed(`${nameOf(task)}의 worktree를 확인하지 못함: ${messageOf(err)}`);
      }
    }
  } else if (state.worktree !== undefined && state.headBefore !== undefined) {
    try {
      head = await ctx.wt.headOf(state.worktree);
    } catch (err) {
      // Removing the worktree deletes its branch, so a HEAD we cannot read could hold commits that would be lost.
      return failed(`작업 ${task.id}의 worktree HEAD를 읽지 못함: ${messageOf(err)}`);
    }
  }
  if (found || (head !== undefined && head !== state.headBefore)) {
    const built = !found && step.attempts.some((a) => a.lane === task.id && a.outcome === 'completed'
      && a.checkpoint.headBefore === state.headBefore && a.checkpoint.commits.length > 0);
    return ctx.progress((s) => {
      const t = s.tasks![task.id];
      t.status = 'queued';
      // Without a stage, a retry would take the task for one that only has to be merged.
      if (found) Object.assign(t, found, { stage: 'implement' });
      if (built) t.stage = 'review';
    }) ? null : STALE;
  }
  // What a call left that stopped for the person, or whose commit was refused, is in no commit yet, so the next call has to find it there.
  if (state.worktree !== undefined && (neededCalls(step, task.id, task.id).length > 0 || step.attempts.some((a) => a.lane === task.id && a.refused))) {
    return ctx.progress((s) => { s.tasks![task.id].status = 'queued'; }) ? null : STALE;
  }
  // Removed by location, not by the recorded path: a death between making the worktree and recording it leaves one unrecorded.
  try {
    await removeTaskWorktree(ctx, task);
  } catch (err) {
    return failed(`${nameOf(task)}의 남은 worktree를 지우지 못함: ${messageOf(err)}`);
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
  if (inRepo(task)) {
    // Nothing was merged there since it is held, and what stands there now is asked about already.
    if (!canMerge(ctx.run().steps[ctx.node.id], task)) return null;
    let found: MergeCheck;
    try {
      found = await checkMerge(ctx, task);
    } catch (err) {
      return pauseTask(ctx, task.id, 'failed', { kind: 'failure', error: `${nameOf(task)}이 이미 합쳐졌는지 확인하지 못함: ${messageOf(err)}` }) ? null : STALE;
    }
    // What stands there can be the hub's own merge of a task that comes later in the plan and is not recorded yet. The check right
    // before the merge comes after all of them are.
    if (found.type === 'open' || (found.type === 'unconfirmed' && found.merge === undefined)) return null;
    return settleMerge(ctx, task, found);
  }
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
  await removeMerged(ctx, task);
  return null;
}

// Runs on re-entry before any task starts. No task of this step runs then, so each one is put back by its recorded state.
async function recoverTasks(ctx: StepContext, tasks: PlanTask[]): Promise<StepOutcome | null> {
  const run = ctx.run();
  const held = heldRepos(run.steps[ctx.node.id]);
  for (const { repoId, worktree } of ctx.repos) {
    if (!ctx.alive()) return STALE;
    // A person looks at what stands there, and that must neither change nor hold back the other repositories.
    if (held.has(repoId)) continue;
    if (isMultiRepo(run)) {
      const at = await readRunHead(ctx.wt, run, repoId);
      if (!at.ok) return repoStop(at.problem);
    }
    try {
      // The check before the next merge asks about it, and the tasks of the other repositories go on.
      if (isMultiRepo(run) && await ctx.wt.mergeOfOthers(worktree)) continue;
      await ctx.wt.abortLeftoverMerge(worktree);
    } catch (err) {
      return fail(`${isMultiRepo(run) ? `저장소 ${repoId}: ` : ''}실행 worktree에 남은 합치기를 되돌리지 못함: ${messageOf(err)}`);
    }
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

async function carryOutAnswers(ctx: StepContext): Promise<StepOutcome | null> {
  const open = openAnswers(ctx.run().steps[ctx.node.id]);
  const { taskId } = open[0];
  const settled = await settleAnswers(ctx, open.filter((answer) => answer.taskId === taskId));
  if (settled.type === 'stale') return STALE;
  if (settled.type === 'done') return null;
  if (taskId === undefined) return settled.type === 'fail' ? fail(settled.error) : settled;
  const stopped = settled.type === 'fail'
    ? pauseTask(ctx, taskId, 'failed', { kind: 'failure', error: settled.error })
    : pauseTask(ctx, taskId, 'awaiting', settled.pause);
  return stopped ? null : STALE;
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
      if (!pauseTask(ctx, task.id, status, pause, result.save)) stale = true;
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
      const now = ctx.run().steps[ctx.node.id];
      if (openAnswers(now).length > 0) {
        const stopped = await carryOutAnswers(ctx);
        if (stopped) return stopped;
        includeLimited = true;
        continue;
      }
      let stopped = false;
      for (const id of pickStartable(tasks, taskStates(ctx), max, { includeLimited, held: heldRepos(now) })) {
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
      const step = ctx.run().steps[ctx.node.id];
      // A task between its last write and its finish handler is queued by that handler.
      for (const task of tasks) {
        if (step.tasks![task.id]?.status === 'merge_wait' && !queue.includes(task.id) && !running.has(task.id) && canMerge(step, task)) queue.push(task.id);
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
        const idle = stepIdle(step, tasks, max);
        if (idle === 'done') {
          const strays = await findStrays(ctx);
          return strays.length > 0 ? { type: 'pause', pause: strayPause(ctx, strays) } : null;
        }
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
