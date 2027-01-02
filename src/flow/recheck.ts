import { mainPath, reviewTargetOf } from './definition.js';
import type { FindingWhy, FlowRun, ReviewFinding, Ruling } from './types.js';

export const LATE_REASON = '첫 검토 뒤에 찾은 것';
export const FINDING_WHYS: readonly FindingWhy[] = ['unfixed', 'caused', 'danger', 'ask', 'other'];

export const RECHECK_RULES = [
  '# 재검토에서 반려할 수 있는 것',
  '전체를 읽되, 지적마다 why를 적는다. 새로 찾은 문제라도 아래 넷에 들지 않으면 other다.',
  '- unfixed: 고치기로 한 지적이 고쳐지지 않았다',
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
