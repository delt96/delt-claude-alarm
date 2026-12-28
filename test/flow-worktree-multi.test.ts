// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowError } from '../src/flow/errors.js';
import {
  WORKTREE_IN_USE, checkOwnership, createRunWorktree, createTaskWorktree, folderIdOf, headOf, isLostLink, keepTaskBranch, makeFlowFolder,
  removeRunFolders, removeRunWorktree, removeTaskWorktree, repositoryKey, runLocation, runWorktreeState, taskLocation, tasksFolder,
  type OwnedRepo,
} from '../src/flow/worktree.js';
import { FLOW_DIR } from '../src/shared/constants.js';
import { commitFile, fixture, git, unreadableConfig } from './helpers/flow-worktree-fixture.js';

type Member = { repoId: string; repo: string; base: string; key: string; worktree: string; owned: OwnedRepo };

/** A run over two repositories, laid out the way the engine does it: each folder is made and recorded before Git fills it */
async function multiFixture(t: TestContext) {
  const one = fixture(t);
  const two = fixture(t);
  const runId = one.runId;
  const branch = `flow/${runId}`;
  const root = runLocation(runId).worktree;
  const tasks = tasksFolder(runId);
  t.after(() => fs.rmSync(tasks, { recursive: true, force: true }));
  const folderIds: Record<string, string> = {};
  const make = (folder: string) => (folderIds[folder] = makeFlowFolder(folder, folderIds[folder]));
  const claim = (repoId: string, folder: string) => ({
    repoId, folderId: make(folder), onRemade: (id: string) => { folderIds[folder] = id; },
  });
  make(root);
  const members: Member[] = [];
  for (const [repoId, f] of [['backend', one], ['frontend', two]] as const) {
    const { worktree } = runLocation(runId, repoId);
    await createRunWorktree(f.repo, runId, { ...claim(repoId, worktree), baseCommit: f.base });
    const key = repositoryKey(f.repo);
    members.push({ repoId, repo: f.repo, base: f.base, key, worktree, owned: { repoId, repoKey: key, folderIds } });
  }
  const addTask = async (member: Member, taskId: string) => {
    make(tasks);
    make(tasksFolder(runId, member.repoId));
    const { worktree } = taskLocation(runId, taskId, member.repoId);
    return createTaskWorktree(member.repo, runId, taskId, member.base, claim(member.repoId, worktree));
  };
  const [a, b] = members;
  return { runId, branch, root, tasks, folderIds, make, claim, addTask, a, b };
}

