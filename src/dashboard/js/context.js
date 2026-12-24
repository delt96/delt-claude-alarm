import { $, keyed } from './dom.js';
import { formatTokens } from './format.js';
import { t } from './i18n.js';
import { refresh, register } from './render.js';
import { chosenSession, percentLeft, tokenLevel } from './sessions.js';
import { state } from './state.js';
import { esc } from './text.js';

function contextHtml({ contextTokens: tokens, contextTokensDelta: delta, control = {} }) {
  const { advice, compactAt } = control;
  const near = tokenLevel(tokens, control) === 'red' ? ' class="near"' : '';
  const line = (text, look = '') => `<p${look}>${esc(text)}</p>`;
  return `<div><div class="rh"><h2>${esc(t('context.title'))}</h2><span class="num muted" title="${esc(t('context.tokens', { n: tokens.toLocaleString('en-US') }))}">${formatTokens(tokens)}</span></div>`
    + (compactAt > 0
      ? `<div class="bar" aria-hidden="true"><i${near} style="width:${Math.min(100, Math.round((tokens / compactAt) * 100))}%"></i></div>`
        + line(t('context.compactAt', { at: formatTokens(compactAt), n: percentLeft(tokens, compactAt) }), near)
      : '')
    + (delta ? line(t('context.delta', { n: (delta < 0 ? '\u2212' : '+') + formatTokens(Math.abs(delta)) })) : '')
    + (advice ? line(t('command.advised', { command: advice }), ' class="near"') : '')
    + '</div>';
}

function drawContext() {
  const session = state.view === 'chat' ? chosenSession() : null;
  const shown = session && formatTokens(session.contextTokens) ? [session] : [];
  $('#context').hidden = !shown.length;
  keyed($('#context'), shown, { key: () => 'context', html: contextHtml });
  // The same place shows the steps of a run.
  refresh('steps');
}

export function initContext() {
  register('context', drawContext);
}
