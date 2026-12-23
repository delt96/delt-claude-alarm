import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDashboard, session } from './helpers/dashboard.js';
// @ts-expect-error plain browser module without types
import { composerIsEmpty, showBoxError } from '../src/dashboard/js/composer.js';
// @ts-expect-error plain browser module without types
import { buildRouting, currentMentionQuery, mentionLabel, mentionTargets, resolveMention } from '../src/dashboard/js/mentions.js';
// @ts-expect-error plain browser module without types
import { refresh } from '../src/dashboard/js/render.js';
// @ts-expect-error plain browser module without types
import { openView } from '../src/dashboard/js/views.js';

const two = () => [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })];
const said = (page: any) => page.sent.filter((m: any) => m.type === 'message_to_session').map((m: any) => m.content);
const mine = (page: any) => [...page.document.querySelectorAll('#messagesList .me')].map((n: any) => n.textContent);
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done)); };
// assert.equal would print the whole page when it fails, which takes minutes.
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);

const file = (page: any, name = 'a.png', type = 'image/png', size?: number) => {
  const picture = new page.window.File(['abc'], name, { type });
  if (size) Object.defineProperty(picture, 'size', { value: size });
  return picture;
};
const PICTURE = 'data:image/png;base64,YWJj';
// A file is read in the background.
const read = async (page: any, done: () => boolean) => {
  for (let i = 0; i < 50 && !done(); i++) await new Promise((next) => page.window.setTimeout(next, 5));
};
const attached = (page: any) => (page.$('#attached').hidden ? null : page.text('#attachedName'));
async function attach(page: any, picture = file(page)) {
  Object.defineProperty(page.$('#fileInput'), 'files', { value: [picture], configurable: true });
  page.$('#fileInput').dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await read(page, () => attached(page) === picture.name);
}
const withData = (page: any, type: string, data: object) =>
  Object.assign(new page.window.Event(type, { bubbles: true, cancelable: true }), data);

test('each conversation keeps its own unsent text', async () => {
  const page = await openDashboard({ sessions: [session({ id: 's1', name: 'one' }), session({ id: 's2', name: 'two' })] });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', 'for one');
  await page.click('[data-id="s2"]');
  assert.equal(page.$('#msgInput').value, '');
  page.type('#msgInput', 'for two');
  await page.key('Enter');
  assert.deepEqual(page.sent.filter((m) => m.type === 'message_to_session').map((m) => [m.sessionId, m.content]), [['s2', 'for two']]);
  await page.click('[data-id="s1"]');
  assert.equal(page.$('#msgInput').value, 'for one');
});

test('sent text is gone from the box and stands in the conversation', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', '  hello\nthere \n');
  await page.click('#sendButton');
  assert.deepEqual(said(page), ['hello\nthere']);
  assert.deepEqual(mine(page), ['hello\nthere']);
  assert.equal(page.$('#msgInput').value, '');
  await page.click('[data-id="s2"]');
  await page.click('[data-id="s1"]');
  assert.equal(page.$('#msgInput').value, '');
  assert.equal(page.window.localStorage.getItem('claude-alarm-messages').includes('hello'), true);
});

test('unsent text is not written to the browser storage', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', 'secret thought');
  await page.click('[data-id="s2"]');
  for (let i = 0; i < page.window.localStorage.length; i++) {
    assert.equal(page.window.localStorage.getItem(page.window.localStorage.key(i)).includes('secret'), false);
  }
});

test('nothing is lost when the hub is gone', async () => {
  const page = await openDashboard({ language: 'en', sessions: two() });
  await page.click('[data-id="s1"]');
  await page.drop();
  const off = () => ['#sendButton', '#attachButton', '#msgInput'].map((selector) => page.$(selector).disabled);
  assert.deepEqual(off(), [true, true, false]);
  assert.equal(page.$('#lostLine').hidden, false);
  assert.equal(page.text('#lostLine'), 'Disconnected. Reconnecting… What you typed is kept');
  page.type('#msgInput', 'still here');
  assert.equal(await page.key('Enter'), true, 'no line break either');
  await page.click('#sendButton');
  assert.deepEqual([said(page), mine(page), page.$('#msgInput').value], [[], [], 'still here']);
  await page.reconnect();
  assert.deepEqual(off(), [false, false, false]);
  assert.equal(page.$('#msgInput').value, 'still here');
  await page.key('Enter');
  assert.deepEqual([said(page), mine(page), page.$('#msgInput').value], [['still here'], ['still here'], '']);
});

