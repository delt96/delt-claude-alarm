import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDashboard, session } from './helpers/dashboard.js';
// @ts-expect-error plain browser module without types
import { adapterLabels, usableAdapters } from '../src/dashboard/js/new.js';
// @ts-expect-error plain browser module without types
import { closeView, openView, setRail, showConversation } from '../src/dashboard/js/views.js';

const FOLDERS = '/api/codex/folders';
const THREADS = 'POST /api/codex/threads';
const COPIED = 2000;
const REST = 400;

const adapter = (id: string, over: object = {}) => ({ id, host: id, ready: true, isLocal: false, ...over });
const adapters = (...list: object[]) => ({ type: 'codex_adapters', adapters: list });
const features = (...names: string[]) => ({ type: 'hub_info', features: names });
const chat = (id: string) => session({ id, name: id, agentKind: 'codex' });
const connected = (id: string) => ({ type: 'session_connected', session: chat(id) });
const ask = { type: 'permission_request', sessionId: 's1', requestId: 'r1', toolName: 'Bash', description: 'List files',
  inputPreview: '{"command":"ls"}', timestamp: 1 };

const frames = (page: any) => page.document.querySelectorAll('iframe').length;
const verdicts = (page: any) => page.sent.filter((m: any) => m.type === 'permission_response');
const folders = (page: any) => [...page.$('#codexFolders').children].map((o: any) => o.value);
const created = (page: any) => page.calls.filter((c: any) => c.method === 'POST').map((c: any) => c.body);
const focused = (page: any) => page.document.activeElement.id;
const error = (page: any) => (page.$('#codexError').hidden ? null : page.text('#codexError'));

function deferred() {
  let resolve!: (answer: any) => void;
  const answer: any = new Promise((done) => { resolve = done; });
  return { answer, resolve };
}

// A page with one PC, New open and a folder written.
async function openNew(over: any = {}) {
  const page = await openDashboard({ language: 'en', replies: { [FOLDERS]: () => ({ body: { folders: [] } }) }, ...over });
  await page.receive(adapters(adapter('a1')));
  await page.click('#newButton');
  page.type('#codexFolder', '  C:\\work\\app ');
  return page;
}

async function openRoutines(over: any = {}) {
  const page = await openDashboard({ language: 'en', features: ['flow'], sessions: [session()], ...over });
  await page.click('#routinesButton');
  return page;
}

mock.timers.enable({ apis: ['setTimeout'] });

test('only ready adapters are offered, the hub PC first', () => {
  const list = usableAdapters([
    { id: 'b', host: 'laptop', ready: true, isLocal: false },
    { id: 'c', host: 'old', ready: false, isLocal: true },
    { id: 'a', host: 'desk', ready: true, isLocal: true },
  ]);
  assert.deepEqual(list.map((x: any) => x.id), ['a', 'b']);
  assert.equal(usableAdapters([{ id: 'c', host: 'old', ready: false, isLocal: true }]).length, 0);
});

test('adapters on PCs with the same name are told apart by their id', () => {
  const labels = adapterLabels([
    { id: 'abcd1234', host: 'pc' },
    { id: 'ef567890', host: 'pc' },
    { id: 'z9', host: 'other' },
  ]);
  assert.deepEqual(labels, ['pc (abcd)', 'pc (ef56)', 'other']);
});

