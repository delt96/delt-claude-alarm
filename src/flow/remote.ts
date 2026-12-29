import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { processTreeKiller } from './agents.js';
import type { RepoPush, RepoTarget, RunRepo } from './types.js';
import { branchCommits, git, gitOnce, isAncestor, listCommits, retryHalfWritten, type CommitLine } from './worktree.js';

const READ_TIMEOUT_MS = 30_000;
const READ_TRIES = 3;
const BRANCH_REF = 'refs/heads/';

export type RemoteRead = { ok: true; commit: string } | { ok: false; error: string };
// parents: of a merge only.
export type MergeEdit = { hash: string; subject: string; merge: boolean; parents?: string[]; diff: string };
type Merged = Pick<RunRepo, 'baseCommit' | 'mergedUpstream'>;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
// Git takes only the password out of the URLs it names, and a token often stands in the place of the user.
const withoutLogins = (text: string) => text.replace(/:\/\/[^\s/]*@/g, '://');

// For telling addresses apart, not for showing them. Over SSH another user can mean another repository, so only the password goes.
const withoutSecrets = (url: string) => (/^https?:\/\//i.test(url)
  ? url.replace(/^([^/]*\/\/)[^/?#]*@/, '$1')
  : url.replace(/^([^/]*:\/\/[^/:]*):[^/]*@/, '$1@'));

// Exit 1 is how these commands say "there is none"; anything else is a failure.
async function orNull(run: Promise<string>): Promise<string | null> {
  try {
    return (await run).trim() || null;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return null;
    throw error;
  }
}

function baseOf(repo: Merged): string {
  if (!repo.baseCommit) throw new Error('The run has no base commit.');
  return repo.baseCommit;
}

export async function readTarget(repoPath: string): Promise<RepoTarget | null> {
  const branch = await orNull(git(repoPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'));
  if (!branch) return null;
  const remote = await orNull(git(repoPath, 'config', '--get', `branch.${branch}.remote`));
  const merge = await orNull(git(repoPath, 'config', '--get', `branch.${branch}.merge`));
  if (!remote || remote === '.' || !merge?.startsWith(BRANCH_REF)) return null;
  // git push -u with a URL leaves the URL here, and a target is shown and saved in many places.
  if (!(await git(repoPath, 'remote')).split('\n').includes(remote)) {
    throw new Error(`브랜치 ${branch}가 따르는 원격이 git remote 목록에 없음(주소를 바로 적어 푸시하면 이렇게 됨). `
      + 'git remote add로 원격을 등록하고 git branch --set-upstream-to로 그 원격의 브랜치를 따르게 해야 함');
  }
  return { remote, branch: merge.slice(BRANCH_REF.length) };
}

/**
 * Tells where a push to the remote goes from any other place, without holding the address. null where that is not known, or where
 * the commits read from the remote need not be those of the place pushed to.
 */
export async function targetIdOf(worktree: string, { remote }: RepoTarget): Promise<string | null> {
  try {
    const [read, push] = await Promise.all([[], ['--push']].map(async (which) => {
      const urls = (await git(worktree, 'remote', 'get-url', ...which, '--all', '--', remote)).split('\n').slice(0, -1);
      // Git gives the name itself for a remote that has no address.
      return urls.length === 1 && urls[0] && urls[0] !== remote ? withoutSecrets(urls[0]) : null;
    }));
    return read !== null && read === push ? createHash('sha256').update(read).digest('hex') : null;
  } catch {
    // Not logged: the error of Git can name the address.
    return null;
  }
}

// GIT_SSH_COMMAND takes the place of what the user has set, so the option that forbids questions is added to that.
async function sshCommand(worktree: string): Promise<string> {
  const { GIT_SSH_COMMAND, GIT_SSH } = process.env;
  const command = GIT_SSH_COMMAND || await orNull(git(worktree, 'config', '--get', 'core.sshCommand'))
    || (GIT_SSH ? `'${GIT_SSH.replaceAll("'", "'\\''")}'` : 'ssh');
  return `${command} ${/plink/i.test(command) ? '-batch' : '-o BatchMode=yes'}`;
}

function remoteGit(cwd: string, args: string[], env: Record<string, string>, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // Its own process group outside Windows, so that ending the group also ends the ssh or https helper Git has started.
    const ownGroup = process.platform !== 'win32';
    const child = spawn('git', args, {
      cwd, windowsHide: true, detached: ownGroup, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
    const timer = setTimeout(() => {
      reject(new Error('제한 시간 안에 원격이 답하지 않음'));
      child.stdout.destroy();
      child.stderr.destroy();
      if (!ownGroup) {
        // Finding the tree takes seconds on Windows, so the caller does not wait for it.
        processTreeKiller()(child).catch(() => {});
      } else if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* It has just ended by itself. */ }
      }
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `git ${args[0]} exited with code ${code}`));
    });
  });
}

