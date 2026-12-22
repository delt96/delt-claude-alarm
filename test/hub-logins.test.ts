// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveCommand } from '../src/codex/transport.js';
import type { Ai } from '../src/flow/types.js';
import { FeatureSettings } from '../src/hub/features.js';
import { cliProbe, loginCommands, readLogins, type LoginProbe } from '../src/hub/logins.js';
import type { LoginState, LoginStates } from '../src/shared/types.js';
import { deferred } from './helpers/flow-engine-fixture.js';
import { AUTH, REMOTE, featureHub, until } from './helpers/hub-features-fixture.js';

const PORT = 7945;
const LOGINS = '/api/settings/logins';
const EMAIL = 'someone@example.invalid';
const ALL: Record<Ai, string> = { claude: 'fake-claude', codex: 'fake-codex', gemini: 'fake-agy' };
const ARGS: Record<Ai, string[]> = {
  claude: ['auth', 'status'],
  codex: ['login', 'status'],
  gemini: ['login', '--status'],
};
const SIGNED_IN: LoginStates = { claude: 'in', codex: 'in', gemini: 'in' };

type Answer = Partial<Awaited<ReturnType<LoginProbe>>>;

const answer = (given: Answer) => ({ code: 0, stdout: '', stderr: '', ...given });

function tempDir(t: TestContext, name = 'logins-'): string {
  const dir = fs.mkdtempSync(path.join(os.homedir(), name));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }));
  return dir;
}

const cases: Array<[Ai, string, Answer, LoginState]> = [
  ['codex', 'exit 0', { stdout: 'Logged in using ChatGPT\n' }, 'in'],
  ['codex', 'not logged in on stderr', { code: 1, stderr: 'Not logged in\n' }, 'out'],
  ['codex', 'not logged in on stdout', { code: 1, stdout: 'Not logged in\n' }, 'out'],
  ['codex', 'another failure', { code: 1, stderr: 'Error loading configuration' }, 'unknown'],
  ['codex', 'a timeout', { code: null, stderr: 'Not logged in' }, 'unknown'],
  ['claude', 'loggedIn true', { stdout: '{ "loggedIn": true }' }, 'in'],
  ['claude', 'loggedIn false with exit 1', { code: 1, stdout: '{ "loggedIn": false }' }, 'out'],
  ['claude', 'text instead of JSON', { stdout: 'Logged in' }, 'unknown'],
  ['claude', 'JSON null', { stdout: 'null' }, 'unknown'],
  ['claude', 'loggedIn that is not a boolean', { stdout: '{ "loggedIn": "true" }' }, 'unknown'],
  ['claude', 'a timeout after the answer', { code: null, stdout: '{ "loggedIn": true }' }, 'unknown'],
  ['gemini', 'exit 0', {}, 'in'],
  ['gemini', 'exit 1', { code: 1 }, 'out'],
  ['gemini', 'exit 2 from an old version', { code: 2, stderr: 'flags provided but not defined: -status' }, 'unknown'],
  ['gemini', 'a timeout', { code: null }, 'unknown'],
];

for (const [ai, what, given, expected] of cases) {
  test(`${ai}: ${what} reads as ${expected}`, async () => {
    const calls: unknown[] = [];
    const states = await readLogins({ [ai]: ALL[ai] }, async (...call) => {
      calls.push(call);
      return answer(given);
    });
    assert.deepEqual(states, { claude: 'missing', codex: 'missing', gemini: 'missing', [ai]: expected });
    assert.deepEqual(calls, [[ALL[ai], ARGS[ai]]]);
  });
}

test('one probe that throws does not hide the others', async () => {
  const signedIn: LoginProbe = async () => answer({ stdout: '{ "loggedIn": true }' });
  for (const ai of Object.keys(ALL) as Ai[]) {
    const throwing: LoginProbe[] = [async () => { throw new Error('spawn failed'); }, () => { throw new Error('spawn failed'); }];
    for (const fail of throwing) {
      const states = await readLogins(ALL, (command, args) => (command === ALL[ai] ? fail : signedIn)(command, args));
      assert.deepEqual(states, { ...SIGNED_IN, [ai]: 'unknown' });
    }
  }
});

test('the default probe reports the exit code and both outputs, with stdin closed', async () => {
  const script = "process.stdin.resume().on('end', () => { console.log('out'); console.error('err'); process.exitCode = 3; })";
  const { code, stdout, stderr } = await cliProbe()(process.execPath, ['-e', script]);
  assert.deepEqual([code, stdout.trim(), stderr.trim()], [3, 'out', 'err']);
  await assert.rejects(cliProbe()(path.join(os.homedir(), 'nothing-here.exe'), []));
});

