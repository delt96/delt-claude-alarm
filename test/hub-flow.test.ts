import './isolate-home.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import WebSocket from 'ws';
import { dashboardCookieValue } from '../src/hub/auth.js';
import { HubServer, type HubFlowOptions } from '../src/hub/server.js';
import { flowCard } from '../src/flow/card.js';
import { RunStore } from '../src/flow/run-store.js';
import { PHOTO_BYTES_MAX } from '../src/flow/photos.js';
import { PRESETS } from '../src/flow/presets.js';
import { FlowEngine, type AskInput, type AskResult, type StartInput } from '../src/flow/engine.js';
import type { ModelEntry, ModelSources } from '../src/flow/models.js';
import { FlowError } from '../src/flow/errors.js';
import { toStoredShape } from '../src/flow/roles.js';
import type { FlowRun, Photo, StepNode } from '../src/flow/types.js';
import { WORKTREE_IN_USE, runLocation } from '../src/flow/worktree.js';
import { CONFIG_FILE } from '../src/shared/constants.js';
import { logger } from '../src/shared/logger.js';
import type { FlowConfigInput } from '../src/shared/types.js';
import { ALL_CAPS, COMBOS, FakeAgent, deferred, emptyStep, seedRun, waitingCopy } from './helpers/flow-engine-fixture.js';
import { makeRepo } from './helpers/flow-multi-fixture.js';

const PORT = 7980;
// Existing hub tests use IPv4 on these ports.
const BASE = `http://[::1]:${PORT}`;
const TOKEN = 'isolated-hub-flow-token';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const COOKIE = { Cookie: `ca_session=${dashboardCookieValue(TOKEN)}` };
const REMOTE = { ...COOKIE, 'X-Test-Remote': '1' };
const RUNS = '/api/flows/runs';
const META = '/api/flows/meta';
const ASK = '/api/flows/ask';
const ASK_INPUT = { ticket: 'ticket', helper: 'reviewer', brief: '질문\n본문' };
const INPUT = { defId: 'sdd', instruction: '작업 지시', repoId: 'repo', docDirId: 'docs' };
const QUESTION = { text: '왜 이렇게 했나요?', ai: 'claude', model: 'claude-m', effort: 'low' };
const NO_MODELS: ModelSources = { codex: async () => [], gemini: async () => [] };
const TERMINATION = { confirmEnded: async () => 'ended' as const, endHandle: async () => {} };

function fixture(t: TestContext, opts: { clone?: boolean } = {}) {
  assert.equal(os.homedir(), process.env.HOME);
  assert.equal(os.homedir(), process.env.USERPROFILE);
  const dir = fs.mkdtempSync(path.join(os.homedir(), 'hub-flow-'));
  const repo = path.join(dir, 'repo');
  const docs = path.join(dir, 'docs');
  fs.mkdirSync(docs);
  if (opts.clone) {
    execFileSync('git', ['clone', '--shared', '--no-checkout', '--quiet', '.', repo], { windowsHide: true });
  }
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const flow: FlowConfigInput = {
    enabled: true,
    combos: COMBOS.map((combo) => ({ ...combo })),
    repos: [{ id: 'repo', path: repo }],
    docDirs: [{ id: 'docs', path: docs }],
  };
  const hubConfig = { host: '::1', port: PORT, token: TOKEN };
  const save = (next: FlowConfigInput) => {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ hub: hubConfig, flow: next }));
  };
  const agent = new FakeAgent();
  return {
    dir, docs, flow, save, agent,
    async start(next = flow, options: HubFlowOptions = {}, onShutdown?: () => void) {
      save(next);
      const hub = new HubServer({ hub: hubConfig, flow: next, notifications: { desktop: false, sound: false } }, {
        flow: {
          dir, caps: ALL_CAPS, agent: agent.run, termination: TERMINATION,
          limits: async (ai, model) => ({ ai, model, limits: null, readAt: Date.now() }),
          isLocalRequest: (req) => req.headers['x-test-remote'] === undefined,
          ...options,
        },
        readGeminiLimits: async () => null,
        onShutdown,
      });
      t.after(async () => {
        await hub.stop();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
      });
      await hub.start();
      return hub;
    },
  };
}

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
const get = (url: string, headers: Record<string, string> = AUTH) =>
  fetch(BASE + url, { headers: { Connection: 'close', ...headers } });
const postRaw = (url: string, body?: string, headers: Record<string, string> = AUTH) =>
  fetch(BASE + url, { method: 'POST', headers: { ...headers, Connection: 'close', 'Content-Type': 'application/json' }, body });
const post = (url: string, body: object = {}) => postRaw(url, JSON.stringify(body));

async function startRun(input: StartInput = INPUT): Promise<FlowRun> {
  const res = await post(RUNS, input);
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()).run;
}

async function detail(id: string): Promise<FlowRun> {
  const res = await get(`${RUNS}/${id}`);
  assert.equal(res.status, 200);
  return (await res.json()).run;
}

async function until<T>(read: () => T | Promise<T>, ready: (value: T) => unknown): Promise<T> {
  const end = Date.now() + 20_000;
  do {
    const value = await read();
    if (ready(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  } while (Date.now() < end);
  assert.fail('timed out waiting for hub state');
}

async function socket(t: TestContext, headers: Record<string, string> = COOKIE, query = '') {
  const ws = new WebSocket(`ws://[::1]:${PORT}/ws/dashboard${query}`, { headers });
  t.after(() => ws.terminate());
  const inbox: any[] = [];
  ws.on('message', (data) => inbox.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  await until(() => inbox, (messages) => messages.some((m) => m.type === 'hub_info'));
  return { ws, inbox };
}

async function decide(sock: Awaited<ReturnType<typeof socket>>, decision: object) {
  const offset = sock.inbox.length;
  sock.ws.send(JSON.stringify({ type: 'flow_decision', ...decision }));
  return until(() => sock.inbox.slice(offset).find((m) => m.type === 'flow_decision_result'), Boolean);
}

function seedInterrupted(dir: string) {
  const definition = PRESETS[0];
  const run: FlowRun = {
    id: 'interrupted', rev: 4, definition, defId: definition.id, defName: definition.name,
    instruction: 'interrupted', repoId: 'repo', repoKey: 'repo-key', docDirId: 'docs',
    status: 'running', current: 'chat', artifacts: [], chat: [], decisions: [], pauseSeq: 0,
    createdAt: 1, updatedAt: 1,
    steps: { chat: emptyStep('chat', { status: 'running', currentAttemptId: 'attempt', attempts: [{
      id: 'attempt', no: 1, startedAt: 1, termination: 'running',
      handles: [{ kind: 'process', pid: 123, parentPid: 0, creationTime: null }],
      checkpoint: { commits: [], artifactIds: [] },
    }] }) },
  };
  seedRun(path.join(dir, 'runs'), run);
  return run;
}

test('ask streams keepalive lines and ends with the answer', async (t) => {
  const reply = { answer: '답변\n본문' };
  const ask = t.mock.method(FlowEngine.prototype, 'ask', async (): Promise<AskResult> => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { ok: true, ...reply };
  });
  await fixture(t).start(undefined, { askKeepaliveMs: 5 });

  const res = await post(ASK, ASK_INPUT);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/x-ndjson');
  const lines = (await res.text()).split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.pop(), JSON.stringify(reply));
  assert.ok(lines.length > 0, 'expected a keepalive before the answer');
  assert.ok(lines.every((line) => line === ''));
  assert.equal(ask.mock.callCount(), 1);
  assert.deepEqual(ask.mock.calls[0].arguments[0], ASK_INPUT);
});

test('ask reports a refusal as an error line', async (t) => {
  const error = '허락 목록에 없는 이름';
  t.mock.method(FlowEngine.prototype, 'ask', async (): Promise<AskResult> => ({ ok: false, error }));
  await fixture(t).start();

  const res = await post(ASK, ASK_INPUT);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/x-ndjson');
  assert.equal(await res.text(), `${JSON.stringify({ error })}\n`);
});

test('ask rejects unknown fields', async (t) => {
  const ask = t.mock.method(FlowEngine.prototype, 'ask');
  await fixture(t).start();

  const res = await post(ASK, { ...ASK_INPUT, extra: true });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.deepEqual(await res.json(), { error: '알 수 없는 필드: extra' });
  assert.equal(ask.mock.callCount(), 0);
});

test('ask requires all body fields to be strings', async (t) => {
  const ask = t.mock.method(FlowEngine.prototype, 'ask');
  await fixture(t).start();

  for (const field of ['ticket', 'helper', 'brief']) {
    const res = await post(ASK, { ...ASK_INPUT, [field]: 42 });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('content-type'), 'application/json');
    assert.deepEqual(await res.json(), { error: `${field} 값이 문자열이 아님` });
  }
  assert.equal(ask.mock.callCount(), 0);
});

test('a client that disconnects during the wait aborts the ask', async (t) => {
  const finish = deferred();
  let askSignal: AbortSignal | undefined;
  t.mock.method(FlowEngine.prototype, 'ask', async (_input: AskInput, signal: AbortSignal): Promise<AskResult> => {
    askSignal = signal;
    await finish.promise;
    return { ok: true, answer: '답변' };
  });
  await fixture(t).start(undefined, { askKeepaliveMs: 5 });

  const req = http.request(BASE + ASK, {
    method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json' },
  });
  req.setTimeout(2_000, () => req.destroy(new Error('timed out waiting for response headers')));
  try {
    const received = once(req, 'response');
    req.end(JSON.stringify(ASK_INPUT));
    const [res] = await received;
    assert.equal(res.statusCode, 200);
    assert.equal(askSignal?.aborted, false);
    req.destroy();
    await until(() => askSignal?.aborted, Boolean);
  } finally {
    req.destroy();
    finish.resolve();
  }
});

test('a normal ask is not aborted when its body has been read', async (t) => {
  let aborted: boolean | undefined;
  t.mock.method(FlowEngine.prototype, 'ask', async (_input: AskInput, signal: AbortSignal): Promise<AskResult> => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    aborted = signal.aborted;
    return { ok: true, answer: '답변' };
  });
  await fixture(t).start();

  const res = await post(ASK, ASK_INPUT);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"answer":"답변"}\n');
  assert.equal(aborted, false);
});

test('an engine error after the headers ends with an error line', async (t) => {
  const engineError = new Error('private engine error');
  const logError = t.mock.method(logger, 'error', () => {});
  t.mock.method(FlowEngine.prototype, 'ask', async () => { throw engineError; });
  await fixture(t).start();

  const res = await post(ASK, ASK_INPUT);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/x-ndjson');
  assert.equal(await res.text(), '{"error":"Internal server error"}\n');
  assert.ok(logError.mock.calls.some(({ arguments: args }) => args[0] === 'Flow ask failed:' && args[1] === engineError),
    'expected the original engine error to be logged');
});

