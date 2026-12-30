import { isSafeId } from '../shared/control-protocol.js';
import { canReworkTo, jobOrderProblems } from './job-rules.js';
import { roleLists, toStoredShape } from './roles.js';
import { isBlank } from './text.js';
import { markWord } from './tiers.js';
import type {
  Ai, Askable, Assignee, Condition, ConductorSetup, FlowDefinition, HelperRule, ImplementSetup, LoopSetup, ReviewTarget, RoleList, StepKind,
  StepNode, TaskReview, TierSetup, When,
} from './types.js';

export type DefErrorCode =
  | 'duplicate_id' | 'duplicate_name' | 'unknown_endpoint' | 'no_start' | 'multiple_start' | 'no_end' | 'multiple_end'
  | 'orphan' | 'cycle' | 'branch' | 'merge' | 'reject_not_allowed' | 'bad_reject' | 'reject_mismatch'
  | 'review_without_implement' | 'review_without_work' | 'plan_without_implement' | 'combo_not_allowed' | 'missing_field'
  | 'bad_value' | 'skip_not_allowed'
  | 'job_without_implement' | 'job_not_claude' | 'push_without_approval' | 'push_twice' | 'push_only_asks'
  | 'work_after_push';

export type DefinitionError = {
  code: DefErrorCode;
  nodeId?: string;
  message: string;
  combo?: { ai: Ai; model: string; effort: string; reason: string };
};
type ValidationOptions = {
  mode: 'template' | 'runnable';
  comboAllowed?: (ai: Ai, model: string, effort: string) => boolean;
};
type AddError = (code: DefErrorCode, message: string, nodeId?: string) => void;
type NextLinks = Map<string, { incoming: number; outgoing: string[] }>;

export function stepName({ id, label }: Pick<StepNode, 'id' | 'label'>): string {
  return label && !isBlank(label) ? label : id;
}

function indexNextLinks(def: FlowDefinition): NextLinks {
  const links: NextLinks = new Map(def.nodes.map(({ id }) => [id, { incoming: 0, outgoing: [] }]));
  for (const edge of def.edges) {
    if (edge.kind !== 'next') continue;
    const from = links.get(edge.from);
    const to = links.get(edge.to);
    if (!from || !to) continue;
    from.outgoing.push(edge.to);
    to.incoming++;
  }
  return links;
}

function findStarts(links: NextLinks): string[] {
  return [...links].filter(([, { incoming }]) => incoming === 0).map(([id]) => id);
}

function followNext(links: NextLinks, start: string): string[] {
  const visited = new Set<string>();
  let id: string | undefined = start;
  while (id !== undefined && !visited.has(id)) {
    visited.add(id);
    const outgoing: string[] = links.get(id)!.outgoing;
    id = outgoing.length === 1 ? outgoing[0] : undefined;
  }
  return [...visited];
}

export function mainPath(def: FlowDefinition): string[] {
  const links = indexNextLinks(def);
  const starts = findStarts(links);
  return starts.length === 1 ? followNext(links, starts[0]) : [];
}

// A target-less review saved before targets existed always follows an implementation, so it keeps reading the changes.
export function reviewTargetOf(def: FlowDefinition, node: StepNode): ReviewTarget {
  if (node.review?.target !== undefined) return node.review.target;
  const path = mainPath(def);
  const before = new Set(path.slice(0, Math.max(path.indexOf(node.id), 0)));
  return def.nodes.some(({ id, kind }) => kind === 'implement' && before.has(id)) ? 'diff' : 'artifact';
}

function hasNextCycle(links: NextLinks, starts: string[]): boolean {
  // Removing nodes with no remaining predecessors also detects cycles outside the main path.
  const remaining = new Map([...links].map(([id, { incoming }]) => [id, incoming]));
  const ready = [...starts];
  for (let i = 0; i < ready.length; i++) {
    for (const next of links.get(ready[i])!.outgoing) {
      const incoming = remaining.get(next)! - 1;
      remaining.set(next, incoming);
      if (incoming === 0) ready.push(next);
    }
  }
  return ready.length !== links.size;
}

