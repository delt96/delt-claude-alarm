// Must stay the first import: it redirects the home directory before any src module reads it.
import { COOKIE, featureHub, gitRepo, until } from './helpers/hub-features-fixture.js';
import { mock, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { GUIDE_MARK } from '../src/flow/guide.js';
import { repositoryKey } from '../src/flow/worktree.js';
import type { FlowCard } from '../src/flow/card.js';
import type { FlowDefinition, FlowRun } from '../src/flow/types.js';
import { TelegramBot } from '../src/hub/telegram.js';
import { FLOW_DIR } from '../src/shared/constants.js';
import { PLAN_TEXT, linearDef, roleOf } from './helpers/flow-engine-fixture.js';
import { ROUNDS, playRounds, repeatDef } from './helpers/repeat-findings.js';

const PORT = 7966;
const CHAT = 1;
const WEBHOOK = 'http://webhook.invalid/';
const TELEGRAM = { enabled: true, botToken: '1:test', chatId: String(CHAT) };

type Call = { api: string; body: any; id?: number };
const calls: Call[] = [];
const webhook: Array<{ title: string; message: string }> = [];
let messageId = 100;

// Replaced for the whole file, so that nothing sent late by a stopping hub can leave the machine.
globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
  const url = String(input);
  const body = init?.body ? JSON.parse(init.body) : undefined;
  if (url === WEBHOOK) {
    webhook.push(body);
    return new Response('{}');
  }
  assert.ok(url.startsWith('https://api.telegram.org/'), url);
  const id = ++messageId;
  calls.push({ api: url.split('/').pop()!.split('?')[0], body, id });
  return new Response(JSON.stringify({ ok: true, result: { message_id: id, chat: { type: 'private' } } }));
}) as typeof fetch;
mock.method(TelegramBot.prototype, 'startPolling', () => {});

const called = (api: string) => calls.filter((c) => c.api === api).map((c) => c.body);
const buttonsOf = (body: any): string[] => body.reply_markup?.inline_keyboard.flat().map((b: any) => b.callback_data) ?? [];
const isRuling = (body: any) => buttonsOf(body)[0]?.startsWith('rf:');
const rulingMessages = () => called('sendMessage').filter(isRuling);

/** Presses a button of the screen the ruling message shows now, named by the end of its callback data. */
async function press(hub: unknown, code: string): Promise<void> {
  const screen = calls.findLast((c) => (c.api === 'sendMessage' || c.api === 'editMessageText') && isRuling(c.body));
  assert.ok(screen, 'no ruling message was sent');
  const data = buttonsOf(screen.body).find((d) => d.endsWith(`:${code}`));
  assert.ok(data, `no button "${code}"`);
  await (hub as any).telegramBot.handleCallbackQuery({
    id: 'q', data, from: { id: CHAT }, message: { message_id: screen.body.message_id ?? screen.id, chat: { id: CHAT, type: 'private' } },
  });
}

