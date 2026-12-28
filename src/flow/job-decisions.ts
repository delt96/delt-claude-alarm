import { FlowError } from './errors.js';
import { isPush } from './job-rules.js';
import { runRepos, setRepoGit } from './run-repos.js';
import type { FlowRun, JobState, MergeReview, Pause, PushStatus, RepoPush, ReviewFinding, StepNode, StepState } from './types.js';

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

export function acceptEarlyPush(job: JobState, { push = [] }: JobPause): void {
  // Unread at the end, a remote had the commits at the start already.
  const there = push.flatMap(({ repoId, remote }) => {
    const commit = remote ?? job.startRemotes?.[repoId];
    return commit === undefined ? [] : [[repoId, commit]];
  });
  job.earlyAccepted = { ...job.earlyAccepted, ...Object.fromEntries(there) };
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

export function skipReason({ why, reason = '' }: JobPause): string {
  return why === 'stopped' ? `AI 작업이 멈춘 뒤 건너뜀(${reason.split('\n')[0]})` : '푸시가 끝나지 않은 채 건너뜀';
}

/** The reason of a skip, with what stays undone and what the hub could not look at */
export function skipDetail(node: StepNode, reason: string, push: RepoPush[] | undefined): string {
  const named = (status: PushStatus) => (push ?? []).filter((entry) => entry.status === status).map(({ repoId }) => repoId).join(', ');
  const left = isPush(node) ? named('not_pushed') : '';
  const unread = named('unread');
  return [reason, ...(left ? [`올라가지 않음: ${left}`] : []), ...(unread ? [`원격을 확인하지 못함: ${unread}`] : [])].join(' · ');
}
