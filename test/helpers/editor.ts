import assert from 'node:assert/strict';
import { PRESETS } from '../../src/flow/presets.js';
import { openDashboard } from './dashboard.js';

type Answer = { status?: number; body?: unknown };

const DEFINITIONS = '/api/flows/definitions';
const META = '/api/flows/meta';

const nextTurn = globalThis.setImmediate;
export const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((done) => nextTurn(done)); };

/** The built-in SDD */
export const builtIn = () => structuredClone(PRESETS.find(({ id }) => id === 'sdd')!);
/** The routine of the user */
export const mine = (over: object = {}) => ({ ...builtIn(), id: 'mine', name: '내 흐름', ...over });

const entry = (def: ReturnType<typeof builtIn>, preset: boolean) => ({
  id: def.id, name: def.name, preset, available: true, reasons: [], preflight: [], def,
});

/** The built-in SDD and one routine of the user ('mine', "내 흐름"), as the hub answers for them */
export const flowMeta = (over: object = {}) => ({
  flows: [entry(mine(), false), entry(builtIn(), true)], empty: false, problems: [], geminiWrite: null, disabledAis: [],
  pauseAt: { claude: 80, codex: 80, gemini: 85 }, allowFullAccess: true, combos: { claude: [], codex: [], gemini: [] },
  models: {}, repos: ['alarm'], docDirs: ['docs'], commands: [], ...over,
});
export const flowDefs = (over: object = {}) => ({ hash: 'h1', presets: [builtIn()], defs: [mine()], problems: [], allowFullAccess: true, ...over });

/** The dashboard with the Routines view open. A question or an alert that no answer() is there for fails. */
export async function openEditor({ meta, defs, ...options }: { meta?: object; defs?: object } & Parameters<typeof openDashboard>[0] = {}) {
  const page = await openDashboard({
    ...options, features: ['flow', 'flow_cards', ...(options.features ?? [])],
    replies: { [`GET ${META}`]: () => ({ body: flowMeta(meta) }), [`GET ${DEFINITIONS}`]: () => ({ body: flowDefs(defs) }), ...options.replies },
  });
  const confirms: string[] = [];
  const prompts: string[] = [];
  const defaults: string[] = [];
  const answers: unknown[] = [];
  const ask = (list: string[]) => (text: string, initial?: string) => {
    list.push(text);
    if (initial !== undefined) defaults.push(initial);
    return answers.length ? answers.shift() : assert.fail(`nobody expected: ${text}`);
  };
  Object.assign(page.window, { alert: ask(confirms), confirm: ask(confirms), prompt: ask(prompts) });
  await page.click('#routinesButton');
  return {
    ...page, confirms, prompts,
    /** What the boxes of prompt() held at first */
    defaults,
    /** What the next alert(), confirm() or prompt() returns */
    answer(...values: unknown[]) { answers.push(...values); },
    /** The next request to this route waits for the returned release(); later ones are answered as before */
    hold(route: string) {
      let release!: (answer: Answer) => void;
      const held = new Promise<Answer>((done) => { release = done; });
      let taken = false;
      const [method, path] = route.split(' ');
      const fetched = globalThis.fetch as any;
      const holding = async (url: string, init: any = {}) => {
        if (taken || url !== path || (init.method ?? 'GET') !== method) return fetched(url, init);
        taken = true;
        void fetched(url, init);
        const { status = 200, body } = await held;
        return { ok: status < 300, status, json: async () => structuredClone(body), text: async () => JSON.stringify(body) };
      };
      Object.defineProperty(globalThis, 'fetch', { value: holding, configurable: true, writable: true });
      return async (status: number, body: unknown) => {
        assert.ok(taken, `${route} was not asked for`);
        release({ status, body });
        await settle();
      };
    },
    /** What the hub holds now, for the reads from here on */
    serve({ meta, defs }: { meta?: object; defs?: object }) {
      if (meta) page.reply(`GET ${META}`, () => ({ body: flowMeta(meta) }));
      if (defs) page.reply(`GET ${DEFINITIONS}`, () => ({ body: flowDefs(defs) }));
    },
    /** The routines were changed somewhere: the page reads them again */
    async pushConfig() { await page.receive({ type: 'flow_config' }); await settle(); },
    /** The bodies that were sent to this route */
    posted: (route: string) => page.calls.filter((call) => call.method === 'POST' && call.url === DEFINITIONS + route).map(({ body }) => body),
    /** How often this was read */
    reads: (url: string) => page.calls.filter((call) => call.method === 'GET' && call.url === url).length,
  };
}

export type EditorPage = Awaited<ReturnType<typeof openEditor>>;

/** The button of a step */
export const step = (page: EditorPage, id: string): any => page.$(`[data-step="${id}"]`);

/** Opens the + of a phase, or 'end' for a new phase, and picks a kind */
export async function addStep(page: EditorPage, lane: number | 'end', kind: string) {
  await page.click(lane === 'end' ? '#addPhase' : `[data-lane="${lane}"] .lane-add`);
  await page.click(`[data-kind="${kind}"]`);
}

/** Opens the box with the name of a phase, and types into it if there is a text */
export async function openLane(page: EditorPage, lane: number, text?: string) {
  await page.click(`[data-lane="${lane}"] .lane-name`);
  if (text !== undefined) page.type('#laneName', text);
  return page.$('#laneName');
}

/** The routine of the user with these steps, one after the other */
export function flowOf(...steps: [kind: string, over?: object][]): any {
  const seen = new Map<string, number>();
  const nodes = steps.map(([kind, over], i) => {
    const count = (seen.get(kind) ?? 0) + 1;
    seen.set(kind, count);
    const id = count === 1 ? kind : `${kind}-${count}`;
    return { id, kind, label: id, x: i * 240, y: 0, ...(kind !== 'approve' && kind !== 'report' && { roles: [{ ai: 'claude' }] }), ...over };
  });
  return { ...mine(), nodes, edges: nodes.slice(1).map((n, i) => ({ from: nodes[i].id, to: n.id, kind: 'next' })) };
}

/** Changes a field of the settings: true or false for a check box */
export async function change(page: EditorPage, field: string, value: string | boolean) {
  const el = page.$(`#stepForm ${field}`);
  assert.ok(el, field);
  el.focus();
  if (typeof value === 'boolean') el.checked = value;
  else el.value = value;
  for (const type of ['input', 'change']) el.dispatchEvent(new page.window.Event(type, { bubbles: true }));
  await settle();
}

/** The steps with their phases, as they are in the edit */
export const order = (page: EditorPage) => page.state.editor.edit.nodes.map(({ id, phase }: any) => [id, phase]);

export const tab = (page: EditorPage, id: string): any => page.$(`#editTabs [data-routine="${id}"]`);
export const tabs = (page: EditorPage) => [...page.$('#editTabs').children].map((button: any) => button.querySelector('span').textContent);

export async function rename(page: EditorPage, name: string) {
  if (page.$('#editName').hidden) await page.click('#editRename');
  page.type('#editName', name);
  await page.key('Enter');
  await page.letGo('Enter');
}

/** An edit that is not saved, in a page whose test is about something else */
export async function openChanged(options: Parameters<typeof openEditor>[0] = {}) {
  const page = await openEditor(options);
  await rename(page, 'Changed');
  assert.equal(page.$('#editDirty').hidden, false);
  return page;
}
