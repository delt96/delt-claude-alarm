import fs from 'node:fs';
import { isSafeId, parseJsonText } from '../shared/control-protocol.js';
import { isRecord } from '../shared/usage-limits.js';
import { stepName, validateDefinition, type DefinitionError } from './definition.js';
import type { FlowPolicy } from './policy.js';
import { PRESETS } from './presets.js';
import { roleLists, toStoredShape } from './roles.js';
import { isBlank } from './text.js';
import type { Assignee, ConductorSetup, Edge, FlowDefinition, StepKind, StepNode } from './types.js';

const stepKinds: ReadonlySet<string> = new Set<StepKind>(['chat', 'write', 'implement', 'review', 'approve', 'report', 'job']);
const optionalString = (value: unknown): boolean => value === undefined || typeof value === 'string';
const optionalNumber = (value: unknown): boolean => value === undefined || typeof value === 'number';

const optionalBoolean = (value: unknown): boolean => value === undefined || typeof value === 'boolean';
const optionalArray = (value: unknown, item: (value: unknown) => boolean): boolean =>
  value === undefined || (Array.isArray(value) && value.every(item));

function isStoredRoleList(value: unknown): boolean {
  return Array.isArray(value) && value.every((role) => isRecord(role) && typeof role.ai === 'string'
    && optionalString(role.model) && optionalString(role.effort));
}

function isStoredCondition(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.kind === 'mark') return typeof value.word === 'string';
  return typeof value.kind === 'string' && typeof value.op === 'string' && typeof value.value === 'number';
}

const isStoredWhen = (value: unknown): boolean =>
  Array.isArray(value) && value.every((group) => Array.isArray(group) && group.every(isStoredCondition));

function isStoredTaskReview(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value.reviewers) || !value.reviewers.every(isStoredRoleList)) return false;
  const fixRound = (round: unknown) => isRecord(round) && typeof round.upTo === 'number'
    && (round.by === 'same' || round.by === 'tierUp' || isStoredRoleList(round.by));
  return optionalNumber(value.maxRework) && optionalArray(value.fixRounds, fixRound)
    && (value.recheck === undefined || isStoredRoleList(value.recheck));
}

function isStoredTiers(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value.order) || !value.order.every((name) => typeof name === 'string')) return false;
  const rule = (item: unknown) => isRecord(item) && typeof item.tier === 'string' && isStoredWhen(item.when);
  return Array.isArray(value.rules) && value.rules.every(rule) && typeof value.rest === 'string'
    && isRecord(value.roles) && Object.values(value.roles).every(isStoredRoleList);
}

function isStoredLoop(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.goal)) return false;
  const { goal } = value;
  const goodGoal = goal.from === 'artifact' || (goal.from === undefined && typeof goal.text === 'string');
  return goodGoal && optionalString(value.command) && (value.judge === undefined || isStoredRoleList(value.judge))
    && optionalNumber(value.maxRounds);
}

function isStoredReview(value: unknown): boolean {
  return isRecord(value) && optionalString(value.reworkTo) && optionalNumber(value.maxRework)
    && (value.target === undefined || value.target === 'artifact' || value.target === 'diff')
    && optionalArray(value.more, isStoredRoleList);
}

function isStoredImplement(implement: unknown): boolean {
  if (!isRecord(implement)) return false;
  if (implement.mode !== 'sequential' && implement.mode !== 'parallel' && implement.mode !== 'loop') return false;
  if (!optionalNumber(implement.maxParallel) || !optionalNumber(implement.askLimit)) return false;
  const { reviewEach, taskReview, tiers, fixAll, helpers, askable, loop } = implement;
  if (reviewEach !== undefined && !(isRecord(reviewEach) && typeof reviewEach.ai === 'string'
    && optionalString(reviewEach.model) && optionalString(reviewEach.effort) && optionalNumber(reviewEach.maxRework))) return false;
  const helper = (item: unknown) => isRecord(item) && isStoredWhen(item.when) && isStoredRoleList(item.roles) && typeof item.task === 'string';
  const ask = (item: unknown) => isRecord(item) && typeof item.name === 'string' && isStoredRoleList(item.roles) && typeof item.about === 'string';
  // toStoredShape carries unknown reviewEach keys into taskReview, so the converted value must pass the same check.
  const review = taskReview !== undefined || reviewEach === undefined
    ? taskReview
    : toStoredShape({ implement } as unknown as StepNode).implement?.taskReview;
  return (review === undefined || isStoredTaskReview(review))
    && (tiers === undefined || isStoredTiers(tiers))
    && (fixAll === undefined || isStoredRoleList(fixAll))
    && optionalArray(helpers, helper)
    && optionalArray(askable, ask)
    && (loop === undefined || isStoredLoop(loop));
}