function outsideFolder(t: TestContext): string {
  const folder = fs.mkdtempSync(path.join(os.homedir(), 'outside-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function flowBranches(repo: string): string[] {
  return git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/flow/').split('\n').filter(Boolean);
}

/** Registered worktrees of a repository besides the main one, as folder paths */
function registrations(repo: string): string[] {
  return git(repo, 'worktree', 'list', '--porcelain').split('\n')
    .filter((line) => line.startsWith('worktree ')).slice(1)
    .map((line) => path.resolve(line.slice('worktree '.length)).toLowerCase());
}

const registered = (repo: string, folder: string) => registrations(repo).includes(path.resolve(folder).toLowerCase());

function keptFolder(folder: string, reason: string, branch?: string) {
  return (error: unknown) => {
    assert.ok(error instanceof FlowError, String(error));
    assert.equal(error.code, 'conflict');
    assert.deepEqual(error.details?.kept, [{ folder, reason, ...(branch && { branch }) }]);
    assert.ok(error.message.includes(folder), error.message);
    return true;
  };
}

// Each test has its own repositories and run id; side by side they stay well inside the time limit of this file.
describe('a run over several repositories', { concurrency: 8 }, () => {
  test('a run over two repositories lays out one folder per repository under the run folder', async (t) => {
    const { runId, branch, root, tasks, folderIds, addTask, a, b } = await multiFixture(t);
    assert.equal(root, path.join(FLOW_DIR, 'worktrees', runId));
    assert.equal(a.worktree, path.join(root, 'backend'));
    assert.equal(b.worktree, path.join(root, 'frontend'));
    for (const member of [a, b]) {
      assert.equal(git(member.worktree, 'branch', '--show-current').trim(), branch);
      assert.equal(await headOf(member.worktree), member.base);
      assert.equal(folderIdOf(member.worktree), folderIds[member.worktree], 'git worktree add keeps the folder');
    }

    const task = await addTask(a, 'T1');
    assert.equal(tasks, path.join(FLOW_DIR, 'worktrees', `${runId}-tasks`));
    assert.deepEqual(task, { worktree: path.join(tasks, 'backend', 'T1'), branch: `flow/${runId}-T1` });
    assert.deepEqual(taskLocation(runId, 'T1', 'backend'), task);
    assert.equal(folderIdOf(task.worktree), folderIds[task.worktree]);
    assert.throws(() => runLocation(runId, '../x'), (err) => err instanceof FlowError && err.code === 'bad_request');
    assert.throws(() => taskLocation(runId, 'T1', 'a/b'), (err) => err instanceof FlowError && err.code === 'bad_request');
  });

  test('a folder that is already there is taken up only with the identity saved for it', async (t) => {
    const { runId, root, folderIds } = await multiFixture(t);
    assert.equal(makeFlowFolder(root, folderIds[root]), folderIds[root]);
    assert.throws(() => makeFlowFolder(root), (err) => err instanceof FlowError && err.code === 'conflict');
    assert.throws(() => makeFlowFolder(root, 'another'), (err) => err instanceof FlowError && err.code === 'conflict');
    const deep = tasksFolder(runId, 'backend');
    assert.throws(() => makeFlowFolder(deep), 'a missing parent is not made on the way');
    assert.equal(folderIdOf(deep), undefined);
  });

  test('a folder has a new identity when it is made again or copied, and keeps it when moved', async (t) => {
    const home = outsideFolder(t);
    const folder = path.join(home, 'folder');
    fs.mkdirSync(folder);
    const id = folderIdOf(folder);
    assert.ok(id);
    fs.writeFileSync(path.join(folder, 'file'), 'content');
    assert.equal(folderIdOf(folder), id);
    const moved = path.join(home, 'moved');
    fs.renameSync(folder, moved);
    assert.equal(folderIdOf(moved), id);
    fs.cpSync(moved, folder, { recursive: true });
    assert.notEqual(folderIdOf(folder), id);
    fs.rmSync(folder, { recursive: true });
    fs.mkdirSync(folder);
    // ext4 hands a freed inode number straight to the next folder, and Linux birth times are not relied on.
    if (process.platform !== 'linux') assert.notEqual(folderIdOf(folder), id);
    fs.rmSync(folder, { recursive: true });
    fs.symlinkSync(moved, folder, process.platform === 'win32' ? 'junction' : 'dir');
    assert.notEqual(folderIdOf(folder), id, 'a link is not the folder it leads to');
  });

  test('a claimed folder that is no longer the empty one that was made gets no worktree and no branch', async (t) => {
    const f = fixture(t);
    const root = runLocation(f.runId).worktree;
    makeFlowFolder(root);
    const { worktree } = runLocation(f.runId, 'backend');
    const folderId = makeFlowFolder(worktree);
    const into = { repoId: 'backend', folderId, baseCommit: f.base, onRemade: () => assert.fail('nothing was removed') };
    const conflict = (err: unknown) => err instanceof FlowError && err.code === 'conflict';

    fs.writeFileSync(path.join(worktree, 'mine.txt'), 'mine\n');
    await assert.rejects(createRunWorktree(f.repo, f.runId, into), conflict);
    fs.rmSync(path.join(worktree, 'mine.txt'));
    await assert.rejects(createRunWorktree(f.repo, f.runId, { ...into, folderId: 'another' }), conflict);
    assert.deepEqual(flowBranches(f.repo), []);
    assert.equal(fs.existsSync(worktree), true);
  });

  test('a retry after Git removed the claimed folder makes it again and hands over its identity first', async (t) => {
    const f = fixture(t);
    makeFlowFolder(runLocation(f.runId).worktree);
    const { worktree } = runLocation(f.runId, 'backend');
    const folderId = makeFlowFolder(worktree);
    const marker = path.join(f.repo, '.git', 'smudged').replaceAll('\\', '/');
    fs.writeFileSync(path.join(f.repo, '.git', 'info', 'attributes'), '*.txt filter=once\n');
    // Fails the first checkout with the message of a half-written file, so Git removes the folder and the add is retried.
    git(f.repo, 'config', 'filter.once.smudge',
      `if [ -e "${marker}" ]; then cat; else : > "${marker}"; echo "unknown error occurred while reading the configuration files" >&2; exit 1; fi`);
    git(f.repo, 'config', 'filter.once.required', 'true');
    const remade: Array<{ id: string; filled: boolean }> = [];

    await createRunWorktree(f.repo, f.runId, {
      repoId: 'backend', folderId, baseCommit: f.base,
      onRemade: async (id) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        remade.push({ id, filled: fs.readdirSync(worktree).length > 0 });
      },
    });
    assert.equal(fs.existsSync(marker), true);
    assert.deepEqual(remade, [{ id: folderIdOf(worktree)!, filled: false }]);
    // As in the test above, ext4 can give the folder that is made again the inode Git just freed.
    if (process.platform !== 'linux') assert.notEqual(remade[0].id, folderId);
    assert.equal(await headOf(worktree), f.base);
  });

  test('ownership tells a sound worktree from another folder, a lost link, another repository or branch and a detached HEAD', async (t) => {
    const { branch, root, folderIds, a, b } = await multiFixture(t);
    const id = folderIds[a.worktree];
    const check = (folderId: string | undefined = id, key = a.key) => checkOwnership(a.worktree, folderId, key, branch);
    assert.equal(await check(), 'ok');
    if (process.platform === 'win32') {
      assert.equal(await checkOwnership(a.worktree.toUpperCase(), id, a.key, branch), 'ok');
    }
    assert.equal(await check('another'), 'other_folder');
    assert.equal(await checkOwnership(a.worktree, undefined, a.key, branch), 'other_folder');
    assert.equal(await checkOwnership(path.join(root, 'gone'), id, a.key, branch), 'other_folder');
    assert.equal(await check(id, b.key), 'other_repo');
    git(a.worktree, 'checkout', '-qb', 'elsewhere');
    assert.equal(await check(), 'other_branch');
    git(a.worktree, 'checkout', '-q', '--detach');
    assert.equal(await check(), 'detached');
    git(a.worktree, 'checkout', '-q', branch);

    const restore = unreadableConfig(a.repo);
    await assert.rejects(check(), /configuration files/, 'a Git failure is not taken for a lost link');
    restore();

    const link = path.join(a.worktree, '.git');
    const pointer = fs.readFileSync(link);
    // Git hides the file on Windows, and a hidden file cannot be opened for overwriting.
    const relink = (content: string | Buffer) => {
      fs.rmSync(link, { force: true });
      fs.writeFileSync(link, content);
    };
    relink('');
    assert.equal(await check(), 'disconnected');
    relink('gitdir: nowhere\n');
    assert.equal(await check(), 'disconnected');
    fs.rmSync(link);
    assert.equal(await check(), 'disconnected');
    // Git walks up from a folder without .git and would answer for a repository around it.
    git(root, 'init', '-q');
    assert.equal(await check(), 'disconnected');
    relink(pointer);
    assert.equal(await check(), 'ok');
  });

  test('the words of each Git version for a lost link are known', () => {
    for (const words of [
      'fatal: not a git repository: nowhere', 'fatal: invalid gitfile format: /run/backend/.git', 'fatal: this operation must be run in a work tree',
      'fatal: gitfile does not point to a valid repository: /run/backend/.git',
    ]) assert.equal(isLostLink(new Error(words)), true, words);
    assert.equal(isLostLink(new Error('fatal: unknown error occurred while reading the configuration files')), false);
  });

  test('the state of a run worktree reports its folder, registration and branch separately', async (t) => {
    const { runId, branch, a } = await multiFixture(t);
    const at = { worktree: a.worktree, branch };
    assert.deepEqual(await runWorktreeState(a.repo, runId, a.repoId), { ...at, folder: true, registered: true, branchHead: a.base });
    fs.rmSync(a.worktree, { recursive: true });
    assert.deepEqual(await runWorktreeState(a.repo, runId, a.repoId), { ...at, folder: false, registered: true, branchHead: a.base });
    git(a.repo, 'worktree', 'remove', '--force', a.worktree);
    assert.deepEqual(await runWorktreeState(a.repo, runId, a.repoId), { ...at, folder: false, registered: false, branchHead: a.base });
    git(a.repo, 'branch', '-qD', branch);
    assert.deepEqual(await runWorktreeState(a.repo, runId, a.repoId), { ...at, folder: false, registered: false });
  });

  test('cleaning one repository leaves the folders, branches and registrations of the other', async (t) => {
    const { runId, branch, root, tasks, folderIds, addTask, a, b } = await multiFixture(t);
    const aTask = await addTask(a, 'T1');
    const bTask = await addTask(b, 'T1');
    await addTask(a, 'T2');
    await keepTaskBranch(a.repo, runId, 'T2', 1, a.owned);
    await addTask(b, 'T2');
    await keepTaskBranch(b.repo, runId, 'T2', 1, b.owned);
    commitFile(a.worktree, 'unmerged.txt', 'unmerged\n', 'unmerged');
    fs.writeFileSync(path.join(aTask.worktree, 'dirty.txt'), 'uncommitted\n');
    const outside = outsideFolder(t);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'outside\n');
    fs.symlinkSync(outside, path.join(a.worktree, 'deps'), process.platform === 'win32' ? 'junction' : 'dir');

    await removeRunWorktree(a.repo, runId, a.owned);
    assert.equal(fs.existsSync(a.worktree), false);
    assert.equal(fs.existsSync(tasksFolder(runId, a.repoId)), false);
    assert.deepEqual(flowBranches(a.repo), []);
    assert.deepEqual(registrations(a.repo), []);
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'outside\n');
    assert.equal(await checkOwnership(b.worktree, folderIds[b.worktree], b.key, branch), 'ok');
    assert.equal(await checkOwnership(bTask.worktree, folderIds[bTask.worktree], b.key, bTask.branch), 'ok');
    assert.deepEqual(flowBranches(b.repo), [branch, bTask.branch, `${branch}-T2-r1`]);
    assert.equal(registrations(b.repo).length, 2);
    assert.equal(fs.existsSync(tasks), true);

    await assert.rejects(removeRunFolders(runId, ['backend', 'frontend'], folderIds),
      (err) => err instanceof FlowError && err.code === 'conflict' && err.message.includes(root) && err.message.includes(tasks));
    assert.equal(fs.existsSync(b.worktree), true);

    await removeRunWorktree(b.repo, runId, b.owned);
    assert.deepEqual(flowBranches(b.repo), []);
    await removeRunWorktree(a.repo, runId, a.owned);
    await removeRunFolders(runId, ['backend', 'frontend'], folderIds);
    assert.equal(fs.existsSync(tasks), false);
    assert.equal(fs.existsSync(root), false);
    await removeRunFolders(runId, ['backend', 'frontend'], folderIds);
  });

  for (const impostor of ['a plain folder', 'an empty folder', 'a copy with the .git link']) {
    test(`${impostor} where the worktree was moved from is left alone with the moved one and the branch`, async (t) => {
      const { runId, branch, a } = await multiFixture(t);
      const moved = path.join(outsideFolder(t), 'moved');
      fs.renameSync(a.worktree, moved);
      if (impostor === 'a copy with the .git link') fs.cpSync(moved, a.worktree, { recursive: true });
      else fs.mkdirSync(a.worktree);
      if (impostor === 'a plain folder') fs.writeFileSync(path.join(a.worktree, 'mine.txt'), 'mine\n');
      const before = fs.readdirSync(a.worktree).sort();

      await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(a.worktree, 'other_folder', branch));
      assert.deepEqual(fs.readdirSync(a.worktree).sort(), before);
      assert.equal(fs.readFileSync(path.join(moved, 'tracked.txt'), 'utf8'), 'base text\n');
      assert.deepEqual(flowBranches(a.repo), [branch]);
      assert.equal(registered(a.repo, a.worktree), true);

      fs.rmSync(a.worktree, { recursive: true });
      await removeRunWorktree(a.repo, runId, a.owned);
      assert.deepEqual(flowBranches(a.repo), []);
      assert.deepEqual(registrations(a.repo), []);
      assert.equal(fs.existsSync(moved), true);
    });
  }

  test('a folder without a saved identity stays even when its Git link is sound', async (t) => {
    const { runId, branch, folderIds, a } = await multiFixture(t);
    delete folderIds[a.worktree];
    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(a.worktree, 'other_folder', branch));
    assert.equal(await headOf(a.worktree), a.base);
    assert.deepEqual(flowBranches(a.repo), [branch]);
  });

  for (const [reason, change] of [
    ['other_branch', ['checkout', '-qb', 'elsewhere']],
    ['detached', ['checkout', '-q', '--detach']],
  ] as const) {
    test(`a task worktree left as ${reason} keeps its folder, registration and branch while the rest goes`, async (t) => {
      const { runId, addTask, a } = await multiFixture(t);
      const task = await addTask(a, 'T1');
      await addTask(a, 'T2');
      git(task.worktree, ...change);

      await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(task.worktree, reason, task.branch));
      assert.equal(fs.existsSync(task.worktree), true);
      assert.equal(registered(a.repo, task.worktree), true);
      assert.deepEqual(flowBranches(a.repo), [task.branch]);
      assert.equal(fs.existsSync(a.worktree), false);
      assert.equal(fs.existsSync(taskLocation(runId, 'T2', a.repoId).worktree), false);
      await assert.rejects(removeTaskWorktree(a.repo, runId, 'T1', { owned: a.owned }), keptFolder(task.worktree, reason, task.branch));
    });
  }

  test('a worktree of another repository put into the folder stays', async (t) => {
    const { runId, branch, folderIds, a, b } = await multiFixture(t);
    const link = path.join(a.worktree, '.git');
    fs.rmSync(link);
    fs.writeFileSync(link, fs.readFileSync(path.join(b.worktree, '.git')));
    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(a.worktree, 'other_repo', branch));
    assert.equal(folderIdOf(a.worktree), folderIds[a.worktree]);
  });

  test('an original folder that only lost its Git link is removed', async (t) => {
    const { runId, root, a } = await multiFixture(t);
    fs.rmSync(path.join(a.worktree, '.git'));
    git(root, 'init', '-q');
    await removeRunWorktree(a.repo, runId, a.owned);
    assert.equal(fs.existsSync(a.worktree), false);
    assert.deepEqual(flowBranches(a.repo), []);
    assert.deepEqual(registrations(a.repo), []);
  });

  test('missing folders lose only their own registrations, even with the folders above them gone', async (t) => {
    const { runId, tasks, addTask, a } = await multiFixture(t);
    const task = await addTask(a, 'T1');
    const other = path.join(FLOW_DIR, 'worktrees', `${runId}x-T1`);
    git(a.repo, 'worktree', 'add', '-qb', `flow/${runId}x-T1`, other, a.base);
    const away = path.join(outsideFolder(t), 'away');
    fs.renameSync(other, away);
    fs.rmSync(tasks, { recursive: true });
    fs.rmSync(a.worktree, { recursive: true });
    assert.equal(registered(a.repo, task.worktree), true);

    await removeRunWorktree(a.repo, runId, a.owned);
    assert.deepEqual(registrations(a.repo), [path.resolve(other).toLowerCase()]);
    assert.deepEqual(flowBranches(a.repo), [`flow/${runId}x-T1`]);
  });

  test('only the branches named after the run are deleted', async (t) => {
    const { runId, branch, a } = await multiFixture(t);
    const others = [`${branch}-T1-r1x`, `${branch}-T1x`, `${branch}x`];
    for (const name of [...others, `${branch}-T1`, `${branch}-T1-r2`]) git(a.repo, 'branch', name, a.base);
    await removeRunWorktree(a.repo, runId, a.owned);
    assert.deepEqual(flowBranches(a.repo), others);
  });

  test('a run branch that another worktree has checked out is kept and reported', async (t) => {
    const { runId, branch, a } = await multiFixture(t);
    const moved = path.join(outsideFolder(t), 'moved');
    git(a.repo, 'worktree', 'move', a.worktree, moved);
    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), (err) => {
      assert.ok(err instanceof FlowError && err.code === 'conflict', String(err));
      assert.ok(err.message.includes(branch), err.message);
      const [entry] = err.details?.kept as Array<{ folder: string; reason: string; branch: string }>;
      assert.deepEqual([path.basename(entry.folder), entry.reason, entry.branch], ['moved', 'branch_in_use', branch]);
      return true;
    });
    assert.deepEqual(flowBranches(a.repo), [branch]);
    assert.equal(fs.existsSync(moved), true);
  });

  test('a kept branch that the original repository has checked out asks to switch it, not to remove the folder', async (t) => {
    const { runId, addTask, a } = await multiFixture(t);
    await addTask(a, 'T1');
    const kept = await keepTaskBranch(a.repo, runId, 'T1', 1, a.owned);
    git(a.repo, 'checkout', '-q', kept);

    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), (err) => {
      assert.ok(err instanceof FlowError && err.code === 'conflict', String(err));
      assert.ok(err.message.includes(kept) && err.message.includes('다른 브랜치로 바꾼 뒤'), err.message);
      assert.doesNotMatch(err.message, /남긴 폴더|직접 치운/);
      return true;
    });
    assert.deepEqual(flowBranches(a.repo), [kept]);

    git(a.repo, 'checkout', '-q', '-');
    await removeRunWorktree(a.repo, runId, a.owned);
    assert.deepEqual(flowBranches(a.repo), []);
  });

  test('an intermediate task folder the hub cannot confirm is reported and stays', async (t) => {
    const { runId, folderIds, addTask, a } = await multiFixture(t);
    await addTask(a, 'T1');
    const middle = tasksFolder(runId, a.repoId);
    delete folderIds[middle];
    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(middle, 'other_folder'));
    assert.equal(fs.existsSync(middle), true);
    assert.deepEqual(flowBranches(a.repo), []);
  });

  test('the run folders go with leftover files, but not with a repository or an unconfirmed identity', async (t) => {
    const { runId, root, folderIds, a, b } = await multiFixture(t);
    await removeRunWorktree(a.repo, runId, a.owned);
    await removeRunWorktree(b.repo, runId, b.owned);
    const outside = outsideFolder(t);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'outside\n');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'left by a call\n');
    git(outside, 'init', '-q');
    fs.symlinkSync(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.mkdirSync(path.join(root, 'left', 'over'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'left', 'over', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const repos = [a.repoId, b.repoId];

    fs.mkdirSync(path.join(root, 'clone'));
    git(path.join(root, 'clone'), 'init', '-q');
    await assert.rejects(removeRunFolders(runId, repos, folderIds), keptFolder(root, 'occupied'));
    fs.rmSync(path.join(root, 'clone'), { recursive: true, force: true });
    await assert.rejects(removeRunFolders(runId, repos, { ...folderIds, [root]: 'another' }), keptFolder(root, 'other_folder'));
    assert.equal(fs.existsSync(path.join(root, 'notes.txt')), true);

    await removeRunFolders(runId, repos, folderIds);
    assert.equal(fs.existsSync(root), false);
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'outside\n');
  });

  test('a path that now names another repository gets no registration or branch of it removed', async (t) => {
    const { runId, branch, addTask, a, b } = await multiFixture(t);
    await addTask(b, 'T1');
    await keepTaskBranch(b.repo, runId, 'T1', 1, b.owned);
    fs.rmSync(a.worktree, { recursive: true });
    const branches = flowBranches(b.repo);
    const entries = registrations(b.repo);
    const refused = (err: unknown) => err instanceof FlowError && err.code === 'conflict' && err.message.includes(b.repo);

    await assert.rejects(removeRunWorktree(b.repo, runId, a.owned), refused);
    await assert.rejects(removeTaskWorktree(b.repo, runId, 'T1', { owned: a.owned }), refused);
    await assert.rejects(keepTaskBranch(b.repo, runId, 'T1', 1, a.owned), refused);
    assert.deepEqual(flowBranches(b.repo), branches);
    assert.deepEqual(branches, [branch, `${branch}-T1-r1`]);
    assert.deepEqual(registrations(b.repo), entries);
    assert.equal(fs.existsSync(b.worktree), true);
  });

  test('a task folder moved aside inside the tasks folder keeps the run folders from being removed', async (t) => {
    const { runId, tasks, folderIds, addTask, a, b } = await multiFixture(t);
    const task = await addTask(a, 'T1');
    fs.writeFileSync(path.join(task.worktree, 'dirty.txt'), 'uncommitted\n');
    const aside = path.join(tasks, 'backend-old');
    fs.renameSync(tasksFolder(runId, a.repoId), aside);
    await removeRunWorktree(a.repo, runId, a.owned);
    await removeRunWorktree(b.repo, runId, b.owned);

    await assert.rejects(removeRunFolders(runId, [a.repoId, b.repoId], folderIds), keptFolder(tasks, 'occupied'));
    assert.equal(fs.readFileSync(path.join(aside, 'T1', 'dirty.txt'), 'utf8'), 'uncommitted\n');
    fs.rmSync(aside, { recursive: true });
    await removeRunFolders(runId, [a.repoId, b.repoId], folderIds);
    assert.equal(fs.existsSync(tasks), false);
  });

  for (const link of ['with its .git', 'without its .git']) {
    test(`a repository folder moved deeper into the run folder ${link} stays`, async (t) => {
      const { runId, root, folderIds, a, b } = await multiFixture(t);
      const aside = path.join(root, 'old', 'deeper');
      fs.mkdirSync(path.dirname(aside));
      fs.renameSync(a.worktree, aside);
      if (link === 'without its .git') fs.rmSync(path.join(aside, '.git'));
      await removeRunWorktree(a.repo, runId, a.owned);
      await removeRunWorktree(b.repo, runId, b.owned);

      await assert.rejects(removeRunFolders(runId, [a.repoId, b.repoId], folderIds), (err) => {
        assert.ok(keptFolder(root, 'occupied')(err));
        assert.ok((err as Error).message.includes(aside), (err as Error).message);
        return true;
      });
      assert.equal(fs.readFileSync(path.join(aside, 'tracked.txt'), 'utf8'), 'base text\n');
    });
  }

  test('a task folder moved below another folder of its repository keeps that folder', async (t) => {
    const { runId, addTask, a } = await multiFixture(t);
    const task = await addTask(a, 'T1');
    const middle = tasksFolder(runId, a.repoId);
    fs.mkdirSync(path.join(middle, 'old'));
    fs.renameSync(task.worktree, path.join(middle, 'old', 'T1'));
    await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), keptFolder(middle, 'occupied'));
    assert.equal(fs.existsSync(path.join(middle, 'old', 'T1', 'tracked.txt')), true);
  });

  test('a repository worktree or run folder held by another process is a conflict until it is free', {
    skip: process.platform !== 'win32' && 'only Windows refuses to delete a process working directory',
  }, async (t) => {
    const { runId, branch, root, folderIds, a, b } = await multiFixture(t);
    const inUse = (err: unknown) => err instanceof FlowError && err.code === 'conflict' && err.message === WORKTREE_IN_USE;
    const holding = async (cwd: string, run: () => Promise<void>) => {
      const holder = spawn(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'],
        { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      try {
        // Windows opens the folder handle while the child starts up, after the spawn event.
        await once(holder.stdout!, 'data');
        await run();
      } finally {
        holder.kill();
        await once(holder, 'exit');
      }
    };

    await holding(a.worktree, async () => {
      await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), inUse);
      await assert.rejects(removeRunWorktree(a.repo, runId, a.owned), inUse);
      assert.deepEqual(flowBranches(a.repo), [branch]);
    });
    await removeRunWorktree(a.repo, runId, a.owned);
    await removeRunWorktree(b.repo, runId, b.owned);
    assert.deepEqual(flowBranches(a.repo), []);
    await holding(root, async () => {
      await assert.rejects(removeRunFolders(runId, [a.repoId, b.repoId], folderIds), inUse);
    });
    await removeRunFolders(runId, [a.repoId, b.repoId], folderIds);
    assert.equal(fs.existsSync(root), false);
  });

  test('a single repository of a run over several can drop or keep its task branches', async (t) => {
    const { runId, addTask, a } = await multiFixture(t);
    const task = await addTask(a, 'T1');
    await removeTaskWorktree(a.repo, runId, 'T1', { keepBranch: true, owned: a.owned });
    assert.equal(fs.existsSync(task.worktree), false);
    assert.equal(registered(a.repo, task.worktree), false);
    assert.ok(flowBranches(a.repo).includes(task.branch));
    await removeTaskWorktree(a.repo, runId, 'T1', { owned: a.owned });
    assert.ok(!flowBranches(a.repo).includes(task.branch));

    await addTask(a, 'T2');
    const tip = commitFile(taskLocation(runId, 'T2', a.repoId).worktree, 'two.txt', 'two\n', 'two');
    const kept = await keepTaskBranch(a.repo, runId, 'T2', 1, a.owned);
    assert.equal(kept, `flow/${runId}-T2-r1`);
    assert.equal(git(a.repo, 'rev-parse', kept).trim(), tip);
  });

  test('two runs over one repository make and remove their worktrees at the same time', async (t) => {
    const f = fixture(t);
    const runs = [`${f.runId}a`, `${f.runId}b`];
    const folderIds: Record<string, string> = {};
    const make = (folder: string) => (folderIds[folder] = makeFlowFolder(folder, folderIds[folder]));
    const claim = (folder: string) => ({ repoId: 'backend', folderId: make(folder), onRemade: (id: string) => { folderIds[folder] = id; } });
    t.after(() => {
      for (const runId of runs) {
        for (const folder of [runLocation(runId).worktree, tasksFolder(runId)]) fs.rmSync(folder, { recursive: true, force: true });
      }
    });
    const owned = { repoId: 'backend', repoKey: repositoryKey(f.repo), folderIds };

    await Promise.all(runs.map(async (runId) => {
      make(runLocation(runId).worktree);
      await createRunWorktree(f.repo, runId, { ...claim(runLocation(runId, 'backend').worktree), baseCommit: f.base });
      make(tasksFolder(runId));
      make(tasksFolder(runId, 'backend'));
      await Promise.all(['T1', 'T2'].map((taskId) =>
        createTaskWorktree(f.repo, runId, taskId, f.base, claim(taskLocation(runId, taskId, 'backend').worktree))));
    }));
    assert.equal(registrations(f.repo).length, 6);
    await Promise.all(runs.map(async (runId) => {
      await removeRunWorktree(f.repo, runId, owned);
      await removeRunFolders(runId, ['backend'], folderIds);
    }));
    assert.deepEqual(flowBranches(f.repo), []);
    assert.deepEqual(registrations(f.repo), []);
  });
});
