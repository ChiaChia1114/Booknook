/**
 * What can be large is deleted a batch at a time (db/batches.ts, flights/cleanup.ts, migration 26):
 * a drone or an organisation with its flights, a mission flown many times, a webhook with its
 * deliveries, the notifications and webhook deliveries kept long enough. Each statement deletes or
 * changes a few hundred rows, found through an index – by their ids where it has them – and the
 * event loop gets turns in between; the outcome is the one the database's own references would give
 * at once. A drone's airspace authorisations stay its own when it is deleted: never ones for the
 * whole organisation.
 */
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { destinationPoint, normalizePlan, type Telemetry } from '@athena-sky/shared';
import { Db, type Param } from '../src/db/database';
import { BATCH_ROWS, clearInBatches, deleteInBatches, restoreInBatches } from '../src/db/batches';
import { FLIGHT_BATCH } from '../src/flights/cleanup';
import { runComplianceAsync } from '../src/flights/flight-service';
import { api, blockedWhile, multipart, signup, startServer, waitFor, type Session, type TestServer } from './helpers';

const HOME = { lat: 25.0732, lon: 121.5355 };
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const PLAN = JSON.stringify(normalizePlan({}));
/** An authorisation's volume far from every flight here (as SQL text). */
const FAR = `'${JSON.stringify({ kind: 'cylinder', center: { lat: -40, lon: -100 }, radiusM: 50 })}'`;
/** The longest the server's thread may work without a turn of its event loop while something large is deleted (ms, CPU time). */
const BLOCK_MS = 50;

interface Seen {
  sql: string;
  args: Param[];
  /** Rows the statement changed (`run`). */
  changes?: number;
}

/** The code that deletes (or clears) in batches: the statements of interest come from there. */
const DELETION = /[\\/]src[\\/](db[\\/]batches|flights[\\/]cleanup|routes[\\/](drone|org|mission|integration)-routes|realtime[\\/]notifications|integrations[\\/]webhooks)\.ts/;

/**
 * Watches the statements run through `db` until `stop` – those whose caller is in `from` (when given)
 * – with their arguments and the rows they changed; `before` runs before each one (statements it
 * runs itself are not watched).
 */
function watch(db: Db, opts: { from?: RegExp; before?: (sql: string, args: Param[]) => void } = {}) {
  const seen: Seen[] = [];
  let inside = false;
  for (const k of ['run', 'all', 'get'] as const) {
    const orig = Db.prototype[k] as (this: Db, sql: string, ...args: Param[]) => unknown;
    (db as unknown as Record<string, unknown>)[k] = (sql: string, ...args: Param[]) => {
      if (inside) return orig.call(db, sql, ...args);
      inside = true;
      try {
        opts.before?.(sql, args);
      } finally {
        inside = false;
      }
      const out = orig.call(db, sql, ...args);
      if (!opts.from || opts.from.test(new Error().stack ?? '')) seen.push({ sql, args, ...(k === 'run' ? { changes: (out as { changes: number }).changes } : {}) });
      return out;
    };
  }
  return {
    seen,
    stop: () => {
      for (const k of ['run', 'all', 'get']) Reflect.deleteProperty(db, k);
    },
  };
}

/**
 * What in the statements' query plans reads through a table, or – for one given the ids of its rows
 * (`… WHERE id IN (…)`) – finds them otherwise than by their key.
 */
