// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentRequest, AgentResult } from '../src/flow/agents.js';
import { PRESETS } from '../src/flow/presets.js';
import { defaultFlowConfig } from '../src/flow/settings.js';
import { FeatureSettings } from '../src/hub/features.js';
import { FlowManager } from '../src/hub/flows.js';
import { CONFIG_DIR } from '../src/shared/constants.js';
import { logger } from '../src/shared/logger.js';
import { FakeAgent, deferred, emptyStep, linearDef, seedRun, ticketOf, waitingCopy } from './helpers/flow-engine-fixture.js';
import { AUTH, COOKIE, FEATURES, REMOTE, TOKEN, featureHub, gitRepo, until } from './helpers/hub-features-fixture.js';

const PORT = 7941;
const FLOW = `${FEATURES}/flow`;
const META = '/api/flows/meta';
const RUNS = '/api/flows/runs';
const REFUSED = 'These settings can be changed only in a dashboard opened on the hub PC';
const RECOVERING = 'Routine is still recovering earlier runs. Try again in a moment.';
const ENDING = 'An AI call is still ending. Try again in a moment.';

type Fixture = ReturnType<typeof featureHub>;
type Reply = Partial<AgentResult>;

async function chatPause(fx: Fixture, id: string) {
  const run = await until(() => fx.run(id), (r) => r.steps.chat.pause?.kind === 'chat');
  return run.steps.chat.pause;
}

/** Starts a run whose first step waits for the user, with no call made yet. */
async function startWaiting(fx: Fixture) {
  const def = waitingCopy('sdd');
  fs.writeFileSync(path.join(fx.dir, 'definitions.json'), JSON.stringify([def]));
  return fx.startRun(def.id);
}

function seedInterrupted(dir: string): void {
  const definition = PRESETS[0];
  seedRun(path.join(dir, 'runs'), {
    id: 'interrupted', rev: 4, definition, defId: definition.id, defName: definition.name,
    instruction: 'interrupted', repoId: 'repo', repoKey: 'repo-key', docDirId: 'docs',
    status: 'running', current: 'chat', artifacts: [], chat: [], decisions: [], pauseSeq: 0,
    createdAt: 1, updatedAt: 1,
    steps: { chat: emptyStep('chat', { status: 'running', currentAttemptIds: ['attempt'], attempts: [{
      id: 'attempt', no: 1, startedAt: 1, termination: 'running',
      handles: [{ kind: 'process', pid: 123, parentPid: 0, creationTime: null }],
      checkpoint: { commits: [], artifactIds: [] },
    }] }) },
  } as unknown as Parameters<typeof seedRun>[1]);
}

test('features are refused to anyone but a cookie dashboard on this PC', async (t) => {
  const fx = featureHub(t, PORT);
  await fx.start();
  const bytes = fx.bytes();
  const refused: Array<[string, Record<string, string>]> = [
    ['Bearer token', AUTH],
    ['remote address', REMOTE],
    ['public Host', { ...COOKIE, Host: 'alarm.example.com' }],
    ['https proxy', { ...COOKIE, 'X-Forwarded-Proto': 'https' }],
  ];
  for (const [who, headers] of refused) {
    for (const res of [await fx.get(FEATURES, headers), await fx.post(FLOW, { enabled: true }, headers)]) {
      assert.equal(res.status, 403, who);
      assert.deepEqual(res.json, { error: REFUSED }, who);
    }
    assert.equal((await fx.socket(headers)).features()!.includes('feature_settings'), false, who);
  }
  assert.equal((await fx.socket(COOKIE, `?token=${TOKEN}`)).features()!.includes('feature_settings'), false);
  assert.equal((await fx.get(FEATURES, {})).status, 401);
  assert.equal((await fx.post(FLOW, { enabled: true }, {})).status, 401);
  assert.deepEqual(fx.bytes(), bytes);

  const here = await fx.get(FEATURES);
  assert.equal(here.status, 200);
  assert.deepEqual(here.json.flow, { enabled: false });
  assert.equal((await fx.socket()).features()!.includes('feature_settings'), true);
  assert.equal((await fx.get(`${FEATURES}/unknown`)).status, 404);
  assert.equal((await fx.post(`${FEATURES}/unknown`)).status, 404);
});

