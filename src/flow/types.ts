import type { AgentLimits } from '../shared/types.js';
import type { CommitLine } from './worktree.js';

export type StepKind = 'chat' | 'write' | 'implement' | 'review' | 'approve' | 'report' | 'job';
export type Ai = 'claude' | 'codex' | 'gemini';
export type PauseAt = Record<Ai, number>;
export type OnFail = { mode: 'ask' } | { mode: 'retry'; times: number } | { mode: 'skip' };

export type ReviewEach = { ai: Ai; model?: string; effort?: string; maxRework?: number };

export type Assignee = { ai: Ai; model?: string; effort?: string };
export type RoleList = Assignee[];
// Model and effort identify who started the thread and may be absent in old runs. cwd is the folder it was started in, saved only
// in runs with several repositories: Claude keeps conversations by working folder and finds none of them from another one.
export type ThreadRef = { ai: Ai; id: string; model?: string; effort?: string; cwd?: string };
export type Condition = { kind: 'files' | 'deps'; op: 'gte' | 'lte' | 'eq'; value: number } | { kind: 'mark'; word: string };
export type When = Condition[][]; // OR of AND groups
export type TierSetup = { order: string[]; rules: Array<{ tier: string; when: When }>; rest: string; roles: Record<string, RoleList> };
export type FixRound = { upTo: number; by: 'same' | 'tierUp' | RoleList };
export type TaskReview = { reviewers: RoleList[]; maxRework?: number; fixRounds?: FixRound[]; recheck?: RoleList };
export type HelperRule = { when: When; roles: RoleList; task: string };
export type Askable = { name: string; roles: RoleList; about: string };
export type LoopSetup = { goal: { from: 'artifact' } | { text: string }; command?: string; judge?: RoleList; maxRounds?: number };
export type ImplementSetup = {
  mode: 'sequential' | 'parallel' | 'loop';
  maxParallel?: number;
  reviewEach?: ReviewEach; // Legacy shape for reading saved definitions.
  taskReview?: TaskReview;
  tiers?: TierSetup;
  fixAll?: RoleList;
  helpers?: HelperRule[];
  askable?: Askable[];
  askLimit?: number;
  loop?: LoopSetup;
};
export type ReviewTarget = 'artifact' | 'diff';
export type ConductorSetup = { roles: RoleList; autoProceed?: boolean };

export type StepNode = {
  id: string;
  kind: StepKind;
  label: string;
  phase?: string;
  x: number;
  y: number;
  ai?: Ai;
  model?: string;
  effort?: string;
  roles?: RoleList;
  instruction?: string;
  onFail?: OnFail;
  write?: { plan: boolean };
  implement?: ImplementSetup;
  chat?: { aiStarts?: boolean };
  // roles is the first reviewer and more holds the rest. Without reworkTo the findings are only handed on.
  review?: { maxRework?: number; reworkTo?: string; target?: ReviewTarget; more?: RoleList[] };
  approve?: { reworkTo?: string };
  job?: { push: boolean };
};

export type Edge = { from: string; to: string; kind: 'next' | 'reject' };
export type FlowDefinition = { id: string; name: string; preset: boolean; nodes: StepNode[]; edges: Edge[]; conductor?: ConductorSetup };
export type PlanTask = { id: string; title: string; body: string; done: string; deps?: string[]; files?: string[]; marks?: string[]; repoId?: string };

export type StepStatus = 'pending' | 'running' | 'awaiting' | 'done' | 'failed' | 'skipped' | 'cancelled' | 'aborted' | 'limit_wait';
export type RunStatus = 'running' | 'awaiting' | 'done' | 'failed' | 'cancelled' | 'aborted';

// parentPid is 0 when unknown; the shape matches ProcessIdentity so endProcesses can take it.
export type AgentHandle =
  | { kind: 'process'; pid: number; parentPid: number; creationTime: string | null }
  | { kind: 'codex-turn'; threadId: string; turnId: string };

export type LimitSnapshot = { ai: Ai; model: string; readAt: number; limits: AgentLimits | null; error?: string };

