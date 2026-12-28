import { resetText } from './flow-limits.js';
import { t } from './i18n.js';
import { formatToolName, openPermissions } from './permissions.js';
import { openQuestions } from './questions.js';
import { state } from './state.js';

const firstLine = (text) => text.split('\n')[0].trim();

export function waitingOf(id) {
  const permissions = openPermissions(id);
  const questions = openQuestions(id);
  const unanswered = [
    ...permissions.filter((r) => r.sent === null)
      .map((r) => ({ kind: 'permission', since: r.timestamp, text: t('row.waitPermission', { tool: formatToolName(r.toolName, r.inputPreview) }) })),
    ...questions.filter((q) => q.state === 'open')
      .map((q) => ({ kind: 'question', since: q.time, text: t('row.waitQuestion', { text: firstLine(q.questions[0].question) }) })),
  ];

  // The status stays waiting_input until an answer has arrived, so it says nothing while one is on its way.
  const answering = unanswered.length < permissions.length + questions.length;
  const session = state.sessions[id];
  if (session?.status === 'waiting_input' && !answering) {
    unanswered.push({ kind: 'input', since: session.waitingSince, text: t('row.waitInput') });
  }
  if (!unanswered.length) return null;
  return { ...unanswered[0], since: Math.min(...unanswered.map((w) => w.since)) };
}

export function reasonOf({ path }, { kind, nodeId, taskId, permission, why, autoOff, ruling }) {
  // A task that is done in order is named only by the ruling.
  const step = ruling?.taskId ?? taskId ?? path.find(({ id }) => id === nodeId)?.label ?? nodeId;
  if (ruling) return t(ruling.unjudged ? 'wait.findings' : 'wait.newFindings', { step, n: ruling.fresh });
  if (kind === 'repo_changed' && path.find(({ id }) => id === nodeId)?.kind === 'job') return t('wait.jobRepoChanged', { step });
  if (kind === 'job') return t(`wait.job.${why}`, { step });
  return t(`wait.${autoOff ? 'auto_off' : permission ? 'permission' : kind}`, { step });
}

function resumeOf({ kind, auto, resetsAt }) {
  if (kind !== 'limit_wait' || !auto) return '';
  return typeof resetsAt === 'number' ? t('run.resumesAt', { time: resetText(resetsAt, Date.now()) }) : t('run.resetUnknown');
}

export function waitingOfRun(card) {
  const { waits } = card;
  if (!waits.length) return null;
  const ofStep = waits.find(({ taskId }) => taskId === undefined);
  const told = ofStep ?? waits[0];
  const text = !ofStep && waits.length > 1 ? t('wait.tasks', { n: waits.length })
    : [reasonOf(card, told), resumeOf(told)].filter(Boolean).join(' · ');
  return { kind: told.kind, since: Math.min(...waits.map((w) => w.since)), text };
}

export function waitingTitle(id, { kind, text }) {
  if (kind === 'question') return t('ask.title');
  if (kind === 'input') return text;
  const [first, ...others] = openPermissions(id).filter((r) => r.sent === null);
  if (others.length) return t('perm.count', { n: others.length + 1 });
  return t('perm.title', { tool: formatToolName(first.toolName, first.inputPreview) });
}
