import { findRepo, isMultiRepo, readRunHead, runRepos } from './run-repos.js';
import { heldRepos } from './schedule.js';
import type { StepContext } from './steps.js';
import type { FlowRun, StrayAnswer, StrayPause, StrayRepo } from './types.js';
import { OTHERS_MERGE, stagedProblem } from './worktree.js';

const LISTED_MAX = 100;

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** What stands in the run worktree of a repository beyond its confirmed commit, or null. The worktree and its index stay as they are. */
export async function readStray({ wt }: Pick<StepContext, 'wt'>, run: FlowRun, repoId: string): Promise<StrayRepo | null> {
  const { worktree = '', confirmedHead: confirmed = '' } = findRepo(run, repoId)!;
  const none = { repoId, worktree, confirmed, files: [], fileCount: 0, commits: [], commitCount: 0 };
  const at = await readRunHead(wt, run, repoId);
  if (!at.ok) return { ...none, blocked: at.problem };
  const { head } = at;
  try {
    // Committed as they are, the files of such a merge would lose what they were merged from. It may show no change at all.
    const isMerging = await wt.mergeOfOthers(worktree);
    const changes = await wt.readChanges(worktree, head);
    if (!isMerging && !changes && head === confirmed) return null;
    const { tree, files, stagedOnly } = changes ?? { tree: (await wt.commitParts(worktree, head)).tree, files: [], stagedOnly: [] };
    const problem = isMerging ? OTHERS_MERGE : stagedOnly.length > 0 ? stagedProblem(stagedOnly) : undefined;
    const taskOf = new Map(Object.values(run.steps).flatMap(({ attempts }) => attempts)
      .flatMap(({ lane, checkpoint }) => (lane === undefined ? [] : checkpoint.commits.map((hash) => [hash, lane] as const))));
    const commits = (head === confirmed ? [] : await wt.branchCommits(worktree, confirmed, head)).map(({ hash, subject, parents }) => {
      const merge = parents.length > 1 ? taskOf.get(parents[1]) : undefined;
      return { hash, subject, ...(merge !== undefined && { merge }) };
    });
    return {
      ...none, ...(problem === undefined ? { head, tree } : { blocked: `저장소 ${repoId}: ${problem}` }),
      files: files.slice(0, LISTED_MAX), fileCount: files.length, commits: commits.slice(-LISTED_MAX), commitCount: commits.length,
    };
  } catch (err) {
    return { ...none, blocked: `저장소 ${repoId}: 변경을 읽지 못함: ${messageOf(err)}` };
  }
}

/**
 * The repositories of the run with changes that nobody has been asked about yet. except: a repository whose changes can be
 * those of the task at work there.
 */
export async function findStrays(ctx: StepContext, except?: string): Promise<StrayRepo[]> {
  const run = ctx.run();
  if (!isMultiRepo(run)) return [];
  const held = heldRepos(run.steps[ctx.node.id]);
  const found = await Promise.all(runRepos(run).filter(({ repoId }) => repoId !== except && !held.has(repoId))
    .map(({ repoId }) => readStray(ctx, run, repoId)));
  return found.filter((stray) => stray !== null);
}

/** foundBy is no more than where it showed: the tasks at work beside that one can have made the changes as well. */
export function strayPause(ctx: StepContext, repos: StrayRepo[], foundBy?: string, earlier: string[] = []): StrayPause {
  const atWork = Object.entries(ctx.run().steps[ctx.node.id].tasks ?? {})
    .filter(([, { status }]) => status === 'running' || status === 'reviewing' || status === 'merge_wait').map(([taskId]) => taskId);
  const running = [...new Set([...earlier, ...atWork])].filter((taskId) => taskId !== foundBy);
  return { kind: 'stray_changes', repos, ...(foundBy !== undefined && { foundBy }), running };
}

type Settled = { type: 'done' | 'stale' } | { type: 'again'; repo: StrayRepo };

async function settleAnswer(ctx: StepContext, { repoId, approved, foundBy }: StrayAnswer): Promise<Settled> {
  // confirmedHead moves in the same save that ends the answer: one without the other would ask about the same changes again.
  const end = (confirmedHead?: string): Settled => (ctx.progress((s, r) => {
    s.strayAnswers = s.strayAnswers?.filter((answer) => answer.repoId !== repoId);
    if (confirmedHead !== undefined) findRepo(r, repoId)!.confirmedHead = confirmedHead;
  }) ? { type: 'done' } : { type: 'stale' });
  const look = async (): Promise<Settled> => {
    const repo = await readStray(ctx, ctx.run(), repoId);
    return repo ? { type: 'again', repo } : end();
  };
  if (!approved) return look();

  const { worktree, branch } = findRepo(ctx.run(), repoId)!;
  const at = await readRunHead(ctx.wt, ctx.run(), repoId);
  if (at.ok && at.head !== approved.head) {
    // Committed already by a hub that died before it saved so.
    const { tree, parents } = await ctx.wt.commitParts(worktree!, at.head);
    if (tree === approved.tree && parents.length === 1 && parents[0] === approved.head) {
      await ctx.wt.matchIndex(worktree!, at.head, approved.head);
      return end(at.head);
    }
  }
  const now = await look();
  if (now.type !== 'again' || now.repo.head !== approved.head || now.repo.tree !== approved.tree) return now;
  if (now.repo.fileCount === 0) return end(approved.head);
  if (!ctx.alive()) return { type: 'stale' };
  const commit = await ctx.wt.commitTree(worktree!, branch!, approved, `flow: 확인한 변경${foundBy === undefined ? '' : ` (${foundBy} 뒤에 발견)`}`);
  if (commit === null) return look();
  await ctx.wt.matchIndex(worktree!, commit, approved.head);
  return end(commit);
}

/**
 * Carries out answers that belong together, in the turn of the merges: nothing else may move a run branch meanwhile. pause asks
 * again about what is not as it was answered. An answer that fails stays for the next try.
 */
export async function settleAnswers(
  ctx: StepContext, answers: StrayAnswer[],
): Promise<{ type: 'done' } | { type: 'stale' } | { type: 'pause'; pause: StrayPause } | { type: 'fail'; error: string }> {
  const again: StrayRepo[] = [];
  for (const answer of answers) {
    let settled: Settled;
    try {
      settled = await settleAnswer(ctx, answer);
    } catch (err) {
      return { type: 'fail', error: `저장소 ${answer.repoId}: 확인한 변경을 처리하지 못함: ${messageOf(err)}` };
    }
    if (settled.type === 'stale') return { type: 'stale' };
    if (settled.type === 'again') again.push(settled.repo);
  }
  if (again.length === 0) return { type: 'done' };
  const asked = new Set(again.map(({ repoId }) => repoId));
  // The caller saves the pause right after this. A hub that dies in between finds the changes again by itself.
  if (!ctx.progress((s) => { s.strayAnswers = s.strayAnswers?.filter(({ repoId }) => !asked.has(repoId)); })) return { type: 'stale' };
  return { type: 'pause', pause: strayPause(ctx, again, answers[0].foundBy, answers.flatMap(({ running }) => running)) };
}