test('the new screen without routines has no tabs', async () => {
  // 'flow' alone is a hub that does not send the cards of runs.
  const page = await openDashboard({ language: 'en', features: ['flow'] });
  await page.click('#newButton');
  assert.equal(page.$('#newView').hidden, false);
  assert.equal(page.document.querySelectorAll('#newView [role="tab"]').length, 0);
  assert.equal(page.$('#newRoutine').hidden, true);
  assert.deepEqual([...page.document.querySelectorAll('#newBody .cmd span')].map((el: any) => el.textContent), [
    'claude --dangerously-load-development-channels server:claude-alarm',
    'claude --dangerously-load-development-channels server:claude-alarm --dangerously-skip-permissions',
  ]);
  assert.equal(page.$('#newCodex').hidden, true, 'no Codex to start a chat with');
  await page.receive(adapters(adapter('a1', { ready: false })));
  assert.equal(page.$('#newCodex').hidden, true);
  await page.receive(adapters(adapter('a1')));
  assert.equal(page.$('#newCodex').hidden, false);
  assert.equal(page.$('#codexAdapter').hidden, true, 'one PC is not chosen');
  assert.equal(page.$('#codexFolder').placeholder, 'A folder on that PC, e.g. C:\\work\\project');
  assert.match(page.text('#newCodex'), /Runs with full access: no approval prompts/);
  await page.receive({ type: 'language', setting: 'ko' });
  assert.equal(page.text('#codexCreate'), '만들기');
  assert.equal(page.$('#codexFolder').getAttribute('aria-label'), '폴더');
});

test('a copied command says so for two seconds', async () => {
  const page = await openDashboard({ language: 'en' });
  const copied: string[] = [];
  Object.defineProperty(page.window.navigator, 'clipboard', { value: { writeText: async (text: string) => { copied.push(text); } }, configurable: true });
  await page.click('#newButton');
  const [plain, noAsk] = page.document.querySelectorAll('#newBody .cmd button');
  const told = () => [plain.textContent, noAsk.textContent];
  assert.deepEqual(told(), ['Copy', 'Copy']);
  await page.click(plain);
  assert.deepEqual(copied, ['claude --dangerously-load-development-channels server:claude-alarm']);
  assert.deepEqual(told(), ['Copied', 'Copy']);
  mock.timers.tick(COPIED - 1);
  await page.click(noAsk);
  assert.equal(copied.length, 2);
  mock.timers.tick(1);
  assert.deepEqual(told(), ['Copy', 'Copied'], 'the end of the first one does not end the second');
  mock.timers.tick(COPIED);
  assert.deepEqual(told(), ['Copy', 'Copy']);
});

test('a command that cannot be copied is selected instead', async () => {
  const page = await openDashboard({ language: 'en' });
  Object.defineProperty(page.window.navigator, 'clipboard', { value: undefined, configurable: true });
  await page.click('#newButton');
  await page.click('#newBody .cmd button');
  assert.equal(page.text('#newBody .cmd button'), 'Copy');
  assert.equal(String(page.window.getSelection()), 'claude --dangerously-load-development-channels server:claude-alarm');
});

test('the folders of the chosen PC are suggested', async () => {
  const page = await openDashboard({
    language: 'en',
    replies: {
      [`${FOLDERS}?adapterId=desk`]: () => ({ body: { folders: ['C:\\a', 'C:\\"b" & <c>'] } }),
      [`${FOLDERS}?adapterId=lap%2Ftop`]: () => ({ body: { folders: ['/home/me'] } }),
    },
  });
  await page.receive(adapters(adapter('lap/top', { host: '<b>top</b>' }), adapter('desk', { isLocal: true })));
  assert.equal(page.calls.some((c) => c.url.startsWith(FOLDERS)), false, 'not before New is open');
  await page.click('#newButton');
  const select = page.$('#codexAdapter');
  assert.equal(select.hidden, false);
  assert.deepEqual([...select.options].map((o: any) => o.textContent), ['desk', '<b>top</b>']);
  assert.equal(select.value, 'desk');
  assert.deepEqual(folders(page), ['C:\\a', 'C:\\"b" & <c>']);

  select.value = 'lap/top';
  select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await page.receive({ type: 'nobody_listens' });
  assert.deepEqual(folders(page), ['/home/me']);

  const asked = page.calls.length;
  await page.receive(adapters(adapter('lap/top', { host: 'top' }), adapter('desk', { isLocal: true }), adapter('third')));
  assert.equal(select.value, 'lap/top', 'the choice stays');
  assert.equal(page.calls.length, asked);
  await page.receive(adapters(adapter('desk', { isLocal: true })));
  assert.equal(select.hidden, true);
  assert.equal(select.value, 'desk');
  assert.deepEqual(folders(page), ['C:\\a', 'C:\\"b" & <c>'], 'the PC that is left has its own');
});

