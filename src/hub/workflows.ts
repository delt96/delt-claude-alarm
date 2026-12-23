import type { NotifyLevel } from '../shared/types.js';
import { formatDuration, formatTokenCount, MAX_WORKFLOW_PARTS, WORKFLOWS_PER_MESSAGE } from '../shared/workflows.js';
import { hubText, type HubTextKey } from '../shared/hub-text.js';
import type { Language } from '../shared/language.js';
import type { HubWorkflow, WorkflowInfo, WorkflowPhase, WorkflowStatus } from '../shared/workflows.js';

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
    if (out.length >= WORKFLOWS_PER_MESSAGE) break;
    const w = readWorkflow(item);
    if (!w || seen.has(w.runId)) continue;
    seen.add(w.runId);
    out.push(w);
  }
  return out;
}

export class WorkflowSnapshots {
  private latest = -1;
  private pending?: { count: number; next: number; workflows: WorkflowInfo[] };

  receive(rawWorkflows: unknown, part: unknown): WorkflowInfo[] | undefined {
    if (part === undefined) {
      this.pending = undefined;
      return readWorkflowReport(rawWorkflows);
    }
    if (!part || typeof part !== 'object') return undefined;
    const { snapshot, index, count } = part as Record<string, unknown>;
    if (!isCount(snapshot) || !isCount(index) || !isCount(count) || count < 2 || count > MAX_WORKFLOW_PARTS || index >= count) {
      return undefined;
    }
    if (!Array.isArray(rawWorkflows) || rawWorkflows.length > WORKFLOWS_PER_MESSAGE) return undefined;
    if (snapshot < this.latest) return undefined;
    if (snapshot > this.latest) {
      this.latest = snapshot;
      this.pending = index === 0 ? { count, next: 0, workflows: [] } : undefined;
    }
    const pending = this.pending;
    if (!pending || pending.count !== count || pending.next !== index) return undefined;
    pending.workflows.push(...readWorkflowReport(rawWorkflows));
    pending.next++;
    if (pending.next < count) return undefined;
    this.pending = undefined;
    return pending.workflows;
  }
}

function joinParts(parts: string[]): string {
  return parts.filter((p) => p !== '').join(' · ');
}

function durationOf(w: HubWorkflow, language: Language): string {
  if (w.durationMs !== undefined) return formatDuration(w.durationMs, language);
  if (w.finishedAt !== undefined && w.startedAt !== undefined) return formatDuration(w.finishedAt - w.startedAt, language);
  return '';
}

export function workflowNotice(event: WorkflowEvent, language: Language): { title: string; message: string; level: NotifyLevel; everywhere: boolean } {
  const w = event.workflow;
  const duration = durationOf(w, language);
  const title = (key: HubTextKey) => hubText(language, key, { name: w.name });
  const agents = (n: number | string) => hubText(language, 'workflowAgents', { n });
  switch (event.kind) {
    case 'completed': {
      const tokens = formatTokenCount(w.outputTokens);
      return {
        title: title('workflowDone'),
        message: joinParts([agents(w.agentsStarted), duration, tokens ? hubText(language, 'workflowOut', { n: tokens }) : '']),
        level: 'success',
        everywhere: true,
      };
    }
    case 'failed': {
      const firstLine = w.error?.split(/\r?\n/)[0] ?? '';
      const head = joinParts([agents(w.agentsStarted), duration]);
      return {
        title: title('workflowFailed'),
        message: firstLine ? `${head}\n${firstLine}` : head,
        level: 'error',
        everywhere: true,
      };
    }
    case 'killed':
      return {
        title: title('workflowKilled'),
        message: joinParts([agents(`${w.agentsFinished}/${w.agentsStarted}`), duration]),
        level: 'warning',
        everywhere: false,
      };
    case 'stopped':
      return {
        title: title('workflowStopped'),
        message: hubText(language, 'workflowCut', { session: w.session }),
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
  private disconnected = new Set<string>();
  private announced = new Map<string, { sessionId: string; at: number }>();

  report(sessionId: string, session: string, workflows: WorkflowInfo[], now: number): WorkflowEvent[] {
    this.disconnected.delete(sessionId);
    const events: WorkflowEvent[] = [];
    const reported = new Set<string>();
    for (const info of workflows) {
      const key = JSON.stringify([sessionId, info.runId]);
      if (reported.has(key)) continue;
      reported.add(key);
      const prev = this.entries.get(key) ?? this.takeOver(info.runId);
      const workflow: HubWorkflow = { ...info, sessionId, session };
      const everRunning = (prev?.everRunning ?? false) || info.status === 'running';
      this.entries.set(key, { workflow, everRunning });
      if (
        prev?.everRunning
        && (prev.workflow.status === 'running' || prev.workflow.status === 'stopped')
        && (info.status === 'completed' || info.status === 'failed' || info.status === 'killed')
      ) {
        const end = JSON.stringify([info.runId, info.status, info.finishedAt]);
        const announced = this.announced.get(end);
        if (!announced || announced.sessionId === sessionId || announced.at < now - KEEP_FINISHED_MS) {
          this.announced.set(end, { sessionId, at: now });
          events.push({ kind: info.status, workflow: { ...workflow } });
        }
      }
    }
    for (const [key, entry] of this.entries) {
      if (entry.workflow.sessionId === sessionId && !reported.has(key)) this.entries.delete(key);
    }
    return events;
  }

  private takeOver(runId: string): Entry | undefined {
    for (const owner of this.disconnected) {
      const key = JSON.stringify([owner, runId]);
      const entry = this.entries.get(key);
      if (!entry) continue;
      this.entries.delete(key);
      return entry;
    }
    return undefined;
  }

  disconnect(sessionId: string, now: number): WorkflowEvent[] {
    this.disconnected.add(sessionId);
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
    const owners = new Set<string>();
    for (const [key, entry] of this.entries) {
      const w = entry.workflow;
      if (w.status !== 'running' && (w.finishedAt ?? 0) < now - KEEP_FINISHED_MS) {
        this.entries.delete(key);
        continue;
      }
      owners.add(w.sessionId);
      if (w.status === 'running') running.push({ ...w });
      else finished.push({ ...w });
    }
    for (const owner of this.disconnected) if (!owners.has(owner)) this.disconnected.delete(owner);
    for (const [end, notice] of this.announced) if (notice.at < now - KEEP_FINISHED_MS) this.announced.delete(end);
    running.sort((x, y) => (y.startedAt ?? 0) - (x.startedAt ?? 0) || (x.runId < y.runId ? -1 : x.runId > y.runId ? 1 : 0));
    finished.sort((x, y) => (y.finishedAt ?? 0) - (x.finishedAt ?? 0));
    return [...running, ...finished.slice(0, MAX_FINISHED)];
  }
}
