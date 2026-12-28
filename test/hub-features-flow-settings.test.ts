// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentResult } from '../src/flow/agents.js';
import { PRESETS } from '../src/flow/presets.js';
import type { FlowRun } from '../src/flow/types.js';
import { repositoryRoot } from '../src/flow/worktree.js';
import type { FeatureOptions } from '../src/hub/features.js';
import { findRepositories } from '../src/hub/repo-search.js';
import { CONFIG_FILE } from '../src/shared/constants.js';
import { isSafeId } from '../src/shared/control-protocol.js';
import { deferred, emptyStep, linearDef, seedRun } from './helpers/flow-engine-fixture.js';
import { AUTH, FEATURES, REMOTE, TOKEN, featureHub, gitRepo, until } from './helpers/hub-features-fixture.js';

const PORT = 7942;
const AI = `${FEATURES}/flow/ai`;
const FULL_ACCESS = `${FEATURES}/flow/full-access`;
const AI_WORK = `${FEATURES}/flow/ai-work`;
const REPOS = `${FEATURES}/flow/repos`;
const REMOVE = `${REPOS}/delete`;
const GROUPS = `${FEATURES}/flow/repo-groups`;
const REMOVE_GROUP = `${GROUPS}/delete`;
const PAUSE_AT = `${FEATURES}/flow/pause-at`;
const META = '/api/flows/meta';
const RUNS = '/api/flows/runs';
const WINDOWS = process.platform === 'win32';
const OFF_FULL_ACCESS = /전체 권한이 꺼져 있음/;

type Fixture = ReturnType<typeof featureHub>;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true, stdio: 'pipe', encoding: 'utf8' });
const real = (dir: string) => fs.realpathSync.native(dir);

async function startHub(t: TestContext, flow: Record<string, unknown> = {}, features: FeatureOptions = {}) {
  const fx = featureHub(t, PORT);
  const config = { ...fx.flowConfig, ...flow };
  const hub = await fx.start({ config: { flow: config }, features: { aiInstalled: () => true, ...features } });
  return { fx, hub, config };
}

async function flowState(fx: Fixture) {
  const res = await fx.get(FEATURES);
  assert.equal(res.status, 200, res.text);
  return res.json.flow;
}

async function refused(fx: Fixture, url: string, body: unknown, status: number, error: string, id?: string): Promise<void> {
  const bytes = fx.bytes();
  const res = await fx.post(url, body);
  assert.deepEqual([res.status, res.json], [status, { error, ...(id !== undefined && { id }) }], JSON.stringify(body));
  assert.deepEqual(fx.bytes(), bytes, JSON.stringify(body));
}

async function accepted(fx: Fixture, url: string, body: unknown, ids?: string[]): Promise<void> {
  const res = await fx.post(url, body);
  assert.deepEqual([res.status, res.json], [200, { ok: true, ...(ids && { ids }) }], res.text);
}

function gatedLookup() {
  const gate = deferred();
  const waiting: string[] = [];
  return {
    gate, waiting,
    repositoryRoot: async (dir: string) => {
      waiting.push(dir);
      await gate.promise;
      return repositoryRoot(dir);
    },
  };
}

test('a pasted path is cleaned and saved as the repository root', async (t) => {
  const { fx, config } = await startHub(t, { repos: [] });
  const repo = gitRepo(path.join(fx.dir, 'my app'));
  fs.mkdirSync(path.join(repo, 'sub'));
  const local = await fx.socket();
  const remote = await fx.socket(REMOTE);
  const seen = local.inbox.length;

  await accepted(fx, REPOS, { path: `\u3000 " ${path.join(repo, 'sub')}${path.sep} "\u00a0 ` }, ['my-app']);
  const { flow } = fx.saved();
  assert.deepEqual(flow, { ...config, repos: [{ id: 'my-app', path: flow.repos[0].path }] });
  assert.equal(flow.repos[0].path, path.resolve(flow.repos[0].path));
  assert.equal(real(flow.repos[0].path), real(repo));
  assert.deepEqual((await fx.get(META)).json.repos, ['my-app']);
  assert.deepEqual((await flowState(fx)).repos, flow.repos);

  const news = await until(() => local.inbox.slice(seen), (messages) => messages.some((m) => m.type === 'features_changed'));
  assert.deepEqual(news.map((m) => m.type), ['flow_config', 'features_changed']);
  assert.equal(remote.inbox.some((m) => m.type === 'flow_config' || m.type === 'features_changed'), false);
});

test('folders with Korean names get usable ids', async (t) => {
  const { fx } = await startHub(t, { repos: undefined });
  for (const [name, id] of [['흐름', 'repo'], ['작업', 'repo-2']]) await accepted(fx, REPOS, { path: gitRepo(path.join(fx.dir, name)) }, [id]);
  const { repos } = fx.saved().flow;
  assert.deepEqual(repos.map((r: { id: string }) => r.id), ['repo', 'repo-2']);
  assert.deepEqual(repos.map((r: { path: string }) => path.basename(r.path)), ['흐름', '작업']);
  assert.ok(repos.every((r: { id: string }) => isSafeId(r.id)));
  assert.deepEqual((await fx.get(META)).json.repos, ['repo', 'repo-2']);
});

