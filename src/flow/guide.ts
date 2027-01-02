import { repeatCount, type RuledItem } from './kept.js';
import { trimBlank } from './text.js';
import type { ReviewFinding, Ruling } from './types.js';

export const GUIDE_MARK = ' / 고치는 방향(지휘자): ';
export const GUIDE_RULE = '고치는 방향이 적힌 지적은 그 방향대로 고친다. 그대로 할 수 없거나 방향이 틀렸다고 보면 다른 방법으로 바꾸지 말고 이유를 보고에 적는다.';

// One finding stays on one line: a loop takes each line of a rejection as one thing left.
export const oneLine = (text: string) => trimBlank(text.replace(/\s*[\r\n]+\s*/g, ' '));
const fileOf = ({ file }: ReviewFinding) => (file ? ` (${file})` : '');

function sameText(f: ReviewFinding): string {
  return oneLine(`${f.id ? `${f.id} ` : ''}[${f.severity}] ${f.title}${fileOf(f)}: ${f.detail}`);
}

export function findingsText(findings: ReviewFinding[]): string {
  if (findings.length === 0) return '(지적 목록 없음)';
  return findings.map((f) => {
    const head = f.id && f.by
      ? `- ${f.id} [${f.severity}] ${f.title}${fileOf(f)} — ${f.by}: ${f.detail}`
      : `- [${f.severity}] ${f.title}${fileOf(f)}: ${f.detail}`;
    const guide = f.guide ? `${GUIDE_MARK}${oneLine(f.guide)}` : '';
    const same = f.same?.length ? ` / 같은 문제를 적은 다른 지적: ${f.same.map(sameText).join('; ')}` : '';
    return `${head}${guide}${same}`;
  }).join('\n');
}

/** Without who found them, and each on a line of its own whatever is in it */
export const findingLines = (findings: ReviewFinding[]): string => findings.map((f) => `- ${sameText(f)}`).join('\n');

/** How many problems the items are about: a duplicate is none of its own, nor is another report of one let be before. */
export function countProblems(items: RuledItem[]): number {
  return new Set(items.flatMap(({ finding, dupOf, sameAs }) => (dupOf === undefined ? [sameAs ?? finding.id] : []))).size;
}

export type Picks = Record<string, 'fix' | 'keep'>;

export function settleRulings(findings: ReviewFinding[], rulings: Ruling[], picks?: Picks): { items: RuledItem[]; fix: ReviewFinding[]; repeats: number } {
  const byId = new Map(rulings.map((r) => [r.id, r]));
  const settled = findings.flatMap((finding) => {
    const ruling = byId.get(finding.id!);
    const action = picks?.[finding.id!] ?? ruling?.action;
    return action === 'fix' || action === 'keep' ? [{ finding, ruling, action }] : [];
  });
  const letBe = settled.filter((s) => s.action === 'keep' && s.ruling?.action === 'fix')
    .map(({ finding }) => `${finding.id}(${oneLine(finding.title)})`);
  const dropped = letBe.length > 0 ? ` 지휘자가 함께 고치라고 한 ${letBe.join(', ')}는 사용자가 두기로 했다.` : '';

  const items = settled.map(({ finding, ruling, action }): RuledItem => {
    const { dupOf, sameAs, changed } = ruling ?? {};
    // A reason given for another action, or a question, does not explain what was picked.
    const reason = ruling?.action === action ? trimBlank(ruling.reason) : '';
    const same = action === 'fix' ? settled.filter((s) => s.action === 'keep' && s.ruling?.dupOf === finding.id).map((s) => s.finding) : [];
    return {
      finding: action === 'keep' ? finding : {
        ...finding,
        ...(reason && { guide: `${oneLine(reason)}${dropped}` }),
        ...(same.length > 0 && { same }),
      },
      action,
      ...(reason && { reason: ruling!.reason }),
      ...(dupOf !== undefined && { dupOf }),
      ...(sameAs !== undefined && { sameAs }),
      ...(changed !== undefined && { changed }),
    };
  });
  return { items, fix: items.filter((i) => i.action === 'fix').map((i) => i.finding), repeats: repeatCount(rulings, picks) };
}
