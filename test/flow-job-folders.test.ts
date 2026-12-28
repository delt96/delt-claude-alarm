// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { findRepo } from '../src/flow/run-repos.js';
import { approvalOf, elsewhere, failureOf, put, setupJob, startMerge } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

describe('the folders an AI task leaves', { concurrency: 2 }, () => {
  for (const repoIds of [['be', 'fe'], ['be']]) {
    const where = repoIds.length > 1 ? '' : ' in one repository';
    test(`done with uncommitted files, a half merge, another branch or a lost start commit${where} fails and says which`, async (t) => {
      const fx = setupJob(t, { repoIds });
      fx.teammate('be');
      const be = () => fx.wt('be');
      const leaves = [
        () => put(be(), 'left.txt'),
        () => {
          fs.rmSync(path.join(be(), 'left.txt'));
          startMerge(fx, 'be');
        },
        () => {
          git(be(), 'merge', '--abort');
          elsewhere(be());
        },
        () => {
          git(be(), 'checkout', '-q', findRepo(fx.run(), 'be')!.branch!);
          git(be(), 'commit', '-q', '--amend', '-m', 'another');
        },
        () => { git(be(), 'reset', '-q', '--hard', fx.run().steps.test.job!.startHeads.be); },
      ];
      const told = [/커밋하지 않은 변경이 있음: left\.txt/, /끝나지 않은 병합이 있음/, /다른 브랜치를 쓰고 있음/, /시작할 때의 커밋\([0-9a-f]{12}\)이 .*없음/];
      let run = await fx.runTo('test', { job: (_req, nth) => leaves[nth]() });
      for (const [at, reason] of told.entries()) {
        const { error, permission } = failureOf(run, 'test');
        assert.deepEqual([error.split('\n').length, permission], [2, undefined], error);
        assert.match(error, reason);
        assert.equal(/저장소 be: /.test(error), repoIds.length > 1);
        assert.equal(run.steps.test.attempts[at].outcome, 'failed');
        run = await fx.retry('test');
        const [last, again] = fx.jobCalls().slice(at);
        assert.ok(again.brief.includes(error), again.brief);
        assert.equal(again.threadRef!.id, `thread-${fx.agent.calls.indexOf(last)}`);
      }
      approvalOf(run);
      assert.deepEqual([fx.jobCalls().length, run.steps.test.job!.resume], [5, undefined]);
    });
  }
});
