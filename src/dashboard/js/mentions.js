import { $ } from './dom.js';
import { displayName, folderName, normName } from './sessions.js';
import { state } from './state.js';
import { esc } from './text.js';

const namesOf = (session) => [state.sessionMeta.names[session.id], folderName(session), session.peerName].filter(Boolean);
const isClaude = ({ agentKind }) => agentKind !== 'codex' && agentKind !== 'agy';

// SendMessage only reaches sessions on the hub's own PC.
export function mentionTargets() {
  const from = state.sessions[state.selectedSession];
  if (!from?.isLocal || !isClaude(from)) return [];
  return Object.values(state.sessions).filter((s) => s.id !== from.id && s.isLocal && s.peerName);
}

export function resolveMention(name) {
  const wanted = normName(name);
  const found = mentionTargets().filter((s) => namesOf(s).some((n) => normName(n) === wanted));
  return found.length === 1 ? found[0] : null;
}

export function mentionLabel(session) {
  return [displayName(session), folderName(session), session.peerName].find((n) => resolveMention(n) === session) || session.peerName;
}

// Only a name that starts like that of a session counts, so pasted code like @Override or @types/x is left alone.
function looksLikeSession(name) {
  const written = normName(name);
  return Object.values(state.sessions).some((s) => namesOf(s).some((n) => written.startsWith(normName(n))));
}

function extractMentions(text) {
  const prose = text.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
  return [...prose.matchAll(/(^|\s)@(?:\[([^\]\n]+)\]|([^\s[\]]+))/g)].map(([raw, , bracketed, plain]) => ({
    raw: raw.trim(),
    name: bracketed ?? plain.replace(/[.,!?;:)]+$/, ''),
    bracketed: bracketed !== undefined,
  }));
}

// The routing line is agreed with the channel instructions in src/channel/server.ts (ROUTING): change both together.
export function buildRouting(text) {
  if (state.sessions[state.selectedSession]?.agentKind === 'codex') return { ok: true, content: text };
  const unknown = [];
  const lines = new Map();
  for (const { raw, name, bracketed } of extractMentions(text)) {
    const session = resolveMention(name);
    if (session) {
      if (!lines.has(session.id)) lines.set(session.id, `[claude-alarm] @${name} = SendMessage to "${session.peerName}"`);
    } else if (bracketed || looksLikeSession(name)) unknown.push(raw);
  }
  if (unknown.length) return { ok: false, unknown };
  return { ok: true, content: lines.size ? `${text}\n\n${[...lines.values()].join('\n')}` : text };
}

export function currentMentionQuery({ value, selectionStart }) {
  const before = value.slice(0, selectionStart);
  const found = /(?:^|\s)@(\[[^\]\n]*|[^\s[\]]*)$/.exec(before);
  return found && { start: before.length - found[1].length - 1, query: found[1].replace(/^\[/, '') };
}

function drawMentions() {
  const list = $('#mentions');
  const { ids = [], index } = state.mention ?? {};
  list.hidden = !state.mention;
  list.innerHTML = ids.map((id, i) => `<div class="mention" id="mention${i}" role="option" aria-selected="${i === index}" data-id="${esc(id)}">`
    + `<span>${esc(displayName(state.sessions[id]))}</span><span class="muted">${esc(folderName(state.sessions[id]))}</span></div>`).join('');
  if (!state.mention) return $('#msgInput').removeAttribute('aria-activedescendant');
  $('#msgInput').setAttribute('aria-activedescendant', `mention${index}`);
  list.children[index].scrollIntoView({ block: 'nearest' });
}

export function closeMentions() {
  state.mention = null;
  state.mentionLost = false;
  drawMentions();
}

export function updateMentions() {
  const found = currentMentionQuery($('#msgInput'));
  if (!found) return closeMentions();
  const wanted = normName(found.query);
  const ids = mentionTargets()
    .filter((s) => normName(displayName(s)).includes(wanted) || normName(folderName(s)).includes(wanted))
    .map((s) => s.id);
  if (!ids.length) return closeMentions();
  const chosen = state.mention?.ids[state.mention.index];
  state.mention = { ids, index: Math.max(0, ids.indexOf(chosen)), start: found.start };
  drawMentions();
}

// The sessions have changed, not the text. No other session takes the place of the chosen one: Enter may already be on its way.
export function refreshMentions() {
  if (!state.mention) return;
  const chosen = state.mention.ids[state.mention.index];
  updateMentions();
  if (state.mention?.ids[state.mention.index] === chosen) return;
  closeMentions();
  state.mentionLost = true;
}

function pickMention(id) {
  const box = $('#msgInput');
  const label = mentionLabel(state.sessions[id]);
  box.setRangeText(/\s/.test(label) ? `@[${label}] ` : `@${label} `, state.mention.start, box.selectionStart, 'end');
  closeMentions();
  box.focus();
  box.dispatchEvent(new Event('input', { bubbles: true }));
}

export function takeMentionKey(event) {
  if (!state.mention) {
    // Meant to pick the session that is gone. Without the list Enter would send the unfinished text.
    if (!state.mentionLost || event.shiftKey || (event.key !== 'Enter' && event.key !== 'Tab')) return false;
    if (!event.repeat) state.mentionLost = false;
    event.preventDefault();
    return true;
  }
  const { ids, index } = state.mention;
  const move = (step) => {
    state.mention.index = (index + step + ids.length) % ids.length;
    drawMentions();
  };
  if (event.key === 'ArrowDown') move(1);
  else if (event.key === 'ArrowUp') move(-1);
  else if (event.key === 'Enter' || event.key === 'Tab') {
    if (!event.repeat) pickMention(ids[index]);
  } else if (event.key === 'Escape') closeMentions();
  else return false;
  event.preventDefault();
  return true;
}

export function initMentions() {
  const box = $('#msgInput');
  box.addEventListener('blur', closeMentions);
  box.addEventListener('click', updateMentions);
  $('#mentions').addEventListener('mousedown', (event) => {
    const item = event.target.closest('.mention');
    if (!item) return;
    // The box keeps the focus, and the list with it.
    event.preventDefault();
    pickMention(item.dataset.id);
  });
}
