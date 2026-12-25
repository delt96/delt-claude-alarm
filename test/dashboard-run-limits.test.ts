import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { FlowRun, LimitWait, TaskPause } from '../src/flow/types.js';
import { openRoutines, sddRun } from './helpers/routines.js';

// Clicks are not taken right after the buttons have changed, so every test says when time passes.
const REST = 400;
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 24, 13, 0).getTime() });
const MINUTE = 60_000;
const META = 'GET /api/flows/meta';
const LIMIT = '/api/flows/runs/r1/limit';
const RESOLVE = '/api/flows/runs/r1/resolve';
const SOL = { ai: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' } as const;
const OPUS = { ai: 'claude', model: 'opus', effort: 'high' } as const;
const TAKEN = { type: 'flow_decision_result', runId: 'r1', nodeId: 'implement', ok: true };

const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done)); };
const press = (page: any, target: any) => { mock.timers.tick(REST); return page.click(target); };
// assert.equal would print the whole page when it fails, which takes minutes.
const same = (a: unknown, b: unknown, why = 'not the same element') => assert.ok(a === b, why);
const later = (run: FlowRun): FlowRun => Object.assign(run, { rev: run.rev + 1, updatedAt: run.updatedAt + 1 });
const posts = (page: any): any[] => page.calls.filter(({ method }: any) => method === 'POST').map(({ url, body }: any) => [url, body]);
const decisions = (page: any): any[] => page.sent.filter(({ type }: any) => type === 'flow_decision');
const lastAnswer = (page: any) => posts(page).at(-1);
const card = (page: any, task: string) => page.$(`#runCards [data-task="${task}"]`);
const inCard = (page: any, task: string, selector: string) => card(page, task).querySelector(selector);
const read = (el: any) => el.textContent.replace(/\s+/g, ' ').trim();

const usage = ({ codex }: { codex: number }) => {
  const snapshot = (usedPercent: number) => ({ fiveHour: { usedPercent, resetsAt: Date.now() + 90 * MINUTE }, updatedAt: Date.now() });
  return { type: 'usage_limits', limits: { claude: snapshot(20), codex: snapshot(codex), gemini: null } };
};

const meta = (over: object = {}) => ({
  models: {
    claude: { list: [{ name: 'Claude Opus', options: [OPUS] }], readAt: 1 },
    codex: { list: [{ name: 'GPT-6.2-Sol', options: [SOL] }], readAt: 1 },
    gemini: { list: [], readAt: 1 },
  },
  combos: { claude: [], codex: [], gemini: [] }, disabledAis: [], geminiWrite: null, allowFullAccess: true,
  pauseAt: { claude: 80, codex: 80, gemini: 85 }, ...over,
});

const limitWait = (over: Partial<LimitWait> = {}): LimitWait => ({
  kind: 'limit_wait', ai: 'codex', reason: 'gpt-6.2-sol xhigh: Codex 5시간 81% 사용', threshold: '5시간 사용 80% 이상이면 차단',
  resetsAt: Date.now() + 90 * MINUTE, blocked: [{ roles: [SOL], writes: true }], autoResume: true, ...over,
});

function limitedRun(nodeId: string, over: Partial<LimitWait> = {}): FlowRun {
  const run = sddRun({ status: 'limit_wait', current: nodeId });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  Object.assign(run.steps[nodeId], { status: 'limit_wait', pause: { visit: 5, since: run.updatedAt, ...limitWait(over) } });
  return run;
}

type Stop = TaskPause extends infer P ? P extends { kind: string } ? Omit<P, 'visit'> : never : never;

/** The first task waits with visit 7, the next with 8 and so on */
function stoppedTasks(pauses: Record<string, Stop | null>): FlowRun {
  const run = sddRun({ status: 'awaiting', current: 'implement' });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  run.definition.nodes.find(({ id }) => id === 'implement')!.implement = { mode: 'parallel' };
  const tasks = Object.entries(pauses).map(([id, pause], i) => [id, {
    status: !pause ? 'running' : pause.kind === 'limit_wait' ? 'limit_wait' : 'awaiting', failures: 0, conflictRounds: 0, keptBranches: [],
    ...(pause && { pause: { visit: 7 + i, since: run.updatedAt, ...pause } }),
  }]);
  Object.assign(run.steps.implement, { status: 'awaiting', tasks: Object.fromEntries(tasks) });
  return run;
}
const limitedTasks = () => stoppedTasks({ T1: limitWait(), T2: limitWait() });

