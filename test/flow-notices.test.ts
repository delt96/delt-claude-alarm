import './isolate-home.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { flowCard, type FlowCard, type FlowWait } from '../src/flow/card.js';
import type { FlowRun, Pause } from '../src/flow/types.js';
import { FlowNotices, noticeText, type FlowNotice } from '../src/hub/flow-notices.js';
import { logger } from '../src/shared/logger.js';
import { emptyStep, linearDef } from './helpers/flow-engine-fixture.js';

const wait = (key: string, kind: FlowWait['kind'], over: Partial<FlowWait> = {}): FlowWait => ({ key, kind, nodeId: 'plan', since: 1, ...over });
const limit = (since: number, over: Partial<FlowWait> = {}) => wait(`limit:plan::${since}`, 'limit_wait', { auto: true, ...over });
const recovery = (key: string) => wait(key, 'recovery');
const card = (over: Partial<FlowCard> = {}): FlowCard => ({
  id: 'run1', rev: 1, defId: 'mine', defName: '내 방식', repoId: 'repo', repoIds: ['repo'], status: 'awaiting', current: 'plan', createdAt: 1, updatedAt: 1,
  title: '제목', path: [{ id: 'plan', label: '계획', kind: 'write', fill: 'wait' }], waits: [], shown: true, ...over,
});

function tempFile(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-notices-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'notices.json');
}
function open(file: string) {
  const sent: FlowNotice[] = [];
  return { sent, notices: new FlowNotices(file, (notice) => sent.push(notice)) };
}
const kinds = (sent: FlowNotice[]) => sent.map((n) => n.kind);

test('a wait is told once, also across a restart, and the end is told', (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, '{}');
  const first = open(file);
  first.notices.start([]);
  first.notices.observe(card({ waits: [limit(100)] }));
  first.notices.observe(card({ waits: [] }));
  first.notices.observe(card({ waits: [limit(100)] }));
  assert.deepEqual(kinds(first.sent), ['limit_wait']);
  const again = open(file);
  again.notices.start([card({ waits: [limit(100), recovery('9')] })]);
  assert.deepEqual(kinds(again.sent), ['recovery']);
  const done = card({ waits: [], finishedAt: 5, status: 'done' });
  again.notices.observe(done);
  again.notices.observe({ ...done, rev: 2, shown: false });
  assert.deepEqual(kinds(again.sent), ['recovery', 'done']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
});

test('the first start after an upgrade tells nothing that was there', (t) => {
  const file = tempFile(t);
  for (const broken of [undefined, '{"run1":']) {
    if (broken !== undefined) fs.writeFileSync(file, broken);
    const { notices, sent } = open(file);
    const waiting = card({ waits: [recovery('3')] });
    const ended = card({ id: 'old', status: 'done', finishedAt: 2 });
    notices.observe(waiting);
    notices.start([waiting, ended]);
    assert.deepEqual(sent, []);
    notices.observe(ended);
    notices.observe(card({ waits: [recovery('3'), wait('4', 'approve')] }));
    assert.deepEqual(kinds(sent), ['approve']);
  }
});

test('a run that ended while the hub was off is told at the start, also when it never waited', (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, '{}');
  open(file).notices.observe(card({ status: 'running' }));
  const { notices, sent } = open(file);
  notices.start([card({ status: 'done', finishedAt: 5 })]);
  assert.deepEqual(kinds(sent), ['done']);
});

test('a chat answer, a cancelled run and one that was stopped are not told outside', (t) => {
  const { notices, sent } = open(tempFile(t));
  notices.start([]);
  for (const status of ['cancelled', 'aborted'] as const) {
    notices.observe(card({ id: status, waits: [wait('1', 'chat')] }));
    notices.observe(card({ id: status, status, finishedAt: 5 }));
  }
  assert.deepEqual(sent, []);
});

test('automatic going on that gave up is told once more', (t) => {
  const { notices, sent } = open(tempFile(t));
  notices.start([]);
  notices.observe(card({ waits: [limit(100)] }));
  for (let i = 0; i < 2; i++) notices.observe(card({ waits: [limit(100, { auto: false, autoOff: true })] }));
  assert.deepEqual(kinds(sent), ['limit_wait', 'auto_off']);
});

test('a file that cannot be written does not hold a notice back', (t) => {
  const warn = t.mock.method(logger, 'warn', () => {});
  const file = tempFile(t);
  fs.writeFileSync(file, '');
  const { notices, sent } = open(path.join(file, 'notices.json'));
  notices.start([]);
  for (let i = 0; i < 2; i++) notices.observe(card({ waits: [recovery('1')] }));
  assert.deepEqual(kinds(sent), ['recovery']);
  assert.ok(warn.mock.callCount() > 0);
});

