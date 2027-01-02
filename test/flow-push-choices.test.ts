// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { decisionsAt, formerChoices, settledChoices, type Choices } from '../src/flow/push-decisions.js';
import { remoteOps } from '../src/flow/remote.js';
import type { DecisionInput } from '../src/flow/engine.js';
import type { FlowRun, RuledFinding } from '../src/flow/types.js';
import { linearDef, rejectsWith } from './helpers/flow-engine-fixture.js';
import {
  CLAUDE_M, REVIEWED, approvalOf, implementNode, jobNode, reportOf, seenIn, setupJob, type JobFixture, type SaidDecision, type Seen,
} from './helpers/flow-job-fixture.js';

const REFUSED = /정할 것을 고르지 않았습니다\. 새로고침한 뒤 골라 주세요/;
const APPROVE = { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } } as const;
const NO_PUSH = linearDef('no-push', [implementNode(), jobNode('test', false), { ...APPROVE }], [['approve', 'implement']]);
const PLANNED = linearDef('planned', [
  { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }] }, implementNode(), jobNode('test', false), { ...APPROVE }, jobNode('push', true),
], [['approve', 'implement']]);

const said = (title: string, ref: string | null = null): SaidDecision =>
  ({ repoId: 'be', title, impact: `${title} 겪는 일`, recommend: 'fix', why: '이유', ref });
const TWO = [said('권한이 넓음'), said('이름이 어색함')];
const twice = () => ({ decisions: TWO });

function approve(fx: JobFixture, seen: Seen | undefined, choices?: Choices): Promise<void> {
  return fx.decide('approve', 'approve', { artifactVersion: approvalOf(fx.run()).artifactVersion, seen, ...(choices && { choices }) });
}
const reject = (fx: JobFixture, choices?: Choices, over: Partial<DecisionInput> = {}): Promise<void> =>
  fx.decide('approve', 'reject', { ...(choices && { choices }), ...over });
const keptIds = (run: FlowRun) => (run.steps.review.ruled ?? []).filter(({ action }) => action === 'keep').map(({ id }) => id);
const chosenOf = (run: FlowRun) => run.decisions.flatMap(({ action, chosen }) => (chosen ? [[action, chosen.map(({ id, choice }) => [id, choice])]] : []));

/** Has the final reviews let findings be, those of each round in turn, as saved by a hub that gave them no K number */
function letBeIn(fx: JobFixture, ...rounds: string[][]): void {
  rulingIn(fx, (title) => ({ finding: { severity: 'important', title, detail: '내용' }, action: 'keep', reason: '이번 범위 밖', by: '지휘자' }), rounds);
}
/** The same with findings that nobody has decided on */
function leftIn(fx: JobFixture, ...rounds: string[][]): void {
  rulingIn(fx, (title) => ({ finding: { severity: 'important', title, detail: '내용' }, action: 'keep', reason: '고쳐야 함', by: '지휘자', left: true }), rounds);
}
function rulingIn(fx: JobFixture, entryOf: (title: string) => RuledFinding, rounds: string[][]): void {
  const work = fx.agent.script;
  fx.agent.script = (req, role, index) => {
    const titles = role === 'review' ? rounds.shift() ?? [] : [];
    const found = titles.map(entryOf);
    if (found.length > 0) fx.store.update(fx.run().id, (r) => { r.steps.review.ruled = [...(r.steps.review.ruled ?? []), ...found]; });
    return work(req, role, index);
  };
}

