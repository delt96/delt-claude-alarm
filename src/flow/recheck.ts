import { mainPath, reviewTargetOf } from './definition.js';
import { findingLines, oneLine } from './guide.js';
import { nodesBefore, pushJobAfter } from './job-rules.js';
import { leftOf } from './kept.js';
import { isBlank } from './text.js';
import type { FindingWhy, FlowRun, PlanTask, ReviewFinding, RuledFinding, Ruling, StepNode } from './types.js';

export const LATE_REASON = '첫 검토 뒤에 찾은 것';
export const FINDING_WHYS: readonly FindingWhy[] = ['unfixed', 'caused', 'danger', 'ask', 'other'];

export const RECHECK_RULES = [
  '# 재검토에서 반려할 수 있는 것',
  '전체를 읽되, 지적마다 why를 적는다. 새로 찾은 문제라도 아래 넷에 들지 않으면 other다.',
  '- unfixed: 고치기로 한 지적이나 사람이 반려하며 고치라고 한 것이 고쳐지지 않았다',
  '- caused: 고치면서 바뀐 부분 때문에 생겼다',
  '- danger: 보안 문제, 데이터 손실, 승인하지 않은 일이 실행되는 문제다',
  '- ask: 작업 지시에서 요청한 것이 되지 않게 한다',
  '- other: 그 밖에 새로 찾은 것이다. 이것만 있으면 verdict는 pass다',
].join('\n');

/** Whether a review looks at work that was sent back to be fixed, and not at work made anew */
export function isRecheck(run: FlowRun, nodeId: string, taskId?: string): boolean {
  const step = run.steps[nodeId];
  if (taskId !== undefined) return (step?.taskRework[taskId]?.count ?? 0) > 0;
  const node = run.definition.nodes.find(({ id }) => id === nodeId);
  if (!node) return false;
  if (node.kind === 'job') return step?.ruled?.some(({ action }) => action === 'fix') === true;
  const order = mainPath(run.definition);
  const at = order.indexOf(nodeId);
  const last = run.decisions.filter((d) => d.reworkTo !== undefined && order.indexOf(d.reworkTo) < at && order.indexOf(d.nodeId) >= at).at(-1);
  if (!last) return false;
  if (reviewTargetOf(run.definition, node) === 'artifact') return last.nodeId === nodeId;
  const built = order.findIndex((id) => run.definition.nodes.find((n) => n.id === id)?.kind === 'implement');
  return order.indexOf(last.reworkTo!) >= built;
}

export const isLate = (finding: ReviewFinding): boolean => finding.why === 'other';

/** Whether a finding has a kind that may be sent back and the one let be before had none: only a person's word holds against that. */
export const overrules = (finding: ReviewFinding, kept: RuledFinding): boolean =>
  finding.why !== undefined && !isLate(finding) && isLate(kept.finding) && kept.by !== '사람';

type Verdict = { verdict: 'pass' | 'reject'; findings: ReviewFinding[] };

/** What a second review sends back: the kinds decide, and the reviewer's verdict only for a finding without one. */
export const sentBackAgain = ({ verdict, findings }: Verdict): ReviewFinding[] =>
  findings.filter((finding) => !isLate(finding) && (verdict === 'reject' || finding.why !== undefined));

export const verdictAgain = (found: Verdict): Verdict['verdict'] => (sentBackAgain(found).length > 0 ? 'reject' : 'pass');

/** For the question to the conductor, which alone can say that a late finding may be sent back after all */
export function lateSection(findings: ReviewFinding[]): string {
  const late = findings.filter(isLate);
  if (late.length === 0) return '';
  return [
    '# 첫 검토 뒤에 새로 찾은 지적',
    late.map(({ id }) => id).join(', '),
    '보안 문제, 데이터 손실, 승인하지 않은 일이 실행되는 문제면 why에 danger를, 작업 지시에서 요청한 것이 되지 않게 하는 문제면 ask를 적는다.',
    '둘 다 아니면 이번에는 고치지 않는다. keep으로 두고 why를 비운다.',
  ].join('\n');
}

