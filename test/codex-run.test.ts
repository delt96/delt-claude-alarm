// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { runCodexTask, parseRunArgs, runFromCli, TurnStartUnconfirmed, type CodexRunOptions } from '../src/codex/run.js';
import { FakeDaemon, until } from './helpers/fake-codex-daemon.js';

let daemon: FakeDaemon | undefined;
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
});

const THREAD = 'th-1';

function message(turnId: string, text: string, phase: string | null = 'final_answer') {
  return { threadId: THREAD, turnId, item: { type: 'agentMessage', id: `m-${text.length}`, text, phase } };
}

// Sends the given notifications after the turn/start reply, as the daemon does for a short turn.
function finishTurn(d: FakeDaemon, turnId: string, text: string | null, status = 'completed', error: unknown = null, delayMs = 20) {
  setTimeout(() => {
    if (text !== null) d.notify('item/completed', message(turnId, text));
    d.notify('turn/completed', { threadId: THREAD, turn: { id: turnId, status, error, items: [] } });
  }, delayMs);
}

async function startDaemon(onTurn?: (d: FakeDaemon, params: any) => void): Promise<FakeDaemon> {
  const d = new FakeDaemon();
  daemon = d;
  await d.start();
  d.handle('initialize', () => ({ userAgent: 'codex_cli_rs/0.160.0' }));
  d.handle('thread/start', (p) => ({ thread: { id: THREAD, cwd: p.cwd, status: { type: 'idle' } } }));
  d.handle('thread/resume', () => ({ thread: { id: THREAD, status: { type: 'idle' } } }));
  d.handle('thread/name/set', () => ({}));
  d.handle('turn/interrupt', () => ({}));
  d.handle('turn/start', (p) => {
    onTurn?.(d, p);
    return { turn: { id: 'turn-1', status: 'inProgress', items: [] } };
  });
  return d;
}

function run(d: FakeDaemon, opts: Partial<CodexRunOptions> = {}) {
  return runCodexTask({ brief: 'Do the task', cwd: 'C:\\w\\proj', spawnFn: d.spawnFn, ...opts });
}

test('a new task starts a writable thread that asks before leaving the sandbox, then returns the final answer', async () => {
  const d = await startDaemon((dd) => {
    setTimeout(() => dd.notify('item/completed', message('turn-1', 'Looking around', null)), 5);
    finishTurn(dd, 'turn-1', 'All done');
  });
  const r = await run(d, { name: 'Plan X Task 3' });

  const start = d.calls('thread/start')[0].params;
  assert.equal(start.cwd, 'C:\\w\\proj');
  assert.equal(start.sandbox, 'workspace-write');
  assert.equal(start.approvalPolicy, 'on-request');
  assert.equal(start.threadSource, 'claude-alarm-run');
  assert.notEqual(start.ephemeral, true);
  assert.deepEqual(d.calls('thread/name/set')[0].params, { threadId: THREAD, name: 'Plan X Task 3' });
  const turn = d.calls('turn/start')[0].params;
  assert.equal(turn.threadId, THREAD);
  assert.deepEqual(turn.input, [{ type: 'text', text: 'Do the task' }]);
  assert.equal(r.status, 'completed');
  assert.equal(r.threadId, THREAD);
  assert.equal(r.turnId, 'turn-1');
  assert.equal(r.finalText, 'All done');
  assert.equal(r.result, null);
  assert.equal(r.codex.userAgent, 'codex_cli_rs/0.160.0');
});

test('a caller can give a new thread its own source', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  await run(d, { threadSource: 'claude-alarm-flow' });
  assert.equal(d.calls('thread/start')[0].params.threadSource, 'claude-alarm-flow');
});

test('an output schema is passed to the turn and the final answer is parsed', async () => {
  const schema = { type: 'object', properties: { status: { type: 'string' } } };
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', '{"status":"DONE"}'));
  const r = await run(d, { outputSchema: schema });
  assert.deepEqual(d.calls('turn/start')[0].params.outputSchema, schema);
  assert.deepEqual(r.result, { status: 'DONE' });
});

test('an effort is passed to the turn as given', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  await run(d, { effort: 'xhigh' });
  assert.equal(d.calls('turn/start')[0].params.effort, 'xhigh');
});

test('without an effort the turn carries none, so the thread keeps its own', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  await run(d);
  assert.equal('effort' in d.calls('turn/start')[0].params, false);
});

