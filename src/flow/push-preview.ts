import { createHash } from 'node:crypto';
import { FlowError } from './errors.js';
import { isPush, pushJobAfter, retestJobBefore } from './job-rules.js';
import type { RemoteOps, RemoteRead } from './remote.js';
import { isMultiRepo, runRepos } from './run-repos.js';
import type { ArtifactRecord, FlowRun, PushStatus, RepoTarget, RunRepo } from './types.js';
import { OWNERSHIP_PROBLEM, type CommitLine, type Ownership, type WorktreeOps } from './worktree.js';

export type PushPreview = {
  pushStep: string;
  retest: string | null; // The step that merges and tests again.
  result: ArtifactRecord['job'] | null; // What that step came to, for as long as it holds.
  repos: Array<{
    // remote: null where it could not be read. What goes up is then counted from the commits known to be there.
    repoId: string; target: RepoTarget; head: string; remote: string | null; error?: string; status: PushStatus;
    // Where the push goes, as a hash. null where that is not certain, which by itself does not keep the push from being approved.
    targetId: string | null;
    // before: those from before the run, listed only here. Both are empty where nothing goes up. revived: listed in neither, commits that
    // the remote once had and has no more, so that this push would bring them back.
    commits: CommitLine[]; before: CommitLine[]; revived?: CommitLine[]; newUpstream: CommitLine[];
    unfinished?: Unfinished; // The push cannot be approved while a repository has it.
  }>;
};
/** What stands in a worktree beside its HEAD. files: the first of them; fileCount: all. */
export type Unfinished = { merging: boolean; files: string[]; fileCount: number };

export type Seen = NonNullable<FlowRun['decisions'][number]['seen']>;
/** What an approval is sent with. targetId is compared where it is given, and not kept. */
export type SeenInput = Record<string, Seen[string] & { targetId?: string }>;
type FolderOps = Pick<WorktreeOps, 'isMerging' | 'readChanges' | 'readStatus'>;
type Ops = { wt: FolderOps & Pick<WorktreeOps, 'checkOwnership' | 'currentBranch' | 'headOf'>; remote: RemoteOps };
type RepoNow = { repo: RunRepo; target: RepoTarget; targetId: string | null; worktree: string; head: string; read: RemoteRead; unfinished: Unfinished | null };

const FILES_SENT = 20;
const FILES_NAMED = 5;

const bad = (message: string) => new FlowError('bad_request', message);
const conflict = (message: string) => new FlowError('conflict', message);
const changedSince = (message: string) => new FlowError('conflict', message, undefined, 'changed');

/** Whether the worktree of a repository is still the one of the run, and on its branch */
export async function branchState(wt: Ops['wt'], run: FlowRun, { worktree, repoKey, branch }: RunRepo): Promise<Ownership> {
  if (isMultiRepo(run)) return wt.checkOwnership(worktree!, run.folderIds?.[worktree!], repoKey, branch!);
  // A run in one repository saves no identity of its folder.
  const current = await wt.currentBranch(worktree!);
  if (current === null) return 'detached';
  return current === `refs/heads/${branch}` ? 'ok' : 'other_branch';
}

/** What stands in a worktree beside its HEAD. mark: another one for any other content, also of the same files. */
export async function readFolder(wt: FolderOps, worktree: string, head: string): Promise<{ unfinished: Unfinished | null; mark: string }> {
  const merging = await wt.isMerging(worktree);
  const status = await wt.readStatus(worktree);
  const content = status.length > 0 ? await wt.readChanges(worktree, head) : null;
  const files = [...new Set(status.map((entry) => entry.path))];
  return {
    unfinished: merging || files.length > 0 ? { merging, files: files.slice(0, FILES_SENT), fileCount: files.length } : null,
    mark: createHash('sha256').update(JSON.stringify([merging, status, content?.tree, content?.stagedBlobs])).digest('hex'),
  };
}

export const readUnfinished = async (wt: FolderOps, worktree: string, head: string) => (await readFolder(wt, worktree, head)).unfinished;

