import { mainPath, stepName } from '../flow/definition.js';
import { canReworkTo, pushJobAfter, retestJobBefore } from '../flow/job-rules.js';
import type { PushPreview } from '../flow/push-preview.js';
import { isMultiRepo, runRepos } from '../flow/run-repos.js';
import type { FlowRun, JobAnswer, StepKind } from '../flow/types.js';
import { hubText, repoLabel, type HubTextKey } from '../shared/hub-text.js';
import type { Language } from '../shared/language.js';
import { routineName } from './flow-notices.js';
import { cutMarkdown, documentName, escapeHtml, pagesOf, visibleLength, type Keyboard } from './telegram-doc.js';

export type ApprovalSheet = { token: string; gen: number; nodeId: string; artifactId: string; artifactVersion: number };
export type DocView = { at: 'start' } | { at: 'full'; page: number };
export type ApprovalView =
  | DocView
  | { at: 'confirm_push' }
  | { at: 'confirm_retest' }
  | { at: 'reject_pick' }
  | { at: 'reject_input'; reworkTo: string }
  | { at: 'reject_confirm'; reworkTo: string; confirmMessageId: number };
// ok approves a document at once and only opens the confirmation of a push. The c_ actions are the second presses.
// cancel and again are on the message that confirms a rejection, the others on the approval message.
export type ApprovalAction =
  | 'ok' | 'c_ok' | 'retest' | 'c_retest' | 'fix' | 'c_fix' | 'again' | 'cancel' | 'back' | 'full' | 'file' | 'nop' | 'reread' | 'resend'
  | { page: number }
  | { step: number }; // the place in reworkSteps
export type BlockReason = 'truncated' | 'remoteUnread' | 'targetUnknown' | 'unfinished' | 'previewFailed';
export type ApprovalStopText = Extract<HubTextKey, `routine.${string}`>;
type Via = 'telegram' | 'dashboard';
// unsent: something was being written on Telegram when the approval was settled elsewhere.
export type ApprovalEnd = { unsent?: true } & (
  | { state: 'approved' | 'retested'; via: Via }
  | { state: 'rejected'; via: Via; reworkTo: string }
  | { state: 'stopped' }
  // stopText names the kind of stop. The error of the run can hold folder paths of this PC, so it is never shown.
  | { state: 'failed'; stopText: ApprovalStopText }
);

