import { reviewTargetOf } from './definition.js';
import { asksDecisions, nodesBefore, pushJobAfter, retestJobBefore } from './job-rules.js';
import { numberRuled } from './kept.js';
import { trimBlank } from './text.js';
import type { ArtifactRecord, FlowRun, JobAnswer, JobDecision, RuledFinding, StepNode } from './types.js';

/** What the reviews of the changes before this step let be. The R numbers hold for as long as those reviews are not made again. */
export function keptForPush(run: FlowRun, nodeId: string): Array<{ ref: string; nodeId: string; keptId: string; entry: RuledFinding }> {
  const { definition, steps } = run;
  return nodesBefore(definition, nodeId)
    .filter((node) => node.kind === 'review' && reviewTargetOf(definition, node) === 'diff' && steps[node.id])
    // Numbered on a copy, as judgeSection does: entries of old runs have no K number yet.
    .flatMap(({ id }) => numberRuled(structuredClone(steps[id])).map((entry) => ({ nodeId: id, keptId: entry.id!, entry })))
    .map((kept, i) => ({ ref: `R${i + 1}`, ...kept }));
}

/** The answer with what only the hub can say of its decisions */
export function settleDecisions(run: FlowRun, node: StepNode, answer: JobAnswer): JobAnswer {
  const kept = asksDecisions(run.definition, node.id) ? keptForPush(run, node.id) : [];
  const decisions = (answer.decisions ?? []).map(({ ref, ruled: _ruled, ...said }, i): JobDecision => {
    const decision = { ...said, id: `D${i + 1}` };
    const named = ref === undefined ? undefined : kept.find((one) => one.ref === trimBlank(ref).toUpperCase());
    if (!named) return decision;
    const { nodeId, keptId, entry: { by, reason } } = named;
    return { ...decision, ref: named.ref, ruled: { by, ...(reason !== undefined && { reason }), nodeId, keptId } };
  });
  return { ...answer, decisions };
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
