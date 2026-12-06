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

/**
 * ISO 8601 as it is taken: a date (UTC), or a date and time – to the second, as JSON Schema's
 * `date-time` takes it in a request's body – with its time zone (Z, or an offset of hours – +08 – or
 * of hours and minutes) – never the server's local time.
 */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}(?::?\d{2})?))?$/i;

/**
 * The instants a time is taken as: of the years 0000 to 9999 in UTC – as `toISOString()` writes those
 * (four digits), they order as text as they do in time.
 */
export const FIRST_INSTANT_MS = Date.parse('0000-01-01T00:00:00.000Z');
export const LAST_INSTANT_MS = Date.parse('9999-12-31T23:59:59.999Z');

/**
 * The instant an ISO 8601 text gives (see ISO_TIME), as `toISOString()` writes it – null for any
 * other text, for a day or a time that does not exist (30 February is not rolled over to 2 March, nor
 * 24:00 to the next day), and for an instant beyond the years 0000–9999 in UTC
 * ('9999-12-31T23:00:00-14:00' is in the year 10000).
 */
export function isoInstant(v: unknown): string | null {
  const t = instantMs(v);
  return typeof t === 'number' ? new Date(t).toISOString() : null;
}

/** Why a text is no instant `isoInstant` takes (as it follows the text in a message) – null if it is one. */
export function instantProblem(v: unknown): string | null {
  const t = instantMs(v);
  if (typeof t === 'number') return null;
  return {
    format: 'is not an ISO 8601 date, or a date and time (to the second) with its time zone',
    zone: 'has a time zone beyond ±14:59',
    day: 'is not a day and time that exists',
    outside: 'is beyond the years 0000–9999 (UTC)',
  }[t];
}

/**
 * `isoInstant`'s instant in milliseconds – else why there is none: no ISO 8601 as it is taken
 * ('format'), a time zone beyond ±14:59 ('zone'), a day or a time that does not exist ('day'), an
 * existing day and time beyond the years it takes ('outside').
 */
function instantMs(v: unknown): number | 'format' | 'zone' | 'day' | 'outside' {
  if (typeof v !== 'string' || !ISO_TIME.test(v.trim())) return 'format';
  // The offset written as ±hh:mm, the form every reader takes.
  const text = v
    .trim()
    .toUpperCase()
    .replace(' ', 'T')
    .replace(/(T[\d:.]+)([+-])(\d{2}):?(\d{2})?$/, (_m, time: string, sign: string, h: string, min?: string) => `${time}${sign}${h}:${min ?? '00'}`);
  const offset = /[+-](\d{2}):(\d{2})$/.exec(text);
  if (offset && (Number(offset[1]) > 14 || Number(offset[2]) > 59)) return 'zone';
  const t = Date.parse(text);
  if (!Number.isFinite(t)) return 'day';
  const [y, mo, d] = text.slice(0, 10).split('-').map(Number);
  // (Set as they are: a year below 100 is not taken as one of the 1900s.)
  const day = new Date(0);
  day.setUTCFullYear(y!, mo! - 1, d!);
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo! - 1 || day.getUTCDate() !== d) return 'day';
  const time = /T(\d{2}):(\d{2}):(\d{2})/.exec(text);
  if (time && (Number(time[1]) > 23 || Number(time[2]) > 59 || Number(time[3]) > 59)) return 'day';
  return t < FIRST_INSTANT_MS || t > LAST_INSTANT_MS ? 'outside' : t;
}

/**
 * The instant of a time an earlier release stored as it was sent – checked then as JSON Schema's
 * `date-time` only, which also takes a leap second (23:59:60 – the second after 23:59:59, as UTC
 * counts it here), offsets of up to ±23:59 and any number of decimals – in ms; null if it cannot be
 * read at all (no day or time that exists). A text `isoInstant` takes is read as it reads it.
 */
export function storedInstantMs(v: string): number | null {
  const iso = isoInstant(v);
  if (iso !== null) return Date.parse(iso);
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}(?::?\d{2})?)?\s*$/i.exec(v);
  if (!m) {
    // e.g. '+010000-01-01T13:00:00.000Z', as `toISOString()` writes an instant beyond the year 9999.
    const t = /^[+-]\d{6}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v.trim()) ? Date.parse(v.trim()) : NaN;
    return Number.isFinite(t) ? t : null;
  }
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  if (h > 23 || mi > 59 || sec > 60) return null;
  const at = new Date(0);
  at.setUTCFullYear(y, mo - 1, d);
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d) return null;
  at.setUTCHours(h, mi, Math.min(sec, 59), Math.floor(Number(`0.${m[7] ?? '0'}`) * 1000));
  const zone = (m[8] ?? 'Z').toUpperCase();
  const offset = /^([+-])(\d{2}):?(\d{2})?$/.exec(zone);
  if (offset && (Number(offset[2]) > 23 || Number(offset[3] ?? 0) > 59)) return null;
  const offsetMin = offset ? (offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3] ?? 0)) : 0;
  return at.getTime() + (sec === 60 ? 1000 : 0) - offsetMin * 60_000;
}

/**
 * `storedInstantMs` as `toISOString()` writes it – within the years 0000 to 9999 (an instant beyond
 * them is the first or last of them: the same for anything that compares with now); null if the
 * time cannot be read at all.
 */
export function storedIso(v: string): string | null {
  const t = storedInstantMs(v);
  return t === null ? null : new Date(Math.min(LAST_INSTANT_MS, Math.max(FIRST_INSTANT_MS, t))).toISOString();
}

/**
 * Parses an ISO 8601 date or date and time (query/body input – see `isoInstant`) or throws 400. One
 * beyond the years 0000–9999 in UTC – a time zone's offset taking it there, or a year of more digits
 * ('+010000-…', '-000001-…': as JavaScript writes those) – is refused as such (`outOfYears`).
 */
export function parseDate(v: unknown, field: string, outOfYears = `${field} must be a date of the years 0000 to 9999 (UTC)`): Date {
  if (typeof v !== 'string' || !v) throw badRequest(`${field} is required`);
  const t = instantMs(v);
  if (t === 'outside') throw badRequest(outOfYears);
  if (typeof t !== 'number') {
    const year = /^\s*([+-]\d{6})-/.exec(v);
    if (year && (Number(year[1]) < 0 || Number(year[1]) > 9999)) throw badRequest(outOfYears);
    throw badRequest(`${field} must be an ISO 8601 date, or a date and time (to the second) with its time zone – one that exists`);
  }
  return new Date(t);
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
  const within = (v: string, field: string): Date => {
    const outside = `${field} must be a date from 0000-01-02 to 9999-12-30`;
    const d = parseDate(v, field, outside);
    if (d.getTime() < FIRST_TIME_MS || d.getTime() > LAST_TIME_MS) throw badRequest(outside);
    return d;
  };
  const end = typeof to === 'string' && to ? within(to, 'to') : new Date();
  const start = typeof from === 'string' && from ? within(from, 'from') : new Date(Math.max(FIRST_TIME_MS, end.getTime() - defaultDays * 86_400_000));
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
