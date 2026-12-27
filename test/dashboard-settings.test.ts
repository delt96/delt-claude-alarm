import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openDashboard, session } from './helpers/dashboard.js';
import { flowDefs, flowMeta } from './helpers/editor.js';
// @ts-expect-error plain browser module without types
import { changeEdit, hasUnsaved } from '../src/dashboard/js/edit.js';
// @ts-expect-error plain browser module without types
import { featureView, openSettings, settingsTab } from '../src/dashboard/js/settings.js';
// @ts-expect-error plain browser module without types
import { resetState } from '../src/dashboard/js/state.js';

type Reply = { status?: number; body?: unknown };
const FEATURES = '/api/settings/features';
const LOGINS = '/api/settings/logins';
const LANGUAGE = '/api/language';
const PARENT = 'C:\\work\\uzb';
const OFFLINE = 'Could not reach the hub';
const BROKEN = "config.json can't be read: it must contain an object";
const REST = 400;
const SWITCHES = ['codex', 'agy', 'flow', 'gpt', 'gemini', 'fullAccess', 'aiWork'];
const PERCENTS = ['#pauseAtClaude', '#pauseAtCodex', '#pauseAtGemini'];

const broken = () => ({ status: 409, body: { error: BROKEN } });
const lost = () => { throw new TypeError('Failed to fetch'); };
const korean = { type: 'language', setting: 'ko' };
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done)); };

function featureState(): any {
  return {
    codex: { enabled: true, status: 'running' },
    agy: { enabled: false, installed: true, setup: 'off' },
    flow: {
      enabled: true,
      ais: { codex: { on: true, installed: true }, gemini: { on: false, installed: true } },
      fullAccess: false,
      aiWork: false,
      pauseAt: { claude: 80, codex: 80, gemini: 85 },
      repos: [{ id: 'alarm', path: 'C:\\work\\alarm' }],
      repoGroups: [],
    },
  };
}

function deferred() {
  let resolve!: (reply: Reply) => void;
  const promise = new Promise<Reply>((done) => { resolve = done; });
  return { promise, resolve };
}

/** The page with a hub whose settings the test may change. Every answer in replies can be replaced, also while the page runs. */
async function load(over: Record<string, unknown> = {}) {
  const server = {
    webhooks: [{ url: 'https://hooks.test/saved' }] as unknown,
    telegram: { botToken: '12345678...', chatId: '42', enabled: true } as Record<string, unknown>,
    features: featureState(),
    logins: { claude: 'in', codex: 'in', gemini: 'in' } as Record<string, string>,
  };
  const done = () => ({ body: { ok: true } });
  const replies: Record<string, () => Reply | Promise<Reply>> = {
    'GET /api/webhooks': () => ({ body: { webhooks: server.webhooks } }),
    'GET /api/telegram': () => ({ body: { telegram: server.telegram } }),
    'POST /api/webhooks': done,
    'POST /api/telegram': done,
    'POST /api/telegram/test': done,
    'POST /api/telegram/detect': done,
    ['POST ' + LANGUAGE]: done,
    ['GET ' + FEATURES]: () => ({ body: server.features }),
    ['GET ' + LOGINS]: () => ({ body: server.logins }),
  };
  for (const path of ['codex', 'agy', 'flow', 'flow/ai', 'flow/full-access', 'flow/ai-work', 'flow/pause-at', 'flow/repos', 'flow/repos/delete', 'flow/repo-groups', 'flow/repo-groups/delete']) {
    replies['POST ' + FEATURES + '/' + path] = done;
  }
  // Copied: the page must not see what the test changes before it reads again.
  const routes = Object.fromEntries(Object.keys(replies).map((route) => [route, async () => structuredClone(await replies[route]())]));
  const page: any = await openDashboard({ language: 'en', features: ['feature_settings'], replies: routes as any, ...over });
  page.window.confirm = () => assert.fail('nothing should be asked');

  const { $ } = page;
  const all = (selector: string): any[] => [...page.document.querySelectorAll(selector)];
  const posts = () => page.calls.filter((c: any) => c.method === 'POST');
  const reads = (url: string) => page.calls.filter((c: any) => c.method === 'GET' && c.url === url).length;
  const open = () => page.click('#settingsButton');
  const close = () => page.click('#settingsView [data-close]');
  const tab = (name: string) => page.click('#' + name + 'Tab');
  const openRoutine = async () => { await open(); await tab('routine'); };
  const focusWindow = async () => { page.window.dispatchEvent(new page.window.Event('focus')); await settle(); };
  const push = () => page.receive({ type: 'features_changed' });
  const press = (row: string) => page.click('#feature-' + row);
  const change = async (el: any) => { el.dispatchEvent(new page.window.Event('change', { bubbles: true })); await settle(); };
  const answerRepos = (status: number, body: unknown) => { replies['POST ' + FEATURES + '/flow/repos'] = () => ({ status, body }); };
  /** Presses Add for a parent folder; the hub answers with these repositories inside it. */
  const openPicker = async (names = ['internal\\api', 'manual', 'web'], extra: Record<string, unknown> = {}, added: string[] = []) => {
    answerRepos(400, {
      error: 'Not a git repository: ' + PARENT, ...extra,
      candidates: names.map((name) => ({ path: PARENT + '\\' + name, name, added: added.includes(name) })),
    });
    page.type('#repoPath', PARENT);
    await page.click('#repoAdd');
  };
  const boxes = () => all('#repoChoices [data-pick]');
  return {
    page, $, server, replies, all, posts, reads, open, close, tab, openRoutine, focusWindow, push, press, change, answerRepos, openPicker, boxes,
    urls: () => all('#webhookList input').map((el) => el.value),
    panes: () => all('#settingsBody [role="tabpanel"]').filter((el) => !el.hidden).map((el) => el.id.replace('Pane', '')),
    tabs: () => all('#settingsBody [role="tab"]').filter((el) => !el.hidden).map((el) => el.textContent),
    step: () => all('#telegramPane [id^="tgStep"]').filter((el) => !el.hidden).map((el) => el.id).join(),
    shown: (row: string) => ({
      on: $('#feature-' + row).getAttribute('aria-checked') === 'true',
      disabled: $('#feature-' + row).disabled,
      error: page.text('#feature-' + row + '-error'),
    }),
    async pick(index: number, on = true) { boxes()[index].checked = on; await change(boxes()[index]); },
    picker: () => ({
      open: !$('#repoPicker').hidden,
      picked: boxes().map((box) => box.checked),
      disabled: boxes().map((box) => box.disabled),
      added: all('#repoChoices [data-added]').map((el) => el.textContent),
      add: !$('#repoPickAdd').disabled,
    }),
    async choose(language: string) { $('#language').value = language; await change($('#language')); },
    // A browser takes the focus away from a control that gets disabled; happy-dom leaves it there, and does not blur it either.
    dropFocus() {
      const el = page.document.activeElement;
      if (!el.disabled) return;
      el.disabled = false;
      el.blur();
      el.disabled = true;
    },
    values: () => PERCENTS.map((selector) => $(selector).value),
    locked: () => PERCENTS.map((selector) => $(selector).disabled),
    canSave: () => !$('#pauseAtSave').disabled,
  };
}

const viewOf = (features: any, logins: any = null, busy = new Map<string, boolean>()) => {
  resetState();
  return featureView(features, logins, busy);
};

mock.timers.enable({ apis: ['setTimeout'] });

test('choosing a language saves it and redraws without touching what is typed', async () => {
  const page = await openDashboard({ language: 'en', features: ['feature_settings'], sessions: [session()] });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', 'half a sentence');
  await page.click('#settingsButton');
  page.$('#language').value = 'ko';
  page.$('#language').dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await page.receive({ type: 'language', setting: 'ko' });
  assert.deepEqual(page.calls.find((c) => c.method === 'POST'), { method: 'POST', url: '/api/language', body: { language: 'ko' } });
  assert.equal(page.text('#settingsView h1'), '설정');
  await page.click('#settingsView [data-close]');
  assert.equal(page.$('#msgInput').value, 'half a sentence');
});

test('the chosen language shows while it is saved, and the page follows the hub', async () => {
  const { page, $, replies, posts, open, choose, dropFocus } = await load({ language: undefined });
  assert.deepEqual([...$('#language').options].map((o: any) => [o.value, o.textContent]), [['auto', 'Auto'], ['ko', '한국어'], ['en', 'English']]);
  await open();
  assert.equal($('#language').value, 'auto');
  const post = deferred();
  replies['POST ' + LANGUAGE] = () => post.promise;
  $('#language').focus();
  await choose('ko');
  assert.deepEqual([$('#language').value, $('#language').disabled], ['ko', true]);
  dropFocus();
  post.resolve({ body: { ok: true } });
  await settle();
  assert.deepEqual([$('#language').value, $('#language').disabled], ['ko', false], 'the hub has not told it yet');
  same(page.document.activeElement, $('#language'));
  assert.equal(page.text('#settingsView h1'), 'Settings');
  await page.receive(korean);
  assert.equal(page.text('#settingsView h1'), '설정');
  assert.equal($('#language').value, 'ko');
  assert.equal($('#language').options[0].textContent, '자동');
  await page.receive({ type: 'language', setting: 'en' });
  assert.equal($('#language').value, 'en', 'another dashboard changed it');
  assert.equal(posts().length, 1);
});

test('a language that is not saved goes back and says why', async () => {
  const { page, $, replies, open, choose } = await load();
  await open();
  const post = 'POST ' + LANGUAGE;
  for (const [reply, reason] of [[broken, BROKEN], [lost, OFFLINE], [() => ({ status: 502 }), 'Request failed (502)']] as const) {
    replies[post] = reply;
    await choose('ko');
    assert.deepEqual([$('#language').value, page.text('#languageError')], ['en', reason]);
  }
  await page.receive(korean);
  assert.equal(page.text('#languageError'), '', 'it belonged to the language before');
  replies[post] = lost;
  await choose('auto');
  assert.equal(page.text('#languageError'), '허브에 연결할 수 없습니다');
  replies[post] = () => ({ body: { ok: true } });
  await choose('en');
  assert.equal(page.text('#languageError'), '');
});

test('a new language keeps what is typed in Settings and rewords the rest', async () => {
  const { page, $, all, replies, openRoutine, press, openPicker, pick } = await load();
  await openRoutine();
  replies['POST ' + FEATURES + '/flow/ai'] = lost;
  await press('gemini');
  await openPicker(undefined, {}, ['manual']);
  await pick(0);
  page.type('#pauseAtClaude', '5');
  await page.click('#webhookAdd');
  const hook = all('#webhookList input')[1];
  page.type(hook, 'https://hooks.test/half');
  page.type('#tgBotToken', '99999999:typed');
  page.type('#repoPath', PARENT);
  await openPicker(undefined, {}, ['manual']);
  await pick(0);
  hook.focus();
  hook.setSelectionRange(3, 5);

  await page.receive(korean);
  same(page.document.activeElement, hook);
  assert.deepEqual([hook.value, hook.selectionStart, hook.selectionEnd], ['https://hooks.test/half', 3, 5]);
  assert.equal(hook.getAttribute('aria-label'), 'Webhook 주소');
  assert.deepEqual(['#tgBotToken', '#repoPath', '#pauseAtClaude'].map((selector) => $(selector).value), ['99999999:typed', PARENT, '5']);
  assert.deepEqual(all('#repoChoices [data-pick]').map((box) => box.checked), [true, false, false]);
  assert.equal(page.text('#feature-gemini-error'), '허브에 연결할 수 없습니다');
  assert.equal(page.text('#repoPickerTitle'), '이 폴더는 저장소가 아니지만 안에 저장소가 3개 있습니다');
  assert.deepEqual(all('#repoChoices [data-added]').map((el) => el.textContent), ['', '이미 있음', '']);
  assert.equal(page.text('#feature-ais-note'), 'Claude는 늘 쓸 수 있습니다 · Claude 로그인됨');
  const remove = $('#repoList [data-rm]');
  assert.deepEqual([remove.textContent, remove.getAttribute('aria-label')], ['빼기', 'C:\\work\\alarm 빼기']);
  assert.doesNotMatch(page.text('#settingsBody'), /\b(Add|Remove|Save|Cancel|Next|Back|Sign|Running|Shows)\b/);
});

