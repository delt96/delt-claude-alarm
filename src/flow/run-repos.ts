import type { Attempt, FlowRun, RunRepo } from './types.js';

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
  }];
}

export function findRepo(run: FlowRun, repoId: string): RunRepo | undefined {
  return runRepos(run).find((repo) => repo.repoId === repoId);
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
