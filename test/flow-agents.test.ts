// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agyRunArgs, type GeminiRunResult, type runGeminiTask } from '../src/agy/run.js';
import { runCodexTask, type CodexRunOptions, type CodexRunResult } from '../src/codex/run.js';
import type { KillTreeFn, ProcessIdentity, ProcessSnapshot, treeKiller } from '../src/codex/transport.js';
import { AGENT_CAPS, codexDaemonStateOf, confirmEnded, endHandle, makeAgentRunner, processTreeKiller, spawnClaudeProcess, type AgentRequest } from '../src/flow/agents.js';
import type { AgentHandle, CallTokens } from '../src/flow/types.js';
import { FakeDaemon, until } from './helpers/fake-codex-daemon.js';

const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-agents-'));
const worktree = path.join(tmp, 'wt');
const docs = path.join(tmp, 'docs');
const docs2 = path.join(tmp, 'docs2');
for (const dir of [worktree, docs, docs2]) fs.mkdirSync(dir);
const CT = '2026-12-18T01:00:00.0000000Z';
// Measured with agy on 2026-12-18 (plan decision record): --mode plan alone still lets write_file through.
const GEMINI_DENY_WRITES = '{"permissions":{"deny":["write_file(*)","edit_file(*)","command(*)"],"allow":["read_file(*)"]}}';
const GEMINI_DENY_OUTWARD = '{"permissions":{"deny":["mcp(*)","read_url(*)","execute_url(*)"]}}';

type Probe = { handles: AgentHandle[]; progress: string[] };
function request(over: Partial<AgentRequest> = {}): [AgentRequest, Probe] {
  const probe: Probe = { handles: [], progress: [] };
  const req: AgentRequest = {
    ai: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'low',
    brief: 'Do the task',
    cwd: worktree,
    readDirs: [docs],
    writes: false,
    fullAccess: true,
    timeoutMs: 30_000,
    signal: new AbortController().signal,
    onProgress: (line) => probe.progress.push(line),
    onHandle: (h) => probe.handles.push(h),
    ...over,
  };
  return [req, probe];
}

function codexResult(over: Partial<CodexRunResult> = {}): CodexRunResult {
  return {
    threadId: 'th-1', turnId: 'turn-1', status: 'completed', error: null, result: { verdict: 'pass' }, finalText: 'done',
    approvals: [], durationMs: 5, codex: { userAgent: null }, turnEnded: true, ...over,
  };
}

function fakeCodex(result: CodexRunResult | ((opts: CodexRunOptions) => Promise<CodexRunResult>) = codexResult()) {
  const calls: CodexRunOptions[] = [];
  const fn = async (opts: CodexRunOptions) => {
    calls.push(opts);
    if (typeof result === 'function') return result(opts);
    opts.onTurn?.({ threadId: result.threadId, turnId: result.turnId });
    return result;
  };
  return { calls, fn: fn as typeof runCodexTask };
}

type GeminiOpts = Parameters<typeof runGeminiTask>[0];
function geminiResult(over: Partial<GeminiRunResult> = {}): GeminiRunResult {
  return {
    conversationId: 'conv-1', status: 'completed', error: null, finalText: 'done', result: null, deniedTools: [],
    usage: null, durationMs: 5, agy: { version: null }, ...over,
  };
}

function fakeGemini(body: (opts: GeminiOpts) => Promise<GeminiRunResult> = async () => geminiResult()) {
  const calls: GeminiOpts[] = [];
  const fn = async (opts: GeminiOpts) => {
    calls.push(opts);
    return body(opts);
  };
  return { calls, fn: fn as typeof runGeminiTask };
}

const exited = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;

// Lists the children still alive, the way a process snapshot would.
function liveQuery(children: ChildProcess[]) {
  return async () => {
    await new Promise((r) => setImmediate(r));
    return children.filter((c) => c.pid !== undefined && !exited(c)).map((c) => ({ pid: c.pid!, parentPid: process.pid, creationTime: CT })) as ProcessSnapshot;
  };
}

function fakeKillTree() {
  const killed: ChildProcess[] = [];
  const tracked: ChildProcess[] = [];
  const fn: KillTreeFn = Object.assign(async (child: ChildProcess) => {
    killed.push(child);
    child.kill();
  }, { track: async (child: ChildProcess) => { tracked.push(child); } });
  return { killed, tracked, fn };
}

function fakeClaude(scenario: string) {
  const calls: Array<{ cmd: string; args: string[]; opts: SpawnOptions }> = [];
  const children: ChildProcess[] = [];
  const fn = (cmd: string, args: string[], opts: SpawnOptions) => {
    calls.push({ cmd, args, opts });
    const child = spawn(process.execPath, [FAKE_CLAUDE, scenario, ...args], { ...opts, shell: false });
    children.push(child);
    return child;
  };
  return { calls, children, fn };
}

function claudeRunner(scenario: string, extra: Parameters<typeof makeAgentRunner>[0] = {}) {
  const claude = fakeClaude(scenario);
  const kill = fakeKillTree();
  const runner = makeAgentRunner({ spawnClaude: claude.fn, killTree: kill.fn, queryProcesses: liveQuery(claude.children), ...extra });
  return { claude, kill, runner };
}

