import { $, keyed, setText } from './dom.js';
import { t } from './i18n.js';
import { refresh } from './render.js';
import { upload, wordsOf } from './request.js';
import { fixPlace, talkPlace } from './run-drafts.js';
import { state } from './state.js';
import { esc } from './text.js';
import { runVisible } from './views.js';

// The same limits as in src/flow/photos.ts.
const PHOTOS_MAX = 10;
const BYTES_MAX = 10 * 1024 * 1024;
const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const CROSS = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>';

const release = ({ url }) => window.URL.revokeObjectURL(url);

// One photo: { key, name, url, file, status: 'sending' | 'ready' | 'failed', id, error }; file is what Retry sends again.
// Where photos are attached. holder() is what keeps photos and photoNotices now, keep() stores a change to it.
export const placeOf = (holder, keep, redraw) => ({
  read: () => holder()?.photos ?? [],
  write: (photos) => keep({ photos }),
  tell: (notices, more) => keep({ photoNotices: more ? [...(holder()?.photoNotices ?? []), ...notices] : notices }),
  redraw,
});

export function startPlace() {
  const { newRun } = state;
  return placeOf(() => newRun, (change) => Object.assign(newRun, change), () => refresh('new'));
}

// The place that is on screen and takes photos now, or null.
export function placeNow() {
  // Nothing behind the large view takes anything.
  if (!state.canAttachPhotos || $('#photoView').open) return null;
  const fix = $('#fixBox');
  const page = state.reader?.pages.at(-1);
  // Nothing behind the reader takes anything.
  if (page) return !fix.hidden && $('#readerFix').contains(fix) ? fixPlace(page.runId) : null;
  if (state.railOpen) return null;
  if (state.view === 'run') {
    if (!runVisible(state.selectedRun)) return null;
    if (!fix.hidden) return fixPlace(state.selectedRun);
    return $('#sayBox').hidden ? null : talkPlace(state.selectedRun);
  }
  return state.view === 'new' && !$('#newRoutine').hidden ? startPlace() : null;
}

export const photosReady = (photos) => photos.every(({ status }) => status === 'ready');
export const idsOf = (photos) => photos.map(({ id }) => id);

export function withoutSent(now, sentIds) {
  return now.filter((photo) => {
    const sent = sentIds.includes(photo.id);
    if (sent) release(photo);
    return !sent;
  });
}

export const unsentNote = (text) => t(text ? 'dock.unsent' : 'photo.unsent');

// The answer may come when the place shows something else, or after the photo was taken off.
async function send(place, { key, file }) {
  const answer = await upload('/api/flows/photos', file);
  const photos = place.read();
  const photo = photos.find((other) => other.key === key);
  if (!photo) return;
  if (answer.status === 400) {
    // The hub refuses the file itself, so sending it again cannot help.
    release(photo);
    place.write(photos.filter((other) => other !== photo));
    place.tell([{ key: file.size > BYTES_MAX ? 'photo.tooBig' : 'photo.type', params: { name: photo.name } }], true);
  } else {
    const change = answer.error ? { status: 'failed', error: answer.error } : { status: 'ready', id: answer.id };
    place.write(photos.map((other) => (other === photo ? { ...photo, ...change } : other)));
  }
  place.redraw();
}

// A dropped folder is a File too: in Chrome on Windows it has a size of 0, elsewhere it cannot be read.
async function refusalOf(file) {
  if (!file.size || (file.type && !TYPES.includes(file.type))) return 'photo.type';
  if (file.size > BYTES_MAX) return 'photo.tooBig';
  try {
    await file.slice(0, 1).arrayBuffer();
    return null;
  } catch {
    return 'photo.type';
  }
}

let pendingAttachments = Promise.resolve();

export function addPhotos(place, files) {
  const checked = Promise.all(files.map(async (file) => [file, await refusalOf(file)]));
  pendingAttachments = pendingAttachments.then(async () => attachPhotos(place, await checked)).catch(console.error);
}

function attachPhotos(place, checked) {
  const before = place.read();
  const added = [];
  const notices = [];
  for (const [file, refusal] of checked) {
    const refused = refusal ?? (before.length + added.length >= PHOTOS_MAX ? 'photo.tooMany' : null);
    if (refused) notices.push({ key: refused, params: { name: file.name } });
    else added.push({ key: ++state.lastPhoto, name: file.name, url: window.URL.createObjectURL(file), file, status: 'sending', id: null, error: null });
  }
  place.write([...before, ...added]);
  place.tell(notices);
  place.redraw();
  for (const photo of added) void send(place, photo);
}

function removePhoto(place, key) {
  const photos = place.read();
  const photo = photos.find((other) => other.key === key);
  if (!photo) return;
  release(photo);
  place.write(photos.filter((other) => other !== photo));
  place.redraw();
}

function retryPhoto(place, key) {
  const photos = place.read();
  const photo = photos.find((other) => other.key === key);
  if (photo?.status !== 'failed') return;
  const again = { ...photo, status: 'sending', error: null };
  place.write(photos.map((other) => (other === photo ? again : other)));
  place.redraw();
  void send(place, again);
}

// For the click listener of the element that drawPhotos() draws into.
export function takePhotoClick(event, place) {
  const root = event.currentTarget;
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.photos === 'add') {
    state.photoPicker = place;
    $('#photoInput').click();
    return;
  }
  const item = button.closest('[data-photo]');
  if (!item) return;
  const key = Number(item.dataset.photo);
  const list = item.parentNode;
  const at = [...list.children].indexOf(item);
  if (button.matches('[data-photo-remove]')) removePhoto(place, key);
  else if (button.matches('[data-photo-retry]')) retryPhoto(place, key);
  else return;
  // The pressed button is gone or hidden.
  const next = list.children[Math.min(at, list.children.length - 1)];
  (next?.querySelector('[data-photo-remove]') ?? root.querySelector('[data-photos="add"]'))?.focus();
}