test('settingsTab shows Routine only where it may be used', () => {
  assert.equal(settingsTab('routine', false), 'general');
  assert.equal(settingsTab('routine', true), 'routine');
  assert.equal(settingsTab(undefined, true), 'general');
  assert.equal(settingsTab(undefined, false), 'general');
  assert.equal(settingsTab('telegram', false), 'telegram');
  assert.equal(settingsTab('toString', false), 'general');
});

test('the tabs pick the pane and Routine follows the access', async () => {
  const { page, $, all, open, tab, panes, tabs, reads } = await load();
  const current = () => all('#settingsBody [role="tab"][aria-selected="true"]').map((el) => el.id);
  await open();
  assert.deepEqual(tabs(), ['General', 'Routine', 'Webhook', 'Telegram']);
  assert.deepEqual([panes(), current()], [['general'], ['generalTab']], 'General at first');
  await tab('routine');
  assert.deepEqual([panes(), current()], [['routine'], ['routineTab']]);

  await page.receive({ type: 'hub_info', features: ['flow'] });
  assert.deepEqual(tabs(), ['General', 'Webhook', 'Telegram']);
  assert.deepEqual([panes(), current()], [['general'], ['generalTab']]);
  assert.equal($('#generalFeatures').hidden, true);
  const before = reads(FEATURES);
  await page.receive({ type: 'hub_info', features: ['feature_settings'] });
  assert.deepEqual(panes(), ['general'], 'getting the access back moves nothing');
  assert.equal($('#generalFeatures').hidden, false);
  assert.equal(reads(FEATURES), before + 1, 'its rows are on screen again');

  await tab('telegram');
  await page.receive({ type: 'hub_info', features: [] });
  assert.deepEqual(panes(), ['telegram']);
});

test('Settings open on the tab that was seen last', async () => {
  const { page, open, close, tab, panes } = await load();
  await open();
  await tab('webhook');
  await close();
  assert.equal(page.state.view, 'chat');
  await open();
  assert.deepEqual(panes(), ['webhook']);
  assert.equal(openSettings('routine'), true);
  await settle();
  assert.deepEqual(panes(), ['routine'], 'also when they are open');
});

test('the arrow keys move between the tabs that are there', async () => {
  const { page, $, open, panes } = await load();
  await open();
  const to = async (key: string) => { await page.key(key); return [page.document.activeElement.id, ...panes()]; };
  $('#generalTab').focus();
  assert.deepEqual(await to('ArrowRight'), ['routineTab', 'routine']);
  assert.deepEqual(await to('End'), ['telegramTab', 'telegram']);
  assert.deepEqual(await to('ArrowRight'), ['generalTab', 'general']);
  assert.deepEqual(await to('ArrowLeft'), ['telegramTab', 'telegram']);
  assert.deepEqual(await to('Home'), ['generalTab', 'general']);
  await page.key('ArrowRight', { altKey: true });
  assert.deepEqual(panes(), ['general'], 'a shortcut of the browser');
  await page.receive({ type: 'hub_info', features: [] });
  assert.deepEqual(await to('ArrowRight'), ['webhookTab', 'webhook']);
  assert.deepEqual(['general', 'routine', 'webhook', 'telegram'].map((name) => $('#' + name + 'Tab').tabIndex), [-1, -1, 0, -1]);
});

test('a dashboard that may not change features sees three tabs', async () => {
  const { $, open, tab, tabs, panes, reads, focusWindow, push } = await load({ features: ['flow'] });
  await open();
  assert.deepEqual(tabs(), ['General', 'Webhook', 'Telegram']);
  assert.deepEqual(panes(), ['general']);
  assert.equal($('#generalFeatures').hidden, true);
  assert.equal($('#language').disabled, false);
  for (const name of ['webhook', 'telegram', 'general']) {
    await tab(name);
    assert.deepEqual(panes(), [name]);
  }
  await push();
  await focusWindow();
  assert.deepEqual([reads(FEATURES), reads(LOGINS)], [0, 0]);
});

test('a hub_info while the settings are closed opens nothing', async () => {
  const { page, reads } = await load({ features: [] });
  await page.receive({ type: 'hub_info', features: ['feature_settings'] });
  assert.equal(page.state.view, 'chat');
  assert.equal(reads(FEATURES), 0);
});

test('webhooks that cannot be read are never saved over', async () => {
  const { page, $, open, tab, posts, replies, urls } = await load();
  replies['GET /api/webhooks'] = broken;
  await open();
  await tab('webhook');
  assert.equal(page.text('#webhookStatus'), BROKEN);
  assert.equal($('#webhookSave').disabled, true);
  assert.equal($('#webhookAdd').disabled, true);
  assert.equal($('#webhookEmpty').hidden, true, 'an unread list is not shown as an empty one');
  assert.deepEqual(urls(), []);
  await page.click('#webhookSave');
  assert.deepEqual(posts(), []);

  replies['GET /api/webhooks'] = lost;
  await page.click('#webhookCancel');
  assert.equal(page.text('#webhookStatus'), OFFLINE);
  assert.equal($('#webhookSave').disabled, true);

  replies['GET /api/webhooks'] = () => ({ body: {} });
  await page.click('#webhookCancel');
  assert.equal(page.text('#webhookStatus'), 'The saved webhooks could not be read');

  replies['GET /api/webhooks'] = () => ({ body: { webhooks: [{ url: 'https://hooks.test/back' }] } });
  await page.click('#webhookCancel');
  assert.deepEqual(urls(), ['https://hooks.test/back']);
  assert.equal($('#webhookSave').disabled, false);
  assert.equal($('#webhookAdd').disabled, false);
  assert.equal(page.text('#webhookStatus'), '');
});

test('Save stays disabled until the webhooks are read', async () => {
  const { page, $, open, replies, posts } = await load();
  const read = deferred();
  replies['GET /api/webhooks'] = () => read.promise;
  await open();
  assert.equal($('#webhookSave').disabled, true);
  assert.equal($('#webhookEmpty').hidden, true);
  await page.click('#webhookSave');
  read.resolve({ body: { webhooks: [] } });
  await settle();
  assert.equal($('#webhookSave').disabled, false);
  assert.equal($('#webhookEmpty').hidden, false);
  assert.deepEqual(posts(), []);
});

test('saving webhooks stays on the settings screen and shows the result', async () => {
  const { page, $, all, server, open, posts, replies, urls, dropFocus } = await load();
  server.webhooks = [{ url: 'https://hooks.test/saved', headers: { 'X-Kept': 'yes' } }];
  await open();
  assert.deepEqual(urls(), ['https://hooks.test/saved']);
  await page.click('#webhookAdd');
  assert.equal(all('#webhookList input')[1].getAttribute('aria-label'), 'Webhook address');
  assert.equal(page.text(all('#webhookList button')[1]), 'Remove');
  page.type(all('#webhookList input')[1], 'https://hooks.test/new');
  await page.click('#webhookAdd');

  replies['POST /api/webhooks'] = broken;
  await page.click('#webhookSave');
  assert.equal(page.text('#webhookStatus'), BROKEN);
  assert.equal(page.state.view, 'settings');
  assert.equal($('#webhookSave').disabled, false, 'a refused save can be tried again');

  const post = deferred();
  replies['POST /api/webhooks'] = () => post.promise;
  $('#webhookSave').focus();
  await page.click('#webhookSave');
  assert.equal($('#webhookSave').disabled, true);
  dropFocus();
  post.resolve({ body: { ok: true } });
  await settle();
  assert.equal(page.text('#webhookStatus'), 'Saved');
  same(page.document.activeElement, $('#webhookSave'));
  assert.equal(page.state.view, 'settings');
  assert.deepEqual(posts().at(-1).body, {
    webhooks: [{ url: 'https://hooks.test/saved', headers: { 'X-Kept': 'yes' } }, { url: 'https://hooks.test/new' }],
  });
});

test('Saved goes away once the webhooks are changed again', async () => {
  const { page, all, open, replies } = await load();
  await open();
  const status = () => page.text('#webhookStatus');
  const edits: Record<string, () => unknown> = {
    add: () => page.click('#webhookAdd'),
    edit: () => page.type(all('#webhookList input')[0], 'https://hooks.test/edited'),
    remove: () => page.click('#webhookList button'),
  };
  for (const [name, edit] of Object.entries(edits)) {
    await page.click('#webhookSave');
    assert.equal(status(), 'Saved', name);
    await edit();
    assert.equal(status(), '', name);
  }

  await page.click('#webhookAdd');
  for (const [name, edit] of Object.entries(edits)) {
    const post = deferred();
    replies['POST /api/webhooks'] = () => post.promise;
    await page.click('#webhookSave');
    await edit();
    post.resolve({ body: { ok: true } });
    await settle();
    assert.equal(status(), '', name + ' during the save');
  }
  const refused = deferred();
  replies['POST /api/webhooks'] = () => refused.promise;
  await page.click('#webhookSave');
  await edits.add();
  refused.resolve(broken());
  await settle();
  assert.equal(status(), BROKEN, 'a refusal is still shown');
});

test('a saved webhook URL with quotes shows as text and adds no attribute', async () => {
  const { page, all, open, server, urls } = await load();
  const names = () => all('#webhookList input')[0].getAttributeNames();
  await open();
  const plain = names();
  const url = 'https://hooks.test/x" onfocus="alert(1)" autofocus="';
  server.webhooks = [{ url }];
  await page.click('#webhookCancel');
  assert.deepEqual(urls(), [url]);
  assert.deepEqual(names(), plain);
});

test('Cancel reads the saved webhooks again', async () => {
  const { page, $, open, reads, urls, posts } = await load();
  await open();
  await page.click('#webhookList button');
  assert.deepEqual(urls(), []);
  assert.equal($('#webhookEmpty').hidden, false);
  await page.click('#webhookAdd');
  assert.equal($('#webhookEmpty').hidden, true);
  await page.click('#webhookCancel');
  assert.equal(reads('/api/webhooks'), 2);
  assert.deepEqual(urls(), ['https://hooks.test/saved']);
  assert.equal(page.state.view, 'settings');
  assert.deepEqual(posts(), []);
});

test('a late first read does not replace a newer one', async () => {
  const { page, $, open, replies, urls } = await load();
  const first = deferred();
  replies['GET /api/webhooks'] = () => first.promise;
  await open();
  replies['GET /api/webhooks'] = () => ({ body: { webhooks: [{ url: 'https://hooks.test/newer' }] } });
  await page.click('#webhookCancel');
  first.resolve(broken());
  await settle();
  assert.deepEqual(urls(), ['https://hooks.test/newer']);
  assert.equal($('#webhookSave').disabled, false);
  assert.equal(page.text('#webhookStatus'), '');
});

test('opening the settings again during a save keeps what is being saved', async () => {
  const { page, $, open, close, replies, urls } = await load();
  await open();
  const post = deferred();
  replies['POST /api/webhooks'] = () => post.promise;
  await page.click('#webhookList button');
  await page.click('#webhookSave');
  await close();
  await open();
  assert.deepEqual(urls(), []);
  assert.equal($('#webhookSave').disabled, true);
  post.resolve({ body: { ok: true } });
  await settle();
  assert.equal(page.text('#webhookStatus'), 'Saved');
  assert.equal($('#webhookSave').disabled, false);
});

