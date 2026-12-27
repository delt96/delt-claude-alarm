import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PRESETS } from '../src/flow/presets.js';
import type { FlowRun } from '../src/flow/types.js';
import { session } from './helpers/dashboard.js';
import { openRoutines, sddRun, talkingRun } from './helpers/routines.js';
import { openReader } from '../src/dashboard/js/reader.js';

const UPLOAD = '/api/flows/photos';
const RUNS = 'POST /api/flows/runs';
const MB = 1024 * 1024;

const def = structuredClone(PRESETS.find(({ id }) => id === 'sdd')!);
const META = { flows: [{ id: 'sdd', name: def.name, preset: true, runnable: true, def, preflight: [] }], empty: false, problems: [], repos: ['app'], docDirs: ['docs'] };

type Answer = { status?: number; body?: any };

function deferred() {
  let resolve!: (answer: Answer) => void;
  const answer = new Promise<Answer>((done) => { resolve = done; });
  return { answer, resolve };
}

async function openStart({ features = ['flow_photos'], ...options }: any = {}) {
  const page = await openRoutines({ language: 'ko', features, replies: { '/api/flows/meta': () => ({ body: structuredClone(META) }) }, ...options });
  await page.click('#newButton');
  return withPhotos(page);
}

function withPhotos(page: Awaited<ReturnType<typeof openRoutines>>) {
  const uploads: { file: any; type: string; method: string }[] = [];
  const revoked: string[] = [];
  const revoke = page.window.URL.revokeObjectURL;
  page.window.URL.revokeObjectURL = (url: string) => { revoked.push(url); revoke.call(page.window.URL, url); };
  const hub = { upload: (_file: any): Answer | Promise<Answer> => ({ status: 201, body: { id: `p${uploads.length}` } }) };
  // The fake hub of the helper reads every body as JSON, so uploads are answered here.
  const others = globalThis.fetch as any;
  globalThis.fetch = (async (url: string, init: any) => {
    if (url !== UPLOAD) return others(url, init);
    uploads.push({ file: init.body, type: init.headers['Content-Type'], method: init.method });
    const { status = 200, body = {} } = await hub.upload(init.body);
    return { ok: status < 300, status, json: async () => body };
  }) as any;

  const file = (name: string, type = 'image/png', size = 3) => new page.window.File([new Uint8Array(size)], name, { type });
  function transfer(type: string, property: string, data: object, target: any = page.document.body) {
    const event = new page.window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, property, { value: data });
    target.dispatchEvent(event);
    return event.defaultPrevented as boolean;
  }
  const settle = () => page.receive({ type: 'nobody_listens' });
  const paste = async (files: any[], { types = ['Files'], target }: { types?: string[]; target?: any } = {}) => {
    const items = files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f }));
    const prevented = transfer('paste', 'clipboardData', { files, items, types }, target);
    await settle();
    return prevented;
  };
  const drop = async (files: any[], target?: any) => {
    const prevented = transfer('drop', 'dataTransfer', { files, types: ['Files'] }, target);
    await settle();
    return prevented;
  };
  const pick = async (files: any[], root = '#startPhotos') => {
    const input = page.$('#photoInput');
    let opened = 0;
    input.click = () => { opened += 1; };
    await page.click(`${root} [data-photos="add"]`);
    assert.equal(opened, 1, 'the file picker is opened');
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    await settle();
  };
  const items = (root = '#startPhotos') => [...page.document.querySelectorAll(`${root} [data-photo]`)] as any[];
  const names = (root?: string) => items(root).map((item) => item.querySelector('.ph-name').textContent);
  const notes = (root = '#startPhotos') => [...page.document.querySelectorAll(`${root} [data-photos="notes"] p`)].map((p: any) => p.textContent);
  return {
    ...page, hub, uploads, revoked, file, transfer, paste, drop, pick, items, names, notes, settle,
    count: (root = '#startPhotos') => page.text(`${root} [data-photos="count"]`),
    canStart: () => !page.$('#startGo').disabled,
    starts: () => page.calls.filter(({ method, url }) => method === 'POST' && url === '/api/flows/runs').map(({ body }) => body),
    remove: (at: number, root?: string) => page.click(items(root)[at].querySelector('[data-photo-remove]')),
    retry: (at: number, root?: string) => page.click(items(root)[at].querySelector('[data-photo-retry]')),
  };
}

const CHAT = '/api/flows/runs/r1/chat';
// Clicks on an answer are not taken right after the buttons have changed.
const REST = 400;

