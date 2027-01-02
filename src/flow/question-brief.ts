import { mainPath } from './definition.js';
import { messageText } from './photos.js';
import { changeRange, remoteOps, type RemoteOps } from './remote.js';
import { roleLabel } from './roles.js';
import { findRepo, isStarted } from './run-repos.js';
import { BRIEF_HEAD, clipReport, implementationSummary, join, planTasksOf, shareLimit } from './steps.js';
import type { ArtifactRecord, FlowRun, QuestionRead, QuestionRepo, RunRepo, StepStatus } from './types.js';
import type { WorktreeOps } from './worktree.js';

export type RunChanges = { kind: 'none' } | { kind: 'lost' } | {
  // last: the end of the run branch, where it was read from the repository. notes: what the diff leaves out or may have too much.
  kind: 'found'; diff: string; stat: string; whole: boolean; last?: string; notes?: string[];
};

// One repository of a run over several. folder: where the AI reads its code. source: the repository itself, while it can be read.
export type RepoMaterial = { read: QuestionRepo; changes: RunChanges; folder?: string; source?: string };

const CHANGES_MAX = 2_000_000;
// A diff up to this length is in the brief as a whole.
export const BRIEF_DIFF_MAX = 20_000;
const STAT_MAX = 5_000;

// Commits of the run branch only: those of a task branch (lane) are not the end of the run.
function runBranchCommits(run: FlowRun): string[] {
  const commits = Object.values(run.steps).flatMap((step) => [
    // A pass that is started over drops its tasks and with them their merge commits; the events keep the short hashes.
    ...(step.taskEvents ?? []).filter(({ kind }) => kind === 'merged').map(({ detail }) => detail),
    ...Object.values(step.tasks ?? {}).flatMap(({ mergeCommit }) => mergeCommit ?? []),
    ...step.attempts.filter(({ lane }) => lane === undefined).flatMap(({ checkpoint }) => checkpoint.commits),
  ]);
  return [...new Set(commits)];
}

// The candidate every other one is an ancestor of. undefined: there is none.
async function tipOf(wt: WorktreeOps, repo: string, commits: string[]): Promise<string | undefined> {
  let tip = commits[0];
  const aside: string[] = [];
  for (const commit of commits.slice(1)) {
    if (await wt.isAncestor(repo, tip, commit)) tip = commit;
    else aside.push(commit);
  }
  for (const commit of aside) if (!(await wt.isAncestor(repo, commit, tip))) return undefined;
  return tip;
}

type RangeOps = Pick<RemoteOps, 'changeBase'>;

export async function readChanges(
  wt: WorktreeOps, run: FlowRun, at: { worktree?: string; repo?: string }, remote: RangeOps = remoteOps,
): Promise<RunChanges> {
  if (run.baseCommit === undefined) return { kind: 'none' };
  const own = findRepo(run, run.repoId)!;
  const folder = at.worktree ?? at.repo;
  if (folder === undefined) return { kind: 'lost' };
  try {
    let last: string | undefined;
    if (at.worktree === undefined) {
      const commits = run.lastCommit === undefined ? [...runBranchCommits(run), ...(own.pushed === undefined ? [] : [own.pushed])] : [run.lastCommit];
      if (commits.length === 0) return { kind: 'none' };
      last = await tipOf(wt, folder, commits);
      if (last === undefined) return { kind: 'lost' };
    }
    return await readDiff(wt, remote, folder, own, last);
  } catch {
    return { kind: 'lost' };
  }
}

// Without last, up to the files as they are in the folder.
async function readDiff(wt: WorktreeOps, remote: RangeOps, folder: string, repo: RunRepo, last?: string): Promise<RunChanges> {
  try {
    const { from, notes } = await changeRange(remote, folder, repo);
    const diff = last === undefined ? await wt.diffSince(folder, from, CHANGES_MAX) : await wt.diffRange(folder, from, last, CHANGES_MAX);
    if (diff === '') return { kind: 'none' };
    const { stat } = await wt.diffSummary(folder, from, last);
    return { kind: 'found', diff, stat, whole: diff.length < CHANGES_MAX, ...(last !== undefined && { last }), ...(notes.length > 0 && { notes }) };
  } catch {
    return { kind: 'lost' };
  }
}

