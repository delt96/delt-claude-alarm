// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { FlowDefinition, FlowRun, Pause } from '../src/flow/types.js';
import { rejectsWith, ticketOf } from './helpers/flow-engine-fixture.js';
import {
  FINISH, REVIEWED, approvalOf, docOf, jobPause, playMergeReviews, setupJob, solve, type JobAct, type JobFixture, type JobOptions,
} from './helpers/flow-job-fixture.js';
import { found, type Round } from './helpers/repeat-findings.js';

const LOST = found('원격의 수정이 빠짐', 'important');
const NAME = found('이름이 어색함');
const CONDUCTOR = { roles: [{ ai: 'claude' as const }] };
const CONDUCTED: FlowDefinition = { ...REVIEWED, conductor: { ...CONDUCTOR } };
const ADVISED: FlowDefinition = { ...REVIEWED, conductor: { ...CONDUCTOR, autoProceed: false } };

const threadOf = (fx: JobFixture, nth: number) => `thread-${fx.agent.calls.indexOf(fx.jobCalls()[nth])}`;
const fixing = (fx: JobFixture): JobAct => (_req, nth) => {
  if (nth === 0) solve(fx, 'be');
  else fx.commit('be', 'be.txt', `fix ${nth}\n`);
  return { summary: `답 ${nth}` };
};

/** Runs to the stop that the rounds of the reviewers lead to. */
async function stopAt<K extends Pause['kind']>(t: TestContext, kind: K, rounds: Round[], opts: JobOptions = {}) {
  const fx = setupJob(t, { repoIds: ['be'], defs: [REVIEWED], ...opts });
  fx.teammate('be', 'be.txt', 'theirs\n');
  const { reviews } = playMergeReviews(fx, rounds);
  const run = await fx.runTo('test', { job: fixing(fx) });
  assert.equal(run.steps.test.pause?.kind, kind, JSON.stringify(run.steps.test.pause));
  return { fx, reviews };
}

const lost = (times: number): Round[] => Array.from({ length: times }, () => ({ findings: [LOST], rulings: [] }));
const isEarly = (run: FlowRun) => assert.equal(jobPause(run, 'test').why, 'pushed_early');

