import { fixReworkTo } from '../flow/job-rules.js';
import type { Choices } from '../flow/push-decisions.js';
import type { PushPreview } from '../flow/push-preview.js';
import type { FlowRun } from '../flow/types.js';
import type { Language } from '../shared/language.js';
import {
  LIMIT, LINE_CUT, REASON_ROOM, askedLast, buttonOf, choiceText, clip, commitBlock, decisionText, drawPush, drawPushConfirm, fit, headOf, mergeLines,
  movedWarning, oneLine, problemLines, reasonLines, resultOf, reviewLines, reworkAbout, testGroups, testLines, text, toDecide, turnRow,
  type ApprovalSheet, type Block, type PushOptions,
} from './approval-message.js';
import { escapeHtml, visibleLength, type Keyboard } from './telegram-doc.js';

type Screen = { html: string; keyboard: Keyboard };

// What the parts beside the impact may take of a page, so that the recommendation shows however long the rest is.
const PART_CUT = 600;

/** One problem to decide. Those after it are open once it is chosen. */
export function drawPick(run: FlowRun, sheet: ApprovalSheet, { index, choices }: { index: number; choices: Choices }, language: Language): Screen {
  const button = buttonOf(sheet);
  const items = toDecide(run, sheet.nodeId);
  const item = items[index];
  const { title, impact, advice, ruled } = decisionText(run, item, language);
  const head = headOf(run, sheet, language, true, items.length);
  const note = text(language, 'decisionCut');

  const name = clip(`${index + 1}/${items.length}. ${title}`, PART_CUT);
  const rest = [advice, ...(ruled ? [ruled] : [])];
  const shownRest = rest.map((line) => clip(line, PART_CUT));
  const used = [visibleLength(head), name.length, ...shownRest.map((line) => line.length), note.length].reduce((sum, length) => sum + length + 2, 0);
  const shownImpact = clip(impact, LIMIT - used);
  const isCut = shownImpact !== impact || !name.endsWith(title) || shownRest.some((line, i) => line !== rest[i]);

  const body = [`<b>${escapeHtml(name)}</b>`, ...[shownImpact, ...shownRest].filter(Boolean).map(escapeHtml)].join('\n');
  const choose = (as: Choices[string]) => {
    const label = choiceText(language, as);
    return button(`${choices[item.id] === as ? '● ' : ''}${as === item.recommend ? text(language, 'recommended', { choice: label }) : label}`, `d:${index}:${as === 'fix' ? 'f' : 'k'}`);
  };
  const hasNext = index < items.length - 1 && Object.hasOwn(choices, item.id);
  return {
    html: [head, body, ...(isCut ? [note] : [])].join('\n\n'),
    keyboard: [[choose('fix'), choose('keep')], turnRow(sheet, index, items.length, 'q', language, hasNext), [button(text(language, 'toStart'), 'back')]],
  };
}

/** What was chosen, before it is sent. With nothing to fix it is the second look at the push, or tells why that cannot be approved. */
export function drawPicked(
  run: FlowRun, sheet: ApprovalSheet, preview: PushPreview | null, choices: Choices, language: Language, options: Omit<PushOptions, 'choices'> = {},
): Screen {
  const button = buttonOf(sheet);
  const items = toDecide(run, sheet.nodeId);
  const [fix, keep] = (['fix', 'keep'] as const).map((choice) => items.filter(({ id }) => choices[id] === choice));
  const back = button(`◀ ${text(language, 'back')}`, 'back');
  const screen = (top: string[], blocks: Block[], first: Keyboard[number]): Screen => ({
    html: [...fit([headOf(run, sheet, language, true), ...top], blocks, LIMIT - REASON_ROOM, language).parts, ...reasonLines(options.reason)].join('\n\n'),
    keyboard: [[...first, back]],
  });
  const kept = { lines: problemLines(run, 'keepList', keep, language) };

  if (fix.length > 0) {
    const reworkTo = fixReworkTo(run.definition, sheet.nodeId);
    return screen(
      [escapeHtml(text(language, 'fixQuestion', { n: fix.length })), ...(reworkTo === undefined ? [] : [reworkAbout(run, sheet, reworkTo, language)])],
      [{ lines: problemLines(run, 'fixList', fix, language) }, kept],
      reworkTo === undefined ? [] : [button(`✅ ${text(language, 'fixChosen', { n: fix.length })}`, 'c_pick')],
    );
  }
  const { canApprove, blocked, neverFits } = drawPush(run, sheet, preview, language, options);
  if (canApprove && preview) return drawPushConfirm(run, sheet, preview, language, { ...options, kept: keep });
  const top = [...movedWarning(options.moved ?? [], language).lines, ...blocked];
  if (neverFits) return screen([...top, escapeHtml(text(language, 'approveThere'))], [kept], []);
  return screen(top, [kept], [button(`🔄 ${text(language, 'reread')}`, 'reread')]);
}

