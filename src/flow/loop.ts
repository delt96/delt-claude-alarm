import fs from 'node:fs';
import path from 'node:path';
import { isRecord } from '../shared/usage-limits.js';
import { jsonFromText, refusedError } from './agents.js';
import { stepName } from './definition.js';
import { findingLines } from './guide.js';
import type { AllowedCommand } from './policy.js';
import { changeRange } from './remote.js';
import { nodeRoles } from './roles.js';
import { findRepo } from './run-repos.js';
import {
  BRIEF_HEAD, STALE, commitAttempt, fail, failAttempt, failedBefore, join, messageOf, notCompleted, reworkNotes, short, workBefore,
  type StepContext, type StepOutcome,
} from './steps.js';
import { isBlank } from './text.js';
import type { Attempt, LoopRound, LoopState, StepNode, StepState } from './types.js';

export type Judgment = { achieved: boolean; remaining: string[] };

// Codex structured output needs every property required and no extra keys.
export const JUDGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['achieved', 'remaining'],
  properties: {
    achieved: { type: 'boolean' },
    remaining: { type: 'array', items: { type: 'string' } },
  },
};

const JUDGE_FORMAT = [
  '# 답 형식',
  'JSON 객체 하나로만 답한다: {"achieved":true|false,"remaining":["아직 남은 것", ...]}',
  '목표가 이뤄졌으면 achieved를 true로 하고, 아니면 false로 하고 남은 것을 remaining에 적는다.',
].join('\n');
const JUDGE_SHAPE_ERROR = '판정 응답이 {achieved, remaining} 형식이 아님';
export const DEFAULT_MAX_ROUNDS = 5;
const TAIL_LIMIT = 500;

const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

export function goalSection(markdown: string): string | null {
  const lines = markdown.split(/\r?\n/);
  let fence: string | null = null;
  let level = 0;
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const opened = FENCE.exec(lines[i]);
    if (fence !== null) {
      if (opened && opened[1][0] === fence[0] && opened[1].length >= fence.length) fence = null;
      continue;
    }
    if (opened) {
      fence = opened[1];
      continue;
    }
    const heading = HEADING.exec(lines[i]);
    if (!heading) continue;
    if (start < 0) {
      const title = (heading[2] ?? '').replace(/(^|[ \t]+)#+[ \t]*$/, '').trim();
      if (title === '성공 목표') {
        level = heading[1].length;
        start = i + 1;
      }
    } else if (heading[1].length <= level) {
      end = i;
      break;
    }
  }
  if (start < 0) return null;
  const body = lines.slice(start, end).join('\n').trim();
  return isBlank(body) ? null : body;
}

export function parseJudge(value: unknown): Judgment | null {
  if (!isRecord(value) || typeof value.achieved !== 'boolean' || !Array.isArray(value.remaining)) return null;
  const remaining = Array.from(value.remaining as unknown[]);
  return remaining.every((r): r is string => typeof r === 'string') ? { achieved: value.achieved, remaining } : null;
}

export function loopCommandProblem(node: StepNode, commandId: string, allowed: AllowedCommand | null): string | null {
  if (allowed && allowed.cwd === 'worktree' && !allowed.needsApprove) return null;
  return `단계 "${stepName(node)}": 반복의 확인 명령 ${commandId}를 쓸 수 없음(허용 목록에 없거나 worktree 명령이 아니거나 사람 확인이 필요함)`;
}

// The list position the next model starts at: after the model that actually ran the last round, not the head of the list it was given.
export function nextLoopRole(loop: LoopState | undefined): number {
  return (loop?.rounds.at(-1)?.roleIndex ?? loop?.roleIndex ?? 0) + 1;
}

export function roundRemaining(round: LoopRound): string[] {
  const check = round.check;
  return [
    ...(round.judge?.remaining ?? []),
    ...(check && !check.ok ? [`확인 명령 실패(코드 ${check.code}): ${check.tail.slice(-TAIL_LIMIT).trim()}`] : []),
  ];
}

const checkWord = (check: LoopRound['check']) =>
  (!check ? '없음' : check.ok ? '통과' : check.timedOut ? '시간 초과' : `실패(코드 ${check.code})`);

export function roundSummaryLine(round: LoopRound): string {
  const check = !round.check ? '없음' : round.check.ok ? '통과' : '실패';
  return `- 바퀴 ${round.no}: ${round.commit ? short(round.commit) : '커밋 없음'} · 확인 ${check} · 판정 ${round.outcome === 'achieved' ? '달성' : '남음'}`;
}

function progressEntry(round: LoopRound): string {
  const remaining = roundRemaining(round);
  return [
    `## 바퀴 ${round.no}`,
    `- 커밋: ${round.commit ? short(round.commit) : '없음'}`,
    `- 확인 명령: ${checkWord(round.check)}`,
    `- 판정: ${round.outcome === 'achieved' ? '달성' : '남음'}`,
    remaining.length === 0 ? '- 남은 것: 없음' : ['- 남은 것:', ...remaining.map((r) => `  - ${r.replace(/\r?\n/g, '\n    ')}`)].join('\n'),
  ].join('\n');
}

