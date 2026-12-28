// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { joinChanges, questionBrief, readChanges, readRepoChanges, shareChanges, type RepoMaterial, type RunChanges } from '../src/flow/question-brief.js';
import { BRIEF_HEAD } from '../src/flow/steps.js';
import type { ArtifactRecord, Attempt, FlowRun, RunQuestion, RunRepo, StepState } from '../src/flow/types.js';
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

const repoOf = (repoId: string, over: Partial<RunRepo> = {}): RunRepo => ({
  repoId, repoKey: `key-${repoId}`, repoPath: `C:/src/${repoId}`, state: 'ready', worktree: `C:/w/r1/${repoId}`, branch: 'flow/r1',
  baseCommit: `base-${repoId}`, confirmedHead: `head-${repoId}`, ...over,
});
const multiRun = (repos: RunRepo[], over: Partial<FlowRun> = {}) => finishedRun({ baseCommit: undefined, worktree: 'C:/w/r1', repos, ...over });
const found = (diff: string, stat = ' 1 file changed'): RunChanges => ({ kind: 'found', diff, stat, whole: true });

function material(repoId: string, over: Partial<RepoMaterial['read']>, changes: RunChanges): RepoMaterial {
  const read = { repoId, code: 'worktree', changes: changes.kind === 'found' ? 'whole' : changes.kind, ...over } as const;
  const source = read.code === 'gone' ? undefined : `C:/src/${repoId}`;
  return { read, changes, source, folder: read.code === 'worktree' ? `C:/w/r1/${repoId}` : source };
}
const multiBrief = (run: FlowRun, repos: RepoMaterial[], over: Partial<Parameters<typeof questionBrief>[1]> = {}) => briefOf(run, {
  read: { code: 'worktree', changes: 'cut', repos: repos.map(({ read }) => read) }, changes: joinChanges(repos), repos, ...over,
});