// Check the JSON shape before passing it to the graph validator, which expects typed nodes and edges.
export function isStoredNode(value: unknown): value is StepNode {
  if (!isRecord(value)) return false;
  const { id, kind, label, phase, x, y, ai, model, effort, roles, instruction, onFail, write, implement, chat, review, approve, job } = value;
  if (!isSafeId(id) || typeof kind !== 'string' || !stepKinds.has(kind) || typeof label !== 'string'
    || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (!optionalString(phase) || !optionalString(ai) || !optionalString(model) || !optionalString(effort)
    || !optionalString(instruction)) return false;
  if (roles !== undefined && !isStoredRoleList(roles)) return false;
  if (onFail !== undefined) {
    if (!isRecord(onFail)) return false;
    if (onFail.mode !== 'ask' && onFail.mode !== 'skip' && (onFail.mode !== 'retry' || typeof onFail.times !== 'number')) return false;
  }
  if (write !== undefined && (!isRecord(write) || typeof write.plan !== 'boolean')) return false;
  if (chat !== undefined && (!isRecord(chat) || !optionalBoolean(chat.aiStarts))) return false;
  if (review !== undefined && !isStoredReview(review)) return false;
  if (approve !== undefined && (!isRecord(approve) || !optionalString(approve.reworkTo))) return false;
  if (job !== undefined && (!isRecord(job) || typeof job.push !== 'boolean')) return false;
  return implement === undefined || isStoredImplement(implement);
}

export function isStoredConductor(value: unknown): value is ConductorSetup {
  return isRecord(value) && isStoredRoleList(value.roles) && optionalBoolean(value.autoProceed);
}

export function isStoredEdge(value: unknown): value is Edge {
  return isRecord(value) && isSafeId(value.from) && isSafeId(value.to) && (value.kind === 'next' || value.kind === 'reject');
}

export type StoredEntryCheck = { ok: true; def: FlowDefinition } | { ok: false; error: string };

// The one acceptance rule for a file entry; def-store picks its edit target with it, so both must stay in step.
export function checkStoredEntry(entry: unknown, index: number): StoredEntryCheck {
  const id = isRecord(entry) && isSafeId(entry.id) ? entry.id : undefined;
  const label = id === undefined ? `Definition at index ${index}` : `Definition "${id}"`;
  if (PRESETS.some((preset) => preset.id === id)) return { ok: false, error: `${label} uses a preset id.` };
  if (!isRecord(entry) || id === undefined || typeof entry.name !== 'string' || isBlank(entry.name)
    || !Array.isArray(entry.nodes) || !entry.nodes.every(isStoredNode)
    || !Array.isArray(entry.edges) || !entry.edges.every(isStoredEdge)
    || (entry.conductor !== undefined && !isStoredConductor(entry.conductor))) {
    return { ok: false, error: `${label} has invalid fields.` };
  }
  const { conductor } = entry;
  const def: FlowDefinition = {
    ...entry, id, name: entry.name, nodes: entry.nodes, edges: entry.edges, preset: false, ...(conductor !== undefined && { conductor }),
  };
  const result = validateDefinition(def, { mode: 'template' });
  if (!result.ok) return { ok: false, error: `${label} is invalid. ${result.errors.map(({ message }) => message).join(' ')}` };
  return { ok: true, def: result.def };
}

export function loadDefinitions(file: string): { defs: FlowDefinition[]; errors: string[] } {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { defs: [], errors: code === 'ENOENT' ? [] : [`Could not read definitions file (${code ?? 'unknown error'}).`] };
  }
  const entries = parseJsonText(text);
  if (!Array.isArray(entries)) return { defs: [], errors: ['Definitions file must contain a JSON array.'] };
  const { defs, errors } = acceptEntries(entries);
  return { defs, errors };
}

// The editor lists the raw entries at `indexes`, so it must accept exactly what loadDefinitions accepts.
export function acceptEntries(entries: unknown[]): { defs: FlowDefinition[]; indexes: number[]; errors: string[] } {
  const defs: FlowDefinition[] = [];
  const indexes: number[] = [];
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const checked = checkStoredEntry(entry, index);
    if (!checked.ok) {
      errors.push(checked.error);
      continue;
    }
    if (ids.has(checked.def.id)) {
      errors.push(`Definition "${checked.def.id}" has a duplicate id.`);
      continue;
    }
    ids.add(checked.def.id);
    defs.push(checked.def);
    indexes.push(index);
  }
  return { defs, indexes, errors };
}

function fillDefaults(target: Assignee, policy: FlowPolicy): void {
  const { ai, model, effort } = target;
  if (ai === undefined) return;
  const missingModel = model === undefined || isBlank(model);
  const missingEffort = effort === undefined || isBlank(effort);
  if (!missingModel && !missingEffort) return;

  const matching = missingModel && missingEffort ? undefined : policy.combosFor(ai).find((combo) => (
    missingModel ? combo.effort === effort : combo.model === model
  ));
  const defaults = matching ?? policy.defaultsFor(ai);
  if (!defaults) return;
  if (missingModel) target.model = defaults.model;
  if (missingEffort) target.effort = defaults.effort;
}

