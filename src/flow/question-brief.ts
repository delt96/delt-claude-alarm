import { mainPath } from './definition.js';
import { roleLabel } from './roles.js';
import { BRIEF_HEAD, clipReport, implementationSummary, join, planTasksOf } from './steps.js';
import type { ArtifactRecord, FlowRun, QuestionRead, StepStatus } from './types.js';
import type { WorktreeOps } from './worktree.js';

export type RunChanges = { kind: 'none' } | { kind: 'lost' } | {
  // last: the end of the run branch, where it was read from the repository.
  kind: 'found'; diff: string; stat: string; whole: boolean; last?: string;
};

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

export async function readChanges(wt: WorktreeOps, run: FlowRun, at: { worktree?: string; repo?: string }): Promise<RunChanges> {
  const base = run.baseCommit;
  if (base === undefined) return { kind: 'none' };
  const folder = at.worktree ?? at.repo;
  if (folder === undefined) return { kind: 'lost' };
  try {
    let last: string | undefined;
    if (at.worktree === undefined) {
      const commits = run.lastCommit === undefined ? runBranchCommits(run) : [run.lastCommit];
      if (commits.length === 0) return { kind: 'none' };
      last = await tipOf(wt, folder, commits);
      if (last === undefined) return { kind: 'lost' };
    }
    const diff = last === undefined ? await wt.diffSince(folder, base, CHANGES_MAX) : await wt.diffRange(folder, base, last, CHANGES_MAX);
    if (diff === '') return { kind: 'none' };
    const { stat } = await wt.diffSummary(folder, base, last);
    return { kind: 'found', diff, stat, whole: diff.length < CHANGES_MAX, ...(last !== undefined && { last }) };
  } catch {
    return { kind: 'lost' };
  }
}

const CODE: Record<QuestionRead['code'], string> = {
  worktree: '지금 폴더는 이 실행의 작업 폴더다. 실행이 끝난 때의 코드가 있다.',
  repo: '지금 폴더는 저장소의 지금 코드다. 실행이 끝난 뒤에 바뀌었을 수 있다.',
  ai: '파일을 읽을 수 없다. 아래 기록만 보고 답한다.',
  gone: '저장소를 읽을 수 없다. 아래 기록만 보고 답한다.',
};

const COULD_READ: Record<QuestionRead['code'], string> = {
  worktree: '이 실행의 작업 폴더(실행이 끝난 때의 코드)',
  repo: '저장소의 그때 코드(실행이 끝난 뒤에 바뀌었을 수 있음)',
  ai: '기록만(파일을 읽지 못하는 AI)',
  gone: '기록만(저장소를 읽을 수 없었음)',
};

const STATUS: Record<StepStatus, string> = {
  pending: '시작 안 함', running: '진행', awaiting: '답을 기다림', done: '완료', failed: '실패', skipped: '건너뜀', cancelled: '취소', aborted: '중단',
  limit_wait: '한도 대기',
};

