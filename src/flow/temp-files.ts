import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../shared/logger.js';
import type { WorktreeOps } from './worktree.js';

// Guards on the user's machine refuse a whole command whose rm they cannot work out, and the file then ends up in the commit.
export const TEMP_FILES_RULE = [
  '# 임시 파일',
  '확인하려고 잠깐 만드는 파일은 되도록 저장소 밖의 임시 폴더에 만든다.',
  '지울 때는 삭제 명령만 따로 실행하고, 변수나 $( ), 와일드카드 없이 실제 경로를 적는다. 그렇지 않으면 명령 전체가 거부될 수 있다.',
  '저장소 안에 만든 임시 파일을 지우지 못했으면 답의 마지막에 다음 한 줄을 적는다. 허브가 그 파일을 커밋에서 뺀다. 없으면 적지 않는다.',
  '남은 임시 파일: <지금 폴더부터의 경로>, <경로>',
].join('\n');

const LEFT_LINE = /^[\s>*-]*남은 임시 파일\**\s*[:：]\**(.*)$/gm;

export function leftFilesOf(text: string): string[] {
  const names = [...text.matchAll(LEFT_LINE)].flatMap(([, list]) => list.split(','))
    .map((name) => name.trim().replace(/^`(.*)`$/, '$1').trim());
  return [...new Set(names.filter((name) => name !== '' && name !== '없음'))];
}

function within(root: string, file: string): string | null {
  const rel = path.relative(root, file);
  return rel === '' || rel.split(path.sep)[0] === '..' || path.isAbsolute(rel) || rel.split(path.sep)[0].toLowerCase() === '.git' ? null : rel;
}

/**
 * Moves the named files out of the worktrees into folder, and returns those moved. Only new files: one that HEAD has belongs to the
 * repository. Moved rather than deleted, so a file named by mistake can be brought back.
 */
export async function setFilesAside(
  wt: Pick<WorktreeOps, 'inHead'>, names: string[], at: { cwd: string; worktrees: string[]; folder: string },
): Promise<string[]> {
  const moved: string[] = [];
  for (const name of names) {
    try {
      const file = path.resolve(at.cwd, name);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      // The real path: a link in the worktree can lead out of it, and Git tells names apart by case where Windows does not.
      const real = fs.realpathSync.native(file);
      const worktree = at.worktrees.map((dir) => fs.realpathSync.native(dir)).find((dir) => within(dir, real) !== null);
      if (worktree === undefined) continue;
      const rel = within(worktree, real)!.split(path.sep).join('/');
      if (await wt.inHead(worktree, rel)) continue;
      const kept = within(fs.realpathSync.native(at.cwd), real) ?? rel;
      const target = path.join(at.folder, kept);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(real, target);
      moved.push(kept.split(path.sep).join('/'));
    } catch (err) {
      logger.warn(`flow could not set the temporary file ${name} aside: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return moved;
}
