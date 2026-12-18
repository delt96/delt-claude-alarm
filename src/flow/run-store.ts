import fs from 'node:fs';
import path from 'node:path';
import { isSafeId } from '../shared/control-protocol.js';
import { readJsonObject, writeJsonAtomic } from '../shared/json-file.js';
import { mainPath } from './definition.js';
import { FlowError } from './errors.js';
import type { FlowRun, StepState } from './types.js';

const REASON_RESTART = '허브 재시작으로 중단';
const REASON_WORKTREE = 'worktree 생성 중 중단';
const REASON_BETWEEN = '단계 사이에서 중단';

// update() is synchronous and call order is the serialization: never hold a run object across an await
// and write it back later, or the later write drops whatever happened in between.
export class RunStore {
  private readonly runs = new Map<string, FlowRun>();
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
      if (!read.ok || !read.value || read.value.id !== id) continue;
      const run = read.value as FlowRun & { busy?: unknown };
      if ('busy' in run) {
        delete run.busy;
        this.hadBusy.add(id);
      }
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
  let nodeId = run.current ?? path[0] ?? run.definition.nodes[0]?.id;
  if (nodeId === undefined) return;
  const status = run.steps[nodeId]?.status;
  // A finished current step means the loop died before advancing; aborting it would rerun completed work.
  if ((status === 'done' || status === 'skipped') && path.includes(nodeId)) nodeId = path[path.indexOf(nodeId) + 1] ?? nodeId;
  const step = run.steps[nodeId] ?? (run.steps[nodeId] = emptyStep(nodeId));
  if (step.status === 'awaiting' || step.status === 'limit_wait') return;
  pauseForRecovery(run, step, run.worktree ? REASON_BETWEEN : REASON_WORKTREE);
}

function pauseForRecovery(run: FlowRun, step: StepState, reason: string): void {
  run.pauseSeq += 1;
  step.status = 'aborted';
  step.pause = { visit: run.pauseSeq, kind: 'recovery', reason };
}
