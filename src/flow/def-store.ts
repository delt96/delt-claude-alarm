import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { isSafeId, parseJsonText } from '../shared/control-protocol.js';
import { isRecord } from '../shared/usage-limits.js';
import { checkRunnable, isStoredEdge, isStoredNode } from './catalog.js';
import { validateDefinition, type DefinitionError } from './definition.js';
import type { FlowPolicy } from './policy.js';
import { PRESETS } from './presets.js';
import { isBlank } from './text.js';
import type { Edge, StepNode } from './types.js';

export const NO_FILE_HASH = 'none';

export type RawDefinitions = { hash: string; entries: unknown[] | null; problem?: string };

export function hashBytes(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function readRaw(file: string): RawDefinitions {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // No problem here: callers tell a missing file (first save may create it) from a broken one by this.
    if (code === 'ENOENT') return { hash: NO_FILE_HASH, entries: null };
    // The hash here is only a marker and repeats for the same error; callers must refuse on `problem` before comparing hashes.
    return { hash: `unreadable:${code ?? 'unknown'}`, entries: null, problem: `Could not read definitions file (${code ?? 'unknown error'}).` };
  }
  const hash = hashBytes(bytes);
  let text: string;
  try {
    // Buffer.toString would turn invalid bytes into U+FFFD and a later save would write them back changed.
    // ignoreBOM keeps the BOM for parseJsonText to strip, so a doubled BOM still fails like it does in loadDefinitions.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { hash, entries: null, problem: 'Definitions file is not valid UTF-8.' };
  }
  const entries = parseJsonText(text);
  if (!Array.isArray(entries)) return { hash, entries: null, problem: 'Definitions file must contain a JSON array.' };
  return { hash, entries };
}

type KeyTree = { readonly [key: string]: KeyTree | null };

const nodeKeys: KeyTree = {
  id: null, kind: null, label: null, x: null, y: null, ai: null, model: null, effort: null, instruction: null,
  onFail: { mode: null, times: null },
  write: { plan: null },
  implement: { mode: null, reviewEach: { ai: null, model: null, effort: null, maxRework: null } },
  review: { reworkTo: null, maxRework: null },
  approve: { reworkTo: null },
};

function collectUnknown(value: Record<string, unknown>, allowed: KeyTree, prefix: string, out: string[]): void {
  for (const [key, child] of Object.entries(value)) {
    if (!Object.hasOwn(allowed, key)) {
      out.push(`${prefix}${key}`);
      continue;
    }
    const nested = allowed[key];
    if (nested && isRecord(child)) collectUnknown(child, nested, `${prefix}${key}.`, out);
  }
}

export function unknownKeys(node: unknown): string[] {
  const out: string[] = [];
  if (isRecord(node)) collectUnknown(node, nodeKeys, '', out);
  return out;
}

export type StoredEntry = { id: string; name: string; nodes: StepNode[]; edges: Edge[] };
export type EntryInput = { id: string; name: unknown; nodes: unknown; edges: unknown };
export type FlowWarnings = Record<string, DefinitionError[]>;
export const FLOW_WARNING_KEY = '_flow';

// JSON writes Infinity and NaN as null, so a saved node would read back changed or be rejected by the loader.
// Unchecked fields (onFail.times outside retry, for one) can hold arrays, so those are walked too.
function hasNonFiniteNumber(value: unknown): boolean {
  if (typeof value === 'number') return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some(hasNonFiniteNumber);
  return isRecord(value) && Object.values(value).some(hasNonFiniteNumber);
}

// The sent reworkTo is replaced from the reject edge later, so its shape (or absence) must not fail the node.
function withoutSentTargets(node: unknown): unknown {
  if (!isRecord(node)) return node;
  if (node.kind === 'review' && (node.review === undefined || isRecord(node.review))) {
    return { ...node, review: { ...node.review, reworkTo: '' } };
  }
  if (node.kind === 'approve' && isRecord(node.approve)) {
    const { reworkTo: _sent, ...approve } = node.approve;
    return { ...node, approve };
  }
  return node;
}

// Case-sensitive like loadDefinitions, so an existing user flow such as "SDD" can still be saved again.
function isPresetId(id: string): boolean {
  return PRESETS.some((preset) => preset.id === id);
}

