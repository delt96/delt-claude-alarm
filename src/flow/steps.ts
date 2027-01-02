import { isRecord } from '../shared/usage-limits.js';
import { jsonFromText, refusedError, type AgentRequest, type AgentResult } from './agents.js';
import { CONDUCTOR_SCHEMAS, MAX_CONDUCTOR_EXTRA, conductorExtras, parseBriefAnswer, parseNext, parseRulings, type ConsultResult } from './conductor.js';
import { mainPath, reviewTargetOf } from './definition.js';
import { finishReport } from './finish.js';
import { GUIDE_MARK, GUIDE_RULE, countProblems, findingLines, findingsText, settleRulings } from './guide.js';
import { jobStep } from './job.js';
import { carriesTo } from './job-rules.js';
import type { MadeWork } from './job-decisions.js';
import { lostNow, pushReport, type LostNow } from './job-result.js';
import { earlierSection, judgeSection, keptAs, keptLines, numberRuled, repeatCount, roundOf, saveRulings, type RuledItem } from './kept.js';
import { mergeWaits } from './limit-wait.js';
import { loopStep, roundSummaryLine } from './loop.js';
import { messageText, photosOf } from './photos.js';
import { runParallel } from './parallel.js';
import { openAnswers } from './schedule.js';
import { findStrays, settleAnswers, strayPause } from './stray.js';
import type { CommandResult } from './commands.js';
import type { AllowedCommand } from './policy.js';
import { changeRange, type ChangeRange, type RemoteOps } from './remote.js';
import { writeReviewFiles, type ReviewChange, type ReviewFiles } from './review-files.js';
import { fixAssignee, nodeRoles, reviewersOf, roleLabel, taskReviewOf } from './roles.js';
import { FINDING_WHYS, LATE_REASON, RECHECK_RULES, isLate, isRecheck, lateSection, overrules, planLeftSection, sentBackAgain, settleLate, verdictAgain } from './recheck.js';
import { findRepo, isBuildCall, isMultiRepo, lastCheckpoint, readRunHead, readRunHeads, readTaskHead, repoCheckpoint, type HeadRead } from './run-repos.js';
import { parsePlanTasks, planTaskFormat, wholeAsOneTask } from './tasks.js';
import { setFilesAside } from './temp-files.js';
import { isBlank } from './text.js';
import { higherTier, markFormatLine, markWords, matches, taskFacts, tierFor } from './tiers.js';
import type {
  ArtifactRecord, Assignee, Attempt, AttemptRole, ConductorEntry, ConductorKind, FlowRun, LimitSnapshot, LimitWait, Pause, PlanTask, ReviewFinding,
  ReviewRound, RoleList, RuledFinding, Ruling, RunRepo, StepKind, StepNode, StepState, TaskReview, TaskStatus, ThreadRef,
} from './types.js';
import { CommitRefused, type CommitLine, type WorktreeOps } from './worktree.js';

export { lastCheckpoint };

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type PauseBody = DistributiveOmit<Pause, 'visit'>;

// Runs inside the write that changes the step's state: rulings saved on their own would read as the earlier ones of the
// same round after a hub that died in between.
export type SaveRulings = (step: StepState) => void;

export type StepOutcome =
  | { type: 'done'; save?: SaveRulings }
  | { type: 'pause'; pause: PauseBody; save?: SaveRulings }
  | { type: 'fail'; error: string; note?: string } // note: what the reason has to say as well when onFail skips the step.
  | { type: 'rework'; to: string; findings: ReviewFinding[]; save?: SaveRulings }
  | { type: 'skip'; visit: number; detail: string } // As a person chose at the stop of that visit.
  // The push was approved for something else than what is there now. made: by repository, what its calls had committed until then.
  | { type: 'lapsed'; detail: string; made?: Record<string, MadeWork> }
  | { type: 'stale' }
  | { type: 'idle' };

// resumed: the call goes on with call.threadRef; a new conversation needs its context written into the brief again.
export type BriefPick = { used: Assignee; index: number; resumed: boolean };

export type AgentCall = {
  roles: Assignee[];
  limitKind: StepKind;
  brief: string | ((pick: BriefPick) => string);
  writes: boolean;
  // The AI task of a job step itself. A call that only reads must not have it, also inside such a step.
  job?: AgentRequest['job'];
  taskId?: string;
  // Runs over several repositories only: the one whose worktree is cwd. A writing call must have it or everyRepo.
  repoId?: string;
  // Runs over several repositories only: the call may change all of them, from the folder around them.
  everyRepo?: true;
  headBefore?: string;
  cwd?: string;
  lane?: string;
  slot?: string;
  side?: { parent?: string };
  readDirs?: string[];
  withAsk?: true;
  tier?: string;
  reviewer?: number;
  round?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  // Called once the attempt is recorded, so a caller that stopped waiting knows whether a call went out.
  onLaunch?: () => void;
  threadRef?: ThreadRef;
  // Threads to choose from by the model the call ends up using; tried before threadRef.
  threads?: ThreadRef[];
  outputSchema?: object;
  keepThread: boolean;
  commitMessage?: string;
  taskFix?: boolean;
  role?: AttemptRole;
};

// everyRepo: worktree is the plain folder around the repositories, where Git must not run.
export type Place = { worktree: string; lane?: string; repoId?: string; everyRepo?: true };

export type CallResult =
  | { type: 'ok'; attemptId: string; result: AgentResult; used: Assignee; index: number }
  | { type: 'pause'; pause: PauseBody }
  | { type: 'stale'; attemptId?: string };

export type NewArtifact = { text: string } & Pick<ArtifactRecord, 'kind' | 'tasks' | 'review' | 'job' | 'copyOf'>;

export type StepRepo = { repoId: string; worktree: string; repoPath: string; baseCommit: string };

export interface StepContext {
  readonly runId: string;
  readonly node: StepNode;
  readonly fresh: boolean;
  // Every repository of the run, a single one included.
  readonly repos: StepRepo[];
  // With several repositories: the plain folder around their worktrees, never a place to run Git in.
  readonly worktree: string;
  readonly repoPath: string; // The first repository.
  readonly baseCommit: string; // Throws with several repositories: each has its own in repos.
  readonly wt: WorktreeOps;
  readonly remote: RemoteOps;
  // The folder of the MCP files made for single calls.
  readonly mcpDir: string;
  // Runs over several repositories only: the identity of a folder the hub made, or that the folder is gone. Saved even after
  // the context died, since the cleanup removes no folder without a record.
  saveFolder(folder: string, folderId: string | undefined): void;
  // Aborted once the context dies or abortAll cuts it; for work that is not an agent call, such as a check command.
  readonly signal: AbortSignal;
  now(): number;
  run(): FlowRun;
  callAgent(call: AgentCall): Promise<CallResult>;
  consult(kind: ConductorKind, question: string, schema?: object, lane?: string): Promise<ConsultResult>;
  logConductor(entry: Omit<ConductorEntry, 'at' | 'nodeId'>, progress?: (step: StepState) => void): boolean;
  pausedTask(taskId: string): void;
  liveSideIds(): ReadonlySet<string>;
  // commits ends the pending commit, and so does refused. confirmedHead, in a run over several repositories, is the tip they leave in the
  // one of the call.
  settle(attemptId: string, patch: { outcome: 'completed' | 'failed'; error?: string; commits?: string[]; confirmedHead?: string; refused?: true }): boolean;
  progress(mutate: (step: StepState, run: FlowRun) => void, attemptId?: string): boolean;
  // The document of a review or an AI task also takes the place of the step's live ones.
  writeArtifact(attemptId: string | null, artifact: NewArtifact): ArtifactRecord | null;
  readArtifact(record: ArtifactRecord): string;
  // The brief section on the run's photos, '' without one; at: those of the chat message sent then only.
  photos(at?: number): string;
  // undefined when the run has no photo
  photoDir(): string | undefined;
  // The stop a call would make over a photo file that is gone, for what is asked once and then kept.
  photosMissing(): StepOutcome | null;
  // A file of this run kept beside the run files, outside the worktree; its folder is made by the first write.
  runFile(name: string): string;
  // The allowed command as the config reads now.
  command(id: string): AllowedCommand | null;
  // Runs an allowed command in the run's worktree. It is cut when the context dies, and stop() waits for it as for an agent call.
  runCommand(cmd: AllowedCommand, vars: Record<string, string>): Promise<CommandResult>;
  // Settles on the next notify or when this context dies. Called after the death it never settles: race it with the work being waited on.
  waitChange(): Promise<void>;
  // A limit_wait body only when every entry of the list is over its limit.
  checkLimit(roles: Assignee[], kind: StepKind): Promise<PauseBody | null>;
  // The engine's own test: false once the context is dead or the engine stopped, even if the run file still reads running.
  alive(): boolean;
  // Cuts every call in flight and makes the context refuse new calls and writes (alive() turns false). Unlike death it
  // leaves the executor's outcome to the engine, whose write of it does not go through the context.
  abortAll(): void;
}

export const BRIEF_HEAD = {
  chat: '설계 대화 단계다. 사용자와 대화하며 작업을 함께 설계한다. 파일을 만들거나 고치지 말고 답만 한다.',
  summary: '설계 대화를 끝낸다. 지금까지 합의한 내용을 설계 문서 하나로 정리해 마크다운 본문만 답한다. 파일을 만들거나 고치지 않는다.',
  write: '작성 단계다. 아래 입력과 지시로 문서를 쓴다. 파일을 만들거나 고치지 말고 문서 본문(마크다운)만 답한다.',
  implement: '구현 단계다. 지금 폴더(이 실행의 worktree)에서 아래 작업 하나를 구현한다. 커밋은 하지 않는다(허브가 작업마다 커밋한다).',
  fix: '수정 단계다. 지금 폴더(이 실행의 worktree)에서 아래 지적을 고친다. 커밋은 하지 않는다(허브가 커밋한다).',
  implementRepos: '구현 단계다. 아래 참여 저장소에서 작업 하나를 구현한다. 커밋은 하지 않는다(허브가 바뀐 저장소마다 커밋한다).',
  fixRepos: '수정 단계다. 아래 참여 저장소에서 지적을 고친다. 커밋은 하지 않는다(허브가 바뀐 저장소마다 커밋한다).',
  review: '리뷰 단계다. 아래 변경을 검토한다. 파일을 만들거나 고치지 않는다.',
  reviewDoc: '검토 단계다. 아래 문서를 검토한다. 필요하면 저장소를 읽어 빠진 것, 틀린 것, 서로 맞지 않는 것을 찾는다. 파일을 만들거나 고치지 않는다.',
  conductor: '지휘 단계다. 이 흐름 실행의 판단을 맡는다. 파일을 만들거나 고치지 않는다. 묻는 것에 정해진 형식으로만 답한다.',
  helper: '도움 요청이다. 다른 AI가 작업 중에 의견을 묻는다. 파일을 만들거나 고치지 않고 답만 한다.',
  loop: '반복 구현 단계다. 지금 폴더(이 실행의 worktree)에서 아래 성공 목표를 향해 한 바퀴 작업한다. 커밋은 하지 않는다(허브가 바퀴마다 커밋한다).',
  judge: '판정 단계다. 아래 성공 목표가 지금 worktree에서 이뤄졌는지 본다. 파일을 만들거나 고치지 않는다.',
  job: 'AI 작업 단계다. 아래 지시를 이 실행의 작업 폴더에서만 한다. 원래 폴더의 파일과 브랜치는 바꾸지 않는다. 커밋은 직접 한다(허브가 커밋하지 않는다). 확신이 없으면 진행하지 말고 stopped로 답한다.',
  question: '끝난 실행에 대한 질문이다. 아래 기록과 읽을 수 있는 파일을 보고 답한다. 파일을 만들거나 고치지 않는다. 확인한 것과 짐작한 것을 구분하고, 알 수 없는 것은 알 수 없다고 적는다. 이 자리에서는 다음 메시지에서도 아무것도 바꿀 수 없으므로 고쳐 주겠다고 제안하지 말고, 바꾸려면 새 실행이 필요하다고 알린다.',
};

const SEVERITIES = new Set(['critical', 'important', 'minor']);

// Codex structured output needs every property required and no extra keys, so an absent file is null.
export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'reject'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'title', 'detail', 'file'],
        properties: {
          severity: { type: 'string', enum: ['critical', 'important', 'minor'] },
          title: { type: 'string' },
          detail: { type: 'string' },
          file: { type: ['string', 'null'] },
        },
      },
    },
  },
};

const { items: FINDING_SCHEMA } = REVIEW_SCHEMA.properties.findings;
export const RECHECK_SCHEMA = {
  ...REVIEW_SCHEMA,
  properties: {
    ...REVIEW_SCHEMA.properties,
    findings: {
      type: 'array',
      items: {
        ...FINDING_SCHEMA,
        required: [...FINDING_SCHEMA.required, 'why'],
        properties: { ...FINDING_SCHEMA.properties, why: { type: 'string', enum: FINDING_WHYS } },
      },
    },
  },
};
export const schemaFor = (again: boolean) => (again ? RECHECK_SCHEMA : REVIEW_SCHEMA);

const reviewFormat = (again: boolean) => [
  '# 답 형식',
  `JSON 객체 하나로만 답한다: {"verdict":"pass"|"reject","findings":[{"severity":"critical"|"important"|"minor","title":"...","detail":"...","file":"경로 또는 null"${
    again ? `,"why":${FINDING_WHYS.map((why) => `"${why}"`).join('|')}` : ''}}]}`,
  again ? '반려할 수 있는 지적이 있으면 verdict를 reject로, 없으면 pass로 한다. 찾은 지적은 pass여도 findings에 모두 적는다.'
    : '고쳐야 할 것이 있으면 verdict를 reject로 하고 findings에 적는다.',
  '도구나 명령이 막혀 확인하지 못했다는 사실만으로 reject하지 않는다. 읽을 수 있는 내용으로 판단하고, 확인하지 못한 것은 minor 지적으로 적는다.',
].join('\n');
// Beside reviewFormat where a review covers several repositories.
const REPOS_REVIEW = [
  '저장소끼리 맞지 않는 곳(API와 그것을 부르는 코드 등)도 확인한다.',
  'findings의 file은 저장소 id부터 적는다: <저장소 id>/경로',
].join('\n');
export const REVIEW_DIFF_LIMIT = 32_768;

// A change too long for a brief, whose whole diff is in file for reviewers that cannot run Git.
async function cutDiff(ctx: StepContext, { worktree, from, to }: ReviewChange, start: string, file: string, heading = '##', commands = ''): Promise<string> {
  const { stat, files } = await ctx.wt.diffSummary(worktree, from, to);
  return join([
    `${heading} 변경 통계`, stat, `${heading} 변경 파일`, files,
    `아래는 diff의 앞부분이다. 전체 diff는 다음 파일에 있다. 잘린 부분과 지워진 내용까지 이 파일을 끝까지 읽고 검토한다. 바이너리 파일은 바뀐 사실만 적혀 있다.\n${file}`,
    commands,
    `${heading} diff 앞부분\n${start}\n… (나머지는 위 파일로 확인)`,
  ]);
}

// What a short one leaves of its part goes to the longer ones, so that none pushes another out of the brief.
export function shareLimit(lengths: number[], limit: number): number[] {
  const shares = lengths.map(() => 0);
  let left = limit;
  lengths.map((length, i) => ({ length, i })).sort((a, b) => a.length - b.length).forEach(({ length, i }, at) => {
    shares[i] = Math.min(length, Math.floor(left / (lengths.length - at)));
    left -= shares[i];
  });
  return shares;
}

