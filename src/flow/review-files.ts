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

/**
 * Whole diffs as files, one per repository, for reviewers whose calls cannot run Git. The folder is theirs alone: what a hub that
 * died left in it is replaced. It throws rather than leave some of the files out.
 */
export async function writeReviewFiles(wt: Pick<WorktreeOps, 'writeDiff'>, folder: string, changes: ReviewChange[]): Promise<ReviewFiles> {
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
    for (const { repoId, worktree, from, to } of changes) {
      at = `저장소 ${repoId}: `;
      files[repoId] = path.join(folder, `${repoId}.diff`);
      await wt.writeDiff(worktree, files[repoId], from, to);
    }
  } catch (err) {
    await remove();
    throw new Error(`${at}리뷰용 변경 파일을 만들지 못함: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { folder, files, remove };
}