const FINDINGS = [
  { id: 'F1', severity: 'important', title: 'No lock', detail: 'Two can write', file: 'src/a.ts:3' },
  { id: 'F2', severity: 'minor', title: 'Old name', detail: '' },
] as const;
const asking = {
  kind: 'conductor_ask', findings: [...FINDINGS], summary: 'Two are left',
  rulings: [{ id: 'F1', action: 'fix', reason: 'It loses text' }, { id: 'F2', action: 'ask', reason: 'A matter of taste', dupOf: 'F1' }],
} as const;

async function openRun(run: FlowRun, answer: () => any = () => ({ body: meta() })) {
  const page = await openRoutines({ language: 'en', runs: [run], replies: { [META]: answer }, greet: () => [usage({ codex: 81 })] });
  await page.click('[data-id="run:r1"]');
  return page;
}
const openWaiting = () => openRun(limitedRun('final-review'));

async function pick(page: any, select: any, name: RegExp) {
  select.value = [...select.options].find((o: any) => name.test(o.textContent)).value;
  select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await settle();
}

test('going on with another model names the list, the stop and the task', async () => {
  const page = await openRun(limitedTasks());
  assert.equal(inCard(page, 'T2', '[data-act="use"]').disabled, true, 'nothing is picked');
  await pick(page, inCard(page, 'T2', 'select'), /Opus high/);
  assert.equal(inCard(page, 'T1', 'select').value, '', 'the pick is of one task');
  await press(page, inCard(page, 'T2', '[data-act="use"]'));
  assert.deepEqual(lastAnswer(page), [LIMIT, { nodeId: 'implement', visit: 8, taskId: 'T2', action: 'use', picks: [{ list: 0, role: OPUS }] }]);
});

test('a card is not drawn anew under an open list', async () => {
  const page = await openWaiting();
  const select = page.$('#runCards select');
  select.focus();
  await page.receive(usage({ codex: 85 }));
  same(page.$('#runCards select'), select);
  select.blur();
  await settle();
  assert.match(page.text('#runCards'), /15%/);
});

test('the press that takes the focus from the list still finds its button', async () => {
  const page = await openWaiting();
  const select = page.$('#runCards select');
  select.focus();
  await pick(page, select, /Opus high/);
  await page.receive(usage({ codex: 85 }));
  const button = page.$('#runCards [data-act="use"]');
  button.focus();
  await settle();
  same(page.$('#runCards [data-act="use"]'), button);
  await press(page, button);
  assert.equal(lastAnswer(page)[1].picks[0].role.model, 'opus');
});

test('each choice sends its own request', async () => {
  const choices: [string, string, object][] = [
    ['ignore', LIMIT, { action: 'ignore' }],
    ['skip', RESOLVE, { action: 'skip' }],
    ['recheck', RESOLVE, { action: 'recheck' }],
  ];
  for (const [act, url, body] of choices) {
    const page = await openWaiting();
    await press(page, `#runCards [data-act="${act}"]`);
    assert.deepEqual(posts(page), [[url, { nodeId: 'final-review', visit: 5, ...body }]]);
  }
  for (const autoResume of [true, false]) {
    const page = await openRun(limitedRun('final-review', { autoResume }));
    const box = page.$('#runCards [data-act="auto"]');
    assert.equal(box.checked, autoResume);
    await press(page, box);
    assert.deepEqual(posts(page), [[LIMIT, { nodeId: 'final-review', visit: 5, action: 'auto', on: !autoResume }]]);
    assert.equal(page.$('#runCards [data-act="auto"]').checked, autoResume, 'the hub has not said yes yet');
  }
});