export const APPROVAL_TEXT = {
  waitingPush: ['반영(푸시) 승인을 기다립니다', 'Waiting for your approval to push'],
  priorDoc: ['이전 문서', 'Earlier document'],

  approve: ['승인', 'Approve'],
  fix: ['고칠 점 적기', 'Request changes'],
  full: ['전문 보기', 'Read all'],
  file: ['파일 받기', 'Get file'],
  prev: ['이전', 'Previous'],
  next: ['다음', 'Next'],
  toStart: ['승인 화면으로', 'Back to the approval'],
  approvePush: ['반영 승인', 'Approve push'],
  approvePushSure: ['반영 승인 확정', 'Yes, approve push'],
  reread: ['다시 읽기', 'Read again'],
  retest: ['최신 main 받아 다시 테스트', 'Merge latest main and test'],
  retestSure: ['다시 테스트', 'Test again'],
  back: ['돌아가기', 'Back'],
  pickAgain: ['단계 다시 고르기', 'Pick another step'],
  cancel: ['취소', 'Cancel'],
  sendBack: ['이대로 되돌리기', 'Send back'],
  rewrite: ['다시 쓰기', 'Rewrite'],
  resend: ['새 내용 다시 보내기', 'Send the new contents'],
  defaultStep: ['{step} (기본)', '{step} (default)'],

  reviews: ['검토', 'Reviews'],
  roundPass: ['{step} {n}회차 통과', '{step}, round {n}: passed'],
  roundReject: ['{step} {n}회차 반려', '{step}, round {n}: rejected'],
  roundDone: ['{step} {n}회차 완료', '{step}, round {n}: done'],
  findings: ['지적 {n}건', 'findings: {n}'],
  reviewSkipped: ['{step} 건너뜀', '{step}: skipped'],
  sentBack: ['내가 되돌림 → {step}', 'You sent it back to {step}'],
  tasks: ['작업 {n}개', 'Tasks: {n}'],
  outline: ['목차', 'Contents'],
  docCut: ['내용이 길어 일부를 생략했습니다. 아래 버튼으로 전문을 확인하세요.', 'Part of it is left out. Use the buttons below to read all of it.'],
  noDocument: ['문서를 읽지 못했습니다. 대시보드에서 확인하세요.', 'The document could not be read. See it in the dashboard.'],

  moved: ['⚠️ 원격 주소가 바뀐 저장소: {repos}', '⚠️ The address of the remote has changed: {repos}'],
  blockedHead: ['⛔ 텔레그램에서는 승인할 수 없습니다. 자세한 이유는 대시보드에서 확인하세요.', '⛔ This cannot be approved on Telegram. See the dashboard for details.'],
  'block.truncated': ['내용이 잘림: 다 보여 주지 못했습니다', 'Cut: not all of it is shown'],
  'block.remoteUnread': ['원격을 읽지 못한 저장소: {repos}', 'Remote not read: {repos}'],
  'block.targetUnknown': ['푸시 대상을 확인하지 못했거나 푸시 주소가 따로 설정된 저장소: {repos}', 'Where the push goes is not certain, or a separate push address is set: {repos}'],
  'block.unfinished': ['커밋하지 않은 변경이나 끝나지 않은 병합이 있는 저장소: {repos}', 'Uncommitted changes or an unfinished merge: {repos}'],
  'block.previewFailed': ['푸시할 내용을 읽지 못했습니다', 'What would be pushed could not be read'],

  lapsed: ['승인을 거둔 이유', 'Approval taken back'],
  asked: ['AI가 멈췄을 때', 'When the AI stopped'],
  askedDone: ['앞 호출의 결과', 'Result of the call before'],
  answered: ['내 답(승인하면 AI에게 전합니다)', 'Your answer (the AI gets it once you approve)'],
  revivedWarn: ['{repo}에서 사라졌던 커밋 {n}개가 이 푸시로 다시 올라갑니다', 'Commits that were gone from {repo} go up again with this push: {n}'],
  beforeWarn: ['{repo}: 시작 전부터 푸시하지 않은 커밋 {n}개 포함', '{repo}: commits not pushed since before the run: {n}'],
  newWarn: ['{repo}의 원격에 새 커밋 {n}개가 올라왔습니다', 'New commits on the remote of {repo}: {n}'],
  older: ['테스트 결과가 나온 뒤 HEAD가 바뀐 저장소: {repos}. 지금 푸시할 내용을 확인한 결과가 아닙니다', 'HEAD has changed since the tests: {repos}. They do not cover what would be pushed now'],

  commitCount: ['커밋 {n}개', 'Commits: {n}'],
  statusNone: ['푸시 안 함', 'Nothing to push'],
  statusPushed: ['이미 올라감', 'Already on the target branch'],
  statusUnread: ['원격 확인 못 함', 'Remote not known'],
  beforeTitle: ['시작 전부터 푸시하지 않은 커밋', 'Not pushed since before the run'],
  revivedTitle: ['원격에서 사라졌던 커밋', 'Were gone from the remote'],
  newTitle: ['원격의 새 커밋', 'New on the remote'],

  tests: ['테스트', 'Tests'],
  failedTests: ['❌ 실패 {n}개', '❌ Failed: {n}'],
  unknownTests: ['❔ 실행하지 못했거나 확인할 항목 {n}개', '❔ Not run or to be checked: {n}'],
  passedTests: ['✅ 통과 {n}개', '✅ Passed: {n}'],
  how: ['확인 방법: {how}', 'How to check: {how}'],
  noTests: ['테스트 결과 없음', 'No test results'],
  noTest: ['합치기·테스트 안 함', 'Not merged or tested'],
  testCut: ['건너뜀: AI가 작업하다 멈췄습니다. 이미 합친 것이 있으면 확인과 검토를 마치지 않은 상태입니다', 'Skipped after the AI had begun. Whatever it merged was neither checked nor reviewed to the end'],
  testLeft: ['고치지 않은 지적 {n}건', 'Findings not fixed: {n}'],
  main: ['최신 main', 'Latest main'],
  noConflict: ['충돌 없음', 'no conflicts'],
  nothingMerged: ['새로 합친 것 없음', 'nothing newly merged'],
  solved: ['충돌한 파일 {n}개를 AI가 해결', 'conflicting files solved by the AI: {n}'],
  moreChanged: ['합치면서 더 고친 내용: {review}', 'What it changed besides merging: {review}'],
  reviewNone: ['검토 안 함', 'not reviewed'],
  reviewPass: ['검토 통과', 'review passed'],
  reviewPassWith: ['검토 통과(지적 {n}건)', 'review passed, findings: {n}'],
  reviewLeft: ['지적 {n}건 남긴 채 진행', 'went on with findings left: {n}'],

  sureQuestion: ['정말 반영(푸시)을 승인할까요?', 'Really approve the push?'],
  retestQuestion: ['최신 main을 받아 다시 테스트할까요? ({step} 단계로 되돌아갑니다)', 'Merge the latest main and test again? (The run goes back to the {step} step)'],
  pickQuestion: ['어느 단계로 되돌릴까요?', 'Which step should it go back to?'],
  target: ['되돌릴 단계: {step}', 'Back to: {step}'],
  again: ['다시 실행할 단계: {steps}', 'Steps to run again: {steps}'],
  writeHere: ['이 메시지에 답장(Reply)으로 고칠 점을 적어 보내세요.', 'Reply to this message with what has to be changed.'],
  written: ['적은 글', 'What you wrote'],
  commentCut: ['글이 길어 앞부분만 보였습니다. 보낼 때는 전체를 전합니다.', 'Only the start is shown. All of it is sent.'],
  noPhoto: ['사진은 전달하지 않습니다. 필요하면 대시보드에서 되돌리세요.', 'The photo is not sent. Send it back in the dashboard if it is needed.'],

  resendFailed: [
    '🔄 저장소 또는 원격 내용이 바뀌어 승인하지 않았습니다. 새 내용을 보내지 못했습니다. 아래 버튼으로 다시 보내거나 대시보드에서 확인하세요.',
    '🔄 Not approved: a repository or a remote has changed. The new contents could not be sent. Send them again with the button below, or see the dashboard.',
  ],
  resent: ['🔄 저장소 또는 원격 내용이 바뀌어 승인하지 않았습니다. 새 내용으로 다시 보냈습니다.', '🔄 Not approved: a repository or a remote has changed. The new contents were sent.'],
  approvedTelegram: ['✅ 텔레그램에서 승인함.', '✅ Approved on Telegram.'],
  approvedDashboard: ['✅ 대시보드에서 승인함.', '✅ Approved in the dashboard.'],
  rejectedTelegram: ['↩️ 텔레그램에서 되돌림 → {step}', '↩️ Sent back on Telegram → {step}'],
  rejectedDashboard: ['↩️ 대시보드에서 되돌림 → {step}', '↩️ Sent back in the dashboard → {step}'],
  retestedTelegram: ['🔁 텔레그램에서 다시 테스트를 시킴.', '🔁 Testing again, asked on Telegram.'],
  retestedDashboard: ['🔁 대시보드에서 다시 테스트를 시킴.', '🔁 Testing again, asked in the dashboard.'],
  runStopped: ['실행이 중단되어 승인을 마쳤습니다.', 'The run was stopped, which ended the approval.'],
  failed: ['진행하지 못했습니다: {reason}', 'Could not go on: {reason}'],
  unsent: ['텔레그램에서 쓰던 글은 보내지 않았습니다.', 'What you were writing on Telegram was not sent.'],

  alreadyApproved: ['이미 승인한 항목입니다', 'This was already approved'],
  alreadyRejected: ['이미 되돌린 항목입니다', 'This was already sent back'],
  alreadyRetested: ['이미 다시 테스트를 시킨 항목입니다', 'Testing again was already asked'],
  alreadyStopped: ['이미 중단된 실행입니다', 'This run was already stopped'],
  past: ['이미 지난 승인입니다', 'This approval has moved on'],
  screenChanged: ['화면이 바뀌었습니다. 최신 버튼을 눌러 주세요.', 'The screen has changed. Press one of the latest buttons.'],
  checking: ['확인하는 중입니다', 'Checking'],
  busy: ['잠시 뒤 다시 눌러 주세요', 'Press again in a moment'],
  off: ['작업 루틴이 꺼져 있습니다', 'Routines are turned off'],
  changed: ['저장소나 원격이 바뀌어 승인하지 않았습니다.', 'Not approved: a repository or a remote has changed.'],
  blocked: ['텔레그램에서는 승인할 수 없습니다. 메시지의 이유를 확인하고 대시보드에서 처리하세요.', 'This cannot be approved on Telegram. See the reason in the message and use the dashboard.'],
  fileFailed: ['파일을 보내지 못했습니다', 'The file could not be sent'],
  useButtons: ['버튼으로 골라 주세요. 고칠 점은 「고칠 점 적기」를 누른 뒤 답장하세요.', 'Use the buttons. To request changes, press that button first and then reply.'],
  needText: ['고칠 점을 글로 적어 답장해 주세요.', 'Reply with what has to be changed, in text.'],
  draftLost: ['허브가 재시작되어 쓰던 글이 없어졌습니다. 다시 답장해 주세요.', 'The hub restarted and what you wrote is gone. Reply again.'],
} as const satisfies Record<string, readonly [ko: string, en: string]>;

