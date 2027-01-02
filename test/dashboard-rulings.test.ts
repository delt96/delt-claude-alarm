import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { CSSRule } from 'happy-dom';
import type { FlowRun, ReviewFinding, RuledFinding, Ruling } from '../src/flow/types.js';
import { openRoutines, sddRun } from './helpers/routines.js';

// Clicks are not taken right after the buttons have changed, so every test says when time passes.
const REST = 400;
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 27, 13, 0).getTime() });
const press = (page: any, target: any) => { mock.timers.tick(REST); return page.click(target); };

const NEW = ['F5', 'F9', 'F10'];
const OLD = ['F1', 'F2', 'F3', 'F4', 'F6', 'F7', 'F8', 'F11'];
const IDS = Array.from({ length: 11 }, (_, i) => `F${i + 1}`);

const findingOf = (id: string): ReviewFinding => ({ id, severity: 'minor', title: `Problem ${id}`, detail: `Detail of ${id}`, file: `src/${id}.ts` });
const repeat = (id: string, sameAs: string): Ruling => ({ id, action: 'keep', reason: '', sameAs });
const twin = (id: string, dupOf: string): Ruling => ({ id, action: 'keep', reason: '', dupOf });
const RULINGS: Ruling[] = [
  repeat('F1', 'K1'), repeat('F2', 'K2'), repeat('F3', 'K3'), repeat('F4', 'K4'),
  { id: 'F5', action: 'fix', reason: 'The change went too far' },
  repeat('F6', 'K5'), twin('F7', 'F3'), twin('F8', 'F4'), twin('F9', 'F5'),
  { id: 'F10', action: 'ask', reason: 'Fix it now, or leave it?' },
  twin('F11', 'F1'),
];
const entry = (no: number, over: Partial<RuledFinding> = {}): RuledFinding =>
  ({ id: `K${no}`, finding: findingOf(`K${no}`), action: 'keep', by: '사람', rounds: [1, 2, 3], ...over });
const RULED = [entry(1), entry(2, { by: '지휘자', rounds: [1, 3], at: 3 }), entry(3, { reason: 'The empty list already has a caption' }), entry(4), entry(5)];

const asking = (rulings: Ruling[] = RULINGS, findings: ReviewFinding[] = IDS.map(findingOf), summary = 'Three are new') =>
  ({ kind: 'conductor_ask', findings, rulings, summary });

/** The fourth round of the final review waits for the person */
function ruling(pause: object = asking(), ruled: RuledFinding[] = RULED): FlowRun {
  const run = sddRun({ current: 'final-review' });
  run.steps.approve = { ...run.steps.approve, status: 'done', pause: undefined };
  Object.assign(run.steps['final-review'], { status: 'awaiting', ruled, keptSeq: 5, pause: { ...pause, visit: 7, since: run.updatedAt } });
  run.artifacts.push({ id: 'final-review-v4', nodeId: 'final-review', version: 4, kind: 'doc', file: 'final-review-v4.md', active: true, createdAt: run.updatedAt });
  return run;
}

async function openRun(run: FlowRun, language: 'en' | 'ko' = 'en') {
  const page = await openRoutines({ language, runs: [run] });
  await page.click('[data-id="run:r1"]');
  return page;
}

const all = (page: any, selector: string): any[] => [...page.document.querySelectorAll(`#runCards ${selector}`)];
const read = (el: any) => el.textContent.replace(/\s+/g, ' ').trim();
const idsIn = (page: any, list: string) => all(page, `${list} > li [data-finding]`).map((el) => el.dataset.finding);
const rowOf = (page: any, id: string) => page.$(`#runCards [data-finding="${id}"]`).closest('li');
const fold = (page: any) => page.$('#runCards details.repeats');
const send = (page: any) => page.$('#runCards [data-act="rule_findings"]');
const sentRulings = (page: any) => page.sent.filter(({ type }: any) => type === 'flow_decision').map(({ rulings }: any) => rulings);