async function openRuns(t: TestContext, runs: FlowRun[], { features = ['flow_photos'], replies = {}, width }: any = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = withPhotos(await openRoutines({ language: 'ko', features, runs, replies, width }));
  const press = (target: any) => { t.mock.timers.tick(REST); return page.click(target); };
  const open = (id: string) => press(`[data-id="run:${id}"]`);
  await open(runs[0].id);
  return {
    ...page, press, open,
    later: (ms = REST) => t.mock.timers.tick(ms),
    chats: () => page.calls.filter(({ method, url }) => method === 'POST' && url === CHAT).map(({ body }) => body),
    decisions: () => page.sent.filter(({ type }: any) => type === 'flow_decision') as any[],
    decided: (ok: boolean) => page.receive({ type: 'flow_decision_result', runId: 'r1', nodeId: 'approve', ok, ...(ok ? {} : { error: 'no' }) }),
    off: (selector: string): boolean => page.$(selector).disabled,
  };
}

const talks = () => [talkingRun('What for?'), talkingRun('And here?', { id: 'r2' })];
const approvals = () => [sddRun(), sddRun({ id: 'r2' })];
const openFix = (page: any) => page.press('#runCards [data-act="fix"]');
const idsIn = (photos: any[] = []) => photos.map(({ id }) => id);

test('pasted, dropped and picked photos are numbered, counted and uploaded as they are', async () => {
  const page = await openStart();
  assert.equal(page.$('#startPhotos [data-photos="add"]').hidden, false);
  assert.equal(page.text('#startPhotos [data-photos="add"]'), '사진 붙이기');
  assert.deepEqual([page.names(), page.count()], [[], '']);
  for (const attach of [page.paste, page.drop, page.pick]) {
    const before = page.uploads.length;
    const files = [page.file('a.png'), page.file('b.webp', 'image/webp')];
    await attach(files);
    assert.deepEqual([page.names(), page.count()], [['사진 1', '사진 2'], '2 / 10장']);
    assert.deepEqual(page.uploads.slice(before), files.map((file) => ({ file, type: 'application/octet-stream', method: 'POST' })));
    assert.ok(page.items().every((item) => item.querySelector('img').src.startsWith('blob:')));
    await page.remove(1);
    await page.remove(0);
    assert.deepEqual([page.names(), page.count()], [[], '']);
  }
  assert.equal(page.revoked.length, 6);
});

test('the photo that is left takes the number of the one that was taken off', async () => {
  const page = await openStart();
  await page.paste([page.file('a.png'), page.file('b.png')]);
  const [first, second] = page.items().map((item) => item.querySelector('img').src);
  const button = page.items()[0].querySelector('[data-photo-remove]');
  assert.equal(button.getAttribute('aria-label'), '사진 1 빼기');
  assert.equal(page.items()[0].querySelector('[data-photo-open]').getAttribute('aria-label'), '사진 1 크게 보기');
  await page.remove(0);
  assert.deepEqual([page.names(), page.count(), page.revoked], [['사진 1'], '1 / 10장', [first]]);
  assert.equal(page.items()[0].querySelector('img').src, second);
  assert.equal(page.document.activeElement, page.items()[0].querySelector('[data-photo-remove]'));
});

test('what does not fit, is too big or is not a photo is left out with the reason', async () => {
  const page = await openStart();
  await page.paste(Array.from({ length: 12 }, (_, i) => page.file(`${i + 1}.png`)));
  assert.equal(page.items().length, 10);
  assert.equal(page.count(), '10 / 10장');
  assert.equal(page.uploads.length, 10);
  assert.deepEqual(page.notes(), ['11.png', '12.png'].map((name) => `한 번에 10장까지 붙일 수 있습니다. ${name}은 빠졌습니다`));
  await page.remove(0);
  await page.remove(0);
  await page.drop([page.file('big.png', 'image/png', 10 * MB + 1), page.file('doc.pdf', 'application/pdf'), page.file('full.png', 'image/png', 10 * MB)]);
  assert.equal(page.items().length, 9);
  assert.deepEqual(page.notes(), [
    '한 장에 10MB까지입니다. big.png은 빠졌습니다',
    'PNG, JPEG, GIF, WebP만 붙일 수 있습니다. doc.pdf은 빠졌습니다',
  ]);
  await page.paste([page.file('next.gif', 'image/gif')]);
  assert.deepEqual([page.items().length, page.notes()], [10, []]);
});