test('a model is passed to the turn as given', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  await run(d, { model: 'gpt-6.2-astra' });
  assert.equal(d.calls('turn/start')[0].params.model, 'gpt-6.2-astra');
  assert.equal('model' in d.calls('thread/start')[0].params, false);
});

test('without a model the turn carries none, so Codex uses its configured default', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  await run(d);
  assert.equal('model' in d.calls('turn/start')[0].params, false);
});

test('an effort on a follow-up goes to the new turn, not to the resume', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  await run(d, { threadId: THREAD, effort: 'low' });
  assert.deepEqual(d.calls('thread/resume')[0].params, { threadId: THREAD });
  assert.equal(d.calls('turn/start')[0].params.effort, 'low');
});

test('a final answer that is not JSON leaves result empty but keeps the text', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'not json'));
  const r = await run(d, { outputSchema: { type: 'object' } });
  assert.equal(r.result, null);
  assert.equal(r.finalText, 'not json');
});

test('the final answer falls back to the items carried by turn/completed', async () => {
  const d = await startDaemon((dd) => setTimeout(() => dd.notify('turn/completed', {
    threadId: THREAD,
    turn: { id: 'turn-1', status: 'completed', error: null, items: [{ type: 'agentMessage', text: 'From the turn', phase: 'final_answer' }] },
  }), 20));
  const r = await run(d);
  assert.equal(r.finalText, 'From the turn');
});

test('yolo starts the thread without a sandbox and without approvals', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  await run(d, { yolo: true });
  const start = d.calls('thread/start')[0].params;
  assert.equal(start.sandbox, 'danger-full-access');
  assert.equal(start.approvalPolicy, 'never');
});

test('yolo on a follow-up applies the same settings when resuming', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  await run(d, { threadId: THREAD, yolo: true });
  assert.deepEqual(d.calls('thread/resume')[0].params, { threadId: THREAD, sandbox: 'danger-full-access', approvalPolicy: 'never' });
});

test('a follow-up resumes the given thread instead of starting a new one', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'Fixed'));
  const r = await run(d, { threadId: THREAD, name: 'ignored on resume' });
  assert.equal(d.calls('thread/start').length, 0);
  assert.deepEqual(d.calls('thread/resume')[0].params, { threadId: THREAD });
  assert.equal(d.calls('thread/name/set').length, 0);
  assert.equal(d.calls('turn/start')[0].params.threadId, THREAD);
  assert.equal(r.finalText, 'Fixed');
});

test('an unanswered command approval is declined after the approval timeout', async () => {
  const d = await startDaemon((dd) => setTimeout(() => dd.serverRequest(77, 'item/commandExecution/requestApproval', {
    threadId: THREAD, turnId: 'turn-1', itemId: 'i1', command: 'npm install left-pad', reason: 'needs network',
  }), 10));
  const running = run(d, { approvalTimeoutMs: 150 });
  const answer = await until(() => d.responses.find((r) => r.id === 77));
  assert.deepEqual(answer.result, { decision: 'decline' });
  finishTurn(d, 'turn-1', 'Could not install');
  const r = await running;
  assert.deepEqual(r.approvals, [{ kind: 'command', summary: 'npm install left-pad', outcome: 'timeout-declined' }]);
});

test('an approval answered elsewhere is left alone', async () => {
  const d = await startDaemon((dd) => {
    setTimeout(() => dd.serverRequest(78, 'item/fileChange/requestApproval', { threadId: THREAD, turnId: 'turn-1', itemId: 'i2', reason: 'write outside' }), 10);
    setTimeout(() => dd.notify('serverRequest/resolved', { threadId: THREAD, requestId: 78 }), 40);
    finishTurn(dd, 'turn-1', 'ok', 'completed', null, 80);
  });
  const r = await run(d, { approvalTimeoutMs: 300 });
  await new Promise((res) => setTimeout(res, 350));
  assert.equal(d.responses.find((x) => x.id === 78), undefined);
  assert.deepEqual(r.approvals, [{ kind: 'file change', summary: 'write outside', outcome: 'answered-elsewhere' }]);
});

