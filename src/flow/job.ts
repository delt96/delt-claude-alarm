import { isRecord } from '../shared/usage-limits.js';
import { jsonFromText, refusedError } from './agents.js';
import { UNCHECKED_PUSH, recordMade, skipNote, stopReason, type MadeWork } from './job-decisions.js';
import { asksDecisions, isPush, retestJobBefore, seenAtApproval } from './job-rules.js';
import { COMMITS_LISTED, PUSH_NAME, copyDocuments, jobDocument, lostNow, oneLine, pushLine, subLines, targetText, unreadLines, unreadNote } from './job-result.js';
import { NO_REVIEW, fixSection, reviewMerges, takenOver } from './job-review.js';
import { folderTools, writeMcpFile, type FolderTools } from './job-tools.js';
import { jobArtifact, keptForPush, settleDecisions, settledChoices } from './push-decisions.js';
import { branchState, readFolder, readUnfinished, revivedBy, unfinishedText } from './push-preview.js';
import type { Made, RemoteChanges, RemoteRead } from './remote.js';
import { nodeRoles } from './roles.js';
import { findRepo, isMultiRepo, recordedCommits, runRepos, setRepoGit } from './run-repos.js';
import {
  BRIEF_HEAD, DONE, STALE, checkFailed, fail, failAttempt, forgetRetryNote, headsAt, inEveryRepo, inputText, join, messageOf, notCompleted, ownInstruction, placeOf, readSources,
  repoStop, reposSection, sameThread, save, short, sourceChange, type CallResult, type PauseBody, type SourceStates, type StepContext, type StepOutcome,
} from './steps.js';
import type {
  FlowRun, JobAnswer, JobRemaining, JobState, LostCommits, MergedState, Pause, RepoPush, RunRepo, SaidAnswer, SaidDecision, StepNode, StepState,
} from './types.js';
import { OWNERSHIP_PROBLEM, type CommitLine, type Ownership } from './worktree.js';

const STRING = { type: 'string' };
const listOf = (properties: Record<string, object>) => ({
  type: 'array', items: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties },
});

export const JOB_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'summary', 'reason', 'tests', 'unchecked', 'documents', 'decisions', 'remaining'],
  properties: {
    status: { type: 'string', enum: ['done', 'stopped'] },
    summary: STRING,
    reason: { type: ['string', 'null'] },
    tests: listOf({ repoId: STRING, name: STRING, result: { type: 'string', enum: ['pass', 'fail', 'not_run'] }, note: STRING }),
    unchecked: listOf({ repoId: STRING, item: STRING, how: STRING }),
    documents: listOf({ title: STRING, path: STRING }),
    decisions: listOf({
      repoId: STRING, title: STRING, impact: STRING, recommend: { type: 'string', enum: ['fix', 'keep'] }, why: STRING, ref: { type: ['string', 'null'] },
    }),
    remaining: listOf({ repoId: STRING, kind: { type: 'string', enum: ['deploy', 'restart', 'other'] }, label: STRING, detail: STRING }),
  },
};

const jobFormat = (asks: boolean, isPushing: boolean, takesOver: boolean): string => [
  '# 답 형식',
  'JSON 객체 하나로만 답한다: {"status":"done"|"stopped","summary":"...","reason":"..." 또는 null,"tests":[{"repoId":"...","name":"...","result":"pass"|"fail"|"not_run","note":"..."}],"unchecked":[{"repoId":"...","item":"...","how":"..."}],"documents":[{"title":"...","path":"..."}],"decisions":[{"repoId":"...","title":"...","impact":"...","recommend":"fix"|"keep","why":"...","ref":"..." 또는 null}],"remaining":[{"repoId":"...","kind":"deploy"|"restart"|"other","label":"...","detail":"..."}]}',
  '- status: 할 일을 모두 끝냈으면 done이다. 끝내지 못했거나 물어볼 것이 있으면 stopped다.',
  '- summary: 무엇이 바뀌었는지 5줄 안으로 적는다. 다른 칸의 내용을 되풀이하지 않는다.',
  '- reason: stopped이면 멈춘 이유나 질문을 적고, done이면 null로 둔다.',
  '- tests: 빌드와 테스트의 결과를 적는다. 실행하지 못한 것은 not_run으로 적고 note에 이유를 쓴다.',
  '- unchecked: 사람이 확인해야 하는 항목과 확인 방법을 적는다. 고를 일이나 할 일은 적지 않는다.',
  '- documents: 이 단계에서 쓰거나 고친 문서의 제목과 절대 경로를 적는다.',
  '- remaining: 푸시한 뒤 이 변경이 실제로 적용되기까지 누군가 해야 하는 일을 적는다. kind는 배포면 deploy, 재시작이면 restart, 나머지는 other다. label은 "npm 배포"처럼 짧은 이름, detail은 언제 할 수 있고 왜 필요한지다. 없으면 빈 배열로 둔다.',
  ...(asks ? [
    '- decisions: 고친 뒤 푸시할지 그대로 푸시할지 사용자가 골라야 하는 문제만 적는다. 없으면 빈 배열로 둔다. 사소한 것은 올리지 않는다. 다만 "고치지 못하고 남은 지적"은 사소해도 모두 올린다. 고칠지 말지로 답할 수 없는 질문은 stopped로 묻는다.',
    '  - title: 사용자가 겪는 문제를 한 문장으로 적는다. F1 같은 번호나 함수 이름을 쓰지 않는다. impact: 언제 생기고 무엇이 잘못되는지. recommend: 고치기를 권하면 fix, 그대로 두기를 권하면 keep. why: 그렇게 권하는 이유 한 문장.',
    '  - ref: "앞선 검토에서 두기로 한 지적", "고치지 못하고 남은 지적", "사용자가 이미 정한 것"에 있는 문제면 그 번호(R1, P1). R과 P 두 목록에 모두 있으면 둘 다 "R1, P1"처럼 적는다. 어느 목록에도 없으면 null.',
  ] : ['- decisions: 이 단계에서는 빈 배열로 둔다.']),
  ...(isPushing ? ['- 푸시하면 안 된다고 판단하면 stopped로 멈춘다.'] : []),
  ...(takesOver ? ['- remaining과 unchecked는 "앞 단계가 남긴 것"을 이어받는다. 끝난 것은 빼고 달라진 것은 고쳐 전체를 다시 적는다.'] : []),
  '- repoId에는 저장소 표의 저장소 이름을 적는다.',
  'done으로 답하기 전에 저장소마다 실행 브랜치에 있는지, 커밋하지 않은 변경이나 끝나지 않은 병합이 없는지 확인한다. 허브가 작업 폴더와 원격을 직접 다시 확인한다.',
].join('\n');

const JOB_SHAPE_ERROR = 'AI 작업의 답이 정해진 형식이 아님';

function listIn<K extends string>(value: unknown, ...keys: K[]): Array<Record<K, string>> | null {
  if (!Array.isArray(value)) return null;
  const rows = value.map((row) => (isRecord(row) && keys.every((key) => typeof row[key] === 'string')
    ? Object.fromEntries(keys.map((key) => [key, row[key]])) as Record<K, string> : null));
  return rows.every((row) => row !== null) ? rows : null;
}

function parseDecisions(value: unknown): SaidDecision[] | null {
  const rows = listIn(value, 'repoId', 'title', 'impact', 'recommend', 'why');
  if (!rows || !rows.every(({ recommend }) => recommend === 'fix' || recommend === 'keep')) return null;
  const refs = (value as Array<Record<string, unknown>>).map(({ ref = null }) => ref);
  if (!refs.every((ref) => ref === null || typeof ref === 'string')) return null;
  return rows.map((row, i) => ({ ...row, ...(refs[i] !== null && { ref: refs[i] }) })) as SaidDecision[];
}

