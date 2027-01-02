import type { ControlKind } from './control-protocol.js';
import type { Language, LanguageSetting } from './language.js';
import type { HubWorkflow, WorkflowInfo, WorkflowReportPart } from './workflows.js';
import type { FlowCard } from '../flow/card.js';
import type { DecisionInput } from '../flow/engine.js';
import type { FinishSummary } from '../flow/finish.js';
import type { RepoGroup, SwitchableAi } from '../flow/policy.js';
import type { Ai, FlowRun, PauseAt } from '../flow/types.js';

export const SESSION_STATUSES = ['idle', 'working', 'waiting_input'] as const;

/** Session status */
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export function isSessionStatus(value: unknown): value is SessionStatus {
  return (SESSION_STATUSES as readonly unknown[]).includes(value);
}

export type AgentKind = 'claude' | 'codex' | 'agy';

export type MessageSource = 'dashboard' | 'telegram' | 'api';

/** `sending`: the channel has the verdict and its delivery is not confirmed yet. */
export type PermissionVerdictResult = 'confirmed' | 'sending' | 'rejected';

export interface PermissionChoice {
  id: string;
  label: string;
}

export interface PendingPermission {
  sessionId: string;
  requestId: string;
  toolName: string;
  description: string;
  inputPreview: string;
  timestamp: number;
  /** Given by the hub: a session can use a request id again, and an answer must reach only the request that was on the screen. */
  askId?: string;
  /** Codex only */
  choices?: PermissionChoice[];
}

export interface SessionControlState {
  busy: boolean;
  advice?: ControlKind;
  greenFrom?: number;
  compactAt?: number;
  redFrom?: number;
}

/** Session info tracked by the hub */
export interface SessionInfo {
  id: string;
  name: string;
  displayName?: string;
  status: SessionStatus;
  /** Set by the hub while status is waiting_input */
  waitingSince?: number;
  connectedAt: number;
  lastActivity: number;
  cwd?: string;
  channelEnabled?: boolean;
  isLocal?: boolean;
  peerName?: string;
  agentKind?: AgentKind;
  agyPid?: number;
  quietNotices?: boolean;
  title?: string;
  closable?: boolean;
  contextTokens?: number;
  contextTokensDelta?: number;
  control?: SessionControlState;
  /** The channel reports each permission verdict's delivery with `permission_delivery`. */
  permissionDelivery?: boolean;
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  id: string;
  header?: string;
  question: string;
  options: QuestionOption[] | null;
  allowOther: boolean;
}

export interface QuestionRequest {
  sessionId: string;
  requestId: string;
  context?: string;
  questions: Question[];
  timestamp: number;
}

export type QuestionAnswers = Record<string, string>;

export type QuestionState = 'answered' | 'closed' | 'expired' | 'dismissed';