test('both lists together hold every finding', async () => {
  const page = await openRun(ruling());
  assert.equal(page.$('#runWaitTitle').textContent, 'Final review: decide on 3 new findings');
  assert.equal(all(page, 'ul.rulings > li').length, 3);
  assert.equal(page.$('#runCards details.repeats summary b').textContent, '8 findings already kept');
  assert.equal(fold(page).open, false);
  assert.match(read(fold(page).querySelector('summary')), /Kept again$/);
  assert.deepEqual(idsIn(page, 'ul.rulings'), NEW);
  assert.deepEqual(idsIn(page, 'details.repeats ul'), OLD);
  assert.match(read(page.$('#runCards')), /^Three are new/);
});

test('the editor stylesheet leaves the ruling pairs and their buttons alone', async () => {
  const page = await openRun(ruling());
  const sheet = new page.window.CSSStyleSheet();
  sheet.replaceSync(fs.readFileSync(new URL('../src/dashboard/css/edit.css', import.meta.url), 'utf8'));
  const selectors = (rules: CSSRule[]): string[] => rules.flatMap((rule) => {
    if ('selectorText' in rule) return [String(rule.selectorText)];
    return 'cssRules' in rule ? selectors(rule.cssRules as CSSRule[]) : [];
  });
  const pairControls = all(page, '.rule, .rule > button');
  assert.equal(pairControls.length, IDS.length * 3);
  assert.deepEqual(selectors(sheet.cssRules).filter((selector) => pairControls.some((el) => el.matches(selector))), []);
});

test('the title counts the new ones in Korean too', async () => {
  const page = await openRun(ruling(), 'ko');
  assert.match(page.$('#runWaitTitle').textContent, /의 새 지적 3건을 어떻게 할지 정해 주세요$/);
  assert.equal(page.$('#runCards details.repeats summary b').textContent, '이미 두기로 한 지적 8건');
});

test('unfolded it stays open through an update and rests the buttons', async () => {
  const run = ruling();
  const page = await openRun(run);
  await press(page, '#runCards [data-finding="F10"] [data-rule="keep"]');
  await press(page, '#runCards details.repeats summary');
  assert.equal(fold(page).open, true);
  await page.click(send(page));
  assert.deepEqual(sentRulings(page), [], 'the buttons have moved');
  run.rev += 1;
  run.updatedAt += 1;
  await page.push(run);
  assert.equal(fold(page).open, true);
  run.steps['final-review'].pause = { ...run.steps['final-review'].pause!, summary: 'Drawn anew' } as any;
  run.rev += 1;
  await page.push(run);
  assert.deepEqual([fold(page).open, /Drawn anew/.test(read(page.$('#runCards')))], [true, true]);
  await press(page, '#runCards details.repeats summary');
  assert.equal(fold(page).open, false);
  await page.click(send(page));
  assert.deepEqual(sentRulings(page), [], 'and have moved back');
  await press(page, send(page));
  assert.equal(sentRulings(page).length, 1);
});

test('a repeat changed to a fix is sent as a fix, the others as kept', async () => {
  const page = await openRun(ruling());
  await press(page, '#runCards [data-finding="F10"] [data-rule="keep"]');
  await press(page, '#runCards details.repeats summary');
  const change = () => page.$('#runCards [data-change="F3"]');
  const group = () => page.$('#runCards [data-finding="F3"]');
  assert.deepEqual([change().hidden, group().hidden, change().textContent], [false, true, 'Fix it instead']);
  await press(page, change());
  assert.deepEqual([change().hidden, group().hidden], [true, false]);
  assert.deepEqual([...group().children].map((b: any) => b.getAttribute('aria-pressed')), ['true', 'false']);
  assert.ok(page.document.activeElement === group().firstElementChild, 'the focus goes to the button that took its place');
  await page.click(send(page));
  assert.deepEqual(sentRulings(page), [], 'the buttons below have moved');
  await press(page, send(page));
  assert.deepEqual(sentRulings(page), [Object.fromEntries(IDS.map((id) => [id, ['F3', 'F5'].includes(id) ? 'fix' : 'keep']))]);
  assert.ok(all(page, '[data-rule]').every(({ disabled }) => disabled), 'what is on its way does not change');
});

