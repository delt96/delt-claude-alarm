import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../shared/logger.js';
import { isRecord } from '../shared/usage-limits.js';
import { refusedError, type AgentRequest, type AgentResult, type AgentRunner } from './agents.js';
import { FlowError } from './errors.js';
import { photosOf, photosSection, type PhotoStore } from './photos.js';
import {
  BRIEF_DIFF_MAX, fitBrief, joinChanges, questionBrief, readChanges, readRepoChanges, shareChanges, type RepoMaterial, type RunChanges,
} from './question-brief.js';
import type { RemoteOps } from './remote.js';
import { isMultiRepo, isStarted } from './run-repos.js';
import { CALL_FAILURE } from './steps.js';
import { isBlank } from './text.js';
import type { AgentHandle, Ai, FlowRun, QuestionRead, QuestionRepo, RunQuestion, RunRepo } from './types.js';
import type { WorktreeOps } from './worktree.js';

type QuestionModel = { ai: Ai; model: string; effort: string };
export type QuestionInput = QuestionModel & { text: string };

export interface RunQuestionsDeps {
  agent: AgentRunner;
  wt: WorktreeOps;
  remote: Pick<RemoteOps, 'changeBase'>;
  photos: PhotoStore;
  now: () => number;
  newId: () => string;
  runDir: string;
  // Every AI call in progress. The engine counts them as live work.
  calls: Set<Promise<unknown>>;
  acquire: (runId: string) => () => void;
  getRun: (runId: string) => FlowRun;
  write: (runId: string, mutate: (r: FlowRun) => void) => FlowRun;
  // The folders of the run that may still be read. Absent: off the list, moved or missing.
  folders: (run: FlowRun) => { repo?: string; docDir?: string; repos: RepoSource[] };
  readArtifact: (runId: string, artifactId: string) => string | null;
  modelProblems: (role: QuestionModel) => string[];
  limitProblem: (role: QuestionModel) => Promise<string | null>;
  confirm: (call: { handles: AgentHandle[] }) => Promise<{ termination: 'confirmed' | 'unconfirmed' }>;
}

// path: the source of the repository, while it is where it was. listed: the settings still have it.
type RepoSource = { repo: RunRepo; path?: string; listed: boolean };
type LiveCall = { runId: string; controller: AbortController; stopped: boolean; work: Promise<void> };
type Material = {
  read: QuestionRead; changes: RunChanges; repos?: RepoMaterial[]; docs: Map<string, string | null>;
  photos: string; hasPhotoFiles: boolean; folder: string; cwd: string; readDirs: string[];
};

const TIMEOUT_MS = 20 * 60_000;
// agy cuts a message after about 187,600 bytes and drops its end, which is where the question stands.
const GEMINI_BRIEF_BYTES = 170_000;
const SAVE_RETRY_MS = 1_000;
const CUT_BY_RESTART = '허브 재시작으로 끊김';

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const bad = (message: string) => new FlowError('bad_request', message);
const conflict = (message: string) => new FlowError('conflict', message);

export const isAsking = (run: FlowRun) => (run.questions ?? []).some(({ status }) => status === 'running');
export const isOpenQuestion = (q: RunQuestion) => q.status !== 'running' && (q.termination === 'running' || q.termination === 'unconfirmed');

// What the repositories of a run come to as a whole.
function sumOf(repos: QuestionRepo[]): Pick<QuestionRead, 'code' | 'changes'> {
  const code = (['ai', 'worktree', 'repo'] as const).find((kind) => repos.some((r) => r.code === kind)) ?? 'gone';
  const seen = new Set(repos.map(({ changes }) => changes));
  const recovered = seen.has('whole') || seen.has('cut');
  if (!recovered) return { code, changes: seen.has('lost') ? 'lost' : 'none' };
  const short = seen.has('lost') || seen.has('cut') || repos.some(({ why }) => why === 'worktree');
  return { code, changes: short ? 'cut' : 'whole' };
}

function answerOf(result: AgentResult): string | null {
  // The text of a call that was cut may also be a remark on the way or an error, so the runner has to say that it is whole.
  const whole = result.status === 'completed' || (['interrupted', 'timedOut'].includes(result.status) && result.wholeAnswer === true);
  return whole && result.text && !isBlank(result.text) ? result.text : null;
}

export class RunQuestions {
  private readonly live = new Map<string, LiveCall>();
  private readonly closing = new AbortController();