// By repository id. It waits for all of them, and an error names every one that failed.
export async function inEveryRepo<R extends { repoId: string }, T>(repos: R[], read: (repo: R) => Promise<T>): Promise<Record<string, T>> {
  const found = await Promise.allSettled(repos.map(read));
  const problems = found.flatMap((r, i) => (r.status === 'rejected' ? [`저장소 ${repos[i].repoId}: ${messageOf(r.reason)}`] : []));
  if (problems.length > 0) throw new Error(problems.join('\n'));
  return Object.fromEntries(found.map((r, i) => [repos[i].repoId, (r as PromiseFulfilledResult<T>).value]));
}

type DiffText = { text: string; files?: ReviewFiles };

export const commitLines = (commits: CommitLine[]) => commits.map(({ hash, subject }) => `- ${short(hash)} ${subject}`).join('\n') || '(없음)';

// For a reviewer that can run Git and works in the folder around the repositories.
const repoCommands = ({ repoId, from, to }: ReviewChange) => [
  '명령을 실행할 수 있으면 지금 폴더에서 다음 명령으로도 볼 수 있다.',
  `git -C ${repoId} diff --binary --no-ext-diff --no-textconv ${to === undefined ? from : `${from} ${to}`} --`,
  ...(to === undefined ? [`추적되지 않은 파일은 git -C ${repoId} ls-files --others --exclude-standard로 확인하고, 각 파일의 전체 내용을 읽는다.`] : []),
].join('\n');

// from: what to compare with, which need not be a commit.
type RunWork = Pick<ChangeRange, 'from' | 'notes'> & { commits: CommitLine[] };

const rangeIn = (ctx: StepContext, { repoId, worktree }: StepRepo) => changeRange(ctx.remote, worktree, findRepo(ctx.run(), repoId)!);

/** What the run itself has done in a repository, apart from what it merged */
async function runWork(ctx: StepContext, repo: StepRepo): Promise<RunWork> {
  const { from, exclude, notes } = await rangeIn(ctx, repo);
  return { from, notes, commits: await ctx.wt.commitsSince(repo.worktree, repo.baseCommit, exclude) };
}

// The changes of several repositories under a heading each, within the limit of one brief. files, the caller's to remove, has the whole of those cut.
async function reposDiff(ctx: StepContext, changes: ReviewChange[], folder: string, work?: Record<string, RunWork>): Promise<DiffText> {
  const read = await inEveryRepo(changes, ({ worktree, from, to }) => (to === undefined
    ? ctx.wt.diffSince(worktree, from, REVIEW_DIFF_LIMIT + 1) : ctx.wt.diffRange(worktree, from, to, REVIEW_DIFF_LIMIT + 1)));
  const diffs = changes.map(({ repoId }) => read[repoId]);
  const shares = shareLimit(diffs.map(({ length }) => length), REVIEW_DIFF_LIMIT);
  const cut = changes.filter((_change, i) => diffs[i].length > shares[i]);
  const files = cut.length > 0 ? await writeReviewFiles(ctx.wt, folder, cut) : undefined;
  try {
    const sections = await inEveryRepo(changes, async (change) => {
      const { repoId, from, to } = change;
      const i = changes.indexOf(change);
      const file = files?.files[repoId];
      const text = file === undefined ? diffs[i] || '(변경 없음)' : await cutDiff(ctx, change, diffs[i].slice(0, shares[i]), file, '###', repoCommands(change));
      const { commits: made = [], notes = [] } = work?.[repoId] ?? {};
      const listed = work !== undefined && (made.length > 0 || diffs[i] !== '');
      return join([
        [`## 저장소: ${repoId}`, `비교 범위: ${short(from)}..${to === undefined ? '작업 파일' : short(to)}`, ...notes].join('\n'),
        listed ? `### 커밋\n${commitLines(made)}` : '',
        listed && file === undefined ? `### 전체 변경\n${text}` : text,
      ]);
    });
    return { text: changes.map(({ repoId }) => sections[repoId]).join('\n\n'), files };
  } catch (err) {
    await files?.remove();
    throw err;
  }
}

async function reviewDiff(ctx: StepContext, diff: string, from: string, to?: string, worktree = ctx.worktree): Promise<string> {
  if (diff.length <= REVIEW_DIFF_LIMIT) return diff;
  const { stat, files } = await ctx.wt.diffSummary(worktree, from, to);
  const range = to ? `${from} ${to}` : from;
  return join([
    '## 변경 통계', stat, '## 변경 파일', files,
    '아래는 diff의 앞부분이다. worktree에서 다음 명령으로 전체 변경을 읽는다.',
    `git diff --binary --no-ext-diff --no-textconv ${range} --`,
    to ? '' : '추적되지 않은 파일은 git ls-files --others --exclude-standard로 확인하고, 각 파일의 전체 내용을 읽는다.',
    `## diff 앞부분\n${diff.slice(0, REVIEW_DIFF_LIMIT)}\n… (나머지는 위 명령으로 확인)`,
  ]);
}

const REVIEW_SHAPE_ERROR = '리뷰 응답이 {verdict, findings} 형식이 아님';

export const DONE: StepOutcome = { type: 'done' };
export const STALE: StepOutcome = { type: 'stale' };
export const fail = (error: string): StepOutcome => ({ type: 'fail', error });
export const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
export const short = (hash: string) => hash.slice(0, 12);

export function parseReview(value: unknown): { verdict: 'pass' | 'reject'; findings: ReviewFinding[] } | null {
  if (!isRecord(value) || (value.verdict !== 'pass' && value.verdict !== 'reject') || !Array.isArray(value.findings)) return null;
  const findings: ReviewFinding[] = [];
  for (const f of value.findings) {
    if (!isRecord(f) || !SEVERITIES.has(f.severity as string) || typeof f.title !== 'string' || typeof f.detail !== 'string') return null;
    if (f.file !== undefined && f.file !== null && typeof f.file !== 'string') return null;
    const why = FINDING_WHYS.find((known) => known === f.why);
    findings.push({ severity: f.severity as ReviewFinding['severity'], title: f.title, detail: f.detail, ...(typeof f.file === 'string' && { file: f.file }), ...(why && { why }) });
  }
  return { verdict: value.verdict, findings };
}

export { findingsText } from './guide.js';

type ReviewResult = NonNullable<ReviewRound['results'][number]>;

export function mergeVerdicts(results: ReviewResult[]): { verdict: 'pass' | 'reject'; findings: ReviewFinding[] } {
  const findings = results.flatMap(({ findings, by }) => findings.map((f) => ({ ...f, by })));
  return {
    verdict: results.some((r) => r.verdict === 'reject') ? 'reject' : 'pass',
    findings: findings.map((f, i) => ({ ...f, id: `F${i + 1}` })),
  };
}

export function roundVerdict(ctx: StepContext, results: ReviewResult[]): ReturnType<typeof mergeVerdicts> {
  if (ctx.run().definition.conductor || results.length > 1) return mergeVerdicts(results);
  return { verdict: results[0].verdict, findings: results[0].findings };
}

export type Judgment = { ask: boolean; findings: ReviewFinding[]; rulings: Ruling[]; summary: string; repeats: number; failed: boolean };

// null: the step is no longer live. ask: the person rules something new (an ask or autoProceed off), or the conductor's
// answer could not be used. Nothing is saved here. again: of a second review, where late findings are let be.
export async function judgeFindings(
  ctx: StepContext, found: ReviewFinding[], where: string, again: boolean, taskId?: string, lane?: string,
): Promise<Judgment | null> {
  const ids = found.map((f) => f.id!);
  // A copy of the step: numbering it gives the K numbers judgeSection shows and saveRulings will give.
  const step = ctx.run().steps[ctx.node.id];
  const section = judgeSection(step, taskId);
  const known = new Set(numberRuled(step, taskId).flatMap((entry) => (entry.left ? [] : [entry.id!])));
  const question = join([
    '# 물음: 리뷰 지적 판정',
    where,
    `# 지적\n${findingsText(found)}`,
    again ? lateSection(found) : '',
    section,
    '판정하기 전에 지적이 가리키는 코드를 읽고 맞는지 확인한다. 읽지 못한 것이 있으면 무엇을 읽지 못했는지 summary에 적는다.',
    '같은 문제를 다른 검토자가 적었으면 하나를 대표로 판정하고 나머지는 dupOf에 대표 id를 적고 keep으로 둔다.',
  ]);
  const answer = await ctx.consult('findings', question, CONDUCTOR_SCHEMAS.findings, lane);
  const read = answer.ok ? parseRulings(answer.value, ids, known) : null;
  const failure = read ? null : answer.ok ? '지휘자 응답 형식 오류' : answer.reason;
  const failed = failure !== null;
  const asked = ids.map((id): Ruling => ({ id, action: 'ask', reason: '' }));
  const opinion = ctx.run().definition.conductor?.autoProceed === false;
  const { findings, rulings: said } = read && again ? settleLate(found, read.rulings) : { findings: found, rulings: read?.rulings ?? asked };
  // Repeats go on without the person, which an opinion is not enough for when the finding has become one to send back.
  const rulings = !opinion ? said : said.map((ruling): Ruling => {
    const kept = numberRuled(step, taskId).find(({ id }) => id === ruling.sameAs);
    const isOverruled = kept && findings.some((f) => (f.id === ruling.id || said.find(({ id }) => id === f.id)?.dupOf === ruling.id) && overrules(f, kept));
    if (!isOverruled || ruling.changed !== undefined) return ruling;
    const { sameAs: _sameAs, ...rest } = ruling;
    return rest;
  });
  const unfiltered = known.size > 0 ? ' · 이미 두기로 한 지적을 가리지 못해 모두 보입니다' : '';
  const summary = read?.summary ?? `지휘자 판정 실패: ${failure}${unfiltered}`;
  const repeats = repeatCount(rulings);
  const fresh = findings.length - repeats;
  const count = (action: Ruling['action']) => rulings.filter((r) => r.action === action).length;
  if (!ctx.logConductor({
    kind: 'findings', ...(taskId !== undefined && { taskId }), decision: `고침 ${count('fix')} · 둠 ${count('keep')} · 사람에게 ${count('ask')}`,
    reason: summary, findingIds: ids, by: answer.ok ? answer.by : '지휘자', ...(repeats > 0 && { repeats }),
    // With nothing new the step goes on by itself, and the approval's review history leaves opinions out.
    applied: failed ? 'failed' : opinion && fresh > 0 ? 'opinion' : 'auto',
  })) return null;
  const ask = failed || (fresh > 0 && (opinion || count('ask') > 0));
  return { ask, findings, rulings, summary, repeats, failed };
}

// What a review's verdict leaves to fix, how many problems it found and what saves its rulings, or the question that stops it for the person.
// again: of a second review that was told what it may send back, which a look at only the fix is not.
// carry: the review is out of rounds and takes what it leaves to an approval, so it never stops here. leave: what saves the findings
// to fix as left, where the conductor may still allow another round instead.
// null: the step is no longer live.
export async function ruleReview(
  ctx: StepContext, { verdict, findings }: ReturnType<typeof mergeVerdicts>, where: string, again: boolean, taskId?: string, lane?: string, carry = false,
): Promise<{ stop: StepOutcome } | { fix: ReviewFinding[] | null; problems: number; save: SaveRulings; leave?: SaveRulings } | null> {
  const { definition } = ctx.run();
  const round = roundOf(ctx.run(), ctx.node.id, taskId);
  const toPush = again && carriesTo(definition, ctx.node.id) === 'push';
  const markLeft = (item: RuledItem): RuledItem =>
    (toPush && item.action === 'keep' && isLate(item.finding) && item.finding.severity === 'critical' ? { ...item, left: true } : item);
  const saving = (items: RuledItem[], by: RuledFinding['by']): SaveRulings => (step) => saveRulings(step, { items: items.map(markLeft), by, round, taskId });
  // Named by its K number, one let be before keeps the reason it has.
  const namedBefore = (finding: ReviewFinding) => {
    const step = ctx.run().steps[ctx.node.id];
    const sameAs = keptAs(step, finding, taskId);
    const kept = numberRuled(step, taskId).find(({ id }) => id === sameAs);
    return !kept || overrules(finding, kept) ? {} : { sameAs };
  };
  const letBe = (finding: ReviewFinding) => ({ action: 'keep' as const, reason: LATE_REASON, ...namedBefore(finding) });
  if (!definition.conductor) {
    const late = again ? findings.filter(isLate) : [];
    const open = again ? sentBackAgain({ verdict, findings }) : findings;
    const fix = (again ? open.length === 0 : verdict === 'pass') ? null : open;
    const items = [
      ...(fix ?? []).map((finding): RuledItem => (carry ? { finding, action: 'keep', left: true, ...namedBefore(finding) } : { finding, action: 'fix' })),
      ...late.map((finding): RuledItem => ({ finding, ...letBe(finding) })),
    ];
    return { fix: carry ? null : fix, problems: findings.length, save: saving(items, '검토자') };
  }
  if (findings.length === 0) return { fix: verdict === 'pass' || again || carry ? null : [], problems: 0, save: saving([], '지휘자') };
  const late = again ? findings.filter((finding) => isLate(finding) && finding.severity === 'minor') : [];
  const open = findings.filter((finding) => !late.includes(finding));
  const judged = open.length === 0 ? null : await judgeFindings(ctx, open, where, again, taskId, lane);
  if (open.length > 0 && !judged) return null;
  const named = new Map(judged?.findings.map((finding) => [finding.id, finding]));
  const all = findings.map((finding) => named.get(finding.id) ?? finding);
  const ids = findings.map(({ id }) => id);
  const rulings = [...late.map((finding): Ruling => ({ id: finding.id!, ...letBe(finding), unasked: true })), ...(judged?.rulings ?? [])]
    .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  const leaving = (ids: Set<string>): RuledItem[] =>
    settleRulings(all, rulings.map((ruling) => ({ ...ruling, action: 'keep' as const }))).items
      .map((item) => (ids.has(item.finding.id!) ? { ...item, left: true } : item));
  if (judged?.ask && carry) {
    // Nobody has ruled where the conductor failed or only gives its opinion.
    const undecided = judged.failed || definition.conductor.autoProceed === false;
    const items = leaving(new Set(judged.rulings.filter(({ action }) => undecided || action !== 'keep').map(({ id }) => id)))
      .map((item) => (judged.failed ? { ...item, ...namedBefore(item.finding) } : item));
    return { fix: null, problems: countProblems(items), save: saving(items, judged.failed ? '검토자' : '지휘자') };
  }
  if (judged?.ask) {
    const pause: PauseBody = { kind: 'conductor_ask', findings: all, rulings, summary: judged.summary, ...(taskId !== undefined && { taskId }) };
    return { stop: { type: 'pause', pause, save: (step) => { numberRuled(step, taskId); } } };
  }
  const { items, fix } = settleRulings(all, rulings);
  return {
    fix: fix.length > 0 ? fix : null, problems: countProblems(items), save: saving(items, '지휘자'),
    ...(carry && fix.length > 0 && { leave: saving(leaving(new Set(fix.map(({ id }) => id!))), '지휘자') }),
  };
}

const positionIn = (order: string[], a: ArtifactRecord) => (a.kind === 'prior' ? -1 : order.indexOf(a.nodeId));
const labelOf = (a: ArtifactRecord) => (a.kind === 'prior' ? 'prior' : a.nodeId);

export function activeBefore(run: FlowRun, nodeId: string): ArtifactRecord[] {
  const order = mainPath(run.definition);
  const at = order.indexOf(nodeId);
  return run.artifacts
    .filter((a) => a.active && (a.kind === 'prior' || (positionIn(order, a) >= 0 && positionIn(order, a) < at)))
    .sort((a, b) => positionIn(order, a) - positionIn(order, b) || a.version - b.version);
}

