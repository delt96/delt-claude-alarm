import { WORK_KINDS, mainPath, reviewTargetOf, type DefinitionError } from './definition.js';
import type { FlowDefinition, FlowRun, StepNode } from './types.js';

export const isPush = (node: StepNode): boolean => node.kind === 'job' && node.job?.push === true;
// What an approval no longer covers once it comes after it.
const changesWork = ({ kind }: StepNode): boolean => kind === 'implement' || kind === 'job';

function pathNodes(def: FlowDefinition): StepNode[] {
  const byId = new Map(def.nodes.map((node) => [node.id, node]));
  return mainPath(def).map((id) => byId.get(id)!);
}

export function nodesBefore(def: FlowDefinition, nodeId: string): StepNode[] {
  const path = pathNodes(def);
  return path.slice(0, Math.max(path.findIndex(({ id }) => id === nodeId), 0));
}

/** The push an approval leads to with no implementation or other job in between. */
export function pushJobAfter(def: FlowDefinition, nodeId: string): string | null {
  const path = pathNodes(def);
  const at = path.findIndex(({ id }) => id === nodeId);
  if (path[at]?.kind !== 'approve') return null;
  const next = path.slice(at + 1).find(changesWork);
  return next && isPush(next) ? next.id : null;
}

/** The nearest approval that leads to the push. */
export function approvalBefore(def: FlowDefinition, pushId: string): string | null {
  return nodesBefore(def, pushId).reverse().find(({ id }) => pushJobAfter(def, id) === pushId)?.id ?? null;
}

/** The decision that lets this step push, for as long as it holds */
export function approvalOf(run: FlowRun, node: StepNode): FlowRun['decisions'][number] | undefined {
  if (!isPush(node)) return undefined;
  const approval = approvalBefore(run.definition, node.id);
  return run.decisions.filter((d) => d.active && d.action === 'approve' && d.nodeId === approval).at(-1);
}

/** What the person saw of each repository when approving the push of this step */
export const seenAtApproval = (run: FlowRun, node: StepNode) => approvalOf(run, node)?.seen;

/** The nearest earlier job that does not push, or null when an implementation or a push comes after it. */
export function retestJobBefore(def: FlowDefinition, nodeId: string): string | null {
  const nearest = nodesBefore(def, nodeId).reverse().find((node) => changesWork(node) && !isPush(node));
  return nearest?.kind === 'job' && canReworkTo(def, nodeId, nearest.id) ? nearest.id : null;
}

/** Whether the user decides at an approval of a push on what this step has found */
export function asksDecisions(def: FlowDefinition, nodeId: string): boolean {
  return def.nodes.some(({ id }) => pushJobAfter(def, id) !== null && retestJobBefore(def, id) === nodeId);
}

/** Where a review that is out of rounds takes what is left without asking: the approval of the plan or that of the push */
export function carriesTo(def: FlowDefinition, reviewId: string): 'plan' | 'push' | null {
  const path = pathNodes(def);
  const at = path.findIndex(({ id }) => id === reviewId);
  const review = path[at];
  if (review?.kind !== 'review') return null;
  const after = path.slice(at + 1);
  if (reviewTargetOf(def, review) === 'artifact') {
    const makesDoc = ({ kind }: StepNode) => kind === 'chat' || kind === 'write' || kind === 'implement';
    const isPlan = path.slice(0, at).reverse().find(makesDoc)?.write?.plan === true;
    return isPlan && after.find((node) => makesDoc(node) || node.kind === 'approve')?.kind === 'approve' ? 'plan' : null;
  }
  const next = after.find(changesWork);
  return next?.kind === 'job' && !isPush(next) && asksDecisions(def, next.id) ? 'push' : null;
}

/** False when going back from one step to an earlier one would pass or repeat a push. */
export function canReworkTo(def: FlowDefinition, from: string, target: string): boolean {
  const before = nodesBefore(def, from);
  const at = before.findIndex(({ id }) => id === target);
  return at >= 0 && !before.slice(at).some(isPush);
}

/** The step an approval sends the run back to where nobody has chosen one. The function with the same name in dashboard/js/flow-model.js picks it the same way. */
export function defaultReworkTo(def: FlowDefinition, nodeId: string): string | undefined {
  const steps = nodesBefore(def, nodeId).filter(({ id, kind }) => WORK_KINDS.has(kind) && canReworkTo(def, nodeId, id));
  const named = def.nodes.find(({ id }) => id === nodeId)?.approve?.reworkTo;
  // An AI task is gone back to only where somebody chose it.
  return (steps.find(({ id }) => id === named) ?? steps.filter(({ kind }) => kind !== 'job').at(-1) ?? steps.at(-1))?.id;
}

/** The step an approval sends the run back to with what is to be fixed. The function with the same name in dashboard/js/flow-model.js picks it the same way. */
export function fixReworkTo(def: FlowDefinition, nodeId: string): string | undefined {
  const usual = defaultReworkTo(def, nodeId);
  const named = retestJobBefore(def, nodeId);
  if (usual === undefined || named === null) return usual;
  const before = nodesBefore(def, named);
  // A step after the one that named the problems would leave its result as it is, and the same would be asked again.
  if (usual === named || before.some(({ id }) => id === usual)) return usual;
  return before.filter(({ id, kind }) => kind === 'implement' && canReworkTo(def, nodeId, id)).at(-1)?.id ?? named;
}

export function mergeReviewerBefore(def: FlowDefinition, jobId: string): StepNode | null {
  return nodesBefore(def, jobId).reverse().find((node) => node.kind === 'review' && reviewTargetOf(def, node) === 'diff') ?? null;
}

export function jobOrderProblems(def: FlowDefinition): DefinitionError[] {
  const problems: DefinitionError[] = [];
  let implemented = false;
  let approved = false;
  let pushed = false;
  for (const node of pathNodes(def)) {
    const add = (code: DefinitionError['code'], message: string) => problems.push({ code, message, nodeId: node.id });
    if (pushed && (node.kind === 'chat' || node.kind === 'write' || node.kind === 'implement')) {
      add('work_after_push', 'A chat, write or implementation step cannot follow the step that pushes.');
    }
    if (node.kind === 'job') {
      if (!implemented) add('job_without_implement', 'An AI task must follow an implementation.');
      if (isPush(node)) {
        if (!approved) add('push_without_approval', 'A push needs an approval before it, with no implementation or other AI task in between.');
        if (pushed) add('push_twice', 'Only one step can push.');
        pushed = true;
      }
    }
    if (node.kind === 'implement') implemented = true;
    if (node.kind === 'approve') approved = true;
    else if (changesWork(node)) approved = false;
  }
  return problems;
}
