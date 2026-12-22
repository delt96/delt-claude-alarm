import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defaultFlowConfig } from '../flow/settings.js';
import { ConfigFileError, readConfigFile, updateConfig } from '../shared/config.js';
import { CONFIG_DIR } from '../shared/constants.js';
import { logger } from '../shared/logger.js';
import type { FeatureState, FlowConfigInput } from '../shared/types.js';
import { isRecord } from '../shared/usage-limits.js';
import { readFlowBody, type FlowManager } from './flows.js';

export interface FeatureHost {
  flow(): FlowManager | undefined;
  startFlow(config: FlowConfigInput): void;
  stopFlow(): Promise<void>;
  flowConfigChanged(): void;
  changed(): void;
  stopping(): boolean;
}

export interface FeatureOptions {
  docDir?: string;
}

export class SettingsError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
  }
}

const FEATURES = '/api/settings/features';

// readFlowBody explains itself in Korean for the flow page; the settings screen is in English.
export async function settingsBody(req: IncomingMessage, fields: readonly string[]): Promise<Record<string, unknown>> {
  try {
    return await readFlowBody(req, fields);
  } catch {
    throw new SettingsError(400, 'Invalid request body');
  }
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new SettingsError(400, `Invalid ${field}`);
  return value;
}

function savedFlow(config: Record<string, unknown>): Record<string, unknown> | undefined {
  if (config.flow === undefined) return undefined;
  if (!isRecord(config.flow)) throw new SettingsError(409, 'flow in config.json must be an object');
  return config.flow;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

export class FeatureSettings {
  private readonly docDir: string;

  constructor(private readonly host: FeatureHost, options: FeatureOptions = {}) {
    this.docDir = options.docDir ?? path.join(CONFIG_DIR, 'flow-docs');
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    try {
      json(res, 200, await this.route(req, pathname));
    } catch (err) {
      if (err instanceof SettingsError) {
        json(res, err.status, { error: err.message });
      } else if (err instanceof ConfigFileError) {
        json(res, 409, { error: err.message });
      } else {
        logger.error('Settings request failed:', err);
        json(res, 500, { error: 'Unexpected error' });
      }
    }
  }

  private async route(req: IncomingMessage, pathname: string): Promise<unknown> {
    if (req.method === 'GET' && pathname === FEATURES) return this.state();
    if (req.method === 'POST') {
      this.requireRunning();
      if (pathname === `${FEATURES}/flow`) {
        const { enabled } = await settingsBody(req, ['enabled']);
        const on = flag(enabled, 'enabled');
        this.requireRunning();
        if (on) this.turnFlowOn();
        else await this.turnFlowOff();
        return { ok: true };
      }
    }
    throw new SettingsError(404, 'Not found');
  }

  private state(): FeatureState {
    const state: FeatureState = { flow: { enabled: this.host.flow() !== undefined } };
    try {
      readConfigFile();
    } catch (err) {
      if (!(err instanceof ConfigFileError)) throw err;
      state.configProblem = err.message;
    }
    return state;
  }

  // Call this again after every await that comes before a save.
  private requireRunning(): void {
    if (this.host.stopping()) throw new SettingsError(409, 'The hub is stopping');
  }

  private turnFlowOn(): void {
    if (this.host.flow()) return;
    let flow: Record<string, unknown> = {};
    updateConfig((config) => {
      const saved = savedFlow(config);
      if (!saved) this.makeDocDir();
      flow = saved ? { ...saved, enabled: true } : defaultFlowConfig(this.docDir);
      config.flow = flow;
    });
    this.host.startFlow(flow);
    this.host.changed();
  }

  private async turnFlowOff(): Promise<void> {
    const manager = this.host.flow();
    if (!manager) return;
    // No await from here until stopFlow() has detached the manager: a run could start in between and be cut.
    const problem = manager.offProblem();
    if (problem) throw new SettingsError(409, problem);
    updateConfig((config) => {
      const saved = savedFlow(config);
      // Without a block Flow is off already, and writing one would cost the next turn-on its defaults.
      if (saved) saved.enabled = false;
    });
    await this.host.stopFlow();
    this.host.changed();
  }

  private makeDocDir(): void {
    try {
      fs.mkdirSync(this.docDir, { recursive: true });
    } catch (err) {
      throw new SettingsError(409, `The document folder can't be created: ${(err as Error).message}`);
    }
  }
}
