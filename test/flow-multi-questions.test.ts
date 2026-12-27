// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest } from '../src/flow/agents.js';
import type { QuestionRepo, RunQuestion } from '../src/flow/types.js';
import { rejectsWith } from './helpers/flow-engine-fixture.js';
import { commitFile, git, makeRepo, setupMulti, type MultiFixture } from './helpers/flow-multi-fixture.js';

const ASK = { text: '왜 이렇게 했나요?', ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX = { ...ASK, ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const GEMINI = { ...ASK, ai: 'gemini', model: 'gemini-4-neon-low' } as const;
const [API, WEB] = ['backend', 'frontend'];

/** A finished run with a recorded commit of its own in both repositories */
async function finished(t: TestContext) {
  const fx = setupMulti(t);
  const { id } = await fx.start();
  await fx.pauseOf(id, 'chat');
  await fx.engine.cancel(id);
  const tips = Object.fromEntries(fx.repoIds.map((repoId) => [repoId, commitFile(fx.location(id, repoId).worktree, `${repoId}.txt`, `${repoId} text\n`)]));
  fx.store.update(id, (r) => { for (const repo of r.repos!) repo.confirmedHead = tips[repo.repoId]; });
  return { fx, id, tips };
}

type Asked = { q: RunQuestion; call: AgentRequest; file: string };

/** Asks, and checks that the folders and the brief of the call are those of what the answer says it could read */
async function ask(fx: MultiFixture, id: string, role: Parameters<MultiFixture['engine']['askRun']>[1] = ASK): Promise<Asked> {
  const own = path.join(fx.runDir, id, 'question');
  let file = '';
  fx.agent.script = (_req, kind) => {
    const changes = path.join(own, 'changes.diff');
    if (kind === 'question' && fs.existsSync(changes)) file = fs.readFileSync(changes, 'utf8');
    return undefined;
  };
  await fx.engine.askRun(id, role);
  const run = await fx.until(id, (r) => r.questions?.at(-1)?.status !== 'running');
  const q = run.questions!.at(-1)!;
  const call = fx.agent.calls.at(-1)!;
  assert.deepEqual([q.status, q.error, call.writes], ['done', undefined, false]);

  const worktreeOf = (repoId: string) => fx.location(id, repoId).worktree;
  const folderOf = ({ repoId, code }: QuestionRepo) => (code === 'worktree' ? worktreeOf(repoId) : code === 'repo' ? fs.realpathSync.native(fx.paths[repoId]) : undefined);
  const folders = q.read.repos!.flatMap((repo) => folderOf(repo) ?? []);
  assert.equal(call.cwd, own);
  assert.deepEqual(call.readDirs, [own, run.docDirPath, ...folders]);
  assert.deepEqual([...call.brief.matchAll(/읽을 폴더: (.*?) \(/g)].map((m) => m[1]), folders);
  for (const repo of q.read.repos!) {
    if (repo.code !== 'worktree') assert.ok(!call.brief.includes(worktreeOf(repo.repoId)), `worktree of ${repo.repoId}`);
    if (repo.code === 'gone') assert.ok(!call.brief.includes(fx.paths[repo.repoId]), `source of ${repo.repoId}`);
  }
  const root = fx.location(id).worktree;
  assert.ok(!folders.reduce((text, folder) => text.replaceAll(folder, ''), call.brief).includes(root), 'the folder around the worktrees');
  return { q, call, file };
}

const reads = ({ q }: Asked) => q.read.repos!.map(({ code, changes, why }) => [code, changes, why].filter(Boolean).join(' '));
const sums = ({ q }: Asked) => [q.read.code, q.read.changes];
const refuseCleanup = (fx: MultiFixture) =>
  fx.at('before', 'removeRunWorktree', () => { throw new Error('held'); }, (_repo, _run, owned) => owned.repoId === API);

describe('questions about a run over several repositories', { concurrency: 4 }, () => {
  test('nothing cleaned up: every worktree is read', async (t) => {
    const { fx, id } = await finished(t);
    fs.writeFileSync(path.join(fx.location(id, WEB).worktree, 'loose.txt'), 'not committed\n');
    const asked = await ask(fx, id);
    assert.deepEqual([reads(asked), sums(asked)], [['worktree whole', 'worktree whole'], ['worktree', 'whole']]);
    assert.match(asked.file, /^## 저장소: backend\n[^]*\+backend text\n[^]*\n## 저장소: frontend\n[^]*\+frontend text\n[^]*\+not committed/);
    assert.deepEqual(reads(await ask(fx, id, GEMINI)), ['worktree whole', 'worktree whole']);
  });

  test('one cleaned up: its changes come from the repository, and the other worktree is still read', async (t) => {
    const { fx, id, tips } = await finished(t);
    await fx.engine.cleanup(id, API);
    const asked = await ask(fx, id);
    assert.deepEqual([reads(asked), sums(asked)], [['repo whole', 'worktree whole'], ['worktree', 'whole']]);
    assert.match(asked.file, /\+backend text[^]*\+frontend text/);
    assert.equal(asked.call.brief.match(/정리해서 없다/g)?.length, 1);
    assert.ok(asked.call.brief.includes(`마지막 커밋 ${tips[API]}만 남아 있다`));
  });

  test('a cleanup that broke off: the folder that is left is not read', async (t) => {
    const { fx, id } = await finished(t);
    refuseCleanup(fx);
    await rejectsWith(fx.engine.cleanup(id, API), 'conflict', /held/);
    assert.ok(fs.existsSync(fx.location(id, API).worktree) && fx.repo(id, API).lastCommit);
    const asked = await ask(fx, id);
    assert.deepEqual(reads(asked), ['repo whole', 'worktree whole']);
    assert.match(asked.call.brief, /정리하다 만 저장소/);
  });

  test('all cleaned up: the repositories are read', async (t) => {
    const { fx, id } = await finished(t);
    await fx.engine.cleanup(id);
    const asked = await ask(fx, id);
    assert.deepEqual([reads(asked), sums(asked)], [['repo whole', 'repo whole'], ['repo', 'whole']]);
    assert.match(asked.file, /\+backend text[^]*\+frontend text/);
  });

  test('a commit that is gone: only that repository is without its changes', async (t) => {
    const { fx, id } = await finished(t);
    await fx.engine.cleanup(id);
    const lose = (repoId: string) => fx.store.update(id, (r) => { r.repos!.find((repo) => repo.repoId === repoId)!.lastCommit = 'f'.repeat(40); });
    lose(API);
    const asked = await ask(fx, id);
    assert.deepEqual([reads(asked), sums(asked)], [['repo lost unread', 'repo whole'], ['repo', 'cut']]);
    assert.match(asked.file, /^## 저장소: backend\n\(되살리지 못함: git[^]*\+frontend text/);
    lose(WEB);
    const none = await ask(fx, id);
    assert.deepEqual([reads(none), sums(none), none.file], [['repo lost unread', 'repo lost unread'], ['repo', 'lost'], '']);
  });

  test('off the settings: neither its worktree nor its source is given, and the run is answered even with none left', async (t) => {
    const { fx, id } = await finished(t);
    fx.setPolicy({ repos: [{ id: WEB, path: fx.paths[WEB] }] });
    const asked = await ask(fx, id);
    assert.deepEqual([reads(asked), sums(asked)], [['gone lost off_list', 'worktree whole'], ['worktree', 'cut']]);
    assert.match(asked.call.brief, /코드를 읽을 수 없다: 설정에서 제거됨/);
    fx.setPolicy({ repos: [] });
    const none = await ask(fx, id);
    assert.deepEqual([reads(none), sums(none)], [['gone lost off_list', 'gone lost off_list'], ['gone', 'lost']]);
    assert.match(none.call.brief, /저장소를 읽을 수 없다\. 아래 기록만 보고 답한다/);
  });

  test('a source that is missing, and another repository in its place', async (t) => {
    const { fx, id } = await finished(t);
    fs.renameSync(fx.paths[API], `${fx.paths[API]}-moved`);
    const asked = await ask(fx, id);
    assert.deepEqual([reads(asked), sums(asked)], [['gone lost moved', 'worktree whole'], ['worktree', 'cut']]);
    fs.mkdirSync(fx.paths[API]);
    assert.deepEqual(reads(await ask(fx, id)), ['gone lost other_repo', 'worktree whole'], 'no repository at all');
    fs.rmSync(fx.paths[API], { recursive: true });
    makeRepo(fx.paths[API]);
    fx.store.update(id, (r) => { r.repos![0].repoKey += '-of-the-run'; });
    assert.deepEqual(reads(await ask(fx, id)), ['gone lost other_repo', 'worktree whole']);
  });

  test('a worktree that is not as the run left it is not read, and what was recorded still is', async (t) => {
    const { fx, id } = await finished(t);
    git(fx.location(id, API).worktree, 'switch', '-qc', 'elsewhere');
    commitFile(fx.location(id, API).worktree, 'late.txt', 'late\n');
    const asked = await ask(fx, id);
    assert.deepEqual([reads(asked), sums(asked)], [['repo whole worktree', 'worktree whole'], ['worktree', 'cut']]);
    assert.match(asked.file, /\+backend text/);
    assert.doesNotMatch(asked.file, /late/);
    assert.match(asked.call.brief, /마지막으로 기록한 커밋까지만 있다[^]*그 커밋 뒤에 바뀐 것은 빠져 있을 수 있다/);
  });

  test('a start that could not be undone: the half removed worktree is not read', async (t) => {
    const fx = setupMulti(t);
    fx.at('before', 'createRunWorktree', () => { throw new Error('no space'); }, (repo) => path.basename(repo) === WEB);
    fx.at('before', 'removeRunWorktree', () => {
      const { worktree } = fx.location(fx.store.list()[0].id, API);
      fs.rmSync(path.join(worktree, git(worktree, 'ls-files').split('\n')[0]));
      throw new Error('held');
    }, (_repo, _run, owned) => owned.repoId === API);
    await assert.rejects(fx.start(), /no space/);
    const { id } = fx.store.list()[0];
    const { state, lastCommit, worktree } = fx.repo(id, API);
    assert.deepEqual([state, lastCommit, git(worktree!, 'status', '--porcelain').startsWith(' D')], ['ready', undefined, true]);
    const asked = await ask(fx, id);
    assert.deepEqual([reads(asked), sums(asked)], [['repo none', 'repo none'], ['repo', 'none']]);
    assert.match(asked.call.brief, /시작을 마치지 못한 실행이라/);
  });

  test('a repository whose worktree was never completed gives its source', async (t) => {
    const { fx, id } = await finished(t);
    fx.store.update(id, (r) => { Object.assign(r.repos![0], { state: 'planned', confirmedHead: r.repos![0].baseCommit }); });
    assert.deepEqual(reads(await ask(fx, id)), ['repo none', 'worktree whole']);
  });

  test('an error in one repository leaves the others', async (t) => {
    const { fx, id } = await finished(t);
    const inApi = (folder: string) => folder === fx.location(id, API).worktree;
    fx.at('before', 'diffSince', () => { throw new Error('git broke'); }, inApi);
    assert.deepEqual(reads(await ask(fx, id)), ['worktree lost unread', 'worktree whole']);
    fx.at('before', 'checkOwnership', () => { throw new Error('git broke'); }, inApi);
    assert.deepEqual(reads(await ask(fx, id)), ['repo whole worktree', 'worktree whole']);
  });

  test('Codex reads no code, and is told of the changes of each', async (t) => {
    const { fx, id } = await finished(t);
    fs.writeFileSync(path.join(fx.location(id, API).worktree, 'long.txt'), 'x'.repeat(30_000));
    fx.setPolicy({ repos: [{ id: API, path: fx.paths[API] }] });
    const asked = await ask(fx, id, CODEX);
    assert.deepEqual([reads(asked), sums(asked), asked.file], [['ai cut', 'ai lost off_list'], ['ai', 'cut'], '']);
    assert.match(asked.call.brief, /파일을 읽을 수 없다/);
    assert.match(asked.call.brief, /\+backend text[^]*## 저장소: frontend\n\(되살리지 못함: 설정에서 제거됨\)/);
    fx.setPolicy({});
    assert.deepEqual(reads(await ask(fx, id, CODEX)), ['ai cut', 'ai whole']);
  });
});

test('a question about a run over several repositories with photos', async (t) => {
  const fx = setupMulti(t);
  const { id, instructionPhotos } = await fx.start({ photos: [fx.attach('one'), fx.attach('two')] });
  await fx.pauseOf(id, 'chat');
  await fx.engine.cancel(id);
  const files = instructionPhotos!.map((photo) => fx.photos.file(id, photo));
  const question = async () => {
    await fx.engine.askRun(id, CODEX);
    await fx.until(id, (r) => r.questions?.at(-1)?.status === 'done');
    return fx.agent.calls.at(-1)!;
  };

  fs.rmSync(files[1]);
  const one = await question();
  assert.equal(one.readDirs.at(-1), fx.photos.folder(id));
  assert.match(one.brief, /저장소는 읽을 수 없지만 붙인 사진은 열 수 있다[^]*\n# 붙인 사진\n/);
  assert.ok(one.brief.includes(`- 사진 1: ${files[0]}\n- 사진 2: ${files[1]} (파일이 없음)`));

  fs.rmSync(files[0]);
  const none = await question();
  assert.equal(none.readDirs.at(-1), fx.photos.folder(id));
  assert.equal(none.brief.match(/ \(파일이 없음\)/g)?.length, 2);
  assert.match(none.brief, /파일을 읽을 수 없다\. 아래 기록만 보고 답한다\./);
});