test('a press on the check box that was meant for what was there before changes nothing', async () => {
  const page = await openWaiting();
  const box = () => page.$('#runCards [data-act="auto"]');
  const label = () => box().closest('label');
  const down = () => label().dispatchEvent(new page.window.Event('pointerdown', { bubbles: true }));
  const up = async () => {
    label().dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    await settle();
  };
  mock.timers.tick(REST);
  down();
  page.resized('#runCards');
  mock.timers.tick(REST);
  await up();
  assert.deepEqual([box().checked, posts(page)], [true, []]);
  down();
  await up();
  assert.equal(posts(page).length, 1);
});

test('a card that is drawn anew keeps the focus on the same button', async () => {
  const run = limitedRun('final-review');
  const page = await openRun(run);
  const button = (act: string) => page.$(`#runCards [data-act="${act}"]`);
  const old = button('ignore');
  old.focus();
  await page.receive(usage({ codex: 85 }));
  assert.notEqual(old.isConnected, true);
  same(page.document.activeElement, button('ignore'));

  await press(page, button('recheck'));
  run.steps['final-review'].pause!.visit = 6;
  let answer: (value: object) => void = () => {};
  page.reply(`POST ${RESOLVE}`, () => new Promise((resolve) => { answer = resolve; }) as any);
  mock.timers.tick(5000);
  button('recheck').focus();
  await press(page, button('recheck'));
  assert.equal(button('recheck').disabled, true);
  await page.push(later(run));
  answer({ body: { ok: true } });
  await settle();
  assert.equal(button('recheck').dataset.visit, '6');
  same(page.document.activeElement, button('recheck'));
});

test('a pick lasts as long as its wait, for the models it was made for', async () => {
  const run = limitedRun('final-review');
  const page = await openRun(run);
  const value = () => page.$('#runCards select').value;
  await pick(page, page.$('#runCards select'), /Opus high/);
  const again = { ...run.steps['final-review'].pause!, visit: 6 } as any;
  run.steps['final-review'].pause = again;
  await page.push(later(run));
  assert.deepEqual(JSON.parse(value()), OPUS, 'the limit was only checked again');
  assert.equal(page.$('#runCards [data-act="use"]').dataset.visit, '6');
  run.steps['final-review'].pause = { ...again, visit: 7, blocked: [{ roles: [{ ai: 'gemini' }], writes: false }] };
  await page.push(later(run));
  assert.equal(value(), '', 'something else is blocked');
  run.steps['final-review'].pause = { ...again, visit: 8, since: run.updatedAt };
  await page.push(later(run));
  assert.equal(value(), '', 'another wait');
});

test('a write step has no skip', async () => {
  const page = await openRun(limitedRun('implement'));
  same(page.$('#runCards [data-act="skip"]'), null);
  assert.equal(page.$('#runCards [data-act="ignore"]').disabled, false);
});

test('an unknown reset has no check box', async () => {
  const page = await openRun(limitedRun('final-review', { resetsAt: null }));
  same(page.$('#runCards [type="checkbox"]'), null);
  assert.match(page.text('#runCards'), /The reset time is unknown/);
});

test('models that arrive late fill the box', async () => {
  let arrive: (answer: object) => void = () => {};
  const page = await openRun(limitedRun('final-review'), () => new Promise((resolve) => { arrive = resolve; }));
  const names = () => [...page.$('#runCards select').options].map(read);
  assert.deepEqual(names(), ['Pick a model']);
  arrive({ body: meta() });
  await settle();
  assert.deepEqual(names(), ['Pick a model', 'Claude Opus high', 'GPT-6.2-Sol xhigh']);
  assert.equal(page.calls.filter(({ url }: any) => url === '/api/flows/meta').length, 1);

  page.reply(META, () => ({ body: meta({ disabledAis: ['codex'], pauseAt: { claude: 80, codex: 90, gemini: 85 } }) }));
  await page.receive({ type: 'flow_config', pauseAt: { claude: 80, codex: 90, gemini: 85 } });
  assert.deepEqual(names(), ['Pick a model', 'Claude Opus high']);
  assert.match(page.text('#runCards'), /Threshold now: Codex 5-hour use of 90% or more/);
});

