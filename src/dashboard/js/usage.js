import { keyed } from './dom.js';
import { agoText, formatClock, messageTime } from './format.js';
import { t } from './i18n.js';
import { register } from './render.js';
import { on } from './socket.js';
import { state } from './state.js';
import { esc } from './text.js';

const AGENTS = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
const HOT_PERCENT = 90;
const OLD_MS = 10 * 60_000;

const isKnown = (limit) => typeof limit?.usedPercent === 'number';
const isPast = ({ resetsAt }, now) => typeof resetsAt === 'number' && resetsAt <= now;

function shareHtml(limit, now, pausesAt) {
  if (!isKnown(limit)) return '<td></td>';
  if (isPast(limit, now)) return `<td class="muted">${esc(t('usage.reset'))}</td>`;
  const percent = Math.min(Math.max(Math.round(limit.usedPercent), 0), 100);
  const tips = [
    typeof limit.resetsAt === 'number' && t('usage.resetsAt', { time: messageTime(limit.resetsAt, now).title }),
    pausesAt !== undefined && t('usage.pauseAt', { n: pausesAt }),
  ].filter(Boolean);
  const tip = tips.length ? ` title="${esc(tips.join('\n'))}"` : '';
  return `<td class="num${percent >= (pausesAt ?? HOT_PERCENT) ? ' hot' : ''}"${tip}>${percent}%</td>`;
}

function usageHtml(agents, now) {
  const head = ['usage.title', 'usage.fiveHour', 'usage.resets', 'usage.week'].map((key) => `<th scope="col">${esc(t(key))}</th>`).join('');
  const rows = agents.map(([id, name, { fiveHour, sevenDay }]) => {
    const pausesAt = state.runsOffered ? state.pauseAt?.[id] : undefined;
    const resets = isKnown(fiveHour) && !isPast(fiveHour, now) ? formatClock(fiveHour.resetsAt) : '';
    return `<tr><th scope="row">${name}</th>${shareHtml(fiveHour, now, pausesAt)}<td class="num muted">${resets}</td>${shareHtml(sevenDay, now)}</tr>`;
  });
  // Also when it is not known when it was read.
  const old = agents.filter(([, , { updatedAt }]) => !(now - updatedAt <= OLD_MS)).map(([, name, { updatedAt }]) => `${name} ${agoText(updatedAt, now)}`);
  return `<div><table><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table>${old.length ? `<p class="muted">${esc(t('usage.readAt', { list: old.join(' · ') }))}</p>` : ''}</div>`;
}

function drawUsage() {
  const now = Date.now();
  const agents = Object.entries(AGENTS).map(([id, name]) => [id, name, state.usageLimits?.[id]])
    .filter(([, , limits]) => isKnown(limits?.fiveHour) || isKnown(limits?.sevenDay));
  for (const place of document.querySelectorAll('.usage')) {
    keyed(place, agents.length ? [agents] : [], { key: () => 'usage', html: () => usageHtml(agents, now) });
  }
}

export function initUsage() {
  register('usage', drawUsage);
  on('usage_limits', ({ limits }) => {
    state.usageLimits = limits;
    drawUsage();
  });
  // Both change where routines pause.
  for (const type of ['flow_runs', 'flow_config']) on(type, drawUsage);
}
