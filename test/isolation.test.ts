// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_DIR } from '../src/shared/constants.js';

test('tests never use the real ~/.claude-alarm', () => {
  assert.ok(CONFIG_DIR.startsWith(path.join(os.tmpdir(), 'claude-alarm-test-home-')), CONFIG_DIR);
});

test('temp folders a test process makes are gone when it ends', () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-'));
  const { CLAUDE_ALARM_TEST_TEMP: _owned, ...env } = process.env;
  const script = `
    import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'left-'));
    fs.writeFileSync(path.join(dir, 'file'), 'x');
    fs.symlinkSync(process.env.KEEP, path.join(dir, 'link'), 'junction');
    console.log(dir);`;
  const keep = path.join(outer, 'keep');
  const temp = path.join(outer, 'temp');
  fs.mkdirSync(keep);
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(keep, 'kept'), 'x');
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--import', './test/isolate-home.ts', '--input-type=module', '-e', script], {
    env: { ...env, TEMP: temp, TMP: temp, TMPDIR: temp, KEEP: keep }, encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.trim().startsWith(temp), run.stdout);
  // tsx keeps its own compile cache in the temp folder.
  assert.deepEqual(fs.readdirSync(temp).filter((name) => !name.startsWith('tsx-')), []);
  assert.deepEqual(fs.readdirSync(keep), ['kept'], 'a linked folder keeps its files');
});