test('resolveCliScript finds cli.js beside the hub bundle and the cli bundle', async (t) => {
  const { resolveCliScript } = await import('../src/hub/flows.js');
  const dir = fs.mkdtempSync(path.join(os.homedir(), 'flow-cli-script-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dist = path.join(dir, 'x');
  const hub = path.join(dist, 'hub');
  const cli = path.join(dist, 'cli.js');
  fs.mkdirSync(hub, { recursive: true });
  assert.equal(resolveCliScript(hub), undefined);
  assert.equal(resolveCliScript(dist), undefined);

  fs.writeFileSync(cli, '');
  assert.equal(resolveCliScript(hub), cli);
  assert.equal(resolveCliScript(dist), cli);
});

test('start, list and detail round-trip with increasing revisions and local-only flow events', async (t) => {
  const fx = fixture(t, { clone: true });
  await fx.start();
  const local = await socket(t);
  const remote = await socket(t, REMOTE);
  const initial = await until(() => local.inbox.find((m) => m.type === 'flow_runs'), Boolean);
  assert.deepEqual(initial.runs, []);
  assert.equal(local.inbox.indexOf(initial), local.inbox.findIndex((m) => m.type === 'hub_info') + 1);

  const started = await startRun();
  const first = await until(() => local.inbox.find((m) => m.type === 'flow_run'), Boolean);
  const paused = await until(() => detail(started.id), (r) => r.steps.chat.pause?.kind === 'chat');
  const { id } = paused;
  assert.deepEqual((await (await get(RUNS)).json()).runs, [plain(flowCard(paused))]);
  assert.deepEqual([initial.pauseAt, initial.problems], [{ claude: 80, codex: 80, gemini: 85 }, []]);
  assert.equal(paused.instruction, INPUT.instruction);

  const turn = deferred();
  fx.agent.script = async () => { await turn.promise; return undefined; };
  try {
    assert.equal((await post(`${RUNS}/${id}/chat`, { nodeId: 'chat', text: '추가 입력' })).status, 202);
    assert.equal((await post(`${RUNS}/${id}/chat`, { nodeId: 'chat', text: '중복' })).status, 409);
    const said = ({ run: { chat } }: any) => chat.some((m: { text: string }) => m.text === '추가 입력');
    const newer = await until(() => local.inbox.find((m) => m.type === 'flow_run' && said(m)), Boolean);
    assert.equal(newer.run.id, id);
    assert.ok(newer.run.rev > first.run.rev);
    assert.deepEqual(newer.card, plain(flowCard(newer.run)));
    assert.equal('steps' in newer.card, false);
    assert.equal(remote.inbox.some((m) => m.type === 'flow_runs' || m.type === 'flow_run'), false);
    const reconnected = await socket(t);
    const snapshot = await until(() => reconnected.inbox.find((m) => m.type === 'flow_runs'), Boolean);
    assert.equal(snapshot.runs[0].id, id);
    assert.ok(snapshot.runs[0].rev >= newer.run.rev);
    assert.deepEqual(Object.keys(snapshot.runs[0]), Object.keys(newer.card));
  } finally {
    turn.resolve();
  }
});

test('a finished run is closed for every local dashboard', async (t) => {
  await fixture(t, { clone: true }).start();
  const locals = [await socket(t), await socket(t)];
  const remote = await socket(t, REMOTE);
  const { id } = await startRun();
  await until(() => detail(id), (r) => r.steps.chat.pause?.kind === 'chat');
  assert.equal((await post(`${RUNS}/${id}/close`)).status, 409);
  assert.equal((await post(`${RUNS}/${id}/cancel`)).status, 200);
  const lastCard = (sock: (typeof locals)[number]) => sock.inbox.findLast((m) => m.type === 'flow_run')?.card;
  for (const local of locals) await until(() => lastCard(local), (card) => card?.status === 'cancelled' && card.shown);
  assert.equal((await post(`${RUNS}/${id}/close`, { nodeId: 'chat' })).status, 400);
  const closed = await post(`${RUNS}/${id}/close`);
  assert.deepEqual([closed.status, await closed.json()], [200, { ok: true }]);
  for (const local of locals) await until(() => lastCard(local), (card) => card?.shown === false);
  assert.equal(remote.inbox.some((m) => String(m.type).startsWith('flow_')), false);
});

test('only a local cookie-only dashboard can approve, and each decision result is private', async (t) => {
  const fx = fixture(t, { clone: true });
  fx.agent.script = (req, role) => role === 'implement' ? FakeAgent.untilAborted(req) : undefined;
  await fx.start();
  const run = await startRun();
  const url = `${RUNS}/${run.id}`;
  await until(() => detail(run.id), (r) => r.steps.chat.pause?.kind === 'chat');
  assert.equal((await post(`${url}/chat/confirm`, { nodeId: 'chat' })).status, 200);
  const approval = await until(() => detail(run.id), (r) => r.steps.approve.pause?.kind === 'approve');
  const pause = approval.steps.approve.pause!;
  assert.equal(pause.kind, 'approve');
  const decision = { runId: run.id, nodeId: 'approve', visit: pause.visit, action: 'approve', artifactVersion: pause.artifactVersion };
  const observer = await socket(t);
  const cookie = await socket(t);
  const bearer = await socket(t, AUTH);
  const query = await socket(t, COOKIE, `?token=${TOKEN}`);
  const remote = await socket(t, REMOTE);
  for (const denied of [bearer, query, remote]) {
    assert.equal((await decide(denied, decision)).ok, false);
    assert.equal((await detail(run.id)).rev, approval.rev);
  }
  assert.equal((await decide(cookie, { ...decision, visit: 'wrong' })).ok, false);
  assert.equal((await decide(cookie, { ...decision, unknown: true })).ok, false);
  assert.equal((await decide(cookie, decision)).ok, true);
  await until(() => fx.agent.roles(), (roles) => roles.includes('implement'));
  assert.equal((await detail(run.id)).current, 'implement');
  const rejected = await decide(cookie, decision);
  assert.deepEqual({ runId: rejected.runId, nodeId: rejected.nodeId, ok: rejected.ok }, { runId: run.id, nodeId: 'approve', ok: false });
  assert.ok(rejected.error);
  assert.equal(observer.inbox.some((m) => m.type === 'flow_decision_result'), false);
});

test('flow HTTP validates bodies, IDs, enumerations and run state', async (t) => {
  const fx = fixture(t, { clone: true });
  await fx.start();
  for (const body of [
    'null', '[]', '123', '{', JSON.stringify({ ...INPUT, repoId: 'missing' }),
    JSON.stringify({ ...INPUT, repoPath: fx.dir }), JSON.stringify({ ...INPUT, repoId: '../repo' }),
    JSON.stringify({ ...INPUT, instruction: 1 }), JSON.stringify({ ...INPUT, instruction: '\u00a0\u3000' }),
    JSON.stringify({ ...INPUT, startKind: 'review' }), JSON.stringify({ ...INPUT, priorArtifact: null }),
  ]) {
    const res = await postRaw(RUNS, body);
    assert.equal(res.status, 400, body);
    assert.ok((await res.json()).error);
  }
  const { id } = await startRun();
  assert.equal((await post(`${RUNS}/${id}/resolve`, { nodeId: 'chat', action: 'other' })).status, 400);
  assert.equal((await post(`${RUNS}/${id}/chat`, { nodeId: 'chat', text: ' ' })).status, 400);
  assert.equal((await post(`${RUNS}/${id}/cleanup`)).status, 409);
  assert.equal((await postRaw(`${RUNS}/${id}/cancel`)).status, 200);
  assert.equal((await detail(id)).status, 'cancelled');
  assert.equal((await get(`${RUNS}/missing`)).status, 404);
  assert.equal((await post(`${RUNS}/missing/cancel`)).status, 404);
});

test('artifact reads return registered Markdown and reject unregistered or unsafe IDs', async (t) => {
  const fx = fixture(t, { clone: true });
  await fx.start();
  const text = '# 앞 산출물\n본문';
  const run = await startRun({ ...INPUT, priorArtifact: text });
  const artifact = run.artifacts[0];
  const prefix = `/api/flows/artifacts/${run.id}`;
  const res = await get(`${prefix}/${artifact.id}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(await res.text(), text);
  fs.writeFileSync(path.join(fx.docs, 'other.md'), 'unregistered');
  for (const url of [`${prefix}/other`, `${prefix}/bad%2fid`, `${prefix}/bad.id`, `/api/flows/artifacts/bad.id/${artifact.id}`]) {
    assert.equal((await get(url)).status, 404, url);
  }
});

test('startup marks running files aborted and sends recovered summaries', async (t) => {
  const fx = fixture(t);
  const seeded = seedInterrupted(fx.dir);
  await fx.start();
  const local = await socket(t);
  const initial = await until(() => local.inbox.find((m) => m.type === 'flow_runs'), Boolean);
  assert.equal(initial.runs[0].id, seeded.id);
  assert.equal(initial.runs[0].status, 'aborted');
  const recovered = JSON.parse(fs.readFileSync(path.join(fx.dir, 'runs', `${seeded.id}.json`), 'utf8'));
  assert.equal(recovered.status, 'aborted');
  assert.ok(recovered.rev > seeded.rev);
});

test('enabled alone lists flows as unusable, keeps the rest empty and rejects a start with a reason', async (t) => {
  await fixture(t).start({ enabled: true });
  const meta = await (await get(META)).json();
  assert.equal(meta.empty, true);
  assert.ok(meta.flows.length > 0, 'definitions stay listed so they can still be edited');
  assert.ok(meta.flows.every((f: { available: boolean }) => f.available === false));
  for (const list of [meta.repos, meta.docDirs, ...Object.values(meta.combos)]) assert.deepEqual(list, []);
  const res = await post(RUNS, INPUT);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /허용 목록이 비어 있음/);
});

test('shutdown responds before it closes a disabled hub and is authenticated', async (t) => {
  const fx = fixture(t);
  let shutdown: Promise<void> | undefined;
  const hub = await fx.start({ enabled: false }, {}, () => {
    shutdown = hub.stop();
  });
  assert.equal((await postRaw('/api/shutdown', '{}', {})).status, 401);
  assert.equal((await postRaw('/api/shutdown', '{}', REMOTE)).status, 404);
  assert.equal((await post('/api/shutdown', { extra: true })).status, 400);
  const res = await post('/api/shutdown');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, pid: process.pid });
  await until(() => Boolean(shutdown), Boolean);
  await shutdown;
  await assert.rejects(get('/api/status'));
});

test('stop aborts the active agent and persists its termination before closing', async (t) => {
  const fx = fixture(t, { clone: true });
  const returning = deferred();
  fx.agent.script = async (req) => {
    req.onHandle?.({ kind: 'process', pid: 123, parentPid: 0, creationTime: null });
    const result = await FakeAgent.untilAborted(req);
    await returning.promise;
    return result;
  };
  const def = waitingCopy('sdd');
  fs.writeFileSync(path.join(fx.dir, 'definitions.json'), JSON.stringify([def]));
  const hub = await fx.start();
  const run = await startRun({ ...INPUT, defId: def.id });
  try {
    await until(() => detail(run.id), (r) => r.steps.chat.pause?.kind === 'chat');
    assert.equal((await post(`${RUNS}/${run.id}/chat`, { nodeId: 'chat', text: '진행 중에 종료' })).status, 202);
    const active = await until(() => fx.agent.calls[0], Boolean);
    const stopped = hub.stop();
    await until(() => active.signal.aborted, Boolean);
    assert.equal((await get('/api/status')).status, 200);
    const file = path.join(fx.dir, 'runs', `${run.id}.json`);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).status, 'aborted');
    returning.resolve();
    await stopped;
    const saved: FlowRun = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.status, 'aborted');
    assert.equal(saved.steps.chat.attempts[0].termination, 'confirmed');
    await assert.rejects(get('/api/status'));
  } finally {
    returning.resolve();
  }
});

test('metadata retains the last policy for broken config and reloads a repaired file without changing the gate', async (t) => {
  const fx = fixture(t);
  await fx.start();
  assert.deepEqual((await (await get(META)).json()).repos, ['repo']);
  const bytes = Buffer.from('{"hub": {"token": "unchanged"}, "flow":');
  fs.writeFileSync(CONFIG_FILE, bytes);
  fs.utimesSync(CONFIG_FILE, new Date(), new Date(Date.now() - 5000));
  const broken = await (await get(META)).json();
  assert.deepEqual(broken.repos, ['repo']);
  assert.ok(broken.problems.some((p: string) => p.startsWith('config.json을 읽지 못해 마지막 정책을 씀: ')));
  assert.deepEqual(fs.readFileSync(CONFIG_FILE), bytes);
  fx.save({ ...fx.flow, enabled: false, repos: [{ id: 'new', path: fx.dir }] });
  const repaired = await (await get(META)).json();
  assert.deepEqual(repaired.repos, ['new']);
  assert.deepEqual(repaired.problems, []);
});

test('recovery gates HTTP writes and socket decisions while reads remain available', async (t) => {
  const fx = fixture(t);
  const run = seedInterrupted(fx.dir);
  let checking = false;
  const recover = deferred<'ended'>();
  try {
    await fx.start(fx.flow, { termination: {
      ...TERMINATION,
      confirmEnded: async () => { checking = true; return recover.promise; },
    } });
    const blocked = await post(RUNS, INPUT);
    assert.equal(blocked.status, 409);
    assert.match((await blocked.json()).error, /복구 중/);
    assert.equal(checking, true);
    for (const [path, body] of [['question', QUESTION], ['question/stop', { questionId: 'q1' }]] as const) {
      const refused = await post(`${RUNS}/${run.id}/${path}`, body);
      assert.equal(refused.status, 409, path);
      assert.match((await refused.json()).error, /복구 중/);
    }
    const upload = await send('POST', PHOTOS, { headers: { ...AUTH, ...OCTET }, body: PNG });
    assert.equal(upload.status, 409);
    assert.match(upload.body.toString(), /복구 중/);
    const client = await socket(t);
    const result = await decide(client, { runId: run.id, nodeId: 'chat', visit: 1, action: 'release' });
    assert.equal(result.ok, false);
    assert.match(result.error, /복구 중/);
    assert.equal((await get(RUNS)).status, 200);
    recover.resolve('ended');
    await until(() => detail(run.id), (r) => r.steps.chat.attempts[0].termination === 'confirmed');
    assert.equal((await post(RUNS, { ...INPUT, repoId: 'missing' })).status, 400);
  } finally {
    recover.resolve('ended');
  }
});

test('meta resolves preset nodes, reports preflight and includes catalog problems', async (t) => {
  const fx = fixture(t);
  fs.writeFileSync(path.join(fx.dir, 'definitions.json'), '{');
  await fx.start(fx.flow, { caps: { ...ALL_CAPS, claude: { ...ALL_CAPS.claude, readOnly: false } } });
  const meta = await (await get(META)).json();
  assert.ok(meta.problems.includes('Definitions file must contain a JSON array.'));
  assert.deepEqual(meta.flows.map((f: { id: string }) => f.id), ['design-then-implement', 'sdd', 'flow']);
  for (const flow of meta.flows) {
    assert.equal(flow.available, true);
    assert.equal(flow.def.nodes[0].roles[0].model, COMBOS[0].model);
    assert.equal(flow.def.nodes[0].roles[0].effort, COMBOS[0].effort);
    assert.ok(flow.preflight.some((p: string) => /claude.*읽기 전용/.test(p)));
  }
});

test('meta carries geminiWrite from the caps', async (t) => {
  const fx = fixture(t);
  await fx.start(fx.flow, { caps: { ...ALL_CAPS, gemini: { ...ALL_CAPS.gemini, fullWrite: false } } });
  const res = await get(META);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).geminiWrite, false);
});

test('meta lists the disabled AIs', async (t) => {
  const fx = fixture(t);
  await fx.start();
  const initial = await (await get(META)).json();
  assert.deepEqual(initial.disabledAis, []);
  const unread = { list: [], readAt: null };
  assert.deepEqual(initial.models, { claude: unread, codex: unread, gemini: unread }, 'a hub with a stand-in agent reads no real list');
  fx.save({ ...fx.flow, disabledAis: ['codex', 'claude'] });
  // Two saves within a millisecond can share a time, and the hub reads the file again only when the time has changed.
  fs.utimesSync(CONFIG_FILE, new Date(), new Date(Date.now() + 5000));
  const meta = await (await get(META)).json();
  assert.deepEqual(meta.disabledAis, ['codex']);
  assert.deepEqual(meta.combos.codex, []);
  assert.equal(meta.combos.claude.length, 1);
  assert.deepEqual(meta.problems, ['disabledAis[1] must be codex or gemini.']);
  const flow = meta.flows.find((f: { id: string }) => f.id === 'design-then-implement');
  assert.equal(flow.available, false);
  assert.ok(flow.reasons.every((reason: string) => reason.includes('Codex(GPT)가 꺼져 있음')), flow.reasons.join('\n'));
});

test('meta carries the pause percentages of the config', async (t) => {
  const fx = fixture(t);
  await fx.start();
  assert.deepEqual((await (await get(META)).json()).pauseAt, { claude: 80, codex: 80, gemini: 85 });
  fx.save({ ...fx.flow, pauseAt: { codex: 30, gemini: 0 } });
  // Two saves within a millisecond can share a time, and the hub reads the file again only when the time has changed.
  fs.utimesSync(CONFIG_FILE, new Date(), new Date(Date.now() + 5000));
  const meta = await (await get(META)).json();
  assert.deepEqual(meta.pauseAt, { claude: 80, codex: 30, gemini: 85 });
  assert.deepEqual(meta.problems, ['pauseAt.gemini must be an integer from 1 to 100.']);
});

test('meta lists the allowed commands without their run arrays', async (t) => {
  const fx = fixture(t);
  await fx.start({ ...fx.flow, commands: [
    { id: 'test', label: 'Run tests', cwd: 'worktree', needsApprove: true, run: [process.execPath, '--test'] },
    { id: 'lint', label: 'Lint', cwd: 'repo', needsApprove: false, run: [process.execPath, 'lint.js'], timeoutMs: 1000 },
    { id: 'shim', label: 'Shim', cwd: 'repo', needsApprove: true, run: ['npm.cmd'] },
  ] });
  const res = await get(META);
  assert.equal(res.status, 200);
  const meta = await res.json();
  assert.deepEqual(meta.commands, [
    { id: 'test', label: 'Run tests', cwd: 'worktree', needsApprove: true },
    { id: 'lint', label: 'Lint', cwd: 'repo', needsApprove: false },
  ]);
  assert.ok(meta.problems.includes('commands[2].run[0] needs a shell (.cmd or .bat); give an executable.'));
});

test('release only accepts a cookie-only decision and persists the abandoned attempt', async (t) => {
  const fx = fixture(t);
  const run = seedInterrupted(fx.dir);
  await fx.start(fx.flow, { termination: { ...TERMINATION, confirmEnded: async () => 'unknown' } });
  const awaiting = await until(() => detail(run.id), (r) => r.steps.chat.attempts[0].termination === 'unconfirmed');
  const release = { runId: run.id, nodeId: 'chat', visit: awaiting.steps.chat.pause!.visit, action: 'release' };
  const bearer = await socket(t, AUTH);
  const query = await socket(t, {}, `?token=${TOKEN}`);
  const cookie = await socket(t);
  for (const client of [bearer, query]) assert.equal((await decide(client, release)).ok, false);
  assert.equal((await detail(run.id)).rev, awaiting.rev);
  assert.equal((await decide(cookie, release)).ok, true);
  const closed = await detail(run.id);
  assert.equal(closed.steps.chat.attempts[0].termination, 'abandoned');
  assert.ok(closed.finishedAt);
});

test('release accepts visit zero for a run cancelled during its first attempt', async (t) => {
  const fx = fixture(t, { clone: true });
  fx.agent.script = (req) => {
    req.onHandle?.({ kind: 'codex-turn', threadId: 'fake-thread', turnId: 'fake-turn' });
    return FakeAgent.untilAborted(req, { terminationConfirmed: false });
  };
  await fx.start(fx.flow, { termination: { ...TERMINATION, confirmEnded: async () => 'unknown' } });
  const input: StartInput = { ...INPUT, defId: 'design-then-implement', startKind: 'implement' };
  const run = await startRun(input);
  await until(() => fx.agent.calls, (calls) => calls.length === 1);
  assert.equal((await post(`${RUNS}/${run.id}/cancel`)).status, 200);
  const cancelled = await until(() => detail(run.id), (r) => r.steps.implement.attempts[0].termination === 'unconfirmed');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.pauseSeq, 0);
  assert.equal((await post(`${RUNS}/${run.id}/resolve`, { nodeId: 'implement', action: 'recheck' })).status, 200);
  assert.equal((await detail(run.id)).steps.implement.attempts[0].termination, 'unconfirmed');
  assert.equal((await post(`${RUNS}/${run.id}/cleanup`)).status, 409);

  const cookie = await socket(t);
  const release = { runId: run.id, nodeId: 'implement', visit: 0, action: 'release' };
  for (const visit of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = await decide(cookie, { ...release, visit });
    assert.equal(invalid.ok, false);
    assert.match(invalid.error, /visit 값이 올바르지 않음/);
  }
  const invalidVersion = await decide(cookie, { ...release, visit: 1, artifactVersion: 0 });
  assert.equal(invalidVersion.ok, false);
  assert.match(invalidVersion.error, /artifactVersion 값이 올바르지 않음/);

  const released = await decide(cookie, release);
  assert.equal(released.ok, true, released.error);
  assert.equal((await detail(run.id)).steps.implement.attempts[0].termination, 'abandoned');
  assert.equal((await post(`${RUNS}/${run.id}/cleanup`)).status, 200);
  assert.equal(fs.existsSync(run.worktree!), false);
});

test('runs on one repository, its subfolder and its linked worktree go on while another of them is cancelled and cleaned up', async (t) => {
  const fx = fixture(t, { clone: true });
  const repo = path.join(fx.dir, 'repo');
  const sub = path.join(repo, 'sub');
  const linked = path.join(fx.dir, 'linked');
  git(repo, 'config', 'user.name', 'Flow test');
  git(repo, 'config', 'user.email', 'flow@example.invalid');
  git(repo, 'worktree', 'add', '--quiet', '--detach', linked);
  fs.mkdirSync(sub);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  fx.agent.script = async (req) => {
    if (!req.writes) return undefined;
    const name = path.basename(req.cwd);
    fs.writeFileSync(path.join(req.cwd, 'made-by-run.txt'), name);
    await Promise.race([held, FakeAgent.untilAborted(req)]);
    return undefined;
  };
  await fx.start({ ...fx.flow, repos: [...fx.flow.repos!, { id: 'sub', path: sub }, { id: 'linked', path: linked }] });
  const input = { ...INPUT, defId: 'design-then-implement', startKind: 'implement' as const };
  const started = await Promise.all([input, { ...input, repoId: 'sub' }, { ...input, repoId: 'linked' }].map((body) => startRun(body)));
  await until(() => fx.agent.calls, (calls) => calls.length === 3);
  assert.equal(new Set(started.map((r) => r.repoKey)).size, 1);

  const [gone, ...others] = started;
  // The clone brings the branch this checkout is on, which can itself be a flow branch.
  const ofRuns = (names: string[]) => names.filter((name) => started.some((r) => name.includes(r.id))).sort();
  const branches = () => ofRuns(git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/flow/').split('\n'));
  const registered = () => ofRuns(git(repo, 'worktree', 'list', '--porcelain').split('\n')
    .filter((line) => line.startsWith('branch refs/heads/')).map((line) => line.slice('branch refs/heads/'.length)));
  assert.deepEqual(branches(), started.map((r) => r.branch!).sort());
  assert.equal((await post(`${RUNS}/${gone.id}/cancel`)).status, 200);
  await until(() => detail(gone.id), (r) => r.steps.implement.attempts[0].termination === 'confirmed');
  assert.equal((await post(`${RUNS}/${gone.id}/cleanup`)).status, 200);

  assert.equal(fs.existsSync(gone.worktree!), false);
  const left = others.map((r) => r.branch!).sort();
  assert.deepEqual(branches(), left);
  assert.deepEqual(registered(), left);
  for (const { id, worktree } of others) {
    assert.equal(fs.readFileSync(path.join(worktree!, 'made-by-run.txt'), 'utf8'), id);
    assert.equal((await detail(id)).status, 'running');
  }

  release();
  for (const { id, worktree, baseCommit } of others) {
    const done = await until(() => detail(id), (r) => r.status !== 'running');
    assert.equal(done.status, 'done', JSON.stringify(done.steps));
    assert.equal(git(worktree!, 'diff', '--name-only', baseCommit!, 'HEAD').trim(), 'made-by-run.txt');
    assert.equal(git(worktree!, 'show', 'HEAD:made-by-run.txt'), id);
  }
});

test('a chat answer passes on the stop it names', async (t) => {
  const sent: unknown[][] = [];
  t.mock.method(FlowEngine.prototype, 'chatSend', async (...args: unknown[]) => { sent.push(args); });
  t.mock.method(FlowEngine.prototype, 'chatConfirm', async (...args: unknown[]) => { sent.push(args); });
  await fixture(t).start();
  const url = `${RUNS}/run1/chat`;
  assert.equal((await post(url, { nodeId: 'chat', text: '말', visit: -1 })).status, 400);
  assert.equal((await post(`${url}/confirm`, { nodeId: 'chat', visit: 'x' })).status, 400);
  assert.equal((await post(url, { nodeId: 'chat', text: '말', visit: 2 })).status, 202);
  assert.equal((await post(`${url}/confirm`, { nodeId: 'chat', visit: 3 })).status, 200);
  assert.equal((await post(`${url}/confirm`, { nodeId: 'chat' })).status, 200);
  assert.deepEqual(sent, [['run1', 'chat', '말', 2, undefined], ['run1', 'chat', 3], ['run1', 'chat', undefined]]);
});

test('flow_decision carries taskId and resolve needs visit with taskId', async (t) => {
  const fx = fixture(t, { clone: true });
  const decisions: Array<{ runId: string; d: Record<string, unknown> }> = [];
  const resolves: unknown[][] = [];
  t.mock.method(FlowEngine.prototype, 'decide', async (runId: string, d: Record<string, unknown>) => { decisions.push({ runId, d }); });
  t.mock.method(FlowEngine.prototype, 'resolve', async (...args: unknown[]) => { resolves.push(args); });
  await fx.start();
  const cookie = await socket(t);
  const decision = { runId: 'run1', nodeId: 'implement', visit: 3, action: 'rework_task', taskId: 'T1' };
  const result = await decide(cookie, decision);
  assert.equal(result.ok, true, result.error);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].runId, 'run1');
  assert.deepEqual([decisions[0].d.nodeId, decisions[0].d.visit, decisions[0].d.action, decisions[0].d.taskId], ['implement', 3, 'rework_task', 'T1']);
  assert.equal((await decide(cookie, { ...decision, taskId: '../T1' })).ok, false);
  assert.equal(decisions.length, 1);

  const url = `${RUNS}/run1/resolve`;
  const taskOnly = await post(url, { nodeId: 'implement', action: 'retry', taskId: 'T1' });
  assert.equal(taskOnly.status, 400);
  const badVisit = await post(url, { nodeId: 'implement', action: 'retry', visit: -1 });
  assert.equal(badVisit.status, 400);
  assert.match((await badVisit.json()).error, /visit 값이 올바르지 않음/);
  assert.deepEqual(resolves, []);
  assert.equal((await post(url, { nodeId: 'implement', action: 'skip', visit: 2 })).status, 200);
  assert.equal((await post(url, { nodeId: 'implement', action: 'retry', taskId: 'T1', visit: 2 })).status, 200);
  assert.equal((await post(url, { nodeId: 'implement', action: 'retry' })).status, 200);
  assert.deepEqual(resolves, [
    ['run1', 'implement', 'skip', { visit: 2 }], ['run1', 'implement', 'retry', { taskId: 'T1', visit: 2 }], ['run1', 'implement', 'retry'],
  ]);
});

test('a limit choice is checked before it reaches the engine', async (t) => {
  const fx = fixture(t, { clone: true });
  const choices: unknown[][] = [];
  t.mock.method(FlowEngine.prototype, 'chooseLimit', async (...args: unknown[]) => { choices.push(args); });
  await fx.start();
  const url = `${RUNS}/run1/limit`;
  const role = { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' };
  const use = { nodeId: 'check', visit: 3, action: 'use', picks: [{ list: 0, role }] };
  for (const [body, error] of [
    [{ ...use, extra: true }, /알 수 없는 필드: extra/],
    [{ ...use, nodeId: '../check' }, /nodeId id가 올바르지 않음/],
    [{ ...use, visit: undefined }, /visit 값이 올바르지 않음/],
    [{ ...use, visit: '3' }, /visit 값이 올바르지 않음/],
    [{ ...use, taskId: '../T1' }, /taskId id가 올바르지 않음/],
    [{ ...use, action: 'skip' }, /action 값이 올바르지 않음/],
    [{ ...use, picks: undefined }, /picks 값이 배열이 아님/],
    [{ ...use, picks: { list: 0, role } }, /picks 값이 배열이 아님/],
    [{ ...use, action: 'ignore' }, /picks/],
    [{ ...use, action: 'auto', on: true }, /picks/],
    [{ ...use, on: true }, /on은 auto와 함께만 보냄/],
    ...[undefined, 'true', 1, null].map((on) => [{ nodeId: 'check', visit: 3, action: 'auto', on }, /on 값이 올바르지 않음/] as const),
    [{ ...use, picks: [null] }, /picks 값이 올바르지 않음/],
    [{ ...use, picks: [{ list: 0 }] }, /picks 값이 올바르지 않음/],
    [{ ...use, picks: [{ list: 0, role, extra: 1 }] }, /알 수 없는 필드: extra/],
    [{ ...use, picks: [{ list: -1, role }] }, /list 값이 올바르지 않음/],
    [{ ...use, picks: [{ list: 0, role: { ...role, by: 'x' } }] }, /알 수 없는 필드: by/],
    [{ ...use, picks: [{ list: 0, role: { ...role, ai: 'other' } }] }, /ai 값이 올바르지 않음/],
    [{ ...use, picks: [{ list: 0, role: { ...role, model: 4 } }] }, /model 값이/],
    [{ ...use, picks: [{ list: 0, role: { ...role, effort: ' ' } }] }, /effort 값이/],
  ] as const) {
    const res = await post(url, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error, error);
  }
  assert.deepEqual(choices, []);
  assert.equal((await post(url, use)).status, 200);
  assert.equal((await post(url, { nodeId: 'check', visit: 3, taskId: 'T1', action: 'ignore' })).status, 200);
  assert.equal((await post(url, { nodeId: 'check', visit: 3, action: 'auto', on: false })).status, 200);
  assert.equal((await post(url, { nodeId: 'check', visit: 3, taskId: 'T1', action: 'auto', on: true })).status, 200);
  assert.deepEqual(choices, [
    ['run1', 'check', { visit: 3, action: 'use', picks: [{ list: 0, role }] }],
    ['run1', 'check', { visit: 3, taskId: 'T1', action: 'ignore' }],
    ['run1', 'check', { visit: 3, action: 'auto', on: false }],
    ['run1', 'check', { visit: 3, taskId: 'T1', action: 'auto', on: true }],
  ]);
});

test('a run waiting on a limit goes on with the picked model', async (t) => {
  const fx = fixture(t, { clone: true });
  await fx.start(fx.flow, {
    aiInstalled: (ai) => ai !== 'gemini',
    limits: async (ai, model) => ({ ai, model, readAt: Date.now(), limits: ai === 'codex' ? { fiveHour: { usedPercent: 90, resetsAt: null }, updatedAt: 0 } : null }),
  });
  const wait = async (id: string, nodeId: string) => {
    const run = await until(() => detail(id), (r) => r.steps[nodeId].pause?.kind === 'limit_wait');
    return run.steps[nodeId].pause!;
  };
  const role = (ai: string) => COMBOS.find((c) => c.ai === ai)!;
  const { id } = await startRun({ ...INPUT, defId: 'design-then-implement', startKind: 'implement' });
  const url = `${RUNS}/${id}/limit`;
  const { visit } = await wait(id, 'implement');
  const before = await detail(id);
  const absent = await post(url, { nodeId: 'implement', visit, action: 'use', picks: [{ list: 0, role: role('gemini') }] });
  assert.equal(absent.status, 400);
  assert.match((await absent.json()).error, /Gemini가 이 PC에 설치되어 있지 않음/);
  assert.equal((await post(url, { nodeId: 'implement', visit, taskId: 'T1', action: 'ignore' })).status, 409);
  assert.equal((await post(url, { nodeId: 'implement', visit: visit + 1, action: 'ignore' })).status, 409);
  assert.equal((await detail(id)).rev, before.rev);

  const chosen = await post(url, { nodeId: 'implement', visit, action: 'use', picks: [{ list: 0, role: role('claude') }] });
  assert.equal(chosen.status, 200);
  assert.deepEqual(await chosen.json(), { ok: true });
  await wait(id, 'review');
  const { implement } = (await detail(id)).steps;
  assert.deepEqual(implement.attempts.map((a) => [a.ai, a.insteadOf?.model]), [['claude', 'codex-m']]);
});

test('a wait saved before the update goes on by itself once it is turned on', async (t) => {
  const fx = fixture(t, { clone: true });
  const hub = await fx.start(fx.flow, {
    limits: async (ai, model) => ({ ai, model, readAt: Date.now(), limits: ai === 'codex' ? { fiveHour: { usedPercent: 90, resetsAt: null }, updatedAt: 0 } : null }),
  });
  const { id } = await startRun({ ...INPUT, defId: 'design-then-implement', startKind: 'implement' });
  const waiting = await until(() => detail(id), (r) => r.steps.implement.pause?.kind === 'limit_wait');
  await hub.stop();
  const pause = waiting.steps.implement.pause!;
  assert.ok(pause.kind === 'limit_wait');
  delete pause.autoResume;
  pause.resetsAt = Date.now() - 3_600_000;
  seedRun(path.join(fx.dir, 'runs'), waiting);

  await fx.start();
  await until(() => post(`${RUNS}/${id}/limit`, { nodeId: 'implement', visit: pause.visit - 1, action: 'auto', on: true }).then((res) => res.json()),
    ({ error }) => /정지가 바뀌었음/.test(error));
  assert.equal((await detail(id)).rev, waiting.rev, 'opening it with the time long past does not move it');
  assert.equal((await post(`${RUNS}/${id}/limit`, { nodeId: 'implement', visit: pause.visit, action: 'auto', on: true })).status, 200);
  const done = await until(() => detail(id), (r) => r.status === 'done');
  assert.deepEqual(done.decisions.map((d) => [d.nodeId, d.visit, d.action, d.by]), [['implement', pause.visit, 'auto_resume', 'auto']]);
});

async function cancelledRun(): Promise<FlowRun> {
  const { id } = await startRun();
  await until(() => detail(id), (r) => r.steps.chat.pause?.kind === 'chat');
  assert.equal((await post(`${RUNS}/${id}/question`, QUESTION)).status, 409, 'a run that has not ended');
  assert.equal((await post(`${RUNS}/${id}/cancel`)).status, 200);
  return until(() => detail(id), (r) => r.finishedAt !== undefined);
}

test('a question goes to the engine and its answer comes with the run', async (t) => {
  const fx = fixture(t, { clone: true });
  await fx.start();
  const { id } = await cancelledRun();
  const local = await socket(t);
  const remote = await socket(t, REMOTE);
  const asked = await post(`${RUNS}/${id}/question`, QUESTION);
  assert.equal(asked.status, 202);
  const reply = await asked.json();
  assert.deepEqual(Object.keys(reply), ['id']);
  const { run, card } = await until(() => local.inbox.find((m) => m.type === 'flow_run' && m.card.asked?.status === 'done'), Boolean);
  assert.deepEqual(card.asked, { id: reply.id, status: 'done' });
  assert.equal(run.id, id);
  const [{ text, ai, model, effort, answer }] = run.questions;
  assert.deepEqual({ text, ai, model, effort }, QUESTION);
  assert.match(answer, /^question answer/);
  assert.equal(remote.inbox.some((m) => String(m.type).startsWith('flow_')), false);
});

test('a question with an unknown field or without a model is refused', async (t) => {
  const asked: unknown[][] = [];
  t.mock.method(FlowEngine.prototype, 'askRun', async (...args: unknown[]) => { asked.push(args); return 'q1'; });
  await fixture(t).start();
  const url = `${RUNS}/run1/question`;
  for (const [body, error] of [
    [{ ...QUESTION, extra: true }, /알 수 없는 필드: extra/],
    [{ ...QUESTION, questionId: 'q1' }, /알 수 없는 필드: questionId/],
    [{ ...QUESTION, text: undefined }, /text 값이/],
    [{ ...QUESTION, text: ' \n' }, /text 값이/],
    [{ ...QUESTION, text: 1 }, /text 값이/],
    [{ ...QUESTION, ai: undefined }, /ai 값이 올바르지 않음/],
    [{ ...QUESTION, ai: 'other' }, /ai 값이 올바르지 않음/],
    [{ ...QUESTION, model: undefined }, /model 값이/],
    [{ ...QUESTION, model: 4 }, /model 값이/],
    [{ ...QUESTION, effort: undefined }, /effort 값이/],
  ] as const) {
    const res = await post(url, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error, error);
  }
  assert.deepEqual(asked, []);
  assert.equal((await post(url, QUESTION)).status, 202);
  assert.deepEqual(asked, [['run1', QUESTION]]);
});

test('a question is stopped by its id', async (t) => {
  const fx = fixture(t, { clone: true });
  fx.agent.script = (req, role) => (role === 'question' ? FakeAgent.untilAborted(req) : undefined);
  await fx.start();
  const { id } = await cancelledRun();
  const { id: questionId } = await (await post(`${RUNS}/${id}/question`, QUESTION)).json();
  const url = `${RUNS}/${id}/question/stop`;
  assert.equal((await post(url)).status, 400);
  assert.equal((await post(url, { questionId: '../q' })).status, 400);
  assert.equal((await post(url, { questionId, text: 'x' })).status, 400);
  assert.equal((await post(url, { questionId: 'nope' })).status, 404);
  assert.equal((await detail(id)).questions?.[0].status, 'running');

  const stopped = await post(url, { questionId });
  assert.deepEqual([stopped.status, await stopped.json()], [200, { ok: true }]);
  await until(() => detail(id), (r) => r.questions?.[0].status === 'stopped');
  const again = await post(url, { questionId });
  assert.deepEqual([again.status, await again.json()], [409, { error: '이미 끝난 질문' }]);
});

test('flow_decision carries rulings and refuses bad values', async (t) => {
  const fx = fixture(t, { clone: true });
  const decisions: Array<Record<string, unknown>> = [];
  t.mock.method(FlowEngine.prototype, 'decide', async (_runId: string, d: Record<string, unknown>) => { decisions.push(d); });
  await fx.start();
  const cookie = await socket(t);
  const decision = { runId: 'run1', nodeId: 'implement', visit: 3, action: 'rule_findings' };
  const result = await decide(cookie, { ...decision, rulings: { F1: 'fix', F2: 'keep' } });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(decisions.map((d) => [d.action, d.rulings]), [['rule_findings', { F1: 'fix', F2: 'keep' }]]);
  for (const rulings of [{ F1: 'maybe' }, { F1: null }, ['fix'], 'fix', null]) {
    const refused = await decide(cookie, { ...decision, rulings });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /rulings 값이 올바르지 않음/);
  }
  assert.equal(decisions.length, 1);
  assert.equal((await decide(cookie, decision)).ok, true);
  assert.equal('rulings' in decisions[1], false);
});

test('flow_decision carries choices and refuses bad values', async (t) => {
  const fx = fixture(t, { clone: true });
  const decisions: Array<Record<string, unknown>> = [];
  t.mock.method(FlowEngine.prototype, 'decide', async (_runId: string, d: Record<string, unknown>) => { decisions.push(d); });
  await fx.start();
  const cookie = await socket(t);
  const decision = { runId: 'run1', nodeId: 'approve', visit: 3, action: 'reject' };
  const result = await decide(cookie, { ...decision, choices: { D1: 'fix', D2: 'keep' } });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(decisions[0].choices, { D1: 'fix', D2: 'keep' });
  for (const choices of [{ D1: 'later' }, ['fix'], 'fix', null]) {
    const refused = await decide(cookie, { ...decision, choices });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /choices 값이 올바르지 않음/);
  }
  assert.equal((await decide(cookie, decision)).ok, true);
  assert.deepEqual([decisions.length, 'choices' in decisions[1]], [2, false]);
});

test('a decision of the dashboard may not say it came from Telegram', async (t) => {
  const fx = fixture(t, { clone: true });
  const decisions: unknown[] = [];
  t.mock.method(FlowEngine.prototype, 'decide', async (_runId: string, d: unknown) => { decisions.push(d); });
  await fx.start();
  const cookie = await socket(t);
  const refused = await decide(cookie, { runId: 'run1', nodeId: 'implement', visit: 3, action: 'rule_findings', rulings: { F1: 'fix' }, via: 'telegram' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /via/);
  assert.equal(decisions.length, 0);
});

test('the approval of a push carries what was seen, and an AI task is answered through flow_decision', async (t) => {
  const fx = fixture(t, { clone: true });
  const decisions: Array<Record<string, unknown>> = [];
  t.mock.method(FlowEngine.prototype, 'decide', async (_runId: string, d: Record<string, unknown>) => { decisions.push(d); });
  await fx.start();
  const cookie = await socket(t);
  const approval = { runId: 'run1', nodeId: 'approve', visit: 3, action: 'approve', artifactVersion: 1 };
  const seen = { be: { head: 'a1', remote: 'b2' }, fe: { head: 'c3', remote: null } };
  const result = await decide(cookie, { ...approval, seen });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(decisions[0].seen, seen);
  for (const wrong of [[], 'a1', null, { be: 'a1' }, { be: { head: 'a1' } }, { be: { head: 'a1', remote: 2 } }]) {
    const refused = await decide(cookie, { ...approval, seen: wrong });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /seen 값이 올바르지 않음/);
  }
  assert.equal((await decide(cookie, approval)).ok, true);
  assert.equal('seen' in decisions[1], false);
  assert.equal((await decide(cookie, { ...approval, artifactVersion: undefined, action: 'job_answer', comment: '왼쪽', photos: ['p1'] })).ok, true);
  assert.equal((await decide(cookie, { ...approval, artifactVersion: undefined, action: 'job_retest' })).ok, true);
  assert.deepEqual(decisions.slice(2).map((d) => [d.action, d.comment, d.photos]), [['job_answer', '왼쪽', ['p1']], ['job_retest', undefined, undefined]]);
});

test('the push preview is read for the step it names', async (t) => {
  const asked: unknown[][] = [];
  const preview = { pushStep: 'push', retest: null, result: null, repos: [] };
  t.mock.method(FlowEngine.prototype, 'pushPreview', async (...args: unknown[]) => {
    asked.push(args);
    if (args[1] === 'plan') throw new FlowError('conflict', '기다리는 결정이 없음');
    return preview;
  });
  await fixture(t).start();
  const url = `${RUNS}/run1/push-preview`;
  const res = await get(`${url}?node=approve`);
  assert.deepEqual([res.status, await res.json()], [200, { preview }]);
  const refused = await get(`${url}?node=plan`);
  assert.deepEqual([refused.status, await refused.json()], [409, { error: '기다리는 결정이 없음' }]);
  for (const query of ['', '?node=', '?node=../plan']) assert.equal((await get(url + query)).status, 400, query);
  assert.equal((await get(`${url}?node=approve`, REMOTE)).status, 404);
  assert.deepEqual(asked, [['run1', 'approve'], ['run1', 'plan']]);
});

test('loop decisions pass through flow_decision', async (t) => {
  const fx = fixture(t, { clone: true });
  const decisions: Array<Record<string, unknown>> = [];
  t.mock.method(FlowEngine.prototype, 'decide', async (_runId: string, d: Record<string, unknown>) => { decisions.push(d); });
  await fx.start();
  const cookie = await socket(t);
  for (const action of ['loop_more', 'loop_next_model']) {
    const result = await decide(cookie, { runId: 'run1', nodeId: 'loop', visit: 4, action });
    assert.equal(result.ok, true, result.error);
  }
  assert.deepEqual(decisions.map((d) => [d.nodeId, d.visit, d.action]), [['loop', 4, 'loop_more'], ['loop', 4, 'loop_next_model']]);
  assert.equal((await decide(cookie, { runId: 'run1', nodeId: 'loop', visit: 4, action: 'loop_forever' })).ok, false);
  assert.equal(decisions.length, 2);
});

test('cleanup answers 409 while the worktree folder is in use and finishes on a later cleanup', {
  skip: process.platform !== 'win32' && 'only Windows refuses to delete a process working directory',
}, async (t) => {
  const fx = fixture(t, { clone: true });
  await fx.start();
  const run = await startRun();
  await until(() => detail(run.id), (r) => r.steps.chat.pause?.kind === 'chat');
  assert.equal((await post(`${RUNS}/${run.id}/cancel`)).status, 200);
  const cancelled = await until(() => detail(run.id), (r) => r.status === 'cancelled');
  const { worktree, branch } = cancelled;
  assert.ok(worktree && branch);
  const repo = path.join(fx.dir, 'repo');
  const hasBranch = () => git(repo, 'branch', '--list', branch).trim() === branch;
  const url = `${RUNS}/${run.id}/cleanup`;

  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: worktree, stdio: 'ignore', windowsHide: true });
  try {
    await once(holder, 'spawn');
    for (const attempt of ['registered worktree', 'folder left after git dropped the registration']) {
      const busy = await post(url);
      assert.equal(busy.status, 409, attempt);
      assert.deepEqual(await busy.json(), { error: WORKTREE_IN_USE }, attempt);
      const kept = await detail(run.id);
      assert.deepEqual([kept.worktree, kept.branch], [worktree, branch], attempt);
      assert.equal(hasBranch(), true, attempt);
    }
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) {
      holder.kill();
      await once(holder, 'exit');
    }
  }

  assert.equal((await post(url)).status, 200);
  const cleaned = await detail(run.id);
  assert.deepEqual([cleaned.worktree, cleaned.branch], [undefined, undefined]);
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(hasBranch(), false);
});

test('a run over several repositories is started and cleaned up over HTTP, one repository, the rest and the run folder', async (t) => {
  const fx = fixture(t);
  const repoIds = ['be', 'fe', 'portal'];
  const repos = repoIds.map((id) => ({ id, path: makeRepo(path.join(fx.dir, 'sources', id)) }));
  await fx.start({ ...fx.flow, repos, repoGroups: [{ id: 'senate', name: '상원 전체', repoIds }] });
  const { repoId: _, ...input } = INPUT;
  for (const [body, error] of [
    [{ ...input }, /repoId id가 올바르지 않음/],
    [{ ...input, repoIds: 'be' }, /repoIds 값이 배열이 아님/],
    [{ ...input, repoIds: ['be', '../fe'] }, /repoIds id가 올바르지 않음/],
    [{ ...input, repoIds: [] }, /id가 올바르지 않음/],
    [{ ...input, repoIds, repoId: 'be' }, /함께 쓸 수 없음/],
    [{ ...input, repoIds, repoGroupName: 1 }, /repoGroupName 값이 문자열이 아님/],
  ] as const) {
    const res = await post(RUNS, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error, error);
  }
  const single = await startRun({ ...input, repoIds: ['fe'] });
  assert.deepEqual([single.repoId, single.repos], ['fe', undefined]);
  assert.equal((await startRun({ ...input, repoIds: ['be', 'fe'], repoGroupName: '상원 전체' })).repoGroupName, undefined);

  const { id } = await startRun({ ...input, repoIds, repoGroupName: '상원 전체' });
  await until(() => detail(id), (r) => r.steps.chat.pause?.kind === 'chat');
  const card = (await (await get(RUNS)).json()).runs.find((c: { id: string }) => c.id === id);
  assert.deepEqual([card.repoId, card.repoIds, card.repoGroupName], ['be', repoIds, '상원 전체']);
  assert.equal((await post(`${RUNS}/${id}/cancel`)).status, 200);
  await until(() => detail(id), (r) => r.status === 'cancelled');

  const url = `${RUNS}/${id}/cleanup`;
  for (const body of [{ repoId: 'other' }, { repoId: '../be' }, { repoId: null }, { repo: 'be' }]) {
    assert.equal((await post(url, body)).status, 400, JSON.stringify(body));
  }
  const states = (run: FlowRun) => run.repos!.map(({ state }) => state);
  assert.deepEqual(states(await detail(id)), ['ready', 'ready', 'ready']);
  assert.equal((await post(url, { repoId: 'fe' })).status, 200);
  assert.deepEqual(states(await detail(id)), ['ready', 'cleaned', 'ready']);

  // A folder that is not the one the hub made is kept, first for one repository and then around all of them.
  const local = await socket(t);
  const root = runLocation(id).worktree;
  const portal = runLocation(id, 'portal').worktree;
  const swap = (folder: string) => {
    fs.renameSync(folder, path.join(fx.dir, `${path.basename(folder)}-away`));
    fs.mkdirSync(folder);
  };
  swap(portal);
  const partly = await post(url);
  assert.equal(partly.status, 409);
  const { error } = await partly.json();
  assert.ok(error.includes(portal) && !error.includes('be:'), error);
  const sent = await until(() => local.inbox.findLast((m) => m.type === 'flow_run' && m.run.id === id && m.run.leftovers), Boolean);
  assert.deepEqual(states(sent.run), ['cleaned', 'cleaned', 'ready']);
  assert.deepEqual(sent.run.leftovers.map((left: { repoId: string }) => left.repoId), ['portal']);

  fs.rmdirSync(portal);
  swap(root);
  assert.equal((await post(url)).status, 409);
  const onlyRoot = await detail(id);
  assert.deepEqual([states(onlyRoot), onlyRoot.worktree], [['cleaned', 'cleaned', 'cleaned'], root]);
  fs.rmdirSync(root);
  fs.renameSync(path.join(fx.dir, `${id}-away`), root);
  assert.equal((await postRaw(url)).status, 200);
  assert.equal(fs.existsSync(root), false);
  const cleaned = await detail(id);
  assert.deepEqual([cleaned.worktree, cleaned.branch, cleaned.leftovers], [undefined, undefined, undefined]);
});

test('a hub that cannot bind leaves a live run file and its handles alone, including when stopped', async (t) => {
  const fx = fixture(t);
  const run = seedInterrupted(fx.dir);
  const file = path.join(fx.dir, 'runs', `${run.id}.json`);
  const bytes = fs.readFileSync(file);
  const listener = http.createServer();
  await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(PORT, '::1', resolve));
  t.after(() => new Promise<void>((resolve) => listener.close(() => resolve())));
  let ends = 0;
  const hub = new HubServer({
    hub: { host: '::1', port: PORT, token: TOKEN }, flow: fx.flow, notifications: { desktop: false, sound: false },
  }, { flow: { dir: fx.dir, termination: {
    confirmEnded: async () => 'running',
    endHandle: async () => { ends++; },
  }, models: NO_MODELS }, readGeminiLimits: async () => null });
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  await assert.rejects(hub.start(), { code: 'EADDRINUSE' });
  await hub.stop();
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(ends, 0);
});

test('a malformed run is reported and does not block recovery or later writes', async (t) => {
  const fx = fixture(t, { clone: true });
  const run = seedInterrupted(fx.dir);
  const sdd = PRESETS.find(({ id }) => id === 'sdd')!;
  const plan = { id: 'plan-v1', nodeId: 'plan', kind: 'plan', version: 1, file: 'plan.md', active: true };
  const inPlan = { ...run, definition: sdd, status: 'awaiting', current: 'implement' };
  const odd = {
    'a-task': { ...inPlan, steps: { implement: { ...emptyStep('implement', { status: 'awaiting' }), tasks: { T1: null } } } },
    'a-plan': { ...inPlan, artifacts: [{ ...plan, tasks: 'T1' }], steps: { implement: emptyStep('implement', { status: 'awaiting', tasks: {} }) } },
  };
  for (const [id, value] of Object.entries(odd)) fs.writeFileSync(path.join(fx.dir, 'runs', `${id}.json`), JSON.stringify({ ...value, id }));
  for (const [id, lost] of [['broken', 'steps'], ['wordless', 'instruction']]) {
    fs.writeFileSync(path.join(fx.dir, 'runs', `${id}.json`), JSON.stringify({ ...run, id, [lost]: undefined }));
  }
  await fx.start();
  assert.equal((await detail(run.id)).status, 'aborted');
  const reported = ['a-plan', 'a-task', 'broken', 'wordless'].map((id) => `실행 파일을 읽지 못함: ${id}.json`);
  assert.deepEqual((await (await get(META)).json()).problems.filter((p: string) => p.includes('.json')).sort(), reported);
  const local = await socket(t);
  const { problems, runs } = await until(() => local.inbox.find((m) => m.type === 'flow_runs'), Boolean);
  assert.deepEqual(problems.sort(), reported);
  assert.deepEqual(runs.map((card: { id: string }) => card.id), [run.id]);
  const told = await until(() => fs.existsSync(path.join(fx.dir, 'notices.json')) && JSON.parse(fs.readFileSync(path.join(fx.dir, 'notices.json'), 'utf8')), Boolean);
  assert.deepEqual(Object.keys(told), [run.id]);
  assert.ok((await startRun()).id);
});

test('a failed recovery reports the error and exits the temporary write gate', async (t) => {
  const fx = fixture(t, { clone: true });
  seedInterrupted(fx.dir);
  const recovery = t.mock.method(RunStore.prototype, 'markInterrupted', () => { throw new Error('test recovery failure'); });
  try {
    await fx.start();
    assert.ok((await (await get(META)).json()).problems.some((p: string) => p.includes('test recovery failure')));
    assert.equal((await post(RUNS, INPUT)).status, 201);
    assert.equal((await post(RUNS, { ...INPUT, repoId: 'missing' })).status, 400);
  } finally {
    recovery.mock.restore();
  }
});

test('flow assets and feature advertising require a hub token', async (t) => {
  const fx = fixture(t);
  const hub = new HubServer({ hub: { host: '::1', port: PORT }, flow: fx.flow, notifications: { desktop: false, sound: false } },
    { flow: { dir: fx.dir, models: NO_MODELS }, readGeminiLimits: async () => null });
  t.after(async () => {
    await hub.stop();
    fs.rmSync(fx.dir, { recursive: true, force: true });
  });
  await hub.start();
  assert.equal((await get(META, {})).status, 401);
  const dash = await socket(t, {});
  const info = await until(() => dash.inbox.find((m) => m.type === 'hub_info'), Boolean);
  assert.equal(info.features.includes('flow'), false);
});

test('an authenticated request to the same machine on its bound interface can shut down gracefully', async (t) => {
  const host = Object.values(os.networkInterfaces()).flat().find((entry) =>
    entry && !entry.internal && isIP(entry.address) === 4)?.address;
  if (process.env.FLOW_TEST_LAN !== '1') return t.skip('binds a LAN address, which can raise a firewall prompt; set FLOW_TEST_LAN=1 to run');
  if (!host) return t.skip('no non-loopback IPv4 interface');
  let shutdown = false;
  const hub = new HubServer({ hub: { host, port: PORT, token: TOKEN }, notifications: { desktop: false, sound: false } },
    { onShutdown: () => { shutdown = true; }, readGeminiLimits: async () => null });
  t.after(() => hub.stop());
  await hub.start();
  const url = `http://${host}:${PORT}/api/shutdown`;
  const request = (headers: Record<string, string>) => fetch(url, {
    method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', ...headers },
  });
  assert.equal((await request({})).status, 401);
  assert.equal((await request(AUTH)).status, 200);
  await until(() => shutdown, Boolean);
});

const DEFS = '/api/flows/definitions';
const SDD = PRESETS.find((preset) => preset.id === 'sdd')!;
const editable = () => ({ nodes: structuredClone(SDD.nodes), edges: structuredClone(SDD.edges) });
const storedShape = <T extends { nodes: StepNode[] }>(entry: T) => ({ ...entry, nodes: entry.nodes.map(toStoredShape) });

async function readDefs() {
  const res = await get(DEFS);
  assert.equal(res.status, 200);
  return res.json();
}

async function saveDef(url: string, body: object, status: number) {
  const res = await post(url, body);
  assert.equal(res.status, status, await res.clone().text());
  return res.json();
}

test('definition routes create, overwrite and delete user flows with the file hash', async (t) => {
  const fx = fixture(t);
  await fx.start({ ...fx.flow, allowFullAccessImplement: false });
  const file = path.join(fx.dir, 'definitions.json');
  const empty = await readDefs();
  assert.deepEqual({ ...empty, presets: empty.presets.map((p: { id: string }) => p.id) },
    { hash: 'none', presets: PRESETS.map(({ id }) => id), defs: [], problems: [], allowFullAccess: false, allowAiWork: false });
  assert.deepEqual(empty.presets, JSON.parse(JSON.stringify(PRESETS)));

  const created = await saveDef(DEFS, { name: '내 SDD', ...editable(), baseHash: empty.hash }, 201);
  assert.match(created.id, /^flow-[a-z0-9]{8}$/);
  assert.deepEqual(created.warnings, {});
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved, [storedShape({ id: created.id, name: '내 SDD', ...editable() })]);
  assert.equal(JSON.stringify(saved).includes(COMBOS[0].model), false, 'policy defaults are not stored');
  const listed = await readDefs();
  assert.equal(listed.hash, created.hash);
  assert.deepEqual(listed.defs, saved);
  assert.ok((await (await get(META)).json()).flows.some((f: { id: string }) => f.id === created.id));

  const changed = editable();
  changed.nodes[0].label = '설계';
  const url = `${DEFS}/${created.id}`;
  const updated = await saveDef(url, { name: '고친 SDD', ...changed, baseHash: created.hash }, 200);
  assert.equal(updated.id, created.id);
  assert.notEqual(updated.hash, created.hash);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [storedShape({ id: created.id, name: '고친 SDD', ...changed })]);

  const before = fs.readFileSync(file);
  const stale = await saveDef(url, { name: '옛 해시', ...editable(), baseHash: created.hash }, 409);
  assert.ok(stale.error);
  assert.equal((await saveDef(`${url}/delete`, { baseHash: created.hash }, 409)).error, stale.error);
  await saveDef(`${DEFS}/sdd`, { name: 'x', ...editable(), baseHash: updated.hash }, 403);
  await saveDef(`${DEFS}/sdd/delete`, { baseHash: updated.hash }, 403);
  for (const missing of ['missing', 'SDD']) {
    await saveDef(`${DEFS}/${missing}`, { name: 'x', ...editable(), baseHash: updated.hash }, 404);
    await saveDef(`${DEFS}/${missing}/delete`, { baseHash: updated.hash }, 404);
  }
  assert.deepEqual(fs.readFileSync(file), before);

  const deleted = await saveDef(`${url}/delete`, { baseHash: updated.hash }, 200);
  assert.deepEqual(Object.keys(deleted), ['hash']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), []);
  assert.deepEqual((await readDefs()).defs, []);
  assert.equal((await readDefs()).hash, deleted.hash);
});

