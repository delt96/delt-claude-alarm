import crypto from 'node:crypto';
import type http from 'node:http';
import { isIPv4 } from 'node:net';

export const SESSION_COOKIE = 'ca_session';
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

export type RequestLike = { headers: http.IncomingHttpHeaders; url?: string; method?: string };

export function safeEqual(a: string | null | undefined, b: string): boolean {
  if (typeof a !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function dashboardCookieValue(token: string): string {
  return crypto.createHmac('sha256', token).update('claude-alarm-dashboard').digest('hex');
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const raw = part.slice(i + 1).trim();
    let value = raw;
    try { value = decodeURIComponent(raw); } catch {}
    out[part.slice(0, i).trim()] = value;
  }
  return out;
}

export function sessionCookieHeader(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${dashboardCookieValue(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE}${secure ? '; Secure' : ''}`;
}

export function isAuthorized(req: RequestLike, token: string, allowQueryToken: boolean): boolean {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ') && safeEqual(auth.slice(7), token)) return true;
  if (safeEqual(parseCookies(req.headers.cookie)[SESSION_COOKIE], dashboardCookieValue(token))) return true;
  if (allowQueryToken) {
    const q = new URL(req.url ?? '/', 'http://hub').searchParams.get('token');
    if (safeEqual(q, token)) return true;
  }
  return false;
}

export function isCookieOnlyAuth(req: RequestLike, token: string | undefined): boolean {
  if (!token || req.headers.authorization !== undefined) return false;
  if (new URL(req.url ?? '/', 'http://hub').searchParams.has('token')) return false;
  return safeEqual(parseCookies(req.headers.cookie)[SESSION_COOKIE], dashboardCookieValue(token));
}

const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'cf-connecting-ip'];

// A tunnel or proxy on this PC also connects from 127.0.0.1, so the socket address alone does not mean the person is here.
export function isDirectLoopback(req: RequestLike): boolean {
  if (PROXY_HEADERS.some((name) => req.headers[name] !== undefined)) return false;
  const name = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
  return name === 'localhost' || name === '[::1]' || (isIPv4(name) && name.startsWith('127.'));
}

export function isCrossOrigin(req: RequestLike): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    return true;
  }
}

export function isJsonRequest(req: RequestLike): boolean {
  return String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json');
}

// The one POST that is not JSON. Another site cannot send this type without a preflight, so the JSON rule still holds.
export function isPhotoUpload(req: RequestLike, pathname: string): boolean {
  return req.method === 'POST' && pathname === '/api/flows/photos'
    && String(req.headers['content-type'] ?? '').toLowerCase() === 'application/octet-stream';
}

export function isSecureRequest(req: RequestLike): boolean {
  return req.headers['x-forwarded-proto'] === 'https';
}
