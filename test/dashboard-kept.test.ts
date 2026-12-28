import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ArtifactRecord, ConductorEntry, FlowRun, ReviewFinding, RuledFinding } from '../src/flow/types.js';
import { endedRun, openRoutines, sddRun } from './helpers/routines.js';
// @ts-expect-error plain browser module without types
import { keptGroupsOf } from '../src/dashboard/js/run-rulings.js';
// @ts-expect-error plain browser module without types
import { reviewHistory } from '../src/dashboard/js/run-timeline.js';
// @ts-expect-error plain browser module without types
import { reasonOf, waitingOfRun } from '../src/dashboard/js/waiting.js';
// @ts-expect-error plain browser module without types
import { setLanguageSetting } from '../src/dashboard/js/i18n.js';

// Clicks are not taken right after the buttons have changed, so every test says when time passes.
const REST = 400;
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 27, 13, 0).getTime() });
const press = (page: any, target: any) => { mock.timers.tick(REST); return page.click(target); };

const clean = (el: any) => el.textContent.replace(/\s+/g, ' ').trim();
const IDS = Array.from({ length: 11 }, (_, i) => `F${i + 1}`);

async function openRun(run: FlowRun, language: 'en' | 'ko' = 'en') {
  const page = await openRoutines({ language, runs: [run] });
  await page.click('[data-id="run:r1"]');
  return page;
}

const conductorEntry = (over: Partial<ConductorEntry> = {}): ConductorEntry => ({
  at: Date.now(), nodeId: 'final-review', kind: 'findings', decision: '고침 0 · 둠 6 · 사람에게 0', reason: 'because',
  findingIds: IDS.slice(0, 6), by: 'opus high', applied: 'auto', ...over,
});

const byPerson = (over: Partial<FlowRun['decisions'][number]> = {}): FlowRun['decisions'][number] => ({
  nodeId: 'final-review', visit: 7, action: 'rule_findings', active: true, at: Date.now(),
  rulings: Object.fromEntries(IDS.map((id) => [id, id === 'F5' ? 'fix' as const : 'keep' as const])), ...over,
});

async function lineOf(over: { log?: ConductorEntry; decision?: FlowRun['decisions'][number] }, language: 'en' | 'ko' = 'en') {
  const run = sddRun();
  if (over.log) run.conductor = { log: [over.log] };
  if (over.decision) run.decisions = [over.decision];
  const page = await openRun(run, language);
  return clean([...page.document.querySelectorAll('#runEntries .log-line')].at(-1));
}

test('a review with nothing new tells how many are already kept', async () => {
  assert.equal(await lineOf({ log: conductorEntry({ repeats: 6 }) }), 'Final review Nothing new · 6 findings already kept · Whybecause');
  assert.equal(await lineOf({ log: conductorEntry({ repeats: 6 }) }, 'ko'), 'Final review 새 지적 없음 · 이미 두기로 한 지적 6건 · 이유 보기because');
});

test('a ruling with some repeats counts them with what is kept', async () => {
  const some = conductorEntry({ decision: '고침 1 · 둠 10 · 사람에게 0', findingIds: IDS, repeats: 8 });
  assert.equal(await lineOf({ log: some }), 'Final review Conductor ruled: fix 1, keep 10 (8 kept before) · Whybecause');
  assert.equal(await lineOf({ decision: byPerson({ repeats: 8, via: 'telegram' }) }), 'Final review You ruled: fix 1, keep 10 (8 kept before) · from Telegram');
  assert.equal(await lineOf({ decision: byPerson({ repeats: 8, via: 'telegram' }) }, 'ko'), 'Final review 내가 지적 판정: 고침 1, 둠 10(이미 두기로 한 8) · 텔레그램에서');
  assert.equal(await lineOf({ decision: byPerson({ repeats: 8 }) }), 'Final review You ruled: fix 1, keep 10 (8 kept before)');
});

test('the line of an old run reads as before', async () => {
  const old = conductorEntry({ decision: '고침 1 · 둠 10 · 사람에게 0', findingIds: IDS });
  assert.equal(await lineOf({ log: old }), 'Final review Conductor ruled: fix 1, keep 10 · Whybecause');
  assert.equal(await lineOf({ decision: byPerson() }), 'Final review You ruled: fix 1, keep 10');
});