test('Start waits for every photo, and a failed one can be uploaded again or taken off', async () => {
  const page = await openStart();
  page.type('#startRequest', '고쳐 줘');
  assert.equal(page.canStart(), true);
  const held = deferred();
  page.hub.upload = () => held.answer;
  await page.paste([page.file('a.png')]);
  assert.deepEqual([page.canStart(), page.text('#startPhotos .ph-state')], [false, '올리는 중…']);
  held.resolve({ status: 500, body: { error: '저장하지 못함' } });
  await page.settle();
  assert.deepEqual([page.canStart(), page.text('#startPhotos .ph-state'), page.text('#startPhotos [data-photo-retry]')], [false, '저장하지 못함', '다시 올리기']);
  page.hub.upload = () => ({ status: 201, body: { id: 'again' } });
  await page.retry(0);
  assert.deepEqual([page.canStart(), page.text('#startPhotos .ph-state'), page.$('#startPhotos [data-photo-retry]').hidden], [true, '', true]);
  assert.equal(page.uploads[1].file, page.uploads[0].file);

  page.hub.upload = () => { throw new TypeError('offline'); };
  await page.paste([page.file('b.png')]);
  assert.deepEqual([page.canStart(), page.items()[1].querySelector('.ph-state').textContent], [false, '허브에 연결할 수 없습니다']);
  assert.equal(page.items()[1].querySelector('[data-photo-retry]').hidden, false);
  page.hub.upload = () => ({ status: 201, body: { id: 'reconnected' } });
  await page.retry(1);
  assert.equal(page.canStart(), true);
  assert.equal(page.uploads[3].file, page.uploads[2].file);
  await page.remove(1);
  assert.equal(page.canStart(), true);

  page.hub.upload = () => new Promise<Answer>(() => {});
  await page.paste([page.file('c.png')]);
  assert.equal(page.canStart(), false);
  await page.remove(1);
  assert.equal(page.canStart(), true);
});

test('a photo that is taken off while it is uploaded does not come back', async () => {
  const page = await openStart();
  const answers = [deferred(), deferred()];
  page.hub.upload = () => answers[page.uploads.length - 1].answer;
  await page.paste([page.file('a.png'), page.file('b.png')]);
  await page.remove(0);
  await page.remove(0);
  answers[0].resolve({ status: 201, body: { id: 'late' } });
  answers[1].resolve({ status: 400, body: { error: 'no' } });
  await page.settle();
  assert.deepEqual([page.names(), page.state.newRun.photos, page.notes()], [[], [], []]);
});

test('the answer of an upload reaches the place also after another view was opened', async () => {
  const page = await openStart();
  const held = deferred();
  page.hub.upload = () => held.answer;
  await page.paste([page.file('a.png')]);
  await page.click('#newView [data-close]');
  held.resolve({ status: 201, body: { id: 'p1' } });
  await page.settle();
  await page.click('#newButton');
  assert.deepEqual([page.names(), page.text('#startPhotos .ph-state')], [['사진 1'], '']);
});

test('a file the hub refuses is taken off with the reason', async () => {
  const page = await openStart();
  page.type('#startRequest', '고쳐 줘');
  page.hub.upload = () => ({ status: 400, body: { error: 'PNG, JPEG, GIF, WebP만 붙일 수 있음' } });
  await page.paste([page.file('page.png'), page.file('text.png')]);
  assert.deepEqual([page.names(), page.count(), page.canStart(), page.revoked.length], [[], '', true, 2]);
  assert.deepEqual(page.notes(), ['page.png', 'text.png'].map((name) => `PNG, JPEG, GIF, WebP만 붙일 수 있습니다. ${name}은 빠졌습니다`));
});

test('a dropped folder is left out while the photos around it are attached in order', async () => {
  const page = await openStart();
  page.type('#startRequest', '고쳐 줘');
  const first = page.file('first.png');
  const folder = page.file('folder.png', '');
  folder.slice = () => Object.assign(new page.window.Blob(), {
    arrayBuffer: async () => { throw new page.window.DOMException('Cannot read a directory', 'NotReadableError'); },
  });
  // Chrome on Windows: a size of 0, and an empty slice of it can be read.
  const emptyFolder = page.file('shots', '', 0);
  const last = page.file('last.png');
  page.hub.upload = async (file) => {
    await file.slice(0, 1).arrayBuffer();
    return { status: 201, body: { id: file.name } };
  };

  assert.equal(await page.drop([first, folder, emptyFolder, last]), true);
  assert.deepEqual(page.uploads.map(({ file }) => file.name), ['first.png', 'last.png']);
  assert.deepEqual(page.names(), ['사진 1', '사진 2']);
  assert.deepEqual(page.notes(), [
    'PNG, JPEG, GIF, WebP만 붙일 수 있습니다. folder.png은 빠졌습니다',
    'PNG, JPEG, GIF, WebP만 붙일 수 있습니다. shots은 빠졌습니다',
  ]);
  assert.equal(page.canStart(), true);
});

test('files without a browser type are uploaded for the hub to decide', async () => {
  const page = await openStart();
  page.type('#startRequest', '고쳐 줘');
  page.reply(RUNS, () => ({ status: 400, body: { error: 'no' } }));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr1sAAAAASUVORK5CYII=', 'base64');
  const image = new page.window.File([png], 'screenshot', { type: '' });
  const broken = page.file('broken', '');
  const pdf = page.file('doc.pdf', 'application/pdf');
  page.hub.upload = (file) => file === image
    ? { status: 201, body: { id: 'screenshot' } }
    : { status: 400, body: { error: 'PNG, JPEG, GIF, WebP만 붙일 수 있음' } };
  await page.drop([image, broken]);
  assert.deepEqual(page.uploads.map(({ file }) => file.name), ['screenshot', 'broken']);
  assert.deepEqual(page.names(), ['사진 1']);
  assert.deepEqual(page.notes(), ['PNG, JPEG, GIF, WebP만 붙일 수 있습니다. broken은 빠졌습니다']);
  await page.drop([pdf]);
  assert.equal(page.uploads.length, 2);
  assert.deepEqual(page.notes(), ['PNG, JPEG, GIF, WebP만 붙일 수 있습니다. doc.pdf은 빠졌습니다']);
  await page.click('#startGo');
  assert.deepEqual(page.starts()[0].photos, ['screenshot']);
});