export function unfinishedText({ merging, files, fileCount }: Unfinished): string {
  if (merging) return '끝나지 않은 병합이 있음';
  const more = fileCount > FILES_NAMED ? ` 외 ${fileCount - FILES_NAMED}개` : '';
  return `커밋하지 않은 변경이 있음: ${files.slice(0, FILES_NAMED).join(', ')}${more}`;
}

async function readRepo({ wt, remote }: Ops, run: FlowRun, repo: RunRepo): Promise<RepoNow> {
  const { repoId, worktree, target } = repo;
  if (!worktree || !target) throw conflict(`저장소 ${repoId}: 작업 폴더나 반영 대상이 없음`);
  try {
    const state = await branchState(wt, run, repo);
    if (state !== 'ok') throw conflict(`저장소 ${repoId}: ${OWNERSHIP_PROBLEM[state]}: ${worktree}`);
    // The folder last: a remote can take more than a minute.
    const read = await remote.readRemote(worktree, target);
    const targetId = await remote.targetIdOf(worktree, target);
    const head = await wt.headOf(worktree);
    return { repo, target, targetId, worktree, head, read, unfinished: await readUnfinished(wt, worktree, head) };
  } catch (err) {
    if (err instanceof FlowError) throw err;
    throw conflict(`저장소 ${repoId}: 상태를 읽지 못함: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const readRepos = (ops: Ops, run: FlowRun) => Promise.all(runRepos(run).map((repo) => readRepo(ops, run, repo)));

/**
 * former: where the remote branch was whenever the run, or the user, has read it. there: those of them that it is not known to have lost,
 * which is all there is to go by while it cannot be read.
 */
async function knownTips(remote: RemoteOps, run: FlowRun, repo: RunRepo): Promise<{ former: string[]; there: string[] }> {
  const { repoId, mergedUpstream, pushed } = repo;
  const read = Object.values(run.steps).flatMap(({ job }) =>
    [job?.startRemotes?.[repoId], job?.remotes?.[repoId], job?.push?.find((push) => push.repoId === repoId)?.remote]);
  const seen = run.decisions.map((decision) => decision.seen?.[repoId]?.remote);
  const lost = run.decisions.flatMap((decision) => decision.lost ?? []).filter((one) => one.repoId === repoId).flatMap(({ commits }) => commits.map(({ hash }) => hash));
  const known = [...read, ...seen, mergedUpstream, pushed, await remote.trackedCommit(repo.worktree!, repo.target!)]
    .filter((commit): commit is string => typeof commit === 'string');
  return { former: [...new Set([...known, ...lost])], there: [...new Set(known)].filter((commit) => !lost.includes(commit)) };
}

/** The commits that a push of head would bring back to the remote. now: where it is, or undefined where that is not known. */
export async function revivedBy(remote: RemoteOps, run: FlowRun, repo: RunRepo, head: string, now: string | undefined): Promise<{ there: string[]; revived: CommitLine[] }> {
  const { former, there: known } = await knownTips(remote, run, repo);
  const there = now === undefined ? known : [now];
  return { there, revived: await remote.revivedCommits(repo.worktree!, head, there, former) };
}

async function previewRepo(ops: Ops, run: FlowRun, now: RepoNow, targetBefore: string | null): Promise<PushPreview['repos'][number]> {
  const { remote } = ops;
  const { repo, target, targetId, worktree, head, read, unfinished } = now;
  const { status, error } = await remote.pushOf(worktree, repo, head, read);
  const base = repo.baseCommit!;
  const goesUp = async () => {
    const { there, revived } = await revivedBy(remote, run, repo, head, read.ok ? read.commit : undefined);
    const once = new Set(revived.map(({ hash }) => hash));
    const [commits, before] = await Promise.all([remote.aheadOf(worktree, head, [...there, base]), remote.aheadOf(worktree, base, there)]);
    const never = (found: CommitLine[]) => found.filter(({ hash }) => !once.has(hash));
    return { commits: never(commits), before: never(before), ...(revived.length > 0 && { revived }) };
  };
  return {
    repoId: repo.repoId, target, head, remote: read.ok ? read.commit : null, ...(read.ok ? {} : { error: error ?? read.error }), status,
    targetId: targetId === targetBefore ? targetId : null,
    ...(status === 'none' ? { commits: [], before: [] } : await goesUp()), newUpstream: read.ok ? await remote.aheadOf(worktree, read.commit, [head]) : [],
    ...(unfinished && { unfinished }),
  };
}

/** What an approval before a push is about, read anew. Of the step that pushes itself, what is left to push. */
export async function pushPreview(ops: Ops, run: FlowRun, nodeId: string): Promise<PushPreview> {
  const node = run.definition.nodes.find(({ id }) => id === nodeId);
  if (!node) throw bad(`단계가 없음: ${nodeId}`);
  const pushStep = isPush(node) ? nodeId : pushJobAfter(run.definition, nodeId);
  if (pushStep === null) throw bad('뒤에 푸시하는 단계가 없음');
  if (!run.steps[nodeId]?.pause) throw conflict('이 단계에는 기다리는 결정이 없음');
  const retest = retestJobBefore(run.definition, nodeId);
  const result = run.artifacts.filter((a) => a.active && a.nodeId === retest && a.job).at(-1)?.job ?? null;
  // Read before the remotes and after them, so that a commit is never shown for an address it was not read from.
  const targets = await Promise.all(runRepos(run).map(({ worktree, target }) => (worktree && target ? ops.remote.targetIdOf(worktree, target) : null)));
  const now = await readRepos(ops, run);
  try {
    return { pushStep, retest, result, repos: await Promise.all(now.map((repo, i) => previewRepo(ops, run, repo, targets[i]))) };
  } catch (err) {
    throw conflict(`푸시할 내용을 읽지 못함: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function isSeen(value: unknown): value is SeenInput {
  const isOne = (entry: unknown) => {
    const { head, remote, targetId } = (entry ?? {}) as Partial<SeenInput[string]>;
    return typeof head === 'string' && (remote === null || typeof remote === 'string') && (targetId === undefined || typeof targetId === 'string');
  };
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isOne);
}

/**
 * Reads every repository again, and throws unless each is still as the person saw it, with nothing left to commit. Gives what the
 * approval is recorded with.
 */
export async function confirmSeen(ops: Ops, run: FlowRun, seen: unknown): Promise<Seen> {
  const repoIds = runRepos(run).map(({ repoId }) => repoId);
  if (!isSeen(seen) || Object.keys(seen).length !== repoIds.length || !repoIds.every((repoId) => Object.hasOwn(seen, repoId))) {
    throw bad('화면에서 본 내용이 빠졌거나 올바르지 않음. 저장소마다 본 HEAD와 원격 커밋을 함께 보내야 함');
  }
  const now = await readRepos(ops, run).catch((err) => {
    throw err instanceof FlowError ? new FlowError(err.code, err.message, err.details, 'changed') : err;
  });
  const changed = now.filter(({ repo: { repoId }, targetId, head, read }) => {
    const saw = seen[repoId];
    return saw.head !== head || saw.remote !== (read.ok ? read.commit : null) || (saw.targetId !== undefined && saw.targetId !== targetId);
  });
  if (changed.length > 0) {
    throw changedSince(`화면을 연 뒤 저장소가 바뀌어 승인하지 않음: ${changed.map(({ repo }) => repo.repoId).join(', ')}. 바뀐 내용을 다시 확인해야 함`);
  }
  const left = now.flatMap(({ repo: { repoId }, unfinished }) => (unfinished ? [`${repoId}: ${unfinishedText(unfinished)}`] : []));
  if (left.length > 0) {
    throw changedSince(`작업 폴더에 커밋하지 않은 것이 남아 있어 승인하지 않음. 다시 테스트하거나 고칠 점을 적어 되돌려야 함\n${left.join('\n')}`);
  }
  return Object.fromEntries(repoIds.map((repoId) => [repoId, { head: seen[repoId].head, remote: seen[repoId].remote }]));
}