test('folders that arrive after another PC was chosen are dropped', async () => {
  const late = deferred();
  const page = await openDashboard({
    replies: {
      [`${FOLDERS}?adapterId=slow`]: () => late.answer,
      [`${FOLDERS}?adapterId=fast`]: () => ({ body: { folders: ['/fast'] } }),
    },
  });
  await page.receive(adapters(adapter('slow'), adapter('fast')));
  await page.click('#newButton');
  page.$('#codexAdapter').value = 'fast';
  page.$('#codexAdapter').dispatchEvent(new page.window.Event('change', { bubbles: true }));
  late.resolve({ body: { folders: ['/slow'] } });
  await page.receive({ type: 'nobody_listens' });
  assert.deepEqual(folders(page), ['/fast']);
});

test('a created Codex chat opens when its session arrives', async () => {
  for (const first of ['session', 'answer']) {
    const hub = deferred();
    const page = await openNew({ sessions: [session()] });
    page.reply(THREADS, () => hub.answer);
    await page.click('#codexCreate');
    assert.deepEqual(created(page), [{ adapterId: 'a1', cwd: 'C:\\work\\app' }]);
    assert.equal(page.text('#codexCreate'), 'Creating…');
    await page.click('#codexCreate');
    assert.equal(created(page).length, 1, 'one at a time');

    const answer = async () => { hub.resolve({ body: { sessionId: 'c1' } }); await page.receive({ type: 'nobody_listens' }); };
    if (first === 'answer') await answer();
    else await page.receive(connected('c1'));
    assert.equal(page.state.view, 'new', first);
    if (first === 'answer') await page.receive(connected('c1'));
    else await answer();
    assert.equal(page.state.view, 'chat', first);
    assert.equal(page.state.selectedSession, 'c1');
    assert.equal(focused(page), 'msgInput');
    assert.equal(page.$('#codexFolder').value, '');
    assert.equal(page.text('#codexCreate'), 'Create');
    await page.receive(connected('c2'));
    assert.equal(page.state.selectedSession, 'c1', 'only the one that was created here');
  }
});

test('a chat that cannot be created says why and keeps the folder', async () => {
  const page = await openNew();
  for (const [answer, reason] of [
    [() => ({ status: 400, body: { error: 'Not a folder: <b>C:</b>' } }), 'Not a folder: <b>C:</b>'],
    [() => ({ status: 502, body: {} }), 'Request failed (502)'],
    [() => { throw new Error('offline'); }, 'Could not reach the hub'],
  ] as const) {
    page.reply(THREADS, answer);
    await page.click('#codexCreate');
    assert.equal(error(page), reason);
    assert.equal(page.$('#codexFolder').value, '  C:\\work\\app ');
    assert.equal(page.text('#codexCreate'), 'Create');
    assert.equal(page.state.view, 'new');
  }
  await page.receive({ type: 'language', setting: 'ko' });
  assert.equal(error(page), '허브에 연결할 수 없습니다');
  const hub = deferred();
  page.reply(THREADS, () => hub.answer);
  await page.click('#codexCreate');
  assert.equal(error(page), null, 'the next try starts without it');
  hub.resolve({ status: 500 });
});

test('nothing is created without a folder', async () => {
  const page = await openNew();
  page.type('#codexFolder', '   ');
  await page.click('#codexCreate');
  assert.deepEqual(created(page), []);
});

