import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ArtifactRecord, FlowRun, Pause } from '../src/flow/types.js';
import { callOf, openRoutines, sddRun, talkingRun } from './helpers/routines.js';

// Clicks are not taken right after the buttons have changed, so every test says when time passes.
const REST = 400;
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 24, 13, 0).getTime() });
const wait = (ms = REST) => mock.timers.tick(ms);
const press = (page: any, target: any) => { wait(); return page.click(target); };
// assert.equal would print the whole page when it fails, which takes minutes.
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);
const later = (run: FlowRun): FlowRun => Object.assign(run, { rev: run.rev + 1, updatedAt: run.updatedAt + 1 });
const answers = (page: any): any[] => page.sent.filter(({ type }: any) => type === 'flow_decision');
const posts = (page: any): any[] => page.calls.filter(({ method }: any) => method === 'POST').map(({ url, body }: any) => [url, body]);
const lastAnswer = (page: any) => posts(page).at(-1) ?? answers(page).at(-1);
const total = (page: any) => answers(page).length + posts(page).length;
const refuse = (error: string) => ({ type: 'flow_decision_result', runId: 'r1', nodeId: 'approve', ok: false, error });
const taken = { type: 'flow_decision_result', runId: 'r1', nodeId: 'approve', ok: true };

type Stop = Pause extends infer P ? P extends { kind: string } ? Omit<P, 'visit'> : never : never;

/** The plan step has stopped after a design was written, so it can be skipped. */
function stoppedRun(pause: Stop, over: Partial<FlowRun> = {}): FlowRun {
  const run = sddRun({ current: 'plan', ...over });
  Object.assign(run.steps.plan, { status: 'awaiting', pause: { ...pause, visit: 3, since: run.updatedAt } });
  run.steps.approve = { ...run.steps.approve, status: 'pending', pause: undefined };
  run.artifacts = [{ id: 'chat-v1', nodeId: 'chat', version: 1, kind: 'doc', file: 'chat-v1.md', active: true, createdAt: run.createdAt }];
  return run;
}

/** The same run once plan v2 waits, after v1 was sent back */
function nextVersion(run: FlowRun): FlowRun {
  const [first] = run.artifacts;
  first.active = false;
  run.artifacts.push({ ...first, id: 'plan-v2', version: 2, active: true, createdAt: first.createdAt + 1 });
  run.steps.approve.pause = { kind: 'approve', visit: 4, since: run.updatedAt, artifactId: 'plan-v2', artifactVersion: 2 };
  return later(run);
}

async function openRun(run: FlowRun, options: Parameters<typeof openRoutines>[0] = {}) {
  const page = await openRoutines({ language: 'en', runs: [run], ...options });
  await page.click('[data-id="run:r1"]');
  return page;
}

test('each stop offers its buttons and names the stop it answers', async () => {
  const resolve = (action: string) => ['/api/flows/runs/r1/resolve', { nodeId: 'plan', action, visit: 3 }];
  const decision = (action: string) => ({ type: 'flow_decision', runId: 'r1', nodeId: 'plan', visit: 3, action });
  const finding = { severity: 'important', title: 'x', detail: '' } as const;
  const stops: [Stop, Record<string, unknown>][] = [
    [{ kind: 'failure', error: 'x' }, { retry: resolve('retry'), skip: resolve('skip'), abort: resolve('abort') }],
    [{ kind: 'repo_changed', before: 'a', after: 'b' }, { continue: decision('continue'), abort: resolve('abort') }],
    [{ kind: 'stray_changes', running: [], repos: [] }, { commit_changes: decision('commit_changes'), recheck: resolve('recheck'), abort: resolve('abort') }],
    [{ kind: 'review_exhausted', findings: [finding], reworkCount: 2, maxRework: 2 }, { proceed: decision('proceed'), extra_rework: decision('extra_rework'), abort: resolve('abort') }],
    [{ kind: 'needs_person', need: 'x', without: 'y' }, { tell: decision('tell'), go_without: decision('go_without'), abort: resolve('abort') }],
    [{ kind: 'loop_max', rounds: 5, remaining: ['x'] }, { loop_more: decision('loop_more'), abort: resolve('abort') }],
    [{ kind: 'recovery', reason: 'x' }, { retry: resolve('retry'), skip: resolve('skip'), abort: resolve('abort'), recheck: resolve('recheck') }],
  ];
  for (const [pause, expected] of stops) {
    for (const [act, answer] of Object.entries(expected)) {
      const page = await openRun(stoppedRun(pause));
      await press(page, `#runCards [data-act="${act}"]`);
      if (act === 'abort') {
        assert.equal(total(page), 0);
        assert.equal(page.text('#runCards [data-act="abort"]'), 'Stop the run?');
        await press(page, '#runCards [data-act="abort"]');
      }
      assert.deepEqual(lastAnswer(page), answer, `${pause.kind} ${act}`);
      assert.equal(total(page), 1);
    }
  }
});

