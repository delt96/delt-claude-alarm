import type { AgentLimits } from '../shared/types.js';

export type StepKind = 'chat' | 'write' | 'implement' | 'review' | 'approve' | 'report';
export type Ai = 'claude' | 'codex' | 'gemini';
export type OnFail = { mode: 'ask' } | { mode: 'retry'; times: number } | { mode: 'skip' };

export type ReviewEach = { ai: Ai; model?: string; effort?: string; maxRework?: number };

export type StepNode = {
  id: string;
  kind: StepKind;
  label: string;
  x: number;
  y: number;
  ai?: Ai;
  model?: string;
  effort?: string;
  instruction?: string;
  onFail?: OnFail;
  write?: { plan: boolean };
  implement?: { mode: 'sequential' | 'parallel'; maxParallel?: number; reviewEach?: ReviewEach };
  review?: { maxRework?: number; reworkTo: string };
  approve?: { reworkTo?: string };
};

export type Edge = { from: string; to: string; kind: 'next' | 'reject' };
export type FlowDefinition = { id: string; name: string; preset: boolean; nodes: StepNode[]; edges: Edge[] };
export type PlanTask = { id: string; title: string; body: string; done: string; deps?: string[]; files?: string[] };

export type StepStatus = 'pending' | 'running' | 'awaiting' | 'done' | 'failed' | 'skipped' | 'cancelled' | 'aborted' | 'limit_wait';
export type RunStatus = 'running' | 'awaiting' | 'done' | 'failed' | 'cancelled' | 'aborted';

// parentPid is 0 when unknown; the shape matches ProcessIdentity so endProcesses can take it.
export type AgentHandle =
  | { kind: 'process'; pid: number; parentPid: number; creationTime: string | null }
  | { kind: 'codex-turn'; threadId: string; turnId: string };

export type LimitSnapshot = { ai: Ai; model: string; readAt: number; limits: AgentLimits | null; error?: string };

export type AttemptRole = 'implement' | 'review' | 'fix';

export type Attempt = {
  no: number;
  id: string;
  ai?: Ai;
  model?: string;
  effort?: string;
  taskId?: string;
  // Set only on implement-step calls; absent on runs saved before it was recorded.
  role?: AttemptRole;
  startedAt: number;
  endedAt?: number;
  outcome?: 'completed' | 'failed' | 'interrupted' | 'timedOut' | 'stale';
  error?: string;
  denied?: Array<{ tool: string | null; detail: string }>;
  handles: AgentHandle[];
  // task id of a parallel implementation; absent elsewhere
  lane?: string;
  // abandoned: a person released the reservation without the end being confirmed.
  termination: 'n/a' | 'running' | 'confirmed' | 'unconfirmed' | 'abandoned';
  pendingCommit?: string;
  checkpoint: { headBefore?: string; base?: string; commits: string[]; artifactIds: string[] };
  limitBefore?: LimitSnapshot;
  limitAfter?: LimitSnapshot;
};

export type ReviewFinding = { severity: 'critical' | 'important' | 'minor'; title: string; detail: string; file?: string };

export type Pause = { visit: number } & (
  | { kind: 'chat' }
  | { kind: 'approve'; artifactId: string; artifactVersion: number; tasks?: PlanTask[] }
  | { kind: 'limit_wait'; ai: Ai; reason: string; threshold: string; resetsAt: number | null }
  | { kind: 'repo_changed'; before: string; after: string }
  | { kind: 'review_exhausted'; findings: ReviewFinding[]; reworkCount: number; maxRework: number; taskId?: string }
  | { kind: 'failure'; error: string; permission?: boolean }
  | { kind: 'recovery'; reason: string }
);

export type ArtifactRecord = {
  id: string;
  nodeId: string;
  version: number;
  file: string;
  kind: 'doc' | 'plan' | 'report' | 'prior';
  active: boolean;
  tasks?: PlanTask[];
  createdAt: number;
};

export type TaskStatus = 'queued' | 'running' | 'reviewing' | 'merge_wait' | 'merged' | 'awaiting' | 'failed' | 'limit_wait';

export type TaskPause = { visit: number } & (
  | { kind: 'merge_conflict'; files: string[] }
  | { kind: 'failure'; error: string; permission?: boolean }
  | { kind: 'review_exhausted'; findings: ReviewFinding[]; reworkCount: number; maxRework: number }
  | { kind: 'limit_wait'; ai: Ai; reason: string; threshold: string; resetsAt: number | null }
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
  threadRef?: { ai: Ai; id: string };
  stage?: 'implement' | 'review';
  failures: number;
  conflictRounds: number;
  keptBranches: string[];
  rework?: { files: string[]; keptBranch?: string; keptBase?: string };
};

export type TaskEvent = { at: number; taskId: string; kind: 'merged' | 'merged_empty' | 'conflict' | 'rework'; detail: string };

export type StepState = {
  nodeId: string;
  status: StepStatus;
  attempts: Attempt[];
  currentAttemptIds?: string[];
  tasks?: Record<string, TaskState>;
  taskEvents?: TaskEvent[];
  reworkCount: number;
  reworkExtra: number;
  taskRework: Record<string, { count: number; extra: number; pendingFix?: { findings: ReviewFinding[]; charged?: boolean } }>;
  tasksDone: string[];
  threadRef?: { ai: Ai; id: string };
  pause?: Pause;
  retryBlockedReason?: string;
  // Implement only: the source repository fingerprint from when the step last started fresh. Kept in the file because
  // the step is re-entered after pauses (limit wait, failure, restart) and must compare against its start, not the re-entry.
  repoSnapshot?: string;
  startedAt?: number;
  endedAt?: number;
};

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
  repoId: string;
  repoKey: string;
  repoPath?: string;
  docDirId: string;
  docDirPath?: string;
  baseCommit?: string;
  worktree?: string;
  branch?: string;
  status: RunStatus;
  current: string | null;
  steps: Record<string, StepState>;
  artifacts: ArtifactRecord[];
  chat: Array<{ nodeId: string; role: 'user' | 'ai'; text: string; at: number; attemptId: string }>;
  decisions: Array<{ nodeId: string; visit: number; action: string; artifactVersion?: number; comment?: string; reworkTo?: string; taskId?: string; active: boolean; at: number }>;
  pauseSeq: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
};