test('each repository is told with its own folder, commits and changes', () => {
  const run = multiRun([repoOf('api'), repoOf('web', { state: 'cleaned', worktree: undefined, branch: undefined, lastCommit: 'tip-web' }), repoOf('old'), repoOf('same')],
    { repoGroupName: '묶음' });
  const brief = multiBrief(run, [
    material('api', {}, found('api diff')), material('web', { code: 'repo', why: 'unread' }, { kind: 'lost' }),
    material('old', { code: 'gone', why: 'off_list' }, { kind: 'lost' }), material('same', {}, { kind: 'none' }),
  ], { changesFile: 'C:/x/changes.diff' });
  const [readable, about, changes] = ['읽을 수 있는 것', '실행', '코드 변경'].map((title) => sectionOf(brief, title)!);
  const [head, api, web, old, same] = readable.split(/\n(?=- )/);
  assert.match(head, /지금 폴더는 질문용 폴더라 코드가 없다[^]*적지 않은 저장소와 작업 폴더\(worktree\)는[^\n]*읽지 않는다/);
  assert.match(api, /^- api\n  - 읽을 폴더: C:\/w\/r1\/api \(이 실행의 작업 폴더[^]*전체가 있다/);
  assert.match(web, /읽을 폴더: C:\/src\/web \(원본 저장소[^]*되살리지 못했다: git[^]*정리해서 없다/);
  assert.doesNotMatch(web, /tip-web/);
  assert.match(old, /코드를 읽을 수 없다: 설정에서 제거됨[^]*되살리지 못했다: 설정에서 제거됨/);
  assert.match(same, /저장된 코드 변경은 없다/);
  assert.match(about, /저장소: 4개 \(묶음\)\n- api: 원본 C:\/src\/api · 기준 커밋 base-api · 마지막 커밋 head-api\n- web: .*마지막 커밋 tip-web\n- old: 기준 커밋 base-old/);
  assert.match(changes, /## 저장소: api\n[^]*api diff\n\n## 저장소: web\n\(되살리지 못함: git[^]*## 저장소: old\n\(되살리지 못함: 설정[^]*## 저장소: same\n\(변경 없음\)$/);
  assert.doesNotMatch(brief, /C:\/src\/old|C:\/w\/r1\/old|C:\/w\/r1(?!\/)/);
});

test('a worktree that could not be confirmed is not said to have given all of its changes', () => {
  const run = multiRun([repoOf('api'), repoOf('web')]);
  const brief = multiBrief(run, [
    material('api', { code: 'repo', why: 'worktree' }, found('api diff')), material('web', { code: 'repo', why: 'worktree' }, { kind: 'none' }),
  ]);
  const [, api, web] = sectionOf(brief, '읽을 수 있는 것')!.split(/\n(?=- )/);
  assert.match(api, /기록한 커밋까지만 있다[^]*그 커밋 뒤에 바뀐 것은 빠져 있을 수 있다/);
  assert.match(web, /기록한 커밋까지는 코드 변경이 없다[^]*그 커밋 뒤에/);
  assert.doesNotMatch(api + web, /전체가 있다|저장된 코드 변경은 없다/);
  assert.match(sectionOf(brief, '코드 변경')!, /## 저장소: web\n\(기록한 커밋까지는 변경 없음\)$/);
});

test('a long diff of one repository leaves the others theirs, in the file and in a brief with a limit in bytes', () => {
  const [big, small] = [found('가'.repeat(3_000_000), '나'.repeat(50_000)), found('작은 변경')];
  const shared = shareChanges([big, big, small]);
  assert.deepEqual(shared.map((c) => c.kind === 'found' && c.whole), [false, false, true]);
  const names = ['api', 'web', 'app', 'old'];
  const repos = [...shared.map((changes, i) => material(names[i], {}, changes)), material('old', { code: 'gone', why: 'moved' }, { kind: 'lost' })];
  const joined = joinChanges(repos);
  assert.ok(joined.kind === 'found' && !joined.whole && joined.diff.length < 2_001_000, 'the file has the size of one');
  assert.match(joined.diff, /^## 저장소: api\n가[^]*생략\)\n\n## 저장소: web\n가[^]*생략\)\n\n## 저장소: app\n작은 변경\n\n## 저장소: old\n\(되살리지/);

  const run = multiRun(names.map((id) => repoOf(id)), koreanRun());
  run.repos = names.map((id) => repoOf(id));
  const free = sectionOf(multiBrief(run, repos), '코드 변경')!;
  assert.ok(free.length < 25_500, String(free.length));
  for (const text of ['왜요?', '다'.repeat(40_000)]) {
    const brief = multiBrief(run, repos, { text, readDoc: KOREAN.readDoc, maxBytes: 170_000 });
    assert.ok(Buffer.byteLength(brief) <= 170_000);
    const section = sectionOf(brief, '코드 변경')!;
    assert.deepEqual([...section.matchAll(/^## 저장소: (.*)$/gm)].map((m) => m[1]), names);
    assert.match(section, /작은 변경/);
    assert.deepEqual([...sectionOf(brief, '읽을 수 있는 것')!.matchAll(/^- (.*)$/gm)].map((m) => m[1]), names);
  }
});

test('what a repository was left with is found without its worktree', async () => {
  const ranges: string[] = [];
  const ops: typeof realOps = {
    ...realOps,
    diffRange: async (_repo, from, to) => { ranges.push(`${from}..${to}`); return 'd'; },
    diffSince: async (_folder, from) => { ranges.push(from); return 'd'; },
    diffSummary: async () => ({ stat: 's', files: '' }),
  };
  const kinds = async (over: Partial<RunRepo>, at: Parameters<typeof readRepoChanges>[2] = { repo: 'C:/src/api' }) => (await readRepoChanges(ops, repoOf('api', over), at)).kind;
  assert.equal(await kinds({}, { worktree: 'C:/w', repo: 'C:/src/api' }), 'found');
  assert.equal(await kinds({ lastCommit: 'tip' }), 'found');
  assert.equal(await kinds({}), 'found', 'the last commit the hub recorded');
  assert.deepEqual(ranges, ['base-api', 'base-api..tip', 'base-api..head-api']);
  assert.equal(await kinds({ lastCommit: 'base-api' }, {}), 'none');
  assert.equal(await kinds({ state: 'planned', confirmedHead: 'base-api' }, {}), 'none');
  assert.equal(await kinds({ confirmedHead: 'base-api' }, {}), 'lost', 'its worktree may hold more');
  assert.equal(await kinds({ lastCommit: 'tip' }, {}), 'lost');
  assert.equal(ranges.length, 3);
});

test('an earlier answer about several repositories says what it could read of each', () => {
  const repos = [{ repoId: 'api', code: 'worktree', changes: 'whole' }, { repoId: 'app', code: 'worktree', changes: 'none' },
    { repoId: 'web', code: 'gone', changes: 'lost', why: 'moved' }] as const;
  const run = finishedRun({ questions: [asked('q', { answer: '답', read: { code: 'worktree', changes: 'cut', repos: [...repos] } })] });
  assert.match(sectionOf(briefOf(run), '앞선 질문과 답')!, /읽을 수 있던 것: api, app: 이 실행의 작업 폴더[^\n]* \/ web: 기록만[^\n]*되살리지 못함\)/);
});

test('changes a person had committed are told in words', () => {
  const run = finishedRun({ decisions: [{ nodeId: 'implement', visit: 1, action: 'commit_changes', active: true, at: 5 }] });
  assert.match(sectionOf(briefOf(run), '결정과 오류')!, /사람: 커밋하고 계속$/);
});

const PHOTOS = '# 붙인 사진\n사용자가 붙인 사진이다.\n\n## 요청: 할 일\n- 사진 1: C:/photos/r1/p1.png';
const OPENABLE = /저장소는 읽을 수 없지만 붙인 사진은 열 수 있다/;

test('the photos follow the request and stay when the brief is shortened', () => {
  const run = finishedRun({ artifacts: [doc('chat'), doc('plan')], chat: [said(2, '긴 말 '.repeat(500))] });
  const readDoc = () => '긴 문서 '.repeat(500);
  const full = briefOf(run, { photos: PHOTOS, readDoc });
  assert.deepEqual([...full.matchAll(/^# (.*)$/gm)].map((m) => m[1]).slice(2, 5), ['요청', '붙인 사진', '문서']);
  const short = briefOf(run, { photos: PHOTOS, readDoc, maxBytes: 1 });
  assert.ok(short.length < full.length && short.includes(`# 요청\n할 일\n\n${PHOTOS}\n\n# `), short);
  assert.equal(briefOf(run, { photos: '', readDoc }), briefOf(run, { readDoc }));
});

test('an AI that cannot read the repository is told that it can open the photos', () => {
  for (const [code, before] of [['ai', '파일을 읽을 수 없다. 아래 기록만 보고 답한다.'], ['gone', '저장소를 읽을 수 없다. 아래 기록만 보고 답한다.']] as const) {
    const over = { read: { code, changes: 'none' } } as const;
    const brief = briefOf(finishedRun(), { ...over, photos: PHOTOS, hasPhotoFiles: true });
    assert.match(brief, OPENABLE);
    assert.ok(!brief.includes(before), brief);
    assert.ok(briefOf(finishedRun(), over).includes(before));
    assert.doesNotMatch(briefOf(finishedRun(), over), OPENABLE);
    assert.ok(briefOf(finishedRun(), { ...over, photos: `${PHOTOS} (파일이 없음)` }).includes(before));
  }
  for (const code of ['worktree', 'repo'] as const) {
    assert.doesNotMatch(briefOf(finishedRun(), { read: { code, changes: 'none' }, photos: PHOTOS, hasPhotoFiles: true }), OPENABLE);
  }
});

test('over several repositories the run as a whole decides what is said about the photos', () => {
  const run = multiRun([repoOf('api'), repoOf('web')]);
  const head = (code: 'ai' | 'gone' | 'worktree', photos?: string, hasPhotoFiles = false) => {
    const repos = ['api', 'web'].map((id) => material(id, { code }, { kind: 'none' }));
    if (code === 'ai') for (const repo of repos) delete repo.folder;
    return sectionOf(multiBrief(run, repos, { read: { code, changes: 'none', repos: repos.map(({ read }) => read) }, photos, hasPhotoFiles }), '읽을 수 있는 것')!;
  };
  for (const code of ['ai', 'gone'] as const) {
    assert.match(head(code, PHOTOS, true), OPENABLE);
    assert.doesNotMatch(head(code), OPENABLE);
    assert.equal(head(code, `${PHOTOS} (파일이 없음)`), head(code));
  }
  assert.equal(head('worktree', PHOTOS, true), head('worktree'));
});

test('a message of photos only is not told as an empty one', () => {
  const photos = [{ id: 'p1', mimeType: 'image/png' as const, size: 1 }];
  const run = finishedRun({ chat: [{ ...said(2, ''), photos }] });
  assert.match(sectionOf(briefOf(run), '대화')!, /## 사용자 \(설계 대화\)\n\(사진만 보냄\)$/);
});