const stepKindOf = (run: FlowRun, a: ArtifactRecord) => (a.kind === 'prior' ? undefined : run.definition.nodes.find(({ id }) => id === a.nodeId)?.kind);
const isReviewResult = (run: FlowRun, a: ArtifactRecord) => stepKindOf(run, a) === 'review';

// Not what a review or an AI task says of the work, nor the copies such a task leaves.
export function isWorkDoc(run: FlowRun, a: ArtifactRecord): boolean {
  const kind = stepKindOf(run, a);
  return kind !== 'review' && kind !== 'job';
}

export function workBefore(run: FlowRun, nodeId: string): ArtifactRecord | null {
  return activeBefore(run, nodeId).filter((a) => isWorkDoc(run, a)).at(-1) ?? null;
}

function resultsSince(run: FlowRun, nodeId: string): ArtifactRecord[] {
  const earlier = activeBefore(run, nodeId);
  const work = workBefore(run, nodeId);
  return earlier.slice(work ? earlier.indexOf(work) + 1 : 0).filter((a) => a.copyOf === undefined);
}

export function reviewsSince(run: FlowRun, nodeId: string): ArtifactRecord[] {
  return resultsSince(run, nodeId).filter((a) => isReviewResult(run, a));
}

// Undefined for a step that was not skipped, and for one a run that started later passed over.
function skipDetail(run: FlowRun, nodeId: string): string | undefined {
  if (run.steps[nodeId]?.status !== 'skipped') return undefined;
  return run.decisions.filter((d) => d.active && d.nodeId === nodeId && d.action === 'skip').at(-1)?.detail;
}

export function reworkNotes(run: FlowRun, nodeId: string) {
  return run.decisions.filter((d) => d.active && d.reworkTo === nodeId && typeof d.comment === 'string' && !isBlank(d.comment));
}

export const ownInstruction = ({ instruction }: StepNode) => (instruction && !isBlank(instruction) ? `# 이 단계의 지시\n${instruction}` : '');

// Leave a part out where the brief has it in another place.
export function inputText(ctx: StepContext, run: FlowRun, allBodies: boolean, { photos = true, instruction = true } = {}): string {
  const parts = [`# 작업 지시\n${run.instruction}`];
  // Kept near the top: a model that cuts a long brief drops its end.
  if (photos) parts.push(ctx.photos());
  if (instruction) parts.push(ownInstruction(ctx.node));
  const earlier = activeBefore(run, ctx.node.id);
  if (allBodies) {
    for (const a of earlier) if (a.copyOf === undefined) parts.push(`# 앞 단계 산출물: ${labelOf(a)} v${a.version}\n${ctx.readArtifact(a)}`);
  } else {
    const work = workBefore(run, ctx.node.id);
    if (work) parts.push(`# 직전 산출물: ${labelOf(work)} v${work.version}\n${ctx.readArtifact(work)}`);
    for (const a of resultsSince(run, ctx.node.id)) {
      parts.push(`# ${isReviewResult(run, a) ? '검토' : 'AI 작업'} 결과: ${labelOf(a)} v${a.version}\n${ctx.readArtifact(a)}`);
    }
  }
  const copied = ({ copyOf }: ArtifactRecord) => (copyOf === undefined ? '' : ` (${copyOf}의 사본)`);
  if (earlier.length > 0) parts.push(`# 앞선 산출물\n${earlier.map((a) => `- ${labelOf(a)} v${a.version}: ${a.file}${copied(a)}`).join('\n')}`);
  const notes = reworkNotes(run, ctx.node.id);
  if (notes.length > 0) {
    const comments = notes.map((d) => d.comment).join('\n\n');
    parts.push(`# 반려 의견\n${comments}${comments.includes(GUIDE_MARK) ? `\n\n${GUIDE_RULE}` : ''}`);
    const left = notes.flatMap((d) => d.left ?? []);
    if (left.length > 0) parts.push(`# 검토에서 남은 지적\n앞선 승인 화면에 보인 지적이다. 반려 의견과 함께 고치고, 둘이 다르면 반려 의견을 따른다.\n${findingLines(left)}`);
  }
  return join(parts);
}

// For a new conversation of a call that runs in the folder around the repositories. Empty for a single run.
export function reposSection(run: FlowRun): string {
  if (!isMultiRepo(run)) return '';
  return [
    '# 참여 저장소',
    '이 실행은 저장소 여러 개를 함께 다룬다. 지금 폴더는 git 저장소가 아니고, 저장소마다 아래 하위 폴더에 이 실행의 worktree가 있다.',
    ...run.repos.map(({ repoId }) => `- ${repoId}: ${repoId}/`),
    'git 명령은 지금 폴더가 아니라 각 저장소 폴더 안에서 실행한다.',
    '저장소 폴더에 CLAUDE.md나 AGENTS.md가 있으면 그 저장소를 살펴보기 전에 직접 읽는다. 지금 폴더에서 시작하면 자동으로 읽히지 않을 수 있다.',
  ].join('\n');
}

// For a call that works in one repository of several. lane: in a worktree of the task's own, beside the run worktree.
export function taskRepoSection(run: FlowRun, repoId: string | undefined, lane?: string): string {
  if (!isMultiRepo(run) || repoId === undefined) return '';
  if (lane !== undefined) {
    return [
      '# 작업 저장소',
      `이 실행은 저장소 여러 개를 함께 다룬다. 이 작업의 저장소는 ${repoId}이고, 지금 폴더는 그 저장소에서 이 작업만을 위해 만든 worktree다.`,
      '저장소마다 실행 worktree가 아래 경로에 있다. 먼저 끝나 합쳐진 작업의 결과가 들어 있으니, 맞춰야 할 코드는 이 경로에서 직접 읽는다.',
      ...run.repos.map((repo) => `- ${repo.repoId}: ${repo.worktree}${repo.repoId === repoId ? ' (이 작업의 저장소)' : ''}`),
      `실행 worktree는 ${repoId}의 것도 읽기만 한다. 그 안의 파일을 만들거나 고치거나 지우지 않고, git 상태도 바꾸지 않는다. 이 작업의 변경은 지금 폴더에만 하고, 실행 worktree에는 허브가 합친다.`,
    ].join('\n');
  }
  return [
    '# 작업 저장소',
    `이 실행은 저장소 여러 개를 함께 다룬다. 이 작업의 저장소는 ${repoId}이고, 지금 폴더가 그 저장소의 worktree다.`,
    '다른 저장소의 worktree는 아래 경로에 있다. 앞선 작업의 결과가 들어 있으니, 맞춰야 할 코드는 이 경로에서 직접 읽는다.',
    ...run.repos.filter((repo) => repo.repoId !== repoId).map((repo) => `- ${repo.repoId}: ${repo.worktree}`),
    `다른 저장소는 읽기만 한다. 그 안의 파일을 만들거나 고치거나 지우지 않고, git 상태도 바꾸지 않는다. 이 작업이 고치는 저장소는 ${repoId}뿐이다.`,
  ].join('\n');
}

const workHead = (kind: 'implement' | 'fix', place: Place) => BRIEF_HEAD[place.everyRepo ? `${kind}Repos` as const : kind];

// What a call is told of the repositories where it works. Empty for a single run.
function placeSection(run: FlowRun, place: Place, writes = false): string {
  if (!place.everyRepo) return taskRepoSection(run, place.repoId, place.lane);
  return writes ? `${reposSection(run)}\n이 호출에서는 참여 저장소를 모두 고칠 수 있다. 고칠 필요가 있는 저장소만 고친다.\n파일은 위 저장소 폴더 안에만 만든다. 지금 폴더에 바로 만든 파일은 커밋되지 않고, 실행을 정리할 때 지워진다.` : reposSection(run);
}

const RANGE_HEAD = '저장소마다 아래 범위다. 저장소 폴더 안에서 git log <범위>와 git diff <범위>로 본다.';
// from: the commit before the first one, by repository.
const rangeLines = (from: Record<string, string>) => [
  RANGE_HEAD,
  ...Object.entries(from).map(([repoId, commit]) => `- ${repoId}: ${commit}..HEAD`),
].join('\n');

// Like rangeLines, for the whole run. What it is compared with after a merge can be a tree, which git log does not take.
function runRangeLines(repos: StepRepo[], ranges: Record<string, ChangeRange>): string {
  const lineOf = ({ repoId, baseCommit }: StepRepo) => {
    const { from, exclude, notes } = ranges[repoId];
    if (exclude.length === 0) return `- ${repoId}: ${baseCommit}..HEAD`;
    return [
      `- ${repoId}: 범위 대신 다음 두 명령으로 본다.`,
      `git log HEAD ${[baseCommit, ...exclude].map((commit) => `^${commit}`).join(' ')}`, `git diff ${from} HEAD`, ...notes,
    ].join('\n  - ');
  };
  return [RANGE_HEAD, ...repos.map(lineOf)].join('\n');
}

function transcript(messages: FlowRun['chat']): string {
  return `# 지금까지의 대화\n${messages.map((m) => `## ${m.role === 'user' ? '사용자' : 'AI'}\n${messageText(m.text)}`).join('\n\n')}`;
}

export const taskSection = (task: PlanTask) => `# 작업 ${task.id}: ${task.title}\n${task.body}${task.done ? `\n완료 조건: ${task.done}` : ''}`;
// The saved thread as it is: the engine resumes it only for the model and in the folder that started it.
export const sameThread = (step: StepState, lane?: string): ThreadRef | undefined =>
  (lane === undefined ? step.threadRef : step.tasks?.[lane]?.threadRef);
// Each model keeps its own thread of the task, so a fallback model's fix does not replace the implementer's thread.
// Runs saved before taskThreads fall back to the step or lane thread.
export const taskThreads = (step: StepState, taskId: string, lane?: string): ThreadRef[] => {
  const own = step.taskThreads?.[taskId];
  if (own) return own;
  const old = sameThread(step, lane);
  return old ? [old] : [];
};
export const join = (parts: string[]) => parts.filter((p) => p !== '').join('\n\n');

export const REPORT_MAX = 6_000;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

export function clipReport(text: string, max = REPORT_MAX): string {
  const cut = text.length > max;
  const body = cut ? text.slice(0, max - 20).replace(/[\uD800-\uDBFF]$/, '') : text;
  let open: string | undefined;
  for (const line of body.split('\n')) {
    const fence = FENCE.exec(line);
    if (!fence) continue;
    // A backtick fence cannot have a backtick after it, so such a line is inline code and opens nothing.
    if (open === undefined) {
      if (fence[1][0] !== '`' || !fence[2].includes('`')) open = fence[1];
    }
    else if (fence[1][0] === open[0] && fence[1].length >= open.length && fence[2].trim() === '') open = undefined;
  }
  return [body, ...(open === undefined ? [] : [open]), ...(cut ? ['… (뒤 생략)'] : [])].join('\n');
}

export function folderSection(task: PlanTask): string {
  const files = task.files === undefined ? '정해지지 않음' : task.files.length === 0 ? '없음' : task.files.join(', ');
  return [
    '# 작업 폴더',
    '지금 폴더는 이 작업만을 위한 worktree다. 다른 작업이 각자의 worktree에서 동시에 돌고 있으니 이 작업의 범위 밖은 고치지 않는다.',
    `이 작업의 파일: ${files}`,
  ].join('\n');
}

export const CALL_FAILURE = { failed: 'AI 호출 실패', interrupted: 'AI 호출이 중단됨', timedOut: 'AI 호출 시간 초과' };

const NOT_WORK: ReadonlySet<AttemptRole | undefined> = new Set<AttemptRole>(['conductor', 'helper', 'review', 'judge']);

/** For a call that is made again: why the last one for the same work in this visit failed. Empty when it did not. */
export function failedBefore(step: StepState, taskId?: string, lane?: string): string {
  const last = step.attempts.filter((a) => !a.side && !NOT_WORK.has(a.role) && a.taskId === taskId && a.lane === lane
    && a.startedAt >= (step.startedAt ?? 0)).at(-1);
  if (last?.outcome !== 'failed' && last?.outcome !== 'timedOut') return '';
  const { retryNote } = (lane === undefined ? step : step.tasks?.[lane]) ?? {};
  return join([
    `# 앞선 시도가 실패한 이유\n${clipReport(last.error ?? CALL_FAILURE[last.outcome])}`,
    retryNote === undefined ? '' : `지휘자의 판단: ${retryNote}`,
    // A call without a role writes a document and leaves nothing in the folder.
    last.role === undefined ? '' : '그 시도의 변경이 커밋되지 않은 채 폴더에 남아 있을 수 있다. 지우지 말고 확인해 이어서 한다.',
  ]);
}

export function forgetRetryNote(step: StepState, lane?: string): void {
  delete (lane === undefined ? step : step.tasks?.[lane])?.retryNote;
}

export function notCompleted(c: CallResult): StepOutcome | null {
  if (c.type === 'stale') return STALE;
  if (c.type === 'pause') return { type: 'pause', pause: c.pause };
  if (c.result.status === 'completed') return null;
  const why = CALL_FAILURE[c.result.status];
  return fail(c.result.error ? `${why}: ${c.result.error}` : why);
}

// Only a person can clear a call whose end is not confirmed, so nothing waits on a limit, or goes on from such a wait, while one is left.
export const unendedFailure = (wait: LimitWait, unended: string) => ({ kind: 'failure' as const, error: `${wait.reason}\n${unended}` });

export function waitOrFailure(pause: PauseBody, unended: string | null): PauseBody {
  return pause.kind === 'limit_wait' && unended ? unendedFailure(pause, unended) : pause;
}

export function failAttempt(ctx: StepContext, attemptId: string, error: string): StepOutcome {
  ctx.settle(attemptId, { outcome: 'failed', error });
  return fail(error);
}

// Not a failure: onFail would try again or skip the step while a repository is not as the hub left it.
export const repoStop = (error: string): StepOutcome => ({ type: 'pause', pause: { kind: 'failure', error, permission: true } });

// For a check of the hub itself. Not onFail's to retry or skip: what it was to find out is still open.
export const checkFailed = (error: string): StepOutcome => ({ type: 'pause', pause: { kind: 'failure', error } });

// Without a repository, a run over several works in all of them at once.
export function placeOf(ctx: StepContext, repoId?: string): Place {
  if (!isMultiRepo(ctx.run())) return { worktree: ctx.worktree };
  if (repoId === undefined) return { worktree: ctx.worktree, everyRepo: true };
  const repo = ctx.repos.find((r) => r.repoId === repoId);
  if (!repo) throw new Error(`작업할 저장소를 알 수 없음: ${repoId}`);
  return { worktree: repo.worktree, repoId: repo.repoId };
}

export function save(ctx: StepContext, attemptId: string | null, artifact: NewArtifact): StepOutcome | null {
  let record: ArtifactRecord | null;
  try {
    record = ctx.writeArtifact(attemptId, artifact);
  } catch (err) {
    return attemptId ? failAttempt(ctx, attemptId, messageOf(err)) : fail(messageOf(err));
  }
  return record ? null : STALE;
}

function answerText(ctx: StepContext, c: Extract<CallResult, { type: 'ok' }>): string | StepOutcome {
  const text = c.result.text;
  return text && !isBlank(text) ? text : failAttempt(ctx, c.attemptId, refusedError(c.result.denied, 'AI 답이 비어 있음'));
}

export function aiStarts(run: FlowRun, node: StepNode): boolean {
  return node.chat?.aiStarts
    ?? (activeBefore(run, node.id).length > 0 || reworkNotes(run, node.id).some((d) => d.action !== 'reject'));
}

const CHAT_OPENING = '# 첫 말\n앞 산출물, 검토 결과, 반려 의견을 읽고 먼저 말한다. 사용자가 정해야 할 것을 묻고, 이미 정해진 것은 다시 묻지 않는다.';