test('Telegram settings that cannot be read are never saved over', async () => {
  const { page, $, open, posts, replies, step } = await load();
  replies['GET /api/telegram'] = broken;
  await open();
  assert.equal(page.text('#tgLoadError'), BROKEN);
  assert.equal(step(), 'tgStep1');
  assert.equal($('#tgSave').disabled, true);
  page.type('#tgBotToken', '99999999:typed');
  await page.click('#tgNextStep2');
  page.type('#tgChatId', '7');
  await page.click('#tgNextStep3');
  assert.equal(step(), 'tgStep3');
  await page.click('#tgSave');
  assert.deepEqual(posts(), []);
  assert.equal(page.text('#tgLoadError'), BROKEN, 'the reason stays while Save is disabled');
});

test('saving Telegram stays on the settings screen and shows the result', async () => {
  const { page, open, posts, replies, step } = await load();
  await open();
  assert.equal(page.text('#tgLoadError'), '');
  assert.equal(step(), 'tgStep3');
  replies['POST /api/telegram'] = broken;
  await page.click('#tgSave');
  assert.equal(page.text('#tgStatus'), BROKEN);
  replies['POST /api/telegram'] = () => ({ body: { ok: true } });
  await page.click('#tgSave');
  assert.equal(page.text('#tgStatus'), 'Saved');
  assert.equal(page.state.view, 'settings');
  assert.deepEqual(posts().at(-1).body, { telegram: { botToken: '12345678...', chatId: '42', enabled: true } });
});

test('a Telegram save that is still out is neither read over nor cancelled', async () => {
  const { page, $, open, close, reads, replies } = await load();
  await open();
  const post = deferred();
  replies['POST /api/telegram'] = () => post.promise;
  $('#tgEnabled').checked = false;
  await page.click('#tgSave');
  await page.click('#tgCancel');
  await close();
  await open();
  assert.equal(reads('/api/telegram'), 1);
  assert.deepEqual([$('#tgBotToken').value, $('#tgEnabled').checked, $('#tgSave').disabled], ['12345678...', false, true]);
  post.resolve({ body: { ok: true } });
  await settle();
  assert.equal(page.text('#tgStatus'), 'Saved');
  assert.equal($('#tgSave').disabled, false);
});

test('a late first read of Telegram does not replace a newer one', async () => {
  const { page, $, open, close, replies, step } = await load();
  const first = deferred();
  replies['GET /api/telegram'] = () => first.promise;
  await open();
  await close();
  replies['GET /api/telegram'] = () => ({ body: { telegram: { botToken: '12345678...', chatId: '7', enabled: true } } });
  await open();
  first.resolve(broken());
  await settle();
  assert.equal(page.text('#tgLoadError'), '');
  assert.deepEqual([$('#tgChatId').value, step(), $('#tgSave').disabled], ['7', 'tgStep3', false]);

  replies['GET /api/telegram'] = broken;
  await close();
  await open();
  assert.deepEqual([page.text('#tgLoadError'), step(), $('#tgSave').disabled], [BROKEN, 'tgStep1', true], 'an unread one starts over');
});

test('the dashboard sends the masked token to the hub instead of refusing to save', async () => {
  const { page, $, open, posts } = await load();
  await open();
  assert.equal($('#tgBotToken').value, '12345678...');
  $('#tgEnabled').checked = false;
  await page.click('#tgSave');
  assert.deepEqual(posts(), [{ method: 'POST', url: '/api/telegram', body: { telegram: { botToken: '12345678...', chatId: '42', enabled: false } } }]);
  assert.equal(page.text('#tgStatus'), 'Saved');
});

test('Telegram Cancel puts the saved values, the typed token and the step back', async () => {
  const { page, $, open, reads, server, step } = await load();
  server.telegram = { botToken: '12345678...', chatId: '', enabled: false };
  await open();
  assert.equal(step(), 'tgStep2');
  page.type('#tgBotToken', '99999999:typed');
  page.type('#tgChatId', '7');
  await page.click('#tgNextStep3');
  $('#tgEnabled').checked = true;
  $('#tgCancel').focus();
  await page.click('#tgCancel');
  assert.equal(reads('/api/telegram'), 2);
  assert.equal($('#tgBotToken').value, '12345678...');
  assert.equal($('#tgChatId').value, '');
  assert.equal($('#tgEnabled').checked, false);
  assert.equal(step(), 'tgStep2');
  same(page.document.activeElement, $('#tgStep2'), 'the pressed button is gone');
  assert.equal(page.state.view, 'settings');
});

test('the Telegram steps go on only with a value, and the summary never shows the whole token', async () => {
  const { page, $, open, server, step } = await load();
  server.telegram = { chatId: '', enabled: false };
  await open();
  assert.equal(step(), 'tgStep1');
  await page.click('#tgNextStep2');
  assert.deepEqual([step(), $('#tgBotToken').getAttribute('aria-invalid')], ['tgStep1', 'true']);
  page.type('#tgBotToken', ' 99999999:typed ');
  await page.click('#tgNextStep2');
  assert.deepEqual([step(), $('#tgBotToken').getAttribute('aria-invalid')], ['tgStep2', 'false']);
  same(page.document.activeElement, $('#tgStep2'), 'the pressed button is gone');
  await page.click('#tgNextStep3');
  assert.deepEqual([step(), $('#tgChatId').getAttribute('aria-invalid')], ['tgStep2', 'true']);
  page.type('#tgChatId', ' -1007 ');
  await page.click('#tgNextStep3');
  assert.equal(step(), 'tgStep3');
  assert.equal(page.text('#tgSummary'), 'Bot token 99999999... Chat ID -1007');
  assert.doesNotMatch(page.text('#tgStep3'), /typed/);
  await page.click('#tgSave');
  assert.equal(page.text('#tgStatus'), 'Saved');
  await page.click('#tgBackStep2');
  await page.click('#tgNextStep3');
  assert.equal(page.text('#tgStatus'), '', 'what was saved may be another one now');
  await page.click('#tgBackStep2');
  await page.click('#tgBackStep1');
  assert.equal(step(), 'tgStep1');
});

test('Detect lists the chats and a press fills in the chat ID', async () => {
  const { page, $, all, open, server, replies, posts, step } = await load();
  server.telegram = { botToken: '12345678...', chatId: '', enabled: false };
  await open();
  assert.equal(step(), 'tgStep2');
  const status = () => page.text('#tgDetectStatus');
  const detect = 'POST /api/telegram/detect';
  await page.click('#tgDetect');
  assert.equal(status(), 'Enter the full bot token first', 'the saved one is masked');
  $('#tgBotToken').value = '';
  await page.click('#tgDetect');
  assert.equal(status(), 'Enter the full bot token first');
  assert.deepEqual(posts(), []);

  $('#tgBotToken').value = '99999999:typed';
  const answer = deferred();
  replies[detect] = () => answer.promise;
  await page.click('#tgDetect');
  assert.equal(status(), 'Detecting…');
  answer.resolve({ body: { ok: true, chats: [{ id: '42', name: '<b>Me</b>', type: 'private' }, { id: '-7', name: 'Team', type: 'group' }] } });
  await settle();
  assert.deepEqual(posts().map((c: any) => c.body), [{ botToken: '99999999:typed' }]);
  assert.equal(status(), 'Found 2 chat(s). Pick one');
  const chats = all('#tgChatList button');
  assert.equal(chats[0].querySelectorAll('b').length, 1, 'the name is text');
  assert.match(chats[0].textContent, /<b>Me<\/b>.*private.*42/s);
  await page.click(chats[1]);
  assert.equal($('#tgChatId').value, '-7');
  assert.deepEqual(all('#tgChatList button').map((el) => el.getAttribute('aria-pressed')), ['false', 'true']);

  const older = deferred();
  replies[detect] = () => older.promise;
  await page.click('#tgDetect');
  replies[detect] = lost;
  await page.click('#tgDetect');
  older.resolve({ body: { ok: true, chats: [{ id: '1', name: 'Old', type: 'private' }] } });
  await settle();
  assert.deepEqual([status(), all('#tgChatList button').length], [OFFLINE, 0], 'the newer press counts');

  for (const [reply, reason] of [
    [() => ({ body: { ok: true, chats: [] } }), 'No messages found. Send your bot a message first'],
    [() => ({ status: 400, body: { error: 'Unauthorized' } }), 'Unauthorized'],
    [lost, OFFLINE],
  ] as const) {
    replies[detect] = reply;
    await page.click('#tgDetect');
    assert.equal(status(), reason);
    assert.equal(all('#tgChatList button').length, 0);
  }
});

test('the Telegram test says what came of it', async () => {
  const { page, $, open, replies, posts } = await load();
  await open();
  const sending = 'POST /api/telegram/test';
  for (const [reply, reason] of [
    [() => ({ body: { ok: true } }), 'Test sent. Check your Telegram'],
    [() => ({ status: 400, body: { error: 'chat not found' } }), 'chat not found'],
    [() => ({ status: 500, body: {} }), 'The test failed'],
    [lost, OFFLINE],
  ] as const) {
    replies[sending] = reply;
    await page.click('#tgTest');
    assert.equal(page.text('#tgStatus'), reason);
  }
  assert.deepEqual(posts()[0].body, { botToken: '12345678...', chatId: '42' });
  const before = posts().length;
  $('#tgChatId').value = ' ';
  for (const button of ['#tgTest', '#tgSave']) {
    await page.click(button);
    assert.equal(page.text('#tgStatus'), 'Enter both the bot token and the chat ID');
  }
  assert.equal(posts().length, before);
});

test('focus retries the visible failed pane and leaves healthy panes and their drafts alone', async () => {
  const { page, $, all, replies, open, close, tab, reads, urls, focusWindow } = await load();
  const webhook = '/api/webhooks';
  const telegram = '/api/telegram';
  replies['GET ' + webhook] = broken;
  replies['GET ' + telegram] = broken;
  await open();
  await tab('webhook');
  await close();
  await focusWindow();
  assert.deepEqual([reads(webhook), reads(telegram)], [1, 1]);
  await open();

  const retry = deferred();
  replies['GET ' + webhook] = () => retry.promise;
  await focusWindow();
  await focusWindow();
  assert.deepEqual([reads(webhook), reads(telegram)], [3, 2]);
  assert.equal($('#webhookSave').disabled, true);
  retry.resolve({ body: { webhooks: [{ url: 'https://hooks.test/repaired' }] } });
  await settle();
  assert.equal(page.text('#webhookStatus'), '');
  assert.equal($('#webhookSave').disabled, false);
  assert.equal($('#webhookAdd').disabled, false);
  assert.deepEqual(urls(), ['https://hooks.test/repaired']);
  page.type(all('#webhookList input')[0], 'https://hooks.test/draft');
  await focusWindow();
  assert.deepEqual([reads(webhook), reads(telegram)], [3, 2]);
  assert.deepEqual(urls(), ['https://hooks.test/draft']);
});