export type LimitBlock = { roles: RoleList; writes: boolean }; // roles: the list as the call named it, before any override
export type LimitWait = {
  kind: 'limit_wait'; ai: Ai; reason: string; threshold: string; resetsAt: number | null;
  // Absent in runs saved before the lists were recorded.
  blocked?: LimitBlock[];
  // Absent in runs saved before a wait could end by itself; such a wait stays until a person turns it on.
  autoResume?: boolean;
};
// Kept on the step or task that waits. checks: times in a row the timer went on without a completed call. off outlasts the wait.
export type LimitAuto = { checks: number; lastAt?: number; off?: true };
// A person's choice for one role list of a step, kept until the run ends. use stands in only while the list itself is over its limit.
export type RoleOverride = { roles: RoleList; use?: Assignee; ignoreLimit?: true; by: 'person'; at: number };

/** context: the input of the last answer with what came from the cache. output: of the whole call. */
export type CallTokens = { context?: number; output?: number };

export type AttemptRole = 'implement' | 'review' | 'fix' | 'conductor' | 'helper' | 'judge';

// commits: what this call left in the repository, kept apart because a hash means nothing in another one.
export type RepoWork = { headBefore: string; status: 'pending' | 'committed' | 'unchanged'; commits: string[] };

export type Attempt = {
  no: number;
  id: string;
  ai?: Ai;
  model?: string;
  effort?: string;
  taskId?: string;
  repoId?: string; // Runs with several repositories only: the one this call works in.
  // Keyed by repository id: a call that may change every repository. pendingCommit stays until none of them is pending.
  repoWork?: Record<string, RepoWork>;
  // Absent on runs saved before roles were recorded.
  role?: AttemptRole;
  slot?: string; // Concurrent calls in the same lane, such as r0 and r1.
  side?: true; // Conductor or helper call, excluded from currentAttemptIds.
  parent?: string; // Attempt that requested the helper.
  tier?: string;
  reviewer?: number;
  round?: number;
  roleIndex?: number; // Position in the role list that actually ran.
  fellBack?: Array<{ ai: Ai; model: string; effort: string; reason: string }>;
  insteadOf?: Assignee; // Head of the list a person replaced with this model.
  ignoredLimit?: true; // Set only when the limit check would have stopped the call.
  startedAt: number;
  endedAt?: number;
  outcome?: 'completed' | 'failed' | 'interrupted' | 'timedOut' | 'stale';
  error?: string;
  // What a writing call answered at its end, cut to REPORT_MAX.
  report?: string;
  // Temporary files the worker said it could not delete, and those of them the hub took out before the commit.
  leftFiles?: string[];
  setAside?: string[];
  // What the conductor found, during this call, that only the person can give.
  needs?: { need: string; without: string };
  denied?: Array<{ tool: string | null; detail: string }>;
  handles: AgentHandle[];
  // task id of a parallel implementation; absent elsewhere
  lane?: string;
  // abandoned: a person released the call without its end being confirmed.
  termination: 'n/a' | 'running' | 'confirmed' | 'unconfirmed' | 'abandoned';
  pendingCommit?: string;
  // Git refused the commit, so the AI is called again instead of the commit being made again. Gone once a later call's commit has taken in
  // what this one changed; until then that stands uncommitted in the worktree.
  refused?: true;
  checkpoint: { headBefore?: string; base?: string; commits: string[]; artifactIds: string[] };
  limitBefore?: LimitSnapshot;
  limitAfter?: LimitSnapshot;
  // Only once the call has ended, and absent when its AI told none.
  tokens?: CallTokens;
};

