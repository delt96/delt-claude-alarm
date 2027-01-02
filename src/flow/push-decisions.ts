import { isRecord } from '../shared/usage-limits.js';
import { mainPath, reviewTargetOf } from './definition.js';
import { FlowError } from './errors.js';
import { oneLine } from './job-result.js';
import { asksDecisions, nodesBefore, pushJobAfter, retestJobBefore } from './job-rules.js';
import { numberRuled } from './kept.js';
import { isMultiRepo, runRepos } from './run-repos.js';
import type { ArtifactRecord, FlowRun, JobAnswer, JobDecision, RuledFinding, SaidAnswer, StepNode } from './types.js';

export type Choices = Record<string, 'fix' | 'keep'>;
export type Chosen = NonNullable<FlowRun['decisions'][number]['chosen']>[number];

const settledRef = (i: number) => `P${i + 1}`;
/** The R and P numbers in what the AI has written as ref, which can name one of each */
const refsIn = (ref = ''): string[] => [...ref.toUpperCase().matchAll(/(?<![A-Z])([RP])\s*(\d+)/g)].map(([, kind, no]) => kind + no);

/** What the reviews of the changes before this step let be. The R numbers hold for as long as those reviews are not made again. */
export function keptForPush(run: FlowRun, nodeId: string): Array<{ ref: string; nodeId: string; keptId: string; entry: RuledFinding }> {
  const { definition, steps } = run;
  return nodesBefore(definition, nodeId)
    .filter((node) => node.kind === 'review' && reviewTargetOf(definition, node) === 'diff' && steps[node.id])
    // Numbered on a copy, as judgeSection does: entries of old runs have no K number yet.
    .flatMap(({ id }) => numberRuled(structuredClone(steps[id])).map((entry) => ({ nodeId: id, keptId: entry.id!, entry })))
    .map((kept, i) => ({ ref: `R${i + 1}`, ...kept }));
}

function repoOfFinding(run: FlowRun, file: string | null | undefined): string {
  const ids = runRepos(run).map(({ repoId }) => repoId);
  if (ids.length === 1) return ids[0];
  const [folder] = (file ?? '').split(/[\\/]/);
  return ids.includes(folder) ? folder : '';
}

const ruledOf = ({ nodeId, keptId, entry: { by, reason, left } }: ReturnType<typeof keptForPush>[number]): JobDecision['ruled'] =>
  ({ by, ...(reason !== undefined && { reason }), nodeId, keptId, ...(left && { left }) });

/** What the reviews left that none of the named decisions takes up. The first one gets the number D<from + 1>. */
export function leftDecisions(run: FlowRun, nodeId: string, named: JobDecision[]): JobDecision[] {
  return keptForPush(run, nodeId)
    .filter(({ nodeId: reviewId, keptId, entry }) => entry.left && !named.some(({ ruled }) => ruled?.nodeId === reviewId && ruled.keptId === keptId))
    .map((kept, i) => {
      const { title, detail, file } = kept.entry.finding;
      return {
        id: `D${named.length + i + 1}`, repoId: repoOfFinding(run, file), title, impact: detail, recommend: 'fix', why: '검토에서 고치지 못하고 남은 문제입니다.',
        ref: kept.ref, ruled: ruledOf(kept),
      };
    });
}

/** The answer with what only the hub can say of its decisions */
export function settleDecisions(run: FlowRun, node: StepNode, answer: SaidAnswer): JobAnswer {
  const asks = asksDecisions(run.definition, node.id);
  const kept = asks ? keptForPush(run, node.id) : [];
  const settled = asks ? settledChoices(run).map((_, i) => settledRef(i)) : [];
  const decisions = answer.decisions.map(({ ref, ...said }, i): JobDecision => {
    const refs = refsIn(ref);
    const named = kept.find((one) => refs.includes(one.ref));
    const known = [named?.ref, settled.find((one) => refs.includes(one))].filter((one) => one !== undefined);
    const decision = { ...said, id: `D${i + 1}`, ...(known.length > 0 && { ref: known.join(', ') }) };
    return named ? { ...decision, ruled: ruledOf(named) } : decision;
  });
  return { ...answer, decisions: asks ? [...decisions, ...leftDecisions(run, node.id, decisions)] : decisions };
}

/** The active document an AI task has left with its answer. A step that was skipped has none, though its answer is still in the run. */
export const jobArtifact = (run: FlowRun, nodeId: string): ArtifactRecord | undefined =>
  run.artifacts.filter((a) => a.active && a.nodeId === nodeId && a.job).at(-1);

/** What there is to decide at an approval, or null where it asks for no decision */
export function decisionsAt(run: FlowRun, approvalId: string): { artifactId: string; items: JobDecision[] } | null {
  const tested = pushJobAfter(run.definition, approvalId) === null ? null : retestJobBefore(run.definition, approvalId);
  const artifact = tested === null ? undefined : jobArtifact(run, tested);
  const items = artifact?.job?.answer.decisions ?? [];
  return artifact && items.length > 0 ? { artifactId: artifact.id, items } : null;
}

/**
 * What the AI named in the step before an approval of a push that was skipped after its answer, and what the reviews left: nobody is
 * asked about it, so it is only told.
 */
export function skippedDecisions(run: FlowRun, approvalId: string): JobDecision[] {
  const tested = pushJobAfter(run.definition, approvalId) === null ? null : retestJobBefore(run.definition, approvalId);
  if (tested === null || jobArtifact(run, tested)) return [];
  const named = run.steps[tested]?.job?.answer?.decisions ?? [];
  return [...named, ...leftDecisions(run, tested, named)];
}