test('an approval sends the version on screen, waits for the hub and keeps a refusal in sight', async () => {
  const run = sddRun();
  const page = await openRun(run);
  assert.equal(page.text('#runWaitTitle'), 'Approve Write plan v1?');
  assert.match(page.text('#runCards .facts'), /^To approveWrite plan v1 · 2 tasksRead/);
  const approve = () => page.$('#runCards [data-act="approve"]');
  await press(page, approve());
  assert.deepEqual(page.sent.at(-1), { type: 'flow_decision', runId: 'r1', nodeId: 'approve', visit: 3, action: 'approve', artifactVersion: 1 });
  assert.deepEqual([approve().disabled, page.$('#runCancel').disabled, page.text('#runSince')], [true, true, 'Sending…']);
  await page.receive(refuse('정지가 바뀌었음'));
  assert.equal(page.text('#runError'), '정지가 바뀌었음');
  assert.equal(approve().disabled, false);

  await press(page, approve());
  assert.equal(page.$('#runError').hidden, true, 'the next answer clears it');
  await page.receive(taken);
  assert.equal(approve().disabled, true, 'the run has not changed yet');
  await page.push(later(run));
  assert.equal(approve().disabled, true, 'an update from before the answer');
  delete run.steps.approve.pause;
  Object.assign(run.steps.approve, { status: 'done' });
  Object.assign(run.steps.implement, { status: 'running', startedAt: Date.now() });
  Object.assign(run, { status: 'running', current: 'implement' });
  await page.push(later(run));
  assert.equal(page.$('#runCards').children.length, 0);
  assert.equal(page.$('#runCancel').disabled, false);
  assert.equal(page.text('#runDoing'), 'Working · Implement');
});

test('the buttons come back when the hub stays silent', async () => {
  const page = await openRun(sddRun());
  await press(page, '#runCards [data-act="approve"]');
  wait(4999);
  assert.equal(page.$('#runCards [data-act="approve"]').disabled, true);
  wait(1);
  assert.equal(page.$('#runCards [data-act="approve"]').disabled, false);
});

test('a press right after the document has changed approves nothing', async () => {
  const run = sddRun();
  const page = await openRun(run);
  wait();
  await page.push(nextVersion(run));
  await page.click('#runCards [data-act="approve"]');
  assert.equal(total(page), 0);
  await press(page, '#runCards [data-act="approve"]');
  assert.deepEqual([lastAnswer(page).visit, lastAnswer(page).artifactVersion], [4, 2]);
});

test('what is being written survives updates, a refusal and another run', async () => {
  const run = sddRun();
  const page = await openRoutines({ runs: [run, sddRun({ id: 'r2' })] });
  await page.click('[data-id="run:r1"]');
  await press(page, '#runCards [data-act="fix"]');
  assert.equal(page.$('#fixSend').disabled, true, 'nothing is written');
  page.type('#fixInput', 'T2를 나눌 것');
  page.$('#fixInput').setSelectionRange(2, 2);
  const box = page.$('#fixInput');
  await page.push({ ...run, rev: run.rev + 1 });
  same(page.$('#fixInput'), box);
  assert.deepEqual([box.value, box.selectionStart], ['T2를 나눌 것', 2]);
  await page.click('[data-id="run:r2"]');
  assert.equal(page.$('#fixInput').value, '');
  await page.click('[data-id="run:r1"]');
  assert.equal(page.$('#fixInput').value, 'T2를 나눌 것');
  await press(page, '#fixSend');
  await page.receive(refuse('안 됨'));
  assert.equal(page.$('#fixInput').value, 'T2를 나눌 것');
});

test('sending it back names the step, and closing the field keeps the text', async () => {
  const page = await openRun(sddRun());
  await press(page, '#runCards [data-act="fix"]');
  same(page.document.activeElement, page.$('#fixInput'));
  assert.deepEqual([...page.$('#fixTo').options].map((o: any) => o.textContent), ['Design', 'Write plan']);
  assert.equal(page.text('#fixAgain'), 'Steps done again: Write plan → Approve plan');
  page.type('#fixInput', 'split T2');
  await page.key('Enter');
  await press(page, '#fixBox [data-act="closeFix"]');
  assert.equal(page.$('#fixBox').hidden, true);
  assert.equal(total(page), 0);
  await press(page, '#runCards [data-act="fix"]');
  assert.equal(page.$('#fixInput').value, 'split T2');
  page.$('#fixTo').value = 'chat';
  page.$('#fixTo').dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await press(page, '#fixSend');
  assert.deepEqual(lastAnswer(page), { type: 'flow_decision', runId: 'r1', nodeId: 'approve', visit: 3, action: 'reject', artifactVersion: 1, comment: 'split T2', reworkTo: 'chat' });
  await page.receive(taken);
  assert.equal(page.$('#fixInput').value, '');
});