function planProblems(db: Db, seen: Seen[]): string[] {
  const problems: string[] = [];
  const done = new Set<string>();
  for (const { sql, args } of seen) {
    if (done.has(sql)) continue;
    done.add(sql);
    const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((r) => r.detail);
    const short = sql.replace(/\(\?(,\?)*\)/g, '(…)').replace(/\s+/g, ' ');
    for (const line of plan) if (/^SCAN (?!CONSTANT ROW)/.test(line)) problems.push(`${line} – ${short}`);
    const byIds = /^(?:DELETE FROM|UPDATE) (\w+) .*\bWHERE id IN \(/s.exec(sql);
    if (byIds && !plan.some((l) => l.startsWith(`SEARCH ${byIds[1]} USING INDEX sqlite_autoindex_${byIds[1]}_1 (id=?)`))) problems.push(`not by its key: ${plan.join(' | ')} – ${short}`);
  }
  return problems;
}

let s: TestServer;
let owner: Session;
let o: string;

beforeAll(async () => {
  s = await startServer();
  owner = await signup(s.app, { name: 'Dana Delete' });
  o = `/api/v2/organisations/${owner.orgId}`;
  // The webhook dispatcher's own pruning would run meanwhile: here it is asked for.
  (s.ctx.webhooks as unknown as { lastCleanup: number }).lastCleanup = Date.now() + 3_600_000;
});
afterAll(async () => {
  await s.close();
});

const count = (sql: string, ...args: Param[]) => s.ctx.db.get<{ n: number }>(sql, ...args)!.n;
/** How many of the rows of `table` whose `column` is one of `values` there are. */
const countIn = (table: string, column: string, values: string[]) => count(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`, JSON.stringify(values));
const addDrone = async (who: Session, name: string) => (await api(s.app, who)('POST', `/api/v2/organisations/${who.orgId}/drones`, { name, model: 'X4' })).json() as { id: string; linkKey: string };
const addPackage = (orgId: string) => {
  const id = randomUUID();
  const p = `firmware/${randomUUID()}`;
  writeFileSync(s.ctx.storage.abs(p), 'fw');
  s.ctx.db.run("INSERT INTO firmware_packages (id, org_id, version, filename, size, sha256, storage_path, notes, created_at) VALUES (?, ?, '1.0.0', 'fw.bin', 2, 'x', ?, '', ?)", id, orgId, p, iso(Date.now()));
  return { id, path: p };
};
const addMission = (orgId: string, name: string) => {
  const id = randomUUID();
  s.ctx.db.run('INSERT INTO missions (id, org_id, name, description, plan, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, orgId, name, '', PLAN, owner.userId, iso(Date.now()), iso(Date.now()));
  return id;
};

/**
 * Adds `n` flights of a drone, each with samples, an event and a payload record, a third analysed
 * – and with `files` a log file of every tenth and a payload image of every twentieth, on disk.
 * Returns their ids and the files.
 */
function addFlights(orgId: string, droneId: string, n: number, opts: { missionId?: string | null; samples?: number; files?: boolean } = {}) {
  const { db } = s.ctx;
  const ids: string[] = [];
  const files: string[] = [];
  const now = Date.now();
  db.tx(() => {
    for (let i = 0; i < n; i++) {
      const id = randomUUID();
      ids.push(id);
      const started = now - (i + 1) * 3_600_000;
      db.run(
        `INSERT INTO flights (id, org_id, drone_id, mission_id, source, status, started_at, ended_at, duration_s, distance_m, battery_start, battery_end, health_score, notes, created_at)
         VALUES (?, ?, ?, ?, 'upload', 'completed', ?, ?, 600, 3000, 100, 40, 85, '', ?)`,
        id,
        orgId,
        droneId,
        opts.missionId ?? null,
        iso(started),
        iso(started + 600_000),
        iso(started),
      );
      for (let t = 0; t < (opts.samples ?? 3); t++) db.run('INSERT INTO flight_samples (flight_id, t, lat, lon, alt_msl, alt_rel) VALUES (?, ?, 25, 121, 50, 40)', id, t * 1000);
      db.run("INSERT INTO flight_events (flight_id, t, level, message) VALUES (?, 0, 'info', 'x')", id);
      db.run("INSERT INTO payload_records (flight_id, t, kind, data) VALUES (?, 0, 'gas', '{}')", id);
      if (i % 3 === 0) db.run("INSERT INTO flight_analyses (flight_id, score, findings, metrics, computed_at) VALUES (?, 80, '[]', '{}', ?)", id, iso(started));
      if (opts.files && i % 10 === 0) {
        const p = `logs/${randomUUID()}`;
        writeFileSync(s.ctx.storage.abs(p), 'log');
        files.push(p);
        db.run("INSERT INTO flight_files (id, flight_id, org_id, kind, filename, size, sha256, storage_path, created_at) VALUES (?, ?, ?, 'ulog', 'f.ulg', 3, 'x', ?, ?)", randomUUID(), id, orgId, p, iso(started));
      }
      if (opts.files && i % 20 === 0) {
        const p = `payload/${randomUUID()}`;
        writeFileSync(s.ctx.storage.abs(p), 'img');
        files.push(p);
        db.run("INSERT INTO payload_images (id, flight_id, org_id, filename, storage_path, size, mime, created_at) VALUES (?, ?, ?, 'i.jpg', ?, 3, 'image/jpeg', ?)", randomUUID(), id, orgId, p, iso(started));
      }
    }
  });
  return { ids, files };
}

/** Adds rows that refer to a drone: notifications, authorisations (ended), operations flown, maintenance records, firmware updates. */
function addDroneRows(orgId: string, droneId: string, packageId: string, n: { notes: number; auths: number; schedules: number; records: number; updates: number }) {
  const { db } = s.ctx;
  const out = { notes: [] as string[], auths: [] as string[], schedules: [] as string[], records: [] as string[], updates: [] as string[] };
  const now = Date.now();
  db.tx(() => {
    for (let i = 0; i < n.notes; i++) {
      const id = randomUUID();
      out.notes.push(id);
      db.run("INSERT INTO notifications (id, org_id, created_at, level, category, code, drone_id, title, message) VALUES (?, ?, ?, 'warning', 'drone', 'x', ?, 't', 'm')", id, orgId, iso(now - i * 60_000), droneId);
    }
    for (let i = 0; i < n.auths; i++) {
      const id = randomUUID();
      out.auths.push(id);
      const start = now - 2 * DAY - i * 3_600_000;
      db.run(
        `INSERT INTO authorizations (id, org_id, reference, drone_id, requested_by, status, start_at, end_at, geometry, max_alt_m, created_at, approved_at) VALUES (?, ?, ?, ?, ?, 'approved', ?, ?, ${FAR}, 100, ?, ?)`,
        id,
        orgId,
        `ATH-${id.slice(0, 8)}`,
        droneId,
        owner.userId,
        iso(start),
        iso(start + 1_800_000),
        iso(start - DAY),
        iso(start - DAY),
      );
    }
    for (let i = 0; i < n.schedules; i++) {
      const id = randomUUID();
      out.schedules.push(id);
      db.run("INSERT INTO schedules (id, org_id, drone_id, planned_at, status, created_at) VALUES (?, ?, ?, ?, 'completed', ?)", id, orgId, droneId, iso(now - i * 3_600_000), iso(now - i * 3_600_000));
    }
    for (let i = 0; i < n.records; i++) {
      const id = randomUUID();
      out.records.push(id);
      db.run("INSERT INTO maintenance_records (id, org_id, drone_id, title, done_at, hours, flights, created_at) VALUES (?, ?, ?, 'Check', ?, 1, 1, ?)", id, orgId, droneId, iso(now - i * DAY), iso(now - i * DAY));
    }
    for (let i = 0; i < n.updates; i++) {
      const id = randomUUID();
      out.updates.push(id);
      db.run("INSERT INTO firmware_updates (id, org_id, drone_id, package_id, status, progress, created_at, updated_at) VALUES (?, ?, ?, ?, 'completed', 100, ?, ?)", id, orgId, droneId, packageId, iso(now - i * DAY), iso(now - i * DAY));
    }
  });
  return out;
}

/** A link of a drone (its key): the messages it receives and the code it is closed with. */
function link(key: string) {
  const ws = new WebSocket(`${s.wsBase}/api/v2/link`, { headers: { authorization: `Bearer ${key}` } });
  const messages: { type: string; message?: string }[] = [];
  ws.on('message', (m) => messages.push(JSON.parse(String(m))));
  const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
  return { ws, messages, closed };
}

describe('Batch helpers', () => {
  const make = () => {
    const db = new Db(':memory:');
    db.exec(`
      CREATE TABLE parents (id TEXT PRIMARY KEY);
      CREATE TABLE kids (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES parents(id) ON DELETE SET NULL, kind TEXT NOT NULL, label TEXT);
      CREATE INDEX kids_parent ON kids(parent_id);
      CREATE INDEX kids_kind ON kids(kind);
      INSERT INTO parents (id) VALUES ('p1'), ('p2');
    `);
    const add = (n: number, parent: string | null, kind: string) => {
      for (let i = 0; i < n; i++) db.run('INSERT INTO kids (id, parent_id, kind) VALUES (?, ?, ?)', randomUUID(), parent, kind);
    };
    return { db, add };
  };
  const statements = (seen: Seen[], prefix: string) => seen.filter((x) => x.sql.startsWith(prefix));

  it('deletes what the condition keeps, a batch of rows a statement', async () => {
    const { db, add } = make();
    add(450, null, 'a');
    add(30, null, 'b');
    const w = watch(db);
    expect(await deleteInBatches(db, 'kids', 'kind = ?', ['a'])).toBe(450);
    w.stop();
    expect(statements(w.seen, 'DELETE').map((x) => x.changes)).toEqual([BATCH_ROWS, BATCH_ROWS, 50]);
    expect(db.all<{ kind: string; n: number }>('SELECT kind, COUNT(*) AS n FROM kids GROUP BY kind')).toEqual([{ kind: 'b', n: 30 }]);
    // A last batch that is full is followed by one that finds nothing; none at all, one statement.
    add(400, null, 'c');
    const w2 = watch(db);
    expect(await deleteInBatches(db, 'kids', 'kind = ?', ['c'])).toBe(400);
    expect(await deleteInBatches(db, 'kids', 'kind = ?', ['none'])).toBe(0);
    w2.stop();
    expect(statements(w2.seen, 'DELETE').map((x) => x.changes)).toEqual([BATCH_ROWS, BATCH_ROWS, 0, 0]);
  });

  it('clears a reference a batch at a time – only where the condition keeps – and gives it back', async () => {
    const { db, add } = make();
    add(300, 'p1', 'a');
    add(150, 'p1', 'b');
    add(20, 'p2', 'a');
    const w = watch(db);
    const cleared = await clearInBatches(db, 'kids', 'parent_id', 'p1', { where: 'kind = ?', whereArgs: ['a'], set: 'label = ?', setArgs: ['was p1'], parent: 'parents' });
    w.stop();
    expect(statements(w.seen, 'UPDATE').map((x) => x.changes)).toEqual([BATCH_ROWS, 100]);
    expect(cleared.ids).toHaveLength(300);
    expect(new Set(cleared.ids)).toEqual(new Set(db.all<{ id: string }>("SELECT id FROM kids WHERE parent_id IS NULL AND label = 'was p1'").map((r) => r.id)));
    expect(db.all<{ parent_id: string; kind: string; n: number }>('SELECT parent_id, kind, COUNT(*) AS n FROM kids WHERE parent_id IS NOT NULL GROUP BY 1, 2 ORDER BY 1, 2')).toEqual([
      { parent_id: 'p1', kind: 'b', n: 150 },
      { parent_id: 'p2', kind: 'a', n: 20 },
    ]);
    // Given back to those still there without one: one pointed elsewhere meanwhile keeps that, one deleted is gone.
    const [moved, gone] = cleared.ids;
    db.run("UPDATE kids SET parent_id = 'p2' WHERE id = ?", moved!);
    db.run('DELETE FROM kids WHERE id = ?', gone!);
    await restoreInBatches(db, cleared);
    expect(count2(db, "SELECT COUNT(*) AS n FROM kids WHERE parent_id = 'p1'")).toBe(150 + 298);
    expect(db.get<{ parent_id: string }>('SELECT parent_id FROM kids WHERE id = ?', moved!)!.parent_id).toBe('p2');
    // `forget`: cleared all the same, nothing to give back.
    const forgotten = await clearInBatches(db, 'kids', 'parent_id', 'p2', { forget: true });
    expect(forgotten.ids).toEqual([]);
    expect(count2(db, "SELECT COUNT(*) AS n FROM kids WHERE parent_id = 'p2'")).toBe(0);
  });

  it('gives a reference back only while what it referred to is still there', async () => {
    const { db, add } = make();
    add(250, 'p1', 'a');
    const cleared = await clearInBatches(db, 'kids', 'parent_id', 'p1', { parent: 'parents' });
    db.run("DELETE FROM parents WHERE id = 'p1'");
    // (Without the check the references would not hold: the statement would fail.)
    await restoreInBatches(db, cleared);
    expect(count2(db, 'SELECT COUNT(*) AS n FROM kids WHERE parent_id IS NULL')).toBe(250);
  });
});

const count2 = (db: Db, sql: string) => db.get<{ n: number }>(sql)!.n;

describe('Deleting a drone', () => {
  it('deletes its flights with what refers to them and their files – a few hundred rows a statement, each through an index – keeping its notifications and authorisations', async () => {
    const { db } = s.ctx;
    const kite = await addDrone(owner, 'Kite');
    const wren = await addDrone(owner, 'Wren');
    const pkg = addPackage(owner.orgId);
    const kiteFlights = addFlights(owner.orgId, kite.id, 1234, { files: true });
    const wrenFlights = addFlights(owner.orgId, wren.id, 40, { files: true });
    const kiteRows = addDroneRows(owner.orgId, kite.id, pkg.id, { notes: 450, auths: 250, schedules: 230, records: 210, updates: 205 });
    const wrenRows = addDroneRows(owner.orgId, wren.id, pkg.id, { notes: 30, auths: 10, schedules: 5, records: 5, updates: 5 });
    const children = ['flight_samples', 'flight_events', 'payload_records', 'flight_analyses', 'flight_files', 'payload_images'];
    const wrenBefore = children.map((t) => countIn(t, 'flight_id', wrenFlights.ids));
    // Its link, connected.
    const kiteLink = link(kite.linkKey);
    await waitFor(() => s.ctx.hub.isOnline(kite.id));
    // A second deletion while it is under way is refused: the drone is retired before anything is deleted.
    let retiredMeanwhile: boolean | undefined;
    const w = watch(db, {
      from: DELETION,
      before: (sql) => {
        if (retiredMeanwhile === undefined && sql.startsWith('DELETE FROM flight_samples')) retiredMeanwhile = s.ctx.hub.retire({ droneId: kite.id });
      },
    });
    let res;
    try {
      res = await api(s.app, owner)('DELETE', `${o}/drones/${kite.id}`);
    } finally {
      w.stop();
    }
    expect(res.statusCode, res.body).toBe(200);
    expect(retiredMeanwhile).toBe(false);
    expect(await kiteLink.closed).toBe(4410);
    // Gone: the drone, its flights with all that refers to them, their files.
    expect(count('SELECT COUNT(*) AS n FROM drones WHERE id = ?', kite.id)).toBe(0);
    expect(countIn('flights', 'id', kiteFlights.ids)).toBe(0);
    for (const t of children) expect(countIn(t, 'flight_id', kiteFlights.ids), t).toBe(0);
    expect(kiteFlights.files.filter((f) => existsSync(s.ctx.storage.abs(f)))).toEqual([]);
    // ... and its operations, maintenance records and firmware updates.
    expect([countIn('schedules', 'id', kiteRows.schedules), countIn('maintenance_records', 'id', kiteRows.records), countIn('firmware_updates', 'id', kiteRows.updates)]).toEqual([0, 0, 0]);
    // Kept: its notifications (of no drone now) and its authorisations – as a deleted drone's.
    expect(count("SELECT COUNT(*) AS n FROM notifications WHERE drone_id IS NULL AND id IN (SELECT value FROM json_each(?))", JSON.stringify(kiteRows.notes))).toBe(450);
    expect(count('SELECT COUNT(*) AS n FROM authorizations WHERE drone_id IS NULL AND drone_deleted = 1 AND id IN (SELECT value FROM json_each(?))', JSON.stringify(kiteRows.auths))).toBe(250);
    const listed = (await api(s.app, owner)('GET', `${o}/airspace/authorizations?limit=300`)).json() as { id: string; droneId: string | null; droneDeleted: boolean }[];
    const kiteAuths = new Set(kiteRows.auths);
    expect(listed.filter((a) => kiteAuths.has(a.id)).every((a) => a.droneId === null && a.droneDeleted)).toBe(true);
    // Another drone's are all there.
    expect(children.map((t) => countIn(t, 'flight_id', wrenFlights.ids))).toEqual(wrenBefore);
    expect(countIn('flights', 'id', wrenFlights.ids)).toBe(40);
    expect(wrenFlights.files.every((f) => existsSync(s.ctx.storage.abs(f)))).toBe(true);
    expect([countIn('notifications', 'id', wrenRows.notes), countIn('authorizations', 'id', wrenRows.auths), countIn('schedules', 'id', wrenRows.schedules)]).toEqual([30, 10, 5]);
    expect(count('SELECT COUNT(*) AS n FROM authorizations WHERE drone_id = ? AND drone_deleted = 0', wren.id)).toBe(10);
    // A statement at a time: flights a hundred, what else refers to the drone two hundred.
    const runs = w.seen.filter((x) => x.changes !== undefined);
    const most = (prefix: string) => Math.max(...runs.filter((x) => x.sql.startsWith(prefix)).map((x) => x.changes!));
    expect(most('DELETE FROM flights ')).toBe(FLIGHT_BATCH);
    for (const p of ['UPDATE notifications', 'UPDATE authorizations', 'DELETE FROM schedules', 'DELETE FROM maintenance_records', 'DELETE FROM firmware_updates']) expect(most(p), p).toBe(BATCH_ROWS);
    expect(Math.max(...runs.map((x) => x.changes!))).toBeLessThanOrEqual(1000);
    // Each through an index – by their ids where it has them.
    expect(planProblems(db, w.seen)).toEqual([]);
    expect(count("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'drone.delete' AND target = ?", kite.id)).toBe(1);
  });

  it('refuses its link while it is being deleted, and a second deletion; takes it again afterwards', async () => {
    const heron = await addDrone(owner, 'Heron');
    expect(s.ctx.hub.retire({ droneId: heron.id })).toBe(true);
    try {
      const refused = link(heron.linkKey);
      expect(await refused.closed).toBe(4410);
      expect(refused.messages).toContainEqual({ type: 'error', message: 'drone being deleted' });
      expect(s.ctx.hub.retire({ droneId: heron.id })).toBe(false);
      const again = await api(s.app, owner)('DELETE', `${o}/drones/${heron.id}`);
      expect(again.statusCode).toBe(409);
      expect(again.json().error).toBe('drone_being_deleted');
    } finally {
      s.ctx.hub.release({ droneId: heron.id });
    }
    const back = link(heron.linkKey);
    await waitFor(() => s.ctx.hub.isOnline(heron.id));
    back.ws.close();
    await back.closed;
    // The same for all the drones of an organisation being deleted.
    expect(s.ctx.hub.retire({ orgId: owner.orgId })).toBe(true);
    try {
      expect(await link(heron.linkKey).closed).toBe(4410);
    } finally {
      s.ctx.hub.release({ orgId: owner.orgId });
    }
  });

  it('takes its link again when it cannot be deleted after all (a flight started meanwhile)', async () => {
    const { db } = s.ctx;
    const ibis = await addDrone(owner, 'Ibis');
    const flights = addFlights(owner.orgId, ibis.id, 300);
    const live = randomUUID();
    let started = false;
    const w = watch(db, {
      before: (sql) => {
        if (started || !sql.startsWith('DELETE FROM flights ')) return;
        started = true;
        db.run(
          "INSERT INTO flights (id, org_id, drone_id, source, status, started_at, notes, created_at) VALUES (?, ?, ?, 'live', 'in_progress', ?, '', ?)",
          live,
          owner.orgId,
          ibis.id,
          iso(Date.now()),
          iso(Date.now()),
        );
      },
    });
    let res;
    try {
      res = await api(s.app, owner)('DELETE', `${o}/drones/${ibis.id}`);
    } finally {
      w.stop();
    }
    try {
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('drone_in_flight');
      // The drone stays (its flights asked to be deleted are gone; the one being recorded is kept).
      expect(count('SELECT COUNT(*) AS n FROM drones WHERE id = ?', ibis.id)).toBe(1);
      expect(countIn('flights', 'id', flights.ids)).toBe(0);
      expect(count('SELECT COUNT(*) AS n FROM flights WHERE id = ?', live)).toBe(1);
      // Its link is taken again.
      const back = link(ibis.linkKey);
      await waitFor(() => s.ctx.hub.isOnline(ibis.id));
      back.ws.close();
      await back.closed;
    } finally {
      db.run("UPDATE flights SET status = 'completed', ended_at = ? WHERE id = ?", iso(Date.now()), live);
    }
  });

  it('is refused while airspace is reserved for it – until those authorisations are cancelled', async () => {
    const { db } = s.ctx;
    const jay = await addDrone(owner, 'Jay');
    const now = Date.now();
    const auth = (reference: string, status: string, start: number, end: number) => {
      const id = randomUUID();
      db.run(
        `INSERT INTO authorizations (id, org_id, reference, drone_id, requested_by, status, start_at, end_at, geometry, max_alt_m, created_at, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${FAR}, 100, ?, ?)`,
        id,
        owner.orgId,
        reference,
        jay.id,
        owner.userId,
        status,
        iso(start),
        iso(end),
        iso(now - DAY),
        status === 'approved' ? iso(now - DAY) : null,
      );
      return id;
    };
    const ended = auth('ATH-JAY-0', 'approved', now - 2 * DAY, now - DAY);
    const current = auth('ATH-JAY-1', 'approved', now - 3_600_000, now + 3_600_000);
    const coming = auth('ATH-JAY-2', 'pending', now + DAY, now + DAY + 3_600_000);
    const refused = await api(s.app, owner)('DELETE', `${o}/drones/${jay.id}`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: 'drone_has_authorizations', details: { references: ['ATH-JAY-1', 'ATH-JAY-2'] } });
    expect(refused.json().message).toContain('ATH-JAY-1, ATH-JAY-2');
    expect(count('SELECT COUNT(*) AS n FROM drones WHERE id = ?', jay.id)).toBe(1);
    // Nothing was retired: its link is taken.
    expect(s.ctx.hub.retire({ droneId: jay.id })).toBe(true);
    s.ctx.hub.release({ droneId: jay.id });
    for (const id of [current, coming]) expect((await api(s.app, owner)('POST', `${o}/airspace/authorizations/${id}/cancel`)).statusCode).toBe(200);
    expect((await api(s.app, owner)('DELETE', `${o}/drones/${jay.id}`)).statusCode).toBe(200);
    // All three stay in the history, as the deleted drone's.
    expect(db.all<{ id: string; status: string; drone_id: string | null; drone_deleted: number }>('SELECT id, status, drone_id, drone_deleted FROM authorizations WHERE id IN (?, ?, ?) ORDER BY reference', ended, current, coming)).toEqual([
      { id: ended, status: 'approved', drone_id: null, drone_deleted: 1 },
      { id: current, status: 'cancelled', drone_id: null, drone_deleted: 1 },
      { id: coming, status: 'cancelled', drone_id: null, drone_deleted: 1 },
    ]);
  });

  it('refuses airspace requested for it – or in its organisation – while it is being deleted, also when its deletion begins while the request is checked', async () => {
    const { db } = s.ctx;
    const call = api(s.app, owner);
    const now = Date.now();
    const body = (droneId?: string) => ({ geometry: { kind: 'cylinder', center: { lat: -40, lon: -100 }, radiusM: 50 }, maxAltM: 60, startAt: iso(now + 60_000), endAt: iso(now + 3_600_000), ...(droneId ? { droneId } : {}) });
    const authsOf = (droneId: string) => count('SELECT COUNT(*) AS n FROM authorizations WHERE drone_id = ?', droneId);
    // A drone is being deleted from before its first batch until it is gone.
    const kiwi = await addDrone(owner, 'Kiwi');
    addFlights(owner.orgId, kiwi.id, 3 * FLIGHT_BATCH);
    const during: boolean[] = [];
    const seen = watch(db, { before: (sql) => sql.startsWith('DELETE FROM flights ') && during.push(s.ctx.hub.beingDeleted({ orgId: owner.orgId, droneId: kiwi.id })) });
    try {
      expect((await call('DELETE', `${o}/drones/${kiwi.id}`)).statusCode).toBe(200);
    } finally {
      seen.stop();
    }
    expect(during).toEqual([true, true, true]);
    expect(s.ctx.hub.beingDeleted({ orgId: owner.orgId, droneId: kiwi.id })).toBe(false);
    // Asked for while it is being deleted: refused at once – others of the organisation are not; nor
    // any in an organisation being deleted.
    const lark = await addDrone(owner, 'Lark');
    expect(s.ctx.hub.retire({ droneId: lark.id })).toBe(true);
    try {
      const refused = await call('POST', `${o}/airspace/authorizations`, body(lark.id));
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: 'drone_being_deleted', message: 'The drone is being deleted – no airspace can be requested for it' });
      const other = await call('POST', `${o}/airspace/authorizations`, body());
      expect(other.statusCode).toBe(201);
      expect((await call('POST', `${o}/airspace/authorizations/${other.json().id}/cancel`)).statusCode).toBe(200);
    } finally {
      s.ctx.hub.release({ droneId: lark.id });
    }
    expect(s.ctx.hub.retire({ orgId: owner.orgId })).toBe(true);
    try {
      const refused = await call('POST', `${o}/airspace/authorizations`, body());
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toBe('organisation_being_deleted');
    } finally {
      s.ctx.hub.release({ orgId: owner.orgId });
    }
    expect(authsOf(lark.id)).toBe(0);
    // Its deletion begun – or the drone deleted – while the request was checked (once it had been
    // found): refused when it is recorded, nothing recorded.
    const cases: [meanwhile: () => unknown, status: number, error: string][] = [
      [() => s.ctx.hub.retire({ droneId: lark.id }), 409, 'drone_being_deleted'],
      [() => s.ctx.hub.retire({ orgId: owner.orgId }), 409, 'organisation_being_deleted'],
      [() => db.run('DELETE FROM drones WHERE id = ?', lark.id), 404, 'not_found'],
    ];
    for (const [meanwhile, status, error] of cases) {
      let done = false;
      const w = watch(db, {
        before: (sql) => {
          if (done || !sql.includes('COALESCE(SUM(points), 0) AS points FROM authorizations')) return;
          done = true;
          meanwhile();
        },
      });
      try {
        const res = await call('POST', `${o}/airspace/authorizations`, body(lark.id));
        expect(done, error).toBe(true);
        expect(res.statusCode, error).toBe(status);
        expect(res.json().error, error).toBe(error);
      } finally {
        w.stop();
        s.ctx.hub.release({ droneId: lark.id });
        s.ctx.hub.release({ orgId: owner.orgId });
      }
      expect(authsOf(lark.id), error).toBe(0);
    }
  });

  it('refuses a log for it – uploaded by a member or synced by the drone – and images for its flights while it is being deleted, also when its deletion begins while the log is read', async () => {
    const { db } = s.ctx;
    const myna = await addDrone(owner, 'Myna');
    const [flown] = addFlights(owner.orgId, myna.id, 1).ids as [string];
    const flownAt = Date.parse(db.get<{ started_at: string }>('SELECT started_at FROM flights WHERE id = ?', flown)!.started_at);
    // A log of 30 s, each a different file: of no time of its own (a flight of its own), or – at a
    // time – one of the flight above (attached to it).
    let n = 0;
    const csv = (at?: number) =>
      Buffer.from(
        [
          at === undefined ? 'time(s),latitude,longitude,altitude_rel' : 'time,latitude,longitude,altitude_rel',
          ...Array.from({ length: 30 }, (_, i) => {
            const p = destinationPoint(HOME, 45, i * 4);
            return `${at === undefined ? i : iso(at + i * 1000)},${p.lat.toFixed(7)},${p.lon.toFixed(7)},15`;
          }),
          `# ${++n}`,
        ].join('\n'),
      );
    const upload = (content: Buffer) => {
      const mp = multipart({ droneId: myna.id }, [{ field: 'file', filename: 'log.csv', content }]);
      return s.app.inject({ method: 'POST', url: `${o}/flights/upload`, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, 'content-type': mp.contentType }, payload: mp.body });
    };
    const sync = (content: Buffer) =>
      s.app.inject({ method: 'POST', url: '/api/v2/link/logs', headers: { authorization: `Bearer ${myna.linkKey}`, 'content-type': 'application/octet-stream', 'x-filename': 'log.csv' }, payload: content });
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    const images = () => {
      const mp = multipart({}, [{ field: 'files', filename: 'IMG_0001.jpg', content: jpg, type: 'image/jpeg' }]);
      return s.app.inject({ method: 'POST', url: `${o}/flights/${flown}/images`, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, 'content-type': mp.contentType }, payload: mp.body });
    };
    const stored = () => readdirSync(s.ctx.storage.abs('logs')).length + readdirSync(s.ctx.storage.abs('payload')).length;
    /** Nothing was added: its one flight, no file of it, none on disk beyond those there before. */
    const files = stored();
    const nothingAdded = (what: string) => {
      expect(db.all<{ id: string }>('SELECT id FROM flights WHERE drone_id = ?', myna.id), what).toEqual([{ id: flown }]);
      expect(count('SELECT COUNT(*) AS n FROM flight_files WHERE flight_id = ?', flown) + count('SELECT COUNT(*) AS n FROM payload_images WHERE flight_id = ?', flown), what).toBe(0);
      expect(stored(), what).toBe(files);
    };
    // Sent while it is being deleted – or its organisation: refused at once (the log not even looked
    // for among those uploaded before).
    const LOOKED_FOR = 'SELECT flight_id FROM flight_files WHERE org_id = ? AND sha256 = ?';
    let lookedFor = 0;
    const lookups = watch(db, { before: (sql) => sql.startsWith(LOOKED_FOR) && lookedFor++ });
    try {
      expect(s.ctx.hub.retire({ droneId: myna.id })).toBe(true);
      try {
        for (const [what, send] of [['upload', () => upload(csv())], ['sync', () => sync(csv())]] as const) {
          const res = await send();
          expect(res.statusCode, what).toBe(409);
          expect(res.json(), what).toMatchObject({ error: 'drone_being_deleted', message: 'The drone is being deleted – no log can be added to it' });
        }
        const res = await images();
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ error: 'drone_being_deleted', message: 'The drone is being deleted – no images can be added to its flights' });
      } finally {
        s.ctx.hub.release({ droneId: myna.id });
      }
      expect(s.ctx.hub.retire({ orgId: owner.orgId })).toBe(true);
      try {
        for (const [what, send] of [['upload', () => upload(csv())], ['sync', () => sync(csv())], ['images', images]] as const) {
          const res = await send();
          expect(res.statusCode, what).toBe(409);
          expect(res.json(), what).toMatchObject({ error: 'organisation_being_deleted', message: `The organisation is being deleted – ${what === 'images' ? 'no images' : 'no log'} can be added to it` });
        }
      } finally {
        s.ctx.hub.release({ orgId: owner.orgId });
      }
    } finally {
      lookups.stop();
    }
    expect(lookedFor).toBe(0);
    nothingAdded('refused at once');
    // Its deletion begun while the log is read (once it has been found a file not uploaded before) or
    // when its flight is about to be created (its file found not uploaded meanwhile): refused, the
    // file removed. `at`: which time the file is looked for when the deletion begins.
    const cases: [what: string, send: () => ReturnType<typeof sync>, at: number][] = [
      ['upload, read', () => upload(csv()), 1],
      ['upload of the flight, read', () => upload(csv(flownAt + 60_000)), 1],
      ['upload, its flight created', () => upload(csv()), 2],
      ['sync, read', () => sync(csv()), 1],
      ['sync of the flight, read', () => sync(csv(flownAt + 60_000)), 1],
      ['sync, its flight created', () => sync(csv()), 2],
    ];
    for (const [what, send, at] of cases) {
      let looked = 0;
      const w = watch(db, { before: (sql) => sql.startsWith(LOOKED_FOR) && ++looked === at && s.ctx.hub.retire({ droneId: myna.id }) });
      try {
        const res = await send();
        expect(looked, what).toBeGreaterThanOrEqual(at);
        expect(res.statusCode, what).toBe(409);
        expect(res.json().error, what).toBe('drone_being_deleted');
      } finally {
        w.stop();
        s.ctx.hub.release({ droneId: myna.id });
      }
      nothingAdded(what);
    }
    // Taken again afterwards: a flight of its own, one attached to the flight above, an image.
    expect((await upload(csv())).statusCode).toBe(201);
    expect((await sync(csv(flownAt + 60_000))).statusCode).toBe(201);
    expect((await images()).statusCode).toBe(201);
    expect(count('SELECT COUNT(*) AS n FROM flights WHERE drone_id = ?', myna.id)).toBe(2);
    expect(stored()).toBe(files + 3);
  });

  it('keeps the images of a flight deleted while they are uploaded from being left behind – on disk too', async () => {
    const { db } = s.ctx;
    const nene = await addDrone(owner, 'Nene');
    const [flight] = addFlights(owner.orgId, nene.id, 1).ids as [string];
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    const payload = () => readdirSync(s.ctx.storage.abs('payload')).length;
    const before = payload();
    // Deleted (with its drone, say) once the first of three has been recorded – as the server deletes
    // flights: the files of their images read in the turn their rows are deleted in, then removed.
    let recorded = 0;
    const w = watch(db, {
      before: (sql) => {
        if (!sql.startsWith('SELECT 1 FROM flights WHERE id = ?') || ++recorded !== 2) return;
        const files = db.all<{ p: string }>('SELECT storage_path AS p FROM payload_images WHERE flight_id = ?', flight);
        expect(files).toHaveLength(1);
        db.run('DELETE FROM flights WHERE id = ?', flight);
        for (const f of files) s.ctx.storage.remove(f.p);
      },
    });
    let res;
    try {
      const mp = multipart({}, [0, 1, 2].map((i) => ({ field: 'files', filename: `IMG_000${i}.jpg`, content: Buffer.concat([jpg, Buffer.from([i])]), type: 'image/jpeg' })));
      res = await s.app.inject({ method: 'POST', url: `${o}/flights/${flight}/images`, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, 'content-type': mp.contentType }, payload: mp.body });
    } finally {
      w.stop();
    }
    expect(recorded).toBe(2);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe('The flight was deleted while its images were uploaded');
    // None is left behind: the one recorded went with the flight, the two others are removed.
    expect(count('SELECT COUNT(*) AS n FROM payload_images WHERE flight_id = ?', flight)).toBe(0);
    expect(payload()).toBe(before);
  });

  it('keeps its authorisations from covering any other drone – live and in the compliance of their flights – however it is deleted', async () => {
    const { db } = s.ctx;
    const pilot = await signup(s.app, { name: 'Cora Cover' });
    const call = api(s.app, pilot);
    const at = `/api/v2/organisations/${pilot.orgId}`;
    const kite = await addDrone(pilot, 'Kite');
    const hawk = await addDrone(pilot, 'Hawk');
    const centre = destinationPoint(HOME, 90, 1000);
    expect(
      (
        await call('POST', `${at}/airspace/zones`, {
          name: 'CTR',
          type: 'controlled',
          geometry: { kind: 'circle', center: centre, radiusM: 400 },
          floorM: 0,
          ceilingM: 600,
        })
      ).statusCode,
    ).toBe(201);
    const now = Date.now();
    const authFor = (droneId: string | null) => {
      const id = randomUUID();
      db.run(
        "INSERT INTO authorizations (id, org_id, reference, drone_id, requested_by, status, start_at, end_at, geometry, max_alt_m, created_at, approved_at) VALUES (?, ?, ?, ?, ?, 'approved', ?, ?, ?, 100, ?, ?)",
        id,
        pilot.orgId,
        `ATH-${id.slice(0, 6)}`,
        droneId,
        pilot.userId,
        iso(now - 2 * 3_600_000),
        iso(now + 3_600_000),
        JSON.stringify({ kind: 'cylinder', center: centre, radiusM: 300 }),
        iso(now - 3 * 3_600_000),
        iso(now - 3 * 3_600_000),
      );
      s.ctx.utm.invalidate(pilot.orgId);
      return id;
    };
    // Kite flew through the controlled zone (inside Hawk's authorisation) half an hour ago.
    const flight = randomUUID();
    const startedAt = now - 1_800_000;
    db.run(
      "INSERT INTO flights (id, org_id, drone_id, source, status, started_at, ended_at, duration_s, notes, created_at) VALUES (?, ?, ?, 'upload', 'completed', ?, ?, 60, '', ?)",
      flight,
      pilot.orgId,
      kite.id,
      iso(startedAt),
      iso(startedAt + 60_000),
      iso(startedAt),
    );
    for (let i = 0; i <= 60; i++) {
      const p = destinationPoint(centre, 0, -150 + i * 5);
      db.run('INSERT INTO flight_samples (flight_id, t, lat, lon, alt_msl, alt_rel, armed) VALUES (?, ?, ?, ?, 50, 40, 1)', flight, startedAt + i * 1000, p.lat, p.lon);
    }
    const compliant = async () => (await runComplianceAsync(db, flight))!.compliant;
    const tel = { t: Date.now(), lat: centre.lat, lon: centre.lon, altMsl: 50, altRel: 40, heading: 0, groundSpeed: 0, climbRate: 0, roll: 0, pitch: 0, yaw: 0, battery: { pct: 80, voltage: 22 }, gps: { fix: 3, sats: 12 }, mode: 'MISSION', armed: true, inAir: true } as unknown as Telemetry;
    const live = async () => (await s.ctx.utm.detectWhenReady(pilot.orgId, kite.id, 'Kite', { ...tel, t: Date.now() })).map((d) => d.code);
    const hawks = authFor(hawk.id);
    // Hawk's covers Hawk only.
    expect(await compliant()).toBe(false);
    expect(await live()).toEqual(['zone_infringement']);
    // Hawk deleted by any way at all (here, the row itself): its authorisation still covers no other drone.
    db.run('DELETE FROM drones WHERE id = ?', hawk.id);
    s.ctx.utm.invalidate(pilot.orgId);
    expect(db.get('SELECT drone_id, drone_deleted FROM authorizations WHERE org_id = ?', pilot.orgId)).toEqual({ drone_id: null, drone_deleted: 1 });
    expect(await compliant()).toBe(false);
    expect(await live()).toEqual(['zone_infringement']);
    // Nor does a check of Kite's flight there take it for one of the whole organisation.
    const check = await call('POST', `${at}/airspace/check`, { geometry: { kind: 'cylinder', center: centre, radiusM: 50 }, maxAltM: 60, startAt: iso(now), endAt: iso(now + 600_000), droneId: kite.id });
    expect((check.json() as { conflicts: { message: string }[] }).conflicts.map((c) => c.message)).toContain(`Overlaps your authorisation ATH-${hawks.slice(0, 6)} for a drone deleted since`);
    // One for the whole organisation does.
    authFor(null);
    expect(await compliant()).toBe(true);
    expect(await live()).toEqual([]);
  });

  it('never holds the event loop long, however many flights it has', async () => {
    const swift = await addDrone(owner, 'Swift');
    const many = addFlights(owner.orgId, swift.id, 8000, { samples: 5 });
    const { value: res, blocked } = await blockedWhile(() => api(s.app, owner)('DELETE', `${o}/drones/${swift.id}`));
    expect(res.statusCode).toBe(200);
    expect(countIn('flights', 'id', many.ids)).toBe(0);
    expect(blocked).toBeLessThan(BLOCK_MS);
  });
});