/**
 * What the person has settled so far, and by document what was settled before the first choice about it: the P numbers in an answer are
 * those of the list its step began with, which each choice changes.
 */
function settledIn(run: FlowRun): { list: Chosen[]; before: Map<string, Chosen[]> } {
  const order = mainPath(run.definition);
  const built = order.findIndex((id) => run.definition.nodes.find((node) => node.id === id)?.kind === 'implement');
  const before = new Map<string, Chosen[]>();
  let list: Chosen[] = [];
  // Also those that are not active any more: going back makes every choice before it so.
  for (const { chosen = [], reworkTo } of run.decisions) {
    if (chosen.length > 0) {
      const base = before.get(chosen[0].artifactId) ?? list;
      before.set(chosen[0].artifactId, base);
      const again = new Set(chosen.flatMap(({ ref }) => refsIn(ref)));
      // The AI can name a problem that is in both lists by its R number only.
      const isSame = ({ kept }: Chosen) => kept !== undefined && chosen.some((one) => one.kept?.nodeId === kept.nodeId && one.kept.keptId === kept.keptId);
      list = [...base.filter((one, i) => !again.has(settledRef(i)) && !isSame(one)), ...chosen];
    }
    // Another plan makes other changes, as in redoesReviewed of the engine.
    if (reworkTo !== undefined && order.indexOf(reworkTo) < built) {
      list = [];
      before.clear();
    }
  }
  return { list, before };
}

/** What the person has chosen that still holds. The first one is P1. */
export const settledChoices = (run: FlowRun): Chosen[] => settledIn(run).list;

/** The choices that came with an answer to an approval, once they fit what there is to decide there */
export function takeChoices(run: FlowRun, approvalId: string, action: 'approve' | 'reject', choices: Choices | undefined): Chosen[] {
  const asked = decisionsAt(run, approvalId);
  // A rejection can come with a comment of the person instead.
  if (choices === undefined && (!asked || action === 'reject')) return [];
  const items = asked?.items ?? [];
  const isWhole = isRecord(choices) && Object.keys(choices).length === items.length
    && items.every(({ id }) => Object.hasOwn(choices, id) && (choices[id] === 'keep' || (action === 'reject' && choices[id] === 'fix')));
  if (!isWhole || (asked && action === 'reject' && !items.some(({ id }) => choices[id] === 'fix'))) {
    throw new FlowError('conflict', '정할 것을 고르지 않았습니다. 새로고침한 뒤 골라 주세요');
  }
  if (!asked) return [];
  const { list, before } = settledIn(run);
  const base = before.get(asked.artifactId) ?? list;
  return items.map(({ id, repoId, title, impact, ref, ruled }) => {
    const kept = ruled ? { nodeId: ruled.nodeId, keptId: ruled.keptId } : base.find((_, i) => refsIn(ref).includes(settledRef(i)))?.kept;
    return { id, artifactId: asked.artifactId, repoId, title, impact, choice: choices[id], ...(ref !== undefined && { ref }), ...(kept && { kept }) };
  });
}

/** What the step gone back to is told in place of a comment of the person */
export function choicesText(run: FlowRun, chosen: Chosen[]): string {
  const part = (title: string, choice: Chosen['choice']) => {
    const lines = chosen.filter((one) => one.choice === choice).flatMap(({ repoId, title: what, impact }) => [
      `- ${isMultiRepo(run) && repoId ? `${oneLine(repoId)}: ` : ''}${oneLine(what)}`, ...(oneLine(impact) ? [`  - 겪는 일: ${oneLine(impact)}`] : []),
    ]);
    return lines.length === 0 ? [] : [[`## ${title}`, ...lines].join('\n')];
  };
  return [...part('고칠 문제', 'fix'), ...part('그대로 두기로 한 문제(고치지 않는다)', 'keep')].join('\n\n');
}

/** What was chosen before for the document an approval asks about, or null. An approval that was taken back is asked for again with it. */
export function formerChoices(run: FlowRun, approvalId: string): Choices | null {
  const artifactId = decisionsAt(run, approvalId)?.artifactId;
  const chosen = artifactId === undefined ? undefined : run.decisions.filter((d) => d.chosen?.[0]?.artifactId === artifactId).at(-1)?.chosen;
  return chosen ? Object.fromEntries(chosen.map(({ id, choice }) => [id, choice])) : null;
}

/** Takes what is to be fixed after all out of what the reviews let be. */
export function dropKept(run: FlowRun, chosen: Chosen[]): void {
  for (const { choice, kept } of chosen) {
    const step = choice === 'fix' && kept ? run.steps[kept.nodeId] : undefined;
    if (!step?.ruled) continue;
    // Entries of old runs get the K numbers here that keptForPush gave them on a copy.
    numberRuled(step);
    step.ruled = step.ruled.filter((entry) => entry.action !== 'keep' || entry.id !== kept!.keptId);
  }
}

/** Makes what a review left, and the person has chosen to keep, the person's own ruling. */
export function keepChosen(run: FlowRun, chosen: Chosen[]): void {
  for (const { choice, kept } of chosen) {
    const step = choice === 'keep' && kept ? run.steps[kept.nodeId] : undefined;
    const entry = step && numberRuled(step).find(({ id, left }) => left && id === kept!.keptId);
    if (!entry) continue;
    delete entry.left;
    // It told why to fix the finding, or was the word of somebody else.
    delete entry.reason;
    entry.by = '사람';
  }
}