// What the step itself wrote before being sent back; only a conversation that did not write it needs it.
function previousDocument(ctx: StepContext, run: FlowRun): string {
  const own = run.artifacts.filter((a) => a.kind !== 'prior' && a.nodeId === ctx.node.id).at(-1);
  if (!own) return '';
  try {
    return `# 이 단계에서 지난번에 쓴 문서\n${ctx.readArtifact(own)}`;
  } catch {
    // Someone may have moved the old document; every retry would fail on it.
    return '';
  }
}

async function chatStep(ctx: StepContext): Promise<StepOutcome> {
  const run = ctx.run();
  const node = ctx.node;
  const step = run.steps[node.id];
  const mine = run.chat.filter((m) => m.nodeId === node.id);
  // Messages of an earlier visit are history: they are neither answered nor taken as this visit's opening.
  const visit = mine.filter((m) => m.at >= (step.startedAt ?? 0));
  const last = visit.at(-1);
  const confirmed = run.decisions.some((d) => d.active && d.nodeId === node.id && d.action === 'confirm');
  const opening = visit.length === 0 && !confirmed && aiStarts(run, node);
  if (opening || last?.role === 'user') {
    const turns = visit.filter((m) => m.role === 'user').length;
    const brief = ({ resumed }: BriefPick) => {
      if (opening) {
        return join([
          BRIEF_HEAD.chat,
          resumed ? '' : reposSection(run),
          inputText(ctx, run, false),
          !resumed && mine.length > 0 ? transcript(mine) : '',
          resumed ? '' : previousDocument(ctx, run),
          CHAT_OPENING,
        ]);
      }
      const withContext = !resumed || (turns <= 1 && visit[0].role !== 'ai');
      return join([
        withContext ? BRIEF_HEAD.chat : '',
        resumed ? '' : reposSection(run),
        withContext ? inputText(ctx, run, false) : '',
        !resumed && mine.length > 1 ? transcript(mine.slice(0, -1)) : '',
        resumed ? '' : previousDocument(ctx, run),
        withContext ? `# 사용자 메시지\n${messageText(last!.text)}` : join([messageText(last!.text), ctx.photos(last!.at)]),
      ]);
    };
    const c = await ctx.callAgent({ roles: nodeRoles(node), limitKind: 'chat', brief, writes: false, threadRef: sameThread(step), keepThread: true });
    const bad = notCompleted(c);
    if (bad || c.type !== 'ok') return bad ?? STALE;
    const text = answerText(ctx, c);
    if (typeof text !== 'string') return text;
    const recorded = ctx.progress((_s, r) => {
      r.chat.push({ nodeId: node.id, role: 'ai', text, at: ctx.now(), attemptId: c.attemptId });
    }, c.attemptId);
    return recorded ? { type: 'pause', pause: { kind: 'chat' } } : STALE;
  }
  if (!confirmed) return { type: 'pause', pause: { kind: 'chat' } };

  const brief = ({ resumed }: BriefPick) => join([
    BRIEF_HEAD.summary,
    resumed ? '' : reposSection(run),
    // Nothing said in this visit means the conversation has not been given what came back with it.
    resumed && visit.length > 0 ? '' : inputText(ctx, run, false),
    !resumed && mine.length > 0 ? transcript(mine) : '',
    resumed ? '' : previousDocument(ctx, run),
  ]);
  const c = await ctx.callAgent({ roles: nodeRoles(node), limitKind: 'chat', brief, writes: false, threadRef: sameThread(step), keepThread: true });
  const bad = notCompleted(c);
  if (bad || c.type !== 'ok') return bad ?? STALE;
  const text = answerText(ctx, c);
  if (typeof text !== 'string') return text;
  return save(ctx, c.attemptId, { kind: 'doc', text }) ?? DONE;
}

async function writeStep(ctx: StepContext): Promise<StepOutcome> {
  const run = ctx.run();
  const node = ctx.node;
  const plan = node.write?.plan === true;
  // Empty for a single run: its plan names no repository.
  const repoIds = isMultiRepo(run) ? run.repos.map(({ repoId }) => repoId) : [];
  let format = '';
  if (plan) {
    const path = mainPath(run.definition);
    const nodes = new Map(run.definition.nodes.map((n) => [n.id, n]));
    const words = [...new Set(path.slice(path.indexOf(node.id) + 1).flatMap((id) => {
      const later = nodes.get(id);
      return later?.kind === 'implement' ? markWords(later.implement) : [];
    }))];
    format = ['# 계획 형식', ...(words.length ? [markFormatLine(words)] : []), planTaskFormat(repoIds)].join('\n');
  }
  const brief = ({ resumed }: BriefPick) =>
    join([BRIEF_HEAD.write, resumed ? '' : reposSection(run), inputText(ctx, run, false), resumed ? '' : previousDocument(ctx, run), failedBefore(run.steps[node.id]), format]);
  const c = await ctx.callAgent({
    roles: nodeRoles(node), limitKind: 'write', brief, writes: false,
    threadRef: sameThread(run.steps[node.id]), keepThread: true,
  });
  const bad = notCompleted(c);
  if (bad || c.type !== 'ok') return bad ?? STALE;
  const text = answerText(ctx, c);
  if (typeof text !== 'string') return text;
  let tasks: PlanTask[] | undefined;
  if (plan) {
    const parsed = parsePlanTasks(text, repoIds);
    if (!parsed.ok) {
      const error = `계획 형식 오류: ${parsed.errors.map((e) => `${e.line}행: ${e.message}`).join('; ')}`;
      return failAttempt(ctx, c.attemptId, refusedError(c.result.denied, error));
    }
    tasks = parsed.tasks;
  }
  return save(ctx, c.attemptId, { kind: plan ? 'plan' : 'doc', text, ...(tasks && { tasks }) }) ?? DONE;
}

async function approveStep(ctx: StepContext): Promise<StepOutcome> {
  const run = ctx.run();
  const artifact = workBefore(run, ctx.node.id);
  if (!artifact) return fail('승인할 산출물이 없음');
  const reviews = reviewsSince(run, ctx.node.id).map((a) => a.id);
  const order = mainPath(run.definition);
  const skipped = order.slice(positionIn(order, artifact) + 1, order.indexOf(ctx.node.id)).flatMap((nodeId) => {
    const detail = run.definition.nodes.some(({ id, kind }) => id === nodeId && kind === 'review') ? skipDetail(run, nodeId) : undefined;
    return detail === undefined ? [] : [{ nodeId, detail }];
  });
  return {
    type: 'pause',
    pause: {
      kind: 'approve', artifactId: artifact.id, artifactVersion: artifact.version,
      ...(artifact.tasks && { tasks: artifact.tasks }), ...(reviews.length > 0 && { reviews }),
      ...(skipped.length > 0 && { skipped }),
    },
  };
}

export async function taskTier(ctx: StepContext, tasks: PlanTask[], task: PlanTask): Promise<string | null> {
  const { node } = ctx;
  const setup = node.implement?.tiers;
  if (!setup) return null;
  const saved = ctx.run().steps[node.id].taskTiers?.[task.id];
  if (saved) return saved.tier;

  const tier = tierFor(setup, taskFacts(tasks, task));
  ctx.progress((s) => { (s.taskTiers ??= {})[task.id] = { tier, by: 'rule' }; });
  return tier;
}

export function implementRoles(node: StepNode, tier: string | null): RoleList {
  const roles = node.implement?.tiers?.roles;
  if (tier !== null && roles && Object.hasOwn(roles, tier)) return roles[tier];
  return nodeRoles(node);
}

export function wholeFixRoles(node: StepNode): RoleList {
  const setup = node.implement?.tiers;
  return node.implement?.fixAll ?? implementRoles(node, setup?.order.at(-1) ?? null);
}

// The implementation attempt of this pass; a reworked step starts a new pass, so a task id reused by a new plan is not mistaken for done work.
export function implementationAttempts(step: StepState, taskId: string): Attempt[] {
  return step.attempts.filter((a) => a.taskId === taskId && isBuildCall(a)
    && a.startedAt >= (step.startedAt ?? 0));
}

// Without a task id: the calls made for no task, a fix of the whole work or a round of a loop, of which only the last one counts.
export function workerReports(step: StepState, taskId?: string): Array<{ role: 'implement' | 'fix'; by: string; text: string }> {
  const done = step.attempts.filter((a) => a.taskId === taskId && a.outcome === 'completed' && (a.role === 'implement' || a.role === 'fix')
    && a.startedAt >= (step.startedAt ?? 0));
  let picked = done.slice(-1);
  if (taskId !== undefined) {
    const built = done.filter((a) => a.role === 'implement').at(-1);
    const fix = done.slice(built ? done.indexOf(built) + 1 : 0).filter((a) => a.role === 'fix').at(-1);
    picked = [built, fix].filter((a) => a !== undefined);
  }
  return picked.flatMap((a) => (a.report === undefined ? [] : [{
    role: a.role as 'implement' | 'fix', by: roleLabel({ ai: a.ai!, model: a.model, effort: a.effort }), text: a.report,
  }]));
}

// Sequential runs keep the last checkpoint as the base so a retry also records commits a failed attempt's AI made itself.
// A parallel run cannot: its last checkpoint may sit on another task's branch, so each attempt commits from the HEAD it started at.
export function commitBase(run: FlowRun, attempt: Attempt | undefined): string | undefined {
  const parallel = attempt?.lane !== undefined
    || Object.values(run.steps).some((s) => s.tasks !== undefined || s.attempts.some((a) => a.lane !== undefined));
  return (parallel ? attempt?.checkpoint.base : undefined) ?? lastCheckpoint(run) ?? run.baseCommit;
}

// unsafe: the repository is not as the hub left it, and the problem names it. refused: as of CommitRefused.
type CommitProblem = { problem: string; unsafe: boolean; refused?: true };
type RepoCommit = { ok: true; head: string; commits: string[] } | { ok: false } & CommitProblem;

// Records nothing: that is the caller's, in one save with the new confirmedHead. read checks the worktree, from is the commit before the first one to record.
async function commitRepo(ctx: StepContext, message: string, worktree: string, from: string, read: () => Promise<HeadRead>): Promise<RepoCommit> {
  const before = await read();
  if (!before.ok) return { ...before, unsafe: true };
  try {
    await ctx.wt.commitAll(worktree, message);
    // Read again: the branch may have been changed between the check and the commit.
    const after = await read();
    if (!after.ok) return { ...after, unsafe: true };
    // Also those the AI made itself, or that an earlier try made without recording them.
    const commits = after.head === from ? [] : (await ctx.wt.commitsSince(worktree, from)).map((c) => c.hash);
    return { ok: true, head: after.head, commits };
  } catch (err) {
    if (err instanceof CommitRefused) return { ok: false, problem: err.message, unsafe: false, refused: true };
    return { ok: false, problem: `커밋하지 못함: ${messageOf(err)}`, unsafe: false };
  }
}

// Settled without commits, the attempt keeps its pending commit: the next try begins there again instead of calling the AI. What Git
// refused would only be refused again, so then the AI is called.
function stopCommit(ctx: StepContext, attemptId: string, { problem, unsafe, refused }: CommitProblem): StepOutcome {
  const next = refused ? '다시 시도하면 AI에게 이 이유를 알리고 고치게 한다.' : '바로잡고 다시 시도하면 AI를 다시 부르지 않고 커밋부터 이어 간다.';
  const error = `AI의 변경을 커밋하지 못함: ${problem}\n${next}`;
  if (!ctx.settle(attemptId, { outcome: 'failed', error, ...(refused && { refused }) })) return STALE;
  return unsafe ? repoStop(error) : fail(error);
}

const commitRunRepo = (ctx: StepContext, message: string, worktree: string, repoId: string) =>
  commitRepo(ctx, message, worktree, repoCheckpoint(ctx.run(), repoId)!, () => readRunHead(ctx.wt, ctx.run(), repoId));

async function commitInRepo(ctx: StepContext, attemptId: string, message: string, worktree: string, repoId: string): Promise<StepOutcome | null> {
  const made = await commitRunRepo(ctx, message, worktree, repoId);
  if (!made.ok && made.refused) return stopCommit(ctx, attemptId, { ...made, problem: `저장소 ${repoId}: ${made.problem}` });
  if (!made.ok) return made.unsafe ? stopCommit(ctx, attemptId, made) : failAttempt(ctx, attemptId, made.problem);
  return ctx.settle(attemptId, { outcome: 'completed', commits: made.commits, confirmedHead: made.head }) ? null : STALE;
}

// In the task's own worktree: confirmedHead is of the run branch, which only the merge moves.
async function commitInLane(ctx: StepContext, attemptId: string, message: string, worktree: string, repoId: string, taskId: string): Promise<StepOutcome | null> {
  const nodeId = ctx.node.id;
  const step = ctx.run().steps[nodeId];
  const from = step.attempts.find((a) => a.id === attemptId)?.checkpoint.base ?? step.tasks![taskId].headBefore!;
  const made = await commitRepo(ctx, message, worktree, from, () => readTaskHead(ctx.wt, ctx.run(), { nodeId, taskId, repoId, from }));
  if (!made.ok) return stopCommit(ctx, attemptId, { ...made, problem: made.unsafe ? made.problem : `저장소 ${repoId}: ${made.problem}` });
  return ctx.settle(attemptId, { outcome: 'completed', commits: made.commits }) ? null : STALE;
}

// Each repository is recorded as soon as it is done, so whatever ends this early leaves only the others for the next try.
async function commitEveryRepo(ctx: StepContext, attemptId: string, message: string): Promise<StepOutcome | null> {
  const workIn = (step: StepState, repoId: string) => step.attempts.find((a) => a.id === attemptId)!.repoWork![repoId];
  const problems: string[] = [];
  let unsafe = false;
  let refused: true | undefined;
  for (const { repoId, worktree } of ctx.repos) {
    if (workIn(ctx.run().steps[ctx.node.id], repoId).status !== 'pending') continue;
    const made = await commitRunRepo(ctx, message, worktree, repoId);
    if (!made.ok) {
      problems.push(made.unsafe ? made.problem : `저장소 ${repoId}: ${made.problem}`);
      unsafe ||= made.unsafe;
      refused ??= made.refused;
      continue;
    }
    if (!ctx.progress((s, r) => {
      const work = workIn(s, repoId);
      work.status = made.commits.length > 0 ? 'committed' : 'unchanged';
      work.commits = made.commits;
      findRepo(r, repoId)!.confirmedHead = made.head;
    }, attemptId)) return STALE;
  }
  if (problems.length > 0) return stopCommit(ctx, attemptId, { problem: problems.join('\n'), unsafe, refused });
  return ctx.settle(attemptId, { outcome: 'completed', commits: [] }) ? null : STALE;
}

