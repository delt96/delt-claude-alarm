import fs from 'node:fs';
import path from 'node:path';
import { hubText } from '../shared/hub-text.js';
import type { Language } from '../shared/language.js';
import { logger } from '../shared/logger.js';
import { mainPath } from './definition.js';
import { asksDecisions, isPush } from './job-rules.js';
import { findRepo, recordedCommits, runRepos } from './run-repos.js';
import { commitLines, join, messageOf, short, type StepContext } from './steps.js';
import type { ArtifactRecord, FlowRun, JobAnswer, JobDecision, JobRemaining, JobState, LostCommits, MergeReview, PushStatus, RepoMerge, RepoPush, RunRepo, StepNode } from './types.js';
import type { CommitLine } from './worktree.js';

export const PUSH_NAME: Record<PushStatus, string> = { none: '푸시 안 함', unread: '확인 못 함', pushed: '올라감', not_pushed: '올라가지 않음' };

/** The state of a push in words. That the run itself has nothing to push there must not hide what is there without an approval. */
export function pushState(status: PushStatus, unapproved: number): string {
  if (unapproved === 0) return PUSH_NAME[status];
  const there = `승인하지 않은 커밋 ${unapproved}개가 올라가 있음`;
  return status === 'none' ? there : `${PUSH_NAME[status]}, ${there}`;
}

/** How many commits are on the remote of a repository without an approval. What a person let be at a stop is in the push state after it again. */
export function unapprovedCount(run: FlowRun, repoId: string): number {
  const jobs = run.definition.nodes.flatMap(({ id }) => run.steps[id]?.job ?? []);
  const found = jobs.flatMap(({ unapproved, push = [] }) => [...(unapproved?.[repoId] ?? []), ...push.flatMap((one) => (one.repoId === repoId ? one.unapproved ?? [] : []))]);
  return new Set(found.map(({ hash }) => hash)).size;
}

export function pushLine({ repoId, status, head, remote, error, unapproved = [] }: RepoPush): string {
  const facts = [`HEAD ${short(head)}`, ...(remote === null ? [] : [`원격 ${short(remote)}`]), ...(error === undefined ? [] : [error])];
  return `- ${repoId}: ${pushState(status, unapproved.length)} (${facts.join(', ')})`;
}

export const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

const LABEL_MAX = 40;
const graphemes = new Intl.Segmenter();

export function clip(text: string): string {
  if (text.length <= LABEL_MAX) return text;
  let kept = '';
  for (const { segment } of graphemes.segment(text)) {
    if (kept.length + segment.length > LABEL_MAX - 1) break;
    kept += segment;
  }
  return `${kept}…`;
}

/** With the start of the detail as its name, where the AI gave none and the kind tells nothing */
export function named(todo: JobRemaining): JobRemaining {
  if (oneLine(todo.label)) return todo;
  const detail = oneLine(todo.detail);
  if (todo.kind !== 'other' || !detail) return { ...todo, label: '' };
  const label = clip(detail);
  return { ...todo, label, detail: label === detail ? '' : todo.detail };
}

export const nameOf = (language: Language, { kind, label }: Pick<JobRemaining, 'kind' | 'label'>) => oneLine(label) || hubText(language, `finish.${kind}`);

export const unreadLines = (push: RepoPush[]) => push.filter(({ status }) => status === 'unread')
  .map(({ repoId, error = '' }) => `- ${repoId}: ${oneLine(error)}`);
export const unreadNote = (node: StepNode) => (isPush(node)
  ? '원격을 읽지 못해, 커밋이 올라갔는지 확인하지 못했다.' : '원격을 읽지 못해, 승인 없이 올라간 커밋이 있는지 확인하지 못했다.');

const list = (title: string, lines: string[], note = '') => (lines.length === 0 ? '' : [`## ${title}`, ...(note ? [note] : []), ...lines].join('\n'));

function testLines({ tests }: JobAnswer, result: JobAnswer['tests'][number]['result']): string[] {
  return tests.filter((test) => test.result === result)
    .map(({ repoId, name, note }) => `- ${oneLine(repoId)}: ${oneLine(name)}${oneLine(note) ? ` (${oneLine(note)})` : ''}`);
}

