// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { decisionsAt, keptForPush } from '../src/flow/push-decisions.js';
import type { FlowDefinition, FlowRun, RuledFinding } from '../src/flow/types.js';
import { linearDef } from './helpers/flow-engine-fixture.js';
import {
  CODEX_M, REVIEWED, approvalOf, implementNode, jobDocOf, jobNode, setupJob, type JobFixture, type SaidDecision,
} from './helpers/flow-job-fixture.js';

const ONE: SaidDecision = { repoId: 'be', title: '다른 요청이 허용될 수 있음', impact: '갱신 직전에 누르면 생김', recommend: 'fix', why: '의도하지 않은 명령이 실행됨', ref: null };
const APPROVE = { id: 'approve', kind: 'approve', approve: { reworkTo: 'implement' } } as const;
const NO_PUSH = linearDef('no-push', [implementNode(), jobNode('test', false), { ...APPROVE }], [['approve', 'implement']]);
const NO_TEST = linearDef('no-test', [implementNode(), { ...APPROVE }, jobNode('push', true)], [['approve', 'implement']]);
const TWO_REVIEWS: FlowDefinition = linearDef('two-reviews', [
  implementNode(), { id: 'early', kind: 'review', roles: [{ ...CODEX_M }], review: { target: 'artifact' } }, { id: 'review', kind: 'review', roles: [{ ...CODEX_M }] },
  jobNode('test', false), { ...APPROVE }, jobNode('push', true),
], [['approve', 'implement']]);

const ruled = (title: string, action: RuledFinding['action'] = 'keep'): RuledFinding =>
  ({ finding: { severity: 'important', title, detail: '내용' }, action, reason: '이번 범위 밖', by: '지휘자' });

const left = (title: string, over: Partial<RuledFinding['finding']> = {}): RuledFinding =>
  ({ finding: { severity: 'important', title, detail: `${title} 내용`, ...over }, action: 'keep', by: '검토자', left: true });
const WHY = '검토에서 고치지 못하고 남은 문제입니다.';

/** Leaves rulings in the run while its last review is asked, so that the next step starts with them. */
function ruleInReview(fx: JobFixture, change: (run: FlowRun) => void): void {
  const work = fx.agent.script;
  fx.agent.script = (req, role, index) => {
    if (role === 'review' && fx.run().current === 'review') fx.store.update(fx.run().id, change);
    return work(req, role, index);
  };
}

const testBrief = (fx: JobFixture) => fx.jobCalls()[0].brief;