describe('the choices at the approval of a push', { concurrency: 4 }, () => {
  test('a push is not approved before everything is decided', async (t) => {
    let remoteReads = 0;
    const fx = setupJob(t, { remote: { readRemote: async (...args) => {
      remoteReads += 1;
      return remoteOps.readRemote(...args);
    } } });
    approvalOf(await fx.runTo('test', { job: twice }));
    const seen = seenIn(await fx.preview());
    remoteReads = 0;
    const wrong = [undefined, {}, { D1: 'keep' }, { D1: 'keep', D2: 'fix' }, { D1: 'keep', D2: 'keep', D3: 'keep' }, { D1: 'keep', D3: 'keep' },
      { D1: 'keep', D2: 'later' }, ['keep', 'keep']] as Array<Choices | undefined>;
    for (const choices of wrong) await rejectsWith(approve(fx, seen, choices), 'conflict', REFUSED);
    await rejectsWith(approve(fx, seen, null as unknown as Choices), 'conflict', REFUSED);
    assert.equal(remoteReads, 0);
    assert.deepEqual([fx.run().steps.approve.status, chosenOf(fx.run())], ['awaiting', []]);

    fx.acts.push = () => fx.pushAll();
    await approve(fx, seen, { D1: 'keep', D2: 'keep' });
    const run = await fx.stopped();
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    assert.deepEqual(chosenOf(run), [['approve', [['D1', 'keep'], ['D2', 'keep']]]]);
    const { brief } = fx.jobCalls().at(-1)!;
    assert.match(brief, /안 고쳐졌으면 푸시하지 않고 stopped로 멈춘다/);
    assert.doesNotMatch(brief, /다시 올린다|ref에 P 번호/);
    assert.match(brief, /# 사용자가 이미 정한 것\n[^]*- P1 \[그대로 두기\] 권한이 넓음 \/ 겪는 일: 권한이 넓음 겪는 일\n- P2 \[그대로 두기\] 이름이 어색함/);
  });

  test('sending back with choices writes the comment itself', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'] });
    approvalOf(await fx.runTo('test', { job: twice }));
    for (const wrong of [{ D1: 'keep', D2: 'keep' }, { D1: 'fix' }, {}] as Choices[]) await rejectsWith(reject(fx, wrong), 'conflict', REFUSED);
    await rejectsWith(reject(fx, { D1: 'fix', D2: 'keep' }, { comment: '내 의견' }), 'bad_request');
    await reject(fx, { D1: 'fix', D2: 'keep' });
    approvalOf(await fx.stopped());
    const fix = fx.agent.calls.find((_req, i) => fx.agent.roles()[i] === 'fix')!.brief;
    assert.ok(fix.includes([
      '## 고칠 문제', '- 권한이 넓음', '  - 겪는 일: 권한이 넓음 겪는 일', '',
      '## 그대로 두기로 한 문제(고치지 않는다)', '- 이름이 어색함', '  - 겪는 일: 이름이 어색함 겪는 일',
    ].join('\n')), fix);
    assert.deepEqual(chosenOf(fx.run()), [['reject', [['D1', 'fix'], ['D2', 'keep']]]]);
  });

  test('a comment of the person alone still sends back', async (t) => {
    const fx = setupJob(t);
    approvalOf(await fx.runTo('test', { job: twice }));
    await rejectsWith(reject(fx), 'bad_request', /반려 사유/);
    await reject(fx, undefined, { comment: '고쳐라' });
    const { comment, chosen } = fx.run().decisions.at(-1)!;
    assert.deepEqual([comment, chosen], ['고쳐라', undefined]);
    await fx.stopped();
  });

  test('an approval without a push, and one whose test step was skipped, asks for nothing', async (t) => {
    const fx = setupJob(t, { defs: [NO_PUSH] });
    approvalOf(await fx.runTo('test', { job: twice }));
    await rejectsWith(approve(fx, undefined, { D1: 'keep', D2: 'keep' }), 'conflict', REFUSED);
    await rejectsWith(reject(fx, { D1: 'fix' }), 'conflict', REFUSED);
    await approve(fx, undefined);
    assert.deepEqual([(await fx.stopped()).status, chosenOf(fx.run())], ['done', []]);

    const skipped = setupJob(t);
    await skipped.runTo('test', { job: () => ({ status: 'stopped', reason: '모르겠음', decisions: TWO }) });
    await skipped.resolve('test', 'skip');
    approvalOf(await skipped.stopped());
    skipped.acts.push = () => skipped.pushAll();
    await approve(skipped, seenIn(await skipped.preview()), {});
    const run = await skipped.stopped();
    assert.deepEqual([run.status, chosenOf(run)], ['done', []]);
    assert.doesNotMatch(skipped.jobCalls().at(-1)!.brief, /앞 단계가 남긴 것|사용자가 이미 정한 것/);
  });

  test('choices come only with an approval or a rejection of the step', async (t) => {
    const fx = setupJob(t);
    approvalOf(await fx.runTo('test', { job: twice }));
    await rejectsWith(fx.decide('approve', 'job_retest', { choices: { D1: 'fix', D2: 'keep' } }), 'bad_request');
    await rejectsWith(reject(fx, { D1: 'fix', D2: 'keep' }, { taskId: 'T1' }), 'bad_request');
    approvalOf(fx.run());
  });

  test('a finding chosen to be fixed is let be no more', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    letBeIn(fx, ['권한이 넓음', '남는 지적']);
    approvalOf(await fx.runTo('test', { job: () => ({ decisions: [said('권한이 넓음', 'R1')] }) }));
    await reject(fx, { D1: 'fix' });
    assert.deepEqual(keptIds(fx.run()), ['K2']);
    approvalOf(await fx.stopped());

    const later = setupJob(t, { defs: [REVIEWED] });
    letBeIn(later, ['권한이 넓음', '남는 지적']);
    approvalOf(await later.runTo('test', { job: (_req, nth) => ({ decisions: nth === 0 ? [said('권한이 넓음', 'R1'), said('이름이 어색함')] : [said('권한이 여전히 넓음', ' p1 ')] }) }));
    await reject(later, { D1: 'keep', D2: 'fix' });
    assert.equal(later.run().steps.review.ruled!.length, 2);
    const again = await later.stopped();
    approvalOf(again);
    const [item] = decisionsAt(again, 'approve')!.items;
    assert.deepEqual([item.ref, item.ruled], ['P1', undefined]);
    await reject(later, { D1: 'fix' });
    const run = later.run();
    assert.deepEqual(run.decisions.at(-1)!.chosen![0].kept, { nodeId: 'review', keptId: 'K1' });
    assert.deepEqual(keptIds(run), ['K2']);
    await later.stopped();
  });

  test('a left finding the person keeps is not raised again', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    leftIn(fx, ['토큰이 남음', '파일이 지워짐']);
    approvalOf(await fx.runTo('test'));
    await reject(fx, { D1: 'keep', D2: 'fix' });
    const byPerson = [{ id: 'K1', finding: { severity: 'important', title: '토큰이 남음', detail: '내용' }, action: 'keep', by: '사람' }];
    assert.deepEqual(fx.run().steps.review.ruled, byPerson);
    const again = await fx.stopped();
    approvalOf(again);
    assert.equal(decisionsAt(again, 'approve'), null);
    assert.deepEqual(again.steps.review.ruled, byPerson);

    const approved = setupJob(t, { defs: [REVIEWED] });
    leftIn(approved, ['토큰이 남음']);
    approvalOf(await approved.runTo('test'));
    approved.acts.push = () => approved.pushAll();
    await approve(approved, seenIn(await approved.preview()), { D1: 'keep' });
    const run = await approved.stopped();
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    assert.deepEqual(run.steps.review.ruled, byPerson);
    assert.match(reportOf(approved, run), /- 그대로 두기로 한 문제: 토큰이 남음 \(내용\)/);
  });

  test('a left finding comes up again until it is chosen, where only the test is done again', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    leftIn(fx, ['토큰이 남음', '파일이 지워짐']);
    approvalOf(await fx.runTo('test'));
    await reject(fx, undefined, { comment: '다시 테스트', reworkTo: 'test' });
    const again = await fx.stopped();
    approvalOf(again);
    assert.deepEqual(decisionsAt(again, 'approve')!.items.map(({ title }) => title), ['토큰이 남음', '파일이 지워짐']);
    await reject(fx, { D1: 'fix', D2: 'keep' }, { reworkTo: 'test' });
    const last = await fx.stopped();
    approvalOf(last);
    assert.equal(decisionsAt(last, 'approve'), null);
    assert.deepEqual(keptIds(last), ['K2']);
  });

  test('a comment takes along what is left, and choices only themselves', async (t) => {
    for (const [choices, comment, taken] of [[undefined, '고쳐라', ['토큰이 남음', '파일이 지워짐']], [{ D1: 'fix', D2: 'keep' }, undefined, undefined]] as const) {
      const fx = setupJob(t, { defs: [REVIEWED] });
      leftIn(fx, ['토큰이 남음', '파일이 지워짐']);
      approvalOf(await fx.runTo('test'));
      await reject(fx, choices, { ...(comment && { comment }), reworkTo: 'implement' });
      const decision = fx.run().decisions.find(({ action }) => action === 'reject')!;
      assert.deepEqual(decision.left?.map(({ title }) => title), taken);
      await fx.stopped();
      const fix = fx.agent.calls.find((_req, i) => fx.agent.roles()[i] === 'fix')!.brief;
      assert.equal(fix.includes('# 검토에서 남은 지적'), taken !== undefined);
    }
  });

  test('a finding of no known repository has no name before it in what the next step is told', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    leftIn(fx, ['토큰이 남음']);
    approvalOf(await fx.runTo('test'));
    await reject(fx, { D1: 'fix' });
    assert.equal(fx.run().decisions.at(-1)!.comment, '## 고칠 문제\n- 토큰이 남음\n  - 겪는 일: 내용');
    await fx.stopped();
  });

  for (const ref of ['R1, P1', 'p1 / r 1']) test(`a finding let be again after its fix is named by both numbers (${ref})`, async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    letBeIn(fx, ['권한이 넓음'], ['권한이 아직 넓음']);
    approvalOf(await fx.runTo('test', { job: (_req, nth) => ({ decisions: [nth === 0 ? said('권한이 넓음', 'R1') : said('권한이 아직 넓음', ref)] }) }));
    await reject(fx, { D1: 'fix' });
    assert.deepEqual(keptIds(fx.run()), []);
    const again = await fx.stopped();
    approvalOf(again);
    const [item] = decisionsAt(again, 'approve')!.items;
    assert.deepEqual([item.ref, item.ruled?.keptId, item.ruled?.by], ['R1, P1', 'K2', '지휘자']);
    assert.match(fx.jobCalls()[1].brief, /두 목록에 모두 있으면 둘 다 "R1, P1"처럼 적는다/);
    await reject(fx, { D1: 'fix' });
    assert.deepEqual(keptIds(fx.run()), []);
    assert.deepEqual(settledChoices(fx.run()).map(({ title, choice, kept }) => [title, choice, kept?.keptId]), [['권한이 아직 넓음', 'fix', 'K2']]);
    await fx.stopped();
  });

  test('a problem named only by its R number takes the place of the choice about the same finding', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    letBeIn(fx, ['권한이 넓음']);
    approvalOf(await fx.runTo('test', { job: (_req, nth) => ({ decisions: nth === 0 ? [said('권한이 넓음', 'R1'), said('이름이 어색함')] : [said('권한이 여전히 넓음', 'R1')] }) }));
    await reject(fx, { D1: 'keep', D2: 'fix' });
    approvalOf(await fx.stopped());
    await reject(fx, { D1: 'fix' });
    assert.deepEqual(settledChoices(fx.run()).map(({ title, choice }) => [title, choice]), [['이름이 어색함', 'fix'], ['권한이 여전히 넓음', 'fix']]);
    assert.deepEqual(keptIds(fx.run()), []);
    await fx.stopped();
  });

  test('the next pass is told what was decided, and a new choice takes the place of the old', async (t) => {
    const fx = setupJob(t);
    approvalOf(await fx.runTo('test', { job: (_req, nth) => (nth === 0 ? twice() : { decisions: [said('이름이 여전히 어색함', 'P2'), said('새 문제', 'P9')] }) }));
    assert.doesNotMatch(fx.jobCalls()[0].brief, /# 사용자가 이미 정한 것/);
    await reject(fx, { D1: 'fix', D2: 'keep' });
    const run = await fx.stopped();
    approvalOf(run);
    const { brief } = fx.jobCalls()[1];
    const section = brief.slice(brief.indexOf('# 사용자가 이미 정한 것'), brief.indexOf('# 이 단계의 지시'));
    assert.match(section, /안 고쳐졌으면 다시 올린다[^]*ref에 그 P 번호를 적는다/);
    assert.match(section, /- P1 \[고치기\] 권한이 넓음 [^]*- P2 \[그대로 두기\] 이름이 어색함 /);
    assert.deepEqual(decisionsAt(run, 'approve')!.items.map(({ ref }) => ref), ['P2', undefined]);
    assert.equal(formerChoices(run, 'approve'), null);

    await reject(fx, { D1: 'fix', D2: 'keep' });
    assert.deepEqual(settledChoices(fx.run()).map(({ title, choice }) => [title, choice]),
      [['권한이 넓음', 'fix'], ['이름이 여전히 어색함', 'fix'], ['새 문제', 'keep']]);
    await fx.stopped();
  });

  test('going back before the implementation forgets the choices', async (t) => {
    const fx = setupJob(t, { defs: [PLANNED] });
    approvalOf(await fx.runTo('test', { job: twice }));
    await reject(fx, { D1: 'fix', D2: 'keep' });
    assert.equal(settledChoices(fx.run()).length, 2);
    approvalOf(await fx.stopped());
    await reject(fx, { D1: 'fix', D2: 'keep' }, { reworkTo: 'plan' });
    assert.deepEqual(settledChoices(fx.run()), []);
    approvalOf(await fx.stopped());
    assert.doesNotMatch(fx.jobCalls().at(-1)!.brief, /# 사용자가 이미 정한 것/);
  });

  test('an approval that was taken back remembers what was chosen', async (t) => {
    const fx = setupJob(t);
    approvalOf(await fx.runTo('test', { job: (_req, nth) => ({ decisions: nth === 0 ? TWO : [said('이름이 여전히 어색함', 'P2')] }) }));
    await reject(fx, { D1: 'fix', D2: 'keep' });
    approvalOf(await fx.stopped());
    assert.equal(formerChoices(fx.run(), 'approve'), null);
    fx.atSave('after', (r) => r.steps.approve.status === 'done', () => fx.commit('be', 'late.txt'));
    await approve(fx, seenIn(await fx.preview()), { D1: 'keep' });
    const run = await fx.stopped();
    approvalOf(run);
    assert.equal(run.decisions.at(-1)!.action, 'approval_lapsed');
    assert.deepEqual(formerChoices(run, 'approve'), { D1: 'keep' });
    const seen = seenIn(await fx.preview());
    await rejectsWith(approve(fx, seen), 'conflict', REFUSED);
    // P2 is still what the step was told as P2, though the list has changed since.
    await reject(fx, { D1: 'fix' });
    assert.deepEqual(settledChoices(fx.run()).map(({ title, choice }) => [title, choice]), [['권한이 넓음', 'fix'], ['이름이 여전히 어색함', 'fix']]);
    await fx.stopped();
  });
});
