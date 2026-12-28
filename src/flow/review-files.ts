import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../shared/logger.js';
import type { WorktreeOps } from './worktree.js';

// Without to, the change runs to the working files of the worktree.
export type ReviewChange = { repoId: string; worktree: string; from: string; to?: string };

export type ReviewFiles = {
  folder: string;
  files: Record<string, string>; // Keyed by repository id.
  remove(): Promise<void>;
};

const clear = (folder: string) => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

type FileToMake = { repoId: string; make(file: string): Promise<void> };

/**
 * One file per repository, for reviewers whose calls cannot run Git. The folder is theirs alone: what a hub that died left in it is
 * replaced. It throws rather than leave some of the files out.
 */
async function makeFiles(folder: string, wanted: FileToMake[]): Promise<ReviewFiles> {
  const remove = async () => {
    try {
      await clear(folder);
    } catch (err) {
      logger.warn(`flow could not delete the review files in ${folder}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const files: Record<string, string> = {};
  let at = '';
  try {
    await clear(folder);
    await fs.promises.mkdir(folder, { recursive: true });
    for (const { repoId, make } of wanted) {
      at = `저장소 ${repoId}: `;
      files[repoId] = path.join(folder, `${repoId}.diff`);
      await make(files[repoId]);
    }
  } catch (err) {
    await remove();
    throw new Error(`${at}리뷰용 변경 파일을 만들지 못함: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { folder, files, remove };
}

/** The whole diff of each repository */
export function writeReviewFiles(wt: Pick<WorktreeOps, 'writeDiff'>, folder: string, changes: ReviewChange[]): Promise<ReviewFiles> {
  return makeFiles(folder, changes.map(({ repoId, worktree, from, to }) => ({ repoId, make: (file) => wt.writeDiff(worktree, file, from, to) })));
}

export function writeReviewTexts(folder: string, texts: Array<{ repoId: string; text: string }>): Promise<ReviewFiles> {
  return makeFiles(folder, texts.map(({ repoId, text }) => ({ repoId, make: (file) => fs.promises.writeFile(file, text) })));
}