export function parseJob(value: unknown): SaidAnswer | null {
  if (!isRecord(value)) return null;
  const { status, summary, reason = null } = value;
  if ((status !== 'done' && status !== 'stopped') || typeof summary !== 'string' || (reason !== null && typeof reason !== 'string')) return null;
  const tests = listIn(value.tests, 'repoId', 'name', 'result', 'note');
  const unchecked = listIn(value.unchecked, 'repoId', 'item', 'how');
  const documents = listIn(value.documents, 'title', 'path');
  if (!tests || !unchecked || !documents || !tests.every(({ result }) => result === 'pass' || result === 'fail' || result === 'not_run')) return null;
  // Not sent by a conversation that began before these were asked for.
  const decisions = value.decisions === undefined ? [] : parseDecisions(value.decisions);
  const remaining = value.remaining === undefined ? [] : listIn(value.remaining, 'repoId', 'kind', 'label', 'detail');
  if (!decisions || !remaining?.every(({ kind }) => kind === 'deploy' || kind === 'restart' || kind === 'other')) return null;
  return { status, summary, reason, tests: tests as JobAnswer['tests'], unchecked, documents, decisions, remaining: remaining as JobRemaining[] };
}

// repo: with mergedUpstream as its HEAD is now, which is saved in the run only once the step ends or this HEAD is pushed. remote: where it could be read.
// made: what a step that pushes has written itself after the approval.
export type RepoAt = { repoId: string; repo: RunRepo; head: string; remote?: string; made?: Made };
// merged: what HEAD has of the commits of others, also where repo leaves it out because of an early push. early: commits on the remote that
// nobody has let go there, and lost: those gone from it, both without what a person has gone on over.
type RepoCheck = RepoAt & { branch: Ownership; push: RepoPush; early: CommitLine[]; lost: CommitLine[]; merged: MergedState };

const jobOf = (ctx: StepContext): JobState => ctx.run().steps[ctx.node.id].job!;
const nameIn = (run: FlowRun, repoId: string) => (isMultiRepo(run) ? `저장소 ${repoId}: ` : '');

// own: how many commits the run itself has made there. left: those not on the remote yet. Of a step that pushes only: revived, the commits
// that a push would bring back to the remote, and later, those that came there after the step before the approval had ended with it at end.
type RepoWork = { own: number; left: number; revived?: CommitLine[]; later?: { end: string; commits: CommitLine[] } };

type JobBrief = {
  resumed: boolean;
  repos: Array<RepoAt & RepoWork>;
  guides: string[];
  // What was found of the push after an earlier call of this pass, which this one goes on from.
  push?: RepoPush[];
};

function repoTable(run: FlowRun, node: StepNode, repos: JobBrief['repos']): string {
  const seen = seenAtApproval(run, node);
  const rows = repos.map(({ repoId, repo, head, own, left }) => {
    const { worktree, repoPath, branch, baseCommit, target } = repo;
    const approved = seen?.[repoId] ? seen[repoId].remote ?? PUSH_NAME.unread : '-';
    const toPush = own === 0 ? PUSH_NAME.none : left === 0 ? PUSH_NAME.pushed : `커밋 ${left}개`;
    return [repoId, worktree, repoPath, branch, baseCommit, head, target ? `${target.remote} ${target.branch}` : '-', approved, toPush];
  });
  const head = ['저장소', '작업 폴더', '원래 폴더', '실행 브랜치', '기준 커밋', 'HEAD', '반영 대상', '승인 때 본 원격', '푸시할 것'];
  return [
    '# 저장소',
    ...[head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`),
    '',
    '- 반영 대상은 원격 이름과 그 원격의 브랜치 이름이다.',
    '- 강제 푸시는 하지 않는다. 원격에 있는 커밋을 지우거나 바꾸지 않는다.',
    `- 푸시할 것이 "${PUSH_NAME.none}"인 저장소는 이 실행에서 고치지 않았다. 합치지도 푸시하지도 않는다.`,
    ...(repos.some(({ own, left }) => own > 0 && left === 0) ? [`- 푸시할 것이 "${PUSH_NAME.pushed}"인 저장소는 이 실행의 커밋이 모두 이미 반영 대상에 있다.`] : []),
    ...(seen ? [
      '- 승인 때 본 원격은 사용자가 반영을 승인할 때 본 반영 대상의 커밋이다. 그 뒤에 다른 사람의 커밋이 원격에 올라왔으면 푸시하지 않고 stopped로 답한다.',
      `- 승인 때 본 원격이 "${PUSH_NAME.unread}"이면 그때 원격을 읽지 못한 것이다. 원격에 HEAD에 없는 커밋이 하나라도 있으면 푸시하지 않고 stopped로 답한다.`,
      ...(testedIn(run, node) === null ? [] : ['- 앞 단계의 기록은 그 단계가 끝났을 때의 원격을 보고 쓴 것이다. 그 뒤에 올라온 커밋이 기록에 없다고 해서 기록이 틀린 것은 아니다.']),
    ] : []),
  ].join('\n');
}

/** The step that merged and tested before the approval of this push, where the routine has one */
const testedIn = (run: FlowRun, node: StepNode): string | null => (isPush(node) ? retestJobBefore(run.definition, node.id) : null);

/** What the approval and the records of the steps before say nothing of, or what would read as an error in them */
function besideRecords(run: FlowRun, node: StepNode, repos: JobBrief['repos']): string {
  const listed = (commits: CommitLine[]) => subLines(commits.slice(-COMMITS_LISTED), commits.length);
  const revived = repos.flatMap(({ repoId, repo, revived: commits = [] }) => (commits.length === 0 ? [] : [`- ${repoId}: ${targetText(repo)}에 ${commits.length}개`, ...listed(commits)]));
  const later = repos.flatMap(({ repoId, repo, later: found }) => (!found || found.commits.length === 0 ? []
    : [`- ${repoId}: ${targetText(repo)}에 ${found.commits.length}개(단계가 끝났을 때의 원격은 ${short(found.end)})`, ...listed(found.commits)]));
  const before = run.definition.nodes.find(({ id }) => id === testedIn(run, node));
  return join([
    revived.length === 0 ? '' : `# 푸시하면 다시 올라갈 커밋\n원격에 있다가 사라졌지만 HEAD에는 남아 있는 커밋이다. 승인한 HEAD에 든 커밋이므로 빼지 않고, 다시 올라간 것을 summary에 적는다.\n${revived.join('\n')}`,
    later.length === 0 ? '' : `# "${before!.label}" 단계가 끝난 뒤 원격에 올라온 커밋\n그 단계의 기록에는 없고, HEAD에도 아직 없다.\n${later.join('\n')}`,
  ]);
}

const askedAndAnswered = ({ reason, comment }: NonNullable<JobState['resume']>) =>
  join([`## 멈춘 이유\n${reason}`, comment === undefined ? '' : `## 사용자의 답\n${comment}`]);

const unheardSection = (unheard: NonNullable<JobState['resume']>) => join([
  '# 앞 호출의 물음과 사용자의 답\n이 단계의 앞 호출이 멈춰 물었고 사용자가 답했다. 그 뒤 저장소가 바뀌어 사용자가 반영을 다시 승인했다. 승인한 뒤에도 이 답을 따른다.',
  askedAndAnswered(unheard),
]);

