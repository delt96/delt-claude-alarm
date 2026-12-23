import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../src/dashboard/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function slice(from: string, to: string): string {
  const start = html.indexOf(from);
  const end = html.indexOf(to, start);
  assert.ok(start > 0 && end > start, 'anchors not found: ' + from);
  return html.slice(start, end);
}

class FakeClassList {
  private names = new Set<string>();
  add(name: string) { this.names.add(name); }
  remove(name: string) { this.names.delete(name); }
  contains(name: string) { return this.names.has(name); }
  toggle(name: string, on = !this.names.has(name)) {
    if (on) this.names.add(name); else this.names.delete(name);
    return on;
  }
  list() { return [...this.names].sort(); }
}

class FakeElement {
  classList = new FakeClassList();
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: any[] = [];
  value = '';
  textContent = '';
  hidden = false;
  checked = false;
  indeterminate = false;
  static focused: FakeElement | null = null;
  private locked = false;
  contentWindow: any;
  private listeners: Record<string, ((e: any) => unknown)[]> = {};
  private markup = '';
  private parsed: FakeElement[] = [];
  constructor(readonly tag = 'div') {}
  get disabled() { return this.locked; }
  // As in a browser: a control that gets disabled loses the focus and cannot take it.
  set disabled(value: boolean) {
    this.locked = value;
    if (value && FakeElement.focused === this) FakeElement.focused = null;
  }
  focus() { if (!this.disabled) FakeElement.focused = this; }
  get innerHTML() { return this.markup; }
  set innerHTML(value: string) {
    this.markup = value;
    this.parsed = [...value.matchAll(/<(input|button|span)\b([^>]*)>/g)].map(([, tag, attrs]) => {
      const el = new FakeElement(tag);
      for (const [, name, text] of attrs.matchAll(/([\w-]+)="([^"]*)"/g)) {
        el.attributes[name] = unescapeText(text);
        if (name === 'value') el.value = unescapeText(text);
        if (name.startsWith('data-')) el.dataset[name.slice(5)] = text;
      }
      return el;
    });
  }
  querySelectorAll(selector: string) {
    const data = /^\[data-(\w+)\]$/.exec(selector)?.[1];
    return this.parsed.filter((el) => (data ? data in el.dataset : el.tag === selector));
  }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  removeAttribute(name: string) { delete this.attributes[name]; }
  appendChild(child: any) { this.children.push(child); }
  replaceChildren(...children: any[]) { this.children = children; }
  addEventListener(type: string, fn: (e: any) => unknown) { (this.listeners[type] ??= []).push(fn); }
  fire(type: string, event: Record<string, unknown> = {}) {
    for (const fn of this.listeners[type] ?? []) fn({ target: this, preventDefault() {}, ...event });
  }
  click() { if (!this.disabled) this.fire('click'); }
}

type Reply = { status?: number; body?: unknown };
const FEATURES = '/api/settings/features';
const LOGINS = '/api/settings/logins';
const PARENT = 'C:\\work\\uzb';
const escapeText = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescapeText = (s: string) => s.replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');

