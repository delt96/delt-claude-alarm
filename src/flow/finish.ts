import { hubText } from '../shared/hub-text.js';
import type { Language } from '../shared/language.js';
import { logger } from '../shared/logger.js';
import { oneLine, PUSH_NAME } from './job-result.js';
import { isPush, retestJobBefore } from './job-rules.js';
import { jobArtifact, settledChoices } from './push-decisions.js';
import { findRepo, runRepos } from './run-repos.js';
import { messageOf, short } from './steps.js';
import type { ArtifactRecord, FlowRun, JobAnswer, JobRemaining, PushStatus, RepoMerge, StepState } from './types.js';

// left: by its name, or by its kind where the AI gave it none, so that each language has its own word for it.
export type FinishTitle = { push: 'all' | 'some' | 'skipped' | 'unread' | 'nothing'; pushed: number; total: number; left: Array<string | { kind: 'deploy' | 'restart' }> };
type OpenTest = { repoId: string; name: string; result: 'fail' | 'not_run'; note: string };
// label: blank where the AI gave none, here and in what is left.
export type FinishStage =
  | { kind: 'merge'; state: 'done' | 'none' | 'skipped'; conflicts: number }
  | { kind: 'test'; state: 'done' | 'failed' | 'unknown' | 'skipped'; passed: number; failed: number; notRun: number; open: OpenTest[] }
  | { kind: 'push'; state: 'done' | 'failed' | 'unknown' | 'skipped' | 'none'; repos: Array<{ repoId: string; status: PushStatus; target?: string; commit?: string }> }
  | { kind: 'deploy' | 'restart'; state: 'todo'; label: string };
export type FinishLeft =
  | { kind: 'todo'; todo: JobRemaining['kind']; repoId: string; label: string; detail: string }
  | { kind: 'noticed' | 'kept'; repoId: string; title: string; impact: string }
  | { kind: 'check'; items: JobAnswer['unchecked'] };
export type FinishSummary = { title: FinishTitle; stages: FinishStage[]; left: FinishLeft[]; documents: Array<{ title: string; path: string; artifactId?: string }> };

type StageOf<K extends FinishStage['kind']> = Extract<FinishStage, { kind: K }>;

const answerOf = (run: FlowRun, nodeId: string | null) => (nodeId === null ? undefined : jobArtifact(run, nodeId)?.job?.answer);
/** What the hub has found merged. A step that was skipped has it in its state only. */
const mergesOf = (run: FlowRun, nodeId: string): RepoMerge[] | undefined => jobArtifact(run, nodeId)?.job?.merges ?? run.steps[nodeId]?.job?.merges;

function mergeStage(run: FlowRun, pushId: string, tested: string | null): StageOf<'merge'> {
  const merged = [tested, pushId].flatMap((id) => (id === null ? [] : mergesOf(run, id) ?? [])).filter((one) => one.merged);
  const state = merged.length > 0 ? 'done' : mergesOf(run, tested ?? pushId) ? 'none' : 'skipped';
  return { kind: 'merge', state, conflicts: merged.reduce((sum, { conflicts }) => sum + conflicts, 0) };
}

function testStage(run: FlowRun, pushId: string, tested: string | null): StageOf<'test'> {
  const mergedAgain = (mergesOf(run, pushId) ?? []).some(({ merged }) => merged);
  const source = mergedAgain || tested === null ? pushId : tested;
  const answer = answerOf(run, source);
  const own = answer?.tests ?? [];
  // What the push step could not pass itself speaks against the tests before it, also where it merged nothing.
  const isKnown = (test: JobAnswer['tests'][number]) => own.some(({ repoId, name, result }) => repoId === test.repoId && name === test.name && result === test.result);
  const tests = [...own, ...(source === pushId ? [] : (answerOf(run, pushId)?.tests ?? []).filter((test) => !isKnown(test)))];
  const openOf = (wanted: OpenTest['result']) => tests.flatMap(({ repoId, name, result, note }) => (result === wanted ? [{ repoId, name, result: wanted, note }] : []));
  const [failures, unrun] = [openOf('fail'), openOf('not_run')];
  const [passed, failed, notRun] = [own.filter(({ result }) => result === 'pass').length, failures.length, unrun.length];
  const state = failed > 0 ? 'failed' : notRun > 0 ? 'unknown'
    : !answer && !mergedAgain && run.steps[source]?.status === 'skipped' ? 'skipped' : passed === 0 ? 'unknown' : 'done';
  return { kind: 'test', state, passed, failed, notRun, open: [...failures, ...unrun] };
}