export type ApprovalNotice =
  | 'alreadyApproved' | 'alreadyRejected' | 'alreadyRetested' | 'alreadyStopped' | 'past' | 'screenChanged' | 'checking' | 'busy' | 'off'
  | 'changed' | 'blocked' | 'noDocument' | 'fileFailed' | 'useButtons' | 'needText' | 'draftLost';

type TextKey = keyof typeof APPROVAL_TEXT;
type Params = Record<string, string | number>;

function text(language: Language, key: TextKey, params: Params = {}): string {
  const template = APPROVAL_TEXT[key][language === 'ko' ? 0 : 1];
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : whole));
}

export function approvalText(language: Language, key: ApprovalNotice): string {
  return text(language, key);
}

// Every limit here counts plain characters, which is what Telegram counts of the escaped text.
const LIMIT = 4000;
const NAME_CUT = 100;
const NAMES_CUT = 300;
const REASON_CUT = 300;
const REASON_ROOM = REASON_CUT + 2;
const EXCERPT_CUT = 2000;
const STEPS_CUT = 1000;
// What one line may take once not everything fits, so that the lines after it still show.
const LINE_CUT = 200;
const HASH_SHOWN = 8;

const graphemes = new Intl.Segmenter();

function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  let kept = '';
  for (const { segment } of graphemes.segment(value)) {
    if (kept.length + segment.length > max - 1) break;
    kept += segment;
  }
  return `${kept}…`;
}

const flat = (value: string) => value.replace(/\s+/g, ' ').trim();
const oneLine = (value: string, max = NAME_CUT) => clip(flat(value), max);
const listed = (values: string[]) => oneLine(values.join(', '), NAMES_CUT);

const nodeOf = (run: FlowRun, nodeId: string) => run.definition.nodes.find((node) => node.id === nodeId);

function stepOf(run: FlowRun, nodeId: string): string {
  const node = nodeOf(run, nodeId);
  return node ? stepName(node) : nodeId;
}

const artifactOf = (run: FlowRun, artifactId: string) => run.artifacts.find(({ id }) => id === artifactId);
const pushes = (run: FlowRun, nodeId: string) => pushJobAfter(run.definition, nodeId) !== null;

type Saved = Pick<ApprovalSheet, 'nodeId' | 'artifactId' | 'artifactVersion'>;

function headOf(run: FlowRun, saved: Saved, language: Language, waiting: boolean): string {
  const repo = repoLabel(language, { repoId: run.repoId, repoIds: runRepos(run).map((r) => r.repoId), repoGroupName: run.repoGroupName });
  const status = pushes(run, saved.nodeId) ? text(language, 'waitingPush') : hubText(language, 'routine.approve');
  const title = `[${oneLine(routineName(language, run))}]${waiting ? ` ${status}` : ''}`;
  const artifact = artifactOf(run, saved.artifactId);
  const document = artifact && `${artifact.kind === 'prior' ? text(language, 'priorDoc') : oneLine(stepOf(run, artifact.nodeId))} v${saved.artifactVersion}`;
  const about = [oneLine(repo), oneLine(stepOf(run, saved.nodeId)), document].filter((part) => part !== undefined).join(' · ');
  return `<b>${escapeHtml(title)}</b>\n${escapeHtml(about)}`;
}