test('bad repository paths are refused with a reason', async (t) => {
  const { fx } = await startHub(t);
  const missing = path.join(fx.dir, 'missing');
  const file = path.join(fx.dir, 'file.txt');
  const plain = path.join(fx.dir, 'plain');
  const bare = path.join(fx.dir, 'bare.git');
  const broken = gitRepo(path.join(fx.dir, 'broken'));
  fs.writeFileSync(file, '');
  fs.mkdirSync(plain);
  git(fx.dir, 'init', '--quiet', '--bare', bare);
  fs.writeFileSync(path.join(broken, '.git', 'config'), '[core\n');

  const notFull = ['', '  ', '"', 'work/app', '.', '~/app', ...(WINDOWS ? ['\\work\\app', '/work/app', 'C:work', 'C:', '\\\\'] : ['C:\\work'])];
  for (const typed of notFull) await refused(fx, REPOS, { path: typed }, 400, 'Enter a full path');
  await refused(fx, REPOS, { path: missing }, 400, `Folder not found: ${missing}`);
  await refused(fx, REPOS, { path: `"${missing}" ` }, 400, `Folder not found: ${missing}`);
  await refused(fx, REPOS, { path: file }, 400, `Folder not found: ${file}`);
  await refused(fx, REPOS, { path: plain }, 400, `Not a git repository: ${plain}`);
  await refused(fx, REPOS, { path: bare }, 400, `This repository has no working tree: ${bare}`);

  const bytes = fx.bytes();
  const res = await fx.post(REPOS, { path: broken });
  assert.equal(res.status, 409);
  assert.match(res.json.error, /^fatal: bad config line 1 in file .+$/);
  assert.deepEqual(fx.bytes(), bytes);
});