/** Messages sent between channel server and hub */
export type ChannelMessage =
  /** `problems` names the run files that could not be read. */
  | { type: 'flow_runs'; runs: FlowCard[]; pauseAt: PauseAt; problems: string[] }
  | { type: 'flow_run'; run: FlowRun; card: FlowCard; finish?: FinishSummary }
  | ({ type: 'flow_decision'; runId: string } & DecisionInput)
  | { type: 'flow_decision_result'; runId: string; nodeId: string; ok: boolean; error?: string }
  /** Run id, then attempt id: the contexts of all calls that run now, each time in full. */
  | { type: 'flow_tokens'; tokens: Record<string, Record<string, number>> }
  /** `pauseAt` comes when the settings changed. */
  | { type: 'flow_config'; pauseAt?: PauseAt }
  | { type: 'language'; setting: LanguageSetting }
  | { type: 'dashboard_language'; language: Language }
  | { type: 'features_changed' }
  | { type: 'register'; session: SessionInfo }
  | { type: 'hub_info'; features: string[] }
  | { type: 'status'; sessionId: string; status: SessionStatus }
  | { type: 'peer_name'; sessionId: string; peerName?: string }
  | { type: 'context_tokens'; sessionId: string; tokens: number | null }
  | { type: 'session_control'; sessionId: string; control: SessionControlState | null }
  | { type: 'workflows'; sessionId: string; workflows: WorkflowInfo[]; part?: WorkflowReportPart }
  | { type: 'workflows_list'; workflows: HubWorkflow[] }
  | { type: 'session_command'; sessionId: string; requestId: string; kind: ControlKind }
  | { type: 'session_command_result'; sessionId: string; requestId: string; ok: boolean; reason?: string }
  | { type: 'notify'; sessionId: string; title: string; message: string; level?: NotifyLevel; to?: MessageSource }
  | { type: 'reply'; sessionId: string; content: string; quiet?: boolean }
  | { type: 'message_to_session'; sessionId: string; content: string; source?: MessageSource }
  | { type: 'image_upload'; sessionId: string; imageData: string; mimeType: string; originalName?: string; content?: string }
  | { type: 'image_to_session'; sessionId: string; imagePath: string; mimeType: string; originalName?: string; content?: string; source?: MessageSource }
  | { type: 'upload_rejected'; sessionId: string; reason: string; withText: boolean }
  | { type: 'message_rejected'; sessionId: string; reason: string }
  | { type: 'sessions_list'; sessions: SessionInfo[] }
  | { type: 'session_connected'; session: SessionInfo }
  | { type: 'session_disconnected'; sessionId: string }
  | { type: 'session_updated'; session: SessionInfo }
  | { type: 'notification'; sessionId: string; title: string; message: string; level?: NotifyLevel; timestamp: number }
  | { type: 'reply_from_session'; sessionId: string; content: string; timestamp: number }
  /** `restored`: the channel server sent it again after a reconnect. */
  | ({ type: 'permission_request'; restored?: true } & PendingPermission)
  | { type: 'permission_response'; sessionId: string; requestId: string; behavior?: 'allow' | 'deny'; choiceId?: string; attemptId?: string; askId?: string }
  | { type: 'permission_delivery'; sessionId: string; requestId: string; attemptId?: string; ok: boolean; reason?: string }
  | { type: 'permission_rejected'; sessionId: string; requestId: string; reason: string; askId?: string }
  | { type: 'permission_resolved'; sessionId: string; requestId: string; state: 'resolved' | 'expired' | 'dismissed' }
  | { type: 'permission_dismiss'; sessionId: string; requestId: string; askId?: string }
  | { type: 'permission_dismissed'; sessionId: string; requestId: string }
  | { type: 'permission_pending'; requests: PendingPermission[] }
  | { type: 'codex_adapters'; adapters: CodexAdapterInfo[] }
  | { type: 'codex_close'; sessionId: string }
  | { type: 'usage_limits'; limits: UsageLimits }
  | ({ type: 'question' } & QuestionRequest)
  | { type: 'questions_pending'; requests: Array<QuestionRequest & { sending: boolean; answers?: QuestionAnswers; source?: MessageSource }> }
  | { type: 'question_answer'; sessionId: string; requestId: string; answers: QuestionAnswers; questions?: Question[]; source?: MessageSource }
  | { type: 'question_delivery'; sessionId: string; requestId: string; ok: boolean; reason?: string }
  | { type: 'question_sending'; sessionId: string; requestId: string; answers: QuestionAnswers; source: MessageSource }
  | { type: 'question_resolved'; sessionId: string; requestId: string; state: QuestionState; answers?: QuestionAnswers; source?: MessageSource }
  | { type: 'question_rejected'; sessionId: string; requestId: string; reason: string }
  | { type: 'question_dismiss'; sessionId: string; requestId: string }
  /** The person typed in the session's own terminal. */
  | { type: 'terminal_prompt'; sessionId: string }
  | { type: 'error'; message: string };

export interface CodexAdapterInfo {
  id: string;
  host: string;
  ready: boolean;
  isLocal: boolean;
}

export type CodexCall = { kind: 'folders' } | { kind: 'create'; cwd: string };

