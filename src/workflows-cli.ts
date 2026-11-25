import { formatDuration, formatTokenCount, type HubWorkflow } from './shared/workflows.js';
import { DEFAULT_HUB_HOST, DEFAULT_HUB_PORT } from './shared/constants.js';
import { hubUrlHost } from './shared/hub-url.js';
import type { AppConfig } from './shared/types.js';

const USAGE = 'Usage: claude-alarm workflows [--json]';

export function resolveWorkflowsHub(config: Partial<AppConfig['hub']>, env: NodeJS.ProcessEnv = process.env) {
  const host = hubUrlHost(env.CLAUDE_ALARM_HUB_HOST ?? config.host ?? DEFAULT_HUB_HOST);
  const port = env.CLAUDE_ALARM_HUB_PORT ? parseInt(env.CLAUDE_ALARM_HUB_PORT, 10) : config.port ?? DEFAULT_HUB_PORT;
  const token = env.CLAUDE_ALARM_HUB_TOKEN ?? config.token;
  return { baseUrl: `http://${host}:${port}`, token, tokenFromEnv: env.CLAUDE_ALARM_HUB_TOKEN !== undefined };
}

function joinParts(parts: (string | undefined)[]): string {
  return parts.filter((p): p is string => typeof p === 'string' && p !== '').join(' · ');
}

function clock(ms: unknown): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function tokensOut(n: unknown): string {
  const t = formatTokenCount(n);
  return t ? `${t} out` : '';
}

function phaseProgress(w: HubWorkflow): string {
  if (!w.currentPhase || w.phases.length === 0) return w.currentPhase ?? '';
  const i = w.phases.findIndex((p) => p.title === w.currentPhase);
  return i < 0 ? w.currentPhase : `${w.currentPhase} ${i + 1}/${w.phases.length} phases`;
}

function runningLines(w: HubWorkflow, now: number): string[] {
  const where = w.targetRepo ? `${w.session} → ${w.targetRepo} (guess)` : w.session;
  const elapsed = typeof w.startedAt === 'number' ? formatDuration(now - w.startedAt) : '';
  const lines = [
    `  ${w.name}  ${where}`,
    `    ${joinParts([phaseProgress(w), `${w.agentsFinished}/${w.agentsStarted} agents`, elapsed, tokensOut(w.outputTokens)])}`,
  ];
  if (w.runningLabels.length > 0) lines.push(`    now: ${w.runningLabels.join(', ')}`);
  return lines;
}

const MARKS: Record<string, string> = { completed: '✓', failed: '✗', killed: '■', stopped: '■' };

function finishedLine(w: HubWorkflow): string {
  const duration = typeof w.durationMs === 'number'
    ? formatDuration(w.durationMs)
    : typeof w.finishedAt === 'number' && typeof w.startedAt === 'number' ? formatDuration(w.finishedAt - w.startedAt) : '';
  let tail = '';
  if (w.status === 'failed') tail = (w.error ?? '').split(/\r?\n/)[0].trim();
  else if (w.status === 'killed' || w.status === 'stopped') tail = w.status;
  const details = joinParts([w.session, clock(w.finishedAt), duration, tokensOut(w.outputTokens), tail]);
  return `  ${MARKS[w.status] ?? '■'} ${w.name}  ${details}`;
}

export function formatWorkflowList(workflows: HubWorkflow[], now: number): string {
  if (workflows.length === 0) return 'No workflows.';
  const running = workflows.filter((w) => w.status === 'running');
  const finished = workflows.filter((w) => w.status !== 'running');
  const lines: string[] = [];
  if (running.length > 0) {
    lines.push('Running');
    for (const w of running) lines.push(...runningLines(w, now));
  }
  if (finished.length > 0) {
    lines.push('Finished');
    for (const w of finished) lines.push(finishedLine(w));
  }
  return lines.join('\n');
}

export async function workflowsCommand(
  argv: string[],
  deps: { fetch: typeof fetch; baseUrl: string; token?: string; tokenFromEnv?: boolean; out: (s: string) => void; err: (s: string) => void },
): Promise<number> {
  const json = argv.length === 1 && argv[0] === '--json';
  if (argv.length > 1 || (argv.length === 1 && !json)) {
    deps.err(USAGE);
    return 1;
  }

  let res: Response;
  try {
    res = await deps.fetch(`${deps.baseUrl}/api/workflows`, {
      headers: deps.token ? { Authorization: `Bearer ${deps.token}` } : {},
    });
  } catch {
    deps.err(`Hub is not running at ${deps.baseUrl}. Start it with: claude-alarm hub start -d`);
    return 1;
  }
  if (res.status === 401) {
    const source = deps.tokenFromEnv ? 'CLAUDE_ALARM_HUB_TOKEN' : '~/.claude-alarm/config.json (claude-alarm token)';
    deps.err(`The hub rejected the token in ${source}.`);
    return 1;
  }
  if (!res.ok) {
    deps.err(res.status === 404 ? 'Hub answered 404. Update and restart the hub.' : `Hub answered ${res.status}.`);
    return 1;
  }

  const body = await res.json().catch(() => undefined) as { workflows?: unknown } | undefined;
  if (!Array.isArray(body?.workflows)) {
    deps.err(`Hub answered ${res.status} with an unexpected body.`);
    return 1;
  }
  const workflows = body.workflows as HubWorkflow[];
  deps.out(json ? JSON.stringify({ workflows }, null, 2) : formatWorkflowList(workflows, Date.now()));
  return 0;
}