test('Start sends the ids of the photos, and no field without one', async () => {
  const page = await openStart();
  page.reply(RUNS, () => ({ status: 400, body: { error: 'no' } }));
  page.type('#startRequest', '고쳐 줘');
  await page.click('#startGo');
  assert.equal('photos' in page.starts()[0], false);
  await page.paste([page.file('a.png'), page.file('b.png')]);
  await page.click('#startGo');
  assert.deepEqual(page.starts()[1], { defId: 'sdd', instruction: '고쳐 줘', repoId: 'app', docDirId: 'docs', photos: ['p1', 'p2'] });
  assert.deepEqual([page.$('#startRequest').value, page.names(), page.revoked], ['고쳐 줘', ['사진 1', '사진 2'], []]);
});

test('photos alone do not start', async () => {
  const page = await openStart();
  await page.paste([page.file('a.png')]);
  assert.equal(page.canStart(), false);
  page.type('#startRequest', '   ');
  assert.equal(page.canStart(), false);
});

test('a start that is taken clears what was sent and keeps what was attached meanwhile', async () => {
  const page = await openStart();
  page.type('#startRequest', '고쳐 줘');
  await page.paste([page.file('a.png'), page.file('doc.pdf', 'application/pdf')]);
  assert.equal(page.notes().length, 1);
  const sent = page.items()[0].querySelector('img').src;
  const held = deferred();
  page.reply(RUNS, () => held.answer);
  await page.click('#startGo');
  await page.drop([page.file('b.png'), page.file('late.pdf', 'application/pdf')]);
  held.resolve({ status: 201, body: { run: sddRun({ id: 'new1' }) } });
  await page.settle();
  assert.deepEqual(page.state.newRun.photos.map(({ id }: any) => id), ['p2']);
  assert.deepEqual(page.revoked, [sent]);
  await page.click('#newButton');
  assert.deepEqual([page.names(), page.notes()], [['사진 1'], ['PNG, JPEG, GIF, WebP만 붙일 수 있습니다. late.pdf은 빠졌습니다']]);
  page.type('#startRequest', '다시');
  await page.click('#startGo');
  assert.deepEqual(page.state.newRun.photoNotices, []);
});

test('text that is pasted is left to the browser', async () => {
  const page = await openStart();
  const box = page.$('#startRequest');
  box.focus();
  assert.equal(await page.paste([], { types: ['text/plain'], target: box }), false);
  // Cells of Excel and text of Word come with a picture of themselves.
  assert.equal(await page.paste([page.file('image.png')], { types: ['text/plain', 'text/html', 'Files'], target: box }), false);
  assert.deepEqual(page.names(), []);
  // "Copy image" of a browser.
  assert.equal(await page.paste([page.file('image.png')], { types: ['text/html', 'Files'], target: box }), true);
  assert.deepEqual(page.names(), ['사진 1']);
  assert.equal(await page.paste([page.file('image.png')], { types: ['text/plain', 'Files'] }), true, 'no text box to write in');
  assert.deepEqual(page.names(), ['사진 1', '사진 2']);
});

test('a file dropped where nothing takes it is not opened by the browser', async () => {
  const page = await openStart();
  assert.equal(page.transfer('dragover', 'dataTransfer', { types: ['Files'] }), true);
  assert.equal(page.transfer('dragover', 'dataTransfer', { types: ['text/plain'] }), false);
  await page.click('#newView [data-close]');
  assert.equal(page.transfer('dragover', 'dataTransfer', { types: ['Files'] }), true);
  assert.equal(await page.drop([page.file('a.png')]), true);
  assert.equal(await page.paste([page.file('a.png')]), false);
  assert.deepEqual([page.state.newRun.photos, page.uploads], [[], []]);
});

test('nothing is attached on another tab of New', async () => {
  const page = await openStart();
  await page.click('#claudeNewTab');
  assert.equal(await page.paste([page.file('a.png')]), false);
  assert.equal(await page.drop([page.file('a.png')]), true);
  assert.deepEqual(page.state.newRun.photos, []);
});

