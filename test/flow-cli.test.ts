import './isolate-home.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { runFlowCli } from '../src/flow-cli.js';
import { flowCard } from '../src/flow/card.js';
import { FlowPolicy } from '../src/flow/policy.js';
import { PRESETS } from '../src/flow/presets.js';
import { RunStore } from '../src/flow/run-store.js';
import type { FlowRun } from '../src/flow/types.js';
import type { AppConfig } from '../src/shared/types.js';

const START = ['start', '--flow', 'sdd', '--task', '작업 지시', '--repo', 'repo', '--docs', 'docs'];
const INPUT = { defId: 'sdd', instruction: '작업 지시', repoId: 'repo', docDirId: 'docs' };
const RUNS_URL = 'http://127.0.0.1:7987/api/flows/runs';
const ASK = ['ask', '--ticket', 'ticket', '--helper', 'reviewer', '--brief'];
const ASK_INPUT = { ticket: 'ticket', helper: 'reviewer' };
const REFUSED = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });

const definition = PRESETS.find(({ id }) => id === 'sdd')!;
const localRun: FlowRun = {
  id: 'run-local', rev: 1, defId: definition.id, defName: definition.name, definition,
  instruction: INPUT.instruction, repoId: 'repo', repoKey: 'local-repo', docDirId: 'docs',
  status: 'running', current: 'chat', steps: {}, artifacts: [], chat: [], decisions: [], pauseSeq: 0,
  createdAt: 1, updatedAt: 1,
};
const hubRun: FlowRun = { ...localRun, id: 'run-hub', status: 'awaiting' };

