import './isolate-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { leftFilesOf, setFilesAside } from '../src/flow/temp-files.js';
import { inHead } from '../src/flow/worktree.js';
import type { AgentLimits } from '../src/shared/types.js';
import { linearDef, roleOf, setup, type Fixture } from './helpers/flow-engine-fixture.js';

const CODEX = { ai: 'codex', model: 'codex-m', effort: 'high' } as const;
const CLAUDE = { ai: 'claude', model: 'claude-m', effort: 'low' } as const;
const used = (usedPercent: number): AgentLimits => ({ fiveHour: { usedPercent, resetsAt: 9_000_000 }, updatedAt: 1 });

const PLAN = (n: number) => ['# 계획', ...Array.from({ length: n }, (_, i) => [
  `### T${i + 1}: 작업 ${i + 1}`, '본문', '의존: 없음', `파일: f${i + 1}.txt`, '완료 조건: 끝남',
].join('\n'))].join('\n');

function buildDef(implement: object, conductor = false) {
  const def = linearDef('build', [
    { id: 'plan', kind: 'write', ai: 'claude' },
    { id: 'implement', kind: 'implement', ai: 'claude', implement: implement as never },
  ]);
  return conductor ? { ...def, conductor: { roles: [{ ...CLAUDE }], autoProceed: true } } : def;
}

async function waitOf(fx: Fixture, id: string) {
  await fx.pauseOf(id, 'limit_wait');
  const pause = fx.pause(id);
  assert.ok(pause.kind === 'limit_wait');
  return pause;
}

const TWO_STEPS = linearDef('two', [
  { id: 'plan', kind: 'write', roles: [CODEX] },
  { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
], [['approve', 'plan']]);

test('a model picked for a limit gives the work back once the limit is free', async (t) => {
  const fx = setup(t, { defs: [TWO_STEPS] });
  fx.limitValues.codex = used(90);
  const { id } = await fx.start({ defId: 'two' });
  const { visit } = await waitOf(fx, id);
  await fx.engine.chooseLimit(id, 'plan', { visit, action: 'use', picks: [{ list: 0, role: CLAUDE }] });
  await fx.pauseOf(id, 'approve');
  const redo = async (n: number) => {
    await fx.engine.decide(id, { nodeId: 'approve', visit: fx.pause(id).visit, action: 'reject', comment: '다시' });
    return fx.until(id, (r) => r.steps.plan.attempts.length === n && r.steps.approve.pause?.kind === 'approve');
  };
  await redo(2);
  fx.limitValues.codex = null;
  await redo(3);
  fx.limitValues.codex = used(5);
  const run = await redo(4);
  assert.deepEqual(run.steps.plan.attempts.map((a) => [a.ai, a.insteadOf?.model]), [
    ['claude', 'codex-m'], ['claude', 'codex-m'], ['claude', 'codex-m'], ['codex', undefined],
  ], 'an unread limit is not a free one');
});

test('the conductor can read the folder of the task whose findings it rules on', async (t) => {
  const fx = setup(t, { defs: [buildDef({ mode: 'parallel', taskReview: { reviewers: [[{ ai: 'codex' }]] } }, true)] });
  let reviews = 0;
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: PLAN(2) };
    if (role === 'review' && ++reviews === 1) {
      const value = { verdict: 'reject', findings: [{ severity: 'minor', title: '이름', detail: '바꾼다', file: null }] };
      return { text: JSON.stringify(value), structured: value };
    }
    if (role === 'conductor' && req.brief.includes('# 물음: 리뷰 지적 판정')) {
      const value = { rulings: [{ id: 'F1', action: 'keep', reason: '둔다', dupOf: '', sameAs: '', changed: '' }], summary: '요약' };
      return { text: JSON.stringify(value), structured: value };
    }
    return undefined;
  };
  const { id } = await fx.start({ defId: 'build' });
  const run = await fx.until(id, (r) => r.status === 'done');
  const ruling = fx.agent.calls.find((c) => roleOf(c) === 'conductor' && c.brief.includes('# 물음: 리뷰 지적 판정'))!;
  const folder = fx.wt.taskCreated.map(({ worktree }) => worktree).find((dir) => ruling.readDirs.includes(dir));
  assert.ok(folder, JSON.stringify(ruling.readDirs));
  assert.equal(ruling.cwd, run.worktree, 'its conversation goes on in the folder of the run');
  assert.ok(ruling.brief.includes(folder));
  assert.match(ruling.brief, /코드를 읽고/);
});

