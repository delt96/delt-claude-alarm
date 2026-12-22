import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { agyCommand } from '../agy/command.js';
import { execFileText } from '../agy/usage.js';
import { codexHome } from '../hub/codex-limits.js';
import { readJsonObject, writeJsonAtomic } from '../shared/json-file.js';
import { logger } from '../shared/logger.js';
import { isRecord } from '../shared/usage-limits.js';
import type { SwitchableAi } from './policy.js';
import type { Ai } from './types.js';

export type ModelOption = { model: string; effort: string };
export type ModelEntry = { name: string; options: ModelOption[] };
export type AiModels = { list: ModelEntry[]; readAt: number | null; error?: string };
export type ModelSources = { codex: () => Promise<ModelEntry[]>; gemini: () => Promise<ModelEntry[]> };

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const REFRESH_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;
const READABLE_AIS = ['codex', 'gemini'] as const;

const CLAUDE_NAMES = { opus: 'Claude Opus', sonnet: 'Claude Sonnet', haiku: 'Claude Haiku', fable: 'Claude Fable' };
export const CLAUDE_MODELS: ModelEntry[] = Object.entries(CLAUDE_NAMES).map(([model, name]) => ({
  name, options: EFFORTS.map((effort) => ({ model, effort })),
}));

export function parseCodexModels(value: unknown): ModelEntry[] {
  if (!isRecord(value) || !Array.isArray(value.models)) return [];
  const list: ModelEntry[] = [];
  for (const entry of value.models as unknown[]) {
    if (!isRecord(entry) || entry.visibility === 'hide') continue;
    const { slug, display_name: name, supported_reasoning_levels: levels } = entry;
    if (typeof slug !== 'string' || typeof name !== 'string' || !Array.isArray(levels)) continue;
    const options: ModelOption[] = [];
    for (const level of levels as unknown[]) {
      if (isRecord(level) && typeof level.effort === 'string' && EFFORTS.includes(level.effort)) {
        options.push({ model: slug, effort: level.effort });
      }
    }
    if (options.length) list.push({ name, options });
  }
  return list;
}

