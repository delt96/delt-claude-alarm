// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import type { AgentRequest } from '../src/flow/agents.js';
import type { FlowCard } from '../src/flow/card.js';
import type { FlowDefinition, FlowRun, Pause, RunRepo, TaskPause } from '../src/flow/types.js';
import { repositoryKey, runLocation, snapshotRepo, taskLocation, tasksFolder } from '../src/flow/worktree.js';
import { dashboardCookieValue } from '../src/hub/auth.js';
import { HubServer } from '../src/hub/server.js';
import { CONFIG_FILE, FLOW_DIR } from '../src/shared/constants.js';
import { ALL_CAPS, COMBOS, deferred, FakeAgent, linearDef, PLAN_TEXT, type Role } from './helpers/flow-engine-fixture.js';
import { commitFile, git, makeRepo } from './helpers/flow-multi-fixture.js';

const PORT = 7951;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'flow-multi-e2e-token';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const COOKIE = { Cookie: `ca_session=${dashboardCookieValue(TOKEN)}` };
const RUNS = '/api/flows/runs';
const ALL = ['backend', 'frontend', 'portal'];
const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const WAIT_MS = 60_000;

const lines = (text: string) => text.split('\n').filter(Boolean);
const put = (folder: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  fs.writeFileSync(path.join(folder, file), text);
};
const read = (folder: string, file: string) => fs.readFileSync(path.join(folder, file), 'utf8');
const taskOf = (req: AgentRequest) => /^# 작업 (T\d+):/m.exec(req.brief)?.[1];
/** The run worktree of another repository, as the brief of a task names it */
const worktreeIn = (req: AgentRequest, repoId: string) => new RegExp(`^- ${repoId}: (.+?)(?: \\(.*\\))?$`, 'm').exec(req.brief)![1];
const sections = (text: string) => Object.fromEntries(text.split(/^## 저장소: /m).slice(1).map((part) => [part.split('\n')[0], part]));
const branchesOf = (repo: string) => lines(git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/flow/'));
const worktreesOf = (repo: string) => lines(git(repo, 'worktree', 'list', '--porcelain')).filter((line) => line.startsWith('worktree ')).length - 1;
const planOf = (specs: Array<[repo: string, deps?: string]>) => ['# 계획', ...specs.flatMap(([repo, deps = '없음'], i) => [
  `### T${i + 1}: 작업 ${i + 1}`, `본문 ${i + 1}`, `저장소: ${repo}`, `의존: ${deps}`, '파일: src/api.txt', '완료 조건: 끝남',
])].join('\n');

async function until<T>(get: () => T | Promise<T>, ready: (value: T) => unknown, what: string): Promise<T> {
  const end = Date.now() + WAIT_MS;
  let value: T;
  do {
    value = await get();
    if (ready(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < end);
  const steps = (value as Partial<FlowRun> | undefined)?.steps;
  const seen = steps ? Object.values(steps).map((s) => [s.nodeId, s.status, s.pause, s.tasks]) : value;
  assert.fail(`timed out waiting for ${what}: ${JSON.stringify(seen)?.slice(0, 3000)}`);
}

const send = (url: string, body: object, headers: Record<string, string>) => fetch(BASE + url, {
  method: 'POST', headers: { ...headers, Connection: 'close', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

async function post<T = { ok: boolean }>(url: string, body: object = {}, headers: Record<string, string> = AUTH): Promise<T> {
  const res = await send(url, body, headers);
  assert.ok(res.ok, `${url}: ${res.status} ${await res.clone().text()}`);
  return res.json() as Promise<T>;
}

async function get<T>(url: string): Promise<T> {
  const res = await fetch(BASE + url, { headers: { ...AUTH, Connection: 'close' } });
  assert.equal(res.status, 200, url);
  return res.json() as Promise<T>;
}

const detail = async (id: string) => (await get<{ run: FlowRun }>(`${RUNS}/${id}`)).run;
const cardOf = async (id: string) => (await get<{ runs: FlowCard[] }>(RUNS)).runs.find((card) => card.id === id)!;
const ended = (id: string) => until(() => detail(id), (r) => r.status === 'done', `the end of ${id}`);
const repoIn = (run: FlowRun, repoId: string): RunRepo => run.repos!.find((repo) => repo.repoId === repoId)!;

/** Waits for a stop of the step, or of one of its tasks, that came after the given visit */
async function stopOf<K extends (Pause | TaskPause)['kind']>(id: string, kind: K, nodeId: string, taskId?: string, after = 0) {
  const stop = (r: FlowRun) => (taskId === undefined ? r.steps[nodeId].pause : r.steps[nodeId].tasks?.[taskId]?.pause);
  const run = await until(() => detail(id), (r) => (stop(r)?.visit ?? 0) > after, `${kind} at ${nodeId} ${taskId ?? ''}`);
  const pause = stop(run)!;
  assert.equal(pause.kind, kind, JSON.stringify(pause));
  return pause as Extract<Pause | TaskPause, { kind: K }>;
}

async function socket(t: TestContext, headers: Record<string, string>) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/dashboard`, { headers });
  t.after(() => ws.terminate());
  const inbox: Array<{ type: string; ok: boolean; error?: string }> = [];
  ws.on('message', (data) => inbox.push(JSON.parse(data.toString())));
  await until(() => inbox, (all) => all.some((m) => m.type === 'hub_info'), 'hub_info');
  return async (decision: object) => {
    const offset = inbox.length;
    ws.send(JSON.stringify({ type: 'flow_decision', ...decision }));
    return (await until(() => inbox.slice(offset).find((m) => m.type === 'flow_decision_result'), Boolean, 'flow_decision_result'))!;
  };
}

const cli = async (...args: string[]) =>
  (await promisify(execFile)(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), 'flow', ...args], { windowsHide: true })).stdout.trim();

type Prepare = (fx: { docs: string; flowDir: string; paths: Record<string, string> }) => void;

/** A hub with its real HTTP server over real Git repositories; only the AIs are fake. */
async function startHub(t: TestContext, repoIds: string[], defs: FlowDefinition[], prepare: Prepare = () => {}) {
  assert.equal(os.homedir(), process.env.USERPROFILE);
  const root = fs.mkdtempSync(path.join(os.homedir(), 'flow-multi-e2e-'));
  const paths = Object.fromEntries(repoIds.map((id) => [id, makeRepo(path.join(root, 'sources', id))]));
  // Local edits every run must leave alone.
  for (const folder of Object.values(paths)) put(folder, 'local-notes.txt', 'mine\n');
  const docs = path.join(root, 'docs');
  const flowDir = path.join(root, 'flows');
  for (const folder of [docs, flowDir]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(flowDir, 'definitions.json'), JSON.stringify(defs));
  prepare({ docs, flowDir, paths });

  const hubConfig = { host: '127.0.0.1', port: PORT, token: TOKEN };
  const flow = {
    enabled: true, combos: COMBOS.map((combo) => ({ ...combo })),
    repos: repoIds.map((id) => ({ id, path: paths[id] })), docDirs: [{ id: 'docs', path: docs }],
  };
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ hub: hubConfig, flow }));
  const agent = new FakeAgent();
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
    for (const folder of [root, path.join(FLOW_DIR, 'worktrees')]) {
      await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  await hub.start();
  await until(() => send(`${RUNS}/none/cancel`, {}, AUTH), (res) => res.status === 404, 'the end of the recovery');
  const callsOf = (role: Role) => agent.calls.filter((_req, i) => agent.roles()[i] === role);
  return { docs, flowDir, paths, agent, callsOf };
}

type Hub = Awaited<ReturnType<typeof startHub>>;

async function ask(fx: Hub, id: string) {
  const { id: questionId } = await post<{ id: string }>(`${RUNS}/${id}/question`, { text: '왜 이렇게 했나요?', ...CLAUDE_M });
  const run = await until(() => detail(id), (r) => r.questions?.find((q) => q.id === questionId)?.status !== 'running', 'the answer');
  const question = run.questions!.find((q) => q.id === questionId)!;
  assert.deepEqual([question.status, question.error], ['done', undefined]);
  return { question, call: fx.callsOf('question').at(-1)! };
}

test('one run over three repositories goes from a saved group to the last cleanup', { timeout: 170_000 }, async (t) => {
  const def = linearDef('whole', [
    { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan: true } },
    { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'implement', kind: 'implement', roles: [{ ...CODEX_M }], implement: { mode: 'parallel', taskReview: { reviewers: [[{ ...CODEX_M }]] } } },
    { id: 'final', kind: 'review', roles: [{ ...CODEX_M }], review: { reworkTo: 'implement' } },
    { id: 'signoff', kind: 'approve', approve: { reworkTo: 'plan' } },
    { id: 'report', kind: 'report' },
  ], [['approve', 'plan'], ['final', 'implement'], ['signoff', 'plan']]);
  const fx = await startHub(t, ALL, [def]);
  const { agent, callsOf, paths } = fx;
  const sources = async () => Promise.all(ALL.map((repoId) => snapshotRepo(paths[repoId])));
  const before = await sources();

  const plans = [
    planOf([['backend'], ['frontend']]),
    planOf([['backend'], ['frontend', 'T1'], ['portal', 'T1']]),
    planOf([['frontend'], ['portal', 'T1']]),
  ];
  const both = { T2: deferred(), T3: deferred() };
  const strayShown = deferred();
  const seen: string[] = [];
  let planned = 0;
  let finals = 0;
  agent.script = async (req, role) => {
    if (role === 'plan') return { text: plans[planned++] };
    if (role === 'review' && taskOf(req) === undefined && ++finals === 1) {
      return { structured: { verdict: 'reject', findings: [
        { severity: 'important', title: '필드 이름이 서로 다름', detail: 'backend와 맞춰라', file: 'frontend/src/api.txt' },
      ] } };
    }
    if (role === 'fix') {
      put(req.cwd, 'backend/src/api.txt', 'api v2\n');
      put(req.cwd, 'frontend/src/api.txt', 'uses api v2\n');
    }
    if (role !== 'implement') return undefined;
    const taskId = taskOf(req)!;
    if (planned === plans.length) {
      put(req.cwd, 'src/again.txt', `${taskId} again\n`);
      if (taskId === 'T1') put(worktreeIn(req, 'backend'), 'round2.txt', 'second stray\n');
      return undefined;
    }
    if (taskId === 'T1') {
      put(req.cwd, 'src/api.txt', 'api v1\n');
      return undefined;
    }
    both[taskId as 'T2' | 'T3'].resolve();
    await both[taskId === 'T2' ? 'T3' : 'T2'].promise;
    seen.push(read(worktreeIn(req, 'backend'), 'src/api.txt'));
    put(req.cwd, 'src/api.txt', `${taskId} uses api v1\n`);
    if (taskId === 'T3') put(worktreeIn(req, 'frontend'), 'loose.txt', 'stray\n');
    else await strayShown.promise;
    return undefined;
  };

  await post('/api/settings/features/flow/repo-groups', { name: '상원 전체', repoIds: ALL }, COOKIE);
  const { repoGroups } = await get<{ repoGroups: Array<{ id: string; name: string; repoIds: string[] }> }>('/api/flows/meta');
  assert.deepEqual(repoGroups.map(({ name, repoIds }) => [name, repoIds]), [['상원 전체', ALL]]);
  const id = await cli('start', '--flow', 'whole', '--task', 'API와 화면을 함께 바꾼다', '--group', repoGroups[0].id, '--docs', 'docs');
  const bearer = await socket(t, AUTH);
  const cookie = await socket(t, COOKIE);
  const decide = async (decision: object) => {
    const { ok, error } = await cookie({ runId: id, ...decision });
    assert.equal(ok, true, error);
  };
  const judge = async (nodeId: string, action: 'approve' | 'reject', after = 0) => {
    const pause = await stopOf(id, 'approve', nodeId, undefined, after);
    await decide({ nodeId, visit: pause.visit, action, artifactVersion: pause.artifactVersion, ...(action === 'reject' && { comment: '다시' }) });
    return pause;
  };

  const firstPlan = await judge('approve', 'reject');
  const secondPlan = await judge('approve', 'approve', firstPlan.visit);
  assert.deepEqual(secondPlan.tasks?.map((task) => [task.id, task.repoId, task.deps]),
    [['T1', 'backend', []], ['T2', 'frontend', ['T1']], ['T3', 'portal', ['T1']]]);
  const card = await cardOf(id);
  assert.deepEqual([card.repoIds, card.repoGroupName], [ALL, '상원 전체']);
  assert.match(await cli('status', id), /상원 전체/);

  // Work of T3 outside its repository holds back the merge of T2 there until a person takes it in.
  const stray = await stopOf(id, 'stray_changes', 'implement', 'T3');
  assert.deepEqual([stray.repos.map(({ repoId, files }) => [repoId, files.map((file) => file.path)]), stray.running], [[['frontend', ['loose.txt']]], ['T2']]);
  strayShown.resolve();
  await until(() => detail(id), (r) => r.steps.implement.tasks!.T2.status === 'merge_wait' && r.status === 'awaiting', 'T2 to wait');
  const take = { nodeId: 'implement', taskId: 'T3', visit: stray.visit, action: 'commit_changes' };
  assert.equal((await bearer({ runId: id, ...take })).ok, false);
  await decide(take);

  const signoff = await judge('signoff', 'reject');
  assert.deepEqual(seen, ['api v1\n', 'api v1\n']);
  const [fix] = callsOf('fix');
  const root = runLocation(id).worktree;
  assert.deepEqual([callsOf('fix').length, fix.cwd, finals], [1, root, 2]);
  assert.ok(fix.brief.includes('frontend/src/api.txt'));
  const again = callsOf('review').filter((req) => taskOf(req) === undefined)[1];
  assert.equal(again.cwd, root);
  assert.deepEqual(Object.keys(sections(again.brief)), ALL);
  assert.match(sections(again.brief).backend, /\+api v2/);
  assert.match(sections(again.brief).frontend, /\+stray[^]*\+uses api v2/);

  // The calls of the first round do not hide what a task of the new plan leaves elsewhere.
  await judge('approve', 'approve', signoff.visit);
  const second = await stopOf(id, 'stray_changes', 'implement', 'T1', signoff.visit);
  assert.deepEqual(second.repos.map(({ repoId, files }) => [repoId, files.map((file) => file.path)]), [['backend', ['round2.txt']]]);
  await decide({ nodeId: 'implement', taskId: 'T1', visit: second.visit, action: 'commit_changes' });
  await judge('signoff', 'approve', second.visit);
  const run = await ended(id);

  const subjects = (repoId: string) => lines(git(paths[repoId], 'log', '--no-merges', '--reverse', '--format=%s', `${repoIn(run, repoId).baseCommit}..flow/${id}`));
  assert.deepEqual(subjects('backend'), ['flow: T1 작업 1', 'fix: review round 1', 'flow: 확인한 변경 (T1 뒤에 발견)']);
  assert.deepEqual(subjects('frontend').toSorted(), ['fix: review round 1', 'flow: T1 작업 1', 'flow: T2 작업 2', 'flow: 확인한 변경 (T3 뒤에 발견)']);
  assert.deepEqual(subjects('portal'), ['flow: T3 작업 3', 'flow: T2 작업 2']);
  for (const repoId of ALL) {
    const { worktree, confirmedHead } = repoIn(run, repoId);
    assert.equal(worktree, runLocation(id, repoId).worktree);
    assert.deepEqual([git(worktree!, 'status', '--porcelain'), git(worktree!, 'rev-parse', 'HEAD')], ['', confirmedHead]);
  }
  const report = sections(fs.readFileSync(run.artifacts.find(({ kind }) => kind === 'report')!.file, 'utf8'));
  assert.deepEqual(Object.keys(report), ALL);
  for (const repoId of ALL) for (const subject of subjects(repoId)) assert.ok(report[repoId].includes(subject), `${repoId}: ${subject}`);

  const asked = await ask(fx, id);
  const own = path.join(fx.flowDir, 'loop', id, 'question');
  assert.deepEqual([asked.call.cwd, asked.call.readDirs], [own, [own, fx.docs, ...ALL.map((repoId) => runLocation(id, repoId).worktree)]]);
  assert.deepEqual(asked.question.read.repos!.map(({ code, changes }) => [code, changes]), ALL.map(() => ['worktree', 'whole']));

  const tip = repoIn(run, 'backend').confirmedHead;
  await post(`${RUNS}/${id}/cleanup`, { repoId: 'backend' });
  const partly = await detail(id);
  assert.deepEqual(partly.repos!.map(({ state, lastCommit }) => [state, lastCommit]), [['cleaned', tip], ['ready', undefined], ['ready', undefined]]);
  assert.deepEqual(ALL.map((repoId) => [branchesOf(paths[repoId]).length, worktreesOf(paths[repoId])]), [[0, 0], [1, 1], [1, 1]]);
  const later = await ask(fx, id);
  assert.deepEqual(later.question.read.repos!.map(({ code, changes }) => [code, changes]), [['repo', 'whole'], ['worktree', 'whole'], ['worktree', 'whole']]);
  assert.match(later.call.brief, /\+api v2[^]*\+uses api v2/);

  await post(`${RUNS}/${id}/cleanup`);
  const cleaned = await detail(id);
  assert.deepEqual([cleaned.worktree, cleaned.branch, cleaned.folderIds, cleaned.leftovers], [undefined, undefined, undefined, undefined]);
  assert.deepEqual(ALL.map((repoId) => [branchesOf(paths[repoId]), worktreesOf(paths[repoId])]), ALL.map(() => [[], 0]));
  assert.deepEqual([fs.existsSync(root), fs.existsSync(tasksFolder(id))], [false, false]);
  assert.deepEqual(await sources(), before);
});

test('a run over one repository and one over two that share it work at the same time and leave each other alone', async (t) => {
  const def = linearDef('build', [
    { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan: true } },
    { id: 'implement', kind: 'implement', roles: [{ ...CODEX_M }], implement: { mode: 'parallel' } },
    { id: 'report', kind: 'report' },
  ]);
  const fx = await startHub(t, ['backend', 'frontend'], [def]);
  const { paths } = fx;
  const before = await snapshotRepo(paths.backend);
  const working = new Set<string>();
  const together = deferred();
  const singleGone = deferred();
  const isMulti = (req: AgentRequest) => req.brief.includes('# 참여 저장소') || req.cwd.includes('-tasks');
  fx.agent.script = async (req, role) => {
    if (role === 'plan') return { text: isMulti(req) ? planOf([['backend'], ['frontend']]) : planOf([['backend']]).replace(/^저장소: .*\n/m, '') };
    if (role !== 'implement') return undefined;
    put(req.cwd, 'src/api.txt', `${isMulti(req) ? 'two' : 'one'}\n`);
    working.add(req.cwd);
    if (working.size === 3) together.resolve();
    await together.promise;
    if (isMulti(req)) await singleGone.promise;
    return undefined;
  };
  const [one, two] = await Promise.all([
    post<{ run: FlowRun }>(RUNS, { defId: 'build', instruction: '하나', repoId: 'backend', docDirId: 'docs' }).then(({ run }) => run.id),
    // Named one by one, so the run gets no group name.
    cli('start', '--flow', 'build', '--task', '둘', '--repo', 'backend', '--repo', 'frontend', '--docs', 'docs'),
  ]);
  const single = await ended(one);
  assert.deepEqual([single.repos, single.worktree, single.folderIds], [undefined, path.join(FLOW_DIR, 'worktrees', one), undefined]);
  assert.deepEqual(branchesOf(paths.backend).toSorted(), [`flow/${one}`, `flow/${two}`, `flow/${two}-T1`].toSorted());
  await post(`${RUNS}/${one}/cleanup`);
  assert.deepEqual(branchesOf(paths.backend).toSorted(), [`flow/${two}`, `flow/${two}-T1`]);
  assert.equal(read(taskLocation(two, 'T1', 'backend').worktree, 'src/api.txt'), 'two\n');
  singleGone.resolve();

  const multi = await ended(two);
  assert.deepEqual([multi.repos!.map(({ repoId }) => repoId), multi.repoGroupName], [['backend', 'frontend'], undefined]);
  for (const repoId of ['backend', 'frontend']) assert.equal(git(paths[repoId], 'show', `flow/${two}:src/api.txt`), 'two');
  assert.equal(git(paths.backend, 'merge-base', (await detail(one)).lastCommit!, `flow/${two}`), single.baseCommit);
  await post(`${RUNS}/${two}/cleanup`);
  assert.deepEqual([branchesOf(paths.backend), worktreesOf(paths.backend), await snapshotRepo(paths.backend)], [[], 0, before]);
});

/** The runs that 1.25.0 left behind, with the Git state they belong to made again */
function seedOldRuns({ docs, flowDir, paths }: Parameters<Prepare>[0]): void {
  const repo = paths.repo;
  const base = git(repo, 'rev-parse', 'HEAD');
  const saved = JSON.parse(fs.readFileSync(path.resolve('test/fixtures/runs-1.25.0.json'), 'utf8')) as Record<string, FlowRun>;
  const homes: Record<string, string> = { '<root>/repo': repo, '<root>/docs': docs, '<home>': os.homedir() };
  fs.mkdirSync(path.join(flowDir, 'runs'));
  for (const [state, run] of Object.entries(saved)) {
    const worktree = path.join(FLOW_DIR, 'worktrees', run.id);
    git(repo, 'worktree', 'add', '-q', '-b', `flow/${run.id}`, worktree, base);
    const commits = state === 'waiting' ? [] : ['T1', 'T2'].map((taskId) => commitFile(worktree, `${taskId}.txt`, `${taskId}\n`, `flow: ${taskId}`));
    if (state === 'cleaned') {
      git(repo, 'worktree', 'remove', '--force', worktree);
      git(repo, 'branch', '-qD', `flow/${run.id}`);
    }
    const real = (value: string): string => {
      const commit = /^<commit (\d)>$/.exec(value);
      if (commit) return commits[Number(commit[1]) - 1];
      if (value === '<base>') return base;
      if (value === '<repo key>') return repositoryKey(repo);
      const home = Object.keys(homes).find((prefix) => value.startsWith(prefix));
      return home === undefined ? value : path.join(homes[home], value.slice(home.length));
    };
    const text = JSON.stringify(run, (_key, value) => (typeof value === 'string' ? real(value) : value));
    fs.writeFileSync(path.join(flowDir, 'runs', `${run.id}.json`), text);
    for (const { file, kind } of (JSON.parse(text) as FlowRun).artifacts) fs.writeFileSync(file, kind === 'plan' ? PLAN_TEXT : `${kind}\n`);
  }
}

test('runs saved by 1.25.0 are shown, asked about, resumed and cleaned up as they are', async (t) => {
  const fx = await startHub(t, ['repo'], [], seedOldRuns);
  const { repo } = fx.paths;
  fx.agent.script = (req, role) => {
    if (role === 'implement') put(req.cwd, `${taskOf(req)}.txt`, `${taskOf(req)}\n`);
    return undefined;
  };
  const { runs } = await get<{ runs: FlowCard[] }>(RUNS);
  assert.deepEqual(runs.map(({ id, repoIds, status }) => [id, repoIds, status]).toSorted(),
    [['old-cleaned', ['repo'], 'done'], ['old-done', ['repo'], 'done'], ['old-waiting', ['repo'], 'awaiting']]);
  const { problems } = await get<{ problems: string[] }>('/api/flows/meta');
  assert.deepEqual(problems, []);

  const live = await ask(fx, 'old-done');
  assert.deepEqual([live.question.read.code, live.question.read.changes, live.question.read.repos], ['worktree', 'whole', undefined]);
  assert.match(live.call.brief, /\+T1[^]*\+T2/);
  const gone = await ask(fx, 'old-cleaned');
  assert.deepEqual([gone.question.read.code, gone.question.read.changes], ['repo', 'whole']);
  assert.match(gone.call.brief, /\+T1[^]*\+T2/);

  const pause = await stopOf('old-waiting', 'approve', 'approve');
  const { ok, error } = await (await socket(t, COOKIE))({
    runId: 'old-waiting', nodeId: 'approve', visit: pause.visit, action: 'approve', artifactVersion: pause.artifactVersion,
  });
  assert.equal(ok, true, error);
  const run = await ended('old-waiting');
  assert.deepEqual(lines(git(repo, 'log', '--reverse', '--format=%s', `${run.baseCommit}..flow/old-waiting`)), ['flow: T1 첫 작업', 'flow: T2 둘째 작업']);

  const tip = git(repo, 'rev-parse', 'flow/old-done');
  for (const id of ['old-done', 'old-cleaned', 'old-waiting']) await post(`${RUNS}/${id}/cleanup`);
  const after = await Promise.all(['old-done', 'old-cleaned', 'old-waiting'].map(detail));
  for (const { worktree, branch, repos, folderIds } of after) assert.deepEqual([worktree, branch, repos, folderIds], [undefined, undefined, undefined, undefined]);
  assert.equal(after[0].lastCommit, tip);
  assert.deepEqual([branchesOf(repo), worktreesOf(repo)], [[], 0]);
});
