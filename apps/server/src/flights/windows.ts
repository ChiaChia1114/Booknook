/**
 * An organisation's flights of a period counted, paged and read a window at a time.
 *
 * Counting every flight of a period, skipping thousands of them to reach a page, or looking for
 * the few a filter keeps (one drone's, one pilot's, an idle fleet's) is work that grows with the
 * flights of the period; done in one statement it holds the event loop as long (~20–35 ms per
 * 100,000 flights to count them, ~150 ms to look through them). Here the period is walked in
 * windows of their start – each holding about `windows.size` flights (`ROWS_WINDOW` when rows are
 * read), found in the index of the organisation's flights by start (only the start read) – and
 * each window counted, paged or read in a step of its own (see `runSliced`). Every flight started
 * at the same moment is in one window, so a window's flights are next to each other in the order of
 * their start (and whatever the flights started at the same moment are then ordered by).
 */
import type { Db } from '../db/database';
import type { Steps } from '../lib/slice';
import { FLIGHT_SELECT } from './flight-service';

/**
 * Flights per window when they are counted (about: the flights started at its earliest moment are
 * all in it) – a step of ~2–3 ms. Tests make it small, to have many windows.
 */
export const windows = { size: 4000, rows: 400 };

/** A window: the condition on `f.started_at` and its arguments. */
export interface StartWindow {
  sql: string;
  args: string[];
}

/**
 * The windows of the organisation's flights started in [from, to] (null: unbounded), the latest
 * first (`desc`) or the earliest first (`asc`).
 */
export function* startWindows(db: Db, orgId: string, from: string | null, to: string | null, size = windows.size, dir: 'asc' | 'desc' = 'desc'): Generator<StartWindow, void, void> {
  /** The flights started from `lo` to `hi` (null: unbounded; each included or not), on `col`. */
  const between = (col: string, lo: string | null, loIn: boolean, hi: string | null, hiIn: boolean): StartWindow => ({
    sql: `${lo === null ? '' : loIn ? ` AND ${col} >= ?` : ` AND ${col} > ?`}${hi === null ? '' : hiIn ? ` AND ${col} <= ?` : ` AND ${col} < ?`}`,
    args: [...(lo === null ? [] : [lo]), ...(hi === null ? [] : [hi])],
  });
  // What is left of the period: past each window, its end is excluded – its earliest start going
  // back (desc), its latest going forward (asc).
  let lo = from;
  let hi = to;
  let loIn = true;
  let hiIn = true;
  for (;;) {
    // The start of the `size`-th flight from where the window begins: the window ends there, with
    // every flight started at that moment.
    const left = between('started_at', lo, loIn, hi, hiIn);
    const edge = db.get<{ s: string }>(`SELECT started_at AS s FROM flights WHERE org_id = ?${left.sql} ORDER BY started_at ${dir === 'desc' ? 'DESC' : 'ASC'} LIMIT 1 OFFSET ${size - 1}`, orgId, ...left.args);
    if (!edge) {
      // Fewer are left: the rest of the period.
      yield between('f.started_at', lo, loIn, hi, hiIn);
      return;
    }
    if (dir === 'desc') {
      yield between('f.started_at', edge.s, true, hi, hiIn);
      hi = edge.s;
      hiIn = false;
    } else {
      yield between('f.started_at', lo, loIn, edge.s, true);
      lo = edge.s;
      loIn = false;
    }
  }
}

/**
 * The organisation's flights started in [from, to] that `where` keeps – `select`ed from `flights f`
 * (and what `join` adds), in `order` (that of their start: `dir`) – read a window of their start at
 * a time: however few of them `where` keeps, a step reads at most a window of the index (and its
 * rows). `null` between two windows: a step.
 */
export function* flightsInWindows<R>(
  db: Db,
  q: {
    orgId: string;
    from: string | null;
    to: string | null;
    dir: 'asc' | 'desc';
    select: string;
    join?: string;
    where?: string;
    args?: readonly (string | number)[];
    order: string;
    size?: number;
  },
): Generator<R | null, void, void> {
  for (const w of startWindows(db, q.orgId, q.from, q.to, q.size ?? windows.rows, q.dir)) {
    yield* db.all<R>(`SELECT ${q.select} FROM flights f${q.join ?? ''} WHERE f.org_id = ?${w.sql}${q.where ?? ''} ORDER BY ${q.order}`, q.orgId, ...w.args, ...(q.args ?? []));
    yield null;
  }
}

