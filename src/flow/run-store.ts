import fs from 'node:fs';
import path from 'node:path';
import { isSafeId } from '../shared/control-protocol.js';
import { readJsonObject, writeJsonAtomic } from '../shared/json-file.js';
import { isRecord } from '../shared/usage-limits.js';
import { mainPath } from './definition.js';
import { FlowError } from './errors.js';
import { sinceOf } from './limit-wait.js';
import { isPhotoList } from './photos.js';
import type { FlowRun, StepState } from './types.js';

const RUN_STATUSES = new Set(['running', 'awaiting', 'done', 'failed', 'cancelled', 'aborted']);

const REPO_STATES = new Set(['planned', 'ready', 'cleaned']);
const REPO_OPTIONAL = ['worktree', 'branch', 'baseCommit', 'lastCommit', 'confirmedHead'];

const isRunRepo = (repo: unknown): boolean => isRecord(repo) && isSafeId(repo.repoId)
  && typeof repo.repoKey === 'string' && typeof repo.repoPath === 'string'
  && typeof repo.state === 'string' && REPO_STATES.has(repo.state)
  && REPO_OPTIONAL.every((key) => repo[key] === undefined || typeof repo[key] === 'string');

// Commits and checkpoints are looked up by repository id, so a repeated id would hide the second repository.
const isRepoList = (repos: unknown): boolean => Array.isArray(repos) && repos.length > 1 && repos.every(isRunRepo)
  && new Set(repos.map(({ repoId }) => repoId)).size === repos.length;

const hasPhotoShape = (entry: unknown): boolean => isRecord(entry) && (entry.photos === undefined || isPhotoList(entry.photos));

function hasRunShape(run: Record<string, unknown>): boolean {
  return typeof run.repoKey === 'string' && typeof run.instruction === 'string' && typeof run.status === 'string' && RUN_STATUSES.has(run.status)
    && Number.isSafeInteger(run.pauseSeq) && typeof run.rev === 'number'
    && (run.current === null || isSafeId(run.current))
    && (run.instructionPhotos === undefined || isPhotoList(run.instructionPhotos))
    && Array.isArray(run.artifacts) && Array.isArray(run.chat) && run.chat.every(hasPhotoShape)
    && Array.isArray(run.decisions) && run.decisions.every((d) => hasPhotoShape(d) && (d.artifactId === undefined || typeof d.artifactId === 'string'))
    && (run.repos === undefined || isRepoList(run.repos))
    && (run.folderIds === undefined || (isRecord(run.folderIds) && Object.values(run.folderIds).every((id) => typeof id === 'string')))
    && (run.leftovers === undefined || (Array.isArray(run.leftovers) && run.leftovers.every((left) => isRecord(left)
      && typeof left.reason === 'string' && Array.isArray(left.folders) && left.folders.every((folder) => typeof folder === 'string') && (left.repoId === undefined || typeof left.repoId === 'string'))))
    && (run.questions === undefined || (Array.isArray(run.questions) && run.questions.every((q) => isRecord(q)
      && typeof q.id === 'string' && typeof q.text === 'string' && typeof q.status === 'string' && Array.isArray(q.handles))))
    && isRecord(run.definition)
    && Array.isArray(run.definition.nodes) && run.definition.nodes.every((n) => isRecord(n) && isSafeId(n.id))
    && Array.isArray(run.definition.edges) && run.definition.edges.every((e) => isRecord(e) && isSafeId(e.from) && isSafeId(e.to))
    && isRecord(run.steps) && Object.values(run.steps).every((s) => isRecord(s)
      && isSafeId(s.nodeId) && Array.isArray(s.tasksDone) && isRecord(s.taskRework)
      && (s.tasks === undefined || (isRecord(s.tasks) && Object.values(s.tasks).every(isRecord)))
      && (s.pause === undefined || (isRecord(s.pause) && (s.pause.kind !== 'recovery' || typeof s.pause.reason === 'string')))
      && Array.isArray(s.attempts) && s.attempts.every((a) => isRecord(a) && Array.isArray(a.handles)
        && isRecord(a.checkpoint) && Array.isArray(a.checkpoint.commits) && Array.isArray(a.checkpoint.artifactIds)));
}

export const unreadableRun = (id: string): string => `실행 파일을 읽지 못함: ${id}.json`;

const REASON_RESTART = '허브 재시작으로 중단';
const REASON_WORKTREE = 'worktree 생성 중 중단';
const REASON_BETWEEN = '단계 사이에서 중단';

