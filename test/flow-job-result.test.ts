// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { JobAnswer } from '../src/flow/types.js';
import { approvalOf, jobDocOf, setupJob } from './helpers/flow-job-fixture.js';
import { git } from './helpers/flow-multi-fixture.js';

const SAYS: Pick<JobAnswer, 'tests' | 'unchecked'> = {
  tests: [
    { repoId: 'be', name: '빌드', result: 'pass', note: '' },
    { repoId: 'be', name: '단위 테스트', result: 'fail', note: '2개 실패\n시간 초과' },
    { repoId: 'fe', name: '화면 테스트', result: 'not_run', note: '브라우저 없음' },
  ],
  unchecked: [{ repoId: 'fe', item: '로그인 화면', how: '직접 로그인한다' }],
};

describe('the document of an AI task', { concurrency: 4 }, () => {
  test('what to decide is named as such only where a push is approved next, and what is left always', async (t) => {
    const decisions = [{ repoId: 'be', title: '다른 요청이\n허용됨', impact: '갱신 직전에 누르면 생김', recommend: 'fix' as const, why: '의도하지 않은 명령이 실행됨', ref: null }];
    const remaining = [{ repoId: 'be', kind: 'deploy' as const, label: 'npm 배포', detail: '병합한 뒤' }, { repoId: 'be', kind: 'other' as const, label: '안내', detail: '' }];
    const fx = setupJob(t);
    approvalOf(await fx.runTo('test', { job: () => ({ ...SAYS, decisions, remaining }) }));
    const pushedRun = await fx.runTo('push', { job: () => {
      fx.pushAll();
      return { ...SAYS, decisions, remaining };
    } });
    const rows = '- be: 다른 요청이 허용됨\n  - 겪는 일: 갱신 직전에 누르면 생김\n  - 추천: 고치기 (의도하지 않은 명령이 실행됨)\n\n## 사람이 확인할 것\n';
    const left = '\n\n## 남은 일\n- be: npm 배포 (병합한 뒤)\n- be: 안내\n\n## 실행하지 못한 테스트\n';
    for (const [nodeId, title, other] of [['test', '정할 것', 'AI가 알린 문제'], ['push', 'AI가 알린 문제', '정할 것']]) {
      const doc = jobDocOf(fx, pushedRun, nodeId);
      assert.equal(doc.includes(`## ${title}\n${rows}`), true, doc);
      assert.equal(doc.includes(left), true, doc);
      assert.equal(doc.includes(`## ${other}`), false, doc);
    }
  });

  test('what is left without a name is named as on the finished screen', async (t) => {
    const fx = setupJob(t);
    const remaining = [
      { repoId: 'be', kind: 'deploy' as const, label: ' ', detail: '병합한 뒤' }, { repoId: 'be', kind: 'other' as const, label: '', detail: '설정을\n켠다' }, { repoId: 'fe', kind: 'other' as const, label: '', detail: '' },
    ];
    const doc = jobDocOf(fx, await fx.runTo('test', { job: () => ({ remaining }) }));
    assert.ok(doc.includes('## 남은 일\n- be: 배포 (병합한 뒤)\n- be: 설정을 켠다\n- fe: 내용 없음'), doc);
  });

  test('a failed test does not fail the step and is first in the document', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('test', { job: () => ({ summary: '합치고 확인했다', ...SAYS }) });
    approvalOf(run);
    assert.equal(run.steps.test.status, 'done');
    const doc = jobDocOf(fx, run);
    assert.ok(doc.startsWith('# AI 작업 결과: test\n\n## 실패한 테스트\n- be: 단위 테스트 (2개 실패 시간 초과)\n\n합치고 확인했다\n\n'), doc);
    assert.match(doc, /## 사람이 확인할 것\n- fe: 로그인 화면\n {2}- 확인 방법: 직접 로그인한다/);
    assert.match(doc, /## 실행하지 못한 테스트\n- fe: 화면 테스트 \(브라우저 없음\)\n\n## 통과한 테스트\n- be: 빌드(\n|$)/);
  });

  test('the document says what was merged, and after a push what the hub saw', async (t) => {
    const fx = setupJob(t);
    fx.teammate('be');
    fx.acts.test = (_req, nth) => { if (nth > 0) fx.merge('be'); };
    approvalOf(await fx.runTo('test'));
    assert.doesNotMatch(jobDocOf(fx, fx.run()), /합친 것|푸시 상태/);
    const merged = await fx.runTo('push', { job: () => fx.pushAll() });
    assert.match(jobDocOf(fx, merged), /## 합친 것\n- be: origin main의 커밋을 합침, 충돌 없음$/);
    assert.equal(merged.status, 'done', JSON.stringify(merged.steps.push.pause));
    const head = fx.head('be').slice(0, 12);
    assert.ok(jobDocOf(fx, merged, 'push').includes(`## 허브가 확인한 푸시 상태\n- be: 올라감 (HEAD ${head}, 원격 ${head})\n- fe: 푸시 안 함`));
  });

  test('a path is shown as it is, on one line', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'] });
    const run = await fx.runTo('test', { job: () => ({ documents: [{ title: '두  칸', path: 'D:/노트/빈  칸.txt' }, { title: '줄', path: 'D:/노트/a\n## b.md' }] }) });
    assert.ok(jobDocOf(fx, run).endsWith('## 문서\n- 두 칸: D:/노트/빈  칸.txt\n- 줄: D:/노트/a ## b.md'), jobDocOf(fx, run));
  });

  test('a push step says which commits it merged, and which of them were not there at the approval', async (t) => {
    const fx = setupJob(t, { changed: ['be', 'fe'] });
    await fx.runTo('test');
    const seen = fx.teammate('be', 'seen.txt');
    fx.acts.push = () => {
      const later = fx.teammate('be', 'later.txt');
      fx.merge('be');
      assert.notEqual(later, seen);
      fx.pushAll();
    };
    const { id } = fx.run();
    await fx.approve(id);
    fx.store.update(id, (r) => {
      r.decisions.findLast(({ action }) => action === 'approve')!.seen = { be: { head: fx.head('be'), remote: seen }, fe: { head: fx.head('fe'), remote: fx.remoteHead('fe') } };
    });
    const run = await fx.goOn('push');
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    assert.equal(fx.agent.roles().includes('review'), false);
    const doc = jobDocOf(fx, run, 'push');
    assert.match(doc, /## 합친 것\n- be: origin main의 커밋 2개\(승인할 때 보지 못한 커밋 1개\)를 합침, 충돌 없음\n {2}- [0-9a-f]{12} team: later\.txt \(승인할 때 보지 못한 커밋\)\n {2}- [0-9a-f]{12} team: seen\.txt$/);
  });

  test('the commits that were not there at the approval come first and are counted, however many there are', async (t) => {
    const fx = setupJob(t, { repoIds: ['be'] });
    await fx.runTo('test');
    const many = (from: number, to: number) => {
      fx.teammate('be', `first ${from}.txt`);
      const mate = path.join(fx.root, 'mates', 'be');
      for (let i = from + 1; i <= to; i++) git(mate, 'commit', '-q', '--allow-empty', '-m', `team ${i}`);
      git(mate, 'push', '-q', 'origin', 'main');
    };
    many(1, 21);
    fx.acts.push = () => {
      many(22, 23);
      fx.merge('be');
      fx.pushAll();
    };
    const run = await fx.goOn('push');
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    const { took } = run.steps.push.job!.merges![0];
    assert.deepEqual([took!.count, took!.unseen, took!.commits.length], [23, 2, 20]);
    assert.deepEqual(took!.commits.map(({ unseen }) => unseen ?? false), [true, true, ...Array.from({ length: 18 }, () => false)]);
  });

  test('a push step that merged nothing says nothing of it', async (t) => {
    const fx = setupJob(t);
    fx.acts.push = () => {
      fx.commit('be', 'own.txt');
      fx.pushAll();
    };
    const run = await fx.runTo('push');
    assert.equal(run.status, 'done', JSON.stringify(run.steps.push.pause));
    assert.doesNotMatch(jobDocOf(fx, run, 'push'), /합친 것/);
  });
});