test('the conversation of a session takes what is pasted into it as before', async () => {
  const page = await openStart({ sessions: [session()] });
  await page.click('[data-id="s1"]');
  assert.equal(await page.paste([page.file('a.png')]), true);
  // composer.js reads the file in the background.
  for (let i = 0; i < 50 && page.$('#attached').hidden; i++) await new Promise((next) => page.window.setTimeout(next, 5));
  assert.equal(page.$('#attached').hidden, false);
  assert.deepEqual([page.state.newRun.photos, page.uploads], [[], []]);
});

test('a hub without photos has no button and takes nothing that is pasted', async () => {
  const page = await openStart({ features: [] });
  assert.equal(page.$('#startPhotos').hidden, true);
  assert.equal(page.$('#startPhotos [data-photos="add"]').hidden, true);
  assert.equal(await page.paste([page.file('a.png')]), false);
  assert.equal(await page.drop([page.file('a.png')]), true);
  assert.deepEqual([page.state.newRun.photos, page.uploads], [[], []]);
});

test('a photo that cannot be shown says so', async () => {
  const page = await openStart();
  await page.paste([page.file('a.png')]);
  page.items()[0].querySelector('img').dispatchEvent(new page.window.Event('error'));
  assert.equal(page.text('#startPhotos [data-photo-open]'), '사진을 찾지 못함');
});

test('the button of the talk and of the changes stands first in its row', async (t) => {
  for (const [runs, box, guide] of [[talks(), '#sayBox', 'sayNext'], [approvals(), '#fixBox', 'fixAgain']] as const) {
    const page = await openRuns(t, [...runs]);
    if (box === '#fixBox') await openFix(page);
    const row = [...page.$(`${box} .acts`).children] as any[];
    assert.equal(row[0].dataset.photos, 'add');
    assert.equal(row[0].hidden, false);
    assert.equal(page.text(`${box} [data-photos="add"]`), '사진 붙이기');
    assert.equal(row[1].dataset.photos, 'count');
    assert.ok(row.findIndex(({ id }) => id === guide) > 1);
    t.mock.timers.reset();
  }
});

test('photos alone are sent from the talk, with the button and with Enter', async (t) => {
  for (const way of ['button', 'Enter']) {
    const page = await openRuns(t, talks(), { replies: { [CHAT]: () => ({ status: 202, body: { ok: true } }) } });
    await page.pick([page.file('a.png')], '#sayBox');
    await page.paste([page.file('b.png')]);
    assert.deepEqual([page.names('#sayBox'), page.count('#sayBox')], [['사진 1', '사진 2'], '2 / 10장']);
    assert.equal(page.off('#saySend'), false);
    page.later();
    if (way === 'button') await page.press('#saySend');
    else {
      page.$('#sayInput').focus();
      await page.key('Enter');
    }
    assert.deepEqual(page.chats(), [{ nodeId: 'chat', visit: 1, text: '', photos: ['p1', 'p2'] }], way);
    assert.deepEqual([page.names('#sayBox'), page.count('#sayBox'), page.revoked.length, page.state.drafts], [[], '', 2, {}]);
    t.mock.timers.reset();
  }
});

test('an answer of the talk waits for every photo, and a refused one keeps the text and the photos', async (t) => {
  const page = await openRuns(t, talks(), { replies: { [CHAT]: () => ({ status: 400, body: { error: 'no' } }) } });
  page.type('#sayInput', '이렇게');
  const held = deferred();
  page.hub.upload = () => held.answer;
  await page.paste([page.file('a.png')]);
  assert.equal(page.off('#saySend'), true);
  page.later();
  await page.key('Enter');
  assert.equal(page.chats().length, 0);
  held.resolve({ status: 500, body: { error: '저장하지 못함' } });
  await page.settle();
  assert.deepEqual([page.off('#saySend'), page.text('#sayBox .ph-state')], [true, '저장하지 못함']);
  page.hub.upload = () => ({ status: 201, body: { id: 'again' } });
  await page.retry(0, '#sayBox');
  assert.equal(page.off('#saySend'), false);
  await page.press('#saySend');
  assert.deepEqual(page.chats(), [{ nodeId: 'chat', visit: 1, text: '이렇게', photos: ['again'] }]);
  assert.deepEqual([page.$('#sayInput').value, page.names('#sayBox'), page.revoked], ['이렇게', ['사진 1'], []]);
});

test('a taken answer keeps what was written and attached meanwhile', async (t) => {
  const runs = talks();
  const page = await openRuns(t, runs);
  page.type('#sayInput', '이렇게');
  await page.paste([page.file('a.png'), page.file('doc.pdf', 'application/pdf')]);
  assert.equal(page.notes('#sayBox').length, 1);
  const held = deferred();
  page.reply(CHAT, () => held.answer);
  await page.press('#saySend');
  page.type('#sayInput', '이렇게 그리고');
  await page.drop([page.file('b.png'), page.file('late.pdf', 'application/pdf')]);
  held.resolve({ status: 202, body: { ok: true } });
  await page.settle();
  assert.deepEqual([page.$('#sayInput').value, idsIn(page.state.drafts['run:r1'].photos)], [' 그리고', ['p2']]);
  assert.deepEqual(page.notes('#sayBox'), ['PNG, JPEG, GIF, WebP만 붙일 수 있습니다. late.pdf은 빠졌습니다']);
  runs[0].rev += 1;
  runs[0].steps.chat.pause!.visit += 1;
  await page.push(runs[0]);
  await page.press('#saySend');
  assert.equal(page.chats().length, 2);
  assert.deepEqual(page.notes('#sayBox'), []);
});