test('a chat answer goes with Enter, not while a syllable is composed or the key is held', async () => {
  const run = talkingRun('What for?');
  const page = await openRun(run);
  wait();
  page.type('#sayInput', '이렇게');
  await page.key('Enter', { isComposing: true });
  await page.key('Enter', { repeat: true });
  await page.key('Enter', { shiftKey: true });
  assert.equal(total(page), 0);
  let answer: (value: object) => void = () => {};
  page.reply('/api/flows/runs/r1/chat', () => new Promise((resolve) => { answer = resolve; }) as any);
  assert.equal(await page.key('Enter'), true);
  assert.deepEqual(lastAnswer(page), ['/api/flows/runs/r1/chat', { nodeId: 'chat', visit: 1, text: '이렇게' }]);
  assert.equal(page.$('#sayInput').value, '이렇게', 'the hub has not taken it yet');
  page.type('#sayInput', '이렇게 and more');
  answer({ status: 202, body: { ok: true } });
  await page.click('#runTitle');
  assert.equal(page.$('#sayInput').value, ' and more');

  delete run.steps.chat.pause;
  Object.assign(run.steps.chat, { status: 'running', attempts: [callOf('a2', { termination: 'running', outcome: undefined })] });
  run.status = 'running';
  await page.push(later(run));
  assert.equal(page.text('#sayNext'), 'Waiting for Opus high. You can write ahead');
  assert.deepEqual([page.$('#sayInput').disabled, page.$('#saySend').disabled, page.$('#sayConfirm').disabled], [false, true, true]);
  await page.key('Enter');
  assert.equal(total(page), 1);
  Object.assign(run.steps.chat, { status: 'awaiting', pause: { kind: 'chat', visit: 2, since: Date.now() } });
  await page.push(later(run));
  await page.key('Enter');
  assert.equal(total(page), 1, 'the answer has only just come');
});

test('a talk in which the AI has said nothing yet asks for the message that starts it', async () => {
  const run = talkingRun('An answer of the visit before');
  run.steps.chat.startedAt = run.chat[0].at + 1;
  const page = await openRun(run);
  assert.equal(page.text('#runWaitTitle'), 'Send a message to start Design');
  run.chat.push({ nodeId: 'chat', role: 'ai', text: 'Which one?', at: run.chat[0].at + 2, attemptId: 'a1' });
  await page.push(later(run));
  assert.equal(page.text('#runWaitTitle'), 'Design needs your answer');
});

test('a talk is not confirmed over an answer that was not sent', async () => {
  const page = await openRun(talkingRun('Done?'));
  const confirm = () => [page.$('#sayConfirm').disabled, page.text('#sayNext')];
  assert.deepEqual(confirm(), [false, 'Confirming goes on to Write plan']);
  page.type('#sayInput', 'half a thou');
  assert.deepEqual(confirm(), [true, 'There is text you have not sent. Send it or delete it, then confirm']);
  await press(page, '#sayConfirm');
  assert.equal(total(page), 0);
  page.type('#sayInput', ' \n');
  assert.deepEqual(confirm(), [false, 'Confirming goes on to Write plan']);
  page.reply('/api/flows/runs/r1/chat/confirm', () => ({ body: { ok: true } }));
  await press(page, '#sayConfirm');
  assert.deepEqual(posts(page), [['/api/flows/runs/r1/chat/confirm', { nodeId: 'chat', visit: 1 }]]);
});

test('an answer cut off by a lost connection is not taken as given', async () => {
  const run = sddRun();
  const page = await openRun(run);
  await press(page, '#runCards [data-act="fix"]');
  page.type('#fixInput', 'split T2');
  await press(page, '#fixSend');
  await page.drop();
  assert.deepEqual([page.$('#fixSend').disabled, page.$('#fixInput').disabled, page.$('#runLostLine').hidden], [true, false, false]);
  page.type('#fixInput', 'split T2 now');
  await page.reconnect();
  assert.match(page.text('#runError'), /^It is not known whether your answer arrived/);
  assert.deepEqual([page.$('#fixInput').value, page.$('#fixSend').disabled, page.$('#runLostLine').hidden], ['split T2 now', false, true]);
  await page.push(nextVersion(run));
  assert.equal(page.$('#runError').hidden, true, 'the stop is another one');
  assert.deepEqual([page.$('#fixBox').hidden, page.$('#runCards [data-act="approve"]').dataset.version], [true, '2']);
  await press(page, '#runCards [data-act="fix"]');
  assert.deepEqual([page.$('#fixBox').hidden, page.$('#fixInput').value], [false, 'split T2 now']);
});