function resumeSection({ job, attempts, retryNote }: StepState, push: RepoPush[], photosAt: (at: number) => string): string {
  const { resume, fix, fixing } = job!;
  const findings = fix ?? fixing;
  const last = attempts.filter(({ side, role }) => !side && role !== 'review').at(-1);
  // Nothing was left undone when a review sends back a finished answer.
  if (fix && !resume && last?.outcome === 'completed') return fixSection(fix);
  const reason = resume?.reason ?? last?.error ?? '앞의 호출이 답을 남기지 못하고 끝남';
  return join([
    '# 이어서 하기\n이 단계의 앞 호출이 일을 끝내지 못했다. 작업 폴더의 지금 상태를 확인하고, 이미 된 것은 다시 하지 않고 남은 것만 한다.',
    askedAndAnswered({ ...resume, reason }),
    retryNote === undefined ? '' : `지휘자의 판단: ${retryNote}`,
    resume?.at === undefined ? '' : photosAt(resume.at),
    `## 허브가 확인한 푸시 상태\n${push.map(pushLine).join('\n')}`,
    findings ? fixSection(findings) : '',
  ]);
}

function letBeSection(run: FlowRun, node: StepNode): string {
  const all = keptForPush(run, node.id);
  const kept = all.filter(({ entry }) => !entry.left);
  const left = all.filter(({ entry }) => entry.left);
  return join([kept.length === 0 ? '' : [
    '# 앞선 검토에서 두기로 한 지적',
    '전체 변경을 본 검토에서 고치지 않기로 한 지적이다. 같은 문제를 decisions에 올릴 때는 ref에 그 번호를 적는다.',
    ...kept.map(({ ref, entry: { finding, by, reason } }) =>
      `- ${ref} [${finding.severity}] ${oneLine(finding.title)} / 둔 사람: ${by}${reason ? ` / 이유: ${oneLine(reason)}` : ''}`),
  ].join('\n'), left.length === 0 ? '' : [
    '# 고치지 못하고 남은 지적',
    '모두 decisions에 올린다. 제목과 겪는 일은 사용자가 읽는 말로 다시 쓰고 ref에 번호를 적는다.',
    ...left.map(({ ref, entry: { finding: { severity, title, file, detail }, reason } }) =>
      `- ${ref} [${severity}] ${oneLine(title)}${file ? ` (${file})` : ''} / 내용: ${oneLine(detail)}${reason ? ` / 이유: ${oneLine(reason)}` : ''}`),
  ].join('\n')]);
}

function settledSection(run: FlowRun, isPushing: boolean): string {
  const settled = settledChoices(run);
  return settled.length === 0 ? '' : [
    '# 사용자가 이미 정한 것',
    '- 그대로 두기로 한 문제는 새로 확인한 사실이 없으면 다시 올리지 않는다.',
    ...(isPushing ? ['- 고치기로 한 문제는 고쳐졌는지 확인하고, 안 고쳐졌으면 푸시하지 않고 stopped로 멈춘다.'] : [
      '- 고치기로 한 문제는 고쳐졌는지 확인하고, 안 고쳐졌으면 다시 올린다.',
      '- 다시 올릴 때는 ref에 그 P 번호를 적는다. "앞선 검토에서 두기로 한 지적"이나 "고치지 못하고 남은 지적"에도 있는 문제면 두 번호를 "R1, P1"처럼 함께 적는다.',
    ]),
    ...settled.map(({ title, impact, choice }, i) =>
      `- P${i + 1} [${choice === 'fix' ? '고치기' : '그대로 두기'}] ${oneLine(title)}${oneLine(impact) ? ` / 겪는 일: ${oneLine(impact)}` : ''}`),
  ].join('\n');
}

function leftSection(run: FlowRun, node: StepNode): string {
  const tested = testedIn(run, node);
  const answer = tested === null ? undefined : jobArtifact(run, tested)?.job?.answer;
  return answer ? `# 앞 단계가 남긴 것\n${JSON.stringify({ remaining: answer.remaining ?? [], unchecked: answer.unchecked }, null, 2)}` : '';
}

function formerAnswer(answer: JobAnswer): string {
  const decisions = (answer.decisions ?? []).map(({ id: _id, ruled: _ruled, ...said }) => said);
  return [
    '# 앞 호출의 답',
    '이 단계를 맡았던 다른 대화가 마지막으로 남긴 답이다. 새 답이 이 답을 대신하므로, 여기 있는 테스트 결과와 사람이 확인할 항목, 문서를 빠뜨리지 않는다. 다시 확인해 달라진 것은 고쳐 적는다.',
    JSON.stringify({ ...answer, decisions }, null, 2),
  ].join('\n');
}

export function jobBrief(ctx: StepContext, { resumed, repos, guides, push }: JobBrief): string {
  const run = ctx.run();
  const { node } = ctx;
  const { job, unheard } = run.steps[node.id];
  // A conversation that is taken up in a later pass has not heard of the new work, nor has one that a failed call did not reach.
  const told = resumed && job?.told === true;
  const asks = asksDecisions(run.definition, node.id);
  const left = leftSection(run, node);
  return join([
    BRIEF_HEAD.job,
    told || guides.length === 0 ? '' : `# 먼저 읽을 파일\n원래 폴더와 그 위 폴더에 있는 프로젝트 규칙이다. 작업하기 전에 모두 읽고 따른다. 고치지는 않는다.\n${guides.map((file) => `- ${file}`).join('\n')}`,
    told ? '' : reposSection(run),
    repoTable(run, node, repos),
    besideRecords(run, node, repos),
    told ? '' : inputText(ctx, run, false, { instruction: false }),
    told || !asks ? '' : letBeSection(run, node),
    told || !(asks || isPush(node)) ? '' : settledSection(run, isPush(node)),
    told ? '' : left,
    ownInstruction(node),
    told || !job?.answer ? '' : formerAnswer(job.answer),
    // Told anew, the work comes with the photos of every answer.
    push ? resumeSection(run.steps[node.id], push, (at) => (told ? ctx.photos(at) : '')) : unheard ? unheardSection(unheard) : '',
    // Told also where the section is left out: the answer is asked for anew as a whole each time.
    jobFormat(asks, isPush(node), left !== ''),
    isPush(node) ? '' : '이 단계에서는 푸시하지 않는다.',
  ]);
}

/** The commits among those of tip that are in none of known */
async function beyond(ctx: StepContext, worktree: string, tip: string, known: string[]): Promise<ReadonlySet<string>> {
  return new Set((await ctx.remote.aheadOf(worktree, tip, known)).map(({ hash }) => hash));
}

async function countWork(ctx: StepContext, { repoId, repo, head, remote }: RepoAt): Promise<RepoWork> {
  const worktree = repo.worktree!;
  const commits = await ctx.remote.runCommits(worktree, repo, head);
  const unsent = await beyond(ctx, worktree, head, [repo.pushed, remote].filter((commit) => commit !== undefined));
  const work = { own: commits.length, left: commits.filter(({ hash }) => unsent.has(hash)).length };
  const { node } = ctx;
  if (!isPush(node)) return work;
  const run = ctx.run();
  const now = remote ?? seenAtApproval(run, node)?.[repoId]?.remote ?? undefined;
  const revived = commits.length > 0 ? (await revivedBy(ctx.remote, run, repo, head, now)).revived : [];
  const tested = testedIn(run, node);
  const end = tested === null ? undefined : run.steps[tested]?.job?.push?.find((push) => push.repoId === repoId)?.remote;
  return { ...work, revived, ...(end && now && { later: { end, commits: await ctx.remote.aheadOf(worktree, now, [end, head]) } }) };
}

// Below the error: its first line is what stays of a failure that was skipped.
function addToFailure(ended: StepOutcome, text: string): StepOutcome {
  if (ended.type === 'fail') return fail(`${ended.error}\n${text}`);
  if (ended.type !== 'pause' || ended.pause.kind !== 'failure') return ended;
  return { type: 'pause', pause: { ...ended.pause, error: `${ended.pause.error}\n${text}` } };
}

