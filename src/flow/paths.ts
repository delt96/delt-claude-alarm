import fs from 'node:fs';
import path from 'node:path';

const comparable = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);

function isStrictlyInside(realRoot: string, real: string): boolean {
  const rel = path.relative(comparable(realRoot), comparable(real));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function containedRealPath(root: string, target: string, opts: { mustExist: boolean }): string | null {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(root);
  } catch {
    return null;
  }
  const full = path.resolve(root, target);
  let real: string;
  try {
    real = fs.realpathSync.native(full);
  } catch {
    if (opts.mustExist) return null;
    // Something is there that realpath cannot follow (a dangling link): writing to it would land at the link's target.
    if (fs.lstatSync(full, { throwIfNoEntry: false })) return null;
    try {
      real = path.join(fs.realpathSync.native(path.dirname(full)), path.basename(full));
    } catch {
      return null;
    }
  }
  return isStrictlyInside(realRoot, real) ? real : null;
}

export function resolveVendorPath(root: string, rest: string): string | null {
  let rel: string;
  try {
    rel = decodeURIComponent(rest);
  } catch {
    return null;
  }
  // ':' covers drive-relative paths (C:x) and NTFS alternate data streams (file:stream), which path.isAbsolute misses.
  if (!rel || /[\\\0:]/.test(rel) || path.isAbsolute(rel) || rel.split('/').includes('..')) return null;
  return containedRealPath(root, rel, { mustExist: true });
}
