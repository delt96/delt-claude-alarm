// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { pushOf, readRemote, readTarget } from '../src/flow/remote.js';
import { snapshotRepo } from '../src/flow/worktree.js';
import { git } from './helpers/flow-worktree-fixture.js';
import { setupRemote } from './helpers/flow-remote-fixture.js';

function setEnv(t: TestContext, values: Record<string, string>): void {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
}

test('an upstream named release/1.0 is read whole', async (t) => {
  const fx = await setupRemote(t, { branch: 'release/1.0' });
  assert.deepEqual(await readTarget(fx.source), { remote: 'origin', branch: 'release/1.0' });
  assert.deepEqual(await readRemote(fx.wt, fx.target), { ok: true, commit: fx.remote() });
});

test('a local upstream is no target', async (t) => {
  const fx = await setupRemote(t);
  git(fx.source, 'switch', '-qc', 'topic');
  assert.equal(await readTarget(fx.source), null);
  git(fx.source, 'branch', '-q', '--set-upstream-to=main');
  assert.equal(git(fx.source, 'config', 'branch.topic.remote').trim(), '.');
  assert.equal(await readTarget(fx.source), null);
  git(fx.source, 'switch', '-q', '--detach');
  assert.equal(await readTarget(fx.source), null);
});

test('reading leaves HEAD, index and files as they were', async (t) => {
  const fx = await setupRemote(t);
  for (const folder of [fx.source, fx.wt]) {
    fs.writeFileSync(path.join(folder, 'staged.txt'), 'staged\n');
    git(folder, 'add', 'staged.txt');
    fs.writeFileSync(path.join(folder, 'shared.txt'), 'local change\n');
  }
  const state = async () => ({
    source: await snapshotRepo(fx.source), wt: await snapshotRepo(fx.wt),
    refs: git(fx.source, 'for-each-ref'), remoteRefs: git(fx.bare, 'for-each-ref'),
    fetchHead: fs.existsSync(path.resolve(fx.wt, git(fx.wt, 'rev-parse', '--git-path', 'FETCH_HEAD').trim())),
  });
  const commit = fx.teammate('team.txt');
  const before = await state();
  assert.throws(() => git(fx.wt, 'cat-file', '-e', commit), 'the commit has to be fetched');
  assert.deepEqual(await readRemote(fx.wt, fx.target), { ok: true, commit });
  assert.equal(git(fx.wt, 'cat-file', '-t', commit).trim(), 'commit');
  assert.deepEqual(await state(), before);
});

test('a remote or a branch that is not there is an error, not an exception', async (t) => {
  const fx = await setupRemote(t);
  const gone = await readRemote(fx.wt, { remote: 'origin', branch: 'gone' });
  assert.ok(!gone.ok && /gone/.test(gone.error));
  git(fx.source, 'push', '-q', 'origin', 'HEAD:refs/heads/x/refs/heads/gone');
  assert.equal((await readRemote(fx.wt, { remote: 'origin', branch: 'gone' })).ok, false, 'ls-remote also lists names that only end the same');
  const missing = await readRemote(fx.wt, { remote: path.join(fx.dir, 'nowhere.git'), branch: 'main' });
  assert.ok(!missing.ok && missing.error);
});

test('a remote that never answers ends as unread', async (t) => {
  const fx = await setupRemote(t);
  const sockets = new Set<net.Socket>();
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('error', () => {}).on('close', () => sockets.delete(socket)).resume();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const target = { remote: `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.git`, branch: 'main' };

  const started = Date.now();
  const read = await readRemote(fx.wt, target, { timeoutMs: 200, tries: 2 });
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started}ms`);
  assert.equal(read.ok, false);
  const push = await pushOf(fx.wt, { repoId: 'be', baseCommit: fx.base }, fx.head(), read);
  assert.deepEqual(push, { repoId: 'be', status: 'unread', head: fx.head(), remote: null, error: !read.ok && read.error });

  // Long enough for Git to connect, however busy the machine is.
  const slow = readRemote(fx.wt, target, { timeoutMs: 5000, tries: 1 });
  assert.equal((await slow).ok, false);
  assert.ok(connections > 0);
  const deadline = Date.now() + 30_000;
  while (sockets.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sockets.size, 0, 'the processes of a read that was cut are ended');
});

test('a remote that wants a password is refused without asking for one', async (t) => {
  const fx = await setupRemote(t);
  const asked = path.join(fx.dir, 'asked');
  const script = path.join(fx.dir, 'ask.sh');
  fs.writeFileSync(script, `#!/bin/sh\necho asked > "${asked.replaceAll('\\', '/')}"\necho x\n`, { mode: 0o755 });
  setEnv(t, { GIT_ASKPASS: script, SSH_ASKPASS: script });
  git(fx.source, 'config', 'credential.helper', '');
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const read = await readRemote(fx.wt, { remote: `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.git`, branch: 'main' }, { tries: 1 });
  assert.equal(read.ok, false);
  assert.ok(requests > 0);
  assert.equal(fs.existsSync(asked), false);
});

test('ssh is told not to ask, on top of the command the user has set', async (t) => {
  const fx = await setupRemote(t);
  const log = path.join(fx.dir, 'ssh-args');
  const command = path.join(fx.dir, 'ssh').replaceAll('\\', '/');
  fs.writeFileSync(command, `#!/bin/sh\necho "$@" >> "${log.replaceAll('\\', '/')}"\nexit 255\n`, { mode: 0o755 });
  git(fx.source, 'config', 'core.sshCommand', `'${command}' -i my-key`);
  assert.equal((await readRemote(fx.wt, { remote: 'ssh://git@example.invalid/x.git', branch: 'main' }, { tries: 1 })).ok, false);
  assert.match(fs.readFileSync(log, 'utf8'), /^-i my-key -o BatchMode=yes .*git@example\.invalid/m);
});