function decisionLines({ repoId, title, impact, recommend, why, ruled }: JobDecision): string[] {
  return [
    `- ${repoId ? `${oneLine(repoId)}: ` : ''}${oneLine(title)}`,
    ...(oneLine(impact) ? [`  - 겪는 일: ${oneLine(impact)}`] : []),
    `  - 추천: ${recommend === 'fix' ? '고치기' : '그대로 두기'}${oneLine(why) ? ` (${oneLine(why)})` : ''}`,
    ...(ruled ? [`  - ${ruled.left ? '검토에서 고치지 못하고 남음' : `앞선 검토에서 두기로 함(${ruled.by})`}${ruled.reason ? `: ${oneLine(ruled.reason)}` : ''}`] : []),
  ];
}

export const COMMITS_LISTED = 20;

export const targetText = ({ target }: Pick<RunRepo, 'target'>) => (target ? `${target.remote} ${target.branch}` : '반영 대상');

/** The commits below a line that says how many there are of them all */
export function subLines(commits: Array<CommitLine & { unseen?: true; back?: true }>, count: number): string[] {
  const more = count - commits.length;
  return [
    ...commits.map(({ hash, subject, unseen, back }) => `  - ${short(hash)} ${subject}${unseen ? ' (승인할 때 보지 못한 커밋)' : ''}${back ? ' (다시 원격에 있음)' : ''}`),
    ...(more > 0 ? [`  - 외 ${more}개`] : []),
  ];
}

// gone: those the remote is still without, as it was last read. Absent where that is not known.
export type LostNow = LostCommits & { gone?: ReadonlySet<string> };

/** Where the last AI task that made a call has found the remote, or undefined when it could not be read then */
function lastRemote(run: FlowRun, repoId: string): string | undefined {
  const job = mainPath(run.definition).flatMap((id) => run.steps[id]?.job ?? []).at(-1);
  return job?.push?.find((push) => push.repoId === repoId)?.remote ?? undefined;
}

export function lostNow(ctx: StepContext, lost: LostCommits[]): Promise<LostNow[]> {
  const run = ctx.run();
  return Promise.all(lost.map(async (one) => {
    const now = lastRemote(run, one.repoId);
    if (now === undefined) return one;
    try {
      const gone = await ctx.remote.aheadOf(findRepo(run, one.repoId)!.worktree!, one.commits.at(-1)!.hash, [now]);
      return { ...one, gone: new Set(gone.map(({ hash }) => hash)) };
    } catch {
      return one;
    }
  }));
}

function lostLines({ repoId, commits, count, gone }: LostNow, target: string): string[] {
  const now = !gone ? '지금 원격에 있는지 확인하지 못함' : gone.size === 0 ? '모두 다시 원격에 있음' : gone.size < count ? '일부는 다시 원격에 있음' : '지금도 원격에 없음';
  const isPart = gone !== undefined && gone.size > 0 && gone.size < count;
  const rows = commits.map((commit) => (isPart && !gone.has(commit.hash) ? { ...commit, back: true as const } : commit));
  return [`- ${repoId}: ${target}에서 ${count}개, ${now}`, ...subLines(rows, count)];
}

type Told = { title: string; note: string; lines: string[] };

/** What happened in these steps beside what was approved: by the kind of it, those of all repositories */
function besideApproval(run: FlowRun, jobs: JobState[], lost: LostNow[], step: '이' | '푸시'): Told[] {
  const inOrder = <T extends { repoId: string }>(found: T[], lines: (one: T, target: string) => string[]) => runRepos(run)
    .flatMap((repo) => found.filter(({ repoId }) => repoId === repo.repoId).flatMap((one) => lines(one, targetText(repo))));
  const all: Told[] = [
    {
      title: '승인하지 않고 올라간 커밋', note: '누가 올렸는지는 알 수 없고, 사용자가 그대로 두고 진행했다.',
      lines: inOrder(jobs.flatMap(({ unapproved = {} }) => Object.entries(unapproved).map(([repoId, commits]) => ({ repoId, commits }))),
        ({ repoId, commits }, target) => [`- ${repoId}: ${target}에 ${commits.length}개`, ...subLines(commits.slice(0, COMMITS_LISTED), commits.length)]),
    },
    {
      title: '원격에서 사라진 커밋', note: '누가 지웠는지는 알 수 없고, 사용자가 그대로 두고 진행했다. 지금 있는지는 허브가 마지막으로 읽은 원격에서 확인했다.',
      lines: inOrder(lost, lostLines),
    },
    {
      title: `승인한 뒤 ${step} 단계에서 만들거나 고친 커밋`, note: '승인할 때 없던 변경이고, 검토하지 않았다.',
      lines: inOrder(jobs.flatMap(({ merges = [] }) => merges), ({ repoId, made }) => (made
        ? [`- ${repoId}: ${made.count}개${made.edited ? ', 병합하면서 충돌이 없던 파일도 고침' : ''}`, ...subLines(made.commits, made.count)] : [])),
    },
  ];
  return all.filter(({ lines }) => lines.length > 0);
}