test('Telegram focus recovery preserves edits from before and during the retry', async () => {
  const { page, $, replies, open, tab, reads, posts, server, step, focusWindow } = await load();
  const telegram = '/api/telegram';
  replies['GET ' + telegram] = broken;
  await open();
  await tab('telegram');
  assert.equal($('#tgSave').disabled, true);
  page.type('#tgBotToken', '99999999:typed');
  await page.click('#tgNextStep2');
  page.type('#tgChatId', '7');
  await page.click('#tgNextStep3');
  $('#tgEnabled').checked = false;

  await focusWindow();
  assert.equal(reads(telegram), 2);
  assert.equal($('#tgSave').disabled, true);
  assert.equal(step(), 'tgStep3');
  const retry = deferred();
  replies['GET ' + telegram] = () => retry.promise;
  await focusWindow();
  await page.click('#tgBackStep2');
  page.type('#tgChatId', '8');
  await page.click('#tgNextStep3');
  retry.resolve({ body: { telegram: { ...server.telegram, enabled: true } } });
  await settle();
  assert.equal(page.text('#tgLoadError'), '');
  assert.equal($('#tgSave').disabled, false);
  assert.equal(step(), 'tgStep3');
  assert.equal(page.text('#tgSummary'), 'Bot token 99999999... Chat ID 8');
  assert.deepEqual([$('#tgBotToken').value, $('#tgChatId').value, $('#tgEnabled').checked], ['99999999:typed', '8', false]);

  await page.click('#tgBackStep2');
  page.type('#tgChatId', '9');
  await focusWindow();
  assert.deepEqual([reads(telegram), reads('/api/webhooks')], [3, 1]);
  assert.equal($('#tgChatId').value, '9');
  assert.equal(step(), 'tgStep2');
  assert.deepEqual(posts(), []);
});

test('featureView words every Codex status and the sign-in', () => {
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
    const { codex } = viewOf({ ...featureState(), codex: { enabled, status } });
    assert.deepEqual(codex, { on: enabled, disabled: false, note: 'Shows Codex chats on the dashboard · ' + text });
  }
  const signedOut = viewOf(featureState(), { claude: 'in', codex: 'out', gemini: 'out' });
  assert.equal(signedOut.codex.note, 'Shows Codex chats on the dashboard · Running · Not signed in. Run codex login');
  assert.equal(signedOut.agy.note,
    'Shows agy windows on the dashboard · Restart open agy windows after changing this · Not signed in. Run agy login');
  const codexRunning = 'Shows Codex chats on the dashboard · Running';
  const agyRestart = 'Shows agy windows on the dashboard · Restart open agy windows after changing this';
  for (const [login, text] of [['in', ' · Signed in'], ['unknown', ' · Sign-in status unavailable'], ['missing', '']]) {
    const { codex, agy } = viewOf(featureState(), { claude: 'in', codex: login, gemini: login });
    assert.deepEqual([codex.note, agy.note], [codexRunning + text, agyRestart + text], login);
  }
  const unread = viewOf(featureState(), null);
  assert.deepEqual([unread.codex.note, unread.agy.note], [codexRunning, agyRestart], 'nothing before the first read');
  assert.equal(viewOf({ ...featureState(), codex: { enabled: true, status: 'of a newer hub' } }).codex.note, 'Shows Codex chats on the dashboard');
});

test('featureView words the Claude sign-in in the line of the AIs', () => {
  const notes: Record<string, string> = {
    in: ' · Claude is signed in',
    unknown: ' · Claude sign-in status unavailable',
    out: ' · Claude is not signed in. Run claude auth login',
    missing: ' · Claude Code was not found on this PC',
  };
  for (const [claude, text] of Object.entries(notes)) {
    assert.equal(viewOf(featureState(), { claude, codex: 'in', gemini: 'in' }).ais.note, 'Claude is always available' + text);
  }
  assert.equal(viewOf(featureState(), null).ais.note, 'Claude is always available');
});

test('featureView words the agy setup and only blocks what the hub refuses', () => {
  const agy = (state: any) => viewOf({ ...featureState(), agy: { enabled: state.setup === 'on', installed: true, ...state } }).agy;
  const text = (rest: string) => 'Shows agy windows on the dashboard · ' + rest;
  const restart = text('Restart open agy windows after changing this');
  assert.deepEqual(agy({ setup: 'on' }), { on: true, disabled: false, note: restart });
  assert.deepEqual(agy({ setup: 'off' }), { on: false, disabled: false, note: restart });
  assert.deepEqual(agy({ setup: 'partial' }), { on: false, disabled: false, note: text('Partly set up. Turn it on to repair') });
  assert.deepEqual(agy({ setup: 'unreadable', file: 'C:\\x\\settings.json' }),
    { on: false, disabled: true, note: text("C:\\x\\settings.json can't be read as JSON. Fix the file first") });

  const missing = text('agy is not installed on this PC');
  assert.deepEqual(agy({ setup: 'off', installed: false }), { on: false, disabled: true, note: missing });
  assert.deepEqual(agy({ setup: 'on', installed: false }), { on: true, disabled: false, note: missing });
  assert.deepEqual(agy({ setup: 'partial', installed: false }),
    { on: false, disabled: true, note: missing + ' · Run claude-alarm agy uninstall to remove what is left' });
});

test('featureView shows the rows of Routine only while it is on', () => {
  const off = viewOf({ ...featureState(), flow: { enabled: false } });
  assert.deepEqual(Object.keys(off).sort(), ['agy', 'codex', 'flow']);
  assert.deepEqual(off.flow, { on: false, disabled: false, note: 'Hands multi-step work to Claude, Codex and Gemini' });

  const state = featureState();
  const on = viewOf(state);
  assert.equal(on.flow.on, true);
  assert.equal(on.ais.note, 'Claude is always available');
  assert.equal(on.repos.note, '');
  assert.deepEqual(on.fullAccess,
    { on: false, disabled: false, note: 'AIs run commands without asking and can change files outside the worktree' });
  assert.deepEqual(on.aiWork,
    { on: false, disabled: false, note: 'Claude uses your settings and connected tools, and can merge and push without asking' });
  state.flow.repos = [];
  assert.equal(viewOf(state).repos.note, 'No repositories yet. Add one to start a routine');

  state.flow.ais = { codex: { on: true, installed: false }, gemini: { on: false, installed: false } };
  const missing = viewOf(state, { claude: 'out', codex: 'missing', gemini: 'missing' });
  assert.equal(missing.gpt.on, true);
  assert.equal(missing.gpt.disabled, false, 'one that is on can still be turned off');
  assert.equal(missing.gemini.disabled, true);
  assert.equal(missing.ais.note,
    'Claude is always available · Claude is not signed in. Run claude auth login · GPT is not installed · Gemini is not installed');
  assert.equal(viewOf(featureState(), { claude: 'missing' }).ais.note,
    'Claude is always available · Claude Code was not found on this PC');
});

test('featureView locks everything before the first read and while config.json is broken', () => {
  const unread = viewOf(null);
  assert.deepEqual(unread.codex, { on: false, disabled: true, note: 'Shows Codex chats on the dashboard' });
  for (const row of ['agy', 'flow']) assert.equal(unread[row].disabled, true, row);
  const locked = viewOf({ ...featureState(), configProblem: BROKEN });
  for (const row of [...SWITCHES, 'pauseAt', 'repos']) assert.equal(locked[row].disabled, true, row);
  assert.equal(locked.codex.on, true);
});

test('featureView keeps the pressed value of a busy row', () => {
  const rows = viewOf(featureState(), null, new Map([['codex', false], ['gemini', true]]));
  assert.deepEqual([rows.codex.on, rows.codex.disabled], [false, true]);
  assert.deepEqual([rows.gemini.on, rows.gemini.disabled], [true, true]);
  assert.equal(rows.flow.disabled, false);
});

test('every switch is a named switch in the page', async () => {
  const { page, $, openRoutine } = await load();
  const names: Record<string, string> = {
    codex: 'Codex (GPT)', agy: 'Gemini (agy)', flow: 'Use Routine',
    gpt: 'AIs to use GPT', gemini: 'AIs to use Gemini', fullAccess: 'Allow implementation (full access)', aiWork: 'Allow AI tasks',
  };
  const texts = (el: any, name: string) => el.getAttribute(name).split(' ').map((id: string) => page.text('#' + id)).join(' ');
  for (const [row, name] of Object.entries(names)) {
    const el = $('#feature-' + row);
    assert.deepEqual(['type', 'role', 'aria-checked'].map((attr) => el.getAttribute(attr)), ['button', 'switch', 'false'], row);
    assert.equal(el.disabled, true, row);
    assert.equal(texts(el, 'aria-labelledby'), name);
    assert.ok(el.getAttribute('aria-describedby').split(' ').includes('feature-' + row + '-error'), row);
  }
  await openRoutine();
  assert.match(texts($('#feature-fullAccess'), 'aria-describedby'), /^AIs run commands without asking/);
  assert.match(texts($('#feature-aiWork'), 'aria-describedby'), /^Claude uses your settings and connected tools/);
});

test('opening Settings shows the state and the sign-ins', async () => {
  const { page, $, server, reads, open, tab, shown } = await load();
  server.logins.codex = 'out';
  assert.deepEqual(shown('codex'), { on: false, disabled: true, error: '' }, 'locked before it is read');
  await open();
  assert.deepEqual(shown('codex'), { on: true, disabled: false, error: '' });
  assert.match(page.text('#feature-codex-note'), /Running · Not signed in\. Run codex login$/);
  assert.deepEqual([reads(FEATURES), reads(LOGINS)], [1, 1]);
  await tab('routine');
  assert.deepEqual(shown('gemini'), { on: false, disabled: false, error: '' });
  assert.equal($('#routineRows').hidden, false);
  assert.equal(page.text('#repoList'), 'C:\\work\\alarmRemove');
  assert.equal($('#repoList').firstElementChild.title, 'alarm');
});

test('while Routine is off its tab shows only the switch', async () => {
  const { page, $, all, server, openRoutine, press, shown } = await load();
  const { flow } = server.features;
  server.features.flow = { enabled: false };
  await openRoutine();
  assert.equal($('#routineRows').hidden, true);
  assert.equal(all('#routinePane .set').filter((row) => !row.closest('[hidden]')).length, 1);
  assert.deepEqual(shown('flow'), { on: false, disabled: false, error: '' });
  server.features.flow = flow;
  await press('flow');
  assert.equal($('#routineRows').hidden, false);
  assert.equal(page.text('#routineRows b'), 'AIs to use');
});

test('the features show while the sign-ins are still being read', async () => {
  const { replies, open, shown } = await load();
  replies['GET ' + LOGINS] = () => new Promise<Reply>(() => {});
  await open();
  assert.equal(shown('codex').disabled, false);
});

test('nothing is read while the features are not on screen, and opening them again shows the new state', async () => {
  const { server, reads, open, close, tab, push, shown, focusWindow } = await load();
  await open();
  await tab('webhook');
  await push();
  await focusWindow();
  await close();
  server.features.codex = { enabled: false, status: 'off' };
  await push();
  await focusWindow();
  assert.equal(reads(FEATURES), 1);
  assert.equal(reads(LOGINS), 1);

  await open();
  assert.equal(reads(FEATURES), 1, 'Webhook is still the open tab');
  await tab('general');
  assert.equal(shown('codex').on, false);
  await close();
  server.features.codex = { enabled: true, status: 'waiting' };
  await push();
  await open();
  assert.equal(shown('codex').on, true);
});

test('a push reads the state; focus and a reconnect read the sign-ins too', async () => {
  const { page, reads, open, push, focusWindow } = await load();
  await open();
  await push();
  assert.deepEqual([reads(FEATURES), reads(LOGINS)], [2, 1]);
  await focusWindow();
  assert.deepEqual([reads(FEATURES), reads(LOGINS)], [3, 2]);
  await page.drop();
  await page.reconnect();
  assert.deepEqual([reads(FEATURES), reads(LOGINS)], [4, 3]);
  await page.receive({ type: 'hub_info', features: ['flow', 'feature_settings'] });
  assert.deepEqual([reads(FEATURES), reads(LOGINS)], [4, 3], 'also sent when Routine is turned on or off');
});