function validateCombo(
  { ai, model, effort }: Assignee,
  nodeId: string | undefined,
  opts: ValidationOptions,
  addError: AddError,
  prefix = '',
): void {
  const validAi = ai === 'claude' || ai === 'codex' || ai === 'gemini';
  if (ai === undefined) addError('missing_field', `${prefix}ai is required.`, nodeId);
  else if (!validAi) addError('bad_value', `${prefix}ai is invalid.`, nodeId);
  if (opts.mode !== 'runnable') return;

  const hasModel = typeof model === 'string' && !isBlank(model);
  const hasEffort = typeof effort === 'string' && !isBlank(effort);
  if (!hasModel) addError('missing_field', `${prefix}model is required.`, nodeId);
  if (!hasEffort) addError('missing_field', `${prefix}effort is required.`, nodeId);
  if (validAi && hasModel && hasEffort && opts.comboAllowed?.(ai, model, effort) !== true) {
    addError('combo_not_allowed', `${prefix}combination is not allowed (${ai}, ${model}, ${effort}).`, nodeId);
  }
}

function normalizeMaxRework(value: number | undefined, field: string, nodeId: string, addError: AddError, max = 5): number {
  if (value === undefined) return 2;
  if (!isIntegerIn(value, 0, max)) addError('bad_value', `${field} must be an integer from 0 to ${max}.`, nodeId);
  return value;
}

const isIntegerIn = (value: unknown, min: number, max: number): boolean =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
const isTierName = (name: unknown): boolean => typeof name === 'string' && !isBlank(name) && !/[,，]/.test(name);
const LOOP_REFUSED_KEYS = ['maxParallel', 'taskReview', 'reviewEach', 'tiers', 'fixAll', 'helpers'] as const;
const ASKABLE_NAME = /^[a-z0-9-]{1,32}$/;
export const WORK_KINDS: ReadonlySet<StepKind> = new Set<StepKind>(['chat', 'write', 'implement', 'job']);

function isGoodCondition(condition: Condition): boolean {
  if (condition.kind === 'mark') return typeof condition.word === 'string' && isTierName(markWord(condition.word));
  return (condition.kind === 'files' || condition.kind === 'deps')
    && (condition.op === 'gte' || condition.op === 'lte' || condition.op === 'eq')
    && isIntegerIn(condition.value, 0, 999);
}

function checkWhen(when: When, field: string, nodeId: string, addError: AddError): void {
  if (when.length === 0 || when.some((group) => group.length === 0)) addError('bad_value', `${field}.when is empty.`, nodeId);
  else if (!when.every((group) => group.every(isGoodCondition))) addError('bad_value', `${field} has a bad condition.`, nodeId);
}

function checkTiers({ order, rules, rest, roles }: TierSetup, nodeId: string, addError: AddError): void {
  if (order.length < 1 || order.length > 5 || !order.every(isTierName) || new Set(order).size !== order.length) {
    addError('bad_value', 'implement.tiers.order must have 1 to 5 distinct names.', nodeId);
  }
  const unknown = new Set([...rules.map(({ tier }) => tier), rest, ...Object.keys(roles)].filter((tier) => !order.includes(tier)));
  for (const tier of unknown) addError('bad_value', `implement.tiers names an unknown tier: ${tier}.`, nodeId);
  rules.forEach(({ when }, i) => checkWhen(when, `implement.tiers.rules[${i}]`, nodeId, addError));
}

function normalizeTaskReview(review: TaskReview, nodeId: string, addError: AddError): TaskReview {
  if (review.reviewers.length > 4) addError('bad_value', 'implement.taskReview.reviewers must have at most 4 reviewers.', nodeId);
  const maxRework = normalizeMaxRework(review.maxRework, 'implement.taskReview.maxRework', nodeId, addError, 10);
  const upTos = (review.fixRounds ?? []).map(({ upTo }) => upTo);
  const rising = upTos.every((upTo, i) => Number.isInteger(upTo) && upTo >= 1 && (i === 0 || upTo > upTos[i - 1]));
  const ends = upTos.length === 0 ? maxRework === 0 : rising && upTos.at(-1) === maxRework;
  if (review.fixRounds !== undefined && !ends) {
    addError('bad_value', 'implement.taskReview.fixRounds must end at maxRework.', nodeId);
  }
  return { ...review, maxRework };
}

