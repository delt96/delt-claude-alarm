// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { questionBrief, readChanges, type RunChanges } from '../src/flow/question-brief.js';
import { BRIEF_HEAD } from '../src/flow/steps.js';
import type { ArtifactRecord, Attempt, FlowRun, RunQuestion, StepState } from '../src/flow/types.js';
import * as realOps from '../src/flow/worktree.js';
import { emptyStep, linearDef } from './helpers/flow-engine-fixture.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();

const definition = linearDef('built', [
  { id: 'chat', kind: 'chat', label: '설계 대화' },
  { id: 'plan', kind: 'write', label: '계획', write: { plan: true } },
  { id: 'implement', kind: 'implement', label: '구현', implement: { mode: 'parallel' } },
  { id: 'report', kind: 'report', label: '보고' },
]);

function finishedRun(over: Partial<FlowRun> = {}): FlowRun {
  return {
    id: 'r1', rev: 1, defId: 'built', defName: '설계 뒤 구현', definition, instruction: '할 일', repoId: 'repo', repoKey: 'key', docDirId: 'docs',
    baseCommit: 'base0', branch: 'flow/r1', status: 'done', current: null, artifacts: [], chat: [], decisions: [], pauseSeq: 0, createdAt: 1, updatedAt: 9, finishedAt: 9,
    steps: Object.fromEntries(definition.nodes.map(({ id }) => [id, emptyStep(id, { status: 'done' })])),
    ...over,
  };
}

const said = (at: number, text: string): FlowRun['chat'][number] => ({ nodeId: 'chat', role: at % 2 ? 'ai' : 'user', text, at, attemptId: '' });

function call(id: string, over: Partial<Attempt> = {}): Attempt {
  return {
    no: 1, id, ai: 'codex', model: 'codex-m', effort: 'high', role: 'implement', startedAt: 1, endedAt: 2, outcome: 'completed', handles: [],
    termination: 'confirmed', checkpoint: { commits: [], artifactIds: [] }, ...over,
  };
}

function doc(nodeId: string, over: Partial<ArtifactRecord> = {}): ArtifactRecord {
  return { id: `${nodeId}-v1`, nodeId, version: 1, file: `C:/docs/${nodeId}.md`, kind: 'doc', active: true, createdAt: 1, ...over };
}

function asked(text: string, over: Partial<RunQuestion> = {}): RunQuestion {
  return {
    id: text, text, at: 10, ai: 'claude', model: 'claude-m', effort: 'low', status: 'done', read: { code: 'worktree', changes: 'none' },
    handles: [], termination: 'confirmed', ...over,
  };
}

const briefOf = (run: FlowRun, over: Partial<Parameters<typeof questionBrief>[1]> = {}) => questionBrief(run, {
  text: '왜요?', read: { code: 'worktree', changes: 'none' }, changes: { kind: 'none' }, readDoc: () => null, ...over,
});