// What lets a second review send a finding back; other is what it found too late for that.
export type FindingWhy = 'unfixed' | 'caused' | 'danger' | 'ask' | 'other';
export type ReviewFinding = {
  severity: 'critical' | 'important' | 'minor'; title: string; detail: string; file?: string; id?: string; by?: string;
  why?: FindingWhy; // Absent from a first review and in old runs; it can be sent back then.
  // Only on findings handed on to be fixed and then to the next reviewer: how to fix it, and the others that say the same.
  guide?: string;
  same?: ReviewFinding[];
};
// dupOf identifies the representative finding of a duplicate.
// sameAs: the K number of a finding let be before. changed: what has been learned since.
// why: the kind the conductor gives a finding in place of the reviewer's. unasked: the hub let it be without asking the conductor.
export type Ruling = {
  id: string; action: 'fix' | 'keep' | 'ask'; reason: string; dupOf?: string; sameAs?: string; changed?: string; why?: 'danger' | 'ask'; unasked?: true;
};
export type RuledFinding = {
  finding: ReviewFinding; action: 'fix' | 'keep'; reason?: string; by: '지휘자' | '사람' | '검토자';
  id?: string; // K number; kept findings only.
  rounds?: number[];
  at?: number; // Round that set the present reason and by, when it is not rounds[0].
  left?: true; // Kept findings only: nobody has decided to let it be, so an approval has to show it.
};
export type Opinion = { decision: string; reason: string; by: string };

// merge: the task whose work this commit merges.
export type StrayCommit = { hash: string; subject: string; merge?: string };
export type StrayFile = { path: string; change: 'added' | 'changed' | 'deleted' };
// What stands in a run worktree although neither the hub put it there nor a person approved it.
export type StrayRepo = {
  repoId: string;
  worktree: string;
  confirmed: string;
  // What a person approves: tree holds the working files as they are, on top of head. Both are absent with blocked.
  head?: string;
  tree?: string;
  // Uncommitted ones, and only the first of them: the comparison goes by tree.
  files: StrayFile[];
  fileCount: number;
  commits: StrayCommit[];
  commitCount: number;
  blocked?: string; // Why it cannot be approved.
};
// foundBy: the task whose end showed it. running: those at work beside it. Any of them, or an earlier one, can have made the changes.
type StrayChanges = { repos: StrayRepo[]; foundBy?: string; running: string[] };
export type StrayPause = { kind: 'stray_changes' } & StrayChanges;
// What a person answered, one per repository, until the step has carried it out. Without approved it is only looked at again.
export type StrayAnswer = { repoId: string; taskId?: string; approved?: { head: string; tree: string } } & Omit<StrayChanges, 'repos'>;

// need: what only the person can give, such as an account. without: what cannot be done until then.
export type NeedsPause = { kind: 'needs_person'; need: string; without: string };
// goWithout: the person chose to go on without it.
export type NeedAnswer = { taskId?: string; need: string; without: string; text?: string; goWithout?: true; at: number };

// person on a failure: only a person goes on from it, so the conductor is not asked.
// since: when the wait began. Absent in runs saved before it was recorded.
export type Pause = { visit: number; since?: number; judging?: true; opinion?: Opinion } & (
  | { kind: 'chat' }
  | { kind: 'approve'; artifactId: string; artifactVersion: number; tasks?: PlanTask[]; reviews?: string[]; skipped?: Array<{ nodeId: string; detail: string }> }
  | LimitWait
  // repos: runs over several repositories only, those whose source changed. before and after then cover all of the run.
  // Of an AI task only. pushedEarly: the repositories with commits on the remote that nobody approved, which going on does not accept.
  // lost: commits gone from the remotes, neither. unread: those whose remote could not be read, so that nobody knows. branches: the
  // source folders on another branch than before, null for none; before and after can be the same then.
  | {
    kind: 'repo_changed'; before: string; after: string; repos?: Array<{ repoId: string; repoPath: string }>;
    pushedEarly?: RepoPush[]; lost?: LostCommits[]; unread?: RepoPush[]; branches?: Array<{ repoId: string; from: string | null; to: string | null }>;
  }
  // problems: of an AI task only, how many the round found, with those that the conductor let be.
  | { kind: 'review_exhausted'; findings: ReviewFinding[]; reworkCount: number; maxRework: number; taskId?: string; problems?: number }
  | { kind: 'failure'; error: string; permission?: boolean; person?: true }
  | { kind: 'recovery'; reason: string }
  | { kind: 'conductor_ask'; findings: ReviewFinding[]; rulings: Ruling[]; summary: string; taskId?: string }
  | { kind: 'loop_max'; rounds: number; remaining: string[] }
  | { kind: 'stray_changes' } & StrayChanges
  // push: with pushed_early and rewritten only the repositories it is about, otherwise all of them. lost: with rewritten only.
  | { kind: 'job'; why: 'stopped' | 'not_pushed' | 'pushed_early' | 'rewritten'; reason?: string; push?: RepoPush[]; lost?: LostCommits[] }
  | { kind: 'needs_person'; need: string; without: string; taskId?: string }
);

