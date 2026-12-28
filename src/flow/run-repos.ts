import type { Attempt, FlowRun, RepoGit, RunRepo } from './types.js';
import { OWNERSHIP_PROBLEM, type WorktreeOps } from './worktree.js';

export function isMultiRepo(run: FlowRun): run is FlowRun & { repos: RunRepo[] } {
  return run.repos !== undefined;
}

// The entry of a single run is made up on every read: changing it does not change the run.
export function runRepos(run: FlowRun): RunRepo[] {
  if (isMultiRepo(run)) return run.repos;
  const { repoId, repoKey, worktree, branch, baseCommit, lastCommit } = run;
  return [{
    repoId,
    repoKey,
    // Runs saved before repoPath existed kept the path itself in repoKey.
    repoPath: run.repoPath ?? repoKey,
    state: worktree !== undefined ? 'ready' : baseCommit !== undefined ? 'cleaned' : 'planned',
    ...(worktree !== undefined && { worktree }),
    ...(branch !== undefined && { branch }),
    ...(baseCommit !== undefined && { baseCommit }),
    ...(lastCommit !== undefined && { lastCommit }),
    ...run.repoGit,
  }];
}

export function findRepo(run: FlowRun, repoId: string): RunRepo | undefined {
  return runRepos(run).find((repo) => repo.repoId === repoId);
}

/** A key that is there but undefined is taken out. */
export function setRepoGit(run: FlowRun, repoId: string, patch: Partial<RepoGit>): void {
  const repo = findRepo(run, repoId);
  if (!repo) throw new Error(`Repository ${repoId} is not in run ${run.id}.`);
  const git: RepoGit = isMultiRepo(run) ? repo : (run.repoGit ??= {});
  Object.assign(git, patch);
  for (const key of Object.keys(patch) as Array<keyof RepoGit>) if (git[key] === undefined) delete git[key];
}

export function usesRepo(run: FlowRun, repoId: string): boolean {
  return findRepo(run, repoId) !== undefined;
}

// False again once the run is cleaned up. To find a start that broke off, use isStartUnfinished.
export function isStarted(run: FlowRun): boolean {
  return run.worktree !== undefined;
}

// Never true for a single run: it records its branch and worktree together, after both are made.
export function isStartUnfinished(run: FlowRun): boolean {
  return run.branch !== undefined && run.worktree === undefined;
}

export function hasLeftovers(run: FlowRun): boolean {
  return run.worktree !== undefined || run.branch !== undefined;
}

export function onlyRootLeft(run: FlowRun): boolean {
  return isMultiRepo(run) && hasLeftovers(run) && run.repos.every(({ state }) => state === 'cleaned');
}

export function commitsIn(run: FlowRun, attempt: Attempt, repoId: string): string[] {
  if (attempt.repoWork) return Object.hasOwn(attempt.repoWork, repoId) ? attempt.repoWork[repoId].commits : [];
  const owner = attempt.repoId ?? (isMultiRepo(run) ? undefined : run.repoId);
  return owner === repoId ? attempt.checkpoint.commits : [];
}

export function recordedCommits(run: FlowRun, repoId: string): ReadonlySet<string> {
  return new Set(Object.values(run.steps).flatMap(({ attempts }) => attempts.flatMap((attempt) => commitsIn(run, attempt, repoId))));
}

// A call that built a task, not one that fixed it. What a call over every repository began at is in repoWork, so its role tells.
export function isBuildCall(attempt: Attempt): boolean {
  return attempt.repoWork ? attempt.role === 'implement' : attempt.checkpoint.headBefore !== undefined;
}

export function awaitsCommitIn(attempt: Attempt, repoId: string): boolean {
  if (attempt.pendingCommit === undefined) return false;
  if (attempt.repoWork) return attempt.repoWork[repoId]?.status === 'pending';
  return attempt.repoId === undefined || attempt.repoId === repoId;
}

// Mixes the repositories of a multi run; use repoCheckpoint there.
export function lastCheckpoint(run: FlowRun): string | undefined {
  let best: { at: number; commit: string } | undefined;
  for (const step of Object.values(run.steps)) {
    for (const a of step.attempts) {
      const commit = a.checkpoint.commits.at(-1);
      if (commit && (!best || a.startedAt >= best.at)) best = { at: a.startedAt, commit };
    }
  }
  return best?.commit;
}

