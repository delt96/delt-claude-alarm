import { $, keyed, setText } from './dom.js';
import { applyLanguage } from './i18n.js';
import { lock } from './presses.js';
import { refresh, register } from './render.js';
import { request, wordsOf } from './request.js';
import { state } from './state.js';
import { esc } from './text.js';

const SAVED = { key: 'common.saved', fine: true };
const NEED_BOTH = { key: 'tg.needBoth' };

function drawStatus(el, status) {
  setText(el, wordsOf(status));
  el.classList.toggle('set-error', !!status && !status.fine);
}

// Save stays locked until a read succeeds: saving a list that was never read would erase the stored one.
async function loadWebhooks() {
  const { webhook } = state;
  // During a save the hub may still answer with the old values; the screen already holds the new ones.
  if (webhook.saving) return;
  const read = ++webhook.read;
  Object.assign(webhook, { ready: false, failed: false });
  refresh('webhook');
  const { webhooks, error } = await request('/api/webhooks');
  if (read !== webhook.read) return;
  const problem = error ?? (Array.isArray(webhooks) ? null : { key: 'hook.unreadable' });
  Object.assign(webhook, { rows: problem ? null : webhooks.map(toRow), ready: !problem, failed: !!problem, status: problem });
  refresh('webhook');
}

const toRow = (hook) => ({ id: String(++state.webhook.lastRow), hook });
const rowOf = (el) => state.webhook.rows.findIndex(({ id }) => id === el.closest('[data-row]')?.dataset.row);

function changeWebhooks(change) {
  change(state.webhook.rows);
  state.webhook.edits++;
  state.webhook.status = null;
  refresh('webhook');
}

async function saveWebhooks() {
  const { webhook } = state;
  const { edits } = webhook;
  webhook.saving = true;
  refresh('webhook');
  const { error } = await request('/api/webhooks', { webhooks: webhook.rows.map(({ hook }) => hook).filter(({ url }) => url.trim()) });
  webhook.saving = false;
  if (error || edits === webhook.edits) webhook.status = error ?? SAVED;
  refresh('webhook');
}

const ROW = '<input class="field path" type="text" data-t-label="hook.url" placeholder="https://hooks.slack.com/services/…" autocomplete="off" autocapitalize="off" spellcheck="false">'
  + '<button class="btn bare bad" type="button" data-t="common.remove"></button>';

function drawWebhooks() {
  const { rows, ready, saving, status } = state.webhook;
  const list = $('#webhookList');
  // The address is not in the markup, which would make each letter that is typed draw the field anew.
  keyed(list, rows ?? [], { key: ({ id }) => id, html: ({ id }) => `<div class="hook" data-row="${id}">${ROW}</div>` });
  applyLanguage(list);
  [...list.children].forEach((row, i) => {
    const box = row.querySelector('input');
    if (box.value !== rows[i].hook.url) box.value = rows[i].hook.url;
  });
  $('#webhookEmpty').hidden = rows?.length !== 0;
  lock($('#webhookAdd'), !ready);
  lock($('#webhookSave'), !ready || saving);
  drawStatus($('#webhookStatus'), status);
}

// The hub sends the saved token as "12345678...", and gets it back like that when it was not changed.
const masked = (token) => `${token.slice(0, 8)}...`;
const isMasked = (token) => token.includes('...');

const fields = () => ({ token: $('#tgBotToken').value, chatId: $('#tgChatId').value, enabled: $('#tgEnabled').checked });
const typed = () => ({ botToken: $('#tgBotToken').value.trim(), chatId: $('#tgChatId').value.trim() });

async function loadTelegram(keepEdits = false) {
  const { telegram } = state;
  if (telegram.saving) return;
  const read = ++telegram.read;
  // What stood in the fields when they could not be filled. What differs from it has been typed since.
  const failed = keepEdits ? telegram.failed : null;
  const before = fields();
  Object.assign(telegram, { ready: false, failed: null });
  refresh('telegram');
  const { telegram: saved, error = null } = await request('/api/telegram');
  if (read !== telegram.read) return;
  Object.assign(telegram, { loadError: error, status: null });
  if (error) {
    telegram.failed = failed ?? before;
    if (!failed) telegram.step = 1;
  } else {
    const now = fields();
    const isEdited = (name) => failed !== null && now[name] !== failed[name];
    if (!isEdited('token') && (!now.token || isMasked(now.token))) $('#tgBotToken').value = saved?.botToken ?? '';
    if (!isEdited('chatId')) $('#tgChatId').value = saved?.chatId ?? '';
    if (!isEdited('enabled')) $('#tgEnabled').checked = !!saved?.enabled;
    if (!Object.keys(now).some(isEdited)) telegram.step = !saved?.botToken ? 1 : saved.chatId ? 3 : 2;
    telegram.ready = true;
  }
  refresh('telegram');
}

const stepOf = (step) => $(`#tgStep${step}`);

// The pressed button goes away with its step, so the focus goes to the new one.
function goTo(step) {
  state.telegram.step = step;
  refresh('telegram');
  stepOf(step).focus();
}