test('a field left open is closed for the next version when somebody else has answered', async () => {
  const run = sddRun();
  const page = await openRun(run, { replies: PLAN });
  await press(page, '#runCards [data-doc]');
  await press(page, '#readerFixOpen');
  page.type('#fixInput', 'split T2');
  await page.push(nextVersion(run));
  assert.deepEqual([page.$('#fixBox').hidden, page.$('#readerGone').hidden], [true, false]);
  await page.key('Escape');
  await press(page, '#runEntries [data-doc="plan-v2"]');
  assert.deepEqual([page.$('#fixBox').hidden, page.$('#readerAsk').hidden, page.$('#fixInput').value], [true, false, 'split T2']);
  assert.equal(total(page), 0);
});

test('changes that the hub did not apply are kept for the next approval', async () => {
  const run = sddRun();
  const page = await openRun(run);
  await press(page, '#runCards [data-act="fix"]');
  page.type('#fixInput', 'split T2');
  await press(page, '#fixSend');
  await page.receive(refuse('권한 검사에 걸려 답을 적용하지 못함'));
  run.steps.approve.pause = { kind: 'failure', error: 'x', permission: true, visit: 4 };
  await page.push(later(run));
  assert.equal(page.text('#runWaitTitle'), 'Approve plan is not allowed to start');
  run.steps.approve.pause = { kind: 'approve', visit: 5, artifactId: 'plan-v1', artifactVersion: 1 };
  await page.push(later(run));
  assert.equal(page.$('#fixBox').hidden, true);
  await press(page, '#runCards [data-act="fix"]');
  assert.equal(page.$('#fixInput').value, 'split T2');
  await press(page, '#fixSend');
  page.type('#fixInput', 'split T2 and T3');
  await page.receive(taken);
  assert.equal(page.$('#fixInput').value, ' and T3', 'written after it was sent');
});

test('an approval of a document that the file does not have is drawn', async () => {
  const page = await openRun(sddRun({ artifacts: [] }));
  assert.equal(page.text('#runWaitTitle'), 'Approve plan-v1 v1?');
  assert.equal(page.$('#runCards [data-act="approve"]').disabled, false);
});

test('no key alone answers a stop', async () => {
  for (const run of [sddRun(), stoppedRun({ kind: 'failure', error: 'x' }), talkingRun('x')]) {
    const page = await openRun(run);
    wait();
    for (const place of ['#runDock', '#runStream', '#railBody']) {
      page.$(place).focus();
      for (const key of ['Enter', 'Escape']) await page.key(key);
    }
    page.document.activeElement.blur();
    for (const key of ['Enter', 'Escape']) await page.key(key);
    assert.equal(total(page), 0);
  }
});

test('a run the conductor looks at can still be answered and is not yellow', async () => {
  const run = stoppedRun({ kind: 'failure', error: '<b>x</b>', judging: true, opinion: { decision: 'retry', reason: 'worth it', by: 'x' } });
  const page = await openRun(run);
  assert.equal(page.$('#runWait').hidden, true);
  assert.equal(page.text('#runDoing'), 'The conductor is deciding. You can answer first');
  assert.match(page.text('#runCards'), /<b>x<\/b>The conductor suggests: Try again\. worth it/);
  await press(page, '#runCards [data-act="retry"]');
  assert.equal(total(page), 1);
});

test('a task can be answered while the conductor looks at its step', async () => {
  const run = sddRun({ current: 'implement' });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  run.definition.nodes.find(({ id }) => id === 'implement')!.implement = { mode: 'parallel' };
  Object.assign(run.steps.implement, {
    status: 'failed', pause: { kind: 'failure', error: 'whole', visit: 5, since: run.updatedAt, judging: true },
    tasks: { T1: { status: 'failed', failures: 1, conflictRounds: 0, keptBranches: [], pause: { kind: 'failure', error: 'one', visit: 4, since: run.updatedAt } } },
  });
  const page = await openRun(run);
  assert.deepEqual([page.text('#runWaitTitle'), page.$('#runQuiet').hidden], ['T1 failed', true]);
  const cards = [...page.$('#runCards').children] as any[];
  assert.deepEqual(cards.map(({ dataset }) => dataset.task), [undefined, 'T1']);
  assert.match(cards[0].textContent, /^Implement failedThe conductor is deciding\. You can answer firstErrorwhole/);
  await press(page, cards[1].querySelector('[data-act="retry"]'));
  assert.deepEqual(lastAnswer(page), ['/api/flows/runs/r1/resolve', { nodeId: 'implement', action: 'retry', visit: 4, taskId: 'T1' }]);
});

