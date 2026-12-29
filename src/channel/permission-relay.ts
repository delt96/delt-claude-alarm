import { logger } from '../shared/logger.js';
import type { ChannelMessage } from '../shared/types.js';

const RESENT_CONFIRMATIONS = 50;

export interface RawPermissionRequest {
  request_id: string;
  tool_name: string;
  description?: unknown;
  input_preview?: unknown;
}

export interface NormalizedPermissionRequest extends RawPermissionRequest {
  description: string;
  input_preview: string;
}

const asText = (value: unknown): string =>
  value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);

export function normalizePermissionRequest(params: RawPermissionRequest): NormalizedPermissionRequest {
  return { ...params, description: asText(params.description), input_preview: asText(params.input_preview) };
}

export type PermissionVerdict = Extract<ChannelMessage, { type: 'permission_response' }>;

interface RelayTarget {
  notify(requestId: string, behavior: PermissionVerdict['behavior']): Promise<void>;
  answered(requestId: string): void;
  send(msg: ChannelMessage): unknown;
}

/** The verdicts of one request that are on their way or waiting for their turn. */
interface Line {
  last: Promise<void>;
  size: number;
  replaced: boolean;
}

export class PermissionRelay {
  // Request id to the attempt that got through first, in the order they did. An older hub names no attempt, so ask
  // has(), not get(). Never trimmed: a forgotten request would let an opposite verdict through to the session.
  private readonly delivered = new Map<string, string | undefined>();
  private readonly lines = new Map<string, Line>();

  constructor(
    private readonly sessionId: string,
    private readonly target: RelayTarget,
  ) {}

  /** Only for a request Claude Code has just made: one sent to the hub again keeps its first verdict. */
  requested(requestId: string): void {
    this.delivered.delete(requestId);
    const line = this.lines.get(requestId);
    if (!line) return;
    line.replaced = true;
    this.lines.delete(requestId);
  }

  /** Never rejects: the hub client does not wait for its message handlers. */
  async relayPermissionVerdict(msg: PermissionVerdict): Promise<void> {
    const { requestId } = msg;
    const line = this.lines.get(requestId) ?? { last: Promise.resolve(), size: 0, replaced: false };
    this.lines.set(requestId, line);
    line.size++;
    line.last = line.last
      .then(() => this.deliver(line, msg))
      .catch((err) => logger.warn(`Permission verdict [${requestId}]: failed after the session was told:`, err));
    await line.last;
    if (--line.size === 0 && this.lines.get(requestId) === line) this.lines.delete(requestId);
  }

  /** A confirmation lost with the connection would leave an answered request open at the hub. */
  resend(): void {
    const recent = [...this.delivered.keys()].slice(-RESENT_CONFIRMATIONS);
    if (recent.length) logger.info(`Permission confirmations sent again: ${recent.length}`);
    for (const requestId of recent) this.confirm(requestId);
  }

  private async deliver(line: Line, msg: PermissionVerdict): Promise<void> {
    const { requestId, behavior, attemptId } = msg;
    if (line.replaced) {
      logger.info(`Permission verdict [${requestId}]: ${behavior} dropped, a new request took the id`);
      return;
    }
    if (this.delivered.has(requestId)) {
      logger.info(`Permission verdict [${requestId}]: ${behavior} not passed on, the request already has its verdict`);
      this.confirm(requestId);
      return;
    }
    let failure: string | undefined;
    try {
      await this.target.notify(requestId, behavior);
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    if (line.replaced) {
      logger.info(`Permission verdict [${requestId}]: result of ${behavior} dropped, a new request took the id`);
      return;
    }
    if (failure !== undefined) {
      logger.warn(`Permission verdict [${requestId}]: ${behavior} not delivered: ${failure}`);
      this.target.send({ type: 'permission_delivery', sessionId: this.sessionId, requestId, ...(attemptId === undefined ? {} : { attemptId }), ok: false, reason: failure });
      return;
    }
    logger.info(`Permission verdict [${requestId}]: ${behavior} delivered`);
    this.delivered.set(requestId, attemptId);
    this.target.answered(requestId);
    this.confirm(requestId);
  }

  private confirm(requestId: string): void {
    const attemptId = this.delivered.get(requestId);
    this.target.send({ type: 'permission_delivery', sessionId: this.sessionId, requestId, ...(attemptId === undefined ? {} : { attemptId }), ok: true });
  }
}