function fixture(t: TestContext, reply: Response | Error) {
  const dir = fs.mkdtempSync(path.join(os.homedir(), 'flow-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const docs = path.join(dir, 'docs');
  const runs = path.join(dir, 'runs');
  fs.mkdirSync(docs);
  new RunStore(runs).create(localRun);
  const config: AppConfig = {
    hub: { host: '127.0.0.1', port: 7987, token: 'config-token' },
    notifications: { desktop: false, sound: false }, webhooks: [],
    flow: { docDirs: [{ id: 'docs', path: docs }] },
  };
  const out: string[] = [];
  const err: string[] = [];
  const hubFetch: typeof fetch = async (_input, _init) => {
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const deps = {
    config, env: {}, hubFetch, policy: new FlowPolicy(config.flow),
    get store() { return new RunStore(runs); },
    readFile: (file: string) => fs.readFileSync(file, 'utf8'),
    readStdin: async () => '# 표준 입력\n본문\n',
    out: (s: string) => { out.push(s); },
    err: (s: string) => { err.push(s); },
  } satisfies Parameters<typeof runFlowCli>[1];
  return {
    dir, docs, runs, deps, out, err,
    fetch: t.mock.method(deps, 'hubFetch'),
    store: t.mock.getter(deps, 'store'),
    readFile: t.mock.method(deps, 'readFile'),
    readStdin: t.mock.method(deps, 'readStdin'),
    run: (argv: string[]) => runFlowCli(argv, deps),
  };
}

function askReply(body: { answer: string } | { error: string }) {
  return new Response(`\n\n${JSON.stringify(body)}\n\n`, { headers: { 'Content-Type': 'application/x-ndjson' } });
}

test('flow ask prints the answer and exits 0', async (t) => {
  const answer = '답변\n본문';
  const fx = fixture(t, askReply({ answer }));
  const brief = '질문\n내용\n';
  const file = path.join(fx.dir, 'brief.md');
  const relative = path.relative(process.cwd(), file);
  fs.writeFileSync(file, brief, 'utf8');

  assert.equal(await fx.run([...ASK, relative]), 0);
  assert.deepEqual(fx.out, [answer]);
  assert.deepEqual(fx.err, []);
  assert.equal(fx.readFile.mock.calls[0].arguments[0], relative);
  assert.equal(fx.store.mock.callCount(), 0);
  assert.equal(fx.fetch.mock.callCount(), 1);
  const [url, init] = fx.fetch.mock.calls[0].arguments;
  assert.equal(url, 'http://127.0.0.1:7987/api/flows/ask');
  assert.equal(init?.method, 'POST');
  assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer config-token');
  assert.equal(new Headers(init?.headers).get('Content-Type'), 'application/json');
  assert.deepEqual(JSON.parse(String(init?.body)), { ...ASK_INPUT, brief });
});

test('flow ask exits 1 with the hub reason', async (t) => {
  const error = '허락 목록에 없는 이름';
  for (const reply of [askReply({ error }), Response.json({ error }, { status: 400 })]) {
    const fx = fixture(t, reply);
    assert.equal(await fx.run([...ASK, '-']), 1);
    assert.deepEqual(fx.err, [error]);
    assert.deepEqual(fx.out, []);
  }
});

test('flow ask reads the brief from stdin', async (t) => {
  const fx = fixture(t, askReply({ answer: '답변' }));
  const brief = '표준 입력 질문\n';
  fx.readStdin.mock.mockImplementation(async () => `\uFEFF${brief}`);

  assert.equal(await fx.run([...ASK, '-']), 0);
  assert.equal(fx.readStdin.mock.callCount(), 1);
  assert.equal(fx.readFile.mock.callCount(), 0);
  assert.deepEqual(JSON.parse(String(fx.fetch.mock.calls[0].arguments[1]?.body)), { ...ASK_INPUT, brief });
});

test('flow ask needs all three options', async (t) => {
  const fx = fixture(t, REFUSED);
  const options = ASK.slice(1).concat('-');
  for (const index of [0, 2, 4]) {
    assert.equal(await fx.run(['ask', ...options.slice(0, index), ...options.slice(index + 2)]), 1);
  }

  assert.equal(fx.err.length, 3);
  for (const message of fx.err) {
    assert.match(message, /claude-alarm flow ask --ticket <ticket> --helper <name> --brief <file\|->/);
  }
  assert.equal(fx.readStdin.mock.callCount(), 0);
  assert.equal(fx.readFile.mock.callCount(), 0);
  assert.equal(fx.fetch.mock.callCount(), 0);
});

test('flow ask exits 1 when the brief file cannot be read', async (t) => {
  const fx = fixture(t, REFUSED);
  const file = path.join(fx.dir, 'missing.md');
  assert.equal(await fx.run([...ASK, file]), 1);
  assert.equal(fx.err.length, 1);
  assert.match(fx.err[0], /^질문 파일을 읽지 못함: .*ENOENT/);
  assert.deepEqual(fx.out, []);
  assert.equal(fx.fetch.mock.callCount(), 0);
});

test('flow ask strips a BOM from a UTF-8 brief file', async (t) => {
  const fx = fixture(t, askReply({ answer: '답변' }));
  const brief = '한글 질문\n';
  const file = path.join(fx.dir, 'bom.md');
  fs.writeFileSync(file, `\uFEFF${brief}`, 'utf8');

  assert.equal(await fx.run([...ASK, file]), 0);
  assert.deepEqual(JSON.parse(String(fx.fetch.mock.calls[0].arguments[1]?.body)), { ...ASK_INPUT, brief });
});

test('flow ask reports a refused connection', async (t) => {
  const fx = fixture(t, REFUSED);
  assert.equal(await fx.run([...ASK, '-']), 1);
  assert.deepEqual(fx.err, ['허브가 꺼져 있다']);
  assert.deepEqual(fx.out, []);
  assert.equal(fx.store.mock.callCount(), 0);
});

test('flow ask reports a malformed last nonempty line', async (t) => {
  const fx = fixture(t, new Response('\n{"answer":"답변"}\n<html>\n\n', { status: 502 }));
  assert.equal(await fx.run([...ASK, '-']), 1);
  assert.deepEqual(fx.err, ['허브 응답 502의 본문 형식이 올바르지 않음']);
  assert.deepEqual(fx.out, []);
});

test('start posts the start kind and file contents, then prints the id from the running response', async (t) => {
  const fx = fixture(t, Response.json({ run: { ...hubRun, status: 'running' } }, { status: 201 }));
  fx.deps.env = {
    CLAUDE_ALARM_HUB_HOST: '::1', CLAUDE_ALARM_HUB_PORT: '7988', CLAUDE_ALARM_HUB_TOKEN: 'env-token',
  };
  const prior = '# 앞 산출물\n본문\n';
  const priorPath = path.join(fx.docs, 'prior.md');
  fs.writeFileSync(priorPath, prior);
  assert.equal(await fx.run([...START, '--from', 'chat', '--prior', 'prior.md']), 0);
  assert.deepEqual(fx.out, ['run-hub']);
  assert.deepEqual(fx.err, []);
  assert.equal(fx.store.mock.callCount(), 0);
  assert.equal(fx.fetch.mock.callCount(), 1);
  const [url, init] = fx.fetch.mock.calls[0].arguments;
  assert.equal(url, 'http://[::1]:7988/api/flows/runs');
  assert.equal(init?.method, 'POST');
  assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer env-token');
  assert.equal(new Headers(init?.headers).get('Content-Type'), 'application/json');
  assert.deepEqual(JSON.parse(String(init?.body)), { ...INPUT, startKind: 'chat', priorArtifact: prior });
});

test('start reports a refused connection without starting a hub or opening the run store', async (t) => {
  const fx = fixture(t, REFUSED);
  assert.equal(await fx.run(START), 1);
  assert.match(fx.err.join('\n'), /허브가 꺼져 있다/);
  assert.deepEqual(fx.out, []);
  assert.equal(fx.fetch.mock.callCount(), 1);
  assert.equal(fx.store.mock.callCount(), 0);
});

for (const [status, message] of [[401, 'Unauthorized'], [404, 'Not found']] as const) {
  test(`start prints the server's ${status} message verbatim`, async (t) => {
    const fx = fixture(t, Response.json({ error: message }, { status }));
    assert.equal(await fx.run(START), 1);
    assert.deepEqual(fx.err, [message]);
    assert.deepEqual(fx.out, []);
    assert.equal(fx.store.mock.callCount(), 0);
  });
}

const GROUP = { id: 'senate', name: '상원 전체', repoIds: ['be', 'fe'] };

function groupFixture(t: TestContext) {
  const fx = fixture(t, Response.json({ run: hubRun }, { status: 201 }));
  fx.deps.policy = new FlowPolicy({
    repos: ['be', 'fe', 'portal'].map((id) => ({ id, path: path.join(fx.dir, id) })),
    repoGroups: [GROUP, { id: 'alone', name: '하나', repoIds: ['be'] }],
  });
  return fx;
}

for (const [options, sent] of [
  [['--repo', 'fe', '--repo', 'be'], { repoIds: ['fe', 'be'] }],
  [['--repo', 'be', '--repo', 'be'], { repoId: 'be' }],
  [['--group', 'senate'], { repoIds: ['be', 'fe'], repoGroupName: GROUP.name }],
  [['--repo', 'fe', '--group', 'senate'], { repoIds: ['be', 'fe'], repoGroupName: GROUP.name }],
  [['--repo', 'portal', '--group', 'senate'], { repoIds: ['be', 'fe', 'portal'] }],
  [['--group', 'alone'], { repoId: 'be' }],
] as const) {
  test(`start ${options.join(' ')} sends ${JSON.stringify(sent)}`, async (t) => {
    const fx = groupFixture(t);
    assert.equal(await fx.run(['start', '--flow', 'sdd', '--task', '첫 지시', ...options, '--docs', 'docs', '--task', INPUT.instruction]), 0, fx.err.join());
    assert.deepEqual(JSON.parse(String(fx.fetch.mock.calls[0].arguments[1]?.body)),
      { defId: INPUT.defId, instruction: INPUT.instruction, docDirId: 'docs', ...sent });
  });
}

test('start refuses an unknown group, no repository and an empty value before it reads or sends anything', async (t) => {
  const fx = groupFixture(t);
  const start = (...options: string[]) => fx.run(['start', '--flow', 'sdd', '--task', '-', '--docs', 'docs', ...options]);
  assert.equal(await start('--group', 'missing', '--repo', 'be'), 1);
  assert.match(fx.err[0], /등록된 저장소 묶음이 없음 \(missing\)/);
  for (const options of [[], ['--group', '', '--repo', 'be'], ['--repo', '', '--repo', 'be']]) {
    assert.equal(await start(...options), 1);
    assert.match(fx.err.at(-1)!, /--repo 또는 --group 값이 필요함/);
  }
  assert.equal(fx.readStdin.mock.callCount(), 0);
  assert.equal(fx.fetch.mock.callCount(), 0);
});

test('list and status name the repositories alike from cards, whole runs and saved files', async (t) => {
  const repos = GROUP.repoIds.map((repoId) => ({ repoId, repoKey: repoId, repoPath: repoId, state: 'ready' as const }));
  const several: FlowRun = { ...localRun, id: 'run-several', repoId: 'be', repos };
  const grouped: FlowRun = { ...several, id: 'run-grouped', repoGroupName: GROUP.name };
  const { repoIds: _, ...oldCard } = flowCard(localRun);
  const lines = (label: string, run: FlowRun) => `${run.id}  running  ${definition.name}  ${label}  chat`;

  const list = fixture(t, Response.json({ runs: [flowCard(several), flowCard(grouped), oldCard] }));
  assert.equal(await list.run(['list']), 0);
  assert.deepEqual(list.out[0].split('\n'), [lines('be 외 1개', several), lines(GROUP.name, grouped), lines('repo', localRun)]);

  for (const [run, label] of [[several, 'be 외 1개'], [grouped, GROUP.name]] as const) {
    const on = fixture(t, Response.json({ run }));
    const off = fixture(t, REFUSED);
    new RunStore(off.runs).create(run);
    for (const fx of [on, off]) assert.equal(await fx.run(['status', run.id]), 0);
    assert.equal(await off.run(['list']), 0);
    assert.deepEqual([on.out[0], off.out[0]], [lines(label, run), lines(label, run)]);
    assert.ok(off.out[1].split('\n').includes(lines(label, run)), off.out[1]);
  }
});

for (const command of ['list', 'status'] as const) {
  const argv = command === 'list' ? ['list'] : ['status', 'run-local'];
  const url = command === 'list' ? RUNS_URL : `${RUNS_URL}/run-local`;

  test(`${command} shows the hub response without opening the run store`, async (t) => {
    const run = { ...hubRun, id: 'run-local' };
    const { id, rev, defName, repoId, status, current, createdAt, updatedAt } = run;
    const body = command === 'list' ? { runs: [{ id, rev, defName, repoId, status, current, createdAt, updatedAt }] } : { run };
    const fx = fixture(t, Response.json(body));
    assert.equal(await fx.run(argv), 0);
    assert.match(fx.out.join('\n'), /run-local.*awaiting/);
    assert.deepEqual(fx.err, []);
    assert.equal(fx.store.mock.callCount(), 0);
    assert.equal(fx.fetch.mock.callCount(), 1);
    const [requestedUrl, init] = fx.fetch.mock.calls[0].arguments;
    assert.equal(requestedUrl, url);
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer config-token');
  });

  test(`${command} reads saved runs without modifying them when the connection is refused`, async (t) => {
    const fx = fixture(t, REFUSED);
    const file = path.join(fx.runs, `${localRun.id}.json`);
    const before = fs.readFileSync(file, 'utf8');
    assert.equal(await fx.run(argv), 0);
    assert.match(fx.out.join('\n'), /run-local.*running/);
    assert.equal(fx.store.mock.callCount(), 1);
    assert.deepEqual(fs.readdirSync(fx.runs), [`${localRun.id}.json`]);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });

  test(`${command} reports 401 without reading saved runs`, async (t) => {
    const fx = fixture(t, Response.json({ error: 'Unauthorized' }, { status: 401 }));
    assert.equal(await fx.run(argv), 1);
    assert.deepEqual(fx.err, ['Unauthorized']);
    assert.deepEqual(fx.out, []);
    assert.equal(fx.store.mock.callCount(), 0);
  });
}

test('status reports an invalid hub response without reading saved runs', async (t) => {
  const fx = fixture(t, new Response('<html>'));
  assert.equal(await fx.run(['status', 'run-local']), 1);
  assert.match(fx.err.join('\n'), /200/);
  assert.deepEqual(fx.out, []);
  assert.equal(fx.store.mock.callCount(), 0);
});

test('start rejects two stdin arguments before reading stdin or sending a request', async (t) => {
  const fx = fixture(t, REFUSED);
  assert.equal(await fx.run(['start', '--flow', 'sdd', '--task', '-', '--repo', 'repo', '--docs', 'docs', '--prior', '-']), 1);
  assert.match(fx.err.join('\n'), /--task -.*--prior -/);
  assert.equal(fx.readStdin.mock.callCount(), 0);
  assert.equal(fx.fetch.mock.callCount(), 0);
});

for (const viaJunction of [false, true]) {
  test(`start rejects a prior file outside the docs directory ${viaJunction ? 'through a junction' : 'by absolute path'}`, async (t) => {
    const fx = fixture(t, REFUSED);
    const outside = path.join(fx.dir, 'outside');
    fs.mkdirSync(outside);
    const file = path.join(outside, 'prior.md');
    fs.writeFileSync(file, 'outside text');
    const junction = path.join(fx.docs, 'escape');
    if (viaJunction) fs.symlinkSync(outside, junction, 'junction');
    const prior = viaJunction ? 'escape/prior.md' : file;
    try {
      assert.equal(await fx.run([...START, '--prior', prior]), 1);
      assert.match(fx.err.join('\n'), /문서 폴더/);
      assert.equal(fx.readFile.mock.callCount(), 0);
      assert.equal(fx.fetch.mock.callCount(), 0);
    } finally {
      if (viaJunction) fs.unlinkSync(junction);
    }
  });
}

test('start forwards the hub reason for rejecting implement after an approval', async (t) => {
  const reason = '시작 단계 앞에 사람 확인이 있어 그 단계부터 시작할 수 없음';
  const fx = fixture(t, Response.json({ error: reason }, { status: 400 }));
  assert.equal(await fx.run([...START, '--from', 'implement']), 1);
  assert.deepEqual(fx.err, [reason]);
  assert.deepEqual(fx.out, []);
  assert.equal(fx.fetch.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(String(fx.fetch.mock.calls[0].arguments[1]?.body)), { ...INPUT, startKind: 'implement' });
});

test('start accepts a write mid-flow start and sends prior text from stdin', async (t) => {
  const fx = fixture(t, Response.json({ run: { ...hubRun, current: 'plan' } }, { status: 201 }));
  assert.equal(await fx.run([...START, '--from', 'write', '--prior', '-']), 0);
  assert.deepEqual(fx.out, ['run-hub']);
  assert.deepEqual(fx.err, []);
  assert.equal(fx.readStdin.mock.callCount(), 1);
  assert.equal(fx.readFile.mock.callCount(), 0);
  assert.equal(fx.fetch.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(String(fx.fetch.mock.calls[0].arguments[1]?.body)), {
    ...INPUT, startKind: 'write', priorArtifact: '# 표준 입력\n본문\n',
  });
});

for (const command of ['approve', 'reject']) {
  test(`flow ${command} is an unknown subcommand and shows the supported usage`, async (t) => {
    const fx = fixture(t, REFUSED);
    assert.equal(await fx.run([command, 'run-local']), 1);
    const error = fx.err.join('\n');
    assert.match(error, new RegExp(`알 수 없는.*${command}`));
    for (const supported of ['start', 'status', 'list']) assert.match(error, new RegExp(`claude-alarm flow ${supported}`));
    assert.equal(fx.fetch.mock.callCount(), 0);
    assert.equal(fx.store.mock.callCount(), 0);
  });
}

function cliProcess(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.homedir(), 'flow-cli-process-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const configDir = path.join(home, '.claude-alarm');
  const configFile = path.join(configDir, 'config.json');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) {
    if (/^CLAUDE_ALARM_HUB_(HOST|PORT|TOKEN)$/i.test(key)) delete env[key];
  }
  return {
    home, configDir, configFile,
    saveConfig(text: string) {
      const bytes = Buffer.from(text, 'utf8');
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(configFile, bytes);
      return bytes;
    },
    run(args: string[], stub: string, options: { input?: string; env?: NodeJS.ProcessEnv } = {}) {
      const result = spawnSync(process.execPath, [
        '--import', 'tsx', '--import', `data:text/javascript,${encodeURIComponent(stub)}`,
        'src/cli.ts', 'flow', ...args,
      ], {
        env: { ...env, ...options.env }, input: options.input, encoding: 'utf8', timeout: 10_000, windowsHide: true,
      });
      assert.ifError(result.error);
      return result;
    },
  };
}

test('the main CLI dispatches flow start and reads task text from stdin without creating a config directory', (t) => {
  const cli = cliProcess(t);
  const input = '작업 지시\n계속\n';
  const stub = `globalThis.fetch = async (url, init) => {
    if (url !== ${JSON.stringify(RUNS_URL)} || init.method !== 'POST') throw new Error('Unexpected request');
    return JSON.parse(init.body).instruction === ${JSON.stringify(input)}
      ? new Response('{"run":{"id":"run-from-cli"}}', { status: 201 })
      : new Response('{"error":"Unexpected instruction"}', { status: 400 });
  }`;
  const result = cli.run(['start', '--flow', 'sdd', '--task', '-', '--repo', 'repo', '--docs', 'docs'], stub, {
    env: {
      CLAUDE_ALARM_HUB_HOST: '127.0.0.1', CLAUDE_ALARM_HUB_PORT: '7987',
      CLAUDE_ALARM_HUB_TOKEN: 'fake-cli-token',
    },
    input,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'run-from-cli');
  assert.equal(result.stderr, '');
  assert.equal(fs.existsSync(cli.configDir), false, 'flow start created a config directory');
});

test('flow list preserves the bytes of a truncated config and generates no token', (t) => {
  const cli = cliProcess(t);
  const bytes = cli.saveConfig('{"hub":{"port":7988,');
  const stub = `globalThis.fetch = async (url, init) =>
    url === ${JSON.stringify(RUNS_URL)} && !new Headers(init.headers).has('Authorization')
      ? Response.json({ runs: [] })
      : Response.json({ error: 'Unexpected hub address or generated token' }, { status: 400 });`;
  const result = cli.run(['list'], stub, { env: { CLAUDE_ALARM_HUB_PORT: '7987' } });
  assert.equal(fs.readFileSync(cli.configFile).equals(bytes), true, 'flow list rewrote the truncated config');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '실행 기록 없음');
  assert.equal(result.stderr, '');
});

test('flow start reads the saved hub port, token, and docs policy from a BOM-prefixed config', (t) => {
  const cli = cliProcess(t);
  const docs = path.join(cli.home, 'docs');
  const prior = '# 앞 산출물\n본문\n';
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, 'prior.md'), prior);
  const bytes = cli.saveConfig(`\uFEFF${JSON.stringify({
    hub: { host: '127.0.0.1', port: 7988, token: 'saved-cli-token' },
    flow: { docDirs: [{ id: 'docs', path: docs }] },
  })}`);
  const stub = `globalThis.fetch = async (url, init) =>
    url === 'http://127.0.0.1:7988/api/flows/runs' && init.method === 'POST'
      && new Headers(init.headers).get('Authorization') === 'Bearer saved-cli-token'
      && JSON.parse(init.body).priorArtifact === ${JSON.stringify(prior)}
      ? Response.json({ run: { id: 'run-from-bom' } }, { status: 201 })
      : Response.json({ error: 'Unexpected saved hub or prior artifact' }, { status: 400 });`;
  const result = cli.run([...START, '--prior', 'prior.md'], stub);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'run-from-bom');
  assert.equal(result.stderr, '');
  assert.deepEqual(fs.readFileSync(cli.configFile), bytes);
});

test('flow start reports an unreadable policy for a prior file and permits start without one', (t) => {
  const cli = cliProcess(t);
  const bytes = cli.saveConfig(JSON.stringify({ hub: { port: 7987, token: 'saved-cli-token' }, flow: [] }));
  const stub = `globalThis.fetch = async () => Response.json({ run: { id: 'run-without-prior' } }, { status: 201 });`;
  const withFile = cli.run([...START, '--prior', 'prior.md'], stub);
  assert.equal(withFile.status, 1, withFile.stderr);
  assert.match(withFile.stderr, /flow must be an object/);
  assert.equal(withFile.stdout, '');

  const withoutFile = cli.run(START, stub);
  assert.equal(withoutFile.status, 0, withoutFile.stderr);
  assert.equal(withoutFile.stdout.trim(), 'run-without-prior');
  assert.equal(withoutFile.stderr, '');
  assert.deepEqual(fs.readFileSync(cli.configFile), bytes);
});
