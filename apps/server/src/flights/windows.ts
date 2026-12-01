/**
 * An organisation's flights of a period counted and paged a window at a time.
 *
 * Counting every flight of a period, or skipping thousands of them to reach a page, is work that
 * grows with the flights; done in one statement it holds the event loop as long (~20–35 ms per
 * 100,000 flights). Here the period is walked in windows of their start, the latest first – each
 * holding about `windows.size` flights, found in the index of the organisation's flights by start (only
 * the start read) – and each window counted (and, while the page is not full, paged) in a step of
 * its own (see `runSliced`). Every flight started at the same moment is in one window, so a
 * window's flights are next to each other in the order of the list (the latest first, and
 * whatever the flights started at the same moment are then ordered by).
 */
import type { Db } from '../db/database';
import type { Steps } from '../lib/slice';
import { FLIGHT_SELECT } from './flight-service';

/**
 * Flights per window (about: the flights started at its earliest moment are all in it) – a step of
 * ~2–3 ms. Tests make it small, to have many windows.
 */
export const windows = { size: 4000 };

/** A window: the condition on `f.started_at` and its arguments. */
interface StartWindow {
  sql: string;
  args: string[];
}

/** The windows of the organisation's flights started in [from, to] (null: unbounded), the latest first. */
export function* startWindows(db: Db, orgId: string, from: string | null, to: string | null, size = windows.size): Generator<StartWindow, void, void> {
  // The window's upper end: `to` (included) at first, then the earliest start of the window before (excluded).
  let hi = to;
  let hiIncluded = true;
  const upper = (col: string) => (hi === null ? '' : hiIncluded ? ` AND ${col} <= ?` : ` AND ${col} < ?`);
  for (;;) {
    const earliest = db.get<{ s: string }>(
      `SELECT started_at AS s FROM flights WHERE org_id = ?${from === null ? '' : ' AND started_at >= ?'}${upper('started_at')}
        ORDER BY started_at DESC LIMIT 1 OFFSET ${size - 1}`,
      orgId,
      ...(from === null ? [] : [from]),
      ...(hi === null ? [] : [hi]),
    );
    // From the start of its `size`-th latest flight (with every flight started at that moment) – or,
    // when fewer are left, from the start of the period.
    const lo = earliest ? earliest.s : from;
    yield { sql: `${lo === null ? '' : ' AND f.started_at >= ?'}${upper('f.started_at')}`, args: [...(lo === null ? [] : [lo]), ...(hi === null ? [] : [hi])] };
    if (!earliest) return;
    hi = earliest.s;
    hiIncluded = false;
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
 * The flights of `rowids` – in that order, those still there – read as `FLIGHT_SELECT` reads them
 * (with their rowid as `rid`), each made into `make(row)`: `ROWS_PER_STEP` a step.
 */
export function* flightsByRowid<T>(db: Db, rowids: readonly number[], make: (row: any) => T): Steps<T[]> {
  const out: T[] = [];
  for (let i = 0; i < rowids.length; i += ROWS_PER_STEP) {
    const part = rowids.slice(i, i + ROWS_PER_STEP);
    const rows = new Map(
      db.all<any>(`${FLIGHT_SELECT.replace('SELECT f.*', 'SELECT f.rowid AS rid, f.*')} WHERE f.rowid IN (${part.map(() => '?').join(',')})`, ...part).map((r) => [r.rid as number, r]),
    );
    for (const id of part) {
      const r = rows.get(id);
      if (r) out.push(make(r));
    }
    yield;
  }
  return out;
}
