import { after, afterEach } from 'node:test';
import fs from 'node:fs';
import { Window } from 'happy-dom';
// @ts-expect-error plain browser module without types
import { resetState, state } from '../../src/dashboard/js/state.js';
// @ts-expect-error plain browser module without types
import { start } from '../../src/dashboard/js/main.js';

const HTML = fs.readFileSync(new URL('../../src/dashboard/index.html', import.meta.url), 'utf8');
const BODY = /<body[^>]*>([\s\S]*)<\/body>/.exec(HTML)![1];
const HUB_FEATURES = ['questions', 'context_tokens', 'session_control', 'workflows', 'terminal_answers'];
const RETRY_MS = 3000;
// Names the page modules may use without `window.` in front.
const PAGE_GLOBALS = ['document', 'navigator', 'location', 'localStorage', 'matchMedia', 'getComputedStyle', 'getSelection',
  'requestAnimationFrame', 'cancelAnimationFrame', 'addEventListener', 'removeEventListener', 'Node', 'Element', 'HTMLElement',
  'Event', 'KeyboardEvent', 'File', 'FileReader'];

/** text: a document, which does not come as JSON */
type Answer = { status?: number; body?: unknown; text?: string };
type Replies = Record<string, () => Answer>;

interface Options {
  language?: 'ko' | 'en';
  browser?: string;
  width?: number;
  features?: string[];
  sessions?: object[];
  storage?: Record<string, unknown>;
  /** What the hub sends after its usual greeting, on each connection */
  greet?: () => object[];
  /** Answers that already hold while the page starts; the rest is set with reply() */
  replies?: Replies;
}

const nextTurn = globalThis.setImmediate;
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((done) => nextTurn(done)); };

const setGlobal = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

let timers: { id: any; stop: (id: any) => void; run: () => void; ms: number }[] = [];
let restoreTimers = () => {};

// Timers of a page must neither run into the next test nor keep the test process alive.
function trackTimers() {
  closePage();
  const { setTimeout: timeout, setInterval: interval, clearTimeout: stopTimeout, clearInterval: stopInterval } = globalThis;
  const track = (begin: any, stop: any) => (run: () => void, ms = 0, ...rest: unknown[]) => {
    const id = begin(run, ms, ...rest);
    timers.push({ id, stop, run, ms });
    return id;
  };
  const tracked = [track(timeout, stopTimeout), track(interval, stopInterval)];
  setGlobal('setTimeout', tracked[0]);
  setGlobal('setInterval', tracked[1]);
  restoreTimers = () => {
    if (globalThis.setTimeout === tracked[0] as unknown) setGlobal('setTimeout', timeout);
    if (globalThis.setInterval === tracked[1] as unknown) setGlobal('setInterval', interval);
  };
}

function closePage() {
  for (const { id, stop } of timers) stop(id);
  timers = [];
  restoreTimers();
}
after(closePage);

// happy-dom holds on to every window until it is closed. Closing one empties its document, and the page may still draw
// after its test has ended, so the windows of a test are closed only once the next page has taken their place.
let windows: any[] = [];
let ended: any[] = [];
afterEach(() => { ended.push(...windows.splice(0)); });
const closeEnded = () => Promise.all(ended.splice(0).map((window) => window.happyDOM.close()));

export function session(over: object = {}): object {
  const at = Date.now();
  return {
    id: 's1', name: 'app', status: 'idle', agentKind: 'claude', isLocal: true, channelEnabled: true,
    cwd: 'C:\\work\\app', connectedAt: at, lastActivity: at, ...over,
  };
}

/**
 * Opens the page against a fake hub that answers like the real one.
 * reply() takes 'METHOD /path' or '/path'; an answer that throws is a request that never arrived.
 * '/ws/dashboard' answers for the socket: 400 and above refuses it, and so does a 401 from '/api/status'.
 */