describe('findings on an AI task are settled inside the step', { concurrency: 4 }, () => {
  test('letting findings be still checks the push', async (t) => {
    const { fx, reviews } = await stopAt(t, 'review_exhausted', lost(3));
    fx.push('be');
    await fx.decide('test', 'proceed');
    isEarly(await fx.goOn('test'));
    await fx.decide('test', 'continue');
    const run = await fx.goOn('test');
    approvalOf(run);
    assert.deepEqual([docOf(run, 'test').job!.review, reviews.length, fx.jobCalls().length], [{ verdict: 'left', findings: 1 }, 3, 3]);
    assert.deepEqual(run.steps.test.ruled!.map(({ action, by }) => [action, by]), [['keep', '사람']]);
  });

  test('one more round fixes inside the step', async (t) => {
    const { fx, reviews } = await stopAt(t, 'review_exhausted', lost(4));
    await rejectsWith(fx.decide('test', 'extra_rework', { reworkTo: 'implement' }), 'bad_request');
    await fx.decide('test', 'extra_rework');
    const again = (await fx.goOn('test')).steps.test;
    assert.ok(again.pause?.kind === 'review_exhausted');
    assert.deepEqual([again.pause.reworkCount, again.pause.maxRework, reviews.length], [3, 3, 4]);
    await fx.decide('test', 'extra_rework');
    const run = await fx.goOn('test');
    approvalOf(run);
    const last = fx.jobCalls().at(-1)!;
    assert.deepEqual([last.threadRef?.id, fx.jobCalls().length, run.steps.implement.attempts.length], [threadOf(fx, 3), 5, 1]);
    assert.match(last.brief, /원격의 수정이 빠짐 내용/);
    assert.equal(docOf(run, 'test').job!.review.verdict, 'pass');
  });

  test('ruling on them still checks the push', async (t) => {
    const ask: Round = { findings: [LOST, NAME], rulings: [{ id: 'F1', action: 'ask' }, { id: 'F2', action: 'keep' }] };
    const { fx, reviews } = await stopAt(t, 'conductor_ask', [ask, ask], { defs: [CONDUCTED] });
    await fx.decide('test', 'rule_findings', { rulings: { F1: 'fix', F2: 'keep' }, via: 'telegram' });
    const asked = await fx.goOn('test');
    assert.equal(asked.steps.test.pause?.kind, 'conductor_ask');
    assert.deepEqual([fx.jobCalls().length, reviews.length, asked.steps.test.reworkCount, asked.steps.implement.attempts.filter(({ side }) => !side).length], [2, 2, 1, 1]);
    assert.match(fx.jobCalls()[1].brief, /원격의 수정이 빠짐 내용/);
    assert.doesNotMatch(fx.jobCalls()[1].brief, /이름이 어색함/);
    const { via, rulings, reworkTo } = asked.decisions.find(({ action }) => action === 'rule_findings')!;
    assert.deepEqual([via, rulings, reworkTo], ['telegram', { F1: 'fix', F2: 'keep' }, undefined]);

    fx.push('be');
    await fx.decide('test', 'rule_findings', { rulings: { F1: 'keep', F2: 'keep' }, via: 'telegram' });
    isEarly(await fx.goOn('test'));
    await fx.decide('test', 'continue');
    const run = await fx.goOn('test');
    approvalOf(run);
    assert.deepEqual([docOf(run, 'test').job!.review, fx.jobCalls().length, reviews.length], [{ verdict: 'left', findings: 2 }, 2, 2]);
    assert.deepEqual(run.steps.test.ruled!.map(({ id, by, rounds }) => [id, by, rounds]), [['K1', '사람', [1, 2]], ['K2', '사람', [2]]]);
  });

  test('a question about findings of a review that passed leaves it passed', async (t) => {
    const { fx } = await stopAt(t, 'conductor_ask', [{ findings: [NAME], rulings: [{ id: 'F1', action: 'ask' }] }], { defs: [CONDUCTED] });
    fx.store.update(fx.run().id, (r) => { r.steps.test.reviewRounds![''].results[0]!.verdict = 'pass'; });
    await fx.decide('test', 'rule_findings', { rulings: { F1: 'keep' } });
    const run = await fx.goOn('test');
    approvalOf(run);
    assert.deepEqual(docOf(run, 'test').job!.review, { verdict: 'pass', findings: 1 });
  });

  for (const decision of ['proceed', 'extra_rework'] as const) test(`the conductor by itself can choose ${decision}, and the step goes on`, async (t) => {
    const fix = { findings: [LOST], rulings: [{ id: 'F1', action: 'fix' as const }] };
    const fx = setupJob(t, { repoIds: ['be'], defs: [CONDUCTED] });
    fx.teammate('be', 'be.txt', 'theirs\n');
    const { reviews } = playMergeReviews(fx, [fix, fix, fix]);
    const answer = fx.agent.script;
    fx.agent.script = (req, role, index) => {
      if (role !== 'conductor' || !req.brief.includes('# 물음: 다음 수')) return answer(req, role, index);
      return { text: JSON.stringify({ decision, reason: '그렇게 한다' }) };
    };
    fx.acts.test = fixing(fx);
    await fx.runTo('implement');
    const run = await fx.until(fx.run().id, (r) => r.steps.approve.pause !== undefined, 120_000);
    const entry = run.conductor!.log.find(({ kind }) => kind === 'review_exhausted')!;
    assert.deepEqual([entry.decision, entry.applied, entry.reason], [decision, 'auto', '그렇게 한다']);
    const { review } = docOf(run, 'test').job!;
    const more = decision === 'extra_rework';
    assert.deepEqual([review, fx.jobCalls().length, reviews.length], [more ? { verdict: 'pass', findings: 0 } : { verdict: 'left', findings: 1 }, more ? 4 : 3, more ? 4 : 3]);
    if (!more) assert.deepEqual(run.steps.test.ruled!.map(({ by, reason }) => [by, reason]), [['지휘자', '그렇게 한다']]);
  });

  test('a fix that stopped with a question goes on with the answer and the findings', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'], defs: [REVIEWED] });
    fx.teammate('be', 'be.txt', 'theirs\n');
    const { reviews } = playMergeReviews(fx, lost(1));
    const fix = fixing(fx);
    await fx.runTo('test', { job: (req, nth) => (nth === 1 ? { status: 'stopped', reason: '둘 다 남길까요?' } : fix(req, nth)) });
    assert.deepEqual([jobPause(fx.run(), 'test').reason, reviews.length], ['둘 다 남길까요?', 1]);
    await fx.decide('test', 'job_answer', { comment: '둘 다 남겨라' });
    const run = await fx.goOn('test');
    approvalOf(run);
    const { brief, threadRef } = fx.jobCalls()[2];
    assert.equal(threadRef?.id, threadOf(fx, 1));
    assert.match(brief, /## 멈춘 이유\n둘 다 남길까요\?\n\n## 사용자의 답\n둘 다 남겨라\n[^]*원격의 수정이 빠짐 내용/);
    assert.deepEqual([fx.jobCalls().length, reviews.length, run.steps.test.reworkCount, run.steps.test.job!.fixing], [3, 2, 1, undefined]);
    assert.equal(docOf(run, 'test').job!.review.verdict, 'pass');
  });

  test('a conductor that only advises leaves the stop to the person', async (t) => {
    const fix = { findings: [LOST], rulings: [{ id: 'F1', action: 'fix' as const }] };
    const { fx } = await stopAt(t, 'conductor_ask', [fix], { defs: [ADVISED] });
    await fx.decide('test', 'rule_findings', { rulings: { F1: 'keep' } });
    const run = await fx.goOn('test');
    approvalOf(run);
    assert.deepEqual(docOf(run, 'test').job!.review, { verdict: 'left', findings: 1 });
  });
});

