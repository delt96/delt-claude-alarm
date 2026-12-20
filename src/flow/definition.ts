import { isSafeId } from '../shared/control-protocol.js';
import { isBlank } from './text.js';
import type { Ai, FlowDefinition, StepNode } from './types.js';

export type DefErrorCode =
  | 'duplicate_id' | 'unknown_endpoint' | 'no_start' | 'multiple_start' | 'no_end' | 'multiple_end'
  | 'orphan' | 'cycle' | 'branch' | 'merge' | 'reject_not_allowed' | 'bad_reject' | 'reject_mismatch'
  | 'review_without_implement' | 'plan_without_implement' | 'combo_not_allowed' | 'missing_field'
  | 'bad_value' | 'skip_not_allowed';

export type DefinitionError = { code: DefErrorCode; nodeId?: string; message: string };
type ValidationOptions = {
  mode: 'template' | 'runnable';
  comboAllowed?: (ai: Ai, model: string, effort: string) => boolean;
};
type AddError = (code: DefErrorCode, message: string, nodeId?: string) => void;
type NextLinks = Map<string, { incoming: number; outgoing: string[] }>;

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
  { ai, model, effort }: Pick<StepNode, 'ai' | 'model' | 'effort'>,
  nodeId: string,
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

function normalizeMaxRework(value: number | undefined, field: string, nodeId: string, addError: AddError): number {
  if (value === undefined) return 2;
  if (!Number.isInteger(value) || value < 0 || value > 5) {
    addError('bad_value', `${field} must be an integer from 0 to 5.`, nodeId);
  }
  return value;
}

function normalizeNode(node: StepNode, opts: ValidationOptions, addError: AddError): StepNode {
  const result = { ...node };
  if (node.kind === 'approve' || node.kind === 'report') {
    delete result.ai;
    delete result.model;
    delete result.effort;
  } else {
    validateCombo(node, node.id, opts, addError);
  }

  if (node.onFail?.mode === 'retry') {
    const { times } = node.onFail;
    if (!Number.isInteger(times) || times < 1 || times > 5) {
      addError('bad_value', 'onFail.times must be an integer from 1 to 5.', node.id);
    }
  }
  if (node.kind === 'approve' && node.onFail?.mode === 'skip') {
    addError('skip_not_allowed', 'Approval cannot be skipped on failure.', node.id);
  }

  if (node.kind === 'review' && node.review) {
    result.review = {
      ...node.review,
      maxRework: normalizeMaxRework(node.review.maxRework, 'review.maxRework', node.id, addError),
    };
  }
  if (node.kind === 'implement' && node.implement) {
    const { mode, maxParallel } = node.implement;
    if (mode !== 'sequential' && mode !== 'parallel') {
      addError('bad_value', 'implement.mode is invalid.', node.id);
    } else if (mode === 'sequential') {
      if (maxParallel !== undefined) addError('bad_value', 'implement.maxParallel is only for parallel mode.', node.id);
    } else {
      if (maxParallel !== undefined && (!Number.isInteger(maxParallel) || maxParallel < 2 || maxParallel > 5)) {
        addError('bad_value', 'implement.maxParallel must be an integer from 2 to 5.', node.id);
      }
      if (node.onFail?.mode === 'skip') {
        addError('skip_not_allowed', 'A parallel implementation cannot be skipped on failure.', node.id);
      }
      result.implement = { ...node.implement, maxParallel: maxParallel ?? 3 };
    }
    const { reviewEach } = node.implement;
    if (reviewEach) {
      validateCombo(reviewEach, node.id, opts, addError, 'reviewEach.');
      result.implement = {
        ...result.implement!,
        reviewEach: {
          ...reviewEach,
          maxRework: normalizeMaxRework(reviewEach.maxRework, 'reviewEach.maxRework', node.id, addError),
        },
      };
    }
  }
  return result;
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
  const edges = [...def.edges];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const rejects = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.kind !== 'reject') continue;
    const targets = rejects.get(edge.from);
    if (targets) targets.push(edge.to);
    else rejects.set(edge.from, [edge.to]);
  }

  const positions = new Map(path.map((id, index) => [id, index]));
  const kinds = path.map((id) => byId.get(id)!.kind);
  const firstImplement = kinds.indexOf('implement');
  const lastImplement = kinds.lastIndexOf('implement');
  let precedingWork: string | undefined;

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
      if (firstImplement === -1 || firstImplement >= index) {
        addError('review_without_implement', 'A review must follow an implementation.', id);
      }
      if (typeof reworkTo !== 'string' || isBlank(reworkTo)) {
        addError('missing_field', 'review.reworkTo is required.', id);
      }
    } else if (reworkTo === undefined && targets.length === 0) {
      if (precedingWork === undefined) {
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
      const targetKind = byId.get(target)!.kind;
      const allowedKind = targetKind === 'implement' || (node.kind === 'approve' && (targetKind === 'chat' || targetKind === 'write'));
      if (positions.get(target)! >= index || !allowedKind) {
        addError('bad_reject', `Invalid reject target ${target} for ${node.kind}.`, id);
      }
    }
    if (reworkTo !== target) addError('reject_mismatch', 'reworkTo must match the reject edge.', id);
  }

  return errors.length ? { ok: false, errors } : { ok: true, def: { ...def, nodes, edges } };
}