test('a message that cannot leave stays in the box with the reason', async () => {
  const page = await openDashboard({ language: 'en', sessions: two() });
  await page.click('[data-id="s1"]');
  await attach(page);
  page.type('#msgInput', 'hello');
  page.state.ws.readyState = 2;  // closing, and the page has not been told yet
  await page.key('Enter');
  assert.deepEqual([page.$('#msgInput').value, attached(page), mine(page)], ['hello', 'a.png', []]);
  assert.equal(page.text('#boxError'), 'Image and message not delivered: the hub is not connected');
});

test('nothing is sent to a session that is not on the list', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', 'wait for me');
  await page.receive({ type: 'sessions_list', sessions: [] });
  assert.deepEqual([page.$('#sendButton').disabled, page.$('#msgInput').disabled], [true, false]);
  await page.key('Enter');
  assert.deepEqual([said(page), page.$('#msgInput').value], [[], 'wait for me']);
  await page.receive({ type: 'session_connected', session: session({ id: 's1', name: 'one' }) });
  await page.key('Enter');
  assert.deepEqual(said(page), ['wait for me']);
});

test('text for a session that leaves is there again when it comes back', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', 'half');
  await page.receive({ type: 'session_disconnected', sessionId: 's1' });
  assert.deepEqual([page.$('#msgInput').value, page.$('#msgInput').disabled], ['', true]);
  await page.receive({ type: 'session_connected', session: session({ id: 's1', name: 'one' }) });
  await page.click('[data-id="s1"]');
  assert.equal(page.$('#msgInput').value, 'half');
});

test('Enter sends, Shift+Enter breaks the line and Enter while composing does nothing', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s1"]');
  assert.equal(await page.key('Enter'), true);
  assert.deepEqual(said(page), [], 'nothing to send');
  page.type('#msgInput', '안녕');
  assert.equal(await page.key('Enter', { shiftKey: true }), false, 'left to the browser');
  assert.equal(await page.key('Enter', { isComposing: true }), false);
  assert.deepEqual([said(page), page.$('#msgInput').value], [[], '안녕']);
  await page.key('Enter');
  assert.deepEqual(said(page), ['안녕']);
});

test('Enter that is still held down from a row does not send the text that waits there', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s2"]');
  page.type('#msgInput', 'rm -rf build and then');
  await page.click('[data-id="s1"]');
  page.$('[data-id="s2"] .row-name').focus();
  await page.holdEnter();
  same(page.document.activeElement, page.$('#msgInput'));
  assert.deepEqual([said(page), page.$('#msgInput').value], [[], 'rm -rf build and then']);
  await page.letGo('Enter');
  await page.key('Enter');
  assert.deepEqual(said(page), ['rm -rf build and then'], 'the next one is meant');
});

test('Enter that is held down sends once, and with Shift it goes on breaking the line', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', 'hello');
  assert.equal(await page.key('Enter', { repeat: true }), true, 'nor does it break the line');
  assert.deepEqual(said(page), []);
  assert.equal(await page.key('Enter', { repeat: true, shiftKey: true }), false, 'a line break is left to the browser');
  await page.holdEnter();
  assert.deepEqual(said(page), ['hello']);
});

test('what arrives while text is composed does not touch the box', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s1"]');
  const box = page.$('#msgInput');
  page.type(box, '안녀');
  box.setSelectionRange(1, 1);
  const writes: string[] = [];
  const { get, set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), 'value')!;
  Object.defineProperty(box, 'value', { configurable: true, get, set(value) { writes.push(value); set!.call(this, value); } });
  await page.receive({ type: 'reply_from_session', sessionId: 's1', content: 'done', timestamp: Date.now() });
  await page.receive({ type: 'session_updated', session: session({ id: 's1', name: 'one', status: 'working' }) });
  await page.receive({ type: 'language', setting: 'ko' });
  same(page.$('#msgInput'), box);
  same(page.document.activeElement, box);
  assert.deepEqual([writes, box.value, box.selectionStart], [[], '안녀', 1]);
});

