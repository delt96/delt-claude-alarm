// Must stay the first import: it redirects the home directory before any src module reads it.
import { FEATURES, featureHub } from './helpers/hub-features-fixture.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentRequest } from '../src/flow/agents.js';
import type { FlowCard } from '../src/flow/card.js';
import type { PushPreview } from '../src/flow/push-preview.js';
import { findRepo } from '../src/flow/run-repos.js';
import type { FlowRun, JobAnswer, Pause } from '../src/flow/types.js';
import { snapshotRepo } from '../src/flow/worktree.js';
import { JOB_DONE, linearDef } from './helpers/flow-engine-fixture.js';
import { REVIEWED, jobPause, put, seenIn, trackRemote } from './helpers/flow-job-fixture.js';
import { commitFile, git, makeRepo } from './helpers/flow-multi-fixture.js';

const PORT = 7952;
const RUNS = '/api/flows/runs';
const WAIT_MS = 60_000;

/** A hub with its real HTTP server over real Git repositories, each with a bare remote; only the AIs are fake. */
async function startHub(t: TestContext, repoIds: string[]) {
  const fx = featureHub(t, PORT);
  const paths = Object.fromEntries(repoIds.map((id) => [id, makeRepo(path.join(fx.dir, 'sources', id))]));
  const bares = Object.fromEntries(repoIds.map((id) => [id, trackRemote({ root: fx.dir, paths }, id)]));
  // Local edits every run must leave alone.
  for (const folder of Object.values(paths)) put(folder, 'local-notes.txt', 'mine\n');
  fs.writeFileSync(path.join(fx.dir, 'definitions.json'), JSON.stringify([REVIEWED]));
  await fx.start({ config: { flow: { ...fx.flowConfig, repos: repoIds.map((id) => ({ id, path: paths[id] })) } } });

  async function until<T>(read: () => T | Promise<T>, ready: (value: T) => unknown, what: string): Promise<T> {
    const end = Date.now() + WAIT_MS;
    for (;;) {
      const value = await read();
      if (ready(value)) return value;
      if (Date.now() > end) assert.fail(`timed out waiting for ${what}: ${JSON.stringify(value)?.slice(0, 3000)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  const { inbox, ws } = await fx.socket();

  return {
    ...fx,
    paths,
    remoteHead: (repoId: string) => git(bares[repoId], 'rev-parse', 'refs/heads/main'),
    remoteFile: (repoId: string, file: string) => git(bares[repoId], 'show', `refs/heads/main:${file}`),
    /** A commit of someone else on the remote branch */
    teammate(repoId: string, file: string): string {
      const mate = path.join(fx.dir, 'mates', repoId);
      git(fx.dir, 'clone', '-q', '-c', 'user.name=Mate', '-c', 'user.email=mate@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', bares[repoId], mate);
      const commit = commitFile(mate, file, 'theirs\n', `team: ${file}`);
      git(mate, 'push', '-q', 'origin', 'main');
      return commit;
    },
    begin: () => fx.post(RUNS, { defId: REVIEWED.id, instruction: '두 화면의 이름을 맞춘다', repoIds, docDirId: 'docs' }),
    /** The run once it has ended or stopped after the given visit */
    stopped: (id: string, after = 0) => until(() => fx.run(id), (run) => run.finishedAt !== undefined
      || Object.values(run.steps).some(({ pause }) => pause !== undefined && pause.visit > after), 'a stop or the end'),
    async card(id: string): Promise<FlowCard> {
      return (await fx.get(RUNS)).json.runs.find((card: FlowCard) => card.id === id);
    },
    async decide(decision: object): Promise<{ ok: boolean; error?: string }> {
      const offset = inbox.length;
      ws.send(JSON.stringify({ type: 'flow_decision', ...decision }));
      return until(() => inbox.slice(offset).find((m) => m.type === 'flow_decision_result'), (found) => found !== undefined, 'the result of a decision');
    },
  };
}

for (const repoIds of [['be', 'fe'], ['be']]) {
  test(`a run over ${repoIds.length === 1 ? 'one repository' : 'two repositories'} goes from the request to the remotes`, { timeout: 150_000 }, async (t) => {
    const fx = await startHub(t, repoIds);
    const sources = () => Promise.all(repoIds.map((repoId) => snapshotRepo(fx.paths[repoId])));
    const before = await sources();
    const isMulti = repoIds.length > 1;
    const folderOf = ({ cwd }: AgentRequest, repoId: string) => (isMulti ? path.join(cwd, repoId) : cwd);
    const testDoc = path.join(fx.dir, 'notes', '테스트 문서.md');
    const theirs: Record<string, string> = {};
    const reviews: AgentRequest[] = [];
    const calls: Record<'test' | 'push', AgentRequest[]> = { test: [], push: [] };

    const mergeAndTest = (req: AgentRequest): Partial<JobAnswer> => {
      for (const repoId of repoIds) {
        const folder = folderOf(req, repoId);
        git(folder, 'fetch', '-q', 'origin');
        const merge = () => git(folder, 'merge', '-q', '--no-ff', '--no-edit', 'origin/main');
        if (repoId !== 'be') {
          merge();
          continue;
        }
        assert.throws(merge);
        assert.notEqual(git(folder, 'ls-files', '--unmerged'), '');
        commitFile(folder, 'be.txt', 'both\n', 'merge main');
      }
      fs.mkdirSync(path.dirname(testDoc));
      fs.writeFileSync(testDoc, '# 확인할 것\n');
      return {
        tests: repoIds.map((repoId) => ({ repoId, name: '단위 테스트', result: 'pass' as const, note: '' })),
        unchecked: [{ repoId: 'be', item: '화면', how: '브라우저로 연다' }],
        documents: [{ title: '테스트 문서', path: testDoc }],
      };
    };
    // Says it is done although the last repository is not pushed.
    const pushSome = (req: AgentRequest) => {
      const [left, done] = [repoIds.slice(-1), repoIds.slice(0, -1)];
      for (const repoId of calls.push.length === 1 ? done : left) git(folderOf(req, repoId), 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    };
    fx.agent.script = (req, role) => {
      if (role === 'implement') {
        for (const repoId of repoIds) {
          put(folderOf(req, repoId), `${repoId}.txt`, 'ours\n');
          theirs[repoId] = fx.teammate(repoId, repoId === 'be' ? 'be.txt' : 'team.txt');
        }
      }
      if (role === 'review') reviews.push(req);
      if (role !== 'job') return undefined;
      const step = req.brief.includes('push 단계에서 할 일') ? 'push' : 'test';
      calls[step].push(req);
      return { structured: { ...JOB_DONE, ...(step === 'test' ? mergeAndTest(req) : pushSome(req)) } };
    };

    const refused = await fx.begin();
    assert.equal(refused.status, 400, refused.text);
    assert.match(refused.text, /AI 작업 허용/);
    assert.equal((await fx.post(`${FEATURES}/flow/ai-work`, { enabled: true, confirmed: true })).status, 200);
    const begun = await fx.begin();
    assert.equal(begun.status, 201, begun.text);
    const { id } = begun.json.run as FlowRun;

    const waiting = await fx.stopped(id);
    const approval = waiting.steps.approve.pause as Extract<Pause, { kind: 'approve' }>;
    assert.equal(approval?.kind, 'approve', JSON.stringify(waiting.steps[waiting.current!]));
    assert.deepEqual([reviews.length, calls.test.length, calls.push.length], [2, 1, 0]);
    assert.match(reviews[1].brief, /\n\+both\n/);
    assert.doesNotMatch(reviews[1].brief, /team\.txt/);

    const { json: { preview } } = await fx.get(`${RUNS}/${id}/push-preview?node=approve`) as { json: { preview: PushPreview } };
    assert.deepEqual([preview.pushStep, preview.retest, preview.result!.review], ['push', 'test', { verdict: 'pass', findings: 0 }]);
    assert.deepEqual(preview.result!.merges, repoIds.map((repoId) => ({ repoId, conflicts: repoId === 'be' ? 1 : 0, merged: true })));
    assert.deepEqual(preview.repos.map(({ repoId, status, commits, before: earlier, newUpstream }) => [repoId, status, commits.length, earlier, newUpstream]),
      repoIds.map((repoId) => [repoId, 'not_pushed', 2, [], []]));
    for (const { repoId, remote } of preview.repos) assert.deepEqual([remote, fx.remoteHead(repoId)], [theirs[repoId], theirs[repoId]]);

    const approve = { runId: id, nodeId: 'approve', visit: approval.visit, action: 'approve', artifactVersion: approval.artifactVersion };
    assert.match((await fx.decide(approve)).error ?? '', /화면에서 본 내용이 빠졌거나/);
    const approved = await fx.decide({ ...approve, seen: seenIn(preview) });
    assert.equal(approved.ok, true, approved.error);

    const half = await fx.stopped(id, approval.visit);
    const stop = jobPause(half, 'push');
    const status = (repoId: string) => (repoId === repoIds.at(-1) ? 'not_pushed' : 'pushed');
    assert.deepEqual([stop.why, stop.push!.map((push) => [push.repoId, push.status])], ['not_pushed', repoIds.map((repoId) => [repoId, status(repoId)])]);
    assert.deepEqual((await fx.card(id)).waits.map(({ kind, why, nodeId }) => [kind, why, nodeId]), [['job', 'not_pushed', 'push']]);
    const headOf = Object.fromEntries(preview.repos.map(({ repoId, head }) => [repoId, head]));
    for (const repoId of repoIds) assert.equal(fx.remoteHead(repoId), status(repoId) === 'pushed' ? headOf[repoId] : theirs[repoId]);

    const again = await fx.post(`${RUNS}/${id}/resolve`, { nodeId: 'push', action: 'retry', visit: stop.visit });
    assert.equal(again.status, 200, again.text);
    const run = await fx.stopped(id, stop.visit);
    assert.equal(run.status, 'done', JSON.stringify(run.steps[run.current ?? 'push']));
    const [first, second] = calls.push;
    assert.deepEqual([calls.push.length, first.threadRef, second.threadRef?.id], [2, undefined, `thread-${fx.agent.calls.indexOf(first)}`]);
    for (const repoId of repoIds) assert.match(second.brief, new RegExp(`^- ${repoId}: ${status(repoId) === 'pushed' ? '올라감' : '올라가지 않음'} `, 'm'));

    const docs = Object.fromEntries(await Promise.all(run.artifacts.map(async (artifact) =>
      [artifact.copyOf ?? artifact.nodeId, (await fx.get(`/api/flows/artifacts/${id}/${artifact.id}`)).text] as const)));
    assert.equal(docs[testDoc], '# 확인할 것\n');
    for (const repoId of repoIds) {
      const head = headOf[repoId];
      assert.deepEqual([fx.remoteHead(repoId), findRepo(run, repoId)!.pushed], [head, head]);
      assert.equal(fx.remoteFile(repoId, `${repoId}.txt`), repoId === 'be' ? 'both' : 'ours');
      if (isMulti) assert.ok(docs.report.includes(`## 저장소: ${repoId}\n`), docs.report);
      assert.ok(docs.report.includes(`| ${repoId} | origin main | 올라감 | 1개 | ${head.slice(0, 12)} |`), docs.report);
    }
    assert.deepEqual(await sources(), before);
  });
}