/** readChanges for one repository of a run over several */
export async function readRepoChanges(
  wt: WorktreeOps, repo: RunRepo, at: { worktree?: string; repo?: string }, remote: RangeOps = remoteOps,
): Promise<RunChanges> {
  const { state, baseCommit: base, lastCommit, confirmedHead, pushed } = repo;
  if (base === undefined) return { kind: 'none' };
  if (at.worktree !== undefined) return readDiff(wt, remote, at.worktree, repo);
  const recorded = confirmedHead ?? base;
  // A push is recorded before the other commits of its call are.
  const newest = lastCommit === undefined && pushed !== undefined && at.repo !== undefined
    ? await tipOf(wt, at.repo, [recorded, pushed]).catch(() => undefined) : undefined;
  const last = lastCommit ?? newest ?? recorded;
  // Without lastCommit a worktree that stands may hold more than what was recorded, which only its repository can tell.
  if (last === base && (at.repo !== undefined || lastCommit !== undefined || state !== 'ready')) return { kind: 'none' };
  return at.repo === undefined ? { kind: 'lost' } : readDiff(wt, remote, at.repo, repo, last);
}

const notesOf = (changes: RunChanges) => (changes.kind === 'found' ? changes.notes ?? [] : []).map((note) => `- ${note}`).join('\n');
const diffsOf = (all: RunChanges[]) => all.map((changes) => (changes.kind === 'found' ? changes.diff : ''));

/** The changes of several repositories, cut so that together they are no longer than those of one may be */
export function shareChanges(all: RunChanges[]): RunChanges[] {
  const shares = shareLimit(diffsOf(all).map(({ length }) => length), CHANGES_MAX);
  return all.map((changes, i) => (changes.kind === 'found' && changes.diff.length > shares[i]
    ? { ...changes, diff: cut(changes.diff, shares[i]), whole: false } : changes));
}

/** For each repository, whether the brief at its usual size has its diff as a whole */
export function fitBrief(all: RunChanges[]): boolean[] {
  const lengths = diffsOf(all).map(({ length }) => length);
  return shareLimit(lengths, BRIEF_DIFF_MAX).map((share, i) => lengths[i] <= share);
}

function repoSection({ read, changes }: RepoMaterial, body: string): string {
  const none = read.changes === 'lost' ? `되살리지 못함: ${WHY[read.why ?? 'unread']}` : read.why === 'worktree' ? '기록한 커밋까지는 변경 없음' : '변경 없음';
  const notes = notesOf(changes);
  return `## 저장소: ${read.repoId}\n${notes && `${notes}\n\n`}${body || `(${none})`}`;
}

/** All repositories in one text, for the file with the changes */
export function joinChanges(repos: RepoMaterial[]): RunChanges {
  const all = repos.map(({ changes }) => changes);
  if (!all.some(({ kind }) => kind === 'found')) return { kind: all.some(({ kind }) => kind === 'lost') ? 'lost' : 'none' };
  const diffs = diffsOf(all);
  return {
    kind: 'found', stat: '', whole: all.every((changes) => changes.kind !== 'found' || changes.whole),
    diff: repos.map((repo, i) => repoSection(repo, diffs[i])).join('\n\n'),
  };
}

const CODE: Record<QuestionRead['code'], string> = {
  worktree: '지금 폴더는 이 실행의 작업 폴더다. 실행이 끝난 때의 코드가 있다.',
  repo: '지금 폴더는 저장소의 지금 코드다. 실행이 끝난 뒤에 바뀌었을 수 있다.',
  ai: '파일을 읽을 수 없다. 아래 기록만 보고 답한다.',
  gone: '저장소를 읽을 수 없다. 아래 기록만 보고 답한다.',
};

