// Must stay the first import: it redirects the home directory before any src module reads it.
import '../isolate-home.js';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { RepoTarget } from '../../src/flow/types.js';
import { createRunWorktree } from '../../src/flow/worktree.js';
import { commitFile, git } from './flow-worktree-fixture.js';

function configure(repo: string): void {
  git(repo, 'config', 'user.name', 'Flow test');
  git(repo, 'config', 'user.email', 'flow-test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
}

/** A Git server that lets nobody in */
export async function refusingServer(t: TestContext): Promise<{ host: string; requests: () => number }> {
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, requests: () => requests };
}

/**
 * A bare remote, the source folder that tracks it, a run worktree with one commit of the run ('own work', own.txt)
 * and the clone of a teammate. before runs in the source folder just before the run starts.
 */
export async function setupRemote(
  t: TestContext, opts: { branch?: string; own?: boolean; before?: (source: string) => void } = {},
) {
  const { branch = 'main', own = true, before } = opts;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-remote-'));
  const [bare, source, mate] = ['remote.git', 'source', 'mate'].map((name) => path.join(dir, name));
  const removeFolder = (folder: string) => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  t.after(() => removeFolder(dir));

  git(dir, 'init', '-q', '--bare', '-b', branch, bare);
  git(dir, 'init', '-q', '-b', branch, source);
  configure(source);
  commitFile(source, 'shared.txt', 'base text\n', 'base');
  git(source, 'remote', 'add', 'origin', bare);
  git(source, 'push', '-qu', 'origin', branch);
  git(dir, 'clone', '-q', bare, mate);
  configure(mate);
  before?.(source);

  const runId = path.basename(dir);
  const run = await createRunWorktree(source, runId);
  const wt = run.worktree;
  t.after(() => removeFolder(wt));
  if (own) commitFile(wt, 'own.txt', 'own\n', 'own work');

  const target: RepoTarget = { remote: 'origin', branch };
  return {
    dir, bare, source, wt, runId, target,
    base: run.baseCommit,
    head: () => git(wt, 'rev-parse', 'HEAD').trim(),
    remote: () => git(bare, 'rev-parse', `refs/heads/${branch}`).trim(),
    commit: (file: string, text: string, message: string) => commitFile(wt, file, text, message),
    /** A commit of someone else on the remote branch */
    teammate(file: string, text = 'team\n', message = `team: ${file}`): string {
      git(mate, 'pull', '-q', '--ff-only');
      const commit = commitFile(mate, file, text, message);
      git(mate, 'push', '-q', 'origin', branch);
      return commit;
    },
    /** Merges the remote branch into the run. resolve writes the files that settle a conflict, or that slip an edit in. */
    merge(resolve?: () => void): string {
      git(wt, 'fetch', '-q', 'origin');
      try {
        git(wt, 'merge', '-q', '--no-ff', '--no-commit', `origin/${branch}`);
      } catch (error) {
        if (!resolve) throw error;
      }
      resolve?.();
      git(wt, 'add', '-A');
      git(wt, 'commit', '-qm', 'merge the remote');
      return git(wt, 'rev-parse', 'HEAD').trim();
    },
    push: () => { git(wt, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`); },
    namesChanged: (from: string) => git(wt, 'diff', '--name-only', from, 'HEAD', '--').split('\n').filter(Boolean),
  };
}
