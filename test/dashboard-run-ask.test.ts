import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { FlowRun, RunQuestion } from '../src/flow/types.js';
import { session } from './helpers/dashboard.js';
import { flowMeta } from './helpers/editor.js';
import { callOf, endedRun, openRoutines, questionOf, sddRun, talkingRun } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import { cleanUp } from '../src/dashboard/js/run-answers.js';

// Clicks and Enter are not taken right after the buttons have changed, so every test says when time passes.
const REST = 400;
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 26, 13, 0).getTime() });
const wait = (ms = REST) => mock.timers.tick(ms);
const press = (page: any, target: any) => { wait(); return page.click(target); };
const posts = (page: any): any[] => page.calls.filter(({ method }: any) => method === 'POST').map(({ url, body }: any) => [url, body]);

const ASK = '/api/flows/runs/r1/question';
const STOP = '/api/flows/runs/r1/question/stop';
const OPUS = { ai: 'claude', model: 'opus', effort: 'high' };
const SONNET = { ai: 'claude', model: 'sonnet', effort: 'medium' };
const SOL = { ai: 'codex', model: 'gpt-6.2-sol', effort: 'high' };
const STORED = 'claude-alarm-ask-model';

const entry = (name: string, ...roles: { model: string; effort: string }[]) => ({ name, options: roles.map(({ model, effort }) => ({ model, effort })) });
const MODELS = {
  claude: { list: [entry('Sonnet', SONNET), entry('Opus', OPUS)], readAt: 1 },
  codex: { list: [entry('Sol', SOL)], readAt: 1 },
};
const metaOf = (over: object = {}) => ({ 'GET /api/flows/meta': () => ({ body: flowMeta({ models: MODELS, ...over }) }) });

/** Opus worked first in it, and Sonnet after that */
function workedRun(over: Partial<FlowRun> = {}): FlowRun {
  const run = endedRun(over);
  run.steps.plan.attempts = [callOf('a2', { model: 'sonnet', effort: 'medium', startedAt: run.createdAt + 2 })];
  run.steps['final-review'].attempts = [callOf('a1', { startedAt: run.createdAt + 1 })];
  return run;
}

type Options = Parameters<typeof openRoutines>[0] & { run?: FlowRun; meta?: object };
async function openEnded({ run = workedRun(), meta, ...options }: Options = {}) {
  const page = await openRoutines({ language: 'en', runs: [run], ...options, replies: { ...metaOf(meta), ...options?.replies } });
  await page.click(`[data-id="run:${run.id}"]`);
  return page;
}

const cancelled = (run: FlowRun): FlowRun => {
  const finishedAt = Date.now();
  return { ...run, rev: run.rev + 1, updatedAt: finishedAt, status: 'cancelled', current: null, finishedAt };
};
const withQuestions = (run: FlowRun, ...questions: RunQuestion[]): FlowRun => ({ ...run, rev: run.rev + 1, updatedAt: run.updatedAt + 1, questions });
const running = (id: string, over: Partial<RunQuestion> = {}) => questionOf(id, { status: 'running', answer: undefined, endedAt: undefined, at: Date.now(), ...over });
const failed = (id: string, over: Partial<RunQuestion> = {}) => questionOf(id, { status: 'failed', answer: undefined, error: 'x', ...over });

function pick(page: any, role: object) {
  const select = page.$('#askModel');
  select.focus();
  select.value = JSON.stringify(role);
  select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
}

test('a question goes with Enter to the model that worked first, and the text stays until the hub took it', async () => {
  const page = await openEnded({ language: 'en' });
  assert.equal(page.$('#askModel').value, JSON.stringify(OPUS));
  wait();
  page.type('#askInput', 'Why two files?');
  await page.key('Enter', { isComposing: true });
  assert.equal(await page.key('Enter', { shiftKey: true }), false, 'a new line');
  await page.key('Enter', { repeat: true });
  assert.equal(posts(page).length, 0);
  page.reply(ASK, () => ({ status: 409, body: { error: 'Codex 5시간 90% 사용' } }));
  await page.key('Enter');
  assert.deepEqual(posts(page).at(-1), [ASK, { text: 'Why two files?', ...OPUS }]);
  assert.deepEqual([page.$('#askInput').value, page.text('#runError')], ['Why two files?', 'Codex 5시간 90% 사용']);
  page.reply(ASK, () => ({ status: 202, body: { id: 'q1' } }));
  wait();
  await page.key('Enter');
  assert.equal(posts(page).length, 2);
  assert.deepEqual([page.$('#askInput').value, page.$('#runError').hidden], ['', true]);
});

