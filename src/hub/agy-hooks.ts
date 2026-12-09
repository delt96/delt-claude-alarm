import type { SessionInfo } from '../shared/types.js';

export type AgyHookEvent = 'SessionStart' | 'PreInvocation' | 'Stop';

export interface AgyHookReport {
  event: AgyHookEvent;
  conversationId: string;
  cwd?: string;
  fullyIdle?: boolean;
  error?: string;
  agyPid?: number;
}

const EVENTS: readonly string[] = ['SessionStart', 'PreInvocation', 'Stop'];
const MAX_BINDINGS = 500;
const MAX_ERROR_NOTICE = 300;

export function readAgyHookReport(body: unknown): AgyHookReport | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.event !== 'string' || !EVENTS.includes(b.event)) return null;
  if (typeof b.conversationId !== 'string' || !/^[\w-]{1,200}$/.test(b.conversationId)) return null;
  const report: AgyHookReport = { event: b.event as AgyHookEvent, conversationId: b.conversationId };
  if (typeof b.cwd === 'string' && b.cwd.length <= 4096) report.cwd = b.cwd;
  if (typeof b.fullyIdle === 'boolean') report.fullyIdle = b.fullyIdle;
  if (typeof b.error === 'string') report.error = b.error.slice(0, 2000);
  if (typeof b.agyPid === 'number' && Number.isSafeInteger(b.agyPid) && b.agyPid > 0) report.agyPid = b.agyPid;
  return report;
}

export type AgyRoute = { sessionId: string } | { needPid: true } | { unknown: true };

export class AgyConversations {
  private bound = new Map<string, string>();
  // Remembered so a PID that matched no session yet is not looked up again for every later event.
  private unmatchedPids = new Map<string, number>();

  route(report: AgyHookReport, sessions: SessionInfo[]): AgyRoute {
    const agy = sessions.filter((s) => s.agentKind === 'agy');
    const known = this.bound.get(report.conversationId);
    if (known !== undefined && agy.some((s) => s.id === known)) return { sessionId: known };
    if (known !== undefined) this.bound.delete(report.conversationId);
    const pid = report.agyPid ?? this.unmatchedPids.get(report.conversationId);
    if (pid === undefined) return { needPid: true };
    const matches = agy.filter((s) => s.agyPid === pid);
    if (matches.length !== 1) {
      this.unmatchedPids.delete(report.conversationId);
      this.unmatchedPids.set(report.conversationId, pid);
      this.trim(this.unmatchedPids);
      return { unknown: true };
    }
    this.unmatchedPids.delete(report.conversationId);
    this.bound.set(report.conversationId, matches[0].id);
    this.trim(this.bound);
    return { sessionId: matches[0].id };
  }

  private trim(map: Map<string, unknown>): void {
    while (map.size > MAX_BINDINGS) map.delete(map.keys().next().value as string);
  }

  forget(sessionId: string): void {
    for (const [conversationId, id] of this.bound) {
      if (id === sessionId) this.bound.delete(conversationId);
    }
  }
}

export function agyHookEffect(report: AgyHookReport): { status?: 'working' | 'idle'; error?: string } {
  if (report.event === 'PreInvocation') return { status: 'working' };
  if (report.event !== 'Stop') return {};
  const effect: { status?: 'idle'; error?: string } = {};
  if (report.fullyIdle === true) effect.status = 'idle';
  const line = report.error?.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (line) effect.error = line.slice(0, MAX_ERROR_NOTICE);
  return effect;
}
