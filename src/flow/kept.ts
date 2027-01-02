import { mainPath } from './definition.js';
import { isBlank, trimBlank } from './text.js';
import type { FlowRun, ReviewFinding, RuledFinding, Ruling, StepState } from './types.js';

export type RuledItem = { finding: ReviewFinding; action: 'fix' | 'keep'; reason?: string; dupOf?: string; sameAs?: string; changed?: string; left?: true };
export type RulingRound = { items: RuledItem[]; by: RuledFinding['by']; round: number; taskId?: string };
export type KeptGroup = { nodeId: string; label: string; taskId?: string; items: RuledFinding[] };

const SECTION_LIMIT = 8000;
const DETAIL_CUT = 200;

export function markRepeats(rulings: Ruling[], known: ReadonlySet<string>): Ruling[] {
  const cleaned = rulings.map(({ sameAs, changed, ...ruling }): Ruling => {
    const same = trimBlank(sameAs ?? '').toUpperCase();
    const fact = trimBlank(changed ?? '');
    return { ...ruling, ...(known.has(same) && { sameAs: same }), ...(fact !== '' && { changed: fact }) };
  });
  const byId = new Map(cleaned.map((r) => [r.id, r]));
  return cleaned.map((ruling) => {
    const { dupOf, changed, ...rest } = ruling;
    const sameAs = rest.sameAs ?? (dupOf === undefined ? undefined : byId.get(dupOf)?.sameAs);
    // A new fact about a known finding takes a duplicate out of its group, to be ruled on by itself.
    if (changed !== undefined && sameAs !== undefined) return { ...rest, sameAs, changed };
    if (dupOf !== undefined) return { ...rest, dupOf };
    return rest.sameAs === undefined ? rest : { ...rest, action: 'keep' };
  });
}

export function isRepeat(rulings: Ruling[], id: string): boolean {
  const own = rulings.find((r) => r.id === id);
  const head = own?.dupOf === undefined ? own : rulings.find((r) => r.id === own.dupOf);
  return head?.sameAs !== undefined && head.changed === undefined;
}

export function repeatCount(rulings: Ruling[], picks?: Record<string, 'fix' | 'keep'>): number {
  return rulings.filter(({ id }) => picks?.[id] !== 'fix' && isRepeat(rulings, id)).length;
}

export function isUnjudged(rulings: Ruling[]): boolean {
  const asked = rulings.filter((r) => !r.unasked);
  return asked.length > 0 && asked.every((r) => r.action === 'ask' && isBlank(r.reason));
}

const listOf = (step: StepState, taskId?: string) => (taskId === undefined ? step.ruled : step.taskRuled?.[taskId]);
const nextNumber = (step: StepState) => `K${(step.keptSeq = (step.keptSeq ?? 0) + 1)}`;

export function numberRuled(step: StepState, taskId?: string): RuledFinding[] {
  const kept = (listOf(step, taskId) ?? []).filter((r) => r.action === 'keep');
  for (const entry of kept) entry.id ??= nextNumber(step);
  return kept;
}

/** What the review could not get fixed and nobody has decided on */
export const leftOf = (step: StepState | undefined): RuledFinding[] => (step?.ruled ?? []).filter((r) => r.action === 'keep' && r.left);

const textOf = ({ title, detail, file }: ReviewFinding) => JSON.stringify([title, detail, file ?? null]);

/** The K number of a finding let be before in the same words */
export function keptAs(step: StepState, finding: ReviewFinding, taskId?: string): string | undefined {
  return numberRuled(step, taskId).find((entry) => textOf(entry.finding) === textOf(finding))?.id;
}

// An F number counts within its own round only, and the next review is told what was found, not who found it.
function plain({ id: _id, by: _by, ...finding }: ReviewFinding): ReviewFinding {
  return { ...finding, ...(finding.same && { same: finding.same.map(plain) }) };
}