test('an unanswered MCP tool approval is declined with the elicitation shape', async () => {
  const d = await startDaemon((dd) => setTimeout(() => dd.serverRequest(79, 'mcpServer/elicitation/request', {
    threadId: THREAD, turnId: 'turn-1', serverName: 'docs', message: 'Call search?', _meta: { codex_approval_kind: 'mcp_tool_call' },
  }), 10));
  const running = run(d, { approvalTimeoutMs: 100 });
  const answer = await until(() => d.responses.find((r) => r.id === 79));
  assert.deepEqual(answer.result, { action: 'decline' });
  finishTurn(d, 'turn-1', 'ok');
  assert.equal((await running).approvals[0].outcome, 'timeout-declined');
});

test('requests the dashboard cannot show are answered at once', async () => {
  const d = await startDaemon((dd) => {
    setTimeout(() => {
      dd.serverRequest(80, 'item/permissions/requestApproval', { threadId: THREAD, turnId: 'turn-1', itemId: 'i3', reason: 'more access' });
      dd.serverRequest(81, 'item/tool/requestUserInput', { threadId: THREAD, turnId: 'turn-1', itemId: 'i4', questions: [{ id: 'q', question: 'Which one?' }] });
      dd.serverRequest(82, 'mcpServer/elicitation/request', { threadId: THREAD, turnId: 'turn-1', serverName: 'x', message: 'Fill the form' });
    }, 10);
  });
  const running = run(d, { approvalTimeoutMs: 60_000 });
  await until(() => [80, 81, 82].every((id) => d.responses.some((r) => r.id === id)));
  assert.deepEqual(d.responses.find((r) => r.id === 80)!.result, { permissions: {} });
  assert.deepEqual(d.responses.find((r) => r.id === 81)!.result, { answers: {} });
  assert.deepEqual(d.responses.find((r) => r.id === 82)!.result, { action: 'decline' });
  finishTurn(d, 'turn-1', 'ok');
  const r = await running;
  assert.deepEqual(r.approvals.map((a) => a.outcome), ['auto-declined', 'auto-declined', 'auto-declined']);
});

test('requests from other conversations are ignored', async () => {
  const d = await startDaemon((dd) => {
    setTimeout(() => dd.serverRequest(83, 'item/commandExecution/requestApproval', { threadId: 'someone-else', turnId: 't', itemId: 'i', command: 'ls' }), 10);
    finishTurn(dd, 'turn-1', 'ok');
  });
  const r = await run(d, { approvalTimeoutMs: 50 });
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(d.responses.find((x) => x.id === 83), undefined);
  assert.deepEqual(r.approvals, []);
});

test('an approval still waiting when the turn is stopped is reported as unanswered', async () => {
  const d = await startDaemon((dd) => setTimeout(() => dd.serverRequest(84, 'item/commandExecution/requestApproval', {
    threadId: THREAD, turnId: 'turn-1', itemId: 'i5', command: 'npm publish',
  }), 10));
  d.handle('turn/interrupt', (p) => {
    finishTurn(d, p.turnId, null, 'interrupted');
    return {};
  });
  const r = await run(d, { timeoutMs: 100, approvalTimeoutMs: 60_000 });
  assert.equal(r.status, 'timedOut');
  assert.deepEqual(r.approvals, [{ kind: 'command', summary: 'npm publish', outcome: 'unanswered' }]);
  assert.equal(d.responses.find((x) => x.id === 84), undefined);
});

test('a turn that runs past the timeout is interrupted', async () => {
  const d = await startDaemon();
  d.handle('turn/interrupt', (p) => {
    finishTurn(d, p.turnId, null, 'interrupted');
    return {};
  });
  const r = await run(d, { timeoutMs: 100 });
  assert.deepEqual(d.calls('turn/interrupt')[0].params, { threadId: THREAD, turnId: 'turn-1' });
  assert.equal(r.status, 'timedOut');
});

test('an abort signal interrupts the turn', async () => {
  const d = await startDaemon();
  d.handle('turn/interrupt', (p) => {
    finishTurn(d, p.turnId, null, 'interrupted');
    return {};
  });
  const ac = new AbortController();
  const running = run(d, { signal: ac.signal });
  await until(() => d.calls('turn/start').length > 0);
  ac.abort();
  const r = await running;
  assert.equal(d.calls('turn/interrupt').length, 1);
  assert.equal(r.status, 'interrupted');
});

test('the run still ends when the daemon never confirms an interrupt', async () => {
  const d = await startDaemon();
  const r = await run(d, { timeoutMs: 50, interruptGraceMs: 100 });
  assert.equal(r.status, 'timedOut');
});

