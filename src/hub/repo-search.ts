import fs from 'node:fs';
import path from 'node:path';

const LEVELS = 2;
const MAX_LISTED = 100;
const LIMITS = { folders: 2000, ms: 3000 };

export interface FoundRepositories {
  /** `name` is the path relative to the searched folder. */
  repos: Array<{ path: string; name: string }>;
  /** Why the list may not be complete */
  note?: string;
}

async function gitEntry(folder: string): Promise<'folder' | 'none' | 'other'> {
  try {
    return (await fs.promises.lstat(path.join(folder, '.git'))).isDirectory() ? 'folder' : 'other';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'other';
  }
}

export async function findRepositories(parent: string, limits = LIMITS): Promise<FoundRepositories> {
  const end = Date.now() + limits.ms;
  // Git reports real paths, and the settings screen recognizes a repository that got registered by its path.
  const root = await fs.promises.realpath(parent).catch(() => path.resolve(parent));
  const names: string[] = [];
  let checked = 0;
  let cut = false;
  let level = [''];
  for (let depth = 0; depth < LEVELS; depth++) {
    const next: string[] = [];
    for (const folder of level) {
      if (cut) break;
      try {
        for await (const entry of await fs.promises.opendir(path.join(root, folder))) {
          cut = Date.now() > end;
          if (cut) break;
          // isDirectory() is false for symbolic links and junctions.
          if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
          cut = checked === limits.folders;
          if (cut) break;
          checked++;
          const name = path.join(folder, entry.name);
          const git = await gitEntry(path.join(root, name));
          if (git === 'folder') names.push(name);
          // A .git file marks a linked worktree or a submodule, which is neither listed nor searched.
          else if (git === 'none') next.push(name);
        }
      } catch {
        // An unreadable folder is skipped.
      }
    }
    level = next;
  }
  names.sort((a, b) => a.localeCompare(b, 'en'));
  const note = names.length > MAX_LISTED ? `Only the first ${MAX_LISTED} are listed.`
    : cut ? 'The search stopped early, so some may be missing.' : undefined;
  return { repos: names.slice(0, MAX_LISTED).map((name) => ({ path: path.join(root, name), name })), note };
}