test('an older read never replaces a newer one', async () => {
  const { server, replies, open, push, shown } = await load();
  const first = deferred();
  replies['GET ' + FEATURES] = () => first.promise;
  await open();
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
  const { server, replies, posts, open, push, press, shown } = await load();
  await open();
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

test('a push during the request keeps the pressed value and gives the focus back', async () => {
  const { page, $, server, replies, open, push, press, shown, dropFocus } = await load();
  await open();
  const post = deferred();
  replies['POST ' + FEATURES + '/codex'] = () => post.promise;
  $('#feature-codex').focus();
  await press('codex');
  dropFocus();
  server.features.codex.status = 'waiting';
  await push();
  assert.match(page.text('#feature-codex-note'), /Waiting for Codex/, 'the new state is on screen');
  assert.deepEqual(shown('codex'), { on: false, disabled: true, error: '' });
  assert.equal(shown('agy').disabled, false, 'only the pressed row waits');
  server.features.codex = { enabled: false, status: 'off' };
  post.resolve({ body: { ok: true } });
  await settle();
  assert.deepEqual(shown('codex'), { on: false, disabled: false, error: '' });
  same(page.document.activeElement, $('#feature-codex'));

  for (const leave of [() => $('#language').focus(), () => { $('#language').focus(); $('#language').blur(); }]) {
    const again = deferred();
    replies['POST ' + FEATURES + '/codex'] = () => again.promise;
    $('#feature-codex').focus();
    await press('codex');
    dropFocus();
    leave();
    const left = page.document.activeElement;
    again.resolve({ body: { ok: true } });
    await settle();
    assert.equal(shown('codex').disabled, false);
    same(page.document.activeElement, left, 'whoever has gone on is not called back');
  }
});

test('a refused switch goes back and shows the reason', async () => {
  const { replies, reads, openRoutine, press, shown } = await load();
  const reason = 'A run is in progress (SDD). Cancel it or wait until it stops.';
  await openRoutine();
  const before = reads(FEATURES);
  replies['POST ' + FEATURES + '/flow'] = () => ({ status: 409, body: { error: reason } });
  await press('flow');
  assert.deepEqual(shown('flow'), { on: true, disabled: false, error: reason });
  assert.equal(reads(FEATURES), before + 1, 'the state is read again after a refusal too');

  const post = deferred();
  replies['POST ' + FEATURES + '/flow'] = () => post.promise;
  await press('flow');
  assert.deepEqual(shown('flow'), { on: false, disabled: true, error: '' }, 'pressing again clears the reason');
  post.resolve({ body: { ok: true } });
  await settle();
});

test('a lost connection frees the switch, says so and keeps the last state', async () => {
  const { page, replies, open, tab, push, press, shown } = await load();
  await open();
  const read = replies['GET ' + FEATURES];
  replies['POST ' + FEATURES + '/codex'] = lost;
  replies['GET ' + FEATURES] = lost;
  await press('codex');
  assert.deepEqual(shown('codex'), { on: true, disabled: false, error: OFFLINE });
  assert.equal(page.text('#settingsLoadError'), OFFLINE);
  await tab('webhook');
  assert.equal(page.text('#settingsLoadError'), '', 'it is about the first two tabs');
  replies['GET ' + FEATURES] = () => ({ status: 403, body: { error: 'Not from here' } });
  await tab('routine');
  assert.equal(page.text('#settingsLoadError'), 'Not from here');
  replies['GET ' + FEATURES] = read;
  await push();
  assert.equal(page.text('#settingsLoadError'), '');
});

test('a failed read during a request does not free the switch', async () => {
  const { replies, open, push, press, shown } = await load();
  await open();
  replies['POST ' + FEATURES + '/codex'] = () => new Promise<Reply>(() => {});
  await press('codex');
  replies['GET ' + FEATURES] = lost;
  await push();
  assert.deepEqual(shown('codex'), { on: false, disabled: true, error: '' });
});

test('a broken config.json locks the switches and says why', async () => {
  const { page, $, server, posts, openRoutine, push, press, shown, locked } = await load();
  server.features.configProblem = BROKEN;
  await openRoutine();
  for (const row of SWITCHES) {
    assert.equal(shown(row).disabled, true, row);
    await press(row);
  }
  assert.deepEqual(locked(), [true, true, true]);
  assert.equal($('#repoAdd').disabled, true);
  assert.equal($('#repoList [data-rm]').disabled, true);
  page.type('#repoPath', 'C:\\work\\new');
  await page.key('Enter');
  assert.deepEqual(posts(), []);
  delete server.features.configProblem;
  await push();
  assert.equal(page.text('#settingsProblem'), '');
  assert.equal($('#repoAdd').disabled, false);
  assert.equal($('#repoList [data-rm]').disabled, false);
});

test('a broken config.json is told on both tabs', async () => {
  const { page, server, open, tab } = await load();
  server.features.configProblem = BROKEN;
  await open();
  const told = BROKEN + '. Nothing is saved until the file is fixed';
  assert.equal(page.text('#settingsProblem'), told);
  await tab('routine');
  assert.equal(page.text('#settingsProblem'), told);
  await tab('webhook');
  assert.equal(page.text('#settingsProblem'), '', 'Webhook and Telegram tell it themselves');
  await tab('general');
  await page.receive(korean);
  assert.equal(page.text('#settingsProblem'), BROKEN + '. 파일을 고칠 때까지 아무것도 저장하지 않습니다');
  await page.receive({ type: 'hub_info', features: [] });
  assert.equal(page.text('#settingsProblem'), '', 'nothing of it is left to change here');
});

test('every switch asks for the opposite of what it shows', async () => {
  const { posts, openRoutine, press } = await load();
  await openRoutine();
  for (const row of ['codex', 'agy', 'flow', 'gpt', 'gemini']) await press(row);
  assert.deepEqual(posts().map(({ url, body }: any) => [url.slice(FEATURES.length), body]), [
    ['/codex', { enabled: false }],
    ['/agy', { enabled: true }],
    ['/flow', { enabled: false }],
    ['/flow/ai', { ai: 'codex', enabled: false }],
    ['/flow/ai', { ai: 'gemini', enabled: true }],
  ]);
});

test('full access asks first', async () => {
  const { page, server, posts, openRoutine, press, shown } = await load();
  await openRoutine();
  const asked: string[] = [];
  page.window.confirm = (text: string) => { asked.push(text); return false; };
  await press('fullAccess');
  assert.deepEqual(asked, ['Allow implementation with full access?\n\nAIs run commands without asking and can change files outside the worktree']);
  assert.deepEqual(posts(), []);
  assert.deepEqual(shown('fullAccess'), { on: false, disabled: false, error: '' });

  page.window.confirm = () => true;
  server.features.flow.fullAccess = true;
  await press('fullAccess');
  assert.deepEqual(posts(), [{ method: 'POST', url: FEATURES + '/flow/full-access', body: { enabled: true, confirmed: true } }]);
  page.window.confirm = () => assert.fail('turning it off asks nothing');
  await press('fullAccess');
  assert.deepEqual(posts()[1].body, { enabled: false });
});

test('AI tasks ask first, on a switch of their own', async () => {
  const { page, server, posts, openRoutine, press, shown } = await load();
  await openRoutine();
  const asked: string[] = [];
  page.window.confirm = (text: string) => { asked.push(text); return false; };
  await press('aiWork');
  assert.deepEqual(asked, ['Allow AI tasks?\n\nClaude uses your settings and connected tools, and can merge and push without asking']);
  assert.deepEqual(posts(), []);
  assert.deepEqual(shown('aiWork'), { on: false, disabled: false, error: '' });

  page.window.confirm = () => true;
  server.features.flow.aiWork = true;
  await press('aiWork');
  assert.deepEqual(posts(), [{ method: 'POST', url: FEATURES + '/flow/ai-work', body: { enabled: true, confirmed: true } }]);
  assert.deepEqual([shown('aiWork').on, shown('fullAccess').on], [true, false]);
  page.window.confirm = () => assert.fail('turning it off asks nothing');
  server.features.flow.aiWork = false;
  await press('aiWork');
  assert.deepEqual(posts()[1].body, { enabled: false });
});

test('the percentages show, and Save waits for a valid change', async () => {
  const { page, server, posts, replies, openRoutine, open, close, values, locked, canSave } = await load();
  await openRoutine();
  assert.deepEqual(values(), ['80', '80', '85']);
  assert.deepEqual(locked(), [false, false, false]);
  assert.equal(canSave(), false);
  page.type('#pauseAtCodex', '20');
  assert.equal(canSave(), true);
  for (const wrong of ['0', '101', '50.5', '']) {
    page.type('#pauseAtCodex', wrong);
    assert.equal(canSave(), false, wrong);
  }
  page.type('#pauseAtCodex', '80');
  assert.equal(canSave(), false, 'back to the saved value');
  page.type('#pauseAtCodex', '20');

  const post = deferred();
  replies['POST ' + FEATURES + '/flow/pause-at'] = () => post.promise;
  await page.click('#pauseAtSave');
  assert.deepEqual(locked(), [true, true, true]);
  assert.equal(canSave(), false);
  assert.deepEqual(posts().map(({ url, body }: any) => [url, body]),
    [[FEATURES + '/flow/pause-at', { claude: 80, codex: 20, gemini: 85 }]]);
  server.features.flow.pauseAt = { claude: 80, codex: 20, gemini: 85 };
  const read = deferred();
  const answer = replies['GET ' + FEATURES];
  replies['GET ' + FEATURES] = () => read.promise;
  post.resolve({ body: { ok: true } });
  await settle();
  assert.deepEqual(values(), ['80', '20', '85'], 'also before they are read again');
  read.resolve(await answer());
  replies['GET ' + FEATURES] = answer;
  await settle();
  assert.deepEqual(values(), ['80', '20', '85']);
  assert.deepEqual(locked(), [false, false, false]);
  assert.equal(canSave(), false);

  server.features.flow.pauseAt = { claude: 60, codex: 50, gemini: 85 };
  await close();
  await open();
  assert.deepEqual(values(), ['60', '50', '85'], 'nothing typed is left over');
});

test('a push does not overwrite a percentage being typed', async () => {
  const { page, server, openRoutine, push, values, canSave } = await load();
  await openRoutine();
  page.type('#pauseAtClaude', '2');
  server.features.flow.pauseAt = { claude: 90, codex: 70, gemini: 85 };
  await push();
  assert.deepEqual(values(), ['2', '70', '85']);
  assert.equal(canSave(), true);
});

test('a refused save keeps what was typed and says why', async () => {
  const { page, replies, openRoutine, values, locked, canSave } = await load();
  await openRoutine();
  page.type('#pauseAtGemini', '30');
  replies['POST ' + FEATURES + '/flow/pause-at'] = () => ({ status: 409, body: { error: 'Turn Routine on first' } });
  await page.click('#pauseAtSave');
  assert.equal(page.text('#feature-pauseAt-error'), 'Turn Routine on first');
  assert.deepEqual(values(), ['80', '80', '30']);
  assert.deepEqual(locked(), [false, false, false]);
  assert.equal(canSave(), true);
});

// Leaving the routines has asked already, so this is the last guard: an edit that is unsaved although Settings are open.
async function editBehindSettings(page: any) {
  page.reply('GET /api/flows/definitions', () => ({ body: flowDefs() }));
  page.reply('GET /api/flows/meta', () => ({ body: flowMeta() }));
  await page.click('#routinesButton');
  await page.click('#settingsButton');
  changeEdit({ name: 'Changed' });
  assert.equal(hasUnsaved(), true);
}

test('turning Routine off asks about an unsaved edit first', async () => {
  const { page, $, server, posts, openRoutine, press, shown } = await load({ features: ['flow', 'feature_settings'] });
  await editBehindSettings(page);
  await openRoutine();
  let asked = 0;
  let answer = false;
  page.window.confirm = () => { asked++; return answer; };
  await press('flow');
  assert.deepEqual(posts(), []);
  assert.equal(shown('flow').on, true);
  assert.equal(hasUnsaved(), true);
  answer = true;
  server.features.flow = { enabled: false };
  await press('flow');
  assert.deepEqual(posts().map((c: any) => c.body), [{ enabled: false }]);
  assert.equal($('#routineRows').hidden, true);
  assert.deepEqual([asked, hasUnsaved()], [2, false]);
  changeEdit({ name: 'Changed' });
  page.window.confirm = () => assert.fail('turning it on drops nothing');
  await press('flow');
  assert.deepEqual(posts()[1].body, { enabled: true });
});

test('the question about an unsaved edit waits until Enter is let go', async () => {
  const { page, $, server, posts, openRoutine, shown } = await load({ features: ['flow', 'feature_settings'] });
  await editBehindSettings(page);
  await openRoutine();
  let asked = 0;
  page.window.confirm = () => { asked++; return true; };
  $('#feature-flow').focus();
  await page.holdEnter();
  assert.equal(asked, 0);
  assert.deepEqual(shown('flow'), { on: true, disabled: false, error: '' });
  server.features.flow = { enabled: false };
  await page.letGo('Enter');
  assert.equal(asked, 1);
  assert.deepEqual(posts().map((c: any) => c.body), [{ enabled: false }]);
  await page.holdEnter();
  assert.deepEqual(posts()[1].body, { enabled: true }, 'turning it on asks nothing');
});

test('a push while typing keeps the path in the box', async () => {
  const { page, $, server, openRoutine, push } = await load();
  await openRoutine();
  const box = $('#repoPath');
  page.type(box, 'C:\\work\\half');
  box.setSelectionRange(2, 4);
  server.features.flow.repos.push({ id: 'other', path: 'C:\\work\\other' });
  await push();
  assert.match(page.text('#repoList'), /C:\\work\\other/);
  same($('#repoPath'), box);
  assert.deepEqual([box.value, box.selectionStart, box.selectionEnd, box.disabled], ['C:\\work\\half', 2, 4, false]);
  same(page.document.activeElement, box);
  assert.equal(box.placeholder, 'C:\\path\\to\\git\\repo');
});

test('a push that changes no repository keeps the drawn list', async () => {
  const { $, server, openRoutine, push } = await load();
  await openRoutine();
  const button = $('#repoList [data-rm]');
  server.features.codex.status = 'waiting';
  await push();
  same($('#repoList [data-rm]'), button, 'its focus would be lost');
});

test('a refused repository stays in the box', async () => {
  const { page, $, answerRepos, posts, openRoutine } = await load();
  await openRoutine();
  const typed = '"C:\\work\\없음"';
  page.type('#repoPath', typed);
  answerRepos(400, { error: 'Folder not found' });
  await page.click('#repoAdd');
  assert.deepEqual(posts()[0].body, { path: typed });
  assert.equal($('#repoPath').value, typed);
  assert.equal(page.text('#feature-repos-error'), 'Folder not found');

  answerRepos(200, { ok: true });
  await page.click('#repoAdd');
  assert.equal($('#repoPath').value, '');
  assert.equal(page.text('#feature-repos-error'), '');
});

test('one repository request at a time, and a path typed meanwhile stays', async () => {
  const { page, $, replies, posts, openRoutine } = await load();
  await openRoutine();
  const box = $('#repoPath');
  page.type(box, 'C:\\work\\한글');
  await page.key('Enter', { isComposing: true });
  assert.deepEqual(posts(), [], 'Enter that ends a composition adds nothing');
  const post = deferred();
  replies['POST ' + FEATURES + '/flow/repos'] = () => post.promise;
  await page.key('Enter');
  assert.equal($('#repoAdd').disabled, true);
  assert.equal($('#repoList [data-rm]').disabled, true);
  assert.equal(box.disabled, false);
  page.type(box, 'C:\\work\\next');
  await page.key('Enter');
  assert.equal(posts().length, 1);
  post.resolve({ body: { ok: true } });
  await settle();
  assert.equal(box.value, 'C:\\work\\next');
  assert.equal($('#repoAdd').disabled, false);
});

test('Enter in the path box adds, on a switch it turns the switch, and neither answers a request', async () => {
  const { page, $, posts, openRoutine } = await load({ sessions: [session()] });
  await page.receive({ type: 'permission_request', sessionId: 's1', requestId: 'r1', toolName: 'Bash', description: 'List files', inputPreview: '{"command":"ls"}', timestamp: 1 });
  await page.click('[data-id="s1"]');
  mock.timers.tick(REST);
  assert.equal(page.state.keyRequest?.requestId, 'r1', 'the keys answer it in the conversation');
  await openRoutine();
  page.type('#repoPath', 'C:\\work\\new');
  mock.timers.tick(REST);
  await page.key('Enter');
  assert.deepEqual(posts().map(({ url, body }: any) => [url, body]), [[FEATURES + '/flow/repos', { path: 'C:\\work\\new' }]]);

  for (const selector of ['#repoPath', '#feature-gemini', '#pauseAtClaude', '#language', '#routineTab']) {
    $(selector).focus();
    mock.timers.tick(REST);
    if (selector !== '#repoPath') assert.equal(await page.key('Enter'), false, 'the browser presses ' + selector);
    assert.equal(await page.key('Escape'), false, selector);
  }
  assert.deepEqual(page.sent.filter((m: any) => m.type === 'permission_response'), []);
  $('#feature-gemini').focus();
  await page.click('#feature-gemini');
  assert.deepEqual(posts().at(-1).body, { ai: 'gemini', enabled: true });
});

test('Enter that is held down turns a switch once and adds a repository once', async () => {
  const { page, $, posts, openRoutine, shown } = await load();
  await openRoutine();
  $('#feature-gemini').focus();
  await page.holdEnter();
  assert.deepEqual(posts().map((c: any) => c.body), [{ ai: 'gemini', enabled: true }]);
  same(page.document.activeElement, $('#feature-gemini'), 'it still gets its focus back');
  assert.equal(shown('gemini').disabled, false);

  page.type('#repoPath', 'C:\\work\\new');
  await page.holdEnter();
  assert.deepEqual(posts().slice(1).map((c: any) => c.body), [{ path: 'C:\\work\\new' }], 'the emptied box is not sent');

  const asked: string[] = [];
  page.window.confirm = (text: string) => { asked.push(text); return false; };
  $('#feature-fullAccess').focus();
  await page.holdEnter();
  await page.letGo('Enter');
  assert.equal(asked.length, 1, 'whoever says no is not asked again');
});

// The window that asks takes Enter for its OK, also one that is only still held down.
test('the question about full access waits until Enter is let go', async () => {
  const { page, $, posts, openRoutine, press, shown } = await load();
  await openRoutine();
  let asked = 0;
  page.window.confirm = () => { asked++; return true; };
  $('#feature-fullAccess').focus();
  await page.holdEnter();
  assert.equal(asked, 0);
  assert.deepEqual(shown('fullAccess'), { on: false, disabled: false, error: '' }, 'nothing is locked meanwhile');
  await page.letGo('Shift');
  assert.equal(asked, 0);
  await page.letGo('Enter');
  assert.equal(asked, 1);
  assert.deepEqual(posts().map((c: any) => c.body), [{ enabled: true, confirmed: true }]);
  await page.letGo('Enter');
  assert.equal(asked, 1, 'once for each press');

  await page.key(' ');
  await page.letGo(' ');
  await press('fullAccess');
  assert.equal(asked, 2, 'Space presses when it is let go');
});

test('turning full access off does not wait for anything', async () => {
  const { page, $, server, posts, openRoutine } = await load();
  server.features.flow.fullAccess = true;
  await openRoutine();
  $('#feature-fullAccess').focus();
  await page.holdEnter();
  assert.deepEqual(posts().map((c: any) => c.body), [{ enabled: false }]);
});

test('full access is not asked about once the window, the screen or the switch is another one', async () => {
  const changes: Record<string, (it: any) => Promise<void> | void> = {
    'the window is left': ({ page }) => { page.window.dispatchEvent(new page.window.Event('blur')); },
    'Settings are closed': ({ close }) => close(),
    'Settings are closed and opened again': async ({ close, open }) => { await close(); await open(); },
    'another tab': ({ tab }) => tab('general'),
    'another tab and back': async ({ tab }) => { await tab('general'); await tab('routine'); },
    'no longer offered': ({ page }) => page.receive({ type: 'hub_info', features: [] }),
    'turned on elsewhere': async ({ server, push }) => { server.features.flow.fullAccess = true; await push(); },
    'Routine turned off elsewhere': async ({ server, push }) => { server.features.flow = { enabled: false }; await push(); },
    'locked': async ({ server, push }) => { server.features.configProblem = BROKEN; await push(); },
  };
  for (const [what, change] of Object.entries(changes)) {
    const it = await load();
    await it.openRoutine();
    let asked = 0;
    it.page.window.confirm = () => { asked++; return true; };
    it.$('#feature-fullAccess').focus();
    await it.page.holdEnter();
    await change(it);
    await it.page.letGo('Enter');
    assert.deepEqual([asked, it.posts()], [0, []], what);
  }
});

test('an Enter whose end was never seen does not hold up the mouse', async () => {
  const { page, $, openRoutine, press } = await load();
  await openRoutine();
  let asked = 0;
  page.window.confirm = () => { asked++; return false; };
  $('#feature-fullAccess').focus();
  await page.holdEnter();
  $('#feature-fullAccess').dispatchEvent(new page.window.Event('pointerdown', { bubbles: true }));
  await press('fullAccess');
  assert.equal(asked, 1);
  await page.letGo('Enter');
  assert.equal(asked, 1, 'the mouse has pressed it anew');
});

test('a failed sign-in read keeps the last note', async () => {
  const { page, server, replies, open, reads, focusWindow } = await load();
  server.logins.codex = 'out';
  await open();
  replies['GET ' + LOGINS] = () => ({ status: 500, body: { error: 'Unexpected error' } });
  await focusWindow();
  assert.equal(reads(LOGINS), 2);
  assert.match(page.text('#feature-codex-note'), /Not signed in\. Run codex login$/);
});

test('an older sign-in read never replaces a newer one', async () => {
  const { page, server, replies, open, focusWindow } = await load();
  const first = deferred();
  replies['GET ' + LOGINS] = () => first.promise;
  await open();
  replies['GET ' + LOGINS] = () => ({ body: { ...server.logins, codex: 'out' } });
  await focusWindow();
  first.resolve({ body: server.logins });
  await settle();
  assert.match(page.text('#feature-codex-note'), /Not signed in\. Run codex login$/);
});

test('Remove sends the id and an emptied list says what to do', async () => {
  const { page, $, server, posts, openRoutine } = await load();
  await openRoutine();
  server.features.flow.repos = [];
  await page.click('#repoList [data-rm]');
  assert.deepEqual(posts(), [{ method: 'POST', url: FEATURES + '/flow/repos/delete', body: { id: 'alarm' } }]);
  assert.equal($('#repoList').children.length, 0);
  assert.equal(page.text('#feature-repos-note'), 'No repositories yet. Add one to start a routine');
});

test('a path with markup is listed as text', async () => {
  const { page, $, all, server, openRoutine } = await load();
  const path = '/tmp/"<img src=x onerror=alert(1)>{path}$&';
  server.features.flow.repos = [{ id: 'x"y', path }];
  await openRoutine();
  assert.equal(all('#repoList img').length, 0);
  assert.equal($('#repoList span').textContent, path);
  assert.equal($('#repoList').firstElementChild.title, 'x"y');
  assert.equal($('#repoList [data-rm]').getAttribute('aria-label'), 'Remove ' + path);
  await page.click('#repoList [data-rm]');
  assert.deepEqual(page.calls.findLast((c: any) => c.method === 'POST').body, { id: 'x"y' });
});

test('a parent folder shows the repositories inside instead of the error', async () => {
  const { page, $, posts, openRoutine, openPicker, picker } = await load();
  await openRoutine();
  assert.equal(picker().open, false);
  await openPicker(undefined, {}, ['manual']);
  assert.deepEqual(posts().map((c: any) => c.body), [{ path: PARENT }]);
  assert.deepEqual(picker(), { open: true, picked: [false, false, false], disabled: [false, true, false], added: ['', 'Added', ''], add: false });
  assert.equal(page.text('#repoPickerTitle'), 'This folder is not a repository, but it has 3 inside');
  assert.equal(page.text('#repoPickerNote'), '');
  assert.equal(page.text('#feature-repos-error'), '');
  assert.equal($('#repoPath').value, PARENT);
  assert.equal($('#repoPickCancel').disabled, false);

  await openPicker(['web'], { note: 'Only the first 100 are listed.' });
  assert.equal(page.text('#repoPickerTitle'), 'This folder is not a repository, but it has at least 1 inside');
  assert.equal(page.text('#repoPickerNote'), 'Only the first 100 are listed.');
});

test('Select all covers the rows that can be picked and follows single picks', async () => {
  const { $, openRoutine, openPicker, pick, picker, change } = await load();
  await openRoutine();
  await openPicker(undefined, {}, ['manual']);
  const every = $('#repoPickAll');
  const state = () => [every.checked, every.indeterminate, picker().add];
  assert.deepEqual(state(), [false, false, false]);
  await pick(0);
  assert.deepEqual(state(), [false, true, true]);
  await pick(2);
  assert.deepEqual(state(), [true, false, true]);
  assert.deepEqual(picker().picked, [true, false, true]);
  every.checked = false;
  await change(every);
  assert.deepEqual(picker().picked, [false, false, false]);
  assert.deepEqual(state(), [false, false, false]);
  every.checked = true;
  await change(every);
  assert.deepEqual(picker().picked, [true, false, true]);
  await pick(2, false);
  assert.deepEqual(state(), [false, true, true]);

  await openPicker(['manual'], {}, ['manual']);
  assert.deepEqual([every.checked, every.disabled, picker().add], [false, true, false], 'nothing left to pick');
});

test('Add selected sends the picks at once, empties the box and closes the list', async () => {
  const { page, $, server, posts, answerRepos, openRoutine, openPicker, pick, picker, dropFocus } = await load();
  await openRoutine();
  await openPicker();
  await pick(2);
  await pick(0);
  answerRepos(200, { ok: true });
  server.features.flow.repos.push({ id: 'api', path: PARENT + '\\internal\\api' }, { id: 'web', path: PARENT + '\\web' });
  $('#repoPickAdd').focus();
  await page.click('#repoPickAdd');
  dropFocus();
  assert.deepEqual(posts()[1].body, { paths: [PARENT + '\\internal\\api', PARENT + '\\web'] });
  assert.equal(posts().length, 2);
  assert.equal($('#repoPath').value, '');
  assert.equal(picker().open, false);
  assert.match(page.text('#repoList'), /uzb\\internal\\api.*uzb\\web/);
  same(page.document.activeElement, $('#repoPath'), 'the pressed button is gone');
});

test('a refused selection keeps the list, the picks and the focus and shows the reason', async () => {
  const { page, $, replies, openRoutine, openPicker, pick, picker, dropFocus } = await load();
  await openRoutine();
  await openPicker();
  await pick(1);
  const reason = 'Folder not found: ' + PARENT + '\\manual';
  const post = deferred();
  replies['POST ' + FEATURES + '/flow/repos'] = () => post.promise;
  $('#repoPickAdd').focus();
  await page.click('#repoPickAdd');
  dropFocus();
  post.resolve({ status: 400, body: { error: reason } });
  await settle();
  assert.equal(page.text('#feature-repos-error'), reason);
  assert.deepEqual(picker(), { open: true, picked: [false, true, false], disabled: [false, false, false], added: ['', '', ''], add: true });
  assert.equal($('#repoPath').value, PARENT);
  same(page.document.activeElement, $('#repoPickAdd'));
  await page.click('#repoPickCancel');
  assert.equal(page.text('#feature-repos-error'), '', 'the reason belonged to the list');
});

test('Cancel keeps the typed path and typing another one closes the list', async () => {
  const { page, $, posts, openRoutine, openPicker, pick, picker } = await load();
  await openRoutine();
  await openPicker();
  await pick(0);
  await page.click('#repoPickCancel');
  assert.equal(picker().open, false);
  assert.equal($('#repoPath').value, PARENT);
  same(page.document.activeElement, $('#repoPath'));
  await openPicker();
  assert.deepEqual(picker().picked, [false, false, false], 'a new list starts without picks');
  page.type('#repoPath', PARENT + '\\web');
  assert.equal(picker().open, false);
  assert.equal(posts().length, 2);
});

test('a push keeps the list with its picks and focus, and a repository added meanwhile turns into Added', async () => {
  const { page, $, server, openRoutine, openPicker, push, boxes, pick, picker, change } = await load();
  await openRoutine();
  await openPicker();
  await pick(0);
  await pick(1);
  const drawn = boxes();
  drawn[0].focus();
  server.features.codex.status = 'waiting';
  await push();
  assert.deepEqual(picker().picked, [true, true, false]);
  server.features.flow.repos.push({ id: 'manual', path: 'c:/work/UZB/manual' });
  await push();
  assert.ok(boxes().every((box, i) => box === drawn[i]), 'the rows were drawn again');
  same(page.document.activeElement, drawn[0]);
  assert.deepEqual(picker(), { open: true, picked: [true, false, false], disabled: [false, true, false], added: ['', 'Added', ''], add: true });
  $('#repoPickAll').checked = true;
  await change($('#repoPickAll'));
  assert.deepEqual(picker().picked, [true, false, true]);

  server.features.flow.repos.pop();
  await push();
  assert.deepEqual(picker().disabled, [false, false, false], 'a removed one can be picked again');
});

test('a repository registered at another path stays Added', async () => {
  const { server, openRoutine, openPicker, push, picker } = await load();
  await openRoutine();
  await openPicker(undefined, {}, ['manual']);
  server.features.flow.repos = [];
  await push();
  assert.deepEqual(picker().added, ['', 'Added', '']);
});

test('the whole list is locked during a request and while config.json cannot be read', async () => {
  const { page, $, server, replies, posts, openRoutine, openPicker, push, pick, picker } = await load();
  await openRoutine();
  await openPicker();
  await pick(0);
  const controls = ['#repoPickAll', '#repoPickAdd', '#repoPickCancel'];
  const locked = () => [...picker().disabled, ...controls.map((selector) => $(selector).disabled)];
  const post = deferred();
  replies['POST ' + FEATURES + '/flow/repos'] = () => post.promise;
  await page.click('#repoPickAdd');
  await push();
  assert.deepEqual(locked(), Array(6).fill(true));
  await page.click('#repoPickAdd');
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

test('the list goes away when Routine is turned off', async () => {
  const { server, openRoutine, openPicker, push, picker } = await load();
  await openRoutine();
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
  const { page, $, replies, openRoutine, picker } = await load();
  await openRoutine();
  const post = deferred();
  replies['POST ' + FEATURES + '/flow/repos'] = () => post.promise;
  page.type('#repoPath', PARENT);
  await page.click('#repoAdd');
  page.type('#repoPath', 'C:\\work\\next');
  const error = 'Not a git repository: ' + PARENT;
  post.resolve({ status: 400, body: { error, candidates: [{ path: PARENT + '\\web', name: 'web', added: false }] } });
  await settle();
  assert.equal(picker().open, false);
  assert.equal(page.text('#feature-repos-error'), error);
  assert.equal($('#repoPath').value, 'C:\\work\\next');
});

test('a path typed while a selection is being added stays', async () => {
  const { page, $, replies, openRoutine, openPicker, pick, picker } = await load();
  await openRoutine();
  await openPicker();
  await pick(0);
  const post = deferred();
  replies['POST ' + FEATURES + '/flow/repos'] = () => post.promise;
  await page.click('#repoPickAdd');
  page.type('#repoPath', 'C:\\work\\next');
  assert.equal(picker().open, false);
  post.resolve({ body: { ok: true } });
  await settle();
  assert.equal($('#repoPath').value, 'C:\\work\\next');
});

test('Enter in the path box still means Add while the list is open', async () => {
  const { page, $, posts, answerRepos, openRoutine, openPicker, pick, picker } = await load();
  await openRoutine();
  await openPicker();
  await pick(0);
  answerRepos(409, { error: 'Already added: ' + PARENT });
  $('#repoPath').focus();
  await page.key('Enter');
  assert.deepEqual(posts().map((c: any) => c.body), [{ path: PARENT }, { path: PARENT }]);
  assert.equal(picker().open, false);
  assert.equal(page.text('#feature-repos-error'), 'Already added: ' + PARENT);
});

test('names and paths in the list are text, and each checkbox sits in its label', async () => {
  const { page, $, all, openRoutine, openPicker } = await load();
  await openRoutine();
  const name = '"><img src=x onerror=alert(1)>';
  await openPicker([name, 'web']);
  assert.equal(all('#repoChoices img').length, 0);
  const labels = all('#repoChoices > label');
  assert.equal(labels[0].title, PARENT + '\\' + name);
  assert.deepEqual(labels.map((label) => label.querySelector('span').textContent), [name, 'web']);
  assert.deepEqual(labels.map((label) => label.querySelectorAll('input[type="checkbox"]').length), [1, 1]);
  assert.equal($('#repoPickAll').closest('label').textContent.trim(), 'Select all');
  assert.equal($('#repoPicker').getAttribute('role'), 'group');
  assert.match(page.text('#' + $('#repoPicker').getAttribute('aria-labelledby')), /has 2 inside$/);
});

const GROUPS = FEATURES + '/flow/repo-groups';
const REPOS = ['be', 'fe', 'lcom'].map((id) => ({ id, path: 'C:\\work\\' + id }));

/** The tab with three repositories and the group "Senate" of the first two */
async function loadGroups(over: Record<string, unknown> = {}) {
  const loaded = await load(over);
  const { page, $, all, server, openRoutine, change } = loaded;
  Object.assign(server.features.flow, {
    repos: structuredClone(REPOS), repoGroups: [{ id: 'senate', name: 'Senate', repoIds: ['fe', 'be'] }],
  });
  await openRoutine();
  const checks = () => all('#repoGroupRepos input');
  return {
    ...loaded, checks,
    rows: () => all('#repoGroupList > li').map((row) => [row.querySelector('b').textContent, row.querySelector('p').textContent]),
    button: (act: 'edit' | 'rm', id = 'senate') => all('#repoGroupList [data-' + act + ']').find((el) => el.dataset[act] === id),
    form: () => ({
      open: !$('#repoGroupForm').hidden, name: $('#repoGroupName').value,
      picked: checks().filter((box) => box.checked).map((box) => box.dataset.pick), save: !$('#repoGroupSave').disabled,
    }),
    async check(id: string, on = true) {
      const box = checks().find((el) => el.dataset.pick === id);
      box.checked = on;
      await change(box);
    },
    error: () => page.text('#feature-repoGroups-error'),
  };
}

test('a group is added with a name and at least one repository', async () => {
  const { page, $, server, posts, rows, form, check } = await loadGroups();
  assert.deepEqual(rows(), [['Senate', 'fe, be']]);
  assert.equal(form().open, false);
  await page.click('#repoGroupNew');
  assert.deepEqual(form(), { open: true, name: '', picked: [], save: false });
  same(page.document.activeElement, $('#repoGroupName'));
  assert.equal($('#repoGroupForm').getAttribute('aria-label'), 'New repository group');
  page.type('#repoGroupName', 'House');
  assert.equal(form().save, false, 'no repository');
  await check('lcom');
  assert.equal(form().save, true);
  page.type('#repoGroupName', '  ');
  assert.equal(form().save, false, 'no name');
  await page.key('Enter');
  assert.deepEqual(posts(), []);
  page.type('#repoGroupName', 'House');
  await page.key('Enter', { isComposing: true });
  await page.key('Enter', { repeat: true });
  assert.deepEqual(posts(), []);
  server.features.flow.repoGroups.push({ id: 'house', name: 'House', repoIds: ['lcom'] });
  await page.key('Enter');
  assert.deepEqual(posts(), [{ method: 'POST', url: GROUPS, body: { name: 'House', repoIds: ['lcom'] } }]);
  assert.equal(form().open, false);
  assert.deepEqual(rows(), [['Senate', 'fe, be'], ['House', 'lcom']]);
  same(page.document.activeElement, $('#repoGroupNew'));
});

test('a group is changed in the same box, and Edit gets the focus back', async () => {
  const { page, $, server, replies, posts, rows, button, form, check, checks, dropFocus } = await loadGroups();
  const edit = button('edit');
  assert.deepEqual([edit.textContent, edit.getAttribute('aria-label')], ['Edit', 'Edit group Senate']);
  await page.click(edit);
  assert.deepEqual(form(), { open: true, name: 'Senate', picked: ['be', 'fe'], save: true });
  assert.equal(edit.closest('li').getAttribute('aria-current'), 'true');
  page.type('#repoGroupName', 'Senate all');
  await check('lcom');
  const post = deferred();
  replies['POST ' + GROUPS] = () => post.promise;
  $('#repoGroupSave').focus();
  await page.click('#repoGroupSave');
  assert.deepEqual(posts()[0].body, { id: 'senate', name: 'Senate all', repoIds: ['fe', 'be', 'lcom'] });
  const locked = ['#repoGroupNew', '#repoGroupName', '#repoGroupSave', '#repoGroupCancel'].map($);
  for (const el of [...locked, ...checks(), edit, button('rm')]) assert.equal(el.disabled, true, el.id);
  dropFocus();
  server.features.flow.repoGroups = [{ id: 'senate', name: 'Senate all', repoIds: ['fe', 'be', 'lcom'] }];
  post.resolve({ body: { ok: true, id: 'senate' } });
  await settle();
  assert.equal(form().open, false);
  assert.deepEqual(rows(), [['Senate all', 'fe, be, lcom']]);
  same(button('edit'), edit);
  same(page.document.activeElement, edit);
  assert.equal(edit.closest('li').hasAttribute('aria-current'), false);
});

test('Cancel drops the change and its error, and the next box starts anew', async () => {
  const { page, $, replies, posts, button, form, error } = await loadGroups();
  await page.click(button('edit'));
  page.type('#repoGroupName', 'Other');
  replies['POST ' + GROUPS] = lost;
  await page.click('#repoGroupSave');
  assert.equal(error(), OFFLINE);
  $('#repoGroupCancel').focus();
  await page.click('#repoGroupCancel');
  assert.deepEqual([form().open, error()], [false, '']);
  same(page.document.activeElement, button('edit'));
  await page.click('#repoGroupNew');
  assert.deepEqual(form(), { open: true, name: '', picked: [], save: false });
  await page.click(button('edit'));
  assert.deepEqual([form().name, form().picked], ['Senate', ['be', 'fe']]);
  assert.equal(posts().length, 1);
});

test('a refused group keeps the box and says why in both languages', async () => {
  const { page, $, replies, button, form, check, error } = await loadGroups();
  await page.click(button('edit'));
  page.type('#repoGroupName', 'Senate 2');
  await check('be', false);
  const reasons = [
    ['Enter a name', 'Enter a name', '이름을 적으세요'],
    ['Choose at least one repository', 'Choose at least one repository', '저장소를 하나 이상 고르세요'],
    ['Repository group not found', 'This group was not found. It may have been deleted', '이 묶음을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다'],
    ['Repository not found: fe', 'Repository not found: fe', '저장소를 찾을 수 없습니다: fe'],
    [BROKEN, BROKEN, BROKEN],
  ];
  for (const [told, en, ko] of reasons) {
    replies['POST ' + GROUPS] = () => ({ status: 400, body: { error: told } });
    $('#repoGroupName').focus();
    await page.key('Enter');
    assert.deepEqual([error(), form()], [en, { open: true, name: 'Senate 2', picked: ['fe'], save: true }]);
    same(page.document.activeElement, $('#repoGroupName'));
    await page.receive(korean);
    assert.equal(error(), ko);
    await page.receive({ type: 'language', setting: 'en' });
  }
  await page.receive(korean);
  assert.deepEqual([page.text('#repoGroupNew'), button('edit').textContent, button('rm').textContent], ['묶음 추가', '수정', '삭제']);
  assert.equal($('#repoGroupForm').getAttribute('aria-label'), 'Senate 묶음 수정');
  assert.equal(form().name, 'Senate 2');
});

test('Delete removes the group at once and goes on to Add group', async () => {
  const { page, $, server, replies, posts, rows, button, form, error } = await loadGroups();
  await page.click(button('edit'));
  replies['POST ' + GROUPS + '/delete'] = broken;
  button('rm').focus();
  await page.click(button('rm'));
  assert.deepEqual([error(), rows().length, form().open], [BROKEN, 1, true]);
  same(page.document.activeElement, button('rm'));
  replies['POST ' + GROUPS + '/delete'] = () => ({ body: { ok: true } });
  server.features.flow.repoGroups = [];
  await page.click(button('rm'));
  assert.deepEqual(posts().at(-1), { method: 'POST', url: GROUPS + '/delete', body: { id: 'senate' } });
  assert.deepEqual([error(), rows(), form().open], ['', [], false]);
  same(page.document.activeElement, $('#repoGroupNew'));
});

test('whoever has gone on during a save keeps the focus', async () => {
  const { page, $, replies, button, form, dropFocus } = await loadGroups();
  await page.click(button('edit'));
  const post = deferred();
  replies['POST ' + GROUPS] = () => post.promise;
  await page.key('Enter');
  dropFocus();
  page.type('#repoPath', 'C:\\work\\next');
  post.resolve({ body: { ok: true, id: 'senate' } });
  await settle();
  assert.equal(form().open, false);
  same(page.document.activeElement, $('#repoPath'));
});

test('a push keeps the typed name, the picks and the focus of a group', async () => {
  const { page, $, server, push, button, form, check, checks } = await loadGroups();
  await page.click(button('edit'));
  const box = $('#repoGroupName');
  page.type(box, 'Senate of');
  box.setSelectionRange(2, 4);
  await check('lcom');
  const [first] = checks();
  server.features.flow.repos.push({ id: 'new', path: 'C:\\work\\new' });
  server.features.flow.repoGroups[0].name = 'Renamed elsewhere';
  await push();
  same(page.document.activeElement, box);
  assert.deepEqual([box.selectionStart, box.selectionEnd], [2, 4]);
  assert.deepEqual(form(), { open: true, name: 'Senate of', picked: ['be', 'fe', 'lcom'], save: true });
  assert.equal(checks().length, 4);
  first.focus();
  await push();
  same(page.document.activeElement, first);
});

test('a repository that is removed meanwhile leaves the picks, but not because a read failed', async () => {
  const { page, server, replies, posts, push, rows, button, form } = await loadGroups();
  await page.click(button('edit'));
  page.type('#repoGroupName', 'Mine');
  const read = replies['GET ' + FEATURES];
  replies['GET ' + FEATURES] = lost;
  await push();
  assert.deepEqual(form().picked, ['be', 'fe']);
  replies['GET ' + FEATURES] = read;
  const { flow } = server.features;
  flow.repos = flow.repos.filter(({ id }: any) => id !== 'be');
  flow.repoGroups[0].repoIds = ['fe'];
  await page.click('#repoList [data-rm="be"]');
  assert.deepEqual(rows(), [['Senate', 'fe']]);
  assert.deepEqual(form(), { open: true, name: 'Mine', picked: ['fe'], save: true });
  await page.click('#repoGroupSave');
  assert.deepEqual(posts().at(-1).body, { id: 'senate', name: 'Mine', repoIds: ['fe'] });
});

test('a group that is deleted elsewhere is not saved as a new one', async () => {
  const { page, $, server, replies, posts, push, button, form, error } = await loadGroups();
  await page.click(button('edit'));
  page.type('#repoGroupName', 'Mine');
  server.features.flow.repoGroups = [];
  await push();
  assert.equal(form().name, 'Mine');
  replies['POST ' + GROUPS] = () => ({ status: 404, body: { error: 'Repository group not found' } });
  await page.click('#repoGroupSave');
  assert.equal(posts()[0].body.id, 'senate');
  assert.match(error(), /^This group was not found/);
  assert.deepEqual([form().open, form().name], [true, 'Mine']);
  await page.click('#repoGroupCancel');
  same(page.document.activeElement, $('#repoGroupNew'));
});

test('without a repository Add group is locked and the page says why', async () => {
  const { page, $, server, push } = await loadGroups();
  Object.assign(server.features.flow, { repos: [], repoGroups: [] });
  await push();
  assert.equal($('#repoGroupNew').disabled, true);
  assert.equal(page.text('#feature-repoGroups-note'), 'Add a repository first to make a group');
  assert.equal($('#repoGroupNew').getAttribute('aria-describedby'), 'feature-repoGroups-note');
  server.features.flow.repos = structuredClone(REPOS);
  await push();
  assert.equal($('#repoGroupNew').disabled, false);
  assert.match(page.text('#feature-repoGroups-note'), /^Group the repositories/);
});

test('the box of a group goes away when Routine is turned off', async () => {
  const { page, server, push, button, form } = await loadGroups();
  await page.click(button('edit'));
  const { flow } = server.features;
  server.features.flow = { enabled: false };
  await push();
  server.features.flow = flow;
  await push();
  assert.equal(form().open, false);
});

test('names and ids of groups are text, and each checkbox sits in its label', async () => {
  const { all, page, server, push, rows, button, form } = await loadGroups();
  const name = '"><img src=x onerror=alert(1)>{name}$&';
  server.features.flow.repoGroups = [{ id: 'x"y', name, repoIds: ['be'] }];
  await push();
  assert.equal(rows()[0][0], name);
  assert.equal(button('rm', 'x"y').getAttribute('aria-label'), 'Delete group ' + name);
  await page.click(button('edit', 'x"y'));
  assert.equal(form().name, name);
  assert.equal(all('#routinePane img').length, 0);
  assert.deepEqual(all('#repoGroupRepos > label').map((label) => [label.title, label.textContent, label.querySelectorAll('input').length]),
    REPOS.map(({ id, path }) => [path, id, 1]));
});

test('no old menu name is left', () => {
  const root = new URL('../src/', import.meta.url);
  const files = fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.(ts|js|html)$/.test(name));
  assert.ok(files.some((name) => name.endsWith('index.html')) && files.length > 50, 'the folder is read');
  const left = files.filter((name) => /Models in Flow|설정 화면의/.test(fs.readFileSync(new URL(name.replaceAll('\\', '/'), root), 'utf8')));
  assert.deepEqual(left, []);
});
