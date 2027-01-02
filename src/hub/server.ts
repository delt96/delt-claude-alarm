import http from 'node:http';
import type { Duplex } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { logger } from '../shared/logger.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  CONFIG_DIR,
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  WS_PATH_CHANNEL,
  WS_PATH_DASHBOARD,
  WS_PATH_CODEX,
  UPLOADS_DIR,
  HUB_FEATURES,
  FEATURE_SETTINGS,
  FLOW_CARDS_FEATURE,
  FLOW_DIR,
  FLOW_FEATURE,
  FLOW_PHOTOS_FEATURE,
  FLOW_QUESTIONS_FEATURE,
  AGY_NO_MESSAGES,
} from '../shared/constants.js';
import { hubText } from '../shared/hub-text.js';
import { controlEndpoint, queryOwner } from '../codex/instance-lock.js';
import { codexInstalled } from '../codex/transport.js';
import { assetName, serveAsset } from './assets.js';
import { AgyConversations, agyHookEffect, readAgyHookReport, type AgyHookReport } from './agy-hooks.js';
import { SessionManager } from './session-manager.js';
import { Notifier } from './notifier.js';
import { SentMessages } from './sent-messages.js';
import { TelegramBot } from './telegram.js';
import { TelegramRulings } from './telegram-rulings.js';
import { TelegramApprovals } from './telegram-approvals.js';
import { TelegramChats } from './telegram-chats.js';
import { CodexControl, codexCommandReader } from './codex-control.js';
import { CodexSupervisor, adapterEnv, resolveAdapterScript } from './codex-supervisor.js';
import { ConfigFileError, loadConfig, loadConfigOrThrow, readConfigFile, updateConfig } from '../shared/config.js';
import { isRecord } from '../shared/usage-limits.js';
import { hubLanguage, readLanguageSetting, type Language, type LanguageSetting } from '../shared/language.js';
import { sessionLabel } from '../shared/session-label.js';
import { installCrashGuard, logStartup } from '../shared/crash-guard.js';
import type { ChannelMessage, AppConfig, SessionInfo, WebhookConfig, TelegramConfig, PermissionChoice, NotifyLevel, PendingPermission, PermissionVerdictResult, CodexAdapterInfo, CodexCall, CodexConfig, CodexLinkMessage, FlowConfigInput, MessageSource, QuestionAnswers, QuestionState, UsageLimits, AgentLimits } from '../shared/types.js';
import { readUsageLimits } from './usage-limits.js';
import { readAgyLimits } from '../agy/usage.js';
import { noticeText } from './flow-notices.js';
import { decisionResult, FlowManager, readFlowBody, sendFlowError, type FlowManagerOptions } from './flows.js';
import { FeatureSettings, type FeatureOptions } from './features.js';
import { permissionKey } from '../shared/permission-key.js';
import { normalizeQuestionRequest, questionSummary, readAnswers } from '../shared/questions.js';
import { QuestionBook } from './questions.js';
import { WorkflowBook, WorkflowSnapshots, workflowNotice } from './workflows.js';
import type { WorkflowEvent } from './workflows.js';
import { isEntryScript } from '../shared/entry.js';
import { hubUrlHost } from '../shared/hub-url.js';
import { isControlKind, isSafeId } from '../shared/control-protocol.js';
import {
  isAuthorized,
  isCookieOnlyAuth,
  isCrossOrigin,
  isDirectLoopback,
  isJsonRequest,
  isPhotoUpload,
  isSecureRequest,
  safeEqual,
  sessionCookieHeader,
} from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 10MB images arrive base64-encoded (~13.4MB) over the dashboard socket.
const MAX_WS_PAYLOAD = 16 * 1024 * 1024;

function validChoices(choices: unknown): PermissionChoice[] | undefined {
  if (!Array.isArray(choices)) return undefined;
  const valid = choices.filter((c): c is PermissionChoice => typeof c?.id === 'string' && typeof c?.label === 'string');
  return valid.length ? valid : undefined;
}

type CodexCallOutcome = { status: number; body: unknown };
// An open agy answers quota from a cache it refreshes only at start, and headless `agy -p` publishes no
// port at all, so Gemini usage is read with `agy usage` when agy hooks say work started, goes on or ended.
const GEMINI_MIN_GAP_MS = 5 * 60_000;

const ALREADY_ANSWERING = 'the request is already being answered';

interface PermissionAttempt {
  id: string;
  behavior: 'allow' | 'deny';
  source: MessageSource;
}

interface PermissionAttempts {
  sessionId: string;
  requestId: string;
  sending?: PermissionAttempt & { timer: ReturnType<typeof setTimeout>; dashboard?: WebSocket };
  failed: PermissionAttempt[];
}

// The same for a request that the channel sends again after a restart of the hub, so its notification still answers it.
const askIdOf = ({ toolName, description, inputPreview, timestamp }: PendingPermission): string =>
  createHash('sha256').update(JSON.stringify([toolName, description, inputPreview, timestamp])).digest('hex').slice(0, 16);

