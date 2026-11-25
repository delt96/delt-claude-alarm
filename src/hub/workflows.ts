import type { NotifyLevel } from '../shared/types.js';
import { formatDuration, formatTokenCount } from '../shared/workflows.js';
import type { HubWorkflow, WorkflowInfo, WorkflowPhase, WorkflowStatus } from '../shared/workflows.js';

const MAX_WORKFLOWS = 50;
const MAX_PHASES = 30;
const MAX_LABELS = 5;
const KEEP_FINISHED_MS = 12 * 60 * 60 * 1000;
const MAX_FINISHED = 20;
const RUN_ID = /^wf_[A-Za-z0-9-]+$/;
const STATUSES: readonly WorkflowStatus[] = ['running', 'completed', 'failed', 'killed', 'stopped'];
const OPTIONAL_STRINGS = [['currentPhase', 80], ['targetRepo', 1024], ['error', 300]] as const;
const OPTIONAL_NUMBERS = ['startedAt', 'finishedAt', 'durationMs', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens'] as const;

export type WorkflowEventKind = 'completed' | 'failed' | 'killed' | 'stopped';

export interface WorkflowEvent {
  kind: WorkflowEventKind;
  workflow: HubWorkflow;
}

function isCount(n: unknown): n is number {
  return Number.isSafeInteger(n) && (n as number) >= 0;
}

function readPhase(raw: unknown): WorkflowPhase | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const p = raw as Record<string, unknown>;
  if (typeof p.title !== 'string' || !isCount(p.started) || !isCount(p.finished)) return undefined;
  return { title: p.title.slice(0, 80), started: p.started, finished: p.finished };
}

function readWorkflow(raw: unknown): WorkflowInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const w = raw as Record<string, unknown>;
  if (typeof w.runId !== 'string' || !RUN_ID.test(w.runId)) return undefined;
  if (typeof w.name !== 'string') return undefined;
  if (!STATUSES.includes(w.status as WorkflowStatus)) return undefined;
  if (!isCount(w.agentsStarted) || !isCount(w.agentsFinished)) return undefined;
  if (!Array.isArray(w.phases)) return undefined;
  const out: WorkflowInfo = {
    runId: w.runId,
    name: w.name.slice(0, 120),
    status: w.status as WorkflowStatus,
    phases: w.phases.slice(0, MAX_PHASES).map(readPhase).filter((p): p is WorkflowPhase => !!p),
    agentsStarted: w.agentsStarted,
    agentsFinished: w.agentsFinished,
    runningLabels: Array.isArray(w.runningLabels)
      ? w.runningLabels.filter((l): l is string => typeof l === 'string').slice(0, MAX_LABELS).map((l) => l.slice(0, 80))
      : [],
  };
  for (const [key, max] of OPTIONAL_STRINGS) {
    const v = w[key];
    if (typeof v === 'string') out[key] = v.slice(0, max);
  }
  for (const key of OPTIONAL_NUMBERS) {
    const v = w[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[key] = v;
  }
  return out;
}

export function readWorkflowReport(raw: unknown): WorkflowInfo[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: WorkflowInfo[] = [];
  for (const item of raw) {
    if (out.length >= MAX_WORKFLOWS) break;
    const w = readWorkflow(item);
    if (!w || seen.has(w.runId)) continue;
    seen.add(w.runId);
    out.push(w);
  }
  return out;
}

function joinParts(parts: string[]): string {
  return parts.filter((p) => p !== '').join(' · ');
}

function durationOf(w: HubWorkflow): string {
  if (w.durationMs !== undefined) return formatDuration(w.durationMs);
  if (w.finishedAt !== undefined && w.startedAt !== undefined) return formatDuration(w.finishedAt - w.startedAt);
  return '';
}

export function workflowNotice(event: WorkflowEvent): { title: string; message: string; level: NotifyLevel; everywhere: boolean } {
  const w = event.workflow;
  const duration = durationOf(w);
  switch (event.kind) {
    case 'completed': {
      const tokens = formatTokenCount(w.outputTokens);
      return {
        title: `Workflow done: ${w.name}`,
        message: joinParts([`${w.agentsStarted} agents`, duration, tokens ? `${tokens} out` : '']),
        level: 'success',
        everywhere: true,
      };
    }
    case 'failed': {
      const firstLine = w.error?.split('\n')[0] ?? '';
      const head = joinParts([`${w.agentsStarted} agents`, duration]);
      return {
        title: `Workflow failed: ${w.name}`,
        message: firstLine ? `${head}\n${firstLine}` : head,
        level: 'error',
        everywhere: true,
      };
    }
    case 'killed':
      return {
        title: `Workflow killed: ${w.name}`,
        message: joinParts([`${w.agentsFinished}/${w.agentsStarted} agents`, duration]),
        level: 'warning',
        everywhere: false,
      };
    case 'stopped':
      return {
        title: `Workflow stopped: ${w.name}`,
        message: `${w.session} disconnected while it ran`,
        level: 'warning',
        everywhere: false,
      };
  }
}

interface Entry {
  workflow: HubWorkflow;
  everRunning: boolean;
}

export class WorkflowBook {
  private entries = new Map<string, Entry>();

  report(sessionId: string, session: string, workflows: WorkflowInfo[], _now: number): WorkflowEvent[] {
    const events: WorkflowEvent[] = [];
    const reported = new Set<string>();
    for (const info of workflows) {
      reported.add(info.runId);
      const prev = this.entries.get(info.runId);
      const workflow: HubWorkflow = { ...info, sessionId, session };
      const everRunning = (prev?.everRunning ?? false) || info.status === 'running';
      this.entries.set(info.runId, { workflow, everRunning });
      if (
        prev?.everRunning
        && (prev.workflow.status === 'running' || prev.workflow.status === 'stopped')
        && (info.status === 'completed' || info.status === 'failed' || info.status === 'killed')
      ) {
        events.push({ kind: info.status, workflow: { ...workflow } });
      }
    }
    for (const [runId, entry] of this.entries) {
      if (entry.workflow.sessionId === sessionId && !reported.has(runId)) this.entries.delete(runId);
    }
    return events;
  }

  disconnect(sessionId: string, now: number): WorkflowEvent[] {
    const events: WorkflowEvent[] = [];
    for (const entry of this.entries.values()) {
      if (entry.workflow.sessionId !== sessionId || entry.workflow.status !== 'running') continue;
      entry.workflow = { ...entry.workflow, status: 'stopped', finishedAt: now };
      events.push({ kind: 'stopped', workflow: { ...entry.workflow } });
    }
    return events;
  }

  all(now: number): HubWorkflow[] {
    const running: HubWorkflow[] = [];
    const finished: HubWorkflow[] = [];
    for (const [runId, entry] of this.entries) {
      const w = entry.workflow;
      if (w.status === 'running') running.push({ ...w });
      else if ((w.finishedAt ?? 0) < now - KEEP_FINISHED_MS) this.entries.delete(runId);
      else finished.push({ ...w });
    }
    running.sort((x, y) => (y.startedAt ?? 0) - (x.startedAt ?? 0) || (x.runId < y.runId ? -1 : x.runId > y.runId ? 1 : 0));
    finished.sort((x, y) => (y.finishedAt ?? 0) - (x.finishedAt ?? 0));
    return [...running, ...finished.slice(0, MAX_FINISHED)];
  }
}
