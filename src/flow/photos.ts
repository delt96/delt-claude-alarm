import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSafeId } from '../shared/control-protocol.js';
import { isRecord } from '../shared/usage-limits.js';
import { stepName } from './definition.js';
import { FlowError } from './errors.js';
import { isBlank, trimBlank } from './text.js';
import type { FlowRun, Photo, PhotoType } from './types.js';

export const PHOTOS_MAX = 10;
export const PHOTO_BYTES_MAX = 10 * 1024 * 1024;

const PHOTOS_ONLY = '(사진만 보냄)';
const HEAD_MAX = 80;
const INTRO = [
  '# 붙인 사진',
  '사용자가 붙인 사진이다. 맡은 일과 관련된 사진은 시작하기 전에 파일을 연다. 열지 못한 사진이 있으면 내용을 짐작하지 않는다. 그 사실을 글로 답하면 답에, 문서를 쓰면 "확인하지 못한 것"에, 리뷰면 지적으로, 정해진 JSON으로 답하면 이유 칸에 적는다.',
].join('\n');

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

// A chat message may be photos only; a brief never shows it as nothing.
export const messageText = (text: string): string => text || PHOTOS_ONLY;

// The line titleOf in card.ts picks, cut shorter.
function firstLineOf(text: string): string {
  const line = text.split('\n').map((row) => trimBlank(row.replace(/^[#\s]+/, ''))).find((row) => !isBlank(row)) ?? '';
  return line.slice(0, HEAD_MAX).replace(/[\uD800-\uDBFF]$/, '');
}

// '' when there is no photo. at: only the message of the chat, or the answer, sent at that time.
export function photosSection(run: FlowRun, fileOf: (photo: Photo) => string, { at, exists }: { at?: number; exists?: (file: string) => boolean } = {}): string {
  const group = (heading: string, text: string, photos: Photo[]) => [
    `## ${heading}: ${messageText(firstLineOf(text))}`,
    ...photos.map((photo, i) => {
      const file = fileOf(photo);
      return `- 사진 ${i + 1}: ${file}${exists?.(file) === false ? ' (파일이 없음)' : ''}`;
    }),
  ].join('\n');
  const stepOf = (nodeId: string) => {
    const node = run.definition.nodes.find(({ id }) => id === nodeId);
    return node ? stepName(node) : nodeId;
  };
  const request = at === undefined && run.instructionPhotos?.length ? [group('요청', run.instruction, run.instructionPhotos)] : [];
  const messages = run.chat.flatMap((message) => {
    if (!message.photos?.length || (at !== undefined && message.at !== at)) return [];
    return [{ at: message.at, text: group(`${stepOf(message.nodeId)}의 대화`, message.text, message.photos) }];
  });
  const fixes = run.decisions.flatMap((decision) => {
    if (!decision.photos?.length || (at !== undefined && decision.at !== at)) return [];
    const document = run.artifacts.find(({ id }) => id === decision.artifactId);
    // Named as the briefs name it among the earlier documents.
    const about = document ? `${document.kind === 'prior' ? 'prior' : document.nodeId} v${document.version}` : stepOf(decision.nodeId);
    const heading = `${about}의 ${decision.active ? '' : '이전 '}${decision.action === 'job_answer' ? '물음에 대한 답' : '고칠 점'}`;
    return [{ at: decision.at, text: group(heading, decision.comment ?? '', decision.photos) }];
  });
  const groups = [...request, ...[...messages, ...fixes].sort((a, b) => a.at - b.at).map(({ text }) => text)];
  return groups.length === 0 ? '' : [INTRO, ...groups].join('\n\n');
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