test('definition routes reject bad ids and bodies with plain 400s and invalid graphs with structured 400s', async (t) => {
  const fx = fixture(t);
  await fx.start();
  const file = path.join(fx.dir, 'definitions.json');
  const { hash } = await readDefs();
  const body = { name: '새 흐름', ...editable(), baseHash: hash };
  for (const [url, sent] of [
    [`${DEFS}/bad.id`, body], [`${DEFS}/bad.id/delete`, { baseHash: hash }],
    [DEFS, { ...body, name: ' ' }], [DEFS, { ...body, name: 1 }], [DEFS, { ...body, baseHash: 1 }],
    [DEFS, { ...body, id: 'chosen' }], [DEFS, { ...body, preset: true }],
  ] as const) {
    const res = await post(url, sent);
    assert.equal(res.status, 400, `${url} ${JSON.stringify(sent)}`);
    const reply = await res.json();
    assert.equal(typeof reply.error, 'string');
    assert.equal(reply.errors, undefined);
  }
  const extraDelete = await post(`${DEFS}/x/delete`, { baseHash: hash, name: 'x' });
  assert.equal(extraDelete.status, 400);
  for (const url of [`${DEFS}/`, `${DEFS}/a/b`, `${DEFS}/a/delete/x`]) assert.equal((await post(url, body)).status, 404, url);

  const noRole = editable();
  delete noRole.nodes.find((node) => node.id === 'final-review')!.ai;
  const missing = await saveDef(DEFS, { ...body, ...noRole }, 400);
  assert.equal(missing.error, '정의가 올바르지 않음');
  assert.ok(missing.errors.some((e: { code: string; nodeId?: string }) => e.code === 'missing_field' && e.nodeId === 'final-review'),
    JSON.stringify(missing.errors));

  const cycle = editable();
  cycle.edges.push({ from: 'report', to: 'chat', kind: 'next' });
  const looped = await saveDef(DEFS, { ...body, ...cycle }, 400);
  assert.ok(looped.errors.some((e: { code: string }) => e.code === 'cycle'), JSON.stringify(looped.errors));

  const badField = editable();
  Object.assign(badField.nodes[0], { label: 5 });
  const shape = await saveDef(DEFS, { ...body, ...badField }, 400);
  assert.deepEqual(shape.errors.map((e: { code: string; nodeId?: string }) => [e.code, e.nodeId]), [['bad_value', 'chat']]);

  assert.equal(fs.existsSync(file), false, 'nothing is written for a rejected save');

  const offCombo = editable();
  offCombo.nodes[0].model = 'not-allowed';
  const warned = await saveDef(DEFS, { ...body, ...offCombo }, 201);
  assert.ok(warned.warnings.chat?.length, JSON.stringify(warned.warnings));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].nodes[0].roles[0].model, 'not-allowed');
});

