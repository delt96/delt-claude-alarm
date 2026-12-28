import { stepName } from '../flow/definition.js';
import { isRepeat, isUnjudged, roundOf } from '../flow/kept.js';
import { runRepos } from '../flow/run-repos.js';
import type { FlowRun, ReviewFinding } from '../flow/types.js';
import { hubText, repoLabel } from '../shared/hub-text.js';
import type { Language } from '../shared/language.js';
import { rulingCounts, routineName } from './flow-notices.js';
import { visibleLength } from './telegram.js';

export type RulingSpot = { runId: string; nodeId: string; visit: number; taskId?: string }; // taskId: only when the stop is in tasks[taskId]
export type RulingView = { at: 'start' } | { at: 'pick'; index: number; only: 'all' | 'open' } | { at: 'confirm' } | { at: 'keepAll' };
export type RulingPicks = Record<string, 'fix' | 'keep'>;
export type RulingKeyboard = Array<Array<{ text: string; callback_data: string }>>;
export type SheetItem = { id: string; severity: string; title: string; action: 'fix' | 'keep' | 'ask'; reason: string; dupOf?: string; changed?: string };
// title: the routine, name: the step, place: the repository.
export type RulingSheet = { token: string; title: string; name: string; place: string; round: number; shownTask?: string; items: SheetItem[]; repeats: string[]; unjudged: boolean };
export type RulingEnd =
  | { state: 'ruled'; rulings: RulingPicks; via: 'telegram' | 'dashboard'; reworkTo?: string }
  | { state: 'refused'; reason: string } | { state: 'ended' };
export type RulingAction = 'go' | 'rest' | 'one' | 'keep' | 'all' | 'back' | 'send' | { index: number; pick: 'fix' | 'keep' };

export const RULING_TEXT = {
  critical: ['심각', 'Critical'],
  important: ['중요', 'Important'],
  minor: ['사소', 'Minor'],
  fix: ['고침', 'Fix'],
  keep: ['둠', 'Keep'],
  suggestedChoice: ['{choice}(추천)', '{choice} (suggested)'],
  suggestion: ['추천: <b>{choice}</b>', 'Suggested: <b>{choice}</b>'],
  ask: ['정해 주세요', 'Your call'],
  askWhy: ['정해 주세요: {text}', 'Your call: {text}'],
  changed: ['전에 둔 지적, 새로 확인된 사실: {text}', 'Kept before, newly found: {text}'],
  sameAs: ['{id}{particle} 같은 지적이라 함께 처리합니다', 'The same finding as {id}, handled together with it'],
  together: ['{item} {id}{particle} 함께 처리', '{item} handled with {id}'],
  unjudged: ['지휘자가 판정하지 못했습니다', 'The conductor could not judge these'],
  more: ['외 {n}건', 'and {n} more'],
  bundled: ['묶인 지적 {n}건 함께 처리', '{n} bundled findings handled together'],
  go: ['추천대로 진행', 'Go as suggested'],
  rest: ['나머지는 추천대로, {n}건 고르기', 'Take the suggestions, pick the other {n}'],
  one: ['하나씩 고르기', 'Pick one by one'],
  keepAll: ['모두 둠', 'Keep all'],
  picking: ['고르는 중 {n}/{total}', 'Picking {n}/{total}'],
  soFar: ['지금까지: {picks}', 'So far: {picks}'],
  restart: ['처음으로', 'Start over'],
  confirm: ['이대로 보낼까요?', 'Send this?'],
  send: ['보내기', 'Send'],
  again: ['다시 고르기', 'Pick again'],
  keepAllAsk: ['모두 그대로 둘까요?', 'Keep every finding as it is?'],
  keepSuggested: ['고치라고 추천한 {n}건({ids})도 고치지 않습니다.', 'Suggested to fix and left unfixed too: {n} ({ids}).'],
  keepAsked: ['정해 달라고 물은 {n}건({ids})도 고치지 않습니다.', 'Left to you and left unfixed too: {n} ({ids}).'],
  keepBoth: [
    '고치라고 추천한 {n}건({ids})과 정해 달라고 물은 {m}건({asked})도 고치지 않습니다.',
    'Left unfixed too: {n} suggested to fix ({ids}) and {m} left to you ({asked}).',
  ],
  back: ['돌아가기', 'Back'],
  keptRepeats: ['이미 두기로 한 지적 {n}건 둠', 'Already kept, kept: {n}'],
  ruled: ['지적을 판정했습니다', 'Findings ruled'],
  onTelegram: ['✅ 텔레그램에서 처리함.', '✅ Ruled on Telegram.'],
  onDashboard: ['✅ 대시보드에서 처리함.', '✅ Ruled in the dashboard.'],
  notSent: ['텔레그램에서 고르던 것은 보내지 않았습니다.', 'What you were picking on Telegram was not sent.'],
  toStep: ['고칠 지적 {n}건을 {step} 단계로 보냈습니다.', 'Findings sent to the {step} step to be fixed: {n}.'],
  toTask: ['고칠 지적 {n}건을 작업 {task}에 보냈습니다.', 'Findings sent to task {task} to be fixed: {n}.'],
  taskDone: ['작업 {task}의 리뷰를 끝냅니다.', 'The review of task {task} ends.'],
  nextStep: ['다음 단계로 넘어갑니다.', 'Going on to the next step.'],
  jobGoesOn: ['AI 작업의 남은 확인을 이어서 합니다.', 'The AI task goes on with the checks that are left.'],
  ended: ['실행이 중단되어 판정하지 않았습니다.', 'The run was stopped, so nothing was ruled.'],
  refused: ['판정하지 못했습니다: {reason}', 'Could not rule: {reason}'],
  already: ['이미 처리한 판정입니다', 'This ruling was already handled'],
  busy: ['잠시 뒤 다시 눌러 주세요', 'Press again in a moment'],
  off: ['작업 루틴이 꺼져 있습니다', 'Routines are turned off'],
  picked: ['선택했습니다', 'Picked'],
  useButtons: ['버튼으로 골라 주세요', 'Choose with the buttons'],
} as const satisfies Record<string, readonly [ko: string, en: string]>;

