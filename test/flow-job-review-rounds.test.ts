// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { GUIDE_MARK, GUIDE_RULE } from '../src/flow/guide.js';
import type { FlowDefinition, FlowRun, Pause, StepNode } from '../src/flow/types.js';
import { COMBOS } from './helpers/flow-engine-fixture.js';
import {
  CLAUDE_M, FAILED, REVIEWED, approvalOf, docOf, failureOf, playMergeReviews, put, setupJob, solve, type JobAct, type JobFixture,
} from './helpers/flow-job-fixture.js';
import { found } from './helpers/repeat-findings.js';

const CONDUCTED: FlowDefinition = { ...REVIEWED, conductor: { roles: [{ ai: 'claude' }] } };
const LOST = found('원격의 수정이 빠짐', 'important');
const NAME = found('이름이 어색함');

const SECOND = { ai: 'claude', model: 'claude-x', effort: 'low' } as const;
const changeNode = (id: string, over: Partial<StepNode>): FlowDefinition =>
  ({ ...REVIEWED, nodes: REVIEWED.nodes.map((node) => (node.id === id ? { ...node, ...over } : node)) });

const threadOf = (fx: JobFixture, nth: number) => `thread-${fx.agent.calls.indexOf(fx.jobCalls()[nth])}`;
/** Solves the conflict in the first call and commits something in every later one. */
const fixing = (fx: JobFixture): JobAct => (_req, nth) => {
  if (nth === 0) solve(fx, 'be');
  else fx.commit('be', 'be.txt', `fix ${nth}\n`);
  return { summary: `답 ${nth}`, tests: [{ repoId: 'be', name: `테스트 ${nth}`, result: 'pass', note: '' }] };
};

function stopOf<K extends Pause['kind']>(run: FlowRun, kind: K): Extract<Pause, { kind: K }> {
  const { pause } = run.steps.test;
  assert.equal(pause?.kind, kind, JSON.stringify(run.steps.test));
  return pause as Extract<Pause, { kind: K }>;
}

function setupRounds(...args: Parameters<typeof setupJob>) {
  const [t, opts] = args;
  const fx = setupJob(t, { repoIds: ['be'], defs: [REVIEWED], ...opts });
  fx.teammate('be', 'be.txt', 'theirs\n');
  return fx;
}