export async function commitAttempt(ctx: StepContext, attemptId: string, message: string, place: Place = placeOf(ctx)): Promise<StepOutcome | null> {
  const own = ctx.run().steps[ctx.node.id];
  const committing = own.attempts.find((a) => a.id === attemptId);
  const before = own.attempts.slice(0, committing ? own.attempts.indexOf(committing) : 0);
  // Nothing of a call that stopped for the person was committed, so the files it named are still there.
  const left = [...neededCalls({ ...own, attempts: before }, committing?.taskId, committing?.lane), ...(committing ? [committing] : [])]
    .flatMap((a) => a.leftFiles ?? []);
  if (left.length > 0 && ctx.alive()) {
    const moved = await setFilesAside(ctx.wt, left, {
      cwd: place.worktree, worktrees: place.everyRepo ? ctx.repos.map(({ worktree }) => worktree) : [place.worktree], folder: ctx.runFile(`aside.${attemptId}`),
    });
    if (moved.length > 0 && !ctx.progress((s) => {
      const attempt = s.attempts.find((a) => a.id === attemptId)!;
      attempt.setAside = [...(attempt.setAside ?? []), ...moved];
    }, attemptId)) return STALE;
  }
  if (place.everyRepo) return commitEveryRepo(ctx, attemptId, message);
  if (place.repoId !== undefined) {
    return place.lane === undefined ? commitInRepo(ctx, attemptId, message, place.worktree, place.repoId)
      : commitInLane(ctx, attemptId, message, place.worktree, place.repoId, place.lane);
  }
  const run = ctx.run();
  const attempt = run.steps[ctx.node.id].attempts.find((a) => a.id === attemptId);
  const base = commitBase(run, attempt);
  let commits: string[];
  try {
    const head = attempt?.checkpoint.headBefore && base ? await ctx.wt.headOf(place.worktree) : base;
    const commit = await ctx.wt.commitAll(place.worktree, message);
    // A retry can find commits no checkpoint recorded: made by the AI of a failed attempt, or before a crashed process persisted its checkpoint.
    if (base && head !== base) {
      commits = (await ctx.wt.commitsSince(place.worktree, base)).map((c) => c.hash);
      const recorded = new Set(Object.values(run.steps).flatMap((s) => s.attempts.flatMap((a) => a.checkpoint.commits)));
      commits = commits.filter((hash) => !recorded.has(hash));
      if (commit && !commits.includes(commit)) commits.push(commit);
    } else {
      commits = commit ? [commit] : [];
    }
  } catch (err) {
    if (err instanceof CommitRefused) return stopCommit(ctx, attemptId, { problem: err.message, unsafe: false, refused: true });
    return failAttempt(ctx, attemptId, `커밋하지 못함: ${messageOf(err)}`);
  }
  return ctx.settle(attemptId, { outcome: 'completed', commits }) ? null : STALE;
}

export type FixAssignee = { roles: RoleList; threads?: ThreadRef[]; keepThread: boolean; round?: number };

export async function fixCall(
  ctx: StepContext, brief: AgentCall['brief'], message: string, taskId?: string, place: Place = placeOf(ctx), who?: FixAssignee,
): Promise<StepOutcome | null> {
  const node = ctx.node;
  const failed = failedBefore(ctx.run().steps[node.id], taskId, place.lane);
  const c = await ctx.callAgent({
    roles: who?.roles ?? (taskId === undefined ? wholeFixRoles(node) : nodeRoles(node)), limitKind: 'implement', writes: true,
    brief: (pick) => join([typeof brief === 'string' ? brief : brief(pick), failed]),
    ...(taskId && { taskId, taskFix: true }), repoId: place.repoId, everyRepo: place.everyRepo, cwd: place.worktree, ...(place.lane !== undefined && { lane: place.lane }),
    ...(who ? { threads: who.threads } : { threadRef: sameThread(ctx.run().steps[node.id], place.lane) }), keepThread: who?.keepThread ?? true,
    ...(who?.round !== undefined && { round: who.round }), commitMessage: message, role: 'fix', withAsk: true,
  });
  const bad = notCompleted(c);
  if (bad || c.type !== 'ok') return bad ?? STALE;
  return commitAttempt(ctx, c.attemptId, message, place);
}

function readVerdict(result: AgentResult) {
  return parseReview(result.structured ?? (result.text ? jsonFromText(result.text) : null));
}

function taskFixAssignee(ctx: StepContext, review: TaskReview, task: PlanTask, round: number, lane?: string): FixAssignee {
  const { node } = ctx;
  const step = ctx.run().steps[node.id];
  const tier = step.taskTiers?.[task.id]?.tier ?? null;
  const by = fixAssignee(review, round);
  if (by === 'same') {
    // The model that built the task fixes it: after a fallback that is the fallback model, not the head of the list.
    const built = step.attempts.filter((a) => a.taskId === task.id && a.role === 'implement' && a.outcome === 'completed').at(-1);
    const roles = implementRoles(node, tier);
    const from = built?.roleIndex ?? 0;
    return { roles: from < roles.length ? roles.slice(from) : roles, threads: taskThreads(step, task.id, lane), keepThread: true, round };
  }
  if (by === 'tierUp') {
    const setup = node.implement?.tiers;
    const up = setup && tier !== null ? higherTier(setup, tier) : null;
    return { roles: implementRoles(node, up ?? tier), keepThread: false, round };
  }
  return { roles: by, keepThread: false, round };
}

const REPORT_NAME = { implement: '구현', fix: '수정' };

// The calls that stopped for the person since the last one of this task that ended by itself. What they left is not committed yet.
export function neededCalls(step: StepState, taskId: string | undefined, lane: string | undefined): Attempt[] {
  const own = step.attempts.filter((a) => !a.side && a.taskId === taskId && a.lane === lane && (a.role === 'implement' || a.role === 'fix')
    && a.startedAt >= (step.startedAt ?? 0));
  const done = own.map((a) => a.outcome === 'completed' || a.pendingCommit !== undefined).lastIndexOf(true);
  return own.slice(done + 1).filter((a) => a.needs);
}

// For a call that goes on after an answer in a new conversation. Empty when nothing stopped before it.
export function neededSection(step: StepState, taskId: string | undefined, lane: string | undefined): string {
  const last = neededCalls(step, taskId, lane).at(-1);
  if (!last) return '';
  return `# 앞선 호출이 남긴 것\n이 작업의 앞선 호출이 사용자의 답을 기다리며 멈췄다. 그 호출이 만든 변경은 커밋되지 않은 채 지금 폴더에 있다. 확인하고 이어서 작업한다.${last.report === undefined ? '' : `\n\n## 그 호출의 보고\n${last.report}`}`;
}

// Told to every call that comes after an answer, so that none asks for the same again.
export function needAnswersSection(run: FlowRun): string {
  const answers = Object.values(run.steps).flatMap((step) => step.needAnswers ?? []);
  if (answers.length === 0) return '';
  return [
    '# 필요한 것에 대한 사용자의 답',
    ...answers.map(({ taskId, need, without, text, goWithout }) => [
      `- ${taskId === undefined ? '' : `${taskId}: `}${need}`,
      goWithout ? `  이것 없이 진행하기로 함.${without === '' ? '' : ` 확인하지 못하는 것: ${without}`}` : `  준비했으니 다시 확인한다.${text === undefined ? '' : ` 사용자의 말: ${text}`}`,
    ].join('\n')),
    '없이 진행하기로 한 것은 다시 묻거나 지적하지 않는다. 확인하지 못한 것을 확인했다고 적지 않는다.',
  ].join('\n');
}

function reportSection(step: StepState, taskId: string): string {
  const reports = workerReports(step, taskId);
  if (reports.length === 0) return '';
  const aside = step.attempts.filter((a) => a.taskId === taskId).flatMap((a) => a.setAside ?? []);
  return join([
    '# 작업자 보고\n작업자가 쓴 글이다. 그대로 믿지 말고 변경과 맞는지 확인한다.',
    ...reports.map((r) => `## ${REPORT_NAME[r.role]} (${r.by})\n${r.text}`),
    aside.length > 0 ? `## 허브가 커밋에서 뺀 임시 파일\n${aside.map((file) => `- ${file}`).join('\n')}\n이 작업에 필요한 파일이 섞여 있으면 지적한다.` : '',
  ]);
}

const RECHECK_HEAD = '# 재검토\n아래 직전 지적이 고쳐졌는지만 본다. 고쳐지지 않은 지적만 findings에 다시 적는다. 고치는 방향이 적혀 있으면 그 방향대로 고쳤는지도 본다.';

type ReviewText = { brief: string; files?: ReviewFiles };
type TaskChange = ReviewChange & { to: string };

// One change, or with everyRepo one for each repository. files are the caller's to remove.
async function taskDiff(ctx: StepContext, task: PlanTask, changes: TaskChange[], place: Place): Promise<DiffText> {
  const folder = reviewFolder(ctx, task.id);
  if (place.everyRepo) return reposDiff(ctx, changes, folder);
  const [change] = changes;
  const { worktree, from, to } = change;
  const diff = await ctx.wt.diffRange(worktree, from, to, REVIEW_DIFF_LIMIT + 1);
  if (place.repoId === undefined || diff.length <= REVIEW_DIFF_LIMIT) return { text: await reviewDiff(ctx, diff, from, to, worktree) };
  const files = await writeReviewFiles(ctx.wt, folder, [change]);
  try {
    return { text: await cutDiff(ctx, change, diff.slice(0, REVIEW_DIFF_LIMIT), files.files[place.repoId]), files };
  } catch (err) {
    await files.remove();
    throw err;
  }
}

// A dot is in no step or task id, so no two of them share a folder.
export const reviewFolder = (ctx: StepContext, taskId?: string) => ctx.runFile(`review.${ctx.node.id}${taskId === undefined ? '' : `.${taskId}`}`);

// With everyRepo each repository has its range under its own heading.
const rangeOf = ([{ from, to }]: TaskChange[], place: Place) => (place.everyRepo ? '' : ` (${short(from)}..${short(to)})`);
// again: of a second review, which is told what it may send back.
export const formatFor = (place: Place, again = false) => join([
  again ? RECHECK_RULES : '', place.everyRepo ? `${reviewFormat(again)}\n${REPOS_REVIEW}` : reviewFormat(again),
]);

async function taskReviewBrief(ctx: StepContext, task: PlanTask, changes: TaskChange[], place: Place): Promise<ReviewText> {
  const { text, files } = await taskDiff(ctx, task, changes, place);
  const brief = join([
    BRIEF_HEAD.review,
    ctx.photos(),
    '# 작업별 리뷰\n이 작업 하나의 변경만 본다.',
    placeSection(ctx.run(), place),
    taskSection(task),
    reportSection(ctx.run().steps[ctx.node.id], task.id),
    earlierSection(ctx.run().steps[ctx.node.id], 'task', task.id),
    `# 변경${rangeOf(changes, place)}\n${text || '(변경 없음)'}`,
    formatFor(place, isRecheck(ctx.run(), ctx.node.id, task.id)),
  ]);
  return { brief, files };
}

async function recheckBrief(ctx: StepContext, task: PlanTask, findings: ReviewFinding[], changes: TaskChange[], place: Place): Promise<ReviewText> {
  const fix = ctx.run().steps[ctx.node.id].attempts.filter((a) => a.taskId === task.id && a.role === 'fix' && a.outcome === 'completed').at(-1);
  const fixes = changes.map((change) => ({ ...change, from: fix?.repoWork?.[change.repoId].headBefore ?? fix?.checkpoint.base ?? change.from }));
  const { text, files } = await taskDiff(ctx, task, fixes, place);
  const brief = join([
    BRIEF_HEAD.review,
    ctx.photos(),
    `${RECHECK_HEAD}\n${findingsText(findings)}`,
    placeSection(ctx.run(), place),
    taskSection(task),
    reportSection(ctx.run().steps[ctx.node.id], task.id),
    `# 수정 변경${rangeOf(fixes, place)}\n${text || '(변경 없음)'}`,
    formatFor(place),
  ]);
  return { brief, files };
}

// Limit waits come after the other pauses: going on from a wait calls every reviewer without an answer, so one stopped for another reason would
// be called again before anyone saw why it stopped. A plain failure is last on purpose: that same call is its retry, while handling it first could
// let onFail skip the step over a reviewer that only waits.
function firstStop(stopped: StepOutcome[]): StepOutcome | undefined {
  const pauses = stopped.flatMap((o) => (o.type === 'pause' ? [o.pause] : []));
  const other = pauses.find(({ kind }) => kind !== 'limit_wait');
  const waits = pauses.filter((p) => p.kind === 'limit_wait');
  return stopped.find(({ type }) => type === 'stale')
    ?? (other && { type: 'pause', pause: other })
    ?? (waits.length > 0 ? { type: 'pause', pause: mergeWaits(waits) } : stopped[0]);
}

// Results already in the round for this HEAD, scope and reviewer lists are kept, so a retry or a limit recheck calls only the
// reviewers without one; a recheck's results never stand in for a full review's.
export async function reviewRound(
  ctx: StepContext, key: string, reviewers: RoleList[], scope: NonNullable<ReviewRound['scope']>, head: string, brief: string, outputSchema: object, place: Place,
  taskId?: string, readDirs?: string[],
): Promise<{ results: ReviewResult[] } | { outcome: StepOutcome }> {
  const nodeId = ctx.node.id;
  const saved = ctx.run().steps[nodeId].reviewRounds?.[key];
  const same = saved !== undefined && saved.head === head && saved.scope === scope && JSON.stringify(saved.reviewers) === JSON.stringify(reviewers);
  if (!same) {
    const round: ReviewRound = { head, scope, reviewers, results: reviewers.map(() => null) };
    if (!ctx.progress((s, r) => {
      (s.reviewRounds ??= {})[key] = round;
      // The step's document tells of the round this one replaces; if this one fails and the step is skipped, it must not be shown.
      if (key === '') for (const a of r.artifacts) if (a.kind !== 'prior' && a.nodeId === nodeId) a.active = false;
    })) return { outcome: STALE };
  }
  const missing = ctx.run().steps[nodeId].reviewRounds![key].results.flatMap((r, i) => (r === null ? [i] : []));
  const unended = new Set<number>();
  const outcomes = await Promise.all(missing.map(async (i): Promise<StepOutcome | null> => {
    const c = await ctx.callAgent({
      roles: reviewers[i], limitKind: 'review', brief, writes: false,
      ...(taskId !== undefined && { taskId }), repoId: place.repoId, cwd: place.worktree, readDirs,
      ...(place.lane !== undefined && { lane: place.lane }), slot: `r${i}`, reviewer: i,
      outputSchema, keepThread: false, role: 'review',
    });
    const bad = notCompleted(c);
    if (c.type === 'ok' && !c.result.terminationConfirmed) unended.add(i);
    if (bad || c.type !== 'ok') return bad ?? STALE;
    const verdict = readVerdict(c.result);
    if (!verdict) return failAttempt(ctx, c.attemptId, refusedError(c.result.denied, REVIEW_SHAPE_ERROR));
    const result: ReviewResult = { ...verdict, by: roleLabel(c.used) };
    return ctx.progress((s) => {
      const round = s.reviewRounds?.[key];
      if (round?.head === head) round.results[i] = result;
      forgetRetryNote(s, place.lane);
    }, c.attemptId) ? null : STALE;
  }));
  const first = firstStop(outcomes.filter((o): o is StepOutcome => o !== null));
  // An unconfirmed end is told before any other stop: a person has to clear it before anything here goes on. The engine would add it to a
  // limit wait by itself, though not why that call failed, and it adds nothing to a permission problem or a failure past the limit.
  if (first && first.type !== 'stale' && key === '' && unended.size > 0) {
    const own = outcomes.find((o, at) => unended.has(missing[at]) && o?.type === 'fail');
    return { outcome: own ?? fail('이전 AI 호출의 종료를 확인하지 못함') };
  }
  if (first) return { outcome: first };
  const results = ctx.run().steps[nodeId].reviewRounds?.[key]?.results;
  if (!results || results.some((r) => r === null)) return { outcome: STALE };
  return { results: results as ReviewResult[] };
}

// The HEAD of each repository a place holds.
export async function headsAt(ctx: StepContext, place: Place): Promise<Awaited<ReturnType<typeof readRunHeads>>> {
  if (place.everyRepo) return readRunHeads(ctx.wt, ctx.run());
  if (place.repoId === undefined) return { ok: true, heads: { [ctx.repos[0].repoId]: await ctx.wt.headOf(place.worktree) } };
  const found = place.lane === undefined ? await readRunHead(ctx.wt, ctx.run(), place.repoId)
    : await readTaskHead(ctx.wt, ctx.run(), { nodeId: ctx.node.id, taskId: place.lane, repoId: place.repoId });
  return found.ok ? { ok: true, heads: { [place.repoId]: found.head } } : { ok: false, problems: [found.problem] };
}

