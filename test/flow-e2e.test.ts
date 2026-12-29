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
import { runFlowCli } from '../src/flow-cli.js';
import { FlowPolicy } from '../src/flow/policy.js';
import { RunStore } from '../src/flow/run-store.js';
import type { Ai, FlowRun, StepNode } from '../src/flow/types.js';
import { snapshotRepo } from '../src/flow/worktree.js';
import { dashboardCookieValue } from '../src/hub/auth.js';
import { HubServer } from '../src/hub/server.js';
import { CONFIG_FILE, FLOW_DIR } from '../src/shared/constants.js';
import type { AppConfig, FlowConfigInput } from '../src/shared/types.js';
import { ALL_CAPS, COMBOS, FakeAgent, ticketOf } from './helpers/flow-engine-fixture.js';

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

async function until<T>(read: () => T | Promise<T>, ready: (value: T) => unknown, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  let value: T;
  do {
    value = await read();
    if (ready(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < end);
  const steps = (value as Partial<FlowRun> | undefined)?.steps;
  const seen = steps ? Object.values(steps).map((s) => [s.nodeId, s.status, s.pause]) : value;
  assert.fail(`timed out waiting for ${what}: ${JSON.stringify(seen)?.slice(0, 2000)}`);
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

  assert.deepEqual(agent.roles(), ['chat', 'summary', 'plan', 'implement', 'review', 'implement', 'review', 'review']);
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
    'T2 merge conflict', 60_000);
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

  const done = await until(() => detail(id), (r) => !['running', 'awaiting'].includes(r.status), 'run end', 60_000);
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

type HubFixture = { root: string; repo: string; docs: string; flowDir: string; flow: FlowConfigInput; hub: HubServer; runIds: string[] };

// One hub on real git with a fake agent; every worktree the runs made is removed afterwards.
async function startHub(t: TestContext, agent: FakeAgent, flowExtra: FlowConfigInput = {}): Promise<HubFixture> {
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
    ...flowExtra,
  };
  const hubConfig = { host: '127.0.0.1', port: PORT, token: TOKEN };
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ hub: hubConfig, flow }));
  const hub = new HubServer({ hub: hubConfig, flow, notifications: { desktop: false, sound: false } }, {
    flow: {
      dir: flowDir, caps: ALL_CAPS, agent: agent.run,
      termination: { confirmEnded: async () => 'ended', endHandle: async () => {} },
      limits: async (ai, model) => ({ ai, model, limits: null, readAt: Date.now() }),
    },
    readGeminiLimits: async () => null,
  });
  const fx: HubFixture = { root, repo, docs, flowDir, flow, hub, runIds: [] };
  t.after(async () => {
    await hub.stop();
    const prefixes = fx.runIds;
    const worktrees = path.join(FLOW_DIR, 'worktrees');
    for (const name of fs.existsSync(worktrees) ? fs.readdirSync(worktrees) : []) {
      if (prefixes.some((id) => name === id || name.startsWith(`${id}-`))) {
        fs.rmSync(path.join(worktrees, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
      }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  await hub.start();
  return fx;
}

async function saveDefinition(definition: { name: string; nodes: StepNode[]; edges: FlowRun['definition']['edges']; conductor?: object }): Promise<string> {
  const listed = await fetch(`${BASE}/api/flows/definitions`, { headers: { ...AUTH, Connection: 'close' } });
  assert.equal(listed.status, 200);
  const { hash } = (await listed.json()) as { hash: string };
  const saved = await post('/api/flows/definitions', { ...definition, baseHash: hash });
  assert.equal(saved.status, 201, await saved.clone().text());
  return ((await saved.json()) as { id: string }).id;
}

async function startRun(fx: HubFixture, defId: string, instruction: string): Promise<string> {
  const started = await post(RUNS, { defId, instruction, repoId: 'repo', docDirId: 'docs' });
  assert.equal(started.status, 201, await started.clone().text());
  const { id } = ((await started.json()) as { run: FlowRun }).run;
  fx.runIds.push(id);
  return id;
}

const TIERED_PLAN = [
  '# 계획',
  '### T1: 첫 작업',
  '첫 작업 본문',
  '완료 조건: 첫 작업이 끝남',
  '의존: 없음',
  '파일: t1.txt, t1-extra.txt',
  '### T2: 둘째 작업',
  '둘째 작업 본문',
  '완료 조건: 둘째 작업이 끝남',
  '의존: 없음',
  '파일: t2.txt',
].join('\n');

const node = (id: string, kind: StepNode['kind'], x: number, over: Partial<StepNode> = {}): StepNode => ({ id, kind, label: id, x, y: 0, ...over });

test('a flow with a conductor, tiers, two reviewers and a helper question runs on real git', async (t) => {
  const question = '버튼 색은 무엇으로 하나요?\n표 머리글도 알려 주세요.';
  const answer = '버튼은 파란색, 머리글은 굵게';
  const helperCalls: AgentRequest[] = [];
  const asked: Array<{ code: number; out: string[]; err: string[] }> = [];
  const fixBriefs: AgentRequest[] = [];
  let rejected = false;
  let fx!: HubFixture;

  const agent = new FakeAgent();
  agent.script = async (req, role) => {
    if (role === 'plan') return { text: TIERED_PLAN };
    if (role === 'helper') {
      helperCalls.push(req);
      return { text: answer };
    }
    if (role === 'conductor' && req.brief.includes('# 물음: 리뷰 지적 판정')) {
      return { text: JSON.stringify({ rulings: [
        { id: 'F1', action: 'fix', reason: '고칠 만함', dupOf: '' },
        { id: 'F2', action: 'ask', reason: '사람이 볼 것', dupOf: '' },
      ], summary: '하나는 고치고 하나는 묻는다' }) };
    }
    if (role === 'review') {
      if (rejected || req.ai !== 'gemini' || !req.brief.includes('# 작업별 리뷰') || taskOf(req.brief) !== 'T2') return undefined;
      rejected = true;
      return { structured: { verdict: 'reject', findings: [
        { severity: 'important', title: '이름이 어긋남', detail: '함수 이름을 고쳐라', file: 't2.txt' },
        { severity: 'minor', title: '말투', detail: '문구를 다듬을지 정할 것', file: null },
      ] } };
    }
    if (role === 'fix') {
      fixBriefs.push(req);
      fs.writeFileSync(path.join(req.cwd, 't2.txt'), 'T2 fixed\n');
      return undefined;
    }
    if (role !== 'implement') return undefined;
    const taskId = taskOf(req.brief);
    assert.ok(taskId, 'implementation brief names its task');
    fs.writeFileSync(path.join(req.cwd, `${taskId.toLowerCase()}.txt`), `${taskId} change\n`);
    if (taskId !== 'T1') return undefined;
    fs.writeFileSync(path.join(req.cwd, 't1-extra.txt'), 'T1 extra\n');
    const ticket = ticketOf(req);
    assert.ok(ticket, 'implementation brief carries an ask ticket');
    const file = path.join(fx.root, 'question.md');
    fs.writeFileSync(file, `\uFEFF${question}`, 'utf8');
    const out: string[] = [];
    const err: string[] = [];
    const config: AppConfig = {
      hub: { host: '127.0.0.1', port: PORT, token: TOKEN },
      notifications: { desktop: false, sound: false }, webhooks: [], flow: fx.flow,
    };
    const code = await runFlowCli(['ask', '--ticket', ticket, '--helper', 'design', '--brief', file], {
      config, env: {}, hubFetch: fetch,
      store: new RunStore(path.join(fx.flowDir, 'runs')),
      policy: new FlowPolicy(fx.flow),
      readFile: (name: string) => fs.readFileSync(name, 'utf8'),
      readStdin: async () => '',
      out: (s: string) => { out.push(s); },
      err: (s: string) => { err.push(s); },
    });
    asked.push({ code, out, err });
    return undefined;
  };
  fx = await startHub(t, agent);
  const original = await snapshotRepo(fx.repo);
  const cookie = await socket(t, COOKIE);

  const defId = await saveDefinition({
    name: '지휘자 흐름',
    nodes: [
      node('chat', 'chat', 0, { roles: [{ ai: 'claude' }] }),
      node('plan', 'write', 100, { roles: [{ ai: 'claude' }], write: { plan: true } }),
      node('approve', 'approve', 200, { approve: { reworkTo: 'plan' } }),
      node('implement', 'implement', 300, {
        roles: [{ ai: 'claude' }],
        implement: {
          mode: 'parallel', maxParallel: 2,
          tiers: {
            order: ['상', '하'], rules: [{ tier: '상', when: [[{ kind: 'files', op: 'gte', value: 2 }]] }], rest: '하',
            roles: { 상: [{ ai: 'codex' }], 하: [{ ai: 'claude' }] },
          },
          taskReview: { reviewers: [[{ ai: 'codex' }], [{ ai: 'gemini' }]] },
          askable: [{ name: 'design', roles: [{ ai: 'gemini' }], about: '화면 디자인' }],
        },
      }),
      node('final-review', 'review', 400, { roles: [{ ai: 'codex' }], review: { reworkTo: 'implement' } }),
      node('report', 'report', 500),
    ],
    edges: [
      { from: 'chat', to: 'plan', kind: 'next' },
      { from: 'plan', to: 'approve', kind: 'next' },
      { from: 'approve', to: 'implement', kind: 'next' },
      { from: 'implement', to: 'final-review', kind: 'next' },
      { from: 'final-review', to: 'report', kind: 'next' },
      { from: 'approve', to: 'plan', kind: 'reject' },
      { from: 'final-review', to: 'implement', kind: 'reject' },
    ],
    conductor: { roles: [{ ai: 'claude' }] },
  });

  const id = await startRun(fx, defId, '두 작업을 등급별로 만든다');
  await until(() => detail(id), (r) => r.steps.chat?.pause?.kind === 'chat', 'chat pause');
  assert.equal((await post(`${RUNS}/${id}/chat/confirm`, { nodeId: 'chat' })).status, 200);
  const awaiting = await until(() => detail(id), (r) => r.steps.approve?.pause?.kind === 'approve', 'approval pause');
  const approval = awaiting.steps.approve.pause!;
  if (approval.kind !== 'approve') return assert.fail('not an approval');
  const approved = await cookie.decide({ runId: id, nodeId: 'approve', visit: approval.visit, action: 'approve', artifactVersion: approval.artifactVersion });
  assert.equal(approved.ok, true, approved.error);

  const asking = await until(() => detail(id),
    (r) => r.steps.implement?.tasks?.T2?.pause?.kind === 'conductor_ask' || ['done', 'failed', 'aborted'].includes(r.status),
    'T2 conductor_ask');
  const tasks = asking.steps.implement.tasks!;
  const pause = tasks.T2.pause;
  if (pause?.kind !== 'conductor_ask') return assert.fail(JSON.stringify(tasks));
  assert.equal(tasks.T1.pause, undefined);
  assert.equal(asking.steps.implement.pause, undefined);
  assert.deepEqual(pause.findings.map((f) => [f.id, f.title]), [['F1', '이름이 어긋남'], ['F2', '말투']]);
  assert.deepEqual(pause.rulings.map((r) => [r.id, r.action]), [['F1', 'fix'], ['F2', 'ask']]);
  assert.equal(fixBriefs.length, 0);

  const ruled = await cookie.decide({
    runId: id, nodeId: 'implement', visit: pause.visit, action: 'rule_findings', rulings: { F1: 'fix', F2: 'keep' }, taskId: 'T2',
  });
  assert.equal(ruled.ok, true, ruled.error);
  const done = await until(() => detail(id), (r) => !['running', 'awaiting'].includes(r.status), 'run end');
  assert.equal(done.status, 'done', JSON.stringify(Object.values(done.steps).map((s) => [s.nodeId, s.status, s.pause, s.tasks])));

  const step = done.steps.implement;
  assert.deepEqual(step.taskTiers, { T1: { tier: '상', by: 'rule' }, T2: { tier: '하', by: 'rule' } });
  const builds = step.attempts.filter((a) => a.role === 'implement');
  assert.deepEqual(builds.map((a) => [a.taskId, a.tier, a.ai]).sort(), [['T1', '상', 'codex'], ['T2', '하', 'claude']]);
  const reviewers = step.attempts.filter((a) => a.role === 'review' && a.taskId === 'T1');
  assert.deepEqual(reviewers.map((a) => [a.reviewer, a.ai]).sort(), [[0, 'codex'], [1, 'gemini']]);

  assert.deepEqual(asked, [{ code: 0, out: [answer], err: [] }]);
  assert.equal(helperCalls.length, 1);
  assert.ok(helperCalls[0].brief.includes(question), helperCalls[0].brief);
  assert.equal(helperCalls[0].brief.includes('\uFEFF'), false);
  assert.equal(helperCalls[0].ai, 'gemini');
  const helper = step.attempts.filter((a) => a.role === 'helper');
  const t1Build = builds.find((a) => a.taskId === 'T1')!;
  assert.deepEqual(helper.map((a) => [a.parent, a.taskId, a.side, a.outcome]), [[t1Build.id, 'T1', true, 'completed']]);

  assert.equal(fixBriefs.length, 1);
  assert.match(fixBriefs[0].brief, /- F1 \[important\] 이름이 어긋남/);
  assert.doesNotMatch(fixBriefs[0].brief, /말투/);
  assert.deepEqual(step.taskRework.T2, { count: 1, extra: 0 });
  assert.deepEqual(done.decisions.filter((d) => d.taskId).map((d) => [d.action, d.taskId, d.rulings]),
    [['rule_findings', 'T2', { F1: 'fix', F2: 'keep' }]]);

  const log = done.conductor?.log ?? [];
  assert.deepEqual(log.filter((e) => e.kind === 'brief').map((e) => e.taskId).sort(), ['T1', 'T2']);
  assert.deepEqual(log.filter((e) => e.kind === 'findings').map((e) => [e.taskId, e.decision, e.applied]), [
    ['T2', '고침 1 · 둠 0 · 사람에게 1', 'auto'],
    ['T2', '고침 1 · 둠 1', 'person'],
  ]);
  assert.equal(log.some((e) => e.kind === 'ask'), false);

  assert.ok(done.baseCommit);
  const merges = git(fx.repo, 'log', '--merges', '--format=%s', `${done.baseCommit}..flow/${id}`).trim().split('\n').sort();
  assert.deepEqual(merges, ['Merge T1: 첫 작업', 'Merge T2: 둘째 작업']);
  assert.equal(git(fx.repo, 'show', `flow/${id}:t2.txt`), 'T2 fixed\n');
  assert.equal(git(fx.repo, 'show', `flow/${id}:t1-extra.txt`), 'T1 extra\n');
  assert.equal(await snapshotRepo(fx.repo), original);
  assert.ok(fs.readdirSync(fx.docs).includes(`${id}-report-v1.md`));
});

test('a loop flow runs a real check command until it passes', async (t) => {
  let rounds = 0;
  const agent = new FakeAgent();
  agent.script = (req, role) => {
    if (role !== 'loop') return undefined;
    rounds += 1;
    fs.writeFileSync(path.join(req.cwd, rounds === 1 ? 'step1.txt' : 'done.txt'), `round ${rounds}\n`);
    return undefined;
  };
  const fx = await startHub(t, agent, {
    commands: [{
      id: 'check', label: '완료 파일 확인', cwd: 'worktree', needsApprove: false,
      run: [process.execPath, '-e', "process.exit(require('fs').existsSync('done.txt') ? 0 : 1)"],
    }],
  });
  const original = await snapshotRepo(fx.repo);
  const defId = await saveDefinition({
    name: '반복 흐름',
    nodes: [
      node('loop', 'implement', 0, {
        roles: [{ ai: 'claude' }],
        implement: { mode: 'loop', loop: { goal: { text: 'done.txt를 만든다' }, command: 'check', maxRounds: 5 } },
      }),
      node('report', 'report', 100),
    ],
    edges: [{ from: 'loop', to: 'report', kind: 'next' }],
  });

  const id = await startRun(fx, defId, '확인 명령이 통과할 때까지 반복한다');
  const done = await until(() => detail(id), (r) => !['running', 'awaiting'].includes(r.status), 'run end');
  assert.equal(done.status, 'done', JSON.stringify(Object.values(done.steps).map((s) => [s.nodeId, s.status, s.pause, s.loop])));

  const loop = done.steps.loop.loop!;
  assert.deepEqual(loop.rounds.map((r) => [r.no, r.check?.ok, r.check?.code, r.outcome]), [
    [1, false, 1, 'not_yet'],
    [2, true, 0, 'achieved'],
  ]);
  assert.equal(rounds, 2);
  const progress = fs.readFileSync(path.join(fx.flowDir, 'loop', id, 'loop-loop.md'), 'utf8');
  assert.deepEqual(progress.match(/^## 바퀴 \d+$/gm), ['## 바퀴 1', '## 바퀴 2']);
  assert.match(progress, /## 바퀴 1\n- 커밋: [0-9a-f]+\n- 확인 명령: 실패\(코드 1\)/);
  assert.match(progress, /## 바퀴 2\n- 커밋: [0-9a-f]+\n- 확인 명령: 통과/);

  assert.ok(done.baseCommit);
  assert.deepEqual(git(fx.repo, 'log', '--reverse', '--format=%s', `${done.baseCommit}..flow/${id}`).trim().split('\n'),
    ['flow: loop round 1', 'flow: loop round 2']);
  assert.equal(git(fx.repo, 'show', `flow/${id}:done.txt`), 'round 2\n');
  assert.equal(await snapshotRepo(fx.repo), original);
});

const REVIEWED_PLAN = (note: string) => [
  '# 계획',
  note,
  '### T1: 첫 작업',
  '첫 작업 본문',
  '완료 조건: 첫 작업이 끝남',
  '의존: 없음',
  '파일: t1.txt',
  '### T2: 둘째 작업',
  '둘째 작업 본문',
  '완료 조건: 둘째 작업이 끝남',
  '의존: 없음',
  '파일: t2.txt, t2-extra.txt',
  '### T3: 셋째 작업',
  '셋째 작업 본문',
  '완료 조건: 셋째 작업이 끝남',
  '의존: T1, T2',
  '파일: t3.txt',
].join('\n');

const combo = (ai: Ai, model: string, effort: string) => ({ ai, model, effort });
const HAIKU = combo('claude', 'haiku', 'medium');
const SONNET = combo('claude', 'sonnet', 'high');
const OPUS_MEDIUM = combo('claude', 'opus', 'medium');
const OPUS_HIGH = combo('claude', 'opus', 'high');
const OPUS_XHIGH = combo('claude', 'opus', 'xhigh');
const TERRA = combo('codex', 'gpt-6.1-terra', 'medium');
const SOL_MEDIUM = combo('codex', 'gpt-6.2-sol', 'medium');
const SOL_HIGH = combo('codex', 'gpt-6.2-sol', 'high');
const SOL_XHIGH = combo('codex', 'gpt-6.2-sol', 'xhigh');
const ASTRA = combo('codex', 'gpt-6.3-astra', 'high');
const NEON_MEDIUM = combo('gemini', 'gemini-4-neon-medium', 'medium');
const NEON_HIGH = combo('gemini', 'gemini-4-neon-high', 'high');
const NEON_XHIGH = combo('gemini', 'gemini-4-neon-xhigh', 'xhigh');
const HELIUM_MEDIUM = combo('gemini', 'gemini-3.8-helium-medium', 'medium');
const HELIUM_HIGH = combo('gemini', 'gemini-3.8-helium-high', 'high');
const LOW_TIER = [HAIKU, HELIUM_MEDIUM, TERRA];

test('a design and a plan are reviewed before anything is built', async (t) => {
  const planBriefs: string[] = [];
  const openings: string[] = [];
  const finalBriefs: string[] = [];
  let planReviews = 0;

  const agent = new FakeAgent();
  agent.script = (req, role) => {
    if (role === 'chat') openings.push(req.brief);
    if (role === 'plan') {
      planBriefs.push(req.brief);
      return { text: REVIEWED_PLAN(`계획 ${planBriefs.length}판`) };
    }
    if (role === 'conductor' && req.brief.includes('# 물음: 리뷰 지적 판정')) {
      return { text: JSON.stringify({ rulings: [{ id: 'F1', action: 'fix', reason: '계획에 넣는다', dupOf: '' }], summary: '하나를 고친다' }) };
    }
    if (role === 'review') {
      if (req.brief.includes('# 최종 리뷰')) finalBriefs.push(req.brief);
      const design = req.ai === 'codex' && req.model === ASTRA.model && !req.brief.includes('# 최종 리뷰');
      const firstPlan = req.ai === 'codex' && req.effort === SOL_XHIGH.effort && ++planReviews === 1;
      const title = design ? '설계에 빠진 것' : firstPlan ? '계획에 빠진 것' : null;
      if (title) {
        const json = { verdict: 'reject', findings: [{ severity: 'important', title, detail: '적어야 한다', file: null }] };
        return { text: JSON.stringify(json), structured: json };
      }
      return undefined;
    }
    if (role === 'implement') {
      const taskId = taskOf(req.brief);
      assert.ok(taskId, 'implementation brief names its task');
      fs.writeFileSync(path.join(req.cwd, `${taskId.toLowerCase()}.txt`), `${taskId} change\n`);
    }
    return undefined;
  };
  const fx = await startHub(t, agent, {
    combos: [
      HAIKU, SONNET, OPUS_MEDIUM, OPUS_HIGH, OPUS_XHIGH, TERRA, SOL_MEDIUM, SOL_HIGH, SOL_XHIGH, ASTRA,
      NEON_MEDIUM, NEON_HIGH, NEON_XHIGH, HELIUM_MEDIUM, HELIUM_HIGH,
    ],
  });
  const original = await snapshotRepo(fx.repo);
  const cookie = await socket(t, COOKIE);

  const step = (id: string, kind: StepNode['kind'], phase: string, x: number, over: Partial<StepNode> = {}) =>
    node(id, kind, x, { phase, ...over });
  const defId = await saveDefinition({
    name: '내 작업 방식',
    nodes: [
      step('design-draft', 'chat', '설계', 0, { roles: [NEON_XHIGH], chat: { aiStarts: true } }),
      step('design-check', 'review', '설계', 100, { roles: [ASTRA], review: { target: 'artifact' } }),
      step('design-confirm', 'chat', '설계', 200, { roles: [NEON_HIGH], chat: { aiStarts: true } }),
      step('plan', 'write', '계획', 300, { roles: [OPUS_XHIGH], write: { plan: true } }),
      step('plan-check', 'review', '계획', 400, { roles: [SOL_XHIGH], review: { target: 'artifact', reworkTo: 'plan', maxRework: 2 } }),
      step('approve', 'approve', '계획', 500, { approve: { reworkTo: 'plan' } }),
      step('implement', 'implement', '구현', 600, {
        roles: [SONNET],
        implement: {
          mode: 'parallel', maxParallel: 3,
          tiers: {
            order: ['상', '중', '하'],
            rules: [
              { tier: '상', when: [[{ kind: 'files', op: 'gte', value: 3 }], [{ kind: 'deps', op: 'gte', value: 2 }]] },
              { tier: '하', when: [[{ kind: 'files', op: 'eq', value: 1 }, { kind: 'deps', op: 'eq', value: 0 }]] },
            ],
            rest: '중',
            roles: { 상: [OPUS_HIGH, SOL_HIGH, NEON_HIGH], 중: [SONNET, OPUS_MEDIUM, SOL_MEDIUM, HELIUM_HIGH], 하: LOW_TIER },
          },
          taskReview: {
            reviewers: [[OPUS_HIGH], [SOL_HIGH]], maxRework: 5,
            fixRounds: [{ upTo: 3, by: 'same' }, { upTo: 5, by: LOW_TIER }],
            recheck: [OPUS_MEDIUM, SONNET],
          },
        },
      }),
      step('final-review', 'review', '구현', 700, {
        roles: [OPUS_HIGH],
        review: { target: 'diff', reworkTo: 'implement', maxRework: 2, more: [[NEON_HIGH], [SOL_HIGH], [ASTRA]] },
      }),
    ],
    edges: [
      { from: 'design-draft', to: 'design-check', kind: 'next' },
      { from: 'design-check', to: 'design-confirm', kind: 'next' },
      { from: 'design-confirm', to: 'plan', kind: 'next' },
      { from: 'plan', to: 'plan-check', kind: 'next' },
      { from: 'plan-check', to: 'approve', kind: 'next' },
      { from: 'approve', to: 'implement', kind: 'next' },
      { from: 'implement', to: 'final-review', kind: 'next' },
      { from: 'plan-check', to: 'plan', kind: 'reject' },
      { from: 'approve', to: 'plan', kind: 'reject' },
      { from: 'final-review', to: 'implement', kind: 'reject' },
    ],
    conductor: { roles: [NEON_MEDIUM], autoProceed: true },
  });

  const id = await startRun(fx, defId, '설계와 계획을 검토하며 만든다');
  // Every step runs real git, which is slow while the other test files run beside this one.
  const wait = (ready: (run: FlowRun) => unknown, what: string) => until(() => detail(id), ready, what, 60_000);
  for (const nodeId of ['design-draft', 'design-confirm']) {
    await wait((r) => r.steps[nodeId]?.pause?.kind === 'chat', `${nodeId} pause`);
    assert.equal((await post(`${RUNS}/${id}/chat/confirm`, { nodeId })).status, 200);
  }

  const awaiting = await wait((r) => r.steps.approve?.pause?.kind === 'approve' || ['done', 'failed', 'aborted'].includes(r.status), 'approval pause');
  const pause = awaiting.steps.approve.pause;
  if (pause?.kind !== 'approve') return assert.fail(JSON.stringify(Object.values(awaiting.steps).map((s) => [s.nodeId, s.status, s.pause])));
  assert.deepEqual(agent.roles(), ['chat', 'summary', 'review', 'chat', 'summary', 'plan', 'review', 'conductor', 'plan', 'review']);
  assert.equal(agent.calls.filter((c) => c.writes).length, 0);

  assert.equal(openings.length, 2);
  assert.match(openings[1], /설계에 빠진 것/);
  assert.match(planBriefs[1], /계획에 빠진 것/);
  const documents = (nodeId: string) => awaiting.artifacts.filter((a) => a.nodeId === nodeId);
  assert.deepEqual(documents('plan').map((a) => [a.version, a.active]), [[1, false], [2, true]]);
  assert.deepEqual([pause.artifactId, pause.artifactVersion], [documents('plan')[1].id, 2]);
  assert.deepEqual(documents('plan-check').map((a) => [a.version, a.review?.verdict]), [[1, 'reject'], [2, 'pass']]);
  assert.deepEqual(pause.reviews, [documents('plan-check')[1].id]);
  assert.equal(await snapshotRepo(fx.repo), original);

  const approved = await cookie.decide({ runId: id, nodeId: 'approve', visit: pause.visit, action: 'approve', artifactVersion: pause.artifactVersion });
  assert.equal(approved.ok, true, approved.error);
  const done = await wait((r) => !['running', 'awaiting'].includes(r.status), 'run end');
  assert.equal(done.status, 'done', JSON.stringify(Object.values(done.steps).map((s) => [s.nodeId, s.status, s.pause, s.tasks])));

  const builds = done.steps.implement.attempts.filter((a) => a.role === 'implement');
  assert.deepEqual(builds.map((a) => [a.taskId, a.tier, a.model, a.effort]).sort(), [
    ['T1', '하', 'haiku', 'medium'], ['T2', '중', 'sonnet', 'high'], ['T3', '상', 'opus', 'high'],
  ]);
  const final = done.steps['final-review'].attempts.filter((a) => a.role === 'review');
  assert.deepEqual(final.map((a) => [a.reviewer, a.model, a.effort]).sort(), [
    [0, 'opus', 'high'], [1, 'gemini-4-neon-high', 'high'], [2, 'gpt-6.2-sol', 'high'], [3, 'gpt-6.3-astra', 'high'],
  ]);
  assert.equal(finalBriefs.length, 4);
  for (const file of ['t1.txt', 't2.txt', 't3.txt']) assert.ok(finalBriefs[0].includes(`+++ b/${file}`), `final review lacks ${file}`);
  assert.deepEqual(done.chat.map((m) => [m.nodeId, m.role]), [['design-draft', 'ai'], ['design-confirm', 'ai']]);
  assert.deepEqual((done.conductor?.log ?? []).filter((e) => e.kind === 'findings').map((e) => [e.nodeId, e.decision, e.applied]),
    [['plan-check', '고침 1 · 둠 0 · 사람에게 0', 'auto']]);
  assert.equal(await snapshotRepo(fx.repo), original);
});