test('what was typed in the folder box stays after looking elsewhere', async () => {
  const page = await openNew({ sessions: [session()] });
  const box = page.$('#codexFolder');
  page.type(box, 'C:\\half');
  await page.click('[data-id="s1"]');
  assert.equal(page.state.view, 'chat');
  await page.receive(adapters());
  await page.receive({ type: 'language', setting: 'ko' });
  await page.receive(adapters(adapter('a2')));
  await page.click('#newButton');
  assert.ok(page.$('#codexFolder') === box);
  assert.equal(box.value, 'C:\\half');
});

// Create is pressed for 'c1'. Its session and the answer that names it arrive in the given order, one with each next().
async function creating(page: any, first: string) {
  const hub = deferred();
  page.reply(THREADS, () => hub.answer);
  await page.click('#codexCreate');
  const session = () => page.receive(connected('c1'));
  const answer = () => { hub.resolve({ body: { sessionId: 'c1' } }); return page.receive({ type: 'nobody_listens' }); };
  const steps = first === 'session' ? [session, answer] : [answer, session];
  return { next: () => steps.shift()!() };
}

test('a created chat does not interrupt any writing in New', async () => {
  const writes: Record<string, (page: any) => Promise<void> | void> = {
    'the next folder': (page) => page.type('#codexFolder', 'C:\\work\\sec'),
    'a syllable in the emptied box': (page) => {
      page.type('#codexFolder', '');
      page.$('#codexFolder').dispatchEvent(new page.window.Event('compositionstart', { bubbles: true }));
    },
    'the name of a session': (page) => { page.$('[data-id="s1"] .row-name').dispatchEvent(new page.window.Event('dblclick', { bubbles: true })); },
  };
  for (const first of ['session', 'answer']) {
    for (const [what, write] of Object.entries(writes)) {
      const page = await openNew({ sessions: [session()] });
      const { next } = await creating(page, first);
      await write(page);
      const field = page.document.activeElement;
      assert.equal(field.matches('input'), true, what);
      const text = field.value;
      await next();
      await next();
      const why = `${what}, the ${first} first`;
      assert.deepEqual([page.state.view, page.state.selectedSession, field.value], ['new', null, text], why);
      assert.ok(page.document.activeElement === field, why);
      assert.ok(page.$('[data-id="c1"]'), 'the new chat is in the list');
      field.blur();
      await page.receive({ type: 'session_updated', session: chat('c1') });
      assert.equal(page.state.view, 'new', 'nor does it open later by itself');
    }
  }
});

test('the next folder that was written and left does not keep a created chat from opening', async () => {
  for (const first of ['session', 'answer']) {
    const page = await openNew();
    const { next } = await creating(page, first);
    page.type('#codexFolder', 'C:\\next');
    for (const type of ['compositionstart', 'compositionend']) page.$('#codexFolder').dispatchEvent(new page.window.Event(type, { bubbles: true }));
    page.$('#codexCreate').focus();
    await next();
    await next();
    assert.deepEqual([page.state.view, page.state.selectedSession, page.$('#codexFolder').value], ['chat', 'c1', 'C:\\next'], first);
  }
});

test('whoever has chosen another session after Create keeps it', async () => {
  for (const first of ['session', 'answer']) {
    for (const when of ['before', 'between']) {
      for (const view of ['chat', 'new', 'settings']) {
        const page = await openNew({ sessions: [session()] });
        const { next } = await creating(page, first);
        if (when === 'between') await next();
        await page.click('[data-id="s1"]');
        if (view !== 'chat') await page.click(`#${view}Button`);
        if (when === 'before') await next();
        await next();
        const why = `the ${first} first, chosen ${when}, then ${view}`;
        assert.deepEqual([page.state.selectedSession, page.state.view], ['s1', view], why);
        assert.ok(page.$('[data-id="c1"]'), 'the new chat is in the list');
      }
    }
  }
});