const ACTION: Record<string, string> = {
  approve: '승인', reject: '반려', proceed: '남은 지적을 두고 진행', extra_rework: '한 번 더 고침', continue: '계속', release: '해제', confirm: '대화 확정',
  abort: '중단', cancel: '취소', retry: '다시 시도', recheck: '다시 확인', skip: '건너뜀', rework_task: 'AI 재작업', rule_findings: '지적 판정',
  loop_more: '더 돌림', loop_next_model: '다음 모델로 더 돌림', use_model: '다른 모델로 진행', ignore_limit: '한도 무시하고 진행', ask: '사람에게 넘김',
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

function branchGone(run: FlowRun, changes: RunChanges): string {
  const last = changes.kind === 'lost' ? undefined : run.lastCommit ?? (changes.kind === 'found' ? changes.last : undefined);
  return `이 실행의 작업 폴더와 브랜치는 정리해서 없다. 기록에 나오는 브랜치 이름으로는 찾을 수 없${last === undefined ? '다' : `고 마지막 커밋 ${last}만 남아 있다`}.`;
}

function readable(run: FlowRun, read: QuestionRead, changes: RunChanges, changesFile?: string): string {
  return [
    CODE[read.code],
    ...(run.baseCommit !== undefined && run.branch === undefined ? [branchGone(run, changes)] : []),
    ...(changesFile === undefined ? [] : [`코드 변경 전체는 ${changesFile}에 있다. 크면 나눠 읽거나 검색한다.`]),
    ...(changesFile !== undefined && changes.kind === 'found' && !changes.whole
      ? [`변경이 너무 커서 이 파일에도 앞의 ${CHANGES_MAX.toLocaleString('en-US')}자까지만 있고 뒤는 생략했다.`] : []),
    ...(changes.kind === 'lost' ? ['이 실행의 코드 변경을 되살리지 못했다.'] : []),
    ...(changes.kind === 'none' ? ['이 실행에 저장된 코드 변경은 없다.'] : []),
    ...(read.docsMissing ? [`읽지 못한 문서: ${read.docsMissing}개`] : []),
  ].join('\n');
}

function overview(run: FlowRun): string {
  const steps = mainPath(run.definition).flatMap((id) => {
    const step = run.steps[id];
    if (!step) return [];
    const models = new Set(step.attempts.flatMap(({ ai, model, effort, side }) => (ai && !side ? [roleLabel({ ai, model, effort })] : [])));
    return [`- ${labelOf(run, id)}: ${STATUS[step.status]}${models.size > 0 ? ` · ${[...models].join(', ')}` : ''}`];
  });
  return [
    `작업 루틴: ${run.defName}`,
    `저장소: ${run.repoId}${run.repoPath ? ` (${run.repoPath})` : ''}`,
    `결과: ${STATUS[run.status]}`,
    `시작: ${timeText(run.createdAt)}`,
    ...(run.finishedAt === undefined ? [] : [`끝: ${timeText(run.finishedAt)}`]),
    ...(run.baseCommit === undefined ? [] : [`기준 커밋: ${run.baseCommit}`]),
    '단계:', ...steps,
  ].join('\n');
}

function documents(run: FlowRun, readDoc: ReadDoc, share: number): string {
  const order = mainPath(run.definition);
  const nameOf = (a: ArtifactRecord) => `${a.kind === 'prior' ? '이전 산출물' : labelOf(run, a.nodeId)} v${a.version}`;
  const notes = new Map<ArtifactRecord, string>();
  const bodies: Array<{ place: number; head: string; text: string; record?: ArtifactRecord }> = [];
  for (const a of run.artifacts) {
    if (!a.active || a.kind === 'report') continue;
    const text = readDoc(a);
    if (text === null) notes.set(a, ' (읽지 못함)');
    else bodies.push({ place: a.kind === 'prior' ? -1 : order.indexOf(a.nodeId), head: nameOf(a), text, record: a });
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
  return latest(run.chat.map(({ nodeId, role, text }) =>
    `## ${role === 'user' ? '사용자' : 'AI'} (${labelOf(run, nodeId)})\n${clipReport(text, 4_000 * share)}`), 15_000 * share);
}

function decisions(run: FlowRun, share: number): string {
  const lines: Array<{ at: number; nodeId: string; taskId?: string; text: string }> = [];
  for (const d of run.decisions) {
    // The reviewer's rejection is in its document, and what the conductor decided is told below with its reason.
    if (d.by || d.action === 'review_reject') continue;
    const ruled = Object.values(d.rulings ?? {});
    const counts = ruled.length > 0 ? `고침 ${ruled.filter((r) => r === 'fix').length} · 둠 ${ruled.filter((r) => r === 'keep').length}` : '';
    const what = [actionName(d.action), d.reworkTo && `${labelOf(run, d.reworkTo)}(으)로 돌려보냄`, counts, d.detail, d.comment];
    lines.push({ ...d, text: `사람: ${what.filter(Boolean).join(' · ')}` });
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
  return join([cut(changes.stat.trimEnd(), STAT_MAX * share), cut(changes.diff, BRIEF_DIFF_MAX * share)]);
}

function earlierQuestions(run: FlowRun, share: number): string {
  return latest((run.questions ?? []).filter(({ status }) => status === 'done').map(({ text, answer, read }) =>
    // Cut as well: a question longer than the section would keep its answer out of every later brief.
    `## 질문\n${clipReport(text, 8_000 * share)}\n\n## 답\n(이 답이 읽을 수 있던 것: ${COULD_READ[read.code]})\n${clipReport(answer ?? '', 8_000 * share)}`), 20_000 * share);
}

// How much of its usual size each part of the record gets, in the order in which they give way: the documents first, as
// their files can be read, then what was said, and the rest only where a long question leaves no other room.
function* shares(): Generator<{ docs: number; said: number; rest: number }> {
  for (let n = 10; n >= 0; n -= 1) yield { docs: n / 10, said: 1, rest: 1 };
  for (let n = 9; n >= 0; n -= 1) yield { docs: 0, said: n / 10, rest: 1 };
  for (let n = 9; n >= 1; n -= 1) yield { docs: 0, said: 0, rest: n / 10 };
}

// With maxBytes the record is shortened to fit. The question never is, so the brief can still be longer where it leaves no room.
export function questionBrief(run: FlowRun, about: {
  text: string; read: QuestionRead; changes: RunChanges; changesFile?: string; readDoc: ReadDoc; maxBytes?: number;
}): string {
  const { text, read, changes, changesFile, readDoc, maxBytes = Infinity } = about;
  const build = ({ docs, said, rest }: { docs: number; said: number; rest: number }) => join([
    BRIEF_HEAD.question,
    section('읽을 수 있는 것', readable(run, read, changes, changesFile)),
    section('실행', overview(run)),
    section('요청', clipReport(run.instruction, 10_000 * rest)),
    section('문서', documents(run, readDoc, docs)),
    section('대화', talk(run, said)),
    section('결정과 오류', decisions(run, rest)),
    section('보고', lastReport(run, readDoc, rest)),
    section('코드 변경', codeChanges(changes, rest)),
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
