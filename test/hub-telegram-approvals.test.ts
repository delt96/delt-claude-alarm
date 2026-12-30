// Must stay the first import: it redirects the home directory before any src module reads it.
import { buttonsOf, CHAT, fakeTelegram, routineHub, telegramTo, waitFor } from './helpers/hub-telegram.js';
import { mock, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { FlowEngine } from '../src/flow/engine.js';
import { runRepos } from '../src/flow/run-repos.js';
import type { FlowDefinition, FlowRun } from '../src/flow/types.js';
import type { HubServer } from '../src/hub/server.js';
import { TelegramBot } from '../src/hub/telegram.js';
import { JOB_DONE, deferred, linearDef } from './helpers/flow-engine-fixture.js';
import { FINISH, implementNode } from './helpers/flow-job-fixture.js';
import { commitFile, git } from './helpers/flow-multi-fixture.js';

const PORT = 7953;

const PLANNED: FlowDefinition = linearDef('planned', [
  { id: 'plan', kind: 'write', ai: 'claude', write: { plan: true } },
  { id: 'approve', kind: 'approve', approve: { reworkTo: 'plan' } },
  implementNode(),
  { id: 'report', kind: 'report' },
], [['approve', 'plan']]);

const telegram = fakeTelegram();
const polling = mock.method(TelegramBot.prototype, 'startPolling', () => {});

const managerOf = (hub: HubServer) => (hub as any).flowManager;
const decisionsOf = (run: FlowRun) => run.decisions.map(({ action, via }) => [action, via]);

async function waiting(t: TestContext, def: FlowDefinition, prepare?: (s: ReturnType<typeof routineHub>) => void) {
  const s = routineHub(t, telegram, PORT, def);
  prepare?.(s);
  const hub = await s.start();
  const { id } = await s.fx.startRun(def.id);
  const message = await s.sent('approvals');
  return { ...s, hub, id, message };
}

/** A second bare repository with the same commits */
function copyOf(s: ReturnType<typeof routineHub>): string {
  const other = path.join(s.fx.dir, 'remotes', 'other.git');
  git(s.fx.dir, 'clone', '-q', '--bare', s.bare, other);
  return other;
}

const mainOf = (bare: string) => git(bare, 'rev-parse', 'refs/heads/main');
const buttons = (message: number) => buttonsOf(telegram.shown(message)).map((data) => data.split(':').slice(3).join(':'));

test('a plan is sent back and then approved by Telegram alone', async (t) => {
  const s = await waiting(t, PLANNED);
  assert.match(telegram.shown(s.message).text, /Waiting for your approval/);
  assert.match(telegram.shown(s.message).text, /Tasks: 2/);

  await telegram.press(s.hub, s.message, 'fix');
  await telegram.reply(s.hub, s.message, { text: 'sample: split the first task' });
  const confirmation = telegram.screens('ra')[1];
  await telegram.press(s.hub, confirmation, 'c_fix');

  const { decisions: [rejection] } = await s.stopAt(s.id, 'approve', 1);
  assert.deepEqual([rejection.action, rejection.via, rejection.comment, rejection.reworkTo],
    ['reject', 'telegram', 'sample: split the first task', 'plan']);
  await waitFor(() => telegram.shown(s.message).text, (text: string) => /Sent back on Telegram/.test(text));

  const second = await s.sent('approvals', 2);
  await telegram.press(s.hub, second, 'ok');
  const run = await s.ended(s.id);
  assert.deepEqual(decisionsOf(run), [['reject', 'telegram'], ['approve', 'telegram']]);
  await waitFor(() => telegram.shown(second).text, (text: string) => /Approved on Telegram/.test(text));
  const titles = await waitFor(() => telegram.webhook.map(({ title }) => title.replace(/^\[.*?\] /, '')), (list) => list.length >= 3);
  assert.deepEqual(titles, ['Waiting for your approval', 'Waiting for your approval', 'Finished']);
  // The approval messages take the place of the plain notices.
  assert.equal(telegram.bodies('sendMessage').some((b) => !b.reply_markup && b.text.includes('Waiting for your approval')), false);
});

test('a push is approved with two presses, over a save of the settings and a restart of the hub', async (t) => {
  const s = await waiting(t, FINISH);
  assert.match(telegram.shown(s.message).text, /Waiting for your approval to push/);
  const before = mainOf(s.bare);
  const bot = telegram.botOf(s.hub);
  const saved = await s.fx.post('/api/telegram', { telegram: { ...telegramTo(), botToken: '1:test...' } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(telegram.botOf(s.hub), bot);

  await telegram.press(s.hub, s.message, 'ok');
  assert.deepEqual((await s.fx.run(s.id)).decisions, []);
  await s.hub.stop();
  const hub = await s.start();
  await telegram.press(hub, s.message, 'c_ok');

  const run = await s.ended(s.id);
  assert.deepEqual(decisionsOf(run), [['approve', 'telegram']]);
  const head = run.decisions[0].seen!.repo.head;
  assert.notEqual(head, before);
  assert.equal(mainOf(s.bare), head);
  await waitFor(() => telegram.shown(s.message).text, (text: string) => /Approved on Telegram/.test(text));
  assert.equal(telegram.screens('ra').length, 1);
});

test('problems are fixed or let be on Telegram, and the push goes out once none is left to fix', async (t) => {
  let tested = 0;
  const problem = (title: string, recommend: 'fix' | 'keep') => ({ repoId: 'repo', title, impact: 'sample', recommend, why: 'sample', ref: null });
  const s = await waiting(t, FINISH, ({ fx }) => {
    const work = fx.agent.script;
    fx.agent.script = (req, role, index) => {
      if (role !== 'job' || !req.brief.includes('test 단계에서 할 일')) return work(req, role, index);
      const decisions = tested++ === 0 ? [problem('sample: too wide', 'fix'), problem('sample: odd name', 'keep')] : [problem('sample: slow', 'keep')];
      return { structured: { ...JOB_DONE, decisions } };
    };
  });
  assert.match(telegram.shown(s.message).text, /Decide before pushing: 2[^]*1\. sample: too wide[^]*2\. sample: odd name/);
  await telegram.press(s.hub, s.message, 'go');
  await telegram.press(s.hub, s.message, 'c_pick');
  await waitFor(() => telegram.shown(s.message).text, (text: string) => /Sent back on Telegram/.test(text));

  const second = await s.sent('approvals', 1);
  assert.match(telegram.shown(second).text, /Decide before pushing: 1[^]*sample: slow/);
  await telegram.press(s.hub, second, 'pick');
  await telegram.press(s.hub, second, 'd:0:k');
  await telegram.press(s.hub, second, 'c_ok');
  const run = await s.ended(s.id);
  assert.deepEqual(run.decisions.map(({ action, via, chosen }) => [action, via, chosen?.map(({ title, choice }) => [title, choice])]), [
    ['reject', 'telegram', [['sample: too wide', 'fix'], ['sample: odd name', 'keep']]], ['approve', 'telegram', [['sample: slow', 'keep']]],
  ]);
  assert.match(run.decisions[0].comment!, /고칠 문제\n- sample: too wide/);
  assert.equal(mainOf(s.bare), run.decisions[1].seen!.repo.head);
});

test('an approval on the dashboard changes the message, whose buttons then do nothing', async (t) => {
  const s = await waiting(t, PLANNED);
  const approve = buttonsOf(telegram.shown(s.message)).find((data) => data.endsWith(':ok'))!;
  const { visit, artifactVersion } = (await s.fx.run(s.id)).steps.approve.pause as any;
  const result = await managerOf(s.hub).decide({ type: 'flow_decision', runId: s.id, nodeId: 'approve', visit, action: 'approve', artifactVersion });
  assert.equal(result.ok, true, result.error);
  await waitFor(() => telegram.shown(s.message).text, (text: string) => /Approved in the dashboard/.test(text));
  await telegram.pressData(s.hub, s.message, approve);
  assert.equal(telegram.toasts().at(-1), 'This was already approved');
  assert.deepEqual(decisionsOf(await s.ended(s.id)), [['approve', undefined]]);
});

test('a push is not approved once the remote is another than the message shows', async (t) => {
  await t.test('after a new commit on it', async (t) => {
    const s = await waiting(t, FINISH);
    commitFile(s.fx.repo, 'team.txt', 'team\n', 'sample: a commit of someone else');
    git(s.fx.repo, 'push', '-q', 'origin', 'main');
    const moved = mainOf(s.bare);
    await telegram.press(s.hub, s.message, 'ok');
    await telegram.press(s.hub, s.message, 'c_ok');

    const next = await s.sent('approvals', 1);
    assert.match(telegram.shown(next).text, /New commits on the remote of repo: 1/);
    await waitFor(() => telegram.shown(s.message).text, (text: string) => /The new contents were sent/.test(text));
    assert.deepEqual((await s.fx.run(s.id)).decisions, []);
    assert.equal(mainOf(s.bare), moved);
    await telegram.press(s.hub, next, 'more');
    assert.match(telegram.shown(next).text, /sample: a commit of someone else/);
  });

  await t.test('after only its address has changed', async (t) => {
    const s = await waiting(t, FINISH);
    const other = copyOf(s);
    const before = mainOf(s.bare);
    assert.equal(mainOf(other), before);
    git(s.fx.repo, 'remote', 'set-url', 'origin', other);
    await telegram.press(s.hub, s.message, 'ok');
    await telegram.press(s.hub, s.message, 'c_ok');

    const next = await s.sent('approvals', 1);
    assert.match(telegram.shown(next).text, /The address of the remote has changed: repo/);
    await waitFor(() => telegram.shown(s.message).text, (text: string) => /The new contents were sent/.test(text));
    assert.deepEqual((await s.fx.run(s.id)).decisions, []);

    await telegram.press(s.hub, next, 'ok');
    await telegram.press(s.hub, next, 'c_ok');
    const run = await s.ended(s.id);
    assert.equal(mainOf(other), run.decisions[0].seen!.repo.head);
    assert.equal(mainOf(s.bare), before);
  });
});

test('a push to an address of its own is never approved on Telegram', async (t) => {
  let other = '';
  const s = await waiting(t, FINISH, (made) => {
    other = copyOf(made);
    git(made.fx.repo, 'remote', 'set-url', '--push', 'origin', other);
  });

  async function refused(): Promise<void> {
    assert.match(telegram.shown(s.message).text, /a separate push address is set: repo/);
    assert.deepEqual(buttons(s.message).filter((action) => action === 'ok' || action === 'c_ok'), []);
    const [entry] = s.stored('approvals');
    assert.deepEqual([entry.canApprove, entry.blockReason], [false, ['targetUnknown']]);
    await telegram.pressData(s.hub, s.message, `ra:${entry.token}:${entry.gen}:ok`);
    assert.equal(telegram.toasts().at(-1), 'This cannot be approved on Telegram. See the reason in the message and use the dashboard.');
    assert.deepEqual((await s.fx.run(s.id)).decisions, []);
  }

  await refused();
  const mate = path.join(s.fx.dir, 'mate');
  git(s.fx.dir, 'clone', '-q', other, mate);
  for (const [key, value] of [['user.name', 'mate'], ['user.email', 'mate@example.invalid'], ['commit.gpgsign', 'false']]) git(mate, 'config', key, value);
  commitFile(mate, 'team.txt', 'team\n');
  git(mate, 'push', '-q', 'origin', 'main');
  await telegram.press(s.hub, s.message, 'reread');
  await refused();
});

test('no folder path or remote address reaches Telegram or the saved messages', async (t) => {
  const cases = [
    { name: 'the remote cannot be read', reason: /Remote not read: repo/, spoil: (s: { fx: { dir: string; repo: string } }) =>
      git(s.fx.repo, 'remote', 'set-url', 'origin', path.join(s.fx.dir, 'remotes', 'gone.git')) },
    { name: 'the run folder is on another branch', reason: /What would be pushed could not be read/, spoil: (_s: unknown, worktree: string) =>
      git(worktree, 'checkout', '-q', '-b', 'elsewhere') },
  ];
  for (const { name, reason, spoil } of cases) {
    await t.test(name, async (t) => {
      const s = await waiting(t, FINISH);
      const worktree = runRepos(await s.fx.run(s.id))[0].worktree!;
      spoil(s, worktree);
      await telegram.press(s.hub, s.message, 'ok');
      await telegram.press(s.hub, s.message, 'c_ok');

      const next = await s.sent('approvals', 1);
      assert.match(telegram.shown(next).text, reason);
      assert.equal(buttons(next).includes('ok'), false);
      await telegram.press(s.hub, next, 'reread');
      await waitFor(() => telegram.shown(s.message).text, (text: string) => /The new contents were sent/.test(text));
      await telegram.idle(s.hub);
      assert.deepEqual((await s.fx.run(s.id)).decisions, []);

      s.assertNotTold(worktree);
    });
  }
});

test('what changes while the push is being read keeps the approval message back', async (t) => {
  async function held(t: TestContext) {
    const gate = deferred();
    let reads = 0;
    const read = FlowEngine.prototype.pushPreview;
    t.mock.method(FlowEngine.prototype, 'pushPreview', async function (this: FlowEngine, runId: string, nodeId: string) {
      const first = reads++ === 0;
      const preview = await read.call(this, runId, nodeId);
      if (first) await gate.promise;
      return preview;
    });
    const s = routineHub(t, telegram, PORT, FINISH);
    const hub = await s.start();
    const { id } = await s.fx.startRun(FINISH.id);
    await waitFor(() => reads);
    const release = async () => {
      gate.resolve();
      await telegram.idle(hub);
    };
    const save = async (settings: ReturnType<typeof telegramTo>) => {
      const saved = await s.fx.post('/api/telegram', { telegram: settings });
      assert.equal(saved.status, 200, saved.text);
    };
    return { ...s, hub, id, release, save };
  }
  const approvalTexts = () => telegram.texts().filter((text) => /approval/i.test(text));

  await t.test('another chat: nothing goes to either', async (t) => {
    const s = await held(t);
    await s.save(telegramTo(2));
    await s.release();
    await waitFor(() => s.stored('approvals'), ([entry]) => entry?.done);
    assert.deepEqual([telegram.screens('ra'), approvalTexts()], [[], []]);
  });

  await t.test('Telegram turned off: nothing goes out until it is on again', async (t) => {
    const s = await held(t);
    await s.save({ ...telegramTo(), enabled: false });
    await s.release();
    assert.deepEqual([telegram.screens('ra'), approvalTexts()], [[], []]);
    assert.equal(s.stored('approvals')[0].pendingSend, true);
    await s.save(telegramTo());
    const message = await s.sent('approvals');
    assert.equal(telegram.shown(message).chat_id, String(CHAT));
  });

  await t.test('an approval on the dashboard: the answered wait is not asked', async (t) => {
    const s = await held(t);
    const { visit, artifactVersion } = (await s.fx.run(s.id)).steps.approve.pause as any;
    const { preview } = (await s.fx.get(`/api/flows/runs/${s.id}/push-preview?node=approve`)).json;
    const seen = Object.fromEntries(preview.repos.map(({ repoId, head, remote }: any) => [repoId, { head, remote }]));
    const result = await managerOf(s.hub).decide(
      { type: 'flow_decision', runId: s.id, nodeId: 'approve', visit, action: 'approve', artifactVersion, seen });
    assert.equal(result.ok, true, result.error);
    await s.ended(s.id);
    await s.release();
    await waitFor(() => s.stored('approvals'), ([entry]) => entry?.done);
    assert.deepEqual([telegram.screens('ra'), approvalTexts()], [[], []]);
  });
});

// Last in the file: it lets the bots poll the fake Telegram.
test('a press that arrives after the chat was changed is not applied', async (t) => {
  polling.mock.restore();
  for (const changed of [false, true]) {
    await t.test(changed ? 'not once the chat is another' : 'applied while the chat is the same', async (t) => {
      const s = await waiting(t, PLANNED);
      await waitFor(() => telegram.polls.length);
      const answer = telegram.polls.shift()!;
      const data = buttonsOf(telegram.shown(s.message)).find((d) => d.endsWith(':ok'));
      if (changed) {
        assert.equal((await s.fx.post('/api/telegram', { telegram: telegramTo(2) })).status, 200);
        await waitFor(() => telegram.polls.length);
      }
      const update = { update_id: 1, callback_query: {
        id: 'q', data, from: { id: CHAT }, message: { message_id: s.message, chat: { id: CHAT, type: 'private' } },
      } };
      answer([update]);

      if (changed) {
        // The stopped bot leaves the update unconfirmed, so Telegram hands it to the new bot as well.
        telegram.polls.shift()!([update]);
        await waitFor(() => telegram.polls.length);
        await telegram.idle(s.hub);
        assert.deepEqual(telegram.toasts(), []);
        const run = await s.fx.run(s.id);
        assert.deepEqual([run.decisions, run.steps.approve.pause?.kind], [[], 'approve']);
      } else {
        assert.deepEqual(decisionsOf(await s.ended(s.id)), [['approve', 'telegram']]);
      }
      for (const held of telegram.polls.splice(0)) held([]);
      await s.hub.stop();
    });
  }
});