test('what is written to another session meanwhile does not go to the new chat', async () => {
  for (const first of ['session', 'answer']) {
    for (const back of ['[data-id="s1"]', '#newView [data-close]']) {
      const page = await openDashboard({ language: 'en', sessions: [session()] });
      await page.receive(adapters(adapter('a1')));
      await page.click('[data-id="s1"]');
      await page.click('#newButton');
      page.type('#codexFolder', 'C:\\work');
      const { next } = await creating(page, first);
      await page.click(back);
      page.type('#msgInput', 'delete the old');
      await next();
      await next();
      assert.equal(focused(page), 'msgInput');
      page.type('#msgInput', page.$('#msgInput').value + ' build folder');
      await page.key('Enter');
      const { sessionId, content } = page.sent.at(-1);
      assert.deepEqual([sessionId, content], ['s1', 'delete the old build folder'], `${first}, ${back}`);
      await page.receive({ type: 'session_updated', session: chat('c1') });
      assert.equal(page.state.selectedSession, 's1', 'nor does the new chat open later by itself');
    }
  }
});

test('a created chat does not interrupt any writing in the conversation', async () => {
  const question = { type: 'question', sessionId: 's1', requestId: 'q', timestamp: 1, questions: [{ id: 'q1', question: 'What name?', options: null, allowOther: true }] };
  const starts: Record<string, (page: any) => void> = {
    'a message left for a moment': (page) => { page.type('#msgInput', 'half'); page.$('#themeButton').focus(); },
    'a syllable': (page) => {
      page.$('#msgInput').focus();
      page.$('#msgInput').dispatchEvent(new page.window.Event('compositionstart', { bubbles: true }));
    },
    'an answer': (page) => page.type('.ask-other', 'app'),
    'a name': (page) => { page.$('#chatTitle').dispatchEvent(new page.window.Event('dblclick', { bubbles: true })); },
    nothing: () => {},
  };
  for (const [what, start] of Object.entries(starts)) {
    const page = await openDashboard({ language: 'en', sessions: [session()] });
    await page.receive(adapters(adapter('a1')));
    await page.receive(question);
    await page.click('[data-id="s1"]');
    await page.click('#newButton');
    page.type('#codexFolder', 'C:\\work');
    const { next } = await creating(page, 'answer');
    await page.click('#newView [data-close]');
    start(page);
    const focus = page.document.activeElement;
    await next();
    await next();
    assert.equal(page.state.selectedSession, what === 'nothing' ? 'c1' : 's1', what);
    assert.equal(page.document.activeElement === focus, what !== 'nothing', what);
  }
});

test('a syllable that is finished no longer keeps a created chat from opening', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session()] });
  await page.receive(adapters(adapter('a1')));
  await page.click('[data-id="s1"]');
  for (const type of ['compositionstart', 'compositionend']) page.$('#msgInput').dispatchEvent(new page.window.Event(type, { bubbles: true }));
  await page.click('#newButton');
  page.type('#codexFolder', 'C:\\work');
  const { next } = await creating(page, 'answer');
  await page.click('#newView [data-close]');
  await next();
  await next();
  assert.equal(page.state.selectedSession, 'c1');
});

test('a message begun before New does not keep the created chat from opening', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session()] });
  await page.receive(adapters(adapter('a1')));
  await page.click('[data-id="s1"]');
  page.type('#msgInput', 'half a thought');
  await page.click('#newButton');
  page.type('#codexFolder', 'C:\\work');
  const { next } = await creating(page, 'answer');
  await next();
  await next();
  assert.deepEqual([page.state.selectedSession, page.state.view, page.$('#msgInput').value], ['c1', 'chat', '']);
  await page.click('[data-id="s1"]');
  assert.equal(page.$('#msgInput').value, 'half a thought');
});

