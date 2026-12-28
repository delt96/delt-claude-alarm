// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { FlowRun, Pause } from '../src/flow/types.js';
import { approvalOf, elsewhere, setupJob } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

function changeOf(run: FlowRun, nodeId: string): Extract<Pause, { kind: 'repo_changed' }> {
  const { pause } = run.steps[nodeId];
  assert.ok(pause?.kind === 'repo_changed', JSON.stringify(run.steps[nodeId]));
  return pause;
}

describe('the branch of a source folder', { concurrency: 4 }, () => {
  for (const repoIds of [['be', 'fe'], ['be']]) {
    test(`another one stops the step, and is taken as it is when a person goes on (${repoIds.length})`, async (t) => {
      const fx = setupJob(t, { repoIds });
      await fx.runTo('test', { job: (_req, nth) => {
        if (nth === 0) {
          elsewhere(fx.paths.be);
          return { status: 'stopped', reason: '계속할까요?' };
        }
        git(fx.paths.be, 'checkout', '-q', '--detach');
        return undefined;
      } });
      const first = changeOf(fx.run(), 'test');
      assert.deepEqual(first.branches, [{ repoId: 'be', from: 'main', to: 'elsewhere' }]);
      assert.deepEqual(first.repos, repoIds.length > 1 ? [{ repoId: 'be', repoPath: fx.paths.be }] : undefined);
      await fx.decide('test', 'continue');
      await fx.stopped();
      assert.equal(fx.run().steps.test.pause!.kind, 'job');
      await fx.decide('test', 'job_answer', { comment: '계속' });
      assert.deepEqual(changeOf(await fx.stopped(), 'test').branches, [{ repoId: 'be', from: 'elsewhere', to: null }]);
      await fx.decide('test', 'continue');
      approvalOf(await fx.goOn('test'));
      assert.equal(fx.jobCalls().length, 2);
    });
  }

  test('a file that has changed there says nothing of branches', async (t) => {
    const fx = setupJob(t);
    await fx.runTo('push', { job: () => {
      fx.pushAll();
      git(fx.paths.fe, 'commit', '-q', '--allow-empty', '-m', 'by the AI');
    } });
    const { branches, repos } = changeOf(fx.run(), 'push');
    assert.deepEqual([branches, repos!.map(({ repoId }) => repoId)], [undefined, ['fe']]);
  });
});
