import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSafeId } from '../shared/control-protocol.js';
import { isRecord } from '../shared/usage-limits.js';
import { FlowError } from './errors.js';
import type { FlowRun, Photo, PhotoType } from './types.js';

export const PHOTOS_MAX = 10;
export const PHOTO_BYTES_MAX = 10 * 1024 * 1024;

const PENDING = 'pending';
const PENDING_MS = 24 * 60 * 60 * 1000;
const HEAD_BYTES = 12;
const EXTENSIONS: Record<PhotoType, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff]);

const bad = (message: string) => new FlowError('bad_request', message);
const gone = () => bad('붙인 사진을 찾지 못함. 사진을 다시 붙여야 함');
const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

export function photoTypeOf(bytes: Buffer): PhotoType | null {
  const startsWith = (head: Buffer) => bytes.subarray(0, head.length).equals(head);
  const text = (from: number, to: number) => bytes.toString('latin1', from, to);
  if (startsWith(PNG_HEAD)) return 'image/png';
  if (startsWith(JPEG_HEAD)) return 'image/jpeg';
  if (text(0, 6) === 'GIF87a' || text(0, 6) === 'GIF89a') return 'image/gif';
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export const isPhotoList = (photos: unknown): photos is Photo[] => Array.isArray(photos) && photos.every((photo) => isRecord(photo)
  && isSafeId(photo.id) && typeof photo.mimeType === 'string' && Object.hasOwn(EXTENSIONS, photo.mimeType) && Number.isSafeInteger(photo.size));

export function photosOf(run: FlowRun): Photo[] {
  return [run.instructionPhotos, ...run.chat.map(({ photos }) => photos), ...run.decisions.map(({ photos }) => photos)].flatMap((photos) => photos ?? []);
}

function headOf(file: string): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    return head.subarray(0, fs.readSync(fd, head, 0, HEAD_BYTES, 0));
  } finally {
    fs.closeSync(fd);
  }
}

function tryRemove(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch { /* A copy left behind does no harm, and the caller's own error must not be hidden. */ }
}

export class PhotoStore {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly dir: string, deps: { now?: () => number; newId?: () => string } = {}) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  save(bytes: Buffer): Photo {
    if (bytes.length > PHOTO_BYTES_MAX) throw bad('사진은 한 장에 10MB까지 붙일 수 있음');
    const mimeType = photoTypeOf(bytes);
    if (!mimeType) throw bad('PNG, JPEG, GIF, WebP 사진만 붙일 수 있음');
    const photo: Photo = { id: this.newId(), mimeType, size: bytes.length };
    const file = this.pendingFile(photo);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(file, bytes);
    } catch (err) {
      tryRemove(file);
      throw err;
    }
    return photo;
  }

  pending(ids: unknown): Photo[] {
    if (ids === undefined) return [];
    if (!Array.isArray(ids) || !ids.every(isSafeId)) throw bad('사진 목록이 올바르지 않음');
    if (ids.length > PHOTOS_MAX) throw bad(`사진은 한 번에 ${PHOTOS_MAX}장까지 붙일 수 있음`);
    if (new Set(ids).size !== ids.length) throw bad('같은 사진이 두 번 들어 있음');
    if (ids.length === 0) return [];
    // Names are compared with the listing because Windows would open the same file for an id in another case.
    const names = new Set(this.pendingNames());
    return ids.map((id) => this.readPending(id, names));
  }

  copy(runId: string, photos: Photo[]): void {
    const folder = this.folder(runId);
    if (photos.length === 0) return;
    fs.mkdirSync(folder, { recursive: true });
    const added: Photo[] = [];
    try {
      for (const photo of photos) {
        const target = this.file(runId, photo);
        // A copy that was already there belongs to an earlier message, so a failure must not remove it.
        if (!fs.existsSync(target)) added.push(photo);
        fs.copyFileSync(this.pendingFile(photo), target);
      }
    } catch (err) {
      this.dropCopies(runId, added);
      throw isMissing(err) ? gone() : err;
    }
  }

  dropCopies(runId: string, photos: Photo[]): void {
    const folder = this.folder(runId);
    for (const photo of photos) tryRemove(this.file(runId, photo));
    try {
      fs.rmdirSync(folder);
    } catch { /* It still holds other photos, or was never made. */ }
  }

  dropPending(photos: Photo[]): void {
    for (const photo of photos) {
      try {
        fs.rmSync(this.pendingFile(photo), { force: true });
      } catch { /* The message is already sent; sweep() takes what stays. */ }
    }
  }

  folder(runId: string): string {
    if (!isSafeId(runId) || runId.toLowerCase() === PENDING) throw bad('실행 id가 올바르지 않음');
    return path.join(this.dir, runId);
  }

  file(runId: string, photo: Photo): string {
    return path.join(this.folder(runId), this.nameOf(photo));
  }

  missing(run: FlowRun): Photo[] {
    return photosOf(run).filter((photo) => !fs.existsSync(this.file(run.id, photo)));
  }

  sweep(): void {
    try {
      for (const name of this.pendingNames()) {
        const file = path.join(this.dir, PENDING, name);
        try {
          if (this.now() - fs.statSync(file).mtimeMs > PENDING_MS) fs.rmSync(file, { force: true });
        } catch { /* The next sweep tries again. */ }
      }
    } catch { /* An unreadable folder must not stop the hub or an upload. */ }
  }

  private nameOf({ id, mimeType }: Photo): string {
    if (!isSafeId(id)) throw bad('사진 id가 올바르지 않음');
    return `${id}.${EXTENSIONS[mimeType]}`;
  }

  private pendingFile(photo: Photo): string {
    return path.join(this.dir, PENDING, this.nameOf(photo));
  }

  private pendingNames(): string[] {
    try {
      return fs.readdirSync(path.join(this.dir, PENDING));
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
  }

  private readPending(id: string, names: Set<string>): Photo {
    const name = Object.values(EXTENSIONS).map((ext) => `${id}.${ext}`).find((candidate) => names.has(candidate));
    if (!name) throw gone();
    const file = path.join(this.dir, PENDING, name);
    try {
      const mimeType = photoTypeOf(headOf(file));
      const photo = mimeType && { id, mimeType, size: fs.statSync(file).size };
      if (photo && this.nameOf(photo) === name) return photo;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    throw gone();
  }
}