test('a kept one tells who kept it, when, in which rounds and why', async () => {
  // Entries from before have no number: they are counted as the engine counts them.
  const old = [entry(1, { rounds: undefined }), ...RULED.slice(1, 4), entry(5, { by: '검토자' })].map((one) => ({ ...one, id: undefined }));
  const run = ruling(asking(), old);
  delete run.steps['final-review'].keptSeq;
  const page = await openRun(run);
  const told = (id: string) => read(rowOf(page, id).querySelector('p'));
  assert.equal(told('F1'), 'kept by you');
  assert.equal(told('F2'), 'kept by the conductor in round 3 · found in rounds 1, 3~4');
  assert.equal(told('F3'), 'kept by you in round 1 · found in rounds 1~4 · Reason: The empty list already has a caption');
  assert.equal(told('F6'), 'kept by the reviewer in round 1 · found in rounds 1~4');
  assert.match(read(rowOf(page, 'F3')), /^Minor F3 Problem F3/);
  assert.doesNotMatch(read(fold(page)), /Detail of|src\//);
});

test('what a task let be is read from its own list', async () => {
  const run = ruling();
  run.steps['final-review'].pause = undefined;
  run.steps['final-review'].status = 'pending';
  run.current = 'implement';
  const pause = asking([repeat('F1', 'K1'), { id: 'F2', action: 'fix', reason: '' }], [findingOf('F1'), findingOf('F2')]);
  Object.assign(run.steps.implement, {
    status: 'awaiting', taskRuled: { T1: [entry(1, { rounds: [1] })] }, taskRework: { T1: { count: 1 } },
    pause: { ...pause, taskId: 'T1', visit: 7, since: run.updatedAt },
  });
  const page = await openRun(run);
  assert.match(page.$('#runWaitTitle').textContent, /T1: decide on 1 new finding$/);
  assert.equal(read(rowOf(page, 'F1').querySelector('p')), 'kept by you in round 1 · found in rounds 1~2');
});

test('a duplicate of a repeat names the other finding', async () => {
  const page = await openRun(ruling());
  for (const [id, of] of [['F7', 'F3'], ['F8', 'F4'], ['F11', 'F1']]) assert.equal(read(rowOf(page, id).querySelector('p')), `Same as ${of}`);
  assert.match(read(rowOf(page, 'F9')), /Same as F5/);
});

test('the Korean particle for a duplicate follows the last digit of the finding it names', async () => {
  const ids = [...IDS, 'F20', 'F100'];
  const duplicates = ids.map((_, i) => `F${101 + i}`);
  const rulings = ids.flatMap((id, i): Ruling[] => [
    i % 2 === 0 ? repeat(id, 'K1') : { id, action: 'fix', reason: '' },
    twin(duplicates[i], id),
  ]);
  const page = await openRun(ruling(asking(rulings, [...ids, ...duplicates].map(findingOf))), 'ko');
  const particles = ['과', '와', '과', '와', '와', '과', '과', '과', '와', '과', '과', '과', '과'];
  assert.deepEqual(duplicates.map((id) => read(rowOf(page, id).querySelector('p:last-child'))),
    ids.map((id, i) => `${id}${particles[i]} 같은 지적`));
});

test('a question to the person stands out from a suggestion', async () => {
  const page = await openRun(ruling());
  assert.equal(rowOf(page, 'F10').querySelector('.q').textContent, 'Asked of you:');
  assert.match(read(rowOf(page, 'F10')), /Asked of you: Fix it now, or leave it\?/);
  assert.doesNotMatch(read(rowOf(page, 'F10')), /Conductor:/);
  assert.match(read(rowOf(page, 'F5')), /Conductor: The change went too far/);
  assert.equal(rowOf(page, 'F5').querySelector('.q'), null);
  assert.equal(all(page, '[data-finding="F10"] [aria-pressed="true"]').length, 0);
  assert.equal(send(page).disabled, true);
});

test('a new fact about a kept one is shown with it', async () => {
  const rulings = RULINGS.map((one): Ruling => (one.id === 'F2' ? { ...one, action: 'fix', reason: 'Now it happens', changed: 'It was seen to happen' } : one));
  const page = await openRun(ruling(asking(rulings)));
  assert.deepEqual(idsIn(page, 'ul.rulings'), ['F2', ...NEW]);
  assert.match(read(rowOf(page, 'F2')), /Kept before, but there is a new fact: It was seen to happen/);
  assert.equal(page.$('#runCards details.repeats summary b').textContent, '7 findings already kept');
  assert.equal(page.$('#runWaitTitle').textContent, 'Final review: decide on 4 new findings');
});

test('a conductor that failed shows everything under the old title', async () => {
  const failed = IDS.map((id): Ruling => ({ id, action: 'ask', reason: '' }));
  const page = await openRun(ruling(asking(failed, IDS.map(findingOf), 'The conductor gave no answer')));
  assert.equal(page.$('#runWaitTitle').textContent, 'Decide on the findings of Final review');
  assert.deepEqual(idsIn(page, 'ul.rulings'), IDS);
  assert.equal(fold(page), null);
  assert.equal(all(page, '.q').length, 0);
});

test('a conductor that failed is told beside a late finding, which is kept unless the person picks fix', async () => {
  const late: Ruling = { id: 'F1', action: 'keep', reason: '첫 검토 뒤에 찾은 것', unasked: true };
  const page = await openRun(ruling(asking([late, { id: 'F2', action: 'ask', reason: '' }], [findingOf('F1'), findingOf('F2')])));
  assert.equal(page.$('#runWaitTitle').textContent, 'Decide on the findings of Final review');
  assert.equal(rowOf(page, 'F1').querySelector('[data-rule="keep"]').getAttribute('aria-pressed'), 'true');
  assert.equal(send(page).disabled, true);
  await press(page, rowOf(page, 'F2').querySelector('[data-rule="fix"]'));
  await press(page, send(page));
  assert.deepEqual(sentRulings(page), [{ F1: 'keep', F2: 'fix' }]);
});

test('a stop saved before the update looks as before', async () => {
  const rulings: Ruling[] = [{ id: 'F1', action: 'fix', reason: 'It loses text' }, { id: 'F2', action: 'keep', reason: 'A matter of taste', dupOf: 'F1' }];
  const run = ruling(asking(rulings, [findingOf('F1'), findingOf('F2')]));
  delete run.steps['final-review'].ruled;
  delete run.steps['final-review'].keptSeq;
  const page = await openRun(run);
  assert.equal(page.$('#runWaitTitle').textContent, 'Final review: decide on 2 new findings');
  assert.deepEqual(idsIn(page, 'ul.rulings'), ['F1', 'F2']);
  assert.equal(fold(page), null);
  assert.match(read(page.$('#runCards')), /Detail of F1.*Conductor: It loses text.*Conductor: A matter of taste.*Same as F1/);
  assert.equal(send(page).disabled, false);
});

test('a judged stop counts its new findings when none are repeats', async () => {
  const findings = [findingOf('F1')];
  const rulings: Ruling[] = [{ id: 'F1', action: 'ask', reason: 'Use a shorter button label?' }];
  const page = await openRun(ruling(asking(rulings, findings), [entry(1)]));
  assert.equal(page.$('#runWaitTitle').textContent, 'Final review: decide on 1 new finding');
  assert.deepEqual(idsIn(page, 'ul.rulings'), ['F1']);
  assert.equal(fold(page), null);
});

test('text from the AI is escaped', async () => {
  const EVIL = '<b data-evil>"\' data-evil="x">';
  const findings = ['F1', 'F2', 'F3'].map((id): ReviewFinding => ({ id: `${id}${EVIL}`, severity: 'minor', title: EVIL, detail: EVIL, file: EVIL }));
  const [one, two, three] = findings.map(({ id }) => id!);
  const rulings: Ruling[] = [repeat(one, 'K1'), twin(two, one), { id: three, action: 'ask', reason: EVIL, sameAs: 'K1', changed: EVIL }];
  const page = await openRun(ruling(asking(rulings, findings, EVIL), [entry(1, { reason: EVIL })]));
  await press(page, '#runCards [data-change]');
  assert.equal(page.document.querySelectorAll('[data-evil]').length, 0);
  assert.ok(read(fold(page)).includes(`Reason: ${EVIL}`));
  assert.ok(read(page.$('#runCards ul.rulings')).includes(`new fact: ${EVIL}`));
  await press(page, '#runCards ul.rulings [data-rule="keep"]');
  await press(page, send(page));
  assert.deepEqual(sentRulings(page), [{ [one]: 'fix', [two]: 'keep', [three]: 'keep' }]);
});