/** Empty for a step that was skipped before it could push anything */
function pushedRepos(run: FlowRun, { job, status }: StepState): StageOf<'push'>['repos'] {
  const repos = runRepos(run);
  // A pass before an approval was taken back can have pushed, and the state of the step tells nothing of it any more.
  if (status === 'skipped' && !job && repos.every(({ pushed }) => pushed === undefined)) return [];
  const checked = job?.push ?? repos.map(({ repoId }) => ({ repoId, status: 'unread' as const, head: undefined }));
  return checked.map(({ repoId, status: found, head }) => {
    const { target, pushed } = findRepo(run, repoId) ?? {};
    const commit = found === 'pushed' ? pushed ?? head : undefined;
    return { repoId, status: found, ...(target && { target: `${target.remote} ${target.branch}` }), ...(commit !== undefined && { commit }) };
  });
}

function pushOutcome(repos: StageOf<'push'>['repos']): Omit<FinishTitle, 'left'> {
  const changed = repos.filter(({ status }) => status !== 'none');
  const [pushed, total] = [changed.filter(({ status }) => status === 'pushed').length, changed.length];
  const push = repos.length === 0 ? 'skipped' : changed.some(({ status }) => status === 'unread') ? 'unread'
    : total === 0 ? 'nothing' : pushed === total ? 'all' : pushed === 0 ? 'skipped' : 'some';
  return { push, pushed, total };
}

const PUSH_STATE = { all: 'done', some: 'failed', skipped: 'skipped', unread: 'unknown', nothing: 'none' } as const satisfies Record<FinishTitle['push'], StageOf<'push'>['state']>;

/** The copy of a document that came with this result. It has the rules of copyOf in dashboard/js/flow-model.js. */
function copyOf(run: FlowRun, result: ArtifactRecord, file: string): ArtifactRecord | undefined {
  const ofStep = run.artifacts.filter(({ nodeId }) => nodeId === result.nodeId);
  const next = Math.min(...ofStep.filter(({ job, version }) => job && version > result.version).map(({ version }) => version));
  return ofStep.find((a) => a.copyOf === file && a.version > result.version && a.version <= next);
}

function documentsOf(run: FlowRun, nodeIds: Array<string | null>): FinishSummary['documents'] {
  const result = nodeIds.map((id) => (id === null ? undefined : jobArtifact(run, id))).find((found) => (found?.job?.answer.documents ?? []).length > 0);
  return (result?.job?.answer.documents ?? []).map(({ title, path }) => {
    const copy = copyOf(run, result!, path);
    return { title, path, ...(copy && { artifactId: copy.id }) };
  });
}

const LABEL_MAX = 40;
const graphemes = new Intl.Segmenter();

function clip(text: string): string {
  if (text.length <= LABEL_MAX) return text;
  let kept = '';
  for (const { segment } of graphemes.segment(text)) {
    if (kept.length + segment.length > LABEL_MAX - 1) break;
    kept += segment;
  }
  return `${kept}…`;
}

/** With the start of the detail as its name, where the AI gave none and the kind tells nothing */
function named(todo: JobRemaining): JobRemaining {
  if (oneLine(todo.label)) return todo;
  const detail = oneLine(todo.detail);
  if (todo.kind !== 'other' || !detail) return { ...todo, label: '' };
  const label = clip(detail);
  return { ...todo, label, detail: label === detail ? '' : todo.detail };
}

const nameOf = (language: Language, { kind, label }: Pick<JobRemaining, 'kind' | 'label'>) => oneLine(label) || hubText(language, `finish.${kind}`);

/** How far a run came, or null without a push step that has ended. It goes by the steps alone, since the report is written before the run has ended. */
export function finishSummary(run: FlowRun): FinishSummary | null {
  const { definition, steps } = run;
  const node = definition.nodes.find(isPush);
  const step = node && steps[node.id];
  if (!step || (step.status !== 'done' && step.status !== 'skipped')) return null;
  const tested = retestJobBefore(definition, node.id);
  const own = answerOf(run, node.id);
  const { remaining: reported = [], unchecked = [] } = own ?? answerOf(run, tested) ?? {};
  const remaining = reported.map(named);
  const repos = pushedRepos(run, step);
  const outcome = pushOutcome(repos);
  const todo = remaining.flatMap(({ kind, label }) => (kind === 'other' ? [] : [{ kind, state: 'todo' as const, label: oneLine(label) }]));
  return {
    title: { ...outcome, left: todo.map(({ kind, label }) => (label ? clip(label) : { kind })) },
    stages: [mergeStage(run, node.id, tested), testStage(run, node.id, tested), { kind: 'push', state: PUSH_STATE[outcome.push], repos }, ...todo],
    left: [
      ...remaining.map(({ repoId, kind, label, detail }) => ({ kind: 'todo' as const, todo: kind, repoId, label, detail })),
      ...(own?.decisions ?? []).map(({ repoId, title, impact }) => ({ kind: 'noticed' as const, repoId, title, impact })),
      ...(unchecked.length > 0 ? [{ kind: 'check' as const, items: unchecked }] : []),
      ...settledChoices(run).filter(({ choice }) => choice === 'keep').map(({ repoId, title, impact }) => ({ kind: 'kept' as const, repoId, title, impact })),
    ],
    documents: documentsOf(run, [node.id, tested]),
  };
}

