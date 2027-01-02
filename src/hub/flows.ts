import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { AGENT_CAPS, aiInstalled, confirmEnded, endHandle, makeAgentRunner } from '../flow/agents.js';
import { flowCard, type FlowCard } from '../flow/card.js';
import { FlowCatalog } from '../flow/catalog.js';
import { deleteDefinition, InvalidDefinitionError, readEditable, saveDefinition } from '../flow/def-store.js';
import { mainPath } from '../flow/definition.js';
import { FlowEngine, type FlowEngineDeps, type LimitChoice } from '../flow/engine.js';
import { FlowError } from '../flow/errors.js';
import { finishOf, type FinishSummary } from '../flow/finish.js';
import { pushJobAfter } from '../flow/job-rules.js';
import { defaultModelSources, emptyModels, ModelBook, type AiModels, type ModelSources } from '../flow/models.js';
import { writeContainedDoc } from '../flow/paths.js';
import { PHOTO_BYTES_MAX, PhotoStore, photosOf } from '../flow/photos.js';
import { PRESETS } from '../flow/presets.js';
import { FlowPolicy } from '../flow/policy.js';
import { isSeen, type PushPreview } from '../flow/push-preview.js';
import { isAsking } from '../flow/run-questions.js';
import { runRepos, usesRepo } from '../flow/run-repos.js';
import { RunStore, unreadableRun } from '../flow/run-store.js';
import { isBlank } from '../flow/text.js';
import type { Ai, FlowRun, Photo } from '../flow/types.js';
import { readSavedFlow } from '../shared/config.js';
import { CONFIG_FILE, FLOW_DIR } from '../shared/constants.js';
import { isSafeId } from '../shared/control-protocol.js';
import { logger } from '../shared/logger.js';
import type { ChannelMessage, FlowConfigInput } from '../shared/types.js';
import { isRecord } from '../shared/usage-limits.js';
import { isPhotoUpload } from './auth.js';
import { FlowNotices, type FlowNotice } from './flow-notices.js';
import type { RulingPicks, RulingSpot } from './ruling-message.js';
import type { RoutineFailure, RoutineFlow, RoutineResult, RoutineSpot } from './telegram-doc.js';
import type { RulingFlow } from './telegram-rulings.js';

type FlowUpdate = Extract<ChannelMessage, { type: 'flow_run' }>;
type FlowTokens = Extract<ChannelMessage, { type: 'flow_tokens' }>;
type FlowRuns = Extract<ChannelMessage, { type: 'flow_runs' }>;
type FlowDecisionResult = Extract<ChannelMessage, { type: 'flow_decision_result' }>;
type Body = Record<string, unknown>;

export type FlowManagerOptions = Partial<Pick<FlowEngineDeps, 'agent' | 'limits' | 'caps' | 'aiInstalled' | 'termination' | 'askCommand'>> & {
  dir?: string;
  askKeepaliveMs?: number;
  tokensEveryMs?: number;
  models?: ModelSources;
  onChange?: () => void;
  onNotice?: (notice: FlowNotice) => void;
  /** With every change of a run, after its notices */
  onRun?: (run: FlowRun) => void;
  onRecovered?: () => void;
};

const RESOLVE_ACTIONS = ['retry', 'skip', 'abort', 'recheck'] as const;
const LIMIT_ACTIONS = ['use', 'ignore', 'auto'] as const;
const AIS = ['claude', 'codex', 'gemini'] as const;
const START_KINDS = ['chat', 'write', 'implement'] as const;
const DECISION_ACTIONS = [
  'approve', 'reject', 'proceed', 'extra_rework', 'continue', 'release', 'rework_task', 'rule_findings', 'loop_more', 'loop_next_model', 'commit_changes',
  'tell', 'go_without', 'job_answer', 'job_retest',
] as const;
const MAX_BODY_BYTES = 1024 * 1024;
const RUN_EVENT_DELAY_MS = 100;
const DEFINITIONS = '/api/flows/definitions';
const PREVIEW_ROUTE = /^\/api\/flows\/runs\/([^/]+)\/push-preview$/;
const DEFINITION_ROUTE = /^\/api\/flows\/definitions\/([^/]+?)(\/delete)?$/;
const REFRESH_MODELS = '/api/flows/models/refresh';
const SAVE_FIELDS = ['name', 'nodes', 'edges', 'conductor', 'baseHash'] as const;
// Words of the engine or of the system can name folders of this PC and remote addresses, which must not go to Telegram.
const UNREAD_PUSH = '푸시할 내용을 읽지 못함. 자세한 이유는 대시보드에서 확인해야 함';
const CHANGED_SINCE = '저장소나 원격이 바뀌어 승인하지 않음';
const HUB_FAILED = '허브에서 처리하지 못함. 자세한 내용은 허브 로그에서 확인해야 함';