describe('Deleting an organisation', () => {
  it('deletes all of it a batch at a time – each through an index – and leaves the others untouched', async () => {
    const { db } = s.ctx;
    const doomed = await signup(s.app, { name: 'Doomed Org' });
    const at = `/api/v2/organisations/${doomed.orgId}`;
    const drones = [await addDrone(doomed, 'D1'), await addDrone(doomed, 'D2'), await addDrone(doomed, 'D3')];
    const pkg = addPackage(doomed.orgId);
    const mission = addMission(doomed.orgId, 'Survey');
    const files = [pkg.path];
    for (const d of drones) {
      files.push(...addFlights(doomed.orgId, d.id, 250, { files: true, missionId: mission }).files);
      addDroneRows(doomed.orgId, d.id, pkg.id, { notes: 150, auths: 90, schedules: 80, records: 70, updates: 70 });
    }
    const hooks = [randomUUID(), randomUUID()];
    db.tx(() => {
      for (const h of hooks) {
        db.run("INSERT INTO webhooks (id, org_id, url, secret, events, active, created_at) VALUES (?, ?, 'https://example.invalid/h', 'x', '[]', 0, ?)", h, doomed.orgId, iso(Date.now()));
        for (let i = 0; i < 230; i++) db.run("INSERT INTO webhook_deliveries (id, webhook_id, event, payload, attempts, delivered, created_at) VALUES (?, ?, 'flight.ended', '{}', 1, 1, ?)", randomUUID(), h, iso(Date.now() - i * 1000));
      }
      for (let i = 0; i < 260; i++) db.run("INSERT INTO audit_log (id, org_id, user_id, action, target, details, created_at) VALUES (?, ?, ?, 'x', 'y', '{}', ?)", randomUUID(), doomed.orgId, doomed.userId, iso(Date.now() - i * 1000));
      for (let i = 0; i < 3; i++) {
        db.run("INSERT INTO swarm_operations (id, org_id, name, base_mission_id, options, members, state, created_at, updated_at) VALUES (?, ?, 'Op', ?, '{}', '[]', 'done', ?, ?)", randomUUID(), doomed.orgId, mission, iso(Date.now()), iso(Date.now()));
      }
    });
    const orgTables = (
      db.all<{ name: string }>("SELECT m.name FROM sqlite_master m WHERE m.type = 'table' AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) WHERE name = 'org_id') ORDER BY m.name")
    ).map((r) => r.name);
    const others = () => Object.fromEntries(orgTables.map((t) => [t, count(`SELECT COUNT(*) AS n FROM ${t} WHERE org_id <> ?`, doomed.orgId)]));
    const othersBefore = others();
    const deliveriesBefore = count('SELECT COUNT(*) AS n FROM webhook_deliveries');
    const links = drones.map((d) => link(d.linkKey));
    await waitFor(() => drones.every((d) => s.ctx.hub.isOnline(d.id)));
    let retiredMeanwhile: boolean | undefined;
    const w = watch(db, {
      from: DELETION,
      before: (sql) => {
        if (retiredMeanwhile === undefined && sql.startsWith('DELETE FROM flight_samples')) retiredMeanwhile = s.ctx.hub.retire({ orgId: doomed.orgId });
      },
    });
    let res;
    try {
      res = await api(s.app, doomed)('DELETE', at);
    } finally {
      w.stop();
    }
    expect(res.statusCode, res.body).toBe(200);
    expect(retiredMeanwhile).toBe(false);
    expect(await Promise.all(links.map((l) => l.closed))).toEqual([4410, 4410, 4410]);
    for (const t of orgTables) expect(count(`SELECT COUNT(*) AS n FROM ${t} WHERE org_id = ?`, doomed.orgId), t).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM organisations WHERE id = ?', doomed.orgId)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM webhook_deliveries')).toBe(deliveriesBefore - 460);
    expect(files.filter((f) => existsSync(s.ctx.storage.abs(f)))).toEqual([]);
    // (Others' rows may be added meanwhile – never deleted.)
    const after = others();
    for (const t of orgTables) expect(after[t], t).toBeGreaterThanOrEqual(othersBefore[t]!);
    const runs = w.seen.filter((x) => x.changes !== undefined);
    expect(Math.max(...runs.filter((x) => x.sql.startsWith('DELETE FROM flights ')).map((x) => x.changes!))).toBe(FLIGHT_BATCH);
    for (const t of ['notifications', 'audit_log', 'authorizations', 'schedules', 'webhook_deliveries']) {
      expect(Math.max(...runs.filter((x) => x.sql.startsWith(`DELETE FROM ${t} `)).map((x) => x.changes!)), t).toBe(BATCH_ROWS);
    }
    expect(planProblems(db, w.seen)).toEqual([]);
  });

  it('is refused while it is being deleted already', async () => {
    const twice = await signup(s.app, { name: 'Twice Org' });
    expect(s.ctx.hub.retire({ orgId: twice.orgId })).toBe(true);
    try {
      const res = await api(s.app, twice)('DELETE', `/api/v2/organisations/${twice.orgId}`);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('organisation_being_deleted');
    } finally {
      s.ctx.hub.release({ orgId: twice.orgId });
    }
    expect((await api(s.app, twice)('DELETE', `/api/v2/organisations/${twice.orgId}`)).statusCode).toBe(200);
  });

  it('never holds the event loop long, however much it has', async () => {
    const big = await signup(s.app, { name: 'Big Org' });
    const drones = [await addDrone(big, 'B1'), await addDrone(big, 'B2')];
    const pkg = addPackage(big.orgId);
    for (const d of drones) {
      addFlights(big.orgId, d.id, 4000, { samples: 5 });
      addDroneRows(big.orgId, d.id, pkg.id, { notes: 3000, auths: 1000, schedules: 500, records: 500, updates: 500 });
    }
    const { value: res, blocked } = await blockedWhile(() => api(s.app, big)('DELETE', `/api/v2/organisations/${big.orgId}`));
    expect(res.statusCode).toBe(200);
    expect(count('SELECT COUNT(*) AS n FROM flights WHERE org_id = ?', big.orgId)).toBe(0);
    expect(blocked).toBeLessThan(BLOCK_MS);
  });
});