const bullets = (items: string[]) => items.map((item) => `- ${item}`).join('\n');

function readProgress(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function goalOf(ctx: StepContext): string | null {
  const goal = ctx.node.implement!.loop!.goal;
  if ('text' in goal) return isBlank(goal.text) ? null : goal.text.trim();
  const artifact = workBefore(ctx.run(), ctx.node.id);
  if (!artifact) return null;
  const text = ctx.readArtifact(artifact);
  const goalText = goalSection(text) ?? text.trim();
  return isBlank(goalText) ? null : goalText;
}

// Rounds keep their numbers across a rework into this node; a rework from an earlier step drops the loop, so an older pass's round of the same number is filtered out by its start.
function builtAttempt(step: StepState, no: number): Attempt | undefined {
  return step.attempts.find((a) => a.role === 'implement' && a.round === no && a.outcome === 'completed' && a.startedAt >= (step.startedAt ?? 0));
}

const roundIn = (s: StepState, no: number) => s.loop!.rounds.find((r) => r.no === no)!;

// null: the round has an outcome; otherwise the step stops with the returned outcome.
async function runRound(ctx: StepContext, goal: string, context: string, file: string, no: number): Promise<StepOutcome | null> {
  const { node } = ctx;
  const setup = node.implement!.loop!;
  const step = () => ctx.run().steps[node.id];
  const readDirs = [path.dirname(file)];

  let built = builtAttempt(step(), no);
  if (!built) {
    const loop = step().loop!;
    let history: string;
    try {
      history = readProgress(file);
    } catch (err) {
      return fail(`진행 기록 파일을 읽지 못함: ${messageOf(err)}`);
    }
    const message = `flow: loop round ${no}`;
    const c = await ctx.callAgent({
      roles: nodeRoles(node).slice(loop.roleIndex), limitKind: 'implement', writes: true, keepThread: false, readDirs,
      brief: join([
        BRIEF_HEAD.loop,
        ctx.photos(),
        `# 성공 목표\n${goal}`,
        `# 진행 기록\n${history.trim() || '(첫 바퀴)'}`,
        loop.remaining.length > 0 ? `# 남은 것\n${bullets(loop.remaining)}` : '',
        failedBefore(step()),
        context,
      ]),
      withAsk: true, round: no, role: 'implement', commitMessage: message,
    });
    const bad = notCompleted(c);
    if (bad || c.type !== 'ok') return bad ?? STALE;
    const committed = await commitAttempt(ctx, c.attemptId, message);
    if (committed) return committed;
    built = builtAttempt(step(), no);
    if (!built) return STALE;
  }
  const commit = built.checkpoint.commits.at(-1);
  const recorded = roundIn(step(), no);
  if (recorded.roleIndex === undefined || (recorded.commit === undefined && commit !== undefined)) {
    const ran = built.roleIndex ?? 0;
    if (!ctx.progress((s) => {
      const round = roundIn(s, no);
      round.roleIndex ??= s.loop!.roleIndex + ran;
      if (commit !== undefined) round.commit ??= commit;
    })) return STALE;
  }

  const commandId = setup.command;
  if (commandId !== undefined && roundIn(step(), no).check === undefined) {
    // Read again right before the launch: the config may have dropped or changed the command since the step started.
    const allowed = ctx.command(commandId);
    const problem = loopCommandProblem(node, commandId, allowed);
    if (problem || !allowed) return { type: 'pause', pause: { kind: 'failure', permission: true, error: problem! } };
    const run = ctx.run();
    const result = await ctx.runCommand(allowed, { runId: ctx.runId, branch: run.branch ?? '', baseCommit: ctx.baseCommit });
    if (ctx.signal.aborted) return STALE;
    if (!ctx.progress((s) => { roundIn(s, no).check = result; })) return STALE;
  }

  if (setup.judge !== undefined && roundIn(step(), no).judge === undefined) {
    let stat: string;
    let notes: string[];
    try {
      const range = await changeRange(ctx.remote, ctx.worktree, findRepo(ctx.run(), ctx.run().repoId)!);
      ({ notes } = range);
      stat = await ctx.wt.diffStatSince(ctx.worktree, range.from);
    } catch (err) {
      return fail(`실행의 변경을 읽지 못함: ${messageOf(err)}`);
    }
    const check = roundIn(step(), no).check;
    const label = commandId === undefined ? '' : ctx.command(commandId)?.label ?? commandId;
    const c = await ctx.callAgent({
      roles: setup.judge, limitKind: 'review', writes: false, keepThread: false, readDirs, outputSchema: JUDGE_SCHEMA,
      round: no, role: 'judge',
      brief: join([
        BRIEF_HEAD.judge,
        ctx.photos(),
        `# 성공 목표\n${goal}`,
        check ? `# 확인 명령 결과\n${label}: ${checkWord(check)}\n\`\`\`\n${check.tail.slice(-TAIL_LIMIT).trim()}\n\`\`\`` : '',
        `# 변경 요약\n${[`기준 커밋 ${short(ctx.baseCommit)}부터`, ...notes].join('\n')}\n${stat.trimEnd() || '(변경 없음)'}\n진행 기록 파일: ${file}`,
        JUDGE_FORMAT,
      ]),
    });
    const bad = notCompleted(c);
    if (bad || c.type !== 'ok') return bad ?? STALE;
    const judged = parseJudge(c.result.structured ?? (c.result.text ? jsonFromText(c.result.text) : null));
    if (!judged) return failAttempt(ctx, c.attemptId, refusedError(c.result.denied, JUDGE_SHAPE_ERROR));
    if (!ctx.progress((s) => { roundIn(s, no).judge = judged; }, c.attemptId)) return STALE;
  }

  const round = roundIn(step(), no);
  const achieved = (round.check?.ok ?? true) && (round.judge?.achieved ?? true);
  const remaining = roundRemaining(round);
  return ctx.progress((s) => {
    roundIn(s, no).outcome = achieved ? 'achieved' : 'not_yet';
    s.loop!.remaining = remaining;
    if (achieved) s.loop!.done = true;
  }) ? null : STALE;
}

// A restart between the outcome and the logged mark must neither repeat nor drop the entry.
function logRound(ctx: StepContext, file: string, round: LoopRound): StepOutcome | null {
  try {
    const existing = readProgress(file);
    if (!new RegExp(`^## 바퀴 ${round.no}$`, 'm').test(existing)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const gap = existing === '' || existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
      fs.appendFileSync(file, `${gap}${progressEntry(round)}\n`);
    }
  } catch (err) {
    return fail(`진행 기록 파일을 쓰지 못함: ${messageOf(err)}`);
  }
  return ctx.progress((s) => { roundIn(s, round.no).logged = true; }) ? null : STALE;
}

// null: the goal was met; the caller goes on with the summary and the source repository check.
export async function loopStep(ctx: StepContext, context: string): Promise<StepOutcome | null> {
  const { node } = ctx;
  const setup = node.implement!.loop!;
  const file = ctx.runFile(`${node.id}-loop.md`);
  let goal: string | null;
  try {
    goal = goalOf(ctx);
  } catch (err) {
    return fail(`반복의 성공 목표를 읽지 못함: ${messageOf(err)}`);
  }
  if (goal === null) return fail('반복의 성공 목표가 없음');

  if (!ctx.run().steps[node.id].loop) {
    // A loop that starts over (first entry, or an earlier step ran again) begins a new progress file.
    try {
      fs.rmSync(file, { force: true });
    } catch (err) {
      return fail(`진행 기록 파일을 비우지 못함: ${messageOf(err)}`);
    }
  }
  const started = ctx.run().steps[node.id].loop;
  const notes = reworkNotes(ctx.run(), node.id);
  const reworkAt = notes.length > 0 ? Math.max(...notes.map((d) => d.at)) : undefined;
  // Read from the stored decision, not ctx.fresh: a restart after the step turned running re-enters it as not fresh.
  const reworked = started !== undefined && started.rounds.length > 0 && reworkAt !== undefined && reworkAt > (started.reworkAt ?? -Infinity);
  if ((!started || reworked) && !ctx.progress((s) => {
    const loop = (s.loop ??= { roleIndex: 0, budget: setup.maxRounds ?? DEFAULT_MAX_ROUNDS, remaining: [], rounds: [] });
    // R9: a rework into this node is one more round with the findings as what is left, even after an achieved round.
    if (reworked) {
      loop.reworkAt = reworkAt;
      loop.budget = loop.rounds.length + 1;
      // Comments are list text (findingsText) or free text; one line is one thing left.
      loop.remaining = notes.flatMap((d) => `${d.comment}\n${findingLines(d.left ?? [])}`.split(/\r?\n/).map((line) => line.replace(/^\s*[-*]\s+/, '').trim()).filter((line) => !isBlank(line)));
      delete loop.done;
    }
  })) return STALE;

  for (;;) {
    const loop = ctx.run().steps[node.id].loop!;
    const last = loop.rounds.at(-1);
    if (last && last.outcome !== undefined && !last.logged) {
      const logged = logRound(ctx, file, last);
      if (logged) return logged;
      continue;
    }
    if (loop.done) return null;
    // An unfinished round goes on even at the round limit: its implementation may be committed already.
    if (last && last.outcome === undefined) {
      const out = await runRound(ctx, goal, context, file, last.no);
      if (out) return out;
      continue;
    }
    if (loop.rounds.length >= loop.budget) {
      return { type: 'pause', pause: { kind: 'loop_max', rounds: loop.rounds.length, remaining: [...loop.remaining] } };
    }
    const no = (last?.no ?? 0) + 1;
    if (!ctx.progress((s) => { s.loop!.rounds.push({ no }); })) return STALE;
  }
}