const sectionOf = (brief: string, title: string) => brief.split(/\n\n(?=# )/).find((part) => part.startsWith(`# ${title}\n`));

function repository(t: TestContext): { repo: string; runId: string; base: string } {
  const repo = fs.mkdtempSync(path.join(os.homedir(), 'question-'));
  const runId = path.basename(repo);
  t.after(async () => {
    await realOps.removeRunWorktree(repo, runId);
    fs.rmSync(repo, { recursive: true, force: true });
  });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Flow test');
  git(repo, 'config', 'user.email', 'flow-test@example.invalid');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  return { repo, runId, base: git(repo, 'rev-parse', 'HEAD') };
}

async function commitFile(worktree: string, name: string): Promise<string> {
  fs.writeFileSync(path.join(worktree, name), `${name} text\n`);
  return (await realOps.commitAll(worktree, `add ${name}`))!;
}

// T1 and T2 start from the same commit and are merged in this order. T2 is the last call, so its own commit is the last checkpoint.
async function cleanedParallelRun(t: TestContext): Promise<{ repo: string; run: FlowRun }> {
  const { repo, runId, base } = repository(t);
  const { worktree } = await realOps.createRunWorktree(repo, runId);
  const lanes = [];
  for (const taskId of ['T1', 'T2']) lanes.push({ taskId, ...(await realOps.createTaskWorktree(repo, runId, taskId, base)) });
  const step = emptyStep('implement', { status: 'done', tasks: {}, taskEvents: [] });
  for (const [at, { taskId, worktree: lane }] of lanes.entries()) {
    const commit = await commitFile(lane, `${taskId.toLowerCase()}.txt`);
    step.attempts.push(call(taskId, { taskId, lane: taskId, startedAt: at + 1, checkpoint: { commits: [commit], artifactIds: [] } }));
  }
  for (const [at, { taskId, branch }] of lanes.entries()) {
    const merged = await realOps.mergeTask(worktree, branch, `merge ${taskId}`);
    assert.ok(merged.ok);
    step.tasks![taskId] = { status: 'merged', mergeCommit: merged.commit, failures: 0, conflictRounds: 0, keptBranches: [] };
    step.taskEvents!.push({ at: at + 10, taskId, kind: 'merged', detail: merged.commit.slice(0, 12) });
  }
  const lastCommit = await realOps.headOf(worktree);
  await realOps.removeRunWorktree(repo, runId);
  const run = finishedRun({ id: runId, baseCommit: base, lastCommit });
  run.steps.implement = step;
  return { repo, run };
}

test('a parallel run that was cleaned up before the last commit was kept shows all of its changes', async (t) => {
  const { repo, run } = await cleanedParallelRun(t);
  const kept = await readChanges(realOps, run, { repo });
  delete run.lastCommit;
  const changes = await readChanges(realOps, run, { repo });
  assert.ok(changes.kind === 'found' && changes.whole);
  assert.deepEqual(changes, kept);
  assert.match(changes.diff, /t1\.txt/);
  assert.match(changes.diff, /t2\.txt/);
  assert.match(changes.stat, /2 files changed/);
  assert.equal((await readChanges(realOps, { ...run, lastCommit: 'f'.repeat(40) }, { repo })).kind, 'lost');
  assert.equal((await readChanges(realOps, run, {})).kind, 'lost');
});

test('merges of a pass that was started over are found, and commits without a common end are lost', async (t) => {
  const { repo, run } = await cleanedParallelRun(t);
  delete run.lastCommit;
  delete run.steps.implement.tasks;
  const changes = await readChanges(realOps, run, { repo });
  assert.ok(changes.kind === 'found');
  assert.match(changes.diff, /t1\.txt/);
  assert.match(changes.diff, /t2\.txt/);
  for (const a of run.steps.implement.attempts) delete a.lane;
  delete run.steps.implement.taskEvents;
  assert.equal((await readChanges(realOps, run, { repo })).kind, 'lost');
});

test('uncommitted work of a cancelled run is part of its changes', async (t) => {
  const { repo, runId, base } = repository(t);
  const { worktree } = await realOps.createRunWorktree(repo, runId);
  fs.writeFileSync(path.join(worktree, 'base.txt'), 'changed\n');
  fs.writeFileSync(path.join(worktree, 'new.txt'), 'new text\n');
  const changes = await readChanges(realOps, finishedRun({ id: runId, baseCommit: base, status: 'cancelled' }), { worktree, repo });
  assert.ok(changes.kind === 'found' && changes.whole);
  assert.match(changes.diff, /^\+changed$/m);
  assert.match(changes.diff, /^\+new text$/m);
  assert.match(changes.stat, /base\.txt/);
});

test('a run without a base commit or without commits changed nothing', async (t) => {
  const { repo, runId, base } = repository(t);
  const none: RunChanges = { kind: 'none' };
  assert.deepEqual(await readChanges(realOps, finishedRun({ baseCommit: undefined }), { repo }), none);
  assert.deepEqual(await readChanges(realOps, finishedRun({ baseCommit: base }), { repo }), none);
  assert.deepEqual(await readChanges(realOps, finishedRun({ baseCommit: base, lastCommit: base }), { repo }), none);
  const { worktree } = await realOps.createRunWorktree(repo, runId);
  assert.deepEqual(await readChanges(realOps, finishedRun({ id: runId, baseCommit: base }), { worktree, repo }), none);
});

test('changes past the read limit are not whole, and the brief says the file stops there too', async () => {
  let asked: number | undefined;
  const ops: typeof realOps = {
    ...realOps,
    diffRange: async (_repo, _from, _to, max) => { asked = max; return 'x'.repeat(max!); },
    diffSummary: async () => ({ stat: ' 1 file changed', files: '' }),
  };
  const changes = await readChanges(ops, finishedRun({ lastCommit: 'c1' }), { repo: 'repo' });
  assert.equal(asked, 2_000_000);
  assert.ok(changes.kind === 'found' && !changes.whole);
  const readable = sectionOf(briefOf(finishedRun(), { changes, changesFile: 'C:/x/changes.diff' }), '읽을 수 있는 것')!;
  assert.match(readable, /2,000,000자까지/);
});

test('the record stays within its size and says what was left out', () => {
  const long = 'x'.repeat(300_000);
  const run = finishedRun({
    instruction: long, chat: Array.from({ length: 50 }, (_, i) => said(i, long)),
    artifacts: [doc('chat'), doc('plan', { kind: 'plan' }), doc('implement'), ...['a', 'b', 'c'].map((id) => doc(id)), doc('report', { kind: 'report' })],
    decisions: Array.from({ length: 50 }, (_, at) => ({ nodeId: 'chat', visit: at, action: 'reject', comment: long, active: true, at })),
    questions: ['q1', 'q2', 'q3', 'q4'].map((text) => asked(text, { answer: long })),
  });
  const brief = questionBrief(run, {
    text: '왜 이렇게 했나요?', read: { code: 'worktree', changes: 'whole' }, changesFile: 'C:/x/changes.diff',
    changes: { kind: 'found', diff: long, stat: long, whole: true }, readDoc: () => long,
  });
  assert.ok(brief.length < 140_000, String(brief.length));
  assert.ok(brief.startsWith(BRIEF_HEAD.question));
  assert.ok(brief.endsWith('# 질문\n왜 이렇게 했나요?'));
  assert.match(brief, /C:\/x\/changes\.diff/);
  assert.match(brief, /생략/);
  for (const [title, max] of [['요청', 10_000], ['문서', 40_000], ['대화', 15_000], ['결정과 오류', 10_000], ['보고', 10_000], ['코드 변경', 25_000], ['앞선 질문과 답', 20_000]] as const) {
    const section = sectionOf(brief, title);
    assert.ok(section && section.length < max + 100, `${title} ${section?.length}`);
    assert.match(section, /생략/, title);
  }
  assert.match(sectionOf(brief, '대화')!, /앞의 47개 생략/);
});

function koreanRun(): FlowRun {
  const long = '가'.repeat(300_000);
  return finishedRun({
    instruction: long, chat: Array.from({ length: 50 }, (_, i) => said(i, long)),
    artifacts: [doc('chat'), doc('plan', { kind: 'plan' }), doc('implement'), ...['a', 'b', 'c'].map((id) => doc(id)), doc('report', { kind: 'report' })],
    decisions: Array.from({ length: 50 }, (_, at) => ({ nodeId: 'chat', visit: at, action: 'reject', comment: long, active: true, at })),
    questions: ['q1', 'q2', 'q3', 'q4'].map((text) => asked(text, { answer: long })),
  });
}
const KOREAN = {
  read: { code: 'worktree', changes: 'whole' }, changesFile: 'C:/x/changes.diff', readDoc: () => '가'.repeat(300_000),
  changes: { kind: 'found', diff: '가'.repeat(300_000), stat: '가'.repeat(300_000), whole: true },
} as const;

test('a limit in bytes holds for Korean text at full size in every section, and the question stays whole', () => {
  const free = briefOf(koreanRun(), KOREAN);
  assert.ok(Buffer.byteLength(free) > 350_000, String(Buffer.byteLength(free)));
  for (const text of ['왜요?', '나'.repeat(40_000)]) {
    const brief = briefOf(koreanRun(), { ...KOREAN, text, maxBytes: 170_000 });
    const size = Buffer.byteLength(brief);
    assert.ok(size <= 170_000 && size > 140_000, String(size));
    assert.ok(brief.startsWith(BRIEF_HEAD.question) && brief.endsWith(`\n\n# 질문\n${text}`));
    for (const title of ['요청', '문서', '대화', '결정과 오류', '보고', '코드 변경', '앞선 질문과 답']) {
      assert.match(sectionOf(brief, title) ?? '', /생략/, title);
    }
    assert.match(sectionOf(brief, '문서')!, /C:\/docs\/plan\.md/);
  }
  assert.equal(briefOf(koreanRun(), { ...KOREAN, maxBytes: 1_000_000 }), free);
});

test('documents give way first, and the other sections stay as they are while that is enough', () => {
  const run = finishedRun({ ...koreanRun(), instruction: '할 일', decisions: [] });
  const over = { readDoc: KOREAN.readDoc };
  const [free, brief] = [briefOf(run, over), briefOf(run, { ...over, maxBytes: 170_000 })];
  assert.ok(Buffer.byteLength(free) > 170_000 && Buffer.byteLength(brief) <= 170_000);
  const [before, after] = [free, brief].map((text) => sectionOf(text, '문서')!);
  assert.ok(after.length < before.length);
  assert.match(after, /^## /m);
  for (const title of ['대화', '보고', '앞선 질문과 답']) assert.equal(sectionOf(brief, title), sectionOf(free, title), title);
});

test('after a cleanup the brief says that the branch is gone and names the last commit', () => {
  const readable = (over: Partial<FlowRun>, about: Partial<Parameters<typeof questionBrief>[1]> = {}) =>
    sectionOf(briefOf(finishedRun({ branch: undefined, ...over }), { read: { code: 'repo', changes: 'whole' }, changes: { kind: 'found', diff: 'd', stat: 's', whole: true, last: 'c0ffee' }, ...about }), '읽을 수 있는 것')!;
  assert.match(readable({ lastCommit: 'abc123' }), /브랜치는 정리해서 없다.*마지막 커밋 abc123/);
  assert.match(readable({}), /브랜치는 정리해서 없다.*마지막 커밋 c0ffee/, 'cleaned up before the last commit was kept');
  const lost = readable({ lastCommit: 'abc123' }, { read: { code: 'repo', changes: 'lost' }, changes: { kind: 'lost' } });
  assert.match(lost, /브랜치는 정리해서 없다/);
  assert.doesNotMatch(lost, /abc123/);
  assert.doesNotMatch(readable({ worktree: 'C:/w', branch: 'flow/r1' }), /정리/);
  assert.doesNotMatch(readable({ baseCommit: undefined }, { changes: { kind: 'none' } }), /정리/, 'it never had a branch');
});

test('each earlier answer says what it could read', () => {
  const codes = ['worktree', 'repo', 'ai', 'gone'] as const;
  const run = finishedRun({ questions: codes.map((code) => asked(code, { answer: `${code} 답`, read: { code, changes: 'none' } })) });
  const lines = sectionOf(briefOf(run), '앞선 질문과 답')!.split('\n').filter((line) => line.startsWith('(이 답이 읽을 수 있던 것: '));
  assert.equal(lines.length, 4);
  for (const [at, what] of [/작업 폴더/, /저장소/, /기록만.*AI/, /기록만.*저장소/].entries()) assert.match(lines[at], what);
});

test('the brief says that a change needs a new run', () => {
  assert.match(BRIEF_HEAD.question, /다음 메시지에서도.*바꿀 수 없.*새 실행/);
});

test('later documents come first, and one that does not fit stays in the list', () => {
  const run = finishedRun({ artifacts: ['chat', 'plan', 'implement'].map((id) => doc(id)).concat(doc('chat', { id: 'prior-v1', kind: 'prior', file: 'C:/docs/prior.md' }), doc('plan', { version: 2, active: false, file: 'C:/docs/old.md' })) });
  const section = sectionOf(briefOf(run, { readDoc: ({ id }) => `${id} 본문 ${'x'.repeat(20_000)}` }), '문서')!;
  const at = ['implement-v1', 'plan-v1', 'chat-v1'].map((id) => section.indexOf(`${id} 본문`));
  assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], String(at));
  assert.ok(!section.includes('prior-v1 본문'));
  assert.match(section, /C:\/docs\/prior\.md.*본문 생략/);
  assert.match(section, /비활성\): C:\/docs\/old\.md/);
  const unfinished = finishedRun({ artifacts: ['1', '2', '3'].map((id) => doc('report', { id, file: `C:/docs/${id}.md` })) });
  unfinished.steps.implement.attempts = [call('a1', { report: 'x'.repeat(6_000) }), call('a2', { taskId: 'T1', report: 'x'.repeat(6_000) })];
  assert.match(sectionOf(briefOf(unfinished, { readDoc: () => 'x'.repeat(20_000) }), '문서')!, /^- 구현 .*본문 생략$/m);
});