/** The commit the remote branch is at, with its objects here. Only objects are added: no ref, FETCH_HEAD or file changes. */
export async function readRemote(
  worktree: string, target: RepoTarget, opts: { timeoutMs?: number; tries?: number } = {},
): Promise<RemoteRead> {
  const { timeoutMs = READ_TIMEOUT_MS, tries = READ_TRIES } = opts;
  const ref = `${BRANCH_REF}${target.branch}`;
  let ssh: string | undefined;
  let error = '';
  for (let left = tries; left > 0; left--) {
    try {
      ssh ??= await sshCommand(worktree);
      const env = {
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        // Empty, not unset: Git would go on to core.askPass and SSH_ASKPASS, which can open a window.
        GIT_ASKPASS: '',
        GIT_SSH_COMMAND: ssh,
      };
      const deadline = Date.now() + timeoutMs;
      const run = (...args: string[]) => retryHalfWritten(() => remoteGit(worktree, args, env, Math.max(0, deadline - Date.now())));

      const listed = await run('ls-remote', '--', target.remote, ref);
      // ls-remote also lists refs that only end with the name.
      const commit = listed.split('\n').map((line) => line.trimEnd().split('\t')).find(([, name]) => name === ref)?.[0];
      if (!commit) return { ok: false, error: withoutLogins(`원격 ${target.remote}에 브랜치 ${target.branch}가 없음`) };
      if (!(await hasCommit(worktree, commit))) {
        // An empty refmap keeps the tracking refs as they are: two runs that fetch at once would fail on the lock of the same ref.
        await run('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-gc', '--refmap=',
          '--', target.remote, ref);
        if (!(await hasCommit(worktree, commit))) throw new Error(`원격 커밋 ${commit.slice(0, 12)}을 받지 못함`);
      }
      return { ok: true, commit };
    } catch (err) {
      error = messageOf(err);
    }
  }
  return { ok: false, error: withoutLogins(error) };
}