describe('the findings on a merge are settled inside the step', { concurrency: 4 }, () => {
  test('findings go back to the same session, with the tests asked for again', async (t) => {
    const fx = setupRounds(t);
    const { reviews } = playMergeReviews(fx, [{ findings: [LOST], rulings: [] }]);
    const run = await fx.runTo('test', { job: fixing(fx) });
    approvalOf(run);
    const [first, second] = fx.jobCalls();
    assert.equal(fx.jobCalls().length, 2);
    assert.deepEqual([first.threadRef, second.threadRef?.id], [undefined, threadOf(fx, 0)]);
    assert.match(second.brief, /- \[important\] 원격의 수정이 빠짐: 원격의 수정이 빠짐 내용/);
    assert.match(second.brief, /테스트를 다시 돌린다/);
    assert.doesNotMatch(second.brief, /# 이어서 하기|# 앞 호출의 답/);

    assert.equal(reviews.length, 2);
    assert.match(reviews[1].brief, /## 고치기로 한 지적\n[^\n]*\n- \[important\] 원격의 수정이 빠짐/);
    assert.match(reviews[1].brief, /\+both\n[^]*\+fix 1\n/);
    const { answer, review, merges } = docOf(run, 'test').job!;
    assert.deepEqual([answer.summary, answer.tests.map(({ name }) => name)], ['답 1', ['테스트 1']]);
    assert.deepEqual([review, merges[0].conflicts, run.steps.test.job!.fix], [{ verdict: 'pass', findings: 0 }, 1, undefined]);
    assert.equal(run.steps.implement.attempts.length, 1);
  });

  for (const failing of [false, true]) test(`another model that takes over ${failing ? 'after a failed fix' : 'a fix'} gets the answer it is to replace`, async (t) => {
    let busy = false;
    const fx = setupRounds(t, {
      defs: [changeNode('test', { roles: [{ ...CLAUDE_M }, { ...SECOND }] })], combos: [...COMBOS, SECOND],
      limitsFor: (_ai, model) => (busy && model === 'claude-m' ? { fiveHour: { usedPercent: 99, resetsAt: null }, updatedAt: 0 } : null),
    });
    playMergeReviews(fx, [{ findings: [LOST], rulings: [] }]);
    const answer = {
      summary: '합치고 충돌을 풂', tests: [{ repoId: 'be', name: '로그인 테스트', result: 'fail' as const, note: '시간 초과' }],
      unchecked: [{ repoId: 'be', item: '결제 화면', how: '직접 눌러 본다' }], documents: [{ title: '확인 목록', path: 'C:/notes/확인 목록.md' }],
    };
    let run = await fx.runTo('test', { job: (_req, nth) => {
      if (nth === 0) {
        solve(fx, 'be');
        busy = !failing;
        return answer;
      }
      if (failing && nth === 1) return FAILED;
      fx.commit('be', 'be.txt', 'fixed\n');
      return { summary: '고침' };
    } });
    if (failing) {
      failureOf(run, 'test');
      busy = true;
      run = await fx.retry('test');
    }
    approvalOf(run);
    const { model, threadRef, brief } = fx.jobCalls().at(-1)!;
    assert.deepEqual([model, threadRef], ['claude-x', undefined]);
    const parts = ['# 앞 호출의 답', answer.summary, '로그인 테스트', '"fail"', '시간 초과', '결제 화면', '직접 눌러 본다', 'C:/notes/확인 목록.md', LOST.title];
    for (const part of parts) assert.ok(brief.includes(part), part);
    assert.equal(brief.includes('연결이 끊김'), failing);
  });

  test('after two rounds it stops', async (t) => {
    const fx = setupRounds(t);
    const { reviews } = playMergeReviews(fx, Array.from({ length: 4 }, () => ({ findings: [LOST], rulings: [] })));
    const run = await fx.runTo('test', { job: fixing(fx) });
    const { reworkCount, maxRework, findings, taskId } = stopOf(run, 'review_exhausted');
    assert.deepEqual([reworkCount, maxRework, findings.map(({ title }) => title), taskId], [2, 2, [LOST.title], undefined]);
    assert.deepEqual([fx.jobCalls().length, reviews.length], [3, 3]);
    assert.deepEqual([run.steps.test.job!.review, run.artifacts.some(({ nodeId }) => nodeId === 'test')], [undefined, false]);
  });

  test('a fix that changes nothing is reviewed again, not read from the last answers', async (t) => {
    const fx = setupRounds(t);
    const { reviews } = playMergeReviews(fx, [{ findings: [LOST], rulings: [] }]);
    const run = await fx.runTo('test', { job: (_req, nth) => { if (nth === 0) solve(fx, 'be'); } });
    approvalOf(run);
    assert.equal(reviews.length, 2);
  });

  test('a reviewer that failed is called again without another call of the AI task', async (t) => {
    const fx = setupRounds(t);
    playMergeReviews(fx);
    const answer = fx.agent.script;
    let failed = 0;
    fx.agent.script = (req, role, index) => (role === 'review' && fx.run().current === 'test' && failed++ === 0 ? { ...FAILED.result } : answer(req, role, index));
    const run = await fx.runTo('test', { job: fixing(fx) });
    assert.match(failureOf(run, 'test').error, /연결이 끊김/);
    const done = await fx.retry('test');
    approvalOf(done);
    assert.deepEqual([fx.jobCalls().length, failed, docOf(done, 'test').job!.review.verdict], [1, 2, 'pass']);
  });

  test('a reviewer over its limit can be replaced by any AI, unlike the AI task itself', async (t) => {
    let busy = false;
    const fx = setupRounds(t, { limitsFor: (ai) => (busy && ai === 'codex' ? { fiveHour: { usedPercent: 99, resetsAt: null }, updatedAt: 0 } : null) });
    const { reviews } = playMergeReviews(fx);
    const run = await fx.runTo('test', { job: () => {
      busy = true;
      solve(fx, 'be');
    } });
    const { visit, blocked } = stopOf(run, 'limit_wait');
    assert.deepEqual(blocked!.map(({ roles, writes }) => [roles[0].ai, writes]), [['codex', false]]);
    await fx.engine.chooseLimit(run.id, 'test', { visit, action: 'use', picks: [{ list: 0, role: { ai: 'gemini', model: 'gemini-4-neon-low', effort: 'low' } }] });
    const done = await fx.goOn('test');
    approvalOf(done);
    assert.deepEqual([reviews.map(({ ai }) => ai), fx.jobCalls().length], [['gemini'], 1]);
  });

  test('skipped after a review, the step leaves what the reviewers found', async (t) => {
    const fx = setupRounds(t);
    playMergeReviews(fx, [{ findings: [LOST], rulings: [] }]);
    const fix = fixing(fx);
    const run = await fx.runTo('test', { job: (req, nth) => (nth === 1 ? FAILED : fix(req, nth)) });
    await fx.engine.resolve(run.id, 'test', 'skip', { visit: failureOf(run, 'test').visit });
    const next = await fx.goOn('test');
    approvalOf(next);
    const doc = docOf(next, 'test');
    assert.deepEqual([next.steps.test.status, doc.active, doc.job, doc.review?.verdict], ['skipped', true, undefined, 'skipped']);
    assert.ok(fx.readDoc(doc.file).includes(LOST.title));
  });

  test('a call for the findings that failed is made again with them', async (t) => {
    const fx = setupRounds(t);
    playMergeReviews(fx, [{ findings: [LOST], rulings: [] }]);
    const fix = fixing(fx);
    const run = await fx.runTo('test', { job: (req, nth) => (nth === 1 ? FAILED : fix(req, nth)) });
    assert.match(failureOf(run, 'test').error, /연결이 끊김/);
    const done = await fx.retry('test');
    approvalOf(done);
    const again = fx.jobCalls()[2].brief;
    assert.match(again, /## 멈춘 이유\n.*연결이 끊김/);
    assert.match(again, /- \[important\] 원격의 수정이 빠짐/);
    assert.equal(done.steps.test.reworkCount, 1);
  });

  test('a fix that leaves the folder unfinished is asked for again with the findings', async (t) => {
    const fx = setupRounds(t);
    playMergeReviews(fx, [{ findings: [LOST], rulings: [] }]);
    const fix = fixing(fx);
    const run = await fx.runTo('test', { job: (req, nth) => {
      if (nth !== 1) return fix(req, nth);
      put(fx.wt('be'), 'left.txt');
      return undefined;
    } });
    assert.match(failureOf(run, 'test').error, /커밋하지 않은 변경이 있음: left\.txt/);
    const done = await fx.retry('test');
    approvalOf(done);
    const { brief } = fx.jobCalls()[2];
    assert.match(brief, /## 멈춘 이유\n[^#]*left\.txt/);
    assert.match(brief, /- \[important\] 원격의 수정이 빠짐/);
    assert.deepEqual([fx.jobCalls().length, done.steps.test.reworkCount, done.steps.test.job!.fixing], [3, 1, undefined]);
  });

  test('what two reviewers found alike is left as one finding', async (t) => {
    const twice = changeNode('review', { review: { more: [[{ ...CLAUDE_M }]] } });
    const fx = setupRounds(t, { defs: [{ ...twice, conductor: CONDUCTED.conductor }] });
    playMergeReviews(fx, [
      { findings: [NAME], rulings: [] },
      { findings: [found('이름을 바꿔야 함')], rulings: [{ id: 'F1', action: 'keep' }, { id: 'F2', action: 'keep', dupOf: 'F1' }] },
    ]);
    const run = await fx.runTo('test', { job: fixing(fx) });
    approvalOf(run);
    assert.deepEqual(docOf(run, 'test').job!.review, { verdict: 'left', findings: 1 });
  });

  test('the conductor rules on the findings', async (t) => {
    const fx = setupRounds(t, { defs: [CONDUCTED] });
    const { reviews, questions } = playMergeReviews(fx, [
      { findings: [NAME, LOST], rulings: [{ id: 'F1', action: 'keep', reason: '범위 밖' }, { id: 'F2', action: 'fix', reason: '원격의 줄을 되살린다' }] },
      { findings: [NAME], rulings: [{ id: 'F1', action: 'ask', sameAs: 'K1' }] },
    ]);
    const run = await fx.runTo('test', { job: fixing(fx) });
    approvalOf(run);
    const { brief } = fx.jobCalls()[1];
    assert.ok(brief.includes(`${LOST.title} 내용${GUIDE_MARK}원격의 줄을 되살린다`), brief);
    assert.ok(brief.includes(GUIDE_RULE));
    assert.ok(!brief.includes(NAME.title));
    assert.match(reviews[1].brief, /\(고치는 방향: 원격의 줄을 되살린다\)[^]*## 그대로 두기로 한 지적\n[^\n]*\n- \[minor\] 이름이 어색함: .*\(이유: 범위 밖\)/);
    assert.match(questions[0], /git show --remerge-diff/);
    assert.match(questions[1], /# 이미 두기로 한 지적\n- K1 \[minor\] 이름이 어색함: .* \/ 1회차에 지휘자가 둠/);

    assert.deepEqual(run.steps.test.ruled!.map(({ id, action, rounds }) => [id, action, rounds]), [['K1', 'keep', [1, 2]]]);
    assert.deepEqual(docOf(run, 'test').job!.review, { verdict: 'left', findings: 1 });
    assert.deepEqual(run.conductor!.log.filter(({ kind }) => kind !== 'brief').map(({ nodeId, kind, repeats }) => [nodeId, kind, repeats]), [['test', 'findings', undefined], ['test', 'findings', 1]]);
    assert.equal(run.steps.review.ruled?.length ?? 0, 0);
  });

  test('what the conductor cannot settle stops the step for the person', async (t) => {
    const fx = setupRounds(t, { defs: [CONDUCTED] });
    playMergeReviews(fx, [{ findings: [LOST], rulings: [{ id: 'F1', action: 'ask', reason: '어느 쪽을 남길까요?' }] }]);
    const run = await fx.runTo('test', { job: fixing(fx) });
    const { findings, rulings, taskId } = stopOf(run, 'conductor_ask');
    assert.deepEqual([findings.map(({ id }) => id), rulings[0].reason, taskId], [['F1'], '어느 쪽을 남길까요?', undefined]);
    assert.deepEqual([fx.jobCalls().length, run.steps.test.job!.review], [1, undefined]);
  });

  test('sent back and done again, it remembers what was let be and has its two rounds again', async (t) => {
    const fx = setupRounds(t, { defs: [CONDUCTED] });
    const keep = { findings: [NAME], rulings: [{ id: 'F1', action: 'keep' as const }] };
    const fix = { findings: [LOST], rulings: [{ id: 'F1', action: 'fix' as const }] };
    const again = { findings: [NAME, LOST], rulings: [{ id: 'F1', action: 'ask' as const, sameAs: 'K1' }, { id: 'F2', action: 'fix' as const }] };
    const { reviews, questions } = playMergeReviews(fx, [fix, keep, again, fix, fix]);
    const act = fixing(fx);
    const run = await fx.runTo('test', { job: act });
    const { visit, artifactVersion } = approvalOf(run);
    assert.deepEqual(run.steps.test.ruled!.map(({ id, rounds }) => [id, rounds]), [['K1', [2]]]);

    await fx.engine.decide(run.id, { nodeId: 'approve', visit, artifactVersion, action: 'reject', comment: '이름도 고쳐라' });
    const stopped = await fx.goOn('test');
    const { reworkCount, maxRework } = stopOf(stopped, 'review_exhausted');
    assert.deepEqual([reworkCount, maxRework, reviews.length], [3, 3, 5]);
    assert.deepEqual(stopped.steps.test.ruled!.map(({ id, action, rounds }) => [id, action, rounds]), [['K1', 'keep', [2, 3]], [undefined, 'fix', undefined]]);
    assert.match(questions[2], /# 이미 두기로 한 지적\n- K1 [^]*# 사람이 반려하며 쓴 의견\n이름도 고쳐라/);
    assert.doesNotMatch(reviews[2].brief, /사람이 반려하며 쓴 의견/);
    assert.doesNotMatch(questions[3], /사람이 반려하며 쓴 의견/);
  });
});
