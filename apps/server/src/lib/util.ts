import { randomUUID } from 'node:crypto';
import { badRequest } from './errors';
import { zonedDayKey } from '@athena-sky/shared';

export const uuid = (): string => randomUUID();

/**
 * Text compared as SQLite compares it (BINARY: the bytes of its UTF-8 – the order of the code
 * points), without making the bytes: UTF-16 code units compare so, except the surrogates (of the
 * code points beyond U+FFFF), which are moved past U+E000–U+FFFF.
 */
export function binaryCompare(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) {
      const kx = x >= 0xe000 ? x - 0x800 : x >= 0xd800 ? x + 0x2000 : x;
      const ky = y >= 0xe000 ? y - 0x800 : y >= 0xd800 ? y + 0x2000 : y;
      return kx - ky;
    }
  }
  return a.length - b.length;
}

export const nowIso = (): string => new Date().toISOString();

/** Gives the event loop a turn (between the long steps of a request: other requests go on). */
export const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function isoOrNull(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

/** Parses an ISO date string (query/body input) or throws 400. */
export function parseDate(v: unknown, field: string): Date {
  if (typeof v !== 'string' || !v) throw badRequest(`${field} is required`);
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw badRequest(`${field} must be an ISO-8601 date`);
  return d;
}

/**
 * The first and last instants a period may start or end at: their ISO 8601 text – and the day they
 * fall on in any time zone (at most a day away) – has a four-digit year, so they order right as text.
 */
export const FIRST_TIME_MS = Date.parse('0000-01-02T00:00:00.000Z');
export const LAST_TIME_MS = Date.parse('9999-12-30T23:59:59.999Z');

export interface DateRange {
  from: Date;
  to: Date;
}

/**
 * The day (YYYY-MM-DD) of an instant in the IANA time zone `tz` (UTC when not given); an unknown
 * zone is refused (400) rather than silently counted in UTC.
 */
export function zonedDay(tz: string | undefined | null): (d: Date | number | string) => string {
  const zone = tz?.trim() || 'UTC';
  try {
    return zonedDayKey(zone);
  } catch {
    throw badRequest(`Unknown time zone "${zone.slice(0, 64)}"`);
  }
}

/**
 * Resolves an analytics date range (defaults to the last `defaultDays` days).
 * The span is capped (`maxDays`) so a request cannot make the server build huge series: `maxDays`
 * whole calendar days of the viewer (local midnight to the end of the last day) – a period that
 * passes the end of daylight saving time is an hour longer, which is still allowed.
 */
export function resolveRange(from: unknown, to: unknown, defaultDays = 30, maxDays = 3660): DateRange {
  // Times are compared as text (ISO 8601): only years 0000–9999 order right ('+010000-…' and
  // '-000001-…' sort before every other) – and a default start before the earliest date JavaScript
  // knows would be no date at all.
  const within = (d: Date, field: string): Date => {
    if (d.getTime() < FIRST_TIME_MS || d.getTime() > LAST_TIME_MS) throw badRequest(`${field} must be a date from 0000-01-02 to 9999-12-30`);
    return d;
  };
  const end = typeof to === 'string' && to ? within(parseDate(to, 'to'), 'to') : new Date();
  const start =
    typeof from === 'string' && from ? within(parseDate(from, 'from'), 'from') : new Date(Math.max(FIRST_TIME_MS, end.getTime() - defaultDays * 86_400_000));
  if (start.getTime() > end.getTime()) throw badRequest('from must be before to');
  if (end.getTime() - start.getTime() > maxDays * 86_400_000 + 3_600_000) throw badRequest(`The period cannot exceed ${maxDays} days`);
  return { from: start, to: end };
}

export function round(v: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Sanitises a user-supplied file name for Content-Disposition headers and storage metadata. */
export function safeFilename(name: string, fallback = 'file'): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[^\w.\- ()]+/g, '_').slice(0, 120).trim();
  return cleaned || fallback;
}

/** Scheme, host and port of an address (a feed's, an authority's) – without credentials, path or query, which may hold a key. */
export function feedOrigin(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.pathname === '/' && !u.search ? u.origin : `${u.origin}/…`;
  } catch {
    return null;
  }
}
