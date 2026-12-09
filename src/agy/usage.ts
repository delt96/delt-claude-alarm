import { execFile } from 'node:child_process';
import { logger } from '../shared/logger.js';
import { clampPercent, isRecord, toEpochMs } from '../shared/usage-limits.js';
import type { AgentLimits, LimitWindow } from '../shared/types.js';
import { agyCommand } from './command.js';

interface Bucket { id: string; window: unknown; remaining: unknown; resetTime: unknown }

function bucketsOf(group: unknown): Bucket[] | null {
  if (!isRecord(group) || !Array.isArray(group.buckets)) return null;
  const out: Bucket[] = [];
  for (const b of group.buckets) {
    if (!isRecord(b) || typeof b.id !== 'string') continue;
    out.push({ id: b.id, window: b.window, remaining: b.remaining_fraction, resetTime: b.reset_time });
  }
  return out;
}

function findGeminiGroup(groups: unknown[]): Bucket[] | null {
  const byId = groups.map(bucketsOf).find((g) => g?.some((b) => b.id.startsWith('gemini-')));
  if (byId) return byId;
  const named = groups.find((g) => isRecord(g) && g.name === 'Gemini Models');
  return named ? bucketsOf(named) : null;
}

export function parseAgyUsage(output: unknown, now: number): AgentLimits | null {
  if (!isRecord(output) || output.status !== 'SUCCESS') return null;
  const data = isRecord(output.command) && isRecord(output.command.data) ? output.command.data : null;
  if (!data || !Array.isArray(data.groups)) return null;
  const group = findGeminiGroup(data.groups);
  if (!group) return null;
  const windowOf = (name: string): LimitWindow | undefined => {
    for (const b of group) {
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