/** Where the user's own fetches have last seen the remote branch */
export function trackedCommit(worktree: string, { remote, branch }: RepoTarget): Promise<string | null> {
  return orNull(git(worktree, 'rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}^{commit}`));
}

async function hasCommit(worktree: string, commit: string): Promise<boolean> {
  try {
    // A partial clone would otherwise go to the remote here, without the time limit.
    await retryHalfWritten(() => gitOnce(worktree, ['cat-file', '-e', commit], { GIT_NO_LAZY_FETCH: '1' }));
    return true;
  } catch {
    return false;
  }
}

/** The commits of the run itself: neither merges nor what came with them */
export async function runCommits(worktree: string, repo: Merged, head: string): Promise<CommitLine[]> {
  return listCommits(worktree, head, [baseOf(repo), ...(repo.mergedUpstream ? [repo.mergedUpstream] : [])], '--no-merges');
}

/** What to compare HEAD with to see only the changes of the run. mixed: commits from before the run could not be kept out. */
export async function changeBase(worktree: string, repo: Merged): Promise<{ from: string; exclude: string[]; mixed?: true }> {
  const base = baseOf(repo);
  const { mergedUpstream } = repo;
  if (!mergedUpstream) return { from: base, exclude: [] };
  const exclude = [mergedUpstream];
  if (await isAncestor(worktree, base, mergedUpstream)) return { from: mergedUpstream, exclude };
  const tree = await orNull(git(worktree, 'merge-tree', '--write-tree', '--no-messages', base, mergedUpstream));
  return tree ? { from: tree, exclude } : { from: mergedUpstream, exclude, mixed: true };
}

export type ChangeRange = { from: string; exclude: string[]; notes: string[] };

/** changeBase with what a reader has to be told of the changes it shows */
export async function changeRange(
  ops: { changeBase: typeof changeBase }, worktree: string, repo: Merged & Pick<RunRepo, 'mergedPastPush' | 'mergedUnread'>,
): Promise<ChangeRange> {
  const { from, exclude, mixed } = await ops.changeBase(worktree, repo);
  const notes = [
    ...exclude.map((commit) => `이 실행이 합친 다른 사람의 변경은 ${commit.slice(0, 12)}까지 뺐다.`),
    ...(mixed ? ['시작 전 커밋이 섞여 있음: 실행을 시작하기 전부터 있던, 푸시하지 않은 커밋의 변경을 떼어 내지 못했다.'] : []),
    ...(repo.mergedPastPush ? ['푸시한 뒤 합친 다른 사람의 변경이 섞여 있을 수 있음'] : []),
    ...(repo.mergedUnread ? ['합친 다른 사람의 변경이 섞여 있을 수 있음: 어느 커밋까지 합쳤는지 원격에서 확인하지 못했다.'] : []),
  ];
  return { from, exclude, notes };
}

/** The newest commit of the remote branch in head, or the one known so far when that is no step forward */
export async function nextUpstream(
  worktree: string, repo: Merged & Pick<RunRepo, 'pushed'>, head: string, remote: string,
): Promise<string | undefined> {
  const { mergedUpstream, pushed } = repo;
  const found = await orNull(git(worktree, 'merge-base', head, remote));
  if (!found) return mergedUpstream;
  // From the push on, the remote holds the work of the run itself, and comparing with it would hide that work.
  if (pushed && await isAncestor(worktree, pushed, found)) return mergedUpstream;
  for (const known of [baseOf(repo), mergedUpstream]) {
    if (known && await isAncestor(worktree, found, known)) return mergedUpstream;
  }
  return found;
}

function showCommit(worktree: string, commit: string, merge: boolean): Promise<string> {
  // The conflict notes of a remerge diff are translated in other locales.
  return retryHalfWritten(() => gitOnce(worktree, [
    'show', '--format=', '--no-show-signature', '--no-color', '--no-ext-diff', '--no-textconv', ...(merge ? ['--remerge-diff'] : []), commit, '--',
  ], { LC_ALL: 'C' }));
}

/** What someone wrote in these commits: every commit that is no merge, and the merges that differ from what Git makes by itself */
async function editsIn(worktree: string, head: string, exclude: string[]): Promise<{ edits: MergeEdit[]; merges: number }> {
  const commits = await listCommits(worktree, head, exclude);
  const lines = await git(worktree, 'rev-list', '--merges', '--parents', head, ...exclude.map((commit) => `^${commit}`), '--');
  const merges = new Map(lines.split('\n').filter(Boolean).map((line) => {
    const [hash, ...parents] = line.split(' ');
    return [hash, parents];
  }));
  const edits: MergeEdit[] = [];
  for (const { hash, subject } of commits) {
    const parents = merges.get(hash);
    const merge = parents !== undefined;
    const diff = await showCommit(worktree, hash, merge);
    if (!merge || diff) edits.push({ hash, subject, merge, ...(merge && { parents }), diff });
  }
  return { edits, merges: merges.size };
}

export async function pushOf(
  worktree: string, repo: Merged & Pick<RunRepo, 'repoId' | 'pushed'>, head: string, remote: RemoteRead,
): Promise<RepoPush> {
  const { repoId, pushed } = repo;
  const result = { repoId, head, remote: remote.ok ? remote.commit : null };
  if ((await runCommits(worktree, repo, head)).length === 0) return { ...result, status: 'none' };
  if (!remote.ok) return { ...result, status: 'unread', error: remote.error };
  if (await isAncestor(worktree, head, remote.commit)) return { ...result, status: 'pushed' };
  const onlyMerged = pushed !== undefined && await isAncestor(worktree, pushed, remote.commit)
    && (await editsIn(worktree, head, [pushed, remote.commit])).edits.length === 0;
  return { ...result, status: onlyMerged ? 'pushed' : 'not_pushed' };
}

const diffFiles = (diff: string) => diff.split('\n').filter((line) => line.startsWith('diff --git '));

function conflictFiles(diff: string): string[] {
  const files = new Set<string>();
  let file = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) file = line;
    else if (line.startsWith('remerge CONFLICT')) files.add(file);
  }
  return [...files];
}

/** What was done between from and head beside taking over upstream. merged is also true for a fast-forward to it. */
export async function mergeWork(
  worktree: string, from: string, head: string, upstream: string | undefined,
): Promise<{ conflicts: number; merged: boolean; edits: MergeEdit[] }> {
  const { edits, merges } = await editsIn(worktree, head, [from, ...(upstream ? [upstream] : [])]);
  const merged = merges > 0
    || (upstream !== undefined && await isAncestor(worktree, upstream, head) && !(await isAncestor(worktree, upstream, from)));
  const conflicts = new Set(edits.filter(({ merge }) => merge).flatMap(({ diff }) => conflictFiles(diff))).size;
  return { conflicts, merged, edits };
}

/**
 * The commits of head that a push would bring back: there, what the remote has now, is without them, and at one of former it had them.
 */