test('a notice names the situation, the routine, the repository and the step', () => {
  const notice: FlowNotice = { kind: 'approve', defId: 'mine', defName: '내 방식', repoId: 'repo', step: '계획 승인' };
  assert.deepEqual(noticeText(notice, 'ko'), { title: '[내 방식] 승인을 기다립니다', message: 'repo · 계획 승인', level: 'warning' });
  assert.deepEqual(noticeText({ ...notice, kind: 'merge_conflict', taskId: 'T2' }, 'en'),
    { title: '[내 방식] A task could not be merged', message: 'repo · 계획 승인 · T2', level: 'error' });
  assert.deepEqual((['ko', 'en'] as const).map((language) => noticeText({ ...notice, kind: 'stray_changes', taskId: 'T2' }, language)), [
    { title: '[내 방식] 작업 대상이 아닌 곳에 변경이 있어 멈췄습니다', message: 'repo · 계획 승인 · T2', level: 'warning' },
    { title: '[내 방식] Paused: changes outside the tasks', message: 'repo · 계획 승인 · T2', level: 'warning' },
  ]);
  assert.equal(noticeText({ ...notice, kind: 'failure' }, 'en').level, 'error');
  assert.deepEqual(noticeText({ kind: 'done', defId: 'flow', defName: 'Flow', repoId: 'repo' }, 'en'),
    { title: '[Orchestration] Finished', message: 'repo', level: 'success' });
  assert.equal(noticeText({ ...notice, defId: 'sdd', defName: 'SDD' }, 'ko').title, '[SDD] 승인을 기다립니다');
});

test('a notice of a run over several repositories names their group, or the first one and how many more', (t) => {
  const { notices, sent } = open(tempFile(t));
  notices.start([]);
  const several = { repoId: 'be', repoIds: ['be', 'fe', 'portal'] };
  notices.observe(card({ ...several, waits: [wait('1', 'approve')] }));
  notices.observe(card({ ...several, repoGroupName: '상원 전체', status: 'done', finishedAt: 5 }));
  const messages = (language: 'ko' | 'en') => sent.map((notice) => noticeText(notice, language).message);
  assert.deepEqual(messages('ko'), ['be 외 2개 · 계획', '상원 전체']);
  assert.deepEqual(messages('en'), ['be and 2 more · 계획', '상원 전체']);
});

test('a notice holds no text of the request or of an error', (t) => {
  const secret = '비밀';
  const { notices, sent } = open(tempFile(t));
  notices.start([]);
  const findings = [{ severity: 'critical' as const, title: secret, detail: secret }];
  const pauses: Pause[] = [
    { visit: 1, kind: 'approve', artifactId: 'a', artifactVersion: 1, reviews: [secret], skipped: [{ nodeId: 'plan', detail: secret }] },
    { visit: 2, kind: 'conductor_ask', findings, rulings: [], summary: secret },
    { visit: 3, kind: 'limit_wait', ai: 'codex', reason: secret, threshold: secret, resetsAt: null, autoResume: true },
    { visit: 4, kind: 'recovery', reason: secret },
    { visit: 5, kind: 'repo_changed', before: secret, after: secret },
    { visit: 6, kind: 'failure', error: secret },
    { visit: 7, kind: 'review_exhausted', findings, reworkCount: 1, maxRework: 1 },
    { visit: 8, kind: 'loop_max', rounds: 1, remaining: [secret] },
    {
      visit: 10, kind: 'stray_changes', running: [],
      repos: [{ repoId: secret, worktree: secret, confirmed: 'c', files: [{ change: 'added', path: secret }], fileCount: 1, commits: [{ hash: 'h', subject: secret }], commitCount: 1 }],
    },
  ];
  const definition = linearDef('mine', [{ id: 'plan', kind: 'write', instruction: secret }]);
  const run: FlowRun = {
    id: 'run1', rev: 1, defId: 'mine', defName: 'mine', definition, instruction: secret, repoId: 'repo', repoKey: 'k', docDirId: 'docs',
    worktree: 'wt', status: 'awaiting', current: 'plan', steps: {}, artifacts: [], chat: [], decisions: [], pauseSeq: 9, createdAt: 1, updatedAt: 1,
  };
  for (const pause of pauses) notices.observe(flowCard({ ...run, steps: { plan: emptyStep('plan', { status: 'awaiting', pause }) } }));
  const tasks = { T1: { status: 'awaiting' as const, failures: 0, conflictRounds: 0, keptBranches: [], pause: { visit: 9, kind: 'merge_conflict' as const, files: [secret] } } };
  notices.observe(flowCard({ ...run, steps: { plan: emptyStep('plan', { status: 'running', tasks }) } }));
  notices.observe(flowCard({ ...run, status: 'done', finishedAt: 5 }));
  assert.deepEqual(kinds(sent), [...pauses.map((p) => p.kind), 'merge_conflict', 'done']);
  for (const language of ['ko', 'en'] as const) {
    assert.doesNotMatch(JSON.stringify(sent.map((notice) => noticeText(notice, language))), /비밀/);
  }
});