/** Messages on the per-adapter socket between the Codex adapter and the hub */
export type CodexLinkMessage =
  | { type: 'adapter_hello'; adapter: { id: string; host: string; ready: boolean } }
  | { type: 'adapter_call'; requestId: string; call: CodexCall }
  | { type: 'adapter_result'; requestId: string; ok: true; data: unknown }
  | { type: 'adapter_result'; requestId: string; ok: false; error: string };

export type NotifyLevel = 'info' | 'warning' | 'error' | 'success';

/** Webhook configuration */
export interface WebhookConfig {
  url: string;
  events?: string[];
  headers?: Record<string, string>;
}

/** Telegram bot configuration */
export interface TelegramConfig {
  botToken: string;
  chatId: string;
  enabled: boolean;
}

/** Codex adapter configuration */
export interface CodexConfig {
  enabled: boolean;
  command?: string;
}

export interface LimitWindow {
  usedPercent: number;
  resetsAt: number | null;
}

export interface AgentLimits {
  fiveHour?: LimitWindow;
  sevenDay?: LimitWindow;
  updatedAt: number;
}

export type LimitWindows = Omit<AgentLimits, 'updatedAt'>;

export interface UsageLimits {
  claude: AgentLimits | null;
  codex: AgentLimits | null;
  gemini: AgentLimits | null;
}

/** App configuration stored in ~/.claude-alarm/config.json */
export interface AppConfig {
  hub: {
    host: string;
    port: number;
    token?: string;
  };
  notifications: {
    desktop: boolean;
    sound: boolean;
  };
  webhooks: WebhookConfig[];
  telegram?: TelegramConfig;
  codex?: CodexConfig;
  flow?: FlowConfigInput;
  /** As written by hand: read it through readLanguageSetting. */
  language?: unknown;
}

/** The `flow` block exactly as written in config.json; FlowPolicy validates and normalizes it. */
export interface FlowConfigInput {
  enabled?: boolean;
  combos?: unknown;
  repos?: unknown;
  repoGroups?: unknown;
  docDirs?: unknown;
  commands?: unknown;
  allowFullAccessImplement?: unknown;
  allowAiWork?: unknown;
  disabledAis?: unknown;
  pauseAt?: unknown;
}

export type CodexStatus = 'off' | 'running' | 'waiting' | 'stopping' | 'stopped' | 'external' | 'not_found';

/** What `GET /api/settings/features` answers */
export interface FeatureState {
  configProblem?: string;
  /** `enabled` is the value the hub last applied, which `claude-alarm codex enable` or `disable` does not change while it runs. */
  codex: { enabled: boolean; status: CodexStatus };
  /** `enabled` only when every piece is in agy's settings; `file` names the one that can't be read. */
  agy: { enabled: boolean; installed: boolean; setup: 'on' | 'partial' | 'off' | 'unreadable'; file?: string };
  flow: { enabled: false } | {
    enabled: true;
    ais: Record<SwitchableAi, { on: boolean; installed: boolean }>;
    fullAccess: boolean;
    aiWork: boolean;
    pauseAt: PauseAt;
    /** Only the ones the policy accepts */
    repos: Array<{ id: string; path: string }>;
    /** Only the ones the policy accepts */
    repoGroups: RepoGroup[];
  };
}

/** What adding a repository answers next to `error` when the folder is not a repository but holds some */
export interface RepoCandidates {
  /** `name` is the path relative to the folder; `added` ones are in the list of Flow already. */
  candidates: Array<{ path: string; name: string; added: boolean }>;
  /** Shown under the list when it is not complete */
  note?: string;
}

/** `missing`: its CLI was not found. `unknown`: the CLI did not say. */
export type LoginState = 'in' | 'out' | 'missing' | 'unknown';

/** What `GET /api/settings/logins` answers */
export type LoginStates = Record<Ai, LoginState>;

/** Hub status response */
export interface HubStatus {
  running: boolean;
  pid?: number;
  port?: number;
  sessions?: number;
  uptime?: number;
}
