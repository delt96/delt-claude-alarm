import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../src/dashboard/old.html', import.meta.url), 'utf8');

function section(from: string, to: string): string {
  const start = html.indexOf(from);
  const end = html.indexOf(to);
  assert.ok(start > 0 && end > start, `anchors not found: ${from.trim()}`);
  return html.slice(start, end);
}

const TITLE = 'Claude Alarm - Dashboard';

function loadFlash() {
  const timers = new Map<number, { fn: () => void; repeat: boolean }>();
  const focus = new Set<() => void>();
  let next = 1;
  const ctx: Record<string, any> = {
    document: { title: TITLE },
    window: {
      addEventListener: (type: string, fn: () => void) => { if (type === 'focus') focus.add(fn); },
      removeEventListener: (type: string, fn: () => void) => { if (type === 'focus') focus.delete(fn); },
    },
    setInterval: (fn: () => void) => { timers.set(next, { fn, repeat: true }); return next++; },
    setTimeout: (fn: () => void) => { timers.set(next, { fn, repeat: false }); return next++; },
    clearInterval: (id: number) => { timers.delete(id); },
    clearTimeout: (id: number) => { timers.delete(id); },
  };
  vm.createContext(ctx);
  vm.runInContext(section('  // Flash title for attention', '  // Clear all notifications'), ctx);
  const count = (repeat: boolean) => [...timers.values()].filter((t) => t.repeat === repeat).length;
  return {
    ctx,
    tick: () => { for (const t of [...timers.values()]) if (t.repeat) t.fn(); },
    expire: () => { for (const [id, t] of [...timers]) if (!t.repeat) { timers.delete(id); t.fn(); } },
    focusWindow: () => { for (const fn of [...focus]) fn(); },
    intervals: () => count(true),
    timeouts: () => count(false),
    focusHandlers: () => focus.size,
  };
}

test('a second flash while the title shows the flash text still ends on the real title', () => {
  const f = loadFlash();
  f.ctx.flashTitle('Permission Request');
  f.tick();
  f.ctx.flashTitle('Permission Request');
  f.focusWindow();
  assert.equal(f.ctx.document.title, TITLE);
});

test('a second flash while flashing changes only the message and keeps one focus handler and one timer', () => {
  const f = loadFlash();
  f.ctx.flashTitle('Permission Request');
  f.tick();
  assert.equal(f.ctx.document.title, '** Permission Request **');
  f.ctx.flashTitle('2 approval request(s) waiting');
  assert.equal(f.focusHandlers(), 1);
  assert.equal(f.timeouts(), 1);
  assert.equal(f.intervals(), 1);
  f.tick();
  assert.equal(f.ctx.document.title, TITLE);
  f.tick();
  assert.equal(f.ctx.document.title, '** 2 approval request(s) waiting **');
  f.focusWindow();
  assert.equal(f.ctx.document.title, TITLE);
  assert.equal(f.focusHandlers(), 0);
  assert.equal(f.intervals() + f.timeouts(), 0);
});

test('the 30-second stop puts the real title back', () => {
  const f = loadFlash();
  f.ctx.flashTitle('Permission Request');
  f.tick();
  f.expire();
  assert.equal(f.ctx.document.title, TITLE);
  assert.equal(f.focusHandlers(), 0);
  assert.equal(f.intervals() + f.timeouts(), 0);
});

test('a flash after the last one stopped starts again from the real title', () => {
  const f = loadFlash();
  f.ctx.flashTitle('A');
  f.tick();
  f.focusWindow();
  f.ctx.flashTitle('B');
  f.tick();
  assert.equal(f.ctx.document.title, '** B **');
  f.tick();
  assert.equal(f.ctx.document.title, TITLE);
  f.focusWindow();
  assert.equal(f.ctx.document.title, TITLE);
});
