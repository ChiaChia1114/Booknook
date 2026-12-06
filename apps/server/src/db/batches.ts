/**
 * Deleting and clearing many rows a batch at a time.
 *
 * One statement that deletes (or changes) tens of thousands of rows – a drone's flights, an
 * organisation's notifications, the flights that refer to a mission – holds the event loop as long
 * as it runs (~25 µs a flight with what refers to it: over a second for a drone of a long history).
 * Here each batch of `BATCH_ROWS` rows is a statement of its own and the event loop gets turns in
 * between (see `pacer`): live telemetry, commands and others' requests go on meanwhile. Each batch
 * finds its rows through an index (the conditions given must be answered from one – see migration
 * 26), so it reads its own rows only, however many there are in all.
 */
import type { Db, Param } from './database';
import { pacer } from '../lib/slice';

/** Rows deleted or changed by one statement. */
export const BATCH_ROWS = 200;

/**
 * Deletes the rows of `table` that `where` keeps (with `args`), a batch at a time – what refers to
 * them going with each batch as the database's references say. Returns how many were deleted.
 */
export async function deleteInBatches(db: Db, table: string, where: string, args: readonly Param[] = [], batch = BATCH_ROWS): Promise<number> {
  const pace = pacer();
  let deleted = 0;
  for (;;) {
    const changes = db.run(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ${batch})`, ...args).changes;
    deleted += changes;
    if (changes < batch) return deleted;
    await pace();
  }
}

/** Rows whose reference was cleared by `clearInBatches` (by their id): to give it back (`restoreInBatches`). */
export interface Cleared {
  table: string;
  column: string;
  value: string;
  /** The table of what was referred to: given back only while it is still there. */
  parent?: string;
  ids: string[];
}

/**
 * Clears `column` (sets it to NULL) of the rows of `table` where it is `value` – and `where` keeps
 * (with `whereArgs`), when given – a batch at a time: what deleting the row it refers to would do at
 * once. Each batch also sets what `set` gives (with `setArgs`). Returns the rows cleared (`table` has
 * an `id` key) – none with `forget`, when they are not to be given back.
 */
export async function clearInBatches(
  db: Db,
  table: string,
  column: string,
  value: string,
  opts: { where?: string; whereArgs?: readonly Param[]; set?: string; setArgs?: readonly Param[]; parent?: string; forget?: boolean } = {},
  batch = BATCH_ROWS,
): Promise<Cleared> {
  const pace = pacer();
  const out: Cleared = { table, column, value, parent: opts.parent, ids: [] };
  for (;;) {
    const ids = db
      .all<{ id: string }>(`SELECT id FROM ${table} WHERE ${column} = ?${opts.where ? ` AND (${opts.where})` : ''} LIMIT ${batch}`, value, ...(opts.whereArgs ?? []))
      .map((r) => r.id);
    if (!ids.length) return out;
    // By their ids (`+` keeps an index on the column out of it: read through, it would take as long
    // as the rows that refer to the value are many).
    db.run(
      `UPDATE ${table} SET ${column} = NULL${opts.set ? `, ${opts.set}` : ''} WHERE id IN (${ids.map(() => '?').join(',')}) AND +${column} = ?`,
      ...(opts.setArgs ?? []),
      ...ids,
      value,
    );
    if (!opts.forget) out.ids.push(...ids);
    if (ids.length < batch) return out;
    await pace();
  }
}

/**
 * Gives the rows `clearInBatches` cleared their reference back (those still there without one), a
 * batch at a time – while what they referred to is still there, when its table is known.
 */
export async function restoreInBatches(db: Db, cleared: Cleared, batch = BATCH_ROWS): Promise<void> {
  const pace = pacer();
  const { table, column, value, parent } = cleared;
  for (let i = 0; i < cleared.ids.length; i += batch) {
    const part = cleared.ids.slice(i, i + batch);
    db.run(
      `UPDATE ${table} SET ${column} = ? WHERE id IN (${part.map(() => '?').join(',')}) AND +${column} IS NULL${parent ? ` AND EXISTS (SELECT 1 FROM ${parent} WHERE id = ?)` : ''}`,
      value,
      ...part,
      ...(parent ? [value] : []),
    );
    await pace();
  }
}