const flagValue = (args: string[], flag: string) => {
  const at = args.indexOf(flag);
  return at >= 0 ? args[at + 1] : undefined;
};

test('the capability table holds what the real calls of 2026-12-18 showed (plan decision record)', () => {
  assert.deepEqual(AGENT_CAPS, {
    claude: { readOnly: true, containedWrite: false, fullWrite: true },
    codex: { readOnly: true, containedWrite: false, fullWrite: true },
    gemini: { readOnly: true, containedWrite: false, fullWrite: true },
  });
});

test('a non-writing Codex call is read-only on a new and a resumed thread, with no yolo and no read folders', async () => {
  const codex = fakeCodex();
  const run = makeAgentRunner({ runCodex: codex.fn });
  const schema = { type: 'object' };
  const [req] = request({ outputSchema: schema });
  const r = await run(req);
  const [resumeReq] = request({ threadRef: { ai: 'codex', id: 'th-9' } });
  await run(resumeReq);

  const [fresh, resumed] = codex.calls;
  assert.equal(fresh.readOnly, true);
  assert.equal('yolo' in fresh, false);
  assert.equal(fresh.threadId, undefined);
  assert.equal(fresh.cwd, worktree);
  assert.equal(fresh.brief, 'Do the task');
  assert.equal(fresh.model, 'gpt-6.2-sol');
  assert.equal(fresh.effort, 'low');
  assert.equal(fresh.outputSchema, schema);
  assert.equal(fresh.timeoutMs, 30_000);
  assert.equal(fresh.signal, req.signal);
  assert.equal(fresh.threadSource, 'claude-alarm-flow');
  assert.equal(resumed.readOnly, true);
  assert.equal('yolo' in resumed, false);
  assert.equal(resumed.threadId, 'th-9');
  for (const call of codex.calls) {
    assert.ok(!JSON.stringify(call).includes(JSON.stringify(docs).slice(1, -1)), 'the docs folder is not passed to Codex');
  }
  assert.equal(r.status, 'completed');
  assert.equal(r.text, 'done');
  assert.deepEqual(r.structured, { verdict: 'pass' });
  assert.deepEqual(r.threadRef, { ai: 'codex', id: 'th-1' });
  assert.deepEqual(r.denied, []);
});

test('a Codex implementation runs with yolo when full access is on and is refused without calling Codex when it is off', async () => {
  const codex = fakeCodex();
  const run = makeAgentRunner({ runCodex: codex.fn });
  await run(request({ writes: true, fullAccess: true })[0]);
  assert.equal(codex.calls[0].yolo, true);
  assert.equal('readOnly' in codex.calls[0], false);

  const r = await run(request({ writes: true, fullAccess: false })[0]);
  assert.equal(codex.calls.length, 1);
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /구현 단계 전체 권한이 꺼져 있음/);
  assert.equal(r.terminationConfirmed, true);
});

test('a Codex call that cannot start is failed with the reason instead of throwing', async () => {
  const codex = fakeCodex(async () => { throw new Error('codex daemon did not answer within 10s'); });
  const r = await makeAgentRunner({ runCodex: codex.fn })(request()[0]);
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /codex daemon did not answer/);
  assert.equal(r.threadRef, null);
  assert.equal(r.terminationConfirmed, true);
});

async function withDaemon(setup: (d: FakeDaemon) => void, body: (d: FakeDaemon) => Promise<void>) {
  const d = new FakeDaemon();
  await d.start();
  d.handle('thread/start', () => ({ thread: { id: 'th-lost' } }));
  d.handle('mcpServerStatus/list', () => ({ data: [], nextCursor: null }));
  setup(d);
  try {
    await body(d);
  } finally {
    await d.stop();
  }
}

test('a Codex turn/start left unanswered when the connection drops is failed and its end is not confirmed', async () => {
  await withDaemon((d) => d.handle('turn/start', () => {
    setTimeout(() => d.dropClient(), 10);
    return new Promise(() => {});
  }), async (d) => {
    const run = makeAgentRunner({ runCodex: (o) => runCodexTask({ ...o, spawnFn: d.spawnFn }) });
    const r = await run(request({ writes: true })[0]);
    assert.equal(r.status, 'failed');
    assert.equal(r.terminationConfirmed, false);
    assert.deepEqual(r.threadRef, { ai: 'codex', id: 'th-lost' });
    assert.match(r.error ?? '', /turn\/start/);
  });
});

test('a turn/start the daemon refuses is failed with the end confirmed, since no turn exists', async () => {
  await withDaemon((d) => d.handle('turn/start', () => { throw new Error('thread is busy'); }), async (d) => {
    const run = makeAgentRunner({ runCodex: (o) => runCodexTask({ ...o, spawnFn: d.spawnFn }) });
    const r = await run(request({ writes: true })[0]);
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /thread is busy/);
    assert.equal(r.terminationConfirmed, true);
  });
});