// update() is synchronous and call order is the serialization: never hold a run object across an await
// and write it back later, or the later write drops whatever happened in between.
export class RunStore {
  private readonly runs = new Map<string, FlowRun>();
  private readonly loadProblems: string[] = [];
  private readonly hadBusy = new Set<string>();
  private readonly write: typeof writeJsonAtomic;

  constructor(private readonly dir: string, deps: { write?: typeof writeJsonAtomic } = {}) {
    this.write = deps.write ?? writeJsonAtomic;
    this.load();
  }

  create(run: FlowRun): FlowRun {
    if (!isSafeId(run.id)) throw new FlowError('bad_request', 'Run id is invalid.');
    if (this.runs.has(run.id)) throw new FlowError('conflict', `Run ${run.id} already exists.`);
    const copy = structuredClone(run);
    this.write(this.file(copy.id), copy, 2);
    this.runs.set(copy.id, copy);
    return structuredClone(copy);
  }

  get(id: string): FlowRun | null {
    if (!isSafeId(id)) return null;
    const run = this.runs.get(id);
    return run ? structuredClone(run) : null;
  }

  list(): FlowRun[] {
    return [...this.runs.values()].map((run) => structuredClone(run));
  }

  update(id: string, mutate: (r: FlowRun) => void): FlowRun {
    const current = isSafeId(id) ? this.runs.get(id) : undefined;
    if (!current) throw new FlowError('not_found', `Run ${id} was not found.`);
    const next = structuredClone(current);
    mutate(next);
    next.id = current.id;
    next.rev = current.rev + 1;
    next.updatedAt = Date.now();
    this.write(this.file(id), next, 2);
    this.runs.set(id, next);
    this.hadBusy.delete(id);
    return structuredClone(next);
  }

  problems(): string[] {
    return [...this.loadProblems];
  }

  markInterrupted(): FlowRun[] {
    const changed: FlowRun[] = [];
    for (const run of [...this.runs.values()]) {
      if (run.finishedAt === undefined && run.status === 'running') {
        changed.push(this.update(run.id, abortRun));
      } else if (this.hadBusy.has(run.id)) {
        this.write(this.file(run.id), run, 2);
        this.hadBusy.delete(run.id);
      }
    }
    return changed;
  }

  private file(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  private load(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -'.json'.length);
      if (!isSafeId(id)) continue;
      const read = readJsonObject(this.file(id));
      if (!read.ok || !read.value || read.value.id !== id || !hasRunShape(read.value)) {
        this.loadProblems.push(unreadableRun(id));
        continue;
      }
      const run = read.value as FlowRun & { busy?: unknown };
      if ('busy' in run) {
        delete run.busy;
        this.hadBusy.add(id);
      }
      for (const s of Object.values(run.steps) as Array<StepState & { currentAttemptId?: unknown }>) {
        if (typeof s.currentAttemptId !== 'string') continue;
        s.currentAttemptIds = [s.currentAttemptId];
        delete s.currentAttemptId;
      }
      if (run.finishedAt === undefined) run.card ??= 'open';
      this.runs.set(id, run);
    }
  }
}

function emptyStep(nodeId: string): StepState {
  return { nodeId, status: 'pending', attempts: [], reworkCount: 0, reworkExtra: 0, taskRework: {}, tasksDone: [] };
}

function abortRun(run: FlowRun): void {
  run.status = 'aborted';
  const running = Object.values(run.steps).filter((step) => step.status === 'running');
  if (running.length > 0) {
    // Attempts keep termination 'running': confirming the old call ended is the engine's recover() job.
    for (const step of running) pauseForRecovery(run, step, REASON_RESTART);
    return;
  }
  const path = mainPath(run.definition);
  const remaining = path.filter((id) => run.steps[id]?.status !== 'done' && run.steps[id]?.status !== 'skipped');
  if (path.length > 0 && remaining.length === 0) {
    run.status = 'done';
    run.current = null;
    run.finishedAt = Date.now();
    return;
  }
  const cursor = run.current === null ? -1 : path.indexOf(run.current);
  const nodeId = remaining.find((id) => path.indexOf(id) >= cursor) ?? remaining[0] ?? run.current;
  if (nodeId === null) return;
  run.current = nodeId;
  const step = run.steps[nodeId] ?? (run.steps[nodeId] = emptyStep(nodeId));
  if (step.status === 'awaiting' || step.status === 'limit_wait') return;
  pauseForRecovery(run, step, run.worktree ? REASON_BETWEEN : REASON_WORKTREE);
}

function pauseForRecovery(run: FlowRun, step: StepState, reason: string): void {
  run.pauseSeq += 1;
  step.status = 'aborted';
  step.pause = { visit: run.pauseSeq, since: sinceOf(step, 'recovery', Date.now()), kind: 'recovery', reason };
}