describe('an AI task that asked for what only the person has', { concurrency: 4 }, () => {
  const NEED = '테스트 DB 계정이 없음';
  const DEF: FlowDefinition = { ...FINISH, conductor: { ...CONDUCTOR } };

  async function needing(t: TestContext) {
    const fx = setupJob(t, { defs: [DEF] });
    const jobs = fx.agent.script;
    fx.agent.script = (req, role, index) => {
      if (role !== 'conductor' || !req.brief.includes('의 질문')) return jobs(req, role, index);
      const value = { answer: '계정이 필요하다', needs: NEED, without: 'DB 테스트를 돌리지 못함' };
      return { text: JSON.stringify(value), structured: value };
    };
    await fx.runTo('test', { job: async (req, nth) => {
      if (nth > 0) return { summary: '이어서 끝냄' };
      const reply = await fx.engine.ask({ ticket: ticketOf(req)!, helper: 'conductor', brief: '계정이 없음' }, new AbortController().signal);
      assert.ok(reply.ok, JSON.stringify(reply));
      return { status: 'stopped', reason: '계정을 기다림' };
    } });
    const { pause } = fx.run().steps.test;
    assert.ok(pause?.kind === 'needs_person', JSON.stringify(pause));
    assert.equal(pause.need, NEED);
    return fx;
  }

  for (const [action, comment, told] of [['tell', '.env를 읽어라', /준비했으니 다시 확인한다\. 사용자의 말: \.env를 읽어라/], ['go_without', undefined, /이것 없이 진행하기로 함/]] as const) {
    test(`it goes on in the same session after ${action}, and is checked before that`, async (t) => {
      const fx = await needing(t);
      fx.push('be');
      await fx.decide('test', action, { comment });
      isEarly(await fx.goOn('test'));
      assert.equal(fx.jobCalls().length, 1);
      await fx.decide('test', 'continue');
      const run = await fx.goOn('test');
      approvalOf(run);
      const [, second] = fx.jobCalls();
      assert.deepEqual([fx.jobCalls().length, second.threadRef?.id], [2, threadOf(fx, 0)]);
      assert.match(second.brief, told);
      assert.match(second.brief, new RegExp(`## 멈춘 이유\\n[^\\n]*${NEED}`));
      assert.equal(docOf(run, 'test').job!.answer.summary, '이어서 끝냄');
    });
  }
});