// headBefore: the commit the task began at, by repository with everyRepo.
export async function reviewTask(
  ctx: StepContext, task: PlanTask, headBefore: string | Record<string, string>, place: Place, complete: (step: StepState) => void,
): Promise<StepOutcome | null> {
  const review = taskReviewOf(ctx.node.implement)!;
  const max = review.maxRework ?? 2;
  const nodeId = ctx.node.id;
  for (;;) {
    const rework = ctx.run().steps[nodeId].taskRework[task.id];
    const pending = rework?.pendingFix;
    if (pending) {
      const round = rework.count + (pending.charged ? 0 : 1);
      const who = taskFixAssignee(ctx, review, task, round, place.lane);
      // A fix that commits nothing leaves HEAD as it was; without this the last round's results would be merged again.
      if (!ctx.progress((s) => { delete s.reviewRounds?.[task.id]; })) return STALE;
      const findings = pending.findings;
      // A new thread has none of the implementation's conversation, so it gets the run's input, the task's folder and range again.
      const brief = ({ resumed }: BriefPick) => {
        const input = resumed ? '' : inputText(ctx, ctx.run(), true);
        return join([
          workHead('fix', place),
          input,
          resumed || place.lane === undefined ? '' : folderSection(task),
          resumed ? '' : placeSection(ctx.run(), place, true),
          taskSection(task),
          resumed ? '' : `# 이 작업의 변경\n이 작업의 커밋은 ${typeof headBefore === 'string'
            ? `${headBefore}..HEAD 범위다. git log ${headBefore}..HEAD 와 git diff ${headBefore}..HEAD 로 본다.` : rangeLines(headBefore)}`,
          `# 리뷰 지적\n${findingsText(findings)}`,
          // A rejection comment in the input can have brought the rule already.
          findings.some((f) => f.guide) && !input.includes(GUIDE_RULE) ? GUIDE_RULE : '',
        ]);
      };
      const fixed = await fixCall(ctx, brief, `fix: review round ${round}`, task.id, place, who);
      if (fixed) return fixed;
    }
    const recheckOf = ctx.run().steps[nodeId].taskRework[task.id]?.recheckOf;
    const reviewers = recheckOf !== undefined && review.recheck ? [review.recheck] : review.reviewers;
    // Old reviewEach, presets and task reviews without fix rounds keep the full review after a fix.
    const scoped = recheckOf !== undefined && (review.recheck !== undefined || review.fixRounds !== undefined);
    let head: string;
    let text: ReviewText;
    try {
      const found = await headsAt(ctx, place);
      if (!found.ok) return repoStop(`작업 ${task.id}의 변경을 읽지 못함: ${found.problems.join('\n')}`);
      const changes = Object.entries(found.heads).map(([repoId, to]): TaskChange => ({
        repoId, worktree: place.everyRepo ? ctx.repos.find((repo) => repo.repoId === repoId)!.worktree : place.worktree,
        from: typeof headBefore === 'string' ? headBefore : headBefore[repoId], to,
      }));
      head = place.everyRepo ? changes.map(({ repoId, to }) => `${repoId}:${to}`).join(' ') : changes[0].to;
      text = scoped ? await recheckBrief(ctx, task, recheckOf, changes, place) : await taskReviewBrief(ctx, task, changes, place);
    } catch (err) {
      return fail(`작업 ${task.id}의 변경을 읽지 못함: ${messageOf(err)}`);
    }
    const { brief, files } = text;
    // The folder around the repositories, unless the call runs there anyway.
    const readDirs = [...(place.repoId === undefined ? [] : [ctx.worktree]), ...(files ? [files.folder] : [])];
    const again = !scoped && isRecheck(ctx.run(), nodeId, task.id);
    const round = await reviewRound(ctx, task.id, reviewers, scoped ? 'recheck' : 'full', head, brief, schemaFor(again), place, task.id, readDirs)
      .finally(() => files?.remove());
    if ('outcome' in round) return round.outcome;
    const ruled = await ruleReview(ctx, mergeVerdicts(round.results), `# 작업 ${task.id}: ${task.title}`, again, task.id, place.lane);
    if (!ruled) return STALE;
    // A conductor_ask keeps the round; a fix the person rules clears it when the fix starts (step 1 above).
    if ('stop' in ruled) return ruled.stop;
    const { fix, save } = ruled;
    if (fix === null) {
      return ctx.progress((s) => {
        delete s.reviewRounds?.[task.id];
        delete s.taskRework[task.id]?.recheckOf;
        save(s);
        complete(s);
      }) ? null : STALE;
    }
    const tr = ctx.run().steps[nodeId].taskRework[task.id] ?? { count: 0, extra: 0 };
    // recheckOf stays until the person's or conductor's decision on this pause, so a re-entry at this HEAD rechecks the same scope.
    if (tr.count >= max + tr.extra) {
      return { type: 'pause', pause: { kind: 'review_exhausted', findings: fix, reworkCount: tr.count, maxRework: max + tr.extra, taskId: task.id }, save };
    }
    if (!ctx.progress((s) => {
      const next = (s.taskRework[task.id] ??= { count: 0, extra: 0 });
      next.pendingFix = { findings: fix };
      delete next.recheckOf;
      save(s);
    })) return STALE;
  }
}

// Only tasks of a run over several repositories have one.
const taskName = ({ id, title, repoId }: PlanTask) => `${id} ${title}${repoId === undefined ? '' : ` (저장소 ${repoId})`}`;
const planList = (tasks: PlanTask[]) => `# 계획의 작업 목록\n${tasks.map((task) => `- ${taskName(task)}`).join('\n')}`;

export async function taskBriefNote(ctx: StepContext, tasks: PlanTask[], task: PlanTask, lane?: string): Promise<string | StepOutcome> {
  const run = ctx.run();
  if (!run.definition.conductor || ctx.node.implement?.mode === 'loop') return '';
  const step = run.steps[ctx.node.id];
  const saved = step.briefNotes?.[task.id];
  if (saved !== undefined) return saved === '' ? '' : `# 지휘자 메모\n${saved}`;
  const done = tasks.filter(({ id }) => step.tasksDone.includes(id));
  const question = join([
    '# 물음: 작업 브리프 보강',
    planList(tasks),
    taskSection(task),
    ['# 끝난 작업의 결과', ...done.map((t) => taskResultLine(step, t, lane !== undefined))].join('\n'),
    '이 작업을 맡은 AI가 알아야 할 앞 작업 결과나 계획의 모호한 점이 있으면 addition에 적는다. 없으면 빈 문자열로 둔다.',
  ]);
  const answer = await ctx.consult('brief', question, CONDUCTOR_SCHEMAS.brief, lane);
  const gone = ctx.photosMissing();
  if (gone) return gone;
  const addition = answer.ok ? parseBriefAnswer(answer.value) : null;
  const note = addition ?? '';
  if (!ctx.logConductor({
    kind: 'brief', taskId: task.id, decision: addition === null ? '실패' : note === '' ? '더할 것 없음' : '메모 더함',
    reason: answer.ok ? addition ?? '지휘자 응답 형식 오류' : answer.reason,
    by: answer.ok ? answer.by : '지휘자', applied: addition === null ? 'failed' : 'auto',
  }, (s) => { (s.briefNotes ??= {})[task.id] = note; })) return '';
  return note === '' ? '' : `# 지휘자 메모\n${note}`;
}

function helperAnswer(c: Exclude<CallResult, { type: 'stale' }>): string {
  let reason: string;
  if (c.type === 'pause') reason = c.pause.kind === 'limit_wait' ? c.pause.reason : c.pause.kind === 'failure' ? c.pause.error : c.pause.kind;
  else if (c.result.status === 'completed' && c.result.text && !isBlank(c.result.text)) return c.result.text;
  else reason = c.result.error ?? (c.result.status === 'completed' ? refusedError(c.result.denied, 'AI 답이 비어 있음') : CALL_FAILURE[c.result.status]);
  return `(도움 호출 실패: ${reason})`;
}

// null: the step is no longer live.
export async function taskHelperNotes(ctx: StepContext, tasks: PlanTask[], task: PlanTask, place: Place): Promise<string | StepOutcome | null> {
  let notes = ctx.run().steps[ctx.node.id].helperNotes?.[task.id];
  if (notes === undefined) {
    const facts = taskFacts(tasks, task);
    const rules = (ctx.node.implement?.helpers ?? []).filter((rule) => matches(rule.when, facts));
    const answers: string[] = [];
    for (const rule of rules) {
      const c = await ctx.callAgent({
        roles: rule.roles, limitKind: 'review', writes: false, taskId: task.id, repoId: place.repoId, cwd: place.worktree,
        ...(place.repoId !== undefined && { readDirs: [ctx.worktree] }),
        ...(place.lane !== undefined && { lane: place.lane }), side: {}, keepThread: false, role: 'helper',
        brief: join([BRIEF_HEAD.helper, ctx.photos(), `# 할 일\n${rule.task}`, planList(tasks), placeSection(ctx.run(), place), taskSection(task)]),
      });
      if (c.type === 'stale') return null;
      answers.push(`## ${roleLabel(c.type === 'ok' ? c.used : rule.roles[0])} — ${rule.task}\n${helperAnswer(c)}`);
    }
    const gone = ctx.photosMissing();
    if (gone) return gone;
    if (!ctx.progress((s) => { (s.helperNotes ??= {})[task.id] = answers; })) return null;
    notes = answers;
  }
  return notes.length > 0 ? `# 도움 모델의 답\n${notes.join('\n\n')}` : '';
}

async function runTask(ctx: StepContext, tasks: PlanTask[], task: PlanTask, context: string, leftover: string): Promise<StepOutcome | null> {
  const node = ctx.node;
  const place = placeOf(ctx, task.repoId);
  const { repoId } = place;
  const tier = await taskTier(ctx, tasks, task);
  const attempts = implementationAttempts(ctx.run().steps[node.id], task.id);
  // The last recorded commit, so that the review covers everything the commit of this task will record.
  const recorded = (id: string) => repoCheckpoint(ctx.run(), id)!;
  let headBefore: string | Record<string, string> | undefined = place.everyRepo
    ? Object.fromEntries(ctx.repos.map((repo) => [repo.repoId, attempts[0]?.repoWork?.[repo.repoId].headBefore ?? recorded(repo.repoId)]))
    : attempts[0]?.checkpoint.headBefore ?? (repoId === undefined ? undefined : recorded(repoId));
  if (headBefore === undefined) {
    try {
      headBefore = await ctx.wt.headOf(place.worktree);
    } catch (err) {
      return fail(`worktree HEAD를 읽지 못함: ${messageOf(err)}`);
    }
  }
  if (!attempts.some((a) => a.outcome === 'completed')) {
    const message = `flow: ${task.id} ${task.title}`;
    const gone = ctx.photosMissing();
    if (gone) return gone;
    const note = await taskBriefNote(ctx, tasks, task);
    if (typeof note !== 'string') return note;
    const help = await taskHelperNotes(ctx, tasks, task, place);
    if (help === null) return STALE;
    if (typeof help !== 'string') return help;
    const left = repoId === undefined || ctx.fresh ? leftover : await leftoverNote(ctx, place);
    const c = await ctx.callAgent({
      roles: implementRoles(node, tier), limitKind: 'implement', tier: tier ?? undefined,
      brief: join([workHead('implement', place), context, left, placeSection(ctx.run(), place, true), taskSection(task), planLeftSection(ctx.run(), node.id, task), failedBefore(ctx.run().steps[node.id], task.id), note, help]), writes: true,
      taskId: task.id, repoId, everyRepo: place.everyRepo, cwd: place.worktree,
      ...(typeof headBefore === 'string' && { headBefore }), keepThread: true, commitMessage: message, role: 'implement', withAsk: true,
      // Stopped for something the person had to give, it goes on where it was.
      ...(attempts.at(-1)?.needs && { threads: ctx.run().steps[node.id].taskThreads?.[task.id] }),
    });
    const bad = notCompleted(c);
    if (bad || c.type !== 'ok') return bad ?? STALE;
    const committed = await commitAttempt(ctx, c.attemptId, message, place);
    if (committed) return committed;
  }
  const complete = (s: StepState) => {
    if (!s.tasksDone.includes(task.id)) s.tasksDone.push(task.id);
  };
  if (taskReviewOf(node.implement)) return reviewTask(ctx, task, headBefore, place, complete);
  return ctx.progress(complete) ? null : STALE;
}

async function leftoverNote(ctx: StepContext, place: Place): Promise<string> {
  const found = (await Promise.all((place.everyRepo ? ctx.repos : [place]).map((at) => leftoverIn(ctx, at)))).filter((text) => text !== '');
  return found.length > 0 ? `# 이전 시도가 남긴 상태\n${found.join('\n')}\n이 변경을 확인하고 이어서 작업한다.` : '';
}

async function leftoverIn(ctx: StepContext, { worktree, repoId }: Place): Promise<string> {
  const run = ctx.run();
  try {
    let head: string;
    if (repoId === undefined) head = await ctx.wt.headOf(worktree);
    else {
      const found = await readRunHead(ctx.wt, run, repoId);
      // The call checks the same again and stops with the reason.
      if (!found.ok) return '';
      head = found.head;
    }
    const last = repoId === undefined ? lastCheckpoint(run) ?? run.baseCommit : repoCheckpoint(run, repoId);
    const notes: string[] = [];
    if (last && head !== last) notes.push(`HEAD(${short(head)})가 마지막 체크포인트(${short(last)})와 다르다.`);
    if ((await ctx.wt.diffSince(worktree, head)).length > 0) notes.push('커밋되지 않은 변경이 남아 있다.');
    return notes.length ? `${repoId === undefined ? '' : `저장소 ${repoId}:\n`}${notes.join('\n')}` : '';
  } catch {
    return '';
  }
}

// Without a plan the whole input is one task; its body needs the artifact text, which only a reader can give.
export function planTasksOf(run: FlowRun, nodeId: string, read: (record: ArtifactRecord) => string = () => ''): PlanTask[] {
  const plan = activeBefore(run, nodeId).reverse().find((a) => a.kind === 'plan');
  const work = workBefore(run, nodeId);
  return plan?.tasks ?? wholeAsOneTask(work ? read(work) : run.instruction);
}

// Whether each task is built in a worktree of its own and merged. Without a plan a run over several repositories has one task over
// all of them, which no single worktree can hold: it is built as in a sequential step and counted in tasksDone.
export function runsSideBySide(run: FlowRun, node: StepNode, tasks: PlanTask[]): boolean {
  return node.implement?.mode === 'parallel' && (!isMultiRepo(run) || tasks.every(({ repoId }) => repoId !== undefined));
}

function fixMessage(run: FlowRun, nodeId: string, notes: ReturnType<typeof reworkNotes>): string {
  const review = notes.find((d) => d.action === 'review_reject' || d.action === 'extra_rework' || d.action === 'rule_findings');
  if (review) return `fix: review round ${run.steps[review.nodeId]?.reworkCount ?? 1}`;
  return `fix: rework round ${run.decisions.filter((d) => d.action === 'reject' && d.reworkTo === nodeId).length}`;
}

const ROLE_NAME: Record<AttemptRole, string> = { implement: '구현', review: '리뷰', fix: '수정', conductor: '지휘', helper: '도움', judge: '판정' };

const TASK_STATUS_NAME: Record<TaskStatus, string> = {
  queued: '대기', running: '진행', reviewing: '리뷰', merge_wait: '합치기 대기', merged: '합침', awaiting: '확인 대기', failed: '실패', limit_wait: '한도 대기',
};