export function repoCheckpoint(run: FlowRun, repoId: string): string | undefined {
  if (isMultiRepo(run)) return findRepo(run, repoId)?.confirmedHead;
  return repoId === run.repoId ? lastCheckpoint(run) : undefined;
}

type HeadOps = Pick<WorktreeOps, 'checkOwnership' | 'headOf' | 'isAncestor'>;
export type HeadRead = { ok: true; head: string } | { ok: false; problem: string };

async function readHead(
  wt: HeadOps, run: FlowRun, repoId: string, at: { worktree?: string; branch?: string; from?: string }, broken: (from: string) => string,
): Promise<HeadRead> {
  const no = (what: string) => ({ ok: false as const, problem: `저장소 ${repoId}: ${what}` });
  const { worktree, branch, from } = at;
  const repoKey = findRepo(run, repoId)?.repoKey;
  if (!worktree || !branch || !repoKey || !from) return no('worktree 정보가 없음');
  try {
    const owned = await wt.checkOwnership(worktree, run.folderIds?.[worktree], repoKey, branch);
    if (owned !== 'ok') return no(`${OWNERSHIP_PROBLEM[owned]}: ${worktree}`);
    const head = await wt.headOf(worktree);
    if (head !== from && !(await wt.isAncestor(worktree, from, head))) return no(`${broken(from.slice(0, 12))}: ${worktree}`);
    return { ok: true, head };
  } catch (err) {
    return no(`상태를 확인하지 못함: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The HEAD of a repository's run worktree in a run over several, once it is sure that Git there answers for that worktree and
 * that HEAD goes on from the last commit the hub recorded.
 */
export function readRunHead(wt: HeadOps, run: FlowRun, repoId: string): Promise<HeadRead> {
  const { worktree, branch, confirmedHead } = findRepo(run, repoId) ?? {};
  return readHead(wt, run, repoId, { worktree, branch, from: confirmedHead },
    (from) => `실행 브랜치가 마지막으로 기록한 커밋(${from})에서 이어지지 않음`);
}

/** The same for the worktree of a task built side by side. Without from, HEAD has to go on from where the task branched off. */
export function readTaskHead(
  wt: HeadOps, run: FlowRun, { nodeId, taskId, repoId, from }: { nodeId: string; taskId: string; repoId: string; from?: string },
): Promise<HeadRead> {
  const { worktree, branch, headBefore } = run.steps[nodeId]?.tasks?.[taskId] ?? {};
  return readHead(wt, run, repoId, { worktree, branch, from: from ?? headBefore },
    (commit) => `작업 ${taskId}의 브랜치가 ${commit}에서 이어지지 않음`);
}

/** readRunHead of every repository of the run: the heads by repository id, or what is wrong with each that has a problem */
export async function readRunHeads(
  wt: HeadOps, run: FlowRun,
): Promise<{ ok: true; heads: Record<string, string> } | { ok: false; problems: string[] }> {
  const heads: Record<string, string> = {};
  const problems: string[] = [];
  const found = await Promise.all(runRepos(run).map(async ({ repoId }) => ({ repoId, read: await readRunHead(wt, run, repoId) })));
  for (const { repoId, read } of found) {
    if (read.ok) heads[repoId] = read.head;
    else problems.push(read.problem);
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, heads };
}

const RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function isReservedName(id: string): boolean {
  return RESERVED_NAME.test(id);
}

// Repository ids become folder names side by side. Checked by the rules of Windows on every system, so a set of ids is valid everywhere or nowhere.
export function folderNameProblems(repoIds: string[]): string[] {
  const unique = [...new Set(repoIds)];
  const sameFolder = new Map<string, string[]>();
  for (const id of unique) sameFolder.set(id.toLowerCase(), [...(sameFolder.get(id.toLowerCase()) ?? []), id]);
  return [
    ...unique.filter(isReservedName).map((id) => `Windows 예약 이름이라 저장소 id로 쓸 수 없음: ${id}`),
    ...unique.filter((id) => repoIds.indexOf(id) !== repoIds.lastIndexOf(id)).map((id) => `같은 저장소를 두 번 이상 고름: ${id}`),
    ...[...sameFolder.values()].filter((ids) => ids.length > 1).map((ids) => `대소문자만 다른 저장소 id는 함께 쓸 수 없음: ${ids.join(', ')}`),
  ];
}