test('an empty question is not sent, and what was written while the hub took it stays', async () => {
  const page = await openEnded();
  await press(page, '#askSend');
  page.type('#askInput', ' \n');
  await press(page, '#askSend');
  assert.equal(posts(page).length, 0);
  let take!: () => void;
  const taken = new Promise<void>((done) => { take = done; });
  page.reply(ASK, (async () => { await taken; return { status: 202, body: { id: 'q1' } }; }) as any);
  page.type('#askInput', 'Why?');
  await press(page, '#askSend');
  wait(6000);
  assert.equal(page.$('#askSend').disabled, true, 'the hub reads the changes first, which can take long');
  assert.deepEqual([page.$('#runQuiet').hidden, page.text('#runDoing'), page.$('#runBusySince').hidden], [false, 'Sending…', true]);
  page.type('#askInput', 'Why? And then?');
  take();
  await page.key('Escape');
  assert.equal(page.$('#askInput').value, ' And then?');
  assert.equal(page.$('#askSend').disabled, true, 'the run does not show it yet');
  await page.push(withQuestions(workedRun(), running('q1')));
  assert.equal(page.$('#askSend').disabled, false);
  assert.equal(page.text('#runDoing'), 'Opus high is answering');
});

test('nothing is said to be sent after a refusal, or while the folder is cleaned up', async () => {
  const page = await openEnded();
  page.reply(ASK, () => ({ status: 409, body: { error: 'x' } }));
  page.type('#askInput', 'Why?');
  await press(page, '#askSend');
  assert.equal(page.$('#runQuiet').hidden, true);
  page.reply('/api/flows/runs/r1/cleanup', (() => new Promise(() => {})) as any);
  void cleanUp('r1');
  assert.deepEqual([page.$('#askSend').disabled, page.$('#runQuiet').hidden], [true, true]);
});

test('what was left unsent in the talk of the run is not a question', async () => {
  const run = talkingRun('What for?');
  const page = await openRoutines({ language: 'en', runs: [run] });
  await page.click('[data-id="run:r1"]');
  assert.equal(page.$('#askBox').hidden, true);
  page.type('#sayInput', 'half a thought');
  await page.push(cancelled(run));
  assert.deepEqual([page.$('#sayBox').hidden, page.$('#askBox').hidden, page.$('#askInput').value], [true, false, '']);
});

test('the field, the caret and the picked model stay while updates and the answer come', async () => {
  const run = workedRun();
  const page = await openEnded({ run });
  pick(page, SOL);
  page.type('#askInput', 'And the tests?');
  const input = page.$('#askInput');
  input.setSelectionRange(3, 3);
  const isKept = (when: string) => {
    assert.ok(page.$('#askInput') === input && page.document.activeElement === input, when);
    assert.deepEqual([input.value, input.selectionStart, page.$('#askModel').value], ['And the tests?', 3, JSON.stringify(SOL)], when);
  };
  const asked = withQuestions(run, running('q1'));
  await page.push(asked);
  isKept('while it is answered');
  await page.push(withQuestions(asked, questionOf('q1')));
  isKept('with the answer');
  await page.receive({ type: 'usage_limits', limits: { claude: null, codex: { fiveHour: { usedPercent: 95 } }, gemini: null } });
  isKept('with another usage');
  await page.receive({ type: 'flow_config' });
  isKept('with the models read again');
});

test('the list of models stays as it is while it has the focus', async () => {
  const page = await openEnded();
  const select = page.$('#askModel');
  select.focus();
  const before = [...select.children];
  const isSame = () => before.length === select.children.length && before.every((child, at) => child === select.children[at]);
  await page.receive({ type: 'usage_limits', limits: { claude: { fiveHour: { usedPercent: 95 } }, codex: null, gemini: null } });
  assert.ok(isSame(), 'it is open');
  page.$('#askInput').focus();
  await page.key('Shift');
  assert.ok(!isSame());
  assert.equal(select.value, JSON.stringify(OPUS));
});

test('while it is answered the button stops it, and a press right after the change does nothing', async () => {
  const run = workedRun();
  const page = await openEnded({ run });
  assert.deepEqual([page.text('#askSend'), page.$('#runQuiet').hidden], ['Ask', true]);
  wait();
  const asked = withQuestions(run, running('q1', { at: Date.now() - 120_000 }));
  await page.push(asked);
  assert.deepEqual([page.text('#askSend'), page.$('#runQuiet').hidden, page.text('#runDoing'), page.text('#runBusySince')], ['Stop', false, 'Opus high is answering', '2m']);
  assert.equal(page.$('#runWait').hidden, true, 'it does not wait for the person');
  await page.click('#askSend');
  page.type('#askInput', 'the next one');
  wait();
  await page.key('Enter');
  assert.equal(posts(page).length, 0, 'neither the early press nor Enter in the field stops it');
  page.reply(STOP, () => ({ body: { ok: true } }));
  await press(page, '#askSend');
  assert.deepEqual(posts(page), [[STOP, { questionId: 'q1' }]]);
  assert.equal(page.$('#askSend').disabled, true);
  await page.push(withQuestions(asked, questionOf('q1')));
  assert.deepEqual([page.text('#askSend'), page.$('#askSend').disabled, page.$('#runQuiet').hidden, page.$('#askInput').value], ['Ask', false, true, 'the next one']);
  await page.click('#askSend');
  await page.key('Enter');
  assert.equal(posts(page).length, 1, 'the answer has only just come');
});

