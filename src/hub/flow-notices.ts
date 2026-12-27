import type { FlowCard, FlowWait } from '../flow/card.js';
import { HUB_TEXT, hubText, repoLabel, type HubTextKey, type RepoNames } from '../shared/hub-text.js';
import { readJsonObject, writeJsonAtomic } from '../shared/json-file.js';
import type { Language } from '../shared/language.js';
import { logger } from '../shared/logger.js';
import type { NotifyLevel } from '../shared/types.js';

export interface FlowNotice extends RepoNames {
  kind: Exclude<FlowWait['kind'], 'chat'> | 'auto_off' | 'done';
  defId: string;
  defName: string;
  step?: string;
  taskId?: string;
}

export class FlowNotices {
  /** Every run that has not ended is in here, also one that never waited: only its first card as an ended run is told. */
  private readonly told = new Map<string, string[]>();
  private quiet: boolean;

  constructor(private readonly file: string, private readonly send: (notice: FlowNotice) => void) {
    const read = readJsonObject(file);
    const saved = read.ok ? read.value : undefined;
    this.quiet = saved === undefined;
    for (const [runId, keys] of Object.entries(saved ?? {})) {
      if (Array.isArray(keys)) this.told.set(runId, keys.filter((key) => typeof key === 'string'));
    }
  }

  /** Once, after the hub has marked what a restart cut off */
  start(cards: FlowCard[]): void {
    for (const card of cards) this.observe(card);
    if (!this.quiet) return;
    this.quiet = false;
    this.save();
  }

  /** With every flow_run that is sent */
  observe(card: FlowCard): void {
    const told = this.told.get(card.id);
    const { defId, defName, repoId, repoIds, repoGroupName } = card;
    const about = { defId, defName, repoId, repoIds, ...(repoGroupName !== undefined && { repoGroupName }) };
    const notices: FlowNotice[] = [];
    if (card.finishedAt !== undefined) {
      if (!told) return;
      this.told.delete(card.id);
      if (card.status === 'done') notices.push({ kind: 'done', ...about });
    } else {
      const keys = [...(told ?? [])];
      const add = (key: string, kind: FlowNotice['kind'], { nodeId, taskId }: FlowWait) => {
        if (keys.includes(key)) return;
        keys.push(key);
        const step = card.path.find(({ id }) => id === nodeId)?.label ?? nodeId;
        notices.push({ kind, ...about, step, ...(taskId !== undefined && { taskId }) });
      };
      for (const wait of card.waits) {
        if (wait.kind === 'chat') continue;
        add(wait.key, wait.kind, wait);
        if (wait.autoOff) add(`${wait.key}:off`, 'auto_off', wait);
      }
      if (told?.length === keys.length) return;
      this.told.set(card.id, keys);
    }
    if (this.quiet) return;
    this.save();
    for (const notice of notices) this.send(notice);
  }

  private save(): void {
    try {
      writeJsonAtomic(this.file, Object.fromEntries(this.told));
    } catch (err) {
      logger.warn(`Could not save which routine notices were sent: ${(err as Error).message}`);
    }
  }
}

const LEVELS: Partial<Record<FlowNotice['kind'], NotifyLevel>> = { failure: 'error', merge_conflict: 'error', done: 'success' };

export function noticeText(notice: FlowNotice, language: Language): { title: string; message: string; level: NotifyLevel } {
  const { kind, defId, defName, step, taskId } = notice;
  const preset = `preset.${defId}`;
  const name = Object.hasOwn(HUB_TEXT, preset) ? hubText(language, preset as HubTextKey) : defName;
  return {
    title: `[${name}] ${hubText(language, `routine.${kind}`)}`,
    message: [repoLabel(language, notice), step, taskId].filter((part) => part !== undefined).join(' · '),
    level: LEVELS[kind] ?? 'warning',
  };
}