function countsText(run: FlowRun, title: string, counts: Array<{ repoId: string; count: number }>): string {
  const places = counts.map(({ repoId, count }) => {
    const { remote, branch } = findRepo(run, repoId)!.target!;
    return `${repoId}: ${remote} ${branch} (커밋 ${count}개)`;
  });
  return [title, ...places].join('\n');
}

// Who did either cannot be told: the user can have pushed meanwhile.
const earlyText = (run: FlowRun, push: RepoPush[]) =>
  countsText(run, '승인하지 않은 커밋이 반영 대상 브랜치에 있음', push.map(({ repoId, unapproved = [] }) => ({ repoId, count: unapproved.length })));
const lostText = (run: FlowRun, lost: LostCommits[]) => countsText(run, '원격에서 사라진 커밋이 있음', lost);

function stopText(run: FlowRun, node: StepNode, pause: PauseBody): string {
  if (pause.kind === 'failure') return pause.error;
  if (pause.kind === 'job') return pause.reason ?? '';
  const { branches = [], pushedEarly, lost, unread }: Partial<Extract<PauseBody, { kind: 'repo_changed' }>> = pause.kind === 'repo_changed' ? pause : {};
  return [
    '원래 폴더가 단계를 시작할 때와 다름', ...branches.map(({ repoId, from, to }) => `${repoId}: 브랜치 ${from ?? '없음'} -> ${to ?? '없음'}`),
    ...(lost ? [lostText(run, lost)] : []), ...(pushedEarly ? [earlyText(run, pushedEarly)] : []), ...(unread ? [unreadNote(node), ...unreadLines(unread)] : []),
  ].join('\n');
}

/**
 * What to stop with after a call that left no answer. It can have pushed or changed something all the same, and once the step is
 * skipped over the failure nobody would look any more.
 */
async function afterFailure(ctx: StepContext, ended: StepOutcome): Promise<StepOutcome> {
  const checked = await checkOutside(ctx);
  if (!('stop' in checked)) {
    const unread = unreadLines(checked.repos.map(({ push }) => push));
    return unread.length === 0 ? ended : addToFailure(ended, [unreadNote(ctx.node), ...unread].join('\n'));
  }
  const { stop } = checked;
  const confirmed = ctx.run().steps[ctx.node.id].attempts.at(-1)?.termination === 'confirmed';
  if (confirmed || stop.type !== 'pause' || ended.type !== 'pause' || ended.pause.kind !== 'failure') return stop;
  // Nothing may go on before a person has cleared a call whose end is not confirmed.
  return addToFailure(ended, stopText(ctx.run(), ctx.node, stop.pause));
}

// begun: what the first call of a pass starts from. push: what was checked before a later one.
async function callJob(
  ctx: StepContext, at: RepoAt[],
  { begun, push }: { begun?: SourceStates & Pick<JobState, 'startHeads' | 'startRemotes' | 'sourceBranches'>; push?: RepoPush[] },
): Promise<StepOutcome | null> {
  const { node } = ctx;
  let work: Record<string, RepoWork>;
  let tools: FolderTools;
  let mcp: ReturnType<typeof writeMcpFile>;
  try {
    work = await inEveryRepo(at, (repo) => countWork(ctx, repo));
    tools = folderTools(ctx.repos.map(({ repoPath }) => repoPath));
    mcp = writeMcpFile(ctx.mcpDir, ctx.runId, tools.servers);
  } catch (err) {
    return fail(`AI 작업을 준비하지 못함: ${messageOf(err)}`);
  }
  const repos = at.map((repo) => ({ ...repo, ...work[repo.repoId] }));
  const place = placeOf(ctx);
  let launched = false;
  let c: CallResult;
  try {
    c = await ctx.callAgent({
      roles: nodeRoles(node), limitKind: 'job', brief: ({ resumed }) => jobBrief(ctx, { resumed, repos, guides: tools.guides, push }),
      writes: true, job: mcp ? { mcpConfig: mcp.file } : {}, everyRepo: place.everyRepo, cwd: place.worktree,
      threadRef: sameThread(ctx.run().steps[node.id]), keepThread: true, outputSchema: JOB_SCHEMA,
      // Not before: a step without a job state has made no call yet, so it is looked at in full again after a wait for the limit.
      onLaunch: () => {
        launched = true;
        ctx.progress((s) => {
          if (begun) {
            const { startHeads, startRemotes, sourceBranches, ...sources } = begun;
            Object.assign(s, sources);
            // Told again until a call has answered, like any other answer.
            s.job = { startHeads, sourceBranches, ...(startRemotes && { startRemotes }), ...(s.unheard && { resume: s.unheard }) };
            delete s.unheard;
            // The count goes on over the passes, and each pass may fix as often as the first.
            s.reworkExtra = s.reworkCount;
          }
          delete s.job!.push;
          delete s.job!.merged;
          delete s.job!.leftAt;
          if (tools.problems.length > 0) s.job!.mcpProblems = tools.problems;
          else delete s.job!.mcpProblems;
        });
      },
    });
  } finally {
    mcp?.remove();
  }
  if (c.type === 'stale') return STALE;
  // Before anything else is read, which can take more than a minute.
  if (launched && isPush(node) && !(await noteLeft(ctx))) return STALE;
  if (c.type === 'pause') return launched ? afterFailure(ctx, { type: 'pause', pause: c.pause }) : { type: 'pause', pause: c.pause };
  const { attemptId, result } = c;
  const parsed = result.status === 'completed' ? parseJob(result.structured ?? (result.text ? jsonFromText(result.text) : null)) : null;
  const answer = parsed && settleDecisions(ctx.run(), node, parsed);
  if (!ctx.progress((s) => {
    const { fix, resume: _resumed, merges: _merges, review: _review, ...job } = s.job!;
    if (answer) {
      s.job = { ...job, ...(fix && { fixing: fix }), told: true, answer, attemptId };
      forgetRetryNote(s);
      // Also when HEAD is still the same: the reviewers are to say whether a finding stands that was not fixed.
      delete s.reviewRounds;
    } else if (result.threadRef) s.job!.told = true;
  }, attemptId)) return STALE;
  return answer ? null : afterFailure(ctx, notCompleted(c) ?? failAttempt(ctx, attemptId, refusedError(result.denied, JOB_SHAPE_ERROR)));
}

/** Where the remotes are before the first call: what is there by then no call of this step has pushed. */
async function readStartRemotes(ctx: StepContext): Promise<Record<string, string>> {
  const found = await inEveryRepo(runRepos(ctx.run()), async ({ worktree, target }) => {
    const read = target && await ctx.remote.readRemote(worktree!, target);
    return read?.ok ? read.commit : undefined;
  });
  return Object.fromEntries(Object.entries(found).flatMap(([repoId, commit]) => (commit === undefined ? [] : [[repoId, commit]])));
}