test('a changed pause percentage shows on the boxes of the tasks too', async () => {
  const page = await openRun(limitedTasks());
  const isTold = () => ['T1', 'T2'].map((id) => /Threshold now: Codex 5-hour use of 90% or more/.test(read(card(page, id))));
  assert.deepEqual(isTold(), [false, false]);
  await page.receive({ type: 'flow_config', pauseAt: { claude: 80, codex: 90, gemini: 85 } });
  assert.deepEqual(isTold(), [true, true]);
});

test('a list that cannot be read says why and leaves the other choices', async () => {
  const page = await openRun(limitedRun('final-review'), () => ({ status: 500, body: { error: '설정을 읽지 못함' } }));
  assert.match(page.text('#runCards'), /The list of models could not be read: 설정을 읽지 못함/);
  assert.equal(page.calls.filter(({ url }: any) => url === '/api/flows/meta').length, 1, 'not asked again and again');
  await press(page, '#runCards [data-act="ignore"]');
  assert.equal(lastAnswer(page)[1].action, 'ignore');
});

test('rulings are sent once every finding has one', async () => {
  const page = await openRun(stoppedTasks({ T1: { ...asking } as any }));
  assert.equal(page.text('#runWaitTitle'), 'Decide on the findings of T1');
  const send = () => page.$('#runCards [data-act="rule_findings"]');
  const pressed = () => [...page.document.querySelectorAll('#runCards [aria-pressed="true"]')].map((b: any) => [b.closest('[data-finding]').dataset.finding, b.dataset.rule]);
  const choose = (id: string, action: string) => press(page, `#runCards [data-finding="${id}"] [data-rule="${action}"]`);
  const text = page.text('#runCards');
  for (const part of ['Important', 'F1 No lock', 'Two can write', 'src/a.ts:3', 'It loses text', 'A matter of taste', 'Same as F1']) assert.ok(text.includes(part), part);
  assert.deepEqual([pressed(), send().disabled], [[['F1', 'fix']], true]);
  const shown = card(page, 'T1');
  await choose('F2', 'fix');
  await choose('F1', 'keep');
  await choose('F1', 'fix');
  await choose('F2', 'keep');
  same(card(page, 'T1'), shown);
  assert.deepEqual([pressed(), send().disabled], [[['F1', 'fix'], ['F2', 'keep']], false]);
  await press(page, send());
  const rules = [...page.document.querySelectorAll('#runCards [data-rule]')] as any[];
  assert.ok(rules.every(({ disabled }) => disabled), 'what is on its way does not change');
  assert.deepEqual(decisions(page), [{
    type: 'flow_decision', runId: 'r1', nodeId: 'implement', visit: 7, action: 'rule_findings', taskId: 'T1', rulings: { F1: 'fix', F2: 'keep' },
  }]);
});

test('stopped tasks stand in the order of the plan and are answered one by one', async () => {
  const conflict = { kind: 'merge_conflict', files: ['src/a.ts'] } as any;
  const run = stoppedTasks({ T3: { kind: 'failure', error: 'x' } as any, T2: { ...asking } as any, T1: conflict, T4: null });
  run.artifacts[0].tasks = ['T1', 'T2', 'T3', 'T4'].map((id) => ({ id, title: `Task ${id}`, body: '', done: '' }));
  const page = await openRun(run);
  const shown = () => [...page.$('#runCards').children].map((el: any) => el.dataset.task);
  assert.deepEqual(shown(), ['T1', 'T2', 'T3']);
  assert.deepEqual([page.text('#runWaitTitle'), page.$('#runQuiet').hidden], ['3 things wait for your answer', true]);
  assert.match(read(card(page, 'T1')), /TaskT1 Task T1.*Files in conflictsrc\/a\.ts.*The other tasks go on · Stopping ends the whole run/);
  await press(page, inCard(page, 'T2', '[data-finding="F2"] [data-rule="keep"]'));
  await press(page, inCard(page, 'T1', '[data-act="rework_task"]'));
  assert.deepEqual(decisions(page), [{ type: 'flow_decision', runId: 'r1', nodeId: 'implement', visit: 9, action: 'rework_task', taskId: 'T1' }]);
  await page.receive(TAKEN);
  const kept = card(page, 'T2');
  Object.assign(run.steps.implement.tasks!.T1, { status: 'queued', pause: undefined });
  run.steps.implement.tasks!.T4.status = 'merged';
  await page.push(later(run));
  assert.deepEqual(shown(), ['T2', 'T3']);
  same(card(page, 'T2'), kept, 'the place that was scrolled to would go with it');
  assert.doesNotMatch(read(kept), /The other tasks go on/);
  assert.equal(inCard(page, 'T2', '[data-act="rule_findings"]').disabled, false, 'its picks are there');
  await press(page, inCard(page, 'T3', '[data-act="retry"]'));
  assert.deepEqual(lastAnswer(page), [RESOLVE, { nodeId: 'implement', action: 'retry', visit: 7, taskId: 'T3' }]);
});

