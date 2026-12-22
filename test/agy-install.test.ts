import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyFailure, agyFiles, agyLaunch, agySetup, hookCommand, installAgy, uninstallAgy, type AgyLaunch } from '../src/agy/install.js';

const launch: AgyLaunch = {
  node: 'C:\\Program Files\\nodejs\\node.exe',
  cli: 'C:\\npm\\claude-alarm\\dist\\cli.js',
  hook: 'C:\\npm\\claude-alarm\\dist\\agy\\hook.js',
};

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-install-'));
  return { home, files: agyFiles(home) };
}
const write = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
};
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const entry = { type: 'command', command: hookCommand(launch), timeout: 10 };

test('install writes the server, the three hooks and the allow rule', () => {
  const { files } = setup();
  const result = installAgy(files, launch);
  assert.deepEqual(result, { ok: true, changed: [files.mcpConfig, files.hooks, files.settings] });
  assert.deepEqual(read(files.mcpConfig), { mcpServers: { 'claude-alarm': { command: launch.node, args: [launch.cli, 'serve', '--agent', 'agy'] } } });
  assert.deepEqual(read(files.hooks), { 'claude-alarm': { SessionStart: [entry], PreInvocation: [entry], Stop: [entry] } });
  assert.deepEqual(read(files.settings), { permissions: { allow: ['mcp(claude-alarm/*)'] } });
  assert.equal(entry.command, '"C:\\Program Files\\nodejs\\node.exe" "C:\\npm\\claude-alarm\\dist\\agy\\hook.js"');
});

const other = () => ({
  mcp: { mcpServers: { other: { command: 'x', args: [] } } },
  hooks: { mine: { PreToolUse: [{ type: 'command', command: 'y' }] } },
  settings: { permissions: { deny: ['run(rm *)'], allow: ['read_file(*)'] }, trustedWorkspaces: ['C:\\Users\\me'] },
});

test('install keeps everything that is not ours', () => {
  const { files } = setup();
  const o = other();
  write(files.mcpConfig, o.mcp);
  write(files.hooks, o.hooks);
  write(files.settings, o.settings);
  installAgy(files, launch);
  const mcp = read(files.mcpConfig);
  assert.deepEqual(mcp.mcpServers.other, o.mcp.mcpServers.other);
  assert.ok(mcp.mcpServers['claude-alarm']);
  const hooks = read(files.hooks);
  assert.deepEqual(hooks.mine, o.hooks.mine);
  assert.ok(hooks['claude-alarm']);
  const settings = read(files.settings);
  assert.deepEqual(settings.permissions.deny, ['run(rm *)']);
  assert.deepEqual(settings.permissions.allow, ['read_file(*)', 'mcp(claude-alarm/*)']);
  assert.deepEqual(settings.trustedWorkspaces, ['C:\\Users\\me']);
});

test('an empty or BOM file counts as {}', () => {
  const { files } = setup();
  write(files.mcpConfig, '');
  fs.mkdirSync(path.dirname(files.hooks), { recursive: true });
  fs.writeFileSync(files.hooks, Buffer.from([0xef, 0xbb, 0xbf, 0x20]));
  const result = installAgy(files, launch);
  assert.equal(result.ok, true);
  assert.ok(read(files.mcpConfig).mcpServers['claude-alarm']);
  assert.ok(read(files.hooks)['claude-alarm']);
});

test('a broken file stops install and writes nothing', () => {
  const { files } = setup();
  write(files.hooks, '{nope');
  const result = installAgy(files, launch);
  assert.deepEqual(result, { ok: false, reason: 'bad-json', file: files.hooks });
  assert.equal(fs.existsSync(files.mcpConfig), false);
  assert.equal(fs.existsSync(files.settings), false);
  assert.equal(fs.readFileSync(files.hooks, 'utf8'), '{nope');
  assert.equal(fs.existsSync(`${files.hooks}.bak`), false);
});

test('a second install changes nothing', () => {
  const { files } = setup();
  installAgy(files, launch);
  const old = new Date(2020, 0, 1);
  for (const f of [files.mcpConfig, files.hooks, files.settings]) fs.utimesSync(f, old, old);
  const again = installAgy(files, launch);
  assert.deepEqual(again, { ok: true, changed: [] });
  for (const f of [files.mcpConfig, files.hooks, files.settings]) assert.equal(fs.statSync(f).mtimeMs, old.getTime());
  assert.equal(fs.existsSync(`${files.mcpConfig}.bak`), false);
});

test('install from npx is refused', () => {
  const { files } = setup();
  const result = installAgy(files, { ...launch, cli: 'C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\claude-alarm\\dist\\cli.js' });
  assert.deepEqual(result, { ok: false, reason: 'npx' });
  assert.equal(fs.existsSync(files.mcpConfig), false);
});