  constructor(private readonly deps: RunQuestionsDeps) {}

  async ask(runId: string, input: QuestionInput): Promise<string> {
    const release = this.deps.acquire(runId);
    try {
      const { text, ai, model, effort } = isRecord(input) ? input : ({} as Partial<QuestionInput>);
      const asked = this.deps.getRun(runId);
      if (asked.finishedAt === undefined) throw conflict('끝난 실행에만 물을 수 있음');
      if (isAsking(asked)) throw conflict('앞의 질문에 답하는 중');
      if (typeof text !== 'string' || isBlank(text)) throw bad('질문이 비어 있음');
      const role = { ai, model, effort } as QuestionModel;
      this.checkModel(role);
      const limit = await this.deps.limitProblem(role);
      if (limit !== null) throw conflict(limit);

      const run = this.deps.getRun(runId);
      const { read, changes, repos, docs, photos, hasPhotoFiles, folder, cwd, readDirs } = await this.gather(run, role.ai);
      if (this.closing.signal.aborted) throw conflict('작업 루틴 엔진이 멈춰 있음');
      // The settings may have changed while the limit and git were read.
      this.checkModel(role);

      const changesFile = changes.kind === 'found' && read.code !== 'ai' ? this.changesFile(runId) : undefined;
      const maxBytes = role.ai === 'gemini' ? GEMINI_BRIEF_BYTES : undefined;
      const brief = questionBrief(run, { text, read, changes, repos, changesFile, readDoc: (record) => docs.get(record.id) ?? null, maxBytes, photos, hasPhotoFiles });
      if (maxBytes !== undefined && Buffer.byteLength(brief) > maxBytes) throw bad('질문이 너무 길어 Gemini에 물을 수 없음. 질문을 줄이거나 다른 모델을 골라야 함');

      const id = this.deps.newId();
      try {
        fs.mkdirSync(folder, { recursive: true });
        if (changesFile !== undefined && changes.kind === 'found') fs.writeFileSync(changesFile, changes.diff);
        this.deps.write(runId, (r) => {
          (r.questions ??= []).push({ id, text, at: this.deps.now(), ...role, status: 'running', read, handles: [], termination: 'running' });
        });
      } catch (err) {
        this.removeChanges(runId);
        throw err;
      }
      this.launch(runId, id, { ...role, brief, cwd, readDirs });
      return id;
    } finally {
      release();
    }
  }

  stop(runId: string, questionId: string): void {
    const question = this.deps.getRun(runId).questions?.find(({ id }) => id === questionId);
    if (!question) throw new FlowError('not_found', `질문이 없음: ${questionId}`);
    const call = this.live.get(questionId);
    if (question.status !== 'running' || !call) throw conflict('이미 끝난 질문');
    call.stopped = true;
    call.controller.abort();
  }

  // Ends the calls and gives what to wait for. Saved before the wait, as the engine does with its runs.
  stopAll(): Promise<unknown>[] {
    this.closing.abort();
    return [...this.live.values()].map(({ runId, controller, work }) => {
      controller.abort();
      try {
        this.deps.write(runId, (r) => this.cutQuestions(r));
      } catch (err) {
        logger.warn(`flow stop could not save the question of ${runId}: ${messageOf(err)}`);
      }
      return work;
    });
  }

  // Only for runs no question of this hub is asked about yet.
  async recover({ id: runId }: FlowRun): Promise<void> {
    let run = this.deps.getRun(runId);
    if (isAsking(run)) run = this.deps.write(runId, (r) => this.cutQuestions(r));
    const open = (run.questions ?? []).filter(isOpenQuestion);
    if (open.length === 0) return;
    this.removeChanges(runId);
    for (const { id, handles } of open) {
      const { termination } = await this.deps.confirm({ handles });
      this.deps.write(runId, (r) => {
        const q = r.questions?.find((x) => x.id === id);
        // A person may have released it meanwhile.
        if (q && isOpenQuestion(q)) q.termination = termination;
      });
    }
  }

  private cutQuestions(run: FlowRun): void {
    for (const q of run.questions ?? []) {
      if (q.status !== 'running') continue;
      q.endedAt = this.deps.now();
      if (this.live.get(q.id)?.stopped) {
        q.status = 'stopped';
        continue;
      }
      q.status = 'failed';
      q.error = CUT_BY_RESTART;
    }
  }

