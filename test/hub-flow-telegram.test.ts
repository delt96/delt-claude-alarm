// Must stay the first import: it redirects the home directory before any src module reads it.
import { featureHub, gitRepo } from './helpers/hub-features-fixture.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { FlowEngine } from '../src/flow/engine.js';
import { FlowError } from '../src/flow/errors.js';
import { PhotoStore } from '../src/flow/photos.js';
import type { PushPreview } from '../src/flow/push-preview.js';
import { RunStore } from '../src/flow/run-store.js';
import type { FlowDefinition, FlowRun, Pause } from '../src/flow/types.js';
import type { FlowManager } from '../src/hub/flows.js';
import type { RoutineFlow, RoutineSeen, RoutineSpot } from '../src/hub/telegram-doc.js';
import { logger } from '../src/shared/logger.js';
import { linearDef, roleOf } from './helpers/flow-engine-fixture.js';
import { FINISH, trackRemote } from './helpers/flow-job-fixture.js';
import { commitFile, git } from './helpers/flow-multi-fixture.js';

const PORT = 7955;
const UNREAD_PUSH = '푸시할 내용을 읽지 못함. 자세한 이유는 대시보드에서 확인해야 함';
const CHANGED = '저장소나 원격이 바뀌어 승인하지 않음';
const HUB_FAILED = '허브에서 처리하지 못함. 자세한 내용은 허브 로그에서 확인해야 함';
const FOLDER = 'C:\\sample\\worktrees\\repo';
const REMOTE_URL = 'https://git.example.invalid/sample/repo.git';
const LEAKING = `저장소 repo: 상태를 읽지 못함: ${FOLDER} (${REMOTE_URL})`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const APPROVING = linearDef('approving', [
  { id: 'draft', kind: 'write', ai: 'codex' },
  { id: 'approve', kind: 'approve', approve: { reworkTo: 'draft' } },
  { id: 'report', kind: 'report' },
], [['approve', 'draft']]);
const TALKING = linearDef('talking', [
  { id: 'talk', kind: 'chat', ai: 'claude' },
  { id: 'approve', kind: 'approve', approve: { reworkTo: 'talk' } },
  { id: 'report', kind: 'report' },
], [['approve', 'talk']]);

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => unknown): Promise<T> {
  const end = Date.now() + 60_000;
  do {
    const value = await read();
    if (ready(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < end);
  assert.fail('timed out waiting for the run');
}

async function setup(t: TestContext, def: FlowDefinition) {
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  for (const [key, value] of [['user.name', 'test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false']]) {
    execFileSync('git', ['config', key, value], { cwd: fx.repo, windowsHide: true });
  }
  const bare = trackRemote({ root: fx.dir, paths: { repo: fx.repo } }, 'repo');
  fs.writeFileSync(path.join(fx.dir, 'definitions.json'), JSON.stringify([def]));
  let built = 0;
  fx.agent.script = (req) => {
    if (roleOf(req) === 'implement') fs.writeFileSync(path.join(req.cwd, 'work.txt'), `work ${++built}\n`);
    if (roleOf(req) === 'job' && req.brief.includes('push 단계에서 할 일')) git(req.cwd, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    return undefined;
  };
  const hub = await fx.start({ config: { flow: { ...fx.flowConfig, allowAiWork: true } } });
  const manager = (hub as unknown as { flowManager: FlowManager }).flowManager;
  const routine: RoutineFlow = manager;
  const { id } = await fx.startRun(def.id);

  /** The run once it waits at the step, with where that stop is */
  async function stopAt(nodeId: string, after = 0) {
    const run = await waitFor(() => fx.run(id), (r) => (r.steps[nodeId].pause?.visit ?? 0) > after);
    const pause = run.steps[nodeId].pause!;
    const spot: RoutineSpot = { runId: id, nodeId, visit: pause.visit };
    return { run, pause, spot };
  }
  async function approval(after = 0) {
    const stop = await stopAt('approve', after);
    const { artifactVersion } = stop.pause as Extract<Pause, { kind: 'approve' }>;
    return { ...stop, artifactVersion };
  }
  return { fx, bare, hub, manager, routine, id, stopAt, approval };
}

async function previewOf(routine: RoutineFlow, spot: RoutineSpot): Promise<PushPreview> {
  const read = await routine.pushPreview(spot);
  assert.ok(read.ok, read.ok ? '' : read.error);
  return read.preview;
}

const seenIn = ({ repos }: PushPreview): RoutineSeen => Object.fromEntries(
  repos.map(({ repoId, head, remote, targetId }) => [repoId, { head, remote: remote!, targetId: targetId! }]));
const decisionsOf = (run: FlowRun) => run.decisions.map(({ action, via }) => [action, via]);
const pendingPhotos = (dir: string) => {
  const folder = path.join(dir, 'photos', 'pending');
  return fs.existsSync(folder) ? fs.readdirSync(folder) : [];
};

async function everyCall(routine: RoutineFlow, spot: RoutineSpot, only: 'approve' | 'chat') {
  const approvals = [
    () => routine.pushPreview(spot),
    () => routine.approve(spot, { artifactVersion: 1 }),
    () => routine.reject(spot, { artifactVersion: 1, comment: '다시', reworkTo: 'draft' }),
    () => routine.retest(spot),
  ];
  const chats = [() => routine.chatSend(spot, '답', PNG), () => routine.chatConfirm(spot)];
  const results = [];
  for (const call of only === 'approve' ? approvals : chats) results.push(await call());
  return results;
}

test('a document approval is applied only at the stop that is there, and recorded as from Telegram', async (t) => {
  const s = await setup(t, APPROVING);
  const { spot, artifactVersion, run } = await s.approval();
  assert.deepEqual(s.routine.openRuns().map(({ id }) => id), [s.id]);
  assert.equal(s.routine.readRun(s.id)?.id, s.id);
  assert.match(s.routine.readArtifact(s.id, run.artifacts.at(-1)!.id) ?? '', /write answer/);
  assert.equal(s.routine.readArtifact(s.id, 'nothing'), null);

  const decide = t.mock.method(FlowEngine.prototype, 'decide');
  const older = { ...spot, visit: spot.visit - 1 };
  for (const wrong of [older, { ...spot, nodeId: 'draft' }, { ...spot, runId: 'nothing' }]) {
    const [preview, ...rest] = await everyCall(s.routine, wrong, 'approve');
    assert.deepEqual(preview, { ok: false, error: UNREAD_PUSH });
    for (const result of rest) assert.deepEqual(result, { ok: false, error: '승인을 기다리는 정지가 아님' });
  }
  for (const result of await everyCall(s.routine, spot, 'chat')) {
    assert.deepEqual(result, { ok: false, error: '대화를 기다리는 정지가 아님' });
  }
  assert.deepEqual(pendingPhotos(s.fx.dir), []);

  const state = s.manager as unknown as { recovering: boolean; stopping: boolean };
  for (const [field, error] of [['recovering', '복구 중'], ['stopping', '작업 루틴 엔진이 멈춰 있음']] as const) {
    state[field] = true;
    const [preview, ...rest] = await everyCall(s.routine, spot, 'approve');
    assert.deepEqual(preview, { ok: false, error: UNREAD_PUSH, why: 'busy' });
    for (const result of [...rest, ...await everyCall(s.routine, spot, 'chat')]) {
      assert.deepEqual(result, { ok: false, error, why: 'busy' });
    }
    assert.equal(s.routine.openRuns().length, 1);
    state[field] = false;
  }
  assert.equal(decide.mock.callCount(), 0);

  assert.deepEqual(await s.routine.approve(spot, { artifactVersion }), { ok: true });
  assert.equal(decide.mock.calls[0].arguments[1].seen, undefined);
  const done = await waitFor(() => s.fx.run(s.id), (r) => r.status === 'done');
  assert.deepEqual(decisionsOf(done), [['approve', 'telegram']]);
  assert.deepEqual(s.routine.openRuns(), []);
});

test('a document is sent back with what was wrong', async (t) => {
  const s = await setup(t, APPROVING);
  const { spot, artifactVersion } = await s.approval();
  const empty = await s.routine.reject(spot, { artifactVersion, comment: ' ', reworkTo: 'draft' });
  assert.deepEqual(empty, { ok: false, error: '반려 사유가 비어 있음' });

  assert.deepEqual(await s.routine.reject(spot, { artifactVersion, comment: '빠진 절이 있음', reworkTo: 'draft' }), { ok: true });
  const { run } = await s.approval(spot.visit);
  const [rejection] = run.decisions;
  assert.deepEqual([rejection.action, rejection.via, rejection.comment, rejection.reworkTo], ['reject', 'telegram', '빠진 절이 있음', 'draft']);
});

test('the dashboard cannot say that a decision came from Telegram', async (t) => {
  const s = await setup(t, APPROVING);
  const { spot, artifactVersion } = await s.approval();
  const { ws, inbox } = await s.fx.socket();
  ws.send(JSON.stringify({ type: 'flow_decision', ...spot, action: 'approve', artifactVersion, via: 'telegram' }));
  const answer: any = await waitFor<any>(async () => inbox.find((m) => m.type === 'flow_decision_result'), Boolean);
  assert.deepEqual([answer.ok, answer.error], [false, '알 수 없는 필드: via']);
  assert.deepEqual((await s.fx.run(s.id)).decisions, []);
});

test('a chat takes a reply with a photo and is confirmed', async (t) => {
  const s = await setup(t, TALKING);
  const first = await s.stopAt('talk');

  const blank = await s.routine.chatSend(first.spot, '  ');
  assert.deepEqual(blank, { ok: false, error: '메시지가 비어 있음' });

  const notPhoto = await s.routine.chatSend(first.spot, '', Buffer.from('text'));
  assert.deepEqual(notPhoto, { ok: false, error: 'PNG, JPEG, GIF, WebP 사진만 붙일 수 있음' });
  const save = t.mock.method(PhotoStore.prototype, 'save', () => { throw new Error(`ENOSPC: ${FOLDER}`); });
  assert.deepEqual(await s.routine.chatSend(first.spot, '', PNG), { ok: false, error: HUB_FAILED });
  save.mock.restore();

  const send = t.mock.method(FlowEngine.prototype, 'chatSend', async () => {
    assert.equal(pendingPhotos(s.fx.dir).length, 1);
    throw new FlowError('conflict', '같은 실행의 다른 요청을 처리하는 중', undefined, 'busy');
  });
  assert.deepEqual(await s.routine.chatSend(first.spot, '', PNG), { ok: false, error: '같은 실행의 다른 요청을 처리하는 중', why: 'busy' });
  assert.deepEqual(pendingPhotos(s.fx.dir), []);
  send.mock.restore();

  assert.deepEqual(await s.routine.chatSend(first.spot, '', PNG), { ok: true });
  const second = await s.stopAt('talk', first.spot.visit);
  const said = second.run.chat.filter(({ role }) => role === 'user');
  assert.deepEqual(said.map(({ text, via, photos }) => [text, via, photos?.length]), [['', 'telegram', 1]]);
  assert.deepEqual(pendingPhotos(s.fx.dir), []);

  assert.deepEqual(await s.routine.chatSend(second.spot, '하나 더'), { ok: true });
  const third = await s.stopAt('talk', second.spot.visit);
  assert.equal(third.run.chat.findLast(({ role }) => role === 'user')?.via, 'telegram');
  assert.deepEqual(await s.routine.chatConfirm(second.spot), { ok: false, error: '대화를 기다리는 정지가 아님' });
  assert.deepEqual(await s.routine.chatConfirm(third.spot), { ok: true });
  const { run } = await s.approval();
  assert.deepEqual(decisionsOf(run), [['confirm', 'telegram']]);
});

test('a push is approved only with a target for every repository', async (t) => {
  const s = await setup(t, FINISH);
  const { spot, artifactVersion } = await s.approval();
  const seen = seenIn(await previewOf(s.routine, spot));
  assert.ok(seen.repo.targetId);
  assert.deepEqual(await s.routine.pushPreview({ ...spot, visit: spot.visit + 1 }), { ok: false, error: UNREAD_PUSH });

  const decide = t.mock.method(FlowEngine.prototype, 'decide');
  const { targetId: _targetId, ...noTarget } = seen.repo;
  const incompletes: Array<RoutineSeen | undefined> = [undefined, {}, { repo: noTarget as RoutineSeen[string] }];
  for (const incomplete of incompletes) {
    const refused = await s.routine.approve(spot, { artifactVersion, seen: incomplete });
    assert.deepEqual(refused, { ok: false, error: '푸시 대상을 확인하지 못한 저장소가 있어 승인할 수 없음' });
  }
  assert.equal(decide.mock.callCount(), 0);

  const otherTarget = await s.routine.approve(spot, { artifactVersion, seen: { repo: { ...seen.repo, targetId: 'other' } } });
  assert.deepEqual(otherTarget, { ok: false, error: CHANGED, why: 'changed' });
  assert.equal(decide.mock.calls[0].arguments[1].seen?.repo.targetId, 'other');

  const update = t.mock.method(RunStore.prototype, 'update', () => { throw new Error(`EPERM: ${FOLDER}\\run.json`); });
  assert.deepEqual(await s.routine.approve(spot, { artifactVersion, seen }), { ok: false, error: HUB_FAILED });
  update.mock.restore();
  assert.equal((await s.fx.run(s.id)).steps.approve.pause?.visit, spot.visit);

  assert.deepEqual(await s.routine.approve(spot, { artifactVersion, seen }), { ok: true });
  const done = await waitFor(() => s.fx.run(s.id), (r) => r.status === 'done');
  assert.deepEqual(decisionsOf(done), [['approve', 'telegram']]);
  assert.deepEqual(done.decisions[0].seen, { repo: { head: seen.repo.head, remote: seen.repo.remote } });
  assert.equal(git(s.bare, 'rev-parse', 'refs/heads/main'), seen.repo.head);
});

test('a push approval is refused once the remote has moved, and tested again on request', async (t) => {
  const s = await setup(t, FINISH);
  const { spot, artifactVersion } = await s.approval();
  const seen = seenIn(await previewOf(s.routine, spot));
  commitFile(s.fx.repo, 'team.txt', 'team\n');
  git(s.fx.repo, 'push', '-q', 'origin', 'main');

  assert.deepEqual(await s.routine.approve(spot, { artifactVersion, seen }), { ok: false, error: CHANGED, why: 'changed' });
  assert.deepEqual((await s.fx.run(s.id)).decisions, []);

  assert.deepEqual(await s.routine.retest(spot), { ok: true });
  const { run } = await s.approval(spot.visit);
  assert.deepEqual(decisionsOf(run), [['job_retest', 'telegram']]);
});

test('an error that may name folders or remotes is told in fixed words', async (t) => {
  const s = await setup(t, FINISH);
  const { spot, artifactVersion } = await s.approval();
  const seen = seenIn(await previewOf(s.routine, spot));
  const logged = t.mock.method(logger, 'error', () => {});

  let failure: Error = new FlowError('conflict', LEAKING);
  t.mock.method(FlowEngine.prototype, 'pushPreview', async () => { throw failure; });
  assert.deepEqual(await s.routine.pushPreview(spot), { ok: false, error: UNREAD_PUSH });
  const shown = await s.fx.get(`/api/flows/runs/${s.id}/push-preview?node=approve`);
  assert.deepEqual([shown.status, shown.json.error], [409, LEAKING]);
  failure = new FlowError('conflict', LEAKING, undefined, 'busy');
  assert.deepEqual(await s.routine.pushPreview(spot), { ok: false, error: UNREAD_PUSH, why: 'busy' });
  assert.equal(logged.mock.callCount(), 0);
  failure = new Error(LEAKING);
  assert.deepEqual(await s.routine.pushPreview(spot), { ok: false, error: UNREAD_PUSH });
  assert.equal(logged.mock.callCount(), 1);

  failure = new FlowError('conflict', LEAKING, undefined, 'changed');
  const decide = t.mock.method(FlowEngine.prototype, 'decide', async () => { throw failure; });
  assert.deepEqual(await s.routine.approve(spot, { artifactVersion, seen }), { ok: false, error: CHANGED, why: 'changed' });
  failure = new Error(LEAKING);
  assert.deepEqual(await s.routine.approve(spot, { artifactVersion, seen }), { ok: false, error: HUB_FAILED });
  assert.deepEqual(await s.routine.retest(spot), { ok: false, error: HUB_FAILED });
  assert.equal(logged.mock.callCount(), 3);
  assert.deepEqual(logged.mock.calls.map(({ arguments: [, err] }) => (err as Error).message), [LEAKING, LEAKING, LEAKING]);
  decide.mock.restore();
});