type TextKey = keyof typeof RULING_TEXT;

function text(language: Language, key: TextKey, params: Record<string, string | number> = {}): string {
  const template = RULING_TEXT[key][language === 'ko' ? 0 : 1];
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : whole));
}

const TITLE_CUT = 120;
const REASON_CUT = 200;
const REASON_SHORT = 80;
const CHANGED_CUT = 120;
const CHANGED_SHORT = 80;
const REFUSED_CUT = 200;
const LABEL_CUT = 400;
const LIMIT = 4000;
const START_LIMIT = 3600;

type Cuts = { reason: number; changed: number };
const FULL: Cuts = { reason: REASON_CUT, changed: CHANGED_CUT };
// Tried in this order until the first screen fits.
const SHORTER: Cuts[] = [FULL, { reason: REASON_CUT, changed: CHANGED_SHORT }, { reason: REASON_SHORT, changed: CHANGED_SHORT }, { reason: 0, changed: 0 }];

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const graphemes = new Intl.Segmenter();

// Telegram refuses a text with half an emoji in it.
function cut(value: string, limit: number): string {
  const line = value.replace(/\s*[\r\n]+\s*/g, ' ').trim();
  if (line.length <= limit) return escapeHtml(line);
  let kept = '';
  for (const { segment } of graphemes.segment(line)) {
    if (kept.length + segment.length > limit) break;
    kept += segment;
  }
  return `${escapeHtml(kept)}…`;
}

const label = (value: string) => value.length > LABEL_CUT ? cut(value, LABEL_CUT) : escapeHtml(value);

// The Korean "and" or "with" goes by how the last digit of the number is read.
const particle = (id: string) => (/[013678]$/.test(id) ? '과' : '와');

function placeLine(language: Language, place: string, step: string, shownTask: string | undefined, round: number, repo = true): string {
  return [
    ...(repo ? [label(place)] : []),
    label(step),
    ...(shownTask === undefined ? [] : [hubText(language, 'routine.task', { id: label(shownTask) })]),
    hubText(language, 'routine.round', { n: round }),
  ].join(' · ');
}

