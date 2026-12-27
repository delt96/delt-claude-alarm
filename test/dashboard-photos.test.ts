import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PRESETS } from '../src/flow/presets.js';
import { session } from './helpers/dashboard.js';
import { openRoutines, sddRun } from './helpers/routines.js';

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
  const pick = async (files: any[]) => {
    const input = page.$('#photoInput');
    let opened = 0;
    input.click = () => { opened += 1; };
    await page.click('#startPhotos [data-photos="add"]');
    assert.equal(opened, 1, 'the file picker is opened');
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    await settle();
  };
  const items = () => [...page.document.querySelectorAll('#startPhotos [data-photo]')] as any[];
  const names = () => items().map((item) => item.querySelector('.ph-name').textContent);
  const notes = () => [...page.document.querySelectorAll('#startPhotos [data-photos="notes"] p')].map((p: any) => p.textContent);
  return {
    ...page, hub, uploads, revoked, file, transfer, paste, drop, pick, items, names, notes, settle,
    count: () => page.text('#startPhotos [data-photos="count"]'),
    canStart: () => !page.$('#startGo').disabled,
    starts: () => page.calls.filter(({ method, url }) => method === 'POST' && url === '/api/flows/runs').map(({ body }) => body),
    remove: (at: number) => page.click(items()[at].querySelector('[data-photo-remove]')),
    retry: (at: number) => page.click(items()[at].querySelector('[data-photo-retry]')),
  };
}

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
  await page.paste([page.file('empty.png', 'image/png', 0), page.file('text.png')]);
  assert.deepEqual([page.names(), page.count(), page.canStart(), page.revoked.length], [[], '', true, 2]);
  assert.deepEqual(page.notes(), ['empty.png', 'text.png'].map((name) => `PNG, JPEG, GIF, WebP만 붙일 수 있습니다. ${name}은 빠졌습니다`));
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
  await page.paste([page.file('b.png')]);
  held.resolve({ status: 201, body: { run: sddRun({ id: 'new1' }) } });
  await page.settle();
  assert.deepEqual(page.state.newRun.photos.map(({ id }: any) => id), ['p2']);
  assert.deepEqual([page.revoked, page.state.newRun.photoNotices], [[sent], []]);
  await page.click('#newButton');
  assert.deepEqual([page.names(), page.notes()], [['사진 1'], []]);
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

test('the buttons of a photo are big enough for a finger on a narrow screen', () => {
  const css = fs.readFileSync(new URL('../src/dashboard/css/photos.css', import.meta.url), 'utf8');
  const narrow = css.slice(css.indexOf('@media (max-width: 720px)'));
  assert.match(narrow, /\.ph-x \{[^}]*width: 44px; height: 44px;/);
  assert.match(narrow, /\[data-photo-retry\] \{[^}]*min-height: 44px;/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgb\(/i, 'colours come from tokens.css');
});