function checkHelpers(helpers: HelperRule[], nodeId: string, addError: AddError): void {
  if (helpers.length > 10) addError('bad_value', 'implement.helpers must have at most 10 rules.', nodeId);
  helpers.forEach(({ when, task }, i) => {
    if (typeof task !== 'string' || isBlank(task)) addError('bad_value', `implement.helpers[${i}].task is empty.`, nodeId);
    checkWhen(when, `implement.helpers[${i}]`, nodeId, addError);
  });
}

function checkAskable(askable: Askable[], nodeId: string, addError: AddError): void {
  if (askable.length > 10) addError('bad_value', 'implement.askable must have at most 10 entries.', nodeId);
  const seen = new Set<string>();
  askable.forEach(({ name, about }, i) => {
    if (!ASKABLE_NAME.test(name) || name === 'conductor' || seen.has(name)) {
      addError('bad_value', `implement.askable has a bad or duplicate name: ${name}.`, nodeId);
    }
    seen.add(name);
    if (typeof about !== 'string' || isBlank(about)) addError('bad_value', `implement.askable[${i}].about is empty.`, nodeId);
  });
}

function normalizeLoop(loop: LoopSetup, nodeId: string, addError: AddError): LoopSetup {
  const hasCommand = typeof loop.command === 'string' && !isBlank(loop.command);
  if (!hasCommand && loop.judge === undefined) addError('bad_value', 'implement.loop needs a command or a judge.', nodeId);
  if (loop.maxRounds !== undefined && !isIntegerIn(loop.maxRounds, 1, 20)) {
    addError('bad_value', 'implement.loop.maxRounds must be an integer from 1 to 20.', nodeId);
  }
  if ('text' in loop.goal && isBlank(loop.goal.text)) addError('bad_value', 'implement.loop.goal.text is empty.', nodeId);
  return { ...loop, maxRounds: loop.maxRounds ?? 5 };
}

// Mixed legacy and new keys only show before conversion: toStoredShape turns reviewEach into taskReview.
function checkSentShape(implement: ImplementSetup, nodeId: string, addError: AddError): void {
  if (implement.taskReview && implement.reviewEach) {
    addError('bad_value', 'implement.reviewEach cannot be used with taskReview.', nodeId);
  }
  if (implement.mode !== 'loop') return;
  for (const key of LOOP_REFUSED_KEYS) {
    if (implement[key] !== undefined) addError('bad_value', `implement.${key} is not for loop mode.`, nodeId);
  }
}

function normalizeImplement(node: StepNode, implement: ImplementSetup, addError: AddError): ImplementSetup {
  const { id } = node;
  const { reviewEach: _dropped, ...result } = implement;
  const { mode, maxParallel } = implement;
  if (mode !== 'sequential' && mode !== 'parallel' && mode !== 'loop') {
    addError('bad_value', 'implement.mode is invalid.', id);
  } else if (mode === 'sequential') {
    if (maxParallel !== undefined) addError('bad_value', 'implement.maxParallel is only for parallel mode.', id);
  } else if (mode === 'parallel') {
    if (maxParallel !== undefined && !isIntegerIn(maxParallel, 2, 5)) {
      addError('bad_value', 'implement.maxParallel must be an integer from 2 to 5.', id);
    }
    if (node.onFail?.mode === 'skip') {
      addError('skip_not_allowed', 'A parallel implementation cannot be skipped on failure.', id);
    }
    result.maxParallel = maxParallel ?? 3;
  }

  if (mode === 'loop') {
    if (implement.loop === undefined) addError('missing_field', 'implement.loop is required for loop mode.', id);
    else result.loop = normalizeLoop(implement.loop, id, addError);
  } else {
    if (implement.loop !== undefined) addError('bad_value', 'implement.loop is only for loop mode.', id);
    if (implement.tiers) checkTiers(implement.tiers, id, addError);
    if (implement.taskReview) result.taskReview = normalizeTaskReview(implement.taskReview, id, addError);
    if (implement.helpers) checkHelpers(implement.helpers, id, addError);
  }
  if (implement.askable) {
    checkAskable(implement.askable, id, addError);
    if (implement.askLimit === undefined) result.askLimit = 3;
  }
  if (implement.askLimit !== undefined && !isIntegerIn(implement.askLimit, 1, 10)) {
    addError('bad_value', 'implement.askLimit must be an integer from 1 to 10.', id);
  }
  return result;
}