test('an answered question is in the next brief, a failed one is not', () => {
  const run = finishedRun({ questions: [asked('첫 질문', { answer: '첫 답' }), asked('실패한 질문', { status: 'failed', error: '끊김' }), asked('멈춘 질문', { status: 'stopped' })] });
  const brief = briefOf(run);
  assert.match(sectionOf(brief, '앞선 질문과 답')!, /첫 질문[^]*첫 답/);
  assert.doesNotMatch(brief, /실패한 질문|멈춘 질문|끊김/);
});

test('a run cancelled while it was implementing brings the reports of its workers', () => {
  const run = finishedRun({ status: 'cancelled', artifacts: [doc('plan', { kind: 'plan', tasks: [{ id: 'T1', title: '첫 작업', body: '', done: '' }] })] });
  const step: StepState = emptyStep('implement', { status: 'cancelled', startedAt: 1, attempts: [call('a1', { taskId: 'T1', report: '통과 12, 실패 0' })] });
  run.steps.implement = step;
  const section = sectionOf(briefOf(run), '문서') ?? '';
  assert.match(briefOf(run), /# 구현 결과: 구현[^]*T1 첫 작업[^]*통과 12, 실패 0/);
  assert.match(section, /plan\.md/);
  run.artifacts.push(doc('implement'));
  assert.doesNotMatch(briefOf(run), /통과 12/);
});

test('a document that cannot be read keeps its line in the list', () => {
  const run = finishedRun({ artifacts: [doc('chat'), doc('plan')] });
  const brief = briefOf(run, { read: { code: 'repo', changes: 'none', docsMissing: 1 }, readDoc: ({ nodeId }) => (nodeId === 'plan' ? '계획 본문' : null) });
  const section = sectionOf(brief, '문서')!;
  assert.match(section, /C:\/docs\/chat\.md.*읽지 못함/);
  assert.match(section, /계획 본문/);
  assert.equal(section.match(/^## /gm)?.length, 1);
  assert.match(sectionOf(brief, '읽을 수 있는 것')!, /읽지 못한 문서: 1개/);
});

test('decisions and errors are told in order, each once and with who decided', () => {
  const run = finishedRun({
    decisions: [
      { nodeId: 'plan', visit: 1, action: 'reject', comment: '너무 큼', active: false, at: 30 },
      { nodeId: 'implement', visit: 2, action: 'retry', active: true, at: 41, by: 'conductor' },
      { nodeId: 'plan', visit: 0, action: 'review_reject', comment: '검토 지적', active: true, at: 50 },
    ],
    conductor: { log: [{ at: 40, nodeId: 'implement', taskId: 'T1', kind: 'failure', decision: 'retry', reason: '일시적인 오류', by: 'claude-m low', applied: 'auto' }] },
  });
  run.steps.implement.attempts = [call('a1', { taskId: 'T1', outcome: 'failed', error: '연결 끊김', endedAt: 35 }), call('a2')];
  const section = sectionOf(briefOf(run), '결정과 오류')!;
  assert.match(section, /사람[^\n]*반려[^\n]*너무 큼[^]*연결 끊김[^]*지휘자[^\n]*다시 시도[^\n]*일시적인 오류/);
  assert.equal(section.match(/다시 시도/g)?.length, 1);
  assert.doesNotMatch(section, /검토 지적/);
});

test('a small run has no empty sections and says what can be read', () => {
  const brief = briefOf(finishedRun(), { read: { code: 'gone', changes: 'lost' }, changes: { kind: 'lost' } });
  assert.deepEqual([...brief.matchAll(/^# (.*)$/gm)].map((m) => m[1]), ['읽을 수 있는 것', '실행', '요청', '질문']);
  assert.match(brief, /저장소를 읽을 수 없다\. 아래 기록만 보고 답한다\.\n이 실행의 코드 변경을 되살리지 못했다\./);
  assert.match(sectionOf(briefOf(finishedRun()), '읽을 수 있는 것')!, /\n이 실행에 저장된 코드 변경은 없다\.$/);
});
