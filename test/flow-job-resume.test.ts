// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseJob } from '../src/flow/job.js';
import { remoteOps } from '../src/flow/remote.js';
import { findRepo } from '../src/flow/run-repos.js';
import { BRIEF_HEAD, workBefore } from '../src/flow/steps.js';
import type { ArtifactRecord } from '../src/flow/types.js';
import { FakeAgent, JOB_DONE } from './helpers/flow-engine-fixture.js';
import { FAILED, REVIEWED, approvalOf, docOf, elsewhere, failureOf, jobPause, put, setupJob } from './helpers/flow-job-fixture.js';

describe('an AI task is taken up again where it stopped', { concurrency: 4 }, () => {
  test('a call that failed is followed by the checks before the next one', async (t) => {
    const events: string[] = [];
    const fx = setupJob(t, { remote: { readRemote: (...args) => {
      events.push('read');
      return remoteOps.readRemote(...args);
    } } });
    const run = await fx.runTo('push', { job: (_req, nth) => {
      events.push('call');
      if (nth === 1) fx.commit('be', 'more.txt');
      else fx.pushAll();
      return nth < 2 ? FAILED : undefined;
    } });
    assert.match(failureOf(run, 'push').error, /연결이 끊김/);
    failureOf(await fx.retry('push'), 'push');
    const done = await fx.retry('push');
    assert.equal(done.status, 'done');
    const reads = ['read', 'read'];
    assert.deepEqual(events.slice(events.indexOf('call')), ['call', ...reads, ...reads, 'call', ...reads, ...reads, 'call', ...reads]);

    const [first, second, third] = fx.jobCalls().slice(-3).map(({ brief }) => brief);
    assert.match(second, /# 이어서 하기\n[^#]*## 멈춘 이유\n.*연결이 끊김/);
    assert.match(second, /- be: 올라감/);
    assert.match(second, /- fe: 푸시 안 함/);
    const left = [first, second, third].map((brief) => brief.split('\n').filter((line) => /^\| (be|fe) /.test(line)).map((line) => line.split(' | ').at(-1)));
    assert.deepEqual(left, [['커밋 1개 |', '푸시 안 함 |'], ['올라감 |', '푸시 안 함 |'], ['커밋 1개 |', '푸시 안 함 |']]);
  });

  test('a call that failed after an early push on another branch is told of the push', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('test', { job: () => {
      fx.push('be');
      elsewhere(fx.wt('be'));
      return FAILED;
    } });
    assert.equal(jobPause(run, 'test').why, 'pushed_early');
    assert.equal(fx.jobCalls().length, 1);
  });

  test('a check that could not be made is made again without a call', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('test', { job: () => {
      fx.at('before', 'snapshotRepo', () => { throw new Error('locked'); }, (folder) => folder === fx.run().repos![0].repoPath);
      return { status: 'stopped', summary: '할 수 없음', reason: ' ' };
    } });
    assert.match(failureOf(run, 'test').error, /저장소 be: locked/);
    const { why, reason } = jobPause(await fx.retry('test'), 'test');
    assert.deepEqual([why, reason, fx.jobCalls().length], ['stopped', '할 수 없음', 1]);
  });

  test('nothing is held against a call that never went out', async (t) => {
    let busy = true;
    const fx = setupJob(t, { limitsFor: (ai) => (busy && ai === 'claude' ? { fiveHour: { usedPercent: 99, resetsAt: null }, updatedAt: 0 } : null) });
    const waiting = await fx.runTo('test');
    const { pause, job } = waiting.steps.test;
    assert.deepEqual([pause?.kind, job], ['limit_wait', undefined]);
    put(fx.paths.be, 'README.md', 'mine\n');
    busy = false;
    await fx.engine.resolve(waiting.id, 'test', 'recheck', { visit: pause!.visit });
    approvalOf(await fx.goOn('test'));
  });

  test('a source folder that changes while the remotes are read before the call is not held against it', async (t) => {
    let reads = 0;
    const fx = setupJob(t, { remote: { readRemote: (...args) => {
      reads += 1;
      if (reads === 1) put(fx.paths.be, 'README.md', 'mine\n');
      return remoteOps.readRemote(...args);
    } } });
    approvalOf(await fx.runTo('test'));
    assert.equal(reads, 4);
  });

  test('the MCP file is gone after done, failed and aborted calls', async (t) => {
    const fx = setupJob(t);
    const servers = { helper: { command: 'helper', env: { TOKEN: 'secret' } } };
    put(fx.paths.be, '.mcp.json', JSON.stringify({ mcpServers: servers }));
    put(fx.paths.fe, '.mcp.json', '{ not json');
    const files: string[] = [];
    fx.acts.test = (req, nth) => {
      files.push(req.job!.mcpConfig!);
      assert.deepEqual(JSON.parse(fs.readFileSync(files.at(-1)!, 'utf8')), { mcpServers: servers });
      return nth === 0 ? { result: { status: 'failed', error: '끊김' } } : undefined;
    };
    fx.acts.push = async (req) => {
      files.push(req.job!.mcpConfig!);
      assert.ok(fs.existsSync(files.at(-1)!));
      return { result: await FakeAgent.untilAborted(req) };
    };
    const gone = () => files.map((file) => fs.existsSync(file));
    failureOf(await fx.runTo('test'), 'test');
    assert.deepEqual(gone(), [false]);
    const run = await fx.retry('test');
    approvalOf(run);
    assert.deepEqual(gone(), [false, false]);
    const broken = path.join(findRepo(run, 'fe')!.repoPath, '.mcp.json');
    assert.deepEqual(run.steps.test.job!.mcpProblems, [broken]);
    assert.ok(fx.readDoc(docOf(run, 'test').file).includes(broken));

    await fx.approve(run.id);
    await fx.waitFor(() => files.length === 3);
    await fx.engine.cancel(run.id);
    await fx.waitFor(() => !fs.existsSync(files[2]));
    assert.equal(new Set(files).size, 3);
  });

  test('an answer of another shape fails the call', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('test', { job: (_req, nth) => (nth === 0 ? { result: { structured: { status: 'done' } } } : { summary: '이번에는 맞음' }) });
    assert.match(failureOf(run, 'test').error, /형식이 아님/);
    assert.deepEqual([run.steps.test.attempts[0].outcome, run.steps.test.job!.answer], ['failed', undefined]);
    fx.store.update(run.id, (r) => { r.steps.test.job!.resume = { reason: '어느 쪽인가요?', comment: '왼쪽' }; });
    const again = await fx.retry('test');
    approvalOf(again);
    assert.match(fx.jobCalls()[1].brief, /## 멈춘 이유\n어느 쪽인가요\?\n\n## 사용자의 답\n왼쪽\n\n## 허브가 확인한 푸시 상태\n/);
    const { answer, resume } = again.steps.test.job!;
    assert.deepEqual([answer!.summary, resume], ['이번에는 맞음', undefined]);
  });

  test('the approval after it still shows the implementation', async (t) => {
    const fx = setupJob(t, { defs: [REVIEWED] });
    const run = await fx.runTo('test', { job: () => ({ summary: '합치고 테스트함' }) });
    const { artifactId, reviews } = approvalOf(run);
    assert.deepEqual([artifactId, reviews], ['implement-v1', ['review-v1']]);
    const doc = docOf(run, 'test');
    assert.deepEqual([doc.kind, doc.active, doc.job], ['doc', true, {
      answer: { ...JOB_DONE, summary: '합치고 테스트함' }, push: run.steps.test.job!.push,
      merges: ['be', 'fe'].map((repoId) => ({ repoId, conflicts: 0, merged: false })), review: { verdict: 'none', findings: 0 },
    }]);
    const copy: ArtifactRecord = { ...doc, id: 'test-v2', version: 2, copyOf: 'C:/notes/test.md' };
    delete copy.job;
    assert.equal(workBefore({ ...run, artifacts: [...run.artifacts, copy] }, 'approve')!.id, 'implement-v1');

    fx.acts.push = () => fx.pushAll();
    await fx.approve(run.id);
    await fx.goOn('push');
    assert.match(fx.jobCalls().at(-1)!.brief, /# AI 작업 결과: test v1\n[^]*합치고 테스트함/);
  });

  test('sent back to the implementation, the step starts over', async (t) => {
    const fx = setupJob(t);
    const run = await fx.runTo('test');
    const { visit, artifactVersion } = approvalOf(run);
    const before = run.steps.test.job!.startHeads.be;
    let kept: unknown = 'not looked at';
    const jobs = fx.agent.script;
    fx.agent.script = (req, role, index) => {
      if (role === 'fix') kept = fx.run().steps.test.job;
      return jobs(req, role, index);
    };
    await fx.engine.decide(run.id, { nodeId: 'approve', visit, artifactVersion, action: 'reject', comment: '고쳐라' });
    const again = await fx.goOn('test');
    approvalOf(again);
    assert.equal(kept, undefined);
    assert.equal(fx.jobCalls().length, 2);
    assert.doesNotMatch(fx.jobCalls()[1].brief, /# 이어서 하기/);
    assert.notEqual(again.steps.test.job!.startHeads.be, before);
    assert.deepEqual(again.artifacts.filter(({ nodeId }) => nodeId === 'test').map(({ active }) => active), [false, true]);
  });

  test('the work is told again until the conversation has heard of this pass', async (t) => {
    const fx = setupJob(t);
    const { visit, artifactVersion } = approvalOf(await fx.runTo('test', { job: (_req, nth) => {
      if (nth === 1) return { result: { ...FAILED.result, threadRef: null } };
      return nth === 2 ? FAILED : undefined;
    } }));
    await fx.engine.decide(fx.run().id, { nodeId: 'approve', visit, artifactVersion, action: 'reject', comment: '고쳐라' });
    failureOf(await fx.goOn('test'), 'test');
    failureOf(await fx.retry('test'), 'test');
    approvalOf(await fx.retry('test'));
    const calls = fx.jobCalls();
    assert.deepEqual(calls.map(({ threadRef }) => threadRef !== undefined), [false, true, true, true]);
    assert.deepEqual(calls.map(({ brief }) => [brief.includes('# 작업 지시\n'), brief.includes('# 이어서 하기\n')]), [[true, false], [true, false], [true, true], [false, true]]);
  });
});

test('the brief says where to work and what to read, then the work, then what the step is for', async (t) => {
  const fx = setupJob(t);
  const guide = path.join(path.dirname(fx.paths.be), 'CLAUDE.local.md');
  fs.writeFileSync(guide, '# 규칙\n');
  const run = await fx.runTo('test');
  const [{ brief, cwd, outputSchema, writes }] = fx.jobCalls();
  assert.deepEqual([cwd, writes, outputSchema !== undefined], [run.worktree, true, true]);
  const parts = [BRIEF_HEAD.job, '# 먼저 읽을 파일', '# 참여 저장소', '# 저장소', '# 작업 지시\n할 일', '# 앞선 산출물', '# 이 단계의 지시\ntest 단계에서 할 일', '# 답 형식'];
  const places = parts.map((part) => brief.indexOf(part));
  assert.ok(places[0] === 0 && places.every((at, i) => i === 0 || at > places[i - 1]), JSON.stringify(places));
  assert.ok(brief.includes(`- ${findRepo(run, 'be')!.repoPath.replace(/[^\\/]+$/, '')}CLAUDE.local.md`), brief);
  assert.ok(brief.endsWith('이 단계에서는 푸시하지 않는다.'));

  const row = (repoId: string, work: string) => {
    const repo = findRepo(run, repoId)!;
    return `| ${[repoId, repo.worktree, repo.repoPath, repo.branch, repo.baseCommit, run.steps.test.job!.startHeads[repoId], 'origin main', '-', work].join(' | ')} |`;
  };
  assert.ok(brief.includes('| 저장소 | 작업 폴더 | 원래 폴더 | 실행 브랜치 | 기준 커밋 | HEAD | 반영 대상 | 승인 때 본 원격 | 푸시할 것 |'));
  assert.ok(brief.includes(`${row('be', '커밋 1개')}\n${row('fe', '푸시 안 함')}`), brief);

  fx.acts.push = () => fx.pushAll();
  await fx.approve(run.id);
  await fx.goOn('push');
  assert.doesNotMatch(fx.jobCalls().at(-1)!.brief, /이 단계에서는 푸시하지 않는다/);
});

test('an answer is taken only in its whole shape', () => {
  const answer = {
    status: 'stopped', summary: '요약', reason: '왜', tests: [{ repoId: 'be', name: '단위', result: 'not_run', note: '' }],
    unchecked: [{ repoId: 'be', item: '화면', how: '열어 본다' }], documents: [{ title: '노트', path: 'C:/notes/a.md' }],
    decisions: [], remaining: [],
  };
  assert.deepEqual(parseJob({ ...answer, more: 1 }), answer);
  assert.deepEqual(parseJob(JOB_DONE), JOB_DONE);
  const bad = [
    null, [], 'done', { ...answer, status: 'finished' }, { ...answer, summary: undefined }, { ...answer, reason: 3 }, { ...answer, tests: undefined },
    { ...answer, tests: [{ repoId: 'be', name: '단위', result: 'ok', note: '' }] }, { ...answer, unchecked: [{ repoId: 'be', item: '화면' }] },
    { ...answer, documents: ['C:/notes/a.md'] },
  ];
  for (const value of bad) assert.equal(parseJob(value), null, JSON.stringify(value));
});