test('a wait that 1.20.0 copied onto the step is shown for its task alone', async () => {
  const run = limitedTasks();
  delete run.steps.implement.tasks!.T2;
  Object.assign(run.steps.implement, { status: 'limit_wait', pause: { visit: 6, ...limitWait({ blocked: undefined }) } });
  const page = await openRun(run);
  assert.deepEqual([...page.$('#runCards').children].map((el: any) => el.dataset.task), ['T1']);
  assert.equal(page.text('#runWaitTitle'), 'T1 is paused at a usage limit');
  assert.doesNotMatch(page.text('#runCards'), /The other tasks go on/);
});

test('a refused choice says why and keeps the pick', async () => {
  const page = await openWaiting();
  const controls = () => [...page.document.querySelectorAll('#runCards [data-act]')].map((el: any) => [el.dataset.act, el.disabled]);
  await pick(page, page.$('#runCards select'), /Opus high/);
  for (const act of ['use', 'ignore', 'skip', 'recheck']) {
    let answer: (value: object) => void = () => {};
    page.reply(`POST ${['use', 'ignore'].includes(act) ? LIMIT : RESOLVE}`, () => new Promise((resolve) => { answer = resolve; }) as any);
    await press(page, `#runCards [data-act="${act}"]`);
    assert.ok(controls().every(([name, disabled]) => disabled || name === 'auto'), `${act} is on its way`);
    answer({ status: 409, body: { error: `${act} <b>` } });
    await settle();
    assert.equal(page.text('#runError'), `${act} <b>`);
    assert.deepEqual(JSON.parse(page.$('#runCards select').value), OPUS);
    assert.equal(page.$('#runCards [data-act="use"]').disabled, false);
  }
});

