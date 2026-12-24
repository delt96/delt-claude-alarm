import fs from 'node:fs';
import path from 'node:path';

export type JsonObjectRead = { ok: true; value: Record<string, unknown> | undefined } | { ok: false };

export function readJsonObject(file: string): JsonObjectRead {
  if (!fs.existsSync(file)) return { ok: true, value: undefined };
  try {
    const text = fs.readFileSync(file, 'utf8');
    const value: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? { ok: true, value: value as Record<string, unknown> } : { ok: false };
  } catch {
    return { ok: false };
  }
}

export interface RenameDeps { rename?: (from: string, to: string) => void; wait?: (ms: number) => void }

// On Windows a virus scanner or indexer that has the file open makes the rename fail for a moment.
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_DELAYS_MS = [10, 25, 50, 100, 200];

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetry(from: string, to: string, { rename = fs.renameSync, wait = sleepSync }: RenameDeps): void {
  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      if (attempt === RETRY_DELAYS_MS.length || !BUSY_CODES.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      wait(RETRY_DELAYS_MS[attempt]);
    }
  }
}

export function writeJsonAtomic(file: string, value: unknown, space?: number, mode?: number, deps: RenameDeps = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, space) + (space ? '\n' : ''), { mode });
    renameWithRetry(tmp, file, deps);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch { /* Whatever holds the file must not hide why the save failed. */ }
    throw err;
  }
}