test('the time beside it goes on every second, and no timer runs without a question that is answered', async () => {
  const run = workedRun();
  const begun = mock.method(globalThis, 'setInterval');
  const stopped = mock.method(globalThis, 'clearInterval');
  try {
    const page = await openEnded({ run, sessions: [session()] });
    const everySecond = () => begun.mock.calls.filter(({ arguments: args }) => args[1] === 1000).length;
    const ended = () => stopped.mock.callCount();
    assert.equal(everySecond(), 0);
    const asked = withQuestions(run, running('q1'));
    await page.push(asked);
    const shown = [];
    for (let i = 0; i < 3; i++) {
      wait(1000);
      shown.push(page.text('#runBusySince'));
    }
    assert.deepEqual(shown, ['1s', '2s', '3s']);
    await page.push({ ...asked, rev: asked.rev + 1 });
    assert.equal(everySecond(), 1, 'an update begins no second one');

    await page.click('[data-id="s1"]');
    assert.equal(ended(), 1, 'the run is not shown');
    await page.click('[data-id="run:r1"]');
    assert.deepEqual([everySecond(), page.text('#runBusySince')], [2, '3s']);
    await page.push(withQuestions({ ...asked, rev: asked.rev + 1 }, questionOf('q1')));
    assert.deepEqual([everySecond(), ended()], [2, 2]);
  } finally {
    begun.mock.restore();
    stopped.mock.restore();
  }
});

test('a refusal goes when another model is picked', async () => {
  const page = await openEnded();
  page.reply(ASK, () => ({ status: 409, body: { error: 'Claude 5시간 90% 사용' } }));
  page.type('#askInput', 'Why?');
  await press(page, '#askSend');
  assert.equal(page.text('#runError'), 'Claude 5시간 90% 사용');
  pick(page, SOL);
  assert.deepEqual([page.$('#runError').hidden, page.$('#askInput').value], [true, 'Why?']);
});

test('a failed question is asked again with its own words and the picked model', async () => {
  const run = withQuestions(workedRun(), questionOf('q1'), failed('q2', { text: 'And why Sonnet?' }));
  const page = await openEnded({ run });
  assert.equal(page.$('#askAgain').hidden, false);
  pick(page, SOL);
  page.type('#askInput', 'half a thought');
  page.reply(ASK, () => ({ status: 202, body: { id: 'q3' } }));
  await press(page, '#askAgain');
  assert.deepEqual(posts(page), [[ASK, { text: 'And why Sonnet?', ...SOL }]]);
  assert.equal(page.$('#askInput').value, 'half a thought');
  const asked = withQuestions(run, ...run.questions!, running('q3'));
  await page.push(asked);
  assert.equal(page.$('#askAgain').hidden, true);
  await page.push(withQuestions(asked, ...run.questions!, failed('q3', { status: 'stopped', error: undefined })));
  assert.equal(page.$('#askAgain').hidden, false, 'also one that was stopped');
  await page.push(withQuestions(asked, ...run.questions!, questionOf('q3')));
  assert.equal(page.$('#askAgain').hidden, true);
});

test('the model picked last is offered for the next run, and a gone one is passed over', async () => {
  const runs = [workedRun(), workedRun({ id: 'r2' })];
  const page = await openEnded({ run: runs[0], runs });
  pick(page, SOL);
  assert.equal(page.window.localStorage.getItem(STORED), JSON.stringify(SOL));
  await page.click('[data-id="run:r2"]');
  assert.equal(page.$('#askModel').value, JSON.stringify(SOL));

  const later = await openEnded({ storage: { [STORED]: SOL } });
  assert.equal(later.$('#askModel').value, JSON.stringify(SOL));
  const withoutSol = await openEnded({ storage: { [STORED]: SOL }, meta: { models: { claude: MODELS.claude } } });
  assert.equal(withoutSol.$('#askModel').value, JSON.stringify(OPUS));
  const withoutOpus = await openEnded({ storage: { [STORED]: '{broken' }, meta: { models: { claude: { list: [entry('Sonnet', SONNET)], readAt: 1 } } } });
  assert.equal(withoutOpus.$('#askModel').value, JSON.stringify(SONNET), 'the first one there is');
});

