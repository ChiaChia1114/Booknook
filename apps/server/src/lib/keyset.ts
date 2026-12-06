/**
 * Deep pages of long lists – the audit trail, an organisation's authorisations – found a step at a
 * time. `LIMIT … OFFSET` in one statement walks every entry before the page (a million audit entries:
 * about a third of a second in one go); here the entries before it are passed over in the index the
 * list is read by, `SKIP_PER_STEP` entries a step (each from the index alone, about 1 ms), and the
 * page is read from where they end.
 */
import type { Db, Param } from '../db/database';
import type { Steps } from './slice';

/** Entries of an index passed over in one step on the way to a deep page. */
export const SKIP_PER_STEP = 10_000;

/** Where a page starts: after the entry of time `at` and rowid `rowid`. */
export interface After {
  at: string;
  rowid: number;
}

/**
 * A list in the order of an index: by `col` – a time – the latest first, those of the same time the
 * last written first (rowid). `from`: the table (its alias, the index it is read by); `where`: what
 * keeps the rows of the list, in columns of that index (with `args`).
 */
export interface IndexedList {
  from: string;
  col: string;
  rowid: string;
  where: string;
  args: readonly Param[];
}

/** The rows of `list` after `after` – a range of the index, the rowid deciding among those of the same time. */
export function afterWhere(list: Pick<IndexedList, 'col' | 'rowid'>, after: After | null): { sql: string; args: Param[] } {
  return after ? { sql: ` AND ${list.col} <= ? AND (${list.col} < ? OR ${list.rowid} < ?)`, args: [after.at, after.at, after.rowid] } : { sql: '', args: [] };
}

/**
 * Where the page at `offset` of `list` starts, the entries before it passed over `SKIP_PER_STEP` a
 * step: null – at the start; undefined – the list has no more than `offset` entries.
 */
export function* skipSteps(db: Db, list: IndexedList, offset: number): Steps<After | null | undefined> {
  let after: After | null = null;
  for (let left = offset; left > 0; ) {
    const n = Math.min(left, SKIP_PER_STEP);
    const from = afterWhere(list, after);
    const r = db.get<{ at: string; rid: number }>(
      `SELECT ${list.col} AS at, ${list.rowid} AS rid FROM ${list.from} WHERE ${list.where}${from.sql} ORDER BY ${list.col} DESC, ${list.rowid} DESC LIMIT 1 OFFSET ${n - 1}`,
      ...list.args,
      ...from.args,
    );
    if (!r) return undefined;
    after = { at: r.at, rowid: r.rid };
    left -= n;
    yield;
  }
  return after;
}
