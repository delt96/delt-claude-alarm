import type { LimitWindow } from '../shared/types.js';
import type { Ai, LimitSnapshot, StepKind } from './types.js';

export type LimitReader = (ai: Ai, model: string) => Promise<LimitSnapshot>;

export type LimitCheck =
  | { ok: true; unknown: string[]; staleSince?: number }
  | { ok: false; reason: string; threshold: string; resetsAt: number | null };

const WINDOWS = ['fiveHour', 'sevenDay'] as const;
type WindowName = (typeof WINDOWS)[number];

const CLAUDE_STALE_MS = 10 * 60_000;
const AI_LABEL: Record<Ai, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

type Rule = { window: WindowName; blocks: (used: number) => boolean; describe: (used: number) => string; threshold: string };

const left = (used: number) => 100 - used;

function rulesFor(ai: Ai, kind: StepKind): Rule[] {
  if (ai !== 'gemini') {
    return [{ window: 'fiveHour', blocks: (u) => u >= 80, describe: (u) => `5시간 ${Math.floor(u)}% 사용`, threshold: '5시간 사용 80% 이상' }];
  }
  const rules: Rule[] = [
    { window: 'fiveHour', blocks: (u) => left(u) < 15, describe: (u) => `5시간 잔여 ${Math.floor(left(u))}%`, threshold: '5시간 잔여 15% 미만' },
  ];
  if (kind === 'chat') {
    rules.push({ window: 'sevenDay', blocks: (u) => left(u) < 30, describe: (u) => `주간 잔여 ${Math.floor(left(u))}%`, threshold: '대화 단계는 주간 잔여 30% 미만' });
  }
  return rules;
}

const usedNow = (w: LimitWindow, now: number) => (w.resetsAt !== null && w.resetsAt <= now ? 0 : w.usedPercent);

export function checkLimit(snap: LimitSnapshot, kind: StepKind, now: number): LimitCheck {
  const limits = snap.limits;
  if (!limits) return { ok: true, unknown: [...WINDOWS] };
  const unknown = WINDOWS.filter((name) => !limits[name]);
  const hits: Array<{ rule: Rule; used: number; resetsAt: number | null }> = [];
  for (const rule of rulesFor(snap.ai, kind)) {
    const w = limits[rule.window];
    if (!w) continue;
    const used = usedNow(w, now);
    if (rule.blocks(used)) hits.push({ rule, used, resetsAt: w.resetsAt });
  }
  if (hits.length > 0) {
    // agy reports one quota per model group (Neon shares it with Carbon and Hydrogen), not per model.
    const scope = snap.ai === 'gemini' ? ' (그룹 한도)' : '';
    return {
      ok: false,
      reason: `${AI_LABEL[snap.ai]} ${hits.map((h) => h.rule.describe(h.used)).join(', ')}${scope}`,
      threshold: `${hits.map((h) => h.rule.threshold).join(', ')}이면 차단`,
      resetsAt: hits.some((h) => h.resetsAt === null) ? null : Math.max(...hits.map((h) => h.resetsAt as number)),
    };
  }
  const stale = snap.ai === 'claude' && snap.readAt - limits.updatedAt > CLAUDE_STALE_MS;
  return { ok: true, unknown, ...(stale && { staleSince: limits.updatedAt }) };
}
