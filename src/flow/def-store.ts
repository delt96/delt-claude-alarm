import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSafeId, parseJsonText } from '../shared/control-protocol.js';
import { isRecord } from '../shared/usage-limits.js';
import { acceptEntries, checkRunnable, checkStoredEntry, isStoredEdge, isStoredNode } from './catalog.js';
import { validateDefinition, type DefinitionError } from './definition.js';
import { FlowError } from './errors.js';
import type { FlowPolicy } from './policy.js';
import { PRESETS } from './presets.js';
import { isBlank } from './text.js';
import type { Edge, StepNode } from './types.js';

export const NO_FILE_HASH = 'none';

export type RawDefinitions = { hash: string; entries: unknown[] | null; problem?: string };

export function hashBytes(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

type RawText = RawDefinitions & { text?: string };
type FileBytes = { hash: string; bytes: Buffer } | { hash: string; bytes?: undefined; problem?: string };

function readFileBytes(file: string): FileBytes {
  try {
    const bytes = fs.readFileSync(file);
    return { hash: hashBytes(bytes), bytes };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // No problem here: callers tell a missing file (first save may create it) from a broken one by this.
    if (code === 'ENOENT') return { hash: NO_FILE_HASH };
    // The hash here is only a marker and repeats for the same error; callers must refuse on `problem` before comparing hashes.
    return { hash: `${UNREADABLE_PREFIX}${code ?? 'unknown'}`, problem: `Could not read definitions file (${code ?? 'unknown error'}).` };
  }
}

function readRawText(file: string): RawText {
  const read = readFileBytes(file);
  if (read.bytes === undefined) return { hash: read.hash, entries: null, ...(read.problem !== undefined && { problem: read.problem }) };
  const { hash, bytes } = read;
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
  return { hash, entries, text };
}

const UNREADABLE_PREFIX = 'unreadable:';

export function readRaw(file: string): RawDefinitions {
  const { text: _text, ...raw } = readRawText(file);
  return raw;
}

export type EditableDefinitions = { hash: string; defs: unknown[]; problems: string[] };

// `defs` are the untouched file entries (no policy defaults filled in) for the ids loadDefinitions accepts,
// so the editor saves back only what the user wrote.
// Decoded leniently like loadDefinitions (invalid bytes become U+FFFD) so the list matches the flows the hub runs;
// saving still decodes strictly and refuses such a file, so these replaced characters are never written back.
export function readEditable(file: string): EditableDefinitions {
  const read = readFileBytes(file);
  if (read.bytes === undefined) return { hash: read.hash, defs: [], problems: read.problem === undefined ? [] : [read.problem] };
  const entries = parseJsonText(read.bytes.toString('utf8'));
  if (!Array.isArray(entries)) return { hash: read.hash, defs: [], problems: ['Definitions file must contain a JSON array.'] };
  const { indexes, errors } = acceptEntries(entries);
  const lossy = indexes.filter((index) => hasNonFiniteNumber(entries[index]))
    .map((index) => lossyProblem((entries[index] as { id: string }).id));
  return { hash: read.hash, defs: indexes.map((index) => entries[index]), problems: [...errors, ...lossy] };
}

const lossyProblem = (id: string) =>
  `Definition "${id}" has a number JSON cannot hold (such as 1e400); it cannot be edited here until the file is fixed by hand.`;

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

export class InvalidDefinitionError extends Error {
  constructor(readonly errors: DefinitionError[]) {
    super('Definition is invalid.');
    this.name = 'InvalidDefinitionError';
  }
}

export type SaveInput = { id?: string; name: unknown; nodes: unknown; edges: unknown; baseHash: string };
export type SaveResult = { id: string; hash: string; warnings: FlowWarnings };
// Without a policy there is nothing to check combos against, so warnings come back empty; the hub passes its policy.
export type StoreDeps = {
  rename?: (from: string, to: string) => void;
  policy?: FlowPolicy;
  lockWaitMs?: number;
  afterTempWrite?: () => void;
};

export const NOT_ARRAY_MESSAGE = '정의 파일이 올바른 JSON 배열이 아님 — 손으로 고친 뒤 다시 시도';
export const FILE_BUSY_MESSAGE = '파일이 사용 중 — 잠시 뒤 다시 시도';
const STALE_MESSAGE = '다른 곳에서 정의 파일이 바뀜 — 다시 불러온 뒤 시도';
const LOSSY_MESSAGE = '정의에 JSON으로 다시 쓸 수 없는 숫자(1e400 등)가 있음 — 파일을 손으로 고친 뒤 다시 시도';
const PRESET_MESSAGE = '프리셋은 고치거나 지울 수 없음';
export const DUPLICATE_ID_MESSAGE = '같은 id의 정의가 파일에 여러 개 있음 — 지우면 다른 정의가 그 id로 나타나므로 파일을 손으로 고친 뒤 다시 시도';

function stuckLockMessage(lock: string, pid: number): string {
  return `정의 파일 잠금이 오래 풀리지 않음(${lock}, PID ${pid}) — 그 프로세스가 허브가 아니면 잠금 파일을 지운 뒤 다시 시도`;
}

function stuckGuardMessage(guard: string): string {
  return `정의 파일 잠금 정리 중 끝난 프로세스의 파일이 남음(${guard}) — 저장 중인 허브가 없으면 이 파일을 지운 뒤 다시 시도`;
}

type Span = { start: number; end: number };
type ArrayLayout = { open: number; close: number; items: Span[] };

const isJsonSpace = (char: string | undefined): boolean => char === ' ' || char === '\t' || char === '\n' || char === '\r';

// Only called on text that JSON.parse already accepted as an array, so the scan does not re-check syntax.
function scanArray(text: string): ArrayLayout {
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (isJsonSpace(text[pos])) pos++;
  const open = pos++;
  const items: Span[] = [];
  for (;;) {
    while (isJsonSpace(text[pos])) pos++;
    if (text[pos] === ']') return { open, close: pos, items };
    const start = pos;
    let depth = 0;
    while (depth > 0 || (text[pos] !== ',' && text[pos] !== ']')) {
      const char = text[pos];
      if (char === '"') {
        pos++;
        while (text[pos] !== '"') pos += text[pos] === '\\' ? 2 : 1;
      } else if (char === '{' || char === '[') depth++;
      else if (char === '}' || char === ']') depth--;
      pos++;
    }
    let end = pos;
    while (isJsonSpace(text[end - 1])) end--;
    items.push({ start, end });
    if (text[pos] === ',') pos++;
  }
}

function lineIndent(text: string, at: number): string {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const before = text.slice(lineStart, at);
  return /^[ \t]*$/.test(before) ? before : '';
}

function entryText(entry: StoredEntry, indent: string): string {
  return JSON.stringify(entry, null, 2).replaceAll('\n', `\n${indent}`);
}

// Edits splice the original text so every other entry keeps its exact bytes (formatting, odd numbers, duplicate keys).
function replaceItem(text: string, layout: ArrayLayout, index: number, entry: StoredEntry): string {
  const { start, end } = layout.items[index];
  return text.slice(0, start) + entryText(entry, lineIndent(text, start)) + text.slice(end);
}

function appendItem(text: string, layout: ArrayLayout, entry: StoredEntry): string {
  const last = layout.items.at(-1);
  if (!last) return `${text.slice(0, layout.open + 1)}\n  ${entryText(entry, '  ')}\n${text.slice(layout.close)}`;
  const indent = lineIndent(text, last.start) || '  ';
  return `${text.slice(0, last.end)},\n${indent}${entryText(entry, indent)}${text.slice(last.end)}`;
}

function removeItem(text: string, layout: ArrayLayout, index: number): string {
  const { items } = layout;
  if (items.length === 1) return text.slice(0, layout.open + 1) + text.slice(layout.close);
  if (index < items.length - 1) return text.slice(0, items[index].start) + text.slice(items[index + 1].start);
  return text.slice(0, items[index - 1].end) + text.slice(items[index].end);
}

type LoadedFile = { text: string; entries: unknown[] };

function loadForWrite(file: string, baseHash: string): LoadedFile {
  const raw = readRawText(file);
  if (raw.problem !== undefined) throw new FlowError('conflict', NOT_ARRAY_MESSAGE);
  if (raw.hash !== baseHash) throw new FlowError('conflict', STALE_MESSAGE);
  if (raw.text === undefined || raw.entries === null) return { text: '[]\n', entries: [] };
  return { text: raw.text, entries: raw.entries };
}

function entryId(entry: unknown): string | undefined {
  return isRecord(entry) && typeof entry.id === 'string' ? entry.id : undefined;
}

// Only the entry loadDefinitions shows (the first valid one with this id) is a target; a broken entry
// with the same id earlier in the file must stay untouched.
function targetIndex(entries: unknown[], id: string): number {
  const index = isSafeId(id) ? entries.findIndex((entry, at) => entryId(entry) === id && checkStoredEntry(entry, at).ok) : -1;
  if (index < 0) throw new FlowError('not_found', `흐름이 없음: ${id}`);
  return index;
}

// Case-insensitive on purpose: a user flow saved by hand as "SDD" stays in the file but cannot be edited or deleted here.
function refusePreset(id: string): void {
  const lower = id.toLowerCase();
  if (PRESETS.some((preset) => preset.id.toLowerCase() === lower)) throw new FlowError('forbidden', PRESET_MESSAGE);
}

function writeAtomic(file: string, text: string, baseHash: string, deps: StoreDeps): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bytes = Buffer.from(text, 'utf8');
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx' });
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  deps.afterTempWrite?.();
  // An editor does not take our lock, so check again right before the rename: a change saved while the temp file
  // was written would otherwise be replaced and the save reported as done. Only the gap up to the rename remains.
  if (readFileBytes(file).hash !== baseHash) {
    fs.rmSync(tmp, { force: true });
    throw new FlowError('conflict', STALE_MESSAGE);
  }
  try {
    (deps.rename ?? fs.renameSync)(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    const code = (error as NodeJS.ErrnoException).code;
    // Windows reports a target held open by an editor or a virus scanner this way; retrying later usually works.
    if (code === 'EPERM' || code === 'EBUSY') throw new FlowError('conflict', FILE_BUSY_MESSAGE);
    throw error;
  }
  return hashBytes(bytes);
}

const LOCK_RETRY_MS = 25;
const DEFAULT_LOCK_WAIT_MS = 1000;
const STALE_LOCK_MS = 30_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

type LockState = { stale: true } | { stale: false; stuckPid?: number };

// A live holder is never taken over, however old its lock: a hub paused mid-save (debugger, sleep) would
// otherwise finish its rename after ours on the same base hash. Age only clears a lock without a readable pid,
// left by a crash between creating the file and writing the pid into it.
function lockState(lock: string): LockState {
  try {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    const old = Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS;
    if (!Number.isInteger(pid) || pid <= 0) return old ? { stale: true } : { stale: false };
    if (!processAlive(pid)) return { stale: true };
    return old ? { stale: false, stuckPid: pid } : { stale: false };
  } catch {
    // The holder released it between our create attempt and this read; the next attempt will tell.
    return { stale: false };
  }
}

function tryCreateLock(lock: string): boolean {
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  }
}