test('install keeps a .bak of each file it changed', () => {
  const { files } = setup();
  const o = other();
  write(files.mcpConfig, o.mcp);
  write(files.hooks, o.hooks);
  write(files.settings, o.settings);
  installAgy(files, launch);
  assert.deepEqual(read(`${files.mcpConfig}.bak`), o.mcp);
  assert.deepEqual(read(`${files.hooks}.bak`), o.hooks);
  assert.deepEqual(read(`${files.settings}.bak`), o.settings);
});

test('uninstall removes only ours', () => {
  const { files } = setup();
  const o = other();
  write(files.mcpConfig, o.mcp);
  write(files.hooks, o.hooks);
  write(files.settings, o.settings);
  installAgy(files, launch);
  const result = uninstallAgy(files);
  assert.deepEqual(result, { ok: true, changed: [files.mcpConfig, files.hooks, files.settings] });
  assert.deepEqual(read(files.mcpConfig), o.mcp);
  assert.deepEqual(read(files.hooks), o.hooks);
  assert.deepEqual(read(files.settings), o.settings);
});

test('uninstall on clean files changes nothing, and drops what it leaves empty', () => {
  const { files } = setup();
  write(files.mcpConfig, { mcpServers: { other: {} } });
  assert.deepEqual(uninstallAgy(files), { ok: true, changed: [] });
  fs.rmSync(files.mcpConfig);
  installAgy(files, launch);
  uninstallAgy(files);
  assert.deepEqual(read(files.mcpConfig), {});
  assert.deepEqual(read(files.hooks), {});
  assert.deepEqual(read(files.settings), {});
});

test('the setup is on only while every piece is there', () => {
  const { files } = setup();
  assert.deepEqual(agySetup(files), { state: 'off' });
  installAgy(files, launch);
  assert.deepEqual(agySetup(files), { state: 'on' });

  const breakOne: Array<[string, (doc: any) => void]> = [
    [files.mcpConfig, (doc) => { delete doc.mcpServers['claude-alarm']; }],
    ...['SessionStart', 'PreInvocation', 'Stop'].map((event): [string, (doc: any) => void] => [files.hooks, (doc) => { delete doc['claude-alarm'][event]; }]),
    [files.hooks, (doc) => { doc['claude-alarm'].Stop = []; }],
    [files.settings, (doc) => { doc.permissions.allow = ['read_file(*)']; }],
  ];
  for (const [file, change] of breakOne) {
    const doc = read(file);
    change(doc);
    write(file, doc);
    assert.deepEqual(agySetup(files), { state: 'partial' }, String(change));
    installAgy(files, launch);
    assert.deepEqual(agySetup(files), { state: 'on' });
  }
  uninstallAgy(files);
  assert.deepEqual(agySetup(files), { state: 'off' });
});

test('entries of other tools do not count as set up', () => {
  const { files } = setup();
  const o = other();
  write(files.mcpConfig, o.mcp);
  write(files.hooks, o.hooks);
  write(files.settings, o.settings);
  assert.deepEqual(agySetup(files), { state: 'off' });
  write(files.mcpConfig, { mcpServers: [] });
  write(files.hooks, { 'claude-alarm': 'x' });
  write(files.settings, { permissions: { allow: 'mcp(claude-alarm/*)' } });
  assert.deepEqual(agySetup(files), { state: 'off' });
});

test('a file that is broken or cannot be opened is named and stops every change', () => {
  const broken = setup().files;
  installAgy(broken, launch);
  write(broken.settings, '{nope');
  assert.deepEqual(agySetup(broken), { state: 'unreadable', file: broken.settings });

  const folder = setup().files;
  fs.mkdirSync(folder.hooks, { recursive: true });
  assert.deepEqual(agySetup(folder), { state: 'unreadable', file: folder.hooks });
  for (const result of [installAgy(folder, launch), uninstallAgy(folder)]) {
    assert.deepEqual(result, { ok: false, reason: 'bad-json', file: folder.hooks });
  }
  assert.equal(fs.existsSync(folder.mcpConfig), false);
});

test('a refusal is explained in the words of the CLI', () => {
  assert.equal(agyFailure({ ok: false, reason: 'npx' }), 'Install claude-alarm globally first (npm i -g @delt/claude-alarm); an npx copy can move.');
  assert.equal(agyFailure({ ok: false, reason: 'bad-json', file: 'C:/x/hooks.json' }), 'C:/x/hooks.json is not valid JSON; nothing was changed.');
});

test('the build files are found from the hub and from the CLI', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-launch-'));
  const dist = path.join(root, 'dist');
  const expected = { node: process.execPath, cli: path.join(dist, 'cli.js'), hook: path.join(dist, 'agy', 'hook.js') };
  fs.mkdirSync(path.join(dist, 'hub'), { recursive: true });
  fs.writeFileSync(expected.cli, '');
  assert.equal(agyLaunch(path.join(dist, 'hub')), undefined);
  assert.equal(agyLaunch(dist), undefined);
  write(expected.hook, '');
  assert.deepEqual(agyLaunch(path.join(dist, 'hub')), expected);
  assert.deepEqual(agyLaunch(dist), expected);
  fs.rmSync(expected.cli);
  assert.equal(agyLaunch(dist), undefined);
});