test('the second of two chats opens too', async () => {
  const page = await openNew();
  page.reply(THREADS, () => ({ body: { sessionId: 'c1' } }));
  await page.click('#codexCreate');
  const hub = deferred();
  page.reply(THREADS, () => hub.answer);
  page.type('#codexFolder', 'C:\\other');
  await page.click('#codexCreate');
  await page.receive(connected('c1'));
  assert.equal(page.state.selectedSession, 'c1');
  hub.resolve({ body: { sessionId: 'c2' } });
  await page.receive(connected('c2'));
  assert.equal(page.state.selectedSession, 'c2', 'nobody has chosen c1');
});

test('staying in Routines does not keep the created chat from being chosen', async () => {
  for (const when of ['before', 'between']) {
    const page = await openNew({ features: ['flow'], sessions: [session()] });
    const { next } = await creating(page, 'answer');
    await page.click('#routinesButton');
    page.setFlowPage({ flowCanLeave: () => false, flowHasUnsaved: () => true });
    if (when === 'between') await next();
    await page.click('[data-id="s1"]');
    if (when === 'before') await next();
    await next();
    assert.deepEqual([page.state.view, page.state.selectedSession], ['routines', 'c1'], when);
  }
});

test('a created chat takes nobody out of Settings or Routines', async () => {
  for (const name of ['settings', 'routines']) {
    const hub = deferred();
    const page = await openNew({ features: ['flow'] });
    page.reply(THREADS, () => hub.answer);
    await page.click('#codexCreate');
    await page.click(`#${name}Button`);
    if (name === 'routines') page.setFlowPage({ flowCanLeave: () => assert.fail('must not ask') });
    hub.resolve({ body: { sessionId: 'c1' } });
    await page.receive(connected('c1'));
    assert.equal(page.state.view, name);
    assert.equal(page.state.selectedSession, 'c1', 'it is behind it');
    if (name === 'routines') page.setFlowPage({ flowCanLeave: () => true });
    closeView();
    assert.equal(page.text('#chatTitle'), 'c1');
  }
});

test('leaving Routines asks once and staying changes nothing', async () => {
  const page = await openDashboard({ features: ['flow'], sessions: [session()] });
  await page.click('#routinesButton');
  let asked = 0;
  page.setFlowPage({ flowCanLeave: () => { asked++; return false; }, flowHasUnsaved: () => true });
  await page.click('[data-id="s1"]');
  assert.equal(asked, 1);
  assert.equal(page.state.view, 'routines');
  assert.equal(page.state.selectedSession, null);
  await page.receive({ type: 'hub_info', features: [] });
  assert.equal(page.state.view, 'routines');
});

test('every way out of Routines asks first', async () => {
  const page = await openRoutines({ width: 1024 });
  let asked = 0;
  let leave = false;
  page.setFlowPage({ flowCanLeave: () => { asked++; return leave; } });
  await page.receive({ type: 'notification', sessionId: 's1', title: 'done', message: '', timestamp: 1 });
  await page.click('#routinesButton');
  await page.click('#notesButton');
  assert.equal(asked, 0, 'nothing is left by that');
  mock.timers.tick(REST);
  const ways = ['#routinesView [data-close]', '[data-id="s1"]', '#newButton', '#settingsButton', '#notesList .note-title'];
  for (const [at, way] of ways.entries()) {
    await page.click(way);
    assert.equal(asked, at + 1, way);
    assert.equal(page.state.view, 'routines', way);
    assert.equal(page.state.selectedSession, null, way);
  }
  assert.equal(page.$('#app').dataset.rail, 'open');
  leave = true;
  await page.click('#settingsButton');
  assert.equal(page.state.view, 'settings');
  assert.equal(asked, ways.length + 1);
  await page.click('#settingsView [data-close]');
  await page.click('#routinesButton');
  assert.equal(frames(page), 1, 'the page is kept');
  assert.equal(asked, ways.length + 1);
});