const bad = (error: string) => new FlowError('bad_request', error);
const notFound = () => new FlowError('not_found', 'Not found');
const errorMessage = (err: unknown) => err instanceof Error ? err.message : String(err);

function checkFields(body: Body, fields: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!fields.includes(key)) throw bad(`알 수 없는 필드: ${key}`);
  }
}

// The rest of a refused body is read and dropped, so the connection can carry the next request.
async function readBytes(req: IncomingMessage, max: number, tooLarge: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) break;
    chunks.push(chunk);
  }
  if (size > max) {
    // Only after the loop: while the iterator still listens for 'readable', resume() does nothing.
    req.resume();
    throw bad(tooLarge);
  }
  return Buffer.concat(chunks);
}

export async function readFlowBody(req: IncomingMessage, fields: readonly string[]): Promise<Body> {
  const bytes = await readBytes(req, MAX_BODY_BYTES, '요청 본문이 너무 큼');
  if (bytes.length === 0) return {};
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw bad('요청 본문의 JSON이 올바르지 않음');
  }
  if (!isRecord(value)) throw bad('요청 본문은 JSON 객체여야 함');
  checkFields(value, fields);
  return value;
}

function id(value: unknown, field: string): string {
  if (!isSafeId(value)) throw bad(`${field} id가 올바르지 않음`);
  return value;
}

function ids(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw bad(`${field} 값이 배열이 아님`);
  return value.map((entry) => id(entry, field));
}

const photoIds = (value: unknown) => (value === undefined ? undefined : ids(value, 'photos'));

function nonblank(value: unknown, field: string): string {
  if (typeof value !== 'string' || isBlank(value)) throw bad(`${field} 값이 비어 있거나 문자열이 아님`);
  return value;
}

function oneOf<T extends string>(value: unknown, choices: readonly T[], field: string): T {
  const choice = choices.find((option) => option === value);
  if (choice === undefined) throw bad(`${field} 값이 올바르지 않음`);
  return choice;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') throw bad(`${field} 값이 문자열이 아님`);
  return value;
}

function integer(value: unknown, field: string, minimum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw bad(`${field} 값이 올바르지 않음`);
  }
  return value;
}

function isRulings(value: unknown): value is Record<string, 'fix' | 'keep'> {
  return isRecord(value) && Object.values(value).every((v) => v === 'fix' || v === 'keep');
}

function aiRole({ ai, model, effort }: Body) {
  return { ai: oneOf(ai, AIS, 'ai'), model: nonblank(model, 'model'), effort: nonblank(effort, 'effort') };
}

function limitPick(value: unknown): Extract<LimitChoice, { action: 'use' }>['picks'][number] {
  if (!isRecord(value) || !isRecord(value.role)) throw bad('picks 값이 올바르지 않음');
  checkFields(value, ['list', 'role']);
  checkFields(value.role, ['ai', 'model', 'effort']);
  return { list: integer(value.list, 'list', 0), role: aiRole(value.role) };
}

function limitChoice({ visit, taskId, action: name, picks, on }: Body): LimitChoice {
  const at = { visit: integer(visit, 'visit', 0), ...(taskId !== undefined && { taskId: id(taskId, 'taskId') }) };
  const action = oneOf(name, LIMIT_ACTIONS, 'action');
  if (action !== 'use' && picks !== undefined) throw bad('picks는 use와 함께만 보냄');
  if (action !== 'auto' && on !== undefined) throw bad('on은 auto와 함께만 보냄');
  if (action === 'ignore') return { ...at, action };
  if (action === 'auto') {
    if (typeof on !== 'boolean') throw bad('on 값이 올바르지 않음');
    return { ...at, action, on };
  }
  if (!Array.isArray(picks)) throw bad('picks 값이 배열이 아님');
  return { ...at, action, picks: picks.map(limitPick) };
}

const FLOW_STATUS = { bad_request: 400, not_found: 404, conflict: 409, forbidden: 403 } as const;

function publicError(err: unknown): { status: number; error: string; details?: Record<string, unknown> } {
  if (err instanceof FlowError && Object.hasOwn(FLOW_STATUS, err.code)) {
    return { status: FLOW_STATUS[err.code], error: err.message, details: err.details };
  }
  logger.error('Flow request failed:', err);
  return { status: 500, error: 'Internal server error' };
}

