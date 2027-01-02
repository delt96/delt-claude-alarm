import type { FlowDefinition, Ruling } from '../../src/flow/types.js';
import { linearDef, type Fixture, type Script } from './flow-engine-fixture.js';

type RulingAnswer = Partial<Ruling> & { id: string; action: Ruling['action'] };

export const rulingsText = (...rulings: RulingAnswer[]) => ({
  text: JSON.stringify({
    rulings: rulings.map(({ id, action, reason = `${id} 이유`, dupOf = '', sameAs = '', changed = '', why = '' }) => ({ id, action, reason, dupOf, sameAs, changed, why })),
    summary: '판정 요약',
  }),
});

export const found = (title: string, severity: 'minor' | 'important' = 'minor') => ({ severity, title, detail: `${title} 내용`, file: null });

export function repeatDef(id: string, { autoProceed, maxRework = 5, middle }: { autoProceed?: boolean; maxRework?: number; middle?: 'write' } = {}): FlowDefinition {
  const def = linearDef(id, [
    { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'implement', kind: 'implement', ai: 'codex' },
    ...(middle ? [{ id: 'notes', kind: 'write' as const, ai: 'claude' as const }] : []),
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'implement', maxRework } },
    { id: 'accept', kind: 'approve', approve: { reworkTo: 'implement' } },
  ], [['approve', 'plan'], ['review', 'implement'], ['accept', 'implement']]);
  return { ...def, conductor: { roles: [{ ai: 'claude' }], ...(autoProceed !== undefined && { autoProceed }) } };
}

export type Round = { findings: Array<ReturnType<typeof found>>; rulings: RulingAnswer[] };

export const ROUNDS: Round[] = [
  {
    findings: [found('닫기 버튼 이름이 비어 있음'), found('달력에 월 이름이 빠짐'), found('빈 목록에 장식용 별이 표시됨'), found('안내 문구가 빠짐', 'important')],
    rulings: [{ id: 'F1', action: 'ask' }, { id: 'F2', action: 'keep' }, { id: 'F3', action: 'keep' }, { id: 'F4', action: 'fix' }],
  },
  {
    findings: [found('닫기 버튼에 글자가 없음', 'important'), found('달력의 월 표시가 비어 있음', 'important'), found('빈 목록에서 오류', 'important')],
    rulings: [{ id: 'F1', action: 'ask', sameAs: 'K1' }, { id: 'F2', action: 'keep', sameAs: 'K2' }, { id: 'F3', action: 'fix' }],
  },
  {
    findings: [found('닫기 버튼에 이름이 빠짐'), found('목록이 비어도 별 아이콘이 나옴', 'important'), found('날짜 형식이 다름')],
    rulings: [{ id: 'F1', action: 'ask', sameAs: 'K1' }, { id: 'F2', action: 'fix', sameAs: 'K3' }, { id: 'F3', action: 'fix' }],
  },
  {
    findings: [found('닫기 버튼 이름이 비어 있음'), found('달력에 월 이름이 빠짐'), found('이름이 길어 잘림')],
    rulings: [{ id: 'F1', action: 'ask', sameAs: 'K1' }, { id: 'F2', action: 'keep', sameAs: 'K2' }, { id: 'F3', action: 'keep' }],
  },
];

// The conductor rules the round the reviewer answered last, also when it is asked about that round again. Past the table
// the review passes with no findings.
export function playRounds(fx: Fixture, rounds: Round[], other: Script = () => undefined): void {
  let reviews = 0;
  fx.agent.script = (req, role, index) => {
    if (role === 'review') {
      const round = rounds[reviews++];
      return round && { structured: { verdict: round.findings.length > 0 ? 'reject' : 'pass', findings: round.findings } };
    }
    if (role === 'conductor' && req.brief.includes('리뷰 지적 판정')) {
      const round = rounds[reviews - 1];
      return round && rulingsText(...round.rulings);
    }
    return other(req, role, index);
  };
}