function mergeLines(run: FlowRun, merges: RepoMerge[]): string[] {
  return runRepos(run).flatMap((repo) => {
    const { repoId } = repo;
    const merge = merges.find((entry) => entry.repoId === repoId);
    if (!merge?.merged) return [];
    const { conflicts, took } = merge;
    const solved = conflicts === 0 ? '충돌 없음' : `충돌한 파일 ${conflicts}개를 AI가 해결함`;
    return [
      `- ${repoId}: ${targetText(repo)}의 커밋${took ? ` ${took.count}개${took.unseen > 0 ? `(승인할 때 보지 못한 커밋 ${took.unseen}개)` : ''}를` : '을'} 합침, ${solved}`,
      ...(took ? subLines(took.commits, took.count) : []),
    ];
  });
}

function reviewText({ verdict, findings, noReviewer }: MergeReview): string {
  if (noReviewer) return '검토 안 함: 충돌을 푼 곳이나 새로 만든 커밋이 있지만, 이 단계 앞에 변경을 보는 검토 단계가 없다.';
  if (verdict === 'none') return '';
  return verdict === 'left' ? `지적 ${findings}건 남긴 채 진행` : `통과${findings > 0 ? ` (지적 ${findings}건)` : ''}`;
}

/** What an AI task came to: the answer of the AI beside what the hub has found by itself */
export function jobDocument(run: FlowRun, node: StepNode, lost: LostNow[]): string {
  const job = run.steps[node.id].job!;
  const { answer, push = [], merges = [], review, mcpProblems = [] } = job;
  const { summary, unchecked, documents, decisions = [], remaining = [] } = answer!;
  return join([
    `# AI 작업 결과: ${node.label}`,
    list('실패한 테스트', testLines(answer!, 'fail')),
    summary,
    list(asksDecisions(run.definition, node.id) ? '정할 것' : 'AI가 알린 문제', decisions.flatMap(decisionLines)),
    list('사람이 확인할 것', unchecked.map(({ repoId, item, how }) => `- ${oneLine(repoId)}: ${oneLine(item)}${oneLine(how) ? `\n  - 확인 방법: ${oneLine(how)}` : ''}`)),
    list('남은 일', remaining.map(named).map(({ repoId, kind, label, detail }) => `- ${oneLine(repoId)}: ${nameOf('ko', { kind, label })}${oneLine(detail) ? ` (${oneLine(detail)})` : ''}`)),
    list('실행하지 못한 테스트', testLines(answer!, 'not_run')),
    list('통과한 테스트', testLines(answer!, 'pass')),
    list('문서', documents.map(({ title, path: file }) => `- ${oneLine(title)}: ${file.replace(/[\r\n]+/g, ' ')}`)),
    isPush(node) ? list('허브가 확인한 푸시 상태', push.map(pushLine)) : '',
    ...besideApproval(run, [job], lost, '이').map(({ title, note, lines }) => list(title, lines, note)),
    list('합친 것', mergeLines(run, merges)),
    list('충돌 검토', [review ? reviewText(review) : ''].filter(Boolean)),
    list('확인하지 못한 원격', unreadLines(push), unreadNote(node)),
    list('읽지 못한 설정 파일', mcpProblems.map((file) => `- ${file}`), '이 파일에 있는 MCP 서버나 규칙은 쓰지 못했을 수 있다.'),
  ]);
}

const COPY_MAX_BYTES = 1024 * 1024;

// On Windows a drive letter is asked for: merely opening a path that names a server would send it the sign-in of the user.
const isLocal = (file: string) => (process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(file) : path.isAbsolute(file));

/**
 * The document at a path that an AI has given, or null when it is none that the step has written. Judged by where the path really
 * leads, so that a link named like a document does not show another file.
 */