test('the default probe runs a .cmd shim in a folder with spaces', { skip: process.platform !== 'win32' }, async (t) => {
  const shim = path.join(tempDir(t, '로그인 확인 '), 'claude.cmd');
  fs.writeFileSync(shim, '@echo off\r\necho {"loggedIn":false,"args":"%*"}\r\nexit /b 1\r\n');
  const { code, stdout } = await cliProbe()(shim, ['auth', 'status']);
  assert.deepEqual([code, JSON.parse(stdout)], [1, { loggedIn: false, args: 'auth status' }]);
});

test('the default probe gives up on a command that hangs and ends it', async (t) => {
  const pidFile = path.join(tempDir(t), 'pid');
  const script = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const { code } = await cliProbe(3000)(process.execPath, ['-e', script]);
  assert.equal(code, null);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
});

test('the hub looks for codex.command first, then codex, and for claude on PATH', (t) => {
  const bin = tempDir(t);
  const exe = process.platform === 'win32' ? '.exe' : '';
  const put = (name: string) => {
    const file = path.join(bin, name + exe);
    fs.writeFileSync(file, '');
    return file;
  };
  const agy = path.join(bin, 'agy-elsewhere');
  const env = { PATH: bin, CLAUDE_ALARM_AGY_COMMAND: agy };
  const own = path.join(bin, `own-codex${exe}`);
  assert.deepEqual(loginCommands(own, env), {});
  const claude = put('claude');
  put('codex');
  fs.writeFileSync(agy, '');
  assert.deepEqual(loginCommands(own, env), { claude, codex: 'codex', gemini: agy });
  put('own-codex');
  assert.equal(loginCommands(own, env).codex, own);
});

test('claude is found where npm put it, as flows find it', { skip: process.platform !== 'win32' }, (t) => {
  const dir = tempDir(t);
  const env = { PATH: dir, APPDATA: dir, CLAUDE_ALARM_AGY_COMMAND: path.join(dir, 'no-agy.exe') };
  const shim = path.join(dir, 'npm', 'claude.cmd');
  fs.mkdirSync(path.dirname(shim));
  assert.deepEqual(loginCommands('codex', env), {});
  fs.writeFileSync(shim, '');
  assert.deepEqual(loginCommands('codex', env), { claude: shim });
  assert.equal(resolveCommand('claude', 'win32', env).file, shim);
});

test('two requests share one read', async (t) => {
  const fx = featureHub(t, PORT);
  const reads: Array<ReturnType<typeof deferred<LoginStates>>> = [];
  await fx.start({ features: { readLogins: () => {
    const read = deferred<LoginStates>();
    reads.push(read);
    return read.promise;
  } } });
  const handled = t.mock.method(FeatureSettings.prototype, 'handleHttp');
  const both = [fx.get(LOGINS), fx.get(LOGINS)];
  await until(() => handled.mock.callCount() === 2);
  assert.equal(reads.length, 1);
  reads[0].resolve(SIGNED_IN);
  for (const res of await Promise.all(both)) assert.deepEqual([res.status, res.json], [200, SIGNED_IN]);

  const later = fx.get(LOGINS);
  await until(() => reads.length === 2);
  reads[1].resolve({ ...SIGNED_IN, codex: 'out' });
  assert.deepEqual((await later).json, { ...SIGNED_IN, codex: 'out' });
});

test('the reply carries no account details', async (t) => {
  const fx = featureHub(t, PORT);
  const probe: LoginProbe = async (command) => {
    if (command === ALL.gemini) throw new Error(`Command failed for ${EMAIL}`);
    return answer({ stdout: JSON.stringify({ loggedIn: true, email: EMAIL }), stderr: EMAIL });
  };
  const printed: unknown[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    t.mock.method(console, method, (...args: unknown[]) => { printed.push(...args.map(String)); });
  }
  await fx.start({ features: { readLogins: () => readLogins(ALL, probe) } });
  const res = await fx.get(LOGINS);
  assert.deepEqual([res.status, res.json], [200, { claude: 'in', codex: 'in', gemini: 'unknown' }]);
  assert.equal(res.text.includes(EMAIL), false);
  assert.equal(printed.join('\n').includes(EMAIL), false);
});

test('logins are refused to a remote dashboard', async (t) => {
  const fx = featureHub(t, PORT);
  let reads = 0;
  await fx.start({ features: { readLogins: async () => {
    reads += 1;
    return SIGNED_IN;
  } } });
  for (const headers of [REMOTE, AUTH]) assert.equal((await fx.get(LOGINS, headers)).status, 403);
  assert.equal(reads, 0);
  assert.equal((await fx.post(LOGINS)).status, 404);
});