export interface PeriodPage<S> {
  /** The sums over every flight of the period that `where` keeps. */
  sums: S;
  /** The page: the rowids of `limit` flights after `offset` – of those `pageWhere` keeps as well – in `order`. */
  rowids: number[];
}

/**
 * Sums (`sums`: aggregates of counts over `flights f`) every flight of the organisation started in
 * [from, to] that `where` keeps, and pages those that `pageWhere` keeps as well – how many in a
 * window being `pageCount` of its sums – a window a step.
 */
export function* periodPageSteps<S extends Record<string, number>>(
  db: Db,
  q: {
    orgId: string;
    from: string | null;
    to: string | null;
    /** Further conditions on the flights (each ` AND …`) and their arguments. */
    where: string;
    args: readonly (string | number)[];
    /** Aggregate columns (counts) named as the keys of S. */
    sums: string;
    keys: readonly (keyof S & string)[];
    /** Further conditions of the page (no arguments), and how many of a window's flights they keep. */
    pageWhere?: string;
    pageCount?: (s: S) => number;
    /** The order of the list (the latest first): `f.started_at DESC, …`. */
    order: string;
    offset: number;
    limit: number;
  },
): Steps<PeriodPage<S>> {
  const sums = Object.fromEntries(q.keys.map((k) => [k, 0])) as S;
  const rowids: number[] = [];
  let skip = q.offset;
  let need = q.limit;
  for (const w of startWindows(db, q.orgId, q.from, q.to)) {
    const s = db.get<Record<string, number | null>>(`SELECT ${q.sums} FROM flights f WHERE f.org_id = ?${w.sql}${q.where}`, q.orgId, ...w.args, ...q.args)!;
    const inWindow = Object.fromEntries(q.keys.map((k) => [k, s[k] ?? 0])) as S;
    for (const k of q.keys) (sums as Record<string, number>)[k] = sums[k] + inWindow[k];
    if (need > 0) {
      const n = q.pageCount ? q.pageCount(inWindow) : inWindow[q.keys[0]!];
      if (skip >= n) skip -= n;
      else {
        const rows = db.all<{ rid: number }>(
          `SELECT f.rowid AS rid FROM flights f WHERE f.org_id = ?${w.sql}${q.where}${q.pageWhere ?? ''} ORDER BY ${q.order} LIMIT ? OFFSET ?`,
          q.orgId,
          ...w.args,
          ...q.args,
          need,
          skip,
        );
        for (const r of rows) rowids.push(r.rid);
        need -= rows.length;
        skip = 0;
      }
    }
    yield;
  }
  return { sums, rowids };
}

/** Flights read per step by `flightsByRowid`. */
const ROWS_PER_STEP = 200;

/**
 * The organisation's flights of `rowids` – in that order, those still there – read as
 * `FLIGHT_SELECT` reads them (with their rowid as `rid`), each made into `make(row)`:
 * `ROWS_PER_STEP` a step. Only those still of the lookup that found them – the organisation's,
 * started in [from, to], kept by `where`: a flight deleted after its rowid was found can have left
 * the rowid to another flight (of another drone, pilot, period – or organisation). (`NOT INDEXED`:
 * the rows are the rowids' – checked, not looked for through an index of the conditions.)
 */
export function* flightsByRowid<T>(
  db: Db,
  orgId: string,
  rowids: readonly number[],
  make: (row: any) => T,
  lookup: { from?: string | null; to?: string | null; where?: string; args?: readonly (string | number)[] } = {},
): Steps<T[]> {
  const out: T[] = [];
  const period = `${lookup.from ? ' AND f.started_at >= ?' : ''}${lookup.to ? ' AND f.started_at <= ?' : ''}`;
  const periodArgs = [...(lookup.from ? [lookup.from] : []), ...(lookup.to ? [lookup.to] : [])];
  const select = FLIGHT_SELECT.replace('SELECT f.*', 'SELECT f.rowid AS rid, f.*').replace('FROM flights f ', 'FROM flights f NOT INDEXED ');
  for (let i = 0; i < rowids.length; i += ROWS_PER_STEP) {
    const part = rowids.slice(i, i + ROWS_PER_STEP);
    const rows = new Map(
      db
        .all<any>(`${select} WHERE f.rowid IN (${part.map(() => '?').join(',')}) AND f.org_id = ?${period}${lookup.where ?? ''}`, ...part, orgId, ...periodArgs, ...(lookup.args ?? []))
        .map((r) => [r.rid as number, r]),
    );
    for (const id of part) {
      const r = rows.get(id);
      if (r) out.push(make(r));
    }
    yield;
  }
  return out;
}