export function rulingSheet(run: FlowRun, spot: RulingSpot, token: string, language: Language): RulingSheet | null {
  const step = run.steps[spot.nodeId];
  const pause = spot.taskId === undefined ? step?.pause : step?.tasks?.[spot.taskId]?.pause;
  if (run.id !== spot.runId || run.finishedAt !== undefined || pause?.kind !== 'conductor_ask' || pause.visit !== spot.visit) return null;
  // Without spot.taskId the stop read above is the step's own, which names the task of a step done in order.
  const shownTask = spot.taskId ?? (step?.pause?.kind === 'conductor_ask' ? step.pause.taskId : undefined);
  const node = run.definition.nodes.find((n) => n.id === spot.nodeId);
  const { findings, rulings } = pause;
  const repeated = ({ id }: ReviewFinding) => isRepeat(rulings, id!);
  return {
    token,
    title: routineName(language, run),
    name: node ? stepName(node) : spot.nodeId,
    place: repoLabel(language, { repoId: run.repoId, repoIds: runRepos(run).map((r) => r.repoId), repoGroupName: run.repoGroupName }),
    round: roundOf(run, spot.nodeId, shownTask),
    ...(shownTask !== undefined && { shownTask }),
    items: findings.filter((f) => !repeated(f)).map(({ id, severity, title }): SheetItem => {
      const { action = 'ask', reason = '', dupOf, changed } = rulings.find((r) => r.id === id) ?? {};
      return { id: id!, severity, title, action, reason, ...(dupOf !== undefined && { dupOf }), ...(changed !== undefined && { changed }) };
    }),
    repeats: findings.filter(repeated).map((f) => f.id!),
    unjudged: isUnjudged(rulings),
  };
}

const askable = (sheet: RulingSheet) => sheet.items.filter((item) => item.dupOf === undefined);

export function idsToPick(sheet: RulingSheet, only: 'all' | 'open'): string[] {
  return askable(sheet).filter(({ action }) => only === 'all' || action === 'ask').map(({ id }) => id);
}

export function suggested(sheet: RulingSheet): RulingPicks {
  return Object.fromEntries(askable(sheet).flatMap(({ id, action }) => (action === 'ask' ? [] : [[id, action] as const])));
}

export function fullRulings(sheet: RulingSheet, picks: RulingPicks): RulingPicks {
  const bundled = sheet.items.filter((item) => item.dupOf !== undefined).map(({ id }) => id);
  return { ...picks, ...Object.fromEntries([...bundled, ...sheet.repeats].map((id) => [id, 'keep' as const])) };
}

function itemBlock(item: SheetItem, unjudged: boolean, language: Language, cuts: Cuts): string {
  const severity = Object.hasOwn(RULING_TEXT, item.severity) ? text(language, item.severity as TextKey) : escapeHtml(item.severity);
  const lines = [`<b>${escapeHtml(item.id)} [${severity}] ${cut(item.title, TITLE_CUT)}</b>`];
  if (item.dupOf !== undefined) {
    lines.push(text(language, 'sameAs', { id: escapeHtml(item.dupOf), particle: particle(item.dupOf) }));
    return lines.join('\n');
  }
  if (item.changed && cuts.changed > 0) lines.push(text(language, 'changed', { text: cut(item.changed, cuts.changed) }));
  const why = cuts.reason > 0 && item.reason.trim() ? cut(item.reason, cuts.reason) : '';
  if (item.action !== 'ask') {
    lines.push(text(language, 'suggestion', { choice: text(language, item.action) }));
    if (why) lines.push(why);
  } else if (!unjudged) {
    lines.push(why ? text(language, 'askWhy', { text: why }) : text(language, 'ask'));
  }
  return lines.join('\n');
}

type Picked = { id: string; dupOf?: string };

function fitList(language: Language, total: number, render: (shown: number, more: string) => string): string {
  const full = render(total, '');
  if (visibleLength(full) <= LIMIT) return full;
  let low = 0;
  let high = total - 1;
  const shortened = (shown: number) => render(shown, text(language, 'more', { n: total - shown }));
  while (low < high) {
    const shown = Math.ceil((low + high) / 2);
    if (visibleLength(shortened(shown)) <= LIMIT) low = shown;
    else high = shown - 1;
  }
  return shortened(low);
}

function fitPicks(
  language: Language, items: Picked[], repeats: string[], picks: RulingPicks, together: boolean, render: (body: string) => string,
): string {
  const line = (id: string) => `${escapeHtml(id)} ${text(language, picks[id])}`;
  const own = (compact: boolean) => items.flatMap(({ id, dupOf }) => {
    if (together && dupOf !== undefined) {
      return compact ? [] : [text(language, 'together', { item: escapeHtml(id), id: escapeHtml(dupOf), particle: particle(dupOf) })];
    }
    return picks[id] ? [line(id)] : [];
  });
  const fixed = repeats.filter((id) => picks[id] === 'fix');
  const kept = repeats.length - fixed.length;
  const keptLine = kept > 0 ? text(language, 'keptRepeats', { n: kept }) : '';
  const fixedLines = fixed.map(line);
  const withPicks = (picks: string[], bundledLine = '', more = '') =>
    render([...picks, bundledLine, keptLine, more].filter(Boolean).join('\n'));
  const all = [...own(false), ...fixedLines];
  const full = withPicks(all);
  if (visibleLength(full) <= LIMIT) return full;
  const bundled = together ? items.filter(({ dupOf }) => dupOf !== undefined).length : 0;
  const lines = bundled > 0 ? [...own(true), ...fixedLines] : all;
  const bundledLine = bundled > 0 ? text(language, 'bundled', { n: bundled }) : '';
  return fitList(language, lines.length, (shown, more) => withPicks(lines.slice(0, shown), bundledLine, more));
}