test('files a worker says it could not delete stay out of the commit', async (t) => {
  const fx = setup(t, { defs: [buildDef({ mode: 'parallel', taskReview: { reviewers: [[{ ai: 'codex' }]] } })] });
  const outside = path.join(fx.root, 'outside.txt');
  fs.writeFileSync(outside, 'mine');
  fx.wt.tracked.add('kept.txt');
  let folder = '';
  fx.agent.script = (req, role) => {
    if (role === 'plan') return { text: PLAN(1) };
    if (role !== 'implement') return undefined;
    folder = req.cwd;
    fs.mkdirSync(path.join(folder, 'src'), { recursive: true });
    for (const name of ['src/Tmp.java', 'kept.txt', 'new.txt']) fs.writeFileSync(path.join(folder, name), name);
    return { text: ['끝냈습니다.', '남은 임시 파일: `src/Tmp.java`, kept.txt, ../outside.txt, 없는파일.txt'].join('\n') };
  };
  const { id } = await fx.start({ defId: 'build' });
  const run = await fx.until(id, (r) => r.status === 'done');
  const [attempt] = run.steps.implement.attempts;
  assert.deepEqual(attempt.setAside, ['src/Tmp.java']);
  assert.equal(fs.existsSync(path.join(folder, 'src/Tmp.java')), false);
  assert.equal(fs.readFileSync(path.join(fx.runDir, id, `aside.${attempt.id}`, 'src/Tmp.java'), 'utf8'), 'src/Tmp.java', 'moved, not deleted');
  assert.ok(fs.existsSync(path.join(folder, 'kept.txt')), 'a file of the repository stays');
  assert.ok(fs.existsSync(path.join(folder, 'new.txt')));
  assert.equal(fs.readFileSync(outside, 'utf8'), 'mine');
  const work = fx.agent.calls.find((c) => roleOf(c) === 'implement')!;
  assert.match(work.brief, /남은 임시 파일:/);
  const review = fx.agent.calls.find((c) => roleOf(c) === 'review')!;
  assert.match(review.brief, /커밋에서 뺀 임시 파일[\s\S]*src\/Tmp\.java/);
  assert.doesNotMatch(review.brief, /# 임시 파일\n/);
});

test('only new files of the worktree are set aside, as Git tells them', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'set-aside-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'old[1].txt'), 'old');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, '임시.txt'), 'new');
  git('add', '-A');
  const names = leftFilesOf('- **남은 임시 파일:** 임시.txt, `old[1].txt`, .git/config, 없음');
  assert.deepEqual(names, ['임시.txt', 'old[1].txt', '.git/config', '없음'].slice(0, 3));
  assert.deepEqual(await setFilesAside({ inHead }, names, { cwd: repo, worktrees: [repo], folder: path.join(root, 'aside') }), ['임시.txt']);
  assert.ok(fs.existsSync(path.join(repo, 'old[1].txt')) && fs.existsSync(path.join(repo, '.git', 'config')));
  if (process.platform === 'win32') {
    assert.deepEqual(await setFilesAside({ inHead }, ['OLD[1].TXT'], { cwd: repo, worktrees: [repo], folder: path.join(root, 'aside') }), [], 'the same file in another case');
  }
  git('add', '-A');
  assert.equal(git('status', '--porcelain'), '', 'a staged one is gone from the index as well');
});
