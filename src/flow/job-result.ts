import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../shared/logger.js';
import { isPush } from './job-rules.js';
import { recordedCommits, runRepos } from './run-repos.js';
import { commitLines, join, messageOf, short, type StepContext } from './steps.js';
import type { ArtifactRecord, FlowRun, JobAnswer, MergeReview, PushStatus, RepoMerge, RepoPush, StepNode } from './types.js';
import type { CommitLine } from './worktree.js';

export const PUSH_NAME: Record<PushStatus, string> = { none: '푸시 안 함', unread: '확인 못 함', pushed: '올라감', not_pushed: '올라가지 않음' };

export function pushLine({ repoId, status, head, remote, error }: RepoPush): string {
  const facts = [`HEAD ${short(head)}`, ...(remote === null ? [] : [`원격 ${short(remote)}`]), ...(error === undefined ? [] : [error])];
  return `- ${repoId}: ${PUSH_NAME[status]} (${facts.join(', ')})`;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export const unreadLines = (push: RepoPush[]) => push.filter(({ status }) => status === 'unread')
  .map(({ repoId, error = '' }) => `- ${repoId}: ${oneLine(error)}`);
export const unreadNote = (node: StepNode) => (isPush(node)
  ? '원격을 읽지 못해, 커밋이 올라갔는지 확인하지 못했다.' : '원격을 읽지 못해, 승인 없이 올라간 커밋이 있는지 확인하지 못했다.');

const list = (title: string, lines: string[], note = '') => (lines.length === 0 ? '' : [`## ${title}`, ...(note ? [note] : []), ...lines].join('\n'));

function testLines({ tests }: JobAnswer, result: JobAnswer['tests'][number]['result']): string[] {
  return tests.filter((test) => test.result === result)
    .map(({ repoId, name, note }) => `- ${oneLine(repoId)}: ${oneLine(name)}${oneLine(note) ? ` (${oneLine(note)})` : ''}`);
}

function mergeLines(run: FlowRun, merges: RepoMerge[]): string[] {
  return runRepos(run).flatMap(({ repoId, target }) => {
    const merge = merges.find((entry) => entry.repoId === repoId);
    if (!merge?.merged) return [];
    const { conflicts, took } = merge;
    const solved = conflicts === 0 ? '충돌 없음' : `충돌한 파일 ${conflicts}개를 AI가 해결함`;
    const more = took ? took.count - took.commits.length : 0;
    return [
      `- ${repoId}: ${target ? `${target.remote} ${target.branch}` : '반영 대상'}의 커밋${took ? ` ${took.count}개${took.unseen > 0 ? `(승인할 때 보지 못한 커밋 ${took.unseen}개)` : ''}를` : '을'} 합침, ${solved}`,
      ...(took?.commits ?? []).map(({ hash, subject, unseen }) => `  - ${short(hash)} ${subject}${unseen ? ' (승인할 때 보지 못한 커밋)' : ''}`),
      ...(more > 0 ? [`  - 외 ${more}개`] : []),
    ];
  });
}

function reviewText({ verdict, findings, noReviewer }: MergeReview): string {
  if (noReviewer) return '검토 안 함: 충돌을 푼 곳이나 새로 만든 커밋이 있지만, 이 단계 앞에 변경을 보는 검토 단계가 없다.';
  if (verdict === 'none') return '';
  return verdict === 'left' ? `지적 ${findings}건 남긴 채 진행` : `통과${findings > 0 ? ` (지적 ${findings}건)` : ''}`;
}

/** What an AI task came to: the answer of the AI beside what the hub has found by itself */
export function jobDocument(run: FlowRun, node: StepNode): string {
  const { answer, push = [], merges = [], review, mcpProblems = [] } = run.steps[node.id].job!;
  const { summary, unchecked, documents } = answer!;
  return join([
    `# AI 작업 결과: ${node.label}`,
    list('실패한 테스트', testLines(answer!, 'fail')),
    summary,
    list('사람이 확인할 것', unchecked.map(({ repoId, item, how }) => `- ${oneLine(repoId)}: ${oneLine(item)}${oneLine(how) ? `\n  - 확인 방법: ${oneLine(how)}` : ''}`)),
    list('실행하지 못한 테스트', testLines(answer!, 'not_run')),
    list('통과한 테스트', testLines(answer!, 'pass')),
    list('문서', documents.map(({ title, path: file }) => `- ${oneLine(title)}: ${file.replace(/[\r\n]+/g, ' ')}`)),
    isPush(node) ? list('허브가 확인한 푸시 상태', push.map(pushLine)) : '',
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
export function pushReport(run: FlowRun, sent: Record<string, CommitLine[]>): string[] {
  const checked = run.definition.nodes.filter(isPush).flatMap(({ id }) => run.steps[id]?.job?.push ?? []);
  const repos = runRepos(run);
  if (checked.length === 0 && repos.every(({ pushed }) => pushed === undefined)) return [];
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
    const status = found ? PUSH_NAME[found.status] : pushed === undefined ? '확인 안 함' : PUSH_NAME.pushed;
    // An approved commit can be behind HEAD, and it can be one of someone else that the run took over.
    const seen = pushed === undefined ? '-' : `${short(pushed)}${found && found.head !== pushed ? ` (확인할 때의 HEAD는 ${short(found.head)})` : ''}`;
    return [repoId, target ? `${target.remote} ${target.branch}` : '-', status, `${commits.length}개${mixed ? ` (${MAY_BE_MIXED})` : ''}`, seen];
  });
  const head = ['저장소', '반영 대상', '푸시 상태', '올라간 이 실행의 커밋', '원격에서 확인한 커밋'];
  return [
    '## 푸시', '',
    ...[head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`), '',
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