// Its photo folder is given to the call even where the repository is not.
const CODE_WITH_PHOTOS: Partial<typeof CODE> = {
  ai: '저장소는 읽을 수 없지만 붙인 사진은 열 수 있다. 사진 말고는 아래 기록만 보고 답한다.',
  gone: '저장소는 읽을 수 없지만 붙인 사진은 열 수 있다. 사진 말고는 아래 기록만 보고 답한다.',
};
const codeText = (code: QuestionRead['code'], hasPhotoFiles: boolean) => (hasPhotoFiles && CODE_WITH_PHOTOS[code]) || CODE[code];

const COULD_READ: Record<QuestionRead['code'], string> = {
  worktree: '이 실행의 작업 폴더(실행이 끝난 때의 코드)',
  repo: '저장소의 그때 코드(실행이 끝난 뒤에 바뀌었을 수 있음)',
  ai: '기록만(파일을 읽지 못하는 AI)',
  gone: '기록만(저장소를 읽을 수 없었음)',
};

const WHY: Record<NonNullable<QuestionRepo['why']>, string> = {
  off_list: '설정에서 제거됨', moved: '원본 경로가 바뀌었거나 없음', other_repo: '원본 경로에서 실행 때의 저장소를 확인하지 못함',
  worktree: '작업 폴더를 확인하지 못함', unread: 'git에서 변경을 읽지 못함',
};

const STATUS: Record<StepStatus, string> = {
  pending: '시작 안 함', running: '진행', awaiting: '답을 기다림', done: '완료', failed: '실패', skipped: '건너뜀', cancelled: '취소', aborted: '중단',
  limit_wait: '한도 대기',
};

const ACTION: Record<string, string> = {
  approve: '승인', reject: '반려', proceed: '남은 지적을 두고 진행', extra_rework: '한 번 더 고침', to_approval: '남은 지적을 승인 화면에 올리고 넘어감', continue: '계속', release: '해제', confirm: '대화 확정',
  abort: '중단', cancel: '취소', retry: '다시 시도', recheck: '다시 확인', skip: '건너뜀', rework_task: 'AI 재작업', rule_findings: '지적 판정',
  loop_more: '더 돌림', loop_next_model: '다음 모델로 더 돌림', use_model: '다른 모델로 진행', ignore_limit: '한도 무시하고 진행', ask: '사람에게 넘김',
  commit_changes: '커밋하고 계속',
  tell: '필요한 것을 알리고 이어서 진행',
  go_without: '필요한 것 없이 진행',
  job_answer: 'AI 작업의 물음에 답함', job_retest: '최신 main을 받아 다시 테스트', approval_lapsed: '승인한 뒤 저장소가 바뀌어 승인을 거둠',
};
const actionName = (action: string) => (Object.hasOwn(ACTION, action) ? ACTION[action] : action.replace(/^tier_up:/, '등급 올려 다시: '));

const section = (title: string, body: string) => (body === '' ? '' : `# ${title}\n${body}`);

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')}\n… (뒤 생략)`;
}

// The latest entries that fit, in their order.
function latest(entries: string[], max: number): string {
  let left = max - 30; // room for the line about the ones left out
  let from = entries.length;
  while (from > 0 && entries[from - 1].length + 2 <= left) left -= entries[--from].length + 2;
  return join([from > 0 ? `(앞의 ${from}개 생략)` : '', ...entries.slice(from)]);
}