/** The branch checked out in each source folder, null for none. Kept apart from their states, which say nothing of it. */
async function readBranches(ctx: StepContext): Promise<Record<string, string | null>> {
  return inEveryRepo(ctx.repos, async ({ repoPath }) => (await ctx.wt.currentBranch(repoPath))?.replace(/^refs\/heads\//, '') ?? null);
}

const changeLines = (found: Record<string, string[]>) => Object.entries(found).flatMap(([repoId, changes]) => changes.map((change) => `${repoId}: ${change}`));
const lapsed = (changes: string[], made?: Record<string, MadeWork>): StepOutcome => ({ type: 'lapsed', detail: changes.join(' · '), ...(made && { made }) });

/**
 * What in the repositories is not as the push was approved. The remotes are left out: the step itself merges what has come to them
 * meanwhile.
 */
async function sinceApproval(ctx: StepContext, heads: Record<string, string>): Promise<string[]> {
  const run = ctx.run();
  const seen = seenAtApproval(run, ctx.node);
  if (!seen) return ['승인할 때 본 내용이 기록되어 있지 않음'];
  const found = await inEveryRepo(runRepos(run), async ({ repoId, worktree }) => {
    const [approved, head] = [seen[repoId]?.head, heads[repoId]];
    const unfinished = await readUnfinished(ctx.wt, worktree!, head);
    return [
      ...(approved === undefined ? ['승인할 때 본 내용이 기록되어 있지 않음'] : approved === head ? [] : [`HEAD가 승인한 ${short(approved)}에서 ${short(head)}로 바뀜`]),
      ...(unfinished ? [unfinishedText(unfinished)] : []),
    ];
  });
  return changeLines(found);
}

/** Keeps how a call has left the repositories, so that what someone else does there before the next one is told apart from its work. */
async function noteLeft(ctx: StepContext): Promise<boolean> {
  let leftAt: NonNullable<JobState['leftAt']> = {};
  try {
    leftAt = await inEveryRepo(runRepos(ctx.run()), async ({ worktree }) => {
      const head = await ctx.wt.headOf(worktree!);
      return { head, mark: (await readFolder(ctx.wt, worktree!, head)).mark };
    });
  } catch { /* Left empty, it has the push approved anew before another call. */ }
  return ctx.progress((s) => { s.job!.leftAt = leftAt; });
}

/** What in the repositories is not as the last call of the push has left it. After a hub that died in it there is nothing to go by. */
async function sinceLastCall(ctx: StepContext): Promise<string[]> {
  const { leftAt } = jobOf(ctx);
  if (!leftAt) return [];
  const found = await inEveryRepo(runRepos(ctx.run()), async ({ repoId, worktree }) => {
    const left = leftAt[repoId];
    if (!left) return ['앞 호출이 끝났을 때의 상태를 읽지 못함'];
    const head = await ctx.wt.headOf(worktree!);
    const { unfinished, mark } = await readFolder(ctx.wt, worktree!, head);
    return [
      ...(head === left.head ? [] : [`HEAD가 앞 호출이 끝났을 때의 ${short(left.head)}에서 ${short(head)}로 바뀜`]),
      ...(mark === left.mark ? [] : [`앞 호출이 끝난 뒤 작업 폴더가 바뀜(${unfinished ? unfinishedText(unfinished) : '커밋하지 않은 변경이 없어짐'})`]),
    ];
  });
  return changeLines(found);
}

/** What the calls of this pass have committed, in the repositories where all of it still stands */
async function madeByCalls(ctx: StepContext): Promise<Record<string, MadeWork>> {
  const { startHeads, leftAt = {} } = jobOf(ctx);
  const found = await inEveryRepo(runRepos(ctx.run()), async ({ repoId, worktree }) => {
    const head = leftAt[repoId]?.head;
    const start = startHeads[repoId];
    if (head === undefined || !(await ctx.wt.isAncestor(worktree!, start, head)) || !(await ctx.wt.isAncestor(worktree!, head, 'HEAD'))) return undefined;
    return { head, commits: (await ctx.wt.branchCommits(worktree!, start, head)).map(({ hash }) => hash) };
  });
  return Object.fromEntries(Object.entries(found).flatMap(([repoId, work]) => (work ? [[repoId, work]] : [])));
}

async function firstCall(ctx: StepContext): Promise<StepOutcome | null> {
  let sources: SourceStates;
  let sourceBranches: JobState['sourceBranches'];
  let found: Awaited<ReturnType<typeof headsAt>>;
  let startRemotes: JobState['startRemotes'];
  let changed: string[];
  try {
    // First, since it can take more than a minute: what the user does in the source folders meanwhile is not the call's doing.
    if (!isPush(ctx.node)) startRemotes = await readStartRemotes(ctx);
    sources = await readSources(ctx);
    sourceBranches = await readBranches(ctx);
    found = await headsAt(ctx, placeOf(ctx));
    if (!found.ok) return repoStop(`AI 작업을 시작할 수 없음: ${found.problems.join('\n')}`);
    changed = isPush(ctx.node) ? await sinceApproval(ctx, found.heads) : [];
  } catch (err) {
    return fail(`저장소 상태를 읽지 못함: ${messageOf(err)}`);
  }
  if (changed.length > 0) return lapsed(changed);
  const { heads } = found;
  const at = runRepos(ctx.run()).map((repo) => ({ repoId: repo.repoId, repo, head: heads[repo.repoId], remote: startRemotes?.[repo.repoId] }));
  return callJob(ctx, at, { begun: { ...sources, sourceBranches, startHeads: heads, startRemotes } });
}

async function checkSources(ctx: StepContext): Promise<StepOutcome | null> {
  let now: SourceStates;
  let branches: Record<string, string | null>;
  try {
    now = await readSources(ctx);
    branches = await readBranches(ctx);
  } catch (err) {
    return checkFailed(`원본 저장소 상태를 읽지 못함: ${messageOf(err)}`);
  }
  const { sourceAccepted, sourceBranches = {} } = jobOf(ctx);
  if (sourceAccepted) {
    // Taken as they are now, so that a later call which changes them is still told.
    return ctx.progress((s) => {
      Object.assign(s, now);
      s.job!.sourceBranches = branches;
      delete s.job!.sourceAccepted;
    }) ? null : STALE;
  }
  const moved = Object.entries(sourceBranches).flatMap(([repoId, from]) => (from === branches[repoId] ? [] : [{ repoId, from, to: branches[repoId] }]));
  const pause = sourceChange(ctx, ctx.run().steps[ctx.node.id], now, moved.map(({ repoId }) => repoId));
  return pause && { type: 'pause', pause: { ...pause, ...(moved.length > 0 && { branches: moved }) } };
}

/** The commits the run had made before this step. A merge made while the remote could not be read leaves those of others in runCommits. */
async function madeBefore(ctx: StepContext, repo: RunRepo, startHead: string): Promise<CommitLine[]> {
  const worktree = repo.worktree!;
  const commits = await ctx.remote.runCommits(worktree, repo, startHead);
  if (commits.length === 0) return [];
  const recorded = recordedCommits(ctx.run(), repo.repoId);
  const line = new Set((await ctx.wt.branchCommits(worktree, repo.baseCommit!, startHead)).map(({ hash }) => hash));
  return commits.filter(({ hash }) => recorded.has(hash) || line.has(hash));
}

/** The commits this step has put on the working branch, as far as they can be told from those of others. Merges only when asked for. */
async function madeSince(ctx: StepContext, repo: RunRepo, head: string, withMerges = false): Promise<CommitLine[]> {
  const worktree = repo.worktree!;
  const { startHeads: { [repo.repoId]: startHead }, startRemotes } = jobOf(ctx);
  const line = await ctx.wt.branchCommits(worktree, startHead, head);
  // What came in with a merge is on its second parent, so along the first one there is only what was committed here. After a
  // rebase the commits of others are on that line too, and only its end tells whether it was pushed.
  const since = await ctx.wt.isAncestor(worktree, startHead, head) ? line.filter(({ parents }) => withMerges || parents.length === 1) : line.slice(-1);
  const before = startRemotes?.[repo.repoId];
  if (since.length === 0 || before === undefined) return since;
  // A fast-forward puts commits of others on the line as well, but those that were on the remote before the call are known.
  const later = await beyond(ctx, worktree, head, [before]);
  return since.filter(({ hash }) => later.has(hash));
}

/** Where the remote was before a push: as the approval saw it, or else as the step that tested before it had read it last */
function remoteBefore(ctx: StepContext, repoId: string): string | undefined {
  const { node } = ctx;
  const run = ctx.run();
  const tested = testedIn(run, node);
  const { remotes, startRemotes }: Partial<JobState> = (tested !== null && run.steps[tested]?.job) || {};
  return seenAtApproval(run, node)?.[repoId]?.remote ?? remotes?.[repoId] ?? startRemotes?.[repoId];
}

/**
 * What the remote has, or has no more, beside what was approved, without what a person has gone on over. A fast-forward to commits that
 * others pushed during the call looks the same as a push of its own, and stopping is the safe side.
 */
async function remoteSince(ctx: StepContext, repo: RunRepo, head: string, read: RemoteRead): Promise<RemoteChanges> {
  const { repoId, pushed } = repo;
  const worktree = repo.worktree!;
  const { startHeads: { [repoId]: start }, startRemotes, earlyAccepted, remotes } = jobOf(ctx);
  const pushing = isPush(ctx.node);
  const before = pushing ? remoteBefore(ctx, repoId) : startRemotes?.[repoId];
  // Of a repository without work of the run the approval said that nothing goes up, whatever else the user has there.
  const approved = !pushing ? pushed : (await ctx.remote.runCommits(worktree, repo, start)).length > 0 ? start : undefined;
  return ctx.remote.remoteChanges(worktree, {
    start, head, before, approval: pushing,
    // Unread now, the remote had at least what was there before the step.
    now: read.ok ? read.commit : before,
    held: read.ok ? remotes?.[repoId] ?? before : undefined,
    approved: [approved, earlyAccepted?.[repoId]].filter((commit) => commit !== undefined),
    // What a step that pushes adds itself goes up with it, and is told as made by it.
    own: pushing ? [] : [...await madeBefore(ctx, repo, start), ...await madeSince(ctx, repo, head, true)],
  });
}

/**
 * The repository once a person has gone on from an early push that had left the remote at accepted: what is there counts as
 * approved. Where the run has made nothing, the commits are those of others.
 */
async function withEarlyPush(ctx: StepContext, repo: RunRepo, head: string, accepted: string): Promise<RunRepo> {
  const { repoId } = repo;
  const worktree = repo.worktree!;
  const { startHeads: { [repoId]: startHead }, startRemotes } = jobOf(ctx);
  const recorded = recordedCommits(ctx.run(), repoId);
  const hashes = (commits: CommitLine[]) => commits.map(({ hash }) => hash);
  const before = hashes(await madeBefore(ctx, repo, startHead));
  const since = hashes(await madeSince(ctx, repo, head));
  if (before.length === 0 && !since.some((hash) => recorded.has(hash))) {
    return { ...repo, mergedUpstream: await ctx.remote.nextUpstream(worktree, repo, head, accepted) };
  }
  const unsent = new Set([...await beyond(ctx, worktree, head, [accepted]), ...await beyond(ctx, worktree, startHead, [accepted])]);
  const own = [...before, ...since].filter((hash) => !unsent.has(hash)).at(-1);
  const upstream = await takenOver(ctx, { repoId, repo, head });
  // With own, no commit that holds work of the run is taken for the main that it merged.
  const mergedUpstream = upstream === undefined ? repo.mergedUpstream
    : await ctx.remote.nextUpstream(worktree, { ...repo, pushed: own ?? repo.pushed }, head, upstream);
  if (own === undefined) return { ...repo, mergedUpstream };
  const pushed = await ctx.wt.isAncestor(worktree, head, accepted) ? head : own;
  if (repo.pushed !== undefined && !(await ctx.wt.isAncestor(worktree, repo.pushed, pushed))) return { ...repo, mergedUpstream };
  const past = repo.mergedPastPush || await hasOthers(ctx, repo, head, { baseCommit: own, mergedUpstream }, startRemotes?.[repoId] === undefined);
  return { ...repo, mergedUpstream, pushed, mergedPastPush: past || undefined };
}

/** The newest commit of HEAD that is on the remote with an approval, or that was there on top of such a one before the call */
async function approvedIn(ctx: StepContext, repo: RunRepo, head: string, { status, remote }: RepoPush): Promise<string | undefined> {
  const worktree = repo.worktree!;
  const { pushed } = repo;
  if (isPush(ctx.node)) return status === 'pushed' && remote !== null && await ctx.wt.isAncestor(worktree, head, remote) ? head : pushed;
  // Never the remote as it is now: work that a call pushed below a commit of its own can be there without having been told yet.
  const before = jobOf(ctx).startRemotes?.[repo.repoId];
  if (pushed === undefined || before === undefined) return pushed;
  // Commits of others that a fast-forward has put on the working branch would look like an early push to a later pass.
  const shared = await ctx.remote.nextUpstream(worktree, { baseCommit: pushed }, head, before);
  return shared !== undefined && await ctx.wt.isAncestor(worktree, pushed, shared) ? shared : pushed;
}

/** The newest commit of the remote branch that HEAD has taken over. known: the remote, as far as it could be read. */
async function upstreamIn(ctx: StepContext, repo: RunRepo, head: string, known: string | undefined): Promise<string | undefined> {
  const worktree = repo.worktree!;
  if (!isPush(ctx.node)) return known === undefined ? repo.mergedUpstream : ctx.remote.nextUpstream(worktree, repo, head, known);
  // After the push the remote holds the work of the run itself, so only what was there at the approval counts.
  const seen = seenAtApproval(ctx.run(), ctx.node)?.[repo.repoId]?.remote;
  return seen && await ctx.wt.isAncestor(worktree, seen, head) ? ctx.remote.nextUpstream(worktree, repo, head, seen) : repo.mergedUpstream;
}

/**
 * Whether HEAD has commits beyond the known ones that the run has not made itself. forwarded: it can have been moved forward to
 * commits of others, which then stand where its own do, so only those recorded before are taken for its own.
 */
async function hasOthers(ctx: StepContext, repo: RunRepo, head: string, known: Pick<RunRepo, 'baseCommit' | 'mergedUpstream'>, forwarded: boolean): Promise<boolean> {
  const later = await ctx.remote.runCommits(repo.worktree!, known, head);
  if (later.length === 0) return false;
  const own = new Set([...recordedCommits(ctx.run(), repo.repoId), ...(forwarded ? [] : (await madeSince(ctx, repo, head)).map(({ hash }) => hash))]);
  return later.some(({ hash }) => !own.has(hash));
}

/** What keeps the commits of others in HEAD from being told apart. at: repo with mergedUpstream as HEAD is now. */
async function mixIn(ctx: StepContext, repo: RunRepo, at: RunRepo, head: string, isRead: boolean): Promise<Pick<RunRepo, 'mergedPastPush' | 'mergedUnread'>> {
  const { pushed, mergedUpstream } = repo;
  const noStart = jobOf(ctx).startRemotes?.[repo.repoId] === undefined;
  if (pushed !== undefined) {
    const past = repo.mergedPastPush || await hasOthers(ctx, repo, head, { baseCommit: pushed, mergedUpstream }, noStart);
    return { mergedPastPush: past || undefined, mergedUnread: repo.mergedUnread };
  }
  if (isRead && !isPush(ctx.node)) return { mergedUnread: undefined };
  // A step that pushes goes by the approval: what was merged before it was on the remote by then.
  const left = repo.mergedUnread && at.mergedUpstream === mergedUpstream;
  return { mergedUnread: left || await hasOthers(ctx, repo, head, at, noStart && !isPush(ctx.node)) || undefined };
}

async function checkRepo(ctx: StepContext, saved: RunRepo, branch: Ownership): Promise<RepoCheck> {
  const { repoId, target } = saved;
  const worktree = saved.worktree!;
  if (!target) throw new Error('반영 대상이 기록되어 있지 않음');
  const [head, remote] = await Promise.all([ctx.wt.headOf(worktree), ctx.remote.readRemote(worktree, target)]);
  const { startRemotes, earlyAccepted, unapproved: letBe } = jobOf(ctx);
  const accepted = earlyAccepted?.[repoId];
  // Of a step that pushes, only commits from before the run can be accepted so.
  const repo = accepted === undefined || isPush(ctx.node) ? saved : await withEarlyPush(ctx, saved, head, accepted);
  const known = remote.ok ? remote.commit : startRemotes?.[repoId];
  // Before anything is taken for a merged upstream or an approved push, which would count work pushed too early as such.
  const { unapproved: early, lost, made } = await remoteSince(ctx, repo, head, remote);
  const isEarly = !isPush(ctx.node) && known !== undefined && early.length > 0;
  const at = isEarly ? repo : { ...repo, mergedUpstream: await upstreamIn(ctx, repo, head, known) };
  const unapproved = [...(letBe?.[repoId] ?? []), ...early];
  const push = { ...await ctx.remote.pushOf(worktree, at, head, remote), ...(unapproved.length > 0 && { unapproved }) };
  const checked = isEarly ? repo : { ...at, pushed: await approvedIn(ctx, repo, head, push), ...await mixIn(ctx, repo, at, head, remote.ok) };
  const { mergedUpstream, mergedPastPush, mergedUnread } = isEarly ? await withEarlyPush(ctx, repo, head, known) : checked;
  const merged = { mergedUpstream, mergedPastPush, mergedUnread };
  return { repoId, repo: checked, head, ...(remote.ok && { remote: remote.commit }), made, branch, push, early, lost, merged };
}

const LOST: ReadonlySet<Ownership> = new Set<Ownership>(['other_folder', 'disconnected', 'other_repo']);

/** Reads every remote and records what is there. An unread one is no stop by itself. repos beside a stop: it is over what was read. */
async function checkPush(ctx: StepContext): Promise<{ repos: RepoCheck[] } | { stop: StepOutcome; repos?: RepoCheck[] }> {
  // What an earlier check has found must not read as the present state.
  const unread = (stop: StepOutcome) => ({ stop: ctx.progress((s) => { delete s.job!.push; }) ? stop : STALE });
  const run = ctx.run();
  const all = runRepos(run);
  let repos: RepoCheck[];
  try {
    const branches = await inEveryRepo(all, (repo) => branchState(ctx.wt, run, repo));
    // Git in such a folder would answer for another repository.
    const lost = all.flatMap(({ repoId, worktree }) => {
      const state = branches[repoId];
      return state !== 'ok' && LOST.has(state) ? [`${nameIn(run, repoId)}${OWNERSHIP_PROBLEM[state]}: ${worktree}`] : [];
    });
    if (lost.length > 0) return unread(repoStop(`AI 작업의 결과를 확인할 수 없음: ${lost.join('\n')}`));
    const found = await inEveryRepo(all, (repo) => checkRepo(ctx, repo, branches[repo.repoId]));
    repos = all.map(({ repoId }) => found[repoId]);
  } catch (err) {
    return unread(checkFailed(`푸시 상태를 확인하지 못함: ${messageOf(err)}`));
  }
  if (!ctx.progress((s, r) => {
    const { earlyAccepted } = s.job!;
    s.job!.push = repos.map(({ push }) => push);
    // Where commits are gone, the remote is measured by what it had until they are back or a person goes on.
    const held = repos.flatMap(({ repoId, remote, lost }) => (remote === undefined || lost.length > 0 ? [] : [[repoId, remote]]));
    if (held.length > 0) s.job!.remotes = { ...s.job!.remotes, ...Object.fromEntries(held) };
    s.job!.merged = Object.fromEntries(repos.map(({ repoId, merged }) => [repoId, merged]));
    for (const { repoId, head, repo: { pushed, mergedUpstream, mergedPastPush, mergedUnread } } of repos) {
      setRepoGit(r, repoId, {
        ...(pushed !== undefined && { pushed }), ...(mergedPastPush && { mergedPastPush }), ...(mergedUnread && { mergedUnread }),
        // Once this HEAD is known as pushed, what it had merged before cannot be found any more, and the step may stop here.
        ...((isPush(ctx.node) ? pushed === head : earlyAccepted?.[repoId] !== undefined) && { mergedUpstream, mergedUnread }),
      });
    }
  })) return { stop: STALE };
  const early = earlyIn(repos);
  const lost = lostIn(repos);
  // First, since those who miss the commits can best bring them back while they still have them.
  if (lost.length > 0) {
    const push = repos.filter((repo) => repo.lost.length > 0).map((repo) => repo.push);
    return { repos, stop: jobStop({ why: 'rewritten', reason: [lostText(run, lost), ...(early.length > 0 ? [earlyText(run, early)] : [])].join('\n'), push, lost }) };
  }
  return early.length > 0 ? { repos, stop: jobStop({ why: 'pushed_early', reason: earlyText(run, early), push: early }) } : { repos };
}

/** The pushes that have commits nobody has let go there, with only those */
const earlyIn = (repos: RepoCheck[]): RepoPush[] => repos.filter(({ early }) => early.length > 0).map(({ push, early }) => ({ ...push, unapproved: early }));
const lostIn = (repos: RepoCheck[]): LostCommits[] => repos.filter(({ lost }) => lost.length > 0)
  .map(({ repoId, lost }) => ({ repoId, commits: lost.slice(-COMMITS_LISTED), count: lost.length }));

const jobStop = (stop: Pick<Extract<Pause, { kind: 'job' }>, 'why' | 'reason' | 'push' | 'lost'>): StepOutcome => ({ type: 'pause', pause: { kind: 'job', ...stop } });

const isSourceChange = (stop: StepOutcome) => stop.type === 'pause' && stop.pause.kind === 'repo_changed';

/** Reads the remotes also when the step stops over its source folders: the run can end there, and nobody would hear of a push. */
async function tellPush(ctx: StepContext, stop: StepOutcome): Promise<StepOutcome> {
  if (stop.type !== 'pause' || stop.pause.kind !== 'repo_changed') return stop;
  const checked = await checkPush(ctx);
  if ('stop' in checked && checked.stop.type === 'stale') return STALE;
  const early = earlyIn(checked.repos ?? []);
  const lost = lostIn(checked.repos ?? []);
  // No push state is there after any other stop: nothing could be read.
  const unread = (jobOf(ctx).push ?? []).filter(({ repoId, status }) => status === 'unread' && !early.some((push) => push.repoId === repoId));
  return { type: 'pause', pause: { ...stop.pause, ...(early.length > 0 && { pushedEarly: early }), ...(lost.length > 0 && { lost }), ...(unread.length > 0 && { unread }) } };
}

// The two checks that come before everything else, also before a call is made again.
async function checkOutside(ctx: StepContext): ReturnType<typeof checkPush> {
  const stop = await checkSources(ctx);
  return stop ? { stop: await tellPush(ctx, stop) } : checkPush(ctx);
}

async function nextCall(ctx: StepContext): Promise<StepOutcome | null> {
  const checked = await checkOutside(ctx);
  if ('stop' in checked) return checked.stop;
  if (isPush(ctx.node)) {
    try {
      const changed = await sinceLastCall(ctx);
      if (changed.length > 0) return lapsed(changed, await madeByCalls(ctx));
    } catch (err) {
      return checkFailed(`작업 폴더를 확인하지 못함: ${messageOf(err)}`);
    }
  }
  return callJob(ctx, checked.repos, { push: checked.repos.map(({ push }) => push) });
}

async function leftIn(ctx: StepContext, { repoId, repo, head, branch }: RepoCheck): Promise<string[]> {
  const worktree = repo.worktree!;
  const start = jobOf(ctx).startHeads[repoId];
  const problems: string[] = [];
  const unfinished = await readUnfinished(ctx.wt, worktree, head);
  if (unfinished) problems.push(unfinishedText(unfinished));
  if (branch !== 'ok') problems.push(`실행 브랜치 ${repo.branch}가 아니라 ${OWNERSHIP_PROBLEM[branch]}`);
  if (!(await ctx.wt.isAncestor(worktree, start, head))) problems.push(`단계를 시작할 때의 커밋(${short(start)})이 지금 HEAD에 없음`);
  return problems;
}

async function checkFolders(ctx: StepContext, repos: RepoCheck[]): Promise<StepOutcome | null> {
  const run = ctx.run();
  let left: Record<string, string[]>;
  try {
    left = await inEveryRepo(repos, (repo) => leftIn(ctx, repo));
  } catch (err) {
    return checkFailed(`작업 폴더를 확인하지 못함: ${messageOf(err)}`);
  }
  const problems = repos.flatMap(({ repoId }) => left[repoId].map((problem) => nameIn(run, repoId) + problem));
  if (problems.length === 0) return null;
  const error = `AI 작업이 끝났다고 답했지만 작업 폴더가 끝난 상태가 아님\n${problems.join('\n')}`;
  // The next try has Claude finish it: reading the same answer again would only fail the same way.
  if (!ctx.progress((s) => { s.job!.resume = { reason: error }; })) return STALE;
  return failAttempt(ctx, jobOf(ctx).attemptId!, error);
}

// In one save: the commits, the tip they leave and the remote commit they are told apart from.
async function recordWork(ctx: StepContext, repos: RepoCheck[]): Promise<StepOutcome | null> {
  const { startHeads, attemptId } = jobOf(ctx);
  let made: Record<string, string[]>;
  try {
    made = await inEveryRepo(repos, async ({ repoId, repo, head }) =>
      (await ctx.wt.branchCommits(repo.worktree!, startHeads[repoId], head)).map(({ hash }) => hash));
  } catch (err) {
    return checkFailed(`AI 작업의 커밋을 읽지 못함: ${messageOf(err)}`);
  }
  return ctx.progress((s, r) => {
    delete s.job!.fixing;
    delete s.job!.merged;
    const attempt = s.attempts.find(({ id }) => id === attemptId)!;
    for (const { repoId, repo: { mergedUpstream, mergedUnread }, head } of repos) {
      setRepoGit(r, repoId, { mergedUpstream, mergedUnread });
      recordMade(r, attempt, repoId, { head, commits: made[repoId] });
    }
  }) ? null : STALE;
}

// null: a review has left findings to fix, which the next call gets.
async function checkWork(ctx: StepContext): Promise<StepOutcome | null> {
  const { node } = ctx;
  const checked = await checkOutside(ctx);
  if ('stop' in checked) return checked.stop;
  const { repos } = checked;
  const push = repos.map((repo) => repo.push);
  const answer = jobOf(ctx).answer!;
  if (answer.status === 'stopped') {
    return jobStop({ why: 'stopped', reason: stopReason(answer)!, push });
  }
  const stop = await checkFolders(ctx, repos) ?? await recordWork(ctx, repos) ?? await reviewMerges(ctx, repos);
  if (stop) return stop;
  if (jobOf(ctx).fix) return null;
  if (isPush(node) && push.some(({ status }) => status !== 'pushed' && status !== 'none')) return jobStop({ why: 'not_pushed', push });
  const { merges = [], review = NO_REVIEW } = jobOf(ctx);
  const lostHere = ctx.run().decisions.flatMap((decision) => (decision.active && decision.nodeId === node.id ? decision.lost ?? [] : []));
  const saved = save(ctx, null, { kind: 'doc', text: jobDocument(ctx.run(), node, await lostNow(ctx, lostHere)), job: { answer, push, merges, review } });
  if (saved) return saved;
  // Not before the document, which takes the place of everything the step has written.
  copyDocuments(ctx, answer);
  return DONE;
}

/**
 * Leaves the step out, unless a call of it has changed the source folders, or the remotes beside what was approved: nobody would look for
 * that any more. What cannot be read does not hold it back.
 */
async function leaveOut(ctx: StepContext, { visit, detail }: NonNullable<JobState['skip']>): Promise<StepOutcome> {
  const sources = await checkSources(ctx);
  if (sources && (sources.type === 'stale' || isSourceChange(sources))) return tellPush(ctx, sources);
  const reason = sources ? `${detail} · 원래 폴더를 확인하지 못함` : detail;
  const checked = await checkPush(ctx);
  if ('stop' in checked) {
    const { stop } = checked;
    if (stop.type === 'stale' || (stop.type === 'pause' && stop.pause.kind === 'job')) return stop;
    return { type: 'skip', visit, detail: `${reason} · ${UNCHECKED_PUSH}` };
  }
  // What a push has put on top of the approval is in the report also when the step itself is left out.
  if (isPush(ctx.node) && (await reviewMerges(ctx, checked.repos))?.type === 'stale') return STALE;
  return { type: 'skip', visit, detail: [skipNote(ctx.node, reason, jobOf(ctx)), ...await thrownAway(ctx)].join(' · ') };
}

/** Work of the run that a call has taken off the working branch: only its hash leads back to it then. */
async function thrownAway(ctx: StepContext): Promise<string[]> {
  const { startHeads } = jobOf(ctx);
  const repos = runRepos(ctx.run());
  try {
    const kept = await inEveryRepo(repos, ({ repoId, worktree }) => ctx.wt.isAncestor(worktree!, startHeads[repoId], 'HEAD'));
    const gone = repos.filter(({ repoId }) => !kept[repoId]).map(({ repoId }) => `${repoId}(${short(startHeads[repoId])})`);
    return gone.length > 0 ? [`단계를 시작할 때의 커밋이 지금 HEAD에 없음: ${gone.join(', ')}`] : [];
  } catch {
    return ['단계를 시작할 때의 커밋이 HEAD에 있는지 확인하지 못함'];
  }
}

/** onFail can skip the step over this failure, with nobody there to look at what the call has left. */
async function noteThrownAway(ctx: StepContext, ended: Extract<StepOutcome, { type: 'fail' }>): Promise<StepOutcome> {
  if (ctx.node.onFail?.mode !== 'skip' || !ctx.run().steps[ctx.node.id].job) return ended;
  const [note] = await thrownAway(ctx);
  return { ...ended, ...(note !== undefined && { note }) };
}

/** Claude does the work with Git, and the hub looks at the repositories and their remotes after every call. */
export async function jobStep(ctx: StepContext): Promise<StepOutcome> {
  const { job } = ctx.run().steps[ctx.node.id];
  if (job?.skip) return leaveOut(ctx, job.skip);
  let stop: StepOutcome | null = null;
  if (!job) stop = await firstCall(ctx);
  else if (!job.answer || job.fix || job.resume) stop = await nextCall(ctx);
  for (;;) {
    const ended = stop ?? await checkWork(ctx);
    if (ended) return ended.type === 'fail' ? noteThrownAway(ctx, ended) : ended;
    stop = await nextCall(ctx);
  }
}
