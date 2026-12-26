import { execFile } from 'node:child_process';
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

export function parseAgyUsage(output: unknown, now: number): AgentLimits | null {
  if (!isRecord(output) || output.status !== 'SUCCESS') return null;
  const data = isRecord(output.command) && isRecord(output.command.data) ? output.command.data : null;
  const groups = groupsOf(data?.groups, 'name', (b) =>
    typeof b.id === 'string' ? { id: b.id, window: b.window, remaining: b.remaining_fraction, resetTime: b.reset_time } : null);
  return groups ? limitsOf(groups, now) : null;
}

// agy starts its MCP servers for these commands too. With the mark ours stays off the dashboard, as in the calls of a routine.
export const execFileText = (file: string, args: string[], timeoutMs: number): Promise<string> =>
  new Promise((resolve, reject) => {
    const env = { ...process.env, CLAUDE_ALARM_AGY_RUN: 'flow' };
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024, env }, (err, stdout) => {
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
