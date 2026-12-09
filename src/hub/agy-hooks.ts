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

  route(report: AgyHookReport, sessions: SessionInfo[]): AgyRoute {
    const agy = sessions.filter((s) => s.agentKind === 'agy');
    const known = this.bound.get(report.conversationId);
    if (known !== undefined && agy.some((s) => s.id === known)) return { sessionId: known };
    if (known !== undefined) this.bound.delete(report.conversationId);
    if (report.agyPid === undefined) return { needPid: true };
    const matches = agy.filter((s) => s.agyPid === report.agyPid);
    if (matches.length !== 1) return { unknown: true };
    this.bound.set(report.conversationId, matches[0].id);
    while (this.bound.size > MAX_BINDINGS) this.bound.delete(this.bound.keys().next().value as string);
    return { sessionId: matches[0].id };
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
