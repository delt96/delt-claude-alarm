import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { containedRealPath } from '../flow/paths.js';

// Served before login and matched against the raw pathname: never decode it, or encoded separators get through.
const ASSET_NAME = /^(css|js|fonts)\/[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*\.(css|js|woff2|txt)$/;
const PREFIX = '/assets/';

const CONTENT_TYPES: Record<string, string> = {
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  woff2: 'font/woff2',
  txt: 'text/plain; charset=utf-8',
};

export function assetName(pathname: string): string | null {
  if (!pathname.startsWith(PREFIX)) return null;
  const name = pathname.slice(PREFIX.length);
  return ASSET_NAME.test(name) ? name : null;
}

export function serveAsset(req: IncomingMessage, res: ServerResponse, dir: string | undefined, name: string): void {
  const file = dir ? containedRealPath(dir, name, { mustExist: true }) : null;
  let body: Buffer | undefined;
  if (file) {
    try { body = fs.readFileSync(file); } catch { body = undefined; }
  }
  if (!body) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    return;
  }
  const headers = {
    'Content-Type': CONTENT_TYPES[name.slice(name.lastIndexOf('.') + 1)],
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache',
    ETag: `"${createHash('sha1').update(body).digest('base64url')}"`,
  };
  if (req.headers['if-none-match'] === headers.ETag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, headers);
  res.end(body);
}
