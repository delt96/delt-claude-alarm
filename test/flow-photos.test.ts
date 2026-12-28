import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowError } from '../src/flow/errors.js';
import { PHOTO_BYTES_MAX, PHOTOS_MAX, PhotoStore, photosOf, photosSection, photoTypeOf } from '../src/flow/photos.js';
import type { FlowRun, Photo } from '../src/flow/types.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]);
const GIF = Buffer.from('GIF89a-rest', 'latin1');
const riff = (form: string) => Buffer.concat([Buffer.from('RIFF'), Buffer.from([0xff, 0, 0x80, 0]), Buffer.from(form), Buffer.from('VP8 ')]);
const WEBP = riff('WEBP');
const DAY = 24 * 60 * 60 * 1000;

function setup(t: TestContext, deps: { now?: () => number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-photos-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'photos');
  let next = 0;
  const store = new PhotoStore(dir, { newId: () => `p${++next}`, ...deps });
  const names = (folder: string): string[] => {
    try {
      return fs.readdirSync(path.join(dir, folder)).sort();
    } catch {
      return [];
    }
  };
  return { root, dir, store, names };
}

const refused = (pattern: RegExp = /./) => (err: unknown): boolean => {
  assert.ok(err instanceof FlowError, String(err));
  assert.equal(err.code, 'bad_request');
  assert.match(err.message, pattern);
  return true;
};

const runWith = (extra: Partial<FlowRun>): FlowRun => ({ id: 'run', chat: [], decisions: [], ...extra }) as unknown as FlowRun;

test('photoTypeOf goes by the first bytes', () => {
  assert.equal(photoTypeOf(PNG), 'image/png');
  assert.equal(photoTypeOf(JPEG), 'image/jpeg');
  assert.equal(photoTypeOf(GIF), 'image/gif');
  assert.equal(photoTypeOf(Buffer.from('GIF87a')), 'image/gif');
  assert.equal(photoTypeOf(WEBP), 'image/webp');
  for (const other of [
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('%PDF-1.7'), Buffer.alloc(0), riff('WAVE'),
    PNG.subarray(0, 7), Buffer.from('GIF88a'), Buffer.from('RIFF'), Buffer.concat([Buffer.from(' '), PNG]),
  ]) assert.equal(photoTypeOf(other), null, other.toString('latin1'));
});

test('save keeps the bytes in pending under the extension of their format', (t) => {
  const { store, dir, names } = setup(t);
  assert.deepEqual([PNG, JPEG, GIF, WEBP].map((bytes) => store.save(bytes)), [
    { id: 'p1', mimeType: 'image/png', size: PNG.length },
    { id: 'p2', mimeType: 'image/jpeg', size: JPEG.length },
    { id: 'p3', mimeType: 'image/gif', size: GIF.length },
    { id: 'p4', mimeType: 'image/webp', size: WEBP.length },
  ]);
  assert.deepEqual(names('pending'), ['p1.png', 'p2.jpg', 'p3.gif', 'p4.webp']);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'pending', 'p1.png')), PNG);
});

test('save refuses other formats and more than 10MB without leaving a file', (t) => {
  const { store, names } = setup(t);
  const big = Buffer.alloc(PHOTO_BYTES_MAX + 1);
  PNG.copy(big);
  assert.throws(() => store.save(Buffer.from('%PDF-1.7')), refused(/PNG/));
  assert.throws(() => store.save(Buffer.alloc(0)), refused());
  assert.throws(() => store.save(big), refused(/10MB/));
  assert.deepEqual(names('pending'), []);
  assert.equal(store.save(big.subarray(0, PHOTO_BYTES_MAX)).size, PHOTO_BYTES_MAX);
  assert.equal(names('pending').length, 1);
});

test('without newId every photo gets its own id', (t) => {
  const store = new PhotoStore(setup(t).dir);
  const ids = [store.save(PNG).id, store.save(PNG).id];
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(store.pending(ids).map(({ id }) => id), ids);
});

test('pending gives the photos in the order of the ids', (t) => {
  const { store } = setup(t);
  const [a, b, c] = [PNG, JPEG, WEBP].map((bytes) => store.save(bytes));
  assert.deepEqual(store.pending(['p3', 'p1', 'p2']), [c, a, b]);
  assert.deepEqual(store.pending([]), []);
  assert.deepEqual(store.pending(undefined), []);
});