test('a failed turn reports its error', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', null, 'failed', { message: 'model overloaded' }));
  const r = await run(d);
  assert.equal(r.status, 'failed');
  assert.equal(r.error, 'model overloaded');
});

test('losing the daemon mid-turn ends the run as failed', async () => {
  const d = await startDaemon((dd) => setTimeout(() => dd.dropClient(), 20));
  const r = await run(d);
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /closed/);
});

test('a thread that cannot be resumed is a start error', async () => {
  const d = await startDaemon();
  d.handle('thread/resume', () => { throw new Error('no rollout found'); });
  await assert.rejects(run(d, { threadId: 'missing' }), /no rollout found/);
});

test('a turn that cannot start is a start error and leaves nothing unhandled', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const d = await startDaemon();
    d.handle('turn/start', () => { throw new Error('thread is busy'); });
    const err = await run(d).then(() => null, (e: unknown) => e);
    assert.match(String(err), /thread is busy/);
    assert.equal(err instanceof TurnStartUnconfirmed, false);
    await new Promise((res) => setTimeout(res, 100));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('a turn/start whose reply is lost with the connection is thrown as a turn that may still run', async () => {
  const d = await startDaemon();
  d.handle('turn/start', () => {
    setTimeout(() => d.dropClient(), 10);
    return new Promise(() => {});
  });
  const err = await run(d).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof TurnStartUnconfirmed);
  assert.equal(err.threadId, THREAD);
  assert.match(err.message, /may still be running/);
});

type McpRow = { name: string; pluginId?: string | null };
const CONFIGURED: McpRow[] = [{ name: 'codex_apps', pluginId: null }, { name: 'obsidian', pluginId: null }, { name: 'docmcp', pluginId: null }, { name: 'from-plugin', pluginId: 'p@market' }];
const MCP_OFF = { features: { apps: false, plugins: false }, mcp_servers: { obsidian: { enabled: false }, docmcp: { enabled: false } } };

// The global list carries every configured server; a thread's list carries their state on that thread.
function mcpStatus(d: FakeDaemon, threadState: (name: string, call: number) => string = () => 'disabled') {
  let threadCalls = 0;
  d.handle('mcpServerStatus/list', (p) => {
    if (!p.threadId) return { data: CONFIGURED.map((s) => ({ ...s, runtimeStatus: null })), nextCursor: null };
    threadCalls++;
    return { data: CONFIGURED.filter((s) => s.name !== 'codex_apps').map((s) => ({ ...s, runtimeStatus: threadState(s.name, threadCalls) })), nextCursor: null };
  });
}

test('readOnly starts and resumes the thread read-only without approvals and with MCP servers and apps off', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  mcpStatus(d);
  const r = await run(d, { readOnly: true });
  const start = d.calls('thread/start')[0].params;
  assert.equal(start.sandbox, 'read-only');
  assert.equal(start.approvalPolicy, 'never');
  assert.deepEqual(start.config, MCP_OFF);
  assert.equal(r.status, 'completed');
  assert.deepEqual(d.calls('mcpServerStatus/list').map((c) => c.params.threadId ?? null), [null, THREAD, THREAD]);
  await d.stop();

  const d2 = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  mcpStatus(d2);
  await run(d2, { threadId: THREAD, readOnly: true });
  assert.deepEqual(d2.calls('thread/resume')[0].params, { threadId: THREAD, sandbox: 'read-only', approvalPolicy: 'never', config: MCP_OFF });
});

test('readOnly reads every page of the configured MCP servers', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  d.handle('mcpServerStatus/list', (p) => {
    if (p.threadId) return { data: [], nextCursor: null };
    return p.cursor === 'page-2'
      ? { data: [{ name: 'docmcp', pluginId: null }], nextCursor: null }
      : { data: [{ name: 'obsidian', pluginId: null }], nextCursor: 'page-2' };
  });
  await run(d, { readOnly: true });
  assert.deepEqual(d.calls('thread/start')[0].params.config.mcp_servers, { obsidian: { enabled: false }, docmcp: { enabled: false } });
});

test('a read-only thread whose MCP servers stay on is refused before any turn starts', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  mcpStatus(d, (name) => (name === 'obsidian' ? 'connected' : 'disabled'));
  await assert.rejects(run(d, { threadId: THREAD, readOnly: true }), /MCP.*obsidian/);
  assert.equal(d.calls('turn/start').length, 0);
});

