// Must stay the first import: it redirects the home directory before any src module reads it.
import '../isolate-home.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { createRunWorktree } from '../../src/flow/worktree.js';
import { FLOW_DIR } from '../../src/shared/constants.js';

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
}

export function fixture(t: TestContext): { repo: string; runId: string; worktree: string; branch: string; base: string } {
  const repo = fs.mkdtempSync(path.join(os.homedir(), 'repo-'));
  const runId = path.basename(repo);
  const worktree = path.join(FLOW_DIR, 'worktrees', runId);
  const branch = `flow/${runId}`;
  t.after(() => {
    // Both roots belong to this fixture. Node's recursive removal unlinks links.
    fs.rmSync(worktree, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Flow test');
  git(repo, 'config', 'user.email', 'flow-test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base text\n');
  fs.writeFileSync(path.join(repo, 'data.bin'), Buffer.from([0, 1, 2, 3]));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  return { repo, runId, worktree, branch, base: git(repo, 'rev-parse', 'HEAD').trim() };
}

export async function taskFixture(t: TestContext) {
  const f = fixture(t);
  await createRunWorktree(f.repo, f.runId);
  t.after(() => {
    for (const id of ['T1', 'T2', 'T3']) fs.rmSync(path.join(FLOW_DIR, 'worktrees', `${f.runId}-${id}`), { recursive: true, force: true });
  });
  return f;
}

export function commitFile(cwd: string, name: string, text: string, message: string): string {
  fs.writeFileSync(path.join(cwd, name), text);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', message);
  return git(cwd, 'rev-parse', 'HEAD').trim();
}

// A folder in place of the file makes Git fail with the message it gives while the file is being replaced on Windows.
export function unreadableConfig(repo: string): () => void {
  const config = path.join(repo, '.git', 'config');
  fs.renameSync(config, `${config}.saved`);
  fs.mkdirSync(config);
  return () => {
    fs.rmdirSync(config);
    fs.renameSync(`${config}.saved`, config);
  };
}
