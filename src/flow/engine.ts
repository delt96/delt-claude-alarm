import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { FLOW_DIR } from '../shared/constants.js';
import { isSafeId } from '../shared/control-protocol.js';
import { logger } from '../shared/logger.js';
import { isRecord } from '../shared/usage-limits.js';
import { AGENT_CAPS, jsonFromText, refusedError, type AgentResult, type AgentRunner, type confirmEnded, type endHandle } from './agents.js';
import type { FlowCatalog } from './catalog.js';
import { runAllowedCommand } from './commands.js';
import { CONDUCTOR_SCHEMAS, MAX_CONDUCTOR_EXTRA, STREAK_MAX, conductorBrief, conductorExtras, parseAskAnswer, parseNext, streakCount, validConductorAnswer, type ConsultResult } from './conductor.js';
import { WORK_KINDS, mainPath, reviewTargetOf, stepName } from './definition.js';
import { FlowError } from './errors.js';
import { countProblems, settleRulings } from './guide.js';
import {
  answerJob, askedOf, endDetail, fixFindings, keepPass, leaveFindings, letBe, letBeRecord, requireChoice, retryJob, settleMerged, skipNote, skipReason,
} from './job-decisions.js';
import { approvalBefore, approvalOf, canReworkTo, isPush, mergeReviewerBefore, pushJobAfter, retestJobBefore } from './job-rules.js';
import { clearMcpFiles } from './job-tools.js';
import { leftOf, roundOf, saveRulings } from './kept.js';
import {
  dropIgnore, dueWaits, isCopiedWait, isSideList, openWait, outOfChecks, overrideFor, putOverride, sameRoles, servingEach, servingRoles, sinceOf, waitLists, type DueWait,
} from './limit-wait.js';
import { checkLimit, limitReached, type LimitCheck, type LimitReader } from './limits.js';
import { DEFAULT_MAX_ROUNDS, loopCommandProblem, nextLoopRole } from './loop.js';
import { taskRetryBlock } from './parallel.js';
import { containedRealPath } from './paths.js';
import { photosOf, photosSection, type PhotoStore } from './photos.js';
import { aiMissingReason, aiOffReason, type FlowPolicy, type SwitchableAi } from './policy.js';
import { choicesText, dropKept, keepChosen, takeChoices, type Choices } from './push-decisions.js';
import { confirmSeen, pushPreview, type PushPreview, type SeenInput } from './push-preview.js';
import { remoteOps, type RemoteOps } from './remote.js';
import { nodeRoles, roleLabel, roleLists, taskReviewOf } from './roles.js';
import { RunQuestions, isAsking, isOpenQuestion, type QuestionInput } from './run-questions.js';
import {
  awaitsCommitIn, findRepo, folderNameProblems, hasLeftovers, isBuildCall, isMultiRepo, isStartUnfinished, readRunHead, readRunHeads, readTaskHead, repoCheckpoint, runRepos,
  setRepoGit, usesRepo,
} from './run-repos.js';
import type { RunStore } from './run-store.js';
import { DEFAULT_MAX_PARALLEL, heldRepos, stepIdle } from './schedule.js';
import {
  BRIEF_HEAD, CALL_FAILURE, EXECUTORS, activeBefore, clipReport, findingsText, implementationAttempts, forgetRetryNote, isWorkDoc, join, notCompleted, planTasksOf, reposSection, runsSideBySide, skippedReview, taskRepoSection, unendedFailure, waitOrFailure, needAnswersSection, neededSection,
  type AgentCall, type CallResult, type NewArtifact, type PauseBody, type SaveRulings, type StepContext, type StepOutcome,
} from './steps.js';
import { TEMP_FILES_RULE, leftFilesOf } from './temp-files.js';
import { isBlank } from './text.js';
import { higherTier } from './tiers.js';
import type {
  AgentHandle, Ai, ArtifactRecord, Assignee, Attempt, CallTokens, ConductorEntry, ConductorKind, FlowDefinition, FlowRun, LimitBlock, LimitSnapshot, LimitWait, Opinion,
  Pause, PauseAt, Photo, RepoTarget, ReviewFinding, RoleList, RoleOverride, RunRepo, StepKind, StepNode, StepState, StrayPause, TaskPause, TaskState, ThreadRef, PlanTask, NeedsPause,
} from './types.js';
import * as worktreeOps from './worktree.js';
import { OWNERSHIP_PROBLEM, type WorktreeOps } from './worktree.js';

export type DocsWriter = (docDirPath: string, fileName: string, text: string) => string;

export interface FlowEngineDeps {
  store: RunStore;
  policy: () => FlowPolicy;
  catalog: FlowCatalog;
  agent: AgentRunner;
  limits: LimitReader;
  termination: { confirmEnded: typeof confirmEnded; endHandle: typeof endHandle };
  caps?: typeof AGENT_CAPS;
  /** Whether the AI's CLI is on this PC; without it every AI counts as installed. */
  aiInstalled?: (ai: SwitchableAi) => boolean;
  worktree?: Partial<WorktreeOps>;
  remote?: RemoteOps;
  docsWriter: DocsWriter;
  photos: PhotoStore;
  now: () => number;
  /** Calls run once after ms unless the returned function is called first. */
  timer?: (run: () => void, ms: number) => () => void;
  newId?: () => string;
  askCommand?: string[];
  helperTimeoutMs?: number;
  // Files kept beside a run, outside its worktree, such as a loop's progress file.
  runDir: string;
}

export type { QuestionInput } from './run-questions.js';
export type AskInput = { ticket: string; helper: string; brief: string };
export type AskResult = { ok: true; answer: string } | { ok: false; error: string };

export type StartInput = {
  defId: string;
  instruction: string;
  // One of the two: repoIds with a single entry starts the same run as repoId.
  repoId?: string;
  repoIds?: string[];
  // Kept only when a saved group has this name and exactly these repositories.
  repoGroupName?: string;
  docDirId: string;
  startKind?: 'chat' | 'write' | 'implement';
  priorArtifact?: string;
  photos?: string[];
};

export type DecisionInput = {
  nodeId: string;
  visit: number;
  action: 'approve' | 'reject' | 'proceed' | 'extra_rework' | 'continue' | 'release' | 'rework_task' | 'rule_findings' | 'loop_more' | 'loop_next_model' | 'commit_changes' | 'tell' | 'go_without'
    | 'job_answer' | 'job_retest';
  artifactVersion?: number;
  comment?: string;
  reworkTo?: string;
  taskId?: string;
  rulings?: Record<string, 'fix' | 'keep'>;
  photos?: string[];
  // Of an approval before a push: what the screen showed of each repository.
  seen?: SeenInput;
  // Of an approval or a rejection before a push: what to do with each open problem, by its D number.
  choices?: Choices;
  // Set by the hub for an answer that came over Telegram; the dashboard cannot send it.
  via?: 'telegram';
};

export type ResolveAction = 'retry' | 'skip' | 'abort' | 'recheck';
export type ResolveOptions = { taskId?: string; visit?: number };
// list is a position in waitLists of the wait being answered.
type LimitPick = { list: number; role: { ai: Ai; model: string; effort: string } };
export type LimitChoice = { visit: number; taskId?: string } & ({ action: 'use'; picks: LimitPick[] } | { action: 'ignore' } | { action: 'auto'; on: boolean });
type DecisionRecord = Omit<FlowRun['decisions'][number], 'active' | 'at'>;
type TaskChange = (s: StepState, t: TaskState, r: FlowRun) => void;

type MultiRun = FlowRun & { repos: RunRepo[] };
type Source = { repoId: string; repoPath: string };
// How a run begins once its worktrees are there.
type Opening = { startId: string; skipped: string[]; docDirPath: string; priorArtifact?: string; photos: Photo[] };

type Signal = { promise: Promise<void>; resolve: () => void };

type CallGuard = { step: (r: FlowRun) => boolean; attempt: (r: FlowRun, attemptId: string) => boolean };
type CallRegistry = { controllers: Map<string, AbortController>; inflight: Map<string, Promise<unknown>> };
type NextPause = Extract<Pause | TaskPause, { kind: 'failure' | 'review_exhausted' | 'merge_conflict' | 'loop_max' }>;
type NextSpot = { nodeId: string; taskId?: string; kind: NextPause['kind'] };
// What a call may do: only read, or write as an implementation or as an AI task, each with its own switch.
type Access = 'read' | 'implement' | 'job';
type LimitCall = Pick<AgentCall, 'roles' | 'limitKind' | 'writes' | 'side' | 'job'>;
type BlockedRole = { role: Assignee; check: Extract<LimitCheck, { ok: false }> };
// swapped: the model a person picked stands in, since the list itself is over its limit.
type RolePick = { override?: RoleOverride; swapped?: true } & (
  // ignored: the person's choice that let the call past a check that stopped it; a call the check let through has none, whatever was chosen.
  | { ok: true; used: Assignee; index: number; before: LimitSnapshot; fellBack: NonNullable<Attempt['fellBack']>; ignored?: RoleOverride }
  | { ok: false; pause: PauseBody }
);

type ConsultAnswer = ConsultResult | { ok: false; reason: string; called: false; refused: 'limit' | 'permission' | 'photos' };

type AskTicket = {
  runId: string;
  nodeId: string;
  lane?: string;
  taskId?: string;
  repoId?: string;
  attemptId: string;
  askKey: string;
  cwd: string;
  controllers: Set<AbortController>;
  guard: CallGuard;
  registry: CallRegistry;
};
type AskCut = 'parent' | 'timeout' | 'request';
// called: the side call was made, so the ask keeps its count.
type AskReply = { ok: true; answer: string } | { ok: false; error: string; called: boolean };
type AskSetup = { live: (r: FlowRun) => boolean; timeoutMs: number; signal: AbortSignal; cutText: () => string | null; droppedText: () => string };

type LiveContext = StepContext & CallRegistry & {
  dead: boolean;
  docDir: string;
  changed: Signal;
  aborting: boolean;
  stopper: AbortController;
};

const STOP_WAIT_MS = 8_000;
// A timer set for longer would wake late by however long the PC slept meanwhile.
const TIMER_MAX_MS = 60_000;
const DUE_RETRY_MS = 5_000;
const TIMEOUT_MS: Record<StepKind, number> = {
  chat: 20 * 60_000, write: 30 * 60_000, implement: 90 * 60_000, review: 30 * 60_000, approve: 60_000, report: 60_000,
  job: 120 * 60_000,
};
const MCP_DIR = path.join(FLOW_DIR, 'job-mcp');
const STALE: CallResult = { type: 'stale' };
const ASK_DRAIN_MS = 5_000;
// Ends before the 600000 ms command limit the brief asks the AI to set, so the answer or refusal still reaches the command output.
const HELPER_TIMEOUT_MS = 9 * 60_000;
// Definitions fill askLimit only next to askable; a node asked through the conductor alone gets the same default.
const DEFAULT_ASK_LIMIT = 3;
const NOT_APPLIED = '권한 검사에 걸려 답을 적용하지 못함(이유는 새 정지에 있음)';
const ASK_GONE = '이 표가 없거나 끝난 호출의 것임';
const ASK_CUT: Record<AskCut, string> = { parent: '묻던 호출이 끝나 끊김', timeout: '도움 호출 시간 초과', request: '묻기 요청이 끊김' };
const cutOf = (signal: AbortSignal) => new Promise<null>((resolve) => {
  if (signal.aborted) resolve(null);
  else signal.addEventListener('abort', () => resolve(null), { once: true });
});

const DEFAULT_WORKTREE: WorktreeOps = {
  repositoryKey: worktreeOps.repositoryKey,
  readRepositoryKey: worktreeOps.readRepositoryKey,
  runLocation: worktreeOps.runLocation,
  tasksFolder: worktreeOps.tasksFolder,
  makeFlowFolder: worktreeOps.makeFlowFolder,
  checkOwnership: worktreeOps.checkOwnership,
  runWorktreeState: worktreeOps.runWorktreeState,
  createRunWorktree: worktreeOps.createRunWorktree,
  snapshotRepo: worktreeOps.snapshotRepo,
  headOf: worktreeOps.headOf,
  inHead: worktreeOps.inHead,
  commitAll: worktreeOps.commitAll,
  diffRange: worktreeOps.diffRange,
  diffSince: worktreeOps.diffSince,
  commitsSince: worktreeOps.commitsSince,
  diffStatSince: worktreeOps.diffStatSince,
  diffSummary: worktreeOps.diffSummary,
  writeDiff: worktreeOps.writeDiff,
  removeRunWorktree: worktreeOps.removeRunWorktree,
  removeRunFolders: worktreeOps.removeRunFolders,
  taskLocation: worktreeOps.taskLocation,
  createTaskWorktree: worktreeOps.createTaskWorktree,
  mergeTask: worktreeOps.mergeTask,
  removeTaskWorktree: worktreeOps.removeTaskWorktree,
  keepTaskBranch: worktreeOps.keepTaskBranch,
  abortLeftoverMerge: worktreeOps.abortLeftoverMerge,
  mergeOfOthers: worktreeOps.mergeOfOthers,
  isAncestor: worktreeOps.isAncestor,
  mergeCommitOf: worktreeOps.mergeCommitOf,
  findMerge: worktreeOps.findMerge,
  readChanges: worktreeOps.readChanges,
  readStatus: worktreeOps.readStatus,
  commitParts: worktreeOps.commitParts,
  branchCommits: worktreeOps.branchCommits,
  commitTree: worktreeOps.commitTree,
  matchIndex: worktreeOps.matchIndex,
  currentBranch: worktreeOps.currentBranch,
  isMerging: worktreeOps.isMerging,
};

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const bad = (message: string) => new FlowError('bad_request', message);
const conflict = (message: string) => new FlowError('conflict', message);
const busy = (message: string) => new FlowError('conflict', message, undefined, 'busy');
const nodeOf = (def: FlowDefinition, id: string) => def.nodes.find((n) => n.id === id);
const accessOf = ({ writes, job }: { writes: boolean; job?: unknown }): Access => (!writes ? 'read' : job ? 'job' : 'implement');
const attemptsOf = (run: FlowRun) => Object.values(run.steps).flatMap((s) => s.attempts);
const isOpen = (a: Attempt) => a.termination === 'running' || a.termination === 'unconfirmed';
const pauseAt = (s: StepState, lane?: string) => lane === undefined ? s.pause : s.tasks?.[lane]?.pause;
const queueTask: TaskChange = (_s, t) => { t.status = 'queued'; };
const sameOverride = (a: RoleOverride | undefined, b: RoleOverride | undefined) => JSON.stringify(a) === JSON.stringify(b);
const samePauseAt = (a: PauseAt, b: PauseAt) => a.claude === b.claude && a.codex === b.codex && a.gemini === b.gemini;
const earliest = (times: Array<number | null>) => {
  const known = times.flatMap((time) => (time === null ? [] : [time]));
  return known.length > 0 ? Math.min(...known) : null;
};

// comment: what the person says to the worker, for 'tell' only.
function answerNeed(s: StepState, { need, without }: NeedsPause, d: DecisionInput, taskId: string | undefined, at: number): void {
  const text = d.action === 'tell' && typeof d.comment === 'string' && !isBlank(d.comment) ? d.comment.trim() : undefined;
  (s.needAnswers ??= []).push({
    ...(taskId !== undefined && { taskId }), need, without, ...(text !== undefined && { text }), ...(d.action === 'go_without' && { goWithout: true as const }), at,
  });
}

function isNextPause(pause: Pause | TaskPause | undefined): pause is NextPause {
  return pause?.kind === 'failure' || pause?.kind === 'review_exhausted' || pause?.kind === 'merge_conflict' || pause?.kind === 'loop_max';
}

function askOpinion(reason: string): Opinion {
  return { decision: 'ask', reason, by: '지휘자' };
}

const NEXT_CHOICES = {
  retry: '같은 담당으로 다시 시도',
  proceed: '남은 지적을 두고 진행',
  extra_rework: '한 번 더 고침',
  rework_task: '이미 합쳐진 작업 위에서 AI가 다시 함',
  loop_more: '처음 최대 바퀴만큼 더 돌림',
  loop_next_model: '구현 담당 목록의 다음 모델로 더 돌림',
  ask: '사람에게 넘김',
};
type NextChoice = keyof typeof NEXT_CHOICES | `tier_up:${string}`;

type Rulings = Record<string, 'fix' | 'keep'>;

function rulingsOf(value: unknown, findings: ReviewFinding[]): Rulings {
  const ids = findings.map((f) => f.id!);
  if (!isRecord(value) || Object.keys(value).length !== ids.length
    || !ids.every((id) => Object.hasOwn(value, id) && (value[id] === 'fix' || value[id] === 'keep'))) {
    throw bad('모든 지적에 고침·둠을 골라야 함');
  }
  return Object.fromEntries(ids.map((id) => [id, value[id] as 'fix' | 'keep']));
}

function isReviewed(def: FlowDefinition, node: StepNode): boolean {
  return node.kind === 'review' || (node.kind === 'job' && !isPush(node) && mergeReviewerBefore(def, node.id) !== null);
}

// Whether going back to target redoes what the review step looks at, so that its rulings no longer apply.
function redoesReviewed(r: FlowRun, reviewId: string, target: string): boolean {
  const order = mainPath(r.definition);
  if (reviewTargetOf(r.definition, nodeOf(r.definition, reviewId)!) !== 'artifact') {
    // The changes are what the implementation made: a document step between it and the review does not count.
    return order.indexOf(target) < order.findIndex((id) => nodeOf(r.definition, id)?.kind === 'implement');
  }
  return order.slice(order.indexOf(target) + 1, order.indexOf(reviewId)).some((id) => {
    const kind = nodeOf(r.definition, id)?.kind;
    return kind === 'chat' || kind === 'write';
  });
}

function logPersonRuling(r: FlowRun, nodeId: string, taskId: string | undefined, rulings: Rulings, repeats: number, at: number): void {
  const count = (action: 'fix' | 'keep') => Object.values(rulings).filter((v) => v === action).length;
  (r.conductor ??= { log: [] }).log.push({
    at, nodeId, ...(taskId !== undefined && { taskId }), kind: 'findings', decision: `고침 ${count('fix')} · 둠 ${count('keep')}`,
    reason: '사람이 고름', findingIds: Object.keys(rulings), by: '사람', applied: 'person', ...(repeats > 0 && { repeats }),
  });
}

const isRejected = (s: StepState) => s.reviewRounds?.['']?.results.some((result) => result?.verdict === 'reject') === true;

// Going on with what is left lets every finding of the stop be; only a conductor that chose it has a reason.
function letRestBe(
  s: StepState, pause: { findings: ReviewFinding[]; opinion?: Opinion }, by: 'conductor' | undefined, round: number, taskId: string | undefined,
): void {
  const reason = by && pause.opinion?.reason;
  saveRulings(s, { items: pause.findings.map((finding) => ({ finding, action: 'keep', reason })), by: by ? '지휘자' : '사람', round, taskId });
}

// A fix past the review limit is the person's choice, so it counts as one more allowed round.
function queueTaskFix(s: StepState, taskId: string, findings: ReviewFinding[], maxRework: number): void {
  const rework = (s.taskRework[taskId] ??= { count: 0, extra: 0 });
  if (rework.count >= maxRework + rework.extra) rework.extra += 1;
  rework.pendingFix = { findings };
  delete rework.recheckOf;
}

const keyOf = (real: string) => (process.platform === 'win32' ? real.toLowerCase() : real);
function canonicalPath(target: string | undefined | null): string | undefined {
  try {
    return target ? fs.realpathSync.native(target) : undefined;
  } catch {
    return undefined;
  }
}
const stemOf = (kind: ArtifactRecord['kind'], nodeId: string) => (kind === 'report' ? 'report' : kind === 'prior' ? 'prior' : nodeId);
const describeHandle = (h: AgentHandle) => (h.kind === 'process' ? `프로세스 ${h.pid}` : `Codex 턴 ${h.turnId}`);
const firstLine = (text: string) => text.split('\n')[0];
const skipDetailOf = (pause: Extract<Pause, { kind: 'limit_wait' | 'failure' | 'recovery' | 'job' }>) => (pause.kind === 'limit_wait' ? `한도로 건너뜀(${pause.reason})`
  : pause.kind === 'job' ? skipReason(pause)
  : pause.kind === 'failure' ? `실패해 건너뜀(${firstLine(pause.error)})` : `중단된 뒤 건너뜀(${firstLine(pause.reason)})`);

function newSignal(): Signal {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}
// A dead context's waiters would otherwise wake at once on every call and spin a loop that races them.
const NEVER: Signal = { promise: new Promise<void>(() => {}), resolve: () => {} };

// A call that may still be running can write to the run's folders (abandoned counts as ended).
function hasOpenCalls(run: FlowRun): boolean {
  return attemptsOf(run).some(isOpen);
}

// A finished run keeps no task running and no task decision open.
function closeTasks(s: StepState): void {
  for (const t of Object.values(s.tasks ?? {})) {
    delete t.pause;
    if (t.status === 'running' || t.status === 'reviewing') t.status = 'queued';
  }
}

function failTask(r: FlowRun, t: TaskState, failure: Omit<Extract<TaskPause, { kind: 'failure' }>, 'visit'>, now: number): void {
  r.pauseSeq += 1;
  t.status = 'failed';
  t.pause = { ...failure, visit: r.pauseSeq, since: sinceOf(t, failure.kind, now) };
}

// The tasks whose wait is over start again from the stage they stopped at, except one that has a call that may still run.
function endTaskWaits(r: FlowRun, s: StepState, liveSide: ReadonlySet<string>, now: number, over: (wait: LimitWait) => boolean): void {
  for (const [taskId, t] of Object.entries(s.tasks ?? {})) {
    if (t.pause?.kind !== 'limit_wait' || !over(t.pause)) continue;
    const unended = taskRetryBlock(s, taskId, liveSide);
    if (unended) {
      failTask(r, t, unendedFailure(t.pause, unended), now);
      continue;
    }
    delete t.pause;
    t.status = 'queued';
  }
}

// Finished work whose merge failed: retrying it merges again instead of building the task over.
const mergeLeft = (t: TaskState) => t.worktree !== undefined && t.stage === undefined && (t.rework === undefined || t.rework.keptBranch !== undefined);

// note: why the conductor tries again. Without one it is the person who does.
function noteRetry(spot: StepState | TaskState, note: string | undefined): void {
  if (note === undefined) delete spot.retryNote;
  else spot.retryNote = note;
}

// Only noted here. The step carries it out in the turn of the merges, one of which can be under way right now.
function answerStray(s: StepState, { repos, foundBy, running }: StrayPause, approved: boolean, taskId?: string): void {
  const answered = new Set(repos.map(({ repoId }) => repoId));
  s.strayAnswers = [
    ...(s.strayAnswers ?? []).filter(({ repoId }) => !answered.has(repoId)),
    ...repos.map(({ repoId, head, tree }) => ({
      repoId, ...(taskId !== undefined && { taskId }), ...(approved && { approved: { head: head!, tree: tree! } }), ...(foundBy !== undefined && { foundBy }), running,
    })),
  ];
}

function requireApprovable({ repos }: StrayPause): void {
  const blocked = repos.flatMap((repo) => repo.blocked ?? []);
  if (blocked.length > 0) throw conflict(`커밋하고 계속할 수 없음: ${blocked.join('\n')}`);
}

function emptyStep(nodeId: string): StepState {
  return { nodeId, status: 'pending', attempts: [], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [] };
}

