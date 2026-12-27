import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearMcpFiles, folderTools, writeMcpFile } from '../src/flow/job-tools.js';

const server = (name: string) => ({ command: 'node', args: [`${name}.js`] });
const json = (value: unknown) => JSON.stringify(value);
const mcp = (mcpServers: Record<string, unknown>) => json({ mcpServers });

function folders(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-job-tools-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const parent = path.join(root, 'work');
  const be = path.join(parent, 'be');
  const fe = path.join(parent, 'fe');
  for (const dir of [home, be, fe]) fs.mkdirSync(dir, { recursive: true });
  const put = (dir: string, name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);
  const projects = (value: Record<string, unknown>) => put(home, '.claude.json', json({ mcpServers: { everywhere: server('user') }, projects: value }));
  return { home, parent, be, fe, put, projects };
}

test('for one name the nearer folder wins, in one folder ~/.claude.json, and between repositories the earlier one', (t) => {
  const { home, parent, be, fe, put, projects } = folders(t);
  const nearOne = server('near');
  const fromHome = server('home');
  put(parent, '.mcp.json', mcp({ obsidian: server('far') }));
  put(be, '.mcp.json', mcp({ obsidian: nearOne, notes: server('file') }));
  put(fe, '.mcp.json', mcp({ obsidian: server('fe'), notes: server('fe') }));
  projects({ [be]: { mcpServers: { notes: fromHome } }, [parent]: { mcpServers: { obsidian: server('far-home') } } });
  assert.deepEqual(folderTools([be, fe], { home }), { servers: { obsidian: nearOne, notes: fromHome }, guides: [], problems: [] });
  assert.deepEqual(folderTools([fe, be], { home }).servers, { obsidian: server('fe'), notes: server('fe') });
});

test('servers of a parent folder and of every repository are gathered', (t) => {
  const { home, parent, be, fe, put, projects } = folders(t);
  put(parent, '.mcp.json', mcp({ shared: server('shared') }));
  put(fe, '.mcp.json', mcp({ screens: server('screens') }));
  projects({ [parent]: { mcpServers: { private: server('private') } } });
  assert.deepEqual(folderTools([be, fe], { home }).servers, { shared: server('shared'), private: server('private'), screens: server('screens') });
});

test('guides run from the outer folder to the inner one, each named once', (t) => {
  const { home, parent, be, fe, put } = folders(t);
  put(parent, 'CLAUDE.local.md', 'outer');
  put(be, 'CLAUDE.md', 'be');
  assert.deepEqual(folderTools([be], { home }).guides, [path.join(parent, 'CLAUDE.local.md'), path.join(be, 'CLAUDE.md')]);
  put(fe, 'CLAUDE.md', 'fe');
  put(fe, 'CLAUDE.local.md', 'fe');
  assert.deepEqual(folderTools([be, fe], { home }).guides, [
    path.join(parent, 'CLAUDE.local.md'), path.join(be, 'CLAUDE.md'), path.join(fe, 'CLAUDE.md'), path.join(fe, 'CLAUDE.local.md'),
  ]);
});

test('claude-alarm is left out wherever it is found', (t) => {
  const { home, parent, be, put, projects } = folders(t);
  put(parent, '.mcp.json', mcp({ 'claude-alarm': server('alarm'), notes: server('notes') }));
  put(be, '.mcp.json', mcp({ 'claude-alarm': server('alarm') }));
  projects({ [be]: { mcpServers: { 'claude-alarm': server('alarm') } } });
  assert.deepEqual(folderTools([be], { home }).servers, { notes: server('notes') });
});

test('a server switched off for that folder is left out', (t) => {
  const { home, parent, be, fe, put, projects } = folders(t);
  put(parent, '.mcp.json', mcp({ obsidian: server('obsidian'), notes: server('notes') }));
  projects({ [be]: { disabledMcpjsonServers: ['obsidian'] } });
  assert.deepEqual(folderTools([be], { home }).servers, { notes: server('notes') });
  assert.deepEqual(folderTools([be, fe], { home }).servers, { notes: server('notes'), obsidian: server('obsidian') });
  projects({ [parent]: { disabledMcpjsonServers: ['obsidian'] }, [be]: { mcpServers: { notes: server('private') }, disabledMcpjsonServers: ['notes'] } });
  assert.deepEqual(folderTools([be], { home }).servers, { notes: server('private') });
});

test('a server switched off in a settings file is left out', (t) => {
  const { home, parent, be, fe, put } = folders(t);
  put(parent, '.mcp.json', mcp({ obsidian: server('obsidian'), notes: server('notes') }));
  const off = json({ disabledMcpjsonServers: ['obsidian'] });
  for (const [dir, name, others] of [
    [be, 'settings.local.json', true], [be, 'settings.json', true],
    [parent, 'settings.local.json', false], [parent, 'settings.json', false],
    [home, 'settings.json', false],
  ] as const) {
    const folder = path.join(dir, '.claude');
    fs.mkdirSync(folder, { recursive: true });
    put(folder, name, off);
    const where = path.join(folder, name);
    assert.deepEqual(folderTools([be], { home }), { servers: { notes: server('notes') }, guides: [], problems: [] }, where);
    assert.equal('obsidian' in folderTools([fe], { home }).servers, others, where);
    fs.rmSync(path.join(folder, name));
  }
});

