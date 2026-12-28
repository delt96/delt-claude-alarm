// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRequest } from '../src/flow/agents.js';
import { REVIEW_DIFF_LIMIT } from '../src/flow/steps.js';
import type { FlowDefinition, FlowRun, RoleList } from '../src/flow/types.js';
import { linearDef, type Role, type Script } from './helpers/flow-engine-fixture.js';
import { commitFile, git, restartMulti, setupMulti, type MultiFixture } from './helpers/flow-multi-fixture.js';

const CLAUDE_M = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const CODEX_M = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const ALL = ['backend', 'frontend', 'portal'];
const COMMIT = 'flow: T1 전체 작업';

/** Design, one implementation over all repositories, a final review that can send it back, a report */
const defOf = (over: { more?: RoleList[] } = {}): FlowDefinition => linearDef('reviewed', [
  { id: 'design', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan: false } },
  { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'sequential' } },
  { id: 'review', kind: 'review', roles: [{ ...CODEX_M }], review: { reworkTo: 'implement', ...over } },
  { id: 'report', kind: 'report' },
], [['review', 'implement']]);

const put = (root: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const callsOf = (fx: MultiFixture, role: Role) => fx.agent.calls.filter((_req, i) => fx.agent.roles()[i] === role);
const start = (fx: MultiFixture, over: object = {}) => fx.start({ defId: 'reviewed', ...over });
const done = (fx: MultiFixture, runId: string) => fx.until(runId, (r) => r.status === 'done', 60_000);
const reject = (file: string | null) => ({ structured: { verdict: 'reject', findings: [{ severity: 'important', title: '필드 이름이 다름', detail: '맞춰라', file }] } });
const sections = (text: string) => Object.fromEntries(text.split(/^## 저장소: /m).slice(1).map((part) => [part.split('\n')[0], part]));
const reportOf = (fx: MultiFixture, run: FlowRun) => fx.readDoc(run.artifacts.find(({ kind }) => kind === 'report')!.file);

/** The implementation changes the first two repositories. */
const script = (work: Script = () => undefined): Script => (req, role, index) => {
  if (role === 'implement') for (const repoId of ['backend', 'frontend']) put(req.cwd, `${repoId}/new.txt`, `${repoId}\n`);
  return work(req, role, index);
};

async function stopAt(fx: MultiFixture, runId: string, nodeId: string) {
  const run = await fx.until(runId, (r) => r.steps[nodeId].pause !== undefined, 60_000);
  return run.steps[nodeId].pause!;
}

describe('final review, report and source watch over several repositories', { concurrency: 4 }, () => {
  test('one review has every repository, a rejection is fixed in all of them, and the report keeps what became of each', async (t) => {
    const fx = setupMulti(t, { repoIds: ALL, defs: [defOf()] });
    let reviews = 0;
    fx.agent.script = script((req, role) => {
      if (role === 'fix') put(req.cwd, 'frontend/new.txt', 'fixed\n');
      return role === 'review' && ++reviews === 1 ? reject('frontend/new.txt') : undefined;
    });
    const { id } = await start(fx);
    const run = await done(fx, id);

    const [first, again] = callsOf(fx, 'review');
    const [fix] = callsOf(fx, 'fix');
    assert.deepEqual([first.cwd, first.readDirs, again.cwd, fix.cwd], [run.worktree, [run.docDirPath], run.worktree, run.worktree]);
    assert.ok(fix.brief.includes('frontend/new.txt') && fix.brief.includes('필드 이름이 다름'), fix.brief);
    const seen = sections(first.brief);
    assert.deepEqual(Object.keys(seen), ALL);
    for (const { repoId, baseCommit } of run.repos!) assert.ok(seen[repoId].includes(`비교 범위: ${baseCommit!.slice(0, 12)}..작업 파일`), seen[repoId]);
    for (const repoId of ['backend', 'frontend']) {
      assert.ok(seen[repoId].includes(`${COMMIT}\n`) && seen[repoId].includes(`+${repoId}\n`), seen[repoId]);
    }
    assert.ok(seen.portal.includes('(변경 없음)') && !seen.portal.includes('### 커밋'), seen.portal);
    assert.ok(first.brief.includes('# 참여 저장소\n') && first.brief.includes('<저장소 id>/경로') && first.brief.includes('저장소끼리 맞지 않는 곳'));
    assert.ok(sections(again.brief).frontend.includes('+fixed\n') && sections(again.brief).frontend.includes('fix: review round 1\n'));

    const report = reportOf(fx, run);
    assert.ok(report.includes(`- 실행: ${id}\n- 저장소: backend, frontend, portal\n\n## 작업 지시`), report);
    const parts = sections(report);
    assert.deepEqual(Object.keys(parts), ALL);
    for (const { repoId, repoPath, baseCommit } of run.repos!) {
      assert.ok(parts[repoId].includes(`\n- 원본: ${repoPath}\n- 브랜치: flow/${id}\n- 기준 커밋: ${baseCommit}\n`), parts[repoId]);
    }
    assert.ok(parts.backend.includes('### 커밋 (1)\n') && parts.frontend.includes('### 커밋 (2)\n'));
    assert.ok(parts.frontend.includes(`- ${fx.look(id, 'frontend').head!.slice(0, 12)} fix: review round 1\n`) && /new\.txt \| +1 \+/.test(parts.frontend));
    assert.ok(parts.portal.includes('\n(변경 없음)\n') && !parts.portal.includes('###'), parts.portal);
  });

  test('the second review of the changes is told what was ruled, before the commits', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    let reviews = 0;
    fx.agent.script = script((req, role) => {
      if (role === 'fix') put(req.cwd, 'frontend/new.txt', 'fixed\n');
      return role === 'review' && ++reviews === 1 ? reject('frontend/new.txt') : undefined;
    });
    const { id } = await start(fx);
    await done(fx, id);

    const [first, again] = callsOf(fx, 'review').map(({ brief }) => brief);
    assert.doesNotMatch(first, /# 앞선 검토/);
    const at = again.indexOf('# 앞선 검토\n이 변경은 아래 지적을 받고 고친 것이다.');
    assert.ok(at > 0 && at < again.indexOf('# 전체 변경\n') && at < again.indexOf('### 커밋\n'), again);
    assert.match(again, /## 고치기로 한 지적\n.*\n- \[important\] 필드 이름이 다름 \(frontend\/new\.txt\): 맞춰라\n/);
  });

  test('a review past the limit gets the whole of each cut repository as a file, and the others are not pushed out', async (t) => {
    const fx = setupMulti(t, { repoIds: ALL, defs: [defOf()] });
    const old = Array.from({ length: 3000 }, (_, i) => `old line ${i}`).join('\n');
    commitFile(fx.paths.backend, 'z-old.txt', `${old}\n`);
    let read: { req: AgentRequest; text: string } | undefined;
    fx.agent.script = script((req, role) => {
      if (role === 'implement') {
        put(req.cwd, 'backend/a-new.txt', `${'x'.repeat(REVIEW_DIFF_LIMIT)}\nlast new line\n`);
        fs.rmSync(path.join(req.cwd, 'backend/z-old.txt'));
      }
      if (role !== 'review') return undefined;
      const files = [...req.brief.matchAll(/^(.+\.diff)$/gm)].map((m) => m[1]);
      assert.deepEqual(files.map((file) => path.basename(file)), ['backend.diff']);
      read = { req, text: fs.readFileSync(files[0], 'utf8') };
      return undefined;
    });
    // Neither committed nor known to Git once the review begins.
    fx.atSave('before', (r) => r.steps.review.status === 'running', () => {
      put(fx.look(fx.store.list()[0].id, 'backend').worktree, 'untracked.txt', 'left behind\n');
    });
    const { id } = await start(fx);
    const run = await done(fx, id);
    const { req, text } = read!;
    const folder = path.join(fx.runDir, id, 'review.review');
    assert.deepEqual([req.readDirs, fs.existsSync(folder)], [[run.docDirPath, folder], false]);
    for (const line of ['+last new line\n', '-old line 0\n', '-old line 2999\n', '+left behind\n']) assert.ok(text.includes(line), line);

    const seen = sections(req.brief);
    assert.ok(!req.brief.includes('last new line') && req.brief.length < REVIEW_DIFF_LIMIT + 5_000);
    for (const part of ['### 변경 통계', '"z-old.txt"', '"untracked.txt"', `git -C backend diff --binary --no-ext-diff --no-textconv ${fx.repo(id, 'backend').baseCommit} --\n`,
      'git -C backend ls-files --others --exclude-standard']) assert.ok(seen.backend.includes(part), part);
    assert.ok(seen.frontend.includes('+frontend\n') && !seen.frontend.includes('git -C'), seen.frontend);
    const { backend } = sections(reportOf(fx, run));
    assert.ok(backend.includes('추적되지 않은 파일 1개'));
    assert.match(backend, /^ z-old\.txt +\| 3000 -{40}$/m);
  });

  test('a review does not begin on a cut change whose file cannot be made', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script((req, role) => {
      if (role === 'implement') put(req.cwd, 'backend/big.txt', 'x'.repeat(REVIEW_DIFF_LIMIT + 1));
      return undefined;
    });
    fx.at('before', 'writeDiff', () => { throw new Error('디스크가 가득 참'); });
    const { id } = await start(fx);
    const pause = await stopAt(fx, id, 'review');
    assert.ok(pause.kind === 'failure' && !pause.permission && /저장소 backend: 리뷰용 변경 파일을 만들지 못함: 디스크가 가득 참$/.test(pause.error), JSON.stringify(pause));
    assert.deepEqual([callsOf(fx, 'review').length, fs.existsSync(path.join(fx.runDir, id, 'review.review'))], [0, false]);
    await fx.engine.resolve(id, 'review', 'retry');
    await done(fx, id);
    assert.equal(callsOf(fx, 'review').length, 1);
  });

  test('a change that cannot be read stops the review under the name of its repository', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = script((req, role) => {
      if (role === 'implement') put(req.cwd, 'frontend/big.txt', 'x'.repeat(REVIEW_DIFF_LIMIT + 1));
      return undefined;
    });
    const inFrontend = (worktree: string) => path.basename(worktree) === 'frontend';
    fx.atSave('after', (r) => r.steps.review.status === 'running', () => {
      for (const op of ['diffSince', 'diffSummary'] as const) fx.at('before', op, () => { throw new Error(`${op} 실패`); }, inFrontend);
    });
    const { id } = await start(fx);
    for (const op of ['diffSince', 'diffSummary']) {
      const pause = await stopAt(fx, id, 'review');
      assert.ok(pause.kind === 'failure', JSON.stringify(pause));
      assert.equal(pause.error, `실행의 변경을 읽지 못함: 저장소 frontend: ${op} 실패`);
      assert.equal(fs.existsSync(path.join(fx.runDir, id, 'review.review')), false);
      await fx.engine.resolve(id, 'review', 'retry');
    }
    await done(fx, id);
    assert.equal(callsOf(fx, 'review').length, 1);
  });

  test('answers of a review are used again only while no repository changed, a file nobody committed included', async (t) => {
    for (const changed of [false, true]) {
      const fx = setupMulti(t, { defs: [defOf({ more: [[{ ...CLAUDE_M }]] })] });
      let failed = false;
      fx.agent.script = script(async (req, role) => {
        if (role !== 'review' || req.ai === 'codex' || failed) return undefined;
        await fx.until(fx.store.list()[0].id, (r) => r.steps.review.reviewRounds?.[''].results[0] !== null);
        failed = true;
        return { status: 'failed', text: null, error: '끊김' };
      });
      const { id } = await start(fx);
      await stopAt(fx, id, 'review');
      assert.match(fx.get(id).steps.review.reviewRounds![''].head, /^backend:[0-9a-f]{64} frontend:[0-9a-f]{64}$/);
      if (changed) put(fx.look(id, 'frontend').worktree, 'more.txt', 'more\n');
      await fx.engine.resolve(id, 'review', 'retry');
      await done(fx, id);
      assert.equal(callsOf(fx, 'review').length, changed ? 4 : 3);
    }
  });

  for (const nodeId of ['review', 'report']) {
    test(`${nodeId}: a worktree that lost its link to Git stops the step, and nothing is read from around it`, async (t) => {
      const fx = setupMulti(t, { defs: [defOf()] });
      git(fx.root, 'init', '-q');
      fx.agent.script = script();
      let link = '';
      fx.atSave('after', (r) => r.steps[nodeId].status === 'running', () => {
        link = path.join(fx.look(fx.store.list()[0].id, 'frontend').worktree, '.git');
        fs.renameSync(link, `${link}-away`);
      });
      const { id } = await start(fx);
      const pause = await stopAt(fx, id, nodeId);
      assert.ok(pause.kind === 'failure' && pause.permission === true, JSON.stringify(pause));
      assert.match(pause.error, /저장소 frontend: git 연결이 끊김/);
      assert.equal(callsOf(fx, 'review').length, nodeId === 'review' ? 0 : 1);
      fs.renameSync(`${link}-away`, link);
      await fx.engine.resolve(id, nodeId, 'retry');
      const run = await done(fx, id);
      assert.equal(callsOf(fx, 'review').length, 1);
      assert.ok(sections(reportOf(fx, run)).frontend.includes('### 커밋 (1)'));
    });
  }

  test('a change in the source of the second repository stops under its name, also after a restart', async (t) => {
    const fx = setupMulti(t, { repoIds: ALL, defs: [defOf()] });
    let died = false;
    fx.agent.script = script((_req, role) => {
      if (role === 'implement') put(fx.paths.frontend, 'by-hand.txt', 'edited\n');
      return undefined;
    });
    fx.at('after', 'commitAll', () => { died = true; fx.die(); });
    const { id } = await start(fx);
    await fx.waitFor(() => died, 60_000);

    const next = restartMulti(t, fx);
    next.agent.script = script();
    const { repoSnapshots, repoSnapshot } = next.get(id).steps.implement;
    assert.deepEqual([Object.keys(repoSnapshots!), repoSnapshot], [ALL, undefined]);
    await next.engine.recover();
    await next.engine.resolve(id, 'implement', 'retry');
    const pause = await stopAt(next, id, 'implement');
    assert.ok(pause.kind === 'repo_changed', JSON.stringify(pause));
    assert.deepEqual(pause.repos, [{ repoId: 'frontend', repoPath: next.repo(id, 'frontend').repoPath }]);
    assert.equal(pause.before, ALL.map((repoId) => `${repoId}:${repoSnapshots![repoId]}`).join(' '));
    assert.notEqual(pause.after, pause.before);

    await next.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'continue' });
    await done(next, id);
  });

  test('every source that changed is listed, and one that cannot be read is named and leaves nothing half recorded', async (t) => {
    const fx = setupMulti(t, { repoIds: ALL, defs: [defOf()] });
    fx.agent.script = script((_req, role) => {
      if (role === 'implement') {
        commitFile(fx.paths.backend, 'other.txt', 'other\n');
        put(fx.paths.portal, 'README.md', 'edited\n');
      }
      return undefined;
    });
    fx.at('before', 'snapshotRepo', () => { throw new Error('읽을 수 없음'); }, (folder) => path.basename(folder) === 'frontend');
    const { id } = await start(fx);
    const failure = await stopAt(fx, id, 'implement');
    assert.ok(failure.kind === 'failure', JSON.stringify(failure));
    assert.equal(failure.error, '원본 저장소 상태를 읽지 못함: 저장소 frontend: 읽을 수 없음');
    assert.deepEqual([fx.get(id).steps.implement.repoSnapshots, callsOf(fx, 'implement').length], [undefined, 0]);
    await fx.engine.resolve(id, 'implement', 'retry');
    const run = await fx.until(id, (r) => r.steps.implement.pause?.kind === 'repo_changed', 60_000);
    const { pause } = run.steps.implement;
    assert.ok(pause?.kind === 'repo_changed');
    assert.deepEqual(pause.repos?.map(({ repoId }) => repoId), ['backend', 'portal']);
  });

  test('a document review is told how to name files, and the report names the group and the repository of each task', async (t) => {
    const plan = ['# 계획', ...['backend', 'frontend'].flatMap((repo, i) => [
      `### T${i + 1}: 작업 ${i + 1}`, '본문', `저장소: ${repo}`, '의존: 없음', '파일: new.txt', '완료 조건: 끝남'])].join('\n');
    const def = linearDef('reviewed', [
      { id: 'plan', kind: 'write', roles: [{ ...CLAUDE_M }], write: { plan: true } },
      { id: 'check', kind: 'review', roles: [{ ...CODEX_M }], review: { target: 'artifact', reworkTo: 'plan' } },
      { id: 'implement', kind: 'implement', roles: [{ ...CLAUDE_M }], implement: { mode: 'parallel' } },
      { id: 'report', kind: 'report' },
    ], [['check', 'plan']]);
    const fx = setupMulti(t, { defs: [def] });
    fx.agent.script = (req, role) => {
      if (role === 'plan') return { text: plan };
      if (role === 'implement') put(req.cwd, 'new.txt', 'new\n');
      return undefined;
    };
    const { id } = await start(fx);
    fx.store.update(id, (r) => { r.repoGroupName = 'BE+FE'; });
    const run = await done(fx, id);
    const [check] = callsOf(fx, 'review');
    assert.ok(check.brief.includes('<저장소 id>/경로') && check.brief.includes('저장소끼리 맞지 않는 곳'));
    const report = reportOf(fx, run);
    assert.ok(report.includes('\n- 저장소 묶음: BE+FE\n- 저장소: backend, frontend\n'), report);
    assert.match(report, /\| 작업 \| 저장소 \| 상태 \| 합친 커밋 \| 남긴 브랜치 \|\n\|---\|---\|---\|---\|---\|\n\| T1 \| backend \| 합침 \| [0-9a-f]{12} \| - \|\n\| T2 \| frontend \| 합침 \|/);
  });

  test('a run over one repository keeps its briefs, its report and its record of the source', async (t) => {
    const fx = setupMulti(t, { defs: [defOf()] });
    fx.agent.script = (req, role) => {
      if (role === 'implement') {
        put(req.cwd, 'big.txt', 'x'.repeat(REVIEW_DIFF_LIMIT + 1));
        put(fx.paths.backend, 'by-hand.txt', 'edited\n');
      }
      return undefined;
    };
    const { id } = await start(fx, { repoIds: ['backend'] });
    const pause = await stopAt(fx, id, 'implement');
    assert.ok(pause.kind === 'repo_changed' && !('repos' in pause) && /^[0-9a-f]{64}$/.test(pause.before), JSON.stringify(pause));
    assert.equal('repoSnapshots' in fx.get(id).steps.implement, false);
    await fx.engine.decide(id, { nodeId: 'implement', visit: pause.visit, action: 'continue' });
    const run = await done(fx, id);
    const [review] = callsOf(fx, 'review');
    const hash = git(run.worktree!, 'rev-parse', '--short=12', 'HEAD');
    assert.deepEqual(review.readDirs, [run.docDirPath]);
    assert.ok(review.brief.includes(`# 최종 리뷰\n기준 커밋 ${run.baseCommit!.slice(0, 12)}부터 이 실행의 전체 변경을 본다.\n\n`));
    assert.ok(review.brief.includes(`\n\n# 커밋\n- ${hash} ${COMMIT}\n\n# 전체 변경\n## 변경 통계\n`), review.brief.slice(0, 2_000));
    assert.ok(!review.brief.includes('저장소 id') && !review.brief.includes('git -C'));
    const report = reportOf(fx, run);
    assert.ok(report.includes(`- 실행: ${id}\n- 저장소: backend\n- 브랜치: flow/${id}\n- 기준 커밋: ${run.baseCommit}\n\n## 작업 지시\n`), report);
    assert.ok(report.endsWith(`\n\n## 커밋 (1)\n\n- ${hash} ${COMMIT}\n\n## 변경 요약\n\n\`\`\`\n big.txt | 1 +\n 1 file changed, 1 insertion(+)\n\`\`\`\n`), report.slice(-400));
  });
});
