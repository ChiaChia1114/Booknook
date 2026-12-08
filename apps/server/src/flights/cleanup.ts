import type { Db } from '../db/database';
import { deleteInBatches } from '../db/batches';
import { pacer } from '../lib/slice';

/** Who owns the data being deleted: one drone (its flights), or a whole organisation. */
export type DeletionScope = { droneId: string } | { orgId: string };

/**
 * Files on disk that go with what is deleted: the flight logs and payload images of its
 * flights (and, for an organisation, its firmware packages). Read before the rows are deleted
 * – the files are removed afterwards. (Its flights deleted a batch at a time first – see
 * `deleteFlightsInBatches` – these are those of the flights added meanwhile, if any.)
 */
export function storedFilesOf(db: Db, scope: DeletionScope): string[] {
  const rows =
    'droneId' in scope
      ? [
          ...db.all<{ p: string }>('SELECT ff.storage_path AS p FROM flight_files ff JOIN flights f ON f.id = ff.flight_id WHERE f.drone_id = ?', scope.droneId),
          ...db.all<{ p: string }>('SELECT pi.storage_path AS p FROM payload_images pi JOIN flights f ON f.id = pi.flight_id WHERE f.drone_id = ?', scope.droneId),
        ]
      : [
          ...db.all<{ p: string }>('SELECT storage_path AS p FROM flight_files WHERE org_id = ?', scope.orgId),
          ...db.all<{ p: string }>('SELECT storage_path AS p FROM payload_images WHERE org_id = ?', scope.orgId),
          ...db.all<{ p: string }>('SELECT storage_path AS p FROM firmware_packages WHERE org_id = ?', scope.orgId),
        ];
  return rows.map((r) => r.p);
}

/**
 * Drones whose live flight is still being recorded: in the air, or with a link lost moments ago
 * (the flight closes after the link-loss grace period), or flying when the server restarted.
 */
export function dronesInFlight(db: Db, scope: DeletionScope): string[] {
  const rows =
    'droneId' in scope
      ? db.all<{ name: string }>(
          "SELECT DISTINCT d.name FROM flights f JOIN drones d ON d.id = f.drone_id WHERE f.drone_id = ? AND f.status = 'in_progress' AND f.source = 'live'",
          scope.droneId,
        )
      : db.all<{ name: string }>(
          "SELECT DISTINCT d.name FROM flights f JOIN drones d ON d.id = f.drone_id WHERE f.org_id = ? AND f.status = 'in_progress' AND f.source = 'live' ORDER BY d.name",
          scope.orgId,
        );
  return rows.map((r) => r.name);
}

/** Rows deleted at a time by `clearFlightRows`. */
const CLEAR_BATCH = 1000;
/** Flights deleted at a time by `deleteFlightsInBatches` (~20 µs each, with what refers to them), and cleared at a time by `clearFlightRows`. */
export const FLIGHT_BATCH = 100;

/**
 * Deletes the samples, events and payload records of flights a thousand rows at a time (of a
 * hundred flights at a time), the event loop getting turns in between. Deleting a long flight – or
 * a drone or an organisation with many – then leaves the flight rows alone to the cascade, which is
 * quick: a large delete in one statement would stall every other request meanwhile.
 */
export async function clearFlightRows(db: Db, flightIds: string[]): Promise<void> {
  const pace = pacer();
  for (let i = 0; i < flightIds.length; i += FLIGHT_BATCH) {
    const part = flightIds.slice(i, i + FLIGHT_BATCH);
    const marks = part.map(() => '?').join(',');
    for (const table of ['flight_samples', 'flight_events', 'payload_records'] as const) {
      // A statement that deleted fewer than it may has deleted all there was.
      while (db.run(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE flight_id IN (${marks}) LIMIT ${CLEAR_BATCH})`, ...part).changes >= CLEAR_BATCH) await pace();
    }
    await pace();
  }
}

/**
 * Deletes the flights of a drone or an organisation a hundred at a time: the samples, events and
 * payload records of a batch first (see `clearFlightRows`), then its flights – their analyses, files
 * and images going with them – then their files on disk; the event loop gets turns in between, so a
 * drone or an organisation of a long history never holds up the server. Flights still being recorded
 * live are left (see `dronesInFlight`). Returns how many were deleted.
 */
export async function deleteFlightsInBatches(db: Db, storage: { remove(path: string): void }, scope: DeletionScope): Promise<number> {
  const pace = pacer();
  const [column, key] = 'droneId' in scope ? ['drone_id', scope.droneId] : ['org_id', scope.orgId];
  const kept = `${column} = ? AND NOT (status = 'in_progress' AND source = 'live')`;
  let deleted = 0;
  for (;;) {
    const ids = db.all<{ id: string }>(`SELECT id FROM flights WHERE ${kept} LIMIT ${FLIGHT_BATCH}`, key).map((r) => r.id);
    if (!ids.length) return deleted;
    await clearFlightRows(db, ids);
    // The batch's files – read in the turn its flights are deleted in.
    const marks = ids.map(() => '?').join(',');
    const files = [
      ...db.all<{ p: string }>(`SELECT storage_path AS p FROM flight_files WHERE flight_id IN (${marks})`, ...ids),
      ...db.all<{ p: string }>(`SELECT storage_path AS p FROM payload_images WHERE flight_id IN (${marks})`, ...ids),
    ];
    // By their ids (`+` keeps the drone's or organisation's index out of it: read through, it would
    // take as long as their flights are many). None may be left – deleted meanwhile by another: the
    // next batch is read all the same.
    deleted += db.run(`DELETE FROM flights WHERE id IN (${marks}) AND +${kept}`, ...ids, key).changes;
    for (const f of files) storage.remove(f.p);
    await pace();
  }
}

/**
 * The tables of an organisation that can be large, deleted a batch at a time before the organisation
 * itself (each found by an index leading with `org_id` – see migration 26): those that refer to the
 * others first, so that deleting those finds nothing left to clear or delete. (Its flights go first –
 * see deleteFlightsInBatches – and its webhook deliveries by their webhook.)
 */
export const ORG_TABLES_IN_BATCHES = [
  'notifications',
  'audit_log',
  'authorizations',
  'schedules',
  'swarm_operations',
  'maintenance_records',
  'maintenance_tasks',
  'firmware_updates',
  'airspace_zones',
  'missions',
  'drones',
  'fleets',
] as const;

/**
 * Deletes what an organisation has that can be large, a batch at a time with the event loop getting
 * turns in between: its flights (see `deleteFlightsInBatches`), its webhook deliveries, then the
 * tables of `ORG_TABLES_IN_BATCHES` – the organisation itself then quick to delete (by the caller,
 * with the files of what was added meanwhile: see `storedFilesOf`).
 */
export async function clearOrganisationInBatches(db: Db, storage: { remove(path: string): void }, orgId: string): Promise<void> {
  await deleteFlightsInBatches(db, storage, { orgId });
  for (const { id } of db.all<{ id: string }>('SELECT id FROM webhooks WHERE org_id = ?', orgId)) {
    await deleteInBatches(db, 'webhook_deliveries', 'webhook_id = ?', [id]);
  }
  for (const table of ORG_TABLES_IN_BATCHES) await deleteInBatches(db, table, 'org_id = ?', [orgId]);
}