function timeText(at: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const labelOf = (run: FlowRun, nodeId: string) => run.definition.nodes.find(({ id }) => id === nodeId)?.label ?? nodeId;

type ReadDoc = (record: ArtifactRecord) => string | null;

function branchGone(changes: RunChanges, recorded?: string): string {
  const last = changes.kind === 'lost' ? undefined : recorded ?? (changes.kind === 'found' ? changes.last : undefined);
  return `이 실행의 작업 폴더와 브랜치는 정리해서 없다. 기록에 나오는 브랜치 이름으로는 찾을 수 없${last === undefined ? '다' : `고 마지막 커밋 ${last}만 남아 있다`}.`;
}

function readable(run: FlowRun, read: QuestionRead, changes: RunChanges, hasPhotoFiles: boolean, changesFile?: string): string {
  return [
    codeText(read.code, hasPhotoFiles),
    ...(run.baseCommit !== undefined && run.branch === undefined ? [branchGone(changes, run.lastCommit)] : []),
    ...(changesFile === undefined ? [] : [`코드 변경 전체는 ${changesFile}에 있다. 크면 나눠 읽거나 검색한다.`]),
    ...(changesFile !== undefined && changes.kind === 'found' && !changes.whole
      ? [`변경이 너무 커서 이 파일에도 앞의 ${CHANGES_MAX.toLocaleString('en-US')}자까지만 있고 뒤는 생략했다.`] : []),
    ...(changes.kind === 'lost' ? ['이 실행의 코드 변경을 되살리지 못했다.'] : []),
    ...(changes.kind === 'none' ? ['이 실행에 저장된 코드 변경은 없다.'] : []),
    ...(read.docsMissing ? [`읽지 못한 문서: ${read.docsMissing}개`] : []),
  ].join('\n');
}

const SEEN: Record<'whole' | 'cut' | 'none', string> = {
  whole: '코드 변경은 전체가 있다.', cut: '코드 변경은 너무 커서 앞부분만 있고 뒤는 생략했다.', none: '저장된 코드 변경은 없다.',
};
// For a worktree that could not be confirmed.
const RECORDED = { ...SEEN, whole: '코드 변경은 허브가 마지막으로 기록한 커밋까지만 있다.', none: '허브가 마지막으로 기록한 커밋까지는 코드 변경이 없다.' };

function lastOf({ lastCommit, confirmedHead }: RunRepo, changes: RunChanges): string | undefined {
  return lastCommit ?? (changes.kind === 'found' ? changes.last : undefined) ?? confirmedHead;
}

function repoLines(run: FlowRun, { read, folder, changes }: RepoMaterial): string {
  const repo = findRepo(run, read.repoId)!;
  const { state, lastCommit } = repo;
  const why = read.why && WHY[read.why];
  return [
    `- ${read.repoId}`,
    ...(read.code === 'worktree' ? [`읽을 폴더: ${folder} (이 실행의 작업 폴더. 실행이 끝난 때의 코드가 있다)`] : []),
    ...(read.code === 'repo' ? [`읽을 폴더: ${folder} (원본 저장소의 지금 코드. 실행이 끝난 뒤에 바뀌었을 수 있다)`] : []),
    ...(read.code === 'gone' ? [`코드를 읽을 수 없다: ${why}`] : []),
    read.changes === 'lost' ? `코드 변경을 되살리지 못했다: ${why}` : (read.why === 'worktree' ? RECORDED : SEEN)[read.changes],
    ...(read.why === 'worktree' ? ['이 실행의 작업 폴더를 확인하지 못해, 그 커밋 뒤에 바뀐 것은 빠져 있을 수 있다.'] : []),
    ...(state === 'cleaned' ? [branchGone(changes, lastOf(repo, changes))] : []),
    ...(state !== 'cleaned' && lastCommit !== undefined ? ['정리하다 만 저장소라 이 실행의 작업 폴더는 읽지 않는다.'] : []),
    ...(state !== 'cleaned' && lastCommit === undefined && !isStarted(run) ? ['시작을 마치지 못한 실행이라 이 실행의 작업 폴더는 읽지 않는다.'] : []),
  ].join('\n  - ');
}

function readableRepos(run: FlowRun, read: QuestionRead, repos: RepoMaterial[], hasPhotoFiles: boolean, changesFile?: string): string {
  const any = repos.some(({ folder }) => folder !== undefined);
  return [
    any ? '지금 폴더는 질문용 폴더라 코드가 없다. 코드는 아래에 저장소마다 적은 폴더에서 절대 경로로 읽는다.' : codeText(read.code, hasPhotoFiles),
    ...(read.code === 'ai' ? [] : ['아래에 읽을 폴더로 적지 않은 저장소와 작업 폴더(worktree)는 기록에 경로가 나와도 읽지 않는다. 병렬 작업의 작업 폴더도 마찬가지다.']),
    ...repos.map((repo) => repoLines(run, repo)),
    ...(changesFile === undefined ? [] : [`코드 변경은 ${changesFile}에 저장소별로 나눠 두었다. 크면 나눠 읽거나 검색한다.`]),
    ...(read.docsMissing ? [`읽지 못한 문서: ${read.docsMissing}개`] : []),
  ].join('\n');
}

function repoFacts(run: FlowRun, repos: RepoMaterial[]): string[] {
  return [
    `저장소: ${repos.length}개${run.repoGroupName ? ` (${run.repoGroupName})` : ''}`,
    ...repos.map(({ read: { repoId }, source, changes }) => {
      const repo = findRepo(run, repoId)!;
      const last = lastOf(repo, changes);
      const facts = [source && `원본 ${source}`, repo.baseCommit && `기준 커밋 ${repo.baseCommit}`, last && `마지막 커밋 ${last}`];
      return `- ${repoId}: ${facts.filter(Boolean).join(' · ')}`;
    }),
  ];
}

function overview(run: FlowRun, repos?: RepoMaterial[]): string {
  const steps = mainPath(run.definition).flatMap((id) => {
    const step = run.steps[id];
    if (!step) return [];
    const models = new Set(step.attempts.flatMap(({ ai, model, effort, side }) => (ai && !side ? [roleLabel({ ai, model, effort })] : [])));
    return [`- ${labelOf(run, id)}: ${STATUS[step.status]}${models.size > 0 ? ` · ${[...models].join(', ')}` : ''}`];
  });
  return [
    `작업 루틴: ${run.defName}`,
    ...(repos ? repoFacts(run, repos) : [`저장소: ${run.repoId}${run.repoPath ? ` (${run.repoPath})` : ''}`]),
    `결과: ${STATUS[run.status]}`,
    `시작: ${timeText(run.createdAt)}`,
    ...(run.finishedAt === undefined ? [] : [`끝: ${timeText(run.finishedAt)}`]),
    ...(run.baseCommit === undefined ? [] : [`기준 커밋: ${run.baseCommit}`]),
    '단계:', ...steps,
  ].join('\n');
}

function documents(run: FlowRun, readDoc: ReadDoc, share: number): string {
  const order = mainPath(run.definition);
  const nameOf = (a: ArtifactRecord) => `${a.kind === 'prior' ? '이전 산출물' : labelOf(run, a.nodeId)} v${a.version}${a.copyOf === undefined ? '' : `, ${a.copyOf}의 사본`}`;
  const notes = new Map<ArtifactRecord, string>();
  const bodies: Array<{ place: number; head: string; text: string; record?: ArtifactRecord }> = [];
  for (const a of run.artifacts) {
    if (!a.active || a.kind === 'report') continue;
    const text = readDoc(a);
    if (text === null) notes.set(a, ' (읽지 못함)');
    // The copies get what room the documents of the run leave.
    else bodies.push({ place: a.copyOf !== undefined ? -2 : a.kind === 'prior' ? -1 : order.indexOf(a.nodeId), head: nameOf(a), text, record: a });
  }
  for (const node of run.definition.nodes) {
    if (node.kind !== 'implement' || !run.steps[node.id]?.attempts.length) continue;
    if (run.artifacts.some((a) => a.active && a.kind === 'doc' && a.nodeId === node.id)) continue;
    const text = implementationSummary(run, node, planTasksOf(run, node.id));
    bodies.push({ place: order.indexOf(node.id), head: `${node.label} (결과 문서 없이 끝나 기록으로 만듦)`, text });
  }
  bodies.sort((a, b) => b.place - a.place);

  const lineOf = (a: ArtifactRecord) => `- ${nameOf(a)} (${a.active ? '활성' : '비활성'}): ${a.file}`;
  let left = 40_000 * share - run.artifacts.reduce((sum, a) => sum + lineOf(a).length + 10, 0);
  const shown: string[] = [];
  const unlisted: string[] = [];
  for (const { head, text, record } of bodies) {
    const body = `## ${head}\n${clipReport(text, 12_000 * share)}`;
    if (body.length + 2 <= left) {
      left -= body.length + 2;
      shown.push(body);
    } else if (record) notes.set(record, ' (본문 생략)');
    else unlisted.push(`- ${head}: 본문 생략`);
  }
  return join([[...run.artifacts.map((a) => lineOf(a) + (notes.get(a) ?? '')), ...unlisted].join('\n'), ...shown]);
}

function talk(run: FlowRun, share: number): string {
  return latest(run.chat.map(({ nodeId, role, text, photos }) =>
    `## ${role === 'user' ? '사용자' : 'AI'} (${labelOf(run, nodeId)})\n${clipReport(photos ? messageText(text) : text, 4_000 * share)}`), 15_000 * share);
}

function decisions(run: FlowRun, share: number): string {
  const lines: Array<{ at: number; nodeId: string; taskId?: string; text: string }> = [];
  for (const d of run.decisions) {
    // The reviewer's rejection is in its document, and what the conductor decided is told below with its reason. An approval that the hub
    // took back is why the person was asked for another.
    const isLapsed = d.action === 'approval_lapsed';
    if ((d.by && !isLapsed) || d.action === 'review_reject') continue;
    const ruled = Object.values(d.rulings ?? {});
    const counts = ruled.length > 0 ? `고침 ${ruled.filter((r) => r === 'fix').length} · 둠 ${ruled.filter((r) => r === 'keep').length}` : '';
    const what = [actionName(d.action), d.reworkTo && `${labelOf(run, d.reworkTo)}(으)로 돌려보냄`, counts, d.detail, d.comment];
    lines.push({ ...d, text: `${isLapsed ? '허브' : '사람'}: ${what.filter(Boolean).join(' · ')}` });
  }
  for (const c of run.conductor?.log ?? []) {
    if (c.applied === 'person') continue;
    const how = c.applied === 'opinion' ? '(의견만)' : c.applied === 'failed' ? '(판단 실패)' : '';
    lines.push({ ...c, text: `지휘자${how}: ${[actionName(c.decision), c.reason].filter(Boolean).join(' · ')}` });
  }
  for (const { nodeId, attempts } of Object.values(run.steps)) {
    for (const a of attempts) {
      if (!a.error || a.outcome === 'completed') continue;
      const who = a.ai ? ` (${roleLabel({ ai: a.ai, model: a.model, effort: a.effort })})` : '';
      lines.push({ at: a.endedAt ?? a.startedAt, nodeId, taskId: a.taskId, text: `실패한 호출${who}: ${a.error}` });
    }
  }
  lines.sort((a, b) => a.at - b.at);
  return latest(lines.map(({ at, nodeId, taskId, text }) =>
    clipReport(`- ${timeText(at)} ${labelOf(run, nodeId)}${taskId === undefined ? '' : ` ${taskId}`} · ${text}`, 500)), 10_000 * share);
}

function lastReport(run: FlowRun, readDoc: ReadDoc, share: number): string {
  const report = run.artifacts.filter(({ kind }) => kind === 'report').at(-1);
  return clipReport((report && readDoc(report)) ?? '', 10_000 * share);
}

function codeChanges(changes: RunChanges, share: number): string {
  if (changes.kind !== 'found') return '';
  return join([notesOf(changes), cut(changes.stat.trimEnd(), STAT_MAX * share), cut(changes.diff, BRIEF_DIFF_MAX * share)]);
}

function repoChanges(repos: RepoMaterial[], share: number): string {
  const all = repos.map(({ changes }) => changes);
  if (!all.some(({ kind }) => kind === 'found')) return '';
  const stats = all.map((changes) => (changes.kind === 'found' ? changes.stat.trimEnd() : ''));
  const diffs = diffsOf(all);
  const statShares = shareLimit(stats.map(({ length }) => length), STAT_MAX * share);
  const diffShares = shareLimit(diffs.map(({ length }) => length), BRIEF_DIFF_MAX * share);
  return repos.map((repo, i) => repoSection(repo, join([cut(stats[i], statShares[i]), cut(diffs[i], diffShares[i])]))).join('\n\n');
}

function couldRead({ code, repos }: QuestionRead): string {
  if (!repos) return COULD_READ[code];
  const by = new Map<string, string[]>();
  for (const { repoId, code: had, changes } of repos) {
    const what = `${COULD_READ[had]}${changes === 'lost' ? ', 코드 변경은 되살리지 못함' : ''}`;
    by.set(what, [...(by.get(what) ?? []), repoId]);
  }
  return [...by].map(([what, ids]) => `${ids.join(', ')}: ${what}`).join(' / ');
}

function earlierQuestions(run: FlowRun, share: number): string {
  return latest((run.questions ?? []).filter(({ status }) => status === 'done').map(({ text, answer, read }) =>
    // Cut as well: a question longer than the section would keep its answer out of every later brief.
    `## 질문\n${clipReport(text, 8_000 * share)}\n\n## 답\n(이 답이 읽을 수 있던 것: ${couldRead(read)})\n${clipReport(answer ?? '', 8_000 * share)}`), 20_000 * share);
}

// How much of its usual size each part of the record gets, in the order in which they give way: the documents first, as
// their files can be read, then what was said, and the rest only where a long question leaves no other room.
function* shares(): Generator<{ docs: number; said: number; rest: number }> {
  for (let n = 10; n >= 0; n -= 1) yield { docs: n / 10, said: 1, rest: 1 };
  for (let n = 9; n >= 0; n -= 1) yield { docs: 0, said: n / 10, rest: 1 };
  for (let n = 9; n >= 1; n -= 1) yield { docs: 0, said: 0, rest: n / 10 };
}

// With maxBytes the record is shortened to fit. The question and the photos never are, so the brief can still be longer where they leave no room.
export function questionBrief(run: FlowRun, about: {
  // repos: runs over several repositories only, which are then told apart instead of by changes.
  // photos: the section of photosSection, '' without one.
  text: string; read: QuestionRead; changes: RunChanges; repos?: RepoMaterial[]; changesFile?: string; readDoc: ReadDoc; maxBytes?: number; photos?: string;
  hasPhotoFiles?: boolean;
}): string {
  const { text, read, changes, repos, changesFile, readDoc, maxBytes = Infinity, photos = '', hasPhotoFiles = false } = about;
  const build = ({ docs, said, rest }: { docs: number; said: number; rest: number }) => join([
    BRIEF_HEAD.question,
    section('읽을 수 있는 것', repos ? readableRepos(run, read, repos, hasPhotoFiles, changesFile) : readable(run, read, changes, hasPhotoFiles, changesFile)),
    section('실행', overview(run, repos)),
    section('요청', clipReport(run.instruction, 10_000 * rest)),
    photos,
    section('문서', documents(run, readDoc, docs)),
    section('대화', talk(run, said)),
    section('결정과 오류', decisions(run, rest)),
    section('보고', lastReport(run, readDoc, rest)),
    section('코드 변경', repos ? repoChanges(repos, rest) : codeChanges(changes, rest)),
    section('앞선 질문과 답', earlierQuestions(run, said)),
    section('질문', text),
  ]);
  let brief = '';
  for (const share of shares()) {
    brief = build(share);
    if (Buffer.byteLength(brief) <= maxBytes) break;
  }
  return brief;
}