test('the Codex turn becomes the handle and turnEnded decides whether the end is confirmed', async () => {
  const [req, probe] = request();
  const ended = await makeAgentRunner({ runCodex: fakeCodex(codexResult()).fn })(req);
  assert.deepEqual(probe.handles, [{ kind: 'codex-turn', threadId: 'th-1', turnId: 'turn-1' }]);
  assert.equal(ended.terminationConfirmed, true);

  const lost = await makeAgentRunner({ runCodex: fakeCodex(codexResult({ status: 'failed', error: 'connection closed', turnEnded: false })).fn })(request()[0]);
  assert.equal(lost.status, 'failed');
  assert.equal(lost.terminationConfirmed, false);
});

test('a Gemini plan call passes exactly the agyRunArgs array, leaving out an effort the model name carries', async () => {
  const gemini = fakeGemini();
  const run = makeAgentRunner({ runGemini: gemini.fn });
  const [req] = request({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high', readDirs: [] });
  const r = await run(req);
  const call = gemini.calls[0];
  assert.deepEqual(call.args, [...agyRunArgs({ model: 'gemini-4-neon-high', mode: 'plan' }), '--settings', GEMINI_DENY_WRITES]);
  assert.ok(!call.args.includes('--effort'));
  assert.ok(!call.args.includes('--dangerously-skip-permissions'));
  assert.equal(call.cwd, worktree);
  assert.equal(call.brief, 'Do the task');
  assert.equal(call.timeoutMs, 30_000);
  assert.equal(call.signal, req.signal);
  assert.equal(call.owner, 'flow');
  assert.equal(r.status, 'completed');
  assert.deepEqual(r.threadRef, { ai: 'gemini', id: 'conv-1' });
});

test('a Gemini effort missing from the model name goes as --effort, a resume as --conversation, and read folders as --add-dir', async () => {
  const gemini = fakeGemini();
  const run = makeAgentRunner({ runGemini: gemini.fn });
  await run(request({ ai: 'gemini', model: 'gemini-4-carbon', effort: 'low', readDirs: [docs, docs2], threadRef: { ai: 'gemini', id: 'conv-7' } })[0]);
  assert.deepEqual(gemini.calls[0].args, [
    ...agyRunArgs({ conversationId: 'conv-7', model: 'gemini-4-carbon', effort: 'low', mode: 'plan' }),
    '--settings', GEMINI_DENY_WRITES,
    '--add-dir', docs, '--add-dir', docs2,
  ]);
});

test('a gemini implementation without full access fails without calling agy', async () => {
  const gemini = fakeGemini();
  const r = await makeAgentRunner({ runGemini: gemini.fn })(request({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high', writes: true, fullAccess: false })[0]);
  assert.equal(gemini.calls.length, 0);
  assert.equal(r.status, 'failed');
  assert.equal(r.error, '구현 단계 전체 권한이 꺼져 있음');
});

test('a gemini implementation call passes the measured write arguments', async () => {
  const gemini = fakeGemini();
  await makeAgentRunner({ runGemini: gemini.fn })(request({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high', writes: true, readDirs: [docs, docs2] })[0]);
  const args = gemini.calls[0].args;
  assert.deepEqual(args, [...agyRunArgs({ model: 'gemini-4-neon-high', mode: 'accept-edits', yolo: true }), '--settings', GEMINI_DENY_OUTWARD]);
  assert.equal(flagValue(args, '--mode'), 'accept-edits');
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(!args.includes('--add-dir'));
});

test('the Gemini schema file exists during the call and is gone afterwards, also when the call throws', async () => {
  const tmpDir = fs.mkdtempSync(path.join(tmp, 'schemas-'));
  const schema = { type: 'object', properties: { verdict: { type: 'string' } } };
  let seen: unknown;
  const ok = fakeGemini(async (opts) => {
    const file = flagValue(opts.args, '--json-schema')!;
    seen = JSON.parse(fs.readFileSync(file, 'utf-8'));
    assert.ok(file.startsWith(tmpDir));
    return geminiResult({ result: { verdict: 'pass' } });
  });
  const r = await makeAgentRunner({ runGemini: ok.fn, tmpDir })(request({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high', outputSchema: schema })[0]);
  assert.deepEqual(seen, schema);
  assert.deepEqual(r.structured, { verdict: 'pass' });
  assert.deepEqual(fs.readdirSync(tmpDir), []);

  const boom = fakeGemini(async (opts) => {
    assert.ok(fs.existsSync(flagValue(opts.args, '--json-schema')!));
    throw new Error('spawn agy ENOENT');
  });
  const failed = await makeAgentRunner({ runGemini: boom.fn, tmpDir })(request({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high', outputSchema: schema })[0]);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error ?? '', /ENOENT/);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});

test('the wrapped agy spawn reports the process as a handle, and denied tools come back as denied', async () => {
  const children: ChildProcess[] = [];
  const denied = [{ tool: 'claude-alarm/status', detail: 'permission check failed' }];
  const gemini = fakeGemini(async (opts) => {
    const child = opts.spawnFn!(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { stdio: 'ignore', windowsHide: true });
    children.push(child);
    await new Promise((r) => child.once('close', r));
    return geminiResult({ deniedTools: denied });
  });
  const [req, probe] = request({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' });
  const r = await makeAgentRunner({ runGemini: gemini.fn, queryProcesses: liveQuery(children) })(req);
  assert.deepEqual(probe.handles, [{ kind: 'process', pid: children[0].pid, parentPid: process.pid, creationTime: CT }]);
  assert.deepEqual(r.denied, denied);
  assert.equal(r.terminationConfirmed, true);
});

test('a writing Gemini call that reports denied tools ends as failed; a reading call stays completed', async () => {
  const denied = [{ tool: 'mcp_claude-alarm_status', detail: 'denied by settings' }, { tool: null, detail: 'unknown' }];
  const gemini = fakeGemini(async () => geminiResult({ deniedTools: denied }));
  const runner = makeAgentRunner({ runGemini: gemini.fn });
  const wrote = await runner(request({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high', writes: true })[0]);
  assert.equal(wrote.status, 'failed');
  assert.equal(wrote.error, '거부된 도구를 쓰려 함: mcp_claude-alarm_status, ?');
  assert.deepEqual(wrote.denied, denied);
  assert.deepEqual(wrote.threadRef, { ai: 'gemini', id: 'conv-1' });
  const read = await runner(request({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' })[0]);
  assert.equal(read.status, 'completed');
  assert.equal(read.error, null);
  assert.deepEqual(read.denied, denied);
  const ended = fakeGemini(async () => geminiResult({ status: 'failed', error: 'agy status ERROR', finalText: null, deniedTools: denied }));
  const cut = await makeAgentRunner({ runGemini: ended.fn })(request({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' })[0]);
  assert.equal(cut.status, 'failed');
  assert.equal(cut.error, '거부된 도구를 쓰려 함: mcp_claude-alarm_status, ? (agy status ERROR)');
});

test('a non-writing Claude call runs in the worktree with the brief on stdin and only the read tools', async () => {
  const { claude, runner } = claudeRunner('ok');
  const schema = { type: 'object', properties: { verdict: { type: 'string' } } };
  const [req, probe] = request({ ai: 'claude', model: 'opus', effort: 'high', readDirs: [docs, docs2], outputSchema: schema, threadRef: { ai: 'claude', id: 'sess-0' } });
  const r = await runner(req);
  const { args, opts } = claude.calls[0];
  assert.equal(opts.cwd, worktree);
  assert.equal(opts.windowsHide, true);
  assert.equal(args[0], '-p');
  assert.equal(flagValue(args, '--output-format'), 'stream-json');
  assert.ok(args.includes('--verbose'));
  assert.equal(flagValue(args, '--model'), 'opus');
  assert.equal(flagValue(args, '--effort'), 'high');
  assert.equal(flagValue(args, '--resume'), 'sess-0');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(flagValue(args, '--tools'), 'Read,Grep,Glob');
  assert.equal(flagValue(args, '--permission-mode'), 'dontAsk');
  assert.ok(!args.includes('--permission-prompts'));
  assert.deepEqual(args.flatMap((a, i) => (a === '--add-dir' ? [args[i + 1]] : [])), [docs, docs2]);
  assert.deepEqual(JSON.parse(flagValue(args, '--json-schema')!), schema);
  assert.equal(r.status, 'completed');
  assert.equal(r.text, 'echo:Do the task');
  assert.deepEqual(r.threadRef, { ai: 'claude', id: 'sess-1' });
  assert.deepEqual(r.denied, [{ tool: 'Write', detail: '{"file_path":"x.txt"}' }]);
  assert.ok(probe.progress.includes('tool Read'));
});

test('a writing Claude call runs with bypassPermissions and gets no read folders, and is refused without spawning when full access is off', async () => {
  const { claude, runner } = claudeRunner('ok');
  const r = await runner(request({ ai: 'claude', model: 'opus', effort: 'high', writes: true, readDirs: [docs] })[0]);
  const { args } = claude.calls[0];
  assert.equal(flagValue(args, '--tools'), 'Read,Grep,Glob,Edit,Write,Bash');
  assert.equal(flagValue(args, '--permission-mode'), 'bypassPermissions');
  assert.ok(!args.includes('--permission-prompts'));
  assert.ok(!args.includes('--add-dir'));
  assert.ok(!args.includes('--resume'));
  assert.ok(!args.includes('--json-schema'));
  assert.equal(r.status, 'completed');

  const off = claudeRunner('ok');
  const refused = await off.runner(request({ ai: 'claude', model: 'opus', effort: 'high', writes: true, fullAccess: false })[0]);
  assert.equal(off.claude.calls.length, 0);
  assert.equal(refused.status, 'failed');
  assert.match(refused.error ?? '', /구현 단계 전체 권한이 꺼져 있음/);
});

const asJob = (over: Partial<AgentRequest> = {}) => request({ ai: 'claude', model: 'opus', effort: 'high', writes: true, job: {}, ...over })[0];

test('a job runs Claude with the user\'s own tools and MCP servers plus those of the folders', async () => {
  const { claude, runner } = claudeRunner('ok');
  await runner(asJob({ job: { mcpConfig: 'C:/x/mcp.json' }, threadRef: { ai: 'claude', id: 'sess-0' } }));
  await runner(asJob());
  const [{ args }, { args: noFolderServers }] = claude.calls;
  assert.equal(args.includes('--strict-mcp-config') || args.includes('--tools'), false);
  assert.deepEqual(args.slice(args.indexOf('--mcp-config'), args.indexOf('--mcp-config') + 2), ['--mcp-config', 'C:/x/mcp.json']);
  // The flag takes several values, so anything but another flag after the path would be read as a second file.
  assert.match(args[args.indexOf('--mcp-config') + 2], /^--/);
  assert.equal(flagValue(args, '--permission-mode'), 'bypassPermissions');
  assert.equal(flagValue(args, '--resume'), 'sess-0');
  assert.equal(noFolderServers.includes('--mcp-config') || noFolderServers.includes('--strict-mcp-config'), false);
});

test('a job runs with tools the hub does not know', async () => {
  const { kill, runner } = claudeRunner('user-setup');
  const r = await runner(asJob());
  assert.equal(r.status, 'completed');
  assert.equal(r.error, null);
  assert.deepEqual(kill.killed, []);
});

test('a job without an init event is not blamed on the tool limit', async () => {
  assert.equal((await claudeRunner('no-init').runner(asJob())).error, 'Claude init 이벤트가 없음');
  assert.equal((await claudeRunner('no-init').runner(asJob({ job: undefined }))).error, 'Claude init 이벤트가 없어 도구 제한을 확인하지 못함');
});

test('an implementation still refuses them', async () => {
  const r = await claudeRunner('user-setup').runner(asJob({ job: undefined }));
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /도구 제한이 적용되지 않음: PowerShell, Skill, mcp__notes__read, MCP 서버 notes/);
});

test('a job is refused without spawning when full access is off', async () => {
  const { claude, runner } = claudeRunner('ok');
  assert.equal((await runner(asJob({ fullAccess: false }))).status, 'failed');
  assert.equal(claude.calls.length, 0);
});

test('the job env marks the child', async () => {
  const { claude, runner } = claudeRunner('ok');
  await runner(asJob());
  await runner(asJob({ job: undefined }));
  const [job, implementation] = claude.calls.map(({ opts }) => opts.env);
  assert.deepEqual(job, { ...process.env, CLAUDE_ALARM_FLOW_JOB: '1' });
  assert.equal(implementation, undefined);
});

test('the Claude process is reported with its pid, this process as parent and its creation time, and its end is confirmed', async () => {
  const { claude, kill, runner } = claudeRunner('ok');
  const [req, probe] = request({ ai: 'claude', model: 'opus', effort: 'high' });
  const r = await runner(req);
  assert.deepEqual(probe.handles, [{ kind: 'process', pid: claude.children[0].pid, parentPid: process.pid, creationTime: CT }]);
  assert.deepEqual(kill.tracked, claude.children);
  assert.equal(r.terminationConfirmed, true);
});

test('tools or MCP servers beyond the allowed set end the Claude tree and fail the call naming them', async () => {
  for (const [scenario, names] of [
    ['extra-tools', ['PowerShell', 'mcp__obsidian__edit-note', 'plugin:alarm:claude-alarm']],
    ['mcp-server', ['plugin:alarm:claude-alarm']],
    ['structured-tool', ['StructuredOutput']],
  ] as const) {
    const { claude, kill, runner } = claudeRunner(scenario);
    const r = await runner(request({ ai: 'claude', model: 'opus', effort: 'high' })[0]);
    assert.equal(r.status, 'failed', scenario);
    assert.match(r.error ?? '', /Claude 도구 제한이 적용되지 않음/);
    for (const name of names) assert.ok(r.error!.includes(name), `${scenario}: ${name}`);
    assert.deepEqual(kill.killed, claude.children);
  }
});

test('a non-zero exit, a missing result, a line that is not JSON, a missing init or an error result fail the Claude call', async () => {
  for (const scenario of ['exit-1', 'no-result', 'bad-json', 'no-init', 'is-error']) {
    const { runner } = claudeRunner(scenario);
    const r = await runner(request({ ai: 'claude', model: 'opus', effort: 'high' })[0]);
    assert.equal(r.status, 'failed', scenario);
    assert.ok(r.error, scenario);
  }
});

test('Claude structured output comes from the result event, or else from a JSON code block in the answer', async () => {
  const schema = { type: 'object' };
  const fromField = await claudeRunner('schema').runner(request({ ai: 'claude', model: 'opus', effort: 'high', outputSchema: schema })[0]);
  assert.deepEqual(fromField.structured, { verdict: 'pass', findings: [] });
  const fromBlock = await claudeRunner('block').runner(request({ ai: 'claude', model: 'opus', effort: 'high', outputSchema: schema })[0]);
  assert.deepEqual(fromBlock.structured, { verdict: 'reject', findings: [] });
  const noSchema = await claudeRunner('block').runner(request({ ai: 'claude', model: 'opus', effort: 'high' })[0]);
  assert.equal(noSchema.structured, null);
});

test('a Claude call past its time limit ends the tree and is timedOut', async () => {
  const { claude, kill, runner } = claudeRunner('hang');
  const r = await runner(request({ ai: 'claude', model: 'opus', effort: 'high', timeoutMs: 300 })[0]);
  assert.equal(r.status, 'timedOut');
  assert.deepEqual(kill.killed, claude.children);
});

test('a Claude spawn error is a failed call', async () => {
  const kill = fakeKillTree();
  const missing = path.join(tmp, 'no-such-claude.exe');
  const run = makeAgentRunner({ spawnClaude: (_cmd, args, opts) => spawn(missing, args, { ...opts, shell: false }), killTree: kill.fn, queryProcesses: async () => [] as ProcessSnapshot });
  const r = await run(request({ ai: 'claude', model: 'opus', effort: 'high' })[0]);
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /ENOENT/);
});

test('the Claude tree killer treats every child as a tree', () => {
  let shellTest: ((child: ChildProcess) => boolean) | undefined;
  const make = ((_platform, _end, _query, throughShell) => {
    shellTest = throughShell;
    return Object.assign(async () => {}, {});
  }) as typeof treeKiller;
  processTreeKiller(async () => [] as ProcessSnapshot, make);
  assert.equal(shellTest?.({} as ChildProcess), true);
});

test('Claude through a .cmd shim gets its arguments unchanged', { skip: process.platform !== 'win32' }, async () => {
  const echo = path.join(tmp, 'echo-args.mjs');
  fs.writeFileSync(echo, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  const shim = path.join(tmp, 'fake claude.cmd');
  fs.writeFileSync(shim, `@"${process.execPath}" "${echo}" %*\r\n`);
  const args = ['-p', '--json-schema', '{"type":"object","properties":{"a":{"description":"x & y | z < w > v ^ (1) %PATH% !x! \\"q\\" end\\\\"}}}', 'C:\\dir with space\\', 'Read,Grep,Glob', ''];
  const child = spawnClaudeProcess(shim, args, { shell: true, stdio: 'pipe', windowsHide: true });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  await new Promise((r) => child.once('close', r));
  assert.deepEqual(JSON.parse(out), args);
});

test('an abort interrupts every runner, and an end the check cannot confirm leaves terminationConfirmed false', async () => {
  const abortable = () => new AbortController();

  const codexAc = abortable();
  const codex = fakeCodex(async (opts) => {
    opts.onTurn?.({ threadId: 'th-1', turnId: 'turn-1' });
    await new Promise((r) => opts.signal!.addEventListener('abort', r, { once: true }));
    return codexResult({ status: 'interrupted', turnEnded: false });
  });
  const codexRun = makeAgentRunner({ runCodex: codex.fn })(request({ signal: codexAc.signal })[0]);
  await until(() => codex.calls.length > 0);
  codexAc.abort();
  const c = await codexRun;
  assert.equal(c.status, 'interrupted');
  assert.equal(c.terminationConfirmed, false);

  const geminiAc = abortable();
  const children: ChildProcess[] = [];
  const gemini = fakeGemini(async (opts) => {
    const child = opts.spawnFn!(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    children.push(child);
    await new Promise((r) => opts.signal!.addEventListener('abort', r, { once: true }));
    child.kill();
    return geminiResult({ status: 'interrupted' });
  });
  const confirmed: AgentHandle[] = [];
  const confirm = async (h: AgentHandle) => {
    confirmed.push(h);
    return 'running' as const;
  };
  const [geminiReq, geminiProbe] = request({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high', signal: geminiAc.signal });
  const geminiRun = makeAgentRunner({ runGemini: gemini.fn, queryProcesses: liveQuery(children), confirm })(geminiReq);
  await until(() => geminiProbe.handles.length > 0);
  geminiAc.abort();
  const g = await geminiRun;
  assert.equal(g.status, 'interrupted');
  assert.equal(g.terminationConfirmed, false);
  assert.deepEqual(confirmed, geminiProbe.handles);

  const claudeAc = abortable();
  confirmed.length = 0;
  const { claude, kill, runner } = claudeRunner('hang', { confirm });
  const [claudeReq, claudeProbe] = request({ ai: 'claude', model: 'opus', effort: 'high', signal: claudeAc.signal });
  const claudeRun = runner(claudeReq);
  await until(() => claudeProbe.handles.length > 0);
  claudeAc.abort();
  const cl = await claudeRun;
  assert.equal(cl.status, 'interrupted');
  assert.deepEqual(kill.killed, claude.children);
  assert.equal(cl.terminationConfirmed, false);
  assert.deepEqual(confirmed, claudeProbe.handles);
});

test('every runner says whether the answer of a stopped call was whole', async () => {
  const codexSays = async (wholeAnswer: boolean) => (await makeAgentRunner({ runCodex: fakeCodex(codexResult({ status: 'interrupted', wholeAnswer })).fn })(request()[0])).wholeAnswer;
  assert.deepEqual([await codexSays(true), await codexSays(false)], [true, false]);
  const geminiSays = async (wholeAnswer: boolean) => (await makeAgentRunner({
    runGemini: fakeGemini(async () => geminiResult({ status: 'interrupted', wholeAnswer })).fn,
  })(request({ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' })[0])).wholeAnswer;
  assert.deepEqual([await geminiSays(true), await geminiSays(false)], [true, false]);

  const claudeStopped = async (scenario: string, afterResult: boolean) => {
    const ac = new AbortController();
    const [req] = request({
      ai: 'claude', model: 'opus', effort: 'high', signal: ac.signal,
      onProgress: (line) => { if (line === (afterResult ? 'tool AfterResult' : 'session sess-1')) ac.abort(); },
    });
    const r = await claudeRunner(scenario).runner(req);
    return [r.status, r.text, r.wholeAnswer];
  };
  assert.deepEqual(await claudeStopped('result-hang', true), ['interrupted', 'echo:Do the task', true]);
  assert.deepEqual(await claudeStopped('error-hang', true), ['interrupted', 'API Error: overloaded', false]);
  assert.deepEqual(await claudeStopped('hang', false), ['interrupted', null, false]);
  assert.equal((await claudeRunner('ok').runner(request({ ai: 'claude', model: 'opus', effort: 'high' })[0])).wholeAnswer, true);
});

const T0 = '2026-12-18T01:00:00.0000000Z';
const T1 = '2026-12-18T01:00:01.0000000Z';
const T2 = '2026-12-18T01:00:02.0000000Z';
const T3 = '2026-12-18T01:00:03.0000000Z';
const snapshot = (rows: ProcessIdentity[]) => async () => rows as ProcessSnapshot;
const ROOT: AgentHandle = { kind: 'process', pid: 100, parentPid: 1, creationTime: T0 };

test('confirmEnded sees a process handle running while its pid has the recorded creation time', async () => {
  assert.equal(await confirmEnded(ROOT, { queryProcesses: snapshot([{ pid: 100, parentPid: 1, creationTime: T0 }]) }), 'running');
  assert.equal(await confirmEnded(ROOT, { queryProcesses: snapshot([{ pid: 300, parentPid: 1, creationTime: T0 }]) }), 'ended');
});

test('confirmEnded sees a dead root running while a descendant of its recorded identity is left', async () => {
  const rows = [{ pid: 101, parentPid: 100, creationTime: T1 }, { pid: 102, parentPid: 101, creationTime: T2 }];
  assert.equal(await confirmEnded(ROOT, { queryProcesses: snapshot(rows) }), 'running');
});

test('confirmEnded ignores a reused pid and the children born to its new owner', async () => {
  const reused = [{ pid: 100, parentPid: 7, creationTime: T2 }, { pid: 104, parentPid: 100, creationTime: T3 }];
  assert.equal(await confirmEnded(ROOT, { queryProcesses: snapshot(reused) }), 'ended');
  const oldChildLeft = [...reused, { pid: 101, parentPid: 100, creationTime: T1 }];
  assert.equal(await confirmEnded(ROOT, { queryProcesses: snapshot(oldChildLeft) }), 'running');
});

test('confirmEnded without a creation time is ended only when the pid is gone', async () => {
  const blind: AgentHandle = { kind: 'process', pid: 100, parentPid: 1, creationTime: null };
  assert.equal(await confirmEnded(blind, { queryProcesses: snapshot([{ pid: 101, parentPid: 100, creationTime: T1 }]) }), 'ended');
  assert.equal(await confirmEnded(blind, { queryProcesses: snapshot([{ pid: 100, parentPid: 1, creationTime: T0 }]) }), 'unknown');
});

test('confirmEnded is unknown when the process snapshot cannot be read', async () => {
  assert.equal(await confirmEnded(ROOT, { queryProcesses: async () => { throw new Error('powershell failed'); } }), 'unknown');
});

test('confirmEnded reads a Codex turn from the daemon', async () => {
  const turn: AgentHandle = { kind: 'codex-turn', threadId: 'th-1', turnId: 'turn-2' };
  const requests: Array<[string, unknown]> = [];
  const listing = (status: string) => async (method: string, params: object) => {
    requests.push([method, params]);
    return { data: [{ id: 'turn-2', status }, { id: 'turn-1', status: 'completed' }] };
  };
  assert.equal(await confirmEnded(turn, { codexDaemon: async () => 'down', codexRequest: listing('inProgress') }), 'ended');
  assert.deepEqual(requests, []);
  assert.equal(await confirmEnded(turn, { codexDaemon: async () => 'up', codexRequest: listing('inProgress') }), 'running');
  assert.equal(requests[0][0], 'thread/turns/list');
  assert.equal((requests[0][1] as { threadId: string }).threadId, 'th-1');
  assert.equal(await confirmEnded(turn, { codexDaemon: async () => 'up', codexRequest: listing('interrupted') }), 'ended');
  assert.equal(await confirmEnded(turn, { codexDaemon: async () => 'up', codexRequest: async () => { throw new Error('thread not found'); } }), 'unknown');
  const listOf = (count: number) => async () => ({ data: Array.from({ length: count }, (_, i) => ({ id: `turn-${100 + i}`, status: i === 0 ? 'inProgress' : 'completed' })) });
  assert.equal(await confirmEnded(turn, { codexDaemon: async () => 'up', codexRequest: listOf(1) }), 'unknown');
  assert.equal(await confirmEnded(turn, { codexDaemon: async () => 'up', codexRequest: listOf(19) }), 'unknown');
  assert.equal(await confirmEnded(turn, { codexDaemon: async () => 'up', codexRequest: listOf(20) }), 'ended');
  assert.equal(await confirmEnded(turn, { codexDaemon: async () => 'up', codexRequest: async () => ({ data: [] }) }), 'unknown');
  assert.equal(await confirmEnded(turn, { codexDaemon: async () => 'up', codexRequest: async () => ({}) }), 'unknown');
  assert.equal(await confirmEnded(turn, { codexDaemon: async () => 'unknown', codexRequest: listing('completed') }), 'unknown');
});

test('endHandle ends the live root and its descendants by their recorded identities, deepest first', async () => {
  const rows = [
    { pid: 100, parentPid: 1, creationTime: T0 },
    { pid: 101, parentPid: 100, creationTime: T1 },
    { pid: 103, parentPid: 101, creationTime: T2 },
    { pid: 200, parentPid: 1, creationTime: T1 },
  ];
  const ended: ProcessIdentity[][] = [];
  await endHandle(ROOT, { queryProcesses: snapshot(rows), endProcesses: async (targets) => { ended.push(targets); } });
  assert.deepEqual(ended, [[
    { pid: 103, parentPid: 101, creationTime: T2 },
    { pid: 101, parentPid: 100, creationTime: T1 },
    { pid: 100, parentPid: 1, creationTime: T0 },
  ]]);
});

test('endHandle leaves a reused pid and its new children alone and ends only what the recorded root left', async () => {
  const rows = [
    { pid: 100, parentPid: 7, creationTime: T2 },
    { pid: 104, parentPid: 100, creationTime: T3 },
    { pid: 101, parentPid: 100, creationTime: T1 },
  ];
  const ended: ProcessIdentity[][] = [];
  await endHandle(ROOT, { queryProcesses: snapshot(rows), endProcesses: async (targets) => { ended.push(targets); } });
  assert.deepEqual(ended, [[{ pid: 101, parentPid: 100, creationTime: T1 }]]);
});

test('endHandle ends nothing for a handle without a creation time', async () => {
  const ended: ProcessIdentity[][] = [];
  const blind: AgentHandle = { kind: 'process', pid: 100, parentPid: 1, creationTime: null };
  await endHandle(blind, { queryProcesses: snapshot([{ pid: 100, parentPid: 1, creationTime: T0 }]), endProcesses: async (t) => { ended.push(t); } });
  assert.deepEqual(ended, []);
});

test('the daemon check reads what codex-cli 0.178 printed with and without a running daemon', () => {
  const running = '{"status":"running","backend":"pid","managedCodexVersion":"0.179.0","socketPath":"C:\\\\Users\\\\U\\\\.codex\\\\app-server-control\\\\app-server-control.sock","cliVersion":"0.178.0","appServerVersion":"0.179.0"}';
  assert.equal(codexDaemonStateOf(0, running), 'up');
  const none = [
    'WARNING: proceeding, even though we could not create PATH aliases: Cannot create Codex helper binaries',
    'Error: failed to connect to C:\\Users\\U\\AppData\\Local\\Temp\\cxh\\app-server-control\\app-server-control.sock',
    '',
    'Caused by:',
    '    (os error 10050)',
  ].join('\n');
  assert.equal(codexDaemonStateOf(1, none), 'down');
  assert.equal(codexDaemonStateOf(null, ''), 'unknown');
  assert.equal(codexDaemonStateOf(1, "'codex' is not recognized as an internal or external command"), 'unknown');
  assert.equal(codexDaemonStateOf(0, '{"status":"starting"}'), 'unknown');
});

test('endHandle interrupts a Codex turn through the daemon', async () => {
  const requests: Array<[string, unknown]> = [];
  await endHandle({ kind: 'codex-turn', threadId: 'th-1', turnId: 'turn-2' }, { codexRequest: async (method, params) => { requests.push([method, params]); return {}; } });
  assert.deepEqual(requests, [['turn/interrupt', { threadId: 'th-1', turnId: 'turn-2' }]]);
});

test('a Claude call tells the size of its own context after every answer, and its output at the end', async () => {
  const { runner } = claudeRunner('tokens');
  const seen: CallTokens[] = [];
  const [req] = request({ ai: 'claude', model: 'opus', onTokens: (t) => seen.push(t) });
  assert.equal((await runner(req)).status, 'completed');
  assert.deepEqual(seen, [{ context: 102 }, { context: 112 }, { context: 112, output: 80 }]);
});

test('a call goes on when onTokens throws', async () => {
  const codex = fakeCodex(async (opts) => {
    opts.onTokens?.({ context: 1 });
    return codexResult();
  });
  const gemini = fakeGemini(async (opts) => {
    opts.onTokens?.({ context: 1 });
    return geminiResult();
  });
  const { runner } = claudeRunner('tokens', { runCodex: codex.fn, runGemini: gemini.fn });
  for (const ai of ['claude', 'codex', 'gemini'] as const) {
    let told = 0;
    const [req] = request({ ai, model: 'm', onTokens: () => { told++; throw new Error('x'); } });
    assert.equal((await runner(req)).status, 'completed', ai);
    assert.ok(told > 0, ai);
  }
});
