// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { rejectsWith } from './helpers/flow-engine-fixture.js';
import { jobDocOf, setupJob } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';
import { refusingServer } from './helpers/flow-remote-fixture.js';

const TOKEN = 'ghp_secret0';
const filesIn = (folder: string): string[] => fs.readdirSync(folder, { withFileTypes: true, recursive: true })
  .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));

describe('a token in the URL of a remote', { concurrency: 2 }, () => {
  test('it is in no document, run file, preview or brief when the server refuses it', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'] });
    const { host } = await refusingServer(t);
    git(fx.paths.be, 'config', 'credential.helper', '');
    git(fx.paths.be, 'remote', 'set-url', 'origin', `http://${TOKEN}@${host}/x.git`);
    await fx.runTo('test');
    const preview = JSON.stringify(await fx.preview());
    assert.match(jobDocOf(fx, fx.run()), /## 확인하지 못한 원격/);
    fx.acts.push = () => ({ status: 'stopped', reason: '원격에 닿지 않음' });
    await fx.goOn('push');
    await fx.decide('push', 'job_answer', { comment: '다시' });
    await fx.stopped();
    await fx.resolve('push', 'skip');
    const run = await fx.goOn('push');
    assert.equal(run.status, 'done');
    const briefs = fx.jobCalls().map(({ brief }) => brief);
    assert.equal(briefs.length, 3);
    // What Git said is still there to read.
    for (const text of [preview, briefs[2], JSON.stringify(run)]) assert.ok(text.includes(host), text);
    const files = run.artifacts.map(({ file }) => file);
    assert.ok(files.length >= 2);
    for (const text of [preview, JSON.stringify(run), ...briefs, ...files.map((file) => fs.readFileSync(file, 'utf8'))]) assert.equal(text.includes(TOKEN), false, text);
    const kept = filesIn(fx.root).filter((file) => !/[\\/](?:\.git|be)[\\/]/.test(file) && fs.readFileSync(file, 'utf8').includes(TOKEN));
    assert.deepEqual(kept, []);
  });

  test('a branch that follows a URL does not start, and the refusal does not show it', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'] });
    git(fx.paths.be, 'config', 'branch.main.remote', `https://${TOKEN}@example.invalid/x.git`);
    const error = await rejectsWith(fx.start({ defId: 'finish' }), 'bad_request', /저장소 be: .*git remote/);
    assert.doesNotMatch(error.message, /ghp_|example/);
    assert.deepEqual(fx.store.list(), []);
  });
});