test('pending refuses too many, repeated, unknown and unsafe ids', (t) => {
  const { store, root } = setup(t);
  const ids = Array.from({ length: PHOTOS_MAX + 1 }, () => store.save(PNG).id);
  assert.equal(store.pending(ids.slice(1)).length, PHOTOS_MAX);
  assert.throws(() => store.pending(ids), refused(/10장/));
  assert.throws(() => store.pending(['p1', 'p1']), refused());
  assert.throws(() => store.pending(['p1', 'gone']), refused(/사진을 다시 붙여야 함/));
  fs.writeFileSync(path.join(root, 'photos', 'x.png'), PNG);
  for (const value of [[1], [null], [{ id: 'p1' }], ['../x'], [''], 'p1', null, { 0: 'p1' }]) {
    assert.throws(() => store.pending(value), refused(), JSON.stringify(value));
  }
});

test('pending reads the format and size from the file again', (t) => {
  const { store, dir } = setup(t);
  store.save(PNG);
  store.save(PNG);
  fs.writeFileSync(path.join(dir, 'pending', 'p1.png'), Buffer.concat([PNG, PNG]));
  assert.deepEqual(store.pending(['p1']), [{ id: 'p1', mimeType: 'image/png', size: PNG.length * 2 }]);
  fs.writeFileSync(path.join(dir, 'pending', 'p2.png'), 'text');
  assert.throws(() => store.pending(['p2']), refused(/사진을 다시 붙여야 함/));
});

test('copy puts the photos in the folder of the run and leaves pending alone', (t) => {
  const { store, dir, names } = setup(t);
  const photos = [store.save(PNG), store.save(JPEG)];
  store.copy('run', photos);
  assert.deepEqual(names('run'), ['p1.png', 'p2.jpg']);
  assert.deepEqual(names('pending'), ['p1.png', 'p2.jpg']);
  assert.equal(store.folder('run'), path.join(dir, 'run'));
  assert.equal(store.file('run', photos[1]), path.join(dir, 'run', 'p2.jpg'));
  assert.deepEqual(fs.readFileSync(store.file('run', photos[1])), JPEG);
  store.copy('empty', []);
  assert.equal(fs.existsSync(store.folder('empty')), false);
});

test('copy takes back what it copied when a pending file is gone', (t) => {
  const { store, dir, names } = setup(t);
  const photos = [store.save(PNG), store.save(JPEG)];
  fs.rmSync(path.join(dir, 'pending', 'p2.jpg'));
  assert.throws(() => store.copy('run', photos), refused(/사진을 다시 붙여야 함/));
  assert.deepEqual(names('run'), []);
  assert.deepEqual(names('pending'), ['p1.png']);
});

test('a failed copy keeps what the run already had', (t) => {
  const { store, dir, names } = setup(t);
  const [sent, fresh, gone] = [store.save(PNG), store.save(GIF), store.save(JPEG)];
  store.copy('run', [sent]);
  fs.rmSync(path.join(dir, 'pending', 'p3.jpg'));
  assert.throws(() => store.copy('run', [sent, fresh, gone]), refused());
  assert.deepEqual(names('run'), ['p1.png']);
});

test('dropCopies and dropPending remove only the given photos and never throw', (t) => {
  const { store, names } = setup(t);
  const [a, b] = [store.save(PNG), store.save(JPEG)];
  store.copy('run', [a, b]);
  store.dropCopies('run', [b]);
  assert.deepEqual(names('run'), ['p1.png']);
  assert.deepEqual(names('pending'), ['p1.png', 'p2.jpg']);
  store.dropPending([a]);
  store.dropPending([a, { ...b, id: '../run/p1' }]);
  store.dropCopies('run', [b]);
  assert.deepEqual(names('pending'), ['p2.jpg']);
  assert.deepEqual(names('run'), ['p1.png']);
});

test('an id that leaves the folder never becomes a path', (t) => {
  const { store } = setup(t);
  const photo = store.save(PNG);
  for (const runId of ['../run', '..', '', 'pending']) {
    assert.throws(() => store.folder(runId), refused(), runId);
    assert.throws(() => store.file(runId, photo), refused(), runId);
    assert.throws(() => store.copy(runId, [photo]), refused(), runId);
  }
  assert.throws(() => store.file('run', { ...photo, id: '../p1' }), refused());
});

test('photosOf lists the request, the chat and the decisions; missing names those without a file', (t) => {
  const { store } = setup(t);
  const [asked, said, rejected] = [store.save(PNG), store.save(JPEG), store.save(GIF)];
  const run = runWith({
    instructionPhotos: [asked],
    chat: [{ nodeId: 'n', role: 'user', text: '', at: 2, attemptId: 'a', photos: [said] }, { nodeId: 'n', role: 'ai', text: 'ok', at: 3, attemptId: 'a' }],
    decisions: [{ nodeId: 'n', visit: 1, action: 'reject', active: false, at: 1, photos: [rejected], artifactId: 'doc' }],
  });
  assert.deepEqual(photosOf(run), [asked, said, rejected]);
  assert.deepEqual(photosOf(runWith({})), []);
  assert.deepEqual(store.missing(run), [asked, said, rejected]);
  store.copy('run', [asked, said, rejected]);
  assert.deepEqual(store.missing(run), []);
  fs.rmSync(store.file('run', said));
  assert.deepEqual(store.missing(run), [said]);
});