test('a read-only turn after which an MCP server is on is failed', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  mcpStatus(d, (name, call) => (call > 1 && name === 'docmcp' ? 'connected' : 'disabled'));
  const r = await run(d, { readOnly: true });
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /MCP.*docmcp/);
  assert.equal(r.turnEnded, true);
});

test('runs that are not read-only leave MCP settings alone', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  await run(d, { yolo: true });
  await run(d);
  assert.equal(d.calls('mcpServerStatus/list').length, 0);
  for (const call of d.calls('thread/start')) assert.equal('config' in call.params, false);
});

test('onTurn is called with the thread and turn ids once the turn starts', async () => {
  const seen: Array<{ threadId: string; turnId: string }> = [];
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  await run(d, { onTurn: (ids) => seen.push(ids) });
  assert.deepEqual(seen, [{ threadId: THREAD, turnId: 'turn-1' }]);
});

test('a turn that completes normally reports turnEnded', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  const r = await run(d);
  assert.equal(r.status, 'completed');
  assert.equal(r.turnEnded, true);
});

test('a turn/completed sent before the turn/start reply still ends the run', async () => {
  const d = await startDaemon((dd) => {
    dd.notify('item/completed', message('turn-1', 'quick'));
    dd.notify('turn/completed', { threadId: THREAD, turn: { id: 'turn-1', status: 'completed', error: null, items: [] } });
  });
  const r = await run(d, { timeoutMs: 2000 });
  assert.equal(r.status, 'completed');
  assert.equal(r.finalText, 'quick');
  assert.equal(r.turnEnded, true);
});

test('another turn completing on the thread does not end this one', async () => {
  const d = await startDaemon((dd) => {
    setTimeout(() => dd.notify('turn/completed', { threadId: THREAD, turn: { id: 'turn-0', status: 'completed', error: null, items: [] } }), 10);
    finishTurn(dd, 'turn-1', 'mine', 'completed', null, 80);
  });
  const r = await run(d);
  assert.equal(r.finalText, 'mine');
  assert.equal(r.turnEnded, true);
});

test('an interrupt the daemon never confirms within the grace is interrupted with turnEnded false', async () => {
  const d = await startDaemon();
  const ac = new AbortController();
  const running = run(d, { signal: ac.signal, interruptGraceMs: 100 });
  await until(() => d.calls('turn/start').length > 0);
  ac.abort();
  const r = await running;
  assert.equal(r.status, 'interrupted');
  assert.equal(r.turnEnded, false);
});

test('an interrupt confirmed by turn/completed reports turnEnded', async () => {
  const d = await startDaemon();
  d.handle('turn/interrupt', (p) => {
    finishTurn(d, p.turnId, null, 'interrupted');
    return {};
  });
  const ac = new AbortController();
  const running = run(d, { signal: ac.signal });
  await until(() => d.calls('turn/start').length > 0);
  ac.abort();
  const r = await running;
  assert.equal(r.status, 'interrupted');
  assert.equal(r.turnEnded, true);
});

test('wholeAnswer tells an answer that was done from what was said on the way, also when the turn was stopped', async () => {
  const stoppedBy = async (status: string, error: unknown = null) => {
    const d = await startDaemon();
    d.handle('turn/interrupt', (p) => {
      finishTurn(d, p.turnId, 'text', status, error);
      return {};
    });
    const ac = new AbortController();
    const running = run(d, { signal: ac.signal });
    await until(() => d.calls('turn/start').length > 0);
    ac.abort();
    const r = await running;
    await d.stop();
    return [r.status, r.finalText, r.wholeAnswer];
  };
  assert.deepEqual(await stoppedBy('completed'), ['interrupted', 'text', true]);
  assert.deepEqual(await stoppedBy('interrupted'), ['interrupted', 'text', false]);
  assert.deepEqual(await stoppedBy('completed', { message: 'boom' }), ['interrupted', 'text', false]);
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  assert.equal((await run(d)).wholeAnswer, true);
});

test('losing the daemon after turn/start is failed with turnEnded false', async () => {
  const d = await startDaemon((dd) => setTimeout(() => dd.dropClient(), 20));
  const r = await run(d);
  assert.equal(r.status, 'failed');
  assert.equal(r.turnEnded, false);
});