function readDocument(file: string, since: number): { real: string; text: string } | null {
  if (!isLocal(file)) return null;
  try {
    const real = fs.realpathSync.native(file);
    if (!isLocal(real) || path.extname(real).toLowerCase() !== '.md') return null;
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > COPY_MAX_BYTES || stat.mtimeMs < since) return null;
    // Anything but UTF-8 throws: its copy would not read like the original.
    return { real, text: new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(real)) };
  } catch {
    return null;
  }
}

/** Copies the documents of the answer that may be shown beside the artifacts of the run. The others stay in its document as a path. */
export function copyDocuments(ctx: StepContext, { documents }: JobAnswer): ArtifactRecord[] {
  const since = ctx.run().steps[ctx.node.id].startedAt ?? Infinity;
  const seen = new Set<string>();
  const copies: ArtifactRecord[] = [];
  for (const { path: copyOf } of documents) {
    const found = readDocument(copyOf, since);
    if (!found || seen.has(found.real)) continue;
    seen.add(found.real);
    try {
      const copy = ctx.writeArtifact(null, { kind: 'doc', text: found.text, copyOf });
      if (!copy) break;
      copies.push(copy);
    } catch (err) {
      // The work is done and its result saved; the path is still in there.
      logger.warn(`flow could not copy the document ${copyOf}: ${messageOf(err)}`);
    }
  }
  return copies;
}

const MAY_BE_MIXED = '다른 사람의 커밋이 섞여 있을 수 있음';

/** What went where, for the report. sent: by repository, the commits beyond its base that are on the remote. Empty for a run that pushed nothing. */
export function pushReport(run: FlowRun, sent: Record<string, CommitLine[]>, lost: LostNow[]): string[] {
  const jobsOf = (nodes: StepNode[]) => nodes.flatMap(({ id }) => run.steps[id]?.job ?? []);
  const pushes = jobsOf(run.definition.nodes.filter(isPush));
  const all = jobsOf(run.definition.nodes);
  const checked = pushes.flatMap(({ push = [] }) => push);
  // A call went out that could have pushed, and what an earlier check had found says nothing of it.
  const isUnchecked = pushes.some(({ push }) => push === undefined);
  const repos = runRepos(run);
  const told = besideApproval(run, all, lost, '푸시').flatMap(({ title, note, lines }) => [`### ${title}`, '', note, '', ...lines, '']);
  if (pushes.length === 0 && repos.every(({ pushed }) => pushed === undefined)) return told.length > 0 ? ['## 푸시', '', ...told] : [];
  const own = new Map(repos.map(({ repoId, mergedPastPush, mergedUnread }) => {
    const all = sent[repoId] ?? [];
    const mixed = mergedPastPush === true || mergedUnread === true;
    const recorded = recordedCommits(run, repoId);
    const commits = mixed ? all.filter(({ hash }) => recorded.has(hash)) : all;
    return [repoId, { commits, mixed: mixed && all.length > 0, left: all.length - commits.length }];
  }));
  const rows = repos.map(({ repoId, target, pushed }) => {
    const { commits, mixed } = own.get(repoId)!;
    const found = checked.find((push) => push.repoId === repoId);
    const unapproved = unapprovedCount(run, repoId);
    const status = found ? pushState(found.status, unapproved) : isUnchecked || pushed === undefined ? '확인 안 함' : pushState('pushed', unapproved);
    // An approved commit can be behind HEAD, and it can be one of someone else that the run took over.
    const seen = pushed === undefined ? '-' : `${short(pushed)}${found && found.head !== pushed ? ` (확인할 때의 HEAD는 ${short(found.head)})` : ''}`;
    return [repoId, target ? `${target.remote} ${target.branch}` : '-', status, `${commits.length}개${mixed ? ` (${MAY_BE_MIXED})` : ''}`, seen];
  });
  const head = ['저장소', '반영 대상', '푸시 상태', '올라간 이 실행의 커밋', '원격에서 확인한 커밋'];
  return [
    '## 푸시', '',
    ...[head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`), '', ...told,
    ...repos.flatMap(({ repoId }) => {
      const { commits, mixed, left } = own.get(repoId)!;
      if (commits.length === 0 && left === 0) return [];
      return [
        `### ${repoId}에서 올라간 커밋`, '', ...(mixed ? [MAY_BE_MIXED, ''] : []), commitLines(commits), '',
        ...(left > 0 ? [`이 실행이 기록하지 않은 커밋 ${left}개는 뺐다. 합친 다른 사람의 커밋일 수 있다.`, ''] : []),
      ];
    }),
  ];
}