function goOnWith(field, step) {
  const isEmpty = !field.value.trim();
  field.setAttribute('aria-invalid', String(isEmpty));
  if (isEmpty) return;
  if (step === 3) state.telegram.status = null;
  goTo(step);
}

function tell(status) {
  state.telegram.status = status;
  refresh('telegram');
}

async function detectChats() {
  const { telegram } = state;
  const { botToken } = typed();
  const usable = botToken && !isMasked(botToken);
  const detect = usable ? { key: 'tg.detecting', fine: true } : { key: 'tg.needToken' };
  telegram.detect = detect;
  if (usable) telegram.chats = [];
  refresh('telegram');
  if (!usable) return;
  const { chats = [], error } = await request('/api/telegram/detect', { botToken });
  if (telegram.detect !== detect) return;
  telegram.chats = chats;
  telegram.detect = error ?? (chats.length ? { key: 'tg.found', params: { n: chats.length }, fine: true } : { key: 'tg.noMessages' });
  refresh('telegram');
}

async function sendTest() {
  const { botToken, chatId } = typed();
  if (!botToken || !chatId) return tell(NEED_BOTH);
  const { ok, error } = await request('/api/telegram/test', { botToken, chatId });
  if (ok) tell({ key: 'tg.testSent', fine: true });
  else tell(!error || error.key === 'common.failed' ? { key: 'tg.testFailed' } : error);
}

async function saveTelegram() {
  const { telegram } = state;
  const { botToken, chatId } = typed();
  if (!botToken || !chatId) return tell(NEED_BOTH);
  telegram.saving = true;
  refresh('telegram');
  const { error } = await request('/api/telegram', { telegram: { botToken, chatId, enabled: $('#tgEnabled').checked } });
  telegram.saving = false;
  tell(error ?? SAVED);
}

function drawTelegram() {
  const { step, ready, saving, loadError, status, detect, chats } = state.telegram;
  const { botToken, chatId } = typed();
  setText($('#tgLoadError'), wordsOf(loadError));
  for (const n of [1, 2, 3]) stepOf(n).hidden = n !== step;
  const list = $('#tgChatList');
  keyed(list, chats, {
    key: ({ id }) => id,
    html: ({ id, name, type }) => `<button class="choice" type="button" data-chat="${esc(id)}"><b>${esc(name)}</b><span class="muted">${esc(type)} · ${esc(id)}</span></button>`,
  });
  for (const chat of list.children) chat.setAttribute('aria-pressed', String(chat.dataset.chat === chatId));
  list.hidden = !chats.length;
  drawStatus($('#tgDetectStatus'), detect);
  setText($('#tgSummaryToken'), masked(botToken));
  setText($('#tgSummaryChatId'), chatId);
  drawStatus($('#tgStatus'), status);
  lock($('#tgSave'), !ready || saving);
}

export function loadNotifySettings() {
  void loadWebhooks();
  void loadTelegram();
}

export function retryNotifySettings(tab) {
  if (tab === 'webhook' && state.webhook.failed) void loadWebhooks();
  if (tab === 'telegram' && state.telegram.failed) void loadTelegram(true);
}

export function initNotifySettings() {
  register('webhook', drawWebhooks);
  register('telegram', drawTelegram);

  $('#webhookList').addEventListener('input', ({ target }) => changeWebhooks((rows) => { rows[rowOf(target)].hook.url = target.value; }));
  $('#webhookList').addEventListener('click', ({ target }) => {
    if (target.closest('button')) changeWebhooks((rows) => rows.splice(rowOf(target), 1));
  });
  $('#webhookAdd').addEventListener('click', () => changeWebhooks((rows) => rows.push(toRow({ url: '' }))));
  $('#webhookSave').addEventListener('click', saveWebhooks);
  $('#webhookCancel').addEventListener('click', loadWebhooks);

  $('#tgNextStep2').addEventListener('click', () => goOnWith($('#tgBotToken'), 2));
  $('#tgNextStep3').addEventListener('click', () => goOnWith($('#tgChatId'), 3));
  $('#tgBackStep1').addEventListener('click', () => goTo(1));
  $('#tgBackStep2').addEventListener('click', () => goTo(2));
  $('#tgDetect').addEventListener('click', detectChats);
  $('#tgChatList').addEventListener('click', ({ target }) => {
    const chat = target.closest('button');
    if (!chat) return;
    $('#tgChatId').value = chat.dataset.chat;
    refresh('telegram');
  });
  $('#tgChatId').addEventListener('input', () => refresh('telegram'));
  $('#tgTest').addEventListener('click', sendTest);
  $('#tgSave').addEventListener('click', saveTelegram);
  $('#tgCancel').addEventListener('click', async () => {
    if (state.telegram.saving) return;
    // A typed token would be kept.
    $('#tgBotToken').value = '';
    await loadTelegram();
    const { step } = state.telegram;
    if (step !== 3 && [document.body, $('#tgCancel')].includes(document.activeElement)) stepOf(step).focus();
  });
}