function featureState(): any {
  return {
    codex: { enabled: true, status: 'running' },
    agy: { enabled: false, installed: true, setup: 'off' },
    flow: {
      enabled: true,
      ais: { codex: { on: true, installed: true }, gemini: { on: false, installed: true } },
      fullAccess: false,
      pauseAt: { claude: 80, codex: 80, gemini: 85 },
      repos: [{ id: 'alarm', path: 'C:\\work\\alarm' }],
    },
  };
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

function load() {
  const elements = new Map<string, FakeElement>();
  const $ = (selector: string): any => {
    if (selector === '#flowView iframe') return $('#flowView').children[0] ?? null;
    let el = elements.get(selector);
    if (!el) {
      assert.match(selector, /^#[\w-]+$/);
      const tag = html.match(new RegExp('<(\\w+)[^>]*\\bid="' + selector.slice(1) + '"[^>]*>'));
      assert.ok(tag, selector + ' is not in the page');
      el = new FakeElement(tag[1]);
      el.hidden = /\shidden[\s>]/.test(tag[0]);
      elements.set(selector, el);
    }
    return el;
  };
  const body = new FakeElement('body');
  FakeElement.focused = null;
  const server = {
    webhooks: [{ url: 'https://hooks.test/saved' }] as unknown,
    telegram: { botToken: '12345678...', chatId: '42', enabled: true } as Record<string, unknown>,
    features: featureState(),
    logins: { claude: 'in', codex: 'in', gemini: 'in' } as Record<string, string>,
  };
  const calls: { method: string; url: string; body?: any }[] = [];
  const replies: Record<string, () => Reply | Promise<Reply>> = {
    'GET /api/webhooks': () => ({ body: { webhooks: server.webhooks } }),
    'GET /api/telegram': () => ({ body: { telegram: server.telegram } }),
    'POST /api/webhooks': () => ({ body: { ok: true } }),
    'POST /api/telegram': () => ({ body: { ok: true } }),
    ['GET ' + FEATURES]: () => ({ body: server.features }),
    ['GET ' + LOGINS]: () => ({ body: server.logins }),
  };
  for (const path of ['codex', 'agy', 'flow', 'flow/ai', 'flow/full-access', 'flow/pause-at', 'flow/repos', 'flow/repos/delete']) {
    replies[`POST ${FEATURES}/${path}`] = () => ({ body: { ok: true } });
  }
  const page = new FakeElement('window');
  const sockets: any[] = [];
  const captured: ((e: any) => void)[] = [];
  const answers: any[] = [];
  const ctx: Record<string, any> = {
    $,
    state: {
      canConfigure: false, settingsPane: undefined, selectedSession: null, permissionRequests: {},
      ws: { send: (data: string) => answers.push(JSON.parse(data)) },
    },
    document: {
      get activeElement() { return FakeElement.focused ?? body; },
      body, createElement: (tag: string) => new FakeElement(tag),
      addEventListener: (type: string, fn: (e: any) => void, capture: unknown) => {
        assert.deepEqual([type, capture], ['keydown', true]);
        captured.push(fn);
      },
    },
    renderNotifications() {},
    renderMarkdown: (text: string) => text,
    window: page,
    location: { protocol: 'http:', host: '127.0.0.1:7900' },
    WebSocket: class { constructor() { sockets.push(this); } },
    hideTokenForm() {},
    confirm: () => assert.fail('nothing should be asked'),
    esc: escapeText,
    setTimeout: () => assert.fail('the settings screen must not leave by itself'),
    fetch: async (url: string, options: { method?: string; body?: string } = {}) => {
      const method = options.method ?? 'GET';
      calls.push({ method, url, ...(options.body && { body: JSON.parse(options.body) }) });
      const { status = 200, body } = await replies[method + ' ' + url]();
      return { ok: status < 400, status, json: async () => JSON.parse(JSON.stringify(body)) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(slice('  function escAttr(', '  function formatDuration('), ctx);
  vm.runInContext(slice('  // --- WebSocket ---', '  // --- flow helpers ---'), ctx);
  vm.runInContext(slice('  // --- flow helpers ---', '  // --- Render ---'), ctx);
  vm.runInContext(slice('  // --- Permission relay ---', '  // Flash title for attention'), ctx);
  vm.runInContext(slice('  // --- Settings screen ---', '  // Refresh relative times'), ctx);
  const posts = () => calls.filter((c) => c.method === 'POST');
  const reads = (url: string) => calls.filter((c) => c.method === 'GET' && c.url === url).length;
  const urls = () => $('#webhookList').querySelectorAll('input').map((el: FakeElement) => el.value);
  const visiblePanes = () => ['Features', 'Webhook', 'Telegram'].filter((name) => !$('#pane' + name).hidden);
  const currentNav = () => ['Features', 'Webhook', 'Telegram'].filter((name) => $('#nav' + name).attributes['aria-current'] === 'page');
  const open = async () => { $('#settingsToggle').click(); await settle(); };
  const openFeatures = async () => { ctx.applySettingsAccess(['feature_settings']); await open(); };
  const push = async () => { ctx.handleMessage({ type: 'features_changed' }); await settle(); };
  const press = async (row: string) => { $('#feature-' + row).click(); await settle(); };
  // As a browser does it: the document's capture listeners, then the element's own, then a button's click.
  const key = async (selector: string, name: string) => {
    let stopped = false;
    let prevented = false;
    const target = $(selector);
    const event = { target, key: name, shiftKey: false, stopPropagation() { stopped = true; }, preventDefault() { prevented = true; } };
    for (const fn of captured) fn(event);
    if (!stopped) target.fire('keydown', event);
    if (name === 'Enter' && !prevented && target.tag === 'button') target.click();
    await settle();
  };
  const askPermission = () => {
    ctx.state.selectedSession = 's1';
    ctx.state.permissionRequests = { s1: [{ requestId: 'r1', toolName: 'Bash', description: '', inputPreview: '{"command":"ls"}', resolved: false, choices: null }] };
  };
  const type = (path: string) => { $('#repoPath').value = path; $('#repoPath').fire('input'); };
  const answerRepos = (status: number, body: unknown) => { replies[`POST ${FEATURES}/flow/repos`] = () => ({ status, body }); };
  /** Presses Add for a parent folder; the hub answers with these repositories inside it. */
  const openPicker = async (names = ['internal\\api', 'manual', 'web'], extra: Record<string, unknown> = {}, added: string[] = []) => {
    answerRepos(400, {
      error: 'Not a git repository: ' + PARENT, ...extra,
      candidates: names.map((name) => ({ path: PARENT + '\\' + name, name, added: added.includes(name) })),
    });
    type(PARENT);
    $('#repoAdd').click();
    await settle();
  };
  const boxes = (): FakeElement[] => $('#repoChoices').querySelectorAll('[data-pick]');
  const pick = (index: number, on = true) => { boxes()[index].checked = on; boxes()[index].fire('change'); };
  const picker = () => ({
    open: !$('#repoPicker').hidden,
    picked: boxes().map((box) => box.checked),
    disabled: boxes().map((box) => box.disabled),
    added: $('#repoChoices').querySelectorAll('[data-added]').map((tag: FakeElement) => tag.textContent),
    add: !$('#repoPickAdd').disabled,
  });
  const shown = (row: string) => ({
    on: $('#feature-' + row).attributes['aria-checked'] === 'true',
    disabled: $('#feature-' + row).disabled,
    error: $(`#feature-${row}-error`).textContent,
  });
  return {
    ctx, $, body, server, calls, replies, posts, reads, urls, visiblePanes, currentNav, open,
    elements, page, sockets, openFeatures, push, press, shown, key, askPermission, answers,
    type, answerRepos, openPicker, boxes, pick, picker,
  };
}

function deferred() {
  let resolve!: (reply: Reply) => void;
  const promise = new Promise<Reply>((r) => { resolve = r; });
  return { promise, resolve };
}

const BROKEN = "config.json can't be read: it must contain an object";
const broken = () => ({ status: 409, body: { error: BROKEN } });

test('the settings dialog is gone and the gear opens Settings', () => {
  assert.ok(!/settingsOverlay|settings-tab/.test(html));
  assert.ok(/<button[^>]*id="settingsToggle"[^>]*title="Settings"/.test(html));
  assert.ok(!/setFlowOpen/.test(html));
});

test('the gear and the Flow button both look active while their view is open', () => {
  const rule = html.match(/^ *([^\n{}]*\.active) \{ border-color: var\(--accent\); color: var\(--accent\); \}$/m);
  assert.ok(rule, 'no accent rule for an active header button');
  const needed = rule[1].split('.').filter((name) => name && name !== 'active');
  for (const id of ['settingsToggle', 'flowTab']) {
    const classes = html.match(new RegExp('<button class="([^"]*)" id="' + id + '"'))![1].split(' ');
    assert.ok(needed.every((name) => classes.includes(name)), rule[1] + ' does not apply to #' + id);
  }
});

test('settingsPane shows Features only where it may be used', () => {
  const ctx: Record<string, any> = {};
  vm.createContext(ctx);
  vm.runInContext(slice('  // --- settings helpers ---', '  // --- end settings helpers ---'), ctx);
  const { settingsPane } = ctx;
  assert.equal(settingsPane('features', false), 'webhook');
  assert.equal(settingsPane('features', true), 'features');
  assert.equal(settingsPane(undefined, true), 'features');
  assert.equal(settingsPane(undefined, false), 'webhook');
  assert.equal(settingsPane('telegram', false), 'telegram');
  assert.equal(settingsPane('toString', false), 'webhook');
});

test('one view at a time, and Flow is asked before it is left', async () => {
  const { ctx, $, body } = load();
  assert.equal(ctx.currentView(), 'dashboard');
  assert.equal(ctx.showView('flow'), true);
  assert.equal(ctx.currentView(), 'flow');
  assert.deepEqual(body.classList.list(), ['flow-open']);
  assert.equal($('#flowTab').classList.contains('active'), true);

  let asked = 0;
  let answer = false;
  $('#flowView iframe').contentWindow = { flowCanLeave: () => { asked++; return answer; } };
  assert.equal(ctx.showView('settings'), false);
  assert.deepEqual(body.classList.list(), ['flow-open']);
  assert.equal(ctx.showView('flow'), true);
  assert.equal(asked, 1, 'staying in Flow asks nothing');

  answer = true;
  assert.equal(ctx.showView('settings'), true);
  assert.equal(asked, 2);
  assert.deepEqual(body.classList.list(), ['settings-open']);
  assert.equal($('#flowTab').classList.contains('active'), false);
  assert.equal($('#settingsToggle').classList.contains('active'), true);

  $('#settingsToggle').click();
  assert.equal(ctx.currentView(), 'dashboard');
  assert.deepEqual(body.classList.list(), []);
  assert.equal($('#settingsToggle').classList.contains('active'), false);
  assert.equal(asked, 2);

  $('#flowTab').click();
  assert.equal(ctx.currentView(), 'flow');
  assert.equal($('#flowView').children.length, 1, 'the frame is kept');
  $('#flowTab').click();
  assert.equal(ctx.currentView(), 'dashboard');
  await settle();
});

test('Flow going away closes only the Flow view', async () => {
  const { ctx, $ } = load();
  ctx.applyFlowFeature(['flow']);
  ctx.showView('flow');
  $('#flowView iframe').contentWindow = { flowCanLeave: () => assert.fail('must not ask') };
  ctx.applyFlowFeature([]);
  assert.equal(ctx.currentView(), 'dashboard');
  assert.equal($('#flowTab').hidden, true);
  assert.equal($('#flowView').children.length, 0);

  ctx.applyFlowFeature(['flow']);
  ctx.showView('settings');
  ctx.applyFlowFeature([]);
  assert.equal(ctx.currentView(), 'settings');
  await settle();
});

test('the menu picks the pane and Features follows the access', async () => {
  const { ctx, $, open, visiblePanes, currentNav } = load();
  assert.equal($('#navFeatures').hidden, true, 'hidden until the hub allows it');
  ctx.applySettingsAccess(['codex', 'feature_settings']);
  assert.equal(ctx.state.canConfigure, true);
  assert.equal($('#navFeatures').hidden, false);
  await open();
  assert.deepEqual(visiblePanes(), ['Features']);
  assert.deepEqual(currentNav(), ['Features']);

  ctx.applySettingsAccess(['codex']);
  assert.equal(ctx.state.canConfigure, false);
  assert.equal($('#navFeatures').hidden, true);
  assert.deepEqual(visiblePanes(), ['Webhook']);
  assert.deepEqual(currentNav(), ['Webhook']);

  $('#navTelegram').click();
  assert.deepEqual(visiblePanes(), ['Telegram']);
  ctx.applySettingsAccess(['feature_settings']);
  assert.deepEqual(visiblePanes(), ['Telegram'], 'getting the access back moves nothing');
  $('#navFeatures').click();
  assert.deepEqual(visiblePanes(), ['Features']);

  $('#navDashboard').click();
  assert.equal(ctx.currentView(), 'dashboard');
});

test('a hub_info while the settings are closed opens nothing', () => {
  const { ctx, calls } = load();
  ctx.applySettingsAccess(['feature_settings']);
  assert.equal(ctx.currentView(), 'dashboard');
  assert.deepEqual(calls, []);
});

test('webhooks that cannot be read are never saved over', async () => {
  const { $, open, posts, replies, urls } = load();
  replies['GET /api/webhooks'] = broken;
  await open();
  assert.equal($('#webhookStatus').textContent, BROKEN);
  assert.equal($('#webhookStatus').style.display, 'block');
  assert.equal($('#webhookSave').disabled, true);
  assert.equal($('#webhookAdd').disabled, true);
  assert.equal($('#webhookList').innerHTML, '', 'an unread list is not shown as an empty one');
  $('#webhookSave').click();
  await settle();
  assert.deepEqual(posts(), []);

  replies['GET /api/webhooks'] = () => { throw new TypeError('Failed to fetch'); };
  $('#settingsCancel1').click();
  await settle();
  assert.equal($('#webhookStatus').textContent, 'Connection error.');
  assert.equal($('#webhookSave').disabled, true);

  replies['GET /api/webhooks'] = () => ({ body: { webhooks: [{ url: 'https://hooks.test/back' }] } });
  $('#settingsCancel1').click();
  await settle();
  assert.deepEqual(urls(), ['https://hooks.test/back']);
  assert.equal($('#webhookSave').disabled, false);
  assert.equal($('#webhookAdd').disabled, false);
  assert.equal($('#webhookStatus').style.display, 'none');
});

test('Save stays disabled until the webhooks are read', async () => {
  const { $, open, replies, posts } = load();
  const read = deferred();
  replies['GET /api/webhooks'] = () => read.promise;
  await open();
  assert.equal($('#webhookSave').disabled, true);
  $('#webhookSave').click();
  read.resolve({ body: { webhooks: [] } });
  await settle();
  assert.equal($('#webhookSave').disabled, false);
  assert.deepEqual(posts(), []);
});

test('saving webhooks stays on the settings screen and shows the result', async () => {
  const { ctx, $, open, posts, replies, urls } = load();
  await open();
  assert.deepEqual(urls(), ['https://hooks.test/saved']);
  $('#webhookAdd').click();
  const added = $('#webhookList').querySelectorAll('input')[1];
  added.value = 'https://hooks.test/new';
  added.fire('input');
  $('#webhookAdd').click();

  replies['POST /api/webhooks'] = broken;
  $('#webhookSave').click();
  await settle();
  assert.equal($('#webhookStatus').textContent, BROKEN);
  assert.equal(ctx.currentView(), 'settings');
  assert.equal($('#webhookSave').disabled, false, 'a refused save can be tried again');

  const post = deferred();
  replies['POST /api/webhooks'] = () => post.promise;
  $('#webhookSave').click();
  await settle();
  assert.equal($('#webhookSave').disabled, true);
  post.resolve({ body: { ok: true } });
  await settle();
  assert.equal($('#webhookStatus').textContent, 'Saved');
  assert.equal(ctx.currentView(), 'settings');
  assert.deepEqual(posts().at(-1)!.body, { webhooks: [{ url: 'https://hooks.test/saved' }, { url: 'https://hooks.test/new' }] });
});

test('Saved goes away once the webhooks are changed again', async () => {
  const { $, open, replies } = load();
  await open();
  const boxes = () => $('#webhookList').querySelectorAll('input');
  const status = $('#webhookStatus');
  const edits: Record<string, () => void> = {
    add: () => $('#webhookAdd').click(),
    edit: () => { boxes()[0].value = 'https://hooks.test/edited'; boxes()[0].fire('input'); },
    remove: () => $('#webhookList').querySelectorAll('[data-rm]')[0].click(),
  };
  for (const [name, change] of Object.entries(edits)) {
    $('#webhookSave').click();
    await settle();
    assert.deepEqual([status.textContent, status.style.display], ['Saved', 'block'], name);
    change();
    assert.equal(status.style.display, 'none', name);
  }

  $('#webhookAdd').click();
  for (const [name, change] of Object.entries(edits)) {
    const post = deferred();
    replies['POST /api/webhooks'] = () => post.promise;
    $('#webhookSave').click();
    change();
    post.resolve({ body: { ok: true } });
    await settle();
    assert.equal(status.style.display, 'none', name + ' during the save');
  }
  const refused = deferred();
  replies['POST /api/webhooks'] = () => refused.promise;
  $('#webhookSave').click();
  edits.add();
  refused.resolve(broken());
  await settle();
  assert.deepEqual([status.textContent, status.style.display], [BROKEN, 'block'], 'a refusal is still shown');
});

test('a saved webhook URL with quotes shows as text and adds no attribute', async () => {
  const { $, open, server, urls } = load();
  const names = () => Object.keys($('#webhookList').querySelectorAll('input')[0].attributes);
  await open();
  const plain = names();
  const url = 'https://hooks.test/x" onfocus="alert(1)" autofocus="';
  server.webhooks = [{ url }];
  $('#settingsCancel1').click();
  await settle();
  assert.deepEqual(urls(), [url]);
  assert.deepEqual(names(), plain);
});

test('Cancel reads the saved webhooks again', async () => {
  const { ctx, $, open, reads, urls, posts } = load();
  await open();
  $('#webhookList').querySelectorAll('[data-rm]')[0].click();
  assert.deepEqual(urls(), []);
  $('#webhookAdd').click();
  $('#settingsCancel1').click();
  await settle();
  assert.equal(reads('/api/webhooks'), 2);
  assert.deepEqual(urls(), ['https://hooks.test/saved']);
  assert.equal(ctx.currentView(), 'settings');
  assert.deepEqual(posts(), []);
});

test('a late first read does not replace a newer one', async () => {
  const { $, open, replies, urls } = load();
  const first = deferred();
  replies['GET /api/webhooks'] = () => first.promise;
  await open();
  replies['GET /api/webhooks'] = () => ({ body: { webhooks: [{ url: 'https://hooks.test/newer' }] } });
  $('#settingsCancel1').click();
  await settle();
  first.resolve(broken());
  await settle();
  assert.deepEqual(urls(), ['https://hooks.test/newer']);
  assert.equal($('#webhookSave').disabled, false);
  assert.equal($('#webhookStatus').style.display, 'none');
});

test('opening the settings again during a save keeps what is being saved', async () => {
  const { $, open, replies, urls } = load();
  await open();
  const post = deferred();
  replies['POST /api/webhooks'] = () => post.promise;
  $('#webhookList').querySelectorAll('[data-rm]')[0].click();
  $('#webhookSave').click();
  $('#settingsToggle').click();
  await open();
  assert.deepEqual(urls(), []);
  assert.equal($('#webhookSave').disabled, true);
  post.resolve({ body: { ok: true } });
  await settle();
  assert.equal($('#webhookStatus').textContent, 'Saved');
  assert.equal($('#webhookSave').disabled, false);
});

test('Telegram settings that cannot be read are never saved over', async () => {
  const { $, open, posts, replies } = load();
  replies['GET /api/telegram'] = broken;
  await open();
  assert.equal($('#tgLoadError').textContent, BROKEN);
  assert.equal($('#tgLoadError').style.display, 'block');
  assert.equal($('#tgSave').disabled, true);
  $('#tgBotToken').value = '99999999:typed';
  $('#tgNextStep2').click();
  $('#tgChatId').value = '7';
  $('#tgNextStep3').click();
  $('#tgSave').click();
  await settle();
  assert.deepEqual(posts(), []);
  assert.equal($('#tgLoadError').style.display, 'block', 'the reason stays while Save is disabled');
});

test('saving Telegram stays on the settings screen and shows the result', async () => {
  const { ctx, $, open, posts, replies } = load();
  await open();
  assert.equal($('#tgLoadError').style.display, 'none');
  assert.equal($('#tgStep3').style.display, 'block');
  replies['POST /api/telegram'] = broken;
  $('#tgSave').click();
  await settle();
  assert.equal($('#tgStatus').textContent, BROKEN);
  replies['POST /api/telegram'] = () => ({ body: { ok: true } });
  $('#tgSave').click();
  await settle();
  assert.equal($('#tgStatus').textContent, 'Saved');
  assert.equal(ctx.currentView(), 'settings');
  assert.deepEqual(posts().at(-1)!.body, { telegram: { botToken: '12345678...', chatId: '42', enabled: true } });
});

test('Telegram Cancel puts the saved values, the typed token and the step back', async () => {
  const { ctx, $, open, reads, server } = load();
  server.telegram = { botToken: '12345678...', chatId: '', enabled: false };
  await open();
  assert.equal($('#tgStep2').style.display, 'block');
  $('#tgBotToken').value = '99999999:typed';
  $('#tgChatId').value = '7';
  $('#tgNextStep3').click();
  $('#tgEnabled').checked = true;
  $('#settingsCancel2').click();
  await settle();
  assert.equal(reads('/api/telegram'), 2);
  assert.equal($('#tgBotToken').value, '12345678...');
  assert.equal($('#tgChatId').value, '');
  assert.equal($('#tgEnabled').checked, false);
  assert.equal($('#tgStep2').style.display, 'block');
  assert.equal($('#tgStep3').style.display, 'none');
  assert.equal(ctx.currentView(), 'settings');
});

test('focus retries the visible failed pane and leaves healthy panes and their drafts alone', async () => {
  const { $, page, replies, open, reads, urls } = load();
  const webhook = '/api/webhooks';
  const telegram = '/api/telegram';
  replies['GET ' + webhook] = broken;
  replies['GET ' + telegram] = broken;
  const focus = async () => { page.fire('focus'); await settle(); };
  await open();
  $('#settingsToggle').click();
  await focus();
  assert.deepEqual([reads(webhook), reads(telegram)], [1, 1]);
  await open();

  const retry = deferred();
  replies['GET ' + webhook] = () => retry.promise;
  await focus();
  await focus();
  assert.deepEqual([reads(webhook), reads(telegram)], [3, 2]);
  assert.equal($('#webhookSave').disabled, true);
  retry.resolve({ body: { webhooks: [{ url: 'https://hooks.test/repaired' }] } });
  await settle();
  assert.equal($('#webhookStatus').style.display, 'none');
  assert.equal($('#webhookSave').disabled, false);
  assert.equal($('#webhookAdd').disabled, false);
  assert.deepEqual(urls(), ['https://hooks.test/repaired']);
  const draft = $('#webhookList').querySelectorAll('input')[0];
  draft.value = 'https://hooks.test/draft';
  draft.fire('input');
  await focus();
  assert.deepEqual([reads(webhook), reads(telegram)], [3, 2]);
  assert.deepEqual(urls(), ['https://hooks.test/draft']);
});

test('Telegram focus recovery preserves edits from before and during the retry', async () => {
  const { $, page, replies, open, reads, posts, server } = load();
  const telegram = '/api/telegram';
  replies['GET ' + telegram] = broken;
  await open();
  $('#navTelegram').click();
  assert.equal($('#tgSave').disabled, true);
  $('#tgBotToken').value = '99999999:typed';
  $('#tgNextStep2').click();
  $('#tgChatId').value = '7';
  $('#tgNextStep3').click();
  $('#tgEnabled').checked = true;

  page.fire('focus');
  await settle();
  assert.equal(reads(telegram), 2);
  assert.equal($('#tgSave').disabled, true);
  assert.equal($('#tgStep3').style.display, 'block');
  const retry = deferred();
  replies['GET ' + telegram] = () => retry.promise;
  page.fire('focus');
  await settle();
  $('#tgBackStep2').click();
  $('#tgChatId').value = '8';
  $('#tgNextStep3').click();
  retry.resolve({ body: { telegram: { ...server.telegram, enabled: false } } });
  await settle();
  assert.equal($('#tgLoadError').style.display, 'none');
  assert.equal($('#tgSave').disabled, false);
  assert.equal($('#tgStep3').style.display, 'block');
  assert.equal($('#tgSummaryChatId').textContent, '8');
  assert.equal($('#tgSummaryToken').textContent, '99999999...');
  assert.deepEqual([$('#tgBotToken').value, $('#tgChatId').value, $('#tgEnabled').checked], ['99999999:typed', '8', true]);

  $('#tgBackStep2').click();
  $('#tgChatId').value = '9';
  page.fire('focus');
  await settle();
  assert.deepEqual([reads(telegram), reads('/api/webhooks')], [3, 1]);
  assert.equal($('#tgChatId').value, '9');
  assert.equal($('#tgStep2').style.display, 'block');
  assert.deepEqual(posts(), []);
});

function loadFeatureView() {
  const ctx: Record<string, any> = {};
  vm.createContext(ctx);
  vm.runInContext(slice('  // --- settings helpers ---', '  // --- end settings helpers ---'), ctx);
  // Copied out of the sandbox: its objects have other prototypes.
  return (features: any, logins: any = null, busy = new Map<string, boolean>()) =>
    JSON.parse(JSON.stringify(ctx.featureView(features, logins, busy)));
}
const SWITCHES = ['codex', 'agy', 'flow', 'gpt', 'gemini', 'fullAccess'];

test('featureView words every Codex status and the sign-in', () => {
  const view = loadFeatureView();
  const notes: Record<string, string> = {
    off: 'Off',
    running: 'Running',
    waiting: 'Waiting for Codex',
    stopping: 'Stopping…',
    stopped: 'Stopped. Turn it off and on to start it again',
    external: 'Running outside the hub (claude-alarm codex start)',
    not_found: 'Codex was not found on this PC',
  };
  for (const [status, text] of Object.entries(notes)) {
    const enabled = !['off', 'stopping'].includes(status);
    const { codex } = view({ ...featureState(), codex: { enabled, status } });
    assert.deepEqual(codex, { on: enabled, disabled: false, note: 'Show Codex chats on the dashboard · ' + text });
  }
  const signedOut = view(featureState(), { claude: 'in', codex: 'out', gemini: 'out' });
  assert.equal(signedOut.codex.note, 'Show Codex chats on the dashboard · Running · Not signed in: run codex login');
  assert.equal(signedOut.agy.note,
    'Show agy windows on the dashboard · Restart open agy windows after changing · Not signed in: run agy login');
  const codexRunning = 'Show Codex chats on the dashboard · Running';
  const agyRestart = 'Show agy windows on the dashboard · Restart open agy windows after changing';
  for (const [login, text] of [['in', ' · Signed in'], ['unknown', ' · Sign-in status unavailable'], ['missing', '']]) {
    const { codex, agy } = view(featureState(), { claude: 'in', codex: login, gemini: login });
    assert.deepEqual([codex.note, agy.note], [codexRunning + text, agyRestart + text], login);
  }
  const unread = view(featureState(), null);
  assert.deepEqual([unread.codex.note, unread.agy.note], [codexRunning, agyRestart], 'nothing before the first read');
});

test('featureView words the Claude sign-in in the Models in Flow line', () => {
  const view = loadFeatureView();
  const notes: Record<string, string> = {
    in: ' · Claude is signed in',
    unknown: ' · Claude sign-in status unavailable',
    out: ' · Claude is not signed in: run claude auth login',
    missing: ' · Claude Code was not found on this PC',
  };
  for (const [claude, text] of Object.entries(notes)) {
    assert.equal(view(featureState(), { claude, codex: 'in', gemini: 'in' }).models.note, 'Claude is always available' + text);
  }
  assert.equal(view(featureState(), null).models.note, 'Claude is always available');
});

test('featureView words the agy setup and only blocks what the hub refuses', () => {
  const view = loadFeatureView();
  const agy = (state: any) => view({ ...featureState(), agy: { enabled: state.setup === 'on', installed: true, ...state } }).agy;
  const text = (rest: string) => 'Show agy windows on the dashboard · ' + rest;
  const restart = text('Restart open agy windows after changing');
  assert.deepEqual(agy({ setup: 'on' }), { on: true, disabled: false, note: restart });
  assert.deepEqual(agy({ setup: 'off' }), { on: false, disabled: false, note: restart });
  assert.deepEqual(agy({ setup: 'partial' }), { on: false, disabled: false, note: text('Partly set up. Turn it on to repair') });
  assert.deepEqual(agy({ setup: 'unreadable', file: 'C:\\x\\settings.json' }),
    { on: false, disabled: true, note: text("C:\\x\\settings.json can't be read as JSON. Fix the file first") });

  const missing = text('agy is not installed on this PC');
  assert.deepEqual(agy({ setup: 'off', installed: false }), { on: false, disabled: true, note: missing });
  assert.deepEqual(agy({ setup: 'on', installed: false }), { on: true, disabled: false, note: missing });
  assert.deepEqual(agy({ setup: 'partial', installed: false }),
    { on: false, disabled: true, note: missing + '. Run claude-alarm agy uninstall to remove what is left' });
});

test('featureView shows the Flow rows only while Flow is on', () => {
  const view = loadFeatureView();
  const off = view({ ...featureState(), flow: { enabled: false } });
  assert.deepEqual(Object.keys(off).sort(), ['agy', 'codex', 'flow']);
  assert.deepEqual(off.flow, { on: false, disabled: false, note: 'Run multi-step work from the dashboard' });

  const state = featureState();
  const on = view(state);
  assert.equal(on.flow.on, true);
  assert.equal(on.models.note, 'Claude is always available');
  assert.equal(on.repos.note, '');
  assert.deepEqual(on.fullAccess,
    { on: false, disabled: false, note: 'Agents run commands without asking and can change files outside the worktree' });
  state.flow.repos = [];
  assert.equal(view(state).repos.note, 'No repositories yet. Add one to start a flow.');

  state.flow.ais = { codex: { on: true, installed: false }, gemini: { on: false, installed: false } };
  const missing = view(state, { claude: 'out', codex: 'missing', gemini: 'missing' });
  assert.equal(missing.gpt.on, true);
  assert.equal(missing.gpt.disabled, false, 'one that is on can still be turned off');
  assert.equal(missing.gemini.disabled, true);
  assert.equal(missing.models.note,
    'Claude is always available · Claude is not signed in: run claude auth login · GPT is not installed · Gemini is not installed');
  assert.equal(view(featureState(), { claude: 'missing' }).models.note,
    'Claude is always available · Claude Code was not found on this PC');
});

test('featureView locks everything before the first read and while config.json is broken', () => {
  const view = loadFeatureView();
  const unread = view(null);
  assert.deepEqual(unread.codex, { on: false, disabled: true, note: 'Show Codex chats on the dashboard' });
  for (const row of ['agy', 'flow']) assert.equal(unread[row].disabled, true, row);
  const locked = view({ ...featureState(), configProblem: BROKEN });
  for (const row of [...SWITCHES, 'repos']) assert.equal(locked[row].disabled, true, row);
  assert.equal(locked.codex.on, true);
});

test('featureView keeps the pressed value of a busy row', () => {
  const rows = loadFeatureView()(featureState(), null, new Map([['codex', false], ['gemini', true]]));
  assert.deepEqual([rows.codex.on, rows.codex.disabled], [false, true]);
  assert.deepEqual([rows.gemini.on, rows.gemini.disabled], [true, true]);
  assert.equal(rows.flow.disabled, false);
});

test('every switch is a named switch in the page', () => {
  const names: Record<string, string> = {
    codex: 'Codex (GPT)', agy: 'Gemini (agy)', flow: 'Flow',
    gpt: 'Models in Flow: GPT', gemini: 'Models in Flow: Gemini', fullAccess: 'Allow implementation (full access)',
  };
  for (const [row, name] of Object.entries(names)) {
    const tag = html.match(new RegExp('<button[^>]*\\bid="feature-' + row + '"[^>]*>'))![0];
    for (const attr of ['type="button"', 'role="switch"', 'aria-checked="false"', `aria-label="${name}"`, ' disabled']) {
      assert.ok(tag.includes(attr), row + ' has no ' + attr);
    }
  }
});

test('opening Features shows the state and the sign-ins', async () => {
  const { $, server, reads, openFeatures, shown } = load();
  server.logins.codex = 'out';
  assert.deepEqual(shown('codex'), { on: false, disabled: true, error: '' }, 'locked before it is read');
  await openFeatures();
  assert.deepEqual(shown('codex'), { on: true, disabled: false, error: '' });
  assert.deepEqual(shown('gemini'), { on: false, disabled: false, error: '' });
  assert.match($('#feature-codex-note').textContent, /Running · Not signed in: run codex login$/);
  assert.equal($('#featureFlowRows').hidden, false);
  assert.match($('#repoList').innerHTML, /title="alarm"[\s\S]*C:\\work\\alarm/);
  assert.equal(reads(FEATURES), 1);
  assert.equal(reads(LOGINS), 1);
});

test('the features show while the sign-ins are still being read', async () => {
  const { replies, openFeatures, shown } = load();
  replies['GET ' + LOGINS] = () => new Promise<Reply>(() => {});
  await openFeatures();
  assert.equal(shown('codex').disabled, false);
});

test('nothing is read while Features is not on screen, and opening it again shows the new state', async () => {
  const { $, page, server, reads, open, openFeatures, push, shown } = load();
  await openFeatures();
  $('#navWebhook').click();
  await push();
  page.fire('focus');
  $('#settingsToggle').click();
  server.features.codex = { enabled: false, status: 'off' };
  await push();
  page.fire('focus');
  await settle();
  assert.equal(reads(FEATURES), 1);
  assert.equal(reads(LOGINS), 1);

  await open();
  assert.equal(reads(FEATURES), 1, 'Webhook is still the open pane');
  $('#navFeatures').click();
  await settle();
  assert.equal(shown('codex').on, false);
  $('#settingsToggle').click();
  server.features.codex = { enabled: true, status: 'waiting' };
  await push();
  await open();
  assert.equal(shown('codex').on, true);
});

test('a push reads the state; focus and a reconnect read the sign-ins too', async () => {
  const { ctx, page, sockets, reads, openFeatures, push } = load();
  await openFeatures();
  await push();
  assert.deepEqual([reads(FEATURES), reads(LOGINS)], [2, 1]);
  page.fire('focus');
  await settle();
  assert.deepEqual([reads(FEATURES), reads(LOGINS)], [3, 2]);
  ctx.connect();
  sockets[0].onopen();
  await settle();
  assert.deepEqual([reads(FEATURES), reads(LOGINS)], [4, 3]);
});

test('an older read never replaces a newer one', async () => {
  const { server, replies, openFeatures, push, shown } = load();
  const first = deferred();
  replies['GET ' + FEATURES] = () => first.promise;
  await openFeatures();
  const newer = featureState();
  newer.codex = { enabled: false, status: 'off' };
  replies['GET ' + FEATURES] = () => ({ body: newer });
  await push();
  assert.deepEqual(shown('codex'), { on: false, disabled: false, error: '' });
  first.resolve({ body: server.features });
  await settle();
  assert.equal(shown('codex').on, false);
});

test('a switch does not flip back while a newer read is pending', async () => {
  const { server, replies, posts, openFeatures, push, press, shown } = load();
  await openFeatures();
  const own = deferred();
  const newer = deferred();
  replies['GET ' + FEATURES] = () => own.promise;
  await press('codex');
  assert.deepEqual(posts(), [{ method: 'POST', url: FEATURES + '/codex', body: { enabled: false } }]);
  replies['GET ' + FEATURES] = () => newer.promise;
  await push();
  own.resolve({ body: server.features });
  await settle();
  assert.deepEqual(shown('codex'), { on: false, disabled: true, error: '' });
  newer.resolve({ body: { ...featureState(), codex: { enabled: false, status: 'off' } } });
  await settle();
  assert.deepEqual(shown('codex'), { on: false, disabled: false, error: '' });
});

test('a push during the request keeps the pressed value', async () => {
  const { $, server, replies, openFeatures, push, press, shown } = load();
  await openFeatures();
  const post = deferred();
  replies[`POST ${FEATURES}/codex`] = () => post.promise;
  await press('codex');
  server.features.codex.status = 'waiting';
  await push();
  assert.match($('#feature-codex-note').textContent, /Waiting for Codex/, 'the new state is on screen');
  assert.deepEqual(shown('codex'), { on: false, disabled: true, error: '' });
  assert.equal(shown('flow').disabled, false, 'only the pressed row waits');
  server.features.codex = { enabled: false, status: 'off' };
  post.resolve({ body: { ok: true } });
  await settle();
  assert.deepEqual(shown('codex'), { on: false, disabled: false, error: '' });
});

test('a refused switch goes back and shows the reason', async () => {
  const { replies, reads, openFeatures, press, shown } = load();
  const reason = 'A run is in progress (SDD). Cancel it or wait until it stops.';
  await openFeatures();
  replies[`POST ${FEATURES}/flow`] = () => ({ status: 409, body: { error: reason } });
  await press('flow');
  assert.deepEqual(shown('flow'), { on: true, disabled: false, error: reason });
  assert.equal(reads(FEATURES), 2, 'the state is read again after a refusal too');

  const post = deferred();
  replies[`POST ${FEATURES}/flow`] = () => post.promise;
  await press('flow');
  assert.deepEqual(shown('flow'), { on: false, disabled: true, error: '' }, 'pressing again clears the reason');
  post.resolve({ body: { ok: true } });
  await settle();
});

test('a lost connection frees the switch, says so and keeps the last state', async () => {
  const { $, replies, openFeatures, push, press, shown } = load();
  const lost = () => { throw new TypeError('Failed to fetch'); };
  await openFeatures();
  const read = replies['GET ' + FEATURES];
  replies[`POST ${FEATURES}/codex`] = lost;
  replies['GET ' + FEATURES] = lost;
  await press('codex');
  assert.deepEqual(shown('codex'), { on: true, disabled: false, error: 'Connection error' });
  assert.equal($('#featuresLoadError').textContent, 'Connection error');
  replies['GET ' + FEATURES] = read;
  await push();
  assert.equal($('#featuresLoadError').textContent, '');
});

test('a failed read during a request does not free the switch', async () => {
  const { replies, openFeatures, push, press, shown } = load();
  await openFeatures();
  replies[`POST ${FEATURES}/codex`] = () => new Promise<Reply>(() => {});
  await press('codex');
  replies['GET ' + FEATURES] = () => { throw new TypeError('Failed to fetch'); };
  await push();
  assert.deepEqual(shown('codex'), { on: false, disabled: true, error: '' });
});

test('a broken config.json locks the switches and says why', async () => {
  const { $, server, posts, openFeatures, push, press, shown } = load();
  server.features.configProblem = BROKEN;
  await openFeatures();
  assert.equal($('#featuresProblem').textContent, BROKEN + '. Nothing is saved until the file is fixed.');
  for (const row of SWITCHES) {
    assert.equal(shown(row).disabled, true, row);
    await press(row);
  }
  assert.equal($('#repoAdd').disabled, true);
  assert.equal($('#repoList').querySelectorAll('[data-rm]')[0].disabled, true);
  $('#repoPath').value = 'C:\\work\\new';
  $('#repoPath').fire('keydown', { key: 'Enter' });
  await settle();
  assert.deepEqual(posts(), []);
  delete server.features.configProblem;
  await push();
  assert.equal($('#featuresProblem').textContent, '');
  assert.equal($('#repoAdd').disabled, false);
  assert.equal($('#repoList').querySelectorAll('[data-rm]')[0].disabled, false);
});

test('every switch asks for the opposite of what it shows', async () => {
  const { posts, openFeatures, press } = load();
  await openFeatures();
  for (const row of ['codex', 'agy', 'flow', 'gpt', 'gemini']) await press(row);
  assert.deepEqual(posts().map(({ url, body }) => [url.slice(FEATURES.length), body]), [
    ['/codex', { enabled: false }],
    ['/agy', { enabled: true }],
    ['/flow', { enabled: false }],
    ['/flow/ai', { ai: 'codex', enabled: false }],
    ['/flow/ai', { ai: 'gemini', enabled: true }],
  ]);
});

test('full access asks first', async () => {
  const { ctx, server, posts, openFeatures, press, shown } = load();
  await openFeatures();
  const asked: string[] = [];
  ctx.confirm = (text: string) => { asked.push(text); return false; };
  await press('fullAccess');
  assert.deepEqual(asked, ['Allow implementation with full access?\n\nImplementation agents run commands without asking and can change files outside the worktree.']);
  assert.deepEqual(posts(), []);
  assert.deepEqual(shown('fullAccess'), { on: false, disabled: false, error: '' });

  ctx.confirm = () => true;
  server.features.flow.fullAccess = true;
  await press('fullAccess');
  assert.deepEqual(posts(), [{ method: 'POST', url: FEATURES + '/flow/full-access', body: { enabled: true, confirmed: true } }]);
  ctx.confirm = () => assert.fail('turning it off asks nothing');
  await press('fullAccess');
  assert.deepEqual(posts()[1].body, { enabled: false });
});

const PERCENTS = ['#pauseAtClaude', '#pauseAtCodex', '#pauseAtGemini'];
function percentRow($: (selector: string) => any) {
  return {
    type(selector: string, value: string) { $(selector).value = value; $(selector).fire('input'); },
    values: () => PERCENTS.map((selector) => $(selector).value),
    locked: () => PERCENTS.map((selector) => $(selector).disabled),
    save: () => !$('#pauseAtSave').disabled,
  };
}

test('the percentages show, and Save waits for a valid change', async () => {
  const { $, server, posts, replies, openFeatures } = load();
  const row = percentRow($);
  await openFeatures();
  assert.deepEqual(row.values(), ['80', '80', '85']);
  assert.deepEqual(row.locked(), [false, false, false]);
  assert.equal(row.save(), false);
  row.type('#pauseAtCodex', '20');
  assert.equal(row.save(), true);
  for (const wrong of ['0', '101', '50.5', '']) {
    row.type('#pauseAtCodex', wrong);
    assert.equal(row.save(), false, wrong);
  }
  row.type('#pauseAtCodex', '80');
  assert.equal(row.save(), false, 'back to the saved value');
  row.type('#pauseAtCodex', '20');

  const post = deferred();
  replies[`POST ${FEATURES}/flow/pause-at`] = () => post.promise;
  $('#pauseAtSave').click();
  assert.deepEqual(row.locked(), [true, true, true]);
  assert.equal(row.save(), false);
  assert.deepEqual(posts().map(({ url, body }) => [url, body]),
    [[FEATURES + '/flow/pause-at', { claude: 80, codex: 20, gemini: 85 }]]);
  server.features.flow.pauseAt = { claude: 80, codex: 20, gemini: 85 };
  post.resolve({ body: { ok: true } });
  await settle();
  assert.deepEqual(row.values(), ['80', '20', '85']);
  assert.deepEqual(row.locked(), [false, false, false]);
  assert.equal(row.save(), false);

  server.features.flow.pauseAt = { claude: 60, codex: 50, gemini: 85 };
  $('#settingsToggle').click();
  $('#settingsToggle').click();
  await settle();
  assert.deepEqual(row.values(), ['60', '50', '85'], 'nothing typed is left over');
});

test('a push does not overwrite a percentage being typed', async () => {
  const { $, server, openFeatures, push } = load();
  const row = percentRow($);
  await openFeatures();
  row.type('#pauseAtClaude', '2');
  $('#pauseAtClaude').focus();
  server.features.flow.pauseAt = { claude: 90, codex: 70, gemini: 85 };
  await push();
  assert.deepEqual(row.values(), ['2', '70', '85']);
  assert.equal(row.save(), true);
});

test('a refused save keeps what was typed and says why', async () => {
  const { $, replies, openFeatures } = load();
  const row = percentRow($);
  await openFeatures();
  row.type('#pauseAtGemini', '30');
  replies[`POST ${FEATURES}/flow/pause-at`] = () => ({ status: 409, body: { error: 'Turn Flow on first' } });
  $('#pauseAtSave').click();
  await settle();
  assert.equal($('#feature-pauseAt-error').textContent, 'Turn Flow on first');
  assert.deepEqual(row.values(), ['80', '80', '30']);
  assert.deepEqual(row.locked(), [false, false, false]);
  assert.equal(row.save(), true);
});

test('turning Flow off asks about an unsaved edit first', async () => {
  const { ctx, $, server, posts, openFeatures, press, shown } = load();
  ctx.showView('flow');
  await openFeatures();
  let answer = false;
  $('#flowView iframe').contentWindow = { flowCanLeave: () => answer };
  await press('flow');
  assert.deepEqual(posts(), []);
  assert.equal(shown('flow').on, true);
  answer = true;
  server.features.flow = { enabled: false };
  await press('flow');
  assert.deepEqual(posts().map((c) => c.body), [{ enabled: false }]);
  assert.equal($('#featureFlowRows').hidden, true);
  $('#flowView iframe').contentWindow = { flowCanLeave: () => assert.fail('turning it on drops nothing') };
  await press('flow');
  assert.deepEqual(posts()[1].body, { enabled: true });
});

test('a push while typing keeps the path in the box', async () => {
  const { $, server, elements, openFeatures, push } = load();
  await openFeatures();
  const box = $('#repoPath');
  box.value = 'C:\\work\\half';
  server.features.flow.repos.push({ id: 'other', path: 'C:\\work\\other' });
  await push();
  assert.match($('#repoList').innerHTML, /C:\\work\\other/);
  assert.equal($('#repoPath'), box);
  assert.equal(box.value, 'C:\\work\\half');
  assert.equal(box.disabled, false);
  const pane = slice('<div id="paneFeatures"', '<div class="settings-form" id="paneWebhook"');
  assert.match(pane, /<input[^>]*id="repoPath"[^>]*placeholder="C:\\path\\to\\git\\repo"/);
  for (const [selector, el] of elements) {
    if (selector === '#repoList' || !pane.includes(`id="${selector.slice(1)}"`)) continue;
    assert.equal(el.innerHTML, '', selector + ' was drawn again');
    assert.equal(el.children.length, 0, selector + ' was drawn again');
  }
});

test('a push that changes no repository keeps the drawn list', async () => {
  const { $, server, openFeatures, push } = load();
  await openFeatures();
  const button = $('#repoList').querySelectorAll('[data-rm]')[0];
  server.features.codex.status = 'waiting';
  await push();
  assert.equal($('#repoList').querySelectorAll('[data-rm]')[0], button, 'its focus would be lost');
});

test('a refused repository stays in the box', async () => {
  const { $, replies, posts, openFeatures } = load();
  await openFeatures();
  const typed = '"C:\\work\\없음"';
  $('#repoPath').value = typed;
  replies[`POST ${FEATURES}/flow/repos`] = () => ({ status: 400, body: { error: 'Folder not found' } });
  $('#repoAdd').click();
  await settle();
  assert.deepEqual(posts()[0].body, { path: typed });
  assert.equal($('#repoPath').value, typed);
  assert.equal($('#feature-repos-error').textContent, 'Folder not found');

  replies[`POST ${FEATURES}/flow/repos`] = () => ({ body: { ok: true } });
  $('#repoAdd').click();
  await settle();
  assert.equal($('#repoPath').value, '');
  assert.equal($('#feature-repos-error').textContent, '');
});

test('one repository request at a time, and a path typed meanwhile stays', async () => {
  const { $, replies, posts, openFeatures } = load();
  await openFeatures();
  const box = $('#repoPath');
  const enter = async (isComposing = false) => { box.fire('keydown', { key: 'Enter', isComposing }); await settle(); };
  box.value = 'C:\\work\\한글';
  await enter(true);
  assert.deepEqual(posts(), [], 'Enter that ends a composition adds nothing');
  const post = deferred();
  replies[`POST ${FEATURES}/flow/repos`] = () => post.promise;
  await enter();
  assert.equal($('#repoAdd').disabled, true);
  assert.equal($('#repoList').querySelectorAll('[data-rm]')[0].disabled, true);
  assert.equal(box.disabled, false);
  box.value = 'C:\\work\\next';
  await enter();
  assert.equal(posts().length, 1);
  post.resolve({ body: { ok: true } });
  await settle();
  assert.equal(box.value, 'C:\\work\\next');
  assert.equal($('#repoAdd').disabled, false);
});

test('Enter and Esc in Settings answer no permission request', async () => {
  const { $, answers, askPermission, key, openFeatures, posts } = load();
  askPermission();
  await openFeatures();
  $('#repoPath').value = 'C:\\work\\new';
  await key('#repoPath', 'Enter');
  assert.deepEqual(answers, []);
  assert.deepEqual(posts(), [{ method: 'POST', url: FEATURES + '/flow/repos', body: { path: 'C:\\work\\new' } }]);
  await key('#feature-codex', 'Enter');
  assert.deepEqual(posts()[1], { method: 'POST', url: FEATURES + '/codex', body: { enabled: false } });
  await key('#repoPath', 'Escape');
  await key('#feature-codex', 'Escape');
  assert.deepEqual(answers, []);
});

test('Enter and Esc answer a permission request on the dashboard, not while Flow is shown', async () => {
  const { ctx, answers, askPermission, key } = load();
  askPermission();
  ctx.showView('flow');
  for (const name of ['Enter', 'Escape']) await key('#flowView', name);
  assert.deepEqual(answers, []);
  ctx.showView('dashboard');
  await key('#msgInput', 'Enter');
  assert.deepEqual(answers, [{ type: 'permission_response', sessionId: 's1', requestId: 'r1', behavior: 'allow' }]);
  askPermission();
  await key('#msgInput', 'Escape');
  assert.equal(answers[1].behavior, 'deny');
});

test('a failed sign-in read keeps the last note', async () => {
  const { $, page, server, replies, openFeatures, reads } = load();
  server.logins.codex = 'out';
  await openFeatures();
  replies['GET ' + LOGINS] = () => ({ status: 500, body: { error: 'Unexpected error' } });
  page.fire('focus');
  await settle();
  assert.equal(reads(LOGINS), 2);
  assert.match($('#feature-codex-note').textContent, /Not signed in: run codex login$/);
});

test('an older sign-in read never replaces a newer one', async () => {
  const { $, page, server, replies, openFeatures } = load();
  const first = deferred();
  replies['GET ' + LOGINS] = () => first.promise;
  await openFeatures();
  replies['GET ' + LOGINS] = () => ({ body: { ...server.logins, codex: 'out' } });
  page.fire('focus');
  await settle();
  first.resolve({ body: server.logins });
  await settle();
  assert.match($('#feature-codex-note').textContent, /Not signed in: run codex login$/);
});

test('Remove sends the id and an emptied list says what to do', async () => {
  const { $, server, posts, openFeatures } = load();
  await openFeatures();
  server.features.flow.repos = [];
  $('#repoList').querySelectorAll('[data-rm]')[0].click();
  await settle();
  assert.deepEqual(posts(), [{ method: 'POST', url: FEATURES + '/flow/repos/delete', body: { id: 'alarm' } }]);
  assert.equal($('#repoList').innerHTML, '');
  assert.equal($('#feature-repos-note').textContent, 'No repositories yet. Add one to start a flow.');
});

test('a path with markup is listed as text', async () => {
  const { $, server, openFeatures } = load();
  server.features.flow.repos = [{ id: 'x', path: '/tmp/"<img src=x onerror=alert(1)>' }];
  await openFeatures();
  const list = $('#repoList').innerHTML;
  assert.doesNotMatch(list, /<img/);
  assert.match(list, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(list, /aria-label="Remove \/tmp\/&quot;&lt;img/);
});

test('Flow going away keeps an unsaved edit until the user leaves it', async () => {
  const { ctx, $ } = load();
  const frames = () => $('#flowView').children.length;
  const openEdit = () => {
    ctx.handleMessage({ type: 'hub_info', features: ['flow'] });
    ctx.showView('flow');
    $('#flowView iframe').contentWindow = { flowHasUnsaved: () => true, flowCanLeave: () => leave };
  };
  let leave = false;
  openEdit();
  ctx.handleMessage({ type: 'hub_info', features: [] });
  assert.equal(ctx.currentView(), 'flow');
  assert.equal($('#flowTab').hidden, false);
  assert.equal(frames(), 1);
  assert.equal(ctx.showView('dashboard'), false);
  assert.equal(frames(), 1, 'staying keeps the page');
  leave = true;
  assert.equal(ctx.showView('settings'), true);
  assert.equal(ctx.currentView(), 'settings');
  assert.equal(frames(), 0);
  assert.equal($('#flowTab').hidden, true);

  openEdit();
  ctx.handleMessage({ type: 'hub_info', features: [] });
  ctx.handleMessage({ type: 'hub_info', features: ['flow'] });
  assert.equal(ctx.showView('dashboard'), true);
  assert.equal(frames(), 1, 'Flow is back, so the page stays');
  assert.equal($('#flowTab').hidden, false);
  await settle();
});

test('Flow going away without an unsaved edit closes at once', async () => {
  const { ctx, $ } = load();
  for (const contentWindow of [{ flowHasUnsaved: () => false }, {}, { get flowHasUnsaved() { throw new Error('cross-origin'); } }]) {
    ctx.applyFlowFeature(['flow']);
    ctx.showView('flow');
    $('#flowView iframe').contentWindow = contentWindow;
    ctx.applyFlowFeature([]);
    assert.equal(ctx.currentView(), 'dashboard');
    assert.equal($('#flowView').children.length, 0);
    assert.equal($('#flowTab').hidden, true);
  }
  ctx.applyFlowFeature(['flow']);
  ctx.showView('flow');
  $('#flowView iframe').contentWindow = { flowHasUnsaved: () => true };
  ctx.showView('settings');
  ctx.applyFlowFeature([]);
  assert.equal(ctx.currentView(), 'settings');
  assert.equal($('#flowView').children.length, 0, 'only the open Flow view is kept');
  await settle();
});

test('the Flow page opens Features only where it may be used', async () => {
  const { ctx, $, page, reads, visiblePanes } = load();
  const host = page as any;
  assert.equal(host.canOpenFeatureSettings(), false);
  host.openFeatureSettings();
  assert.equal(ctx.currentView(), 'dashboard');

  ctx.applySettingsAccess(['feature_settings']);
  assert.equal(host.canOpenFeatureSettings(), true);
  $('#settingsToggle').click();
  $('#navWebhook').click();
  ctx.showView('flow');
  let leave = false;
  $('#flowView iframe').contentWindow = { flowCanLeave: () => leave };
  host.openFeatureSettings();
  assert.equal(ctx.currentView(), 'flow', 'an unsaved edit is asked about first');
  leave = true;
  const before = reads(FEATURES);
  host.openFeatureSettings();
  assert.equal(ctx.currentView(), 'settings');
  assert.deepEqual(visiblePanes(), ['Features']);
  assert.equal(reads(FEATURES), before + 1);
  await settle();
});

test('a parent folder shows the repositories inside instead of the error', async () => {
  const { $, posts, openFeatures, openPicker, picker } = load();
  await openFeatures();
  assert.equal(picker().open, false);
  await openPicker(undefined, {}, ['manual']);
  assert.deepEqual(posts().map((c) => c.body), [{ path: PARENT }]);
  assert.deepEqual(picker(), { open: true, picked: [false, false, false], disabled: [false, true, false], added: ['', 'Added', ''], add: false });
  assert.equal($('#repoPickerTitle').textContent, 'This folder is not a repository, but it has 3 inside:');
  assert.equal($('#repoPickerNote').textContent, '');
  assert.equal($('#feature-repos-error').textContent, '');
  assert.equal($('#repoPath').value, PARENT);
  assert.equal($('#repoPickCancel').disabled, false);

  await openPicker(['web'], { note: 'Only the first 100 are listed.' });
  assert.equal($('#repoPickerTitle').textContent, 'This folder is not a repository, but it has at least 1 inside:');
  assert.equal($('#repoPickerNote').textContent, 'Only the first 100 are listed.');
});

test('Select all covers the rows that can be picked and follows single picks', async () => {
  const { $, openFeatures, openPicker, pick, picker } = load();
  await openFeatures();
  await openPicker(undefined, {}, ['manual']);
  const all = $('#repoPickAll');
  const state = () => [all.checked, all.indeterminate, picker().add];
  assert.deepEqual(state(), [false, false, false]);
  pick(0);
  assert.deepEqual(state(), [false, true, true]);
  pick(2);
  assert.deepEqual(state(), [true, false, true]);
  assert.deepEqual(picker().picked, [true, false, true]);
  all.checked = false;
  all.fire('change');
  assert.deepEqual(picker().picked, [false, false, false]);
  assert.deepEqual(state(), [false, false, false]);
  all.checked = true;
  all.fire('change');
  assert.deepEqual(picker().picked, [true, false, true]);
  pick(2, false);
  assert.deepEqual(state(), [false, true, true]);

  await openPicker(['manual'], {}, ['manual']);
  assert.deepEqual([all.checked, all.disabled, picker().add], [false, true, false], 'nothing left to pick');
});

test('Add selected sends the picks at once, empties the box and closes the list', async () => {
  const { $, ctx, server, posts, answerRepos, openFeatures, openPicker, pick, picker } = load();
  await openFeatures();
  await openPicker();
  pick(2);
  pick(0);
  answerRepos(200, { ok: true });
  server.features.flow.repos.push({ id: 'api', path: PARENT + '\\internal\\api' }, { id: 'web', path: PARENT + '\\web' });
  $('#repoPickAdd').focus();
  $('#repoPickAdd').click();
  await settle();
  assert.deepEqual(posts()[1].body, { paths: [PARENT + '\\internal\\api', PARENT + '\\web'] });
  assert.equal(posts().length, 2);
  assert.equal($('#repoPath').value, '');
  assert.equal(picker().open, false);
  assert.match($('#repoList').innerHTML, /uzb\\internal\\api[\s\S]*uzb\\web/);
  assert.equal(ctx.document.activeElement, $('#repoPath'), 'the pressed button is gone');
});

test('a refused selection keeps the list, the picks and the focus and shows the reason', async () => {
  const { $, ctx, answerRepos, openFeatures, openPicker, pick, picker } = load();
  await openFeatures();
  await openPicker();
  pick(1);
  const reason = 'Folder not found: ' + PARENT + '\\manual';
  answerRepos(400, { error: reason });
  $('#repoPickAdd').focus();
  $('#repoPickAdd').click();
  await settle();
  assert.equal($('#feature-repos-error').textContent, reason);
  assert.deepEqual(picker(), { open: true, picked: [false, true, false], disabled: [false, false, false], added: ['', '', ''], add: true });
  assert.equal($('#repoPath').value, PARENT);
  assert.equal(ctx.document.activeElement, $('#repoPickAdd'));
  $('#repoPickCancel').click();
  assert.equal($('#feature-repos-error').textContent, '', 'the reason belonged to the list');
});

test('Cancel keeps the typed path and typing another one closes the list', async () => {
  const { $, ctx, posts, type, openFeatures, openPicker, pick, picker } = load();
  await openFeatures();
  await openPicker();
  pick(0);
  $('#repoPickCancel').click();
  assert.equal(picker().open, false);
  assert.equal($('#repoPath').value, PARENT);
  assert.equal(ctx.document.activeElement, $('#repoPath'));
  await openPicker();
  assert.deepEqual(picker().picked, [false, false, false], 'a new list starts without picks');
  type(PARENT + '\\web');
  assert.equal(picker().open, false);
  assert.equal(posts().length, 2);
});

test('a push keeps the list with its picks and focus, and a repository added meanwhile turns into Added', async () => {
  const { $, ctx, server, openFeatures, openPicker, push, boxes, pick, picker } = load();
  await openFeatures();
  await openPicker();
  pick(0);
  pick(1);
  const drawn = boxes();
  drawn[0].focus();
  server.features.codex.status = 'waiting';
  await push();
  assert.deepEqual(picker().picked, [true, true, false]);
  server.features.flow.repos.push({ id: 'manual', path: 'c:/work/UZB/manual' });
  await push();
  assert.ok(boxes().every((box, i) => box === drawn[i]), 'the rows were drawn again');
  assert.equal(ctx.document.activeElement, drawn[0]);
  assert.deepEqual(picker(), { open: true, picked: [true, false, false], disabled: [false, true, false], added: ['', 'Added', ''], add: true });
  $('#repoPickAll').checked = true;
  $('#repoPickAll').fire('change');
  assert.deepEqual(picker().picked, [true, false, true]);

  server.features.flow.repos.pop();
  await push();
  assert.deepEqual(picker().disabled, [false, false, false], 'a removed one can be picked again');
});

test('a repository registered at another path stays Added', async () => {
  const { server, openFeatures, openPicker, push, picker } = load();
  await openFeatures();
  await openPicker(undefined, {}, ['manual']);
  server.features.flow.repos = [];
  await push();
  assert.deepEqual(picker().added, ['', 'Added', '']);
});

test('the whole list is locked during a request and while config.json cannot be read', async () => {
  const { $, server, replies, posts, openFeatures, openPicker, push, pick, picker } = load();
  await openFeatures();
  await openPicker();
  pick(0);
  const controls = ['#repoPickAll', '#repoPickAdd', '#repoPickCancel'];
  const locked = () => [...picker().disabled, ...controls.map((selector) => $(selector).disabled)];
  const post = deferred();
  replies[`POST ${FEATURES}/flow/repos`] = () => post.promise;
  $('#repoPickAdd').click();
  await push();
  assert.deepEqual(locked(), Array(6).fill(true));
  $('#repoPickAdd').click();
  assert.equal(posts().length, 2);
  post.resolve({ status: 409, body: { error: 'no' } });
  await settle();
  assert.deepEqual(locked(), Array(6).fill(false));

  server.features.configProblem = BROKEN;
  await push();
  assert.deepEqual(locked(), Array(6).fill(true));
  assert.deepEqual(picker().picked, [true, false, false]);
  delete server.features.configProblem;
  await push();
  assert.deepEqual(locked(), Array(6).fill(false));
});

test('the list goes away when Flow is turned off', async () => {
  const { server, openFeatures, openPicker, push, picker } = load();
  await openFeatures();
  await openPicker();
  const { flow } = server.features;
  server.features.flow = { enabled: false };
  await push();
  assert.equal(picker().open, false);
  server.features.flow = flow;
  await push();
  assert.equal(picker().open, false, 'it does not come back');
});

test('a late answer for an older path opens no list', async () => {
  const { $, replies, type, openFeatures, picker } = load();
  await openFeatures();
  const post = deferred();
  replies[`POST ${FEATURES}/flow/repos`] = () => post.promise;
  type(PARENT);
  $('#repoAdd').click();
  type('C:\\work\\next');
  const error = 'Not a git repository: ' + PARENT;
  post.resolve({ status: 400, body: { error, candidates: [{ path: PARENT + '\\web', name: 'web', added: false }] } });
  await settle();
  assert.equal(picker().open, false);
  assert.equal($('#feature-repos-error').textContent, error);
  assert.equal($('#repoPath').value, 'C:\\work\\next');
});

test('a path typed while a selection is being added stays', async () => {
  const { $, replies, type, openFeatures, openPicker, pick, picker } = load();
  await openFeatures();
  await openPicker();
  pick(0);
  const post = deferred();
  replies[`POST ${FEATURES}/flow/repos`] = () => post.promise;
  $('#repoPickAdd').click();
  type('C:\\work\\next');
  assert.equal(picker().open, false);
  post.resolve({ body: { ok: true } });
  await settle();
  assert.equal($('#repoPath').value, 'C:\\work\\next');
});

test('Enter in the path box still means Add while the list is open', async () => {
  const { $, posts, answerRepos, key, openFeatures, openPicker, pick, picker } = load();
  await openFeatures();
  await openPicker();
  pick(0);
  answerRepos(409, { error: 'Already added: ' + PARENT });
  await key('#repoPath', 'Enter');
  assert.deepEqual(posts().map((c) => c.body), [{ path: PARENT }, { path: PARENT }]);
  assert.equal(picker().open, false);
  assert.equal($('#feature-repos-error').textContent, 'Already added: ' + PARENT);
});

test('names and paths in the list are text, and each checkbox sits in its label', async () => {
  const { $, openFeatures, openPicker } = load();
  await openFeatures();
  await openPicker(['"><img src=x onerror=alert(1)>', 'web']);
  const list = $('#repoChoices').innerHTML;
  assert.doesNotMatch(list, /<img/);
  assert.match(list, /title="C:\\work\\uzb\\&quot;&gt;&lt;img/);
  assert.match(list, /<label[^>]*>\s*<input type="checkbox"[^>]*>\s*<span[^>]*>web<\/span>/);
  assert.match(html, /<label[^>]*>\s*<input type="checkbox" id="repoPickAll"[^>]*>\s*Select all\s*<\/label>/);
  assert.match(html, /id="repoPicker" role="group" aria-labelledby="repoPickerTitle" hidden/);
});