const graphemes = new Intl.Segmenter();

/** text in parts of at most max characters, cut between characters as a reader sees them */
function partsOf(value: string, max: number): string[] {
  if (value.length <= max) return [value];
  const parts = [''];
  for (const { segment } of graphemes.segment(value)) {
    if (parts.at(-1)!.length + segment.length > max) parts.push('');
    parts[parts.length - 1] += segment;
  }
  return parts;
}

/** The blocks as HTML pages, line by line. Not through Markdown: what a commit is called can hold its marks. */
function pagesOfBlocks(blocks: Block[], max: number): string[] {
  const pages: string[] = [];
  let page: string[] = [];
  let used = 0;
  const flush = () => {
    const html = page.join('\n').trim();
    if (html) pages.push(html);
    page = [];
    used = 0;
  };
  const add = (line: string, isTitle = false) => {
    for (const part of partsOf(line, max)) {
      if (used + part.length > max) flush();
      page.push(isTitle ? `<b>${escapeHtml(part)}</b>` : escapeHtml(part));
      used += part.length + 1;
    }
  };
  for (const { title, lines } of blocks) {
    if (lines.length === 0) continue;
    if (page.length > 0) add('');
    if (title !== undefined) add(title, true);
    for (const line of lines) add(line);
  }
  flush();
  return pages.length > 0 ? pages : [''];
}

// Only the name of the file: the folders are those of this PC.
function documentLine({ title, path }: { title: string; path: string }): string {
  const file = path.split(/[\\/]/).at(-1)!;
  return `· ${title.trim() ? `${oneLine(title, LINE_CUT)} (${file})` : file}`;
}

/** The records behind the approval of a push. Without a preview, what the run knows of them. */
export function drawMore(run: FlowRun, sheet: ApprovalSheet, preview: PushPreview | null, wanted: number, language: Language): Screen {
  const result = resultOf(run, sheet.nodeId, preview);
  const asked = askedLast(run, sheet.nodeId, language);
  const tests = result ? testLines(testGroups(run, result.answer, language), language, true) : [];
  const blocks: Block[] = [
    { lines: preview ? [] : [text(language, 'block.previewFailed')] },
    { title: text(language, 'reviews'), lines: reviewLines(run, sheet, language) },
    ...(preview?.repos ?? []).map((repo) => commitBlock(repo, language)),
    { title: text(language, 'main'), lines: result ? mergeLines(run, result, language) : [] },
    { title: text(language, 'tests'), lines: tests.length > 0 ? tests : [text(language, 'noTests')] },
    ...(asked ? [{ title: asked.title, lines: testLines(asked.tests, language, true) }] : []),
    { title: text(language, 'docs'), lines: (result?.answer.documents ?? []).map(documentLine) },
  ];
  const head = headOf(run, sheet, language, true, toDecide(run, sheet.nodeId).length);
  const pages = pagesOfBlocks(blocks, LIMIT - visibleLength(head) - 2);
  const page = Math.min(Math.max(wanted, 0), pages.length - 1);
  return {
    html: `${head}\n\n${pages[page]}`,
    keyboard: [turnRow(sheet, page, pages.length, 'p', language), [buttonOf(sheet)(text(language, 'toStart'), 'back')]],
  };
}