test('a talk is not confirmed over a photo that was not sent', async (t) => {
  const page = await openRuns(t, talks());
  const confirm = () => [page.off('#sayConfirm'), page.text('#sayNext')];
  const free = confirm();
  assert.equal(free[0], false);
  await page.paste([page.file('a.png')]);
  assert.deepEqual(confirm(), [true, '보내지 않은 사진이 있습니다. 보내거나 뺀 뒤 확정하세요']);
  page.type('#sayInput', '이것도');
  assert.deepEqual(confirm(), [true, '보내지 않은 글이 있습니다. 보내거나 지운 뒤 확정하세요']);
  page.type('#sayInput', '');
  assert.deepEqual([page.names('#sayBox'), confirm()[0]], [['사진 1'], true], 'the photo stays without the text');
  await page.remove(0, '#sayBox');
  assert.deepEqual(confirm(), free);
});

test('a photo can be attached while the AI is answering, and is not sent then', async (t) => {
  const [run] = talks();
  delete run.steps.chat.pause;
  run.steps.chat.status = 'running';
  run.status = 'running';
  const page = await openRuns(t, [run]);
  await page.paste([page.file('a.png')]);
  assert.deepEqual([page.names('#sayBox'), page.off('#saySend')], [['사진 1'], true]);
  await page.drop([page.file('b.png')]);
  assert.deepEqual(page.names('#sayBox'), ['사진 1', '사진 2']);
});

test('the answer of an upload reaches the run it was attached to, and no other', async (t) => {
  for (const [runs, box] of [[talks(), '#sayBox'], [approvals(), '#fixBox']] as const) {
    const page = await openRuns(t, [...runs]);
    if (box === '#fixBox') await openFix(page);
    const answers = [deferred(), deferred(), deferred()];
    page.hub.upload = () => answers[page.uploads.length - 1].answer;
    await page.paste([page.file('a.png'), page.file('taken-off.png'), page.file('refused.png')]);
    await page.remove(1, box);
    await page.open('r2');
    if (box === '#fixBox') await openFix(page);
    assert.deepEqual(page.names(box), []);
    answers[0].resolve({ status: 201, body: { id: 'first' } });
    answers[1].resolve({ status: 201, body: { id: 'late' } });
    answers[2].resolve({ status: 400, body: { error: 'no' } });
    await page.settle();
    assert.deepEqual([page.names(box), page.notes(box), page.count(box)], [[], [], ''], box);
    await page.open('r1');
    assert.deepEqual([page.names(box), page.text(`${box} .ph-state`)], [['사진 1'], ''], box);
    assert.deepEqual(page.notes(box), ['PNG, JPEG, GIF, WebP만 붙일 수 있습니다. refused.png은 빠졌습니다'], box);
    const kept = box === '#sayBox' ? page.state.drafts['run:r1'] : page.state.fixes.r1;
    assert.deepEqual(idsIn(kept.photos), ['first']);
    t.mock.timers.reset();
  }
});

test('changes need a text, and are sent back with the photos', async (t) => {
  const page = await openRuns(t, approvals());
  await openFix(page);
  await page.paste([page.file('a.png')]);
  assert.equal(page.off('#fixSend'), true, 'photos alone');
  page.type('#fixInput', 'split T2');
  assert.equal(page.off('#fixSend'), false);
  const held = deferred();
  page.hub.upload = () => held.answer;
  await page.pick([page.file('b.png')], '#fixBox');
  assert.equal(page.off('#fixSend'), true, 'one is being uploaded');
  held.resolve({ status: 201, body: { id: 'p2' } });
  await page.settle();

  await page.press('#fixBox [data-act="closeFix"]');
  await openFix(page);
  assert.deepEqual([page.names('#fixBox'), page.$('#fixInput').value], [['사진 1', '사진 2'], 'split T2']);

  await page.press('#fixSend');
  assert.deepEqual(page.decisions().at(-1).photos, ['p1', 'p2']);
  await page.decided(false);
  assert.deepEqual([page.names('#fixBox'), page.$('#fixInput').value, page.revoked], [['사진 1', '사진 2'], 'split T2', []]);

  await page.press('#fixSend');
  page.hub.upload = () => ({ status: 201, body: { id: 'p3' } });
  await page.paste([page.file('c.png')]);
  await page.decided(true);
  assert.deepEqual([idsIn(page.state.fixes.r1.photos), page.state.fixes.r1.text, page.revoked.length], [['p3'], '', 2]);
});