function requestIdsOn(sockets: WeakMap<WebSocket, Set<string>>, ws: WebSocket): Set<string> {
  let ids = sockets.get(ws);
  if (!ids) {
    ids = new Set();
    sockets.set(ws, ids);
  }
  return ids;
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

const isFlowRoute = (p: string) => p === '/api/flows' || p.startsWith('/api/flows/');
const isSettingsRoute = (p: string) => p.startsWith('/api/settings/');

export type HubFlowOptions = FlowManagerOptions & {
  isLocalRequest?: (req: http.IncomingMessage) => boolean;
};

// Dashboard files sit next to this module (dist) or in the source tree; the first existing one wins.
function dashboardDirs(): string[] {
  return [
    path.join(__dirname, '..', 'dashboard'),             // from dist/hub/
    path.join(__dirname, 'dashboard'),                   // from dist/ (bundled index.js)
    path.join(__dirname, '..', '..', 'src', 'dashboard'), // from dist/hub/ -> src/
    path.join(__dirname, '..', 'src', 'dashboard'),       // from dist/ -> src/
    path.join(process.cwd(), 'dist', 'dashboard'),        // from cwd
    path.join(process.cwd(), 'src', 'dashboard'),         // from cwd/src
  ];
}

export class HubServer {
  private httpServer: http.Server;
  private wssChannel: WebSocketServer;
  private wssDashboard: WebSocketServer;
  private sessions = new SessionManager();
  private notifier = new Notifier();
  private startTime = Date.now();

  // Map sessionId -> channel WebSocket
  private channelSockets = new Map<string, WebSocket>();
  // Track which channel connections are local
  private localChannels = new Set<string>();
  private agyConversations = new AgyConversations();
  // All connected dashboard WebSockets
  private dashboardSockets = new Set<WebSocket>();
  private dashboardSocketInfo = new Map<WebSocket, { isLocal: boolean; cookieOnly: boolean; language?: Language }>();
  private settingsSockets = new Set<WebSocket>();

  private telegramBot?: TelegramBot;
  private telegramConfig?: TelegramConfig;
  private routineMessages: SentMessages;
  private readonly rulings: TelegramRulings;
  private readonly approvals: TelegramApprovals;
  private readonly chats: TelegramChats;
  private heartbeatInterval?: ReturnType<typeof setInterval>;
  private channelAlive = new Map<string, boolean>(); // sessionId -> alive flag
  private socketOwners = new WeakMap<WebSocket, string>();
  // The open requests of Claude and Codex sessions. Only those of Codex carry their own choices; a response is forwarded
  // only in the mode of the request it answers.
  private permissions = new Map<string, PendingPermission>();
  // Requests answered over each channel connection. A second verdict or a resend can cross the answer on the way,
  // and must neither change what the dashboards show nor list the request again.
  private answeredPermissions = new WeakMap<WebSocket, Set<string>>();
  // Requests taken off the list with "already answered". The session may still be waiting on one, so it takes a verdict.
  private dismissedPermissions = new WeakMap<WebSocket, Set<string>>();
  // Verdicts handed to a channel that confirms them, kept until their request closes. One that seemed to fail may still
  // have reached the session, and the channel answers every later verdict with the id of the one that got there first.
  private permissionAttempts = new Map<string, PermissionAttempts>();
  private permissionAckTimeoutMs: number;
  private questions = new QuestionBook();
  private workflows = new WorkflowBook();
  private workflowSnapshots = new WeakMap<WebSocket, WorkflowSnapshots>();

  private host: string;
  private port: number;
  private token?: string;
  private languageSetting: LanguageSetting;
  private flowOptions: HubFlowOptions;
  private flowManager?: FlowManager;
  private readonly features: FeatureSettings;
  private readonly onShutdown?: () => void | Promise<void>;
  private readonly fixedDashboardDir?: string;
  private readonly codexSupervisor: CodexControl;
  private stopping?: Promise<void>;
  private wssCodex: WebSocketServer;
  private codexAdapters = new Map<string, { ws: WebSocket; info: CodexAdapterInfo }>();
  private codexAlive = new WeakMap<WebSocket, boolean>();
  private codexCallTimeoutMs: number;
  private codexCalls = new Map<string, { adapterId: string; settle: (outcome: CodexCallOutcome) => void }>();
  private readUsageLimits: () => Omit<UsageLimits, 'gemini'>;
  private readGeminiLimits: () => Promise<AgentLimits | null>;
  private geminiMinGapMs: number;
  private geminiLastReadAt = 0;
  private geminiLimits: AgentLimits | null = null;
  private geminiReading = false;
  private geminiPending = false;
  private usageLimitsIntervalMs: number;
  private usageLimitsTimer?: ReturnType<typeof setInterval>;
  private usageLimits: UsageLimits = { claude: null, codex: null, gemini: null };
  private usageLimitsKey = JSON.stringify(this.usageLimits);

  constructor(
    config?: Partial<AppConfig>,
    options: {
      codexCallTimeoutMs?: number;
      permissionAckTimeoutMs?: number;
      readUsageLimits?: () => Omit<UsageLimits, 'gemini'>;
      usageLimitsIntervalMs?: number;
      readGeminiLimits?: () => Promise<AgentLimits | null>;
      geminiMinGapMs?: number;
      flow?: HubFlowOptions;
      features?: FeatureOptions;
      onShutdown?: () => void | Promise<void>;
      dashboardDir?: string;
    } = {},
  ) {
    this.codexCallTimeoutMs = options.codexCallTimeoutMs ?? 60_000;
    this.permissionAckTimeoutMs = options.permissionAckTimeoutMs ?? 15_000;
    this.readUsageLimits = options.readUsageLimits ?? readUsageLimits;
    this.usageLimitsIntervalMs = options.usageLimitsIntervalMs ?? 30_000;
    this.readGeminiLimits = options.readGeminiLimits ?? (() => readAgyLimits());
    this.geminiMinGapMs = options.geminiMinGapMs ?? GEMINI_MIN_GAP_MS;
    this.host = config?.hub?.host ?? DEFAULT_HUB_HOST;
    this.port = config?.hub?.port ?? DEFAULT_HUB_PORT;
    this.token = config?.hub?.token;
    this.languageSetting = readLanguageSetting(config?.language);
    this.flowOptions = { aiInstalled: options.features?.aiInstalled, ...options.flow };
    const flowDir = this.flowOptions.dir ?? FLOW_DIR;
    this.routineMessages = new SentMessages(path.join(flowDir, 'telegram-messages.json'));
    // Read at each use: saving the settings replaces the bot, and routines can be turned off and on.
    const telegram = { bot: () => this.telegramBot, flow: () => this.flowManager, language: () => this.language() };
    this.rulings = new TelegramRulings(path.join(flowDir, 'telegram-rulings.json'), telegram);
    this.approvals = new TelegramApprovals(path.join(flowDir, 'telegram-approvals.json'), telegram);
    this.chats = new TelegramChats(path.join(flowDir, 'telegram-chats.json'), telegram);
    this.onShutdown = options.onShutdown;
    this.fixedDashboardDir = options.dashboardDir;
    if (config?.flow?.enabled === true) this.flowManager = this.makeFlowManager(config.flow);
    this.codexSupervisor = this.makeCodexControl(config?.codex, options.features);
    this.features = new FeatureSettings({
      codex: this.codexSupervisor,
      flow: () => this.flowManager,
      startFlow: (flow) => this.startFlow(flow),
      stopFlow: () => this.stopFlow(),
      flowConfigChanged: () => {
        this.flowManager?.configChanged();
        this.sendToLocalDashboards({ type: 'flow_config', pauseAt: this.flowManager?.currentPolicy().pauseAt() });
      },
      changed: () => this.featuresChanged(),
      stopping: () => this.stopping !== undefined,
    }, options.features);

    if (config?.notifications) {
      this.notifier.configure({
        desktop: config.notifications.desktop,
      });
    }
    if (config?.webhooks) {
      this.notifier.configure({ webhooks: config.webhooks });
    }
    const displayHost = hubUrlHost(this.host);
    this.notifier.configure({ dashboardUrl: `http://${displayHost}:${this.port}` });

    // Initialize Telegram bot if configured
    const fullConfig = loadConfig();
    if (fullConfig.telegram?.enabled && fullConfig.telegram.botToken && fullConfig.telegram.chatId) {
      this.initTelegram(fullConfig.telegram);
    }

    // HTTP Server
    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res));

    // WebSocket for channel servers
    this.wssChannel = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
    this.wssChannel.on('connection', (ws: WebSocket, req: http.IncomingMessage) => this.handleChannelConnection(ws, req));
    this.wssChannel.on('error', (err) => logger.warn(`Channel WebSocket server error: ${err.message}`));

    // WebSocket for dashboard
    this.wssDashboard = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
    this.wssDashboard.on('connection', (ws: WebSocket, req: http.IncomingMessage) => this.handleDashboardConnection(ws, req));
    this.wssDashboard.on('error', (err) => logger.warn(`Dashboard WebSocket server error: ${err.message}`));

    this.wssCodex = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
    this.wssCodex.on('connection', (ws: WebSocket, req: http.IncomingMessage) => this.handleCodexConnection(ws, req));
    this.wssCodex.on('error', (err) => logger.warn(`Codex WebSocket server error: ${err.message}`));

    // Route WebSocket upgrade requests
    this.httpServer.on('upgrade', (req, socket, head) => {
      // Once 'upgrade' has a listener the socket is ours; an unhandled 'error'
      // on it would take the whole process down.
      socket.on('error', (err) => logger.debug(`Upgrade socket error: ${err.message}`));

      const url = new URL(req.url ?? '/', 'http://hub');
      const pathname = url.pathname;

      if (isCrossOrigin(req)) {
        this.rejectUpgrade(socket, 403, 'Forbidden', pathname, req);
        return;
      }
      if (!this.authorized(req, true)) {
        this.rejectUpgrade(socket, 401, 'Unauthorized', pathname, req);
        return;
      }

      if (pathname === WS_PATH_CHANNEL) {
        this.wssChannel.handleUpgrade(req, socket, head, (ws) => {
          this.wssChannel.emit('connection', ws, req);
        });
      } else if (pathname === WS_PATH_DASHBOARD) {
        this.wssDashboard.handleUpgrade(req, socket, head, (ws) => {
          this.wssDashboard.emit('connection', ws, req);
        });
      } else if (pathname === WS_PATH_CODEX) {
        this.wssCodex.handleUpgrade(req, socket, head, (ws) => {
          this.wssCodex.emit('connection', ws, req);
        });
      } else {
        socket.destroy();
      }
    });
  }

  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onStartupError = (err: Error) => reject(err);
      this.httpServer.once('error', onStartupError);
      this.httpServer.listen(this.port, this.host, () => {
        // Past startup a rejected promise is a no-op, so errors must be logged instead
        this.httpServer.removeListener('error', onStartupError);
        this.httpServer.on('error', (err) => logger.error(`HTTP server error: ${err.message}`));
        const displayHost = hubUrlHost(this.host);
        logger.info(`Hub server listening on http://${displayHost}:${this.port}`);
        this.flowManager?.recover();
        this.cleanupUploads();
        this.startHeartbeat();
        this.startUsageLimits();
        this.codexSupervisor.start();
        resolve();
      });
    });
  }

  stop(): Promise<void> {
    // Every caller waits for flow state and the adapter before it can exit the process.
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      await this.flowManager?.stop();
      const adapterStopped = this.codexSupervisor.stop();
      const serverStopped = new Promise<void>((resolve) => {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        if (this.usageLimitsTimer) clearInterval(this.usageLimitsTimer);
        this.telegramBot?.stopPolling();
        for (const key of [...this.permissionAttempts.keys()]) this.forgetPermissionAttempts(key);

        for (const ws of this.channelSockets.values()) ws.terminate();
        for (const ws of this.dashboardSockets) ws.terminate();
        for (const { ws } of this.codexAdapters.values()) ws.terminate();
        this.channelSockets.clear();
        this.dashboardSockets.clear();

        this.wssChannel.close();
        this.wssDashboard.close();
        this.wssCodex.close();
        const deadline = setTimeout(() => {
          logger.warn('Force shutting down');
          this.httpServer.closeAllConnections?.();
          resolve();
        }, 3000);
        this.httpServer.close(() => {
          clearTimeout(deadline);
          logger.info('Hub server stopped');
          resolve();
        });
        this.httpServer.closeIdleConnections?.();
      });
      await Promise.all([serverStopped, adapterStopped]);
    })();
    return this.stopping;
  }

  // --- HTTP Handler ---

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://hub');

    if (isCrossOrigin(req)) {
      this.jsonResponse(res, 403, { error: 'Cross-origin request rejected' });
      return;
    }
    if (req.method === 'POST' && !isJsonRequest(req) && !isPhotoUpload(req, url.pathname)) {
      this.jsonResponse(res, 415, { error: 'Content-Type must be application/json' });
      return;
    }
    if (url.pathname === '/' && req.method === 'GET') {
      this.serveDashboard(req, res, url);
      return;
    }
    if (url.pathname.startsWith('/assets/') && req.method === 'GET') {
      const name = assetName(url.pathname);
      if (name) serveAsset(req, res, this.dashboardDir(), name);
      else this.jsonResponse(res, 404, { error: 'Not found' });
      return;
    }
    if (url.pathname === '/api/login' && req.method === 'POST') {
      this.handleLogin(req, res);
      return;
    }
    const tokenRequired = url.pathname === '/api/shutdown' || isFlowRoute(url.pathname) || isSettingsRoute(url.pathname);
    if ((tokenRequired && !this.token) || !this.authorized(req, false)) {
      this.jsonResponse(res, 401, { error: 'Unauthorized' });
      return;
    }
    if (isFlowRoute(url.pathname)) {
      this.handleFlowHttp(req, res, url);
      return;
    }
    if (isSettingsRoute(url.pathname)) {
      if (this.canConfigure(req)) void this.features.handleHttp(req, res, url.pathname);
      else this.jsonResponse(res, 403, { error: 'These settings can be changed only in a dashboard opened on the hub PC' });
      return;
    }

    // Route
    if (url.pathname === '/api/sessions' && req.method === 'GET') {
      this.jsonResponse(res, 200, { sessions: this.sessions.getAll() });
    } else if (url.pathname === '/api/shutdown' && req.method === 'POST' && this.isShutdownLocal(req)) {
      void this.handleShutdown(req, res);
    } else if (url.pathname === '/api/status' && req.method === 'GET') {
      this.jsonResponse(res, 200, {
        running: true,
        pid: process.pid,
        port: this.port,
        sessions: this.sessions.count(),
        uptime: Date.now() - this.startTime,
      });
    } else if (url.pathname === '/api/workflows' && req.method === 'GET') {
      this.jsonResponse(res, 200, { workflows: this.workflows.all(Date.now()) });
    } else if (url.pathname.startsWith('/api/sessions/') && req.method === 'DELETE') {
      const sessionId = url.pathname.slice('/api/sessions/'.length);
      const ws = this.channelSockets.get(sessionId);
      if (ws) { ws.terminate(); }
      const session = this.sessions.unregister(sessionId);
      this.channelSockets.delete(sessionId);
      this.localChannels.delete(sessionId);
      this.channelAlive.delete(sessionId);
      this.agyConversations.forget(sessionId);
      this.expirePermissions(sessionId);
      this.closeQuestions(sessionId, 'expired');
      if (session) {
        this.broadcastToDashboards({ type: 'session_disconnected', sessionId });
        this.stopWorkflows(sessionId);
        this.jsonResponse(res, 200, { ok: true });
      } else {
        this.jsonResponse(res, 404, { error: 'Session not found' });
      }
    } else if (url.pathname === '/api/send' && req.method === 'POST') {
      this.handleApiSend(req, res);
    } else if (url.pathname === '/api/agy/hook' && req.method === 'POST') {
      this.handleAgyHook(req, res);
    } else if (url.pathname === '/api/notify' && req.method === 'POST') {
      this.handleApiNotify(req, res);
    } else if (url.pathname === '/api/codex/folders' && req.method === 'GET') {
      this.handleCodexFolders(url, res);
    } else if (url.pathname === '/api/codex/threads' && req.method === 'POST') {
      this.handleCodexCreate(req, res);
    } else if (url.pathname === '/api/codex/threads/close' && req.method === 'POST') {
      this.handleCodexClose(req, res);
    } else if (url.pathname === '/api/language' && req.method === 'GET') {
      this.jsonResponse(res, 200, { language: this.languageSetting });
    } else if (url.pathname === '/api/language' && req.method === 'POST') {
      this.handleLanguageSave(req, res);
    } else if (url.pathname === '/api/webhooks' && req.method === 'GET') {
      this.withConfigFile(res, () => {
        this.jsonResponse(res, 200, { webhooks: readConfigFile().webhooks || [] });
      });
    } else if (url.pathname === '/api/webhooks' && req.method === 'POST') {
      this.handleWebhookSave(req, res);
    } else if (url.pathname === '/api/telegram' && req.method === 'GET') {
      this.withConfigFile(res, () => {
        const saved = readConfigFile().telegram;
        const tg = isRecord(saved) ? saved : { chatId: '', enabled: false };
        const botToken = typeof tg.botToken === 'string' ? tg.botToken : '';
        // Mask bot token for security
        this.jsonResponse(res, 200, {
          telegram: { ...tg, botToken: botToken ? `${botToken.slice(0, 8)}...` : '' },
        });
      });
    } else if (url.pathname === '/api/telegram' && req.method === 'POST') {
      this.handleTelegramSave(req, res);
    } else if (url.pathname === '/api/telegram/test' && req.method === 'POST') {
      this.handleTelegramTest(req, res);
    } else if (url.pathname === '/api/telegram/detect' && req.method === 'POST') {
      this.handleTelegramDetect(req, res);
    } else {
      this.jsonResponse(res, 404, { error: 'Not found' });
    }
  }

  private serveDashboard(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    const linkToken = url.searchParams.get('token');
    if (linkToken !== null && this.token && safeEqual(linkToken, this.token)) {
      res.writeHead(302, { Location: '/', 'Set-Cookie': sessionCookieHeader(this.token, isSecureRequest(req)) });
      res.end();
      return;
    }
    const dir = this.dashboardDir();
    logger.debug(`Dashboard folder: ${dir ?? 'not found'}`);
    const index = dir ? path.join(dir, 'index.html') : undefined;
    if (index && fs.existsSync(index)) {
      const html = fs.readFileSync(index, 'utf-8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><body><h1>claude-alarm</h1><p>Dashboard HTML not found. Reinstall the package.</p></body></html>');
  }

  private dashboardDir(): string | undefined {
    return this.fixedDashboardDir ?? dashboardDirs().find((d) => fs.existsSync(path.join(d, 'index.html')));
  }

  private isShutdownLocal(req: http.IncomingMessage): boolean {
    const { localAddress, remoteAddress } = req.socket;
    const bound = this.httpServer.address();
    return this.isFlowLocal(req) || (!this.isLocalRequest(req) && !!bound && typeof bound !== 'string'
      && bound.address === localAddress && localAddress === remoteAddress);
  }

  private isFlowLocal(req: http.IncomingMessage): boolean {
    return this.flowOptions.isLocalRequest ? this.flowOptions.isLocalRequest(req) : this.isLocalRequest(req);
  }

  private canConfigure(req: http.IncomingMessage): boolean {
    return this.isFlowLocal(req) && isCookieOnlyAuth(req, this.token) && isDirectLoopback(req);
  }

  private makeFlowManager(config: FlowConfigInput): FlowManager {
    return new FlowManager(config, {
      ...this.flowOptions,
      limits: this.flowOptions.limits ?? (async (ai, model) => {
        const readAt = Date.now();
        try {
          const limits = ai === 'gemini' ? await this.readGeminiLimits() : this.readUsageLimits()[ai];
          return { ai, model, readAt, limits };
        } catch (err) {
          return { ai, model, readAt, limits: null, error: err instanceof Error ? err.message : String(err) };
        }
      }),
      onChange: () => this.sendToLocalDashboards({ type: 'flow_config' }),
      onNotice: (notice) => {
        const { title, message, level } = noticeText(notice, this.language());
        void this.notifier.notifyWithSession(undefined, undefined, title, message, level);
        const { ruling, approval, taskId } = notice;
        // The ruling and approval messages take the place of the notice on Telegram. ruling.taskId only names a task done
        // in order: the stop of that one is the step's own.
        if (ruling) {
          const { runId, nodeId, visit } = ruling;
          void this.rulings.open({ runId, nodeId, visit, ...(taskId !== undefined && { taskId }) });
        } else if (approval) {
          void this.approvals.open(approval, { title, message });
        } else {
          void this.telegramBot?.sendRoutineNotice(title, message);
        }
      },
      onRun: (run) => {
        this.rulings.runChanged(run);
        this.approvals.runChanged(run);
        // Also without a bot: it notes the waits that began then, which are not sent later.
        this.chats.observe(run);
      },
      onRecovered: () => this.reconcileTelegram(),
    }, (msg) => this.sendToLocalDashboards(msg));
  }

  private startFlow(config: FlowConfigInput): void {
    const manager = this.makeFlowManager(config);
    this.flowManager = manager;
    manager.recover();
    this.resendDashboardInfo();
    this.sendToLocalDashboards(manager.snapshot());
    this.sendToLocalDashboards(manager.tokensMessage());
  }

  private async stopFlow(): Promise<void> {
    const manager = this.flowManager;
    this.flowManager = undefined;
    this.resendDashboardInfo();
    await manager?.stop();
  }

  private handleFlowHttp(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    if (this.flowManager && this.isFlowLocal(req) && url.pathname.startsWith('/api/flows/')) {
      void this.flowManager.handleHttp(req, res, url.pathname);
      return;
    }
    this.jsonResponse(res, 404, { error: 'Not found' });
  }

  private async handleShutdown(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      await readFlowBody(req, []);
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: true, pid: process.pid }), () => {
        void Promise.resolve().then(() => this.onShutdown ? this.onShutdown() : this.stop())
          .catch((err) => logger.error('Hub shutdown failed:', err));
      });
    } catch (err) {
      sendFlowError(res, err);
    }
  }

  private async handleLogin(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readBody(req) as { token?: unknown } | null;
    if (!this.token) {
      res.writeHead(204);
      res.end();
      return;
    }
    if (typeof body?.token !== 'string' || !safeEqual(body.token, this.token)) {
      this.jsonResponse(res, 401, { error: 'Unauthorized' });
      return;
    }
    res.writeHead(204, { 'Set-Cookie': sessionCookieHeader(this.token, isSecureRequest(req)) });
    res.end();
  }

  private async handleApiSend(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readBody(req);
    if (!body) { this.jsonResponse(res, 400, { error: 'Invalid JSON' }); return; }

    const { sessionId, content } = body as { sessionId?: string; content?: string };
    if (!sessionId || !content) {
      this.jsonResponse(res, 400, { error: 'sessionId and content are required' });
      return;
    }

    const ws = this.channelSockets.get(sessionId);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.jsonResponse(res, 404, { error: 'Session not connected' });
      return;
    }
    const refusal = this.agyRefusal(sessionId);
    if (refusal) {
      this.jsonResponse(res, 409, { error: refusal });
      return;
    }

    const msg: ChannelMessage = { type: 'message_to_session', sessionId, content, source: 'api' };
    ws.send(JSON.stringify(msg));
    this.answeredByMessage(sessionId);
    this.jsonResponse(res, 200, { ok: true });
  }

  private agyRefusal(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.agentKind === 'agy' ? AGY_NO_MESSAGES : undefined;
  }

  private async handleAgyHook(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const report = readAgyHookReport(await this.readBody(req));
    if (!report) { this.jsonResponse(res, 400, { error: 'Invalid agy hook report' }); return; }
    this.readGeminiOnHook(report);

    const route = this.agyConversations.route(report, this.sessions.getAll());
    if ('needPid' in route) { this.jsonResponse(res, 200, { needPid: true }); return; }
    if ('unknown' in route) { this.jsonResponse(res, 200, { ok: false }); return; }

    const { sessionId } = route;
    const effect = agyHookEffect(report);
    if (effect.status) {
      const updated = this.sessions.updateStatus(sessionId, effect.status);
      if (updated) this.broadcastToDashboards({ type: 'session_updated', session: updated });
    }
    if (effect.error) {
      const session = this.sessions.get(sessionId);
      const label = this.getSessionLabel(session);
      const message = effect.error;
      if (!session?.quietNotices) this.notifier.notifyWithSession(sessionId, label, `[${label}] ${hubText(this.language(), 'agyError')}`, message, 'warning');
      this.broadcastNotice(sessionId, 'warning', (language) => ({ title: hubText(language, 'agyError'), message }));
    }
    this.jsonResponse(res, 200, { ok: true });
  }

  private async handleApiNotify(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readBody(req);
    if (!body) { this.jsonResponse(res, 400, { error: 'Invalid JSON' }); return; }

    const { title, message, level } = body as { title?: string; message?: string; level?: string };
    if (!title || !message) {
      this.jsonResponse(res, 400, { error: 'title and message are required' });
      return;
    }

    await this.notifier.notify(title, message, (level as any) ?? 'info');
    this.jsonResponse(res, 200, { ok: true });
  }

  // --- Channel WebSocket ---

  private handleChannelConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const isLocal = this.isLocalRequest(req);
    logger.info(`Channel server connected (local: ${isLocal})`);

    // ws emits 'error' for protocol violations and socket failures; without a
    // listener Node rethrows it and kills the hub. 'close' still follows, so
    // session cleanup is handled there.
    ws.on('error', (err) => {
      logger.warn(`Channel WebSocket error: ${err.message}`);
      ws.terminate();
    });

    // Track pong responses for heartbeat
    ws.on('pong', () => {
      for (const [sessionId, sock] of this.channelSockets) {
        if (sock === ws) { this.channelAlive.set(sessionId, true); break; }
      }
    });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as ChannelMessage;
        this.handleChannelMessage(ws, isLocal, msg);
      } catch {
        logger.warn('Invalid message from channel');
      }
    });

    ws.on('close', () => {
      this.workflowSnapshots.delete(ws);
      // Find and remove the session for this socket
      for (const [sessionId, sock] of this.channelSockets) {
        if (sock === ws) {
          const session = this.sessions.unregister(sessionId);
          this.channelSockets.delete(sessionId);
          this.localChannels.delete(sessionId);
          this.channelAlive.delete(sessionId);
          this.agyConversations.forget(sessionId);
          this.expirePermissions(sessionId);
          this.closeQuestions(sessionId, 'expired');
          logger.info(`Channel disconnected: ${sessionId}`);
          this.broadcastToDashboards({
            type: 'session_disconnected',
            sessionId,
          });
          this.stopWorkflows(sessionId);
          break;
        }
      }
    });
  }

  private handleChannelMessage(ws: WebSocket, isLocal: boolean, msg: ChannelMessage): void {
    if (msg.type === 'register') {
      const id = msg.session.id;
      const owned = this.socketOwners.get(ws);
      if (owned && owned !== id) {
        logger.warn(`Rejected register for ${id}: connection already owns ${owned}`);
        return;
      }
      // A channel that reconnects after sleep or a network change reuses its id
      // while the hub may still see the old socket as open until the heartbeat
      // fires; the newest connection must win or the session is lost.
      const holder = this.channelSockets.get(id);
      if (holder && holder !== ws) {
        this.socketOwners.delete(holder);
        holder.terminate();
        // The old socket's close no longer matches this session, so an answer sent on it would stay "sending" for good.
        for (const q of this.questions.forSession(id)) {
          if (q.sending) this.finishQuestionDelivery(id, q.request.requestId, false, 'the session reconnected before it confirmed the answer');
        }
        // The answered ones stay behind: an answer lost with the old socket must be possible to give again.
        for (const requestId of this.dismissedOn(holder)) this.dismissedOn(ws).add(requestId);
        this.dismissedPermissions.delete(holder);
        for (const { sessionId, requestId, sending } of [...this.permissionAttempts.values()]) {
          if (sessionId === id && sending) this.failPermissionAttempt(id, requestId, sending.id, 'the session reconnected before it confirmed the answer');
        }
      }
      this.socketOwners.set(ws, id);
    } else if ('sessionId' in msg && this.socketOwners.get(ws) !== msg.sessionId) {
      return;
    }

    switch (msg.type) {
      case 'register': {
        const session = msg.session;
        session.isLocal = isLocal;
        const isReregister = !!this.sessions.get(session.id);
        const registered = this.sessions.register(session);
        this.channelSockets.set(session.id, ws);
        if (isLocal) this.localChannels.add(session.id);
        logger.info(`Session registered: ${session.id} (${session.name}, channel: ${session.channelEnabled ?? false}, peer: ${session.peerName ?? '-'})`);
        this.broadcastToDashboards({
          type: isReregister ? 'session_updated' : 'session_connected',
          session: registered,
        });
        this.sendHubInfo(ws);
        break;
      }

      case 'status': {
        const updated = this.sessions.updateStatus(msg.sessionId, msg.status);
        if (updated) {
          this.broadcastToDashboards({ type: 'session_updated', session: updated });
        }
        break;
      }

      case 'peer_name': {
        const updated = this.sessions.setPeerName(msg.sessionId, msg.peerName);
        if (updated) {
          logger.info(`Peer name for ${msg.sessionId}: ${msg.peerName ?? '-'}`);
          this.broadcastToDashboards({ type: 'session_updated', session: updated });
        }
        break;
      }

      case 'context_tokens': {
        const updated = this.sessions.setContextTokens(msg.sessionId, msg.tokens);
        if (updated) this.broadcastToDashboards({ type: 'session_updated', session: updated });
        break;
      }

      case 'session_control': {
        const updated = this.sessions.setControl(msg.sessionId, msg.control);
        if (updated) this.broadcastToDashboards({ type: 'session_updated', session: updated });
        break;
      }

      case 'workflows': {
        // The generic ownership check above only runs when the message has a sessionId key.
        if (typeof msg.sessionId !== 'string' || this.socketOwners.get(ws) !== msg.sessionId) break;
        const session = this.sessions.get(msg.sessionId);
        if (!session) break;
        let snapshots = this.workflowSnapshots.get(ws);
        if (!snapshots) {
          snapshots = new WorkflowSnapshots();
          this.workflowSnapshots.set(ws, snapshots);
        }
        const workflows = snapshots.receive(msg.workflows, msg.part);
        if (!workflows) break;
        const now = Date.now();
        const events = this.workflows.report(msg.sessionId, this.getSessionLabel(session), workflows, now);
        this.broadcastWorkflows(now);
        this.announceWorkflows(events);
        break;
      }

      case 'session_command_result': {
        if (!isSafeId(msg.requestId) || typeof msg.ok !== 'boolean') break;
        const reason = typeof msg.reason === 'string' ? { reason: msg.reason.slice(0, 500) } : {};
        this.broadcastToDashboards({ type: 'session_command_result', sessionId: msg.sessionId, requestId: msg.requestId, ok: msg.ok, ...reason });
        break;
      }

      case 'notify': {
        this.sessions.updateActivity(msg.sessionId);
        const notifySession = this.sessions.get(msg.sessionId);
        const notifyLabel = this.getSessionLabel(notifySession);
        const notifyTitle = `[${notifyLabel}] ${msg.title}`;
        if (msg.to === 'api') {
          logger.info(`${notifyTitle}: ${msg.message}`);
          break;
        }
        if (msg.to === 'telegram') {
          void this.telegramBot?.sendNotification(msg.sessionId, notifyLabel, notifyTitle, msg.message);
          break;
        }
        // A `to` this hub does not know comes from a newer adapter; sending it everywhere loses nothing.
        if (msg.to !== 'dashboard') this.notifier.notifyWithSession(msg.sessionId, notifyLabel, notifyTitle, msg.message, msg.level ?? 'info');
        this.broadcastToDashboards({
          type: 'notification',
          sessionId: msg.sessionId,
          title: msg.title,
          message: msg.message,
          level: msg.level,
          timestamp: Date.now(),
        });
        break;
      }

      case 'reply': {
        this.sessions.updateActivity(msg.sessionId);
        const replySession = this.sessions.get(msg.sessionId);
        const replyLabel = this.getSessionLabel(replySession);
        if (!msg.quiet) this.notifier.notifyWithSession(msg.sessionId, replyLabel, `[${replyLabel}] ${hubText(this.language(), 'reply')}`, msg.content.slice(0, 3000), 'info');
        this.broadcastToDashboards({
          type: 'reply_from_session',
          sessionId: msg.sessionId,
          content: msg.content,
          timestamp: Date.now(),
        });
        break;
      }

      case 'permission_request': {
        const key = permissionKey(msg.sessionId, msg.requestId);
        const restored = msg.restored === true;
        const answered = this.answeredOn(ws);
        const about = `Permission request [${msg.requestId}] from ${msg.sessionId}: ${msg.toolName}`;
        if (restored && answered.has(msg.requestId)) {
          logger.info(`${about} (sent again, skipped: already answered)`);
          break;
        }
        if (restored && this.dismissedOn(ws).has(msg.requestId)) {
          logger.info(`${about} (sent again, skipped: dismissed)`);
          // The session missed the first notice; the record stays because a later verdict is still delivered.
          this.sendToSocket(ws, { type: 'permission_dismissed', sessionId: msg.sessionId, requestId: msg.requestId });
          break;
        }
        answered.delete(msg.requestId);
        if (!restored) {
          this.dismissedOn(ws).delete(msg.requestId);
          this.forgetPermissionAttempts(key);
        }
        const choices = validChoices(msg.choices);
        const listed = restored && this.permissions.has(key);
        // A request the dashboards still list can be missing in Telegram, when the bot gave up sending it or was replaced.
        const toTelegram = this.telegramBot !== undefined
          && (!restored || (!choices && !this.telegramBot.hasOpenPermission(msg.sessionId, msg.requestId)));
        if (!restored) logger.info(`${about} (new)`);
        else if (!listed) logger.info(`${about} (sent again, restored${toTelegram ? ', also to Telegram' : ''})`);
        else logger.info(`${about} (sent again, ${toTelegram ? 'restored to Telegram only' : 'skipped: already open'})`);
        if (!listed) {
          this.sessions.updateActivity(msg.sessionId);
          const request: PendingPermission = {
            sessionId: msg.sessionId,
            requestId: msg.requestId,
            toolName: msg.toolName,
            description: msg.description,
            inputPreview: msg.inputPreview,
            timestamp: msg.timestamp,
            askId: askIdOf(msg),
            ...(choices ? { choices } : {}),
          };
          this.permissions.set(key, request);
          this.broadcastToDashboards({ type: 'permission_request', ...request, ...(restored ? { restored } : {}) });
        }
        if (this.telegramBot && toTelegram) {
          const label = this.getSessionLabel(this.sessions.get(msg.sessionId));
          if (choices) {
            void this.telegramBot.sendChoiceRequest(msg.sessionId, label, msg.requestId, msg.toolName, msg.description, msg.inputPreview, choices);
          } else {
            void this.telegramBot.sendPermissionRequest(msg.sessionId, label, msg.requestId, msg.toolName, msg.description, msg.inputPreview);
          }
        }
        break;
      }

      case 'permission_resolved': {
        this.answeredOn(ws).add(msg.requestId);
        this.dismissedOn(ws).delete(msg.requestId);
        this.resolvePermission(msg.sessionId, msg.requestId, msg.state === 'expired' ? 'expired' : 'resolved');
        break;
      }

      case 'permission_delivery': {
        this.finishPermissionDelivery(ws, msg);
        break;
      }

      case 'terminal_prompt': {
        this.answeredByMessage(msg.sessionId);
        break;
      }

      case 'question': {
        const request = normalizeQuestionRequest(msg);
        if (!request) {
          logger.warn(`Invalid question from ${msg.sessionId}`);
          break;
        }
        const evicted = this.questions.add(request);
        if (!evicted) break;
        for (const old of evicted) this.announceQuestion(old.sessionId, old.requestId, 'expired');
        this.sessions.updateActivity(request.sessionId);
        this.broadcastToDashboards({ type: 'question', ...request });
        const label = this.getSessionLabel(this.sessions.get(request.sessionId));
        // The bot sends the question with its own buttons, so the desktop notice leaves Telegram out.
        void this.notifier.notifyWithSession(undefined, undefined, `[${label}] ${hubText(this.language(), 'question')}`, questionSummary(request, this.language()), 'warning');
        void this.telegramBot?.sendQuestion(request.sessionId, label, request);
        break;
      }

      case 'question_delivery': {
        this.finishQuestionDelivery(msg.sessionId, msg.requestId, msg.ok === true, typeof msg.reason === 'string' ? msg.reason : undefined);
        break;
      }
    }
  }

  private sendHubInfo(ws: WebSocket): void {
    this.sendToSocket(ws, { type: 'hub_info', features: [...HUB_FEATURES] });
  }

  private handleCodexConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const isLocal = this.isLocalRequest(req);
    let adapterId: string | undefined;
    ws.on('error', (err) => {
      logger.warn(`Codex adapter WebSocket error: ${err.message}`);
      ws.terminate();
    });
    ws.on('pong', () => this.codexAlive.set(ws, true));
    ws.on('message', (data) => {
      let msg: CodexLinkMessage;
      try {
        msg = JSON.parse(data.toString()) as CodexLinkMessage;
        if (msg === null || typeof msg !== 'object') {
          logger.warn('Invalid message from Codex adapter');
          return;
        }
      } catch {
        logger.warn('Invalid message from Codex adapter');
        return;
      }
      if (msg.type === 'adapter_hello') {
        const a = msg.adapter;
        if (typeof a?.id !== 'string' || !a.id || typeof a.host !== 'string') return;
        if (adapterId && adapterId !== a.id) return;
        // An adapter that reconnects keeps its id while the hub may still hold the dead socket; the newest wins.
        const holder = this.codexAdapters.get(a.id);
        if (holder && holder.ws !== ws) holder.ws.terminate();
        if (!adapterId) logger.info(`Codex adapter connected: ${a.host} (${a.id}, local: ${isLocal})`);
        adapterId = a.id;
        this.codexAdapters.set(a.id, { ws, info: { id: a.id, host: a.host, ready: a.ready === true, isLocal } });
        this.broadcastCodexAdapters();
      } else if (msg.type === 'adapter_result' && adapterId) {
        const call = this.codexCalls.get(msg.requestId);
        if (!call || call.adapterId !== adapterId) return;
        call.settle(msg.ok ? { status: 200, body: msg.data } : { status: 422, body: { error: String(msg.error) } });
      }
    });
    ws.on('close', () => {
      if (!adapterId || this.codexAdapters.get(adapterId)?.ws !== ws) return;
      this.codexAdapters.delete(adapterId);
      for (const call of [...this.codexCalls.values()]) {
        if (call.adapterId === adapterId) call.settle({ status: 502, body: { error: 'Codex adapter disconnected' } });
      }
      logger.info(`Codex adapter disconnected: ${adapterId}`);
      this.broadcastCodexAdapters();
    });
  }

  private callCodexAdapter(adapterId: string, call: CodexCall): Promise<CodexCallOutcome> {
    const adapter = this.codexAdapters.get(adapterId);
    if (!adapter || adapter.ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve({ status: 404, body: { error: 'Codex adapter is not connected' } });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => settle({ status: 504, body: { error: 'Codex did not respond in time. The conversation may still appear.' } }),
        this.codexCallTimeoutMs,
      );
      const settle = (outcome: CodexCallOutcome) => {
        clearTimeout(timer);
        this.codexCalls.delete(requestId);
        resolve(outcome);
      };
      this.codexCalls.set(requestId, { adapterId, settle });
      adapter.ws.send(JSON.stringify({ type: 'adapter_call', requestId, call } satisfies CodexLinkMessage));
    });
  }

  private async handleCodexFolders(url: URL, res: http.ServerResponse): Promise<void> {
    const adapterId = url.searchParams.get('adapterId');
    if (!nonEmpty(adapterId)) {
      this.jsonResponse(res, 400, { error: 'adapterId is required' });
      return;
    }
    const out = await this.callCodexAdapter(adapterId, { kind: 'folders' });
    this.jsonResponse(res, out.status, out.body);
  }

  private async handleCodexCreate(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = (await this.readBody(req)) as { adapterId?: unknown; cwd?: unknown } | null;
    const adapterId = body?.adapterId;
    const cwd = body?.cwd;
    if (!nonEmpty(adapterId) || !nonEmpty(cwd)) {
      this.jsonResponse(res, 400, { error: 'adapterId and cwd are required' });
      return;
    }
    const out = await this.callCodexAdapter(adapterId, { kind: 'create', cwd });
    this.jsonResponse(res, out.status, out.body);
  }

  private async handleCodexClose(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = (await this.readBody(req)) as { sessionId?: unknown } | null;
    const sessionId = body?.sessionId;
    if (!nonEmpty(sessionId)) {
      this.jsonResponse(res, 400, { error: 'sessionId is required' });
      return;
    }
    const session = this.sessions.get(sessionId);
    const ws = this.channelSockets.get(sessionId);
    if (session?.agentKind !== 'codex' || !session.closable || ws?.readyState !== WebSocket.OPEN) {
      this.jsonResponse(res, 404, { error: 'No closable Codex conversation' });
      return;
    }
    ws.send(JSON.stringify({ type: 'codex_close', sessionId } satisfies ChannelMessage));
    this.jsonResponse(res, 200, { ok: true });
  }

  private codexAdapterList(): CodexAdapterInfo[] {
    return [...this.codexAdapters.values()].map((a) => a.info);
  }

  private broadcastCodexAdapters(): void {
    this.broadcastToDashboards({ type: 'codex_adapters', adapters: this.codexAdapterList() });
    this.featuresChanged();
  }

  // --- Dashboard WebSocket ---

  private handleDashboardConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const isLocal = this.isFlowLocal(req);
    this.dashboardSockets.add(ws);
    this.dashboardSocketInfo.set(ws, { isLocal, cookieOnly: isCookieOnlyAuth(req, this.token) });
    if (this.canConfigure(req)) this.settingsSockets.add(ws);
    logger.info(`Dashboard connected (total: ${this.dashboardSockets.size})`);

    ws.on('error', (err) => {
      logger.warn(`Dashboard WebSocket error: ${err.message}`);
      ws.terminate();
    });

    ws.send(JSON.stringify({ type: 'language', setting: this.languageSetting } satisfies ChannelMessage));
    // Send current session list
    const sessionsMsg: ChannelMessage = {
      type: 'sessions_list',
      sessions: this.sessions.getAll(),
    };
    ws.send(JSON.stringify(sessionsMsg));
    const pendingMsg: ChannelMessage = {
      type: 'permission_pending',
      requests: [...this.permissions.values()],
    };
    ws.send(JSON.stringify(pendingMsg));
    ws.send(JSON.stringify({ type: 'codex_adapters', adapters: this.codexAdapterList() } satisfies ChannelMessage));
    const questionsMsg: ChannelMessage = {
      type: 'questions_pending',
      requests: this.questions.all().map((q) => ({ ...q.request, sending: q.sending !== undefined, ...q.sending })),
    };
    ws.send(JSON.stringify(questionsMsg));
    if (this.refreshUsageLimits()) this.broadcastToDashboards({ type: 'usage_limits', limits: this.usageLimits });
    else ws.send(JSON.stringify({ type: 'usage_limits', limits: this.usageLimits } satisfies ChannelMessage));
    ws.send(JSON.stringify({ type: 'workflows_list', workflows: this.workflows.all(Date.now()) } satisfies ChannelMessage));
    this.sendDashboardInfo(ws);
    if (isLocal && this.token && this.flowManager) {
      ws.send(JSON.stringify(this.flowManager.snapshot()));
      ws.send(JSON.stringify(this.flowManager.tokensMessage()));
    }

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as ChannelMessage;
        if (msg.type === 'flow_decision') {
          const send = (result: ReturnType<typeof decisionResult>) => {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(result));
          };
          const info = this.dashboardSocketInfo.get(ws);
          if (this.flowManager && info?.isLocal && info.cookieOnly) {
            void this.flowManager.decide(msg).then(send).catch((err) => {
              logger.error('Flow decision failed:', err);
              send(decisionResult(msg, 'Internal server error'));
            });
          } else {
            send(decisionResult(msg, 'Forbidden'));
          }
        } else if (msg.type === 'message_to_session') {
          const channelWs = this.channelSockets.get(msg.sessionId);
          const refusal = this.agyRefusal(msg.sessionId);
          if (refusal) {
            logger.warn(`Message rejected for ${msg.sessionId}: ${refusal}`);
            const rejected: ChannelMessage = { type: 'message_rejected', sessionId: msg.sessionId, reason: refusal };
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(rejected));
          } else if (channelWs?.readyState === WebSocket.OPEN) {
            channelWs.send(JSON.stringify({ ...msg, source: 'dashboard' }));
            this.answeredByMessage(msg.sessionId);
          } else {
            const reason = 'the session is not connected';
            logger.warn(`Message rejected for ${msg.sessionId}: ${reason}`);
            const rejected: ChannelMessage = { type: 'message_rejected', sessionId: msg.sessionId, reason };
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(rejected));
          }
        } else if (msg.type === 'image_upload') {
          this.handleImageUpload(ws, msg);
        } else if (msg.type === 'question_answer') {
          const outcome = this.answerQuestion(msg.sessionId, msg.requestId, msg.answers, 'dashboard');
          if (outcome !== 'ok' && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'question_rejected', sessionId: msg.sessionId, requestId: msg.requestId, reason: outcome } satisfies ChannelMessage));
          }
        } else if (msg.type === 'question_dismiss') {
          this.dismissQuestion(msg.sessionId, msg.requestId);
        } else if (msg.type === 'permission_dismiss') {
          if (this.permissionAttempts.get(permissionKey(msg.sessionId, msg.requestId))?.sending) {
            this.sendToSocket(ws, { type: 'permission_rejected', sessionId: msg.sessionId, requestId: msg.requestId, reason: ALREADY_ANSWERING });
          } else if (!this.isReplaced(msg)) {
            this.dismissPermission(msg.sessionId, msg.requestId);
          }
        } else if (msg.type === 'permission_response') {
          if (this.isReplaced(msg)) {
            const { sessionId, requestId, askId } = msg;
            logger.info(`Permission verdict [${requestId}]: dropped, a newer request took the id`);
            this.sendToSocket(ws, { type: 'permission_rejected', sessionId, requestId, reason: 'a newer request replaced this one', askId });
            return;
          }
          const { result, reason } = this.forwardPermissionResponse(msg, 'dashboard', ws);
          if (result !== 'rejected') {
            const verdict = msg.choiceId !== undefined ? `choice ${msg.choiceId}` : msg.behavior;
            logger.info(`Permission verdict [${msg.requestId}]: ${verdict} -> session ${msg.sessionId}`);
          } else if (reason) {
            this.sendToSocket(ws, { type: 'permission_rejected', sessionId: msg.sessionId, requestId: msg.requestId, reason });
          }
        } else if (msg.type === 'session_command') {
          this.forwardSessionCommand(ws, msg);
        } else if (msg.type === 'dashboard_language') {
          const info = this.dashboardSocketInfo.get(ws);
          if (info && (msg.language === 'ko' || msg.language === 'en')) info.language = msg.language;
        }
      } catch {
        logger.warn('Invalid message from dashboard');
      }
    });

    ws.on('close', () => {
      this.dashboardSockets.delete(ws);
      this.dashboardSocketInfo.delete(ws);
      this.settingsSockets.delete(ws);
      logger.info(`Dashboard disconnected (total: ${this.dashboardSockets.size})`);
    });
  }

  // --- Helpers ---

  private sendDashboardInfo(ws: WebSocket): void {
    const flow = this.flowManager && this.token && this.dashboardSocketInfo.get(ws)?.isLocal;
    this.sendToSocket(ws, {
      type: 'hub_info',
      features: [...HUB_FEATURES, ...(flow ? [FLOW_FEATURE, FLOW_CARDS_FEATURE, FLOW_QUESTIONS_FEATURE, FLOW_PHOTOS_FEATURE] : []), ...(this.settingsSockets.has(ws) ? [FEATURE_SETTINGS] : [])],
    });
  }

  private resendDashboardInfo(): void {
    for (const ws of this.dashboardSockets) this.sendDashboardInfo(ws);
  }

  private sendToLocalDashboards(msg: ChannelMessage): void {
    if (!this.token) return;
    const data = JSON.stringify(msg);
    for (const [ws, info] of this.dashboardSocketInfo) {
      if (info.isLocal && ws.readyState === WebSocket.OPEN) ws.send(data);
    }
  }

  private sendToSocket(ws: WebSocket, msg: ChannelMessage): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  private forwardSessionCommand(ws: WebSocket, msg: { sessionId: string; requestId: unknown; kind: unknown }): void {
    const { sessionId, requestId, kind } = msg;
    if (!isSafeId(requestId) || !isControlKind(kind)) return;
    const reject = (reason: string) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'session_command_result', sessionId, requestId, ok: false, reason } satisfies ChannelMessage));
    };
    const refusal = this.agyRefusal(sessionId);
    if (refusal) return reject(refusal);
    const control = this.sessions.get(sessionId)?.control;
    if (!control) return reject('the session cannot run commands from the dashboard');
    if (control.busy) return reject('the session is busy');
    const channelWs = this.channelSockets.get(sessionId);
    if (channelWs?.readyState !== WebSocket.OPEN) return reject('the session is not connected');
    channelWs.send(JSON.stringify({ type: 'session_command', sessionId, requestId, kind } satisfies ChannelMessage));
    logger.info(`Session command ${kind} [${requestId}] -> ${sessionId}`);
  }

  // A page that was open since before an update of the hub sends no askId.
  private isReplaced({ sessionId, requestId, askId }: { sessionId: string; requestId: string; askId?: string }): boolean {
    const pending = this.permissions.get(permissionKey(sessionId, requestId));
    return askId !== undefined && pending !== undefined && pending.askId !== askId;
  }

  // Only a refused Claude verdict has a reason: a Codex choice is refused silently.
  private forwardPermissionResponse(
    msg: { sessionId: string; requestId: string; behavior?: unknown; choiceId?: unknown },
    source: MessageSource,
    dashboard?: WebSocket,
  ): { result: PermissionVerdictResult; reason?: string } {
    const { sessionId, requestId, behavior, choiceId } = msg;
    const key = permissionKey(sessionId, requestId);
    const choices = this.permissions.get(key)?.choices;
    const channelWs = this.channelSockets.get(sessionId);
    if (choices) {
      if (!choices.some((c) => c.id === choiceId) || channelWs?.readyState !== WebSocket.OPEN) return { result: 'rejected' };
      channelWs.send(JSON.stringify({ type: 'permission_response', sessionId, requestId, choiceId: choiceId as string } satisfies ChannelMessage));
      return { result: 'sending' }; // The Codex adapter reports the outcome of a choice with permission_resolved.
    }
    if ((behavior !== 'allow' && behavior !== 'deny') || choiceId !== undefined) return { result: 'rejected' };
    if (this.sessions.get(sessionId)?.agentKind === 'codex') return { result: 'rejected' };
    if (channelWs?.readyState !== WebSocket.OPEN) return { result: 'rejected', reason: 'the session is not connected' };
    if (this.answeredOn(channelWs).has(requestId)) return { result: 'rejected', reason: 'the request was already answered' };
    if (!this.permissions.has(key) && !this.dismissedOn(channelWs).has(requestId)) {
      return { result: 'rejected', reason: 'the request is no longer open' };
    }
    if (this.permissionAttempts.get(key)?.sending) return { result: 'rejected', reason: ALREADY_ANSWERING };
    if (this.sessions.get(sessionId)?.permissionDelivery === true) {
      this.attemptPermission(channelWs, sessionId, requestId, behavior, source, dashboard);
      return { result: 'sending' };
    }
    channelWs.send(JSON.stringify({ type: 'permission_response', sessionId, requestId, behavior } satisfies ChannelMessage));
    this.confirmPermission(channelWs, sessionId, requestId, behavior, source);
    return { result: 'confirmed' };
  }

  private attemptPermission(
    channelWs: WebSocket,
    sessionId: string,
    requestId: string,
    behavior: 'allow' | 'deny',
    source: MessageSource,
    dashboard?: WebSocket,
  ): void {
    const key = permissionKey(sessionId, requestId);
    const id = randomUUID();
    const fail = (reason: string) => this.failPermissionAttempt(sessionId, requestId, id, reason);
    const timer = setTimeout(() => fail('the session did not confirm the answer in time'), this.permissionAckTimeoutMs);
    const attempts = this.permissionAttempts.get(key) ?? { sessionId, requestId, failed: [] };
    attempts.sending = { id, behavior, source, timer, dashboard };
    this.permissionAttempts.set(key, attempts);
    void this.telegramBot?.markPermissionSending(sessionId, requestId);
    channelWs.send(
      JSON.stringify({ type: 'permission_response', sessionId, requestId, behavior, attemptId: id } satisfies ChannelMessage),
      (err) => { if (err) fail(err.message); },
    );
  }

  // Told only to the dashboard that pressed: another one may have a newer verdict of its own on the way.
  private failPermissionAttempt(sessionId: string, requestId: string, attemptId: string, reason: string): void {
    const attempts = this.permissionAttempts.get(permissionKey(sessionId, requestId));
    if (attempts?.sending?.id !== attemptId) return;
    const { id, behavior, source, timer, dashboard } = attempts.sending;
    clearTimeout(timer);
    attempts.sending = undefined;
    attempts.failed.push({ id, behavior, source });
    logger.warn(`Permission verdict [${requestId}]: ${behavior} not confirmed by session ${sessionId}: ${reason}`);
    if (dashboard) this.sendToSocket(dashboard, { type: 'permission_rejected', sessionId, requestId, reason });
    void this.telegramBot?.reopenPermissionRequest(sessionId, requestId, reason);
  }

  private finishPermissionDelivery(ws: WebSocket, msg: Extract<ChannelMessage, { type: 'permission_delivery' }>): void {
    const { sessionId, requestId, attemptId } = msg;
    const key = permissionKey(sessionId, requestId);
    const { sending, failed = [] } = this.permissionAttempts.get(key) ?? {};
    const current = sending?.id === attemptId ? sending : undefined;
    if (msg.ok !== true) {
      if (current) this.failPermissionAttempt(sessionId, requestId, current.id, (typeof msg.reason === 'string' && msg.reason) || 'the session could not take the answer');
      else logger.info(`Permission delivery [${requestId}]: late failure from session ${sessionId} ignored`);
      return;
    }
    const delivered = current ?? failed.find((attempt) => attempt.id === attemptId);
    if (delivered) {
      logger.info(`Permission delivery [${requestId}]: ${delivered.behavior} confirmed by session ${sessionId}${current ? '' : ' (late)'}`);
      this.confirmPermission(ws, sessionId, requestId, delivered.behavior, delivered.source);
      return;
    }
    if (!this.permissions.has(key) && !this.dismissedOn(ws).has(requestId)) {
      // Expected on every reconnect: the channel sends its recent confirmations again.
      logger.debug(`Permission delivery [${requestId}]: session ${sessionId} confirmed a request that is not open`);
      return;
    }
    // The attempt was forgotten when the connection dropped, so which verdict got through is no longer known.
    logger.info(`Permission delivery [${requestId}]: session ${sessionId} confirmed an unknown attempt`);
    this.answeredOn(ws).add(requestId);
    this.dismissedOn(ws).delete(requestId);
    this.resolvePermission(sessionId, requestId, 'resolved');
  }

  private forgetPermissionAttempts(key: string): void {
    clearTimeout(this.permissionAttempts.get(key)?.sending?.timer);
    this.permissionAttempts.delete(key);
  }

  private confirmPermission(ws: WebSocket, sessionId: string, requestId: string, behavior: 'allow' | 'deny', source: MessageSource): void {
    this.forgetPermissionAttempts(permissionKey(sessionId, requestId));
    this.answeredOn(ws).add(requestId);
    this.dismissedOn(ws).delete(requestId);
    this.permissions.delete(permissionKey(sessionId, requestId));
    this.broadcastToDashboards({ type: 'permission_response', sessionId, requestId, behavior });
    void this.telegramBot?.resolvePermissionRequest(sessionId, requestId, behavior, source);
  }

  private answeredOn(ws: WebSocket): Set<string> {
    return requestIdsOn(this.answeredPermissions, ws);
  }

  private dismissedOn(ws: WebSocket): Set<string> {
    return requestIdsOn(this.dismissedPermissions, ws);
  }

  private resolvePermission(sessionId: string, requestId: string, state: 'resolved' | 'expired'): void {
    const key = permissionKey(sessionId, requestId);
    this.forgetPermissionAttempts(key); // Before the check below: a dismissed request is not listed but can have attempts.
    const pending = this.permissions.get(key);
    if (!pending) return;
    this.permissions.delete(key);
    this.broadcastToDashboards({ type: 'permission_resolved', sessionId, requestId, state });
    if (pending.choices) void this.telegramBot?.resolveChoiceRequest(sessionId, requestId, state);
    else void this.telegramBot?.resolvePermissionRequest(sessionId, requestId, state);
  }

  private expirePermissions(sessionId: string): void {
    for (const pending of [...this.permissions.values()]) {
      if (pending.sessionId === sessionId) this.resolvePermission(sessionId, pending.requestId, 'expired');
    }
    for (const [key, attempts] of [...this.permissionAttempts]) {
      if (attempts.sessionId === sessionId) this.forgetPermissionAttempts(key);
    }
  }

  // The request may still be open in the session, so a later verdict is still delivered.
  private dismissPermission(sessionId: string, requestId: string): void {
    const key = permissionKey(sessionId, requestId);
    const pending = this.permissions.get(key);
    if (!pending || pending.choices) return;
    this.permissions.delete(key);
    this.broadcastToDashboards({ type: 'permission_resolved', sessionId, requestId, state: 'dismissed' });
    void this.telegramBot?.resolvePermissionRequest(sessionId, requestId, 'dismissed');
    const channelWs = this.channelSockets.get(sessionId);
    if (channelWs) this.dismissedOn(channelWs).add(requestId);
    if (channelWs?.readyState === WebSocket.OPEN) {
      channelWs.send(JSON.stringify({ type: 'permission_dismissed', sessionId, requestId } satisfies ChannelMessage));
    }
  }

  // "Answered" waits for the session to take the answer (a Claude channel notification, a Codex steer or turn), not for the model to read it.
  private answerQuestion(sessionId: string, requestId: string, raw: unknown, source: MessageSource): string {
    const refusal = this.agyRefusal(sessionId);
    if (refusal) return refusal;
    const open = this.questions.get(sessionId, requestId);
    if (!open) return 'the question is no longer open';
    if (open.sending) return 'the question is already being answered';
    const read = readAnswers(open.request.questions, raw);
    if (!read.ok) return read.error;
    const channelWs = this.channelSockets.get(sessionId);
    if (channelWs?.readyState !== WebSocket.OPEN) return 'the session is not connected';
    open.sending = { answers: read.answers, source };
    const out: ChannelMessage = { type: 'question_answer', sessionId, requestId, answers: read.answers, questions: open.request.questions, source };
    channelWs.send(JSON.stringify(out));
    this.broadcastToDashboards({ type: 'question_sending', sessionId, requestId, answers: read.answers, source });
    return 'ok';
  }

  private finishQuestionDelivery(sessionId: string, requestId: string, ok: boolean, reason?: string): void {
    const open = this.questions.get(sessionId, requestId);
    if (!open?.sending) return;
    const { answers, source } = open.sending;
    if (ok) {
      this.questions.take(sessionId, requestId);
      this.announceQuestion(sessionId, requestId, 'answered', answers, source);
      this.endWaiting(sessionId);
      return;
    }
    open.sending = undefined;
    const why = reason || 'the session could not take the answer';
    this.broadcastToDashboards({ type: 'question_rejected', sessionId, requestId, reason: why });
    void this.telegramBot?.reopenQuestion(sessionId, requestId, why);
  }

  // ask sets waiting_input itself, but turning back depended on the model calling status, which it often skips.
  // Codex reports its own thread status, so the hub leaves it alone.
  private endWaiting(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session?.status !== 'waiting_input' || session.agentKind === 'codex') return;
    if (this.questions.forSession(sessionId).length > 0) return;
    const updated = this.sessions.updateStatus(sessionId, 'working');
    if (updated) this.broadcastToDashboards({ type: 'session_updated', session: updated });
  }

  private answeredByMessage(sessionId: string): void {
    this.closeQuestions(sessionId, 'closed');
    this.endWaiting(sessionId);
  }

  private dismissQuestion(sessionId: string, requestId: string): void {
    const open = this.questions.get(sessionId, requestId);
    if (!open || open.sending) return;
    this.questions.take(sessionId, requestId);
    this.announceQuestion(sessionId, requestId, 'dismissed');
    this.endWaiting(sessionId);
  }

  // A plain message closes the questions it overtakes; one already being answered waits for its own outcome.
  private closeQuestions(sessionId: string, state: 'closed' | 'expired'): void {
    for (const q of this.questions.forSession(sessionId)) {
      if (state === 'closed' && q.sending) continue;
      this.questions.take(sessionId, q.request.requestId);
      this.announceQuestion(sessionId, q.request.requestId, state);
    }
  }

  private announceQuestion(sessionId: string, requestId: string, state: QuestionState, answers?: QuestionAnswers, source?: MessageSource): void {
    this.broadcastToDashboards({ type: 'question_resolved', sessionId, requestId, state, ...(answers ? { answers } : {}), ...(source ? { source } : {}) });
    void this.telegramBot?.resolveQuestion(sessionId, requestId, state, answers, source);
  }

  private stopWorkflows(sessionId: string): void {
    const now = Date.now();
    const events = this.workflows.disconnect(sessionId, now);
    this.announceWorkflows(events);
    this.broadcastWorkflows(now);
  }

  private broadcastWorkflows(now: number): void {
    this.broadcastToDashboards({ type: 'workflows_list', workflows: this.workflows.all(now) });
  }

  private announceWorkflows(events: WorkflowEvent[]): void {
    for (const e of events) {
      const notice = workflowNotice(e, this.language());
      if (notice.everywhere) {
        void this.notifier.notifyWithSession(e.workflow.sessionId, e.workflow.session, `[${e.workflow.session}] ${notice.title}`, notice.message, notice.level);
      }
      this.broadcastNotice(e.workflow.sessionId, notice.level, (language) => {
        const { title, message } = workflowNotice(e, language);
        return { title, message };
      });
    }
  }

  private broadcastNotice(sessionId: string, level: NotifyLevel, text: (language: Language) => { title: string; message: string }): void {
    const timestamp = Date.now();
    for (const [ws, info] of this.dashboardSocketInfo) {
      this.sendToSocket(ws, { type: 'notification', sessionId, ...text(info.language ?? this.language()), level, timestamp });
    }
  }

  private broadcastToDashboards(msg: ChannelMessage): void {
    const payload = JSON.stringify(msg);
    for (const ws of this.dashboardSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }

  private handleImageUpload(ws: WebSocket, msg: ChannelMessage & { type: 'image_upload' }): void {
    const { sessionId, imageData, mimeType, originalName, content } = msg;
    const reject = (reason: string) => {
      logger.warn(`Image upload rejected for ${sessionId}: ${reason}`);
      const rejected: ChannelMessage = { type: 'upload_rejected', sessionId, reason, withText: typeof content === 'string' && content.trim().length > 0 };
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(rejected));
    };

    const channelWs = this.channelSockets.get(sessionId);
    if (!channelWs || channelWs.readyState !== WebSocket.OPEN) {
      reject('the session is not connected');
      return;
    }
    const refusal = this.agyRefusal(sessionId);
    if (refusal) {
      reject(refusal);
      return;
    }
    if (!this.localChannels.has(sessionId)) {
      reject("this session is on another PC; images can only go to sessions on the hub's PC");
      return;
    }

    const allowedTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
    if (!allowedTypes.includes(mimeType)) {
      reject('only PNG, JPEG, GIF and WebP images are supported');
      return;
    }

    const base64Data = imageData.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(base64Data, 'base64');
    if (buffer.length > 10 * 1024 * 1024) {
      reject('the image is larger than 10 MB');
      return;
    }

    // Save to uploads dir
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const ext = mimeType.split('/')[1] === 'jpeg' ? 'jpg' : mimeType.split('/')[1];
    const filename = `${randomUUID()}.${ext}`;
    const filePath = path.join(UPLOADS_DIR, filename);
    fs.writeFileSync(filePath, buffer);

    // Forward file path to channel
    const forwardMsg: ChannelMessage = {
      type: 'image_to_session',
      sessionId,
      imagePath: filePath,
      mimeType,
      originalName,
      content,
      source: 'dashboard',
    };
    channelWs.send(JSON.stringify(forwardMsg));
    this.answeredByMessage(sessionId);
    logger.info(`Image saved and forwarded: ${filename} (${buffer.length} bytes)`);

    // Cleanup after 5 minutes
    setTimeout(() => {
      try { fs.unlinkSync(filePath); } catch {}
    }, 5 * 60 * 1000).unref();
  }

  private language(): Language {
    return hubLanguage(this.languageSetting);
  }

  private async handleLanguageSave(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readBody(req);
    if (!body) { this.jsonResponse(res, 400, { error: 'Invalid JSON' }); return; }
    const { language } = body as { language?: unknown };
    if (language !== 'auto' && language !== 'ko' && language !== 'en') {
      this.jsonResponse(res, 400, { error: 'Invalid language' });
      return;
    }
    this.withConfigFile(res, () => {
      updateConfig((config) => { config.language = language; });
      this.languageSetting = language;
      this.broadcastToDashboards({ type: 'language', setting: language });
      this.jsonResponse(res, 200, { ok: true });
    });
  }

  private withConfigFile(res: http.ServerResponse, respond: () => void): void {
    try {
      respond();
    } catch (err) {
      if (!(err instanceof ConfigFileError)) throw err;
      this.jsonResponse(res, 409, { error: err.message });
    }
  }

  private async handleWebhookSave(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readBody(req);
    if (!body) { this.jsonResponse(res, 400, { error: 'Invalid JSON' }); return; }
    const { webhooks } = body as { webhooks?: WebhookConfig[] };
    if (!Array.isArray(webhooks)) { this.jsonResponse(res, 400, { error: 'webhooks must be an array' }); return; }
    this.withConfigFile(res, () => {
      updateConfig((config) => { config.webhooks = webhooks; });
      this.notifier.configure({ webhooks });
      this.jsonResponse(res, 200, { ok: true });
    });
  }

  private initTelegram(config: TelegramConfig): void {
    this.telegramConfig = config;
    this.telegramBot = new TelegramBot(config, () => this.language(), this.routineMessages);
    this.wireTelegram(this.telegramBot);
    this.telegramBot.startPolling();
    logger.info('Telegram bot initialized');
  }

  private wireTelegram(bot: TelegramBot): void {
    bot.getSessions = () => this.sessions.getAll();
    bot.onMessageToSession = (sessionId, content): boolean => {
      const channelWs = this.channelSockets.get(sessionId);
      if (channelWs?.readyState !== WebSocket.OPEN) {
        logger.warn(`Telegram message not delivered to ${sessionId}: the session is not connected`);
        return false;
      }
      if (this.agyRefusal(sessionId)) return false;
      const msg: ChannelMessage = { type: 'message_to_session', sessionId, content, source: 'telegram' };
      channelWs.send(JSON.stringify(msg));
      this.answeredByMessage(sessionId);
      logger.info(`Telegram message forwarded to session: ${sessionId}`);
      return true;
    };
    bot.onImageToSession = (sessionId, imagePath, mimeType, caption): boolean => {
      const channelWs = this.channelSockets.get(sessionId);
      if (channelWs?.readyState !== WebSocket.OPEN) {
        logger.warn(`Telegram photo not delivered to ${sessionId}: the session is not connected`);
        return false;
      }
      if (this.agyRefusal(sessionId)) return false;
      const msg: ChannelMessage = { type: 'image_to_session', sessionId, imagePath, mimeType, content: caption, source: 'telegram' };
      channelWs.send(JSON.stringify(msg));
      this.answeredByMessage(sessionId);
      logger.info(`Telegram photo forwarded to session: ${sessionId}`);
      return true;
    };
    bot.onPermissionVerdict = (sessionId, requestId, behavior) => {
      const { result } = this.forwardPermissionResponse({ sessionId, requestId, behavior }, 'telegram');
      if (result !== 'rejected') logger.info(`Telegram permission verdict [${requestId}]: ${behavior} -> session ${sessionId}`);
      return result;
    };
    bot.onQuestionAnswer = (sessionId, requestId, answers) => this.answerQuestion(sessionId, requestId, answers, 'telegram');
    bot.onChoiceVerdict = (sessionId, requestId, choiceId) => {
      if (this.forwardPermissionResponse({ sessionId, requestId, choiceId }, 'telegram').result !== 'rejected') {
        logger.info(`Telegram choice [${requestId}]: ${choiceId} -> session ${sessionId}`);
      }
    };
    bot.rulings = this.rulings;
    bot.approvals = this.approvals;
    bot.chats = this.chats;
    this.notifier.configure({ telegramBot: bot });
    this.reconcileTelegram();
  }

  private reconcileTelegram(): void {
    void this.rulings.reconcile();
    void this.approvals.reconcile();
    void this.chats.reconcile();
  }

  private async handleTelegramSave(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readBody(req);
    if (!body) { this.jsonResponse(res, 400, { error: 'Invalid JSON' }); return; }
    const { telegram } = body as { telegram?: unknown };
    if (!isRecord(telegram) || typeof telegram.botToken !== 'string' || typeof telegram.chatId !== 'string' || typeof telegram.enabled !== 'boolean') {
      this.jsonResponse(res, 400, { error: 'Invalid Telegram settings' });
      return;
    }
    const requested = { ...telegram, botToken: telegram.botToken, chatId: telegram.chatId, enabled: telegram.enabled };
    this.withConfigFile(res, () => this.saveTelegram(res, requested));
  }

  private saveTelegram(res: http.ServerResponse, telegram: TelegramConfig): void {
    // GET /api/telegram returns a masked token ("12345678..."), and the dashboard sends it back unchanged.
    if (telegram.botToken.includes('...')) {
      const saved = readConfigFile().telegram;
      if (!isRecord(saved) || typeof saved.botToken !== 'string' || !saved.botToken) {
        this.jsonResponse(res, 400, { error: 'Bot Token is masked. Please enter the full token.' });
        return;
      }
      telegram.botToken = saved.botToken;
    }
    updateConfig((config) => { config.telegram = telegram; });

    // A new bot would not know the messages this one sent: their buttons would expire while the requests are still open.
    const running = this.telegramBot && this.telegramConfig;
    if (running && running.botToken === telegram.botToken && running.chatId === telegram.chatId && running.enabled === telegram.enabled) {
      this.jsonResponse(res, 200, { ok: true });
      return;
    }

    // Stop existing bot if running
    if (this.telegramBot) {
      // Nobody else can edit its messages later, and presses in a chat that is no longer set are ignored.
      for (const { sessionId, requestId, choices } of this.permissions.values()) {
        if (!choices) void this.telegramBot.resolvePermissionRequest(sessionId, requestId, 'expired');
      }
      this.telegramBot.stopPolling({ finishEdits: true });
      this.telegramBot = undefined;
      this.notifier.configure({ telegramBot: undefined });
    }

    // Start new bot if enabled
    if (telegram.enabled && telegram.botToken && telegram.chatId) {
      this.initTelegram(telegram);
      this.sendOpenPermissionsToTelegram();
    }

    this.jsonResponse(res, 200, { ok: true });
  }

  private sendOpenPermissionsToTelegram(): void {
    for (const { sessionId, requestId, toolName, description, inputPreview, choices } of this.permissions.values()) {
      if (choices || this.telegramBot?.hasOpenPermission(sessionId, requestId)) continue;
      const label = this.getSessionLabel(this.sessions.get(sessionId));
      void this.telegramBot?.sendPermissionRequest(sessionId, label, requestId, toolName, description, inputPreview);
    }
  }

  private async handleTelegramTest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readBody(req);
    if (!body) { this.jsonResponse(res, 400, { error: 'Invalid JSON' }); return; }
    const { botToken, chatId } = body as { botToken?: string; chatId?: string };
    if (!botToken || !chatId) {
      this.jsonResponse(res, 400, { error: 'botToken and chatId required' });
      return;
    }

    try {
      const testRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: hubText(this.language(), 'test'),
        }),
      });

      if (testRes.ok) {
        this.jsonResponse(res, 200, { ok: true });
      } else {
        const err = await testRes.json() as { description?: string };
        this.jsonResponse(res, 400, { error: (err as any).description || 'Telegram API error' });
      }
    } catch (err) {
      this.jsonResponse(res, 500, { error: (err as Error).message });
    }
  }

  private async handleTelegramDetect(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readBody(req);
    if (!body) { this.jsonResponse(res, 400, { error: 'Invalid JSON' }); return; }
    const { botToken } = body as { botToken?: string };
    if (!botToken) {
      this.jsonResponse(res, 400, { error: 'botToken required' });
      return;
    }

    try {
      const detectRes = await fetch(`https://api.telegram.org/bot${botToken}/getUpdates?timeout=0&limit=10`, {
        signal: AbortSignal.timeout(10000),
      });

      if (!detectRes.ok) {
        const err = await detectRes.json() as { description?: string };
        this.jsonResponse(res, 400, { error: (err as any).description || 'Invalid bot token' });
        return;
      }

      const data = await detectRes.json() as { ok: boolean; result: Array<{ message?: { chat: { id: number; first_name?: string; title?: string; type: string } } }> };
      if (!data.ok || !data.result.length) {
        this.jsonResponse(res, 200, { ok: false, chats: [] });
        return;
      }

      // Extract unique chats
      const chatMap = new Map<string, { id: string; name: string; type: string }>();
      for (const update of data.result) {
        if (update.message?.chat) {
          const chat = update.message.chat;
          const id = String(chat.id);
          if (!chatMap.has(id)) {
            chatMap.set(id, {
              id,
              name: chat.title || chat.first_name || id,
              type: chat.type,
            });
          }
        }
      }

      this.jsonResponse(res, 200, { ok: true, chats: [...chatMap.values()] });
    } catch (err) {
      this.jsonResponse(res, 500, { error: (err as Error).message });
    }
  }

  private featuresChanged(): void {
    for (const ws of this.settingsSockets) this.sendToSocket(ws, { type: 'features_changed' });
  }

  private makeCodexControl(config: CodexConfig | undefined, options: FeatureOptions = {}): CodexControl {
    const changed = () => this.featuresChanged();
    const command = codexCommandReader(config?.command);
    const makeSupervisor = options.makeCodexSupervisor ?? ((onChange: () => void) => {
      const script = resolveAdapterScript(__dirname);
      return script ? new CodexSupervisor(script, { env: adapterEnv(process.env, { host: this.host, port: this.port }), onChange }) : undefined;
    });
    return new CodexControl({
      enabled: config?.enabled === true,
      makeSupervisor: () => makeSupervisor(changed),
      owner: options.codexOwner ?? (() => queryOwner(controlEndpoint(CONFIG_DIR))),
      installed: () => codexInstalled(command()),
      // A hub bound to an address such as Tailscale's sees this PC's own adapter come from that address, not loopback.
      ready: () => this.codexAdapterList().some((a) => a.ready && (a.isLocal || a.host === os.hostname())),
      stopping: () => this.stopping !== undefined,
      changed,
    });
  }

  private refreshUsageLimits(): boolean {
    let next: UsageLimits;
    try {
      next = { ...this.readUsageLimits(), gemini: this.geminiLimits };
    } catch (err) {
      logger.debug(`Usage limits read failed: ${(err as Error).message}`);
      return false;
    }
    const key = JSON.stringify(next);
    if (key === this.usageLimitsKey) return false;
    this.usageLimits = next;
    this.usageLimitsKey = key;
    return true;
  }

  private startUsageLimits(): void {
    this.refreshUsageLimits();
    this.usageLimitsTimer = setInterval(() => {
      if (this.refreshUsageLimits()) this.broadcastToDashboards({ type: 'usage_limits', limits: this.usageLimits });
    }, this.usageLimitsIntervalMs);
    this.requestGeminiRead();
  }

  private requestGeminiRead(): void {
    if (this.geminiReading) {
      this.geminiPending = true;
      return;
    }
    void this.readGemini();
  }

  private async readGemini(): Promise<void> {
    this.geminiReading = true;
    try {
      do {
        this.geminiPending = false;
        this.geminiLastReadAt = Date.now();
        try {
          const limits = await this.readGeminiLimits();
          if (this.stopping) return;
          if (limits) this.geminiLimits = limits;
          if (this.refreshUsageLimits()) this.broadcastToDashboards({ type: 'usage_limits', limits: this.usageLimits });
        } catch (err) {
          logger.debug(`Gemini limits read failed: ${(err as Error).message}`);
        }
      } while (this.geminiPending && !this.stopping);
    } finally {
      this.geminiReading = false;
    }
  }

  private readGeminiOnHook(report: AgyHookReport): void {
    // A hook that matched no session yet reports twice, the second time with agyPid; read on the first only.
    if (report.agyPid !== undefined) return;
    const due = report.event === 'SessionStart'
      || (report.event === 'Stop' && report.fullyIdle === true)
      || (report.event === 'PreInvocation' && Date.now() - this.geminiLastReadAt >= this.geminiMinGapMs);
    if (due) this.requestGeminiRead();
  }

  private startHeartbeat(): void {
    // Ping channel WebSockets every 30s, terminate unresponsive ones
    this.heartbeatInterval = setInterval(() => {
      for (const [sessionId, ws] of this.channelSockets) {
        if (this.channelAlive.get(sessionId) === false) {
          // No pong received since last ping — terminate
          logger.info(`Heartbeat timeout, terminating session: ${sessionId}`);
          ws.terminate();
          continue;
        }
        this.channelAlive.set(sessionId, false);
        ws.ping();
      }
      for (const { ws } of this.codexAdapters.values()) {
        if (this.codexAlive.get(ws) === false) {
          ws.terminate();
          continue;
        }
        this.codexAlive.set(ws, false);
        ws.ping();
      }
    }, 30000);
  }

  private cleanupUploads(): void {
    try {
      if (!fs.existsSync(UPLOADS_DIR)) return;
      const files = fs.readdirSync(UPLOADS_DIR);
      for (const file of files) {
        try { fs.unlinkSync(path.join(UPLOADS_DIR, file)); } catch {}
      }
      if (files.length > 0) logger.info(`Cleaned up ${files.length} leftover upload(s)`);
    } catch {}
  }

  private getSessionLabel(session?: SessionInfo): string {
    return session ? sessionLabel(session) : 'unknown';
  }

  private jsonResponse(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private authorized(req: http.IncomingMessage, allowQueryToken: boolean): boolean {
    return !this.token || isAuthorized(req, this.token, allowQueryToken);
  }

  private rejectUpgrade(socket: Duplex, status: number, text: string, pathname: string, req: http.IncomingMessage): void {
    logger.warn(`Rejected ${pathname} upgrade (${status}) from ${req.socket.remoteAddress}`);
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  private isLocalRequest(req: http.IncomingMessage): boolean {
    const addr = req.socket.remoteAddress;
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  }

  private readBody(req: http.IncomingMessage, maxSize = 1024 * 1024): Promise<unknown | null> {
    return new Promise((resolve) => {
      let data = '';
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxSize) {
          req.destroy();
          resolve(null);
          return;
        }
        data += chunk;
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve(null);
        }
      });
    });
  }
}

// Not import.meta.url: dist/cli.js bundles this module, so that check would also pass inside the CLI and start a second hub.
if (isEntryScript(process.argv[1], ['/hub/server.js', '/hub/server.ts'])) {
  installCrashGuard('hub daemon');
  logStartup('Hub daemon');
  let config: AppConfig;
  try {
    config = loadConfigOrThrow();
  } catch (err) {
    if (!(err instanceof ConfigFileError)) throw err;
    logger.error(err.message);
    process.exit(1);
  }
  const shutdown = (): Promise<void> => hub.stop().then(() => { process.exit(0); });
  const hub = new HubServer(config, { onShutdown: shutdown });
  hub.start().catch((err) => {
    logger.error('Failed to start hub:', err);
    process.exit(1);
  });

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