test('Enter that leaves an unsaved routine asks only once it is let go', async () => {
  const views: [string, string][] = [['#newButton', 'new'], ['#settingsButton', 'settings'], ['#routinesView [data-close]', 'chat'], ['[data-id="s2"] .row-name', 'chat']];
  for (const [way, view] of views) {
    const page = await openDashboard({ language: 'en', features: ['flow'], sessions: [session(), session({ id: 's2', name: 'two' })] });
    await page.click('[data-id="s1"]');
    await page.click('#routinesButton');
    let asked = 0;
    let leave = false;
    let unsaved = true;
    page.setFlowPage({ flowCanLeave: () => { asked++; return leave; }, flowHasUnsaved: () => unsaved });
    const press = async () => { page.$(way).focus(); await page.holdEnter(); };
    await press();
    assert.deepEqual([asked, page.state.view], [0, 'routines'], way);
    await page.letGo('Enter');
    assert.deepEqual([asked, page.state.view, page.state.selectedSession], [1, 'routines', 's1'], way);
    leave = true;
    await press();
    await page.letGo('Enter');
    assert.deepEqual([asked, page.state.view, page.state.selectedSession], [2, view, way.includes('s2') ? 's2' : 's1'], way);

    await page.click('#routinesButton');
    unsaved = false;
    await press();
    assert.equal(page.state.view, view, 'without an edit nothing is asked, and nothing waits');
  }
});

test('a Routines page that cannot answer is left at once', async () => {
  const blocked = { get flowCanLeave() { throw new Error('cross-origin'); } };
  for (const contentWindow of [null, {}, blocked]) {
    const page = await openRoutines();
    page.setFlowPage(contentWindow);
    await page.click('#newButton');
    assert.equal(page.state.view, 'new');
  }
});

test('a dashboard without the flow feature never asks for /flow', async () => {
  for (const list of [[], ['codex', 'agy'], undefined, 'flow']) {
    const page = await openDashboard();
    await page.receive({ type: 'hub_info', features: list });
    assert.equal(page.$('#routinesButton').hidden, true);
    assert.equal(frames(page), 0);
  }
  const page = await openDashboard({ features: ['flow'], language: 'en' });
  assert.equal(page.$('#routinesButton').hidden, false);
  assert.equal(frames(page), 0, 'not before it is opened');
  await page.click('#routinesButton');
  const frame = page.$('#routinesView iframe');
  assert.equal(frame.getAttribute('src'), '/flow');
  assert.equal(frame.title, 'Routines');
  await page.receive({ type: 'language', setting: 'ko' });
  assert.ok(page.$('#routinesView iframe') === frame);
  assert.equal(frame.title, '작업 루틴');
});

test('Routines going away closes only its own page', async () => {
  const page = await openRoutines();
  page.setFlowPage({ flowCanLeave: () => assert.fail('must not ask') });
  await page.receive(features());
  assert.equal(page.state.view, 'chat');
  assert.equal(page.$('#routinesButton').hidden, true);
  assert.equal(frames(page), 0);

  await page.receive(features('flow'));
  await page.click('#routinesButton');
  page.setFlowPage({ flowCanLeave: () => true, flowHasUnsaved: () => true });
  await page.click('#settingsButton');
  await page.receive(features());
  assert.equal(page.state.view, 'settings');
  assert.equal(frames(page), 0, 'only the open page is kept');
});

test('Routines going away keeps an unsaved edit until the user leaves it', async () => {
  const page = await openRoutines();
  let leave = false;
  page.setFlowPage({ flowHasUnsaved: () => true, flowCanLeave: () => leave });
  await page.receive(features());
  assert.equal(page.state.view, 'routines');
  assert.equal(page.$('#routinesButton').hidden, false);
  await page.click('#routinesView [data-close]');
  assert.equal(frames(page), 1, 'staying keeps the page');
  leave = true;
  await page.click('#settingsButton');
  assert.equal(page.state.view, 'settings');
  assert.equal(frames(page), 0);
  assert.equal(page.$('#routinesButton').hidden, true);

  await page.receive(features('flow'));
  await page.click('#routinesButton');
  page.setFlowPage({ flowHasUnsaved: () => true, flowCanLeave: () => true });
  await page.receive(features());
  await page.receive(features('flow'));
  await page.click('#routinesView [data-close]');
  assert.equal(frames(page), 1, 'they are back, so the page stays');
  assert.equal(page.$('#routinesButton').hidden, false);
});