const buttonOf = (token: string) => (label: string, code: string) => ({ text: label, callback_data: `rf:${token}:${code}` });

function choiceRow(sheet: RulingSheet, item: SheetItem, index: number, language: Language): RulingKeyboard[number] {
  const button = buttonOf(sheet.token);
  return (['fix', 'keep'] as const).map((pick) => {
    const choice = text(language, pick);
    return button(item.action === pick ? text(language, 'suggestedChoice', { choice }) : choice, `p:${index}:${pick[0]}`);
  });
}

const headOf = (sheet: RulingSheet, language: Language) =>
  `<b>[${label(sheet.title)}] ${placeLine(language, sheet.place, sheet.name, sheet.shownTask, sheet.round, false)}</b>`;

function drawStart(sheet: RulingSheet, language: Language): { html: string; keyboard: RulingKeyboard } {
  const head = [
    `<b>[${label(sheet.title)}] ${hubText(language, 'routine.conductor_ask')}</b>`,
    placeLine(language, sheet.place, sheet.name, sheet.shownTask, sheet.round),
    rulingCounts(language, { fresh: sheet.items.length, repeats: sheet.repeats.length, ...(sheet.unjudged && { unjudged: true as const }) }),
    ...(sheet.unjudged ? [text(language, 'unjudged')] : []),
  ].join('\n');
  const compose = (cuts: Cuts, shown: number) => [
    head,
    ...sheet.items.slice(0, shown).map((item) => itemBlock(item, sheet.unjudged, language, cuts)),
    ...(shown < sheet.items.length ? [text(language, 'more', { n: sheet.items.length - shown })] : []),
  ].join('\n\n');

  let shown = sheet.items.length;
  let cuts = SHORTER[0];
  let html = compose(cuts, shown);
  for (let i = 1; i < SHORTER.length && visibleLength(html) > START_LIMIT; i++) html = compose((cuts = SHORTER[i]), shown);
  while (shown > 0 && visibleLength(html) > START_LIMIT) html = compose(cuts, --shown);

  const button = buttonOf(sheet.token);
  const oneByOne = button(text(language, 'one'), 'one');
  // Nothing is ruled at once while some of it cannot be seen.
  if (shown < sheet.items.length) return { html, keyboard: [[oneByOne]] };
  const pickable = askable(sheet);
  if (pickable.length === 1) return { html, keyboard: [choiceRow(sheet, pickable[0], 0, language)] };
  const open = idsToPick(sheet, 'open').length;
  const keyboard: RulingKeyboard = [[oneByOne, button(text(language, 'keepAll'), 'keep')]];
  if (open === 0) keyboard.unshift([button(text(language, 'go'), 'go')]);
  else if (open < pickable.length) keyboard.unshift([button(text(language, 'rest', { n: open }), 'rest')]);
  return { html, keyboard };
}