function setup(t: TestContext, defs: FlowDefinition[] = []) {
  calls.length = 0;
  webhook.length = 0;
  const fx = featureHub(t, PORT);
  gitRepo(fx.repo);
  for (const [key, value] of [['user.name', 'test'], ['user.email', 'test@example.invalid']]) git(fx.repo, 'config', key, value);
  if (defs.length > 0) fs.writeFileSync(path.join(fx.dir, 'definitions.json'), JSON.stringify(defs));
  const start = () => fx.start({ config: { language: 'en', flow: fx.flowConfig, webhooks: [{ url: WEBHOOK }], telegram: TELEGRAM } });
  const stored = (): Array<Record<string, any>> => {
    const file = path.join(fx.dir, 'telegram-rulings.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).messages : [];
  };
  async function decide(decision: object): Promise<void> {
    const { ws, inbox } = await fx.socket(COOKIE);
    ws.send(JSON.stringify({ type: 'flow_decision', ...decision }));
    const result = await until(() => inbox.find((m) => m.type === 'flow_decision_result'));
    assert.equal(result.ok, true, result.error);
    ws.close();
  }
  async function approve(runId: string): Promise<void> {
    const { steps } = await until(() => fx.run(runId), (run) => run.steps.approve.pause);
    const pause = steps.approve.pause!;
    assert.ok(pause.kind === 'approve');
    await decide({ runId, nodeId: 'approve', visit: pause.visit, action: 'approve', artifactVersion: pause.artifactVersion });
  }
  async function done(runId: string): Promise<FlowRun> {
    const deadline = Date.now() + 30_000;
    let run = await fx.run(runId);
    while (run.status !== 'done' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      run = await fx.run(runId);
    }
    if (run.status === 'done') return run;
    const steps = Object.entries(run.steps).map(([nodeId, step]) => ({
      nodeId, status: step.status, stop: step.pause?.kind,
      tasks: Object.entries(step.tasks ?? {}).map(([taskId, task]) => ({ taskId, status: task.status, stop: task.pause?.kind })),
    }));
    assert.fail(`Run ${runId} stayed ${run.status} for 30 seconds. Steps and stops ${JSON.stringify(steps)}`);
  }
  // The message number is saved after the send, so a press can rely on it.
  const asked = (count = 1) => until(stored, (list) => list.filter((m) => m.messageId !== undefined).length >= count);
  return { fx, start, stored, asked, decide, approve, done };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', stdio: 'pipe' }).trim();
}

const base = repeatDef('repeating', { autoProceed: true });
// The second approval gives way to a report, so that the run ends by itself with one.
const reporting: FlowDefinition = {
  ...base,
  nodes: base.nodes.map((node) => (node.id === 'accept' ? { id: 'report', kind: 'report', label: 'report', x: node.x, y: node.y } : node)),
  edges: base.edges.filter(({ from }) => from !== 'accept').map((edge) => (edge.to === 'accept' ? { ...edge, to: 'report' } : edge)),
};

test('one ruling on Telegram covers four rounds, also over a restart of the hub', async (t) => {
  const s = setup(t, [reporting]);
  let works = 0;
  playRounds({ agent: s.fx.agent } as Parameters<typeof playRounds>[0], ROUNDS, (req) => {
    if (req.writes) fs.writeFileSync(path.join(req.cwd, `work-${++works}.txt`), 'work\n');
    return undefined;
  });
  const first = await s.start();
  const { id } = await s.fx.startRun(reporting.id);
  // A stop answered before its run event goes out is never told of.
  await until(() => webhook.length);
  await s.approve(id);
  await s.asked();
  await press(first, 'rest');

  await first.stop();
  const second = await s.start();
  await press(second, 'p:0:k');
  await press(second, 'send');
  const run = await s.done(id);
  await until(s.stored, (list) => list[0]?.done);
  await until(() => webhook.length, (count) => count >= 3);

  assert.equal(rulingMessages().length, 1);
  assert.deepEqual(webhook.map(({ title }) => title.replace(/^\[.*?\] /, '')), ['Waiting for your approval', 'Waiting for your ruling', 'Finished']);
  const privateText = [...ROUNDS.flatMap(({ findings }) => findings.map(({ title }) => title)), ' 이유', ' 내용'];
  for (const { message } of webhook) {
    for (const phrase of privateText) assert.ok(!message.includes(phrase), phrase);
  }
  assert.equal(run.pauseSeq, 2, 'only the approval of the plan and the one ruling stopped the run');
  assert.deepEqual(run.decisions.map(({ action, via }) => [action, via]),
    [['approve', undefined], ['rule_findings', 'telegram'], ['review_reject', undefined], ['review_reject', undefined]]);
  assert.deepEqual(run.conductor!.log.filter(({ kind }) => kind === 'findings').map(({ applied, repeats }) => [applied, repeats]),
    [['auto', undefined], ['person', undefined], ['auto', 2], ['auto', 2], ['auto', 2]]);
  assert.equal(run.steps.review.reworkCount, 3);
  const reworks = s.fx.agent.calls.filter((c) => c.writes).slice(-3);
  for (const { brief } of reworks) assert.ok(brief.includes(GUIDE_MARK), brief);

  const report = run.artifacts.find((a) => a.kind === 'report')!;
  const { text } = await s.fx.get(`/api/flows/artifacts/${id}/${report.id}`);
  assert.ok(text.includes('## 남겨 둔 지적'), text);
  const kept = text.slice(text.indexOf('## 남겨 둔 지적'), text.indexOf('## 한도'));
  assert.deepEqual([...kept.matchAll(/^- \[.+?\] (.+)\n {2}.*?· ([^·\n]+)회차에 나옴/gm)].map(([, title, rounds]) => [title, rounds]), [
    ['닫기 버튼 이름이 비어 있음', '1~4'],
    ['달력에 월 이름이 빠짐', '1~2, 4'],
    ['빈 목록에 장식용 별이 표시됨', '1, 3'],
    ['이름이 길어 잘림', '4'],
  ]);
});

/** Puts the runs 1.25.0 left behind, and their documents, where the hub of the fixture reads them */
function seedOldRuns(fx: ReturnType<typeof featureHub>): Record<string, FlowRun> {
  const head = git(fx.repo, 'rev-parse', 'HEAD');
  const homes: Record<string, string> = { '<root>/repo': fx.repo, '<root>/docs': fx.docs, '<home>': process.env.HOME! };
  const real = (value: string): string => {
    if (value === '<base>' || /^<commit \d>$/.test(value)) return head;
    if (value === '<repo key>') return repositoryKey(fx.repo);
    const home = Object.keys(homes).find((prefix) => value.startsWith(prefix));
    return home === undefined ? value : path.join(homes[home], value.slice(home.length));
  };
  const saved = JSON.parse(fs.readFileSync(path.resolve('test/fixtures/runs-1.25.0.json'), 'utf8')) as Record<string, FlowRun>;
  const runs = Object.values(saved).map((run) => JSON.parse(JSON.stringify(run), (_key, value) => (typeof value === 'string' ? real(value) : value)) as FlowRun);
  fs.mkdirSync(path.join(fx.dir, 'runs'));
  git(fx.repo, 'worktree', 'add', '-q', '-b', 'flow/old-waiting', path.join(FLOW_DIR, 'worktrees', 'old-waiting'), head);
  for (const run of runs) {
    fs.writeFileSync(path.join(fx.dir, 'runs', `${run.id}.json`), JSON.stringify(run));
    for (const { id, file } of run.artifacts) fs.writeFileSync(file, id.startsWith('plan') ? PLAN_TEXT : `${run.id} ${id}\n`);
  }
  return Object.fromEntries(runs.map((run) => [run.id, run]));
}

test('runs saved by 1.25.0 keep their cards and documents, and the waiting one is finished from the dashboard', async (t) => {
  const s = setup(t);
  const saved = seedOldRuns(s.fx);
  s.fx.agent.script = (req) => {
    if (req.writes) fs.writeFileSync(path.join(req.cwd, `work-${s.fx.agent.calls.length}.txt`), 'work\n');
    return undefined;
  };
  await s.start();

  const cards: FlowCard[] = await until(async () => (await s.fx.get('/api/flows/runs')).json.runs, (runs) => runs.length === 3);
  assert.deepEqual(cards.map(({ id, status, shown, waits }) => [id, status, shown, waits.map(({ kind, ruling }) => [kind, ruling])]).sort(), [
    ['old-cleaned', 'done', true, []],
    ['old-done', 'done', true, []],
    ['old-waiting', 'awaiting', true, [['approve', undefined]]],
  ]);
  for (const [id, before] of Object.entries(saved)) {
    const { steps, artifacts, decisions } = await s.fx.run(id);
    assert.deepEqual({ steps, artifacts, decisions }, { steps: before.steps, artifacts: before.artifacts, decisions: before.decisions }, id);
    for (const artifact of before.artifacts) {
      const res = await s.fx.get(`/api/flows/artifacts/${id}/${artifact.id}`);
      assert.equal(res.text, fs.readFileSync(artifact.file, 'utf8'), artifact.id);
    }
  }

  await s.approve('old-waiting');
  await s.done('old-waiting');
});

const documentDef: FlowDefinition = {
  ...linearDef('drafting', [
    { id: 'draft', kind: 'write', ai: 'codex' },
    { id: 'review', kind: 'review', ai: 'codex', review: { reworkTo: 'draft' } },
  ], [['review', 'draft']]),
  conductor: { roles: [{ ai: 'claude' }], autoProceed: false },
};

test('a run that waited for a ruling before the upgrade is ruled from the dashboard', async (t) => {
  const s = setup(t, [documentDef]);
  playRounds({ agent: s.fx.agent } as Parameters<typeof playRounds>[0], ROUNDS.slice(0, 2).map(({ findings }, round) => ({
    findings: findings.slice(1, 3),
    rulings: [{ id: 'F1', action: round === 0 ? 'keep' : 'fix' }, { id: 'F2', action: 'fix' }],
  })));
  const ruled = (runId: string, visit: number, rulings: Record<string, 'fix' | 'keep'>) =>
    s.decide({ runId, nodeId: 'review', visit, action: 'rule_findings', rulings });
  const stopAfter = async (runId: string, visit: number) => {
    const { steps } = await until(() => s.fx.run(runId), (run) => {
      const pause = run.steps.review.pause;
      return pause?.kind === 'conductor_ask' && !pause.judging && pause.visit > visit;
    });
    return steps.review.pause!.visit;
  };

  const first = await s.start();
  const { id } = await s.fx.startRun(documentDef.id);
  const visit = await stopAfter(id, 0);
  await s.asked();
  await ruled(id, visit, { F1: 'keep', F2: 'fix' });
  const waiting = await stopAfter(id, visit);
  // So that nothing of the first hub is still on its way when the calls are cleared below.
  await s.asked(2);
  await first.stop();

  // 1.25.0 gave kept findings no number and no rounds, and sent no ruling message.
  const file = path.join(s.fx.dir, 'runs', `${id}.json`);
  const old: FlowRun = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete old.steps.review.keptSeq;
  for (const entry of old.steps.review.ruled!) {
    delete entry.id;
    delete entry.rounds;
  }
  fs.writeFileSync(file, JSON.stringify(old));
  fs.rmSync(path.join(s.fx.dir, 'telegram-rulings.json'), { force: true });
  calls.length = 0;

  await s.start();
  assert.equal((await s.fx.run(id)).steps.review.pause?.visit, waiting);
  await ruled(id, waiting, { F1: 'keep', F2: 'keep' });
  const run = await s.done(id);
  assert.equal(rulingMessages().length, 0);
  assert.deepEqual(run.steps.review.ruled!.map(({ id, action, rounds }) => [id, action, rounds]),
    [['K1', 'keep', undefined], ['K2', 'keep', [2]], ['K3', 'keep', [2]]]);
  assert.equal(s.fx.agent.calls.filter((c) => roleOf(c) === 'write').length, 2);
});