// What changes with the number and the upload is not in the markup, so that a button keeps the focus.
const itemHtml = ({ key, url }) => `<li class="ph" data-photo="${key}"><button class="ph-pic" type="button" data-photo-open><img src="${esc(url)}" alt="" draggable="false"></button><button class="ph-x" type="button" data-photo-remove><span>${CROSS}</span></button><span class="ph-name"></span><span class="ph-state" role="status"></span><button class="txt" type="button" data-photo-retry></button></li>`;

function drawItem(item, { status, error }, n) {
  item.dataset.status = status;
  setText(item.querySelector('.ph-name'), t('photo.name', { n }));
  const open = item.querySelector('[data-photo-open]');
  if (open.querySelector('img')) open.setAttribute('aria-label', t('photo.open', { n }));
  const remove = item.querySelector('[data-photo-remove]');
  remove.title = t('photo.remove', { n });
  remove.setAttribute('aria-label', t('photo.remove', { n }));
  setText(item.querySelector('.ph-state'), status === 'sending' ? t('photo.sending') : status === 'failed' ? wordsOf(error) : '');
  const retry = item.querySelector('[data-photo-retry]');
  retry.hidden = status !== 'failed';
  setText(retry, t('photo.again'));
}

// root holds [data-photos="list" | "add" | "count" | "notes"].
export function drawPhotos(root, photos, { notices = [] } = {}) {
  const part = (name) => root.querySelector(`[data-photos="${name}"]`);
  const list = part('list');
  keyed(list, photos, { key: ({ key }) => key, html: itemHtml });
  [...list.children].forEach((item, at) => drawItem(item, photos[at], at + 1));
  part('add').hidden = !state.canAttachPhotos;
  setText(part('count'), photos.length ? t('photo.count', { n: photos.length }) : '');
  // An empty one would still take a gap in the row of buttons.
  part('count').hidden = !photos.length;
  keyed(part('notes'), notices.map((notice, at) => ({ ...notice, at })), {
    key: ({ at, key, params }) => `${at} ${key} ${params.name}`, html: ({ key, params }) => `<p>${esc(t(key, params))}</p>`,
  });
}

function openView(button) {
  const picture = button.querySelector('img');
  // A photo that could not be read has nothing to show.
  if (!picture) return;
  const name = button.closest('[data-photo]').querySelector('.ph-name').textContent;
  setText($('#photoViewName'), name);
  Object.assign($('#photoViewImg'), { src: picture.getAttribute('src'), alt: name });
  $('#photoView').showModal();
}

// The line of the thumbnail can have been drawn anew meanwhile, so the button is found by its picture.
function backToThumbnail() {
  const src = $('#photoViewImg').getAttribute('src');
  const picture = [...document.querySelectorAll('[data-photo-open] img')].find((img) => img.getAttribute('src') === src);
  picture?.closest('button').focus({ preventScroll: true });
}

function initView() {
  const view = $('#photoView');
  document.addEventListener('click', ({ target }) => {
    const button = target.closest?.('[data-photo-open]');
    if (button) openView(button);
  });
  // Ahead of the reader, which takes Esc for itself also while this window lies over it.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.isComposing || !view.open) return;
    event.preventDefault();
    event.stopPropagation();
    view.close();
  }, true);
  view.addEventListener('mousedown', ({ target }) => { state.photoViewPressedOutside = target === view; });
  view.addEventListener('click', ({ target }) => {
    if (target === view && state.photoViewPressedOutside) view.close();
    state.photoViewPressedOutside = false;
  });
  view.addEventListener('close', backToThumbnail);
  $('#photoViewClose').addEventListener('click', () => view.close());
}

const hasFiles = ({ dataTransfer }) => dataTransfer?.types.includes('Files') === true;
const TEXT_FIELDS = 'textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="file"])';

export function initPhotos({ placeNow: where }) {
  initView();
  document.addEventListener('paste', (event) => {
    const data = event.clipboardData;
    const files = [...(data?.files ?? [])];
    // composer.js has taken it already when it is for a session.
    if (!files.length || event.defaultPrevented) return;
    // Cells of a sheet and text of a document come with a picture of themselves: they are meant as text.
    if (event.target.matches?.(TEXT_FIELDS) && data.types.includes('text/plain')) return;
    const place = where();
    if (!place) return;
    event.preventDefault();
    addPhotos(place, files);
  });
  // Without this the browser leaves the page and opens the file, also where it can't be attached.
  document.addEventListener('dragover', (event) => {
    if (hasFiles(event)) event.preventDefault();
  });
  document.addEventListener('drop', (event) => {
    if (!hasFiles(event) || event.defaultPrevented) return;
    event.preventDefault();
    const place = where();
    if (place) addPhotos(place, [...event.dataTransfer.files]);
  });
  document.addEventListener('change', ({ target }) => {
    if (target.id !== 'photoInput') return;
    addPhotos(state.photoPicker, [...target.files]);
    // The same file can be picked again.
    target.value = '';
  });
  // An error of an image does not bubble.
  document.addEventListener('error', ({ target }) => {
    if (!target.matches?.('.ph-pic img')) return;
    // The button is then named by what it says.
    target.parentNode.removeAttribute('aria-label');
    target.replaceWith(Object.assign(document.createElement('span'), { className: 'ph-gone', textContent: t('photo.gone') }));
  }, true);
}
