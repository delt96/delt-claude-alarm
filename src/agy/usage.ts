import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logger } from '../shared/logger.js';
import { clampPercent, isRecord, toEpochMs } from '../shared/usage-limits.js';
import type { AgentLimits, LimitWindow } from '../shared/types.js';
import { agyCommand } from './command.js';

interface Bucket { id: string; window: unknown; remaining: unknown; resetTime: unknown }
interface Group { name: unknown; buckets: Bucket[] }

function limitsOf(groups: Group[], now: number): AgentLimits | null {
  const gemini = groups.find((g) => g.buckets.some((b) => b.id.startsWith('gemini-')))
    ?? groups.find((g) => g.name === 'Gemini Models');
  if (!gemini) return null;
  const windowOf = (name: string): LimitWindow | undefined => {
    for (const b of gemini.buckets) {
      if (b.window === name && typeof b.remaining === 'number' && Number.isFinite(b.remaining)) {
        return { usedPercent: clampPercent((1 - b.remaining) * 100), resetsAt: toEpochMs(b.resetTime) };
      }
    }
    return undefined;
  };
  const fiveHour = windowOf('5h');
  const sevenDay = windowOf('weekly');
  if (!fiveHour && !sevenDay) return null;
  return { ...(fiveHour && { fiveHour }), ...(sevenDay && { sevenDay }), updatedAt: now };
}

function groupsOf(raw: unknown, nameKey: string, bucketOf: (b: Record<string, unknown>) => Bucket | null): Group[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter((g) => isRecord(g) && Array.isArray(g.buckets)).map((g: Record<string, unknown>) => ({
    name: g[nameKey],
    buckets: (g.buckets as unknown[]).flatMap((b) => {
      const bucket = isRecord(b) ? bucketOf(b) : null;
      return bucket ? [bucket] : [];
    }),
  }));
}

// `agy usage --json` and the language server name the same fields differently.
export function parseAgyUsage(output: unknown, now: number): AgentLimits | null {
  if (!isRecord(output) || output.status !== 'SUCCESS') return null;
  const data = isRecord(output.command) && isRecord(output.command.data) ? output.command.data : null;
  const groups = groupsOf(data?.groups, 'name', (b) =>
    typeof b.id === 'string' ? { id: b.id, window: b.window, remaining: b.remaining_fraction, resetTime: b.reset_time } : null);
  return groups ? limitsOf(groups, now) : null;
}

export function parseQuotaSummary(body: unknown, now: number): AgentLimits | null {
  const response = isRecord(body) && isRecord(body.response) ? body.response : null;
  const groups = groupsOf(response?.groups, 'displayName', (b) =>
    typeof b.bucketId === 'string' ? { id: b.bucketId, window: b.window, remaining: b.remainingFraction, resetTime: b.resetTime } : null);
  return groups ? limitsOf(groups, now) : null;
}

const execFileText = (file: string, args: string[], timeoutMs: number): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });

export async function readAgyLimits(
  opts: {
    command?: string;
    timeoutMs?: number;
    now?: () => number;
    exec?: (file: string, args: string[], timeoutMs: number) => Promise<string>;
  } = {},
): Promise<AgentLimits | null> {
  try {
    const run = opts.exec ?? execFileText;
    const text = await run(opts.command ?? agyCommand(), ['usage', '--json'], opts.timeoutMs ?? 30_000);
    return parseAgyUsage(JSON.parse(text), (opts.now ?? Date.now)());
  } catch (err) {
    logger.debug(`agy usage failed: ${(err as Error).message}`);
    return null;
  }
}

// agy writes one file per running process into this folder; the language server API behind it is internal to agy.
const QUOTA_PATH = '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';

type Post = (url: string, headers: Record<string, string>, timeoutMs: number) => Promise<unknown>;

const postJson: Post = async (url, headers, timeoutMs) => {
  const res = await fetch(url, { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface OpenAgy { pid: number; port: number; token: string; mtimeMs: number }

function openAgys(dir: string, alive: (pid: number) => boolean): OpenAgy[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: OpenAgy[] = [];
  for (const name of names) {
    try {
      const file = path.join(dir, name);
      const info: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (!isRecord(info)) continue;
      const { pid, httpPort: port, csrfToken: token } = info;
      if (typeof pid !== 'number' || typeof port !== 'number' || port <= 0 || typeof token !== 'string' || !token) continue;
      if (!alive(pid)) continue;
      out.push({ pid, port, token, mtimeMs: fs.statSync(file).mtimeMs });
    } catch {
      continue;
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export async function readOpenAgyLimits(
  opts: {
    dir?: string;
    now?: () => number;
    timeoutMs?: number;
    post?: Post;
    alive?: (pid: number) => boolean;
  } = {},
): Promise<AgentLimits | null> {
  const dir = opts.dir ?? path.join(os.homedir(), '.gemini', 'antigravity-cli', 'daemon');
  const post = opts.post ?? postJson;
  for (const agy of openAgys(dir, opts.alive ?? isAlive)) {
    try {
      const body = await post(`http://127.0.0.1:${agy.port}${QUOTA_PATH}`, {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': agy.token,
      }, opts.timeoutMs ?? 5_000);
      const limits = parseQuotaSummary(body, (opts.now ?? Date.now)());
      if (limits) return limits;
    } catch (err) {
      logger.debug(`agy quota read failed (pid ${agy.pid}): ${(err as Error).message}`);
    }
  }
  return null;
}

export async function readGeminiLimitsNow(
  opts: { open?: () => Promise<AgentLimits | null>; cli?: () => Promise<AgentLimits | null> } = {},
): Promise<AgentLimits | null> {
  return (await (opts.open ?? readOpenAgyLimits)()) ?? (await (opts.cli ?? readAgyLimits)());
}
