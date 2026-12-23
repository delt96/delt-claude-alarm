// Must stay the first import: it redirects the home directory before any src module reads it.
import './isolate-home.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assetName } from '../src/hub/assets.js';
import { HubServer } from '../src/hub/server.js';

const PORT = 7946;
const BASE = `http://127.0.0.1:${PORT}`;
let tmp: string;
let dir: string;
let hub: HubServer;

function writeFiles(root: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

// fetch normalizes dot segments away, so paths that must arrive as written go through http.
function get(rawPath: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: rawPath, headers, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject);
  });
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-assets-'));
  dir = path.join(tmp, 'dashboard');
  writeFiles(dir, {
    'index.html': '<!doctype html><title>temp dashboard</title>',
    'js/main.js': 'export const a = 1;',
    'css/base.css': 'body {}',
    'fonts/a.woff2': 'font',
    'fonts/a-LICENSE.txt': 'license',
  });
  hub = new HubServer(
    { hub: { host: '127.0.0.1', port: PORT, token: 'assets-test' }, notifications: { desktop: false, sound: false } } as any,
    { dashboardDir: dir },
  );
  await hub.start();
});

after(async () => {
  await hub.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('dashboard files are served before login and checked again on every load', async () => {
  const url = BASE + '/assets/js/main.js';
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  assert.equal(await first.text(), 'export const a = 1;');
  const again = await fetch(url, { headers: { 'If-None-Match': first.headers.get('etag')! } });
  assert.equal(again.status, 304);
  fs.writeFileSync(path.join(dir, 'js', 'main.js'), 'export const a = 2;');
  assert.equal(await (await fetch(url, { headers: { 'If-None-Match': first.headers.get('etag')! } })).text(), 'export const a = 2;');
});

test('each file type has its own content type and is not sniffed', async () => {
  for (const [name, type] of [
    ['css/base.css', 'text/css; charset=utf-8'],
    ['fonts/a.woff2', 'font/woff2'],
    ['fonts/a-LICENSE.txt', 'text/plain; charset=utf-8'],
  ]) {
    const res = await fetch(`${BASE}/assets/${name}`);
    assert.equal(res.status, 200, name);
    assert.equal(res.headers.get('content-type'), type, name);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', name);
    await res.arrayBuffer();
  }
});

test('the dashboard page comes from the same folder and is not cached blindly', async () => {
  const res = await fetch(BASE + '/');
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.equal(await res.text(), '<!doctype html><title>temp dashboard</title>');
});

test('nothing outside the three folders is served', () => {
  for (const bad of ['/assets/', '/assets/index.html', '/assets/js/', '/assets/js/../index.html', '/assets/js/%2e%2e/index.html',
    '/assets/js/..%5cindex.html', '/assets/js/sub/a.js', '/assets/js/a.js.map', '/assets/js/.a.js', '/assets/js/a.js::$DATA', '/assets/data/a.js']) {
    assert.equal(assetName(bad), null, bad);
  }
  assert.equal(assetName('/assets/fonts/Pretendard-Regular.woff2'), 'fonts/Pretendard-Regular.woff2');
});

test('a missing file or a refused name is a 404', async () => {
  for (const bad of ['/assets/js/none.js', '/assets/index.html', '/assets/js/..%5cindex.html', '/assets/js/%2e%2e/index.html']) {
    assert.equal((await get(bad)).status, 404, bad);
  }
});

test('a request from another origin is refused', async () => {
  assert.equal((await get('/assets/js/main.js', { Origin: 'http://elsewhere.test' })).status, 403);
});

test('a link that leads outside the folder is a 404', async () => {
  const outside = path.join(tmp, 'outside');
  writeFiles(outside, { 'secret.txt': 'secret' });
  const fonts = path.join(dir, 'fonts');
  fs.rmSync(fonts, { recursive: true });
  fs.symlinkSync(outside, fonts, 'junction');
  assert.equal((await get('/assets/fonts/secret.txt')).status, 404);
  fs.unlinkSync(fonts);
});

test('the build copies every dashboard file', () => {
  const from = path.join(tmp, 'from');
  const to = path.join(tmp, 'to');
  writeFiles(from, { 'index.html': 'i', 'js/a.js': 'a', 'fonts/deep/b.txt': 'b' });
  writeFiles(to, { 'stale.js': 's', 'js/stale.js': 's' });
  const script = fileURLToPath(new URL('../scripts/copy-dashboard.mjs', import.meta.url));
  execFileSync(process.execPath, [script, from, to]);
  const list = (root: string) => (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((name) => fs.statSync(path.join(root, name)).isFile())
    .map((name) => name.replaceAll('\\', '/'))
    .sort();
  assert.deepEqual(list(to), ['fonts/deep/b.txt', 'index.html', 'js/a.js']);
  assert.equal(fs.readFileSync(path.join(to, 'fonts/deep/b.txt'), 'utf8'), 'b');

  const pages = fileURLToPath(new URL('../src/dashboard/', import.meta.url));
  execFileSync(process.execPath, [script, pages, to]);
  assert.deepEqual(list(to), list(pages));
  assert.deepEqual(list(pages).filter((name) => name.endsWith('.html')), ['flow.html', 'index.html']);
});
