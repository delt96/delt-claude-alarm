import { FlowError } from './errors.js';
import { isPush } from './job-rules.js';
import { findRepo, recordedCommits, runRepos, setRepoGit } from './run-repos.js';
import { isBlank } from './text.js';
import type { Attempt, FlowRun, JobAnswer, JobState, LostCommits, MergeReview, Pause, PushStatus, ReviewFinding, StepNode, StepState } from './types.js';

type JobPause = Extract<Pause, { kind: 'job' }>;
type Choice = 'job_answer' | 'job_retest' | 'continue' | 'recheck' | 'retry' | 'skip' | 'abort';

// How often the findings on what an AI task merged are sent back to it before a person is asked.
export const MAX_REWORK = 2;

const CHOICES: Record<JobPause['why'], readonly Choice[]> = {
  stopped: ['job_answer', 'job_retest', 'skip', 'abort'],
  not_pushed: ['recheck', 'retry', 'skip', 'abort'],
  pushed_early: ['continue', 'abort'],
  rewritten: ['recheck', 'continue', 'abort'],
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

/** Goes on over what is on the remotes, or gone from them, as it is at this stop: the same is not asked again. */
export function letBe(job: JobState, pause: JobPause): void {
  const { why, push = [] } = pause;
  if (why === 'rewritten') {
    job.remotes = { ...job.remotes, ...Object.fromEntries(push.flatMap(({ repoId, remote }) => (remote === null ? [] : [[repoId, remote]]))) };
    return;
  }
  job.earlyAccepted = { ...job.earlyAccepted, ...Object.fromEntries(earlyCommits(job, pause)) };
  for (const { repoId, unapproved = [] } of push) job.unapproved = { ...job.unapproved, [repoId]: [...(job.unapproved?.[repoId] ?? []), ...unapproved] };
}

const targetOf = (run: FlowRun, repoId: string): string => {
  const target = findRepo(run, repoId)?.target;
  return target ? `${target.remote} ${target.branch}` : '반영 대상';
};

const NAMED_MAX = 5;

/** Which commits are gone, for a record that has to be enough to bring them back */
function lostNames(run: FlowRun, lost: LostCommits[]): string {
  return lost.map(({ repoId, commits, count }) => {
    const more = count > NAMED_MAX ? ` 외 ${count - NAMED_MAX}개` : '';
    return `${repoId}(${targetOf(run, repoId)}, 커밋 ${count}개: ${commits.slice(-NAMED_MAX).map(({ hash }) => hash.slice(0, 12)).join(' ')}${more})`;
  }).join(', ');
}

/** What a person let be, for the decision: the stop that named it is gone afterwards. */
export function letBeRecord(run: FlowRun, job: JobState, pause: JobPause): Pick<FlowRun['decisions'][number], 'detail' | 'lost'> {
  const { why, lost = [] } = pause;
  if (why === 'rewritten') return { detail: `원격에서 사라진 커밋을 두고 진행: ${lostNames(run, lost)}`, lost };
  const named = earlyCommits(job, pause).map(([repoId, commit]) => `${repoId}(${targetOf(run, repoId)} ${commit.slice(0, 12)})`);
  return { detail: `승인 없이 올라간 커밋을 두고 진행: ${named.join(', ')}` };
}

/** Why an AI has stopped, in its own words, or null when it has not */
export const stopReason = ({ status, reason, summary }: JobAnswer): string | null =>
  (reason !== null && !isBlank(reason) ? reason : status === 'stopped' ? summary : null);

/** What the AI had said last, for a decision after which the step does not have it any more */
export function askedOf(job: JobState | undefined): Pick<FlowRun['decisions'][number], 'asked'> {
  if (!job?.answer) return {};
  const reason = stopReason(job.answer);
  const { tests } = job.answer;
  return reason === null && tests.length === 0 ? {} : { asked: { reason, tests } };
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

/** For the record of what ends a run at this step, taken before its stop is */
export function endDetail(run: FlowRun, nodeId: string): { detail?: string } {
  const { job, pause }: Partial<StepState> = run.steps[nodeId] ?? {};
  const lost = pause?.kind === 'job' || pause?.kind === 'repo_changed' ? pause.lost ?? [] : [];
  const notes = [...(lost.length > 0 ? [`원격에서 사라진 커밋: ${lostNames(run, lost)}`] : []), ...unseenNotes(job)];
  return notes.length > 0 ? { detail: notes.join(' · ') } : {};
}

/** The reason of a skip, with what stays undone and what the hub could not look at */
export function skipNote(node: StepNode, reason: string, job: JobState | undefined): string {
  const left = isPush(node) ? named(job, 'not_pushed') : '';
  return [reason, ...(left ? [`올라가지 않음: ${left}`] : []), ...unseenNotes(job)].join(' · ');
}