/** The findings with the kinds the conductor gave them, and its rulings without a late one that is to be fixed or asked */
export function settleLate(findings: ReviewFinding[], rulings: Ruling[]): { findings: ReviewFinding[]; rulings: Ruling[] } {
  const byId = new Map(rulings.map((ruling) => [ruling.id, ruling]));
  const named = findings.map((finding): ReviewFinding => {
    const why = byId.get(finding.id!)?.why;
    return why ? { ...finding, why } : finding;
  });
  // Ruled on for its duplicates as well, a late one may be sent back when one of them may.
  const settled = named.map((finding): ReviewFinding => {
    const twin = isLate(finding) && named.find((other) => !isLate(other) && byId.get(other.id!)?.dupOf === finding.id);
    if (!twin) return finding;
    const { why: _why, ...rest } = finding;
    return { ...rest, ...(twin.why && { why: twin.why }) };
  });
  const late = new Set(settled.filter(isLate).map(({ id }) => id));
  return {
    findings: settled,
    rulings: rulings.map((ruling): Ruling => {
      if (!late.has(ruling.id) || ruling.action === 'keep') return ruling;
      // With changed, saving would replace who let the earlier one be and why.
      const { changed: _changed, ...rest } = ruling;
      return { ...rest, action: 'keep', reason: LATE_REASON };
    }),
  };
}

// Of a review that was skipped, or whose document was sent back since, what it found is not about what there is now.
const docReviews = (run: FlowRun, nodes: StepNode[]) => nodes.filter((node) => node.kind === 'review' && reviewTargetOf(run.definition, node) === 'artifact'
  && run.artifacts.some((a) => a.active && a.nodeId === node.id && a.review?.verdict !== 'skipped'));

/** What the reviews of the document at an approval left. flow-model.js has the same function. */
export function leftAtApproval(run: FlowRun, approvalId: string): RuledFinding[] {
  // What is left before a push is among what there is to decide there.
  if (pushJobAfter(run.definition, approvalId) !== null) return [];
  const before = nodesBefore(run.definition, approvalId);
  const isShown = ({ id, kind }: StepNode) => kind !== 'review' && kind !== 'job' && run.artifacts.some((a) => a.active && a.kind !== 'prior' && a.nodeId === id);
  return docReviews(run, before.slice(before.map(isShown).lastIndexOf(true) + 1)).flatMap(({ id }) => leftOf(run.steps[id]));
}

/** What the conductor itself said of a finding, such as a question to the person, or ''. flow-model.js has the same function. */
export const conductorWords = ({ by, reason = '' }: RuledFinding): string => (by === '지휘자' && reason !== LATE_REASON && !isBlank(reason) ? reason : '');

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const RANGE_GOES_ON = '\\s*(?:[-~∼〜～–—]|\\.\\.|부터|to\\b)\\s*[A-Za-z]*\\d';

/** The tasks of the plan a finding names. Empty where it names none, or a range, which can have tasks it does not name. */
function tasksNamed({ title, detail }: ReviewFinding, ids: string[]): string[] {
  const text = `${title}\n${detail}`;
  const has = (id: string, after: string) => new RegExp(`(?<![\\w-])${escaped(id)}${after}`).test(text);
  // "T1에서" also says where something happens, so only another number of the same kind makes it a range.
  const isRange = (id: string) => has(id, RANGE_GOES_ON) || has(id, `에서\\s*${escaped(id.replace(/\d+$/, ''))}\\d`);
  return ids.some(isRange) ? [] : ids.filter((id) => has(id, '(?![\\w-])'));
}

/** For the brief of an implementation: what the plan reviews left or found late. Without a task, all of it. */
export function planLeftSection(run: FlowRun, nodeId: string, task?: PlanTask): string {
  const before = nodesBefore(run.definition, nodeId);
  const ids = before.flatMap(({ id }) => run.artifacts.filter((a) => a.active && a.kind === 'plan' && a.nodeId === id)).at(-1)?.tasks?.map(({ id }) => id) ?? [];
  const entries = docReviews(run, before)
    .flatMap(({ id }) => (run.steps[id].ruled ?? []).filter(({ action, left, finding }) => action === 'keep' && (left || isLate(finding))))
    .filter(({ finding }) => {
      const named = task ? tasksNamed(finding, ids) : [];
      return named.length === 0 || named.includes(task!.id);
    });
  if (entries.length === 0) return '';
  return [
    '# 계획 검토에서 남은 것',
    '계획을 쓴 뒤 고치지 못한 지적이다. 이 작업에 해당하면 구현하면서 반영하고, 반영하지 않았으면 이유를 보고에 적는다.',
    ...entries.map((entry) => `${findingLines([entry.finding])}${conductorWords(entry) && ` / 지휘자의 판단: ${oneLine(conductorWords(entry))}`}`),
  ].join('\n');
}