/** worded: what to say in place of the error's own message */
function routineFailure(err: unknown, worded?: (why: RoutineFailure['why']) => string | undefined): RoutineFailure {
  const known = err instanceof FlowError ? err : undefined;
  if (!known) logger.error('Flow request failed:', err);
  const why = known?.reason;
  return { ok: false, error: worded?.(why) ?? known?.message ?? HUB_FAILED, ...(why && { why }) };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function sendFlowError(res: ServerResponse, err: unknown): void {
  const { status, error, details } = publicError(err);
  json(res, status, { error, ...details });
}

export function resolveCliScript(baseDir: string): string | undefined {
  return [path.join(baseDir, '..', 'cli.js'), path.join(baseDir, 'cli.js')]
    .find((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}

export class FlowManager implements RulingFlow, RoutineFlow {
  /** Ends with the recovery, also a failed one */
  readonly recovered: Promise<void>;
  private endRecovery!: () => void;
  private readonly onRun: (run: FlowRun) => void;
  private readonly onRecovered: () => void;
  private readonly store: RunStore;
  private readonly photos: PhotoStore;
  private readonly catalog: FlowCatalog;
  private readonly engine: FlowEngine;
  private readonly caps: typeof AGENT_CAPS;
  private readonly defFile: string;
  private readonly askKeepaliveMs: number;
  private readonly tokensEveryMs: number;
  private tokensTimer?: ReturnType<typeof setTimeout>;
  private tokensWaiting = false;
  private readonly models: ModelBook;
  private readonly onChange: () => void;
  private readonly notices: FlowNotices;
  private readonly pending = new Map<string, { run: FlowRun; timer: ReturnType<typeof setTimeout> }>();
  private policy: FlowPolicy;
  private policyStamp?: string;
  private policyProblem?: string;
  private recovering = true;
  private recoveryStarted = false;
  private recoveryProblem?: string;
  private stopping = false;

  constructor(config: FlowConfigInput | undefined, options: FlowManagerOptions & { limits: FlowEngineDeps['limits'] },
    private readonly broadcast: (msg: FlowUpdate | FlowTokens) => void) {
    const dir = options.dir ?? FLOW_DIR;
    // A stand-in agent needs no CLI on this PC.
    const installed = options.aiInstalled ?? (options.agent ? undefined : aiInstalled);
    this.onChange = options.onChange ?? (() => {});
    this.onRun = options.onRun ?? (() => {});
    this.onRecovered = options.onRecovered ?? (() => {});
    this.recovered = new Promise((resolve) => { this.endRecovery = resolve; });
    this.notices = new FlowNotices(path.join(dir, 'notices.json'), options.onNotice ?? (() => {}));
    this.models = new ModelBook({
      file: path.join(dir, 'models.json'),
      sources: options.models ?? (options.agent || options.aiInstalled ? undefined : defaultModelSources),
      wanted: (ai) => this.policy.aiOn(ai),
      installed: (ai) => installed?.(ai) ?? true,
      onChange: this.onChange,
    });
    this.policy = new FlowPolicy(config, { models: this.models });
    this.store = new RunStore(path.join(dir, 'runs'));
    this.photos = new PhotoStore(path.join(dir, 'photos'));
    const policy = () => this.readPolicy();
    this.defFile = path.join(dir, 'definitions.json');
    this.catalog = new FlowCatalog({ file: this.defFile, policy });
    this.askKeepaliveMs = options.askKeepaliveMs ?? 20_000;
    this.tokensEveryMs = options.tokensEveryMs ?? 5_000;
    this.caps = options.caps ?? AGENT_CAPS;
    const script = resolveCliScript(path.dirname(fileURLToPath(import.meta.url)));
    this.engine = new FlowEngine({
      store: this.store, policy, catalog: this.catalog, photos: this.photos,
      agent: options.agent ?? makeAgentRunner(),
      caps: this.caps,
      aiInstalled: installed,
      limits: options.limits,
      termination: options.termination ?? { confirmEnded, endHandle },
      docsWriter: writeContainedDoc,
      now: Date.now,
      askCommand: options.askCommand ?? (script ? [process.execPath, script] : ['claude-alarm']),
      runDir: path.join(dir, 'loop'),
    });
    this.engine.on('run', this.queueRun);
    this.engine.on('tokens', this.queueTokens);
    this.models.refreshIfStale();
  }

  recover(): void {
    this.recoveryStarted = true;
    this.photos.sweep();
    void this.engine.recover().catch((err) => {
      this.recoveryProblem = `작업 루틴 복구 실패: ${err instanceof Error ? err.message : String(err)}`;
      logger.error('Flow recovery failed:', err);
    }).finally(() => {
      this.recovering = false;
      try {
        if (!this.stopping) this.notices.start(this.readCards().cards);
      } finally {
        this.endRecovery();
      }
      if (!this.stopping) this.onRecovered();
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.models.stop();
    if (this.recoveryStarted) await this.engine.stop();
    // Nothing else ends it for a hub that stops without having started to recover.
    else this.endRecovery();
    this.engine.off('run', this.queueRun);
    this.engine.off('tokens', this.queueTokens);
    clearTimeout(this.tokensTimer);
    for (const { timer } of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }

  offProblem(): string | null {
    if (this.recovering) return 'Routine is still recovering earlier runs. Try again in a moment.';
    const runs = this.store.list();
    const asked = runs.find(isAsking);
    if (asked) return `A question about a finished run is being answered (${asked.defName}). Wait for the answer, or click Stop below that run.`;
    const running = runs.find((run) => run.finishedAt === undefined && run.status === 'running');
    if (running) return `A run is in progress (${running.defName}). Cancel it or wait until it stops.`;
    return this.engine.hasLiveWork() ? 'An AI call is still ending. Try again in a moment.' : null;
  }

  configChanged(): void {
    this.policyStamp = undefined;
  }

  currentPolicy(): FlowPolicy {
    return this.readPolicy();
  }

  repoUsers(repoId: string): string[] {
    return this.store.list().filter((run) => run.finishedAt === undefined && usesRepo(run, repoId)).map((run) => run.defName);
  }

  snapshot(): FlowRuns {
    const { cards, problems } = this.readCards();
    return { type: 'flow_runs', runs: cards, pauseAt: this.readPolicy().pauseAt(), problems };
  }

  tokensMessage(): FlowTokens {
    return { type: 'flow_tokens', tokens: this.engine.liveTokens() };
  }

  private readCards(): { cards: FlowCard[]; problems: string[] } {
    const cards: FlowCard[] = [];
    const problems = this.store.problems();
    for (const run of this.store.list()) {
      const card = this.cardOf(run);
      if (card) cards.push(card);
      else problems.push(unreadableRun(run.id));
    }
    return { cards, problems };
  }

  // A field of a wrong type can pass the check at loading and fail only here.
  private cardOf(run: FlowRun): FlowCard | null {
    try {
      return flowCard(run);
    } catch (err) {
      logger.warn(`Could not make the card of run ${run.id}: ${errorMessage(err)}`);
      return null;
    }
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    try {
      if (req.method === 'GET') {
        const preview = PREVIEW_ROUTE.exec(pathname);
        if (preview) {
          this.requireWritable();
          const node = new URL(req.url ?? '', 'http://localhost').searchParams.get('node');
          json(res, 200, { preview: await this.engine.pushPreview(id(preview[1], 'runId'), id(node, 'node')) });
          return;
        }
        this.handleRead(res, pathname);
        return;
      }
      if (req.method !== 'POST') throw notFound();
      // Saving a definition does not touch runs (each run keeps its own copy), so it stays open during recovery and stop.
      if (pathname === DEFINITIONS || pathname.startsWith(`${DEFINITIONS}/`)) {
        await this.handleDefinitionWrite(req, res, pathname);
        return;
      }
      if (pathname === REFRESH_MODELS) {
        await readFlowBody(req, []);
        // Loads a changed config.json first: the model book picks the AIs to read from this.policy.
        this.readPolicy();
        await this.models.refresh();
        json(res, 200, { models: this.modelLists(this.readPolicy()) });
        return;
      }
      this.requireWritable();
      if (isPhotoUpload(req, pathname)) {
        await this.handleUpload(req, res);
        return;
      }
      if (pathname === '/api/flows/ask') {
        await this.handleAsk(req, res);
        return;
      }
      if (pathname === '/api/flows/runs') {
        const { defId, instruction, repoId, repoIds, repoGroupName, docDirId, startKind, priorArtifact, photos } = await readFlowBody(req,
          ['defId', 'instruction', 'repoId', 'repoIds', 'repoGroupName', 'docDirId', 'startKind', 'priorArtifact', 'photos']);
        this.requireWritable();
        const run = await this.engine.start({
          defId: id(defId, 'defId'), instruction: nonblank(instruction, 'instruction'),
          repoId: repoId === undefined && repoIds !== undefined ? undefined : id(repoId, 'repoId'),
          repoIds: repoIds === undefined ? undefined : ids(repoIds, 'repoIds'),
          repoGroupName: repoGroupName === undefined ? undefined : text(repoGroupName, 'repoGroupName'),
          docDirId: id(docDirId, 'docDirId'),
          startKind: startKind === undefined ? undefined : oneOf(startKind, START_KINDS, 'startKind'),
          priorArtifact: priorArtifact === undefined ? undefined : nonblank(priorArtifact, 'priorArtifact'),
          photos: photoIds(photos),
        });
        json(res, 201, { run });
        return;
      }
      const match = /^\/api\/flows\/runs\/([^/]+)\/(chat\/confirm|chat|question\/stop|question|resolve|limit|cancel|cleanup|close)$/.exec(pathname);
      if (!match) throw notFound();
      const runId = id(match[1], 'runId');
      const action = match[2];
      const fields = action === 'chat' ? ['nodeId', 'text', 'visit', 'photos']
        : action === 'chat/confirm' ? ['nodeId', 'visit'] : action === 'resolve' ? ['nodeId', 'action', 'taskId', 'visit']
          : action === 'limit' ? ['nodeId', 'visit', 'taskId', 'action', 'picks', 'on']
            : action === 'question' ? ['text', 'ai', 'model', 'effort'] : action === 'question/stop' ? ['questionId']
              : action === 'cleanup' ? ['repoId'] : [];
      const body = await readFlowBody(req, fields);
      this.requireWritable();
      const chatVisit = () => (body.visit === undefined ? undefined : integer(body.visit, 'visit', 0));
      switch (action) {
        case 'chat': {
          const photos = photoIds(body.photos);
          const said = photos?.length ? text(body.text, 'text') : nonblank(body.text, 'text');
          await this.engine.chatSend(runId, id(body.nodeId, 'nodeId'), said, chatVisit(), photos);
          break;
        }
        case 'chat/confirm':
          await this.engine.chatConfirm(runId, id(body.nodeId, 'nodeId'), chatVisit());
          break;
        case 'question':
          json(res, 202, { id: await this.engine.askRun(runId, { text: nonblank(body.text, 'text'), ...aiRole(body) }) });
          return;
        case 'question/stop':
          this.engine.stopQuestion(runId, id(body.questionId, 'questionId'));
          break;
        case 'resolve': {
          const nodeId = id(body.nodeId, 'nodeId');
          const resolveAction = oneOf(body.action, RESOLVE_ACTIONS, 'action');
          if (body.taskId !== undefined) {
            await this.engine.resolve(runId, nodeId, resolveAction, { taskId: id(body.taskId, 'taskId'), visit: integer(body.visit, 'visit', 0) });
          } else if (body.visit !== undefined) {
            await this.engine.resolve(runId, nodeId, resolveAction, { visit: integer(body.visit, 'visit', 0) });
          } else {
            await this.engine.resolve(runId, nodeId, resolveAction);
          }
          break;
        }
        case 'limit':
          await this.engine.chooseLimit(runId, id(body.nodeId, 'nodeId'), limitChoice(body));
          break;
        case 'cancel':
          await this.engine.cancel(runId);
          break;
        case 'cleanup':
          await this.engine.cleanup(runId, body.repoId === undefined ? undefined : id(body.repoId, 'repoId'));
          break;
        case 'close':
          this.engine.closeCard(runId);
          break;
      }
      json(res, action === 'chat' ? 202 : 200, { ok: true });
    } catch (err) {
      sendFlowError(res, err);
    }
  }

  readRun(runId: string): FlowRun | null {
    return this.store.get(runId);
  }

  /** The one decision Telegram may make, apart from flow_decision and what that takes. */
  async ruleFindings({ runId, nodeId, visit, taskId }: RulingSpot, rulings: RulingPicks): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      this.requireWritable();
      const step = this.store.get(runId)?.steps[nodeId];
      const pause = taskId === undefined ? step?.pause : step?.tasks?.[taskId]?.pause;
      if (pause?.kind !== 'conductor_ask' || pause.visit !== visit) throw new FlowError('conflict', '지적 판정을 기다리는 정지가 아님');
      await this.engine.decide(runId, { nodeId, visit, action: 'rule_findings', rulings, via: 'telegram', ...(taskId !== undefined && { taskId }) });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: publicError(err).error };
    }
  }

  openRuns(): FlowRun[] {
    return this.store.list().filter((run) => run.finishedAt === undefined);
  }

  readArtifact(runId: string, artifactId: string): string | null {
    return this.engine.readArtifact(runId, artifactId);
  }

  async pushPreview(spot: RoutineSpot): Promise<{ ok: true; preview: PushPreview } | RoutineFailure> {
    try {
      this.requireWritable();
      this.runAt(spot, 'approve');
      return { ok: true, preview: await this.engine.pushPreview(spot.runId, spot.nodeId) };
    } catch (err) {
      return routineFailure(err, () => UNREAD_PUSH);
    }
  }

  async approve(spot: RoutineSpot, { artifactVersion, seen, choices }: Parameters<RoutineFlow['approve']>[1]): Promise<RoutineResult> {
    const { runId, nodeId, visit } = spot;
    return this.atStop(spot, 'approve', (run) => {
      const push = pushJobAfter(run.definition, nodeId) !== null;
      // The engine compares a target only where one is sent, as the dashboard sends none.
      if (push && !runRepos(run).every(({ repoId }) => seen?.[repoId]?.targetId)) {
        throw new FlowError('conflict', '푸시 대상을 확인하지 못한 저장소가 있어 승인할 수 없음');
      }
      return this.engine.decide(runId, { nodeId, visit, action: 'approve', artifactVersion, ...(push && { seen }), ...(choices && { choices }), via: 'telegram' });
    }, (why) => (why === 'changed' ? CHANGED_SINCE : undefined));
  }

  async reject(spot: RoutineSpot, input: Parameters<RoutineFlow['reject']>[1]): Promise<RoutineResult> {
    const { runId, nodeId, visit } = spot;
    return this.atStop(spot, 'approve',
      () => this.engine.decide(runId, { nodeId, visit, action: 'reject', ...input, via: 'telegram' }));
  }

  async retest(spot: RoutineSpot): Promise<RoutineResult> {
    const { runId, nodeId, visit } = spot;
    return this.atStop(spot, 'approve', () => this.engine.decide(runId, { nodeId, visit, action: 'job_retest', via: 'telegram' }));
  }

  async chatSend(spot: RoutineSpot, text: string, photo?: Buffer): Promise<RoutineResult> {
    const { runId, nodeId, visit } = spot;
    return this.atStop(spot, 'chat', async () => {
      let saved: Photo | undefined;
      if (photo) {
        this.photos.sweep();
        saved = this.photos.save(photo);
      }
      try {
        await this.engine.chatSend(runId, nodeId, text, visit, saved && [saved.id], 'telegram');
      } catch (err) {
        if (saved) this.photos.dropPending([saved]);
        throw err;
      }
    });
  }

  async chatConfirm(spot: RoutineSpot): Promise<RoutineResult> {
    const { runId, nodeId, visit } = spot;
    return this.atStop(spot, 'chat', () => this.engine.chatConfirm(runId, nodeId, visit, 'telegram'));
  }

  // Nothing may be awaited between the look at the stop and the call of the engine.
  private async atStop(spot: RoutineSpot, kind: 'approve' | 'chat', call: (run: FlowRun) => Promise<void>,
    worded?: (why: RoutineFailure['why']) => string | undefined): Promise<RoutineResult> {
    try {
      this.requireWritable();
      await call(this.runAt(spot, kind));
      return { ok: true };
    } catch (err) {
      return routineFailure(err, worded);
    }
  }

  private runAt({ runId, nodeId, visit }: RoutineSpot, kind: 'approve' | 'chat'): FlowRun {
    const run = this.store.get(runId);
    const pause = run?.steps[nodeId]?.pause;
    if (!run || pause?.kind !== kind || pause.visit !== visit) {
      throw new FlowError('conflict', kind === 'chat' ? '대화를 기다리는 정지가 아님' : '승인을 기다리는 정지가 아님');
    }
    return run;
  }

  async decide(value: Body): Promise<FlowDecisionResult> {
    const result = decisionResult(value);
    try {
      this.requireWritable();
      checkFields(value, ['type', 'runId', 'nodeId', 'visit', 'action', 'artifactVersion', 'comment', 'reworkTo', 'taskId', 'rulings', 'choices', 'photos', 'seen']);
      const { runId, nodeId, visit, action, artifactVersion, comment, reworkTo, taskId, rulings, choices, photos, seen } = value;
      if (comment !== undefined && typeof comment !== 'string') throw bad('comment 값이 문자열이 아님');
      if (rulings !== undefined && !isRulings(rulings)) throw bad('rulings 값이 올바르지 않음');
      if (choices !== undefined && !isRulings(choices)) throw bad('choices 값이 올바르지 않음');
      if (seen !== undefined && !isSeen(seen)) throw bad('seen 값이 올바르지 않음');
      await this.engine.decide(id(runId, 'runId'), {
        nodeId: id(nodeId, 'nodeId'), visit: integer(visit, 'visit', 0),
        action: oneOf(action, DECISION_ACTIONS, 'action'),
        artifactVersion: artifactVersion === undefined ? undefined : integer(artifactVersion, 'artifactVersion', 1),
        comment,
        reworkTo: reworkTo === undefined ? undefined : id(reworkTo, 'reworkTo'),
        ...(taskId !== undefined && { taskId: id(taskId, 'taskId') }),
        ...(rulings !== undefined && { rulings }),
        ...(choices !== undefined && { choices }),
        ...(photos !== undefined && { photos: photoIds(photos) }),
        ...(seen !== undefined && { seen }),
      });
      return { ...result, ok: true };
    } catch (err) {
      return { ...result, error: publicError(err).error };
    }
  }

  private async handleUpload(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const bytes = await readBytes(req, PHOTO_BYTES_MAX, '사진은 한 장에 10MB까지 붙일 수 있음');
    this.requireWritable();
    this.photos.sweep();
    json(res, 201, { id: this.photos.save(bytes).id });
  }

  private sendPhoto(res: ServerResponse, runId: string, photoId: string): void {
    const run = this.store.get(runId);
    const photo = run && photosOf(run).find((entry) => entry.id === photoId);
    if (!run || !photo) throw notFound();
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(this.photos.file(run.id, photo));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      throw notFound();
    }
    res.writeHead(200, { 'Content-Type': photo.mimeType, 'X-Content-Type-Options': 'nosniff' });
    res.end(bytes);
  }

  private async handleAsk(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { ticket, helper, brief } = await readFlowBody(req, ['ticket', 'helper', 'brief']);
    this.requireWritable();
    const input = { ticket: text(ticket, 'ticket'), helper: text(helper, 'helper'), brief: text(brief, 'brief') };
    if (res.destroyed) return;

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const canWrite = () => !res.destroyed && !res.writableEnded;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    const keepalive = setInterval(() => {
      if (canWrite()) res.write('\n');
    }, this.askKeepaliveMs);
    try {
      res.flushHeaders();
      const reply = await this.engine.ask(input, controller.signal);
      const line = reply.ok ? { answer: reply.answer } : { error: reply.error };
      if (canWrite()) res.end(`${JSON.stringify(line)}\n`);
    } catch (err) {
      logger.error('Flow ask failed:', err);
      if (canWrite()) res.end('{"error":"Internal server error"}\n');
    } finally {
      clearInterval(keepalive);
    }
  }

  private async handleDefinitionWrite(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const match = pathname === DEFINITIONS ? null : DEFINITION_ROUTE.exec(pathname);
    if (pathname !== DEFINITIONS && !match) throw notFound();
    const defId = match ? id(match[1], 'flow') : undefined;
    try {
      if (defId !== undefined && match?.[2]) {
        const { baseHash } = await readFlowBody(req, ['baseHash']);
        const { hash } = deleteDefinition(this.defFile, defId, text(baseHash, 'baseHash'));
        this.onChange();
        json(res, 200, { hash });
        return;
      }
      const { name, nodes, edges, conductor, baseHash } = await readFlowBody(req, SAVE_FIELDS);
      const saved = saveDefinition(this.defFile, {
        id: defId, name: nonblank(name, 'name'), nodes, edges, conductor, baseHash: text(baseHash, 'baseHash'),
      }, { policy: this.readPolicy() });
      this.onChange();
      json(res, defId === undefined ? 201 : 200, saved);
    } catch (err) {
      if (!(err instanceof InvalidDefinitionError)) throw err;
      json(res, 400, { error: '정의가 올바르지 않음', errors: err.errors });
    }
  }

  private handleRead(res: ServerResponse, pathname: string): void {
    if (pathname === DEFINITIONS) {
      const { hash, defs, problems } = readEditable(this.defFile);
      const policy = this.readPolicy();
      json(res, 200, {
        hash, presets: PRESETS, defs, problems,
        allowFullAccess: policy.allowFullAccess(), allowAiWork: policy.allowAiWork(),
      });
      return;
    }
    if (pathname === '/api/flows/meta') {
      const policy = this.readPolicy();
      this.models.refreshIfStale();
      const empty = policy.isEmpty();
      const flows = this.catalog.list().map((entry) => ({
        ...entry,
        preflight: this.engine.preflight(entry.def, mainPath(entry.def)[0]),
      }));
      const problems = [...policy.problems(), ...this.catalog.problems(), ...this.readCards().problems];
      if (this.recoveryProblem) problems.push(this.recoveryProblem);
      if (this.policyProblem) problems.push(this.policyProblem);
      json(res, 200, {
        flows, empty, problems,
        geminiWrite: this.caps.gemini.fullWrite,
        disabledAis: policy.disabledAis(),
        pauseAt: policy.pauseAt(),
        allowFullAccess: policy.allowFullAccess(),
        allowAiWork: policy.allowAiWork(),
        combos: { claude: policy.combosFor('claude'), codex: policy.combosFor('codex'), gemini: policy.combosFor('gemini') },
        models: this.modelLists(policy),
        repos: policy.repoIds(), repoGroups: policy.repoGroups(), docDirs: policy.docDirIds(),
        commands: policy.commandList().map(({ id, label, cwd, needsApprove }) => ({ id, label, cwd, needsApprove })),
      });
      return;
    }
    if (pathname === '/api/flows/runs') {
      json(res, 200, { runs: this.snapshot().runs });
      return;
    }
    const runMatch = /^\/api\/flows\/runs\/([^/]+)$/.exec(pathname);
    if (runMatch) {
      const run = this.store.get(runMatch[1]);
      if (!run) throw notFound();
      json(res, 200, { run, ...withFinish(run) });
      return;
    }
    const photoMatch = /^\/api\/flows\/photos\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (photoMatch) {
      this.sendPhoto(res, photoMatch[1], photoMatch[2]);
      return;
    }
    const artifactMatch = /^\/api\/flows\/artifacts\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (!artifactMatch) throw notFound();
    const text = this.engine.readArtifact(artifactMatch[1], artifactMatch[2]);
    if (text === null) throw notFound();
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end(text);
  }

  private modelLists(policy: FlowPolicy): Record<Ai, AiModels> {
    const list = (ai: Ai) => policy.aiOn(ai) ? this.models.view(ai) : emptyModels();
    return { claude: list('claude'), codex: list('codex'), gemini: list('gemini') };
  }

  private requireWritable(): void {
    if (this.recovering) throw new FlowError('conflict', '복구 중', undefined, 'busy');
    if (this.stopping) throw new FlowError('conflict', '작업 루틴 엔진이 멈춰 있음', undefined, 'busy');
  }

  private readPolicy(): FlowPolicy {
    try {
      const { mtimeMs, size } = fs.statSync(CONFIG_FILE);
      // Linux moves the file time in steps of some milliseconds, so two writes in a row can carry the same one.
      const stamp = `${mtimeMs}:${size}`;
      if (stamp === this.policyStamp) return this.policy;
      this.policyStamp = stamp;
      const saved = readSavedFlow();
      if (!saved.ok) {
        this.policyProblem = `config.json을 읽지 못해 마지막 정책을 씀: ${saved.error}`;
      } else {
        const previous = this.policy;
        this.policy = new FlowPolicy(saved.flow, { models: this.models });
        this.policyProblem = undefined;
        if ((['codex', 'gemini'] as const).some((ai) => this.policy.aiOn(ai) && !previous.aiOn(ai))) this.models.refreshIfStale();
      }
    } catch (err) {
      this.policyStamp = undefined;
      this.policyProblem = `config.json을 읽지 못해 마지막 정책을 씀: ${errorMessage(err)}`;
    }
    return this.policy;
  }

  private readonly queueTokens = (): void => {
    if (this.tokensTimer) {
      this.tokensWaiting = true;
      return;
    }
    this.broadcast(this.tokensMessage());
    this.tokensTimer = setTimeout(() => {
      this.tokensTimer = undefined;
      if (!this.tokensWaiting) return;
      this.tokensWaiting = false;
      this.queueTokens();
    }, this.tokensEveryMs);
  };

  private readonly queueRun = (run: FlowRun): void => {
    const queued = this.pending.get(run.id);
    if (queued) {
      queued.run = run;
      return;
    }
    const timer = setTimeout(() => {
      const latest = this.pending.get(run.id)!;
      this.pending.delete(run.id);
      const card = this.cardOf(latest.run);
      if (!card) return;
      this.broadcast({ type: 'flow_run', run: latest.run, card, ...withFinish(latest.run) });
      // What stopping cuts off is told by the next start, when the notice can still go out.
      if (!this.stopping) {
        this.notices.observe(card);
        this.onRun(latest.run);
      }
    }, RUN_EVENT_DELAY_MS);
    this.pending.set(run.id, { run, timer });
  };
}

function withFinish(run: FlowRun): { finish?: FinishSummary } {
  const finish = finishOf(run);
  return finish ? { finish } : {};
}

export function decisionResult(value: Body, error?: string): FlowDecisionResult {
  return {
    type: 'flow_decision_result',
    runId: typeof value.runId === 'string' ? value.runId : '',
    nodeId: typeof value.nodeId === 'string' ? value.nodeId : '',
    ok: false,
    ...(error !== undefined && { error }),
  };
}
