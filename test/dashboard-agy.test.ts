import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../src/dashboard/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const PLACEHOLDER = "agy sessions can't take messages from the dashboard yet — answer in the agy terminal";
const DEFAULT_PLACEHOLDER = 'Send a message to session... (Shift+Enter for new line)';

function fnSource(name: string): string {
  const start = html.indexOf(`  function ${name}(`);
  assert.ok(start > 0, `${name} not found`);
  const end = html.indexOf('\n  }\n', start);
  return html.slice(start, end + 5);
}

function el() {
  return { disabled: false, placeholder: '', innerHTML: '', hidden: false, focus() {} };
}

function load(sessions: Record<string, any>, selected: string | null = null) {
  const nodes: Record<string, any> = { '#msgInput': el(), '#sendBtn': el(), '#attachBtn': el(), '#sessionsList': el() };
  const ctx: Record<string, any> = {
    $: (sel: string) => nodes[sel],
    state: {
      sessions,
      selectedSession: selected,
      unread: {},
      messages: {},
      sessionMeta: { names: {}, order: [] },
      closeArmed: null,
      pendingSelect: null,
    },
    esc: (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    document: { querySelectorAll: () => [] },
    getOrderedSessionIds: () => Object.keys(sessions),
    closeStep: () => 'arm',
    tokenChipHtml: () => '',
    workflowChipHtml: () => '',
    bindSessionCards: () => {},
    renderMessages: () => {},
    clearPendingImage: () => {},
  };
  vm.createContext(ctx);
  const names = ['sessionDisplayName', 'agentName', 'normName', 'folderName', 'sessionNames', 'mentionTargets', 'inputLock', 'applyInputLock', 'updateImageUI', 'canAttachImage', 'selectSession', 'renderSessions'];
  vm.runInContext(names.map(fnSource).join('\n'), ctx);
  return { ctx, nodes };
}

const sess = (id: string, extra: Record<string, unknown> = {}) => ({
  id, name: id, status: 'idle', connectedAt: 0, isLocal: true, ...extra,
});

test('agentName calls an agy session agy', () => {
  const { ctx } = load({});
  assert.equal(ctx.agentName({ agentKind: 'agy' }), 'agy');
  assert.equal(ctx.agentName({ agentKind: 'codex' }), 'Codex');
  assert.equal(ctx.agentName({}), 'Claude');
});

test('inputLock gives the placeholder for agy and null for the others', () => {
  const { ctx } = load({});
  assert.equal(ctx.inputLock({ agentKind: 'agy' }), PLACEHOLDER);
  assert.equal(ctx.inputLock({ agentKind: 'codex' }), null);
  assert.equal(ctx.inputLock({}), null);
  assert.equal(ctx.inputLock(undefined), null);
});

test('the session card shows an agy badge only for agy sessions', () => {
  const { ctx, nodes } = load({ a: sess('a', { agentKind: 'agy' }), c: sess('c', { agentKind: 'claude' }), x: sess('x', { agentKind: 'codex' }) });
  ctx.renderSessions();
  const cards = nodes['#sessionsList'].innerHTML.split('<div class="session-card');
  const card = (id: string) => cards.find((c: string) => c.includes(`data-id="${id}"`)) as string;
  assert.ok(card('a').includes('<span class="agent-badge">agy</span>'));
  assert.ok(!card('c').includes('agent-badge'));
  assert.ok(card('x').includes('<span class="agent-badge">Codex</span>'));
});

test('selecting an agy session locks input, send and attach; switching back restores them', () => {
  const { ctx, nodes } = load({ a: sess('a', { agentKind: 'agy', channelEnabled: false }), c: sess('c') });
  ctx.selectSession('a');
  assert.equal(nodes['#msgInput'].disabled, true);
  assert.equal(nodes['#sendBtn'].disabled, true);
  assert.equal(nodes['#attachBtn'].disabled, true);
  assert.equal(nodes['#msgInput'].placeholder, PLACEHOLDER);
  ctx.selectSession('c');
  assert.equal(nodes['#msgInput'].disabled, false);
  assert.equal(nodes['#sendBtn'].disabled, false);
  assert.equal(nodes['#attachBtn'].disabled, false);
  assert.equal(nodes['#msgInput'].placeholder, DEFAULT_PLACEHOLDER);
});

test('re-rendering while an agy session stays selected keeps the lock', () => {
  const { ctx, nodes } = load({ a: sess('a', { agentKind: 'agy' }) });
  ctx.selectSession('a');
  nodes['#msgInput'].disabled = false;
  nodes['#sendBtn'].disabled = false;
  nodes['#msgInput'].placeholder = 'x';
  ctx.renderSessions();
  assert.equal(nodes['#msgInput'].disabled, true);
  assert.equal(nodes['#sendBtn'].disabled, true);
  assert.equal(nodes['#attachBtn'].disabled, true);
  assert.equal(nodes['#msgInput'].placeholder, PLACEHOLDER);
});

test('renderSessions with nothing selected leaves the input alone', () => {
  const { ctx, nodes } = load({ c: sess('c') });
  nodes['#msgInput'].disabled = true;
  nodes['#sendBtn'].disabled = true;
  ctx.renderSessions();
  assert.equal(nodes['#msgInput'].disabled, true);
  assert.equal(nodes['#sendBtn'].disabled, true);
});

test('mentionTargets is empty while an agy session is selected, and agy sessions are never targets', () => {
  const sessions = {
    a: sess('a', { agentKind: 'agy' }),
    c1: sess('c1', { peerName: 'one' }),
    c2: sess('c2', { peerName: 'two' }),
  };
  assert.equal(load(sessions, 'a').ctx.mentionTargets().length, 0);
  const ids = Array.from(load(sessions, 'c1').ctx.mentionTargets(), (s: any) => s.id);
  assert.deepEqual(ids, ['c2']);
});

function loadImages(session: Record<string, unknown>) {
  const preview = { classList: { add() {}, remove() {} }, src: '', textContent: '' };
  const state: Record<string, any> = { selectedSession: 's1', sessions: { s1: session }, pendingImage: null };
  const ctx: Record<string, any> = {
    $: () => preview,
    state,
    alert() {},
    FileReader: class {
      onload: () => void = () => {};
      result = 'data:image/png;base64,AAAA';
      readAsDataURL() { this.onload(); }
    },
  };
  vm.createContext(ctx);
  vm.runInContext(['canAttachImage', 'handleImageFile', 'clearPendingImage'].map(fnSource).join('\n'), ctx);
  return { ctx, state };
}

const png = { type: 'image/png', size: 10, name: 'a.png' };

test('pasting or dropping an image is ignored for an agy session and works for Claude', () => {
  const agy = loadImages({ id: 's1', isLocal: true, agentKind: 'agy' });
  agy.ctx.handleImageFile(png);
  assert.equal(agy.state.pendingImage, null);
  const claude = loadImages({ id: 's1', isLocal: true });
  claude.ctx.handleImageFile(png);
  assert.equal(claude.state.pendingImage.name, 'a.png');
});

test('a staged image is dropped when an agy session is selected', () => {
  const { ctx, nodes } = load({ a: sess('a', { agentKind: 'agy' }), c: sess('c') });
  let cleared = 0;
  ctx.clearPendingImage = () => { cleared++; };
  ctx.selectSession('c');
  assert.equal(cleared, 0);
  ctx.selectSession('a');
  assert.equal(cleared, 1);
  assert.equal(nodes['#attachBtn'].disabled, true);
});