test('changes without a photo are sent as before, and nothing is left of them', async (t) => {
  const page = await openRuns(t, approvals());
  await openFix(page);
  page.type('#fixInput', 'split T2');
  await page.drop([page.file('old.pdf', 'application/pdf')]);
  assert.equal(page.notes('#fixBox').length, 1);
  await page.press('#fixSend');
  assert.equal('photos' in page.decisions()[0], false);
  await page.decided(true);
  assert.equal(page.state.fixes.r1, undefined);
});

test('accepted changes keep a new photo notice even when the draft is otherwise empty', async (t) => {
  const page = await openRuns(t, approvals());
  await openFix(page);
  page.type('#fixInput', 'split T2');
  await page.drop([page.file('old.pdf', 'application/pdf')]);
  await page.press('#fixSend');
  await page.drop([page.file('late.pdf', 'application/pdf')]);
  await page.decided(true);
  assert.equal(page.state.fixes.r1?.text, '');
  await openFix(page);
  assert.deepEqual(page.notes('#fixBox'), ['PNG, JPEG, GIF, WebP만 붙일 수 있습니다. late.pdf은 빠졌습니다']);
  assert.equal(page.off('#fixSend'), true);
});

test('the field for changes takes photos also in the reader', async (t) => {
  const page = await openRuns(t, approvals(), { replies: { '/api/flows/artifacts/r1/plan-v1': () => ({ text: '# Plan' }) } });
  await page.press('#runCards [data-doc]');
  assert.equal(await page.paste([page.file('a.png')]), false, 'the field is closed');
  await page.press('#readerFixOpen');
  assert.ok(page.$('#readerFoot').contains(page.$('#fixBox')));
  assert.equal(await page.paste([page.file('a.png')], { target: page.$('#fixInput') }), true);
  assert.equal(await page.drop([page.file('b.png')]), true);
  await page.pick([page.file('c.png')], '#fixBox');
  assert.deepEqual([page.names('#fixBox'), idsIn(page.state.fixes.r1.photos)], [['사진 1', '사진 2', '사진 3'], ['p1', 'p2', 'p3']]);
  await page.remove(0, '#fixBox');
  assert.equal(page.document.activeElement, page.items('#fixBox')[0].querySelector('[data-photo-remove]'));
  await page.key('Escape');
  assert.ok(page.$('#runDock').contains(page.$('#fixBox')));
  assert.deepEqual(page.names('#fixBox'), ['사진 1', '사진 2']);
});

test('nothing behind the reader takes a photo', async (t) => {
  const page = await openRuns(t, talks());
  openReader({ kind: 'run', runId: 'r1' });
  await page.settle();
  assert.equal(await page.paste([page.file('a.png')]), false);
  assert.equal(await page.drop([page.file('a.png')]), true);
  assert.deepEqual([page.uploads, page.state.drafts], [[], {}]);
});

test('a run that a phone has left for the list takes no photo', async (t) => {
  for (const [runs, box] of [[talks(), '#sayBox'], [approvals(), '#fixBox']] as const) {
    const page = await openRuns(t, [...runs], { width: 390 });
    if (box === '#fixBox') await openFix(page);
    await page.press('#runBack');
    assert.equal(await page.paste([page.file('a.png')]), false, box);
    assert.equal(await page.drop([page.file('b.png')]), true, box);
    assert.deepEqual([page.uploads, page.state.drafts, page.state.fixes.r1?.photos], [[], {}, undefined], box);
    await page.open('r1');
    assert.equal(await page.paste([page.file('c.png')]), true, box);
    assert.deepEqual(page.names(box), ['사진 1'], box);
    t.mock.timers.reset();
  }
});

test('a hub without photos has no button in the talk and in the changes', async (t) => {
  for (const [runs, box] of [[talks(), '#sayBox'], [approvals(), '#fixBox']] as const) {
    const page = await openRuns(t, [...runs], { features: [] });
    if (box === '#fixBox') await openFix(page);
    assert.equal(page.$(`${box} [data-photos="add"]`).hidden, true);
    assert.equal(await page.paste([page.file('a.png')]), false);
    assert.deepEqual(page.uploads, []);
    t.mock.timers.reset();
  }
});

