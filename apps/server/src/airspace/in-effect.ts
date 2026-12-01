/**
 * The authorisations in effect at some time of a period, found without reading the ended ones.
 *
 * An authorisation spans at most `MAX_AUTH_SPAN_MS` (the API refuses longer windows – see
 * airspace-routes `window` – and has from the start), so one in effect at some time of [from, to]
 * ends between `from` and `to` + that span. They are found in the index of their end (globally
 * `authorizations_ending`, an organisation's `authorizations_org_open`) – however many ended before
 * the period, none of them is read – a window of the index at a time, each a step (see
 * `runSliced`): only their keys, sorted then in the order of their start (then end, then rowid) as
 * before. Their rows are read one by one afterwards (`inEffectRow`), each as it still is.
 */
import type { Db, SqlValue } from '../db/database';
import { sortByCmpSteps, type Steps } from '../lib/slice';

/** The longest an authorisation spans (ms): 7 days. */
export const MAX_AUTH_SPAN_MS = 7 * 86_400_000;

/** Index entries per window (a step of a millisecond or two). */
export const inEffectWindows = { size: 500 };

/** The key of an authorisation found in effect: read as it still is with `inEffectRow`. */
export interface InEffectKey {
  rid: number;
  start_at: string;
  end_at: string;
}

const byStart = (a: InEffectKey, b: InEffectKey): number => (a.start_at < b.start_at ? -1 : a.start_at > b.start_at ? 1 : a.end_at < b.end_at ? -1 : a.end_at > b.end_at ? 1 : a.rid - b.rid);

/**
 * The keys of the authorisations with `status` in effect at some time of [from, to] (`start_at` up
 * to `to`, `end_at` from `from`) – of the organisation when `orgId` is given – that `where` (on
 * `a`) keeps: in the order of their start, then end, then rowid.
 */
export function* inEffectSteps(db: Db, q: { status: string; from: string; to: string; orgId?: string; where?: string; args?: readonly SqlValue[] }): Steps<InEffectKey[]> {
  const keys: InEffectKey[] = [];
  const last = new Date(Date.parse(q.to) + MAX_AUTH_SPAN_MS).toISOString();
  const org = q.orgId ? 'org_id = ? AND ' : '';
  const orgArgs = q.orgId ? [q.orgId] : [];
  let lo = q.from;
  let loIn = true;
  for (;;) {
    // The end of the window: that of the `size`-th from `lo` (with every one ending then) – or the latest that can be in effect.
    const edge = db.get<{ e: string }>(
      `SELECT end_at AS e FROM authorizations WHERE ${org}status = ? AND end_at ${loIn ? '>=' : '>'} ? AND end_at <= ? ORDER BY end_at LIMIT 1 OFFSET ${inEffectWindows.size - 1}`,
      ...orgArgs,
      q.status,
      lo,
      last,
    );
    const hi = edge ? edge.e : last;
    for (const k of db.all<InEffectKey>(
      `SELECT a.rowid AS rid, a.start_at, a.end_at FROM authorizations a
        WHERE ${q.orgId ? 'a.org_id = ? AND ' : ''}a.status = ? AND a.end_at ${loIn ? '>=' : '>'} ? AND a.end_at <= ? AND a.start_at <= ?${q.where ?? ''}`,
      ...orgArgs,
      q.status,
      lo,
      hi,
      q.to,
      ...(q.args ?? []),
    ))
      keys.push(k);
    yield;
    if (!edge) break;
    lo = edge.e;
    loIn = false;
  }
  return yield* sortByCmpSteps(keys, byStart);
}

/**
 * The row of an authorisation found in effect (`select` from `authorizations a` and `join`), as it
 * still is – null when it is gone, or no longer what was found (its status changed, or its rowid
 * went to another authorisation meanwhile).
 */
export function inEffectRow<R>(db: Db, key: InEffectKey, status: string, select: string, join = ''): R | null {
  return db.get<R>(`SELECT ${select} FROM authorizations a${join} WHERE a.rowid = ? AND a.status = ? AND a.start_at = ? AND a.end_at = ?`, key.rid, status, key.start_at, key.end_at) ?? null;
}