export type ArtifactRecord = {
  id: string;
  nodeId: string;
  version: number;
  file: string;
  kind: 'doc' | 'plan' | 'report' | 'prior';
  active: boolean;
  tasks?: PlanTask[];
  // Review documents only, absent in old runs; by names the models that answered. skipped: the step was skipped, whatever they answered.
  review?: { verdict: 'pass' | 'reject' | 'skipped'; findings: number; by: string[] };
  job?: { answer: JobAnswer; push: RepoPush[]; merges: RepoMerge[]; review: MergeReview };
  copyOf?: string; // The path of the original when this is a copy of a document in the vault.
  createdAt: number;
};

export type TaskStatus = 'queued' | 'running' | 'reviewing' | 'merge_wait' | 'merged' | 'awaiting' | 'failed' | 'limit_wait';

export type TaskPause = { visit: number; since?: number; judging?: true; opinion?: Opinion } & (
  | { kind: 'merge_conflict'; files: string[] }
  | { kind: 'failure'; error: string; permission?: boolean; person?: true }
  | { kind: 'review_exhausted'; findings: ReviewFinding[]; reworkCount: number; maxRework: number }
  | LimitWait
  | { kind: 'conductor_ask'; findings: ReviewFinding[]; rulings: Ruling[]; summary: string }
  | { kind: 'stray_changes' } & StrayChanges
  | NeedsPause
);

export type TaskState = {
  status: TaskStatus;
  worktree?: string;
  branch?: string;
  headBefore?: string;
  mergeCommit?: string;
  empty?: boolean;
  pause?: TaskPause;
  retryBlockedReason?: string;
  retryNote?: string; // As in StepState.
  threadRef?: ThreadRef;
  stage?: 'implement' | 'review';
  failures: number;
  conflictRounds: number;
  keptBranches: string[];
  rework?: { files: string[]; keptBranch?: string; keptBase?: string };
  limitAuto?: LimitAuto;
  limitSince?: number;
};

export type TaskEvent = { at: number; taskId: string; kind: 'merged' | 'merged_empty' | 'conflict' | 'rework'; detail: string };

export type ReviewRound = {
  head: string;
  // Absent in runs saved before they were recorded; such a round is never reused.
  scope?: 'full' | 'recheck';
  reviewers?: RoleList[];
  // by is the role label of the model that ran.
  results: Array<{ verdict: 'pass' | 'reject'; findings: ReviewFinding[]; by: string } | null>;
};
export type LoopRound = {
  no: number;
  roleIndex?: number;
  commit?: string;
  check?: { ok: boolean; code: number | null; tail: string; timedOut: boolean };
  judge?: { achieved: boolean; remaining: string[] };
  outcome?: 'achieved' | 'not_yet';
  logged?: true;
};
// reworkAt: the time of the latest rework decision into this node already turned into one more round.
export type LoopState = { roleIndex: number; budget: number; remaining: string[]; rounds: LoopRound[]; done?: true; reworkAt?: number };

export type RepoTarget = { remote: string; branch: string };
// mergedPastPush: commits of others came in after the run had pushed. No single commit to compare with keeps those apart.
// mergedUnread: commits of others came in, and no read of the remote has told yet up to which one.
export type RepoGit = { target?: RepoTarget; mergedUpstream?: string; pushed?: string; mergedPastPush?: true; mergedUnread?: true };

export type MergedState = Pick<RepoGit, 'mergedUpstream' | 'mergedPastPush' | 'mergedUnread'>;

export type PushStatus = 'none' | 'unread' | 'pushed' | 'not_pushed';
// unapproved: commits on the remote that no approval has let go there, also with the status none. They stay listed when a person goes on.
export type RepoPush = { repoId: string; status: PushStatus; head: string; remote: string | null; error?: string; unapproved?: CommitLine[] };
// Commits that the remote branch had and has no more. commits has the newest of them, count is of all.
export type LostCommits = { repoId: string; commits: CommitLine[]; count: number };