export async function openDashboard(options: Options = {}) {
  const { language, browser = 'en-US', width = 1440, features = [], sessions = [], storage = {}, greet = () => [] } = options;
  trackTimers();
  const window: any = new Window({ url: 'http://hub.test/', width, height: 900 });
  windows.push(window);
  const { document } = window;
  document.documentElement.setAttribute('data-theme', 'dark');
  document.body.innerHTML = BODY;
  Object.defineProperty(window.navigator, 'language', { value: browser, configurable: true });
  for (const [key, value] of Object.entries(storage)) {
    window.localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
  }

  const replies: Replies = { '/api/status': () => ({ body: { running: true } }), ...options.replies };
  const answerTo = (method: string, url: string) => {
    const path = url.split('?')[0];
    return [`${method} ${url}`, url, `${method} ${path}`, path].map((route) => replies[route]).find(Boolean);
  };
  const calls: { method: string; url: string; body?: any }[] = [];
  const sent: any[] = [];
  let socket: any;

  const greeting = () => [
    { type: 'language', setting: language ?? 'auto' },
    { type: 'sessions_list', sessions },
    { type: 'permission_pending', requests: [] },
    { type: 'codex_adapters', adapters: [] },
    { type: 'questions_pending', requests: [] },
    { type: 'usage_limits', limits: { claude: null, codex: null, gemini: null } },
    { type: 'workflows_list', workflows: [] },
    { type: 'hub_info', features: [...HUB_FEATURES, ...features] },
    ...greet(),
  ];
  const refused = () => ((answerTo('GET', '/ws/dashboard') ?? answerTo('GET', '/api/status'))?.().status ?? 200) >= 400;

  class FakeSocket {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(readonly url: string) {
      socket = this;
      queueMicrotask(() => {
        if (refused()) return this.close();
        this.readyState = FakeSocket.OPEN;
        this.onopen?.();
        for (const message of greeting()) this.deliver(message);
      });
    }
    deliver(message: object) { this.onmessage?.({ data: JSON.stringify(message) }); }
    send(data: string) { sent.push(JSON.parse(data)); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.();
    }
  }

  async function fakeFetch(url: string, init: { method?: string; body?: string } = {}) {
    const method = (init.method ?? 'GET').toUpperCase();
    calls.push({ method, url, ...(init.body === undefined ? {} : { body: JSON.parse(init.body) }) });
    const answer = answerTo(method, url) ?? (() => ({ status: 404, body: { error: 'Not found' } }));
    const { status = 200, body = {}, text = JSON.stringify(body) } = await answer();
    return { ok: status < 300, status, json: async () => body, text: async () => text };
  }

  // happy-dom has no layout, so its own one never tells of anything: resized() does.
  const observers: { tell: () => void; watched: any[] }[] = [];
  class FakeResizeObserver {
    readonly watched: any[] = [];
    constructor(readonly tell: () => void) { observers.push(this); }
    observe(el: any) { this.watched.push(el); }
  }

  setGlobal('window', window);
  for (const name of PAGE_GLOBALS) {
    const value = window[name];
    setGlobal(name, typeof value === 'function' && !value.prototype ? value.bind(window) : value);
  }
  setGlobal('ResizeObserver', FakeResizeObserver);
  setGlobal('WebSocket', FakeSocket);
  setGlobal('fetch', fakeFetch);
  await closeEnded();

  const $ = (selector: string) => document.querySelector(selector);
  const find = (target: any) => {
    const el = typeof target === 'string' ? $(target) : target;
    if (!el) throw new Error(`nothing on the page matches ${target}`);
    return el;
  };

  resetState();
  start();
  await settle();

  return {
    window, document, state, $, sent, calls,
    text: (selector: string) => find(selector).textContent.replace(/\s+/g, ' ').trim(),
    async receive(message: object) { socket.deliver(message); await settle(); },
    async drop() { socket.close(); await settle(); },
    async reconnect() {
      const retry = timers.filter((timer) => timer.ms === RETRY_MS && timer.run.name === 'connect').at(-1);
      if (!retry) throw new Error(`the page is not going to connect again in ${RETRY_MS} ms`);
      timers = timers.filter((timer) => timer !== retry);
      retry.stop(retry.id);
      retry.run();
      await settle();
    },
    reply(route: string, answer: () => Answer) { replies[route] = answer; },
    /** The element has another size, or is shown or hidden */
    resized(target: any) { for (const { tell, watched } of observers) if (watched.includes(find(target))) tell(); },
    async click(target: any) { find(target).click(); await settle(); },
    type(target: any, text: string) {
      const el = find(target);
      el.focus();
      el.value = text;
      el.dispatchEvent(new window.Event('input', { bubbles: true }));
    },
    async key(name: string, init: object = {}) {
      const event = new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
      (document.activeElement ?? document.body).dispatchEvent(event);
      await settle();
      return event.defaultPrevented as boolean;
    },
    /** Enter that is held down until letGo('Enter'): each of its keydowns presses the focused button or link, as in a browser, unless it is prevented */
    async holdEnter(repeats = 5) {
      for (let i = 0; i <= repeats; i++) {
        const event = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, repeat: i > 0 });
        const target = document.activeElement ?? document.body;
        target.dispatchEvent(event);
        if (!event.defaultPrevented && target.matches('button, a[href]')) target.click();
        await settle();
      }
    },
    async letGo(name: string) {
      (document.activeElement ?? document.body).dispatchEvent(new window.KeyboardEvent('keyup', { key: name, bubbles: true, cancelable: true }));
      await settle();
    },
  };
}