describe('Deleting a mission flown many times', () => {
  const seedMission = (name: string) => {
    const { db } = s.ctx;
    const mission = addMission(owner.orgId, name);
    return { mission, db };
  };

  it('clears what refers to it a batch at a time: flights and authorisations keep their history, operations flown keep its name, those to fly go', async () => {
    const drone = await addDrone(owner, 'Mira');
    const { mission, db } = seedMission('Bridge survey');
    const other = addMission(owner.orgId, 'Other');
    const flown = addFlights(owner.orgId, drone.id, 450, { missionId: mission, samples: 1 });
    const kept = addFlights(owner.orgId, drone.id, 5, { missionId: other, samples: 1 });
    const now = Date.now();
    const auths: string[] = [];
    const ops: string[] = [];
    const done: string[] = [];
    const toFly: string[] = [];
    db.tx(() => {
      for (let i = 0; i < 250; i++) {
        const id = randomUUID();
        auths.push(id);
        db.run(
          `INSERT INTO authorizations (id, org_id, reference, mission_id, requested_by, status, start_at, end_at, geometry, max_alt_m, created_at) VALUES (?, ?, ?, ?, ?, 'rejected', ?, ?, ${FAR}, 100, ?)`,
          id,
          owner.orgId,
          `M-${i}`,
          mission,
          owner.userId,
          iso(now - DAY),
          iso(now - DAY + 600_000),
          iso(now - 2 * DAY),
        );
      }
      for (let i = 0; i < 3; i++) {
        const id = randomUUID();
        ops.push(id);
        db.run("INSERT INTO swarm_operations (id, org_id, name, base_mission_id, options, members, state, created_at, updated_at) VALUES (?, ?, 'Op', ?, '{}', '[]', 'done', ?, ?)", id, owner.orgId, mission, iso(now), iso(now));
      }
      for (let i = 0; i < 220; i++) {
        const id = randomUUID();
        done.push(id);
        db.run("INSERT INTO schedules (id, org_id, mission_id, drone_id, planned_at, status, created_at) VALUES (?, ?, ?, ?, ?, 'completed', ?)", id, owner.orgId, mission, drone.id, iso(now - i * 3_600_000), iso(now - i * 3_600_000));
      }
      for (const status of ['scheduled', 'uploaded']) {
        const id = randomUUID();
        toFly.push(id);
        db.run('INSERT INTO schedules (id, org_id, mission_id, drone_id, planned_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, owner.orgId, mission, drone.id, iso(now + DAY), status, iso(now));
      }
    });
    const w = watch(db, { from: DELETION });
    let res;
    try {
      res = await api(s.app, owner)('DELETE', `${o}/missions/${mission}`);
    } finally {
      w.stop();
    }
    expect(res.statusCode, res.body).toBe(200);
    expect(count('SELECT COUNT(*) AS n FROM missions WHERE id = ?', mission)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM flights WHERE mission_id IS NULL AND id IN (SELECT value FROM json_each(?))', JSON.stringify(flown.ids))).toBe(450);
    expect(count('SELECT COUNT(*) AS n FROM flights WHERE mission_id = ?', other)).toBe(kept.ids.length);
    expect(count('SELECT COUNT(*) AS n FROM authorizations WHERE mission_id IS NULL AND id IN (SELECT value FROM json_each(?))', JSON.stringify(auths))).toBe(250);
    expect(count('SELECT COUNT(*) AS n FROM swarm_operations WHERE base_mission_id IS NULL AND id IN (SELECT value FROM json_each(?))', JSON.stringify(ops))).toBe(3);
    expect(count("SELECT COUNT(*) AS n FROM schedules WHERE mission_id IS NULL AND mission_name = 'Bridge survey' AND id IN (SELECT value FROM json_each(?))", JSON.stringify(done))).toBe(220);
    expect(countIn('schedules', 'id', toFly)).toBe(0);
    const runs = w.seen.filter((x) => x.changes !== undefined && x.sql.startsWith('UPDATE '));
    expect(Math.max(...runs.map((x) => x.changes!))).toBe(BATCH_ROWS);
    expect(planProblems(db, w.seen)).toEqual([]);
  });

  it('gives every reference back when the mission is put to use meanwhile', async () => {
    const drone = await addDrone(owner, 'Nova');
    const { mission, db } = seedMission('Pier inspection');
    const flown = addFlights(owner.orgId, drone.id, 450, { missionId: mission, samples: 1 });
    const done: string[] = [];
    db.tx(() => {
      for (let i = 0; i < 210; i++) {
        const id = randomUUID();
        done.push(id);
        db.run("INSERT INTO schedules (id, org_id, mission_id, drone_id, planned_at, status, created_at) VALUES (?, ?, ?, ?, ?, 'completed', ?)", id, owner.orgId, mission, drone.id, iso(Date.now() - i * 3_600_000), iso(Date.now()));
      }
    });
    // A flight with it starts while what refers to it is cleared.
    const live = randomUUID();
    let started = false;
    const w = watch(db, {
      before: (sql) => {
        if (started || !sql.startsWith('UPDATE flights SET mission_id = NULL')) return;
        started = true;
        db.run(
          "INSERT INTO flights (id, org_id, drone_id, mission_id, source, status, started_at, notes, created_at) VALUES (?, ?, ?, ?, 'live', 'in_progress', ?, '', ?)",
          live,
          owner.orgId,
          drone.id,
          mission,
          iso(Date.now()),
          iso(Date.now()),
        );
      },
    });
    let res;
    try {
      res = await api(s.app, owner)('DELETE', `${o}/missions/${mission}`);
    } finally {
      w.stop();
    }
    try {
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('mission_in_use');
      expect(count('SELECT COUNT(*) AS n FROM missions WHERE id = ?', mission)).toBe(1);
      expect(count('SELECT COUNT(*) AS n FROM flights WHERE mission_id = ?', mission)).toBe(451);
      expect(count('SELECT COUNT(*) AS n FROM flights WHERE mission_id = ? AND id IN (SELECT value FROM json_each(?))', mission, JSON.stringify(flown.ids))).toBe(450);
      expect(count('SELECT COUNT(*) AS n FROM schedules WHERE mission_id = ? AND id IN (SELECT value FROM json_each(?))', mission, JSON.stringify(done))).toBe(210);
    } finally {
      db.run("UPDATE flights SET status = 'completed', ended_at = ? WHERE id = ?", iso(Date.now()), live);
    }
    // Once landed, it can be deleted.
    expect((await api(s.app, owner)('DELETE', `${o}/missions/${mission}`)).statusCode).toBe(200);
    expect(count('SELECT COUNT(*) AS n FROM flights WHERE mission_id = ?', mission)).toBe(0);
  });
});

describe('Pruning and deleting delivery logs', () => {
  it('prunes the notifications kept long enough, category by category (an unknown one after 90 days)', async () => {
    const { db } = s.ctx;
    const org = (await signup(s.app, { name: 'Prune Org' })).orgId;
    const now = Date.now();
    const ids: Record<string, string[]> = {};
    const add = (category: string, ageDays: number, n = 1) => {
      const key = `${category}:${ageDays}`;
      ids[key] ??= [];
      for (let i = 0; i < n; i++) {
        const id = randomUUID();
        ids[key]!.push(id);
        db.run("INSERT INTO notifications (id, org_id, created_at, level, category, code, title, message) VALUES (?, ?, ?, 'warning', ?, 'x', 't', 'm')", id, org, iso(now - ageDays * DAY - i * 1000), category);
      }
    };
    db.tx(() => {
      add('drone', 89);
      add('drone', 91, 450);
      add('maintenance', 91);
      add('airspace', 730);
      add('airspace', 732, 210);
      add('separation', 91);
      add('custom', 89);
      add('custom', 91);
    });
    const w = watch(db, { from: DELETION });
    await s.ctx.notifications.prune();
    w.stop();
    const left = Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, countIn('notifications', 'id', v)]));
    expect(left).toEqual({ 'drone:89': 1, 'drone:91': 0, 'maintenance:91': 0, 'airspace:730': 1, 'airspace:732': 0, 'separation:91': 1, 'custom:89': 1, 'custom:91': 0 });
    expect(Math.max(...w.seen.filter((x) => x.changes !== undefined).map((x) => x.changes!))).toBe(BATCH_ROWS);
    expect(planProblems(db, w.seen)).toEqual([]);
  });

  it('prunes webhook deliveries kept long enough, event by event, and deletes a webhook with its deliveries', async () => {
    const { db } = s.ctx;
    const now = Date.now();
    const [hook, other] = [randomUUID(), randomUUID()];
    const ids: Record<string, string[]> = {};
    db.tx(() => {
      for (const h of [hook, other]) db.run("INSERT INTO webhooks (id, org_id, url, secret, events, active, created_at) VALUES (?, ?, 'https://example.invalid/h', 'x', '[]', 0, ?)", h, owner.orgId, iso(now));
      const add = (h: string, event: string, ageMs: number, n = 1) => {
        const key = `${h === hook ? 'hook' : 'other'}:${event}:${Math.round(ageMs / 60_000)}m`;
        ids[key] ??= [];
        for (let i = 0; i < n; i++) {
          const id = randomUUID();
          ids[key]!.push(id);
          db.run("INSERT INTO webhook_deliveries (id, webhook_id, event, payload, attempts, delivered, created_at) VALUES (?, ?, ?, '{}', 1, 1, ?)", id, h, event, iso(now - ageMs - i * 1000));
        }
      };
      add(other, 'telemetry', 59 * 60_000);
      add(other, 'telemetry', 61 * 60_000, 250);
      add(other, 'payload.data', 61 * 60_000);
      add(other, 'flight.ended', 6.9 * DAY);
      add(other, 'flight.ended', 7.1 * DAY, 210);
      add(hook, 'flight.ended', 60_000, 450);
    });
    const w = watch(db, { from: DELETION });
    await (s.ctx.webhooks as unknown as { prune(): Promise<void> }).prune();
    w.stop();
    const left = () => Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, countIn('webhook_deliveries', 'id', v)]));
    expect(left()).toEqual({ 'other:telemetry:59m': 1, 'other:telemetry:61m': 0, 'other:payload.data:61m': 0, 'other:flight.ended:9936m': 1, 'other:flight.ended:10224m': 0, 'hook:flight.ended:1m': 450 });
    expect(Math.max(...w.seen.filter((x) => x.changes !== undefined).map((x) => x.changes!))).toBe(BATCH_ROWS);
    expect(planProblems(db, w.seen)).toEqual([]);
    // Deleting a webhook deletes its deliveries, a batch at a time; another's are kept.
    const w2 = watch(db, { from: DELETION });
    let res;
    try {
      res = await api(s.app, owner)('DELETE', `${o}/webhooks/${hook}`);
    } finally {
      w2.stop();
    }
    expect(res.statusCode, res.body).toBe(200);
    expect(left()).toMatchObject({ 'hook:flight.ended:1m': 0, 'other:telemetry:59m': 1, 'other:flight.ended:9936m': 1 });
    expect(count('SELECT COUNT(*) AS n FROM webhooks WHERE id = ?', hook)).toBe(0);
    expect(w2.seen.filter((x) => x.sql.startsWith('DELETE FROM webhook_deliveries')).map((x) => x.changes)).toEqual([BATCH_ROWS, BATCH_ROWS, 50]);
    expect(planProblems(db, w2.seen)).toEqual([]);
  });
});

describe('Indexes for what deleting a row does', () => {
  it('finds the rows referring to one deleted (to delete or clear them, or to refuse) through an index – but those of users, never deleted', () => {
    const { db } = s.ctx;
    const missing: string[] = [];
    for (const { name: table } of db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
      const leading = new Set(
        db.all<{ name: string }>(`SELECT name FROM pragma_index_list('${table}')`).map((ix) => db.get<{ name: string }>(`SELECT name FROM pragma_index_info('${ix.name}') WHERE seqno = 0`)?.name),
      );
      for (const fk of db.all<{ table: string; from: string; on_delete: string }>(`SELECT "table", "from", on_delete FROM pragma_foreign_key_list('${table}')`)) {
        if (fk.table === 'users') continue;
        if (!leading.has(fk.from)) missing.push(`${table}.${fk.from} -> ${fk.table} (${fk.on_delete})`);
      }
    }
    expect(missing).toEqual([]);
  });
});