const doc = (at: number, id: string, over: Partial<ArtifactRecord> = {}): ArtifactRecord => {
  const [, nodeId, version] = /^(.+)-v(\d+)$/.exec(id)!;
  return { id, nodeId, version: Number(version), kind: 'doc', file: `${id}.md`, active: true, createdAt: at, ...over };
};

/** A review stands between the plan and its approval, and has run twice */
function reviewedRun(): FlowRun {
  const run = sddRun();
  run.definition.nodes.push({ id: 'plan-review', kind: 'review', label: 'Plan review', x: 0, y: 0, ai: 'codex' });
  run.definition.edges = run.definition.edges.filter(({ from, kind }) => kind !== 'next' || from !== 'plan');
  run.definition.edges.push({ from: 'plan', to: 'plan-review', kind: 'next' }, { from: 'plan-review', to: 'approve', kind: 'next' });
  const at = run.createdAt;
  const reviewed = (n: number) => doc(at + n * 10 + 5, `plan-review-v${n}`, { review: { verdict: 'reject', findings: 6, by: [] } });
  run.artifacts = [doc(at + 1, 'plan-v1', { kind: 'plan' }), reviewed(1), reviewed(2)];
  const ruled = (n: number, over: Partial<ConductorEntry>) => conductorEntry({ at: at + n * 10 + 6, nodeId: 'plan-review', ...over });
  run.conductor = { log: [ruled(1, { decision: '고침 1 · 둠 5 · 사람에게 0', repeats: 3 }), ruled(2, { repeats: 6 })] };
  return run;
}

test('the history of an approval counts the repeats too', async () => {
  const run = reviewedRun();
  assert.deepEqual(reviewHistory(run, 'approve').map((row: any) => row.ruled), [
    { by: 'conductor', fix: 1, keep: 5, repeats: 3 }, { by: 'conductor', fix: 0, keep: 6, repeats: 6, nothingNew: true },
  ]);
  const page = await openRun(run);
  const rows = [...page.document.querySelectorAll('#runCards .facts dd')].map(clean).filter((text) => text.startsWith('round'));
  assert.deepEqual(rows, [
    'round 1 rejected · 6 findings · Conductor: fix 1, keep 5 (3 kept before)',
    'round 2 rejected · 6 findings · Nothing new · 6 findings already kept',
  ]);
});

const card = { path: [{ id: 'review', label: 'Final review' }, { id: 'implement', label: 'Implement' }] };
const wait = (ruling: object, over: object = {}) => ({ kind: 'conductor_ask', nodeId: 'review', ruling, ...over });

test('what waits for a ruling is told with its new findings', () => {
  setLanguageSetting('en');
  assert.equal(reasonOf(card, wait({ round: 4, fresh: 3, repeats: 8 })), 'Final review: 3 new findings to rule on');
  assert.equal(reasonOf(card, wait({ round: 1, fresh: 1, repeats: 0 })), 'Final review: 1 new finding to rule on');
  assert.equal(reasonOf(card, { kind: 'conductor_ask', nodeId: 'review' }), 'Final review: findings to rule on', 'a card without the counts');
  setLanguageSetting('ko');
  assert.equal(reasonOf(card, wait({ round: 4, fresh: 3, repeats: 8 })), 'Final review, 새 지적 3건 판정 대기');
  setLanguageSetting('en');
});

test('a task done in order is named in the list', () => {
  setLanguageSetting('en');
  const inOrder = wait({ round: 3, fresh: 2, repeats: 1, taskId: 'T11' }, { nodeId: 'implement' });
  assert.equal(reasonOf(card, inOrder), 'T11: 2 new findings to rule on');
  const beside = wait({ round: 3, fresh: 2, repeats: 1 }, { nodeId: 'implement', taskId: 'T2' });
  assert.equal(reasonOf(card, beside), 'T2: 2 new findings to rule on');
  assert.equal(waitingOfRun({ ...card, waits: [{ ...inOrder, since: 1 }] }).text, 'T11: 2 new findings to rule on');
});

test('a conductor that failed gives the plain count', () => {
  setLanguageSetting('en');
  assert.equal(reasonOf(card, wait({ round: 2, fresh: 11, repeats: 0, unjudged: true })), 'Final review: 11 findings to rule on');
  setLanguageSetting('ko');
  assert.equal(reasonOf(card, wait({ round: 2, fresh: 11, repeats: 0, unjudged: true })), 'Final review, 지적 11건 판정 대기');
  setLanguageSetting('en');
});

