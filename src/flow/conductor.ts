import { isRecord } from '../shared/usage-limits.js';
import { markRepeats } from './kept.js';
import { BRIEF_HEAD, join, reposSection } from './steps.js';
import { isBlank } from './text.js';
import type { ConductorKind, FlowRun, Ruling } from './types.js';

export type ConsultResult =
  | { ok: true; value: unknown; text: string; by: string }
  | { ok: false; reason: string; called: boolean };

function strictObject<P extends Record<string, object>>(properties: P) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

const string = { type: 'string' };
export const CONDUCTOR_SCHEMAS = {
  brief: strictObject({ addition: string }),
  findings: strictObject({
    rulings: {
      type: 'array',
      items: strictObject({ id: string, action: { type: 'string', enum: ['fix', 'keep', 'ask'] }, reason: string, dupOf: string, sameAs: string, changed: string, why: string }),
    },
    summary: string,
  }),
  next: strictObject({ decision: string, reason: string }),
  ask: strictObject({ answer: string, needs: string, without: string }),
};

const NEXT_FORMAT = 'JSON 객체 하나로만 답한다: {"decision":"물음에서 허용한 결정", "reason":"이유"}';
const FORMAT: Record<ConductorKind, string> = {
  brief: 'JSON 객체 하나로만 답한다: {"addition":"추가할 메모 또는 빈 문자열"}',
  findings: 'JSON 객체 하나로만 답한다: {"rulings":[{"id":"지적 ID","action":"fix"|"keep"|"ask","reason":"이유","dupOf":"대표 지적 ID 또는 빈 문자열","sameAs":"K 번호 또는 빈 문자열","changed":"새로 확인된 사실 또는 빈 문자열","why":"danger" 또는 "ask" 또는 빈 문자열}],"summary":"판정 요약"}\n모든 지적 ID를 한 번씩 적는다. 겹치는 지적은 keep으로 두고 dupOf에 대표 지적 ID를 적는다.\nsameAs에는 물음의 "이미 두기로 한 지적"과 같은 문제면 그 K 번호를, 아니면 빈 문자열을 적는다. changed에는 그 뒤에 새로 확인된 사실을, 없으면 빈 문자열을 적는다.\nwhy에는 물음의 "첫 검토 뒤에 새로 찾은 지적" 가운데 거기 적힌 문제에 드는 것만 danger나 ask를 적고, 나머지는 빈 문자열을 적는다.\nreason의 첫 문장은 코드를 보지 않은 사람이 읽고 고를 수 있게 쉬운 말로 쓴다. fix면 이어서 무엇을 어떻게 고칠지, 바꾸면 안 되는 것이 있으면 무엇인지 적는다. ask면 사용자가 정할 것을 질문으로 적는다.',
  failure: NEXT_FORMAT,
  review_exhausted: NEXT_FORMAT,
  merge_conflict: NEXT_FORMAT,
  loop_max: NEXT_FORMAT,
  ask: 'JSON 객체 하나로만 답한다: {"answer":"답","needs":"필요한 것 또는 빈 문자열","without":"없으면 못 하는 것 또는 빈 문자열"}\nanswer에는 질문에 필요한 답만 간결하게 적는다.\n계정, 비밀번호, 권한, 외부 서비스 접속처럼 사용자만 줄 수 있는 것이 없어 막힌 질문이면 needs에 무엇이 필요한지, without에 그것이 없으면 확인하거나 끝내지 못하는 것을 쉬운 말로 적는다. 그러면 허브가 사용자에게 묻는다. 코드와 계획을 읽고 정할 수 있는 것은 직접 답하고 needs를 비운다. 사용자가 이미 답한 것은 needs에 다시 적지 않는다.',
};

export function conductorBrief(run: FlowRun, kind: ConductorKind, question: string, { fresh, photos }: { fresh: boolean; photos: string }): string {
  const log = fresh ? (run.conductor?.log ?? []).slice(-20) : [];
  return join([
    BRIEF_HEAD.conductor,
    fresh ? `# 흐름 실행\n흐름 이름: ${run.defName}\n작업 지시: ${run.instruction}\n지금 노드: ${run.current ?? ''}` : '',
    photos,
    fresh ? reposSection(run) : '',
    fresh ? ['# 지금까지의 판단', ...log.map((e) => `- [${e.kind}] ${e.decision} — ${e.reason}`)].join('\n') : '',
    question,
    `# 답 형식\n${FORMAT[kind]}`,
  ]);
}