  private checkModel(role: QuestionModel): void {
    const problems = this.deps.modelProblems(role);
    if (problems.length > 0) throw bad(problems.join('\n'));
  }

  private async gather(run: FlowRun, ai: Ai): Promise<Material> {
    const { repo, docDir, repos: sources } = this.deps.folders(run);
    const docs = new Map(run.artifacts.filter(({ active }) => active).map(({ id }) => [id, this.deps.readArtifact(run.id, id)]));
    const missing = [...docs.values()].filter((text) => text === null).length;
    const docsMissing = missing > 0 ? { docsMissing: missing } : {};
    const folder = path.dirname(this.changesFile(run.id));
    const readDirs = [folder, ...(docDir === undefined ? [] : [docDir])];
    const { photos, hasPhotoFiles, photoDirs } = this.photoMaterial(run);
    if (isMultiRepo(run)) {
      const repos = await this.gatherRepos(run, sources, ai);
      const reads = repos.map(({ read }) => read);
      return {
        read: { ...sumOf(reads), ...docsMissing, repos: reads }, changes: joinChanges(repos), repos, docs, photos, hasPhotoFiles, folder,
        // The folder around the worktrees also has those that must not be read.
        cwd: folder,
        readDirs: [...readDirs, ...repos.flatMap((r) => r.folder ?? []), ...photoDirs],
      };
    }
    // With lastCommit saved a cleanup has begun: a folder that is still there may be half removed.
    const worktree = repo !== undefined && run.lastCommit === undefined && run.worktree !== undefined && fs.existsSync(run.worktree) ? run.worktree : undefined;
    const code = ai === 'codex' ? 'ai' : repo === undefined ? 'gone' : worktree !== undefined ? 'worktree' : 'repo';
    const changes: RunChanges = repo === undefined ? { kind: 'lost' } : await readChanges(this.deps.wt, run, { worktree, repo }, this.deps.remote);
    const seen = changes.kind !== 'found' ? changes.kind
      : changes.whole && (ai !== 'codex' || changes.diff.length <= BRIEF_DIFF_MAX) ? 'whole' : 'cut';
    return {
      read: { code, changes: seen, ...docsMissing }, changes, docs, photos, hasPhotoFiles, folder,
      cwd: (code === 'worktree' || code === 'repo' ? worktree ?? repo : undefined) ?? folder,
      readDirs: [...readDirs, ...photoDirs],
    };
  }

  private photoMaterial(run: FlowRun): { photos: string; hasPhotoFiles: boolean; photoDirs: string[] } {
    const store = this.deps.photos;
    if (photosOf(run).length === 0) return { photos: '', hasPhotoFiles: false, photoDirs: [] };
    const folder = store.folder(run.id);
    let hasPhotoFiles = false;
    const photos = photosSection(run, (photo) => store.file(run.id, photo), {
      exists: (file) => {
        const exists = fs.existsSync(file);
        hasPhotoFiles ||= exists;
        return exists;
      },
    });
    return {
      photos, hasPhotoFiles,
      // A folder that is not there must not reach --add-dir.
      photoDirs: fs.existsSync(folder) ? [folder] : [],
    };
  }

  private async gatherRepos(run: FlowRun, sources: RepoSource[], ai: Ai): Promise<RepoMaterial[]> {
    const found = await Promise.all(sources.map((source) => this.readRepo(run, source)));
    const all = shareChanges(found.map(({ changes }) => changes));
    const fits = fitBrief(all);
    return found.map(({ code, folder, source, why }, i) => {
      const changes = all[i];
      const seen = changes.kind !== 'found' ? changes.kind : changes.whole && (ai !== 'codex' || fits[i]) ? 'whole' : 'cut';
      const read: QuestionRepo = { repoId: sources[i].repo.repoId, code: ai === 'codex' ? 'ai' : code, changes: seen, ...(why !== undefined && { why }) };
      return { read, changes, source, ...(ai !== 'codex' && { folder }) };
    });
  }

