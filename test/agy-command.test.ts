import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyCommand, findAgy } from '../src/agy/command.js';

function wingetHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-command-'));
}

function touch(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

test('agyCommand prefers CLAUDE_ALARM_AGY_COMMAND', () => {
  assert.equal(agyCommand({ CLAUDE_ALARM_AGY_COMMAND: 'C:/x/agy.exe', PATH: '' }, 'win32'), 'C:/x/agy.exe');
});

test('agyCommand finds agy on PATH first', () => {
  const home = wingetHome();
  const onPath = touch(path.join(home, 'bin', 'agy.exe'));
  touch(path.join(home, 'Microsoft', 'WinGet', 'Links', 'agy.exe'));
  assert.equal(agyCommand({ PATH: path.join(home, 'bin'), LOCALAPPDATA: home }, 'win32'), onPath);
});

test('agyCommand falls back to the winget Links shim', () => {
  const home = wingetHome();
  const link = touch(path.join(home, 'Microsoft', 'WinGet', 'Links', 'agy.exe'));
  assert.equal(agyCommand({ PATH: '', LOCALAPPDATA: home }, 'win32'), link);
});

test('agyCommand finds agy in the winget package folder when PATH is older than the install', () => {
  const home = wingetHome();
  touch(path.join(home, 'Microsoft', 'WinGet', 'Packages', 'Other.Tool_Microsoft.Winget.Source_8wekyb3d8bbwe', 'agy.exe'));
  const pkg = touch(path.join(home, 'Microsoft', 'WinGet', 'Packages', 'Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe', 'agy.exe'));
  assert.equal(agyCommand({ PATH: '', LOCALAPPDATA: home }, 'win32'), pkg);
});

test('agyCommand returns plain agy when nothing is found', () => {
  const home = wingetHome();
  fs.mkdirSync(path.join(home, 'Microsoft', 'WinGet', 'Packages', 'Google.AntigravityCLI_x'), { recursive: true });
  assert.equal(agyCommand({ PATH: '', LOCALAPPDATA: home }, 'win32'), 'agy');
  assert.equal(agyCommand({ PATH: '', LOCALAPPDATA: path.join(home, 'missing') }, 'win32'), 'agy');
  assert.equal(agyCommand({ PATH: '', LOCALAPPDATA: home }, 'linux'), 'agy');
});

test('findAgy tells an installed agy from a missing one', () => {
  const home = wingetHome();
  assert.equal(findAgy({ PATH: path.join(home, 'bin'), LOCALAPPDATA: home }, 'win32'), undefined);
  const link = touch(path.join(home, 'Microsoft', 'WinGet', 'Links', 'agy.exe'));
  assert.equal(findAgy({ PATH: path.join(home, 'bin'), LOCALAPPDATA: home }, 'win32'), link);
  const onPath = touch(path.join(home, 'bin', 'agy.exe'));
  assert.equal(findAgy({ PATH: path.join(home, 'bin'), LOCALAPPDATA: home }, 'win32'), onPath);
});

test('findAgy looks nowhere else when CLAUDE_ALARM_AGY_COMMAND names a missing file', () => {
  const home = wingetHome();
  const named = path.join(home, 'named', 'agy.exe');
  touch(path.join(home, 'bin', 'agy.exe'));
  const env = { CLAUDE_ALARM_AGY_COMMAND: named, PATH: path.join(home, 'bin'), LOCALAPPDATA: home };
  assert.equal(findAgy(env, 'win32'), undefined);
  assert.equal(agyCommand(env, 'win32'), named);
  touch(named);
  assert.equal(findAgy(env, 'win32'), named);
});