describe('what the user decides before a push', { concurrency: 4 }, () => {
  test('the hub numbers the decisions and fills in who let the finding be', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    ruleInReview(fx, (r) => { r.steps.review.ruled = [ruled('권한이 넓음')]; });
    approvalOf(await fx.runTo('test', { job: () => ({ decisions: [{ ...ONE, ref: 'R1' }, { ...ONE, ref: 'R9' }, { ...ONE, ref: ' r1 ' }, { ...ONE, ref: 'P1' }, { ...ONE, ref: 'P1, R9, R1' }] }) }));
    const { artifactId, items } = decisionsAt(fx.run(), 'approve')!;
    assert.deepEqual(items.map(({ id, ref, ruled: by }) => [id, ref, by?.by, by?.keptId]),
      [['D1', 'R1', '지휘자', 'K1'], ['D2', undefined, undefined, undefined], ['D3', 'R1', '지휘자', 'K1'], ['D4', undefined, undefined, undefined],
        ['D5', 'R1', '지휘자', 'K1']]);
    assert.deepEqual([items[0].ruled!.nodeId, items[0].ruled!.reason], ['review', '이번 범위 밖']);
    assert.equal(fx.run().artifacts.find(({ id }) => id === artifactId)!.nodeId, 'test');
    assert.match(jobDocOf(fx, fx.run()), /- 앞선 검토에서 두기로 함\(지휘자\): 이번 범위 밖/);
  });

  test('what a review left is to decide even when the AI does not name it', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    ruleInReview(fx, (r) => { r.steps.review.ruled = [left('토큰이 남음'), ruled('권한이 넓음'), { ...left('파일이 지워짐', { file: 'fe/src/a.ts:3' }), by: '지휘자', reason: '되돌릴 수 없음' }]; });
    approvalOf(await fx.runTo('test', { job: () => ({ decisions: [ONE] }) }));
    const { items } = decisionsAt(fx.run(), 'approve')!;
    assert.deepEqual(items.slice(1), [
      { id: 'D2', repoId: '', title: '토큰이 남음', impact: '토큰이 남음 내용', recommend: 'fix', why: WHY, ref: 'R1', ruled: { by: '검토자', nodeId: 'review', keptId: 'K1', left: true } },
      { id: 'D3', repoId: 'fe', title: '파일이 지워짐', impact: '파일이 지워짐 내용', recommend: 'fix', why: WHY, ref: 'R3',
        ruled: { by: '지휘자', reason: '되돌릴 수 없음', nodeId: 'review', keptId: 'K3', left: true } },
    ]);
    const shown = jobDocOf(fx, fx.run());
    assert.match(shown, /\n- 토큰이 남음\n[^]*  - 검토에서 고치지 못하고 남음\n- fe: 파일이 지워짐\n[^]*  - 검토에서 고치지 못하고 남음: 되돌릴 수 없음/);
    assert.doesNotMatch(shown, /두기로 함/);

    const single = setupJob(t, { defs: [REVIEWED], repoIds: ['be'] });
    ruleInReview(single, (r) => { r.steps.review.ruled = [left('토큰이 남음', { file: 'src/a.ts' })]; });
    approvalOf(await single.runTo('test'));
    assert.deepEqual(decisionsAt(single.run(), 'approve')!.items.map(({ id, repoId, ref }) => [id, repoId, ref]), [['D1', 'be', 'R1']]);
  });

  test('a left finding the AI named is not added again', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    ruleInReview(fx, (r) => { r.steps.review.ruled = [left('토큰이 남음')]; });
    approvalOf(await fx.runTo('test', { job: () => ({ decisions: [{ ...ONE, ref: 'R1' }] }) }));
    const { items } = decisionsAt(fx.run(), 'approve')!;
    assert.deepEqual(items.map(({ title, ref, ruled: by }) => [title, ref, by?.keptId, by?.left]), [[ONE.title, 'R1', 'K1', true]]);
  });

  test('the brief has what was left apart from what was let be, in one row of numbers', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    ruleInReview(fx, (r) => { r.steps.review.ruled = [left('토큰이 남음', { file: 'be/a.ts' }), ruled('권한이 넓음')]; });
    approvalOf(await fx.runTo('test'));
    const brief = testBrief(fx);
    assert.match(brief, /# 앞선 검토에서 두기로 한 지적\n.*\n- R2 \[important\] 권한이 넓음 \/ 둔 사람: 지휘자 \/ 이유: 이번 범위 밖\n\n/);
    assert.ok(brief.includes([
      '# 고치지 못하고 남은 지적',
      '모두 decisions에 올린다. 제목과 겪는 일은 사용자가 읽는 말로 다시 쓰고 ref에 번호를 적는다.',
      '- R1 [important] 토큰이 남음 (be/a.ts) / 내용: 토큰이 남음 내용\n',
    ].join('\n')), brief);
  });

  test('a step without a push approval after it gets no decisions', async (t) => {
    const fx = setupJob(t, { defs: [NO_PUSH] });
    const run = await fx.runTo('test', { job: () => ({ decisions: [{ ...ONE, ref: 'R1' }] }) });
    approvalOf(run);
    assert.equal(decisionsAt(run, 'approve'), null);
    const [said] = run.steps.test.job!.answer!.decisions!;
    assert.deepEqual([said.id, said.ref, said.ruled], ['D1', undefined, undefined]);
    assert.match(testBrief(fx), /- decisions: 이 단계에서는 빈 배열로 둔다\./);

    const skipped = setupJob(t);
    await skipped.runTo('test', { job: () => ({ status: 'stopped', reason: '모르겠음', decisions: [ONE] }) });
    await skipped.resolve('test', 'skip');
    approvalOf(await skipped.goOn('test'));
    assert.equal(decisionsAt(skipped.run(), 'approve'), null);
  });

  test('without anything to decide there is nothing at the approval, also in a run from before', async (t) => {
    const fx = setupJob(t);
    approvalOf(await fx.runTo('test'));
    assert.equal(decisionsAt(fx.run(), 'approve'), null);
    const old = structuredClone(fx.run());
    for (const { job } of old.artifacts) if (job) delete job.answer.decisions;
    assert.equal(decisionsAt(old, 'approve'), null);
    assert.doesNotMatch(testBrief(fx), /# 앞선 검토에서 두기로 한 지적/);
  });

  test('the brief names what was let be, by the final review only', async (t) => {
    const fx = setupJob(t, { defs: [TWO_REVIEWS] });
    ruleInReview(fx, (r) => {
      r.steps.early.ruled = [ruled('문서의 지적')];
      r.steps.implement.taskRuled = { T1: [ruled('작업의 지적')] };
      r.steps.review.ruled = [ruled('권한이 넓음'), ruled('고칠 지적', 'fix'), ruled('이름이 어색함')];
    });
    approvalOf(await fx.runTo('test'));
    const brief = testBrief(fx);
    assert.match(brief, /# 앞선 검토에서 두기로 한 지적\n.*\n- R1 \[important\] 권한이 넓음 \/ 둔 사람: 지휘자 \/ 이유: 이번 범위 밖\n- R2 \[important\] 이름이 어색함 [^]*# 이 단계의 지시\n/);
    const section = brief.slice(brief.indexOf('# 앞선 검토에서 두기로 한 지적'), brief.indexOf('# 이 단계의 지시'));
    assert.doesNotMatch(section, /문서의 지적|작업의 지적|고칠 지적/);
    assert.deepEqual(keptForPush(fx.run(), 'test').map(({ ref, nodeId, keptId, entry }) => [ref, nodeId, keptId, entry.finding.title]),
      [['R1', 'review', 'K1', '권한이 넓음'], ['R2', 'review', 'K2', '이름이 어색함']]);
    assert.match(brief, /- decisions: 고친 뒤 푸시할지/);
    assert.doesNotMatch(brief, /# 앞 단계가 남긴 것/);
  });

  test('the step that pushes takes over what is left', async (t) => {
    const remaining = [{ repoId: 'be', kind: 'deploy' as const, label: 'npm 배포', detail: '병합한 뒤' }];
    const unchecked = [{ repoId: 'be', item: '버튼', how: '눌러 본다' }];
    const fx = setupJob(t, { defs: [REVIEWED] });
    ruleInReview(fx, (r) => { r.steps.review.ruled = [ruled('권한이 넓음')]; });
    fx.acts.test = () => ({ remaining, unchecked });
    const run = await fx.runTo('push', { job: () => fx.pushAll() });
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    const { brief } = fx.jobCalls()[1];
    const section = brief.slice(brief.indexOf('# 앞 단계가 남긴 것'), brief.indexOf('# 이 단계의 지시'));
    assert.deepEqual(JSON.parse(section.slice(section.indexOf('{'))), { remaining, unchecked });
    assert.match(brief, /- decisions: 이 단계에서는 빈 배열로 둔다\.\n- 푸시하면 안 된다고 판단하면 stopped로 멈춘다\.\n- remaining과 unchecked는 "앞 단계가 남긴 것"을 이어받는다\./);
    assert.doesNotMatch(brief, /# 앞선 검토에서 두기로 한 지적/);

    const asked = setupJob(t);
    await asked.runTo('push', { job: (_req, nth) => (nth === 0 ? { status: 'stopped', reason: '?' } : asked.pushAll()) });
    await asked.decide('push', 'job_answer', { comment: '계속' });
    assert.equal((await asked.stopped()).status, 'done');
    const resumed = asked.jobCalls().at(-1)!.brief;
    assert.doesNotMatch(resumed, /# 앞 단계가 남긴 것/);
    assert.match(resumed, /- remaining과 unchecked는 "앞 단계가 남긴 것"을 이어받는다\./);

    const untested = setupJob(t, { defs: [NO_TEST] });
    assert.equal((await untested.runTo('push', { job: () => untested.pushAll() })).status, 'done');
    assert.match(untested.jobCalls()[0].brief, /- 푸시하면 안 된다고 판단하면 stopped로 멈춘다\./);
    assert.doesNotMatch(untested.jobCalls()[0].brief, /앞 단계가 남긴 것/);
  });

  test('a conversation that knows the work is not told again, and another one gets the answer without what the hub added', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    ruleInReview(fx, (r) => { r.steps.review.ruled = [ruled('권한이 넓음')]; });
    await fx.runTo('test', { job: (_req, nth) => (nth === 0 ? { status: 'stopped', reason: '?', decisions: [{ ...ONE, ref: 'R1' }] } : undefined) });
    fx.store.update(fx.run().id, (r) => { delete r.steps.test.job!.told; });
    await fx.decide('test', 'job_answer', { comment: '계속' });
    approvalOf(await fx.goOn('test'));
    const { brief } = fx.jobCalls()[1];
    const former = brief.slice(brief.indexOf('# 앞 호출의 답'));
    assert.match(former, /"title": "다른 요청이 허용될 수 있음"[^]*"ref": "R1"/);
    assert.doesNotMatch(former, /"D1"|"ruled"|"keptId"/);
    assert.match(brief, /# 앞선 검토에서 두기로 한 지적/);

    const same = setupJob(t, { defs: [REVIEWED] });
    ruleInReview(same, (r) => { r.steps.review.ruled = [ruled('권한이 넓음')]; });
    await same.runTo('test', { job: (_req, nth) => (nth === 0 ? { status: 'stopped', reason: '?' } : undefined) });
    await same.decide('test', 'job_answer', { comment: '계속' });
    approvalOf(await same.goOn('test'));
    assert.match(same.jobCalls()[0].brief, /# 앞선 검토에서 두기로 한 지적/);
    assert.doesNotMatch(same.jobCalls()[1].brief, /# 앞선 검토에서 두기로 한 지적/);
  });
});