type Reclaim = { acquired: true } | { acquired: false; stuck?: string };

// Judging the lock stale, deleting it and creating ours happen under a second lock. Without it two hubs that both
// saw the same dead holder could each delete the lock the other had just made, and both would go on to write.
// A plain acquire stays a single atomic create (wx), so it can only win while the lock file is absent.
function reclaimStaleLock(lock: string, guard: string): Reclaim {
  if (!tryCreateLock(guard)) {
    const held = lockState(guard);
    // Never cleared automatically: a second reclaimer deleting it would reopen the race it closes.
    return held.stale ? { acquired: false, stuck: stuckGuardMessage(guard) } : { acquired: false };
  }
  try {
    const held = lockState(lock);
    if (!held.stale) {
      // A reused pid keeps a dead hub's lock looking alive; only a person can tell, so name the file to remove.
      return held.stuckPid === undefined ? { acquired: false } : { acquired: false, stuck: stuckLockMessage(lock, held.stuckPid) };
    }
    fs.rmSync(lock, { force: true });
    return { acquired: tryCreateLock(lock) };
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

// The hash check and the rename must not interleave with another hub or CLI process writing the same file,
// or two saves on the same base hash would both succeed and the later rename would drop the earlier change.
function withFileLock<T>(file: string, waitMs: number, work: () => T): T {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const guard = `${file}.reclaim.lock`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (tryCreateLock(lock)) break;
    const reclaim = reclaimStaleLock(lock, guard);
    if (reclaim.acquired) break;
    if (Date.now() >= deadline) throw new FlowError('conflict', reclaim.stuck ?? FILE_BUSY_MESSAGE);
    sleepSync(LOCK_RETRY_MS);
  }
  try {
    return work();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

export function saveDefinition(file: string, input: SaveInput, deps: StoreDeps = {}): SaveResult {
  if (input.id !== undefined) refusePreset(input.id);
  return withFileLock(file, deps.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS, () => saveLocked(file, input, deps));
}

function saveLocked(file: string, input: SaveInput, deps: StoreDeps): SaveResult {
  const loaded = loadForWrite(file, input.baseHash);
  const index = input.id === undefined ? -1 : targetIndex(loaded.entries, input.id);
  // JSON.parse reads 1e400 as Infinity and the editor gets it back as null; an overwrite would silently drop the stored value.
  if (index >= 0 && hasNonFiniteNumber(loaded.entries[index])) throw new FlowError('conflict', LOSSY_MESSAGE);
  const id = input.id ?? newFlowId(loaded.entries.flatMap((entry) => entryId(entry) ?? []));

  const prepared = prepareEntry({ id, name: input.name, nodes: input.nodes, edges: input.edges });
  if (!prepared.ok) throw new InvalidDefinitionError(prepared.errors);

  const layout = scanArray(loaded.text);
  if (layout.items.length !== loaded.entries.length) throw new Error('Definitions file layout does not match its entries.');
  const text = index < 0
    ? appendItem(loaded.text, layout, prepared.entry)
    : replaceItem(loaded.text, layout, index, prepared.entry);
  const hash = writeAtomic(file, text, input.baseHash, deps);
  return { id, hash, warnings: deps.policy ? warningsFor(prepared.entry, deps.policy) : {} };
}

export function deleteDefinition(file: string, id: string, baseHash: string, deps: StoreDeps = {}): SaveResult {
  refusePreset(id);
  return withFileLock(file, deps.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS, () => deleteLocked(file, id, baseHash, deps));
}

function deleteLocked(file: string, id: string, baseHash: string, deps: StoreDeps): SaveResult {
  const loaded = loadForWrite(file, baseHash);
  const index = targetIndex(loaded.entries, id);
  // loadDefinitions skips a later valid entry with the same id; removing the first would bring that one up under the deleted id.
  const shadowed = loaded.entries.some((entry, at) => at > index && entryId(entry) === id && checkStoredEntry(entry, at).ok);
  if (shadowed) throw new FlowError('conflict', DUPLICATE_ID_MESSAGE);
  const layout = scanArray(loaded.text);
  if (layout.items.length !== loaded.entries.length) throw new Error('Definitions file layout does not match its entries.');
  return { id, hash: writeAtomic(file, removeItem(loaded.text, layout, index), baseHash, deps), warnings: {} };
}