test('the buttons of a photo are big enough for a finger on a narrow screen', () => {
  const css = fs.readFileSync(new URL('../src/dashboard/css/photos.css', import.meta.url), 'utf8');
  const narrow = css.slice(css.indexOf('@media (max-width: 720px)'));
  assert.match(narrow, /\.ph-x \{[^}]*width: 44px; height: 44px;/);
  assert.match(narrow, /\[data-photo-retry\] \{[^}]*min-height: 44px;/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgb\(/i, 'colours come from tokens.css');
});

const thumbnails = (page: any, root: string): any[] => [...page.document.querySelectorAll(`${root} [data-photo-open]`)];
// assert.equal would print the whole page when it fails, which takes minutes.
const hasFocus = (page: any, el: any, why: string) => assert.ok(page.document.activeElement === el, why);
const viewed = (page: any) => [page.$('#photoView').open, page.$('#photoViewImg').getAttribute('src'), page.text('#photoViewName')];

test('a photo of the record is shown large, and closing goes back to it', async (t) => {
  const run = talkingRun('What for?', { instructionPhotos: ['a', 'b'].map((id) => ({ id, mimeType: 'image/png' as const, size: 3 })) });
  const page = await openRuns(t, [run]);
  for (const way of ['Escape', 'close', 'outside']) {
    await page.click(thumbnails(page, '#runEntries')[1]);
    assert.deepEqual(viewed(page), [true, '/api/flows/photos/r1/b', '사진 2'], way);
    assert.equal(page.$('#photoViewImg').alt, '사진 2');
    if (way === 'Escape') await page.key('Escape');
    else {
      if (way === 'outside') page.$('#photoView').dispatchEvent(new page.window.MouseEvent('mousedown', { bubbles: true }));
      await page.click(way === 'close' ? '#photoViewClose' : '#photoView');
    }
    assert.equal(page.$('#photoView').open, false, way);
    hasFocus(page, thumbnails(page, '#runEntries')[1], way);
  }
  await page.click(thumbnails(page, '#runEntries')[0]);
  await page.click('#photoViewImg');
  assert.equal(page.$('#photoView').open, true, 'a click on the picture keeps it');
});

test('the large photo closes only when an outside click also started outside', async (t) => {
  const page = await openRuns(t, talks());
  await page.paste([page.file('a.png')]);
  await page.click('#sayBox [data-photo-open]');
  const press = (target: any) => target.dispatchEvent(new page.window.MouseEvent('mousedown', { bubbles: true }));
  const row = page.$('#photoViewImg').parentElement;
  press(row);
  await page.click(row);
  assert.equal(page.$('#photoView').open, true, 'space beside the picture is inside the viewer');
  press(page.$('#photoViewImg'));
  await page.click('#photoView');
  assert.equal(page.$('#photoView').open, true);
  press(page.$('#photoView'));
  await page.click('#photoView');
  assert.equal(page.$('#photoView').open, false);
});

test('a lost unsent photo keeps its own accessible name after another draw', async () => {
  const page = await openStart();
  await page.paste([page.file('a.png')]);
  const button = page.items()[0].querySelector('[data-photo-open]');
  button.querySelector('img').dispatchEvent(new page.window.Event('error'));
  assert.equal(button.hasAttribute('aria-label'), false);
  await page.paste([page.file('b.png')]);
  assert.equal(page.items()[0].querySelector('[data-photo-open]').hasAttribute('aria-label'), false);
  assert.equal(button.textContent, '사진을 찾지 못함');
});

test('a photo that was not sent yet is shown in the same window', async (t) => {
  const page = await openRuns(t, talks());
  await page.paste([page.file('a.png'), page.file('b.png')]);
  const second = thumbnails(page, '#sayBox')[1];
  await page.click(second.querySelector('img'));
  assert.deepEqual(viewed(page), [true, second.querySelector('img').getAttribute('src'), '사진 2']);
  assert.match(page.$('#photoViewImg').getAttribute('src'), /^blob:/);
  await page.click('#photoViewClose');
  hasFocus(page, second, 'the talk');
  t.mock.timers.reset();

  const start = await openStart();
  await start.paste([start.file('a.png')]);
  await start.click(thumbnails(start, '#startPhotos')[0]);
  assert.deepEqual(viewed(start), [true, thumbnails(start, '#startPhotos')[0].querySelector('img').getAttribute('src'), '사진 1']);
});

test('over the reader Esc closes only the large photo, and nothing behind that takes one', async (t) => {
  const page = await openRuns(t, approvals(), { replies: { '/api/flows/artifacts/r1/plan-v1': () => ({ text: '# Plan' }) } });
  await page.press('#runCards [data-doc]');
  await page.press('#readerFixOpen');
  await page.paste([page.file('a.png')]);
  await page.click('#fixBox [data-photo-open]');
  assert.equal(page.$('#photoView').open, true);
  assert.equal(await page.paste([page.file('b.png')]), false);
  assert.equal(await page.drop([page.file('c.png')]), true);
  assert.equal(page.uploads.length, 1);
  await page.key('Escape');
  assert.deepEqual([page.$('#photoView').open, page.$('#reader').open], [false, true]);
  hasFocus(page, page.$('#fixBox [data-photo-open]'), 'the field for changes');
  await page.key('Escape');
  assert.equal(page.$('#reader').open, false);
});