// What the user is to decide before a push. id: given by the hub, as D1. ref: the finding or choice it takes up again, as R1 or P1, only
// where the hub knows it. ruled: who let that finding be, with its K number in the step; left: nobody did, the review could not get it fixed.
// repoId is empty where the hub cannot tell the repository of such a finding.
export type JobDecision = {
  id: string; repoId: string; title: string; impact: string; recommend: 'fix' | 'keep'; why: string;
  ref?: string;
  ruled?: { by: RuledFinding['by']; reason?: string; nodeId: string; keptId: string; left?: true };
};
/** As the AI has said it: the hub has not looked at it yet. */
export type SaidDecision = Omit<JobDecision, 'id' | 'ruled'>;
export type JobRemaining = { repoId: string; kind: 'deploy' | 'restart' | 'other'; label: string; detail: string };

export type JobAnswer = {
  status: 'done' | 'stopped';
  summary: string;
  reason: string | null;
  tests: Array<{ repoId: string; name: string; result: 'pass' | 'fail' | 'not_run'; note: string }>;
  unchecked: Array<{ repoId: string; item: string; how: string }>;
  documents: Array<{ title: string; path: string }>;
  // Absent in runs saved before these were asked for.
  decisions?: JobDecision[];
  remaining?: JobRemaining[];
};
export type SaidAnswer = Omit<JobAnswer, 'decisions'> & { decisions: SaidDecision[] };
// left: findings of a rejecting review were let be. none: there was nothing to review, or with noReviewer nobody to review it.
export type MergeReview = { verdict: 'pass' | 'left' | 'none'; findings: number; noReviewer?: true };
// took: the commits of others, of a step that pushes only. unseen: not there yet at the approval. count and unseen are of all of them,
// commits has the first, those unseen before the others.
// made: of a step that pushes only, what it wrote itself after the approval: its commits and the merges that are not as Git makes them.
// commits has the first, count is of all. edited: a merge has changed files that had no conflict.
export type RepoMerge = {
  repoId: string; conflicts: number; merged: boolean; took?: { count: number; unseen: number; commits: Array<{ hash: string; subject: string; unseen?: true }> };
  made?: { commits: CommitLine[]; count: number; edited: boolean };
};

// Dropped when the step starts afresh.
export type JobState = {
  startHeads: Record<string, string>;
  // The remote commits before the first call, of the remotes that could be read then. Only steps that do not push have it.
  startRemotes?: Record<string, string>;
  // The branches of the source folders, null for none, before the first call and again when a person took them as they were.
  sourceBranches?: Record<string, string | null>;
  remotes?: Record<string, string>; // What each remote was last read to hold, which it has to hold from then on.
  told?: true; // The conversation has heard of the work of this pass.
  answer?: JobAnswer; // Once it is here the AI is not called again: the step goes on with the checks.
  attemptId?: string;
  push?: RepoPush[]; // Absent from the start of a call until its checks, and again when a later check could read nothing.
  // Of a step that pushes: how its last call left each repository, with a mark of what is not committed. Empty when that could not be
  // read, absent from the start of a call until its end, and so after a hub that died in it.
  leftAt?: Record<string, { head: string; mark: string }>;
  merged?: Record<string, MergedState>; // As the last check found it, until it is saved in the run with the work.
  merges?: RepoMerge[];
  sourceAccepted?: true; // A person chose to go on at repo_changed. Gone once the source folders are taken as they are then.
  earlyAccepted?: Record<string, string>; // The remote commit of each repository where a person went on from an early push.
  unapproved?: Record<string, CommitLine[]>; // The commits of those early pushes.
  review?: MergeReview; // Once it is here the answer is not reviewed any more.
  fix?: ReviewFinding[]; // For the next call; the answer before it is still here until then.
  fixing?: ReviewFinding[]; // What the answer was to fix, until the folders are found finished.
  // at: the time of the decision that has the comment, and maybe photos.
  resume?: { reason: string; comment?: string; at?: number };
  skip?: { visit: number; detail: string }; // The step is to be left out once its remotes have been looked at.
  mcpProblems?: string[];
};