test('a button that cannot be pressed says why, and without its folder a run can only be stopped', async () => {
  const acts = (page: any) => [...page.document.querySelectorAll('#runCards [data-act]')].map((b: any) => [b.dataset.act, b.disabled, b.classList.contains('go')]);
  const open = stoppedRun({ kind: 'failure', error: 'x' });
  open.steps.plan.attempts = [callOf('a1', { termination: 'unconfirmed' })];
  const page = await openRun(open);
  assert.deepEqual(acts(page), [['retry', true, true], ['skip', true, false], ['abort', false, false], ['recheck', false, false]]);
  assert.match(page.text('#runCards'), /Try again, Skip is not possible: Earlier AI calls/);

  const bare = await openRun(stoppedRun({ kind: 'recovery', reason: 'x' }, { worktree: undefined }));
  assert.deepEqual(acts(bare), [['abort', false, false]]);
});

test('cancelling asks once more', async () => {
  const page = await openRun(sddRun());
  await press(page, '#runCancel');
  assert.equal(page.text('#runCancel'), 'Cancel it?');
  wait(3000);
  assert.equal(page.text('#runCancel'), 'Cancel');
  await press(page, '#runCancel');
  await page.click('#runCancel');
  assert.equal(total(page), 0, 'a double press');
  await press(page, '#runCancel');
  assert.deepEqual(posts(page), [['/api/flows/runs/r1/cancel', {}]]);
});

test('a finished run offers its report and is not yellow', async () => {
  const run = sddRun({ status: 'done', current: null });
  run.finishedAt = run.createdAt + 125 * 60_000;
  delete run.steps.approve.pause;
  run.artifacts.push({ id: 'report-v1', nodeId: 'report', version: 1, kind: 'report', file: 'x', active: true, createdAt: run.finishedAt });
  const page = await openRun(run, { replies: { '/api/flows/artifacts/r1/report-v1': () => ({ text: 'All done' }) } });
  assert.deepEqual([page.$('#runWait').hidden, page.$('#runQuiet').hidden, page.$('#runCancel').hidden], [true, true, true]);
  assert.equal(page.text('#runCards'), 'Finished2h 5mRead the reportClose the cardClean up the worktree');
  await press(page, '#runCards [data-doc]');
  assert.equal(page.$('#reader').open, true);
  await page.key('Escape');
  page.reply('/api/flows/runs/r1/close', () => { throw new Error('no network'); });
  await press(page, '#runCards [data-act="close"]');
  assert.deepEqual(posts(page), [['/api/flows/runs/r1/close', {}]]);
  assert.match(page.text('#runError'), /^The card could not be closed: ./);
  page.reply('/api/flows/runs/r1/close', () => ({ body: { ok: true } }));
  await press(page, '#runCards [data-act="close"]');
  assert.equal(page.$('#runError').hidden, true);
});

const PLAN = { '/api/flows/artifacts/r1/plan-v1': () => ({ text: '# Plan' }), '/api/flows/artifacts/r1/plan-v2': () => ({ text: '# Plan 2' }) };

test('the document that waits can be approved where it is read, and says so when it is over', async () => {
  const run = sddRun();
  const page = await openRun(run, { replies: PLAN });
  const foot = () => ['#readerFoot', '#readerAsk', '#readerGone', '#fixBox'].filter((at) => !page.$(at).hidden);
  await press(page, '#runCards [data-doc]');
  assert.deepEqual(foot(), ['#readerFoot', '#readerAsk']);
  const approve = '#readerFoot [data-act="approve"]';
  await page.click(approve);
  assert.equal(total(page), 0, 'the second half of a double press');

  await press(page, '#readerFixOpen');
  page.type('#fixInput', 'split T2');
  assert.deepEqual(foot(), ['#readerFoot', '#fixBox']);
  assert.ok(page.$('#readerFoot').contains(page.$('#fixInput')));
  await page.key('Escape');
  assert.ok(page.$('#runDock').contains(page.$('#fixInput')));
  assert.equal(page.$('#fixInput').value, 'split T2');
  await press(page, '#fixBox [data-act="closeFix"]');

  await press(page, '#runCards [data-doc]');
  await press(page, approve);
  await page.receive(refuse('no'));
  assert.deepEqual([page.text('#readerError'), page.$('#reader').open], ['no', true]);
  await press(page, approve);
  await page.receive(taken);
  assert.equal(page.$('#reader').open, false);
  assert.deepEqual(answers(page).map(({ visit, artifactVersion }) => [visit, artifactVersion]), [[3, 1], [3, 1]]);

  await press(page, '#runEntries [data-doc="plan-v1"]');
  await page.push(nextVersion(run));
  assert.deepEqual(foot(), ['#readerFoot', '#readerGone']);
  assert.equal(page.text('#readerGone'), 'Already handled');
  await page.key('Escape');
  await page.click('#runEntries [data-doc="plan-v1"]');
  assert.deepEqual(foot(), [], 'it is an older version now');
});