export type RunnableIssue = DefinitionError;

function issueRole(lists: ReturnType<typeof roleLists>, message: string): Assignee | undefined {
  let best: { path: string; role: Assignee } | undefined;
  for (const { path, roles } of lists) {
    if (!message.startsWith(`${path}[`) || (best && best.path.length >= path.length)) continue;
    const index = /^(\d+)\]\./.exec(message.slice(path.length + 1))?.[1];
    if (index !== undefined) best = { path, role: roles[Number(index)] };
  }
  return best?.role;
}

export function checkRunnable(def: FlowDefinition, policy: FlowPolicy):
  { ok: true; def: FlowDefinition } | { ok: false; issues: RunnableIssue[]; def: FlowDefinition } {
  const candidate = structuredClone(def);
  // Fill only after conversion: for a legacy node nodeRoles builds a fresh list that would not reach the result.
  candidate.nodes = candidate.nodes.map(toStoredShape);
  const skipped = new Set(candidate.nodes.filter(({ kind }) => kind === 'approve' || kind === 'report').map(({ id }) => id));
  for (const { nodeId, roles } of roleLists(candidate)) {
    if (nodeId === undefined || !skipped.has(nodeId)) for (const role of roles) fillDefaults(role, policy);
  }
  const result = validateDefinition(candidate, {
    mode: 'runnable', comboAllowed: (ai, model, effort) => policy.comboAllowed(ai, model, effort),
  });
  if (result.ok) return result;

  const lists = roleLists(candidate);
  const issues: RunnableIssue[] = [];
  const labels = new Map(candidate.nodes.map((node) => [node.id, stepName(node)]));
  const seen = new Set<string>();
  for (const error of result.errors) {
    const { nodeId, message } = error;
    if (nodeId === undefined && !message.startsWith('conductor.')) {
      issues.push(error);
      continue;
    }
    const own = lists.filter((list) => list.nodeId === nodeId);
    const role = issueRole(own, message);
    const ai = role ? role.ai : own.find(({ path }) => path === 'roles' || path === 'conductor.roles')?.roles[0]?.ai;
    const head = `${nodeId === undefined ? 'Conductor' : `Node "${nodeId}"`}${ai ? ` (${ai})` : ''}. `;
    if (!role?.ai || (error.code !== 'combo_not_allowed' && policy.aiOn(role.ai))) {
      issues.push({ ...error, message: head + message });
      continue;
    }
    // An AI that is off has no defaults, so one role can fail on both model and effort; only the AI being off is the cause.
    const { ai: roleAi, model = '', effort = '' } = role;
    const reason = policy.comboProblem(roleAi, model, effort)!;
    const text = `${nodeId === undefined ? '지휘자' : `단계 "${labels.get(nodeId)}"`}(${roleAi}): ${reason}`;
    // Two steps may share a name, and each keeps its own warning.
    const key = JSON.stringify([nodeId, text]);
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push({ ...error, code: 'combo_not_allowed', message: text, combo: { ai: roleAi, model, effort, reason } });
  }
  return { ok: false, issues, def: candidate };
}

export function resolveDefinition(def: FlowDefinition, policy: FlowPolicy):
  { ok: true; def: FlowDefinition } | { ok: false; reasons: string[]; def?: FlowDefinition } {
  const result = checkRunnable(def, policy);
  if (result.ok) return result;
  return { ok: false, reasons: result.issues.map(({ message }) => message), def: result.def };
}

type CatalogEntry = {
  id: string;
  name: string;
  preset: boolean;
  available: boolean;
  reasons: string[];
  def: FlowDefinition;
};

export class FlowCatalog {
  constructor(private readonly deps: { policy: () => FlowPolicy; file: string }) {}

  list(): CatalogEntry[] {
    const policy = this.deps.policy();
    const { defs } = loadDefinitions(this.deps.file);
    return [...PRESETS, ...defs].map((def) => {
      const result = resolveDefinition(def, policy);
      return {
        id: def.id, name: def.name, preset: def.preset,
        available: result.ok,
        reasons: result.ok ? [] : result.reasons,
        def: result.def ?? structuredClone(def),
      };
    });
  }

  resolve(id: string): ReturnType<typeof resolveDefinition> {
    const def = PRESETS.find((preset) => preset.id === id) ?? loadDefinitions(this.deps.file).defs.find((saved) => saved.id === id);
    return def ? resolveDefinition(def, this.deps.policy()) : { ok: false, reasons: [`Unknown flow "${id}".`] };
  }

  problems(): string[] {
    return loadDefinitions(this.deps.file).errors;
  }
}