export type StepState = {
  nodeId: string;
  status: StepStatus;
  attempts: Attempt[];
  currentAttemptIds?: string[];
  tasks?: Record<string, TaskState>;
  taskEvents?: TaskEvent[];
  reworkCount: number;
  reworkExtra: number;
  extraFrom?: number; // Where in the conductor's log the rounds it allowed are counted from: the person sent the step back then.
  taskRework: Record<string, {
    count: number;
    extra: number;
    pendingFix?: { findings: ReviewFinding[]; charged?: boolean };
    recheckOf?: ReviewFinding[];
  }>;
  taskTiers?: Record<string, { tier: string; by: 'rule' | 'conductor' }>;
  briefNotes?: Record<string, string>;
  helperNotes?: Record<string, string[]>;
  asks?: Record<string, number>;
  reviewRounds?: Record<string, ReviewRound>; // Keyed by task id; the round of a review step or an AI task itself is under ''.
  // For document and change reviews and those inside an AI task: the latest round's fixes and every finding let be so far. Task reviews use taskRuled.
  ruled?: RuledFinding[];
  taskRuled?: Record<string, RuledFinding[]>; // Keyed by task id.
  keptSeq?: number; // Last K number given; never lowered, so that a dropped number is not given again.
  rejects?: string[]; // Rejection comments to tell until the next review has been ruled on.
  // Keyed by task id: the latest thread of each model (ai, model, effort) that implemented or fixed the task.
  taskThreads?: Record<string, ThreadRef[]>;
  overrides?: RoleOverride[];
  limitAuto?: LimitAuto;
  limitSince?: number; // When the limit wait began that no completed call has ended yet.
  loop?: LoopState;
  job?: JobState;
  // What an AI task asked and the person answered, for as long as no call has had it: the approval of its push was taken back first.
  unheard?: NonNullable<JobState['resume']>;
  // taskId: the task that waited for the answer; without one the step did.
  strayAnswers?: StrayAnswer[];
  needAnswers?: NeedAnswer[];
  tasksDone: string[];
  threadRef?: ThreadRef;
  pause?: Pause;
  retryBlockedReason?: string;
  retryNote?: string; // Why the conductor chose to try again, until a call has ended well or a person tries again.
  // Implement only: the source repository fingerprint from when the step last started fresh. Kept in the file because
  // the step is re-entered after pauses (limit wait, failure, restart) and must compare against its start, not the re-entry.
  repoSnapshot?: string;
  repoSnapshots?: Record<string, string>; // Its place in a run over several repositories: every one of them, by id.
  startedAt?: number;
  endedAt?: number;
};

export type ConductorKind = 'brief' | 'findings' | 'failure' | 'review_exhausted' | 'merge_conflict' | 'loop_max' | 'ask';
export type ConductorEntry = {
  at: number;
  nodeId: string;
  taskId?: string;
  kind: ConductorKind;
  decision: string;
  reason: string;
  findingIds?: string[];
  repeats?: number;
  by: string;
  applied: 'auto' | 'opinion' | 'person' | 'failed';
};

export type QuestionRead = {
  // ai: this AI cannot read files. gone: the repository is off the list, moved or missing.
  code: 'worktree' | 'repo' | 'ai' | 'gone';
  // none: the run changed nothing. lost: its commits could not be found.
  changes: 'whole' | 'cut' | 'none' | 'lost';
  docsMissing?: number;
  repos?: QuestionRepo[]; // Runs with several repositories only; code and changes above then sum them up.
};

export type QuestionRepo = Pick<QuestionRead, 'code' | 'changes'> & {
  repoId: string;
  // What was in the way. off_list, moved, other_repo: nothing could be read. worktree: it stands but is not safe to use, so changes
  // goes only up to the last commit the hub recorded. unread: Git did not give the changes.
  why?: 'off_list' | 'moved' | 'other_repo' | 'worktree' | 'unread';
};

export type RunQuestion = {
  id: string;
  text: string;
  at: number;
  ai: Ai;
  model: string;
  effort: string;
  status: 'running' | 'done' | 'failed' | 'stopped';
  read: QuestionRead;
  answer?: string;
  error?: string;
  endedAt?: number;
  handles: AgentHandle[];
  termination: Attempt['termination'];
};