function defaultTimer(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

function defaultId(): string {
  return `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
}

function indexLockOf(worktree: string): string | null {
  const dotGit = path.join(worktree, '.git');
  let gitDir: string;
  try {
    if (fs.statSync(dotGit).isDirectory()) {
      gitDir = dotGit;
    } else {
      // A linked worktree has a .git file pointing at its private folder under the main repository's .git/worktrees.
      const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!match) return null;
      gitDir = path.resolve(worktree, match[1].trim());
    }
  } catch {
    return null;
  }
  const lock = path.join(gitDir, 'index.lock');
  return fs.existsSync(lock) ? lock : null;
}

function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

export class FlowEngine extends EventEmitter {
  private readonly caps: typeof AGENT_CAPS;
  private readonly wt: WorktreeOps;
  private readonly remote: RemoteOps;
  private readonly newId: () => string;
  private readonly busy = new Set<string>();
  private readonly active = new Map<string, LiveContext>();
  private readonly sideCalls = new Map<string, CallRegistry>();
  private readonly loops = new Map<string, Promise<void>>();
  private readonly conductorQueue = new Map<string, Promise<void>>();
  private readonly tickets = new Map<string, AskTicket>();
  private readonly again = new Set<string>();
  // Runs whose worktrees are being made, or taken away again after a start that broke off.
  private readonly creating = new Set<string>();
  private readonly claimedPhotos = new Set<string>();
  private readonly starts = new Set<Promise<unknown>>();
  private readonly calls = new Set<Promise<unknown>>();
  private readonly judgments = new Set<Promise<void>>();
  private readonly questions: RunQuestions;
  private readonly timer: NonNullable<FlowEngineDeps['timer']>;
  // The earliest time a limit wait of each run ends by itself.
  private readonly dueAt = new Map<string, number>();
  private clearTimer: (() => void) | undefined;
  // Run id, then attempt id. Kept out of the run: a write saves the whole file, and the dashboard takes a new rev for an answer.
  private readonly contexts = new Map<string, Map<string, number>>();
  private recovering = false;
  private stopped = false;
  private stopping: Promise<void> | null = null;

  constructor(private readonly deps: FlowEngineDeps) {
    super();
    this.caps = deps.caps ?? AGENT_CAPS;
    this.wt = { ...DEFAULT_WORKTREE, ...deps.worktree };
    this.remote = deps.remote ?? remoteOps;
    this.newId = deps.newId ?? defaultId;
    this.timer = deps.timer ?? defaultTimer;
    this.questions = new RunQuestions({
      agent: deps.agent, wt: this.wt, remote: this.remote, now: deps.now, newId: this.newId, runDir: deps.runDir, calls: this.calls,
      photos: this.deps.photos,
      acquire: (runId) => this.acquire(runId),
      getRun: (runId) => this.getRun(runId),
      write: (runId, mutate) => this.write(runId, mutate),
      folders: (run) => this.runPaths(run, this.deps.policy()).usable,
      readArtifact: (runId, artifactId) => this.readArtifact(runId, artifactId),
      modelProblems: (role) => {
        const policy = this.deps.policy();
        return this.assigneeProblems('질문', role, 'read', policy, true, this.missingAis(policy));
      },
      limitProblem: async ({ ai, model }) => {
        const check = checkLimit(await this.readLimit(ai, model), 'review', this.deps.now(), this.deps.policy().pauseAt());
        return check.ok ? null : check.reason;
      },
      confirm: (call) => this.confirmAttempt(call),
    });
  }

  async start(input: StartInput): Promise<FlowRun> {
    if (this.stopped) throw conflict('작업 루틴 엔진이 멈춰 있음');
    const fields = isRecord(input) ? input : ({} as Partial<StartInput>);
    const photos = this.pendingPhotos(fields.photos);
    for (const { id } of photos) this.claimedPhotos.add(id);
    try {
      return await this.startRun(fields, photos);
    } finally {
      for (const { id } of photos) this.claimedPhotos.delete(id);
    }
  }

  private async startRun(input: Partial<StartInput>, photos: Photo[]): Promise<FlowRun> {
    const policy = this.deps.policy();
    const {
      defId, instruction, repoId, repoIds, repoGroupName, docDirId, startKind, priorArtifact,
    } = input;
    if (!isSafeId(defId)) throw bad('작업 루틴 id가 올바르지 않음');
    if (repoId !== undefined && repoIds !== undefined) throw bad('repoId와 repoIds는 함께 쓸 수 없음');
    const ids: unknown = repoIds ?? [repoId];
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every(isSafeId) || !isSafeId(docDirId)) throw bad('저장소·문서 폴더 id가 올바르지 않음');
    if (repoGroupName !== undefined && typeof repoGroupName !== 'string') throw bad('저장소 묶음 이름이 올바르지 않음');
    if (typeof instruction !== 'string' || isBlank(instruction)) throw bad('작업 지시가 비어 있음');
    if (startKind !== undefined && startKind !== 'chat' && startKind !== 'write' && startKind !== 'implement') throw bad('시작 단계 종류가 올바르지 않음');
    if (priorArtifact !== undefined && (typeof priorArtifact !== 'string' || isBlank(priorArtifact))) throw bad('앞 산출물이 비어 있음');
    if (policy.isEmpty()) throw bad('허용 목록이 비어 있음: config.json의 flow에 조합·저장소·문서 폴더를 넣어야 함');

    const resolved = this.deps.catalog.resolve(defId);
    if (!resolved.ok) throw bad(`작업 루틴을 쓸 수 없음: ${resolved.reasons.join(' ')}`);
    const def = structuredClone(resolved.def);
    const order = mainPath(def);
    let startId = order[0];
    if (startKind !== undefined) {
      const matches = order.filter((id) => nodeOf(def, id)?.kind === startKind);
      if (matches.length !== 1) throw bad(`시작 단계로 쓸 ${startKind} 노드가 경로에 하나여야 함(${matches.length}개)`);
      startId = matches[0];
      if (order.slice(0, order.indexOf(startId)).some((id) => nodeOf(def, id)?.kind === 'approve')) {
        throw bad('시작 단계 앞에 사람 확인이 있어 그 단계부터 시작할 수 없음');
      }
    }
    const multi = ids.length > 1;
    const problems = [
      ...this.idProblems(policy, [...new Set(ids)], docDirId), ...(multi ? this.multiProblems(def, ids) : []), ...this.startProblems(def, startId, policy),
    ];
    if (problems.length > 0) throw bad(problems.join('\n'));

    const sources = ids.map((id): Source => {
      const repoPath = canonicalPath(policy.repoPath(id));
      if (!repoPath) throw bad(`저장소 경로 없음: ${id}`);
      return { repoId: id, repoPath };
    });
    const docDirPath = canonicalPath(policy.docDirPath(docDirId));
    if (!docDirPath) throw bad(`문서 폴더 경로 없음: ${docDirId}`);
    const [{ repoId: firstId, repoPath }] = sources;
    const read = multi ? await this.readSources(sources) : undefined;
    const repoKey = read ? read[0].repoKey : this.sourceKey(sources[0]);
    const targets = def.nodes.some(({ kind }) => kind === 'job') ? await this.readTargets(sources) : undefined;
    if (this.stopped) throw conflict('작업 루틴 엔진이 멈춰 있음');
    const runId = this.newId();
    const now = this.deps.now();
    const run: FlowRun = {
      id: runId, rev: 0, defId, defName: def.name, definition: def, instruction, ...(photos.length > 0 && { instructionPhotos: photos }),
      repoId: firstId, repoKey, repoPath, docDirId, docDirPath,
      status: 'running', current: startId, steps: Object.fromEntries(def.nodes.map((n) => [n.id, emptyStep(n.id)])),
      artifacts: [], chat: [], decisions: [], card: 'open', pauseSeq: 0, createdAt: now, updatedAt: now,
    };
    const skipped = order.slice(0, order.indexOf(startId));
    if (read) {
      run.repos = read.map((repo) => ({ ...repo, state: 'planned', ...this.wt.runLocation(runId, repo.repoId) }));
      run.branch = this.wt.runLocation(runId).branch;
      if (policy.repoGroups().some((group) => group.name === repoGroupName && group.repoIds.length === ids.length
        && group.repoIds.every((id) => ids.includes(id)))) run.repoGroupName = repoGroupName;
    }
    for (const { repoId: id, target } of targets ?? []) setRepoGit(run, id, { target });
    if (read || targets) {
      // The settings may have changed while the repositories were read.
      const latest = this.deps.policy();
      const changed = [...this.runPaths(run, latest).problems, ...(targets ? this.startProblems(def, startId, latest) : [])];
      if (changed.length > 0) throw bad(changed.join('\n'));
    }
    this.creating.add(runId);
    try {
      this.withCopies(runId, photos, () => this.afterWrite(this.deps.store.create(run)));
    } catch (err) {
      this.creating.delete(runId);
      throw err;
    }

    if (isMultiRepo(run)) return this.whileMaking(runId, () => this.makeRepos(run, { startId, skipped, docDirPath, priorArtifact, photos }));

    let made: Awaited<ReturnType<WorktreeOps['createRunWorktree']>>;
    try {
      made = await this.wt.createRunWorktree(repoPath, runId);
    } catch (err) {
      this.creating.delete(runId);
      this.closeStart(runId);
      if (/not a git repository/i.test(messageOf(err))) throw bad(`git 저장소가 아님: ${firstId}`);
      throw err;
    }
    this.creating.delete(runId);
    const current = this.mustGet(runId);
    if (current.finishedAt !== undefined || this.stopped) {
      this.closeStart(runId, made);
      return this.mustGet(runId);
    }
    let prior: ArtifactRecord | undefined;
    if (priorArtifact !== undefined) {
      try {
        prior = this.artifactRecord(current, startId, docDirPath, { kind: 'prior', text: priorArtifact });
      } catch (err) {
        this.closeStart(runId, made);
        throw bad(messageOf(err));
      }
    }
    const started = this.write(runId, (r) => {
      r.worktree = made.worktree;
      r.branch = made.branch;
      r.baseCommit = made.baseCommit;
      for (const id of skipped) r.steps[id].status = 'skipped';
      if (prior) r.artifacts.push(prior);
    });
    this.deps.photos.dropPending(photos);
    this.wake(runId);
    return started;
  }

  // Copies are made just before the record names them, and go again when it could not be written.
  private withCopies<T>(runId: string, photos: Photo[], write: () => T): T {
    if (photos.length === 0) return write();
    this.deps.photos.copy(runId, photos);
    try {
      return write();
    } catch (err) {
      this.deps.photos.dropCopies(runId, photos);
      throw err;
    }
  }

  private pendingPhotos(ids: string[] | undefined): Photo[] {
    const photos = this.deps.photos.pending(ids);
    if (photos.some(({ id }) => this.claimedPhotos.has(id))) throw conflict('다른 실행에서 사용 중인 사진이 들어 있음. 잠시 뒤 다시 시도해야 함');
    return photos;
  }

  // A pending file can outlast its message. Sent again, its copy would take the place of the first one.
  private unsentPhotos(run: FlowRun, ids: string[] | undefined): Photo[] {
    const photos = this.pendingPhotos(ids);
    const sent = new Set(photosOf(run).map(({ id }) => id));
    if (photos.some(({ id }) => sent.has(id))) throw bad('이미 보낸 사진이 들어 있음. 빼거나 다시 붙여야 함');
    return photos;
  }

  private sourceKey({ repoId, repoPath }: Source): string {
    try {
      return this.wt.repositoryKey(repoPath);
    } catch (err) {
      if (/not a git repository/i.test(messageOf(err))) throw bad(`git 저장소가 아님: ${repoId}`);
      throw err;
    }
  }

  private async readSources(sources: Source[]): Promise<Array<Source & { repoKey: string; baseCommit: string }>> {
    const read = await Promise.all(sources.map(async (source) => {
      const { repoId, repoPath } = source;
      let repoKey: string;
      try {
        repoKey = await this.wt.readRepositoryKey(repoPath);
      } catch (err) {
        throw bad(`git 저장소로 읽지 못함: ${repoId}\n${messageOf(err)}`);
      }
      try {
        return { ...source, repoKey, baseCommit: await this.wt.headOf(repoPath) };
      } catch (err) {
        throw bad(`저장소의 기준 커밋을 읽지 못함(커밋이 하나도 없으면 쓸 수 없음): ${repoId}\n${messageOf(err)}`);
      }
    }));
    for (const [at, { repoId, repoKey }] of read.entries()) {
      const same = read.slice(0, at).find((other) => other.repoKey === repoKey);
      if (same) throw bad(`같은 git 저장소라 함께 쓸 수 없음: ${same.repoId}, ${repoId}`);
    }
    return read;
  }

  // Where the AI tasks of the run push to: what the branch each repository is on follows.
  private async readTargets(sources: Source[]): Promise<Array<{ repoId: string; target: RepoTarget }>> {
    const problems: string[] = [];
    const targets: Array<{ repoId: string; target: RepoTarget }> = [];
    const found = await Promise.all(sources.map(async ({ repoId, repoPath }) => {
      try {
        return { repoId, target: await this.remote.readTarget(repoPath) };
      } catch (err) {
        return { repoId, target: null, error: messageOf(err) };
      }
    }));
    for (const { repoId, target, error } of found) {
      if (target) targets.push({ repoId, target });
      else if (error !== undefined) problems.push(`저장소 ${repoId}: 현재 브랜치의 upstream을 읽지 못함: ${error}`);
      else {
        problems.push(`저장소 ${repoId}: 현재 브랜치가 원격 브랜치를 upstream으로 두고 있지 않아 AI 작업이 합치고 푸시할 곳을 알 수 없음`
          + '(upstream이 없거나, 로컬 브랜치이거나, 브랜치가 아닌 커밋이 체크아웃되어 있음)');
      }
    }
    if (problems.length > 0) throw bad(problems.join('\n'));
    return targets;
  }

  // Beyond what a run in one repository needs. The start step does not matter for the loop: a rejection can lead back to a step before it.
  private multiProblems(def: FlowDefinition, repoIds: string[]): string[] {
    const loops = def.nodes.filter((node) => node.kind === 'implement' && node.implement?.mode === 'loop');
    return [
      ...folderNameProblems(repoIds),
      ...loops.map((node) => `단계 "${stepName(node)}": 반복 구현은 저장소 하나로만 실행할 수 있음`),
    ];
  }

  // No cleanup or recovery begins on the run meanwhile, and stop() waits for the work.
  private async whileMaking<T>(runId: string, work: () => Promise<T>): Promise<T> {
    this.creating.add(runId);
    const making = work();
    this.starts.add(making);
    try {
      return await making;
    } finally {
      this.creating.delete(runId);
      this.starts.delete(making);
    }
  }

  private async makeRepos({ id: runId, repos }: MultiRun, opening: Opening): Promise<FlowRun> {
    let started: FlowRun | undefined;
    try {
      const root = this.wt.runLocation(runId).worktree;
      this.saveFolderId(runId, root, this.wt.makeFlowFolder(root));
      for (const [at, { repoId }] of repos.entries()) {
        await this.makeRepo(runId, repos[at]);
        if (this.stopped || this.mustGet(runId).finishedAt !== undefined) break;
        const ready = (r: FlowRun) => {
          const repo = findRepo(r, repoId)!;
          repo.state = 'ready';
          repo.confirmedHead = repo.baseCommit;
        };
        if (at < repos.length - 1) this.write(runId, ready);
        else started = this.openRepos(runId, root, opening, ready);
      }
    } catch (err) {
      await this.undoStart(runId);
      throw this.withLeftovers(runId, err);
    }
    if (!started) {
      await this.undoStart(runId);
      return this.mustGet(runId);
    }
    this.deps.photos.dropPending(opening.photos);
    this.wake(runId);
    return started;
  }

  private async makeRepo(runId: string, { repoId, repoKey, repoPath, worktree, branch, baseCommit }: RunRepo): Promise<void> {
    const folder = worktree!;
    const save = (folderId: string) => this.saveFolderId(runId, folder, folderId);
    try {
      const folderId = this.wt.makeFlowFolder(folder);
      save(folderId);
      await this.wt.createRunWorktree(repoPath, runId, { repoId, folderId, baseCommit: baseCommit!, onRemade: save });
      const found = await this.wt.checkOwnership(folder, this.mustGet(runId).folderIds?.[folder], repoKey, branch!);
      if (found !== 'ok') throw new Error(`${OWNERSHIP_PROBLEM[found]}: ${folder}`);
    } catch (err) {
      throw new FlowError(err instanceof FlowError ? err.code : 'conflict', `저장소 ${repoId}의 worktree를 만들지 못함: ${messageOf(err)}`);
    }
  }

  // Everything that makes the start complete goes into one save: restart recovery takes a run without a worktree path apart again.
  private openRepos(runId: string, root: string, { startId, skipped, docDirPath, priorArtifact }: Opening, ready: (r: FlowRun) => void): FlowRun {
    let prior: ArtifactRecord | undefined;
    if (priorArtifact !== undefined) {
      try {
        prior = this.artifactRecord(this.mustGet(runId), startId, docDirPath, { kind: 'prior', text: priorArtifact });
      } catch (err) {
        throw bad(messageOf(err));
      }
    }
    try {
      return this.write(runId, (r) => {
        ready(r);
        r.worktree = root;
        for (const id of skipped) r.steps[id].status = 'skipped';
        if (prior) r.artifacts.push(prior);
      });
    } catch (err) {
      if (prior) this.removeUnsaved(runId, prior);
      throw err;
    }
  }

  private saveFolderId(runId: string, folder: string, folderId: string): void {
    this.write(runId, (r) => { (r.folderIds ??= {})[folder] = folderId; });
  }

  private async undoStart(runId: string): Promise<void> {
    try {
      await this.discardStart(runId);
    } catch (err) {
      logger.warn(`flow could not undo the start of ${runId}: ${messageOf(err)}`);
    }
    this.closeStart(runId);
  }

  // The run is closed by now, so whoever started it would not look there for what stayed.
  private withLeftovers(runId: string, err: unknown): unknown {
    const { leftovers = [] } = this.mustGet(runId);
    if (leftovers.length === 0) return err;
    if (!(err instanceof FlowError)) logger.error(`flow start of ${runId} failed:`, err);
    const left = leftovers.map(({ repoId, folders, reason }) => {
      const unnamed = folders.filter((folder) => !reason.includes(folder));
      return `- ${repoId ?? '실행 폴더'}: ${reason}${unnamed.length > 0 ? ` (${unnamed.join(', ')})` : ''}`;
    });
    return new FlowError(
      err instanceof FlowError ? err.code : 'conflict',
      [messageOf(err), '만들던 것을 다 지우지 못함. 대시보드의 지난 실행에서 이 실행을 열어 정리할 수 있음:', ...left].join('\n'),
      err instanceof FlowError ? err.details : undefined,
    );
  }

  // Takes apart what a start that did not complete has made. What has to stay is recorded with the reason, for a later cleanup.
  private async discardStart(runId: string): Promise<void> {
    for (const repo of runRepos(this.mustGet(runId))) {
      if (repo.state === 'cleaned') continue;
      try {
        await this.checkUnmoved(runId, repo);
        await this.removeRepo(runId, repo);
      } catch (err) {
        this.noteLeftover(runId, messageOf(err), repo.repoId);
      }
    }
    if (runRepos(this.mustGet(runId)).some(({ state }) => state !== 'cleaned')) return;
    try {
      await this.removeRunRoot(runId);
    } catch (err) {
      this.noteLeftover(runId, messageOf(err));
    }
  }

  // No call has worked in a start that did not complete, so a commit on the branch is someone else's.
  private async checkUnmoved(runId: string, repo: RunRepo): Promise<void> {
    this.requireRepoPath(repo);
    const { branch, branchHead, worktree } = await this.wt.runWorktreeState(repo.repoPath, runId, repo.repoId);
    if (branchHead !== undefined && branchHead !== repo.baseCommit) {
      throw conflict(`브랜치 ${branch}가 기준 커밋에서 움직여 지우지 않고 남김: ${worktree}`);
    }
  }

  private requireRepoPath({ repoId, repoPath }: RunRepo): void {
    const found = canonicalPath(repoPath);
    if (!found || keyOf(found) !== keyOf(repoPath)) throw bad(`기록된 저장소 경로를 확인할 수 없음: ${repoId} (${repoPath})`);
  }

  private async removeRepo(runId: string, repo: RunRepo): Promise<void> {
    const { repoId, repoKey, repoPath } = repo;
    this.requireRepoPath(repo);
    await this.wt.removeRunWorktree(repoPath, runId, { repoId, repoKey, folderIds: this.mustGet(runId).folderIds ?? {} });
    const { worktree } = this.wt.runLocation(runId, repoId);
    const tasks = this.wt.tasksFolder(runId, repoId);
    this.write(runId, (r) => {
      const cleaned = findRepo(r, repoId)!;
      cleaned.state = 'cleaned';
      delete cleaned.worktree;
      delete cleaned.branch;
      for (const folder of Object.keys(r.folderIds ?? {})) {
        if (folder === worktree || folder === tasks || folder.startsWith(tasks + path.sep)) delete r.folderIds![folder];
      }
      this.dropLeftover(r, repoId);
    });
  }

  // Only once every repository is cleaned. The branch name goes last: while it is there, the run still has something to clean up.
  private async removeRunRoot(runId: string): Promise<void> {
    const run = this.mustGet(runId);
    await this.wt.removeRunFolders(runId, runRepos(run).map(({ repoId }) => repoId), run.folderIds ?? {});
    this.write(runId, (r) => {
      delete r.worktree;
      delete r.branch;
      delete r.folderIds;
      delete r.leftovers;
    });
  }

  /** Returns the folders that are still there */
  private noteLeftover(runId: string, reason: string, repoId?: string): string[] {
    const folders = [this.wt.runLocation(runId, repoId).worktree, this.wt.tasksFolder(runId, repoId)].filter((folder) => fs.existsSync(folder));
    this.write(runId, (r) => {
      this.dropLeftover(r, repoId);
      (r.leftovers ??= []).push({ ...(repoId !== undefined && { repoId }), folders, reason });
    });
    return folders;
  }

  private dropLeftover(r: FlowRun, repoId?: string): void {
    const left = (r.leftovers ?? []).filter((entry) => entry.repoId !== repoId);
    if (left.length > 0) r.leftovers = left;
    else delete r.leftovers;
  }

  hasLiveWork(): boolean {
    // Cancelling drops the run from `active` at once, and a cut helper call can outlast its loop, so only `calls` still knows about it.
    return [this.creating, this.busy, this.loops, this.conductorQueue, this.judgments, this.calls].some((work) => work.size > 0);
  }

  async chatSend(runId: string, nodeId: string, text: string, visit?: number, photoIds?: string[], via?: 'telegram'): Promise<void> {
    const release = this.acquire(runId);
    try {
      const run = this.openRun(runId);
      const photos = this.unsentPhotos(run, photoIds);
      const step = this.chatStepOf(run, nodeId, visit);
      if (typeof text !== 'string' || (isBlank(text) && photos.length === 0)) throw bad('메시지가 비어 있음');
      if (step.status === 'running') throw conflict('AI 답을 기다리는 중');
      if (run.current !== nodeId || step.pause?.kind !== 'chat') throw conflict('대화를 기다리는 중이 아님');
      const problems = this.nodeProblems(run, nodeId);
      this.withCopies(runId, photos, () => this.write(runId, (r) => {
        const s = r.steps[nodeId];
        r.chat.push({
          nodeId, role: 'user', text: isBlank(text) ? '' : text, at: this.deps.now(), attemptId: '', ...(photos.length > 0 && { photos }), ...(via && { via }),
        });
        delete s.pause;
        s.status = 'running';
        r.status = 'running';
      }));
      this.deps.photos.dropPending(photos);
      if (problems.length > 0) this.pauseStep(runId, nodeId, { kind: 'failure', error: problems.join('\n'), permission: true });
      else this.wake(runId);
    } finally {
      release();
    }
  }

  async chatConfirm(runId: string, nodeId: string, visit?: number, via?: 'telegram'): Promise<void> {
    const release = this.acquire(runId);
    try {
      const run = this.openRun(runId);
      const step = this.chatStepOf(run, nodeId, visit);
      const pause = step.pause;
      if (step.status === 'running') throw conflict('AI 답을 기다리는 중');
      if (run.current !== nodeId || pause?.kind !== 'chat') throw conflict('대화를 기다리는 중이 아님');
      const problems = this.nodeProblems(run, nodeId);
      this.write(runId, (r) => {
        const s = r.steps[nodeId];
        delete s.pause;
        s.status = 'running';
        r.status = 'running';
        r.decisions.push({ nodeId, visit: pause.visit, action: 'confirm', active: true, at: this.deps.now(), ...(via && { via }) });
      });
      if (problems.length > 0) this.pauseStep(runId, nodeId, { kind: 'failure', error: problems.join('\n'), permission: true });
      else this.wake(runId);
    } finally {
      release();
    }
  }

  async decide(runId: string, d: DecisionInput): Promise<void> {
    const release = this.acquire(runId);
    try {
      const run = this.getRun(runId);
      if (!this.approvesPush(run, d)) {
        this.decideNow(runId, d);
        return;
      }
      // Refused before the remotes are read, which can take more than a minute.
      takeChoices(run, d.nodeId, 'approve', d.choices);
      // The run stays held until the approval is saved, so that of two at once the other is refused.
      const seen = await confirmSeen({ wt: this.wt, remote: this.remote }, run, d.seen);
      if (this.stopped) throw busy('작업 루틴 엔진이 멈춰 있음');
      this.decideNow(runId, { ...d, seen });
    } finally {
      release();
    }
  }

  // Only at the stop that is there now: decideNow refuses any other, and that needs no look at the remotes.
  private approvesPush(run: FlowRun, d: DecisionInput): boolean {
    if (!isRecord(d) || d.action !== 'approve' || d.taskId !== undefined || !isSafeId(d.nodeId)) return false;
    const pause = run.steps[d.nodeId]?.pause;
    return pause?.kind === 'approve' && pause.visit === d.visit && pushJobAfter(run.definition, d.nodeId) !== null;
  }

  /** nodeId: the approval before a push, or the step that pushes itself, while it waits for the person */
  async pushPreview(runId: string, nodeId: string): Promise<PushPreview> {
    return pushPreview({ wt: this.wt, remote: this.remote }, this.openRun(runId), nodeId);
  }

  async resolve(runId: string, nodeId: string, action: ResolveAction, opts?: ResolveOptions): Promise<void> {
    const release = this.acquire(runId);
    try {
      await this.resolveNow(runId, nodeId, action, opts);
    } finally {
      release();
    }
  }

  // Answers a limit wait: other models for the blocked lists picked, every blocked list called past its limit, or whether the wait ends by itself.
  async chooseLimit(runId: string, nodeId: string, choice: LimitChoice): Promise<void> {
    const release = this.acquire(runId);
    try {
      this.chooseLimitNow(runId, nodeId, choice);
    } finally {
      release();
    }
  }

  async cancel(runId: string): Promise<void> {
    this.openRun(runId);
    this.cutRunCalls(runId);
    this.write(runId, (r) => {
      const now = this.deps.now();
      const nodeId = r.current ?? mainPath(r.definition).at(-1)!;
      const visit = r.steps[nodeId]?.pause?.visit ?? r.pauseSeq;
      r.decisions.push({ nodeId, visit, action: 'cancel', ...endDetail(r, nodeId), active: true, at: now });
      settleMerged(r, nodeId);
      r.status = 'cancelled';
      r.finishedAt = now;
      for (const s of Object.values(r.steps)) {
        delete s.currentAttemptIds;
        delete s.pause;
        closeTasks(s);
        if (s.status === 'running' || s.status === 'awaiting' || s.status === 'limit_wait' || s.status === 'aborted') {
          s.status = 'cancelled';
          s.endedAt ??= now;
        }
      }
    });
  }

  /** Asks about a run that has ended. Resolves to the question's id once it is saved and the AI was called. */
  askRun(runId: string, input: QuestionInput): Promise<string> {
    return this.questions.ask(runId, input);
  }

  stopQuestion(runId: string, questionId: string): void {
    this.questions.stop(runId, questionId);
  }

  closeCard(runId: string): void {
    if (this.getRun(runId).finishedAt === undefined) throw conflict('끝나지 않은 실행의 카드는 닫을 수 없음');
    this.write(runId, (r) => { r.card = 'closed'; });
  }

  /** Without repoId, every repository of the run that is still there. One that cannot be removed does not keep the others. */
  async cleanup(runId: string, repoId?: string): Promise<void> {
    const release = this.acquire(runId);
    try {
      const run = this.getRun(runId);
      if (this.creating.has(runId)) throw conflict('worktree 생성 중에는 정리할 수 없음');
      if (run.finishedAt === undefined) throw conflict('끝나지 않은 실행은 정리할 수 없음');
      if (isAsking(run)) throw conflict('질문에 답하는 중에는 정리할 수 없음');
      if (hasOpenCalls(run) || run.questions?.some(isOpenQuestion)) throw conflict('종료를 확인하지 못한 AI 호출이 있어 정리할 수 없음');
      if (repoId !== undefined && !usesRepo(run, repoId)) throw bad(`이 실행에 참여하지 않는 저장소: ${repoId}`);
      if (isMultiRepo(run)) {
        await this.whileMaking(runId, () => this.cleanRepos(runId, repoId));
        return;
      }
      const repoPath = canonicalPath(run.repoPath ?? run.repoKey);
      const expectedPath = run.repoPath ?? run.repoKey;
      if (!repoPath || keyOf(repoPath) !== keyOf(expectedPath)
        || (run.repoPath && this.wt.repositoryKey(repoPath) !== run.repoKey)) {
        throw bad(`기록된 저장소 경로를 확인할 수 없음: ${run.repoId}`);
      }
      // Saved before the removal and only once: one that breaks off halfway can leave a folder where git reads a repository around it.
      const lastCommit = run.worktree && run.lastCommit === undefined && await this.wt.headOf(run.worktree).catch(() => undefined);
      if (lastCommit) this.write(runId, (r) => { r.lastCommit = lastCommit; });
      await this.wt.removeRunWorktree(repoPath, runId);
      this.write(runId, (r) => {
        delete r.worktree;
        delete r.branch;
      });
    } finally {
      release();
    }
  }

  private async cleanRepos(runId: string, repoId?: string): Promise<void> {
    const run = this.mustGet(runId);
    const left = runRepos(run).filter((repo) => repo.state !== 'cleaned' && (repoId === undefined || repo.repoId === repoId));
    if (!hasLeftovers(run) || (repoId !== undefined && left.length === 0)) return;
    const failures: string[] = [];
    const attempt = async (work: () => Promise<void>, of?: string) => {
      // stop() only waits for a while, and another engine may take over the files after that.
      if (this.stopped) throw conflict('작업 루틴 엔진이 멈춰 있음');
      try {
        await work();
      } catch (err) {
        const reason = messageOf(err);
        const unnamed = this.noteLeftover(runId, reason, of).filter((folder) => !reason.includes(folder));
        failures.push(`${of ?? '실행 폴더'}: ${reason}${unnamed.length > 0 ? ` (남은 폴더: ${unnamed.join(', ')})` : ''}`);
      }
    };
    for (const repo of left) {
      await attempt(async () => {
        await this.saveLastCommit(runId, repo);
        await this.removeRepo(runId, repo);
      }, repo.repoId);
    }
    if (runRepos(this.mustGet(runId)).every(({ state }) => state === 'cleaned')) await attempt(() => this.removeRunRoot(runId));
    if (failures.length > 0) throw conflict(`정리하지 못하고 남은 것이 있음\n${failures.join('\n')}`);
  }

  // Before the removal and only once, and not for a worktree that will be kept: a saved commit means that the removal has begun.
  private async saveLastCommit(runId: string, repo: RunRepo): Promise<void> {
    if (repo.lastCommit !== undefined) return;
    const { repoId, repoKey, repoPath } = repo;
    this.requireRepoPath(repo);
    if (await this.wt.readRepositoryKey(repoPath) !== repoKey) throw conflict(`원본 저장소가 바뀌어 정리하지 않음: ${repoPath}`);
    const { worktree, branch, folder, branchHead } = await this.wt.runWorktreeState(repoPath, runId, repoId);
    if (branchHead === undefined) return;
    if (folder) {
      const found = await this.wt.checkOwnership(worktree, this.mustGet(runId).folderIds?.[worktree], repoKey, branch);
      if (found !== 'ok' && found !== 'disconnected') return;
    }
    // The HEAD of a worktree that passed the check is this branch, and a disconnected one has no HEAD to read.
    this.write(runId, (r) => { findRepo(r, repoId)!.lastCommit = branchHead; });
  }

  preflight(def: FlowDefinition, fromNodeId: string): string[] {
    return this.startProblems(def, fromNodeId, this.deps.policy());
  }

  async recover(): Promise<void> {
    this.recovering = true;
    clearMcpFiles(MCP_DIR);
    try {
      await this.recoverRuns();
    } finally {
      this.recovering = false;
      for (const run of this.deps.store.list()) this.trackDue(run);
    }
  }

  private async recoverRuns(): Promise<void> {
    // Before the first await: a run that starts while the checks below wait must not be marked as interrupted.
    const changed = this.deps.store.markInterrupted();
    const runs = this.deps.store.list();
    for (const run of changed) this.afterWrite(run);
    const problems: string[] = [];
    for (const run of runs) {
      const recovering = run.finishedAt === undefined && Object.values(run.steps).some((s) => s.pause?.kind === 'recovery');
      try {
        const marked = (r: FlowRun) => Object.values(r.steps)
          .flatMap((s) => [s.pause, ...Object.values(s.tasks ?? {}).map((t) => t.pause)])
          .filter((p): p is Pause | TaskPause => p?.judging === true);
        if (run.finishedAt === undefined && marked(run).length > 0) {
          this.write(run.id, (r) => {
            for (const pause of marked(r)) {
              delete pause.judging;
              pause.opinion = askOpinion('허브 재시작으로 지휘자 판단이 끊김');
            }
          });
        }
        if (recovering || hasOpenCalls(run)) await this.inspect(run.id);
        // Finished ones too: what their start had to leave may be removable by now.
        // Not once the engine stops: stop() waits only for what had begun by then, and another engine may take over the files.
        // Nor while a cleanup is at the same run: it removes the same folders.
        if (!this.stopped && !this.creating.has(run.id) && isMultiRepo(run) && isStartUnfinished(run)) await this.whileMaking(run.id, () => this.discardStart(run.id));
      } catch (err) {
        problems.push(`${run.id}: ${messageOf(err)}`);
      }
    }
    for (const run of runs) {
      try {
        await this.questions.recover(run);
      } catch (err) {
        problems.push(`${run.id}: ${messageOf(err)}`);
      }
    }
    if (problems.length) throw new Error(problems.join('\n'));
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    this.setTimer();
    const waits: Promise<unknown>[] = [];
    for (const [runId, ctx] of [...this.active]) {
      this.kill(ctx);
      for (const work of ctx.inflight.values()) waits.push(work.catch(() => {}));
      try {
        this.write(runId, (r) => {
          for (const s of Object.values(r.steps)) delete s.currentAttemptIds;
        });
      } catch (err) {
        logger.warn(`flow stop could not clear the attempt of ${runId}: ${messageOf(err)}`);
      }
    }
    this.active.clear();
    for (const registry of this.sideCalls.values()) {
      for (const controller of registry.controllers.values()) controller.abort();
      for (const work of registry.inflight.values()) waits.push(work.catch(() => {}));
    }
    waits.push(...[...this.starts].map((work) => work.catch(() => {})));
    waits.push(...this.questions.stopAll());
    // Saved before waiting: if the hub dies during the wait, the files already read as a restart would mark them.
    try {
      for (const run of this.deps.store.markInterrupted()) this.afterWrite(run);
    } catch (err) {
      logger.warn(`flow stop could not save the interrupted runs: ${messageOf(err)}`);
    }
    this.stopping = (async () => {
      if (waits.length === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(waits), new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_WAIT_MS); })]);
      clearTimeout(timer);
    })();
    return this.stopping;
  }

  readArtifact(runId: string, artifactId: string): string | null {
    if (!isSafeId(runId) || !isSafeId(artifactId)) return null;
    const run = this.deps.store.get(runId);
    const record = run?.artifacts.find((a) => a.id === artifactId);
    const docDir = run ? this.deps.policy().docDirPath(run.docDirId) : null;
    if (!record || !docDir) return null;
    const real = containedRealPath(docDir, record.file, { mustExist: true });
    if (!real) return null;
    try {
      return fs.readFileSync(real, 'utf8');
    } catch {
      return null;
    }
  }

  async ask(input: AskInput, signal: AbortSignal): Promise<AskResult> {
    const refuse = (error: string): AskResult => ({ ok: false, error });
    const { ticket, helper, brief } = isRecord(input) ? input : ({} as Partial<AskInput>);
    const id = typeof ticket === 'string' ? ticket : '';
    const entry = this.tickets.get(id);
    const run = entry && !this.stopped ? this.deps.store.get(entry.runId) : null;
    if (!entry || !run) return refuse(ASK_GONE);
    const implement = nodeOf(run.definition, entry.nodeId)?.implement;
    const askable = implement?.askable ?? [];
    const conducted = run.definition.conductor !== undefined;
    let roles: Assignee[] | undefined;
    if (helper === 'conductor') {
      if (!conducted) return refuse('이 흐름에는 지휘자가 없음');
    } else {
      roles = askable.find(({ name }) => name === helper)?.roles;
      const names = [...askable.map(({ name }) => name), ...(conducted ? ['conductor'] : [])];
      if (!roles) return refuse(`허락 목록에 없는 이름: ${String(helper)} (쓸 수 있는 이름: ${names.join(', ')})`);
    }
    if (typeof brief !== 'string' || isBlank(brief)) return refuse('질문이 비어 있음');

    // Checked and counted in one synchronous stretch, so two asks at once cannot both take the last allowed one.
    const limit = implement?.askLimit ?? DEFAULT_ASK_LIMIT;
    let spent = false;
    const counted = this.tryWrite(entry.runId, (r) => {
      if (this.tickets.get(id) !== entry || !entry.guard.attempt(r, entry.attemptId)
        || r.steps[entry.nodeId].attempts.find((a) => a.id === entry.attemptId)?.endedAt !== undefined) return false;
      spent = (r.steps[entry.nodeId].asks?.[entry.askKey] ?? 0) >= limit;
      return !spent;
    }, (r) => {
      const asks = (r.steps[entry.nodeId].asks ??= {});
      asks[entry.askKey] = (asks[entry.askKey] ?? 0) + 1;
    });
    if (!counted) return refuse(spent ? `이 작업에서 물을 수 있는 ${limit}번을 다 씀` : ASK_GONE);

    const cut = new AbortController();
    let cause: AskCut | undefined;
    const end = (why: AskCut) => {
      cause ??= why;
      cut.abort();
    };
    // The end of the asking attempt aborts this through the ticket without naming a cause.
    cut.signal.addEventListener('abort', () => { cause ??= 'parent'; }, { once: true });
    const onRequestEnd = () => end('request');
    if (signal.aborted) onRequestEnd();
    else signal.addEventListener('abort', onRequestEnd, { once: true });
    const timeoutMs = this.deps.helperTimeoutMs ?? HELPER_TIMEOUT_MS;
    const timer = setTimeout(() => end('timeout'), timeoutMs);
    entry.controllers.add(cut);
    const how: AskSetup = {
      live: (r) => this.tickets.get(id) === entry && entry.guard.step(r),
      timeoutMs,
      signal: cut.signal,
      cutText: () => (cause === undefined ? null : ASK_CUT[cause]),
      droppedText: () => (cause === 'timeout' || cause === 'request' ? ASK_CUT[cause] : ASK_GONE),
    };
    try {
      const reply = roles ? await this.askHelper(entry, roles, brief, how) : await this.askConductor(entry, brief, how);
      if (reply.ok) return reply;
      if (!reply.called) this.giveBackAsk(entry);
      return refuse(reply.error);
    } finally {
      clearTimeout(timer);
      entry.controllers.delete(cut);
      signal.removeEventListener('abort', onRequestEnd);
    }
  }

  private decideNow(runId: string, d: DecisionInput, by?: 'conductor'): void {
    const run = this.getRun(runId);
    if (!isRecord(d) || !isSafeId(d.nodeId) || !Number.isInteger(d.visit)) throw bad('결정 형식이 올바르지 않음');
    if (d.photos !== undefined && ((d.action !== 'reject' && d.action !== 'job_answer') || d.taskId !== undefined)) throw bad('사진은 고칠 점이나 AI 작업의 물음에 대한 답에만 붙일 수 있음');
    if (d.choices !== undefined && ((d.action !== 'approve' && d.action !== 'reject') || d.taskId !== undefined)) throw bad('정할 것을 고른 내용은 승인하거나 되돌릴 때만 보낼 수 있음');
    if (d.taskId !== undefined) {
      this.decideTask(runId, run, d, by);
      return;
    }
    if (run.finishedAt !== undefined) {
      this.releaseFinished(runId, run, d);
      return;
    }
    const step = run.steps[d.nodeId];
    const node = nodeOf(run.definition, d.nodeId);
    const pause = step?.pause;
    if (!step || !node || !pause) throw conflict('이 단계에는 기다리는 결정이 없음');
    if (pause.visit !== d.visit) throw conflict('정지가 바뀌었음(오래된 화면이거나 이미 처리됨)');
    // Only a rejection takes the client's comment and reworkTo: on any other decision reworkNotes would read them as
    // a rejection note.
    const sent = d.action === 'reject' ? { comment: d.comment, reworkTo: d.reworkTo } : {};
    const record = withoutUndefined({
      nodeId: d.nodeId, visit: d.visit, action: d.action, artifactVersion: d.artifactVersion, ...sent, by,
    });
    const via = d.via && { via: d.via };
    const consume = (r: FlowRun, extra: Partial<FlowRun['decisions'][number]> = {}) => {
      if (!by) this.logPersonNext(r, d.nodeId, pause, d.action);
      delete r.steps[d.nodeId].pause;
      r.decisions.push({ ...record, ...extra, active: true, at: this.deps.now() });
    };
    // The new stop stays. A person is told that the answer did not count; the conductor reads it from the stop.
    const resumeBlocked = () => {
      const isBlocked = this.blockResume(runId, run, d.nodeId);
      if (isBlocked && !by) throw conflict(NOT_APPLIED);
      return isBlocked;
    };
    const inJob = node.kind === 'job';
    // An AI task is not done with an answer to its stop: the checks that were left are still to come.
    const goOn = (change: (s: StepState, r: FlowRun) => void, extra?: Partial<FlowRun['decisions'][number]>) => this.write(runId, (r) => {
      consume(r, extra);
      const s = r.steps[d.nodeId];
      change(s, r);
      s.status = 'running';
      r.status = 'running';
    });

    switch (d.action) {
      case 'approve': {
        if (pause.kind !== 'approve') throw bad('승인을 기다리는 단계가 아님');
        const artifact = run.artifacts.find((a) => a.id === pause.artifactId);
        if (d.artifactVersion !== pause.artifactVersion || !artifact?.active || artifact.version !== d.artifactVersion) {
          throw conflict('승인하려는 산출물 버전이 지금 보여 주는 것과 다름');
        }
        const chosen = takeChoices(run, d.nodeId, 'approve', d.choices);
        if (resumeBlocked()) return;
        const seen = pushJobAfter(run.definition, d.nodeId) === null ? undefined : d.seen;
        this.write(runId, (r) => {
          consume(r, { ...(seen && { seen }), ...(chosen.length > 0 && { chosen }), ...via });
          keepChosen(r, chosen);
          const s = r.steps[d.nodeId];
          s.status = 'done';
          s.endedAt = this.deps.now();
          r.status = 'running';
        });
        break;
      }
      case 'reject': {
        const photos = this.unsentPhotos(run, d.photos);
        if (pause.kind !== 'approve') throw bad('승인을 기다리는 단계가 아님');
        if (d.artifactVersion !== undefined && d.artifactVersion !== pause.artifactVersion) throw conflict('반려하려는 산출물 버전이 다름');
        const chosen = takeChoices(run, d.nodeId, 'reject', d.choices);
        if (chosen.length > 0 && d.comment !== undefined) throw bad('고른 내용으로 되돌릴 때는 의견을 함께 보낼 수 없음');
        const comment = chosen.length > 0 ? choicesText(run, chosen) : d.comment;
        if (typeof comment !== 'string' || isBlank(comment)) throw bad('반려 사유가 비어 있음');
        const target = d.reworkTo ?? node.approve?.reworkTo;
        const problem = this.reworkTargetProblem(run, d.nodeId, target);
        if (problem) throw bad(problem);
        if (resumeBlocked()) return;
        const rejection = {
          ...record, comment, reworkTo: target, artifactId: pause.artifactId, ...(chosen.length > 0 && { chosen }), ...(photos.length > 0 && { photos }), ...via,
        };
        this.withCopies(runId, photos, () => this.write(runId, (r) => {
          dropKept(r, chosen);
          // Before reworkInPlace, which has all that is still left fixed.
          keepChosen(r, chosen);
          const order = mainPath(r.definition);
          const left = order.slice(order.indexOf(target!), order.indexOf(d.nodeId)).flatMap((id) => leftOf(r.steps[id])).map(({ finding }) => finding);
          this.reworkInPlace(r, d.nodeId, target!, { ...rejection, ...(left.length > 0 && { left }) });
        }));
        this.deps.photos.dropPending(photos);
        break;
      }
      case 'proceed': {
        if (pause.kind !== 'review_exhausted') throw bad('리뷰 재작업 소진 정지가 아님');
        if (resumeBlocked()) return;
        const round = roundOf(run, d.nodeId, pause.taskId);
        if (inJob) {
          goOn((s) => {
            letRestBe(s, pause, by, round, undefined);
            leaveFindings(s.job!, pause.problems ?? pause.findings.length);
          });
          break;
        }
        this.write(runId, (r) => {
          consume(r);
          const s = r.steps[d.nodeId];
          letRestBe(s, pause, by, round, pause.taskId);
          if (pause.taskId !== undefined) {
            if (!s.tasksDone.includes(pause.taskId)) s.tasksDone.push(pause.taskId);
            delete s.taskRework[pause.taskId]?.pendingFix;
            delete s.taskRework[pause.taskId]?.recheckOf;
            s.status = 'running';
          } else {
            s.status = 'done';
            s.endedAt = this.deps.now();
          }
          r.status = 'running';
        });
        break;
      }
      case 'extra_rework': {
        if (pause.kind !== 'review_exhausted') throw bad('리뷰 재작업 소진 정지가 아님');
        const comment = findingsText(pause.findings);
        if (inJob) {
          if (d.reworkTo !== undefined && d.reworkTo !== d.nodeId) throw bad('AI 작업의 한 번 더는 이 단계 안에서만 함');
          if (resumeBlocked()) return;
          goOn((s) => fixFindings(s, pause.findings), { comment });
        } else if (pause.taskId !== undefined) {
          if (d.reworkTo !== undefined && d.reworkTo !== d.nodeId) throw bad('작업별 리뷰의 한 번 더는 이 구현 단계에서만 함');
          if (resumeBlocked()) return;
          const taskId = pause.taskId;
          this.write(runId, (r) => {
            consume(r, { comment });
            const s = r.steps[d.nodeId];
            const rework = (s.taskRework[taskId] ??= { count: 0, extra: 0 });
            rework.extra += 1;
            rework.pendingFix = { findings: pause.findings };
            delete rework.recheckOf;
            s.status = 'running';
            r.status = 'running';
          });
        } else {
          const target = d.reworkTo ?? node.review?.reworkTo;
          const problem = this.reworkTargetProblem(run, d.nodeId, target);
          if (problem) throw bad(problem);
          if (resumeBlocked()) return;
          this.write(runId, (r) => {
            if (!by) this.logPersonNext(r, d.nodeId, pause, d.action);
            this.reworkInPlace(r, d.nodeId, target!, { ...record, comment, reworkTo: target });
            const s = r.steps[d.nodeId];
            s.reworkExtra += 1;
            s.reworkCount += 1;
          });
        }
        break;
      }
      case 'rule_findings': {
        if (pause.kind !== 'conductor_ask') throw bad('지휘자 질문 정지가 아님');
        const rulings = rulingsOf(d.rulings, pause.findings);
        const { items, fix: fixes, repeats } = settleRulings(pause.findings, pause.rulings, rulings);
        const answer = { rulings, ...(repeats > 0 && { repeats }), ...via };
        // Read before the write: reworkInPlace puts away the review document that counts the round.
        const round = roundOf(run, d.nodeId, pause.taskId);
        const keepRuling = (r: FlowRun) => saveRulings(r.steps[d.nodeId], { items, by: '사람', round, taskId: pause.taskId });
        const logPerson = (r: FlowRun) => logPersonRuling(r, d.nodeId, pause.taskId, rulings, repeats, this.deps.now());
        if (inJob) {
          if (fixes.length > 0 && resumeBlocked()) return;
          goOn((s, r) => {
            keepRuling(r);
            if (fixes.length > 0) fixFindings(s, fixes);
            else leaveFindings(s.job!, countProblems(items), isRejected(s) ? 'left' : 'pass');
            logPerson(r);
          }, answer);
        } else if (pause.taskId !== undefined) {
          if (fixes.length > 0 && resumeBlocked()) return;
          const taskId = pause.taskId;
          const max = taskReviewOf(node.implement)?.maxRework ?? 2;
          this.write(runId, (r) => {
            consume(r, answer);
            keepRuling(r);
            const s = r.steps[d.nodeId];
            if (fixes.length > 0) {
              queueTaskFix(s, taskId, fixes, max);
            } else {
              if (!s.tasksDone.includes(taskId)) s.tasksDone.push(taskId);
              delete s.reviewRounds?.[taskId];
              delete s.taskRework[taskId]?.recheckOf;
            }
            s.status = 'running';
            r.status = 'running';
            logPerson(r);
          });
        } else if (fixes.length > 0) {
          const target = node.review?.reworkTo;
          const problem = this.reworkTargetProblem(run, d.nodeId, target);
          if (problem) throw bad(problem);
          if (resumeBlocked()) return;
          const exhausted = step.reworkCount >= (node.review?.maxRework ?? 2) + step.reworkExtra;
          this.write(runId, (r) => {
            keepRuling(r);
            this.reworkInPlace(r, d.nodeId, target!, { ...record, comment: findingsText(fixes), reworkTo: target, ...answer });
            const s = r.steps[d.nodeId];
            s.reworkCount += 1;
            if (exhausted) s.reworkExtra += 1;
            logPerson(r);
          });
        } else {
          this.write(runId, (r) => {
            consume(r, answer);
            keepRuling(r);
            const s = r.steps[d.nodeId];
            s.status = 'done';
            s.endedAt = this.deps.now();
            r.status = 'running';
            logPerson(r);
          });
        }
        break;
      }
      case 'loop_more':
      case 'loop_next_model': {
        if (pause.kind !== 'loop_max') throw bad('반복 최대 바퀴 정지가 아님');
        const next = nextLoopRole(step.loop);
        const moving = d.action === 'loop_next_model';
        if (moving && next >= nodeRoles(node).length) throw bad('다음 모델이 없음');
        if (resumeBlocked()) return;
        const more = node.implement?.loop?.maxRounds ?? DEFAULT_MAX_ROUNDS;
        this.write(runId, (r) => {
          consume(r);
          const s = r.steps[d.nodeId];
          s.loop!.budget += more;
          if (moving) s.loop!.roleIndex = next;
          s.status = 'running';
          r.status = 'running';
        });
        break;
      }
      case 'continue': {
        if (pause.kind === 'job') {
          requireChoice(pause, 'continue');
          if (resumeBlocked()) return;
          goOn((s) => letBe(s.job!, pause), letBeRecord(run, step.job!, pause));
          break;
        }
        if (pause.kind !== 'repo_changed') throw bad('원본 변경 정지가 아님');
        if (resumeBlocked()) return;
        if (inJob) {
          goOn((s) => { s.job!.sourceAccepted = true; });
          break;
        }
        this.write(runId, (r) => {
          consume(r);
          const s = r.steps[d.nodeId];
          s.status = 'done';
          s.endedAt = this.deps.now();
          r.status = 'running';
        });
        break;
      }
      case 'tell':
      case 'go_without': {
        if (pause.kind !== 'needs_person') throw bad('사용자의 준비를 기다리는 정지가 아님');
        if (resumeBlocked()) return;
        this.write(runId, (r) => {
          consume(r, d.action === 'tell' && d.comment !== undefined ? { comment: d.comment } : {});
          const s = r.steps[d.nodeId];
          answerNeed(s, pause, d, pause.taskId, this.deps.now());
          s.status = 'running';
          r.status = 'running';
        });
        break;
      }
      case 'job_answer': {
        const photos = this.unsentPhotos(run, d.photos);
        if (pause.kind !== 'job') throw bad('AI 작업이 답을 기다리는 정지가 아님');
        requireChoice(pause, 'job_answer');
        const { comment } = d;
        if (typeof comment !== 'string' || isBlank(comment)) throw bad('답이 비어 있음');
        if (resumeBlocked()) return;
        this.withCopies(runId, photos, () => goOn(
          (s, r) => answerJob(s.job!, pause, comment, r.decisions.at(-1)!.at), { comment, ...(photos.length > 0 && { photos }), ...askedOf(step.job) },
        ));
        this.deps.photos.dropPending(photos);
        break;
      }
      case 'job_retest': {
        if (pause.kind === 'job') requireChoice(pause, 'job_retest');
        else if (pause.kind !== 'approve' || pushJobAfter(run.definition, d.nodeId) === null) throw bad('다시 테스트를 고를 수 있는 정지가 아님');
        const target = retestJobBefore(run.definition, d.nodeId);
        if (target === null) throw bad('이 앞에 합치고 테스트하는 AI 작업 단계가 없음');
        if (resumeBlocked()) return;
        this.write(runId, (r) => this.reworkInPlace(r, d.nodeId, target, { ...record, reworkTo: target, ...askedOf(step.job), ...via }));
        break;
      }
      case 'commit_changes': {
        if (pause.kind !== 'stray_changes') throw bad('확인할 변경이 있는 정지가 아님');
        requireApprovable(pause);
        if (resumeBlocked()) return;
        this.write(runId, (r) => {
          consume(r);
          const s = r.steps[d.nodeId];
          answerStray(s, pause, true);
          s.status = 'running';
          r.status = 'running';
        });
        break;
      }
      case 'release': {
        if (pause.kind !== 'failure' && pause.kind !== 'recovery') throw bad('해제는 실패·복구 정지에서만 할 수 있음');
        this.write(runId, (r) => {
          this.abandonCalls(r);
          consume(r, endDetail(r, d.nodeId));
          for (const s of Object.values(r.steps)) delete s.currentAttemptIds;
          r.steps[d.nodeId].retryBlockedReason = '종료를 확인하지 못한 AI 호출을 사람이 해제함';
          settleMerged(r, d.nodeId);
          r.status = 'aborted';
          r.finishedAt = this.deps.now();
        });
        return;
      }
      default:
        throw bad('알 수 없는 결정');
    }
    this.wake(runId);
  }

  // Cancel and abort finish a run even while a call's end is unconfirmed; without this a call that stays unknown
  // (or never got a handle) would keep the run from being cleaned up for good. A finished run has no pause, so the client sends
  // the run's pauseSeq as the visit to keep an old screen from releasing.
  private releaseFinished(runId: string, run: FlowRun, d: DecisionInput): void {
    if (d.action !== 'release') throw conflict('이미 끝난 실행');
    if (!run.steps[d.nodeId]) throw bad(`단계가 없음: ${d.nodeId}`);
    if (d.visit !== run.pauseSeq) throw conflict('실행이 바뀌었음(오래된 화면)');
    this.write(runId, (r) => {
      if (this.abandonCalls(r)) r.steps[d.nodeId].retryBlockedReason = '종료를 확인하지 못한 AI 호출을 사람이 해제함';
      r.decisions.push({ nodeId: d.nodeId, visit: d.visit, action: 'release', active: true, at: this.deps.now() });
    });
  }

  // Whether a call of a step was among them, not only of questions.
  private abandonCalls(run: FlowRun): boolean {
    const liveSide = this.liveSideIds(run.id);
    const calls = attemptsOf(run).filter((a) => isOpen(a) && !liveSide.has(a.id));
    const questions = (run.questions ?? []).filter(isOpenQuestion);
    if (calls.length + questions.length === 0) throw bad('종료 미확인 AI 호출이 없어 해제할 것이 없음');
    for (const call of [...calls, ...questions]) call.termination = 'abandoned';
    return calls.length > 0;
  }

  private async resolveNow(runId: string, nodeId: string, action: ResolveAction, opts?: ResolveOptions, by?: 'conductor', note?: string): Promise<void> {
    if (action !== 'retry' && action !== 'skip' && action !== 'abort' && action !== 'recheck') throw bad('알 수 없는 동작');
    const run = this.getRun(runId);
    const step = isSafeId(nodeId) ? run.steps[nodeId] : undefined;
    if (!step) throw bad(`단계가 없음: ${nodeId}`);
    const { taskId, visit } = opts ?? {};
    if (taskId !== undefined) {
      await this.resolveTask(runId, run, nodeId, action, { taskId, visit }, by, note);
      return;
    }
    const pause = step.pause;
    if (visit !== undefined && pause?.visit !== visit) throw conflict('정지가 바뀌었음(오래된 화면이거나 이미 처리됨)');

    if (action === 'recheck' && pause?.kind === 'stray_changes' && run.finishedAt === undefined) {
      if (this.blockResume(runId, run, nodeId)) throw conflict(NOT_APPLIED);
      this.write(runId, (r) => {
        const s = r.steps[nodeId];
        delete s.pause;
        answerStray(s, pause, false);
        s.status = 'running';
        r.status = 'running';
        r.decisions.push({ nodeId, visit: pause.visit, action, active: true, at: this.deps.now() });
      });
      this.wake(runId);
      return;
    }
    if (action === 'recheck' && pause?.kind !== 'limit_wait' && pause?.kind !== 'job') {
      if (run.finishedAt === undefined && !pause) throw conflict('기다리는 정지가 없음');
      const liveSide = this.liveSideIds(runId);
      if (pause?.kind !== 'recovery' && !attemptsOf(run).some((a) => a.pendingCommit || (isOpen(a) && !liveSide.has(a.id)))) {
        throw bad('다시 확인할 것이 없음');
      }
      this.keepAnswer(runId, { nodeId, visit: pause?.visit ?? run.pauseSeq, action });
      await this.inspect(runId);
      const checked = this.mustGet(runId);
      if (checked.finishedAt === undefined && checked.current === nodeId
        && !this.retryBlock(checked, nodeId) && checked.steps[nodeId].attempts.some((a) => a.pendingCommit)) {
        if (this.blockResume(runId, checked, nodeId)) return;
        this.resumeStep(runId, nodeId);
      }
      return;
    }
    if (run.finishedAt !== undefined) throw conflict('이미 끝난 실행');
    if (!pause) throw conflict('기다리는 정지가 없음');

    if (action === 'abort') {
      if (pause.kind === 'chat' || pause.kind === 'approve') throw bad('대화·승인 대기는 취소로 끝냄');
      this.abortRun(runId, { nodeId, visit: pause.visit, action: 'abort' });
      return;
    }
    if (pause.kind === 'limit_wait' && action === 'recheck') {
      this.keepAnswer(runId, { nodeId, visit: pause.visit, action });
      this.endWait(runId, run, nodeId, pause);
      return;
    }
    if (pause.kind === 'job') requireChoice(pause, action);
    const skipsWait = pause.kind === 'limit_wait' && action === 'skip';
    if (pause.kind !== 'failure' && pause.kind !== 'recovery' && pause.kind !== 'job' && !skipsWait) throw bad('실패·복구 정지에서만 할 수 있음');
    if (action === 'retry' && pause.kind === 'recovery' && !run.worktree) throw bad('worktree가 없어 다시 시도할 수 없음(중단·정리만 가능)');
    const blocked = this.retryBlock(run, nodeId);
    if (blocked) throw conflict(blocked);

    if (action === 'retry' || action === 'recheck') {
      if (!by) this.keepAnswer(runId, { nodeId, visit: pause.visit, action });
      if (this.blockResume(runId, run, nodeId)) return;
      this.resumeStep(runId, nodeId, by ? undefined : pause, action === 'retry' ? (s) => {
        retryJob(s.job, pause);
        noteRetry(s, note);
      } : undefined);
      return;
    }
    const refusal = this.skipRefusal(run, nodeId, pause);
    if (refusal) throw bad(refusal);
    if (this.blockPaths(runId, run, nodeId)) throw conflict(NOT_APPLIED);
    const skip = { visit: pause.visit, detail: skipDetailOf(pause) };
    if (step.job) {
      // The step itself does it, once it has seen whether a call of it pushed what nobody approved.
      this.resumeStep(runId, nodeId, undefined, (s, r) => {
        this.logPersonNext(r, nodeId, pause, 'skip');
        s.job!.skip = skip;
      });
      return;
    }
    const unsaved = this.skipStep(runId, nodeId, skip, pause);
    if (unsaved !== null) throw conflict(unsaved);
    this.wake(runId);
  }

  // Kept before anything starts: what follows can stop again at once, and the person has answered all the same.
  private keepAnswer(runId: string, answer: DecisionRecord): void {
    this.write(runId, (r) => { r.decisions.push({ ...answer, active: true, at: this.deps.now() }); });
  }

  // Returns why the step was not skipped: the answers its reviewers gave could not be saved. Nothing has changed then.
  private skipStep(runId: string, nodeId: string, skip: { visit: number; detail: string; by?: 'auto' }, pause?: Pause): string | null {
    const run = this.mustGet(runId);
    const node = nodeOf(run.definition, nodeId)!;
    const answers = skippedReview(node, run.steps[nodeId], skip.detail);
    let doc: ArtifactRecord | undefined;
    if (answers) {
      try {
        const { docDir, problems } = this.runPaths(run, this.deps.policy());
        if (problems.length > 0 || !docDir) throw new Error(problems.join('\n'));
        doc = this.artifactRecord(run, nodeId, docDir, { kind: 'doc', ...answers });
      } catch (err) {
        return `검토 의견을 남기지 못해 건너뛰지 않음: ${messageOf(err)}`;
      }
    }
    try {
      this.write(runId, (r) => {
        const s = r.steps[nodeId];
        this.logPersonNext(r, nodeId, pause, 'skip');
        // A verdict written before the skip would read as the result of the step.
        if (node.kind === 'review') for (const a of r.artifacts) if (a.kind !== 'prior' && a.nodeId === nodeId) a.active = false;
        if (doc) r.artifacts.push(doc);
        settleMerged(r, nodeId);
        delete s.pause;
        delete s.currentAttemptIds;
        delete s.limitAuto;
        delete s.limitSince;
        s.status = 'skipped';
        s.endedAt = this.deps.now();
        r.status = 'running';
        r.decisions.push({ nodeId, action: 'skip', ...skip, active: true, at: this.deps.now() });
      });
    } catch (err) {
      // Left behind, the file would make every later skip fail: its name is taken again and a document is never written over.
      if (doc) this.removeUnsaved(runId, doc);
      throw err;
    }
    return null;
  }

  private removeUnsaved(runId: string, doc: ArtifactRecord): void {
    if (this.deps.store.get(runId)?.artifacts.some(({ id }) => id === doc.id)) return;
    try {
      fs.rmSync(doc.file, { force: true });
    } catch (err) {
      logger.warn(`flow could not remove the unsaved document ${doc.file}: ${messageOf(err)}`);
    }
  }

  private chooseLimitNow(runId: string, nodeId: string, choice: LimitChoice): void {
    const run = this.openRun(runId);
    const step = isSafeId(nodeId) ? run.steps[nodeId] : undefined;
    if (!step) throw bad(`단계가 없음: ${nodeId}`);
    if (choice.action !== 'use' && choice.action !== 'ignore' && choice.action !== 'auto') throw bad('알 수 없는 동작');
    const { taskId } = choice;
    if (taskId !== undefined && !isSafeId(taskId)) throw bad('작업 id가 올바르지 않음');
    const pause = taskId === undefined ? step.pause : this.taskPauseOf(run, nodeId, taskId, choice.visit);
    if (!pause || pause.visit !== choice.visit) throw conflict('정지가 바뀌었음(오래된 화면이거나 이미 처리됨)');
    if (pause.kind !== 'limit_wait') throw bad('한도 대기 정지가 아님');
    if (choice.action === 'auto') {
      if (taskId === undefined && isCopiedWait(step)) throw bad('이 한도 대기는 작업마다 자동으로 잇기를 켜고 끔');
      if (choice.on && pause.resetsAt === null) throw bad('초기화 시각을 알 수 없어 자동으로 이을 수 없음');
      this.switchAuto(runId, nodeId, taskId, choice.on);
      return;
    }
    const lists = waitLists(run, nodeId, pause);
    if (!lists) throw bad('막힌 담당을 알 수 없음. 다시 확인을 누르세요');

    const at = this.deps.now();
    const using = choice.action === 'use';
    const next: RoleOverride[] = using
      ? this.pickedModels(run, nodeId, lists, choice.picks).map((picked) => ({ ...picked, by: 'person', at }))
      : lists.map(({ roles }) => {
        const use = overrideFor(step, roles)?.use;
        return { roles, ...(use && { use }), ignoreLimit: true, by: 'person', at };
      });
    const detail = next.map((o) => {
      const called = roleLabel(servingRoles(o.roles, o)[0]);
      return using ? `${roleLabel(o.roles[0])} → ${called}` : called;
    }).join(', ');
    const saved = this.write(runId, (r) => {
      for (const o of next) putOverride(r.steps[nodeId], o);
      r.decisions.push({
        nodeId, visit: pause.visit, action: using ? 'use_model' : 'ignore_limit', detail, ...(taskId !== undefined && { taskId }), active: true, at,
      });
    });
    if (taskId !== undefined) {
      const chosen = ({ roles }: LimitBlock) => next.some((o) => sameRoles(o.roles, roles));
      const liveSide = this.liveSideIds(runId);
      const goOn = this.unendedStop(saved, nodeId, taskId, pause) ?? queueTask;
      this.changeTask(runId, nodeId, taskId, null, this.permissionStop(saved, nodeId) ?? ((s, t, r) => {
        goOn(s, t, r);
        endTaskWaits(r, s, liveSide, this.deps.now(), (wait) => !!waitLists(r, nodeId, wait)?.some(chosen));
      }));
      return;
    }
    this.endWait(runId, saved, nodeId, pause);
  }

  private switchAuto(runId: string, nodeId: string, taskId: string | undefined, on: boolean): void {
    this.write(runId, (r) => {
      const s = r.steps[nodeId];
      const spot = taskId === undefined ? s : s.tasks![taskId];
      if (spot.pause?.kind === 'limit_wait') spot.pause.autoResume = on;
      if (on) delete spot.limitAuto;
      else spot.limitAuto = { checks: 0, ...spot.limitAuto, off: true };
    });
  }

  // Goes on from a limit wait of a step or a task, after a person's answer and by the timer alike.
  private endWait(runId: string, run: FlowRun, nodeId: string, wait: LimitWait, taskId?: string): void {
    if (taskId !== undefined) {
      // The policy may have changed while the task waited. A stop goes through changeTask so that a step that waited
      // only on limits runs again and settles on the status its tasks now give.
      this.changeTask(runId, nodeId, taskId, null, this.unendedStop(run, nodeId, taskId, wait) ?? this.permissionStop(run, nodeId) ?? queueTask);
      return;
    }
    const unended = this.retryBlock(run, nodeId);
    if (unended) this.pauseStep(runId, nodeId, unendedFailure(wait, unended));
    else if (!this.blockResume(runId, run, nodeId)) this.resumeStep(runId, nodeId);
  }

  private pickedModels(run: FlowRun, nodeId: string, lists: LimitBlock[], picks: LimitPick[]): Array<{ roles: RoleList; use: Assignee }> {
    if (picks.length === 0) throw bad('고른 모델이 없음');
    const positions = picks.map(({ list }) => list);
    if (new Set(positions).size !== positions.length || positions.some((list) => !Number.isInteger(list) || list < 0 || list >= lists.length)) {
      throw bad('고른 담당 순번이 올바르지 않음');
    }
    const policy = this.deps.policy();
    const missing = this.missingAis(policy);
    const node = nodeOf(run.definition, nodeId)!;
    const job = node.kind === 'job';
    const label = `단계 "${stepName(node)}"`;
    const writing = roleLists(run.definition).filter((list) => list.nodeId === nodeId && list.writes);
    const problems: string[] = [];
    const picked = picks.map(({ list, role: { ai, model, effort } }) => {
      const { roles, writes } = lists[list];
      const use = { ai, model, effort };
      // The override also answers the writing calls of the same list; a fix or a loop names just the rest of a list, an AI task never does.
      const writesToo = writes || writing.some((own) => sameRoles(job ? own.roles : own.roles.slice(-roles.length), roles));
      problems.push(...this.assigneeProblems(label, use, accessOf({ writes: writesToo, job }), policy, true, missing));
      return { roles, use };
    });
    if (problems.length > 0) throw bad(problems.join('\n'));
    return picked;
  }

  private decideTask(runId: string, run: FlowRun, d: DecisionInput, by?: 'conductor'): void {
    const taskId = d.taskId!;
    if (!isSafeId(taskId)) throw bad('작업 id가 올바르지 않음');
    if (d.action === 'release') throw bad('해제는 실행 전체에서만 할 수 있음');
    if (run.finishedAt !== undefined) throw conflict('이미 끝난 실행');
    const pause = this.taskPauseOf(run, d.nodeId, taskId, d.visit);
    const record: DecisionRecord = { nodeId: d.nodeId, visit: d.visit, action: d.action, taskId, ...(by && { by }) };
    if (d.action === 'rework_task' && pause.kind === 'merge_conflict') {
      this.changeTask(runId, d.nodeId, taskId, record, (s, t) => {
        t.status = 'queued';
        t.conflictRounds += 1;
        t.rework = { files: pause.files };
        delete t.threadRef;
        delete s.taskThreads?.[taskId];
        delete t.stage;
        s.taskRework[taskId] = { count: 0, extra: 0 };
        delete s.taskRuled?.[taskId];
        delete s.reviewRounds?.[taskId];
        (s.taskEvents ??= []).push({ at: this.deps.now(), taskId, kind: 'rework', detail: String(t.conflictRounds) });
      });
    } else if ((d.action === 'tell' || d.action === 'go_without') && pause.kind === 'needs_person') {
      const stop = this.permissionStop(run, d.nodeId);
      if (stop) {
        this.write(runId, (r) => {
          const s = r.steps[d.nodeId];
          stop(s, s.tasks![taskId], r);
        });
        throw conflict(NOT_APPLIED);
      }
      this.changeTask(runId, d.nodeId, taskId, { ...record, ...(d.action === 'tell' && d.comment !== undefined && { comment: d.comment }) }, (s, t) => {
        answerNeed(s, pause, d, taskId, this.deps.now());
        t.status = 'queued';
      });
    } else if (d.action === 'commit_changes' && pause.kind === 'stray_changes') {
      requireApprovable(pause);
      this.changeTask(runId, d.nodeId, taskId, record, (s, t) => {
        t.status = 'merge_wait';
        answerStray(s, pause, true, taskId);
      });
    } else if (d.action === 'proceed' && pause.kind === 'review_exhausted') {
      const round = roundOf(run, d.nodeId, taskId);
      this.changeTask(runId, d.nodeId, taskId, record, (s, t) => {
        letRestBe(s, pause, by, round, taskId);
        t.status = 'merge_wait';
        delete t.stage;
        delete s.taskRework[taskId]?.pendingFix;
        delete s.taskRework[taskId]?.recheckOf;
      });
    } else if (d.action === 'extra_rework' && pause.kind === 'review_exhausted') {
      if (d.reworkTo !== undefined && d.reworkTo !== d.nodeId) throw bad('작업별 리뷰의 한 번 더는 이 구현 단계에서만 함');
      this.changeTask(runId, d.nodeId, taskId, { ...record, comment: findingsText(pause.findings) }, (s, t) => {
        const rework = (s.taskRework[taskId] ??= { count: 0, extra: 0 });
        rework.extra += 1;
        rework.pendingFix = { findings: pause.findings };
        delete rework.recheckOf;
        t.status = 'queued';
        t.stage = 'review';
      });
    } else if (d.action === 'rule_findings') {
      if (pause.kind !== 'conductor_ask') throw bad('지휘자 질문 정지가 아님');
      const rulings = rulingsOf(d.rulings, pause.findings);
      const { items, fix: fixes, repeats } = settleRulings(pause.findings, pause.rulings, rulings);
      if (fixes.length > 0) {
        const stop = this.permissionStop(run, d.nodeId);
        if (stop) {
          this.write(runId, (r) => {
            const s = r.steps[d.nodeId];
            stop(s, s.tasks![taskId], r);
          });
          throw conflict(NOT_APPLIED);
        }
      }
      const max = taskReviewOf(nodeOf(run.definition, d.nodeId)?.implement)?.maxRework ?? 2;
      const round = roundOf(run, d.nodeId, taskId);
      const answer = { ...record, rulings, ...(repeats > 0 && { repeats }), ...(d.via && { via: d.via }) };
      this.changeTask(runId, d.nodeId, taskId, answer, (s, t, r) => {
        saveRulings(s, { items, by: '사람', round, taskId });
        if (fixes.length > 0) {
          queueTaskFix(s, taskId, fixes, max);
          t.status = 'queued';
          t.stage = 'review';
        } else {
          t.status = 'merge_wait';
          delete t.stage;
          delete s.reviewRounds?.[taskId];
          delete s.taskRework[taskId]?.recheckOf;
        }
        logPersonRuling(r, d.nodeId, taskId, rulings, repeats, this.deps.now());
      });
    } else {
      throw bad('이 작업 정지에서 할 수 없는 결정');
    }
  }

  private async resolveTask(runId: string, run: FlowRun, nodeId: string, action: ResolveAction, { taskId, visit }: ResolveOptions & { taskId: string }, by?: 'conductor', note?: string): Promise<void> {
    if (!isSafeId(taskId)) throw bad('작업 id가 올바르지 않음');
    if (action === 'skip') throw bad('동시에 구현의 작업은 건너뛸 수 없음');
    if (run.finishedAt !== undefined) throw conflict('이미 끝난 실행');
    const pause = this.taskPauseOf(run, nodeId, taskId, visit);
    const answer: DecisionRecord = { nodeId, visit: pause.visit, action, taskId };
    if (action === 'abort') {
      this.abortRun(runId, answer);
      return;
    }
    if (action === 'recheck') {
      if (pause.kind === 'failure') {
        if (!taskRetryBlock(run.steps[nodeId], taskId, this.liveSideIds(runId))) throw bad('다시 확인할 것이 없음');
        this.keepAnswer(runId, answer);
        await this.inspect(runId, { nodeId, taskId });
        return;
      }
      if (pause.kind === 'stray_changes') {
        this.changeTask(runId, nodeId, taskId, answer, (s, t) => {
          t.status = 'merge_wait';
          answerStray(s, pause, false, taskId);
        });
        return;
      }
      if (pause.kind !== 'limit_wait') throw bad('다시 확인할 정지가 아님');
      this.keepAnswer(runId, answer);
      this.endWait(runId, run, nodeId, pause, taskId);
      return;
    }
    if (pause.kind !== 'failure') throw bad('실패 정지에서만 다시 시도할 수 있음');
    const blocked = taskRetryBlock(run.steps[nodeId], taskId, this.liveSideIds(runId));
    if (blocked) throw conflict(blocked);
    if (!by) this.keepAnswer(runId, answer);
    const stop = this.permissionStop(run, nodeId);
    if (stop) {
      // The task was failed already, so the step's waiting status does not change.
      this.write(runId, (r) => {
        const s = r.steps[nodeId];
        stop(s, s.tasks![taskId], r);
      });
      return;
    }
    this.changeTask(runId, nodeId, taskId, null, (_s, t, r) => {
      if (!by) this.logPersonNext(r, nodeId, pause, action, taskId);
      noteRetry(t, note);
      t.failures = 0;
      t.status = mergeLeft(t) ? 'merge_wait' : 'queued';
    });
  }

  private permissionStop(run: FlowRun, nodeId: string): TaskChange | null {
    const problems = this.problemsFrom(run, nodeId);
    if (problems.length === 0) return null;
    return (_s, t, r) => failTask(r, t, { kind: 'failure', error: problems.join('\n'), permission: true }, this.deps.now());
  }

  private unendedStop(run: FlowRun, nodeId: string, taskId: string, wait: LimitWait): TaskChange | null {
    const unended = taskRetryBlock(run.steps[nodeId], taskId, this.liveSideIds(run.id));
    return unended ? (_s, t, r) => failTask(r, t, unendedFailure(wait, unended), this.deps.now()) : null;
  }

  private taskPauseOf(run: FlowRun, nodeId: string, taskId: string, visit: unknown): TaskPause {
    if (!Number.isInteger(visit)) throw bad('visit 값이 올바르지 않음');
    const pause = run.steps[nodeId]?.tasks?.[taskId]?.pause;
    if (!pause) throw conflict('이 작업에는 기다리는 결정이 없음');
    if (pause.visit !== visit) throw conflict('정지가 바뀌었음(오래된 화면이거나 이미 처리됨)');
    return pause;
  }

  // A task decision leaves a running step running; a step that had nothing left to run (awaiting, limit_wait) runs again.
  // While a task is stopped, a limit wait on the step itself is only the copy of a task's wait that 1.20.0 saved.
  private changeTask(runId: string, nodeId: string, taskId: string, decision: DecisionRecord | null, change: TaskChange): void {
    let resumed = false;
    this.write(runId, (r) => {
      const s = r.steps[nodeId];
      const t = s.tasks![taskId];
      if (decision && !decision.by) this.logPersonNext(r, nodeId, t.pause, decision.action, taskId);
      delete t.pause;
      change(s, t, r);
      if (decision) r.decisions.push({ ...decision, active: true, at: this.deps.now() });
      if (r.current === nodeId && (s.status === 'awaiting' || s.status === 'limit_wait') && (s.pause === undefined || s.pause.kind === 'limit_wait')) {
        delete s.pause;
        s.status = 'running';
        r.status = 'running';
        resumed = true;
      }
    });
    if (resumed) this.wake(runId);
    else this.notify(runId);
  }

  // Ends the whole run: the live context dies first so no task call outlives the abort or writes after it.
  private abortRun(runId: string, decision: DecisionRecord): void {
    this.cutRunCalls(runId);
    this.write(runId, (r) => {
      const s = r.steps[decision.nodeId];
      const now = this.deps.now();
      const ended = endDetail(r, decision.nodeId);
      delete s.pause;
      delete s.currentAttemptIds;
      closeTasks(s);
      if (s.status !== 'failed') s.status = 'aborted';
      s.endedAt ??= now;
      settleMerged(r, decision.nodeId);
      r.status = 'aborted';
      r.finishedAt = now;
      r.decisions.push({ ...decision, ...ended, active: true, at: now });
    });
  }

  private cutRunCalls(runId: string): void {
    const ctx = this.active.get(runId);
    if (ctx) {
      this.kill(ctx);
      this.active.delete(runId);
    }
    for (const controller of this.sideCalls.get(runId)?.controllers.values() ?? []) controller.abort();
  }

  private resumeStep(runId: string, nodeId: string, personRetry?: Pause, change?: (s: StepState, r: FlowRun) => void): void {
    const liveSide = this.liveSideIds(runId);
    this.write(runId, (r) => {
      const s = r.steps[nodeId];
      const copied = isCopiedWait(s);
      if (personRetry) this.logPersonNext(r, nodeId, personRetry, 'retry');
      change?.(s, r);
      delete s.pause;
      delete s.endedAt;
      endTaskWaits(r, s, liveSide, this.deps.now(), (wait) => copied || wait.autoResume === true);
      s.status = 'running';
      s.startedAt ??= this.deps.now();
      r.status = 'running';
      r.current = nodeId;
    });
    this.wake(runId);
  }

  private blockPaths(runId: string, run: FlowRun, nodeId: string): boolean {
    const { problems } = this.runPaths(run, this.deps.policy());
    if (!problems.length) return false;
    this.pauseStep(runId, nodeId, this.permissionPause(problems));
    return true;
  }

  private blockResume(runId: string, run: FlowRun, nodeId: string): boolean {
    const problems = this.problemsFrom(run, nodeId);
    if (problems.length === 0) return false;
    this.pauseStep(runId, nodeId, { kind: 'failure', error: problems.join('\n'), permission: true });
    return true;
  }

  // A task's calls (lane set) hold back only that task: see taskRetryBlock.
  private retryBlock(run: FlowRun, nodeId: string): string | null {
    const liveSide = this.liveSideIds(run.id);
    const open = Object.values(run.steps).flatMap((s) => s.attempts
      .filter((a) => a.lane === undefined && !liveSide.has(a.id) && (isOpen(a) || a.termination === 'abandoned')).map((a) => `${s.nodeId} 호출 ${a.no}`));
    const reason = run.steps[nodeId]?.retryBlockedReason;
    if (open.length > 0) return `이전 AI 호출의 종료를 확인하지 못함(${open.join(', ')})${reason ? `: ${reason}` : ''}`;
    return reason ?? null;
  }

  private skipRefusal(run: FlowRun, nodeId: string, pause: Pause | undefined): string | null {
    const def = run.definition;
    const node = nodeOf(def, nodeId);
    if (node?.kind === 'approve') return '사람 확인 단계는 건너뛸 수 없음';
    // Skipping the whole step would leave task-branch commits unmerged, and the run cleanup deletes those branches.
    if (node?.kind === 'implement' && node.implement?.mode === 'parallel') return '동시에 구현 단계는 건너뛸 수 없음';
    if (run.steps[nodeId]?.attempts.some((a) => a.pendingCommit || a.refused)) return '완료된 AI 작업의 커밋이 남아 있음';
    if (run.steps[nodeId]?.strayAnswers?.length) return '확인한 변경의 처리가 남아 있음';
    if (pause?.kind === 'failure' && pause.permission) return '권한 검사 실패는 건너뛸 수 없음';
    if (pause?.kind === 'limit_wait' && node?.kind !== 'review') return '한도 대기는 건너뛸 수 없음';
    if (pause?.kind === 'recovery' && !run.worktree) return 'worktree가 없어 건너뛸 수 없음(중단·정리만 가능)';
    const order = mainPath(def);
    const at = order.indexOf(nodeId);
    const next = order[at + 1] === undefined ? undefined : nodeOf(def, order[at + 1]);
    const hasOtherWork = (before: string) => activeBefore(run, before)
      .some((a) => a.kind === 'prior' || (a.nodeId !== nodeId && isWorkDoc(run, a)));
    if (next?.kind === 'approve' && !hasOtherWork(next.id)) return '건너뛰면 다음 사람 확인 단계가 보여 줄 산출물이 없어짐';
    if (next?.kind !== 'review') return null;
    if (reviewTargetOf(def, next) === 'artifact') return hasOtherWork(next.id) ? null : '건너뛰면 다음 검토 단계가 볼 산출물이 없어짐';
    if (!order.slice(0, at).some((id) => nodeOf(def, id)?.kind === 'implement' && run.steps[id]?.status === 'done')) {
      return '건너뛰면 다음 검토 단계 앞에 완료된 구현이 없어짐';
    }
    return null;
  }

  private reworkTargetProblem(run: FlowRun, decisionNode: string, target: string | undefined): string | null {
    if (typeof target !== 'string' || !isSafeId(target)) return '되돌릴 단계가 올바르지 않음';
    const order = mainPath(run.definition);
    const at = order.indexOf(target);
    if (at < 0 || at >= order.indexOf(decisionNode)) return `되돌릴 단계는 ${decisionNode}보다 앞이어야 함: ${target}`;
    const { kind } = nodeOf(run.definition, target)!;
    if (!WORK_KINDS.has(kind)) return `${kind} 단계로는 되돌릴 수 없음: ${target}`;
    return canReworkTo(run.definition, decisionNode, target) ? null : `푸시하는 단계를 지나 되돌릴 수 없음: ${target}`;
  }

  // Steps in the range keep their attempts and rework counters: a fresh StepState would reset the count and never reach maxRework.
  private reworkInPlace(r: FlowRun, decisionNode: string, target: string, decision: Omit<FlowRun['decisions'][number], 'active' | 'at'>): void {
    const order = mainPath(r.definition);
    const range = new Set(order.slice(order.indexOf(target), order.indexOf(decisionNode) + 1));
    // A review past decisionNode can hold rulings of an earlier visit.
    for (const id of order.slice(order.indexOf(target) + 1)) {
      if (!isReviewed(r.definition, nodeOf(r.definition, id)!)) continue;
      const s = r.steps[id];
      if (redoesReviewed(r, id, target)) {
        delete s.ruled;
        delete s.rejects;
      } else if (decision.action === 'reject') {
        (s.rejects ??= []).push(decision.comment!);
        // The person saw them at the approval and sent the work back, so the next review checks that they are fixed.
        if (s.ruled) s.ruled = s.ruled.map((entry) => (entry.left ? { finding: entry.finding, action: 'fix', by: entry.by } : entry));
      }
    }
    for (const id of range) {
      const s = r.steps[id];
      s.status = 'pending';
      delete s.pause;
      delete s.currentAttemptIds;
      delete s.startedAt;
      delete s.endedAt;
      delete s.limitSince;
      delete s.job;
      const kind = nodeOf(r.definition, id)?.kind;
      if (kind === 'review' || kind === 'job') delete s.reviewRounds;
      // Redoing an earlier step changes what this implementation was built from, so it starts over.
      const startsOver = id !== target && kind === 'implement';
      if (decision.action === 'reject' && (startsOver || kind === 'review' || kind === 'job')) {
        // Not set back to 0: the numbers of the rounds go on.
        s.reworkExtra = s.reworkCount;
        s.extraFrom = r.conductor?.log.length ?? 0;
        if (startsOver) s.taskRework = {};
      }
      if (startsOver) {
        s.tasksDone = [];
        delete s.tasks;
        delete s.taskTiers;
        delete s.taskRuled;
        delete s.briefNotes;
        delete s.helperNotes;
        delete s.asks;
        delete s.reviewRounds;
        delete s.taskThreads;
        delete s.loop;
        for (const rework of Object.values(s.taskRework)) delete rework.recheckOf;
      }
    }
    for (const a of r.artifacts) if (a.kind !== 'prior' && range.has(a.nodeId)) a.active = false;
    // The overrides these two made stay on the step and go on applying.
    for (const d of r.decisions) if (range.has(d.nodeId) && d.action !== 'use_model' && d.action !== 'ignore_limit') d.active = false;
    r.decisions.push({ ...withoutUndefined(decision), active: true, at: this.deps.now() });
    r.current = target;
    r.status = 'running';
  }

  private wake(runId: string): void {
    if (this.stopped) return;
    if (this.loops.has(runId)) {
      this.again.add(runId);
      this.notify(runId);
      return;
    }
    const loop = (async () => {
      await null;
      await this.loop(runId);
    })()
      .catch((err) => this.loopCrashed(runId, err))
      .finally(() => {
        this.loops.delete(runId);
        if (this.again.delete(runId)) this.wake(runId);
      });
    this.loops.set(runId, loop);
  }

  private async loop(runId: string): Promise<void> {
    const retries = new Map<string, number>();
    for (;;) {
      if (this.stopped) return;
      const run = this.deps.store.get(runId);
      if (!run || run.finishedAt !== undefined || run.status !== 'running') return;
      const nodeId = run.current;
      if (nodeId === null) {
        this.write(runId, (r) => {
          r.status = 'done';
          r.finishedAt = this.deps.now();
        });
        return;
      }
      const step = run.steps[nodeId];
      if (step.status === 'done' || step.status === 'skipped') {
        const order = mainPath(run.definition);
        this.write(runId, (r) => { r.current = order[order.indexOf(nodeId) + 1] ?? null; });
        continue;
      }
      if (step.status !== 'pending' && step.status !== 'running') return;
      const fresh = step.status === 'pending';
      if (fresh) {
        const problems = this.problemsFrom(run, nodeId);
        if (problems.length > 0) {
          this.pauseStep(runId, nodeId, { kind: 'failure', error: problems.join('\n'), permission: true });
          return;
        }
        this.write(runId, (r) => {
          const s = r.steps[nodeId];
          s.status = 'running';
          s.startedAt = this.deps.now();
          delete s.endedAt;
          forgetRetryNote(s);
        });
      }
      const { outcome, ctx } = await this.execute(runId, nodeId, fresh);
      if (ctx?.dead || !this.applyOutcome(runId, nodeId, outcome, retries)) return;
    }
  }

  private async execute(runId: string, nodeId: string, fresh: boolean): Promise<{ outcome: StepOutcome; ctx?: LiveContext }> {
    let run = this.mustGet(runId);
    const node = nodeOf(run.definition, nodeId)!;
    let paths = this.runPaths(run, this.deps.policy());
    if (isMultiRepo(run) && paths.problems.length === 0) {
      // An AI task may have left a repository on another branch, which its own checks tell of after what matters more.
      const found = await this.repoProblems(run, node.kind === 'implement' || (node.kind === 'job' && !run.steps[nodeId].job));
      run = this.mustGet(runId);
      if (this.stopped || run.status !== 'running') return { outcome: { type: 'stale' } };
      paths = this.runPaths(run, this.deps.policy());
      paths.problems.push(...found);
    }
    const { repoPath, docDir, problems } = paths;
    if (problems.length) return { outcome: { type: 'pause', pause: this.permissionPause(problems) } };
    if (!repoPath || !docDir || runRepos(run).some((repo) => !repo.worktree || !repo.baseCommit) || !run.worktree) {
      return { outcome: { type: 'fail', error: '저장소·문서 폴더·worktree 정보가 없어 단계를 시작할 수 없음' } };
    }
    const ctx = this.makeContext(run, node, fresh, repoPath, docDir);
    this.active.set(runId, ctx);
    try {
      return { outcome: await EXECUTORS[node.kind](ctx), ctx };
    } catch (err) {
      return { outcome: { type: 'fail', error: messageOf(err) }, ctx };
    } finally {
      if (this.active.get(runId) === ctx) this.active.delete(runId);
    }
  }

  // What runPaths cannot see: another repository put at the same path, and a worktree that is no longer the one the hub made.
  private async repoProblems(run: MultiRun, writes: boolean): Promise<string[]> {
    const held = new Set(Object.values(run.steps).flatMap((step) => [...heldRepos(step)]));
    const found = await Promise.all(run.repos.map(async ({ repoId, repoKey, repoPath }) => {
      try {
        if (await this.wt.readRepositoryKey(repoPath) !== repoKey) return `저장소 ${repoId}: 원본 경로의 git 저장소가 시작할 때와 다름: ${repoPath}`;
        // A person is asked about it already, and the work in the other repositories goes on.
        if (!writes || held.has(repoId)) return null;
        const head = await readRunHead(this.wt, run, repoId);
        return head.ok ? null : head.problem;
      } catch (err) {
        return `저장소 ${repoId}: 상태를 확인하지 못함: ${messageOf(err)}`;
      }
    }));
    return found.filter((problem) => problem !== null);
  }

  private applyOutcome(runId: string, nodeId: string, outcome: StepOutcome, retries: Map<string, number>): boolean {
    if (outcome.type === 'stale' || this.stopped) return false;
    const live = (r: FlowRun) => r.finishedAt === undefined && r.status === 'running' && r.current === nodeId && r.steps[nodeId]?.status === 'running';
    switch (outcome.type) {
      case 'done':
        return !!this.tryWrite(runId, live, (r) => {
          const s = r.steps[nodeId];
          outcome.save?.(s);
          s.status = 'done';
          s.endedAt = this.deps.now();
          delete s.currentAttemptIds;
          delete s.pause;
        });
      case 'pause': {
        const run = this.deps.store.get(runId);
        if (!run) return false;
        this.pauseStep(runId, nodeId, waitOrFailure(outcome.pause, this.retryBlock(run, nodeId)), live, outcome.save);
        return false;
      }
      case 'idle': {
        // Read and written in one synchronous stretch: a decision that made a task startable meanwhile runs the step again.
        const run = this.deps.store.get(runId);
        if (!run || !live(run)) return false;
        const node = nodeOf(run.definition, nodeId)!;
        const tasks = planTasksOf(run, nodeId, (record) => this.readArtifact(runId, record.id) ?? '');
        const idle = stepIdle(run.steps[nodeId], tasks, node.implement?.maxParallel ?? DEFAULT_MAX_PARALLEL);
        if (idle !== 'awaiting' && idle !== 'limit_wait') return true;
        this.write(runId, (r) => {
          const s = r.steps[nodeId];
          s.status = idle;
          r.status = 'awaiting';
          delete s.currentAttemptIds;
        });
        return false;
      }
      case 'rework':
        return !!this.tryWrite(runId, live, (r) => {
          outcome.save?.(r.steps[nodeId]);
          this.reworkInPlace(r, nodeId, outcome.to, {
            nodeId, visit: 0, action: 'review_reject', comment: findingsText(outcome.findings), reworkTo: outcome.to,
          });
          r.steps[nodeId].reworkCount += 1;
        });
      case 'fail': {
        const run = this.deps.store.get(runId);
        if (!run || !live(run)) return false;
        const onFail = nodeOf(run.definition, nodeId)?.onFail ?? { mode: 'ask' };
        const blocked = this.retryBlock(run, nodeId);
        if (onFail.mode === 'retry' && !blocked && (retries.get(nodeId) ?? 0) < onFail.times) {
          retries.set(nodeId, (retries.get(nodeId) ?? 0) + 1);
          return true;
        }
        const { note } = outcome;
        let { error } = outcome;
        if (onFail.mode === 'skip' && !blocked && !this.skipRefusal(run, nodeId, undefined)) {
          const reason = skipNote(nodeOf(run.definition, nodeId)!, `실패해 자동으로 건너뜀(${firstLine(error)})`, run.steps[nodeId].job);
          const detail = note === undefined ? reason : `${reason} · ${note}`;
          const unsaved = this.skipStep(runId, nodeId, { visit: 0, detail, by: 'auto' });
          if (unsaved === null) return true;
          error = `${error}\n${unsaved}`;
        }
        this.pauseStep(runId, nodeId, { kind: 'failure', error });
        return false;
      }
      case 'lapsed': {
        const run = this.deps.store.get(runId);
        if (!run || !live(run)) return false;
        const node = nodeOf(run.definition, nodeId)!;
        const approval = approvalBefore(run.definition, nodeId);
        if (approval === null) {
          this.pauseStep(runId, nodeId, { kind: 'failure', error: `반영을 승인하는 단계가 없음\n${outcome.detail}` });
          return false;
        }
        // The approval step comes to its stop again, so only a person can let the push go on from here.
        this.write(runId, (r) => {
          keepPass(r, nodeId, outcome.made);
          this.reworkInPlace(r, nodeId, approval, {
            nodeId: approval, visit: approvalOf(run, node)?.visit ?? 0, action: 'approval_lapsed', by: 'auto', detail: outcome.detail,
            ...askedOf(run.steps[nodeId].job),
          });
        });
        return true;
      }
      case 'skip': {
        const run = this.deps.store.get(runId);
        if (!run || !live(run)) return false;
        const { visit, detail } = outcome;
        const unsaved = this.skipStep(runId, nodeId, { visit, detail });
        if (unsaved === null) return true;
        this.pauseStep(runId, nodeId, { kind: 'failure', error: unsaved, person: true });
        return false;
      }
    }
  }

  private pauseStep(runId: string, nodeId: string, body: PauseBody, guard?: (r: FlowRun) => boolean, save?: SaveRulings): void {
    const mutate = (r: FlowRun) => {
      const s = r.steps[nodeId];
      save?.(s);
      r.pauseSeq += 1;
      const personOnly = body.kind === 'failure' && !body.permission && isPush(nodeOf(r.definition, nodeId)!);
      s.pause = { ...(body.kind === 'limit_wait' ? openWait(s, body) : body), ...(personOnly && { person: true }), visit: r.pauseSeq, since: sinceOf(s, body.kind, this.deps.now()) } as Pause;
      s.status = body.kind === 'failure' ? 'failed' : body.kind === 'limit_wait' ? 'limit_wait' : body.kind === 'recovery' ? 'aborted' : 'awaiting';
      r.status = body.kind === 'failure' ? 'failed' : body.kind === 'recovery' ? 'aborted' : 'awaiting';
      delete s.currentAttemptIds;
      if (body.kind === 'failure') s.endedAt = this.deps.now();
    };
    const paused = guard ? this.tryWrite(runId, guard, mutate) : this.write(runId, mutate);
    const ctx = this.active.get(runId);
    if (paused && ctx) this.kill(ctx);
    if (paused) this.afterPause(runId, nodeId);
  }

  private afterPause(runId: string, nodeId: string, taskId?: string): void {
    // Kept past the conductor's answer: applying it can wait for another request to finish.
    const judgment = this.judgePause(runId, nodeId, taskId).catch((err) => {
      logger.warn(`flow conductor judgment of ${runId}/${nodeId} failed: ${messageOf(err)}`);
    }).finally(() => { this.judgments.delete(judgment); });
    this.judgments.add(judgment);
  }

  private nextTaskId(run: FlowRun, nodeId: string, pause: NextPause, lane?: string): string | undefined {
    if (lane !== undefined) return lane;
    if (pause.kind === 'review_exhausted' && 'taskId' in pause) return pause.taskId;
    const node = nodeOf(run.definition, nodeId);
    if (pause.kind === 'failure' && node?.kind === 'implement' && node.implement?.mode !== 'loop') {
      const tasks = planTasksOf(run, nodeId);
      return runsSideBySide(run, node, tasks) ? undefined : tasks.find((task) => !run.steps[nodeId].tasksDone.includes(task.id))?.id;
    }
    return undefined;
  }

  private logPersonNext(run: FlowRun, nodeId: string, pause: Pause | TaskPause | undefined, action: string, lane?: string): void {
    if (!run.definition.conductor || !isNextPause(pause)) return;
    const taskId = this.nextTaskId(run, nodeId, pause, lane);
    (run.conductor ??= { log: [] }).log.push({
      nodeId, ...(taskId !== undefined && { taskId }), kind: pause.kind, decision: action,
      reason: '사람이 고름', by: '사람', applied: 'person', at: this.deps.now(),
    });
  }

  private higherTierChoices(run: FlowRun, nodeId: string, taskId: string | undefined, lane?: string): NextChoice[] {
    if (taskId === undefined) return [];
    const step = run.steps[nodeId];
    const setup = nodeOf(run.definition, nodeId)?.implement?.tiers;
    const tier = step.taskTiers?.[taskId]?.tier;
    const task = lane === undefined ? undefined : step.tasks?.[lane];
    if (!setup || tier === undefined || (task && (task.stage === 'review' || mergeLeft(task)))
      || implementationAttempts(step, taskId).some((a) => a.outcome === 'completed')) return [];
    const choices: NextChoice[] = [];
    for (let up = higherTier(setup, tier); up !== null; up = higherTier(setup, up)) choices.push(`tier_up:${up}`);
    return choices;
  }

  private nextChoices(run: FlowRun, nodeId: string, pause: NextPause, taskId: string | undefined, lane?: string): NextChoice[] {
    switch (pause.kind) {
      case 'failure': return ['retry', ...this.higherTierChoices(run, nodeId, taskId, lane), 'ask'];
      case 'review_exhausted': {
        return ['proceed', ...(conductorExtras(run, nodeId, taskId) < MAX_CONDUCTOR_EXTRA ? ['extra_rework' as const] : []), 'ask'];
      }
      case 'merge_conflict': return ['rework_task', 'ask'];
      case 'loop_max': {
        const node = nodeOf(run.definition, nodeId);
        const another = node !== undefined && nextLoopRole(run.steps[nodeId].loop) < nodeRoles(node).length;
        return ['loop_more', ...(another ? ['loop_next_model' as const] : []), 'ask'];
      }
    }
  }

  private async judgePause(runId: string, nodeId: string, lane?: string): Promise<void> {
    const run = this.mustGet(runId);
    const setup = run.definition.conductor;
    const pause = pauseAt(run.steps[nodeId], lane);
    if (!setup || this.stopped || run.finishedAt !== undefined || !isNextPause(pause)) return;
    const step = run.steps[nodeId];
    if (pause.kind === 'failure' && (pause.permission || pause.person || (lane === undefined
      ? this.retryBlock(run, nodeId) : taskRetryBlock(step, lane, this.liveSideIds(runId))))) return;

    const taskId = this.nextTaskId(run, nodeId, pause, lane);
    const spot: NextSpot = { nodeId, ...(taskId !== undefined && { taskId }), kind: pause.kind };
    const sameVisit = (s: StepState) => {
      const current = pauseAt(s, lane);
      return current?.visit === pause.visit ? current : undefined;
    };
    const showOpinion = (s: StepState, opinion: Opinion) => {
      const current = sameVisit(s);
      if (!current) return;
      delete current.judging;
      current.opinion = opinion;
    };
    let failure: Opinion | undefined;
    try {
      if (streakCount(run, spot) >= STREAK_MAX) {
        this.tryWrite(runId, (r) => !!sameVisit(r.steps[nodeId]), (r) => {
          showOpinion(r.steps[nodeId], askOpinion('같은 자리에서 3번 결정해 사람에게 넘김'));
        });
        return;
      }
      if (!this.tryWrite(runId, (r) => !!sameVisit(r.steps[nodeId]), (r) => {
        sameVisit(r.steps[nodeId])!.judging = true;
      })) return;

      const choices = this.nextChoices(run, nodeId, pause, taskId, lane);
      const detail = pause.kind === 'failure' ? pause.error
        : pause.kind === 'review_exhausted' ? findingsText(pause.findings)
          : pause.kind === 'loop_max' ? [`${pause.rounds}바퀴를 돌았음`, '남은 것:', ...pause.remaining.map((r) => `- ${r}`)].join('\n')
            : pause.files.join('\n');
      const question = [
        '# 물음: 다음 수',
        `일시정지 종류: ${pause.kind}`,
        ...(taskId === undefined ? [] : [`작업: ${taskId}`]),
        detail,
        ...choices.map((choice) => `- ${choice}: ${choice in NEXT_CHOICES ? NEXT_CHOICES[choice as keyof typeof NEXT_CHOICES] : '그 등급 담당으로 다시'}`),
      ].join('\n');
      const answer = await this.consult(runId, nodeId, {
        kind: pause.kind, question, schema: CONDUCTOR_SCHEMAS.next, lane, taskId, guard: (r) => r.finishedAt === undefined,
      });
      if (this.stopped || (!answer.ok && !answer.called && this.mustGet(runId).finishedAt !== undefined)) return;
      const read = answer.ok ? parseNext(answer.value, choices) : null;
      const opinion = read && answer.ok ? { ...read, by: answer.by } : askOpinion(answer.ok ? '지휘자 응답 형식 오류' : answer.reason);
      const choice = choices.find((option) => option === opinion.decision);
      const entry = { ...spot, ...opinion };
      const tryAcquire = () => this.stopped || this.busy.has(runId) ? undefined : this.acquire(runId);
      let release = tryAcquire();
      if (!release) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (this.stopped) return;
        release = tryAcquire();
      }
      if (!release) {
        this.logConductor(runId, { ...entry, applied: 'opinion' }, (s) => showOpinion(s, opinion));
        return;
      }
      try {
        const current = this.mustGet(runId);
        if (current.finishedAt !== undefined || !sameVisit(current.steps[nodeId])) {
          this.logConductor(runId, { ...entry, applied: 'opinion' });
        } else if (setup.autoProceed === false || choice === undefined || choice === 'ask') {
          this.logConductor(runId, { ...entry, applied: 'opinion' }, (s) => showOpinion(s, opinion));
        } else {
          this.write(runId, (r) => showOpinion(r.steps[nodeId], opinion));
          const reason = await this.applyNext(current, spot, lane, pause.visit, choice, opinion.reason);
          this.logConductor(runId, reason === null
            ? { ...entry, applied: 'auto' }
            : { ...entry, reason, applied: 'failed' });
        }
      } finally {
        release();
      }
    } catch (err) {
      failure = askOpinion(`지휘자 판단 중 오류: ${messageOf(err)}`);
      throw err;
    } finally {
      if (failure) {
        const opinion = failure;
        this.logConductor(runId, { ...spot, ...opinion, applied: 'failed' }, (s) => showOpinion(s, opinion));
      }
    }
  }

  private async applyNext(run: FlowRun, spot: NextSpot, lane: string | undefined, visit: number, decision: Exclude<NextChoice, 'ask'>, why: string): Promise<string | null> {
    const { nodeId, taskId } = spot;
    const tier = decision.startsWith('tier_up:') ? decision.slice('tier_up:'.length) : undefined;
    const retry = tier !== undefined || decision === 'retry';
    const previousTier = taskId === undefined ? undefined : run.steps[nodeId].taskTiers?.[taskId];
    let changedTier = false;
    let applied = false;
    try {
      if (tier !== undefined && taskId !== undefined) {
        this.write(run.id, (r) => {
          (r.steps[nodeId].taskTiers ??= {})[taskId] = { tier, by: 'conductor' };
        });
        changedTier = true;
      }
      let resolving: Promise<void> | undefined;
      if (retry) {
        resolving = lane === undefined
          ? this.resolveNow(run.id, nodeId, 'retry', undefined, 'conductor', why)
          : this.resolveTask(run.id, this.mustGet(run.id), nodeId, 'retry', { taskId: lane, visit }, 'conductor', why);
      } else if (decision === 'proceed' || decision === 'extra_rework' || decision === 'rework_task' || decision === 'loop_more' || decision === 'loop_next_model') {
        this.decideNow(run.id, { nodeId, visit, action: decision, ...(lane !== undefined && { taskId: lane }) }, 'conductor');
      }

      // Retry writes synchronously. Capture its state before the scheduler can start the resumed work.
      const updated = this.mustGet(run.id);
      await resolving;
      const step = updated.steps[nodeId];
      if (lane !== undefined) {
        const task = step.tasks?.[lane];
        applied = !task?.pause && (task?.status === 'queued' || task?.status === 'merge_wait');
      } else if (retry || taskId !== undefined || nodeOf(run.definition, nodeId)?.kind === 'job' || decision === 'loop_more' || decision === 'loop_next_model') {
        applied = step.status === 'running' && !step.pause;
      } else if (decision === 'proceed') {
        applied = step.status === 'done';
      } else if (decision === 'extra_rework') {
        const target = nodeOf(run.definition, nodeId)?.review?.reworkTo;
        applied = target !== undefined && updated.current === target && !step.pause && !updated.steps[target]?.pause;
      }
      return applied ? null : pauseAt(step, lane)?.kind ?? '결정 적용 뒤 예상한 상태가 아님';
    } catch (err) {
      if (!(err instanceof FlowError)) throw err;
      return err.message;
    } finally {
      if (!applied && changedTier && taskId !== undefined) {
        this.write(run.id, (r) => {
          const tiers = r.steps[nodeId].taskTiers!;
          if (previousTier) tiers[taskId] = previousTier;
          else delete tiers[taskId];
        });
      }
    }
  }

  private liveSideIds(runId: string): Set<string> {
    const ids = new Set(this.sideCalls.get(runId)?.controllers.keys());
    const ctx = this.active.get(runId);
    if (ctx) {
      for (const a of attemptsOf(this.mustGet(runId))) {
        if (a.side && ctx.controllers.has(a.id)) ids.add(a.id);
      }
    }
    return ids;
  }

  private kill(ctx: LiveContext): void {
    ctx.dead = true;
    for (const controller of ctx.controllers.values()) controller.abort();
    ctx.stopper.abort();
    this.signal(ctx);
  }

  private notify(runId: string): void {
    const ctx = this.active.get(runId);
    if (ctx) this.signal(ctx);
  }

  private signal(ctx: LiveContext): void {
    const fired = ctx.changed;
    ctx.changed = ctx.dead ? NEVER : newSignal();
    fired.resolve();
  }

  private loopCrashed(runId: string, err: unknown): void {
    logger.warn(`flow loop of ${runId} failed: ${messageOf(err)}`);
    try {
      const run = this.deps.store.get(runId);
      if (run?.current && run.finishedAt === undefined && run.status === 'running') {
        this.pauseStep(runId, run.current, { kind: 'failure', error: `엔진 오류: ${messageOf(err)}` });
      }
    } catch (again) {
      logger.warn(`flow loop of ${runId} could not record its failure: ${messageOf(again)}`);
    }
  }

  private makeContext(run: FlowRun, node: StepNode, fresh: boolean, repoPath: string, docDir: string): LiveContext {
    const runId = run.id;
    const nodeId = node.id;
    const liveStep = (r: FlowRun) => !this.stopped && !ctx.dead && !ctx.aborting && r.finishedAt === undefined && r.status === 'running'
      && r.current === nodeId && r.steps[nodeId]?.status === 'running';
    const liveAttempt = (r: FlowRun, attemptId: string) => liveStep(r) && (r.steps[nodeId].currentAttemptIds ?? []).includes(attemptId);
    const stopper = new AbortController();
    let commands = 0;
    const ctx: LiveContext = {
      runId, node, fresh, repoPath, docDir, dead: false, aborting: false, controllers: new Map(), inflight: new Map(), changed: newSignal(),
      stopper, signal: stopper.signal,
      repos: runRepos(run).map((repo) => ({ repoId: repo.repoId, worktree: repo.worktree!, repoPath: repo.repoPath, baseCommit: repo.baseCommit! })),
      worktree: run.worktree!,
      get baseCommit() {
        if (run.baseCommit === undefined) throw new Error('저장소마다 기준 커밋이 다른 실행이라 실행의 기준 커밋을 쓸 수 없음');
        return run.baseCommit;
      },
      wt: this.wt,
      remote: this.remote,
      mcpDir: MCP_DIR,
      now: () => this.deps.now(),
      run: () => this.mustGet(runId),
      callAgent: (call) => this.startCall(runId, nodeId, call, { step: liveStep, attempt: liveAttempt }, ctx, docDir),
      consult: (kind, question, schema, lane) => this.consult(runId, nodeId, { kind, question, schema, lane, guard: liveStep, registry: ctx }),
      pausedTask: (taskId) => this.afterPause(runId, nodeId, taskId),
      liveSideIds: () => this.liveSideIds(runId),
      logConductor: (entry, progress) => {
        const current = this.deps.store.get(runId);
        if (!current || !liveStep(current)) return false;
        this.logConductor(runId, { ...entry, nodeId }, progress);
        return true;
      },
      settle: (attemptId, patch) => !!this.tryWrite(runId, (r) => liveAttempt(r, attemptId), (r) => {
        const a = r.steps[nodeId].attempts.find((x) => x.id === attemptId);
        if (!a) return;
        a.outcome = patch.outcome;
        if (patch.error !== undefined) a.error = patch.error;
        if (patch.commits) {
          delete a.error; // Of an earlier try at this commit.
          a.checkpoint.commits.push(...patch.commits);
          delete a.pendingCommit;
          for (const earlier of r.steps[nodeId].attempts) if (earlier.lane === a.lane) delete earlier.refused;
          forgetRetryNote(r.steps[nodeId], a.lane);
          const repo = a.repoId === undefined ? undefined : findRepo(r, a.repoId);
          if (repo && patch.confirmedHead !== undefined) repo.confirmedHead = patch.confirmedHead;
          const rework = a.taskId && !isBuildCall(a) ? r.steps[nodeId].taskRework[a.taskId] : undefined;
          if (rework?.pendingFix) {
            rework.recheckOf = rework.pendingFix.findings;
            delete rework.pendingFix;
          }
        } else if (patch.refused) {
          a.refused = true;
          delete a.pendingCommit;
        }
      }),
      progress: (mutate, attemptId) => !!this.tryWrite(
        runId,
        (r) => (attemptId ? liveAttempt(r, attemptId) : liveStep(r)),
        (r) => mutate(r.steps[nodeId], r),
      ),
      writeArtifact: (attemptId, artifact) => {
        const current = this.deps.store.get(runId);
        if (!current || !(attemptId ? liveAttempt(current, attemptId) : liveStep(current))) return null;
        // The file is written and registered in one synchronous stretch, so nothing can end the attempt in between.
        const record = this.artifactRecord(current, nodeId, docDir, artifact);
        this.write(runId, (r) => {
          if (artifact.review || artifact.job) for (const a of r.artifacts) if (a.kind !== 'prior' && a.nodeId === nodeId) a.active = false;
          r.artifacts.push(record);
          if (attemptId) r.steps[nodeId].attempts.find((a) => a.id === attemptId)?.checkpoint.artifactIds.push(record.id);
        });
        return record;
      },
      readArtifact: (record) => {
        const real = containedRealPath(docDir, record.file, { mustExist: true });
        if (!real) throw new Error(`산출물을 문서 폴더 안에서 찾을 수 없음: ${record.id}`);
        return fs.readFileSync(real, 'utf8');
      },
      runFile: (name) => path.join(this.deps.runDir, runId, name),
      photos: (at) => this.photosText(this.mustGet(runId), at),
      photoDir: () => this.photoDir(this.mustGet(runId)),
      photosMissing: () => {
        const pause = this.photosGone(this.mustGet(runId));
        return pause && { type: 'pause', pause };
      },
      command: (id) => this.deps.policy().command(id),
      runCommand: (cmd, vars) => {
        // Not an attempt id, so inspect() and the open-attempt checks never read it as a live call.
        const key = `command:${nodeId}:${++commands}`;
        const work = runAllowedCommand(cmd, { cwd: ctx.worktree, vars, signal: stopper.signal });
        ctx.inflight.set(key, work);
        return work.finally(() => ctx.inflight.delete(key));
      },
      waitChange: () => ctx.changed.promise,
      saveFolder: (folder, folderId) => {
        this.write(runId, (r) => {
          if (folderId !== undefined) (r.folderIds ??= {})[folder] = folderId;
          else delete r.folderIds?.[folder];
        });
      },
      alive: () => {
        const current = this.deps.store.get(runId);
        return !!current && liveStep(current);
      },
      abortAll: () => {
        ctx.aborting = true;
        for (const controller of ctx.controllers.values()) controller.abort();
        stopper.abort();
      },
      checkLimit: async (roles, kind) => {
        if (roles.length === 0) return null;
        const pick = await this.pickRole(runId, nodeId, { roles, limitKind: kind, writes: kind === 'implement' || kind === 'job', ...(kind === 'job' && { job: {} }) });
        return pick.ok ? null : pick.pause;
      },
    };
    return ctx;
  }

  private consult(runId: string, nodeId: string, req: {
    kind: ConductorKind; question: string; schema?: object; lane?: string; taskId?: string; guard: (r: FlowRun) => boolean; registry?: CallRegistry;
    timeoutMs?: number; signal?: AbortSignal; parent?: string; onLaunch?: () => void;
  }): Promise<ConsultAnswer> {
    const live = (r: FlowRun) => !this.stopped && !req.signal?.aborted && req.guard(r);
    const stale = (called: boolean): ConsultResult => ({ ok: false, reason: '실행이나 부른 호출이 끝남', called });
    const call = (this.conductorQueue.get(runId) ?? Promise.resolve()).then(async (): Promise<ConsultAnswer> => {
      const run = this.deps.store.get(runId);
      if (!run || !live(run)) return stale(false);
      const setup = run.definition.conductor;
      if (!setup) return { ok: false, reason: '지휘자 없음', called: false };
      const ref = run.conductor?.threadRef;
      // Judging a pause can outlive the step context, and the conductor queue serializes this registry's use.
      const registry = req.registry ?? { controllers: new Map(), inflight: new Map() };
      // The conversation goes on in the folder of the run, where the changes of a parallel task are not until they are merged.
      const folder = req.lane === undefined || req.kind === 'brief' ? undefined : run.steps[nodeId].tasks?.[req.lane]?.worktree;
      const taskFolder = folder !== undefined && fs.existsSync(folder) ? folder : undefined;
      const question = taskFolder === undefined ? req.question
        : `${req.question}\n\n# 바뀐 코드가 있는 폴더\n작업 ${req.lane}의 변경은 아직 합쳐지지 않아 지금 폴더에 없다. 바뀐 코드는 다음 폴더에서 읽는다.\n${taskFolder}`;
      if (!req.registry) this.sideCalls.set(runId, registry);
      const c = await this.startCall(runId, nodeId, {
        roles: setup.roles, limitKind: 'review', role: 'conductor', writes: false, keepThread: true, side: { parent: req.parent },
        brief: ({ resumed }) => {
          const latest = this.mustGet(runId);
          return conductorBrief(latest, req.kind, question, { fresh: !resumed, photos: this.photosText(latest) });
        },
        ...(taskFolder !== undefined && { readDirs: [taskFolder] }),
        threadRef: ref?.model !== undefined && ref.effort !== undefined ? ref : undefined,
        lane: req.lane, taskId: req.taskId, outputSchema: req.schema, timeoutMs: req.timeoutMs, signal: req.signal, onLaunch: req.onLaunch,
      }, { step: live, attempt: live }, registry).finally(() => {
        if (!req.registry) this.sideCalls.delete(runId);
      });
      if (c.type === 'stale') return stale(c.attemptId !== undefined);
      if (c.type === 'pause') {
        const reason = c.pause.kind === 'failure' ? c.pause.error : c.pause.kind === 'limit_wait' ? c.pause.reason : '지휘자 호출 실패';
        const refused = c.pause.kind === 'limit_wait' ? 'limit' : c.pause.kind === 'failure' && !c.pause.permission ? 'photos' : 'permission';
        return { ok: false, reason, called: false, refused };
      }
      const { result, used } = c;
      const current = this.deps.store.get(runId);
      if (!current || !live(current)) return stale(true);
      const bad = notCompleted(c);
      if (bad?.type === 'fail') return { ok: false, reason: bad.error, called: true };
      const text = result.text ?? '';
      const value = result.structured ?? jsonFromText(text);
      if (!validConductorAnswer(req.kind, value, text, req.schema)) {
        return { ok: false, reason: refusedError(result.denied, '지휘자 응답 형식 오류'), called: true };
      }
      return { ok: true, value, text, by: roleLabel(used) };
    });
    const clear = () => {
      if (this.conductorQueue.get(runId) === tail) this.conductorQueue.delete(runId);
    };
    const tail = call.then(clear, clear);
    this.conductorQueue.set(runId, tail);
    return call;
  }

  private async askHelper(entry: AskTicket, roles: Assignee[], question: string, how: AskSetup): Promise<AskReply> {
    let launched = false;
    const run = this.mustGet(entry.runId);
    const calling = this.startCall(entry.runId, entry.nodeId, {
      roles, limitKind: 'review', brief: join([BRIEF_HEAD.helper, this.photosText(run), entry.repoId === undefined ? reposSection(run) : taskRepoSection(run, entry.repoId, entry.lane), `# 질문\n${question}`]), writes: false,
      ...(isMultiRepo(run) && { readDirs: [run.worktree!] }),
      taskId: entry.taskId, repoId: entry.repoId, lane: entry.lane, cwd: entry.cwd, side: { parent: entry.attemptId }, keepThread: false, role: 'helper',
      timeoutMs: how.timeoutMs, signal: how.signal, onLaunch: () => { launched = true; },
    }, { step: how.live, attempt: how.live }, entry.registry);
    // The limit lookup and a launched call's own end can outlast the deadline; the reply does not wait for them.
    const c = await Promise.race([calling, cutOf(how.signal)]);
    if (c === null) {
      calling.catch((err) => logger.warn(`flow helper call of ${entry.runId} failed after its ask was cut: ${messageOf(err)}`));
      return launched ? { ok: false, error: how.cutText() ?? ASK_CUT.parent, called: true } : { ok: false, error: how.droppedText(), called: false };
    }
    if (c.type === 'pause') {
      const error = c.pause.kind === 'limit_wait' ? `모든 모델이 한도에 막힘: ${c.pause.reason}`
        : c.pause.kind === 'failure' && !c.pause.permission ? c.pause.error
          : `권한 문제로 부를 수 없음: ${c.pause.kind === 'failure' ? c.pause.error : c.pause.kind}`;
      return { ok: false, error, called: false };
    }
    if (c.type === 'stale') {
      return c.attemptId === undefined ? { ok: false, error: how.droppedText(), called: false } : { ok: false, error: how.cutText() ?? ASK_CUT.parent, called: true };
    }
    const { result } = c;
    if (result.status === 'completed' && result.text && !isBlank(result.text)) return { ok: true, answer: result.text };
    const why = result.status === 'completed' ? refusedError(result.denied, 'AI 답이 비어 있음') : CALL_FAILURE[result.status];
    const error = how.cutText() ?? (result.status === 'timedOut' ? ASK_CUT.timeout : `도움 호출 실패: ${result.error ?? why}`);
    return { ok: false, error, called: true };
  }

  private async askConductor(entry: AskTicket, question: string, how: AskSetup): Promise<AskReply> {
    // A cut before the launch answers at once; the consult then finds the signal aborted and calls nothing.
    let launched = false;
    const answering = this.consult(entry.runId, entry.nodeId, {
      kind: 'ask', question: ['# 물음: 구현 AI의 질문', ...(entry.taskId === undefined ? [] : [`작업: ${entry.taskId}`]), question].join('\n'),
      schema: CONDUCTOR_SCHEMAS.ask,
      lane: entry.lane, taskId: entry.taskId, registry: entry.registry, timeoutMs: how.timeoutMs, signal: how.signal, parent: entry.attemptId,
      guard: how.live, onLaunch: () => { launched = true; },
    });
    const answer = await Promise.race([answering, cutOf(how.signal)]);
    if (answer === null) answering.catch((err) => logger.warn(`flow conductor ask of ${entry.runId} failed after it was cut: ${messageOf(err)}`));
    if (answer === null && !launched) return { ok: false, error: how.droppedText(), called: false };
    let reply: AskReply;
    let needs: Attempt['needs'];
    if (answer === null) reply = { ok: false, error: how.cutText() ?? ASK_CUT.parent, called: true };
    else if (answer.ok) {
      const read = parseAskAnswer(answer.value, answer.text);
      needs = read.needs;
      reply = { ok: true, answer: read.needs === undefined ? read.answer
        : `사용자에게 물을 것: ${read.needs.need}\n이 호출에서는 답을 받을 수 없다. 새 일을 시작하지 말고, 만든 파일은 그대로 둔 채 지금까지 한 것과 남은 것을 짧게 적고 끝낸다. 사용자가 답하면 이어서 진행한다.` };
    }
    else if ('refused' in answer) {
      const error = answer.refused === 'limit' ? `모든 모델이 한도에 막힘: ${answer.reason}`
        : answer.refused === 'photos' ? answer.reason : `권한 문제로 부를 수 없음: ${answer.reason}`;
      reply = { ok: false, error, called: false };
    } else if (!answer.called) return { ok: false, error: how.droppedText(), called: false };
    else reply = { ok: false, error: how.cutText() ?? `지휘자 답을 받지 못함: ${answer.reason}`, called: true };
    this.logConductor(entry.runId, {
      nodeId: entry.nodeId, ...(entry.taskId !== undefined && { taskId: entry.taskId }), kind: 'ask', decision: needs ? '사용자에게 넘김' : '답함',
      reason: needs ? needs.need : reply.ok ? firstLine(question.trim()) : reply.error, by: answer?.ok ? answer.by : '지휘자', applied: reply.ok ? 'auto' : 'failed',
    }, (s) => {
      const asking = needs && s.attempts.find((a) => a.id === entry.attemptId);
      if (asking) asking.needs = needs;
    });
    return reply;
  }

  private giveBackAsk(entry: AskTicket): void {
    this.write(entry.runId, (r) => {
      const s = r.steps[entry.nodeId];
      const count = s.asks?.[entry.askKey];
      if (count === undefined) return;
      if (count > 1) s.asks![entry.askKey] = count - 1;
      else delete s.asks![entry.askKey];
      if (Object.keys(s.asks!).length === 0) delete s.asks;
    });
  }

  private openTicket(run: FlowRun, nodeId: string, call: AgentCall, attemptId: string, cwd: string, guard: CallGuard, registry: CallRegistry):
    { id: string; section: string } | null {
    const implement = nodeOf(run.definition, nodeId)?.implement;
    const askable = implement?.askable ?? [];
    const conducted = run.definition.conductor !== undefined;
    if (askable.length === 0 && !conducted) return null;
    const id = randomBytes(24).toString('hex');
    const askKey = implement?.mode === 'loop' && call.round !== undefined ? `loop-${call.round}` : call.taskId ?? 'fix';
    this.tickets.set(id, { runId: run.id, nodeId, lane: call.lane, taskId: call.taskId, repoId: call.repoId, attemptId, askKey, cwd, controllers: new Set(), guard, registry });
    const command = (this.deps.askCommand ?? ['claude-alarm']).map((part) => `"${part}"`).join(' ');
    const args = `flow ask --ticket ${id} --helper <이름> --brief <질문 파일>`;
    const section = [
      '# 다른 모델에게 묻기',
      '작업 중 다른 모델의 의견이 필요하면 질문을 UTF-8 파일로 써서 아래 명령으로 묻는다. 답은 명령 출력으로 온다. 몇 분 걸릴 수 있으니 명령 실행 시간 제한을 600000ms로 둔다.',
      // PowerShell reads a line that starts with a quote as an expression, so its line needs the call operator.
      `PowerShell: & ${command} ${args}`,
      `bash·cmd: ${command} ${args}`,
      '쓸 수 있는 이름:',
      ...askable.map(({ name, about, roles }) => `- ${name}: ${about} (${roleLabel(roles[0])})`),
      ...(conducted ? ['- conductor: 이 실행의 지휘자'] : []),
      `이 작업에서 최대 ${implement?.askLimit ?? DEFAULT_ASK_LIMIT}번 물을 수 있다.`,
    ].join('\n');
    return { id, section };
  }

  // Waits for the cut asks to record their end: the failure of the asking call must not find them still open and hold back its retry.
  private async closeTicket(id: string): Promise<void> {
    const entry = this.tickets.get(id);
    if (!entry) return;
    this.tickets.delete(id);
    for (const controller of entry.controllers) controller.abort();
    const step = this.deps.store.get(entry.runId)?.steps[entry.nodeId];
    const children = (step?.attempts ?? [])
      .filter((a) => a.parent === entry.attemptId && a.termination === 'running')
      .flatMap((a) => {
        const work = entry.registry.inflight.get(a.id);
        return work ? [work.catch(() => {})] : [];
      });
    if (children.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(children), new Promise<void>((resolve) => { timer = setTimeout(resolve, ASK_DRAIN_MS); })]);
    clearTimeout(timer);
  }

  private logConductor(runId: string, entry: Omit<ConductorEntry, 'at'>, progress?: (step: StepState) => void): void {
    this.write(runId, (r) => {
      (r.conductor ??= { log: [] }).log.push({ ...entry, at: this.deps.now() });
      progress?.(r.steps[entry.nodeId]);
    });
  }

  private savedOverride(runId: string, nodeId: string, call: LimitCall): RoleOverride | undefined {
    return call.side ? undefined : overrideFor(this.deps.store.get(runId)?.steps[nodeId], call.roles);
  }

  private async pickRole(runId: string, nodeId: string, call: LimitCall): Promise<RolePick> {
    for (;;) {
      const override = this.savedOverride(runId, nodeId, call);
      const pick = await this.pickServing(nodeId, call, override);
      // A person may have chosen for this list while the limits were read.
      if (sameOverride(this.savedOverride(runId, nodeId, call), override)) return pick;
    }
  }

  private async pickServing(nodeId: string, call: LimitCall, override: RoleOverride | undefined): Promise<RolePick> {
    const roles = servingRoles(call.roles, override);
    const swapped = override?.use !== undefined;
    const resets: Array<number | null> = [];
    if (swapped) {
      const own = await this.pickFree(nodeId, call);
      if ('used' in own) return { ok: true, ...own, override };
      resets.push(...own.resets);
    }
    const blocked: BlockedRole[] = [];
    for (const [index, role] of roles.entries()) {
      const before = await this.readLimit(role.ai, role.model!);
      const check = checkLimit(before, call.limitKind, this.deps.now(), this.deps.policy().pauseAt());
      if (check.ok || override?.ignoreLimit) {
        const fellBack = blocked.map(({ role: r, check: c }) => ({ ai: r.ai, model: r.model!, effort: r.effort!, reason: c.reason }));
        return { ok: true, used: role, index, before, fellBack, override, ...(swapped && { swapped }), ...(!check.ok && { ignored: override }) };
      }
      blocked.push({ role, check });
    }
    return { ok: false, override, pause: this.limitPause(call, blocked, earliest([...resets, ...blocked.map(({ check }) => check.resetsAt)])) };
  }

  // The first model of the list itself that may be called again. One whose limit cannot be read does not count: it was over it.
  private async pickFree(nodeId: string, call: LimitCall): Promise<
    { used: Assignee; index: number; before: LimitSnapshot; fellBack: NonNullable<Attempt['fellBack']> } | { resets: Array<number | null> }
  > {
    const policy = this.deps.policy();
    const fellBack: NonNullable<Attempt['fellBack']> = [];
    const resets: Array<number | null> = [];
    for (const [index, role] of call.roles.entries()) {
      if (this.callProblems(nodeId, role, accessOf(call), policy, false).length > 0) continue;
      const before = await this.readLimit(role.ai, role.model!);
      if (!before.limits) continue;
      const check = checkLimit(before, call.limitKind, this.deps.now(), policy.pauseAt());
      if (check.ok) return { used: role, index, before, fellBack };
      resets.push(check.resetsAt);
      fellBack.push({ ai: role.ai, model: role.model!, effort: role.effort!, reason: check.reason });
    }
    return { resets };
  }

  private limitPause(call: LimitCall, blocked: BlockedRole[], resetsAt = earliest(blocked.map(({ check }) => check.resetsAt))): PauseBody {
    return {
      kind: 'limit_wait', ai: blocked[0].role.ai, threshold: blocked[0].check.threshold,
      reason: blocked.map(({ role, check }) => `${roleLabel(role)}: ${check.reason}`).join(' / '),
      resetsAt, blocked: [{ roles: call.roles, writes: call.writes }],
    };
  }

  // Called once the ignore is dropped: the wait ends when any model of the list that serves from now on may be called, not only the one that ran out.
  private async ranOutPause(runId: string, nodeId: string, call: LimitCall, ranOut: BlockedRole, after: LimitSnapshot): Promise<PauseBody> {
    const blocked = [ranOut];
    const times: Array<number | null> = [];
    for (const role of servingRoles(call.roles, this.savedOverride(runId, nodeId, call))) {
      const same = sameRoles([role], [ranOut.role]);
      const check = checkLimit(same ? after : await this.readLimit(role.ai, role.model!), call.limitKind, this.deps.now(), this.deps.policy().pauseAt());
      times.push(check.ok ? this.deps.now() : check.resetsAt);
      if (!check.ok && !same) blocked.push({ role, check });
    }
    if (this.savedOverride(runId, nodeId, call)?.use) {
      const own = await this.pickFree(nodeId, call);
      times.push(...('used' in own ? [this.deps.now()] : own.resets));
    }
    return this.limitPause(call, blocked, earliest(times));
  }

  private async startCall(
    runId: string,
    nodeId: string,
    call: AgentCall,
    guard: CallGuard,
    registry: CallRegistry,
    docDir?: string,
  ): Promise<CallResult> {
    const live = (r: FlowRun | null): r is FlowRun => !this.stopped && !!r && guard.step(r);
    if (!live(this.deps.store.get(runId)) || call.signal?.aborted) return STALE;
    const pick = call.roles.length > 0 ? await this.pickRole(runId, nodeId, call) : null;
    const run = this.deps.store.get(runId);
    if (!live(run)) return STALE;
    let policy = this.deps.policy();
    const label = `단계 "${stepName(nodeOf(run.definition, nodeId)!)}"`;
    const access = accessOf(call);
    const serving = pick?.ok && pick.override?.use && !pick.swapped ? [pick.used] : servingRoles(call.roles, pick?.override);
    const roleProblems = () => serving.flatMap((role) => this.callProblems(label, role, access, policy, false));
    const paths = this.runPaths(run, policy);
    const problems = [...paths.problems, ...(call.roles.length === 0 ? [`${label}: 담당 목록이 비어 있음`] : roleProblems())];
    if (problems.length || !pick) return { type: 'pause', pause: this.permissionPause(problems) };
    if (!pick.ok) return { type: 'pause', pause: pick.pause };
    const { used, index, before, fellBack, override, ignored } = pick;
    const cwd = call.cwd ?? run.worktree;
    if (cwd === undefined) throw new Error('worktree 정보가 없어 AI를 부를 수 없음');
    const startedBy = (r: ThreadRef) => r.ai === used.ai && (r.model === undefined || (r.model === used.model && r.effort === used.effort));
    const startedHere = (r: ThreadRef) => r.cwd === undefined || r.cwd === cwd;
    const ref = [...(call.threads ?? []), ...(call.threadRef ? [call.threadRef] : [])].find((r) => startedBy(r) && startedHere(r));
    const resumed = ref !== undefined;
    let brief = typeof call.brief === 'function' ? call.brief({ used, index, resumed }) : call.brief;
    let base: string | undefined;
    if (call.writes && isMultiRepo(run)) {
      if (call.everyRepo) {
        // Not where an AI task goes on from its last call, for the same reason as in execute().
        const found = call.job && run.steps[nodeId].job ? null : await readRunHeads(this.wt, run);
        if (found && !found.ok) return { type: 'pause', pause: this.permissionPause(found.problems) };
      } else {
        if (call.repoId === undefined) throw new Error('저장소를 정하지 않은 쓰기 호출');
        const found = call.lane === undefined ? await readRunHead(this.wt, run, call.repoId)
          : await readTaskHead(this.wt, run, { nodeId, taskId: call.lane, repoId: call.repoId });
        if (!found.ok) return { type: 'pause', pause: this.permissionPause([found.problem]) };
        // Not HEAD in a run worktree: what a call that failed committed by itself is recorded by this one, so it belongs to its changes.
        base = call.lane === undefined ? repoCheckpoint(run, call.repoId) : found.head;
      }
    } else if (call.writes) {
      try {
        base = await this.wt.headOf(cwd);
      } catch (err) {
        throw new Error(`작업 폴더 HEAD를 읽지 못함: ${messageOf(err)}`);
      }
    }
    // This call goes on with what those before it could not get committed, parts of which can be committed already, so its changes begin there.
    const takenUp = call.commitMessage === undefined ? undefined : run.steps[nodeId].attempts.find((a) => a.refused && a.lane === call.lane);
    base = takenUp?.checkpoint.base ?? base;
    // A cut that came during the limit lookup launches nothing, so an ask can give its count back.
    if (call.signal?.aborted) return STALE;
    // A person may have chosen for this list while HEAD was read.
    if (!sameOverride(this.savedOverride(runId, nodeId, call), override)) return this.startCall(runId, nodeId, call, guard, registry, docDir);
    if (call.writes) {
      // The settings may have changed while HEAD was read. Nothing may be awaited from here until the attempt is recorded.
      const percents = policy.pauseAt();
      policy = this.deps.policy();
      if (!samePauseAt(policy.pauseAt(), percents)) return this.startCall(runId, nodeId, call, guard, registry, docDir);
      const changed = roleProblems();
      if (changed.length > 0) return { type: 'pause', pause: this.permissionPause(changed) };
    }
    // Last before the attempt is recorded, since a file can go while limits and HEAD are read.
    const latest = this.deps.store.get(runId);
    if (!live(latest)) return STALE;
    const gone = this.photosGone(latest);
    if (gone) return { type: 'pause', pause: gone };
    const attemptId = this.newId();
    const lane = call.lane ?? '';
    const slot = call.slot ?? '';
    const created = this.tryWrite(runId, guard.step, (r) => {
      const s = r.steps[nodeId];
      const attempt: Attempt = {
        no: s.attempts.length + 1, id: attemptId, ai: used.ai, model: used.model, effort: used.effort, roleIndex: index,
        startedAt: this.deps.now(), handles: [], termination: 'running', checkpoint: { commits: [], artifactIds: [] }, limitBefore: before,
      };
      if (fellBack.length > 0) attempt.fellBack = fellBack;
      if (pick.swapped) attempt.insteadOf = call.roles[0];
      if (ignored) attempt.ignoredLimit = true;
      if (call.taskId !== undefined) attempt.taskId = call.taskId;
      if (call.repoId !== undefined) attempt.repoId = call.repoId;
      if (call.lane !== undefined) attempt.lane = call.lane;
      if (call.slot !== undefined) attempt.slot = call.slot;
      if (call.role !== undefined) attempt.role = call.role;
      if (call.side) {
        attempt.side = true;
        if (call.side.parent !== undefined) attempt.parent = call.side.parent;
      }
      if (call.tier !== undefined) attempt.tier = call.tier;
      if (call.reviewer !== undefined) attempt.reviewer = call.reviewer;
      if (call.round !== undefined) attempt.round = call.round;
      if (call.headBefore !== undefined) attempt.checkpoint.headBefore = call.headBefore;
      if (call.writes && call.everyRepo) {
        // Not HEAD either, for the same reason.
        attempt.repoWork = Object.fromEntries(runRepos(r).map(({ repoId, confirmedHead }) =>
          [repoId, { headBefore: takenUp?.repoWork?.[repoId].headBefore ?? confirmedHead!, status: 'pending' as const, commits: [] }]));
      }
      if (base !== undefined) attempt.checkpoint.base = base;
      const rework = call.taskFix && call.taskId ? s.taskRework[call.taskId] : undefined;
      if (rework?.pendingFix && !rework.pendingFix.charged) {
        rework.pendingFix.charged = true;
        rework.count += 1;
      }
      s.attempts.push(attempt);
      if (call.side) return;
      const others = (s.currentAttemptIds ?? []).filter((id) => {
        const a = s.attempts.find((x) => x.id === id);
        return (a?.lane ?? '') !== lane || (a?.slot ?? '') !== slot;
      });
      s.currentAttemptIds = [...others, attemptId];
    });
    if (!created) return STALE;
    call.onLaunch?.();
    const ticket = call.withAsk ? this.openTicket(run, nodeId, call, attemptId, cwd, guard, registry) : null;
    brief = join([brief, call.commitMessage && !resumed ? neededSection(run.steps[nodeId], call.taskId, call.lane) : '', needAnswersSection(run)]);
    if (call.commitMessage) brief = join([brief, TEMP_FILES_RULE]);
    if (ticket) brief = join([brief, ticket.section]);
    const controller = new AbortController();
    const cut = () => controller.abort();
    if (call.signal?.aborted) cut();
    else call.signal?.addEventListener('abort', cut, { once: true });
    registry.controllers.set(attemptId, controller);
    // A side call is not in the open set, so only the step has to be alive for its result to count.
    const current = (r: FlowRun) => (call.side ? guard.step(r) : guard.attempt(r, attemptId));
    const work = this.runAttempt(runId, nodeId, call,
      { attemptId, used, index, ignored, brief, cwd, docDir: docDir ?? paths.docDir!, threadRef: resumed ? ref : undefined },
      controller.signal, current, access === 'job' ? policy.allowAiWork() : policy.allowFullAccess());
    registry.inflight.set(attemptId, work);
    this.calls.add(work);
    try {
      return await work;
    } finally {
      this.calls.delete(work);
      registry.inflight.delete(attemptId);
      registry.controllers.delete(attemptId);
      call.signal?.removeEventListener('abort', cut);
      if (ticket) await this.closeTicket(ticket.id);
    }
  }

  private async runAttempt(
    runId: string,
    nodeId: string,
    call: AgentCall,
    sent: { attemptId: string; used: Assignee; index: number; ignored?: RoleOverride; brief: string; cwd: string; docDir: string; threadRef?: ThreadRef },
    signal: AbortSignal,
    current: (r: FlowRun) => boolean,
    allowFullAccess: boolean,
  ): Promise<CallResult> {
    const { attemptId, used } = sent;
    let result: AgentResult;
    let tokens: CallTokens | undefined;
    let ended = false;
    try {
      const photoDir = this.photoDir(this.mustGet(runId));
      result = await this.deps.agent({
        ai: used.ai, model: used.model!, effort: used.effort!, brief: sent.brief, cwd: sent.cwd,
        readDirs: [sent.docDir, ...(call.readDirs ?? []), ...(photoDir === undefined ? [] : [photoDir])],
        writes: call.writes, fullAccess: call.writes && allowFullAccess, ...(accessOf(call) === 'job' && { job: call.job }), threadRef: sent.threadRef,
        outputSchema: call.outputSchema, timeoutMs: call.timeoutMs ?? TIMEOUT_MS[call.limitKind], signal,
        onProgress: () => {},
        onHandle: (h) => this.recordHandle(runId, nodeId, attemptId, h),
        onTokens: (told) => {
          if (ended) return;
          tokens = told;
          this.setContext(runId, attemptId, told.context);
        },
      });
    } catch (err) {
      result = { status: 'failed', text: null, structured: null, error: messageOf(err), threadRef: null, durationMs: 0, terminationConfirmed: false, denied: [] };
    }
    const stillLive = () => {
      const r = this.deps.store.get(runId);
      return !!r && current(r);
    };
    const after = stillLive() ? await this.readLimit(used.ai, used.model!) : undefined;
    const failedPast = result.status === 'failed' && result.terminationConfirmed ? sent.ignored : undefined;
    const ranOut = failedPast && after ? limitReached(after, this.deps.now()) : null;
    let counted = false;
    let needs: Attempt['needs'];
    ended = true;
    this.setContext(runId, attemptId, undefined);
    // Always written, even for a cancelled or stopped attempt: whether the call ended decides if the run can be cleaned up.
    this.write(runId, (r) => {
      const s = r.steps[nodeId];
      const a = s?.attempts.find((x) => x.id === attemptId);
      if (!a) return;
      a.endedAt = this.deps.now();
      if (a.termination === 'running') a.termination = result.terminationConfirmed ? 'confirmed' : 'unconfirmed';
      if (result.denied.length > 0) a.denied = result.denied;
      if (after) a.limitAfter = after;
      if (tokens) a.tokens = tokens;
      if (!result.terminationConfirmed) {
        const task = call.lane === undefined ? undefined : s.tasks?.[call.lane];
        (task ?? s).retryBlockedReason = `AI 호출 ${a.no}의 종료를 확인하지 못함`;
      }
      counted = current(r);
      if (!counted) {
        a.outcome = 'stale';
        return;
      }
      if (call.writes && result.status === 'completed' && result.text && !isBlank(result.text)) {
        a.report = clipReport(result.text.trim());
        const left = leftFilesOf(result.text);
        if (left.length > 0) a.leftFiles = left;
      }
      // Not completed: the call is made again once the person has answered, and what it left is committed then.
      if (a.needs && result.status === 'completed' && !call.side) {
        needs = a.needs;
        a.outcome = 'interrupted';
      } else if (call.commitMessage && result.status === 'completed' && !call.side) a.pendingCommit = call.commitMessage;
      else {
        a.outcome = result.status;
        if (result.error) a.error = result.error;
      }
      // Whatever the cause, or a retry would call past the same limit again and offer no other model.
      if (failedPast) dropIgnore(s, failedPast);
      const spot = call.lane === undefined ? s : s.tasks?.[call.lane];
      if (spot && !call.side && result.status === 'completed') {
        delete spot.limitAuto;
        delete spot.limitSince;
      }
      if (call.keepThread && result.threadRef && (!call.side || call.role === 'conductor')) {
        const kept: ThreadRef = { ...result.threadRef, model: used.model, effort: used.effort, ...(isMultiRepo(r) && { cwd: sent.cwd }) };
        if (call.side) (r.conductor ??= { log: [] }).threadRef = kept;
        else if (call.lane === undefined) s.threadRef = kept;
        else if (s.tasks?.[call.lane]) s.tasks[call.lane].threadRef = kept;
        if (!call.side && call.taskId !== undefined) {
          const others = (s.taskThreads?.[call.taskId] ?? []).filter((t) => t.ai !== kept.ai || t.model !== kept.model || t.effort !== kept.effort);
          (s.taskThreads ??= {})[call.taskId] = [...others, kept];
        }
      }
    });
    if (!counted) return { type: 'stale', attemptId };
    if (call.writes && !result.terminationConfirmed) {
      return { type: 'pause', pause: { kind: 'failure', error: '이전 AI 호출의 종료를 확인하지 못함' } };
    }
    if (needs) return { type: 'pause', pause: { kind: 'needs_person', ...(needs as NonNullable<Attempt['needs']>), ...(call.taskId !== undefined && { taskId: call.taskId }) } };
    // A pause, not a failed result: onFail and a task's own retries would call past the same limit again.
    if (after && ranOut) return { type: 'pause', pause: await this.ranOutPause(runId, nodeId, call, { role: used, check: ranOut }, after) };
    if (failedPast) {
      return { type: 'pause', pause: { kind: 'failure', person: true, error: `한도를 무시하고 부른 호출이 실패함: ${result.error ?? CALL_FAILURE.failed}` } };
    }
    return { type: 'ok', attemptId, result, used, index: sent.index };
  }

  private photosText(run: FlowRun, at?: number): string {
    return photosSection(run, (photo) => this.deps.photos.file(run.id, photo), { at });
  }

  private photoDir(run: FlowRun): string | undefined {
    return photosOf(run).length > 0 ? this.deps.photos.folder(run.id) : undefined;
  }

  // No AI is called over a photo it cannot open; the person puts the file back and retries.
  private photosGone(run: FlowRun): PauseBody | null {
    const files = this.deps.photos.missing(run).map((photo) => this.deps.photos.file(run.id, photo));
    return files.length === 0 ? null : { kind: 'failure', error: ['붙인 사진 파일이 없음. 파일을 되돌린 뒤 다시 시도해야 함', ...files].join('\n') };
  }

  /** Run id, then attempt id: the context of every call that runs now and has told it. */
  liveTokens(): Record<string, Record<string, number>> {
    return Object.fromEntries([...this.contexts].map(([runId, calls]) => [runId, Object.fromEntries(calls)]));
  }

  private setContext(runId: string, attemptId: string, context: number | undefined): void {
    const calls = this.contexts.get(runId) ?? new Map<string, number>();
    if (calls.get(attemptId) === context) return;
    if (context === undefined) calls.delete(attemptId);
    else calls.set(attemptId, context);
    if (calls.size > 0) this.contexts.set(runId, calls);
    else this.contexts.delete(runId);
    try {
      this.emit('tokens');
    } catch (err) {
      logger.warn(`flow tokens listener failed: ${messageOf(err)}`);
    }
  }

  private recordHandle(runId: string, nodeId: string, attemptId: string, h: AgentHandle): void {
    this.write(runId, (r) => {
      r.steps[nodeId]?.attempts.find((a) => a.id === attemptId)?.handles.push(h);
    });
  }

  private async readLimit(ai: Ai, model: string): Promise<LimitSnapshot> {
    try {
      return await this.deps.limits(ai, model);
    } catch (err) {
      return { ai, model, readAt: this.deps.now(), limits: null, error: messageOf(err) };
    }
  }

  // focus: a task whose block is being rechecked on its own, so its worktree is looked at even outside a recovery.
  private async inspect(runId: string, focus?: { nodeId: string; taskId: string }): Promise<void> {
    const run = this.mustGet(runId);
    const live = this.active.get(runId);
    const liveSide = this.liveSideIds(runId);
    const verdicts = new Map<string, { termination: 'confirmed' | 'unconfirmed'; reason?: string }>();
    for (const s of Object.values(run.steps)) {
      for (const a of s.attempts) {
        if (!isOpen(a) || liveSide.has(a.id) || live?.inflight.has(a.id)) continue;
        verdicts.set(a.id, await this.confirmAttempt(a));
      }
    }
    const recoveryStep = run.finishedAt === undefined ? Object.values(run.steps).find((s) => s.pause?.kind === 'recovery') : undefined;
    const locks: string[] = [];
    const notes: string[] = [];
    const pending = attemptsOf(run).filter((a) => a.pendingCommit && a.lane === undefined);
    if (run.worktree && (recoveryStep || pending.length > 0)) {
      // The folder of a run over several repositories is not a worktree, and Git there would read a repository around it.
      const repos = runRepos(run).filter(({ state, repoId }) => state === 'ready'
        && (recoveryStep || pending.some((a) => awaitsCommitIn(a, repoId))));
      for (const repo of repos) {
        const lock = indexLockOf(repo.worktree!);
        if (lock) locks.push(`${isMultiRepo(run) ? `저장소 ${repo.repoId}: ` : ''}worktree에 index.lock이 남아 있음: ${lock}`);
        if (recoveryStep) notes.push(...await this.worktreeNotes(run, repo));
      }
    }
    // A task running in the live context can hold its index.lock for a moment, so only stopped tasks are looked at.
    const stopped = (t: TaskState) => t.status === 'failed' || (!live && (t.status === 'running' || t.status === 'reviewing'));
    const taskLocks = new Map<string, string | null>();
    for (const s of Object.values(run.steps)) {
      for (const [taskId, t] of Object.entries(s.tasks ?? {})) {
        if (t.worktree !== undefined && stopped(t)) taskLocks.set(`${s.nodeId}/${taskId}`, indexLockOf(t.worktree));
      }
    }
    this.write(runId, (r) => {
      for (const s of Object.values(r.steps)) {
        const reasons: string[] = [];
        let checked = false;
        const laneReasons = new Map<string, string[]>();
        for (const a of s.attempts) {
          const v = verdicts.get(a.id);
          if (!v) continue;
          if (isOpen(a)) a.termination = v.termination;
          if (a.lane === undefined) {
            checked = true;
            if (v.reason) reasons.push(`호출 ${a.no}: ${v.reason}`);
          } else {
            const lane = laneReasons.get(a.lane) ?? [];
            if (v.reason) lane.push(`호출 ${a.no}: ${v.reason}`);
            laneReasons.set(a.lane, lane);
          }
        }
        const recovering = s.nodeId === recoveryStep?.nodeId && s.pause?.kind === 'recovery';
        const pendingCommit = s.attempts.some((a) => a.pendingCommit && a.lane === undefined);
        if (recovering || pendingCommit) reasons.push(...locks);
        if (recovering && s.pause?.kind === 'recovery') s.pause.reason = [firstLine(s.pause.reason), ...notes].join('\n');
        if (reasons.length > 0) s.retryBlockedReason = reasons.join('\n');
        else if (checked || recovering || pendingCommit) delete s.retryBlockedReason;
        for (const [taskId, t] of Object.entries(s.tasks ?? {})) {
          const key = `${s.nodeId}/${taskId}`;
          const focused = focus?.nodeId === s.nodeId && focus.taskId === taskId;
          const lanePending = s.attempts.some((a) => a.lane === taskId && a.pendingCommit);
          if (!recovering && !focused && !lanePending && !laneReasons.has(taskId)) continue;
          const taskReasons = [...(laneReasons.get(taskId) ?? [])];
          const taskLock = taskLocks.get(key);
          if (taskLock) taskReasons.push(`작업 worktree에 index.lock이 남아 있음: ${taskLock}`);
          if (taskReasons.length > 0) t.retryBlockedReason = taskReasons.join('\n');
          else if (laneReasons.has(taskId) || taskLocks.has(key)) delete t.retryBlockedReason;
        }
      }
    });
  }

  private async confirmAttempt(a: { handles: AgentHandle[] }): Promise<{ termination: 'confirmed' | 'unconfirmed'; reason?: string }> {
    // A Codex turn whose start was never acknowledged has no handle: nothing proves it ended.
    if (a.handles.length === 0) return { termination: 'unconfirmed', reason: 'AI 호출 핸들이 기록되지 않아 종료를 확인할 수 없음' };
    const unsure: string[] = [];
    for (const h of a.handles) {
      let state = await this.confirmOne(h);
      if (state === 'running') {
        try {
          await this.deps.termination.endHandle(h);
        } catch (err) {
          logger.debug(`flow endHandle failed: ${messageOf(err)}`);
        }
        state = await this.confirmOne(h);
      }
      if (state !== 'ended') unsure.push(`${describeHandle(h)} ${state === 'running' ? '아직 실행 중' : '확인할 수 없음'}`);
    }
    return unsure.length > 0 ? { termination: 'unconfirmed', reason: unsure.join(', ') } : { termination: 'confirmed' };
  }

  private async confirmOne(h: AgentHandle): Promise<'ended' | 'running' | 'unknown'> {
    try {
      return await this.deps.termination.confirmEnded(h);
    } catch {
      return 'unknown';
    }
  }

  private async worktreeNotes(run: FlowRun, { repoId, worktree }: RunRepo): Promise<string[]> {
    const of = isMultiRepo(run) ? `저장소 ${repoId}: ` : '';
    try {
      const found = isMultiRepo(run) ? await readRunHead(this.wt, run, repoId) : { ok: true as const, head: await this.wt.headOf(worktree!) };
      if (!found.ok) return [found.problem];
      const { head } = found;
      const last = repoCheckpoint(run, repoId) ?? run.baseCommit;
      const notes: string[] = [];
      if (last && head !== last) notes.push(`${of}HEAD(${head.slice(0, 12)})가 마지막 체크포인트(${last.slice(0, 12)})와 다름`);
      if ((await this.wt.diffSince(worktree!, head)).length > 0) notes.push(`${of}worktree에 커밋되지 않은 변경이 있음`);
      return notes;
    } catch (err) {
      return [`${of}worktree 상태를 읽지 못함: ${messageOf(err)}`];
    }
  }

  private artifactRecord(run: FlowRun, nodeId: string, docDir: string, { kind, text, ...about }: NewArtifact): ArtifactRecord {
    const stem = stemOf(kind, nodeId);
    const key = stem.toLowerCase();
    // Versions count per file stem, so a node named "report" or "prior" never writes over the run's report or prior file.
    const version = 1 + Math.max(0, ...run.artifacts.filter((a) => stemOf(a.kind, a.nodeId).toLowerCase() === key).map((a) => a.version));
    let file: string;
    try {
      file = this.deps.docsWriter(docDir, `${run.id}-${stem}-v${version}.md`, text);
    } catch (err) {
      throw new Error(`문서를 쓰지 못함(문서 폴더 ${run.docDirId}): ${messageOf(err)}`);
    }
    return { id: `${stem}-v${version}`, nodeId, version, file, kind, active: true, ...withoutUndefined(about), createdAt: this.deps.now() };
  }

  private closeStart(runId: string, made?: { worktree: string; branch: string; baseCommit: string }): void {
    this.write(runId, (r) => {
      if (made) {
        r.worktree = made.worktree;
        r.branch = made.branch;
        r.baseCommit = made.baseCommit;
      }
      if (r.finishedAt !== undefined) return;
      r.status = 'aborted';
      r.finishedAt = this.deps.now();
      r.card = 'closed';
    });
  }

  // Only a start asks whether the CLIs are there and whether this PC lists the model; a run already going fails at the call and can be tried again.
  private startProblems(def: FlowDefinition, fromNodeId: string, policy: FlowPolicy): string[] {
    return this.checkFrom(def, fromNodeId, policy, true);
  }

  private checkFrom(def: FlowDefinition, fromNodeId: string, policy: FlowPolicy, starting: boolean, steps?: FlowRun['steps']): string[] {
    const order = mainPath(def);
    const at = order.indexOf(fromNodeId);
    if (at < 0) return [`시작 노드가 경로에 없음: ${fromNodeId}`];
    return this.nodeCallProblems(def, order.slice(at), policy, starting, steps);
  }

  private missingAis(policy: FlowPolicy): SwitchableAi[] {
    const installed = this.deps.aiInstalled;
    return (['codex', 'gemini'] as const).filter((ai) => installed && policy.aiOn(ai) && !installed(ai));
  }

  // Any entry of a list may be called after a fallback, and the conductor (a list without a node) from any step.
  private nodeCallProblems(def: FlowDefinition, nodeIds: string[], policy: FlowPolicy, starting: boolean, steps?: FlowRun['steps']): string[] {
    const missing = starting ? this.missingAis(policy) : [];
    const on = new Set(nodeIds.filter((id) => {
      const kind = nodeOf(def, id)?.kind;
      return kind !== 'approve' && kind !== 'report';
    }));
    const problems: string[] = [];
    for (const { nodeId, path, roles, writes, job } of roleLists(def)) {
      if (nodeId !== undefined && !on.has(nodeId)) continue;
      const head = nodeId === undefined ? '지휘자' : `단계 "${stepName(nodeOf(def, nodeId)!)}" ${path}`;
      if (roles.length === 0) problems.push(`${head}: 담당 목록이 비어 있음`);
      const step = nodeId === undefined || isSideList(path) ? undefined : steps?.[nodeId];
      const access = accessOf({ writes, job });
      const serving = access === 'implement' ? servingEach(roles, step) : servingRoles(roles, overrideFor(step, roles));
      for (const role of serving) problems.push(...this.assigneeProblems(head, role, access, policy, starting, missing));
    }
    for (const id of on) {
      const node = nodeOf(def, id)!;
      const { implement } = node;
      const command = implement?.mode === 'loop' ? implement.loop?.command : undefined;
      if (command === undefined) continue;
      const problem = loopCommandProblem(node, command, policy.command(command));
      if (problem) problems.push(problem);
    }
    return problems;
  }

  private assigneeProblems(label: string, role: Assignee, access: Access, policy: FlowPolicy, starting: boolean, missing: SwitchableAi[]): string[] {
    const absent = missing.find((ai) => ai === role.ai);
    return absent ? [`${label}(${absent}): ${aiMissingReason(absent)}`] : this.callProblems(label, role, access, policy, starting);
  }

  private callProblems(label: string, c: { ai?: Ai; model?: string; effort?: string }, access: Access, policy: FlowPolicy, starting: boolean): string[] {
    if (access === 'job' && c.ai && c.ai !== 'claude') return [`${label}(${c.ai}): AI 작업은 Claude만 맡을 수 있음`];
    if (c.ai && !policy.aiOn(c.ai)) return [`${label}(${c.ai}): ${aiOffReason(c.ai)}`];
    if (!c.ai || !c.model || !c.effort) return [`${label}: 담당 AI·모델·effort가 없음`];
    const where = `${label}(${c.ai})`;
    const unlisted = starting ? policy.comboProblem(c.ai, c.model, c.effort) : null;
    if (unlisted) return [`${where}: ${unlisted}`];
    if (access === 'read') return this.caps[c.ai].readOnly ? [] : [`${where}: ${c.ai}의 읽기 전용 호출을 보장할 수 없음`];
    if (access === 'job') return policy.allowAiWork() ? [] : [`${where}: AI 작업이 꺼져 있음(설정 > 작업 루틴의 "AI 작업 허용"에서 켬)`];
    if (!policy.allowFullAccess()) return [`${where}: 구현 단계 전체 권한이 꺼져 있음(설정 > 작업 루틴의 "구현 허용"에서 켬)`];
    if (c.ai === 'gemini' && !this.caps.gemini.fullWrite) return [`${where}: gemini 구현 쓰기를 실측으로 확인하지 못함`];
    return [];
  }

  private idProblems(policy: FlowPolicy, repoIds: string[], docDirId: string): string[] {
    const problems = repoIds.filter((id) => !policy.repoPath(id)).map((id) => `저장소가 허용 목록에 없음: ${id}`);
    if (!policy.docDirPath(docDirId)) problems.push(`문서 폴더가 허용 목록에 없음: ${docDirId}`);
    return problems;
  }

  private runPaths(run: FlowRun, policy: FlowPolicy) {
    // A repository that is cleaned up already is not used any more.
    const repos = isMultiRepo(run) ? run.repos.filter(({ state }) => state !== 'cleaned') : runRepos(run);
    const problems = this.idProblems(policy, repos.map(({ repoId }) => repoId), run.docDirId);
    const usableRepo = ({ repoId, repoPath: original }: Source) => {
      const found = canonicalPath(policy.repoPath(repoId));
      return found && keyOf(found) === keyOf(original) ? found : undefined;
    };
    const repoPath = canonicalPath(policy.repoPath(run.repoId));
    const docDir = canonicalPath(policy.docDirPath(run.docDirId));
    // Older runs wrote artifacts directly under the docs folder.
    const originalDocs = run.docDirPath ?? (run.artifacts.length ? path.dirname(run.artifacts[0].file) : undefined);
    const usable = {
      repo: usableRepo(runRepos(run)[0]),
      docDir: docDir && (!originalDocs || keyOf(docDir) === keyOf(originalDocs)) ? docDir : undefined,
      repos: runRepos(run).map((repo) => ({ repo, path: usableRepo(repo), listed: policy.repoPath(repo.repoId) !== null })),
    };
    for (const repo of repos) if (!usableRepo(repo)) problems.push(`저장소 경로가 바뀌었거나 없음: ${repo.repoId}`);
    if (!usable.docDir) problems.push(`문서 폴더 경로가 바뀌었거나 없음: ${run.docDirId}`);
    return { repoPath, docDir, usable, problems };
  }

  private permissionPause(problems: string[]): PauseBody {
    return { kind: 'failure', error: problems.join('\n'), permission: true };
  }

  private problemsFrom(run: FlowRun, nodeId: string): string[] {
    const policy = this.deps.policy();
    return [...this.runPaths(run, policy).problems, ...this.checkFrom(run.definition, nodeId, policy, false, run.steps)];
  }

  private nodeProblems(run: FlowRun, nodeId: string): string[] {
    const policy = this.deps.policy();
    return [...this.runPaths(run, policy).problems, ...this.nodeCallProblems(run.definition, [nodeId], policy, false, run.steps)];
  }

  private chatStepOf(run: FlowRun, nodeId: string, visit?: number): StepState {
    const node = isSafeId(nodeId) ? nodeOf(run.definition, nodeId) : undefined;
    if (!node || node.kind !== 'chat') throw bad(`대화 단계가 아님: ${nodeId}`);
    const step = run.steps[nodeId];
    if (visit !== undefined && step.pause?.visit !== visit) throw conflict('정지가 바뀌었음(오래된 화면이거나 이미 처리됨)');
    return step;
  }

  private acquire(runId: string): () => void {
    if (this.stopped) throw busy('작업 루틴 엔진이 멈춰 있음');
    if (this.busy.has(runId)) throw busy('같은 실행의 다른 요청을 처리하는 중');
    this.busy.add(runId);
    return () => this.busy.delete(runId);
  }

  private getRun(runId: string): FlowRun {
    const run = isSafeId(runId) ? this.deps.store.get(runId) : null;
    if (!run) throw new FlowError('not_found', `실행이 없음: ${runId}`);
    return run;
  }

  private openRun(runId: string): FlowRun {
    const run = this.getRun(runId);
    if (run.finishedAt !== undefined) throw conflict('이미 끝난 실행');
    return run;
  }

  private mustGet(runId: string): FlowRun {
    return this.getRun(runId);
  }

  private tryWrite(runId: string, guard: (r: FlowRun) => boolean, mutate: (r: FlowRun) => void): FlowRun | null {
    const current = this.deps.store.get(runId);
    if (!current || !guard(current)) return null;
    return this.write(runId, mutate);
  }

  private write(runId: string, mutate: (r: FlowRun) => void): FlowRun {
    const run = this.deps.store.update(runId, mutate);
    this.afterWrite(run);
    return run;
  }

  private afterWrite(run: FlowRun): void {
    this.trackDue(run);
    this.emitRun(run);
  }

  private trackDue(run: FlowRun): void {
    const times = dueWaits(run).map(({ dueAt }) => dueAt);
    if (times.length > 0) this.dueAt.set(run.id, Math.min(...times));
    else this.dueAt.delete(run.id);
    this.setTimer();
  }

  private setTimer(): void {
    this.clearTimer?.();
    this.clearTimer = undefined;
    if (this.stopped || this.recovering || this.dueAt.size === 0) return;
    const ms = Math.min(...this.dueAt.values()) - this.deps.now();
    this.clearTimer = this.timer(() => this.timerFired(), Math.min(TIMER_MAX_MS, Math.max(0, ms)));
  }

  private timerFired(): void {
    this.clearTimer = undefined;
    const now = this.deps.now();
    for (const [runId, dueAt] of [...this.dueAt]) {
      if (dueAt > now) continue;
      // Put off first: with a request in progress or a write that fails, the timer would otherwise fire again at once.
      this.dueAt.set(runId, now + DUE_RETRY_MS);
      if (this.busy.has(runId)) continue;
      const release = this.acquire(runId);
      try {
        for (const wait of dueWaits(this.mustGet(runId))) if (wait.dueAt <= now) this.resumeDue(runId, wait);
      } catch (err) {
        logger.warn(`flow could not go on from a limit wait of ${runId}: ${messageOf(err)}`);
      } finally {
        release();
      }
    }
    this.setTimer();
  }

  // Counted and saved before anything starts, so a wait that cannot go on is not checked over and over.
  private resumeDue(runId: string, { nodeId, taskId, visit }: DueWait): void {
    const at = this.deps.now();
    let spent = false;
    const run = this.write(runId, (r) => {
      const s = r.steps[nodeId];
      const spot = taskId === undefined ? s : s.tasks![taskId];
      // Going on broke off every time: only a new wait turns itself off, and none was made.
      const auto = spot.limitAuto;
      if (auto && outOfChecks(auto)) {
        spent = true;
        auto.off = true;
        if (spot.pause?.kind === 'limit_wait') spot.pause.autoResume = false;
        return;
      }
      spot.limitAuto = { checks: (auto?.checks ?? 0) + 1, lastAt: at };
      r.decisions.push({ nodeId, visit, action: 'auto_resume', ...(taskId !== undefined && { taskId }), active: true, at, by: 'auto' });
    });
    if (spent) return;
    const pause = pauseAt(run.steps[nodeId], taskId);
    if (pause?.kind === 'limit_wait') this.endWait(runId, run, nodeId, pause, taskId);
  }

  private emitRun(run: FlowRun): void {
    try {
      this.emit('run', run);
    } catch (err) {
      logger.warn(`flow run listener failed: ${messageOf(err)}`);
    }
  }
}