test('the box says who gets the message, and nobody without a choice', async () => {
  const page = await openDashboard({ language: 'ko', sessions: two() });
  const box = page.$('#msgInput');
  assert.deepEqual([box.disabled, page.$('#sendButton').disabled, page.$('#attachButton').disabled, box.placeholder],
    [true, true, true, '세션을 고르면 메시지를 보낼 수 있습니다']);
  await page.click('[data-id="s1"]');
  assert.equal(box.placeholder, 'one에 보낼 메시지 (줄 바꿈은 Shift+Enter)');
  same(page.document.activeElement, box);
  await page.receive({ type: 'language', setting: 'en' });
  assert.equal(box.placeholder, 'Message one (Shift+Enter for a new line)');
});

test('a phone keeps its keyboard down when a session is chosen', async () => {
  for (const [width, focused] of [[721, true], [720, false]] as const) {
    const page = await openDashboard({ width, sessions: two() });
    await page.click('[data-id="s1"]');
    assert.equal(page.document.activeElement === page.$('#msgInput'), focused, String(width));
    assert.equal(page.$('#msgInput').disabled, false);
  }
});

test('an agy session takes neither text nor images', async () => {
  const page = await openDashboard({ language: 'en', sessions: [session({ id: 'a', agentKind: 'agy', channelEnabled: false }), session({ id: 'c', name: 'c' }), session({ id: 'x', name: 'x', agentKind: 'codex' })] });
  const off = () => ['#msgInput', '#sendButton', '#attachButton'].map((selector) => page.$(selector).disabled);
  await page.click('[data-id="c"]');
  await attach(page);
  await page.click('[data-id="a"]');
  assert.deepEqual(off(), [true, true, true]);
  assert.equal(page.$('#msgInput').placeholder, "agy sessions can't take messages from here yet. Answer in the agy terminal");
  assert.equal(attached(page), null);
  await page.receive({ type: 'session_updated', session: session({ id: 'a', agentKind: 'agy', status: 'working' }) });
  assert.deepEqual(off(), [true, true, true], 'an update keeps the lock');
  for (const id of ['c', 'x']) {
    await page.click(`[data-id="${id}"]`);
    assert.deepEqual(off(), [false, false, false]);
    assert.match(page.$('#msgInput').placeholder, /^Message /);
  }
});

test('an image goes with the text it was attached to', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s1"]');
  await attach(page);
  page.type('#msgInput', 'look');
  assert.equal(attached(page), 'a.png');
  assert.equal(page.$('#attachedImage').getAttribute('src'), PICTURE);
  await page.click('[data-id="s2"]');
  assert.equal(attached(page), null);
  page.type('#msgInput', 'only text');
  await page.key('Enter');
  assert.deepEqual(said(page), ['only text']);
  await page.click('[data-id="s1"]');
  assert.deepEqual([attached(page), page.$('#msgInput').value], ['a.png', 'look']);
  await page.key('Enter');
  assert.deepEqual(page.sent.at(-1), { type: 'image_upload', sessionId: 's1', imageData: PICTURE, mimeType: 'image/png', originalName: 'a.png', content: 'look' });
  assert.equal(attached(page), null);
  assert.equal(page.$('#messagesList .me img').getAttribute('src'), PICTURE);
});

test('an image that is still being read stays with the session it was attached to', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s1"]');
  Object.defineProperty(page.$('#fileInput'), 'files', { value: [file(page)], configurable: true });
  page.$('#fileInput').dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await page.click('[data-id="s2"]');
  await read(page, () => page.state.drafts.s1?.image);
  assert.equal(attached(page), null);
  await page.click('[data-id="s1"]');
  assert.equal(attached(page), 'a.png');
});

