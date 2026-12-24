import { readJsonObject, writeJsonAtomic } from '../shared/json-file.js';
import { logger } from '../shared/logger.js';

/** The newest messages sent, kept in a file so that a reply is recognized after a restart */
export class SentMessages {
  private keys: string[] = [];

  constructor(private readonly file: string, private readonly max = 300) {
    const read = readJsonObject(file);
    const saved = read.ok ? read.value?.messages : undefined;
    if (Array.isArray(saved)) this.keys = saved.filter((key) => typeof key === 'string').slice(-max);
  }

  add(key: string): void {
    this.keys = [...this.keys, key].slice(-this.max);
    try {
      writeJsonAtomic(this.file, { messages: this.keys });
    } catch (err) {
      logger.warn(`Could not save the sent messages: ${(err as Error).message}`);
    }
  }

  has(key: string): boolean {
    return this.keys.includes(key);
  }
}