test('a settings file switches off only .mcp.json servers', (t) => {
  const { home, be, put, projects } = folders(t);
  fs.mkdirSync(path.join(home, '.claude'));
  put(path.join(home, '.claude'), 'settings.json', json({ disabledMcpjsonServers: ['notes'] }));
  projects({ [be]: { mcpServers: { notes: server('private') } } });
  assert.deepEqual(folderTools([be], { home }).servers, { notes: server('private') });
});

test('disabledMcpServers of the folder switches off its own servers and those of .mcp.json', (t) => {
  const { home, parent, be, fe, put, projects } = folders(t);
  put(parent, '.mcp.json', mcp({ obsidian: server('obsidian'), notes: server('notes') }));
  projects({
    [be]: { mcpServers: { private: server('private') }, disabledMcpServers: ['private', 'obsidian', 'outer'] },
    [parent]: { mcpServers: { outer: server('outer') } },
  });
  assert.deepEqual(folderTools([be], { home }).servers, { notes: server('notes') });
  assert.deepEqual(folderTools([fe], { home }).servers, { outer: server('outer'), obsidian: server('obsidian'), notes: server('notes') });
});

test('a settings file that is not JSON is named', (t) => {
  const { home, be, put } = folders(t);
  put(be, '.mcp.json', mcp({ notes: server('notes') }));
  const files = [path.join(home, '.claude', 'settings.json'), path.join(be, '.claude', 'settings.local.json'), path.join(be, '.claude', 'settings.json')];
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ "token": "made-up-secret", ');
  }
  assert.deepEqual(folderTools([be], { home }), { servers: { notes: server('notes') }, guides: [], problems: files });
});

test('a file that cannot be accessed is named and the rest is still gathered', (t) => {
  const { home, parent, be, put } = folders(t);
  put(parent, 'CLAUDE.md', 'outer');
  put(parent, '.mcp.json', mcp({ hidden: server('hidden') }));
  put(be, 'CLAUDE.md', 'be');
  put(be, '.mcp.json', mcp({ notes: server('notes') }));
  const denied = new Map([[path.join(parent, 'CLAUDE.md'), 'EPERM'], [path.join(parent, '.mcp.json'), 'EACCES']]);
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', ((file: string, options: object) => {
    const code = denied.get(file);
    if (code) throw Object.assign(new Error(code), { code });
    return stat(file, options);
  }) as typeof fs.statSync);
  const found = folderTools([be], { home });
  assert.deepEqual(found.servers, { notes: server('notes') });
  assert.deepEqual(found.guides, [path.join(be, 'CLAUDE.md')]);
  assert.deepEqual(found.problems.sort(), [...denied.keys()].sort());
});

test('a file that is not JSON is skipped and named', (t) => {
  const { home, parent, be, fe, put } = folders(t);
  put(parent, '.mcp.json', '{ "token": "made-up-secret", ');
  put(be, '.mcp.json', mcp({ notes: server('notes') }));
  put(home, '.claude.json', 'made-up-secret');
  const found = folderTools([be, fe], { home });
  assert.deepEqual(found.servers, { notes: server('notes') });
  assert.deepEqual(found.problems, [path.join(home, '.claude.json'), path.join(parent, '.mcp.json')]);
});

test('a file with servers of another shape is named and its usable servers are kept', (t) => {
  const { home, parent, be, put } = folders(t);
  put(parent, '.mcp.json', json({ mcpServers: ['notes'] }));
  put(be, '.mcp.json', mcp({ broken: 'node', notes: server('notes') }));
  const found = folderTools([be], { home });
  assert.deepEqual(found.servers, { notes: server('notes') });
  assert.deepEqual(found.problems, [path.join(be, '.mcp.json'), path.join(parent, '.mcp.json')]);
});

test('folder keys match whatever the slashes and case on Windows', { skip: process.platform !== 'win32' }, (t) => {
  const { home, be, put, projects } = folders(t);
  put(be, '.mcp.json', mcp({ obsidian: server('obsidian') }));
  projects({
    [be.replaceAll('\\', '/').toUpperCase()]: { mcpServers: { notes: server('notes') } },
    [be.toLowerCase()]: { disabledMcpjsonServers: ['obsidian'] },
  });
  assert.deepEqual(folderTools([be], { home }).servers, { notes: server('notes') });
});

test('the MCP file holds the servers until it is removed', (t) => {
  const { home } = folders(t);
  const dir = path.join(home, 'flows', 'job-mcp');
  assert.equal(writeMcpFile(dir, 'run-1', {}), null);
  assert.equal(fs.existsSync(dir), false);
  const first = writeMcpFile(dir, 'run-1', { notes: server('notes') })!;
  const second = writeMcpFile(dir, 'run-1', { notes: server('notes') })!;
  assert.notEqual(first.file, second.file);
  assert.equal(path.dirname(first.file), dir);
  assert.match(path.basename(first.file), /^run-1-.+\.json$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(first.file, 'utf8')), { mcpServers: { notes: server('notes') } });
  if (process.platform !== 'win32') assert.equal(fs.statSync(first.file).mode & 0o777, 0o600);
  first.remove();
  first.remove();
  assert.deepEqual(fs.readdirSync(dir), [path.basename(second.file)]);
});

test('leftover files of a dead hub are cleared', (t) => {
  const { home } = folders(t);
  const dir = path.join(home, 'flows', 'job-mcp');
  clearMcpFiles(dir);
  writeMcpFile(dir, 'run-1', { notes: server('notes') });
  writeMcpFile(dir, 'run-2', { notes: server('notes') });
  clearMcpFiles(dir);
  assert.deepEqual(fs.readdirSync(dir), []);
});