test('an image goes without text, and can be taken off again', async () => {
  const page = await openDashboard({ language: 'ko', sessions: two() });
  await page.click('[data-id="s1"]');
  await attach(page);
  assert.equal(page.$('#attachedRemove').title, '이미지 빼기');
  await page.click('#attachedRemove');
  assert.equal(attached(page), null);
  await page.key('Enter');
  assert.equal(page.sent.some((m) => m.type === 'image_upload'), false);
  await attach(page);
  page.$('#msgInput').focus();
  await page.key('Enter');
  assert.deepEqual([page.sent.at(-1).type, page.sent.at(-1).content], ['image_upload', '']);
});

test('only sessions on this PC that take messages can attach images', async () => {
  const page = await openDashboard({ sessions: [
    session({ id: 'c', name: 'c' }), session({ id: 'x', name: 'x', agentKind: 'codex' }),
    session({ id: 'r', name: 'r', agentKind: 'codex', isLocal: false }), session({ id: 'a', name: 'a', agentKind: 'agy' }),
  ] });
  const got: unknown[] = [];
  for (const id of ['c', 'x', 'r', 'a']) {
    await page.click(`[data-id="${id}"]`);
    const paste = withData(page, 'paste', { clipboardData: { items: [{ type: 'image/png', getAsFile: () => file(page) }] } });
    page.document.body.dispatchEvent(paste);
    if (paste.defaultPrevented) await read(page, () => attached(page) !== null);
    got.push([id, page.$('#attachButton').disabled, paste.defaultPrevented, attached(page)]);
  }
  assert.deepEqual(got, [['c', false, true, 'a.png'], ['x', false, true, 'a.png'], ['r', true, false, null], ['a', true, false, null]]);
});