test('two waiting reviewers are picked in one card, and one of them is enough', async () => {
  const NEON = { ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' } as const;
  const run = limitedRun('final-review', { blocked: [{ roles: [SOL, NEON], writes: false }, { roles: [NEON], writes: false }] });
  const page = await openRun(run);
  const selects = () => [...page.document.querySelectorAll('#runCards select')] as any[];
  assert.deepEqual(selects().map((select) => select.previousElementSibling.textContent), ['Sol xhigh → Neon high', 'Neon high']);
  const use = '#runCards [data-act="use"]';
  assert.equal(page.$(use).disabled, true);
  await pick(page, selects()[1], /Opus high/);
  assert.deepEqual(selects().map(({ value }) => value !== ''), [false, true]);
  page.reply(`POST ${LIMIT}`, () => ({ status: 409, body: { error: 'x' } }));
  await press(page, use);
  assert.deepEqual(lastAnswer(page)[1].picks, [{ list: 1, role: OPUS }]);
  await pick(page, selects()[0], /Opus high/);
  await press(page, use);
  assert.deepEqual(lastAnswer(page)[1].picks, [{ list: 0, role: OPUS }, { list: 1, role: OPUS }]);
});

test('the check box and checking again name their task', async () => {
  const page = await openRun(stoppedTasks({ T1: limitWait(), T2: limitWait({ autoResume: undefined }) }));
  assert.deepEqual(['T1', 'T2'].map((id) => inCard(page, id, '[data-act="auto"]').checked), [true, false], 'a wait of an older version ends only by hand');
  assert.equal(page.$('#runCards [data-act="skip"]'), null);
  page.reply(`POST ${LIMIT}`, () => ({ status: 409, body: { error: 'x' } }));
  await press(page, inCard(page, 'T2', '[data-act="auto"]'));
  assert.deepEqual(lastAnswer(page), [LIMIT, { nodeId: 'implement', visit: 8, taskId: 'T2', action: 'auto', on: true }]);
  await press(page, inCard(page, 'T1', '[data-act="recheck"]'));
  assert.deepEqual(lastAnswer(page), [RESOLVE, { nodeId: 'implement', visit: 7, taskId: 'T1', action: 'recheck' }]);
});

test('the card tells why something in it cannot be done', async () => {
  const cannotSkip = limitedRun('final-review');
  cannotSkip.steps['final-review'].retryBlockedReason = 'no commit';
  let page = await openRun(cannotSkip);
  assert.equal(page.$('#runCards [data-act="skip"]').disabled, true);
  assert.match(page.text('#runCards'), /Skip is not possible: no commit/);

  const turnedOff = limitedRun('final-review', { autoResume: false });
  turnedOff.steps['final-review'].limitAuto = { checks: 3, off: true };
  page = await openRun(turnedOff);
  assert.match(page.text('#runCards'), /Turned off: it was still blocked after 3 checks/);

  const models = { ...meta().models, gemini: { list: [{ name: 'Neon', options: [{ ai: 'gemini', model: 'gemini-4-neon-high', effort: 'high' }] }], readAt: 1 } };
  page = await openRun(limitedRun('implement'), () => ({ body: meta({ models }) }));
  assert.deepEqual([...page.$('#runCards select').options].filter((o: any) => o.disabled).map(read), ['Neon high']);
  assert.match(page.text('#runCards'), /Gemini has not been measured to write safely/);
});

test('a wait saved by an older version asks for another check', async () => {
  const run = limitedRun('final-review', { blocked: undefined, autoResume: undefined });
  Object.assign(run.definition.nodes.find(({ id }) => id === 'final-review')!, { roles: [SOL], review: { more: [[OPUS]] } });
  const page = await openRun(run);
  assert.match(page.text('#runCards'), /stopped by an older version, so it is not known what is blocked\. Press Check again/);
  assert.deepEqual([...page.document.querySelectorAll('#runCards [data-act]')].map((el: any) => el.dataset.act), ['auto', 'skip', 'recheck', 'abort']);
  assert.equal(page.$('#runCards [data-act="auto"]').checked, false);
});

test('the rulings of a step outlast an update and a refusal, and go with their stop', async () => {
  const run = sddRun({ current: 'final-review' });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  const step = run.steps['final-review'];
  Object.assign(step, { status: 'awaiting', pause: { ...asking, visit: 7, since: run.updatedAt } });
  const page = await openRun(run);
  const pressed = () => [...page.document.querySelectorAll('#runCards [aria-pressed="true"]')].map((b: any) => b.dataset.rule);
  await press(page, '#runCards [data-finding="F2"] [data-rule="keep"]');
  await page.push(later(run));
  assert.deepEqual(pressed(), ['fix', 'keep']);
  await press(page, '#runCards [data-act="rule_findings"]');
  assert.deepEqual(decisions(page), [{ type: 'flow_decision', runId: 'r1', nodeId: 'final-review', visit: 7, action: 'rule_findings', rulings: { F1: 'fix', F2: 'keep' } }]);
  await page.receive({ ...TAKEN, nodeId: 'final-review', ok: false, error: 'no' });
  assert.deepEqual([pressed(), page.$('#runCards [data-act="rule_findings"]').disabled], [['fix', 'keep'], false]);
  await press(page, '#runCards [data-act="rule_findings"]');
  await page.receive({ ...TAKEN, nodeId: 'final-review' });
  assert.deepEqual(pressed(), ['fix', 'keep'], 'what was sent stays in sight until the run goes on');
  assert.ok([...page.document.querySelectorAll('#runCards [data-rule], #runCards [data-act]')].every((b: any) => b.disabled), 'and is not sent twice');
  step.pause!.visit = 8;
  await page.push(later(run));
  assert.deepEqual([pressed(), page.$('#runCards [data-act="rule_findings"]').disabled], [['fix'], true]);
});