export function drawRuling(sheet: RulingSheet, view: RulingView, picks: RulingPicks, language: Language): { html: string; keyboard: RulingKeyboard } {
  const button = buttonOf(sheet.token);
  if (view.at === 'start') return drawStart(sheet, language);
  if (view.at === 'keepAll') {
    const named = (action: 'fix' | 'ask') => askable(sheet).filter((item) => item.action === action).map(({ id }) => escapeHtml(id));
    const fix = named('fix');
    const asked = named('ask');
    const head = `${headOf(sheet, language)}\n${text(language, 'keepAllAsk')}`;
    const html = fitList(language, fix.length + asked.length, (shown, more) => {
      const shownFix = Math.min(fix.length, shown);
      const ids = fix.slice(0, shownFix).join(', ') || '…';
      const open = asked.slice(0, shown - shownFix).join(', ') || '…';
      const passed = fix.length > 0 && asked.length > 0
        ? text(language, 'keepBoth', { n: fix.length, ids, m: asked.length, asked: open })
        : fix.length > 0 ? text(language, 'keepSuggested', { n: fix.length, ids })
          : text(language, 'keepAsked', { n: asked.length, ids: asked.length > 0 ? open : '' });
      return [head, passed, more].filter(Boolean).join('\n\n');
    });
    return {
      html,
      keyboard: [[button(text(language, 'keepAll'), 'all'), button(text(language, 'back'), 'back')]],
    };
  }
  if (view.at === 'pick') {
    const ids = idsToPick(sheet, view.only);
    const item = sheet.items.find(({ id }) => id === ids[view.index]);
    if (item) {
      const soFar = idsToPick(sheet, 'all').filter((id) => id !== item.id && picks[id])
        .map((id) => `${escapeHtml(id)} ${text(language, picks[id])}`);
      const current = [
        `${headOf(sheet, language)}\n${text(language, 'picking', { n: view.index + 1, total: ids.length })}`,
        itemBlock(item, sheet.unjudged, language, FULL),
      ].join('\n\n');
      return {
        html: fitList(language, soFar.length, (shown, more) => [
          current,
          shown > 0 ? text(language, 'soFar', { picks: soFar.slice(0, shown).join(', ') }) : '',
          more,
        ].filter(Boolean).join('\n\n')),
        keyboard: [choiceRow(sheet, item, view.index, language), [button(text(language, 'restart'), 'back')]],
      };
    }
  }
  return {
    html: fitPicks(language, sheet.items, sheet.repeats, picks, true,
      (body) => `${headOf(sheet, language)}\n${text(language, 'confirm')}\n\n${body}`),
    keyboard: [[button(text(language, 'send'), 'send'), button(text(language, 'again'), 'one')]],
  };
}

export function drawEnd(
  run: FlowRun | null,
  saved: { nodeId: string; round: number; shownTask?: string; items: Array<{ id: string; dupOf?: string }>; repeats: string[]; picks: RulingPicks },
  end: RulingEnd,
  language: Language,
): string {
  const node = run?.definition.nodes.find((n) => n.id === saved.nodeId);
  const blocks: string[] = [];
  if (run) {
    const repo = repoLabel(language, { repoId: run.repoId, repoIds: runRepos(run).map((r) => r.repoId), repoGroupName: run.repoGroupName });
    const title = `[${label(routineName(language, run))}]${end.state === 'ruled' ? ` ${text(language, 'ruled')}` : ''}`;
    blocks.push(`<b>${title}</b>\n${placeLine(language, repo, node ? stepName(node) : saved.nodeId, saved.shownTask, saved.round)}`);
  }
  if (end.state === 'ended') blocks.push(text(language, 'ended'));
  else if (end.state === 'refused') blocks.push(text(language, 'refused', { reason: cut(end.reason, REFUSED_CUT) }));
  else {
    const telegram = end.via === 'telegram';
    const n = Object.values(end.rulings).filter((action) => action === 'fix').length;
    // An AI task fixes the findings by itself.
    const isJob = node?.kind === 'job';
    const targetId = end.reworkTo ?? node?.review?.reworkTo ?? (isJob ? node.id : undefined);
    const target = run?.definition.nodes.find((one) => one.id === targetId);
    const task = saved.shownTask === undefined ? undefined : label(saved.shownTask);
    const next = task !== undefined
      ? text(language, n > 0 ? 'toTask' : 'taskDone', { n, task })
      : n > 0 ? text(language, 'toStep', { n, step: label(target ? stepName(target) : targetId ?? '') }) : text(language, isJob ? 'jobGoesOn' : 'nextStep');
    const status = [
      text(language, telegram ? 'onTelegram' : 'onDashboard'),
      ...(!telegram && Object.keys(saved.picks).length > 0 ? [text(language, 'notSent')] : []),
      next,
    ].join(' ');
    return fitPicks(language, saved.items, saved.repeats, end.rulings, telegram, (body) => [...blocks, body, status].join('\n\n'));
  }
  return blocks.join('\n\n');
}

export function readPress(data: string): { token: string; action: RulingAction } | null {
  const match = /^rf:([0-9a-f]{16}):(?:(go|rest|one|keep|all|back|send)|p:(\d{1,4}):([fk]))$/.exec(data);
  if (!match) return null;
  const [, token, word, index, pick] = match;
  return { token, action: word ? (word as RulingAction) : { index: Number(index), pick: pick === 'f' ? 'fix' : 'keep' } };
}

export function rulingText(language: Language, key: 'already' | 'busy' | 'off' | 'picked' | 'useButtons'): string {
  return text(language, key);
}