function checkRoleList(
  { nodeId, path, roles }: { nodeId?: string; path: string; roles: RoleList },
  opts: ValidationOptions,
  addError: AddError,
): void {
  if (roles.length < 1 || roles.length > 5) addError('bad_value', `${path} must have 1 to 5 entries.`, nodeId);
  roles.forEach((role, j) => validateCombo(role, nodeId, opts, addError, `${path}[${j}].`));
}

function checkJob({ id, roles, instruction, job, onFail }: StepNode, addError: AddError): void {
  if (typeof job?.push !== 'boolean') addError('missing_field', 'job.push is required.', id);
  if (instruction === undefined || isBlank(instruction)) addError('missing_field', 'instruction is required.', id);
  if (roles?.some(({ ai }) => ai !== undefined && ai !== 'claude')) addError('job_not_claude', 'Only Claude can do an AI task.', id);
  if (job?.push && onFail !== undefined && onFail.mode !== 'ask') {
    addError('push_only_asks', 'A step that pushes can only ask on failure.', id);
  }
}

function normalizeNode(sent: StepNode, opts: ValidationOptions, addError: AddError): StepNode {
  if (sent.kind === 'implement' && sent.implement) checkSentShape(sent.implement, sent.id, addError);
  const node = toStoredShape(sent);
  const result = { ...node };
  if (node.kind === 'approve' || node.kind === 'report') {
    delete result.roles;
  } else if (node.roles === undefined) {
    addError('missing_field', 'roles is required.', node.id);
  }

  if (node.onFail?.mode === 'retry') {
    const { times } = node.onFail;
    if (!isIntegerIn(times, 1, 5)) addError('bad_value', 'onFail.times must be an integer from 1 to 5.', node.id);
  }
  if (node.kind === 'approve' && node.onFail?.mode === 'skip') {
    addError('skip_not_allowed', 'Approval cannot be skipped on failure.', node.id);
  }

  if (node.kind === 'review' && node.review) {
    if ((node.review.more?.length ?? 0) > 3) addError('bad_value', 'review.more must have at most 3 reviewers.', node.id);
    result.review = {
      ...node.review,
      maxRework: normalizeMaxRework(node.review.maxRework, 'review.maxRework', node.id, addError),
    };
  }
  if (node.kind === 'implement' && node.implement) result.implement = normalizeImplement(node, node.implement, addError);
  if (node.kind === 'job') checkJob(node, addError);

  for (const list of roleLists({ id: '', name: '', preset: false, nodes: [result], edges: [] })) checkRoleList(list, opts, addError);
  return result;
}

function normalizeConductor(conductor: ConductorSetup, opts: ValidationOptions, addError: AddError): ConductorSetup {
  if (conductor.autoProceed !== undefined && typeof conductor.autoProceed !== 'boolean') {
    addError('bad_value', 'conductor.autoProceed must be true or false.');
  }
  checkRoleList({ path: 'conductor.roles', roles: conductor.roles }, opts, addError);
  return { ...conductor, autoProceed: conductor.autoProceed ?? true };
}