test('a model over its limit says why and can still be tried', async () => {
  const page = await openEnded({ greet: () => [{ type: 'usage_limits', limits: { claude: { fiveHour: { usedPercent: 90 } }, codex: null, gemini: null } }] });
  assert.equal(page.$('#askModel').value, JSON.stringify(OPUS));
  assert.equal(page.text('#askNote'), 'Claude 5-hour 90% used. Pick another model');
  page.type('#askInput', 'Why?');
  await press(page, '#askSend');
  assert.equal(posts(page).length, 1);
});

test('a list that failed for one AI hides nothing about the model of another', async () => {
  const gemini = { list: [], readAt: null, error: 'agy를 찾지 못함' };
  const page = await openEnded({
    meta: { models: { ...MODELS, gemini } },
    greet: () => [{ type: 'usage_limits', limits: { claude: { fiveHour: { usedPercent: 90 } }, codex: null, gemini: null } }],
  });
  assert.equal(page.text('#askNote'), 'Claude 5-hour 90% used. Pick another model');
  pick(page, SOL);
  assert.equal(page.text('#askNote'), 'Codex cannot read the code. It answers from the record the hub gives it');
  const none = await openEnded({ meta: { models: { gemini } } });
  assert.equal(none.text('#askNote'), 'The list of models could not be read: agy를 찾지 못함');
});

test('the model that was offered stays when the usage changes the order of the list', async () => {
  const page = await openEnded({ run: endedRun() });
  assert.equal(page.$('#askModel').value, JSON.stringify(SONNET), 'no model has worked, so the first one there is');
  page.type('#askInput', 'Why?');
  await page.receive({ type: 'usage_limits', limits: { claude: { fiveHour: { usedPercent: 95 } }, codex: null, gemini: null } });
  assert.equal(page.$('#askModel').querySelector('option').value, JSON.stringify(SOL), 'Claude went to the end');
  assert.equal(page.$('#askModel').value, JSON.stringify(SONNET));
  page.reply('GET /api/flows/meta', () => ({ body: flowMeta({ models: { codex: MODELS.codex } }) }));
  await page.receive({ type: 'flow_config' });
  await page.key('Shift');
  assert.equal(page.$('#askModel').value, JSON.stringify(SOL), 'it is gone');
});

test('Codex is said to see only the record', async () => {
  const page = await openEnded();
  assert.equal(page.text('#askNote'), 'It only reads and changes no code');
  pick(page, SOL);
  assert.equal(page.text('#askNote'), 'Codex cannot read the code. It answers from the record the hub gives it');
});

test('without a model list the question cannot be sent and the reason shows', async () => {
  const run = withQuestions(workedRun(), failed('q1'));
  const page = await openEnded({ run, replies: { 'GET /api/flows/meta': () => ({ status: 500, body: { error: '설정을 읽지 못함' } }) } });
  assert.equal(page.text('#askNote'), 'The list of models could not be read: 설정을 읽지 못함');
  page.type('#askInput', 'Why?');
  wait();
  await page.key('Enter');
  assert.deepEqual([page.$('#askSend').disabled, page.$('#askAgain').disabled, posts(page).length], [true, true, 0]);
  const none = await openEnded({ meta: { models: {} } });
  assert.deepEqual([none.text('#askNote'), none.$('#askSend').disabled], ['There is no model that can answer', true]);
});

test('without the hub nothing is sent, and the text stays', async () => {
  const run = withQuestions(workedRun(), failed('q1'));
  const page = await openEnded({ run });
  page.type('#askInput', 'Why?');
  wait();
  await page.drop();
  await page.key('Enter');
  assert.deepEqual([page.$('#askSend').disabled, page.$('#askAgain').disabled, page.$('#askInput').value, posts(page).length], [true, true, 'Why?', 0]);
  await page.reconnect();
  await page.push(withQuestions(run, ...run.questions!, running('q2')));
  await page.drop();
  assert.deepEqual([page.text('#askSend'), page.$('#askSend').disabled], ['Stop', true]);
});

test('a hub from 1.24 shows no question box', async () => {
  const page = await openEnded({ canAsk: false });
  assert.deepEqual([page.$('#askBox').hidden, page.$('#runCards .ended') !== null], [true, true]);
});

test('a run that failed and waits has no question box', async () => {
  const run = sddRun({ current: 'plan' });
  Object.assign(run.steps.plan, { status: 'awaiting', pause: { kind: 'failure', error: 'x', visit: 3, since: run.updatedAt } });
  run.steps.approve = { ...run.steps.approve, status: 'pending', pause: undefined };
  const page = await openEnded({ run });
  assert.deepEqual([page.$('#askBox').hidden, page.text('#runCards [data-act="retry"]') !== ''], [true, true]);
});
