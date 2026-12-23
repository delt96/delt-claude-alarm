import { hubText } from './hub-text.js';
import type { Language } from './language.js';

export const WORKFLOWS_FEATURE = 'workflows';
export const WORKFLOWS_PER_MESSAGE = 50;
export const MAX_WORKFLOW_PARTS = 20;

export interface WorkflowReportPart {
  snapshot: number;
  index: number;
  count: number;
}

export type WorkflowStatus = 'running' | 'completed' | 'failed' | 'killed' | 'stopped';

export interface WorkflowPhase {
  title: string;
  started: number;
  finished: number;
}

export interface WorkflowInfo {
  runId: string;
  name: string;
  status: WorkflowStatus;
  phases: WorkflowPhase[];
  currentPhase?: string;
  agentsStarted: number;
  agentsFinished: number;
  runningLabels: string[];
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  targetRepo?: string;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  error?: string;
}

export interface HubWorkflow extends WorkflowInfo {
  sessionId: string;
  session: string;
}

function isNonNegativeNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

export function formatDuration(ms: unknown, language: Language = 'en'): string {
  if (!isNonNegativeNumber(ms)) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return hubText(language, 'seconds', { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return hubText(language, 'minutes', { n: m });
  return hubText(language, 'hours', { h: Math.floor(m / 60), m: m % 60 });
}

// Same rules as formatTokens in src/dashboard/js/format.js, so the CLI, notices and the dashboard agree.
export function formatTokenCount(n: unknown): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '';
  if (n < 1000) return String(Math.round(n));
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}