export async function revivedCommits(worktree: string, head: string, there: string[], former: string[]): Promise<CommitLine[]> {
  const missing = await listCommits(worktree, head, there);
  const tips = [...new Set(former)].filter((commit) => !there.includes(commit));
  if (missing.length === 0 || tips.length === 0) return [];
  // Git may have cleaned up a commit that nothing leads to any more. It is not in head then.
  const kept = (await Promise.all(tips.map(async (commit) => (await hasCommit(worktree, commit) ? [commit] : [])))).flat();
  const never = new Set((await listCommits(worktree, head, [...there, ...kept])).map(({ hash }) => hash));
  return missing.filter(({ hash }) => !never.has(hash));
}

// start: HEAD as the step began, which in a step that pushes is the approved one, and approval says so. head: HEAD now.
// before: the remote before the step. held: what the remote was last read to have. now: the remote now. Each is absent where unknown.
// approved: what may be on the remote, with all that is below it. own: further commits that may not, those of the run or the step.
export type StepRemote = {
  start: string; head: string; approval?: boolean; before?: string; held?: string; now?: string; approved: string[]; own: CommitLine[];
};
export type Made = { commits: CommitLine[]; conflicts: number; edited: boolean };
export type RemoteChanges = { unapproved: CommitLine[]; lost: CommitLine[]; made?: Made };

/**
 * What has become of the remote since before a step, beside what was approved. unapproved: commits of HEAD that nobody has let go
 * there. lost: commits it had and has no more. made: after an approval, what the step has written itself. Who did it cannot be told.
 */
export async function remoteChanges(worktree: string, at: StepRemote): Promise<RemoteChanges> {
  const { start, head, approval, before, held, now } = at;
  const lost = held && now ? await listCommits(worktree, held, [now]) : [];
  return { unapproved: now ? await wentUp(worktree, at, now) : [], lost, ...(approval && { made: await madeAfter(worktree, start, head, before) }) };
}

async function wentUp(worktree: string, { start, head, before, approved, own }: StepRemote, now: string): Promise<CommitLine[]> {
  // Without the remote before the step nobody knows which of the commits from before the run were there already.
  const all = [...(before ? await listCommits(worktree, start, [before]) : []), ...own];
  if (all.length === 0) return [];
  const mine = [...new Map(all.map((commit) => [commit.hash, commit])).values()];
  const beyond = async (than: string[]) => {
    const lists = await Promise.all([...new Set([start, head])].map((tip) => listCommits(worktree, tip, than)));
    return new Set(lists.flat().map(({ hash }) => hash));
  };
  const unsent = await beyond([now]);
  const there = mine.filter(({ hash }) => !unsent.has(hash));
  if (there.length === 0 || approved.length === 0) return there;
  const open = await beyond(approved);
  return there.filter(({ hash }) => open.has(hash));
}

async function madeAfter(worktree: string, start: string, head: string, upstream: string | undefined): Promise<Made> {
  const taken = upstream && await isAncestor(worktree, upstream, head) ? [upstream] : [];
  // What a merge brought in is beside the line of the working branch.
  const line = new Set((await branchCommits(worktree, start, head)).map(({ hash }) => hash));
  const edits = (await editsIn(worktree, head, [start, ...taken])).edits.filter(({ hash }) => line.has(hash));
  const merges = edits.filter(({ merge }) => merge).map(({ diff }) => ({ all: diffFiles(diff), solved: conflictFiles(diff) }));
  return {
    commits: edits.map(({ hash, subject }) => ({ hash, subject })),
    conflicts: new Set(merges.flatMap(({ solved }) => solved)).size,
    edited: merges.some(({ all, solved }) => all.length > solved.length),
  };
}

export function aheadOf(worktree: string, commit: string, than: string[]): Promise<CommitLine[]> {
  return listCommits(worktree, commit, than);
}

export type RemoteOps = {
  readTarget: typeof readTarget;
  readRemote: typeof readRemote;
  targetIdOf: typeof targetIdOf;
  runCommits: typeof runCommits;
  changeBase: typeof changeBase;
  nextUpstream: typeof nextUpstream;
  pushOf: typeof pushOf;
  mergeWork: typeof mergeWork;
  aheadOf: typeof aheadOf;
  trackedCommit: typeof trackedCommit;
  remoteChanges: typeof remoteChanges;
  revivedCommits: typeof revivedCommits;
};

export const remoteOps: RemoteOps = {
  readTarget, readRemote, targetIdOf, runCommits, changeBase, nextUpstream, pushOf, mergeWork, aheadOf, trackedCommit, remoteChanges, revivedCommits,
};