test('run arguments are parsed with minutes turned into milliseconds', () => {
  assert.deepEqual(parseRunArgs(['--brief', 'b.md', '--cwd', 'C:\\w', '--thread', 'th', '--name', 'N', '--output-schema', 's.json', '--approval-timeout', '2', '--timeout', '1.5']), {
    brief: 'b.md', cwd: 'C:\\w', threadId: 'th', name: 'N', outputSchema: 's.json', approvalTimeoutMs: 120_000, timeoutMs: 90_000,
  });
  assert.deepEqual(parseRunArgs(['--brief', '-']), { brief: '-' });
  assert.deepEqual(parseRunArgs(['--yolo', '--brief', 'b.md']), { brief: 'b.md', yolo: true });
  assert.deepEqual(parseRunArgs(['--brief', 'b.md', '--effort', 'high']), { brief: 'b.md', effort: 'high' });
  assert.deepEqual(parseRunArgs(['--brief', 'b.md', '--model', 'gpt-6.2-astra']), { brief: 'b.md', model: 'gpt-6.2-astra' });
});

const CLI_CWD = path.resolve('w', 'proj');

function cliIo(d: FakeDaemon | undefined, files: Record<string, string>, stdin = '') {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      readFile: async (p: string) => {
        if (!(p in files)) throw new Error(`ENOENT: ${p}`);
        return files[p];
      },
      readStdin: async () => stdin,
      out: (t: string) => out.push(t),
      err: (t: string) => err.push(t),
      cwd: CLI_CWD,
      spawnFn: d?.spawnFn,
    },
  };
}

test('the CLI reads the brief and schema files, prints the result as JSON and exits 0 on completion', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', '{"status":"DONE"}'));
  const c = cliIo(d, { 'brief.md': 'Implement it', 'schema.json': '{"type":"object"}' });
  const code = await runFromCli(['--brief', 'brief.md', '--output-schema', 'schema.json', '--cwd', 'sub', '--yolo', '--effort', 'medium', '--model', 'gpt-6.2-astra'], c.io);
  assert.equal(code, 0);
  assert.equal(d.calls('turn/start')[0].params.effort, 'medium');
  assert.equal(d.calls('turn/start')[0].params.model, 'gpt-6.2-astra');
  assert.equal(d.calls('thread/start')[0].params.cwd, path.join(CLI_CWD, 'sub'));
  assert.equal(d.calls('thread/start')[0].params.sandbox, 'danger-full-access');
  assert.equal('config' in d.calls('thread/start')[0].params, false);
  assert.equal(d.calls('turn/start')[0].params.input[0].text, 'Implement it');
  const printed = JSON.parse(c.out.join(''));
  assert.deepEqual(printed.result, { status: 'DONE' });
  assert.deepEqual(Object.keys(printed), ['threadId', 'turnId', 'status', 'error', 'result', 'finalText', 'approvals', 'durationMs', 'codex', 'turnEnded']);
  assert.ok(c.err.some((l) => l.startsWith('[codex run] turn turn-1 started')));
});

test('the CLI reads the brief from stdin with --brief - and exits 1 when the turn fails', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', null, 'failed', { message: 'boom' }));
  const c = cliIo(d, {}, 'From stdin');
  const code = await runFromCli(['--brief', '-'], c.io);
  assert.equal(code, 1);
  assert.equal(d.calls('turn/start')[0].params.input[0].text, 'From stdin');
  assert.equal(JSON.parse(c.out.join('')).status, 'failed');
});

test('the CLI exits 2 without contacting Codex when the input is unusable', async () => {
  for (const [argv, files] of [
    [['--timeout', '5'], {}],
    [['--brief', 'missing.md'], {}],
    [['--brief', 'empty.md'], { 'empty.md': '  \n' }],
    [['--brief', 'b.md', '--output-schema', 'bad.json'], { 'b.md': 'x', 'bad.json': '{' }],
  ] as Array<[string[], Record<string, string>]>) {
    const c = cliIo(undefined, files);
    assert.equal(await runFromCli(argv, c.io), 2, argv.join(' '));
    assert.equal(c.out.length, 0);
    assert.match(c.err.join(''), /^codex run: /);
  }
});

