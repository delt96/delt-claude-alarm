// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { linearDef } from './helpers/flow-engine-fixture.js';
import {
  CLAUDE_M, REVIEWED, approvalOf, asked, implementNode, jobNode, put, reportOf, sendBack, setupJob, showsOwn, startMerge, type JobFixture,
} from './helpers/flow-job-fixture.js';
import { commitFile, git } from './helpers/flow-multi-fixture.js';

const MIXED = /시작 전 커밋이 섞여 있음/;

/** What the last final review was given to look at */
function reviewed(fx: JobFixture): string {
  const { brief } = fx.agent.calls.findLast((_req, i) => fx.agent.roles()[i] === 'review')!;
  return brief;
}

describe('the changes of a run apart from the main it merged', { concurrency: 4 }, () => {
  for (const repoIds of [['be', 'fe'], ['be']]) {
    test(`sent back after a merge, the final review sees only the changes of the run (${repoIds.length})`, async (t) => {
      const fx = setupJob(t, { repoIds, defs: [REVIEWED] });
      commitFile(fx.paths.be, 'before.txt', 'before\n');
      fx.teammate('be');
      const first = await fx.runTo('test', { job: () => { fx.merge('be'); } });
      approvalOf(first);
      showsOwn(reviewed(fx), 'before the merge');
      approvalOf(await sendBack(fx));
      const brief = reviewed(fx);
      showsOwn(brief, 'after the merge');
      assert.match(brief, /^\+work 2$/m);
      assert.match(brief, /이 실행이 합친 다른 사람의 변경은 [0-9a-f]{12}까지 뺐다/);
      assert.doesNotMatch(brief, MIXED);

      const fix = fx.agent.calls.findLast((_req, i) => fx.agent.roles()[i] === 'fix')!.brief;
      if (repoIds.length === 1) return;
      const [log, diff] = [/git log (HEAD .*)/, /git diff (.* HEAD)/].map((command) => command.exec(fix)![1].split(' '));
      assert.match(git(fx.wt('be'), 'log', '--format=%s', ...log), /^(?!.*(team:|before))/s);
      assert.equal(git(fx.wt('be'), 'diff', '--name-only', ...diff), 'be.txt');
      assert.match(fix, /- fe: [0-9a-f]{40}\.\.HEAD$/m);
    });
  }

  test('a mix that cannot be told apart is said', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    commitFile(fx.paths.be, 'README.md', 'before\n', 'before the run');
    fx.teammate('be', 'README.md', 'theirs\n');
    await fx.runTo('test', { job: (_req, nth) => {
      if (nth > 0) return;
      startMerge(fx, 'be');
      put(fx.wt('be'), 'README.md', 'both\n');
      git(fx.wt('be'), 'commit', '-qam', 'merge main');
    } });
    approvalOf(await sendBack(fx));
    const brief = reviewed(fx);
    assert.match(brief, MIXED);
    assert.doesNotMatch(brief, /before the run|team: README/);
    fx.acts.push = () => fx.pushAll();
    const run = await fx.goOn('push');
    assert.match(reportOf(fx, run), MIXED);
    assert.match(await asked(fx), MIXED);
  });

  test('the judge of a loop is told of the changes of the run only', async (t) => {
    const loop = { ...implementNode(), roles: [{ ...CLAUDE_M }], implement: { mode: 'loop' as const, loop: { goal: { text: '끝낸다' }, maxRounds: 2, judge: [{ ...CLAUDE_M }] } } };
    const def = linearDef('looped', [loop, jobNode('test', false), { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } }, { id: 'report', kind: 'report' }], [['approve', 'implement']]);
    const fx = setupJob(t, { repoIds: ['be'], defs: [def] });
    const jobs = fx.agent.script;
    fx.agent.script = (req, role, index) => {
      if (role === 'loop') put(req.cwd, 'be.txt', `work ${index}\n`);
      return jobs(req, role, index);
    };
    fx.teammate('be');
    approvalOf(await fx.runTo('test', { job: () => { fx.merge('be'); } }));
    approvalOf(await sendBack(fx));
    const briefs = fx.agent.calls.filter((_req, i) => fx.agent.roles()[i] === 'judge').map(({ brief }) => brief);
    assert.ok(briefs.length > 1);
    showsOwn(briefs.at(-1)!.split('# 변경 요약')[1], 'judge');
  });
});