test('sweep removes pending photos older than 24 hours and nothing of a run', (t) => {
  let now = Date.now();
  const { store, dir, names } = setup(t, { now: () => now });
  store.sweep();
  const photos: Photo[] = [store.save(PNG), store.save(PNG)];
  store.copy('run', photos);
  const at = (file: string, ms: number) => fs.utimesSync(path.join(dir, file), new Date(ms), new Date(ms));
  at('pending/p1.png', now - DAY - 1000);
  at('pending/p2.png', now - DAY + 60_000);
  at('run/p1.png', now - 9 * DAY);
  store.sweep();
  assert.deepEqual(names('pending'), ['p2.png']);
  assert.deepEqual(names('run'), ['p1.png', 'p2.png']);
  now += 2 * DAY;
  store.sweep();
  assert.deepEqual(names('pending'), []);
  assert.deepEqual(names('run'), ['p1.png', 'p2.png']);
});

const INTRO = [
  '# 붙인 사진',
  '사용자가 붙인 사진이다. 맡은 일과 관련된 사진은 시작하기 전에 파일을 연다. 열지 못한 사진이 있으면 내용을 짐작하지 않는다. 그 사실을 글로 답하면 답에, 문서를 쓰면 "확인하지 못한 것"에, 리뷰면 지적으로, 정해진 JSON으로 답하면 이유 칸에 적는다.',
].join('\n');
const photo = (id: string): Photo => ({ id, mimeType: 'image/png', size: 1 });
const fileOf = ({ id }: Photo) => `/p/${id}.png`;
const talked = () => runWith({
  instruction: '\n## 화면을 고쳐 줘\n둘째 줄',
  instructionPhotos: [photo('a'), photo('b')],
  definition: { nodes: [{ id: 'chat', label: '설계 대화' }, { id: 'approve', label: '승인' }] },
  artifacts: [{ id: 'doc1', nodeId: 'plan', version: 2, kind: 'plan' }],
  chat: [
    { nodeId: 'chat', role: 'user', text: '', at: 30, attemptId: '', photos: [photo('c')] },
    { nodeId: 'chat', role: 'ai', text: '답', at: 31, attemptId: 'x' },
    { nodeId: 'chat', role: 'user', text: '글만', at: 32, attemptId: '' },
    { nodeId: 'chat', role: 'user', text: `${'가'.repeat(90)}\n다음`, at: 50, attemptId: '', photos: [photo('e')] },
  ],
  decisions: [
    { nodeId: 'approve', visit: 1, action: 'reject', comment: '- 버튼 색', artifactId: 'doc1', active: false, at: 20, photos: [photo('d')] },
    { nodeId: 'approve', visit: 2, action: 'reject', comment: '다시', artifactId: 'doc1', active: true, at: 40, photos: [photo('f')] },
    { nodeId: 'approve', visit: 3, action: 'reject', comment: '없는 문서', artifactId: 'gone', active: true, at: 60, photos: [photo('g')] },
  ],
} as unknown as Partial<FlowRun>);

test('photosSection lists the request first and then each message with photos in the order of time', () => {
  assert.equal(photosSection(talked(), fileOf), [
    INTRO,
    '## 요청: 화면을 고쳐 줘\n- 사진 1: /p/a.png\n- 사진 2: /p/b.png',
    '## plan v2의 이전 고칠 점: - 버튼 색\n- 사진 1: /p/d.png',
    '## 설계 대화의 대화: (사진만 보냄)\n- 사진 1: /p/c.png',
    '## plan v2의 고칠 점: 다시\n- 사진 1: /p/f.png',
    `## 설계 대화의 대화: ${'가'.repeat(80)}\n- 사진 1: /p/e.png`,
    '## 승인의 고칠 점: 없는 문서\n- 사진 1: /p/g.png',
  ].join('\n\n'));
});

test('photosSection is empty without a photo, gives one message by its time, and marks a file that is gone', () => {
  assert.equal(photosSection(runWith({ instruction: '할 일' }), fileOf), '');
  const run = talked();
  assert.equal(photosSection(run, fileOf, { at: 30 }), `${INTRO}\n\n## 설계 대화의 대화: (사진만 보냄)\n- 사진 1: /p/c.png`);
  assert.equal(photosSection(run, fileOf, { at: 32 }), '');
  assert.match(photosSection(run, fileOf, { exists: (file) => file !== '/p/b.png' }), /- 사진 1: \/p\/a\.png\n- 사진 2: \/p\/b\.png \(파일이 없음\)\n/);
});