export type RunRepo = {
  repoId: string;
  repoKey: string;
  repoPath: string;
  // planned: about to be made or being made, with the paths it will have. cleaned: worktree and branch are gone.
  state: 'planned' | 'ready' | 'cleaned';
  worktree?: string;
  branch?: string;
  baseCommit?: string;
  lastCommit?: string;
  // Tip of the run branch that the hub made or a person approved. Never copy the current HEAD here: anything else on the branch must stay visible as unapproved.
  confirmedHead?: string;
} & RepoGit;

export type PhotoType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
export type Photo = { id: string; mimeType: PhotoType; size: number };

// finishedAt marks a run the user can no longer resume (done, cancelled, user-aborted); a run aborted by
// restart recovery has no finishedAt and waits for the user. The in-flight "busy" flag lives in engine
// memory only: persisted, it would survive a hub crash and turn every later request into a 409.
export type FlowRun = {
  id: string;
  rev: number;
  defId: string;
  defName: string;
  definition: FlowDefinition;
  instruction: string;
  instructionPhotos?: Photo[];
  repoId: string;
  repoKey: string;
  repoPath?: string;
  // Only in runs with two or more repositories. There repoId, repoKey and repoPath name the first one, baseCommit and lastCommit stay
  // empty, worktree is the plain folder around the worktrees (set once the start is complete) and branch stays until that folder is gone too.
  repos?: RunRepo[];
  repoGroupName?: string;
  folderIds?: Record<string, string>; // Keyed by path: the identity of each folder the hub made for this run.
  // What the last removal had to leave. Without repoId it is one of the folders around the repositories. The reason need not name
  // the folders that are still there, and folders is empty when only a branch or a registration is left.
  leftovers?: Array<{ repoId?: string; folders: string[]; reason: string }>;
  docDirId: string;
  docDirPath?: string;
  baseCommit?: string;
  worktree?: string;
  branch?: string;
  repoGit?: RepoGit; // Runs with one repository only. With several, each entry of repos has its own.
  status: RunStatus;
  current: string | null;
  steps: Record<string, StepState>;
  artifacts: ArtifactRecord[];
  chat: Array<{ nodeId: string; role: 'user' | 'ai'; text: string; at: number; attemptId: string; photos?: Photo[]; via?: 'telegram' }>;
  decisions: Array<{
    nodeId: string;
    visit: number;
    action: string;
    artifactVersion?: number;
    comment?: string;
    detail?: string;
    reworkTo?: string;
    taskId?: string;
    active: boolean;
    at: number;
    by?: 'conductor' | 'auto';
    rulings?: Record<string, 'fix' | 'keep'>;
    seen?: Record<string, { head: string; remote: string | null }>;
    photos?: Photo[];
    left?: ReviewFinding[]; // On a rejection: what the reviews gone back over could not get fixed, which is to be fixed along with the comment.
    artifactId?: string; // On a rejection: the document it is about. Absent in runs saved before it was recorded.
    repeats?: number;
    via?: 'telegram';
    lost?: LostCommits[]; // On going on over commits that were gone from a remote. Kept here since it has to outlast the state of the step.
    // On job_answer, job_retest and approval_lapsed: what the AI had said last, which the step has no more after them.
    asked?: { reason: string | null; tests: JobAnswer['tests'] };
    // On an approval or a rejection before a push: what the person chose for each open problem. Kept whole, since going back drops the
    // document it was in. kept: the finding of a review that the problem goes back to.
    chosen?: Array<{
      id: string; artifactId: string; repoId: string; title: string; impact: string; choice: 'fix' | 'keep'; ref?: string; kept?: { nodeId: string; keptId: string };
    }>;
  }>;
  conductor?: { threadRef?: ThreadRef; log: ConductorEntry[] };
  questions?: RunQuestion[];
  lastCommit?: string; // Tip of the run branch, kept when the cleanup deletes it. Absent in runs cleaned up before it was recorded.
  card?: 'open' | 'closed'; // Absent only in runs that ended before it was recorded.
  pauseSeq: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
};
