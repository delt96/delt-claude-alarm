import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readPackageVersion, versionCommand } from '../src/cli.js';

const projectVersion: string = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const invalidVersionPreload = './test/fixtures/invalid-package-version.mjs';
const usage = 'Usage: claude-alarm [--version | -v | version]';

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-version-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(args: string[], pkgPath?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const status = versionCommand(args, { pkgPath, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { status, out, err };
}

test('the version is read from the package.json of the project', () => {
  assert.equal(readPackageVersion(), projectVersion);
  assert.deepEqual(run([]), { status: 0, out: [projectVersion], err: [] });
});

test('SemVer versions are returned as written', (t) => {
  const pkgPath = path.join(tempDir(t), 'package.json');
  for (const version of ['1.28.0', '1.28.0-beta.1', '1.28.0+build.1', '1.28.0-rc.1+20261228']) {
    fs.writeFileSync(pkgPath, JSON.stringify({ version }));
    assert.equal(readPackageVersion(pkgPath), version);
    assert.deepEqual(run([], pkgPath), { status: 0, out: [version], err: [] });
  }
});

test('a package.json without a valid version is an error', (t) => {
  const pkgPath = path.join(tempDir(t), 'package.json');
  const rejected = (file: string, label: string) => {
    assert.throws(() => readPackageVersion(file), Error, label);
    const { status, out, err } = run([], file);
    assert.equal(status, 1, label);
    assert.deepEqual(out, [], label);
    assert.match(err.join('\n'), /^Unable to read the version: /, label);
  };

  rejected(path.join(path.dirname(pkgPath), 'missing.json'), 'missing file');
  const versions = [
    1, '', '   ', 'invalid', 'v1.28.0', '01.28.0', '1.28', '1.28.0\nextra', '1.28.0\n', ' 1.28.0 ',
  ];
  for (const text of ['{"version":', 'null', '{}', ...versions.map((version) => JSON.stringify({ version }))]) {
    fs.writeFileSync(pkgPath, text);
    rejected(pkgPath, text);
  }
});

test('extra arguments print the usage and no version', () => {
  for (const args of [['foo'], ['--help']]) {
    assert.deepEqual(run(args), { status: 1, out: [], err: [usage] });
  }
});

// The CLI swallows failures of its config reads and update check, so a call shows only if it leaves a mark.
const recorder = (configFile: string) => `import fs from 'node:fs';
import path from 'node:path';
const configFile = ${JSON.stringify(configFile)};
const read = fs.readFileSync;
fs.readFileSync = (file, ...rest) => {
  if (typeof file === 'string' && path.relative(configFile, file) === '') fs.writeSync(2, 'CONFIG_READ\\n');
  return read(file, ...rest);
};
globalThis.fetch = async () => {
  fs.writeSync(2, 'FETCH_CALLED\\n');
  throw new Error('fetch is blocked in this test');
};`;

function cliProcess(t: TestContext) {
  const home = tempDir(t);
  const configDir = path.join(home, '.claude-alarm');
  const configFile = path.join(configDir, 'config.json');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) {
    if (/^CLAUDE_ALARM_HUB_(HOST|PORT|TOKEN)$/i.test(key)) delete env[key];
  }
  return {
    configDir, configFile,
    recorder: `data:text/javascript,${encodeURIComponent(recorder(configFile))}`,
    breakConfig() {
      const bytes = Buffer.from('{"hub":{"port":7988,', 'utf8');
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(configFile, bytes);
      return bytes;
    },
    run(args: string[], preload?: string) {
      const result = spawnSync(process.execPath, [
        '--import', 'tsx', ...(preload ? ['--import', preload] : []), 'src/cli.ts', ...args,
      ], { env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
      assert.ifError(result.error);
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
}

const printed = { status: 0, stdout: `${projectVersion}\n`, stderr: '' };

test('each version command prints one line without touching the config or the network', (t) => {
  const cli = cliProcess(t);
  for (const command of ['--version', '-v', 'version']) {
    assert.deepEqual(cli.run([command], cli.recorder), printed, command);
    assert.equal(fs.existsSync(cli.configDir), false, `${command} created the config directory`);
  }
});

test('a broken config.json neither stops the version command nor is rewritten', (t) => {
  const cli = cliProcess(t);
  const bytes = cli.breakConfig();
  assert.deepEqual(cli.run(['--version'], cli.recorder), printed);
  assert.deepEqual(fs.readFileSync(cli.configFile), bytes);
});

test('the recorder sees the config read and the fetch of a command that makes them', (t) => {
  const cli = cliProcess(t);
  cli.breakConfig();
  const { stderr } = cli.run(['workflows'], cli.recorder);
  assert.match(stderr, /CONFIG_READ/);
  assert.match(stderr, /FETCH_CALLED/);
});

test('an invalid version in the package.json fails the CLI without any output', (t) => {
  const { status, stdout, stderr } = cliProcess(t).run(['--version'], invalidVersionPreload);
  assert.equal(status, 1, stderr);
  assert.equal(stdout, '');
  assert.match(stderr, /Unable to read the version/);
  assert.match(stderr, /has no valid version: "invalid"/);
});

test('the CLI refuses arguments after a version command', (t) => {
  const cli = cliProcess(t);
  for (const command of ['--version', '-v', 'version']) {
    assert.deepEqual(cli.run([command, 'extra']), { status: 1, stdout: '', stderr: `${usage}\n` }, command);
  }
});

test('the help lists the version command', (t) => {
  const cli = cliProcess(t);
  for (const command of ['help', '--help', '-h']) {
    const { status, stdout, stderr } = cli.run([command]);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /claude-alarm --version/, command);
  }
});