/** The summary to send with a run: only of one that has finished, and none where a saved run is not as it should be. */
export function finishOf(run: FlowRun): FinishSummary | undefined {
  if (run.status !== 'done') return undefined;
  try {
    return finishSummary(run) ?? undefined;
  } catch (err) {
    logger.warn(`Could not sum up run ${run.id}: ${messageOf(err)}`);
    return undefined;
  }
}

export function finishTitleText(language: Language, { push, pushed, total, left }: FinishTitle): string {
  const said = hubText(language, `finish.${push}`, { pushed, total });
  const names = new Set(left.map((one) => (typeof one === 'string' ? one : hubText(language, `finish.${one.kind}`))));
  return names.size === 0 ? said : `${said} · ${hubText(language, 'finish.left', { what: [...names].join(', ') })}`;
}

const MERGE_NAME = { done: '완료', none: '합친 것 없음', skipped: '건너뜀' };
const TEST_NAME = { done: '통과', failed: '실패 있음', unknown: '확인 못 함', skipped: '건너뜀' };
const OPEN_NAME = { fail: '실패', not_run: '실행 못 함' };
const PUSH_STATE_NAME = { done: '완료', failed: '일부만 올라감', unknown: '확인 못 함', skipped: '건너뜀', none: '푸시할 변경 없음' };

function stageLines(stage: FinishStage): string[] {
  switch (stage.kind) {
    case 'merge': return [`- 합치기: ${MERGE_NAME[stage.state]}${stage.conflicts > 0 ? ` (충돌한 파일 ${stage.conflicts}개를 AI가 해결함)` : ''}`];
    case 'test': {
      const { state, passed, failed, notRun, open } = stage;
      return [`- 테스트(AI 보고): ${TEST_NAME[state]}${passed + failed + notRun > 0 ? ` (통과 ${passed}개, 실패 ${failed}개, 실행 못 함 ${notRun}개)` : ''}`,
        ...open.map(({ repoId, name, result, note }) => withMore(`  - ${OPEN_NAME[result]}: ${oneLine(repoId)}: ${oneLine(name)}`, note))];
    }
    case 'push': return [`- 원격 push: ${PUSH_STATE_NAME[stage.state]}`, ...stage.repos.map(({ repoId, status, target, commit }) => {
      const where = [target, commit && short(commit)].filter(Boolean).join(', ');
      return `  - ${repoId}: ${PUSH_NAME[status]}${where && ` (${where})`}`;
    })];
    default: return [`- 직접 하실 일: ${nameOf('ko', stage)}`];
  }
}

const withMore = (text: string, more: string) => (oneLine(more) ? `${text} (${oneLine(more)})` : text);

function leftLines(left: FinishLeft): string[] {
  switch (left.kind) {
    case 'todo': return [withMore(`- ${oneLine(left.repoId)}: ${nameOf('ko', { kind: left.todo, label: left.label })}`, left.detail)];
    case 'check': return [`- 확인할 것 ${left.items.length}가지`, ...left.items.map(({ repoId, item, how }) =>
      withMore(`  - ${oneLine(repoId)}: ${oneLine(item)}`, oneLine(how) && `확인 방법: ${how}`))];
    default: return [withMore(`- ${left.kind === 'kept' ? '그대로 두기로 한 문제' : 'AI가 알린 문제'}: ${oneLine(left.repoId)}: ${oneLine(left.title)}`, left.impact)];
  }
}

/** For the top of the report. Empty for a run without a push. */
export function finishReport(run: FlowRun): string[] {
  const summary = finishSummary(run);
  if (!summary) return [];
  const { title, stages, left } = summary;
  return [
    '## 어디까지 됐나', '', finishTitleText('ko', title), '', ...stages.flatMap(stageLines), '',
    '## 남은 일', '', ...(left.length > 0 ? left.flatMap(leftLines) : ['(AI가 알린 것 없음)']), '',
  ];
}
