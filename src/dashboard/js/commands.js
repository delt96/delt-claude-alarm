import { showNotDelivered } from './composer.js';
import { $, setText } from './dom.js';
import { t } from './i18n.js';
import { refresh, register } from './render.js';
import { closeStep } from './sessions.js';
import { on, send } from './socket.js';
import { state } from './state.js';

const ARMED_MS = 3000;
// The channel server gives up after about 34 seconds; this covers a hub that never answers.
const ANSWER_MS = 40_000;

const armedAt = (id) => (state.clearArmed?.id === id ? state.clearArmed.at : null);

function drawCommands() {
  const id = state.selectedSession;
  const control = state.sessions[id]?.control;
  const pending = state.controlPending[id];
  $('#commands').hidden = !control;
  if (!control) return;
  for (const button of $('#commands').children) {
    const { command } = button.dataset;
    const armed = command === 'clear' && closeStep(armedAt(id), Date.now()) !== 'arm';
    const advised = control.advice === command;
    button.disabled = !state.connected || control.busy || pending !== undefined;
    button.classList.toggle('advised', advised);
    button.classList.toggle('armed', armed);
    button.title = control.busy ? t('command.busy') : t(advised ? 'command.advised' : 'command.run', { command });
    setText(button, pending?.kind === command ? t('command.running') : armed ? t('command.confirm') : `/${command}`);
  }
}

function pressCommand(kind) {
  const id = state.selectedSession;
  const control = state.sessions[id]?.control;
  if (!control || control.busy || state.controlPending[id]) return;
  if (kind === 'clear') {
    const step = closeStep(armedAt(id), Date.now());
    if (step === 'wait') return;
    if (step === 'arm') {
      state.clearArmed = { id, at: Date.now() };
      refresh('commands');
      setTimeout(() => refresh('commands'), ARMED_MS);
      return;
    }
    state.clearArmed = null;
  }
  const requestId = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  if (!send({ type: 'session_command', sessionId: id, requestId, kind })) {
    showNotDelivered(id, t('fail.command', { command: kind }), t('fail.noHub'));
    refresh('commands');
    return;
  }
  state.controlPending[id] = { requestId, kind };
  refresh('commands');
  setTimeout(() => takeResult({ sessionId: id, requestId, ok: false, reason: t('fail.noAnswer') }), ANSWER_MS);
}

function takeResult({ sessionId, requestId, ok, reason }) {
  const pending = state.controlPending[sessionId];
  if (pending?.requestId !== requestId) return;
  delete state.controlPending[sessionId];
  refresh('commands');
  const command = pending.kind;
  if (!ok) return showNotDelivered(sessionId, t('fail.command', { command }), reason || t('fail.unknown'));
  state.notifications.unshift({ sessionId, title: t('command.done', { command }), message: t('command.doneText', { command }), level: 'success', time: Date.now() });
  refresh('notifications');
}

export function initCommands() {
  register('commands', drawCommands);
  for (const button of $('#commands').children) button.addEventListener('click', () => pressCommand(button.dataset.command));
  on('session_command_result', takeResult);
}