// Commits of a call over every repository come after the id of theirs. Empty when there are none.
function commitList(attempts: Attempt[]): string {
  const byRepo = new Map<string, string[]>();
  for (const { repoWork } of attempts) {
    for (const [repoId, { commits }] of Object.entries(repoWork ?? {})) byRepo.set(repoId, [...(byRepo.get(repoId) ?? []), ...commits]);
  }
  const plain = attempts.flatMap((a) => a.checkpoint.commits).map(short).join(', ');
  const named = [...byRepo].flatMap(([repoId, commits]) => (commits.length > 0 ? [`${repoId} ${commits.map(short).join(', ')}`] : []));
  return [plain, ...named].filter((text) => text !== '').join(' / ');
}

function taskResultLine(step: StepState, task: PlanTask, parallel: boolean): string {
  const commits = commitList(step.attempts.filter((a) => a.taskId === task.id));
  const prefix = `- ${taskName(task)}: `;
  if (parallel) {
    const t = step.tasks?.[task.id];
    const parts = [commits ? `커밋 ${commits}` : '', t?.mergeCommit ? `합친 커밋 ${short(t.mergeCommit)}` : ''];
    const state = t?.status !== 'merged' ? TASK_STATUS_NAME[t?.status ?? 'queued']
      : t.empty ? '합침(변경 없음)' : `합침(${parts.filter((p) => p !== '').join(', ')})`;
    return prefix + state;
  }
  const state = step.tasksDone.includes(task.id) ? '완료' : '미완료';
  return `${prefix}${state}${commits ? `, 커밋 ${commits}` : ''}`;
}

function summaryReports(step: StepState, tasks: PlanTask[], loop: boolean): string {
  const blocks = [
    ...tasks.flatMap((task) => workerReports(step, task.id).map((r) => ({ head: `${task.id} ${task.title} · ${REPORT_NAME[r.role]}`, ...r }))),
    ...workerReports(step).map((r) => ({ head: loop ? '마지막 바퀴' : '전체 수정', ...r })),
  ];
  return blocks.length === 0 ? '' : join(['## 작업자 보고', ...blocks.map((b) => `### ${b.head} (${b.by})\n\n${b.text}`)]);
}

export function implementationSummary(run: FlowRun, node: StepNode, tasks: PlanTask[]): string {
  const step = run.steps[node.id];
  if (node.implement?.mode === 'loop') {
    const rounds = [`# 구현 결과: ${node.label}`, '', ...(step.loop?.rounds ?? []).map(roundSummaryLine)].join('\n');
    return join([rounds, summaryReports(step, [], true)]);
  }
  const parallel = runsSideBySide(run, node, tasks);
  const lines = [`# 구현 결과: ${node.label}`, '', ...tasks.map((task) => taskResultLine(step, task, parallel))];
  const fixes = commitList(step.attempts.filter((a) => a.taskId === undefined));
  if (fixes) lines.push(`- 수정 커밋: ${fixes}`);
  const kept = parallel ? Object.values(step.tasks ?? {}).flatMap((t) => t.keptBranches) : [];
  if (kept.length) lines.push(`- 합치지 않고 남긴 커밋: ${kept.join(', ')}`);
  return join([lines.join('\n'), summaryReports(step, tasks, false)]);
}

// Everything was built already: a rejection comes back as one fix on top of the committed work, never a reset.
export function isWholeFix(run: FlowRun, nodeId: string, tasks: PlanTask[]): boolean {
  return reworkNotes(run, nodeId).length > 0 && tasks.every((t) => run.steps[nodeId].tasksDone.includes(t.id));
}

async function strayStop(ctx: StepContext, foundBy?: string, except?: string): Promise<StepOutcome | null> {
  const strays = await findStrays(ctx, except);
  return strays.length > 0 ? { type: 'pause', pause: strayPause(ctx, strays, foundBy) } : null;
}

// Each task has one repository, and whatever changed in the others is not committed with it: a person decides.
async function runInOrder(ctx: StepContext, tasks: PlanTask[], context: string, leftover: string, apart: boolean): Promise<StepOutcome | null> {
  const stepNow = () => ctx.run().steps[ctx.node.id];
  const left = tasks.filter(({ id }) => !stepNow().tasksDone.includes(id));
  const [next] = left;
  if (apart && !ctx.fresh && next) {
    // What a call of this task that failed has left is taken up by the next one. Before its first call nothing there is its own.
    const begun = implementationAttempts(stepNow(), next.id).length > 0;
    const stop = await strayStop(ctx, undefined, begun ? next.repoId : undefined);
    if (stop) return stop;
  }
  for (const task of left) {
    // Looked at once the task is recorded as done, or going on after the answer would review it again.
    const out = await runTask(ctx, tasks, task, context, leftover) ?? (apart ? await strayStop(ctx, task.id, task.repoId) : null);
    if (out) return out;
  }
  return apart ? strayStop(ctx) : null;
}

// One name for the state of all repositories, always in the order of the run.
const joinStates = (ctx: StepContext, states: Record<string, string>) => ctx.repos.map(({ repoId }) => `${repoId}:${states[repoId]}`).join(' ');

export type SourceStates = Pick<StepState, 'repoSnapshot' | 'repoSnapshots'>;

// The original folders, not the worktrees of the run. All or none: one missing at the start could not be compared at the end.
export async function readSources(ctx: StepContext): Promise<SourceStates> {
  if (!isMultiRepo(ctx.run())) return { repoSnapshot: await ctx.wt.snapshotRepo(ctx.repoPath) };
  return { repoSnapshots: await inEveryRepo(ctx.repos, ({ repoPath }) => ctx.wt.snapshotRepo(repoPath)) };
}

/** moved: repositories that count as changed whatever their states say */
export function sourceChange(
  ctx: StepContext, before: SourceStates, after: SourceStates, moved: string[] = [],
): Extract<PauseBody, { kind: 'repo_changed' }> | null {
  if (!before.repoSnapshots || !after.repoSnapshots) {
    return before.repoSnapshot === after.repoSnapshot && moved.length === 0 ? null : { kind: 'repo_changed', before: before.repoSnapshot!, after: after.repoSnapshot! };
  }
  const [was, is] = [before.repoSnapshots, after.repoSnapshots];
  const repos = ctx.repos.filter(({ repoId }) => was[repoId] !== is[repoId] || moved.includes(repoId)).map(({ repoId, repoPath }) => ({ repoId, repoPath }));
  return repos.length === 0 ? null : { kind: 'repo_changed', before: joinStates(ctx, was), after: joinStates(ctx, is), repos };
}

// Committed along with the work, a merge that an AI task left half done would be gone without a word, conflict marks and all.
async function unfinishedMerge(ctx: StepContext): Promise<StepOutcome | null> {
  const { definition, steps } = ctx.run();
  const { attempts, startedAt = 0 } = steps[ctx.node.id];
  const isAfterJob = definition.nodes.some(({ id, kind }) => kind === 'job' && (steps[id]?.attempts.length ?? 0) > 0);
  if (!isAfterJob || attempts.some((a) => a.startedAt >= startedAt)) return null;
  let merging: Record<string, boolean>;
  try {
    merging = await inEveryRepo(ctx.repos, ({ worktree }) => ctx.wt.mergeOfOthers(worktree));
  } catch (err) {
    return checkFailed(`작업 폴더를 확인하지 못함: ${messageOf(err)}`);
  }
  const folders = ctx.repos.filter(({ repoId }) => merging[repoId]).map(({ repoId, worktree }) => `- ${repoId}: ${worktree}`);
  if (folders.length === 0) return null;
  const error = `끝나지 않은 병합이 작업 폴더에 남아 있어 구현을 시작하지 않음. 커밋해서 끝내거나 git merge --abort로 취소한 뒤 다시 시도\n${folders.join('\n')}`;
  return { type: 'pause', pause: { kind: 'failure', person: true, error } };
}

async function implementStep(ctx: StepContext): Promise<StepOutcome> {
  const node = ctx.node;
  const answers = openAnswers(ctx.run().steps[node.id]);
  if (answers.length > 0 && !runsSideBySide(ctx.run(), node, planTasksOf(ctx.run(), node.id))) {
    const settled = await settleAnswers(ctx, answers);
    if (settled.type !== 'done') return settled;
  }
  const initial = ctx.run().steps[node.id];
  const pending = initial.attempts.find((a) => a.pendingCommit && a.lane === undefined);
  if (pending) {
    if (pending.termination !== 'confirmed') return { type: 'pause', pause: { kind: 'failure', error: '이전 AI 호출의 종료를 확인하지 못함' } };
    if (!ctx.progress((s) => {
      // Lane-less only: the task lanes' calls and their pending commits are parallel recovery's (runParallel).
      const lanes = (s.currentAttemptIds ?? []).filter((id) => s.attempts.find((a) => a.id === id)?.lane !== undefined);
      s.currentAttemptIds = [...lanes, pending.id];
    })) return STALE;
    const committed = await commitAttempt(ctx, pending.id, pending.pendingCommit!, placeOf(ctx, pending.repoId));
    if (committed) return committed;
  }
  const { repoSnapshot, repoSnapshots } = ctx.run().steps[node.id];
  let before: SourceStates = { repoSnapshot, repoSnapshots };
  if (ctx.fresh || (repoSnapshot ?? repoSnapshots) === undefined) {
    let taken: SourceStates;
    try {
      taken = await readSources(ctx);
    } catch (err) {
      return fail(`원본 저장소 상태를 읽지 못함: ${messageOf(err)}`);
    }
    if (!ctx.progress((s) => { Object.assign(s, taken); })) return STALE;
    before = taken;
  }
  const merge = await unfinishedMerge(ctx);
  if (merge) return merge;
  const run = ctx.run();
  const loop = node.implement?.mode === 'loop';
  const tasks = loop ? [] : planTasksOf(run, node.id, ctx.readArtifact);
  // A round of a loop puts the photos under its role, ahead of its goal.
  const context = inputText(ctx, run, true, { photos: !loop });
  const wholeFix = !loop && isWholeFix(run, node.id, tasks);
  // With several repositories a task of one is told of its own only.
  const apart = isMultiRepo(run) && !wholeFix && tasks.every(({ repoId }) => repoId !== undefined);
  const leftover = ctx.fresh || loop || apart ? '' : await leftoverNote(ctx, placeOf(ctx));
  const notes = reworkNotes(run, node.id);

  if (loop) {
    const out = await loopStep(ctx, join([context, planLeftSection(run, node.id)]));
    if (out) return out;
  } else if (wholeFix) {
    const fixedThisPass = run.steps[node.id].attempts.some((a) => !a.side && a.taskId === undefined
      && a.outcome === 'completed' && a.startedAt >= (run.steps[node.id].startedAt ?? 0));
    if (!fixedThisPass) {
      const work = isMultiRepo(run)
        ? `# 이 실행의 변경\n지금까지의 커밋은 ${runRangeLines(ctx.repos, await inEveryRepo(ctx.repos, (repo) => rangeIn(ctx, repo)))}` : '';
      const place = placeOf(ctx);
      const brief = join([workHead('fix', place), context, leftover, placeSection(run, place, true), work]);
      const fixed = await fixCall(ctx, brief, fixMessage(run, node.id, notes));
      if (fixed) return fixed;
    }
  } else if (runsSideBySide(run, node, tasks)) {
    const out = await runParallel(ctx, tasks, context);
    if (out) return out;
  } else {
    const out = await runInOrder(ctx, tasks, context, leftover, apart);
    if (out) return out;
  }

  const saved = save(ctx, null, { kind: 'doc', text: implementationSummary(ctx.run(), node, tasks) });
  if (saved) return saved;
  let after: SourceStates;
  try {
    after = await readSources(ctx);
  } catch (err) {
    return fail(`원본 저장소 상태를 읽지 못함: ${messageOf(err)}`);
  }
  const pause = sourceChange(ctx, before, after);
  return pause ? { type: 'pause', pause } : DONE;
}

const VERDICT_NAME = { pass: '통과', reject: '반려', skipped: '건너뜀(일부 검토)' };
type ReviewSummary = NonNullable<ArtifactRecord['review']>;

function reviewDoc(node: StepNode, verdict: { verdict: ReviewSummary['verdict']; findings: ReviewFinding[] }, results: ReviewResult[], skipReason?: string): string {
  const each = results.length > 1 || skipReason !== undefined ? results.map((r) => `- ${r.by}: ${VERDICT_NAME[r.verdict]}`) : [];
  return [
    `# 리뷰: ${node.label}`, '', `판정: ${VERDICT_NAME[verdict.verdict]}`, ...(skipReason === undefined ? [] : [`이유: ${skipReason}`]), ...each,
    '', '## 지적', '', findingsText(verdict.findings),
  ].join('\n');
}

// The answers a skipped review step already has, as its document; null when no reviewer answered in this visit.
export function skippedReview(node: StepNode, step: StepState, detail: string): { text: string; review: ReviewSummary } | null {
  const results = (step.reviewRounds?.['']?.results ?? []).filter((r): r is ReviewResult => r !== null);
  if (results.length === 0) return null;
  const { findings } = mergeVerdicts(results);
  return {
    text: reviewDoc(node, { verdict: 'skipped', findings }, results, detail),
    review: { verdict: 'skipped', findings: findings.length, by: results.map((r) => r.by) },
  };
}

// head identifies what is reviewed: answers are kept across a retry only while it stays the same.
// files, the caller's to remove, has the diffs too long for the brief.
type ReviewInput = { head: string; brief: string; where: string; files?: ReviewFiles };

function documentInput(ctx: StepContext): ReviewInput | StepOutcome {
  const run = ctx.run();
  const work = workBefore(run, ctx.node.id);
  if (!work) return fail('검토할 산출물이 없음');
  return {
    head: `artifact:${work.id}`,
    brief: join([
      BRIEF_HEAD.reviewDoc, reposSection(run), inputText(ctx, run, false), earlierSection(run.steps[ctx.node.id], 'document'),
      formatFor(placeOf(ctx), isRecheck(run, ctx.node.id)),
      '다음 단계에 필요한 자료를 찾았으면 detail에 내용과 출처를 적는다.',
    ]),
    where: `# 단계: ${ctx.node.label}\n검토 대상: ${work.file}`,
  };
}

async function reposChangesInput(ctx: StepContext, run: FlowRun): Promise<ReviewInput | StepOutcome> {
  // Before the review files are made: it throws when a document cannot be read, and nobody would remove them.
  const inputs = inputText(ctx, run, false);
  let head: string;
  let changes: DiffText;
  try {
    const found = await readRunHeads(ctx.wt, run);
    if (!found.ok) return repoStop(`실행의 변경을 읽지 못함: ${found.problems.join('\n')}`);
    head = joinStates(ctx, await inEveryRepo(ctx.repos, ({ worktree }) => ctx.wt.snapshotRepo(worktree)));
    const work = await inEveryRepo(ctx.repos, (repo) => runWork(ctx, repo));
    changes = await reposDiff(ctx, ctx.repos.map(({ repoId, worktree }) => ({ repoId, worktree, from: work[repoId].from })), reviewFolder(ctx), work);
  } catch (err) {
    return fail(`실행의 변경을 읽지 못함: ${messageOf(err)}`);
  }
  return {
    head,
    brief: join([
      BRIEF_HEAD.review,
      '# 최종 리뷰\n저장소마다 기준 커밋부터 이 실행의 전체 변경을 본다.',
      reposSection(run),
      inputs,
      earlierSection(run.steps[ctx.node.id], 'changes'),
      `# 전체 변경\n${changes.text}`,
      formatFor(placeOf(ctx), isRecheck(run, ctx.node.id)),
    ]),
    where: `# 단계: ${ctx.node.label}`,
    files: changes.files,
  };
}

