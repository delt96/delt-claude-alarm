import type { Ai, Assignee, FixRound, FlowDefinition, ImplementSetup, ReviewEach, RoleList, StepNode, TaskReview } from './types.js';

function assignee(ai: Ai, model?: string, effort?: string): Assignee {
  return {
    ai,
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

function legacyTaskReview({ ai, model, effort, maxRework }: ReviewEach): TaskReview {
  return {
    reviewers: [[assignee(ai, model, effort)]],
    ...(maxRework === undefined ? {} : { maxRework }),
  };
}

export function nodeRoles({ roles, ai, model, effort }: Pick<StepNode, 'roles' | 'ai' | 'model' | 'effort'>): RoleList {
  if (roles !== undefined) return roles;
  return ai === undefined ? [] : [assignee(ai, model, effort)];
}

export function reviewersOf(node: StepNode): RoleList[] {
  return [nodeRoles(node), ...(node.review?.more ?? [])];
}

export function taskReviewOf(implement: ImplementSetup | undefined): TaskReview | undefined {
  if (implement?.taskReview) return implement.taskReview.reviewers.length > 0 ? implement.taskReview : undefined;
  return implement?.reviewEach ? legacyTaskReview(implement.reviewEach) : undefined;
}

export function toStoredShape(node: StepNode): StepNode {
  const { ai, model, effort, ...stored } = node;
  if (stored.roles === undefined && ai !== undefined) stored.roles = [assignee(ai, model, effort)];

  const implement = stored.implement;
  if (implement?.reviewEach && !implement.taskReview) {
    const { reviewEach, ...setup } = implement;
    const { ai, model, effort, maxRework, ...fields } = reviewEach;
    stored.implement = { ...setup, taskReview: { ...fields, ...legacyTaskReview({ ai, model, effort, maxRework }) } };
  }
  return stored;
}

type ListedRoles = { nodeId?: string; path: string; roles: RoleList; writes: boolean; job?: true };

export function roleLists(def: FlowDefinition): ListedRoles[] {
  const lists: ListedRoles[] = [];
  for (const node of def.nodes) {
    const add = (path: string, roles: RoleList | undefined, writes = false) => {
      if (roles !== undefined) lists.push({ nodeId: node.id, path, roles, writes, ...(node.kind === 'job' && { job: true }) });
    };
    const writes = node.kind === 'implement' || node.kind === 'job';
    if (node.roles !== undefined || node.ai !== undefined) add('roles', nodeRoles(node), writes);
    if (node.kind === 'review') node.review?.more?.forEach((roles, i) => add(`review.more[${i}]`, roles));

    const { implement } = node;
    if (!implement) continue;
    for (const [tier, roles] of Object.entries(implement.tiers?.roles ?? {})) {
      add(`implement.tiers.roles.${tier}`, roles, writes);
    }
    add('implement.fixAll', implement.fixAll, writes);

    const review = implement.taskReview ?? taskReviewOf(implement);
    review?.reviewers.forEach((roles, i) => add(`implement.taskReview.reviewers[${i}]`, roles));
    add('implement.taskReview.recheck', review?.recheck);
    review?.fixRounds?.forEach(({ by }, i) => {
      if (Array.isArray(by)) add(`implement.taskReview.fixRounds[${i}]`, by, writes);
    });

    implement.helpers?.forEach(({ roles }, i) => add(`implement.helpers[${i}].roles`, roles));
    implement.askable?.forEach(({ roles }, i) => add(`implement.askable[${i}].roles`, roles));
    add('implement.loop.judge', implement.loop?.judge);
  }
  if (def.conductor) lists.push({ path: 'conductor.roles', roles: def.conductor.roles, writes: false });
  return lists;
}

export function fixAssignee(review: TaskReview, round: number): FixRound['by'] {
  const { fixRounds } = review;
  return fixRounds?.find(({ upTo }) => round <= upTo)?.by ?? fixRounds?.at(-1)?.by ?? 'same';
}

export function roleLabel(a: Assignee): string {
  return `${a.model ?? a.ai}${a.effort && !a.model?.endsWith(`-${a.effort}`) ? ` ${a.effort}` : ''}`;
}