const finding = (title: string, over: Partial<ReviewFinding> = {}): ReviewFinding => ({ severity: 'minor', title, detail: `Detail of ${title}`, ...over });
const kept = (no: number, title: string, over: Partial<RuledFinding> = {}): RuledFinding =>
  ({ id: `K${no}`, finding: finding(title), action: 'keep', by: '사람', rounds: [1], ...over });
const fixed: RuledFinding = { finding: finding('Was fixed'), action: 'fix', by: '지휘자' };

function ended(steps: Record<string, object>): FlowRun {
  const run = endedRun();
  for (const [id, over] of Object.entries(steps)) Object.assign(run.steps[id], over);
  return run;
}

const keptButton = (page: any) => page.$('#runCards .ended [data-kept]');
const body = (page: any) => page.$('#readerBody');
const listed = (page: any) => [...body(page).querySelectorAll('h2, h3, li')].map(clean);

test('an ended run offers what was let be, once for each problem', async () => {
  const run = ended({
    'final-review': {
      ruled: [
        kept(1, 'Blank label on the close button', { rounds: [1, 2, 3, 4] }),
        kept(2, 'Month names are abbreviated', { by: '지휘자', rounds: [1, 3], at: 3, reason: 'Full month names overflow the calendar header', finding: finding('Month names are abbreviated', { severity: 'important', file: 'src/gap.ts' }) }),
        fixed,
      ],
    },
  });
  const page = await openRun(run);
  assert.equal(clean(keptButton(page)), '2 findings let be');
  await press(page, keptButton(page));
  assert.equal(page.$('#readerTitle').textContent, 'Findings let be');
  assert.deepEqual(listed(page), [
    'Findings let be',
    'Final review',
    '[Minor] Blank label on the close buttonkept by you in round 1 · found in rounds 1~4',
    '[Important] Month names are abbreviated src/gap.tskept by the conductor in round 3 · found in rounds 1, 3 · Reason: Full month names overflow the calendar header',
  ]);
  assert.equal(page.$('#readerRaw').hidden, true);
});

test('a running run and one that let nothing be offer nothing', async () => {
  const running = sddRun();
  Object.assign(running.steps['final-review'], { ruled: [kept(1, 'Later')] });
  assert.equal((await openRun(running)).$('#runCards [data-kept]'), null);
  const none = await openRun(ended({ 'final-review': { ruled: [fixed] } }));
  assert.ok(none.$('#runCards .ended'));
  assert.equal(keptButton(none), null);
});

test('what tasks let be stands under their number', async () => {
  const run = ended({
    implement: { taskRuled: { T10: [kept(3, 'Of the tenth', { rounds: undefined })], T2: [kept(2, 'Of the second', { rounds: [2] })], T3: [fixed] } },
    'final-review': { ruled: [kept(4, 'Of the whole')] },
  });
  assert.deepEqual(keptGroupsOf(run).map(({ nodeId, taskId, items }: any) => [nodeId, taskId, items.length]),
    [['implement', 'T2', 1], ['implement', 'T10', 1], ['final-review', undefined, 1]]);
  const page = await openRun(run);
  assert.equal(clean(keptButton(page)), '3 findings let be');
  await press(page, keptButton(page));
  assert.deepEqual(listed(page), [
    'Findings let be',
    'Implement task T2', '[Minor] Of the secondkept by you in round 2 · found in round 2',
    'Implement task T10', '[Minor] Of the tenthkept by you',
    'Final review', '[Minor] Of the wholekept by you in round 1 · found in round 1',
  ]);
});

test('text from the AI is escaped', async () => {
  const bad = '<img src=x onerror=alert(1)>';
  const run = ended({
    'final-review': { ruled: [kept(1, bad, { finding: finding(bad, { file: '<b>.ts' }), reason: '<script>x</script>' })] },
  });
  const page = await openRun(run);
  await press(page, keptButton(page));
  assert.equal(body(page).querySelectorAll('img, script').length, 0);
  assert.equal(clean(body(page).querySelector('li')), `[Minor] ${bad} <b>.tskept by you in round 1 · found in round 1 · Reason: <script>x</script>`);
});