function bare(finding: ReviewFinding): ReviewFinding {
  const { guide: _guide, same: _same, ...rest } = plain(finding);
  return rest;
}

const reasonOf = (reason: string | undefined) => (reason === undefined || isBlank(reason) ? {} : { reason });

export function saveRulings(step: StepState, { items, by, round, taskId }: RulingRound): void {
  if (taskId === undefined) delete step.rejects;
  const before = listOf(step, taskId);
  let kept = numberRuled(step, taskId);

  const groups = new Map<unknown, RuledItem[]>();
  for (const item of items) {
    const key = item.dupOf ?? item.finding.id ?? item;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const fixing = [...groups.values()].filter((group) => group.some((i) => i.action === 'fix')).flat();
  const dropped = new Set(fixing.flatMap((i) => i.sameAs ?? []));
  // Exact text only keeps one finding from being stored twice; what is hidden is never decided by it.
  const fixedTexts = new Set(fixing.map((i) => textOf(i.finding)));
  for (const { id, finding } of kept) if (fixedTexts.has(textOf(finding))) dropped.add(id!);
  kept = kept.filter((entry) => !dropped.has(entry.id!));

  const keeping = [...groups].filter(([, group]) => !group.some((i) => i.action === 'fix')).map(([key, group]) => ({
    ...(group.find((i) => i.finding.id === key) ?? group[0]), left: group.some((i) => i.left) && { left: true as const },
  }));
  const leftTexts = new Set(keeping.filter(({ left }) => left).map(({ finding }) => textOf(finding)));
  for (const { finding, reason, sameAs, changed, left } of keeping) {
    // A let-be twin of the same round decides nothing about one that is left.
    if (!left && leftTexts.has(textOf(finding))) continue;
    // Dropping wins over adding: whatever is to be fixed must not be hidden by a kept twin.
    if ((sameAs !== undefined && dropped.has(sameAs)) || fixedTexts.has(textOf(finding))) continue;
    const named = kept.find((e) => e.id === sameAs);
    const entry = named ?? kept.find((e) => textOf(e.finding) === textOf(finding));
    if (!entry) {
      kept.push({ id: nextNumber(step), finding: bare(finding), action: 'keep', ...reasonOf(reason), by, rounds: [round], ...left });
      continue;
    }
    // Entries from before rounds were recorded get none: this round would read as the first.
    if (entry.rounds && !entry.rounds.includes(round)) entry.rounds = [...entry.rounds, round].sort((a, b) => a - b);
    if (named && isBlank(changed ?? '')) continue;
    delete entry.reason;
    delete entry.at;
    delete entry.left;
    Object.assign(entry, { finding: bare(finding), ...reasonOf(reason), by, ...(entry.rounds?.[0] !== round && { at: round }), ...left });
  }

  const fixes = fixing.filter((i) => i.action === 'fix').map(({ finding }): RuledFinding => ({ finding: plain(finding), action: 'fix', by }));
  const next = [...kept, ...fixes];
  if (next.length === 0 && before === undefined) return;
  if (taskId === undefined) step.ruled = next;
  else (step.taskRuled ??= {})[taskId] = next;
}

export function roundOf(run: FlowRun, nodeId: string, taskId?: string): number {
  if (taskId !== undefined) return (run.steps[nodeId]?.taskRework[taskId]?.count ?? 0) + 1;
  const step = run.steps[nodeId];
  // An AI task is reviewed before its document is written, so the rounds go on from those of its earlier passes. One that was
  // skipped after a review has left the answers of the reviewers as its document.
  if (step?.job) return step.reworkCount + run.artifacts.filter((a) => a.nodeId === nodeId && (a.job ?? a.review) !== undefined).length + 1;
  return run.artifacts.filter((a) => a.active && a.kind !== 'prior' && a.nodeId === nodeId).at(-1)?.version ?? 1;
}

export function formatRounds(rounds: number[]): string {
  const spans: Array<[number, number]> = [];
  for (const round of [...new Set(rounds)].sort((a, b) => a - b)) {
    const last = spans.at(-1);
    if (last && round === last[1] + 1) last[1] = round;
    else spans.push([round, round]);
  }
  return spans.map(([from, to]) => (from === to ? `${from}` : `${from}~${to}`)).join(', ');
}

const oneLine = (text: string) => text.replace(/\s*[\r\n]+\s*/g, ' ');
const titleOf = (f: ReviewFinding) => `${oneLine(f.title)}${f.file ? ` (${f.file})` : ''}`;
const lineOf = (f: ReviewFinding, detail = f.detail) => `[${f.severity}] ${titleOf(f)}: ${detail}`;
const listBlock = (head: string, lines: string[]) => (lines.length === 0 ? '' : `${head}\n${lines.join('\n')}`);
const blocks = (...parts: string[]) => parts.filter(Boolean).join('\n\n');

function clip(detail: string): string {
  if (detail.length <= DETAIL_CUT) return detail;
  // Not between the two halves of a surrogate pair.
  const end = (detail.codePointAt(DETAIL_CUT - 1) ?? 0) > 0xffff ? DETAIL_CUT - 1 : DETAIL_CUT;
  return `${detail.slice(0, end)}…`;
}

const FIRST_LINE = {
  document: '이 문서는 아래 지적을 받고 고친 것이다. 문서 전체를 다시 검토한다.',
  changes: '이 변경은 아래 지적을 받고 고친 것이다. 전체 변경을 다시 검토한다.',
  task: '이 작업은 아래 지적을 받고 고친 것이다. 작업의 변경 전체를 다시 검토한다.',
};

export function earlierSection(step: StepState, kind: keyof typeof FIRST_LINE, taskId?: string): string {
  const list = listOf(step, taskId) ?? [];
  const rejects = taskId === undefined ? step.rejects ?? [] : [];
  const section = (cut: boolean) => {
    const fixed = list.filter((r) => r.action === 'fix').map(({ finding }) => {
      const guide = finding.guide ? ` (고치는 방향: ${oneLine(finding.guide)})` : '';
      const same = finding.same?.length ? ` (같은 문제를 적은 다른 지적: ${finding.same.map((f) => oneLine(lineOf(f))).join('; ')})` : '';
      return `- ${lineOf(finding)}${guide}${same}`;
    });
    const unfixed = list.filter((r) => r.action === 'keep').map(({ finding, reason, left }) => ({
      left, line: `- ${lineOf(finding, cut ? clip(finding.detail) : finding.detail)}${reason ? ` (이유: ${oneLine(reason)})` : ''}`,
    }));
    const kept = unfixed.filter(({ left }) => !left).map(({ line }) => line);
    const left = unfixed.filter((r) => r.left).map(({ line }) => line);
    return blocks(
      fixed.length + unfixed.length > 0 ? `# 앞선 검토\n${FIRST_LINE[kind]}` : '',
      listBlock('## 고치기로 한 지적\n고쳐졌는지, 고치는 방향이 적혀 있으면 그대로 했는지 먼저 확인한다. 방향이 잘못됐다고 보면 이유를 적는다.', fixed),
      listBlock('## 그대로 두기로 한 지적\n새로 확인한 사실이 없으면 다시 적지 않는다. 실행하거나 확인하지 못했다는 지적도 마찬가지다.', kept),
      listBlock('## 고치지 못하고 남은 지적\n승인 화면에서 사용자가 정한다. 새로 확인한 사실이 없으면 다시 적지 않는다.', left),
      listBlock('# 사람이 반려하며 쓴 의견\n이 의견이 고치라고 한 문제가 고쳐졌는지 확인한다.', rejects),
    );
  };
  const whole = section(false);
  return whole.length > SECTION_LIMIT ? section(true) : whole;
}

const RULED_BY = { 지휘자: '지휘자가', 사람: '사람이', 검토자: '검토자가' };

function ruledAt({ by, at, rounds, left }: RuledFinding): string {
  if (left) return '고치지 못하고 남음';
  const round = at ?? rounds?.[0];
  return `${round === undefined ? '' : `${round}회차에 `}${RULED_BY[by]} 둠`;
}

const SAME_RULES = [
  '# 이미 둔 지적과 같은 문제인지 가리는 기준',
  '- 고칠 곳과 까닭이 같으면 제목이나 심각도가 달라도 같은 문제다. sameAs에 그 K 번호를 적는다.',
  '- 실행하거나 확인하지 못했다는 지적은 확인하지 못한 대상이 같으면 같은 문제다.',
  '- 지난번에 고치기로 한 지적이 다시 나왔으면 sameAs를 비우고 새로 판정한다. 두 목록에 모두 맞는 문제도 그렇게 한다.',
  '- 같은 문제라도 그때의 판단을 바꿀 만한 사실이 새로 나왔으면 changed에 적는다.',
  '- 확실하지 않으면 sameAs를 비운다.',
  '- 이유에 나오는 F 번호는 그 회차의 번호다.',
].join('\n');

export function judgeSection(step: StepState, taskId?: string): string {
  // Numbered on a copy: saveRulings numbers the step itself in the same order, so the answer's K numbers still match.
  const copy = structuredClone(step);
  const kept = numberRuled(copy, taskId).filter((e) => !e.left);
  const fixed = (listOf(copy, taskId) ?? []).filter((r) => r.action === 'fix');
  const rejects = taskId === undefined ? step.rejects ?? [] : [];
  return blocks(
    listBlock('# 이미 두기로 한 지적', kept.map((e) =>
      `- ${e.id} ${lineOf(e.finding)}${e.reason ? ` / 이유: ${oneLine(e.reason)}` : ''} / ${ruledAt(e)}`)),
    listBlock('# 지난번에 고치기로 한 지적', fixed.map(({ finding }) => `- ${lineOf(finding)}`)),
    kept.length > 0 ? SAME_RULES : '',
    rejects.length === 0 ? '' : ['# 사람이 반려하며 쓴 의견', ...rejects, '이 의견이 고치라고 한 문제는 sameAs를 비운다.'].join('\n'),
  );
}

export function keptGroups(run: FlowRun): KeptGroup[] {
  const path = mainPath(run.definition);
  const nodes = run.definition.nodes;
  return (path.length > 0 ? path : nodes.map((n) => n.id)).flatMap((nodeId) => {
    const step = run.steps[nodeId];
    if (!step) return [];
    const label = nodes.find((n) => n.id === nodeId)?.label ?? nodeId;
    const tasks = Object.keys(step.taskRuled ?? {}).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return [undefined, ...tasks].flatMap((taskId): KeptGroup[] => {
      const items = (listOf(step, taskId) ?? []).filter((r) => r.action === 'keep');
      return items.length === 0 ? [] : [{ nodeId, label, ...(taskId !== undefined && { taskId }), items }];
    });
  });
}

const SEVERITY = { critical: '심각', important: '중요', minor: '사소' };

export function keptLines(run: FlowRun): string[] {
  const groups = keptGroups(run);
  if (groups.length === 0) return [];
  return ['## 남겨 둔 지적', '', ...groups.flatMap(({ label, taskId, items }) => [
    `### ${label}${taskId === undefined ? '' : ` · 작업 ${taskId}`}`, '',
    ...items.flatMap((entry) => [
      `- [${SEVERITY[entry.finding.severity]}] ${titleOf(entry.finding)}`,
      `  ${[
        ruledAt(entry),
        entry.rounds?.length ? `${formatRounds(entry.rounds)}회차에 나옴` : '',
        entry.reason ? `이유: ${oneLine(entry.reason)}` : '',
      ].filter(Boolean).join(' · ')}`,
    ]),
    '',
  ])];
}