test('the rounds of the review stand in the approval, one below the other', async () => {
  const run = sddRun();
  run.definition.nodes.splice(2, 0, { id: 'plan-review', kind: 'review', label: '<i>Plan review', x: 0, y: 0, ai: 'codex', review: { reworkTo: 'plan' } });
  run.definition.edges = run.definition.edges.flatMap((e) => (e.from === 'plan' && e.kind === 'next' ? [{ ...e, to: 'plan-review' }, { ...e, from: 'plan-review' }] : [e]));
  const at = run.updatedAt;
  const review = (version: number, verdict: 'pass' | 'reject', findings: number): ArtifactRecord =>
    ({ id: `plan-review-v${version}`, nodeId: 'plan-review', version, kind: 'doc', file: 'x', active: true, createdAt: at + version * 10, review: { verdict, findings, by: [] } });
  run.artifacts.push(review(1, 'reject', 7), review(2, 'pass', 0));
  run.conductor = { log: [{ at: at + 11, nodeId: 'plan-review', kind: 'findings', decision: '고침 6 · 둠 1 · 사람에게 0', reason: '', by: 'x', applied: 'auto' }] };
  run.decisions = [{ nodeId: 'plan-review', visit: 2, action: 'extra_rework', reworkTo: 'plan', by: 'conductor', active: false, at: at + 12 }];
  const page = await openRun(run);
  const facts = [...page.$('#runCards .facts').children].map((el: any) => el.textContent).slice(3);
  assert.deepEqual(facts, [
    '<i>Plan review', 'round 1 rejected · 7 findings · Conductor: fix 6, keep 1 · one more rework allowed', 'Read',
    '', 'round 2 passed', 'Read',
  ]);
});

test('the dock names the model that is answering, not the first of the list', async () => {
  const run = talkingRun('x', { status: 'running' });
  run.definition.nodes.find(({ id }) => id === 'chat')!.roles = [{ ai: 'gemini', model: 'gemini-4-neon-high' }, { ai: 'claude', model: 'opus' }];
  delete run.steps.chat.pause;
  run.steps.chat.status = 'running';
  const working = { termination: 'running', outcome: undefined } as const;
  const calling = callOf('a2', { ai: 'codex', model: 'gpt-6.2-sol', ...working });
  const page = await openRun(run);
  const ended = callOf('a2', { ai: 'codex', model: 'gpt-6.2-sol' });
  for (const [attempts, current, name] of [
    [[callOf('a1'), calling, callOf('a3', { side: true, ...working })], ['a2'], 'Sol high'],
    [[callOf('a1'), ended, callOf('a3', { side: true })], ['a2'], 'Sol high'], // its answer is still being saved
    [[callOf('a1')], undefined, 'Neon high'], // the next call has not been made yet
    [[], undefined, 'Neon high'],
  ] as const) {
    run.steps.chat.attempts = [...attempts];
    run.steps.chat.currentAttemptIds = current && [...current];
    await page.push(later(run));
    assert.equal(page.text('#sayNext'), `Waiting for ${name}. You can write ahead`);
  }
});

/** Two reviews stand between the plan and its approval */
function reviewedRun(): FlowRun {
  const run = sddRun();
  const review = (id: string) => ({ id, kind: 'review' as const, label: id, x: 0, y: 0, ai: 'codex' as const });
  run.definition.nodes.push(review('check'), review('second'));
  run.definition.edges = run.definition.edges.filter(({ from, kind }) => kind !== 'next' || from !== 'plan');
  for (const [from, to] of [['plan', 'check'], ['check', 'second'], ['second', 'approve']]) run.definition.edges.push({ from, to, kind: 'next' });
  const at = run.updatedAt;
  run.artifacts.push({ id: 'check-v1', nodeId: 'check', version: 1, kind: 'doc', file: 'x', active: true, createdAt: at + 1 });
  return run;
}