async function changesInput(ctx: StepContext): Promise<ReviewInput | StepOutcome> {
  const run = ctx.run();
  if (isMultiRepo(run)) return reposChangesInput(ctx, run);
  let head: string;
  let diff: string;
  let work: RunWork;
  try {
    // Covers uncommitted and untracked changes whole, which HEAD does not show and the brief may cut.
    head = await ctx.wt.snapshotRepo(ctx.worktree);
    work = await runWork(ctx, ctx.repos[0]);
    diff = await reviewDiff(ctx, await ctx.wt.diffSince(ctx.worktree, work.from, REVIEW_DIFF_LIMIT + 1), work.from);
  } catch (err) {
    return fail(`실행의 변경을 읽지 못함: ${messageOf(err)}`);
  }
  return {
    head,
    brief: join([
      BRIEF_HEAD.review,
      ['# 최종 리뷰', `기준 커밋 ${short(ctx.baseCommit)}부터 이 실행의 전체 변경을 본다.`, ...work.notes].join('\n'),
      inputText(ctx, run, false),
      earlierSection(run.steps[ctx.node.id], 'changes'),
      `# 커밋\n${commitLines(work.commits)}`,
      `# 전체 변경\n${diff || '(변경 없음)'}`,
      formatFor(placeOf(ctx), isRecheck(run, ctx.node.id)),
    ]),
    where: `# 단계: ${ctx.node.label}`,
  };
}

// A step entered again after its document was saved (a restart or retry while the conductor ruled) keeps that document.
function publishReview(ctx: StepContext, text: string, review: ReviewSummary): StepOutcome | null {
  const live = ctx.run().artifacts.find((a) => a.active && a.kind !== 'prior' && a.nodeId === ctx.node.id);
  if (live && JSON.stringify(live.review) === JSON.stringify(review)) {
    try {
      if (ctx.readArtifact(live) === text) return null;
    } catch { /* A document that cannot be read is written again. */ }
  }
  return save(ctx, null, { kind: 'doc', text, review });
}

/** Asks the conductor about a round past the limit. null: the step is no longer live. */
async function allowsExtraRound(ctx: StepContext, fix: ReviewFinding[]): Promise<boolean | null> {
  if (conductorExtras(ctx.run(), ctx.node.id) >= MAX_CONDUCTOR_EXTRA) return false;
  const question = [
    '# 물음: 다음 수',
    `단계: ${ctx.node.label}`,
    '고칠 횟수를 다 썼는데 검토에서 아래 지적이 남았다. 한 번 더 고칠지, 사용자가 승인할 때 정하게 할지 고른다.',
    findingsText(fix),
    '- extra_rework: 한 번 더 고침',
    '- to_approval: 남은 지적을 승인 화면에 올리고 넘어감',
  ].join('\n');
  const answer = await ctx.consult('review_exhausted', question, CONDUCTOR_SCHEMAS.next);
  const read = answer.ok ? parseNext(answer.value, ['extra_rework', 'to_approval']) : null;
  const { decision, reason } = read ?? { decision: 'to_approval', reason: answer.ok ? '지휘자 응답 형식 오류' : answer.reason };
  if (!ctx.logConductor({ kind: 'review_exhausted', decision, reason, by: answer.ok ? answer.by : '지휘자', applied: read ? 'auto' : 'failed' })) return null;
  return decision === 'extra_rework';
}

async function reviewStep(ctx: StepContext): Promise<StepOutcome> {
  const node = ctx.node;
  const definition = ctx.run().definition;
  const ofDocument = reviewTargetOf(definition, node) === 'artifact';
  const input = ofDocument ? documentInput(ctx) : await changesInput(ctx);
  if ('type' in input) return input;
  const reviewers = reviewersOf(node);
  const { files } = input;
  const again = isRecheck(ctx.run(), node.id);
  const round = await reviewRound(ctx, '', reviewers, 'full', input.head, input.brief, schemaFor(again), { worktree: ctx.worktree }, undefined, files && [files.folder])
    .finally(() => files?.remove());
  if ('outcome' in round) return round.outcome;
  const { results } = round;
  const verdict = roundVerdict(ctx, results);
  // Of the saved round and decisions only, so that a step entered again finds the document it has saved.
  const shown = again ? { ...verdict, verdict: verdictAgain(verdict) } : verdict;
  const published = publishReview(ctx, reviewDoc(node, shown, results), {
    verdict: shown.verdict, findings: shown.findings.length, by: results.map((r) => r.by),
  });
  if (published) return published;
  const reworkTo = node.review?.reworkTo;
  // Nothing is ruled without a step to go back to, but the rejections told to this review are used up.
  if (reworkTo === undefined) {
    const round = roundOf(ctx.run(), node.id);
    return { type: 'done', save: (step) => saveRulings(step, { items: [], by: '검토자', round }) };
  }
  const { reworkCount, reworkExtra } = ctx.run().steps[node.id];
  const maxRework = (node.review?.maxRework ?? 2) + reworkExtra;
  const exhausted = reworkCount >= maxRework;
  const ruled = await ruleReview(ctx, verdict, input.where, again, undefined, undefined, exhausted && carriesTo(definition, node.id) !== null);
  if (!ruled) return STALE;
  if ('stop' in ruled) return ruled.stop;
  const { fix, save, leave } = ruled;
  if (fix === null) return { type: 'done', save };
  if (leave) {
    const allowed = await allowsExtraRound(ctx, fix);
    if (allowed === null) return STALE;
    if (!allowed) return { type: 'done', save: leave };
    return { type: 'rework', to: reworkTo, findings: fix, save: (step) => { save(step); step.reworkExtra += 1; } };
  }
  if (exhausted) return { type: 'pause', pause: { kind: 'review_exhausted', findings: fix, reworkCount, maxRework }, save };
  return { type: 'rework', to: reworkTo, findings: fix, save };
}

const cell = (value: unknown) => String(value ?? '-').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function usage(snap: LimitSnapshot | undefined, window: 'fiveHour' | 'sevenDay'): string {
  if (!snap) return '-';
  const w = snap.limits?.[window];
  return w ? `${Math.round(w.usedPercent)}%` : '확인 불가';
}

const REPORT_GRAPH_WIDTH = 40;

// sent: the commits of the run that are on the remote.
type RepoResult = Pick<RunWork, 'commits' | 'notes'> & { stat: string; sent: CommitLine[]; lost?: LostNow[] };

function resultLines({ commits, stat }: RepoResult, heading: string): string[] {
  return [`${heading} 커밋 (${commits.length})`, '', commitLines(commits), '', `${heading} 변경 요약`, '', '```', stat.trimEnd() || '(변경 없음)', '```', ''];
}

// The report outlives the worktrees and branches of the run, so it says where each repository began and what became of it.
function repoResultLines({ repoId, repoPath, branch, baseCommit }: RunRepo, result: RepoResult): string[] {
  return [
    `## 저장소: ${repoId}`, '', `- 원본: ${repoPath}`, `- 브랜치: ${branch ?? '-'}`, `- 기준 커밋: ${baseCommit ?? '-'}`, ...result.notes.map((note) => `- ${note}`), '',
    ...(result.commits.length === 0 && result.stat === '' ? ['(변경 없음)', ''] : resultLines(result, '###')),
  ];
}

// results: by repository id. photoDir: the folder of the run's photos, undefined without any.
export function buildReport(run: FlowRun, results: Record<string, RepoResult>, photoDir?: string): string {
  const several = isMultiRepo(run);
  const order = mainPath(run.definition);
  const nodes = new Map(run.definition.nodes.map((n) => [n.id, n]));
  const out = [
    `# 실행 보고: ${run.defName}`,
    '',
    `- 실행: ${run.id}`,
    ...(several
      ? [...(run.repoGroupName === undefined ? [] : [`- 저장소 묶음: ${run.repoGroupName}`]), `- 저장소: ${run.repos.map(({ repoId }) => repoId).join(', ')}`]
      : [`- 저장소: ${run.repoId}`, `- 브랜치: ${run.branch ?? '-'}`, `- 기준 커밋: ${run.baseCommit ?? '-'}`, ...results[run.repoId].notes.map((note) => `- ${note}`)]),
    '',
    ...finishReport(run),
    '## 작업 지시',
    '',
    run.instruction,
    '',
    ...(photoDir === undefined ? [] : [`붙인 사진: ${photosOf(run).length}장 (${photoDir})`, '']),
    '## 산출물',
    '',
  ];
  if (run.artifacts.length === 0) out.push('(없음)');
  else {
    out.push('| 단계 | 버전 | 종류 | 상태 | 파일 |', '|---|---|---|---|---|');
    for (const a of run.artifacts) out.push(`| ${cell(labelOf(a))} | v${a.version} | ${a.copyOf === undefined ? a.kind : '사본'} | ${a.active ? '활성' : '이력'} | ${cell(a.file)} |`);
  }
  out.push('', '## 단계별 AI 호출', '');
  const limitRows: string[] = [];
  for (const id of order) {
    const step = run.steps[id];
    const node = nodes.get(id);
    if (!step || !node) continue;
    out.push(`### ${node.label} (${id}): ${step.status}`, '');
    const skipped = skipDetail(run, id);
    if (skipped !== undefined) out.push(`- ${skipped}`, '');
    if (step.attempts.length === 0) {
      out.push('(AI 호출 없음)', '');
      continue;
    }
    out.push('| 번호 | AI | 모델 | effort | 작업 | 종류 | 결과 | 시간 | 거부된 도구 |', '|---|---|---|---|---|---|---|---|---|');
    for (const a of step.attempts) {
      const seconds = a.endedAt !== undefined ? `${((a.endedAt - a.startedAt) / 1000).toFixed(1)}초` : '-';
      const denied = (a.denied ?? []).map((d) => `${d.tool ?? '?'} ${d.detail}`).join('; ') || '-';
      out.push(`| ${a.no} | ${cell(a.ai)} | ${cell(a.model)} | ${cell(a.effort)} | ${cell(a.taskId)} | ${a.role ? ROLE_NAME[a.role] : '-'} | ${cell(a.outcome ?? a.termination)} | ${seconds} | ${cell(denied)} |`);
      const ai = a.ai === 'gemini' ? 'gemini (그룹 한도)' : a.ai;
      limitRows.push(`| ${cell(id)} | ${a.no} | ${cell(ai)} | ${cell(a.model)} | ${usage(a.limitBefore, 'fiveHour')} → ${usage(a.limitAfter, 'fiveHour')} | ${usage(a.limitBefore, 'sevenDay')} → ${usage(a.limitAfter, 'sevenDay')} |`);
    }
    out.push('');
    const choices = step.attempts.flatMap((a) => [
      ...(a.ai && a.insteadOf ? [`- 호출 ${a.no}: 한도 때문에 ${roleLabel(a.insteadOf)} 대신 ${roleLabel({ ai: a.ai, model: a.model, effort: a.effort })}(사용자)`] : []),
      ...(a.ignoredLimit ? [`- 호출 ${a.no}: 한도 기준을 무시하고 부름(사용자)`] : []),
    ]);
    if (choices.length > 0) out.push(...choices, '');
  }
  for (const id of order) {
    const node = nodes.get(id);
    const tasks = run.steps[id]?.tasks;
    if (node?.kind !== 'implement' || node.implement?.mode !== 'parallel' || !tasks) continue;
    out.push(`## 작업: ${node.label}`, '', ...(several
      ? ['| 작업 | 저장소 | 상태 | 합친 커밋 | 남긴 브랜치 |', '|---|---|---|---|---|'] : ['| 작업 | 상태 | 합친 커밋 | 남긴 브랜치 |', '|---|---|---|---|']));
    const repoOf = new Map(planTasksOf(run, id).map((task) => [task.id, task.repoId]));
    const ids = new Set([...repoOf.keys(), ...Object.keys(tasks)]);
    for (const taskId of [...ids].filter((x) => tasks[x])) {
      const t = tasks[taskId];
      const state = t.status === 'merged' && t.empty ? '합침(변경 없음)' : TASK_STATUS_NAME[t.status];
      out.push(`| ${cell(taskId)} | ${several ? `${cell(repoOf.get(taskId))} | ` : ''}${state} | ${t.mergeCommit ? short(t.mergeCommit) : '-'} | ${cell(t.keptBranches.join(', ') || '-')} |`);
    }
    out.push('');
  }
  const needs = order.flatMap((id) => run.steps[id]?.needAnswers ?? []);
  if (needs.length > 0) {
    out.push('## 사용자에게 물은 것', '', ...needs.flatMap(({ taskId, need, without, text, goWithout }) => [
      `- ${taskId === undefined ? '' : `${taskId}: `}${need}`,
      goWithout ? `  - 없이 진행함${without === '' ? '' : `. 확인하지 못한 것: ${without}`}` : `  - 답함${text === undefined ? '' : `: ${text.replace(/\s*\n\s*/g, ' ')}`}`,
    ]), '');
  }
  out.push(
    ...pushReport(run, Object.fromEntries(Object.entries(results).map(([repoId, { sent }]) => [repoId, sent])), Object.values(results).flatMap(({ lost = [] }) => lost)),
    ...keptLines(run),
    '## 한도 (계정 값)',
    '',
    '> 호출 직전과 직후에 읽은 계정 전체의 사용률이다. 이 실행이 쓴 양이 아니다(같은 계정의 다른 사용도 들어 있다). Gemini는 모델 그룹(Neon·Carbon·Hydrogen 등)이 함께 쓰는 그룹 한도다.',
    '',
  );
  if (limitRows.length === 0) out.push('(기록 없음)');
  else out.push('| 단계 | 호출 | AI | 모델 | 5시간 전 → 후 | 주간 전 → 후 |', '|---|---|---|---|---|---|', ...limitRows);
  out.push('', ...(several ? run.repos.flatMap((repo) => repoResultLines(repo, results[repo.repoId])) : resultLines(results[run.repoId], '##')));
  return out.join('\n');
}

async function repoResult(ctx: StepContext, repo: StepRepo, statOf: (worktree: string, from: string) => Promise<string>): Promise<RepoResult> {
  const { from, commits, notes } = await runWork(ctx, repo);
  const known = findRepo(ctx.run(), repo.repoId)!;
  const sent = known.pushed === undefined ? [] : await ctx.remote.runCommits(repo.worktree, known, known.pushed);
  // Of every pass, also those that were redone.
  const lost = await lostNow(ctx, ctx.run().decisions.flatMap((decision) => decision.lost ?? []).filter(({ repoId }) => repoId === repo.repoId));
  return { commits, notes, sent, lost, stat: await statOf(repo.worktree, from) };
}

async function reportStep(ctx: StepContext): Promise<StepOutcome> {
  const run = ctx.run();
  let results: Record<string, RepoResult>;
  try {
    if (isMultiRepo(run)) {
      const found = await readRunHeads(ctx.wt, run);
      if (!found.ok) return repoStop(`커밋 목록을 읽지 못함: ${found.problems.join('\n')}`);
      // Unlike diffStatSince it cuts no path short and counts untracked files.
      results = await inEveryRepo(ctx.repos, (repo) => repoResult(ctx, repo,
        async (worktree, from) => (await ctx.wt.diffSummary(worktree, from, undefined, REPORT_GRAPH_WIDTH)).stat));
    } else {
      results = { [run.repoId]: await repoResult(ctx, ctx.repos[0], ctx.wt.diffStatSince) };
    }
  } catch (err) {
    return fail(`커밋 목록을 읽지 못함: ${messageOf(err)}`);
  }
  return save(ctx, null, { kind: 'report', text: buildReport(ctx.run(), results, ctx.photoDir()) }) ?? DONE;
}

export const EXECUTORS: Record<StepKind, (ctx: StepContext) => Promise<StepOutcome>> = {
  chat: chatStep,
  write: writeStep,
  implement: implementStep,
  review: reviewStep,
  approve: approveStep,
  report: reportStep,
  job: jobStep,
};