test('definition routes keep broken entries and refuse a file that is not a JSON array', async (t) => {
  const fx = fixture(t);
  const file = path.join(fx.dir, 'definitions.json');
  const broken = '{ "id": "broken", "name": 1 }';
  fs.writeFileSync(file, `[\n  ${broken},\n  ${JSON.stringify({ id: 'mine', name: '내 흐름', ...editable() })}\n]\n`);
  await fx.start();
  const listed = await readDefs();
  assert.deepEqual(listed.defs.map((d: { id: string }) => d.id), ['mine']);
  assert.deepEqual(listed.problems, ['Definition "broken" has invalid fields.']);

  const updated = await saveDef(`${DEFS}/mine`, { name: '고침', ...editable(), baseHash: listed.hash }, 200);
  assert.ok(fs.readFileSync(file, 'utf8').includes(broken));
  await saveDef(`${DEFS}/mine/delete`, { baseHash: updated.hash }, 200);
  assert.ok(fs.readFileSync(file, 'utf8').includes(broken));
  await saveDef(`${DEFS}/broken`, { name: 'x', ...editable(), baseHash: (await readDefs()).hash }, 404);

  const bytes = Buffer.from('{"not": "an array"}');
  fs.writeFileSync(file, bytes);
  const notArray = await readDefs();
  assert.deepEqual([notArray.defs, notArray.problems], [[], ['Definitions file must contain a JSON array.']]);
  const refused = await saveDef(DEFS, { name: 'x', ...editable(), baseHash: notArray.hash }, 409);
  assert.match(refused.error, /올바른 JSON 배열이 아님/);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('definition writes stay open while recovery gates run writes', async (t) => {
  const fx = fixture(t);
  seedInterrupted(fx.dir);
  const recover = deferred<'ended'>();
  try {
    await fx.start(fx.flow, { termination: { ...TERMINATION, confirmEnded: async () => recover.promise } });
    assert.equal((await post(RUNS, INPUT)).status, 409);
    const created = await saveDef(DEFS, { name: '복구 중', ...editable(), baseHash: (await readDefs()).hash }, 201);
    const updated = await saveDef(`${DEFS}/${created.id}`, { name: '복구 중 고침', ...editable(), baseHash: created.hash }, 200);
    await saveDef(`${DEFS}/${created.id}/delete`, { baseHash: updated.hash }, 200);
    assert.equal((await post(RUNS, INPUT)).status, 409, 'runs are still gated');
  } finally {
    recover.resolve('ended');
  }
});

test('an overwrite with an invalid graph gets the structured 400 and leaves the file alone', async (t) => {
  const fx = fixture(t);
  await fx.start();
  const file = path.join(fx.dir, 'definitions.json');
  const created = await saveDef(DEFS, { name: '내 흐름', ...editable(), baseHash: (await readDefs()).hash }, 201);
  const bytes = fs.readFileSync(file);
  const url = `${DEFS}/${created.id}`;

  const noRole = editable();
  delete noRole.nodes.find((node) => node.id === 'final-review')!.ai;
  const missing = await saveDef(url, { name: '고침', ...noRole, baseHash: created.hash }, 400);
  assert.equal(missing.error, '정의가 올바르지 않음');
  assert.ok(missing.errors.some((e: { code: string; nodeId?: string }) => e.code === 'missing_field' && e.nodeId === 'final-review'),
    JSON.stringify(missing.errors));

  const cycle = editable();
  cycle.edges.push({ from: 'report', to: 'chat', kind: 'next' });
  const looped = await saveDef(url, { name: '고침', ...cycle, baseHash: created.hash }, 400);
  assert.equal(looped.error, '정의가 올바르지 않음');
  assert.ok(looped.errors.some((e: { code: string }) => e.code === 'cycle'), JSON.stringify(looped.errors));

  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal((await readDefs()).hash, created.hash);
});

test('the definition list shows a flow the hub runs even with invalid UTF-8 bytes, and a save refuses that file', async (t) => {
  const fx = fixture(t);
  const file = path.join(fx.dir, 'definitions.json');
  const [before, after] = JSON.stringify({ id: 'mine', name: 'Mine', ...editable() }).split('"Mine"');
  const bytes = Buffer.concat([Buffer.from(`[${before}"Mi`), Buffer.from([0xff]), Buffer.from(`ne"${after}]`)]);
  fs.writeFileSync(file, bytes);
  await fx.start();
  assert.ok((await (await get(META)).json()).flows.some((f: { id: string }) => f.id === 'mine'));
  const listed = await readDefs();
  assert.deepEqual(listed.defs.map((d: { id: string; name: string }) => [d.id, d.name]), [['mine', 'Mi\ufffdne']]);
  assert.deepEqual(listed.problems, []);
  await saveDef(`${DEFS}/mine`, { name: 'x', ...editable(), baseHash: listed.hash }, 409);
  await saveDef(`${DEFS}/mine/delete`, { baseHash: listed.hash }, 409);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('a definition with a number JSON cannot write back is listed with a problem and an overwrite of it gets 409', async (t) => {
  const fx = fixture(t);
  const file = path.join(fx.dir, 'definitions.json');
  const nodes = editable().nodes.map((node) => node.id === 'chat' ? { ...node, onFail: { mode: 'ask', times: 7 } } : node);
  const text = `[${JSON.stringify({ id: 'mine', name: 'Mine', nodes, edges: editable().edges }).replace('"times":7', '"times":1e400')}]`;
  fs.writeFileSync(file, text);
  await fx.start();
  const listed = await readDefs();
  assert.deepEqual(listed.defs.map((d: { id: string }) => d.id), ['mine']);
  assert.ok(listed.problems.some((p: string) => p.includes('"mine"') && p.includes('1e400')), JSON.stringify(listed.problems));
  const { name, nodes: sentNodes, edges } = listed.defs[0];
  const refused = await saveDef(`${DEFS}/mine`, { name, nodes: sentNodes, edges, baseHash: listed.hash }, 409);
  assert.match(refused.error, /1e400/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  await saveDef(`${DEFS}/mine/delete`, { baseHash: listed.hash }, 200);
  assert.deepEqual((await readDefs()).defs, []);
});

const REFRESH = '/api/flows/models/refresh';
const codexModels = (model: string): ModelEntry[] => [{ name: model, options: [{ model, effort: 'high' }] }];
const LISTED = codexModels('codex-listed');
const GEMINI_LIST: ModelEntry[] = [{ name: 'Gemini Neon', options: [{ model: 'gemini-4-neon-high', effort: 'high' }] }];

function fakeModels(overrides: Partial<ModelSources> = {}) {
  const reads = { codex: 0, gemini: 0 };
  const sources = { codex: async () => LISTED, gemini: async () => GEMINI_LIST, ...overrides };
  const models: ModelSources = {
    codex: () => { reads.codex++; return sources.codex(); },
    gemini: () => { reads.gemini++; return sources.gemini(); },
  };
  return { reads, models };
}

const readMeta = async () => (await get(META)).json();
const whenRead = (...ais: Array<'codex' | 'gemini'>) =>
  until(readMeta, (meta) => ais.every((ai) => meta.models[ai].readAt !== null));

function withListedChat() {
  const { nodes, edges } = editable();
  Object.assign(nodes[0], { ai: 'codex', model: 'codex-listed', effort: 'high' });
  return { nodes, edges };
}

// The answer to a decision comes after every message the hub sent before it.
async function configNews(sock: Awaited<ReturnType<typeof socket>>): Promise<number> {
  await decide(sock, {});
  return sock.inbox.filter((m) => m.type === 'flow_config').length;
}

test('meta lists the models of the AIs that are on', async (t) => {
  const fx = fixture(t);
  const { models, reads } = fakeModels();
  await fx.start({ ...fx.flow, disabledAis: ['gemini'] }, { models });
  const meta = await whenRead('codex');
  assert.deepEqual(meta.models.codex.list, LISTED);
  assert.ok(meta.models.claude.list.length > 0);
  assert.deepEqual(meta.models.gemini, { list: [], readAt: null });
  assert.deepEqual(reads, { codex: 1, gemini: 0 });
});

test('an AI turned off keeps its list out of meta, and one turned on is read', async (t) => {
  const fx = fixture(t);
  const { models, reads } = fakeModels();
  await fx.start({ ...fx.flow, disabledAis: ['codex'] }, { models });
  await whenRead('gemini');
  assert.deepEqual(reads, { codex: 0, gemini: 1 });
  fx.save({ ...fx.flow, disabledAis: ['gemini'] });
  fs.utimesSync(CONFIG_FILE, new Date(), new Date(Date.now() + 5000));
  assert.equal((await get(DEFS)).status, 200);
  assert.deepEqual(reads, { codex: 1, gemini: 1 });
  const meta = await whenRead('codex');
  assert.deepEqual(meta.models.gemini, { list: [], readAt: null });
});

test('manual refresh reports an enabled missing AI and keeps its last model list', async (t) => {
  const fx = fixture(t);
  const { models, reads } = fakeModels();
  const saved = { list: GEMINI_LIST, readAt: 1 };
  fs.writeFileSync(path.join(fx.dir, 'models.json'), JSON.stringify({ version: 1, gemini: saved }));
  let installed = false;
  await fx.start({ ...fx.flow, disabledAis: ['codex'] }, { models, aiInstalled: () => installed });
  const before = await readMeta();
  assert.deepEqual(before.models.gemini, saved);
  assert.deepEqual(reads, { codex: 0, gemini: 0 });

  const response = await post(REFRESH);
  assert.equal(response.status, 200);
  const missing = { ...saved, error: '이 PC에 설치되어 있지 않음' };
  const { models: refreshed } = await response.json();
  assert.deepEqual(refreshed.gemini, missing);
  assert.deepEqual(refreshed.codex, { list: [], readAt: null });
  assert.deepEqual((await readMeta()).models.gemini, missing);
  assert.deepEqual(reads, { codex: 0, gemini: 0 });

  installed = true;
  const retry = await post(REFRESH);
  assert.equal(retry.status, 200);
  const { models: recovered } = await retry.json();
  assert.ok(recovered.gemini.readAt > saved.readAt);
  assert.deepEqual(recovered.gemini, { list: GEMINI_LIST, readAt: recovered.gemini.readAt });
  assert.deepEqual(reads, { codex: 0, gemini: 1 });
});

test('a finished read tells local dashboards to load again', async (t) => {
  const fx = fixture(t);
  const first = deferred<ModelEntry[]>();
  let read = () => first.promise;
  const { models } = fakeModels({ codex: () => read() });
  await fx.start({ ...fx.flow, disabledAis: ['gemini'] }, { models });
  const local = await socket(t);
  const remote = await socket(t, REMOTE);
  assert.equal(await configNews(local), 0);
  first.resolve(LISTED);
  await until(() => local.inbox, (messages) => messages.some((m) => m.type === 'flow_config'));
  assert.equal(await configNews(local), 1);

  read = async () => structuredClone(LISTED);
  assert.equal((await post(REFRESH)).status, 200);
  assert.equal(await configNews(local), 1);
  read = async () => codexModels('codex-newer');
  assert.equal((await post(REFRESH)).status, 200);
  assert.equal(await configNews(local), 2);
  assert.equal(await configNews(remote), 0);
});

test('refresh answers with the lists and the failure', async (t) => {
  const fx = fixture(t);
  seedInterrupted(fx.dir);
  const recover = deferred<'ended'>();
  const { models } = fakeModels({ gemini: async () => { throw new Error('agy 실패'); } });
  try {
    await fx.start(fx.flow, { models, termination: { ...TERMINATION, confirmEnded: async () => recover.promise } });
    assert.equal((await post(RUNS, INPUT)).status, 409, 'runs are still gated by recovery');
    const res = await post(REFRESH);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(Object.keys(body), ['models']);
    assert.deepEqual(body.models.codex.list, LISTED);
    assert.deepEqual(body.models.gemini, { list: [], readAt: null, error: 'agy 실패' });
    assert.ok(body.models.claude.list.length > 0);
  } finally {
    recover.resolve('ended');
  }
});

test('a flow saved with a listed model starts without editing the config', async (t) => {
  const fx = fixture(t, { clone: true });
  await fx.start(fx.flow, { models: fakeModels().models });
  await whenRead('codex');
  const config = fs.readFileSync(CONFIG_FILE);
  const saved = await saveDef(DEFS, { name: '목록 모델', ...withListedChat(), baseHash: 'none' }, 201);
  assert.deepEqual(saved.warnings, {});
  const run = await startRun({ ...INPUT, defId: saved.id });
  assert.equal(run.definition.nodes[0].roles![0].model, 'codex-listed');
  assert.deepEqual(fs.readFileSync(CONFIG_FILE), config);
});

test('a config change keeps the model list', async (t) => {
  const fx = fixture(t, { clone: true });
  const { models, reads } = fakeModels();
  await fx.start(fx.flow, { models });
  const before = await whenRead('codex', 'gemini');
  fx.save({ ...fx.flow, docDirs: [...fx.flow.docDirs!, { id: 'more', path: fx.dir }] });
  fs.utimesSync(CONFIG_FILE, new Date(), new Date(Date.now() + 5000));
  const meta = await readMeta();
  assert.deepEqual(meta.docDirs, ['docs', 'more']);
  assert.deepEqual(meta.models, before.models);
  const saved = await saveDef(DEFS, { name: '목록 모델', ...withListedChat(), baseHash: 'none' }, 201);
  assert.deepEqual(saved.warnings, {});
  await startRun({ ...INPUT, defId: saved.id });
  assert.deepEqual(reads, { codex: 1, gemini: 1 });
});

test('a refused refresh reads nothing', async (t) => {
  const fx = fixture(t);
  const { models, reads } = fakeModels();
  const hub = await fx.start(fx.flow, { models });
  await whenRead('codex', 'gemini');
  for (const body of ['{"ai":"codex"}', '[]', 'null', '{', JSON.stringify({ x: 'x'.repeat(1024 * 1024) })]) {
    assert.equal((await postRaw(REFRESH, body)).status, 400, body.slice(0, 40));
  }
  assert.equal((await postRaw(REFRESH, '{}', {})).status, 401);
  assert.equal((await postRaw(REFRESH, '{}', REMOTE)).status, 404);
  assert.deepEqual(reads, { codex: 1, gemini: 1 });
  await hub.stop();

  const off = fixture(t);
  const unused = fakeModels();
  await off.start({ ...off.flow, enabled: false }, { models: unused.models });
  assert.equal((await post(REFRESH)).status, 404);
  assert.deepEqual(unused.reads, { codex: 0, gemini: 0 });
});

test('saving or deleting a flow tells the other local dashboards', async (t) => {
  await fixture(t).start();
  const local = await socket(t);
  const remote = await socket(t, REMOTE);
  await saveDef(DEFS, { name: '옛 해시', ...editable(), baseHash: 'stale' }, 409);
  await saveDef(DEFS, { name: '빈 흐름', nodes: [], edges: [], baseHash: 'none' }, 400);
  assert.equal(await configNews(local), 0);
  const created = await saveDef(DEFS, { name: '새 흐름', ...editable(), baseHash: 'none' }, 201);
  assert.equal(await configNews(local), 1);
  const updated = await saveDef(`${DEFS}/${created.id}`, { name: '고침', ...editable(), baseHash: created.hash }, 200);
  assert.equal(await configNews(local), 2);
  await saveDef(`${DEFS}/${created.id}/delete`, { baseHash: updated.hash }, 200);
  assert.equal(await configNews(local), 3);
  assert.equal(await configNews(remote), 0);
});

const PHOTOS = '/api/flows/photos';
const OCTET = { 'Content-Type': 'application/octet-stream' };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png body')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('jpeg body')]);
const WEBP = Buffer.from('RIFF0000WEBPwebp body', 'latin1');

type Sent = { status: number; headers: http.IncomingHttpHeaders; body: Buffer; localPort?: number };

// fetch adds headers of its own and hides which connection it used.
function send(method: string, url: string,
  opts: { headers?: Record<string, string>; body?: Buffer; chunked?: boolean; agent?: http.Agent } = {}): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(opts.headers ?? AUTH) };
    if (opts.body && !opts.chunked) headers['Content-Length'] = String(opts.body.length);
    if (opts.chunked) headers['Transfer-Encoding'] = 'chunked';
    const req = http.request({ host: '::1', port: PORT, path: url, method, headers, agent: opts.agent ?? false }, (res) => {
      const chunks: Buffer[] = [];
      const { localPort } = res.socket;
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), localPort }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

const upload = (body: Buffer, opts: { chunked?: boolean; agent?: http.Agent } = {}) =>
  send('POST', PHOTOS, { ...opts, headers: { ...AUTH, ...OCTET }, body });

async function uploaded(body: Buffer): Promise<string> {
  const res = await upload(body);
  assert.equal(res.status, 201, res.body.toString());
  return JSON.parse(res.body.toString()).id;
}

function pendingPhotos(dir: string): string[] {
  const pending = path.join(dir, 'photos', 'pending');
  return fs.existsSync(pending) ? fs.readdirSync(pending).sort() : [];
}

function putPhoto(dir: string, folder: string, name: string, bytes: Buffer, hoursOld = 0): void {
  const file = path.join(dir, 'photos', folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  const at = new Date(Date.now() - hoursOld * 3_600_000);
  fs.utimesSync(file, at, at);
}

function seedEnded(dir: string, id: string, over: Partial<FlowRun>): void {
  const definition = PRESETS[0];
  seedRun(path.join(dir, 'runs'), {
    id, rev: 1, definition, defId: definition.id, defName: definition.name,
    instruction: 'photos', repoId: 'repo', repoKey: 'repo-key', docDirId: 'docs',
    status: 'cancelled', current: 'chat', artifacts: [], chat: [], decisions: [], pauseSeq: 0,
    createdAt: 1, updatedAt: 2, finishedAt: 2, steps: { chat: emptyStep('chat', { status: 'done' }) },
    ...over,
  });
}

test('a photo is taken as raw bytes and waits in pending', async (t) => {
  const fx = fixture(t);
  await fx.start();

  const res = await upload(PNG);
  assert.equal(res.status, 201, res.body.toString());
  assert.equal(res.headers['content-type'], 'application/json');
  const answer = JSON.parse(res.body.toString());
  assert.deepEqual(Object.keys(answer), ['id']);
  assert.deepEqual(pendingPhotos(fx.dir), [`${answer.id}.png`]);
  assert.deepEqual(fs.readFileSync(path.join(fx.dir, 'photos', 'pending', `${answer.id}.png`)), PNG);

  for (const body of [Buffer.alloc(0), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')]) {
    const refused = await upload(body);
    assert.equal(refused.status, 400);
    assert.match(JSON.parse(refused.body.toString()).error, /PNG, JPEG, GIF, WebP/);
  }
  const json = await send('POST', PHOTOS, { headers: { ...AUTH, 'Content-Type': 'application/json' }, body: PNG });
  assert.equal(json.status, 404, 'only raw bytes are an upload');
  assert.equal(pendingPhotos(fx.dir).length, 1);
});

test('only an octet-stream upload of a photo gets past the JSON check', async (t) => {
  const fx = fixture(t);
  await fx.start();

  for (const type of ['text/plain', 'image/png', 'multipart/form-data; boundary=x', 'text/plain;application/octet-stream', undefined]) {
    const res = await send('POST', PHOTOS, { headers: { ...AUTH, ...(type && { 'Content-Type': type }) }, body: PNG });
    assert.equal(res.status, 415, String(type));
  }
  for (const url of [RUNS, '/api/login', ASK, `${PHOTOS}/`, `${PHOTOS}/run/photo`]) {
    const res = await send('POST', url, { headers: { ...AUTH, ...OCTET }, body: PNG });
    assert.equal(res.status, 415, url);
  }
  assert.deepEqual(pendingPhotos(fx.dir), []);
});

test('a photo over 10MB leaves no file and the connection takes the next request', { timeout: 60_000 }, async (t) => {
  const fx = fixture(t);
  await fx.start();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const sized = (size: number) => {
    const bytes = Buffer.alloc(size);
    PNG.copy(bytes);
    return bytes;
  };

  for (const chunked of [false, true]) {
    for (const size of [PHOTO_BYTES_MAX + 1, PHOTO_BYTES_MAX + 4 * 1024 * 1024]) {
      const label = `${size} bytes, chunked ${chunked}`;
      const refused = await upload(sized(size), { chunked, agent });
      assert.equal(refused.status, 400, label);
      assert.match(JSON.parse(refused.body.toString()).error, /10MB/);
      const next = await send('GET', META, { agent });
      assert.equal(next.status, 200, label);
      // Not req.reusedSocket: it stays false for a request that waited for the socket of the one before.
      assert.ok(next.localPort, label);
      assert.equal(next.localPort, refused.localPort, label);
    }
  }
  assert.deepEqual(pendingPhotos(fx.dir), []);

  assert.equal((await upload(sized(PHOTO_BYTES_MAX), { agent })).status, 201, 'exactly 10MB is taken');
  assert.equal(pendingPhotos(fx.dir).length, 1);
});

test('a photo is shown only for the run whose record holds it', async (t) => {
  const fx = fixture(t);
  const photo = (id: string, mimeType: Photo['mimeType'], bytes: Buffer): Photo => ({ id, mimeType, size: bytes.length });
  const asked = photo('asked', 'image/png', PNG);
  const said = photo('said', 'image/jpeg', JPEG);
  const fixed = photo('fixed', 'image/webp', WEBP);
  const gone = photo('gone', 'image/png', PNG);
  const other = photo('other', 'image/png', PNG);
  seedEnded(fx.dir, 'one', {
    instructionPhotos: [asked, gone],
    chat: [{ nodeId: 'chat', role: 'user', text: '', at: 1, attemptId: 'a1', photos: [said] }],
    decisions: [{ nodeId: 'chat', visit: 1, action: 'reject', active: true, at: 1, photos: [fixed] }],
  });
  seedEnded(fx.dir, 'two', { instructionPhotos: [other] });
  putPhoto(fx.dir, 'one', 'asked.png', PNG);
  putPhoto(fx.dir, 'one', 'said.jpg', JPEG);
  putPhoto(fx.dir, 'one', 'fixed.webp', WEBP);
  putPhoto(fx.dir, 'two', 'other.png', PNG);
  // A copy that no record names, as a send that failed half way could leave.
  putPhoto(fx.dir, 'one', 'stray.png', PNG);
  await fx.start();
  const pending = await uploaded(PNG);
  // An img element sends the cookie only.
  const view = (run: string, id: string) => send('GET', `${PHOTOS}/${run}/${id}`, { headers: COOKIE });

  for (const [{ id, mimeType }, bytes] of [[asked, PNG], [said, JPEG], [fixed, WEBP]] as const) {
    const res = await view('one', id);
    assert.equal(res.status, 200, id);
    assert.equal(res.headers['content-type'], mimeType);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(res.body, bytes);
  }
  for (const [run, id] of [['one', 'other'], ['one', pending], ['pending', pending], ['one', 'gone'], ['one', 'stray'],
    ['missing', 'asked'], ['one', 'asked.png'], ['..', 'asked']] as const) {
    assert.equal((await view(run, id)).status, 404, `${run}/${id}`);
  }
  assert.equal((await send('GET', `${PHOTOS}/one/asked`, { headers: {} })).status, 401);
  assert.equal((await send('GET', `${PHOTOS}/one/asked`, { headers: REMOTE })).status, 404);
});

test('pending photos older than a day go when the hub starts and when a photo arrives', async (t) => {
  const fx = fixture(t);
  putPhoto(fx.dir, 'pending', 'old.png', PNG, 25);
  putPhoto(fx.dir, 'pending', 'fresh.png', PNG, 23);
  putPhoto(fx.dir, 'kept', 'sent.png', PNG, 25);
  await fx.start();
  assert.deepEqual(pendingPhotos(fx.dir), ['fresh.png']);

  putPhoto(fx.dir, 'pending', 'later.png', PNG, 25);
  const id = await uploaded(PNG);
  assert.deepEqual(pendingPhotos(fx.dir), [`${id}.png`, 'fresh.png'].sort());
  assert.ok(fs.existsSync(path.join(fx.dir, 'photos', 'kept', 'sent.png')), 'a sent photo stays');
});

const NOT_IDS = ['photo', [3], [null], ['../photo'], { 0: 'photo' }, null];

test('photos go with a start, a chat answer and a rejection', async (t) => {
  const fx = fixture(t, { clone: true });
  await fx.start();
  const sock = await socket(t);
  const [asked, said, fixed] = [await uploaded(PNG), await uploaded(JPEG), await uploaded(WEBP)];
  const { id } = await startRun({ ...INPUT, photos: [asked] });
  const url = `${RUNS}/${id}/chat`;
  await until(() => detail(id), (r) => r.steps.chat.pause?.kind === 'chat');
  for (const photos of [undefined, []]) assert.equal((await post(url, { nodeId: 'chat', text: '', photos })).status, 400);
  assert.equal((await post(url, { nodeId: 'chat', photos: [said] })).status, 400, 'the text is still a string');
  assert.equal((await post(url, { nodeId: 'chat', text: ' ', photos: [said] })).status, 202);
  const answered = await until(() => detail(id), (r) => r.steps.chat.pause?.kind === 'chat' && r.chat.some((m) => m.photos));
  assert.equal((await post(url, { nodeId: 'chat', text: '또', photos: [said] })).status, 400);
  assert.deepEqual((await detail(id)).chat, answered.chat);

  assert.equal((await post(`${url}/confirm`, { nodeId: 'chat' })).status, 200);
  const { steps } = await until(() => detail(id), (r) => r.steps.approve.pause?.kind === 'approve');
  const pause = steps.approve.pause!;
  assert.ok(pause.kind === 'approve');
  const decision = { runId: id, nodeId: 'approve', visit: pause.visit, artifactVersion: pause.artifactVersion };
  const refused = await decide(sock, { ...decision, action: 'approve', photos: [fixed] });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /사진은 고칠 점이나 AI 작업의 물음에 대한 답에만/);
  assert.deepEqual((await detail(id)).steps.approve.pause, pause);
  const result = await decide(sock, { ...decision, action: 'reject', comment: '이렇게', photos: [fixed] });
  assert.equal(result.ok, true, result.error);

  const run = await detail(id);
  assert.deepEqual(run.instructionPhotos, [{ id: asked, mimeType: 'image/png', size: PNG.length }]);
  const message = run.chat.find((m) => m.photos)!;
  assert.deepEqual([message.text, message.photos], ['', [{ id: said, mimeType: 'image/jpeg', size: JPEG.length }]]);
  const rejection = run.decisions.find((d) => d.action === 'reject')!;
  assert.deepEqual([rejection.photos, rejection.artifactId], [[{ id: fixed, mimeType: 'image/webp', size: WEBP.length }], pause.artifactId]);
  assert.deepEqual(pendingPhotos(fx.dir), []);
  for (const photo of [asked, said, fixed]) assert.equal((await send('GET', `${PHOTOS}/${id}/${photo}`)).status, 200);
});

test('photos that are not a list of ids never reach the engine, and requests without them are passed on as before', async (t) => {
  const calls: unknown[][] = [];
  for (const name of ['start', 'chatSend', 'decide'] as const) {
    t.mock.method(FlowEngine.prototype, name, async (...args: unknown[]) => { calls.push([name, ...args]); });
  }
  await fixture(t).start();
  const sock = await socket(t);
  const decision = { runId: 'run1', nodeId: 'approve', visit: 3, action: 'reject', comment: '다시' };
  for (const photos of NOT_IDS) {
    for (const [url, body] of [[RUNS, INPUT], [`${RUNS}/run1/chat`, { nodeId: 'chat', text: '말' }]] as const) {
      const res = await post(url, { ...body, photos });
      assert.equal(res.status, 400, JSON.stringify(photos));
      assert.match((await res.json()).error, /photos/);
    }
    const result = await decide(sock, { ...decision, photos });
    assert.equal(result.ok, false);
    assert.match(result.error, /photos/);
  }
  assert.deepEqual(calls, []);

  assert.equal((await decide(sock, decision)).ok, true);
  assert.equal('photos' in (calls[0][2] as object), false);
  assert.equal((await decide(sock, { ...decision, photos: ['photo'] })).ok, true);
  assert.deepEqual((calls[1][2] as { photos: string[] }).photos, ['photo']);
});

const liveOf = ({ inbox }: Awaited<ReturnType<typeof socket>>) => inbox.filter((m) => m.type === 'flow_tokens').map((m) => m.tokens);

async function runningCall(t: TestContext, options: HubFlowOptions) {
  const fx = fixture(t, { clone: true });
  const hold = deferred();
  t.after(() => hold.resolve());
  fx.agent.script = async () => { await hold.promise; return undefined; };
  await fx.start(undefined, options);
  const { id } = await startRun();
  const call = await until(async () => (await detail(id)).steps.chat.attempts[0], Boolean);
  await until(() => fx.agent.calls.length, Boolean);
  return { id, call, tell: fx.agent.calls[0].onTokens! };
}

test('live tokens go to local dashboards at most once per interval, with the last value', async (t) => {
  const { id, call, tell } = await runningCall(t, { tokensEveryMs: 50 });
  const local = await socket(t);
  const remote = await socket(t, REMOTE);
  await until(() => liveOf(local).length, Boolean);
  const before = liveOf(local).length;
  for (const context of [10, 20, 30]) tell({ context });
  const told = await until(() => liveOf(local).slice(before), (all) => all.at(-1)?.[id]?.[call.id] === 30);
  assert.ok(told.length <= 2, JSON.stringify(told));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(liveOf(local).length, before + told.length);
  assert.deepEqual(liveOf(remote), []);
});

test('a dashboard that connects during a call gets its tokens at once', async (t) => {
  const { id, call, tell } = await runningCall(t, { tokensEveryMs: 60_000 });
  tell({ context: 10 });
  tell({ context: 20 });
  const sock = await socket(t);
  await until(() => liveOf(sock).length, Boolean);
  assert.deepEqual(liveOf(sock), [{ [id]: { [call.id]: 20 } }]);
  const types = sock.inbox.map((m) => m.type);
  assert.equal(types.indexOf('flow_tokens'), types.indexOf('flow_runs') + 1);
});