test('an approval says which review was skipped and why, and opens what the others wrote', async () => {
  const run = reviewedRun();
  const [, check] = run.artifacts;
  const facts = (page: any) => [...page.$('#runCards .facts').children].map((el: any) => el.textContent).slice(3);
  const old = await openRun(run);
  assert.deepEqual(facts(old), ['check', 'done', 'Read'], 'a review of a version that did not note its verdict');

  check.review = { verdict: 'skipped', findings: 1, by: ['opus high'] };
  const skip = { visit: 1, action: 'skip', active: true };
  run.decisions = [{ ...skip, nodeId: 'check', detail: 'over the <b>limit</b>', at: check.createdAt + 1 }, { ...skip, nodeId: 'second', detail: 'bad json', by: 'auto', at: check.createdAt + 2 }];
  const page = await openRun(run, { replies: { '/api/flows/artifacts/r1/check-v1': () => ({ text: 'half a review' }) } });
  assert.deepEqual(facts(page), ['check', 'Not reviewed: over the <b>limit</b>', 'Read', 'second', 'Not reviewed: bad json', '']);
  assert.equal(page.document.querySelectorAll('#runCards .facts .note').length, 2);
  await press(page, '#runCards [data-doc="check-v1"]');
  assert.deepEqual([page.text('#readerTitle'), page.text('#readerBody')], ['check', 'half a review']);
  await page.key('Escape');
  await press(page, '#runCards [data-act="approve"]');
  assert.equal(lastAnswer(page).artifactVersion, 1);
});

test('what the review of the plan left stands right below the document', async () => {
  const run = reviewedRun();
  const facts = (page: any) => [...page.$('#runCards .facts').children].map((el: any) => el.textContent);
  const before = facts(await openRun(run));
  const left = (title: string, detail: string) => ({ finding: { severity: 'important' as const, title, detail }, action: 'keep' as const, by: '지휘자' as const, left: true as const });
  run.steps.check = { ...run.steps.plan, nodeId: 'check', ruled: [
    left('<b data-evil>order', 'T2 comes <i data-evil>first'), left('no errors', 'x'), { ...left('let be', 'y'), left: undefined },
  ] };
  const page = await openRun(run);
  const shown = facts(page);
  assert.deepEqual([shown.slice(0, 3), shown.slice(6)], [before.slice(0, 3), before.slice(3)]);
  assert.deepEqual([shown[3], shown[5]], ['Left', '']);
  assert.ok(shown[4].startsWith('2 findings left unfixed'), shown[4]);
  assert.deepEqual([...page.document.querySelectorAll('#runCards .left li')].map((el: any) => el.textContent), [
    'Important <b data-evil>orderT2 comes <i data-evil>first', 'Important no errorsx',
  ]);
  assert.equal(page.document.querySelectorAll('[data-evil]').length, 0);
  const korean = await openRun(run, { language: 'ko' });
  assert.ok(facts(korean)[4].startsWith('고치지 못하고 남은 지적 2건'));
});

test('the window where a plan is read tells how much its review left', async () => {
  const run = reviewedRun();
  const left = { finding: { severity: 'important' as const, title: 'order', detail: 'x' }, action: 'keep' as const, by: '지휘자' as const, left: true as const };
  for (const [language, none, some] of [['en', 'Approve Write plan v1?', '2 findings left unfixed'], ['ko', '승인할까요? Write plan v1', '고치지 못하고 남은 지적 2건']] as const) {
    run.steps.check = { ...run.steps.plan, nodeId: 'check', ruled: [] };
    for (const [ruled, shown] of [[[], none], [[left, { ...left, finding: { ...left.finding, title: 'errors' } }], `${none} · ${some}`]] as const) {
      run.steps.check.ruled = [...ruled];
      const page = await openRun(run, { language, replies: PLAN });
      await press(page, '#runCards [data-doc]');
      assert.equal(page.text('#readerQuestion'), shown);
    }
  }
});

test('a question the conductor left to the person stands below its finding', async () => {
  const run = reviewedRun();
  const left = (title: string, reason: string) => ({ finding: { severity: 'important' as const, title, detail: 'x' }, action: 'keep' as const, by: '지휘자' as const, reason, left: true as const });
  run.steps.check = { ...run.steps.plan, nodeId: 'check', ruled: [left('order', 'Which <b data-evil>one?'), left('blank', ' ')] };
  for (const [language, name] of [['en', 'Conductor'], ['ko', '지휘자']] as const) {
    const page = await openRun(run, { language });
    const items = [...page.document.querySelectorAll('#runCards .left li')];
    assert.deepEqual(items.map((li: any) => [...li.querySelectorAll('p')].map((el: any) => el.textContent)), [['x', `${name}: Which <b data-evil>one?`], ['x']]);
    assert.equal(page.document.querySelectorAll('[data-evil]').length, 0);
  }
});