test('runs saved by 1.25.0, which have no AI task, keep their cards, documents and files', async (t) => {
  const fx = featureHub(t, PORT);
  makeRepo(fx.repo);
  const homes: Record<string, string> = { '<root>/repo': fx.repo, '<root>/docs': fx.docs, '<home>': os.homedir() };
  const real = (value: string): string => {
    const home = Object.keys(homes).find((prefix) => value.startsWith(prefix));
    return home === undefined ? value : path.join(homes[home], value.slice(home.length));
  };
  const saved = Object.values(JSON.parse(
    fs.readFileSync(path.resolve('test/fixtures/runs-1.25.0.json'), 'utf8'), (_key, value) => (typeof value === 'string' ? real(value) : value),
  ) as Record<string, FlowRun>);
  const fileOf = ({ id }: FlowRun) => path.join(fx.dir, 'runs', `${id}.json`);
  fs.mkdirSync(path.join(fx.dir, 'runs'));
  for (const run of saved) {
    fs.writeFileSync(fileOf(run), JSON.stringify(run));
    for (const { id, file } of run.artifacts) fs.writeFileSync(file, `${run.id} ${id}\n`);
  }
  await fx.start({ config: { flow: fx.flowConfig } });
  // Answered only once the recovery of the saved runs is over.
  while ((await fx.post(`${RUNS}/none/cancel`)).status !== 404) await new Promise((resolve) => setTimeout(resolve, 15));

  const STEPS = [
    ['chat', 'Design', 'chat'], ['plan', 'Write plan', 'write'], ['approve', 'Approve plan', 'approve'],
    ['implement', 'Implement', 'implement'], ['final-review', 'Final review', 'review'], ['report', 'Report', 'report'],
  ];
  const cardOf = ({ id, rev, createdAt, updatedAt }: FlowRun, fills: string[], rest: object) => ({
    id, rev, defId: 'sdd', defName: 'SDD', repoId: 'repo', repoIds: ['repo'], createdAt, updatedAt, title: '할 일',
    path: STEPS.map(([stepId, label, kind], i) => ({ id: stepId, label, kind, fill: fills[i] })), shown: true, ...rest,
  });
  const done = (run: FlowRun) => cardOf(run, STEPS.map(() => 'done'), { status: 'done', current: null, finishedAt: run.finishedAt, waits: [] });
  const { visit, artifactId, artifactVersion } = saved.find(({ id }) => id === 'old-waiting')!.steps.approve.pause as Extract<Pause, { kind: 'approve' }>;
  const waits = [{ key: '2', kind: 'approve', nodeId: 'approve', since: 1137, approval: { visit, artifactId, artifactVersion } }];
  const expected: Record<string, object> = Object.fromEntries(saved.map((run) => [run.id, run.id === 'old-waiting'
    ? cardOf(run, ['done', 'done', 'wait', 'todo', 'todo', 'todo'], { status: 'awaiting', current: 'approve', waits }) : done(run)]));
  const cards: FlowCard[] = (await fx.get(RUNS)).json.runs;
  assert.deepEqual(Object.fromEntries(cards.map((card) => [card.id, card])), expected);

  for (const run of saved) {
    assert.deepEqual(await fx.run(run.id), run);
    for (const { id } of run.artifacts) assert.equal((await fx.get(`/api/flows/artifacts/${run.id}/${id}`)).text, `${run.id} ${id}\n`);
    assert.equal(fs.readFileSync(fileOf(run), 'utf8'), JSON.stringify(run));
  }
});