test('an image is pasted only into a conversation that is on screen', async () => {
  const page = await openDashboard({ sessions: two() });
  const paste = (type: string) => {
    const event = withData(page, 'paste', { clipboardData: { items: [{ type, getAsFile: () => file(page) }] } });
    page.document.body.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(paste('image/png'), false, 'nobody is chosen');
  await page.click('[data-id="s1"]');
  assert.equal(paste('text/plain'), false);
  openView('settings');
  assert.equal(paste('image/png'), false);
  assert.deepEqual(page.state.drafts, {});
});

test('a file dropped on the conversation is attached and never opened by the browser', async () => {
  const page = await openDashboard({ language: 'ko', sessions: [session({ id: 's1', name: 'one' }), session({ id: 'a', agentKind: 'agy' })] });
  const drag = (type: string, over: object = {}) => {
    const event = withData(page, type, { dataTransfer: { types: ['Files'], files: [file(page)] }, relatedTarget: null, ...over });
    page.$('#messagesList').dispatchEvent(event);
    return event.defaultPrevented;
  };
  const hint = () => !page.$('#dropHint').hidden;
  await page.click('[data-id="s1"]');
  assert.equal(page.text('#dropHint'), '여기에 놓으면 이미지를 붙입니다');
  assert.equal(drag('dragover', { dataTransfer: { types: ['text/plain'], files: [] } }), false, 'a dragged row or text');
  assert.equal(hint(), false);
  assert.equal(drag('dragover'), true);
  assert.equal(hint(), true);
  drag('dragleave', { relatedTarget: page.$('#msgInput') });
  assert.equal(hint(), true, 'still over the conversation');
  drag('dragleave', { relatedTarget: page.$('#side') });
  assert.equal(hint(), false);
  drag('dragover');
  assert.equal(drag('drop'), true);
  await read(page, () => attached(page) !== null);
  assert.deepEqual([hint(), attached(page)], [false, 'a.png']);
  await page.click('[data-id="a"]');
  assert.equal(drag('dragover'), true);
  assert.equal(hint(), false);
  assert.equal(drag('drop'), true);
  await settle();
  assert.equal(attached(page), null);
});

test('an image over 10 MB and a file of another kind are not attached', async () => {
  const page = await openDashboard({ language: 'ko', sessions: two() });
  await page.click('[data-id="s1"]');
  const limit = 10 * 1024 * 1024;
  await attach(page, file(page, 'big.png', 'image/png', limit + 1));
  assert.deepEqual([attached(page), page.text('#boxError'), page.$('#boxError').hidden], [null, '이미지는 10MB보다 작아야 합니다', false]);
  page.type('#msgInput', 'x');
  assert.equal(page.$('#boxError').hidden, true, 'writing on clears it');
  await attach(page, file(page, 'notes.txt', 'text/plain'));
  assert.equal(attached(page), null);
  await attach(page, file(page, 'fits.png', 'image/png', limit));
  assert.equal(attached(page), 'fits.png');
});

test('composerIsEmpty is about the text and the image', async () => {
  const page = await openDashboard({ sessions: two() });
  assert.equal(composerIsEmpty(), true);
  await page.click('[data-id="s1"]');
  assert.equal(composerIsEmpty(), true);
  page.type('#msgInput', 'a');
  assert.equal(composerIsEmpty(), false);
  page.type('#msgInput', '');
  assert.equal(composerIsEmpty(), true);
  await attach(page);
  assert.equal(composerIsEmpty(), false);
  await page.click('#attachedRemove');
  assert.equal(composerIsEmpty(), true);
});

test('a refused message says so under the box and in the notifications', async () => {
  const cases: Array<[object, string]> = [
    [{ type: 'message_rejected' }, 'Message not delivered'],
    [{ type: 'upload_rejected', withText: false }, 'Image not delivered'],
    [{ type: 'upload_rejected', withText: true }, 'Image and message not delivered'],
  ];
  const page = await openDashboard({ language: 'en', sessions: two() });
  await page.click('[data-id="s1"]');
  for (const [message, title] of cases) {
    page.type('#msgInput', 'hi');
    await page.key('Enter');
    assert.equal(page.state.waitingReply.s1, true);
    await page.receive({ ...message, sessionId: 's1', reason: 'the session is not connected' });
    assert.equal(page.text('#boxError'), `${title}: the session is not connected`);
    assert.equal(page.state.waitingReply.s1, false);
    const [note] = page.state.notifications;
    assert.deepEqual([note.sessionId, note.title, note.message, note.level, typeof note.time],
      ['s1', title, 'the session is not connected', 'warning', 'number']);
  }
  assert.deepEqual(mine(page), ['hi', 'hi', 'hi'], 'what was written stays in the conversation');
});

test('a refusal for another session only goes to the notifications', async () => {
  const page = await openDashboard({ language: 'en', sessions: two() });
  await page.click('[data-id="s1"]');
  page.type('#msgInput', 'hi');
  await page.key('Enter');
  await page.click('[data-id="s2"]');
  await page.receive({ type: 'message_rejected', sessionId: 's1', reason: 'the session is not connected' });
  await page.receive({ type: 'upload_rejected', sessionId: 's1', reason: 'the session is not connected', withText: false });
  assert.equal(page.$('#boxError').hidden, true);
  assert.deepEqual([page.state.notifications.length, page.state.waitingReply.s1], [2, false]);
});

test('an error under the box belongs to the conversation it came from', async () => {
  const page = await openDashboard({ sessions: two() });
  await page.click('[data-id="s1"]');
  showBoxError('<b>no</b>');
  assert.deepEqual([page.$('#boxError').textContent, page.$('#boxError').hidden], ['<b>no</b>', false]);
  refresh('composer');
  assert.equal(page.$('#boxError').hidden, false);
  await page.click('[data-id="s2"]');
  assert.equal(page.$('#boxError').hidden, true);
  showBoxError('again');
  showBoxError(null);
  assert.equal(page.$('#boxError').hidden, true);
});

const people = () => [
  session({ id: 'a', name: 'ebill-service-kg', displayName: 'ebill-service-kg', peerName: 'ebill-service-kg-11' }),
  session({ id: 'b', name: 'kg_ebill_front', displayName: 'kg_ebill_front', peerName: 'kg_ebill_front-3a' }),
  session({ id: 'c', name: 'docs', displayName: 'docs (2)', peerName: 'docs-9f' }),
  session({ id: 'd', name: 'nopeer', displayName: 'nopeer' }),
  session({ id: 'e', name: 'remote', displayName: 'remote', peerName: 'remote-77', isLocal: false }),
];
const renamed = { b: 'front', c: 'ebill back' };

async function talkTo(selected = 'a', names: object = renamed, sessions: object[] = people()) {
  const page = await openDashboard({ language: 'en', sessions, storage: { 'claude-alarm-session-meta': { names, order: [] } } });
  await page.click(`[data-id="${selected}"]`);
  return page;
}
const routed = (text: string) => { const r = buildRouting(text); assert.equal(r.ok, true, text); return r.content; };
const passes = (text: string) => assert.deepEqual(buildRouting(text), { ok: true, content: text }, text);
const blocked = (text: string) => assert.equal(buildRouting(text).ok, false, text);
const TO_FRONT = /SendMessage to "kg_ebill_front-3a"/;

test('text without mentions passes through unchanged', async () => {
  await talkTo();
  passes('hello');
  passes('mail a@b.com');
  passes('@nobody hi');
});

test('a mention resolves to the SendMessage peer name', async () => {
  await talkTo();
  assert.equal(routed('@front hi'), '@front hi\n\n[claude-alarm] @front = SendMessage to "kg_ebill_front-3a"');
  for (const text of ['@FRONT hi', '@kg_ebill_front hi', '@front, hi', '@kg_ebill_front-3a hi']) assert.match(routed(text), TO_FRONT, text);
  assert.match(routed('@[ebill back] check'), /@ebill back = SendMessage to "docs-9f"/);
  assert.equal(routed('@front @kg_ebill_front hi'), '@front @kg_ebill_front hi\n\n[claude-alarm] @front = SendMessage to "kg_ebill_front-3a"', 'one line for each session');
});

test('NFD input matches an NFC name', async () => {
  await talkTo('a', { b: '프론트' });
  assert.match(routed('@' + '프론트'.normalize('NFD') + ' hi'), TO_FRONT);
});

test('a mention that names no single session blocks the send', async () => {
  await talkTo();
  assert.deepEqual(buildRouting('@front에 알려줘'), { ok: false, unknown: ['@front에'] });
  for (const text of ['@[nobody here] hi', '@nopeer hi', '@remote hi', '@ebill-service-kg hi']) blocked(text);
  await talkTo('b');
  blocked('@front hi');
  await talkTo('a', { b: 'x', c: 'x' });
  blocked('@x hi');
});

test('code annotations, scoped packages and code are no mentions', async () => {
  await talkTo();
  for (const text of ['@Override\npublic void run()', 'npm i @types/node', '@media (max-width: 1px)', '@Mapper interface X',
    'see `@front` there', '```\n@front\n```']) passes(text);
});

const rivals = () => ['sel', 'x', 'api'].map((name, i) => session({ id: ['a', 'x', 'y'][i], name, displayName: name, peerName: `${name}-1` }));

test('a custom name that collides with another folder is ambiguous, and the inserted label still finds each session', async () => {
  const page = await talkTo('a', { x: 'api' }, rivals());
  blocked('@api hi');
  for (const id of ['x', 'y']) assert.equal(resolveMention(mentionLabel(page.state.sessions[id]))?.id, id);
});

test('only Claude sessions on this PC can be mentioned, and only from one', async () => {
  const sessions = [...people(), session({ id: 'x', name: 'proj', displayName: 'Fix bug', agentKind: 'codex' }), session({ id: 'g', name: 'g', agentKind: 'agy' })];
  const page = await talkTo('a', renamed, sessions);
  assert.deepEqual(mentionTargets().map((s: any) => s.id), ['b', 'c']);
  for (const id of ['e', 'x', 'g']) {
    page.state.selectedSession = id;
    assert.deepEqual(mentionTargets(), [], id);
  }
  page.state.selectedSession = 'x';
  passes('@front please check');
});

test('the text before the caret decides what is looked for', () => {
  const query = (value: string, caret = value.length) => currentMentionQuery({ value, selectionStart: caret });
  assert.deepEqual(query('@'), { start: 0, query: '' });
  assert.deepEqual(query('hi @fr'), { start: 3, query: 'fr' });
  assert.deepEqual(query('@[ebill b'), { start: 0, query: 'ebill b' });
  assert.equal(query('a@b'), null);
  assert.equal(query('@front hi'), null);
  assert.deepEqual(query('@front hi', 3), { start: 0, query: 'fr' });
});

const offered = (page: any) => (page.$('#mentions').hidden ? null
  : [...page.$('#mentions').children].map((n: any) => [n.firstElementChild.textContent, n.getAttribute('aria-selected') === 'true']));

test('the @ list is worked with the keyboard', async () => {
  const page = await talkTo();
  page.type('#msgInput', 'hi @');
  assert.deepEqual(offered(page), [['front', true], ['ebill back', false]]);
  assert.equal(await page.key('ArrowDown'), true);
  assert.deepEqual(offered(page), [['front', false], ['ebill back', true]]);
  await page.key('ArrowDown');
  await page.key('ArrowUp');
  assert.deepEqual(offered(page), [['front', false], ['ebill back', true]], 'both ends lead to the other');
  assert.equal(await page.key('Enter', { isComposing: true }), false);
  assert.equal(await page.key('Enter'), true);
  assert.equal(page.$('#msgInput').value, 'hi @[ebill back] ');
  assert.equal(offered(page), null);
  assert.deepEqual(said(page), [], 'that Enter only picked');
  await page.key('Enter');
  assert.match(said(page)[0], /^hi @\[ebill back\]\n\n\[claude-alarm\] @ebill back = SendMessage to "docs-9f"/);
  assert.deepEqual(mine(page), ['hi @[ebill back]'], 'the routing line is for the session');

  page.type('#msgInput', '@fro');
  assert.equal(await page.key('Tab'), true);
  assert.equal(page.$('#msgInput').value, '@front ');
  await page.click('[data-id="b"]');
  await page.click('[data-id="a"]');
  assert.equal(page.$('#msgInput').value, '@front ', 'the picked name is part of the unsent text');
  page.type('#msgInput', '@');
  assert.equal(await page.key('Escape'), true);
  assert.equal(offered(page), null);
  assert.equal(await page.key('Escape'), false, 'nothing left to close');
});

test('a key that is held down neither picks from the @ list nor sends after it has picked', async () => {
  const page = await talkTo();
  page.type('#msgInput', 'ask @fro');
  for (const key of ['Enter', 'Tab']) {
    assert.equal(await page.key(key, { repeat: true }), true, key);
    assert.deepEqual([page.$('#msgInput').value, offered(page)], ['ask @fro', [['front', true]]], key);
  }
  await page.key('ArrowDown', { repeat: true });
  await page.holdEnter();
  assert.deepEqual([page.$('#msgInput').value, said(page)], ['ask @front ', []]);
  await page.letGo('Enter');
  await page.key('Enter');
  assert.equal(said(page).length, 1, 'the next one is meant');
});

test('the @ list follows the text, is picked with the mouse and closes on leaving', async () => {
  const page = await talkTo();
  page.type('#msgInput', '@zzz');
  assert.equal(offered(page), null);
  page.type('#msgInput', '@EBILL');
  assert.deepEqual(offered(page), [['front', true], ['ebill back', false]], 'the folder counts too');
  const press = withData(page, 'mousedown', {});
  page.$('#mentions').children[1].lastElementChild.dispatchEvent(press);
  assert.equal(press.defaultPrevented, true, 'the box keeps the focus');
  assert.equal(page.$('#msgInput').value, '@[ebill back] ');
  page.type('#msgInput', '@');
  page.$('#msgInput').blur();
  assert.equal(offered(page), null);
  page.$('#msgInput').setSelectionRange(1, 1);
  await page.click('#msgInput');
  assert.equal(offered(page)?.length, 2, 'the caret is put behind the @ again');
  await page.click('[data-id="c"]');
  assert.equal(offered(page), null, 'another conversation');
});

const named = (...names: string[]) => names.map((name) => session({ id: name, name, displayName: name, peerName: `${name}-1` }));
const team = () => named('me', 'app-b', 'app-c', 'app-d');

test('the chosen row of the @ list stays on its session while others come and go', async () => {
  const page = await talkTo('me', {}, team());
  page.type('#msgInput', '@app');
  await page.key('ArrowDown');
  assert.deepEqual(offered(page), [['app-b', false], ['app-c', true], ['app-d', false]]);
  await page.receive({ type: 'session_disconnected', sessionId: 'app-b' });
  assert.deepEqual(offered(page), [['app-c', true], ['app-d', false]]);
  const [me, b, c, d] = team();
  await page.receive({ type: 'sessions_list', sessions: [me, d, b, c] });
  assert.deepEqual(offered(page), [['app-d', false], ['app-b', false], ['app-c', true]]);
  await page.key('Enter');
  assert.equal(page.$('#msgInput').value, '@app-c ');
  assert.deepEqual(said(page), []);
});

test('the chosen row of the @ list stays on its session while the text narrows the list', async () => {
  const page = await talkTo('me', {}, named('me', 'api', 'api-front', 'api-front-old'));
  page.type('#msgInput', '@api');
  await page.key('ArrowDown');
  page.type('#msgInput', '@api-');
  assert.deepEqual(offered(page), [['api-front', true], ['api-front-old', false]]);
  page.type('#msgInput', '@me');
  assert.equal(offered(page), null);
  page.type('#msgInput', '@api');
  await page.key('ArrowDown');
  page.type('#msgInput', '@api-front-');
  assert.deepEqual(offered(page), [['api-front-old', true]], 'it no longer fits: the first that does');
});

test('the @ list closes when the chosen session leaves, and the Enter meant for it does nothing', async () => {
  for (const key of ['Enter', 'Tab']) {
    const page = await talkTo('me', {}, team());
    page.type('#msgInput', 'stop @app');
    await page.key('ArrowDown');
    await page.receive({ type: 'session_disconnected', sessionId: 'app-c' });
    assert.equal(offered(page), null);
    await page.receive({ type: 'session_updated', session: session({ id: 'app-d', name: 'app-d', displayName: 'app-d', peerName: 'app-d-1', status: 'working' }) });
    assert.equal(await page.key('ArrowDown'), false, 'the list is closed');
    assert.equal(await page.key(key), true, key);
    if (key === 'Enter') await page.key(key, { repeat: true });
    assert.deepEqual([said(page), page.$('#msgInput').value], [[], 'stop @app']);
    await page.key('Enter');
    assert.deepEqual(said(page), ['stop @app'], 'the next one is meant');
  }
});

test('writing on after the @ list has closed makes Enter send at once', async () => {
  const page = await talkTo('me', {}, team());
  const lose = async () => {
    page.type('#msgInput', '@app-b');
    assert.equal(offered(page)?.length, 1);
    await page.receive({ type: 'session_disconnected', sessionId: 'app-b' });
    assert.equal(offered(page), null);
  };
  await lose();
  page.type('#msgInput', 'never mind');
  await page.key('Enter');
  assert.deepEqual(said(page), ['never mind']);
  await page.receive({ type: 'session_connected', session: team()[1] });
  await lose();
  assert.equal(await page.key('Enter', { shiftKey: true }), false, 'a line break is left to the browser');
});

test('an image with a mention takes the routing line along', async () => {
  const page = await talkTo();
  await attach(page);
  page.type('#msgInput', '@front look');
  await page.key('Enter');
  assert.equal(page.sent.at(-1).type, 'image_upload');
  assert.match(page.sent.at(-1).content, TO_FRONT);
  assert.match(mine(page)[0], /^@front look$/);
});

test('names in the @ list are text', async () => {
  const evil = '<img src=x>';
  const page = await talkTo('a', { b: evil });
  page.type('#msgInput', '@');
  assert.equal(offered(page)![0][0], evil);
  assert.equal(page.$('#mentions img'), null);
});

test('an unknown mention keeps the text and says what to do', async () => {
  const page = await talkTo();
  page.type('#msgInput', '@front에 알려줘 @[nobody] ');
  await page.key('Enter');
  assert.deepEqual([said(page), page.$('#msgInput').value], [[], '@front에 알려줘 @[nobody] ']);
  assert.equal(page.text('#boxError'), 'Unknown session: @front에, @[nobody]. Pick one from the @ list, or put a space right after the name');
});