export function validateDefinition(
  def: FlowDefinition,
  opts: ValidationOptions,
): { ok: true; def: FlowDefinition } | { ok: false; errors: DefinitionError[] } {
  const errors: DefinitionError[] = [];
  const addError: AddError = (code, message, nodeId) => {
    errors.push(nodeId === undefined ? { code, message } : { code, message, nodeId });
  };

  const ids = new Set<string>();
  const fileIds = new Set<string>();
  for (const { id } of def.nodes) {
    if (!isSafeId(id)) addError('bad_value', 'Invalid node id.', id);
    else if (fileIds.has(id.toLowerCase())) addError('duplicate_id', `Duplicate node id (ignoring case): ${id}.`, id);
    else fileIds.add(id.toLowerCase());
    ids.add(id);
  }
  for (const { from, to } of def.edges) {
    if (!ids.has(from) || !ids.has(to)) addError('unknown_endpoint', `Edge ${from} → ${to} has an unknown endpoint.`);
  }
  if (errors.length) return { ok: false, errors };

  const links = indexNextLinks(def);
  const starts = findStarts(links);
  let ends = 0;
  for (const { outgoing } of links.values()) if (outgoing.length === 0) ends++;
  if (starts.length === 0) addError('no_start', 'Flow has no start node.');
  if (starts.length > 1) addError('multiple_start', 'Flow has multiple start nodes.');
  if (ends === 0) addError('no_end', 'Flow has no end node.');
  if (ends > 1) addError('multiple_end', 'Flow has multiple end nodes.');

  let branched = false;
  for (const [id, { incoming, outgoing }] of links) {
    if (outgoing.length > 1) {
      addError('branch', 'A node cannot have multiple outgoing next edges.', id);
      branched = true;
    }
    if (incoming > 1) {
      addError('merge', 'A node cannot have multiple incoming next edges.', id);
      branched = true;
    }
    if (links.size > 1 && incoming === 0 && outgoing.length === 0) {
      addError('orphan', 'Node is isolated from the main path.', id);
    }
  }

  const path = starts.length === 1 && !branched ? followNext(links, starts[0]) : [];
  if (path.length > 0 && path.length < links.size) {
    const visited = new Set(path);
    for (const id of links.keys()) {
      if (!visited.has(id)) addError('orphan', 'Node is outside the main path.', id);
    }
  }
  if (hasNextCycle(links, starts)) addError('cycle', 'Next edges form a cycle.');
  if (errors.length) return { ok: false, errors };

  const nodes = def.nodes.map((node) => normalizeNode(node, opts, addError));
  const conductor = def.conductor && normalizeConductor(def.conductor, opts, addError);
  const edges = [...def.edges];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const rejects = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.kind !== 'reject') continue;
    const targets = rejects.get(edge.from);
    if (targets) targets.push(edge.to);
    else rejects.set(edge.from, [edge.to]);
  }

  const kinds = path.map((id) => byId.get(id)!.kind);
  const firstImplement = kinds.indexOf('implement');
  const firstWork = kinds.findIndex((kind) => WORK_KINDS.has(kind));
  const lastImplement = kinds.lastIndexOf('implement');
  let precedingWork: string | undefined;
  errors.push(...jobOrderProblems(def));

  for (const [index, id] of path.entries()) {
    const node = byId.get(id)!;
    if (node.kind === 'write' || node.kind === 'implement') precedingWork = id;
    if (node.kind === 'write' && node.write?.plan && lastImplement <= index) {
      addError('plan_without_implement', 'A plan must precede an implementation.', id);
    }
    const targets = rejects.get(id) ?? [];
    if (node.kind !== 'review' && node.kind !== 'approve') {
      if (targets.length) addError('reject_not_allowed', 'Only review and approval can have reject edges.', id);
      continue;
    }

    const reworkTo = node.kind === 'review' ? node.review?.reworkTo : node.approve?.reworkTo;
    if (node.kind === 'review') {
      if (node.review?.target === 'diff') {
        if (firstImplement === -1 || firstImplement >= index) {
          addError('review_without_implement', 'A review of the changes must follow an implementation.', id);
        }
      } else if (firstWork === -1 || firstWork >= index) {
        addError('review_without_work', 'A review must follow a chat, a document or an implementation.', id);
      }
      if (reworkTo === undefined && targets.length === 0) continue;
      if (typeof reworkTo !== 'string' || isBlank(reworkTo)) {
        addError('missing_field', 'review.reworkTo is required.', id);
      }
    } else if (reworkTo === undefined && targets.length === 0) {
      if (precedingWork === undefined || !canReworkTo(def, id, precedingWork)) {
        addError('missing_field', 'Approval needs a reject target or a preceding write or implementation.', id);
      } else {
        node.approve = { reworkTo: precedingWork };
        edges.push({ from: id, to: precedingWork, kind: 'reject' });
      }
      continue;
    }

    if (targets.length > 1) {
      addError('bad_reject', 'A node can have at most one reject edge.', id);
      continue;
    }
    const [target] = targets;
    if (target !== undefined) {
      if (!canReworkTo(def, id, target) || !WORK_KINDS.has(byId.get(target)!.kind)) {
        addError('bad_reject', `Invalid reject target ${target} for ${node.kind}.`, id);
      }
    }
    if (reworkTo !== target) addError('reject_mismatch', 'reworkTo must match the reject edge.', id);
  }

  return errors.length ? { ok: false, errors } : { ok: true, def: { ...def, nodes, edges, ...(conductor && { conductor }) } };
}