function shapeErrors({ id, name, nodes, edges }: EntryInput): DefinitionError[] {
  const errors: DefinitionError[] = [];
  if (!isSafeId(id)) errors.push({ code: 'bad_value', message: 'Flow id is invalid.' });
  else if (isPresetId(id)) errors.push({ code: 'bad_value', message: 'Flow id is a preset id.' });
  if (typeof name !== 'string' || isBlank(name)) errors.push({ code: 'missing_field', message: 'name is required.' });
  if (!Array.isArray(nodes)) errors.push({ code: 'bad_value', message: 'nodes must be an array.' });
  else {
    for (const [index, node] of nodes.entries()) {
      const nodeId = isRecord(node) && typeof node.id === 'string' ? node.id : undefined;
      const label = nodeId === undefined ? `Node at index ${index}` : `Node "${nodeId}"`;
      const unknown = unknownKeys(node);
      let message: string | undefined;
      if (unknown.length) message = `${label} has unknown keys: ${unknown.join(', ')}.`;
      else {
        const checked = withoutSentTargets(node);
        if (!isStoredNode(checked) || hasNonFiniteNumber(checked)) message = `${label} has invalid fields.`;
      }
      if (message !== undefined) errors.push(nodeId === undefined ? { code: 'bad_value', message } : { code: 'bad_value', message, nodeId });
    }
  }
  if (!Array.isArray(edges)) errors.push({ code: 'bad_value', message: 'edges must be an array.' });
  else {
    for (const [index, edge] of edges.entries()) {
      if (!isStoredEdge(edge)) errors.push({ code: 'bad_value', message: `Edge at index ${index} is invalid.` });
    }
  }
  return errors;
}

function dropEmpty<T extends object>(target: T, keys: Array<keyof T>): void {
  for (const key of keys) {
    if (target[key] === '') delete target[key];
  }
}

// The reject edge is the only source of a rework target; whatever reworkTo the client sent is overwritten.
function applyRejectTargets(nodes: StepNode[], edges: Edge[]): void {
  const targets = new Map<string, string>();
  for (const { from, to, kind } of edges) {
    if (kind === 'reject' && !targets.has(from)) targets.set(from, to);
  }
  for (const node of nodes) {
    const target = targets.get(node.id);
    if (node.kind === 'review') {
      // An empty target makes validateDefinition report missing_field on this node.
      node.review = { ...node.review, reworkTo: target ?? '' };
    } else if (node.kind === 'approve') {
      if (target !== undefined) node.approve = { ...node.approve, reworkTo: target };
      else if (node.approve) {
        delete node.approve.reworkTo;
        if (Object.keys(node.approve).length === 0) delete node.approve;
      }
    }
  }
}

export function prepareEntry(input: EntryInput):
  { ok: true; entry: StoredEntry } | { ok: false; errors: DefinitionError[] } {
  const errors = shapeErrors(input);
  if (errors.length) return { ok: false, errors };

  const nodes = structuredClone(input.nodes as StepNode[]);
  const edges = structuredClone(input.edges as Edge[]);
  for (const node of nodes) {
    dropEmpty(node, ['model', 'effort', 'instruction']);
    if (node.implement?.reviewEach) dropEmpty(node.implement.reviewEach, ['model', 'effort']);
  }
  applyRejectTargets(nodes, edges);

  const entry: StoredEntry = { id: input.id, name: input.name as string, nodes, edges };
  // validateDefinition fills defaults (maxRework, approve targets) into its result; only the input is stored.
  const result = validateDefinition({ ...structuredClone(entry), preset: false }, { mode: 'template' });
  return result.ok ? { ok: true, entry } : { ok: false, errors: result.errors };
}

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const ID_ATTEMPTS = 100;

export function newFlowId(existing: Iterable<string>, random: (size: number) => Uint8Array = randomBytes): string {
  const taken = new Set([...existing, ...PRESETS.map(({ id }) => id)].map((id) => id.toLowerCase()));
  for (let attempt = 0; attempt < ID_ATTEMPTS; attempt++) {
    const id = `flow-${Array.from(random(8), (byte) => ID_CHARS[byte % ID_CHARS.length]).join('')}`;
    if (!taken.has(id)) return id;
  }
  throw new Error('Could not generate a unique flow id.');
}

export function warningsFor(entry: StoredEntry, policy: FlowPolicy): FlowWarnings {
  const result = checkRunnable({ ...entry, preset: false }, policy);
  if (result.ok) return {};
  // Node ids like "constructor" or "__proto__" are safe ids; a plain object lookup would hit the prototype.
  const grouped = new Map<string, DefinitionError[]>();
  for (const issue of result.issues) {
    const key = issue.nodeId ?? FLOW_WARNING_KEY;
    const list = grouped.get(key);
    if (list) list.push(issue);
    else grouped.set(key, [issue]);
  }
  return Object.fromEntries(grouped);
}