export function parseBriefAnswer(value: unknown): string | null {
  return isRecord(value) && typeof value.addition === 'string' ? value.addition : null;
}

function readRulings(value: unknown): { rulings: Ruling[]; summary: string } | null {
  if (!isRecord(value) || !Array.isArray(value.rulings) || typeof value.summary !== 'string') return null;
  const byId = new Map<string, Ruling>();
  for (const item of value.rulings) {
    if (!isRecord(item)) return null;
    const { id, action, reason, dupOf, sameAs = '', changed = '', why = '' } = item;
    if (typeof id !== 'string' || byId.has(id) || (action !== 'fix' && action !== 'keep' && action !== 'ask')
      || typeof reason !== 'string' || typeof dupOf !== 'string' || typeof sameAs !== 'string' || typeof changed !== 'string'
      || typeof why !== 'string') return null;
    byId.set(id, {
      id, action, reason, ...(dupOf !== '' && { dupOf }), ...(sameAs !== '' && { sameAs }), ...(changed !== '' && { changed }),
      ...((why === 'danger' || why === 'ask') && { why }),
    });
  }
  for (const { id, action, dupOf, changed = '' } of byId.values()) {
    if (dupOf === undefined) continue;
    const representative = byId.get(dupOf);
    // A new fact may take a duplicate out of its group, but only parseRulings knows the K numbers it needs for that.
    if ((action !== 'keep' && isBlank(changed)) || id === dupOf || !representative || representative.dupOf !== undefined) return null;
  }
  return { rulings: [...byId.values()], summary: value.summary };
}

export function parseRulings(value: unknown, ids: string[], known: ReadonlySet<string> = new Set()): { rulings: Ruling[]; summary: string } | null {
  const answer = readRulings(value);
  const expected = new Set(ids);
  if (!answer || answer.rulings.length !== expected.size || !answer.rulings.every(({ id }) => expected.has(id))) return null;
  const rulings = markRepeats(answer.rulings, known);
  return rulings.every((r) => r.dupOf === undefined || r.action === 'keep') ? { rulings, summary: answer.summary } : null;
}

/** An answer that is no such object is the answer itself. */
export function parseAskAnswer(value: unknown, text: string): { answer: string; needs?: { need: string; without: string } } {
  if (!isRecord(value) || typeof value.answer !== 'string') return { answer: text };
  const { answer, needs, without } = value;
  const need = typeof needs === 'string' ? needs.trim() : '';
  return { answer, ...(need !== '' && { needs: { need, without: typeof without === 'string' ? without.trim() : '' } }) };
}

function readNext(value: unknown): { decision: string; reason: string } | null {
  if (!isRecord(value) || typeof value.decision !== 'string' || typeof value.reason !== 'string') return null;
  return { decision: value.decision, reason: value.reason };
}

export function parseNext(value: unknown, allowed: string[]): { decision: string; reason: string } | null {
  const answer = readNext(value);
  return answer && allowed.includes(answer.decision) ? answer : null;
}

export function validConductorAnswer(kind: ConductorKind, value: unknown, text: string, schema?: object): boolean {
  switch (kind) {
    case 'brief': return parseBriefAnswer(value) !== null;
    case 'findings': return readRulings(value) !== null;
    case 'ask': return schema === undefined ? text.trim() !== '' : isRecord(value) || text.trim() !== '';
    default: return readNext(value) !== null;
  }
}

export const MAX_CONDUCTOR_EXTRA = 1;

/** The rounds past the limit that the conductor has allowed since the person last sent the step back */
export function conductorExtras(run: FlowRun, nodeId: string, taskId?: string): number {
  return (run.conductor?.log ?? []).slice(run.steps[nodeId]?.extraFrom ?? 0).filter((e) => e.nodeId === nodeId && e.taskId === taskId
    && e.kind === 'review_exhausted' && e.decision === 'extra_rework' && e.applied === 'auto').length;
}

export const STREAK_MAX = 3;

export function streakCount(run: FlowRun, spot: { nodeId: string; taskId?: string; kind: ConductorKind }): number {
  let count = 0;
  for (const entry of run.conductor?.log ?? []) {
    if (entry.nodeId !== spot.nodeId || entry.taskId !== spot.taskId || entry.kind !== spot.kind) continue;
    if (entry.applied === 'person') count = 0;
    else if (entry.applied === 'auto') count++;
  }
  return count;
}