test('a PC without git says so', async (t) => {
  const { fx } = await startHub(t);
  const repo = gitRepo(fx.repo);
  const { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = path.join(fx.dir, 'no-programs');
  await refused(fx, REPOS, { path: repo }, 409, 'Git was not found on this PC');
});

test('a git failure without any output is reported by its own message', async (t) => {
  const { fx } = await startHub(t, {}, { repositoryRoot: async () => { throw Object.assign(new Error('git broke\nat a line'), { code: 128, stderr: ' \n' }); } });
  await refused(fx, REPOS, { path: gitRepo(fx.repo) }, 409, 'git broke');
});

test('the same repository is not added twice', async (t) => {
  const { fx } = await startHub(t);
  const added = `Already added: ${fx.repo}`;
  // The folder of a saved repository is still missing here, which must not get in the way of another one.
  await accepted(fx, REPOS, { path: gitRepo(path.join(fx.dir, 'other')) }, ['other']);
  gitRepo(fx.repo);
  const sub = path.join(fx.repo, 'sub');
  const linked = path.join(fx.dir, 'linked');
  fs.mkdirSync(sub);
  git(fx.repo, 'worktree', 'add', '--quiet', '-b', 'side', linked);
  for (const dir of [fx.repo, sub, linked, ...(WINDOWS ? [fx.repo.toUpperCase()] : [])]) await refused(fx, REPOS, { path: dir }, 409, added, 'repo');
  assert.deepEqual(fx.saved().flow.repos.map((r: { id: string }) => r.id), ['repo', 'other']);
});

test('a repository saved while the saved ones are being read is not added again', async (t) => {
  const { fx } = await startHub(t, { repos: [] });
  const repo = gitRepo(path.join(fx.dir, 'wanted'));
  // Reading this one takes a git call, and the other requests save meanwhile.
  await accepted(fx, REPOS, { path: gitRepo(path.join(fx.dir, 'saved')) }, ['saved']);
  const statuses = (await Promise.all(Array.from({ length: 5 }, () => fx.post(REPOS, { path: repo })))).map((res) => res.status);
  assert.deepEqual(statuses.sort(), [200, 409, 409, 409, 409]);
  assert.equal((await flowState(fx)).repos.length, 2);
});

test('two requests for one repository at the same time add it once', async (t) => {
  const { gate, waiting, repositoryRoot } = gatedLookup();
  const { fx } = await startHub(t, { repos: [] }, { repositoryRoot });
  gitRepo(fx.repo);
  const both = [fx.post(REPOS, { path: fx.repo }), fx.post(REPOS, { path: fx.repo })];
  await until(() => waiting.length === 2);
  gate.resolve();
  const statuses = (await Promise.all(both)).map((res) => res.status);
  assert.deepEqual(statuses.sort(), [200, 409]);
  assert.equal(fx.saved().flow.repos.length, 1);
});

test('a repository of an unfinished run cannot be removed', async (t) => {
  const { fx, config } = await startHub(t);
  gitRepo(fx.repo);
  const { id } = await fx.startRun();
  await until(() => fx.run(id), (run) => run.steps.chat.pause?.kind === 'chat');
  await refused(fx, REMOVE, { id: 'repo' }, 409, 'Used by a run that is not finished: SDD');

  assert.equal((await fx.post(`${RUNS}/${id}/cancel`)).status, 200);
  await accepted(fx, REMOVE, { id: 'repo' });
  assert.deepEqual(fx.saved().flow, { ...config, repos: [] });
  assert.ok(fs.existsSync(path.join(fx.repo, '.git')));
  assert.deepEqual((await fx.get(META)).json.repos, []);
  await refused(fx, REMOVE, { id: 'repo' }, 404, 'Repository not found');
});

test('removing a repository leaves entries the policy refuses', async (t) => {
  const { fx } = await startHub(t);
  const entries = [{ id: 'repo', path: 'relative' }, { id: 'bad', path: 'relative' }];
  fx.write({ hub: { token: TOKEN }, flow: { ...fx.flowConfig, repos: [entries[0], { id: 'repo', path: `${fx.repo}${path.sep}` }, entries[1]] } });
  assert.deepEqual((await flowState(fx)).repos, [{ id: 'repo', path: fx.repo }]);
  await refused(fx, REMOVE, { id: 'bad' }, 404, 'Repository not found');
  await accepted(fx, REMOVE, { id: 'repo' });
  assert.deepEqual(fx.saved().flow.repos, entries);
});

test('models turn off and on without losing the combos', async (t) => {
  const { fx, config } = await startHub(t);
  assert.deepEqual((await flowState(fx)).ais, { codex: { on: true, installed: true }, gemini: { on: true, installed: true } });
  await accepted(fx, AI, { ai: 'codex', enabled: false });
  assert.deepEqual(fx.saved().flow, { ...config, disabledAis: ['codex'] });
  assert.deepEqual((await fx.get(META)).json.disabledAis, ['codex']);
  assert.deepEqual((await flowState(fx)).ais, { codex: { on: false, installed: true }, gemini: { on: true, installed: true } });
  await accepted(fx, AI, { ai: 'codex', enabled: true });
  assert.deepEqual(fx.saved().flow, { ...config, disabledAis: [] });
  assert.equal((await flowState(fx)).ais.codex.on, true);
});

test('turning on a model without a combo adds the default one', async (t) => {
  const claude = { ai: 'claude', model: 'opus', effort: 'low' };
  const { fx } = await startHub(t, { combos: [claude] });
  assert.equal((await flowState(fx)).ais.gemini.on, false);
  await accepted(fx, AI, { ai: 'gemini', enabled: true });
  assert.deepEqual(fx.saved().flow.combos, [claude, { ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' }]);
  assert.equal((await flowState(fx)).ais.gemini.on, true);
});

test('an AI that is not installed can be turned off but not on', async (t) => {
  const { fx } = await startHub(t, {}, { aiInstalled: () => false });
  for (const [ai, name] of [['codex', 'Codex'], ['gemini', 'agy']]) {
    assert.deepEqual((await flowState(fx)).ais[ai], { on: true, installed: false });
    await refused(fx, AI, { ai, enabled: true }, 409, `${name} is not installed on this PC`);
    await accepted(fx, AI, { ai, enabled: false });
    assert.deepEqual((await flowState(fx)).ais[ai], { on: false, installed: false });
    await refused(fx, AI, { ai, enabled: true }, 409, `${name} is not installed on this PC`);
  }
});

test('without the test option the hub looks for the real programs', async (t) => {
  const { fx } = await startHub(t, {}, { aiInstalled: undefined });
  const bin = path.join(fx.dir, 'bin');
  fs.mkdirSync(bin);
  const { PATH, LOCALAPPDATA, APPDATA, CLAUDE_ALARM_AGY_COMMAND } = process.env;
  t.after(() => {
    for (const [key, value] of Object.entries({ PATH, LOCALAPPDATA, APPDATA, CLAUDE_ALARM_AGY_COMMAND })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, { PATH: bin, LOCALAPPDATA: bin, APPDATA: bin });
  const installed = async () => Object.values<{ installed: boolean }>((await flowState(fx)).ais).map((ai) => ai.installed);
  assert.deepEqual(await installed(), [false, false]);
  fs.writeFileSync(path.join(bin, WINDOWS ? 'codex.cmd' : 'codex'), '');
  assert.deepEqual(await installed(), [true, false]);
  process.env.CLAUDE_ALARM_AGY_COMMAND = path.join(bin, 'agy');
  fs.writeFileSync(process.env.CLAUDE_ALARM_AGY_COMMAND, '');
  assert.deepEqual(await installed(), [true, true]);
});

test('full access needs a confirmation to turn on and none to turn off', async (t) => {
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  const implement = (id: string) => ({
    id, kind: 'implement' as const, roles: [{ ai: 'claude' as const, model: 'claude-m', effort: 'low' }], implement: { mode: 'sequential' as const },
  });
  const def = linearDef('building', [implement('first'), implement('second')]);
  fs.writeFileSync(path.join(fx.dir, 'definitions.json'), JSON.stringify([def]));
  const answer = deferred<Partial<AgentResult>>();
  fx.agent.script = () => answer.promise;
  await fx.start({ config: { flow: { ...fx.flowConfig, allowFullAccessImplement: false } } });
  const preflight = async (): Promise<string> => {
    const { flows } = (await fx.get(META)).json;
    return flows.find((f: { id: string }) => f.id === def.id).preflight.join('\n');
  };
  try {
    assert.equal((await flowState(fx)).fullAccess, false);
    assert.match(await preflight(), OFF_FULL_ACCESS);
    await refused(fx, FULL_ACCESS, { enabled: true }, 400, 'Confirm full access first');
    await refused(fx, FULL_ACCESS, { enabled: true, confirmed: false }, 400, 'Confirm full access first');
    assert.match(await preflight(), OFF_FULL_ACCESS);

    await accepted(fx, FULL_ACCESS, { enabled: true, confirmed: true });
    assert.equal(fx.saved().flow.allowFullAccessImplement, true);
    assert.equal((await flowState(fx)).fullAccess, true);
    assert.equal(await preflight(), '');

    const { id } = await fx.startRun(def.id);
    const call = await until(() => fx.agent.calls[0]);
    assert.equal(call.fullAccess, true);
    await accepted(fx, FULL_ACCESS, { enabled: false });
    assert.equal(fx.saved().flow.allowFullAccessImplement, false);
    assert.equal(call.signal.aborted, false);

    answer.resolve({});
    const run = await until(() => fx.run(id), (r) => r.steps.second.pause);
    assert.equal(call.signal.aborted, false);
    assert.equal(run.steps.first.status, 'done');
    const { pause } = run.steps.second;
    assert.ok(pause?.kind === 'failure' && pause.permission);
    assert.match(pause.error, OFF_FULL_ACCESS);
    assert.equal(fx.agent.calls.length, 1);
  } finally {
    answer.resolve({});
  }
});

test('existing settings without the key show full access as on', async (t) => {
  const { fx, config } = await startHub(t);
  assert.equal('allowFullAccessImplement' in config, false);
  const seen = async () => [(await flowState(fx)).fullAccess, (await fx.get(META)).json.allowFullAccess];
  assert.deepEqual(await seen(), [true, true]);
  await accepted(fx, FULL_ACCESS, { enabled: false });
  assert.deepEqual(await seen(), [false, false]);
  assert.deepEqual(fx.saved().flow, { ...config, allowFullAccessImplement: false });
});

test('AI tasks are off until confirmed, and each switch leaves the other alone', async (t) => {
  const { fx, config } = await startHub(t);
  assert.equal('allowAiWork' in config, false);
  const seen = async () => [
    (await flowState(fx)).aiWork,
    (await fx.get(META)).json.allowAiWork,
    (await fx.get('/api/flows/definitions')).json.allowAiWork,
  ];
  assert.deepEqual(await seen(), [false, false, false]);
  await refused(fx, AI_WORK, { enabled: true }, 400, 'Confirm AI tasks first');
  await refused(fx, AI_WORK, { enabled: true, confirmed: false }, 400, 'Confirm AI tasks first');

  await accepted(fx, AI_WORK, { enabled: true, confirmed: true });
  assert.deepEqual(fx.saved().flow, { ...config, allowAiWork: true });
  assert.deepEqual(await seen(), [true, true, true]);

  await accepted(fx, FULL_ACCESS, { enabled: false });
  assert.deepEqual(fx.saved().flow, { ...config, allowAiWork: true, allowFullAccessImplement: false });

  await accepted(fx, AI_WORK, { enabled: false });
  assert.deepEqual(fx.saved().flow, { ...config, allowAiWork: false, allowFullAccessImplement: false });
  assert.deepEqual(await seen(), [false, false, false]);

  await accepted(fx, FULL_ACCESS, { enabled: true, confirmed: true });
  assert.deepEqual(fx.saved().flow, { ...config, allowAiWork: false, allowFullAccessImplement: true });
});

test('the pause percentages are saved and used without a restart', async (t) => {
  const { fx, config } = await startHub(t);
  assert.deepEqual((await flowState(fx)).pauseAt, { claude: 80, codex: 80, gemini: 85 });
  const at = { claude: 70, codex: 20, gemini: 100 };
  const local = await fx.socket();
  await accepted(fx, PAUSE_AT, at);
  assert.deepEqual(await until(() => local.inbox.find((m) => m.type === 'flow_config')), { type: 'flow_config', pauseAt: at });
  assert.deepEqual(fx.saved().flow, { ...config, pauseAt: at });
  assert.deepEqual((await flowState(fx)).pauseAt, at);
  assert.deepEqual((await fx.get(META)).json.pauseAt, at);
});

test('a lowered percentage stops the next call and another model finishes the run', async (t) => {
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  const def = linearDef('drafting', [{ id: 'draft', kind: 'write', roles: [{ ai: 'codex', model: 'codex-m', effort: 'high' }] }]);
  const definitions = path.join(fx.dir, 'definitions.json');
  fs.writeFileSync(definitions, JSON.stringify([def]));
  const stored = fs.readFileSync(definitions);
  await fx.start({
    config: { flow: fx.flowConfig },
    flow: {
      limits: async (ai, model) => {
        const now = Date.now();
        const limits = ai === 'codex' ? { fiveHour: { usedPercent: 30, resetsAt: now + 3_600_000 }, updatedAt: now } : null;
        return { ai, model, limits, readAt: now };
      },
    },
  });
  await accepted(fx, PAUSE_AT, { claude: 80, codex: 20, gemini: 85 });

  const { id } = await fx.startRun(def.id);
  const waiting = await until(() => fx.run(id), (run) => run.steps.draft.pause);
  const { pause } = waiting.steps.draft;
  assert.ok(pause?.kind === 'limit_wait');
  assert.deepEqual([waiting.steps.draft.status, pause.ai, pause.threshold], ['limit_wait', 'codex', '5시간 사용 20% 이상이면 차단']);
  assert.equal(fx.agent.calls.length, 0);

  await accepted(fx, `${RUNS}/${id}/limit`, {
    nodeId: 'draft', visit: pause.visit, action: 'use', picks: [{ list: 0, role: { ai: 'claude', model: 'claude-m', effort: 'low' } }],
  });
  const done = await until(() => fx.run(id), (run) => run.finishedAt !== undefined);
  assert.equal(done.steps.draft.status, 'done');
  assert.deepEqual(fx.agent.calls.map((call) => [call.ai, call.model, call.effort]), [['claude', 'claude-m', 'low']]);
  assert.deepEqual(fs.readFileSync(definitions), stored);
});

test('a wrong percentage changes nothing', async (t) => {
  const { fx } = await startHub(t);
  const at = { claude: 70, codex: 20, gemini: 100 };
  const wrong = 'Enter a whole number from 1 to 100';
  for (const value of [0, 101, 50.5, '80', null]) {
    for (const ai of ['claude', 'codex', 'gemini']) await refused(fx, PAUSE_AT, { ...at, [ai]: value }, 400, wrong);
  }
  await refused(fx, PAUSE_AT, { claude: 70, codex: 20 }, 400, wrong);
  await refused(fx, PAUSE_AT, {}, 400, wrong);
  await refused(fx, PAUSE_AT, { ...at, other: 1 }, 400, 'Invalid request body');
  const bytes = fx.bytes();
  for (const headers of [AUTH, REMOTE]) assert.equal((await fx.post(PAUSE_AT, at, headers)).status, 403);
  assert.deepEqual(fx.bytes(), bytes);
});

test('sub-settings need Flow on', async (t) => {
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  await fx.start({ config: { flow: { ...fx.flowConfig, enabled: false } } });
  for (const [url, body] of [
    [AI, { ai: 'codex', enabled: false }],
    [FULL_ACCESS, { enabled: true, confirmed: true }],
    [REPOS, { path: fx.repo }],
    [REMOVE, { id: 'repo' }],
    [GROUPS, { name: 'A', repoIds: ['repo'] }],
    [REMOVE_GROUP, { id: 'group-1' }],
  ] as const) await refused(fx, url, body, 409, 'Turn Routine on first');
  assert.deepEqual(await flowState(fx), { enabled: false });
});

test('sub-settings are refused to anyone but a cookie dashboard on this PC', async (t) => {
  const { fx } = await startHub(t);
  const bytes = fx.bytes();
  for (const headers of [AUTH, REMOTE]) {
    for (const url of [AI, FULL_ACCESS, REPOS, REMOVE, GROUPS, REMOVE_GROUP]) {
      assert.equal((await fx.post(url, { enabled: true, confirmed: true }, headers)).status, 403, url);
    }
  }
  assert.deepEqual(fx.bytes(), bytes);
});

test('values of the wrong type are refused', async (t) => {
  const { fx } = await startHub(t);
  for (const [url, body, error] of [
    [AI, { enabled: true }, 'Invalid ai'],
    [AI, { ai: 'claude', enabled: false }, 'Invalid ai'],
    [AI, { ai: ['codex'], enabled: false }, 'Invalid ai'],
    [AI, { ai: 'codex' }, 'Invalid enabled'],
    [AI, { ai: 'codex', enabled: 1 }, 'Invalid enabled'],
    [FULL_ACCESS, { confirmed: true }, 'Invalid enabled'],
    [FULL_ACCESS, { enabled: true, confirmed: 'yes' }, 'Invalid confirmed'],
    [FULL_ACCESS, { enabled: false, confirmed: null }, 'Invalid confirmed'],
    [REPOS, {}, 'Invalid path'],
    [REPOS, { path: [fx.repo] }, 'Invalid path'],
    [REPOS, { path: `${fx.repo}\0` }, 'Invalid path'],
    [REMOVE, {}, 'Invalid id'],
    [REMOVE, { id: '../repo' }, 'Invalid id'],
    [REMOVE, { id: 'repo', path: fx.repo }, 'Invalid request body'],
  ] as const) await refused(fx, url, body, 400, error);
});

test('a config.json the settings cannot change is left as it is', async (t) => {
  const { fx } = await startHub(t);
  gitRepo(fx.repo);
  const hub = { token: TOKEN };
  const missing = 'flow is missing from config.json. Turn Routine off and on again to write it';

  fx.write({ hub, flow: { ...fx.flowConfig, repos: {} } });
  await refused(fx, REPOS, { path: fx.repo }, 409, 'flow.repos in config.json must be an array');
  fx.write({ hub, flow: { ...fx.flowConfig, combos: 'x' } });
  await refused(fx, AI, { ai: 'codex', enabled: true }, 409, 'flow.combos in config.json must be an array');
  fx.write({ hub });
  await refused(fx, FULL_ACCESS, { enabled: false }, 409, missing);
  await refused(fx, REPOS, { path: fx.repo }, 409, missing);
  fx.write({ hub, flow: 'on' });
  await refused(fx, FULL_ACCESS, { enabled: false }, 409, 'flow in config.json must be an object');

  fx.write({ hub, flow: fx.flowConfig });
  const before = await flowState(fx);
  fx.write('{');
  const res = await fx.post(FULL_ACCESS, { enabled: false });
  assert.equal(res.status, 409);
  assert.match(res.json.error, /^config\.json can't be read/);
  assert.equal(fx.bytes().toString(), '{');
  const state = await fx.get(FEATURES);
  assert.equal(state.status, 200);
  assert.match(state.json.configProblem, /^config\.json can't be read/);
  assert.deepEqual(state.json.flow, before);
});

test('a repository looked up while Flow is turned off is not saved', async (t) => {
  const { gate, waiting, repositoryRoot } = gatedLookup();
  const { fx } = await startHub(t, { repos: [] }, { repositoryRoot });
  gitRepo(fx.repo);
  const adding = fx.post(REPOS, { path: fx.repo });
  await until(() => waiting.length === 1);
  await until(() => fx.setFlow(false), (res) => res.status === 200);
  const bytes = fx.bytes();
  gate.resolve();
  const res = await adding;
  assert.deepEqual([res.status, res.json], [409, { error: 'Turn Routine on first' }]);
  assert.deepEqual(fx.bytes(), bytes);
});

test('a repository looked up while the hub stops is not saved', async (t) => {
  const { gate, waiting, repositoryRoot } = gatedLookup();
  const { fx, hub } = await startHub(t, { repos: [] }, { repositoryRoot });
  gitRepo(fx.repo);
  const bytes = fx.bytes();
  const adding = fx.post(REPOS, { path: fx.repo });
  await until(() => waiting.length === 1);
  const stopped = hub.stop();
  gate.resolve();
  const res = await adding;
  assert.deepEqual([res.status, res.json], [409, { error: 'The hub is stopping' }]);
  await stopped;
  assert.deepEqual(fx.bytes(), bytes);
});

const STOPPED_EARLY = 'The search stopped early, so some may be missing.';

/** Enough for the search, which only looks for the folder; Git itself refuses it. */
function emptyRepo(...parts: string[]): string {
  const dir = path.join(...parts);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  return dir;
}

test('a folder that only holds repositories offers the ones inside', async (t) => {
  const { fx } = await startHub(t, { repos: [] });
  const parent = path.join(fx.dir, 'uzb');
  const manual = gitRepo(path.join(parent, 'manual'));
  const backend = gitRepo(path.join(parent, 'internal', 'uzbek-backend'));
  emptyRepo(parent, 'internal', '한글 & b');
  emptyRepo(manual, 'inside-a-repository');
  emptyRepo(parent, 'one', 'two', 'three-levels-down');
  emptyRepo(parent, '.hidden');
  emptyRepo(parent, 'node_modules', 'package');
  fs.symlinkSync(emptyRepo(fx.dir, 'elsewhere', 'behind-a-link'), path.join(parent, 'link'), 'junction');
  fs.symlinkSync(path.join(fx.dir, 'elsewhere'), path.join(parent, 'internal', 'link'), 'junction');
  git(manual, 'worktree', 'add', '--quiet', '-b', 'side', path.join(parent, 'linked'));
  emptyRepo(parent, 'linked', 'vendor');
  // The saved path is a linked worktree: the same repository to Flow, at another path.
  const elsewhere = path.join(fx.dir, 'manual-side');
  git(manual, 'worktree', 'add', '--quiet', '-b', 'other-side', elsewhere);
  await accepted(fx, REPOS, { path: elsewhere }, ['manual-side']);

  const local = await fx.socket();
  const seen = local.inbox.length;
  const bytes = fx.bytes();
  const res = await fx.post(REPOS, { path: `"${parent}${path.sep}" ` });
  assert.equal(res.status, 400);
  assert.deepEqual(res.json, {
    error: `Not a git repository: ${parent}${path.sep}`,
    candidates: [
      { path: real(backend), name: path.join('internal', 'uzbek-backend'), added: false },
      { path: path.join(real(parent), 'internal', '한글 & b'), name: path.join('internal', '한글 & b'), added: false },
      { path: real(manual), name: 'manual', added: true },
    ],
  });
  assert.deepEqual(fx.bytes(), bytes);
  assert.equal(local.inbox.slice(seen).some((m) => m.type === 'features_changed'), false);
});

test('only a folder Git calls no repository is searched', async (t) => {
  let failure: Error & { code?: unknown; stderr?: string } = new Error();
  const { fx } = await startHub(t, {}, { repositoryRoot: async () => { throw failure; } });
  const parent = path.dirname(emptyRepo(fx.dir, 'parent', 'inside'));
  for (const [code, stderr, status, error] of [
    ['ENOENT', '', 409, 'Git was not found on this PC'],
    [128, "fatal: detected dubious ownership in repository at 'x'\n", 409, "fatal: detected dubious ownership in repository at 'x'"],
    [128, 'fatal: this operation must be run in a work tree\n', 400, `This repository has no working tree: ${parent}`],
  ] as const) {
    failure = Object.assign(new Error('failed'), { code, stderr });
    await refused(fx, REPOS, { path: parent }, status, error);
  }
  failure = Object.assign(new Error('failed'), { code: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' });
  assert.deepEqual((await fx.post(REPOS, { path: parent })).json.candidates.map((c: { name: string }) => c.name), ['inside']);
});

test('a folder without repositories two levels down is refused as before', async (t) => {
  const { fx } = await startHub(t);
  const parent = path.join(fx.dir, 'plain');
  emptyRepo(parent, 'one', 'two', 'three');
  await refused(fx, REPOS, { path: parent }, 400, `Not a git repository: ${parent}`);
});

test('at most 100 repositories are listed, by name, and the answer says so', async (t) => {
  const { fx } = await startHub(t, { repos: [] });
  const parent = path.join(fx.dir, 'many');
  const names = Array.from({ length: 101 }, (_, i) => `r${String(i).padStart(3, '0')}`);
  for (const name of names.slice(0, 100).reverse()) emptyRepo(parent, name);
  const exact = await fx.post(REPOS, { path: parent });
  assert.equal(exact.json.candidates.length, 100);
  assert.equal('note' in exact.json, false);

  emptyRepo(parent, names[100]);
  const { json } = await fx.post(REPOS, { path: parent });
  assert.deepEqual(json.candidates.map((c: { name: string }) => c.name), names.slice(0, 100));
  assert.equal(json.note, 'Only the first 100 are listed.');
});

test('the search ends on a huge folder and says that some may be missing', async (t) => {
  const { fx } = await startHub(t);
  const parent = path.join(fx.dir, 'huge');
  emptyRepo(parent, 'top');
  for (const name of ['a', 'b', 'c']) emptyRepo(parent, name, 'deep');
  const names = async (limits?: { folders: number; ms: number }) => {
    const { repos, note } = await findRepositories(parent, limits);
    return [repos.map((r) => r.name), note];
  };
  const all = ['a', 'b', 'c'].map((name) => path.join(name, 'deep'));
  assert.deepEqual(await names(), [[...all, 'top'], undefined]);
  assert.deepEqual(await names({ folders: 7, ms: 60_000 }), [[...all, 'top'], undefined]);
  assert.deepEqual(await names({ folders: 4, ms: 60_000 }), [['top'], STOPPED_EARLY], 'the first level comes first');
  assert.deepEqual(await names({ folders: 7, ms: -1 }), [[], STOPPED_EARLY]);
});

test('a folder that cannot be read is skipped', async (t) => {
  const { fx } = await startHub(t);
  const parent = path.join(fx.dir, 'parent');
  emptyRepo(parent, 'locked', 'unseen');
  emptyRepo(parent, 'open', 'seen');
  const { opendir } = fs.promises;
  t.mock.method(fs.promises, 'opendir', async (dir: string) => {
    if (path.basename(dir) === 'locked') throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return opendir(dir);
  });
  const res = await fx.post(REPOS, { path: parent });
  assert.deepEqual(res.json.candidates.map((c: { name: string }) => c.name), [path.join('open', 'seen')]);
});

test('several repositories are added with one save', async (t) => {
  const { fx, config } = await startHub(t);
  gitRepo(fx.repo);
  const one = gitRepo(path.join(fx.dir, 'x', 'app'));
  const two = gitRepo(path.join(fx.dir, 'y', 'app'));
  fs.mkdirSync(path.join(two, 'sub'));
  const local = await fx.socket();
  const seen = local.inbox.length;

  await accepted(fx, REPOS, { paths: [one, ` "${path.join(two, 'sub')}" `] }, ['app', 'app-2']);
  const { flow } = fx.saved();
  assert.deepEqual({ ...flow, repos: undefined }, { ...config, repos: undefined });
  assert.deepEqual(flow.repos.map((r: { id: string }) => r.id), ['repo', 'app', 'app-2']);
  assert.deepEqual(flow.repos.slice(1).map((r: { path: string }) => real(r.path)), [real(one), real(two)]);
  assert.deepEqual((await fx.get(META)).json.repos, ['repo', 'app', 'app-2']);
  const news = await until(() => local.inbox.slice(seen), (messages) => messages.some((m) => m.type === 'features_changed'));
  assert.deepEqual(news.map((m) => m.type), ['flow_config', 'features_changed']);
});

test('one bad path in a list saves nothing and is named', async (t) => {
  const { fx } = await startHub(t);
  gitRepo(fx.repo);
  const good = gitRepo(path.join(fx.dir, 'good'));
  const missing = path.join(fx.dir, 'missing');
  const parent = path.dirname(emptyRepo(fx.dir, 'parent', 'inside'));
  const sub = path.join(fx.repo, 'sub');
  const goodSub = path.join(good, 'sub');
  fs.mkdirSync(sub);
  fs.mkdirSync(goodSub);
  await refused(fx, REPOS, { paths: [good, 'work/app'] }, 400, 'work/app: Enter a full path');
  await refused(fx, REPOS, { paths: [good, missing, 'work/app'] }, 400, `Folder not found: ${missing}`);
  await refused(fx, REPOS, { paths: [parent, good] }, 400, `Not a git repository: ${parent}`);
  await refused(fx, REPOS, { paths: [good, fx.repo] }, 409, `Already added: ${fx.repo}`, 'repo');
  await refused(fx, REPOS, { paths: [good, sub] }, 409, `${sub}: Already added: ${fx.repo}`, 'repo');
  await refused(fx, REPOS, { paths: [good, goodSub] }, 409, `${goodSub}: The same repository is in the list twice`);
});

test('a list and a single path at the same time never save one repository twice', async (t) => {
  const { gate, waiting, repositoryRoot } = gatedLookup();
  const { fx } = await startHub(t, { repos: [] }, { repositoryRoot });
  const other = gitRepo(path.join(fx.dir, 'other'));
  gitRepo(fx.repo);
  const single = fx.post(REPOS, { path: fx.repo });
  const list = fx.post(REPOS, { paths: [other, fx.repo] });
  await until(() => waiting.length === 3);
  gate.resolve();
  const statuses = [(await single).status, (await list).status];
  const ids = fx.saved().flow.repos.map((r: { id: string }) => r.id);
  assert.deepEqual([statuses, ids], statuses[0] === 200 ? [[200, 409], ['repo']] : [[409, 200], ['other', 'repo']]);
});

test('a list looked up while Flow is turned off is not saved', async (t) => {
  const { gate, waiting, repositoryRoot } = gatedLookup();
  const { fx } = await startHub(t, { repos: [] }, { repositoryRoot });
  gitRepo(fx.repo);
  const adding = fx.post(REPOS, { paths: [fx.repo] });
  await until(() => waiting.length === 1);
  await until(() => fx.setFlow(false), (res) => res.status === 200);
  const bytes = fx.bytes();
  gate.resolve();
  const res = await adding;
  assert.deepEqual([res.status, res.json], [409, { error: 'Turn Routine on first' }]);
  assert.deepEqual(fx.bytes(), bytes);
});

test('a list of the wrong shape is refused', async (t) => {
  const { fx } = await startHub(t);
  for (const [body, error] of [
    [{ path: fx.repo, paths: [fx.repo] }, 'Invalid request body'],
    [{ path: null, paths: [fx.repo] }, 'Invalid request body'],
    [{ paths: fx.repo }, 'Invalid paths'],
    [{ paths: null }, 'Invalid paths'],
    [{ paths: [] }, 'Invalid paths'],
    [{ paths: [fx.repo, 1] }, 'Invalid paths'],
    [{ paths: Array(101).fill(fx.repo) }, 'Invalid paths'],
  ] as const) await refused(fx, REPOS, body, 400, error);
});

/** The folders need not exist: only adding a repository looks at them. */
const reposAt = (fx: Fixture, ...ids: string[]) => ids.map((id) => ({ id, path: path.join(fx.dir, id) }));

async function startWithRepos(t: TestContext, ids: string[], repoGroups?: unknown) {
  const { fx } = await startHub(t);
  const flow = { ...fx.flowConfig, repos: reposAt(fx, ...ids), ...(repoGroups !== undefined && { repoGroups }) };
  fx.write({ hub: { token: TOKEN }, flow });
  return { fx, flow };
}

async function groupsSeen(fx: Fixture) {
  const { repoGroups } = await flowState(fx);
  assert.deepEqual((await fx.get(META)).json.repoGroups, repoGroups);
  return repoGroups;
}

test('repository groups are added, changed and removed', async (t) => {
  const { fx, flow } = await startWithRepos(t, ['be', 'fe']);
  assert.deepEqual(await groupsSeen(fx), []);
  const local = await fx.socket();
  const seen = local.inbox.length;

  const added = await fx.post(GROUPS, { name: ' 상원 BE+FE ', repoIds: ['fe', 'be'] });
  assert.deepEqual([added.status, added.json], [200, { ok: true, id: 'group-1' }]);
  const first = { id: 'group-1', name: '상원 BE+FE', repoIds: ['fe', 'be'] };
  assert.deepEqual(fx.saved().flow, { ...flow, repoGroups: [first] });
  assert.deepEqual(await groupsSeen(fx), [first]);
  const news = await until(() => local.inbox.slice(seen), (messages) => messages.some((m) => m.type === 'features_changed'));
  assert.deepEqual(news.map((m) => m.type), ['flow_config', 'features_changed']);

  assert.equal((await fx.post(GROUPS, { name: '상원 BE+FE', repoIds: ['fe', 'be'] })).json.id, 'group-2');
  const changed = await fx.post(GROUPS, { id: 'group-1', name: 'BE', repoIds: ['be'] });
  assert.deepEqual([changed.status, changed.json], [200, { ok: true, id: 'group-1' }]);
  assert.deepEqual(await groupsSeen(fx), [{ id: 'group-1', name: 'BE', repoIds: ['be'] }, { ...first, id: 'group-2' }]);

  await accepted(fx, REMOVE_GROUP, { id: 'group-1' });
  assert.deepEqual(await groupsSeen(fx), [{ ...first, id: 'group-2' }]);
  await refused(fx, REMOVE_GROUP, { id: 'group-1' }, 404, 'Repository group not found');
  await refused(fx, GROUPS, { id: 'group-1', name: 'BE', repoIds: ['be'] }, 404, 'Repository group not found');
});

test('a wrong repository group is refused', async (t) => {
  const { fx } = await startWithRepos(t, ['be', 'fe'], [{ id: 'g', name: 'A', repoIds: ['be'] }]);
  for (const [url, body, error] of [
    [GROUPS, { repoIds: ['be'] }, 'Invalid name'],
    [GROUPS, { name: 1, repoIds: ['be'] }, 'Invalid name'],
    [GROUPS, { name: ' \u3000', repoIds: ['be'] }, 'Enter a name'],
    [GROUPS, { name: 'A' }, 'Invalid repoIds'],
    [GROUPS, { name: 'A', repoIds: 'be' }, 'Invalid repoIds'],
    [GROUPS, { name: 'A', repoIds: ['be', 1] }, 'Invalid repoIds'],
    [GROUPS, { name: 'A', repoIds: [] }, 'Choose at least one repository'],
    [GROUPS, { name: 'A', repoIds: ['be', 'be'] }, 'The same repository is in the list twice'],
    [GROUPS, { name: 'A', repoIds: ['be', 'gone'] }, 'Repository not found: gone'],
    [GROUPS, { id: 'g', name: 'A', repoIds: ['gone'] }, 'Repository not found: gone'],
    [GROUPS, { id: null, name: 'A', repoIds: ['be'] }, 'Invalid id'],
    [GROUPS, { name: 'A', repoIds: ['be'], other: 1 }, 'Invalid request body'],
    [REMOVE_GROUP, {}, 'Invalid id'],
    [REMOVE_GROUP, { id: 'g', name: 'A' }, 'Invalid request body'],
  ] as const) await refused(fx, url, body, 400, error);
});

test('saving a group leaves the ones the policy refuses', async (t) => {
  const bad = [{ id: 'g', name: 'Gone', repoIds: ['gone'] }, { id: 'group-1', name: '', repoIds: ['be'] }];
  const { fx } = await startWithRepos(t, ['be', 'fe'], [...bad, { id: 'g', name: 'A', repoIds: ['be'] }]);
  assert.deepEqual(await groupsSeen(fx), [{ id: 'g', name: 'A', repoIds: ['be'] }]);
  const { problems, repos } = (await fx.get(META)).json;
  assert.deepEqual([repos, problems.filter((p: string) => p.startsWith('repoGroups')).length], [['be', 'fe'], 2]);

  assert.equal((await fx.post(GROUPS, { name: 'New', repoIds: ['fe'] })).json.id, 'group-2');
  await accepted(fx, REMOVE_GROUP, { id: 'g' });
  assert.deepEqual(fx.saved().flow.repoGroups, [...bad, { id: 'group-2', name: 'New', repoIds: ['fe'] }]);
  await refused(fx, REMOVE_GROUP, { id: 'group-1' }, 404, 'Repository group not found');

  fx.write({ hub: { token: TOKEN }, flow: { ...fx.flowConfig, repoGroups: {} } });
  await refused(fx, GROUPS, { name: 'New', repoIds: ['repo'] }, 409, 'flow.repoGroups in config.json must be an array');
});

test('a config.json written again within the same file time is read again', async (t) => {
  const { fx } = await startHub(t);
  const at = new Date('2026-01-01T00:00:00Z');
  const write = (...ids: string[]) => {
    fx.write({ hub: { token: TOKEN }, flow: { ...fx.flowConfig, repos: reposAt(fx, ...ids) } });
    fs.utimesSync(CONFIG_FILE, at, at);
  };
  write('be');
  assert.deepEqual((await fx.get(META)).json.repos, ['be']);
  write('be', 'fe');
  assert.deepEqual((await fx.get(META)).json.repos, ['be', 'fe']);
});

test('removing a repository changes its groups in the same save', async (t) => {
  const { fx, flow } = await startWithRepos(t, ['be', 'fe'], [
    { id: 'both', name: 'Both', repoIds: ['be', 'fe'] }, { id: 'only', name: 'Only', repoIds: ['be'] },
  ]);
  const local = await fx.socket();
  const seen = local.inbox.length;
  await accepted(fx, REMOVE, { id: 'be' });
  const left = [{ id: 'both', name: 'Both', repoIds: ['fe'] }];
  assert.deepEqual(fx.saved().flow, { ...flow, repos: reposAt(fx, 'fe'), repoGroups: left });
  assert.deepEqual(await groupsSeen(fx), left);
  const news = await until(() => local.inbox.slice(seen), (messages) => messages.some((m) => m.type === 'features_changed'));
  assert.equal(news.filter((m) => m.type === 'flow_config').length, 1);
});

test('every repository of an unfinished run is kept, and those of a finished one are not', async (t) => {
  const fx = featureHub(t, PORT);
  const definition = PRESETS[0];
  const seed = (id: string, repoIds: string[], extra: Partial<FlowRun>) => {
    const repos = reposAt(fx, ...repoIds).map((repo) => ({ repoId: repo.id, repoKey: repo.path, repoPath: repo.path, state: 'cleaned' as const }));
    const { repoId, repoKey, repoPath } = repos[0];
    seedRun(path.join(fx.dir, 'runs'), {
      id, rev: 1, definition, defId: definition.id, defName: definition.name, instruction: 'x', repoId, repoKey, repoPath, repos, docDirId: 'docs',
      status: 'awaiting', current: 'chat', steps: { chat: emptyStep('chat', { status: 'awaiting', pause: { kind: 'chat', visit: 1, since: 1 } }) },
      artifacts: [], chat: [], decisions: [], pauseSeq: 1, createdAt: 1, updatedAt: 1, ...extra,
    });
  };
  seed('open', ['be', 'fe', 'app'], {});
  seed('ended', ['be', 'old'], { status: 'cancelled', finishedAt: 2 });
  await fx.start({ config: { flow: { ...fx.flowConfig, repos: reposAt(fx, 'be', 'fe', 'app', 'old') } } });
  const used = `Used by a run that is not finished: ${definition.name}`;
  for (const id of ['be', 'fe', 'app']) await refused(fx, REMOVE, { id }, 409, used);
  await accepted(fx, REMOVE, { id: 'old' });
});