  private async readRepo(run: FlowRun, { repo, path: at, listed }: RepoSource): Promise<{
    code: 'worktree' | 'repo' | 'gone'; folder?: string; source?: string; why?: QuestionRepo['why']; changes: RunChanges;
  }> {
    const { wt, remote } = this.deps;
    const { state, worktree, branch, repoKey, lastCommit } = repo;
    const gone = !listed ? 'off_list' : at === undefined ? 'moved'
      : await wt.readRepositoryKey(at).catch(() => undefined) !== repoKey ? 'other_repo' : undefined;
    if (gone !== undefined) return { code: 'gone', why: gone, changes: await readRepoChanges(wt, repo, {}) };
    // With lastCommit saved its cleanup has begun, as in gather. A start that did not complete is taken apart without saving one.
    const stands = isStarted(run) && state === 'ready' && lastCommit === undefined;
    const usable = stands && worktree !== undefined && branch !== undefined
      && await wt.checkOwnership(worktree, run.folderIds?.[worktree], repoKey, branch).catch(() => undefined) === 'ok';
    const changes = await readRepoChanges(wt, repo, { worktree: usable ? worktree : undefined, repo: at }, remote);
    const why = changes.kind === 'lost' ? 'unread' : stands && !usable ? 'worktree' : undefined;
    return { code: usable ? 'worktree' : 'repo', folder: usable ? worktree : at, source: at, why, changes };
  }

  private launch(runId: string, id: string, req: Pick<AgentRequest, 'ai' | 'model' | 'effort' | 'brief' | 'cwd' | 'readDirs'>): void {
    const call: LiveCall = { runId, controller: new AbortController(), stopped: false, work: Promise.resolve() };
    this.live.set(id, call);
    const work = this.answer(id, call, req)
      .catch((err) => logger.warn(`flow question of ${runId} failed: ${messageOf(err)}`))
      .finally(() => {
        this.live.delete(id);
        this.deps.calls.delete(work);
      });
    call.work = work;
    this.deps.calls.add(work);
  }

  private async answer(id: string, call: LiveCall, req: Pick<AgentRequest, 'ai' | 'model' | 'effort' | 'brief' | 'cwd' | 'readDirs'>): Promise<void> {
    const { runId } = call;
    const change = (r: FlowRun, mutate: (q: RunQuestion) => void) => {
      const q = r.questions?.find((x) => x.id === id);
      if (q) mutate(q);
    };
    let result: AgentResult;
    try {
      result = await this.deps.agent({
        ...req, writes: false, fullAccess: false, timeoutMs: TIMEOUT_MS, signal: call.controller.signal,
        onProgress: () => {},
        onHandle: (h) => { this.deps.write(runId, (r) => change(r, (q) => { q.handles.push(h); })); },
      });
    } catch (err) {
      result = { status: 'failed', text: null, structured: null, error: messageOf(err), threadRef: null, durationMs: 0, terminationConfirmed: false, denied: [] };
    }
    this.removeChanges(runId);
    const answer = answerOf(result);
    const error = result.status === 'completed' ? refusedError(result.denied, 'AI 답이 비어 있음') : result.error ?? CALL_FAILURE[result.status];
    const { stopped } = call;
    const endedAt = this.deps.now();
    await this.save(runId, (r) => change(r, (q) => {
      q.endedAt = endedAt;
      q.termination = result.terminationConfirmed ? 'confirmed' : 'unconfirmed';
      if (answer !== null) {
        q.status = 'done';
        q.answer = answer;
        delete q.error;
      } else if (q.status === 'running') {
        // Any other status was given by the stopping hub.
        q.status = stopped ? 'stopped' : 'failed';
        if (!stopped) q.error = error;
      }
    }));
  }

  // Tried until it works: a question left 'running' would refuse the next one and the cleanup, and the answer would be lost.
  private async save(runId: string, mutate: (r: FlowRun) => void): Promise<void> {
    const { signal } = this.closing;
    for (let tries = 1; ; tries += 1) {
      try {
        this.deps.write(runId, mutate);
        return;
      } catch (err) {
        if (tries === 1 || signal.aborted) logger.warn(`flow could not save the end of a question of ${runId}: ${messageOf(err)}`);
        if (signal.aborted) return;
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, SAVE_RETRY_MS);
        signal.addEventListener('abort', done, { once: true });
      });
    }
  }

  private changesFile(runId: string): string {
    return path.join(this.deps.runDir, runId, 'question', 'changes.diff');
  }

  private removeChanges(runId: string): void {
    try {
      fs.rmSync(this.changesFile(runId), { force: true });
    } catch (err) {
      logger.warn(`flow could not delete the changes file of ${runId}: ${messageOf(err)}`);
    }
  }
}
