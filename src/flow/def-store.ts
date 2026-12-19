import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { parseJsonText } from '../shared/control-protocol.js';
import { isRecord } from '../shared/usage-limits.js';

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
