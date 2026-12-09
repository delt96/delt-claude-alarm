import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyFiles, hookCommand, installAgy, uninstallAgy, type AgyLaunch } from '../src/agy/install.js';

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
