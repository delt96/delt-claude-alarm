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
  disabled = false;
  checked = false;
  contentWindow: any;
  private listeners: Record<string, ((e: any) => unknown)[]> = {};
  private markup = '';
  private parsed: FakeElement[] = [];
  constructor(readonly tag = 'div') {}
  get innerHTML() { return this.markup; }
  set innerHTML(value: string) {
    this.markup = value;
    this.parsed = [...value.matchAll(/<(input|button)\b([^>]*)>/g)].map(([, tag, attrs]) => {
      const el = new FakeElement(tag);
      for (const [, name, text] of attrs.matchAll(/([\w-]+)="([^"]*)"/g)) {
        if (name === 'value') el.value = text;
        if (name.startsWith('data-')) el.dataset[name.slice(5)] = text;
      }
      return el;
    });
  }
  querySelectorAll(selector: string) {
    return this.parsed.filter((el) => (selector === '[data-rm]' ? 'rm' in el.dataset : el.tag === selector));
  }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  removeAttribute(name: string) { delete this.attributes[name]; }
  appendChild(child: any) { this.children.push(child); }
  replaceChildren(...children: any[]) { this.children = children; }
  addEventListener(type: string, fn: (e: any) => unknown) { (this.listeners[type] ??= []).push(fn); }
  fire(type: string) { for (const fn of this.listeners[type] ?? []) fn({ target: this }); }
  click() { if (!this.disabled) this.fire('click'); }
}

type Reply = { status?: number; body?: unknown };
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
  const server = {
    webhooks: [{ url: 'https://hooks.test/saved' }] as unknown,
    telegram: { botToken: '12345678...', chatId: '42', enabled: true } as Record<string, unknown>,
  };
  const calls: { method: string; url: string; body?: any }[] = [];
  const replies: Record<string, () => Reply | Promise<Reply>> = {
    'GET /api/webhooks': () => ({ body: { webhooks: server.webhooks } }),
    'GET /api/telegram': () => ({ body: { telegram: server.telegram } }),
    'POST /api/webhooks': () => ({ body: { ok: true } }),
    'POST /api/telegram': () => ({ body: { ok: true } }),
  };
  const ctx: Record<string, any> = {
    $,
    state: { canConfigure: false, settingsPane: undefined },
    document: { body, createElement: (tag: string) => new FakeElement(tag) },
    esc: (s: string) => s,
    setTimeout: () => assert.fail('the settings screen must not leave by itself'),
    fetch: async (url: string, options: { method?: string; body?: string } = {}) => {
      const method = options.method ?? 'GET';
      calls.push({ method, url, ...(options.body && { body: JSON.parse(options.body) }) });
      const { status = 200, body } = await replies[method + ' ' + url]();
      return { ok: status < 400, status, json: async () => JSON.parse(JSON.stringify(body)) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(slice('  // --- flow helpers ---', '  // --- Render ---'), ctx);
  vm.runInContext(slice('  // --- Settings screen ---', '  // Refresh relative times'), ctx);
  const posts = () => calls.filter((c) => c.method === 'POST');
  const reads = (url: string) => calls.filter((c) => c.method === 'GET' && c.url === url).length;
  const urls = () => $('#webhookList').querySelectorAll('input').map((el: FakeElement) => el.value);
  const visiblePanes = () => ['Features', 'Webhook', 'Telegram'].filter((name) => !$('#pane' + name).hidden);
  const currentNav = () => ['Features', 'Webhook', 'Telegram'].filter((name) => $('#nav' + name).attributes['aria-current'] === 'page');
  const open = async () => { $('#settingsToggle').click(); await settle(); };
  return { ctx, $, body, server, calls, replies, posts, reads, urls, visiblePanes, currentNav, open };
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
