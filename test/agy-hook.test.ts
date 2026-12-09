import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runAgyHook, type HookIo } from '../src/agy/hook.js';

function fakeIo(stdin: string | Error, answers: unknown[] = [{ ok: true }], env: NodeJS.ProcessEnv = {}, pid: number | null = 4242) {
  const calls: string[] = [];
  const posts: any[] = [];
  const writes: string[] = [];
  let lookups = 0;
  const io: HookIo = {
    readStdin: async () => { if (stdin instanceof Error) throw stdin; return stdin; },
    write: (text) => { calls.push('write'); writes.push(text); },
    post: async (body) => { calls.push('post'); posts.push(body); return answers[posts.length - 1]; },
    findAgyPid: async () => { lookups++; return pid ?? undefined; },
    env,
  };
  return { io, calls, posts, writes, lookups: () => lookups };
}

const input = (o: object) => JSON.stringify(o);

test('{} comes before any post', async () => {
  const f = fakeIo(input({ hookEventName: 'PreInvocation', conversationId: 'c1' }));
  await runAgyHook(f.io);
  assert.deepEqual(f.writes, ['{}']);
  assert.deepEqual(f.calls, ['write', 'post']);
});

test('a bound conversation posts once', async () => {
  const f = fakeIo(input({ hookEventName: 'PreInvocation', conversationId: 'c1', cwd: 'C:\\w', lastUserInput: 'secret' }));
  await runAgyHook(f.io);
  assert.deepEqual(f.posts, [{ event: 'PreInvocation', conversationId: 'c1', cwd: 'C:\\w' }]);
  assert.equal(f.lookups(), 0);
});

test('needPid triggers one lookup and a second post', async () => {
  const f = fakeIo(input({ hookEventName: 'PreInvocation', conversationId: 'c1' }), [{ needPid: true }, { ok: true }]);
  await runAgyHook(f.io);
  assert.equal(f.lookups(), 1);
  assert.equal(f.posts.length, 2);
  assert.equal(f.posts[1].agyPid, 4242);
});

test('needPid without a found PID posts once', async () => {
  const f = fakeIo(input({ hookEventName: 'PreInvocation', conversationId: 'c1' }), [{ needPid: true }], {}, null);
  await runAgyHook(f.io);
  assert.equal(f.posts.length, 1);
});

test('Stop carries fullyIdle and error', async () => {
  const f = fakeIo(input({ hookEventName: 'Stop', conversationId: 'c1', fullyIdle: true, error: 'x' }));
  await runAgyHook(f.io);
  assert.equal(f.posts[0].fullyIdle, true);
  assert.equal(f.posts[0].error, 'x');
});

test('other events are not posted', async () => {
  const f = fakeIo(input({ hookEventName: 'PreToolUse', conversationId: 'c1' }));
  await runAgyHook(f.io);
  assert.deepEqual(f.writes, ['{}']);
  assert.equal(f.posts.length, 0);
});

test('the env conversation id is used when the input has none', async () => {
  const f = fakeIo(input({ hookEventName: 'SessionStart' }), [{ ok: true }], { ANTIGRAVITY_CONVERSATION_ID: 'envc' });
  await runAgyHook(f.io);
  assert.equal(f.posts[0].conversationId, 'envc');
});

test('bad or missing stdin still prints {}', async () => {
  for (const stdin of ['', 'nope', new Error('boom')]) {
    const f = fakeIo(stdin);
    await runAgyHook(f.io);
    assert.deepEqual(f.writes, ['{}']);
    assert.equal(f.posts.length, 0);
  }
});

test('a failing post does not throw', async () => {
  const f = fakeIo(input({ hookEventName: 'PreInvocation', conversationId: 'c1' }));
  f.io.post = async () => { throw new Error('down'); };
  await runAgyHook(f.io);
  assert.deepEqual(f.writes, ['{}']);
});

function runMain(stdin: string | null, limitMs: number, home?: string) {
  return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/agy/hook-main.ts'], {
      env: { ...process.env, ...(home ? { HOME: home, USERPROFILE: home } : {}), CLAUDE_ALARM_HUB_PORT: '7978', CLAUDE_ALARM_HUB_HOST: '127.0.0.1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill(); reject(new Error('hook did not exit in time')); }, limitMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, code }); });
    if (stdin !== null) child.stdin.write(stdin);
    if (stdin !== null) child.stdin.end();
  });
}

test('prints {} and exits 0 when the hub is unreachable', async () => {
  const r = await runMain('{"hookEventName":"PreInvocation","conversationId":"c1"}', 5000);
  assert.equal(r.stdout, '{}');
  assert.equal(r.stderr, '');
  assert.equal(r.code, 0);
});

test('a stdin that never closes still ends before the hard limit', async () => {
  const r = await runMain(null, 10000);
  assert.equal(r.stdout, '{}');
  assert.equal(r.code, 0);
});

test('the hook never writes the hub config', async () => {
  const body = '{"hookEventName":"PreInvocation","conversationId":"c1"}';
  const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-home-'));
  await runMain(body, 5000, missing);
  assert.equal(fs.existsSync(path.join(missing, '.claude-alarm')), false);

  for (const content of ['{ not json', '{"hub":{"port":7978},"telegram":{"botToken":"keep"}}']) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-home-'));
    fs.mkdirSync(path.join(home, '.claude-alarm'));
    const file = path.join(home, '.claude-alarm', 'config.json');
    fs.writeFileSync(file, content);
    const r = await runMain(body, 5000, home);
    assert.equal(r.stdout, '{}');
    assert.equal(fs.readFileSync(file, 'utf8'), content);
  }
});
