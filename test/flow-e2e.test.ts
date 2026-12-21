// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import WebSocket from 'ws';
import type { AgentRequest } from '../src/flow/agents.js';
import type { FlowRun } from '../src/flow/types.js';
import { snapshotRepo } from '../src/flow/worktree.js';
import { dashboardCookieValue } from '../src/hub/auth.js';
import { HubServer } from '../src/hub/server.js';
import { CONFIG_FILE, FLOW_DIR } from '../src/shared/constants.js';
import type { FlowConfigInput } from '../src/shared/types.js';
import { ALL_CAPS, COMBOS, FakeAgent } from './helpers/flow-engine-fixture.js';

// 7980-7988 and 7960-7964 are taken by hub tests that run in parallel with this file.
const PORT = 7965;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'flow-e2e-token';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const COOKIE = { Cookie: `ca_session=${dashboardCookieValue(TOKEN)}` };
const RUNS = '/api/flows/runs';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
const changedFile = (taskId: string) => `${taskId.toLowerCase()}-change.txt`;
const taskOf = (brief: string) => /^# 작업 (T\d+):/m.exec(brief)?.[1];

function makeRepo(root: string, files: Record<string, string> = {}): string {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Flow e2e');
  git(repo, 'config', 'user.email', 'flow-e2e@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), text);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  // Local edits the run must leave alone.
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\nlocal edit\n');
  fs.writeFileSync(path.join(repo, 'local-notes.txt'), 'untracked\n');
  return repo;
}

// The fake reviewer passes and records what its input lacked or leaked, so a wrong diff scope shows up by name.
function reviewProblems(req: AgentRequest): { kind: string; problems: string[] } {
  const problems: string[] = [];
  const brief = req.brief;
  const sees = (taskId: string) => brief.includes(`+++ b/${changedFile(taskId)}`);
  if (brief.includes('# 작업별 리뷰')) {
    const own = taskOf(brief);
    if (!own) return { kind: 'task ?', problems: ['task id missing from the brief'] };
    const other = own === 'T1' ? 'T2' : 'T1';
    if (!sees(own)) problems.push(`${own} review lacks ${changedFile(own)}`);
    if (brief.includes(changedFile(other))) problems.push(`${own} review sees ${changedFile(other)}`);
    return { kind: `task ${own}`, problems };
  }
  for (const id of ['T1', 'T2']) if (!sees(id)) problems.push(`final review lacks ${changedFile(id)}`);
  const at = brief.indexOf('\n# 커밋\n');
  const section = at < 0 ? '' : brief.slice(at + '\n# 커밋\n'.length).split('\n\n# ')[0];
  const commits = section.split('\n').filter((line) => line.startsWith('- '));
  if (commits.length !== 2) problems.push(`final review lists ${commits.length} commits`);
  for (const id of ['T1', 'T2']) {
    if (!commits.some((line) => line.includes(`flow: ${id} `))) problems.push(`final review commit list lacks ${id}`);
  }
  return { kind: 'final', problems };
}

async function until<T>(read: () => T | Promise<T>, ready: (value: T) => unknown, what: string): Promise<T> {
  const end = Date.now() + 15_000;
  let value: T;
  do {
    value = await read();
    if (ready(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < end);
  assert.fail(`timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 2000)}`);
}

async function socket(t: TestContext, headers: Record<string, string>) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/dashboard`, { headers });
  t.after(() => ws.terminate());
  const inbox: any[] = [];
  ws.on('message', (data) => inbox.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  await until(() => inbox, (messages) => messages.some((m) => m.type === 'hub_info'), 'hub_info');
  return {
    decide(decision: object): Promise<{ ok: boolean; error?: string }> {
      const offset = inbox.length;
      ws.send(JSON.stringify({ type: 'flow_decision', ...decision }));
      return until(() => inbox.slice(offset).find((m) => m.type === 'flow_decision_result'), (m) => m !== undefined, 'flow_decision_result');
    },
  };
}

const post = (url: string, body: object = {}) => fetch(BASE + url, {
  method: 'POST', headers: { ...AUTH, Connection: 'close', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

async function detail(id: string): Promise<FlowRun> {
  const res = await fetch(`${BASE}${RUNS}/${id}`, { headers: { ...AUTH, Connection: 'close' } });
  assert.equal(res.status, 200);
  return ((await res.json()) as { run: FlowRun }).run;
}

test('sdd preset runs end to end over HTTP with a cookie-only approval, per-task commits and scoped reviews', async (t) => {
  assert.equal(os.homedir(), process.env.USERPROFILE);
  const root = fs.mkdtempSync(path.join(os.homedir(), 'flow-e2e-'));
  const repo = makeRepo(root);
  const docs = path.join(root, 'docs');
  fs.mkdirSync(docs);
  const flowDir = path.join(root, 'flows');
  const flow: FlowConfigInput = {
    enabled: true,
    combos: COMBOS.map((combo) => ({ ...combo })),
    repos: [{ id: 'repo', path: repo }],
    docDirs: [{ id: 'docs', path: docs }],
  };
  const hubConfig = { host: '127.0.0.1', port: PORT, token: TOKEN };
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ hub: hubConfig, flow }));

  const agent = new FakeAgent();
  const reviews: Array<{ kind: string; problems: string[] }> = [];
  agent.script = (req, role) => {
    if (role === 'implement') {
      const taskId = taskOf(req.brief);
      assert.ok(taskId, 'implementation brief names its task');
      fs.writeFileSync(path.join(req.cwd, changedFile(taskId)), `${taskId} change\n`);
    }
    if (role === 'review') reviews.push(reviewProblems(req));
    return undefined;
  };
  const hub = new HubServer({ hub: hubConfig, flow, notifications: { desktop: false, sound: false } }, {
    flow: {
      dir: flowDir, caps: ALL_CAPS, agent: agent.run,
      termination: { confirmEnded: async () => 'ended', endHandle: async () => {} },
      limits: async (ai, model) => ({ ai, model, limits: null, readAt: Date.now() }),
    },
    readGeminiLimits: async () => null,
  });
  let runId: string | undefined;
  t.after(async () => {
    await hub.stop();
    if (runId) fs.rmSync(path.join(FLOW_DIR, 'worktrees', runId), { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  await hub.start();
  const original = await snapshotRepo(repo);
  const bearer = await socket(t, AUTH);
  const cookie = await socket(t, COOKIE);

  const started = await post(RUNS, { defId: 'sdd', instruction: '두 작업으로 나눠 만든다', repoId: 'repo', docDirId: 'docs' });
  assert.equal(started.status, 201, await started.clone().text());
  const { id } = ((await started.json()) as { run: FlowRun }).run;
  runId = id;
  await until(() => detail(id), (r) => r.steps.chat?.pause?.kind === 'chat', 'chat pause');
  assert.equal((await post(`${RUNS}/${id}/chat/confirm`, { nodeId: 'chat' })).status, 200);

  const awaiting = await until(() => detail(id), (r) => r.steps.approve?.pause?.kind === 'approve', 'approval pause');
  assert.equal(awaiting.status, 'awaiting');
  const pause = awaiting.steps.approve.pause!;
  assert.equal(pause.kind, 'approve');
  if (pause.kind !== 'approve') return;
  assert.deepEqual(pause.tasks?.map((task) => task.id), ['T1', 'T2']);
  const decision = { runId: id, nodeId: 'approve', visit: pause.visit, action: 'approve', artifactVersion: pause.artifactVersion };

  const denied = await bearer.decide(decision);
  assert.equal(denied.ok, false);
  const still = await detail(id);
  assert.equal(still.rev, awaiting.rev);
  assert.equal(still.status, 'awaiting');
  assert.equal(still.steps.approve.pause?.kind, 'approve');
  assert.equal(agent.roles().includes('implement'), false);

  const approved = await cookie.decide(decision);
  assert.equal(approved.ok, true, approved.error);
  const done = await until(() => detail(id), (r) => !['running', 'awaiting'].includes(r.status) || (r.status === 'awaiting' && r.current !== 'approve'), 'run end');
  assert.equal(done.status, 'done', JSON.stringify(Object.values(done.steps).map((s) => [s.nodeId, s.status, s.pause])));

  assert.deepEqual(agent.roles(), ['summary', 'plan', 'implement', 'review', 'implement', 'review', 'review']);
  assert.deepEqual(reviews, [
    { kind: 'task T1', problems: [] },
    { kind: 'task T2', problems: [] },
    { kind: 'final', problems: [] },
  ]);

  assert.ok(done.baseCommit);
  assert.equal(git(repo, 'rev-list', '--count', `${done.baseCommit}..flow/${id}`).trim(), '2');
  assert.deepEqual(git(repo, 'log', '--reverse', '--format=%s', `${done.baseCommit}..flow/${id}`).trim().split('\n'),
    ['flow: T1 첫 작업', 'flow: T2 둘째 작업']);
  assert.equal(await snapshotRepo(repo), original);

  const files = fs.readdirSync(docs).sort();
  for (const stem of ['chat', 'plan', 'implement', 'final-review', 'report']) {
    assert.ok(files.includes(`${id}-${stem}-v1.md`), `${stem} artifact in ${files.join(', ')}`);
  }
  const report = fs.readFileSync(path.join(docs, `${id}-report-v1.md`), 'utf8');
  const commits = git(repo, 'log', '--reverse', '--format=%H %s', `${done.baseCommit}..flow/${id}`).trim().split('\n');
  assert.match(report, /^## 커밋 \(2\)$/m);
  for (const line of commits) {
    const [hash, ...subject] = line.split(' ');
    assert.ok(report.includes(`- ${hash.slice(0, 12)} ${subject.join(' ')}`), `report lists ${line}`);
  }
});

const PARALLEL_PLAN = [
  '# 계획',
  '### T1: 첫 작업',
  '첫 작업 본문',
  '완료 조건: 첫 작업이 끝남',
  '의존: 없음',
  '파일: t1.txt',
  '### T2: 둘째 작업',
  '둘째 작업 본문',
  '완료 조건: 둘째 작업이 끝남',
  '의존: 없음',
  '파일: t2.txt',
  '### T3: 셋째 작업',
  '셋째 작업 본문',
  '완료 조건: 셋째 작업이 끝남',
  '의존: T1, T2',
  '파일: t3.txt',
].join('\n');

const flowBranches = (repo: string) =>
  git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/flow/').split('\n').filter(Boolean).sort();

test('flow preset runs tasks at once on real git, merges them and reworks a conflict after a cookie-only decision', async (t) => {
  assert.equal(os.homedir(), process.env.USERPROFILE);
  const root = fs.mkdtempSync(path.join(os.homedir(), 'flow-e2e-'));
  const repo = makeRepo(root, { 'shared.txt': 'shared base\n' });
  const docs = path.join(root, 'docs');
  fs.mkdirSync(docs);
  const flowDir = path.join(root, 'flows');
  const flow: FlowConfigInput = {
    enabled: true,
    combos: COMBOS.map((combo) => ({ ...combo })),
    repos: [{ id: 'repo', path: repo }],
    docDirs: [{ id: 'docs', path: docs }],
  };
  const hubConfig = { host: '127.0.0.1', port: PORT, token: TOKEN };
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ hub: hubConfig, flow }));

  let runId: string | undefined;
  const implementing = new Set<string>();
  let together = false;
  let release!: () => void;
  const bothStarted = new Promise<void>((resolve) => { release = resolve; });
  const giveUp = setTimeout(() => release(), 10_000);
  t.after(() => clearTimeout(giveUp));
  const implementCalls: Record<string, number> = {};
  const taskReviews: Record<string, number> = {};
  let finalReviews = 0;
  const reworkBriefs: string[] = [];

  const agent = new FakeAgent();
  agent.script = async (req, role) => {
    if (role === 'plan') return { text: PARALLEL_PLAN };
    if (role === 'review') {
      const own = req.brief.includes('# 작업별 리뷰') ? taskOf(req.brief) : undefined;
      if (own) taskReviews[own] = (taskReviews[own] ?? 0) + 1;
      else finalReviews += 1;
      return undefined;
    }
    if (role !== 'implement') return undefined;
    const taskId = taskOf(req.brief);
    assert.ok(taskId, 'implementation brief names its task');
    implementCalls[taskId] = (implementCalls[taskId] ?? 0) + 1;
    const write = (name: string, text: string) => fs.writeFileSync(path.join(req.cwd, name), text);
    if (req.brief.includes('# 합치기 충돌 뒤 다시 하기')) {
      reworkBriefs.push(req.brief);
      write(`${taskId.toLowerCase()}.txt`, `${taskId} redone\n`);
      write('shared.txt', `${fs.readFileSync(path.join(req.cwd, 'shared.txt'), 'utf8')}${taskId} line\n`);
      return undefined;
    }
    if (taskId === 'T3') {
      write('t3.txt', 'T3 change\n');
      return undefined;
    }
    implementing.add(taskId);
    if (implementing.has('T1') && implementing.has('T2')) {
      together = true;
      release();
    }
    await bothStarted;
    // T2 finishes after T1 is merged, so T2 is the merge that conflicts.
    if (taskId === 'T2') await until(() => detail(runId!), (r) => r.steps.implement?.tasks?.T1?.status === 'merged', 'T1 merged');
    write(`${taskId.toLowerCase()}.txt`, `${taskId} change\n`);
    write('shared.txt', `${taskId} line\n`);
    implementing.delete(taskId);
    return undefined;
  };
  const hub = new HubServer({ hub: hubConfig, flow, notifications: { desktop: false, sound: false } }, {
    flow: {
      dir: flowDir, caps: ALL_CAPS, agent: agent.run,
      termination: { confirmEnded: async () => 'ended', endHandle: async () => {} },
      limits: async (ai, model) => ({ ai, model, limits: null, readAt: Date.now() }),
    },
    readGeminiLimits: async () => null,
  });
  t.after(async () => {
    await hub.stop();
    if (runId) {
      for (const name of [runId, `${runId}-T1`, `${runId}-T2`, `${runId}-T3`]) {
        fs.rmSync(path.join(FLOW_DIR, 'worktrees', name), { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
      }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  await hub.start();
  const original = await snapshotRepo(repo);
  const bearer = await socket(t, AUTH);
  const cookie = await socket(t, COOKIE);

  const started = await post(RUNS, { defId: 'flow', instruction: '세 작업을 동시에 만든다', repoId: 'repo', docDirId: 'docs' });
  assert.equal(started.status, 201, await started.clone().text());
  const { id } = ((await started.json()) as { run: FlowRun }).run;
  runId = id;
  await until(() => detail(id), (r) => r.steps.chat?.pause?.kind === 'chat', 'chat pause');
  assert.equal((await post(`${RUNS}/${id}/chat/confirm`, { nodeId: 'chat' })).status, 200);

  const awaiting = await until(() => detail(id), (r) => r.steps.approve?.pause?.kind === 'approve', 'approval pause');
  const approval = awaiting.steps.approve.pause!;
  if (approval.kind !== 'approve') return assert.fail('not an approval');
  assert.deepEqual(approval.tasks?.map((task) => [task.id, task.deps, task.files]),
    [['T1', [], ['t1.txt']], ['T2', [], ['t2.txt']], ['T3', ['T1', 'T2'], ['t3.txt']]]);
  const approved = await cookie.decide({ runId: id, nodeId: 'approve', visit: approval.visit, action: 'approve', artifactVersion: approval.artifactVersion });
  assert.equal(approved.ok, true, approved.error);

  const conflicted = await until(() => detail(id),
    (r) => r.steps.implement?.tasks?.T2?.pause?.kind === 'merge_conflict' || ['done', 'failed', 'aborted'].includes(r.status),
    'T2 merge conflict');
  const tasks = conflicted.steps.implement.tasks!;
  const conflict = tasks.T2.pause;
  if (conflict?.kind !== 'merge_conflict') return assert.fail(JSON.stringify(tasks));
  assert.equal(together, true, 'T1 and T2 were implemented at the same time');
  assert.deepEqual(conflict.files, ['shared.txt']);
  assert.equal(tasks.T1.status, 'merged');
  assert.equal(tasks.T3.status, 'queued');
  assert.equal(implementCalls.T3, undefined);
  assert.ok(conflicted.worktree);
  assert.equal(git(conflicted.worktree, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(fs.readFileSync(path.join(conflicted.worktree, 'shared.txt'), 'utf8'), 'T1 line\n');

  const rework = { runId: id, nodeId: 'implement', visit: conflict.visit, action: 'rework_task', taskId: 'T2' };
  const denied = await bearer.decide(rework);
  assert.equal(denied.ok, false);
  assert.equal((await detail(id)).steps.implement.tasks!.T2.pause?.kind, 'merge_conflict');
  const reworked = await cookie.decide(rework);
  assert.equal(reworked.ok, true, reworked.error);

  const done = await until(() => detail(id), (r) => !['running', 'awaiting'].includes(r.status), 'run end');
  assert.equal(done.status, 'done', JSON.stringify(Object.values(done.steps).map((s) => [s.nodeId, s.status, s.pause, s.tasks])));

  assert.equal(reworkBriefs.length, 1);
  assert.match(reworkBriefs[0], /shared\.txt/);
  assert.ok(reworkBriefs[0].includes(`flow/${id}-T2-r1`), reworkBriefs[0]);
  assert.deepEqual(implementCalls, { T1: 1, T2: 2, T3: 1 });
  assert.deepEqual(taskReviews, { T1: 1, T2: 2, T3: 1 });
  assert.equal(finalReviews, 1);
  assert.equal(agent.roles().at(-1), 'review');
  assert.deepEqual(done.steps.implement.tasks!.T2.keptBranches, [`flow/${id}-T2-r1`]);

  assert.ok(done.baseCommit);
  assert.deepEqual(git(repo, 'log', '--merges', '--reverse', '--format=%s', `${done.baseCommit}..flow/${id}`).trim().split('\n'),
    ['Merge T1: 첫 작업', 'Merge T2: 둘째 작업', 'Merge T3: 셋째 작업']);
  assert.equal(git(repo, 'show', `flow/${id}:shared.txt`), 'T1 line\nT2 line\n');
  assert.deepEqual(flowBranches(repo), [`flow/${id}`, `flow/${id}-T2-r1`]);
  for (const taskId of ['T1', 'T2', 'T3']) {
    assert.equal(fs.existsSync(path.join(FLOW_DIR, 'worktrees', `${id}-${taskId}`)), false, `${taskId} worktree folder`);
  }
  assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), new RegExp(`${id}-T`));
  assert.equal(await snapshotRepo(repo), original);
  assert.ok(fs.readdirSync(docs).includes(`${id}-report-v1.md`));

  assert.equal((await post(`${RUNS}/${id}/cleanup`)).status, 200);
  assert.deepEqual(flowBranches(repo), []);
  assert.equal(fs.existsSync(path.join(FLOW_DIR, 'worktrees', id)), false);
  assert.equal(await snapshotRepo(repo), original);
});
