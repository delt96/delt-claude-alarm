// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { remoteOps } from '../src/flow/remote.js';
import { setRepoGit } from '../src/flow/run-repos.js';
import { BRIEF_HEAD } from '../src/flow/steps.js';
import { linearDef } from './helpers/flow-engine-fixture.js';
import { CLAUDE_M, CODEX_M, REVIEWED, approvalOf, docOf, implementNode, jobNode, playMergeReviews, setupJob, solve } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

const NONE = { verdict: 'none', findings: 0 };
const PASSED = { verdict: 'pass', findings: 0 };
const TWICE = linearDef('twice', [
  implementNode(), { id: 'early', kind: 'review', roles: [{ ...CLAUDE_M }] },
  { id: 'last', kind: 'review', roles: [{ ...CODEX_M }], review: { more: [[{ ...CLAUDE_M }]] } },
  jobNode('test', false), { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } },
], [['approve', 'implement']]);

describe('what an AI task solved or changed is reviewed', { concurrency: 4 }, () => {
  test('a clean merge calls no reviewer', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    const { reviews } = playMergeReviews(fx);
    fx.teammate('be');
    const run = await fx.runTo('test', { job: () => { fx.merge('be'); } });
    approvalOf(run);
    assert.equal(reviews.length, 0);
    const { merges, review } = docOf(run, 'test').job!;
    assert.deepEqual(review, NONE);
    assert.deepEqual(merges, [{ repoId: 'be', conflicts: 0, merged: true }, { repoId: 'fe', conflicts: 0, merged: false }]);
  });

  test('a solved conflict is reviewed by the last review of the changes', async (t) => {
    const fx = setupJob(t, { defs: [TWICE] });
    const { reviews } = playMergeReviews(fx);
    fx.teammate('be', 'team.txt', 'not to be reviewed\n');
    const theirs = fx.teammate('be', 'be.txt', 'theirs\n');
    let ours = '';
    const run = await fx.runTo('test', { photos: [fx.attach()], job: () => {
      ours = fx.head('be');
      solve(fx, 'be');
    } });
    approvalOf(run);
    assert.deepEqual(reviews.map(({ ai, model, writes, job }) => [ai, model, writes, job]).sort(), [['claude', 'claude-m', false, undefined], ['codex', 'codex-m', false, undefined]]);
    const { merges, review } = docOf(run, 'test').job!;
    assert.deepEqual([merges[0], review], [{ repoId: 'be', conflicts: 1, merged: true }, PASSED]);

    const { brief, cwd } = reviews[0];
    assert.equal(cwd, run.worktree);
    assert.ok(brief.startsWith(BRIEF_HEAD.review));
    for (const part of [ours, theirs, 'merge main', '\n+both\n', '# 붙인 사진', '# 참여 저장소', '## 저장소: be', '<저장소 id>/경로']) assert.ok(brief.includes(part), part);
    for (const part of ['not to be reviewed', '## 저장소: fe']) assert.ok(!brief.includes(part), part);
  });

  test('a commit of its own is reviewed too', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'], defs: [REVIEWED] });
    const { reviews } = playMergeReviews(fx);
    fx.teammate('be');
    const run = await fx.runTo('test', { job: () => {
      fx.merge('be');
      fx.commit('be', 'extra.txt', 'extra line\n', 'fix the build');
    } });
    approvalOf(run);
    assert.equal(reviews.length, 1);
    assert.deepEqual([reviews[0].ai, reviews[0].cwd], ['codex', run.worktree]);
    assert.match(reviews[0].brief, /fix the build[^]*\n\+extra line\n/);
    assert.doesNotMatch(reviews[0].brief, /team\.txt|# 참여 저장소/);
    const { merges, review } = docOf(run, 'test').job!;
    assert.deepEqual([merges, review], [[{ repoId: 'be', conflicts: 0, merged: true }], PASSED]);
  });

  test('without a review before it, it goes on and says so', async (t) => {
    const fx = setupJob(t);
    const { reviews } = playMergeReviews(fx);
    fx.teammate('be', 'be.txt', 'theirs\n');
    const run = await fx.runTo('test', { job: () => { solve(fx, 'be'); } });
    approvalOf(run);
    assert.equal(reviews.length, 0);
    const doc = docOf(run, 'test');
    assert.deepEqual([doc.job!.review, doc.job!.merges[0].conflicts], [{ ...NONE, noReviewer: true }, 1]);
    assert.match(fx.readDoc(doc.file), /## 충돌 검토\n검토 안 함/);
  });

  test('a step that pushes calls no reviewer', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    const run = await fx.runTo('push', { job: () => {
      fx.commit('be', 'extra.txt');
      fx.pushAll();
    } });
    assert.equal(run.status, 'done');
    assert.equal(fx.agent.roles().filter((role) => role === 'review').length, 1);
    assert.deepEqual(docOf(run, 'push').job!.review, NONE);
  });

  test('with an unread remote the commits of others are told apart by the merges', async (t) => {
    let down = false;
    const fx = setupJob(t, { defs: [REVIEWED], remote: { readRemote: async (...args) => (down ? { ok: false, error: 'offline' } : remoteOps.readRemote(...args)) } });
    const { reviews } = playMergeReviews(fx);
    const clean = await fx.runTo('test', { job: () => {
      fx.teammate('be');
      fx.merge('be');
      fx.teammate('be', 'second.txt');
      fx.merge('be');
      down = true;
    } });
    approvalOf(clean);
    assert.equal(reviews.length, 0);

    down = false;
    approvalOf(await fx.runTo('test', { job: () => {
      fx.teammate('be', 'team.txt', 'not to be reviewed\n');
      fx.teammate('be', 'be.txt', 'theirs\n');
      solve(fx, 'be');
      down = true;
    } }));
    assert.equal(reviews.length, 1);
    assert.doesNotMatch(reviews[0].brief, /not to be reviewed/);
  });

  test('after a push the commits of others that are merged later are not taken for its own', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'], defs: [REVIEWED] });
    const { reviews } = playMergeReviews(fx);
    const run = await fx.runTo('test', { job: (_req, nth) => { if (nth === 1) fx.merge('be'); } });
    const { visit, artifactVersion } = approvalOf(run);
    fx.push('be');
    fx.store.update(run.id, (r) => setRepoGit(r, 'be', { pushed: fx.head('be') }));
    fx.teammate('be');
    await fx.engine.decide(run.id, { nodeId: 'approve', visit, artifactVersion, action: 'reject', comment: '고쳐라' });
    const again = await fx.goOn('test');
    approvalOf(again);
    assert.deepEqual([reviews.length, docOf(again, 'test').job!.review], [0, NONE]);
    assert.equal(docOf(again, 'test').job!.merges[0].merged, true);
  });

  test('a long change is handed over in a file, which is gone after the review', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED], changed: ['be', 'fe'] });
    const { reviews } = playMergeReviews(fx);
    const answer = fx.agent.script;
    let file = '';
    fx.agent.script = (req, role, index) => {
      if (role === 'review' && fx.run().current === 'test') {
        file = req.readDirs!.map((dir) => path.join(dir, 'be.diff')).find((at) => fs.existsSync(at))!;
        assert.ok(req.brief.includes(file));
        const text = fs.readFileSync(file, 'utf8');
        assert.ok(/\+line 19999\n[^]*the last commit[^]*\+the end$/.test(text), text.slice(-300));
      }
      return answer(req, role, index);
    };
    const run = await fx.runTo('test', { job: () => {
      fx.commit('be', 'long.txt', Array.from({ length: 20_000 }, (_, i) => `line ${i}\n`).join(''));
      fx.commit('be', 'last.txt', 'the end\n', 'the last commit');
      fx.commit('fe', 'short.txt', 'a short one\n');
    } });
    approvalOf(run);
    assert.equal(reviews.length, 1);
    assert.ok(reviews[0].brief.length < 60_000);
    assert.match(reviews[0].brief, /the last commit[^]*## 저장소: fe[^]*\+a short one\n/);
    assert.equal(fs.existsSync(path.dirname(file)), false);
    assert.equal(git(fx.wt('be'), 'status', '--porcelain'), '');
  });
});