test('an approval of an earlier result is titled as one', async () => {
  const run = sddRun();
  Object.assign(run.artifacts[0], { id: 'prior-v1', nodeId: 'prior', kind: 'prior' });
  Object.assign(run.steps.approve.pause!, { artifactId: 'prior-v1' });
  const page = await openRun(run);
  assert.equal(page.text('#runWaitTitle'), 'Approve Earlier result v1?');
});

test('a changed source is named, each of them in a run over several repositories', async () => {
  const evil = '<b data-evil>x';
  const changed = { kind: 'repo_changed', before: 'a', after: 'b' } as const;
  const repos = [{ repoId: 'fe', repoPath: 'C:/src/fe' }, { repoId: evil, repoPath: evil }];
  const several = await openRun(stoppedRun({ ...changed, repos }, { repoPath: 'C:/src/be' }));
  assert.deepEqual([...several.document.querySelectorAll('#runCards .facts dd')].map((dd) => dd.textContent).filter(Boolean), ['feC:/src/fe', evil + evil]);
  assert.equal(several.$('[data-evil]'), null);
  const single = await openRun(stoppedRun(changed, { repoPath: 'C:/src/be' }));
  assert.deepEqual([...single.document.querySelectorAll('#runCards .facts dd')].map((dd) => dd.textContent).filter(Boolean), ['C:/src/be']);
});

test('changes outside the tasks are shown by repository, and one that is not right takes the commit away', async () => {
  const evil = '<b data-evil>x';
  const be = {
    repoId: 'be', worktree: 'C:/w/be', confirmed: 'c', head: 'h', tree: 't',
    files: [{ change: 'added' as const, path: evil }, { change: 'deleted' as const, path: 'old.ts' }], fileCount: 120,
    commits: [{ hash: '0123456789abcdef', subject: evil }, { hash: 'fedcba9876543210', subject: 'Merge T2: List', merge: 'T2' }], commitCount: 2,
  };
  const page = await openRun(stoppedRun({ kind: 'stray_changes', foundBy: 'T2', running: ['T3', 'T4'], repos: [be] }));
  assert.equal(page.text('#runWaitTitle'), 'Write plan: there are changes outside the task');
  const card = page.text('#runCards .ask');
  for (const text of ['after task T2', 'T3, T4', 'be', 'C:/w/be', '2 new commits', '0123456789ab', evil, 'merge of task T2 by the hub', '120 uncommitted files', '− old.ts', '118 more']) {
    assert.ok(card.includes(text), `${text} in ${card}`);
  }
  assert.equal(page.$('[data-evil]'), null);
  assert.equal(page.$('#runCards [data-act="commit_changes"]').disabled, false);

  const broken = { repoId: 'fe', worktree: 'C:/w/fe', confirmed: 'c', files: [], fileCount: 0, commits: [], commitCount: 0, blocked: '저장소 fe: git 연결이 끊김' };
  const other = await openRun(stoppedRun({ kind: 'stray_changes', running: [], repos: [be, broken] }), { language: 'ko' });
  assert.equal(other.$('#runCards [data-act="commit_changes"]').disabled, true);
  assert.equal(other.$('#runCards [data-act="recheck"]').disabled, false);
  assert.match(other.text('#runCards .ask'), /저장소 fe: git 연결이 끊김[^]*커밋하고 계속 불가: fe 저장소를 먼저 바로잡아야 함/);
});

test('what a worker needs is shown as text, and what is written for it goes along and survives updates', async () => {
  const run = stoppedRun({ kind: 'needs_person', need: '<b>DB</b> account', without: '13 tests' });
  const page = await openRun(run);
  assert.match(page.text('#runCards'), /<b>DB<\/b> account[\s\S]*13 tests/);
  const field = page.$('#runCards [data-need]');
  page.type(field, ' read .env ');
  field.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await page.push(later(run));
  assert.equal(page.$('#runCards [data-need]').value, ' read .env ');
  await press(page, '#runCards [data-act="tell"]');
  assert.deepEqual(answers(page), [{ type: 'flow_decision', runId: 'r1', nodeId: 'plan', visit: 3, action: 'tell', comment: 'read .env' }]);
});