test('a hub without a token has no feature settings', async (t) => {
  const fx = featureHub(t, PORT);
  await fx.start({ withoutToken: true });
  const bytes = fx.bytes();
  assert.equal((await fx.get(FEATURES)).status, 401);
  assert.equal((await fx.post(FLOW, { enabled: true })).status, 401);
  assert.equal((await fx.socket()).features()!.includes('feature_settings'), false);
  assert.deepEqual(fx.bytes(), bytes);
});

test('the first turn-on writes the defaults and opens Flow at once', async (t) => {
  const fx = featureHub(t, PORT);
  await fx.start({ config: { telegram: { botToken: '', chatId: '1', enabled: false }, unknown: { a: 1 } } });
  const before = fx.saved();
  const local = await fx.socket();
  const remote = await fx.socket(REMOTE);
  const seen = local.inbox.length;
  assert.equal((await fx.get(META)).status, 404);

  const res = await fx.setFlow(true);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, { ok: true });
  const { flow, ...rest } = fx.saved();
  const docDir = path.join(CONFIG_DIR, 'flow-docs');
  assert.deepEqual(flow, {
    enabled: true,
    combos: [
      { ai: 'claude', model: 'opus', effort: 'high' },
      { ai: 'claude', model: 'sonnet', effort: 'high' },
      { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
      { ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' },
    ],
    repos: [],
    docDirs: [{ id: 'flow-docs', path: docDir }],
    allowFullAccessImplement: false,
  });
  assert.deepEqual(rest, before);
  assert.ok(fs.statSync(docDir).isDirectory());

  const news = await until(() => local.inbox.slice(seen), (messages) => messages.some((m) => m.type === 'features_changed'));
  assert.deepEqual(news.map((m) => m.type), ['hub_info', 'flow_runs', 'flow_tokens', 'features_changed']);
  assert.ok(news[0].features.includes('flow') && news[0].features.includes('feature_settings'));
  assert.deepEqual(news[1].runs, []);
  assert.equal(remote.features()!.includes('flow'), false);
  assert.equal(remote.inbox.some((m) => m.type === 'flow_runs' || m.type === 'features_changed'), false);
  const state = await fx.get(FEATURES);
  assert.deepEqual(state.json.flow.enabled, true);
  assert.deepEqual((await fx.get(META)).json.problems, []);
});

test('an existing flow block only gets enabled changed', async (t) => {
  const fx = featureHub(t, PORT);
  const flow = {
    ...fx.flowConfig, enabled: false, custom: ['x'],
    commands: [{ id: 'test', label: 'Run tests', cwd: 'worktree', needsApprove: true, run: [process.execPath, '--test'] }],
  };
  await fx.start({ config: { flow } });
  assert.equal((await fx.setFlow(true)).status, 200);
  assert.deepEqual(fx.saved().flow, { ...flow, enabled: true });
  const meta = await fx.get(META);
  assert.deepEqual(meta.json.repos, ['repo']);
  assert.deepEqual(meta.json.commands.map((c: { id: string }) => c.id), ['test']);

  await until(() => fx.setFlow(false), (res) => res.status === 200);
  assert.deepEqual(fx.saved().flow, flow);
});

test('turning Flow on while it is on saves nothing', async (t) => {
  const fx = featureHub(t, PORT);
  await fx.start({ config: { flow: fx.flowConfig } });
  const bytes = fx.bytes();
  assert.deepEqual((await fx.setFlow(true)).json, { ok: true });
  assert.deepEqual(fx.bytes(), bytes);
});

test('turning Flow off tells open dashboards and closes its routes', async (t) => {
  const fx = featureHub(t, PORT);
  await fx.start({ config: { flow: fx.flowConfig } });
  const cookie = await fx.socket();
  const bearer = await fx.socket(AUTH);
  for (const { features } of [cookie, bearer]) assert.ok(features()!.includes('flow'));
  assert.equal((await fx.get(META)).status, 200);

  await until(() => fx.setFlow(false), (res) => res.status === 200);
  for (const { features } of [cookie, bearer]) await until(() => !features()!.includes('flow'));
  assert.ok(cookie.features()!.includes('feature_settings'));
  await until(() => cookie.inbox.some((m) => m.type === 'features_changed'));
  assert.equal((await fx.get(META)).status, 404);
  assert.deepEqual((await fx.get(FEATURES)).json.flow, { enabled: false });
  assert.equal(fx.saved().flow.enabled, false);

  const bytes = fx.bytes();
  assert.deepEqual((await fx.setFlow(false)).json, { ok: true });
  assert.deepEqual(fx.bytes(), bytes);
});

test('Flow stays on while a run is in progress', async (t) => {
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  const answer = deferred<Reply>();
  fx.agent.script = () => answer.promise;
  await fx.start({ config: { flow: fx.flowConfig } });
  try {
    const { id } = await startWaiting(fx);
    await chatPause(fx, id);
    assert.equal((await fx.post(`${RUNS}/${id}/chat`, { nodeId: 'chat', text: '안녕' })).status, 202);
    const call = await until(() => fx.agent.calls[0]);

    const res = await fx.setFlow(false);
    assert.equal(res.status, 409);
    assert.match(res.json.error, /^A run is in progress \(SDD\)/);
    assert.equal(fx.saved().flow.enabled, true);
    assert.equal(call.signal.aborted, false);
    assert.equal((await fx.get(META)).status, 200);
  } finally {
    answer.resolve({});
  }
});

test('Flow stays on while a cancelled run still has a call ending', async (t) => {
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  const def = linearDef('asking', [{
    id: 'implement', kind: 'implement', roles: [{ ai: 'claude', model: 'claude-m', effort: 'low' }],
    implement: { mode: 'sequential', askable: [{ name: 'design', about: '디자인', roles: [{ ai: 'codex', model: 'codex-m', effort: 'high' }] }] },
  }]);
  fs.writeFileSync(path.join(fx.dir, 'definitions.json'), JSON.stringify([def]));
  const answer = deferred<Reply>();
  let building: AgentRequest | undefined;
  let helping: AgentRequest | undefined;
  fx.agent.script = (req, role) => {
    if (role === 'implement') {
      building = req;
      return FakeAgent.untilAborted(req);
    }
    helping = req;
    return answer.promise;
  };
  await fx.start({ config: { flow: fx.flowConfig } });
  try {
    const { id } = await fx.startRun(def.id);
    const ticket = ticketOf(await until(() => building!));
    const asking = fx.post('/api/flows/ask', { ticket, helper: 'design', brief: '질문' });
    await until(() => helping);
    assert.equal((await fx.post(`${RUNS}/${id}/cancel`)).status, 200);
    await asking;

    const res = await fx.setFlow(false);
    assert.equal(res.status, 409);
    assert.deepEqual(res.json, { error: ENDING });
    assert.equal(fx.saved().flow.enabled, true);

    answer.resolve({});
    await until(() => fx.setFlow(false), (r) => r.status === 200);
    assert.equal(fx.saved().flow.enabled, false);
  } finally {
    answer.resolve({});
  }
});

test('Flow stays on while a question is answered, and the reason names it and how to end it', async (t) => {
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  fx.agent.script = (req, role) => (role === 'question' ? FakeAgent.untilAborted(req) : undefined);
  await fx.start({ config: { flow: fx.flowConfig } });
  const { id, defName } = await fx.startRun();
  await chatPause(fx, id);
  assert.equal((await fx.post(`${RUNS}/${id}/cancel`)).status, 200);
  const question = { text: '왜요?', ai: 'claude', model: 'claude-m', effort: 'low' };
  const asked = await until(() => fx.post(`${RUNS}/${id}/question`, question), (r) => r.status === 202);

  const res = await fx.setFlow(false);
  assert.equal(res.status, 409);
  assert.deepEqual(res.json, { error: `A question about a finished run is being answered (${defName}). Wait for the answer, or click Stop below that run.` });
  assert.equal(fx.saved().flow.enabled, true);

  assert.equal((await fx.post(`${RUNS}/${id}/question/stop`, { questionId: asked.json.id })).status, 200);
  await until(() => fx.setFlow(false), (r) => r.status === 200);
});

test('a run waiting for a person survives off and on', async (t) => {
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  await fx.start({ config: { flow: fx.flowConfig } });
  const { id } = await startWaiting(fx);
  const pause = await chatPause(fx, id);

  await until(() => fx.setFlow(false), (res) => res.status === 200);
  assert.equal((await fx.get(`${RUNS}/${id}`)).status, 404);
  const local = await fx.socket();
  assert.equal((await fx.setFlow(true)).status, 200);
  const { runs } = await until(() => local.inbox.find((m) => m.type === 'flow_runs'));
  assert.deepEqual(runs.map((r: { id: string }) => r.id), [id]);
  assert.deepEqual((await fx.run(id)).steps.chat.pause, pause);

  const sent = await until(() => fx.post(`${RUNS}/${id}/chat`, { nodeId: 'chat', text: '이어서' }), (res) => res.status !== 409);
  assert.equal(sent.status, 202, sent.text);
  await until(() => fx.agent.calls.length === 1);
  await chatPause(fx, id);
});

test('Flow stays on while recovery is checking calls', async (t) => {
  const fx = featureHub(t, PORT);
  seedInterrupted(fx.dir);
  const ended = deferred<'ended'>();
  let checking = false;
  await fx.start({
    config: { flow: { ...fx.flowConfig, enabled: false } },
    flow: { termination: { confirmEnded: async () => { checking = true; return ended.promise; }, endHandle: async () => {} } },
  });
  try {
    assert.equal((await fx.setFlow(true)).status, 200);
    await until(() => checking);
    const res = await fx.setFlow(false);
    assert.equal(res.status, 409);
    assert.deepEqual(res.json, { error: RECOVERING });
    assert.equal(fx.saved().flow.enabled, true);

    ended.resolve('ended');
    await until(() => fx.setFlow(false), (r) => r.status === 200);
  } finally {
    ended.resolve('ended');
  }
});

test('bad request bodies are refused in English', async (t) => {
  const fx = featureHub(t, PORT);
  await fx.start();
  const bytes = fx.bytes();
  const bodies: Array<[string, string]> = [
    ['{', 'Invalid request body'],
    ['[]', 'Invalid request body'],
    ['null', 'Invalid request body'],
    ['{"enabled":true,"extra":1}', 'Invalid request body'],
    [JSON.stringify({ enabled: 'x'.repeat(1024 * 1024) }), 'Invalid request body'],
    ['', 'Invalid enabled'],
    ['{}', 'Invalid enabled'],
    ['{"enabled":null}', 'Invalid enabled'],
    ['{"enabled":"true"}', 'Invalid enabled'],
  ];
  for (const [body, error] of bodies) {
    const res = await fx.request(FLOW, { method: 'POST', body });
    assert.equal(res.status, 400, body.slice(0, 40));
    assert.deepEqual(res.json, { error }, body.slice(0, 40));
  }
  assert.deepEqual(fx.bytes(), bytes);
  assert.equal((await fx.get(META)).status, 404);
});

test('a broken config.json changes nothing', async (t) => {
  const fx = featureHub(t, PORT);
  const docDir = path.join(fx.dir, 'default-docs');
  await fx.start({ features: { docDir } });
  fx.write('{"hub":{"token":"keep",');
  const bytes = fx.bytes();
  const res = await fx.setFlow(true);
  assert.equal(res.status, 409);
  assert.match(res.json.error, /^config\.json can't be read/);
  assert.deepEqual(fx.bytes(), bytes);
  assert.equal(fs.existsSync(docDir), false);
  assert.equal((await fx.get(META)).status, 404);
  const state = await fx.get(FEATURES);
  assert.equal(state.status, 200);
  assert.match(state.json.configProblem, /^config\.json can't be read/);
  assert.deepEqual(state.json.flow, { enabled: false });
});

test('Flow stays on when turning it off cannot be saved', async (t) => {
  const fx = featureHub(t, PORT);
  await fx.start({ config: { flow: fx.flowConfig } });
  fx.write('{');
  const res = await until(() => fx.setFlow(false), (r) => r.json.error !== RECOVERING);
  assert.equal(res.status, 409);
  assert.match(res.json.error, /^config\.json can't be read/);
  assert.equal((await fx.get(META)).status, 200);
});

test('a flow value that is not an object is left for the person to fix', async (t) => {
  const fx = featureHub(t, PORT);
  await fx.start();
  for (const flow of [[], null, 'on']) {
    fx.write({ hub: { token: TOKEN }, flow });
    const bytes = fx.bytes();
    const res = await fx.setFlow(true);
    assert.equal(res.status, 409);
    assert.deepEqual(res.json, { error: 'flow in config.json must be an object' });
    assert.deepEqual(fx.bytes(), bytes);
  }
  assert.equal((await fx.get(META)).status, 404);
});

test('turning Flow off without a flow block writes none, and the next turn-on writes the defaults', async (t) => {
  const fx = featureHub(t, PORT);
  const docDir = path.join(fx.dir, 'default-docs');
  await fx.start({ config: { flow: fx.flowConfig }, features: { docDir } });
  const rest = { hub: { token: TOKEN }, unknown: { a: 1 } };
  fx.write(rest);
  await until(() => fx.setFlow(false), (res) => res.status === 200);
  assert.deepEqual(fx.saved(), rest);
  assert.equal((await fx.get(META)).status, 404);
  assert.equal((await fx.setFlow(true)).status, 200);
  assert.deepEqual(fx.saved(), { ...rest, flow: defaultFlowConfig(docDir) });
});

test('Flow stays on when its block is no longer an object', async (t) => {
  const fx = featureHub(t, PORT);
  await fx.start({ config: { flow: fx.flowConfig } });
  fx.write({ hub: { token: TOKEN }, flow: [] });
  const bytes = fx.bytes();
  const res = await until(() => fx.setFlow(false), (r) => r.json.error !== RECOVERING);
  assert.equal(res.status, 409);
  assert.deepEqual(res.json, { error: 'flow in config.json must be an object' });
  assert.deepEqual(fx.bytes(), bytes);
  assert.equal((await fx.get(META)).status, 200);
});

const PRESET_IDS = PRESETS.map((preset) => preset.id);
const CODEX_MISSING = 'Codex(GPT)가 이 PC에 설치되어 있지 않음';
const GEMINI_MISSING = 'Gemini가 이 PC에 설치되어 있지 않음';

async function preflights(fx: Fixture): Promise<Record<string, string[]>> {
  const { flows } = (await fx.get(META)).json;
  return Object.fromEntries(flows.map((f: { id: string; preflight: string[] }) => [f.id, f.preflight]));
}

function geminiChat(fx: Fixture): string {
  const def = linearDef('gemini-chat', [{ id: 'chat', kind: 'chat', roles: [{ ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' }] }]);
  fs.writeFileSync(path.join(fx.dir, 'definitions.json'), JSON.stringify([def]));
  return def.id;
}

test('a flow whose AI is not installed says so and does not start', async (t) => {
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  const geminiId = geminiChat(fx);
  await fx.start({ config: { flow: fx.flowConfig }, features: { aiInstalled: (ai) => ai !== 'codex' } });
  const found = await preflights(fx);
  for (const defId of PRESET_IDS) {
    assert.ok(found[defId].length > 0, defId);
    assert.ok(found[defId].every((reason) => reason.endsWith(`(codex): ${CODEX_MISSING}`)), found[defId].join('\n'));
    assert.equal(new Set(found[defId]).size, found[defId].length, 'one reason per role');
  }
  assert.equal(found['design-then-implement'].length, 2);
  assert.deepEqual(found[geminiId], []);

  const start = (defId: string) => fx.post(RUNS, { defId, instruction: '작업 지시', repoId: 'repo', docDirId: 'docs' });
  await until(() => start('sdd'), (res) => !res.text.includes('복구 중'));
  for (const defId of PRESET_IDS) {
    const res = await start(defId);
    assert.equal(res.status, 400, res.text);
    assert.ok(res.json.error.includes(CODEX_MISSING), res.json.error);
  }
  assert.deepEqual((await fx.get(RUNS)).json.runs, []);
  assert.equal((await start(geminiId)).status, 201);
});

test('an AI that is off keeps that reason alone, and a run already going is not checked again', async (t) => {
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  let installed = true;
  await fx.start({ config: { flow: fx.flowConfig }, features: { aiInstalled: () => installed } });
  for (const reasons of Object.values(await preflights(fx))) assert.deepEqual(reasons, []);
  const { id } = await startWaiting(fx);
  await chatPause(fx, id);
  installed = false;
  assert.equal((await fx.post(`${RUNS}/${id}/chat`, { nodeId: 'chat', text: '안녕' })).status, 202);
  await until(() => fx.agent.calls.length === 1);
  await chatPause(fx, id);
  assert.equal((await fx.post(`${RUNS}/${id}/chat/confirm`, { nodeId: 'chat' })).status, 200);
  await until(() => fx.run(id), (run) => run.steps.approve.pause?.kind === 'approve');

  assert.equal((await fx.post(`${FLOW}/ai`, { ai: 'codex', enabled: false })).status, 200);
  const { flows } = (await fx.get(META)).json;
  for (const { reasons, preflight } of flows) {
    const all = [...reasons, ...preflight].join('\n');
    assert.match(all, /Codex\(GPT\)가 꺼져 있음/);
    assert.doesNotMatch(all, /설치되어 있지 않음/);
  }
});

test('without a given check the hub looks for the real CLIs, but not when the agent is a fake', async (t) => {
  const models = { codex: async () => [], gemini: async () => [] };
  for (const [flow, reasons] of [[{ agent: undefined, models }, [`단계 "chat" roles(gemini): ${GEMINI_MISSING}`]], [{}, []]] as const) {
    const fx = featureHub(t, PORT);
    const defId = geminiChat(fx);
    // test/isolate-home.ts names an agy that does not exist.
    const hub = await fx.start({ config: { flow: fx.flowConfig }, flow });
    assert.deepEqual((await preflights(fx))[defId], reasons);
    await hub.stop();
  }
});

test('a document folder that cannot be made is reported and nothing is saved', async (t) => {
  const fx = featureHub(t, PORT);
  const file = path.join(fx.dir, 'a-file');
  fs.writeFileSync(file, '');
  await fx.start({ features: { docDir: path.join(file, 'docs') } });
  const bytes = fx.bytes();
  const res = await fx.setFlow(true);
  assert.equal(res.status, 409);
  assert.match(res.json.error, /^The document folder can't be created: /);
  assert.deepEqual(fx.bytes(), bytes);
  assert.equal((await fx.get(META)).status, 404);
});

test('an unexpected failure still gets an answer', async (t) => {
  const fx = featureHub(t, PORT);
  await fx.start({ config: { flow: fx.flowConfig } });
  const failure = new Error('private detail');
  const logged = t.mock.method(logger, 'error', () => {});
  t.mock.method(FlowManager.prototype, 'offProblem', () => { throw failure; });
  const res = await fx.setFlow(false);
  assert.equal(res.status, 500);
  assert.deepEqual(res.json, { error: 'Unexpected error' });
  assert.ok(logged.mock.calls.some(({ arguments: args }) => (args as unknown[]).includes(failure)));
});

test('a request whose body arrives after the hub began to stop saves nothing', async (t) => {
  const fx = featureHub(t, PORT);
  const hub = await fx.start();
  const bytes = fx.bytes();
  const handled = t.mock.method(FeatureSettings.prototype, 'handleHttp');
  const req = http.request({
    host: '127.0.0.1', port: PORT, path: FLOW, method: 'POST', agent: false,
    headers: { ...COOKIE, 'Content-Type': 'application/json' },
  });
  const answered = once(req, 'response');
  req.write('{"enabled":');
  await until(() => handled.mock.callCount() === 1);
  const stopped = hub.stop();
  req.end('true}');
  const [res] = await answered;
  assert.equal(res.statusCode, 409);
  assert.deepEqual(JSON.parse(Buffer.concat(await res.toArray()).toString()), { error: 'The hub is stopping' });
  await stopped;
  assert.deepEqual(fx.bytes(), bytes);
});

test('a hub that waits for its last call refuses every change', async (t) => {
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  const answer = deferred<Reply>();
  fx.agent.script = () => answer.promise;
  const hub = await fx.start({ config: { flow: fx.flowConfig } });
  try {
    const { id } = await startWaiting(fx);
    await chatPause(fx, id);
    assert.equal((await fx.post(`${RUNS}/${id}/chat`, { nodeId: 'chat', text: '안녕' })).status, 202);
    await until(() => fx.agent.calls[0]);
    const stopped = hub.stop();
    const res = await fx.setFlow(false);
    assert.equal(res.status, 409);
    assert.deepEqual(res.json, { error: 'The hub is stopping' });
    assert.equal(fx.saved().flow.enabled, true);
    answer.resolve({});
    await stopped;
  } finally {
    answer.resolve({});
  }
});

function sources(folder: string) {
  const root = new URL(`../${folder}/`, import.meta.url);
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.(ts|js|html)$/.test(name))
    .map((name) => name.replaceAll('\\', '/'))
    .map((name) => ({ file: `${folder}/${name}`, lines: fs.readFileSync(new URL(name, root), 'utf8').split(/\r?\n/) }));
}

test('no screen or notice calls a routine 흐름', () => {
  const AI_TEXT = ['src/flow/conductor.ts', 'src/flow/steps.ts'];
  const files = sources('src');
  assert.ok(files.some(({ file }) => file === 'src/dashboard/index.html'), 'the folder is read');
  const left = files.filter(({ file }) => !AI_TEXT.includes(file)).flatMap(({ file, lines }) =>
    lines.filter((line) => line.includes('흐름') && !line.includes('이 흐름에는 지휘자가 없음')).map((line) => `${file}: ${line.trim()}`));
  assert.deepEqual(left, []);
});