test('Routines going away without an unsaved edit closes at once', async () => {
  for (const contentWindow of [{ flowHasUnsaved: () => false }, {}, { get flowHasUnsaved() { throw new Error('cross-origin'); } }]) {
    const page = await openRoutines();
    page.setFlowPage(contentWindow);
    await page.receive(features());
    assert.equal(page.state.view, 'chat');
    assert.equal(frames(page), 0);
    assert.equal(page.$('#routinesButton').hidden, true);
  }
});

test('the Routines page opens Settings only where features may be changed', async () => {
  const page = await openRoutines();
  let leave = true;
  page.setFlowPage({ flowCanLeave: () => leave });
  assert.equal(page.window.canOpenFeatureSettings(), false);
  page.window.openFeatureSettings();
  assert.equal(page.state.view, 'routines');
  leave = false;

  await page.receive(features('flow', 'feature_settings'));
  assert.equal(page.window.canOpenFeatureSettings(), true);
  page.window.openFeatureSettings();
  assert.equal(page.state.view, 'routines', 'an unsaved edit is asked about first');
  assert.equal(page.state.settingsPane, undefined);
  leave = true;
  page.window.openFeatureSettings();
  assert.equal(page.state.view, 'settings');
  assert.equal(page.state.settingsPane, 'routine');
});

test('a wide window has no right column beside Routines', async () => {
  const page = await openRoutines();
  assert.equal(page.$('#app').dataset.view, 'routines');
  await page.receive({ type: 'notification', sessionId: 's1', title: 'done', message: '', timestamp: 1 });
  assert.equal(page.text('#notesCount'), '1', 'it was not seen');
  showConversation();
  assert.equal(page.$('#app').dataset.view, 'chat');
  assert.equal(page.$('#notesCount').hidden, true);
});

test('× gives the focus back to the button that opened the page', async () => {
  const page = await openDashboard({ features: ['flow'], sessions: [session()] });
  await page.receive(ask);
  await page.click('[data-id="s1"]');
  for (const name of ['new', 'routines', 'settings']) {
    await page.click(`#${name}Button`);
    page.document.activeElement.blur();
    mock.timers.tick(REST);
    for (const key of ['Enter', 'Escape']) assert.equal(await page.key(key), false, `${key} while ${name} is open`);
    await page.click(`#${name}View [data-close]`);
    assert.equal(page.state.view, 'chat');
    assert.equal(focused(page), `${name}Button`);
    mock.timers.tick(REST);
    for (const key of ['Enter', 'Escape']) assert.equal(await page.key(key), false, `${key} belongs to the button`);
  }
  assert.deepEqual(verdicts(page), []);
});

test('when Routines go away with the focus no key answers a request', async () => {
  for (const place of ['#routinesView [data-close]', '#routinesButton']) {
    const page = await openDashboard({ features: ['flow'], sessions: [session()] });
    await page.receive(ask);
    await page.click('[data-id="s1"]');
    await page.click('#routinesButton');
    page.$(place).focus();
    await page.receive(features());
    assert.equal(page.state.view, 'chat');
    assert.equal(focused(page), 'dock', place);
    mock.timers.tick(REST);
    for (const key of ['Enter', 'Escape']) assert.equal(await page.key(key), false, place);
    assert.deepEqual(verdicts(page), []);
  }
});

test('a page that closes takes no focus from elsewhere', async () => {
  const page = await openRoutines();
  page.$('#themeButton').focus();
  await page.receive(features());
  assert.equal(page.state.view, 'chat');
  assert.equal(focused(page), 'themeButton');
  openView('new');
  setRail(true);
  assert.equal(focused(page), 'themeButton');
});
