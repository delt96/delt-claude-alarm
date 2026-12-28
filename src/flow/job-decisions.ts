import { FlowError } from './errors.js';
import { isPush } from './job-rules.js';
import { findRepo, recordedCommits, runRepos, setRepoGit } from './run-repos.js';
import type { Attempt, FlowRun, JobState, MergeReview, Pause, PushStatus, ReviewFinding, StepNode, StepState } from './types.js';

type JobPause = Extract<Pause, { kind: 'job' }>;
type Choice = 'job_answer' | 'job_retest' | 'continue' | 'recheck' | 'retry' | 'skip' | 'abort';

// How often the findings on what an AI task merged are sent back to it before a person is asked.
export const MAX_REWORK = 2;

const CHOICES: Record<JobPause['why'], readonly Choice[]> = {
  stopped: ['job_answer', 'job_retest', 'skip', 'abort'],
  not_pushed: ['recheck', 'retry', 'skip', 'abort'],
  pushed_early: ['continue', 'abort'],
};

export function requireChoice({ why }: JobPause, choice: Choice): void {
  if (!CHOICES[why].includes(choice)) throw new FlowError('bad_request', `AI 작업의 이 정지에서 할 수 없는 선택: ${choice}`);
}

// The step is not done with any of these: it goes on with the checks after a call, and first with another call when resume or fix is set.

export function answerJob(job: JobState, { reason = '' }: JobPause, comment: string, at: number): void {
  job.resume = { reason, comment, at };
}

/** Has the hub begin the step again after a stop or a failure. What it was to skip then is not skipped any more. */
export function retryJob(job: JobState | undefined, pause: Pause): void {
  if (!job) return;
  delete job.skip;
  if (pause.kind === 'job') job.resume = { reason: '아직 반영 대상에 올라가지 않은 저장소가 있음' };
}

// Unread at the end, a remote had the commits at the start already.
const earlyCommits = (job: JobState, { push = [] }: JobPause): Array<[repoId: string, commit: string]> => push.flatMap(({ repoId, remote }) => {
  const commit = remote ?? job.startRemotes?.[repoId];
  return commit === undefined ? [] : [[repoId, commit]];
});

export function acceptEarlyPush(job: JobState, pause: JobPause): void {
  job.earlyAccepted = { ...job.earlyAccepted, ...Object.fromEntries(earlyCommits(job, pause)) };
}

/** What a person let be when going on from an early push: the stop that named it is gone afterwards. */
export function acceptedDetail(run: FlowRun, job: JobState, pause: JobPause): string {
  const named = earlyCommits(job, pause).map(([repoId, commit]) => {
    const target = findRepo(run, repoId)?.target;
    return `${repoId}(${[...(target ? [target.remote, target.branch] : []), commit.slice(0, 12)].join(' ')})`;
  });
  return `승인 없이 올라간 커밋을 두고 진행: ${named.join(', ')}`;
}

export function leaveFindings(job: JobState, findings: number, verdict: MergeReview['verdict'] = 'left'): void {
  job.review = { verdict, findings };
}

/** A round past the limit is the person's choice, or the conductor's, and counts as one more allowed. */
export function fixFindings(step: StepState, findings: ReviewFinding[]): void {
  if (step.reworkCount >= MAX_REWORK + step.reworkExtra) step.reworkExtra += 1;
  step.reworkCount += 1;
  step.job!.fix = findings;
}

/**
 * Keeps what is known of the commits of others in the repositories, for a step that ends before its work is recorded. After a call
 * that nobody has looked at, there may be some.
 */
export function settleMerged(run: FlowRun, nodeId: string): void {
  const job = run.steps[nodeId]?.job;
  if (!job) return;
  for (const { repoId } of runRepos(run)) {
    const found = job.merged?.[repoId];
    if (found) setRepoGit(run, repoId, { mergedUpstream: found.mergedUpstream, mergedPastPush: found.mergedPastPush, mergedUnread: found.mergedUnread });
    else if (!job.push) setRepoGit(run, repoId, { mergedUnread: true });
  }
  delete job.merged;
}

/** head: where the commits of a call have left a repository. */
export type MadeWork = { head: string; commits: string[] };

export function recordMade(run: FlowRun, call: Attempt, repoId: string, { head, commits }: MadeWork): void {
  const known = recordedCommits(run, repoId);
  const made = commits.filter((hash) => !known.has(hash));
  const work = call.repoWork?.[repoId];
  if (!work) {
    call.checkpoint.commits.push(...made);
    return;
  }
  work.commits.push(...made);
  work.status = work.commits.length > 0 ? 'committed' : 'unchanged';
  findRepo(run, repoId)!.confirmedHead = head;
}

/** Keeps what would go with the state of a step whose approval is taken back: what its calls have done, and an answer none has had. */
export function keepPass(run: FlowRun, nodeId: string, made: Record<string, MadeWork> = {}): void {
  const step = run.steps[nodeId];
  settleMerged(run, nodeId);
  const call = step.attempts.filter(({ side, role }) => !side && role !== 'review').at(-1);
  if (call) for (const [repoId, work] of Object.entries(made)) recordMade(run, call, repoId, work);
  if (step.job?.resume?.comment !== undefined) step.unheard = step.job.resume;
}

export function skipReason({ why, reason = '' }: JobPause): string {
  return why === 'stopped' ? `AI 작업이 멈춘 뒤 건너뜀(${reason.split('\n')[0]})` : '푸시가 끝나지 않은 채 건너뜀';
}

export const UNCHECKED_PUSH = '푸시 상태를 확인하지 못함';

/** Whether a call of the step went out that could have pushed, and nobody knows whether it did */
const isUnchecked = (job: JobState | undefined): boolean => job !== undefined && job.push === undefined;

const named = (job: JobState | undefined, status: PushStatus) =>
  (job?.push ?? []).filter((entry) => entry.status === status).map(({ repoId }) => repoId).join(', ');

/** What the hub could not look at after the last call of the step */
function unseenNotes(job: JobState | undefined): string[] {
  const unread = named(job, 'unread');
  return [...(unread ? [`원격을 확인하지 못함: ${unread}`] : []), ...(isUnchecked(job) ? [UNCHECKED_PUSH] : [])];
}

/** For the record of what ends a run at this step */
export function endDetail(step: StepState | undefined): { detail?: string } {
  const notes = unseenNotes(step?.job);
  return notes.length > 0 ? { detail: notes.join(' · ') } : {};
}

/** The reason of a skip, with what stays undone and what the hub could not look at */
export function skipNote(node: StepNode, reason: string, job: JobState | undefined): string {
  const left = isPush(node) ? named(job, 'not_pushed') : '';
  return [reason, ...(left ? [`올라가지 않음: ${left}`] : []), ...unseenNotes(job)].join(' · ');
}