test('--help prints the usage, the result fields and exit codes to stdout and exits 0 without contacting Codex', async () => {
  for (const argv of [['--help'], ['-h'], ['--brief', 'missing.md', '--help'], ['--timeout', 'x', '-h']]) {
    const c = cliIo(undefined, {});
    assert.equal(await runFromCli(argv, c.io), 0, argv.join(' '));
    assert.equal(c.err.length, 0);
    const text = c.out.join('');
    for (const word of ['--brief', '--cwd', '--thread', '--name', '--output-schema', '--effort', '--model', '--approval-timeout', '--timeout', '--yolo',
      'threadId', 'status', 'finalText', 'result', 'approvals', 'completed', 'timedOut', 'EPERM']) {
      assert.ok(text.includes(word), `${argv.join(' ')}: missing ${word}`);
    }
  }
});

test('run arguments without a brief, with unknown flags or bad numbers are rejected', () => {
  assert.throws(() => parseRunArgs([]), /--brief/);
  assert.throws(() => parseRunArgs(['--brief', 'b', '--profile', 'x']), /--profile/);
  assert.throws(() => parseRunArgs(['--brief', 'b', '--timeout', 'soon']), /--timeout/);
  assert.throws(() => parseRunArgs(['--brief']), /--brief/);
});

test('cleanup failure preserves the original turn-start error', async () => {
  const d = await startDaemon();
  d.handle('turn/start', () => { throw new Error('thread is busy'); });
  let kill: (() => boolean) | undefined;
  const warnings: string[] = [];
  try {
    await assert.rejects(run(d, {
      spawnFn: (command, args) => {
        const child = d.spawnFn(command, args);
        const originalKill = child.kill.bind(child);
        kill = originalKill;
        child.kill = () => { throw new Error('cleanup rejected'); };
        return child;
      },
      progress: (line) => { warnings.push(line); },
    }), /thread is busy/);
    assert.equal(warnings.some((line) => line.includes('warning: Codex proxy cleanup failed: cleanup rejected')), true);
  } finally {
    kill?.();
  }
});

test('a flow write thread disables MCP and apps on start and resume and refuses an enabled server', async () => {
  const d = await startDaemon((dd) => finishTurn(dd, 'turn-1', 'ok'));
  mcpStatus(d, (name, call) => (call > 2 && name === 'obsidian' ? 'connected' : 'disabled'));
  assert.equal((await run(d, { yolo: true, mcpOff: true })).status, 'completed');
  assert.deepEqual(d.calls('thread/start')[0].params.config, MCP_OFF);
  await assert.rejects(run(d, { threadId: THREAD, yolo: true, mcpOff: true }), /MCP.*obsidian/);
  assert.deepEqual(d.calls('thread/resume')[0].params, {
    threadId: THREAD, sandbox: 'danger-full-access', approvalPolicy: 'never', config: MCP_OFF,
  });
  assert.equal(d.calls('turn/start').length, 1);
});

test('abort during a pending thread start ends setup without sending turn/start', async () => {
  const d = await startDaemon();
  d.handle('thread/start', () => new Promise(() => {}));
  const ac = new AbortController();
  const running = run(d, { yolo: true, signal: ac.signal });
  await until(() => d.calls('thread/start').length > 0);
  ac.abort();
  const result = await running;
  assert.equal(result.status, 'interrupted');
  assert.equal(result.turnEnded, true);
  assert.equal(d.calls('turn/start').length, 0);
});

const usage = (turnId: string, input: number, output: number, total: number) => ({
  threadId: THREAD, turnId, tokenUsage: { last: { inputTokens: input, outputTokens: output }, total: { outputTokens: total } },
});

test('a resumed thread tells the tokens of this turn only', async () => {
  const seen: unknown[] = [];
  const d = await startDaemon((dd) => {
    dd.notify('thread/tokenUsage/updated', usage('turn-0', 16315, 20, 117));
    dd.notify('thread/tokenUsage/updated', usage('turn-1', 16355, 42, 159));
    setTimeout(() => dd.notify('thread/tokenUsage/updated', usage('turn-1', 16548, 21, 180)), 10);
    finishTurn(dd, 'turn-1', 'done', 'completed', null, 30);
  });
  await run(d, { threadId: THREAD, onTokens: (t) => seen.push(t) });
  assert.deepEqual(seen, [{ context: 16355, output: 42 }, { context: 16548, output: 63 }]);
});
