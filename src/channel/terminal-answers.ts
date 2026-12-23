import type { ChannelMessage, PendingPermission } from '../shared/types.js';
import { claudeConfigDir, readSessionRecords } from './peer-name.js';

export const TERMINAL_ANSWERS_FEATURE = 'terminal_answers';
export const OPEN_REQUEST_POLL_MS = 500;

// With two prompts queued, the wait may break off for a moment between them.
const READS_TO_SETTLE = 2;

export interface SessionActivity {
  status?: string;
  promptedAt?: number;
}

// status and promptedAt are undocumented fields of Claude Code's session file (verified on 2.1.357):
// status is "waiting" while a prompt is on screen, promptedAt is when the user last typed a prompt.
export function readSessionActivity(env: NodeJS.ProcessEnv = process.env): SessionActivity | null {
  const socket = env.CLAUDE_CODE_MESSAGING_SOCKET;
  const id = env.CLAUDE_CODE_SESSION_ID;
  if (!socket && !id) return null;
  const records = readSessionRecords(claudeConfigDir(env))
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null);
  const own =
    (socket ? records.find((r) => r.messagingSocketPath === socket) : undefined) ??
    (id ? records.find((r) => r.sessionId === id) : undefined);
  if (!own) return null;
  const { status, promptedAt } = own;
  return {
    ...(typeof status === 'string' ? { status } : {}),
    ...(typeof promptedAt === 'number' ? { promptedAt } : {}),
  };
}

interface AnswersHub {
  supports(feature: string): boolean;
  send(msg: ChannelMessage): unknown;
  endWaiting?(): void;
}

// Claude Code does not tell the channel when the user answers in the terminal, so that is read from its session file.
export class TerminalAnswers {
  private readonly open = new Map<string, { request: PendingPermission; shown: boolean }>();
  private readonly unreported = new Set<string>();
  private readsNotWaiting = 0;
  private promptedAt: number | undefined;
  private deliveredSinceRead = false;

  constructor(
    private readonly hub: AnswersHub,
    private readonly sessionId: string,
  ) {}

  hasOpen(): boolean {
    return this.open.size > 0;
  }

  requested(request: PendingPermission): void {
    this.open.set(request.requestId, { request, shown: false });
    this.hub.send({ type: 'permission_request', ...request });
  }

  answered(requestId: string): void {
    this.open.delete(requestId);
  }

  // Hub messages leave promptedAt alone today; if a release counts them too, they must not pass for typing.
  delivered(): void {
    this.deliveredSinceRead = true;
  }

  observe(activity: SessionActivity | null): void {
    if (activity?.status !== undefined) this.readStatus(activity.status);
    if (activity?.promptedAt !== undefined) this.readPromptedAt(activity.promptedAt);
  }

  resend(): void {
    if (!this.hub.supports(TERMINAL_ANSWERS_FEATURE)) return;
    for (const requestId of this.unreported) this.report(requestId);
    this.unreported.clear();
    for (const { request } of this.open.values()) this.hub.send({ type: 'permission_request', ...request, restored: true });
  }

  private readStatus(status: string): void {
    if (status === 'waiting') {
      this.readsNotWaiting = 0;
      for (const entry of this.open.values()) entry.shown = true;
      return;
    }
    if (++this.readsNotWaiting < READS_TO_SETTLE) return;
    for (const [requestId, { shown }] of this.open) {
      if (!shown) continue;
      this.open.delete(requestId);
      if (this.hub.supports(TERMINAL_ANSWERS_FEATURE)) this.report(requestId);
      else this.unreported.add(requestId);
    }
  }

  private readPromptedAt(promptedAt: number): void {
    const typed = this.promptedAt !== undefined && promptedAt > this.promptedAt && !this.deliveredSinceRead;
    this.promptedAt = promptedAt;
    this.deliveredSinceRead = false;
    if (!typed) return;
    if (this.hub.supports(TERMINAL_ANSWERS_FEATURE)) this.hub.send({ type: 'terminal_prompt', sessionId: this.sessionId });
    else this.hub.endWaiting?.();
  }

  private report(requestId: string): void {
    this.hub.send({ type: 'permission_resolved', sessionId: this.sessionId, requestId, state: 'resolved' });
  }
}