type Block = { title?: string; lines: string[] };

// Whole lines only, so that no tag or escape is ever cut in two.
function fill(blocks: Block[], room: number, lineCut: number): { parts: string[]; cut: boolean } {
  const parts: string[] = [];
  let left = room;
  let cut = false;
  for (const { title, lines } of blocks) {
    const out: string[] = [];
    let full = false;
    for (const line of lines) {
      const shown = clip(line, lineCut);
      const named = out.length === 0 ? title : undefined;
      const heading = named === undefined ? undefined : clip(named, lineCut);
      const cost = shown.length + (out.length > 0 ? 1 : 2) + (heading === undefined ? 0 : heading.length + 1);
      full = cost > left;
      cut ||= full || shown !== line || heading !== named;
      if (full) break;
      left -= cost;
      if (heading !== undefined) out.push(`<b>${escapeHtml(heading)}</b>`);
      out.push(escapeHtml(shown));
    }
    if (out.length > 0) parts.push(out.join('\n'));
    if (full) break;
  }
  return { parts, cut };
}

/** top is never cut. The rest is shown whole if it fits in room, and line by line from the start otherwise. */
function fit(top: string[], blocks: Block[], room: number, language: Language): { parts: string[]; cut: boolean } {
  const left = room - top.reduce((sum, part) => sum + visibleLength(part) + 2, -2);
  const whole = fill(blocks, left, Infinity);
  if (!whole.cut) return { parts: [...top, ...whole.parts], cut: false };
  const mark = hubText(language, 'cut');
  return { parts: [...top, ...fill(blocks, left - mark.length - 2, LINE_CUT).parts, escapeHtml(mark)], cut: true };
}

const buttonOf = (sheet: ApprovalSheet) => (label: string, action: string) => ({ text: label, callback_data: `ra:${sheet.token}:${sheet.gen}:${action}` });

/** What the reviews before this approval came to, over the same range as reviewHistory of the dashboard. */
function reviewLines(run: FlowRun, sheet: ApprovalSheet, language: Language): string[] {
  const work = artifactOf(run, sheet.artifactId);
  if (!work) return [];
  const path = mainPath(run.definition);
  const placeOf = (id: string) => path.indexOf(id);
  const from = work.kind === 'prior' ? -1 : placeOf(work.nodeId);
  const isBetween = ({ nodeId }: { nodeId: string }) =>
    placeOf(nodeId) > from && placeOf(nodeId) < placeOf(sheet.nodeId) && nodeOf(run, nodeId)?.kind === 'review';
  const since = Math.max(0, ...run.decisions.filter(({ reworkTo }) => reworkTo !== undefined && placeOf(reworkTo) < from).map(({ at }) => at));
  const own = run.decisions.filter((d) => d.taskId === undefined && d.at > since);

  const rounds = run.artifacts
    .filter((doc) => doc.kind !== 'prior' && isBetween(doc) && doc.createdAt > since && doc.review?.verdict !== 'skipped')
    .map((doc) => {
      const verdict = doc.review?.verdict;
      const key = verdict === 'reject' ? 'roundReject' : verdict === 'pass' ? 'roundPass' : 'roundDone';
      const findings = doc.review?.findings ?? 0;
      const line = text(language, key, { step: oneLine(stepOf(run, doc.nodeId)), n: doc.version });
      return { at: doc.createdAt, line: findings > 0 ? `${line} · ${text(language, 'findings', { n: findings })}` : line };
    });
  // The detail of a skip can hold the error of a failed call, with folder paths, so only the skip itself is told.
  const skips = own.filter((d) => d.action === 'skip' && isBetween(d))
    .map((d) => ({ at: d.at, line: text(language, 'reviewSkipped', { step: oneLine(stepOf(run, d.nodeId)) }) }));
  const sentBack = own.filter(({ action, by, reworkTo }) => action === 'reject' && !by && placeOf(reworkTo!) < placeOf(sheet.nodeId))
    .map((d) => ({ at: d.at, line: text(language, 'sentBack', { step: oneLine(stepOf(run, d.reworkTo!)) }) }));
  return [...rounds, ...skips, ...sentBack].sort((a, b) => a.at - b.at).map(({ line }) => `· ${line}`);
}

