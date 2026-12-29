import WebSocket from 'ws';
import { logger } from '../shared/logger.js';
import { currentToken, type TokenSource } from '../shared/config.js';
import { DEFAULT_HUB_HOST, DEFAULT_HUB_PORT, WS_PATH_CHANNEL } from '../shared/constants.js';
import type { ChannelMessage, SessionInfo, SessionStatus } from '../shared/types.js';

const MAX_QUEUED = 100;

type MessageType = ChannelMessage['type'];

const PERMISSION_TYPES: ReadonlySet<MessageType> = new Set<MessageType>(['permission_request', 'permission_delivery', 'permission_resolved']);

// Session state that a later report or the next registration replaces.
const STATE_TYPES: ReadonlySet<MessageType> = new Set<MessageType>(['status', 'context_tokens', 'session_control', 'workflows', 'peer_name']);

export class HubClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private messageHandlers: Array<(msg: ChannelMessage) => void> = [];
  private queue: ChannelMessage[] = [];
  private connected = false;
  private closed = false;
  private features: string[] | null = null;
  private featureWaiters = new Set<(features: string[]) => void>();
  private status: SessionStatus = 'idle';
  private lastAskedAt: number | undefined;

  constructor(
    private sessionId: string,
    private sessionName: string,
    private hubHost = DEFAULT_HUB_HOST,
    private hubPort = DEFAULT_HUB_PORT,
    private token?: TokenSource,
    private getPeerName: () => string | undefined = () => undefined,
    private getRegistration: () => Partial<SessionInfo> = () => ({}),
    private pingIntervalMs = 30_000,
  ) {}

  connect(): void {
    this.closed = false;
    this.stopWatch();
    const token = currentToken(this.token);
    const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : '';
    const url = `ws://${this.hubHost}:${this.hubPort}${WS_PATH_CHANNEL}${tokenQuery}`;
    logger.debug(`Connecting to hub at ${url}`);

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.on('open', () => {
        if (this.ws !== ws) return;
        logger.info('Connected to hub');
        this.connected = true;
        this.watch(ws);

        this.write(ws, this.registration());

        // Flush queued messages
        for (const msg of this.queue) {
          this.write(ws, msg);
        }
        this.queue = [];
      });

      ws.on('message', (data) => {
        if (this.ws !== ws) return;
        try {
          const msg = JSON.parse(data.toString()) as ChannelMessage;
          if (msg.type === 'hub_info') this.learnFeatures(msg.features);
          this.followStatus(msg);
          for (const handler of this.messageHandlers) {
            handler(msg);
          }
        } catch (err) {
          logger.warn('Failed to parse hub message:', err);
        }
      });

      ws.on('close', () => {
        if (this.ws !== ws) return;
        logger.info('Disconnected from hub');
        this.stopWatch();
        this.connected = false;
        this.features = null;
        if (!this.closed) this.scheduleReconnect();
      });

      ws.on('error', (err) => {
        if (this.ws !== ws) return;
        logger.debug(`Hub connection error: ${err.message}`);
        this.connected = false;
      });
    } catch {
      logger.debug('Failed to connect to hub, will retry');
      this.scheduleReconnect();
    }
  }

  send(msg: ChannelMessage): 'sent' | 'queued' | 'dropped' {
    this.followStatus(msg);
    if (this.startsWait(msg)) this.lastAskedAt = Date.now();
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      this.write(this.ws, msg);
      return 'sent';
    }
    if (this.queue.length >= MAX_QUEUED && !this.makeRoom(msg)) {
      logger.debug('Hub not connected and the queue is full, message dropped');
      return 'dropped';
    }
    this.queue.push(msg);
    logger.debug('Hub not connected, message queued');
    return 'queued';
  }

  onMessage(handler: (msg: ChannelMessage) => void): void {
    this.messageHandlers.push(handler);
  }

  isConnected(): boolean {
    return this.connected && this.ws?.readyState === WebSocket.OPEN;
  }

  supports(feature: string): boolean {
    return this.features?.includes(feature) ?? false;
  }

  // An older hub sends no hub_info at all, so only the timeout can tell it apart from a slow one.
  waitForSupport(feature: string, ms: number): Promise<boolean> {
    if (this.features) return Promise.resolve(this.features.includes(feature));
    return new Promise((resolve) => {
      const settle = (ok: boolean) => {
        clearTimeout(timer);
        this.featureWaiters.delete(onInfo);
        resolve(ok);
      };
      const onInfo = (features: string[]) => settle(features.includes(feature));
      const timer = setTimeout(() => settle(false), ms);
      this.featureWaiters.add(onInfo);
    });
  }

  disconnect(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopWatch();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.connected = false;
    this.features = null;
  }

  // When this session last asked the user something, or said it waits for them.
  askedAt(): number | undefined {
    return this.lastAskedAt;
  }

  // For an answer the hub cannot be told about: a queued question or status would start the wait again there.
  endWaiting(): void {
    this.resumeWork();
    this.queue = this.queue.filter((msg) => !this.startsWait(msg));
  }

  private resumeWork(): void {
    if (this.status === 'waiting_input') this.status = 'working';
  }

  private startsWait(msg: ChannelMessage): boolean {
    if (msg.type === 'question') return msg.sessionId === this.sessionId;
    return msg.type === 'status' && msg.sessionId === this.sessionId && msg.status === 'waiting_input';
  }

  // The hub ends a wait on the same messages; registering an older status would bring the wait back.
  private followStatus(msg: ChannelMessage): void {
    if (!('sessionId' in msg) || msg.sessionId !== this.sessionId) return;
    switch (msg.type) {
      case 'status':
        this.status = msg.status;
        break;
      case 'message_to_session':
      case 'image_to_session':
      case 'terminal_prompt':
        this.resumeWork();
        break;
      case 'question_delivery':
        if (msg.ok) this.resumeWork();
        break;
    }
  }

  private learnFeatures(features: unknown): void {
    this.features = Array.isArray(features) ? features.filter((f): f is string => typeof f === 'string') : [];
    for (const waiter of [...this.featureWaiters]) waiter(this.features);
  }

  reregister(): void {
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      this.write(this.ws, this.registration());
    }
  }

  // The socket is passed in because a failure can be reported after a new connection has replaced it.
  private write(ws: WebSocket, msg: ChannelMessage): void {
    ws.send(JSON.stringify(msg), (err) => {
      if (!err) return;
      logger.warn(`Failed to send ${msg.type} to the hub: ${err.message}`);
      ws.terminate();
    });
  }

  // A half-open connection reports no error, so only silence gives it away.
  private watch(ws: WebSocket): void {
    this.stopWatch();
    let heard = true;
    const hear = () => { heard = true; };
    ws.on('message', hear);
    ws.on('ping', hear);
    ws.on('pong', hear);
    this.watchTimer = setInterval(() => {
      if (!heard) {
        logger.warn('The hub stopped answering, reconnecting');
        ws.terminate();
        return;
      }
      heard = false;
      ws.ping();
    }, this.pingIntervalMs);
    this.watchTimer.unref();
  }

  private stopWatch(): void {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
  }

  // The remaining messages keep their order: the hub must see a delivery before a new request with the same ID.
  private makeRoom(msg: ChannelMessage): boolean {
    if (!PERMISSION_TYPES.has(msg.type)) return false;
    let index = this.queue.findIndex((m) => STATE_TYPES.has(m.type));
    // The model was already told that a queued question is waiting for its answer.
    if (index < 0) index = this.queue.findIndex((m) => !PERMISSION_TYPES.has(m.type) && m.type !== 'question');
    if (index < 0) return false;
    const [removed] = this.queue.splice(index, 1);
    logger.debug(`The queue is full, ${removed.type} dropped for ${msg.type}`);
    return true;
  }

  private registration(): ChannelMessage {
    return {
      type: 'register',
      session: {
        id: this.sessionId,
        name: this.sessionName,
        status: this.status,
        connectedAt: Date.now(),
        lastActivity: Date.now(),
        cwd: process.cwd(),
        channelEnabled: true,
        peerName: this.getPeerName(),
        ...this.getRegistration(),
      },
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closed) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 5000);
  }
}