export function parseAgyModels(text: string): ModelEntry[] {
  const groups = new Map<string, ModelEntry>();
  for (const line of text.split(/\r?\n/)) {
    const [model, label] = line.split('\t', 2);
    const match = /^(gemini-\S+)-([a-z]+)$/.exec(model);
    if (!match || !label) continue;
    const [, family, effort] = match;
    if (!EFFORTS.includes(effort)) continue;
    const name = label.replace(/\s*\([^()]*\)\s*$/, '').trim();
    if (!name) continue;
    let group = groups.get(family);
    if (!group) {
      group = { name, options: [] };
      groups.set(family, group);
    }
    group.options.push({ model, effort });
  }

  const counts = new Map<string, number>();
  for (const { name } of groups.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
  return Array.from(groups, ([family, { name, options }]) => {
    const version = /^gemini-(\d+(?:\.\d+)*)(?:-|$)/.exec(family)?.[1];
    return {
      name: (counts.get(name) ?? 0) > 1 ? `${name} ${version ?? family}` : name,
      options: options.sort((a, b) => EFFORTS.indexOf(a.effort) - EFFORTS.indexOf(b.effort)),
    };
  });
}

function readFailure(reason: string, err: unknown): Error {
  logger.warn(`Flow models could not be read (${reason}):`, err);
  return new Error(reason);
}

function agyFailure(err: unknown): string {
  const { code, killed } = err as { code?: unknown; killed?: boolean };
  if (code === 'ENOENT') return 'agy를 찾을 수 없음';
  // Passing the output limit can also set killed, but then code is a string.
  return killed && typeof code !== 'string' ? 'agy가 제때 답하지 않음' : 'agy 명령이 실패함';
}

export function makeModelSources(exec: typeof execFileText = execFileText): ModelSources {
  return {
    async codex() {
      let text: string;
      try {
        text = await readFile(path.join(codexHome(), 'models_cache.json'), 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Codex 모델 목록 파일이 없음');
        throw readFailure('Codex 모델 목록 파일을 읽을 수 없음', err);
      }
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch (err) {
        throw readFailure('Codex 모델 목록 파일이 올바른 JSON이 아님', err);
      }
      return parseCodexModels(value);
    },
    async gemini() {
      let text: string;
      try {
        text = await exec(agyCommand(), ['models'], 30_000);
      } catch (err) {
        throw readFailure(agyFailure(err), err);
      }
      return parseAgyModels(text);
    },
  };
}

export const defaultModelSources: ModelSources = makeModelSources();

export function emptyModels(): AiModels {
  return { list: [], readAt: null };
}

function isModelEntry(entry: unknown): entry is ModelEntry {
  return isRecord(entry) && typeof entry.name === 'string' && Array.isArray(entry.options)
    && entry.options.every((option: unknown) => isRecord(option)
      && typeof option.model === 'string' && typeof option.effort === 'string');
}

function storedModels(value: unknown): AiModels {
  if (isRecord(value) && typeof value.readAt === 'number' && Number.isFinite(value.readAt)
    && Array.isArray(value.list) && value.list.every(isModelEntry)) {
    return { list: value.list, readAt: value.readAt };
  }
  return emptyModels();
}

export class ModelBook {
  private readonly models: Record<Ai, AiModels>;
  private readonly now: () => number;
  private readonly failedAt: Partial<Record<SwitchableAi, number>> = {};
  private readonly reading: Partial<Record<SwitchableAi, Promise<void>>> = {};
  private stopped = false;

  constructor(private readonly opts: {
    file: string;
    sources?: ModelSources;
    wanted: (ai: SwitchableAi) => boolean;
    installed: (ai: SwitchableAi) => boolean;
    onChange: () => void;
    now?: () => number;
  }) {
    this.now = opts.now ?? Date.now;
    const saved = opts.sources ? readJsonObject(opts.file) : undefined;
    const data = saved?.ok && saved.value?.version === 1 ? saved.value : undefined;
    this.models = {
      claude: opts.sources ? { list: CLAUDE_MODELS, readAt: this.now() } : emptyModels(),
      codex: storedModels(data?.codex),
      gemini: storedModels(data?.gemini),
    };
  }

  view(ai: Ai): AiModels {
    return this.models[ai];
  }

  has(ai: Ai, model: string, effort: string): boolean {
    return this.view(ai).list.some((entry) => entry.options.some((option) => option.model === model && option.effort === effort));
  }

  refreshIfStale(): void {
    void this.refreshWanted(true);
  }

  refresh(): Promise<void> {
    return this.refreshWanted(false);
  }

  stop(): void {
    this.stopped = true;
  }

  private async refreshWanted(staleOnly: boolean): Promise<void> {
    const sources = this.opts.sources;
    if (this.stopped || !sources) return;
    const pending: Promise<void>[] = [];
    for (const ai of READABLE_AIS) {
      if (!this.opts.wanted(ai) || (staleOnly && !this.isStale(ai))) continue;
      if (!this.opts.installed(ai)) {
        if (!staleOnly) this.recordFailure(ai, '이 PC에 설치되어 있지 않음');
        continue;
      }
      this.reading[ai] ??= Promise.resolve().then(() => this.read(ai, sources[ai])).finally(() => {
        delete this.reading[ai];
      });
      pending.push(this.reading[ai]);
    }
    await Promise.all(pending);
  }

  private isStale(ai: SwitchableAi): boolean {
    const failedAt = this.failedAt[ai];
    const lastRead = failedAt ?? this.models[ai].readAt;
    return lastRead === null || this.now() - lastRead >= (failedAt === undefined ? REFRESH_MS : RETRY_MS);
  }

  private async read(ai: SwitchableAi, source: ModelSources[SwitchableAi]): Promise<void> {
    if (this.stopped) return;
    let result: { list: ModelEntry[] } | { error: string };
    try {
      const list = await source();
      result = list.length ? { list } : { error: '사용할 수 있는 모델이 없음' };
    } catch (err) {
      result = { error: err instanceof Error && err.message ? err.message : '모델 목록을 읽지 못함' };
    }
    if (this.stopped) return;
    if ('error' in result) return this.recordFailure(ai, result.error);
    const previous = this.models[ai];
    delete this.failedAt[ai];
    this.models[ai] = { list: result.list, readAt: this.now() };
    this.save();
    if (previous.error !== undefined || !isDeepStrictEqual(previous.list, result.list)) this.notifyChange();
  }

  private recordFailure(ai: SwitchableAi, error: string): void {
    const previous = this.models[ai];
    this.failedAt[ai] = this.now();
    this.models[ai] = { ...previous, error };
    if (previous.error !== error) this.notifyChange();
  }

  private notifyChange(): void {
    try {
      this.opts.onChange();
    } catch (err) {
      logger.error('Flow model change callback failed:', err);
    }
  }

  private save(): void {
    const { codex, gemini } = this.models;
    try {
      writeJsonAtomic(this.opts.file, {
        version: 1,
        codex: { readAt: codex.readAt, list: codex.list },
        gemini: { readAt: gemini.readAt, list: gemini.list },
      });
    } catch (err) {
      logger.warn(`Flow models could not be saved: ${(err as Error).message}`);
    }
  }
}