function headings(markdown: string): string[] {
  const found: string[] = [];
  let inCode = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (line.trimStart().startsWith('```')) inCode = !inCode;
    const match = inCode ? null : /^(#{1,6})\s+(.+)$/.exec(line);
    if (match) found.push(`${'  '.repeat(match[1].length - 1)}· ${oneLine(match[2].replace(/\*\*|`/g, ''), LINE_CUT)}`);
  }
  return found;
}

/** The approval of a plan or another document that nothing is pushed after. markdown: null where it could not be read. */
export function drawDoc(run: FlowRun, sheet: ApprovalSheet, markdown: string | null, view: DocView, language: Language): { html: string; keyboard: Keyboard } {
  const button = buttonOf(sheet);
  const head = headOf(run, sheet, language, true);

  if (view.at === 'full') {
    const toStart = [button(text(language, 'toStart'), 'back')];
    if (markdown === null) return { html: `${head}\n\n${text(language, 'noDocument')}`, keyboard: [toStart] };
    const pages = pagesOf(markdown);
    const page = Math.min(Math.max(view.page, 0), pages.length - 1);
    const turn = [button(`${page + 1}/${pages.length}`, 'nop')];
    if (page > 0) turn.unshift(button(`◀ ${text(language, 'prev')}`, `p:${page - 1}`));
    if (page < pages.length - 1) turn.push(button(`${text(language, 'next')} ▶`, `p:${page + 1}`));
    return { html: `${head}\n\n${pages[page]}`, keyboard: [turn, toStart] };
  }

  const keyboard: Keyboard = [
    [button(`✅ ${text(language, 'approve')}`, 'ok'), button(`✏️ ${text(language, 'fix')}`, 'fix')],
    [button(`📖 ${text(language, 'full')}`, 'full'), button(`📎 ${text(language, 'file')}`, 'file')],
  ];
  const tasks = artifactOf(run, sheet.artifactId)?.tasks;
  const outline = tasks?.length || markdown === null ? [] : headings(markdown);
  const blocks: Block[] = [{ title: text(language, 'reviews'), lines: reviewLines(run, sheet, language) }];
  if (tasks?.length) {
    const lines = tasks.map(({ id, title, repoId }) => [oneLine(id), isMultiRepo(run) && repoId && `[${oneLine(repoId)}]`, oneLine(title, LINE_CUT)]
      .filter(Boolean).join(' '));
    blocks.push({ title: text(language, 'tasks', { n: tasks.length }), lines });
  } else if (outline.length > 0) {
    blocks.push({ title: text(language, 'outline'), lines: outline });
  }

  const note = text(language, 'docCut');
  const unreadable = markdown === null ? text(language, 'noDocument') : undefined;
  const room = LIMIT - note.length - 2 - (unreadable === undefined ? 0 : unreadable.length + 2);
  const { parts, cut } = fit([head], blocks, room, language);
  let isCut = cut;
  if (markdown !== null && !tasks?.length && outline.length === 0) {
    const used = parts.reduce((sum, part) => sum + visibleLength(part) + 2, 0);
    const excerpt = cutMarkdown(markdown, Math.max(0, Math.min(EXCERPT_CUT, room - used)));
    if (excerpt.html) parts.push(excerpt.html);
    isCut ||= excerpt.truncated;
  }
  if (unreadable !== undefined) parts.push(unreadable);
  if (isCut) parts.push(note);
  return { html: parts.join('\n\n'), keyboard };
}

/** The markdown of the document that is approved, as a file. */
export function docFile(run: FlowRun, sheet: ApprovalSheet, markdown: string): { name: string; content: string } {
  const artifact = artifactOf(run, sheet.artifactId);
  return { name: documentName(stepOf(run, artifact?.nodeId ?? sheet.nodeId), `-v${sheet.artifactVersion}.md`), content: markdown };
}

type Repo = PushPreview['repos'][number];

const goesUp = ({ status }: Repo) => status !== 'none';
const sizeOf = ({ commits, before, revived = [] }: Repo) => commits.length + before.length + revived.length;
const commitLines = (commits: Repo['commits']) => commits.map(({ hash, subject }) => `· ${hash.slice(0, HASH_SHOWN)} ${subject}`);

function statusText(repo: Repo, language: Language): string {
  const n = sizeOf(repo);
  const isUp = goesUp(repo) && !(repo.status === 'pushed' && n === 0);
  const status = isUp ? text(language, 'commitCount', { n }) : text(language, repo.status === 'pushed' ? 'statusPushed' : 'statusNone');
  return repo.remote === null ? `${status} · ${text(language, 'statusUnread')}` : status;
}

// Not shortened here: a push target that does not fit whole has to reach fit, which then blocks the approval.
const repoTitle = ({ repoId, target }: Repo) => `${flat(repoId)} → ${flat(`${target.remote}/${target.branch}`)}`;

function repoBlock(repo: Repo, language: Language): Block {
  const part = (title: TextKey, commits: Repo['commits']) => (commits.length > 0 ? [`${text(language, title)}:`, ...commitLines(commits)] : []);
  return {
    title: repoTitle(repo),
    lines: [
      statusText(repo, language),
      ...commitLines(repo.commits),
      ...part('beforeTitle', repo.before),
      ...part('revivedTitle', repo.revived ?? []),
      ...(goesUp(repo) ? part('newTitle', repo.newUpstream) : []),
    ],
  };
}

/** What has happened around the push that speaks against approving it at once. */
function cautionLines(preview: PushPreview, language: Language): string[] {
  const { repos, result } = preview;
  const per = (key: TextKey, of: Repo[], count: (repo: Repo) => number) =>
    of.filter((repo) => count(repo) > 0).map((repo) => text(language, key, { repo: oneLine(repo.repoId), n: count(repo) }));
  const changed = repos.filter((repo) => goesUp(repo) && result?.push.some(({ repoId, head }) => repoId === repo.repoId && head !== repo.head));
  return [
    ...per('revivedWarn', repos, ({ revived = [] }) => revived.length),
    ...per('beforeWarn', repos, ({ before }) => before.length),
    ...per('newWarn', repos.filter(goesUp), ({ newUpstream }) => newUpstream.length),
    ...(changed.length > 0 ? [text(language, 'older', { repos: flat(changed.map(({ repoId }) => repoId).join(', ')) })] : []),
  ].map((line) => `⚠️ ${line}`);
}

type Test = JobAnswer['tests'][number];

function testGroups(run: FlowRun, { tests, unchecked }: Pick<JobAnswer, 'tests' | 'unchecked'>, language: Language) {
  const nameOf = (repoId: string, name: string) => `· ${isMultiRepo(run) ? `${repoId}: ` : ''}${name}`;
  const of = (wanted: Test['result']) => tests.filter((test) => test.result === wanted);
  const rowOf = ({ repoId, name, note }: Test) => ({ name: nameOf(repoId, name), note: note.trim() });
  return {
    failed: of('fail').map(rowOf),
    unknown: [
      ...of('not_run').map(rowOf),
      ...unchecked.map(({ repoId, item, how }) => ({ name: nameOf(repoId, item), note: how.trim() && text(language, 'how', { how }) })),
    ],
    passed: of('pass').map(({ repoId, name }) => nameOf(repoId, name).slice(2)),
  };
}

const withNote = ({ name, note }: { name: string; note: string }) => (note ? `${name} (${note})` : name);

function testLines({ failed, unknown, passed }: ReturnType<typeof testGroups>, language: Language): string[] {
  return [
    ...(failed.length > 0 ? [text(language, 'failedTests', { n: failed.length }), ...failed.map(withNote)] : []),
    ...(unknown.length > 0 ? [text(language, 'unknownTests', { n: unknown.length }), ...unknown.map(withNote)] : []),
    ...(passed.length > 0 ? [text(language, 'passedTests', { n: passed.length }), passed.join(', ')] : []),
  ];
}

function untestedLines(run: FlowRun, testedIn: string | null, language: Language): string[] {
  const job = testedIn === null ? undefined : run.steps[testedIn]?.job;
  if (!job) return [text(language, 'noTest')];
  const left = job.fix ?? job.fixing ?? [];
  return [
    text(language, 'testCut'),
    ...(left.length > 0 ? [text(language, 'testLeft', { n: left.length }), ...left.map(({ severity, title }) => `· [${severity}] ${title}`)] : []),
  ];
}

function reviewResult({ verdict, findings, noReviewer }: NonNullable<PushPreview['result']>['review'], language: Language): string {
  if (noReviewer) return text(language, 'reviewNone');
  if (verdict === 'none') return '';
  if (verdict === 'left') return text(language, 'reviewLeft', { n: findings });
  return text(language, findings > 0 ? 'reviewPassWith' : 'reviewPass', { n: findings });
}

function resultBlocks(run: FlowRun, preview: PushPreview, language: Language): Block[] {
  const { result, retest } = preview;
  if (!result) return [{ title: text(language, 'tests'), lines: untestedLines(run, retest, language) }];
  const tests = testLines(testGroups(run, result.answer, language), language);

  // Without merges the hub has not looked at the work yet.
  const { merges, review } = result;
  const reviewed = merges && review ? reviewResult(review, language) : '';
  const rows = !merges ? [] : runRepos(run).map(({ repoId }) => {
    const { merged = false, conflicts = 0 } = merges.find((one) => one.repoId === repoId) ?? {};
    const solved = conflicts > 0 ? [text(language, 'solved', { n: conflicts }), reviewed].filter(Boolean).join(', ')
      : text(language, merged ? 'noConflict' : 'nothingMerged');
    return `${oneLine(repoId)}: ${solved}`;
  });
  if (reviewed && !merges!.some(({ conflicts }) => conflicts > 0)) rows.push(text(language, 'moreChanged', { review: reviewed }));
  return [
    { title: text(language, 'tests'), lines: tests.length > 0 ? tests : [text(language, 'noTests')] },
    { title: text(language, 'main'), lines: rows },
  ];
}

/** The hub's own taking back of this approval, while nothing has been decided on the step since */
function lapseOf(run: FlowRun, nodeId: string): FlowRun['decisions'][number] | undefined {
  const last = run.decisions.filter((d) => d.active && d.nodeId === nodeId).at(-1);
  return last?.action === 'approval_lapsed' ? last : undefined;
}

/** What the AI of the push had said last. The step has it no more, so nothing else tells of a test that failed there. */
function askedLast(run: FlowRun, nodeId: string, language: Language) {
  const asked = lapseOf(run, nodeId)?.asked;
  if (!asked) return null;
  const { reason, tests } = asked;
  return {
    // The hub keeps a reason only of an answer that had stopped.
    title: text(language, reason === null ? 'askedDone' : 'asked'),
    reason: reason?.trim() ? reason.trim().split('\n') : [],
    tests: testGroups(run, { tests, unchecked: [] }, language),
  };
}

/** Why it is asked again, and what the AI has not had yet of the person */
function againBlocks(run: FlowRun, nodeId: string, language: Language): Block[] {
  const detail = lapseOf(run, nodeId)?.detail;
  const asked = askedLast(run, nodeId, language);
  const pushStep = pushJobAfter(run.definition, nodeId);
  const answer = pushStep === null ? undefined : run.steps[pushStep]?.unheard?.comment;
  return [
    ...(detail ? [{ title: text(language, 'lapsed'), lines: detail.split(/ · (?=\S+: )/) }] : []),
    ...(asked ? [{ title: asked.title, lines: [...asked.reason, ...testLines(asked.tests, language)] }] : []),
    ...(answer ? [{ title: text(language, 'answered'), lines: answer.split('\n') }] : []),
  ];
}

function blockersOf(preview: PushPreview | null): Array<{ code: BlockReason; repos: string[] }> {
  if (!preview) return [{ code: 'previewFailed', repos: [] }];
  const of = (code: BlockReason, has: (repo: Repo) => boolean) => ({ code, repos: preview.repos.filter(has).map(({ repoId }) => repoId) });
  return [
    of('remoteUnread', ({ remote }) => remote === null),
    of('targetUnknown', ({ targetId }) => targetId === null),
    of('unfinished', ({ unfinished }) => unfinished !== undefined),
  ].filter(({ repos }) => repos.length > 0);
}

export type PushOptions = {
  moved?: string[]; // Repositories whose remote has another address than before.
  reason?: string; // Why the last press did not approve, shown at the end.
};

// It stands where nothing is cut, so its list is shortened here and the caller is told.
function movedWarning(moved: string[], language: Language): { lines: string[]; cut: boolean } {
  const all = flat(moved.join(', '));
  const repos = clip(all, NAMES_CUT);
  return { lines: moved.length > 0 ? [escapeHtml(text(language, 'moved', { repos }))] : [], cut: repos !== all };
}
const reasonLines = (reason: string | undefined) => (reason ? [escapeHtml(clip(reason, REASON_CUT))] : []);

/**
 * The approval before a push. preview: null where it could not be read. canApprove is false, and the button that approves is left
 * out, unless all of it is shown and every remote and push target is known.
 */
export function drawPush(run: FlowRun, sheet: ApprovalSheet, preview: PushPreview | null, language: Language, { moved = [], reason }: PushOptions = {}) {
  const button = buttonOf(sheet);
  const blockers = blockersOf(preview);
  const blocks: Block[] = [
    ...againBlocks(run, sheet.nodeId, language),
    ...(preview ? [{ lines: cautionLines(preview, language) }, ...preview.repos.map((repo) => repoBlock(repo, language)), ...resultBlocks(run, preview, language)] : []),
  ];
  const warning = movedWarning(moved, language);
  const compose = (codes: typeof blockers) => {
    const blocked = codes.length === 0 ? [] : [[
      text(language, 'blockedHead'),
      ...codes.map(({ code, repos }) => `· ${text(language, `block.${code}`, { repos: listed(repos) })}`),
    ].map(escapeHtml).join('\n')];
    return fit([headOf(run, sheet, language, true), ...warning.lines, ...blocked], blocks, LIMIT - REASON_ROOM, language);
  };

  let codes = blockers;
  let shown = compose(codes);
  const truncated = shown.cut || warning.cut;
  if (truncated) {
    codes = [{ code: 'truncated', repos: [] }, ...blockers];
    shown = compose(codes);
  }
  const canApprove = codes.length === 0;
  const fix = button(`✏️ ${text(language, 'fix')}`, 'fix');
  const keyboard: Keyboard = [canApprove
    ? [button(`✅ ${text(language, 'approvePush')}`, 'ok'), fix]
    : [fix, button(`🔄 ${text(language, 'reread')}`, 'reread')]];
  if (retestJobBefore(run.definition, sheet.nodeId) !== null) keyboard.push([button(`🔁 ${text(language, 'retest')}`, 'retest')]);
  return { html: [...shown.parts, ...reasonLines(reason)].join('\n\n'), keyboard, truncated, canApprove, blockReason: codes.map(({ code }) => code) };
}

/** The second look at a push, drawn from the preview of the first one. */
export function drawPushConfirm(run: FlowRun, sheet: ApprovalSheet, preview: PushPreview, language: Language, { moved = [], reason }: PushOptions = {}) {
  const button = buttonOf(sheet);
  const top = [headOf(run, sheet, language, true), ...movedWarning(moved, language).lines, escapeHtml(text(language, 'sureQuestion'))];
  const tested = preview.result && testGroups(run, preview.result.answer, language);
  const asked = askedLast(run, sheet.nodeId, language);
  const blocksOf = (named: boolean): Block[] => {
    const group = (key: TextKey, rows: Array<{ name: string }>) =>
      (rows.length > 0 ? [text(language, key, { n: rows.length }), ...(named ? rows.map(({ name }) => oneLine(name, LINE_CUT)) : [])] : []);
    const against = ({ failed, unknown }: ReturnType<typeof testGroups>) => [...group('failedTests', failed), ...group('unknownTests', unknown)];
    let tests = untestedLines(run, preview.retest, language);
    if (tested) {
      const none = tested.failed.length + tested.unknown.length + tested.passed.length === 0;
      tests = none ? [text(language, 'noTests')] : against(tested);
    }
    return [
      { lines: preview.repos.map((repo) => `${repoTitle(repo)}: ${statusText(repo, language)}`) },
      { lines: cautionLines(preview, language) },
      ...(asked ? [{ title: asked.title, lines: against(asked.tests) }] : []),
      { title: text(language, 'tests'), lines: tests },
    ];
  };
  let shown = fit(top, blocksOf(true), LIMIT - REASON_ROOM, language);
  if (shown.cut) shown = fit(top, blocksOf(false), LIMIT - REASON_ROOM, language);
  const keyboard: Keyboard = [[button(`✅ ${text(language, 'approvePushSure')}`, 'c_ok'), button(`◀ ${text(language, 'back')}`, 'back')]];
  return { html: [...shown.parts, ...reasonLines(reason)].join('\n\n'), keyboard };
}

export function drawRetest(run: FlowRun, sheet: ApprovalSheet, language: Language): { html: string; keyboard: Keyboard } {
  const button = buttonOf(sheet);
  const testedIn = retestJobBefore(run.definition, sheet.nodeId);
  const question = text(language, 'retestQuestion', { step: oneLine(testedIn === null ? '' : stepOf(run, testedIn)) });
  return {
    html: `${headOf(run, sheet, language, true)}\n\n${escapeHtml(question)}`,
    keyboard: [[button(`✅ ${text(language, 'retestSure')}`, 'c_retest'), button(`◀ ${text(language, 'back')}`, 'back')]],
  };
}

const REWORKABLE: ReadonlySet<StepKind> = new Set<StepKind>(['chat', 'write', 'implement', 'job']);

export type ReworkStep = { id: string; isDefault: boolean; again: string[] }; // again: what runs once more, up to the approval.

/** The steps an approval can send the run back to, in the order of the path. */
export function reworkSteps(run: FlowRun, nodeId: string): ReworkStep[] {
  const path = mainPath(run.definition);
  const to = path.indexOf(nodeId);
  const usual = nodeOf(run, nodeId)?.approve?.reworkTo;
  return path.slice(0, Math.max(to, 0))
    .filter((id) => REWORKABLE.has(nodeOf(run, id)!.kind) && canReworkTo(run.definition, nodeId, id))
    .map((id) => ({ id, isDefault: id === usual, again: path.slice(path.indexOf(id), to + 1) }));
}

export function drawReworkPick(run: FlowRun, sheet: ApprovalSheet, language: Language): { html: string; keyboard: Keyboard } {
  const button = buttonOf(sheet);
  const rows = reworkSteps(run, sheet.nodeId).map(({ id, isDefault }, i) => {
    const step = oneLine(stepOf(run, id));
    return [button(isDefault ? text(language, 'defaultStep', { step }) : step, `s:${i}`)];
  });
  return {
    html: `${headOf(run, sheet, language, true)}\n\n${text(language, 'pickQuestion')}`,
    keyboard: [...rows, [button(`◀ ${text(language, 'back')}`, 'back')]],
  };
}

function reworkAbout(run: FlowRun, sheet: ApprovalSheet, reworkTo: string, language: Language): string {
  const again = reworkSteps(run, sheet.nodeId).find(({ id }) => id === reworkTo)?.again ?? [];
  const steps = oneLine(again.map((id) => oneLine(stepOf(run, id))).join(' → '), STEPS_CUT);
  return escapeHtml([text(language, 'target', { step: oneLine(stepOf(run, reworkTo)) }), text(language, 'again', { steps })].join('\n'));
}

export function drawReworkInput(run: FlowRun, sheet: ApprovalSheet, reworkTo: string, language: Language): { html: string; keyboard: Keyboard } {
  const button = buttonOf(sheet);
  const cancel = button(text(language, 'cancel'), 'back');
  const many = reworkSteps(run, sheet.nodeId).length > 1;
  return {
    html: [headOf(run, sheet, language, true), reworkAbout(run, sheet, reworkTo, language), text(language, 'writeHere')].join('\n\n'),
    keyboard: [many ? [button(text(language, 'pickAgain'), 'fix'), cancel] : [cancel]],
  };
}

/** The message under the reply that holds the comment. photo: the reply came with one, which is not sent on. */
export function drawReworkConfirm(
  run: FlowRun, sheet: ApprovalSheet, { reworkTo, comment, photo = false }: { reworkTo: string; comment: string; photo?: boolean }, language: Language,
): { html: string; keyboard: Keyboard } {
  const button = buttonOf(sheet);
  const top = [headOf(run, sheet, language, true), reworkAbout(run, sheet, reworkTo, language), `<b>${text(language, 'written')}</b>`];
  const after = photo ? [text(language, 'noPhoto')] : [];
  const note = text(language, 'commentCut');
  const room = LIMIT - [...top, ...after].reduce((sum, part) => sum + visibleLength(part) + 2, note.length + 2);
  const shown = clip(comment, room);
  return {
    html: [...top, escapeHtml(shown), ...(shown !== comment ? [note] : []), ...after].join('\n\n'),
    keyboard: [
      [button(`✅ ${text(language, 'sendBack')}`, 'c_fix'), button(`✏️ ${text(language, 'rewrite')}`, 'again')],
      [button(text(language, 'cancel'), 'cancel')],
    ],
  };
}

/** The old message when the new one could not be sent. It cannot approve any more. */
export function drawResendFailed(run: FlowRun, sheet: ApprovalSheet, language: Language): { html: string; keyboard: Keyboard } {
  return {
    html: `${headOf(run, sheet, language, false)}\n\n${text(language, 'resendFailed')}`,
    keyboard: [[buttonOf(sheet)(`🔄 ${text(language, 'resend')}`, 'resend')]],
  };
}

/** The old message once the new one is out. */
export function drawResent(run: FlowRun | null, saved: Saved, language: Language): string {
  const status = text(language, 'resent');
  return run ? `${headOf(run, saved, language, false)}\n\n${status}` : status;
}

function statusOf(run: FlowRun | null, end: ApprovalEnd, language: Language): string {
  if (end.state === 'stopped') return text(language, 'runStopped');
  if (end.state === 'failed') return text(language, 'failed', { reason: hubText(language, end.stopText) });
  const via = end.via === 'telegram' ? 'Telegram' : 'Dashboard';
  if (end.state !== 'rejected') return text(language, `${end.state}${via}`);
  return text(language, `rejected${via}`, { step: oneLine(run ? stepOf(run, end.reworkTo) : end.reworkTo) });
}

/** The message once the approval is settled. Without the run only the status line is left. */
export function drawEnd(run: FlowRun | null, saved: Saved, end: ApprovalEnd, language: Language): string {
  const status = [statusOf(run, end, language), ...(end.unsent ? [text(language, 'unsent')] : [])].map(escapeHtml).join('\n');
  return run ? `${headOf(run, saved, language, false)}\n\n${status}` : status;
}

export function readApprovalPress(data: string): { token: string; gen: number; action: ApprovalAction } | null {
  const match = /^ra:([0-9a-f]{16}):([1-9]\d{0,5}):(?:(ok|c_ok|retest|c_retest|fix|c_fix|again|cancel|back|full|file|nop|reread|resend)|p:(\d{1,4})|s:(\d{1,3}))$/.exec(data);
  if (!match) return null;
  const [, token, gen, word, page, step] = match;
  const action: ApprovalAction = word ? (word as ApprovalAction) : page !== undefined ? { page: Number(page) } : { step: Number(step) };
  return { token, gen: Number(gen), action };
}
