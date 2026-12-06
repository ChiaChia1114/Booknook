/**
 * An organisation with a large fleet and a long history (flights/activity.ts, the analytics,
 * report, maintenance and list routes, migration 23): the dashboard, the drone and pilot
 * statistics, the flight locations and logs, the trends, the heatmap, the report, the maintenance
 * overview and the drone list answer as plain SQL over the flights would – a page or a drone at
 * a time, the event loop never held long.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { checkCompliance } from '../src/flights/compliance';
import { OverdueLookup } from '../src/maintenance/maintenance-service';
import { REPORT_MAX_FLIGHTS } from '../src/reports/report';
import { runAtOnce } from '../src/lib/slice';
import { flightsByRowid, flightsInWindows, periodPageSteps, windows } from '../src/flights/windows';
import { api, signup, startServer, type Session, type TestServer } from './helpers';

const HOME = { lat: 25.0732, lon: 121.5355 };
const DAY = 86_400_000;
/** The longest the server's thread may work without a turn of its event loop (ms, CPU time – see long-logs.test.ts). */
const BLOCK_MS = 100;
/**
 * The longest stretch when filters keep few of the flights (ms): looked for through all 30,000 in one
 * statement, it is ~45 ms; a window of them at a time, a few ms.
 */
const SPARSE_BLOCK_MS = 20;

const threadCpuMs = (): number => {
  const p = process as NodeJS.Process & { threadCpuUsage?: () => NodeJS.CpuUsage };
  const u = p.threadCpuUsage ? p.threadCpuUsage() : process.cpuUsage();
  return (u.user + u.system) / 1000;
};

/** The longest stretch of the event loop's work (CPU time of its thread, bounded by the wall time) while `f` runs. */
async function blockedWhile<T>(f: () => Promise<T>): Promise<{ value: T; blocked: number }> {
  (globalThis as { gc?: () => void }).gc?.();
  await new Promise((r) => setTimeout(r, 20));
  let blocked = 0;
  let last = performance.now();
  let lastCpu = threadCpuMs();
  const gap = () => {
    const now = performance.now();
    const cpu = threadCpuMs();
    blocked = Math.max(blocked, Math.min(now - last, cpu - lastCpu));
    last = now;
    lastCpu = cpu;
  };
  let on = true;
  const tick = () => {
    gap();
    if (on) setImmediate(tick);
  };
  setImmediate(tick);
  try {
    const value = await f();
    gap();
    return { value, blocked };
  } finally {
    on = false;
  }
}

/**
 * `blockedWhile`, tried again (up to three times, `reset` before each) while the longest stretch is
 * `bound` or more – the least of the tries: a busy machine (another process on the core, a
 * collection) lengthens one now and then; work done in one long statement is long every time.
 */
async function leastBlocked<T>(f: () => Promise<T>, bound: number, reset?: () => void): Promise<{ value: T; blocked: number }> {
  let least: { value: T; blocked: number } | null = null;
  for (let i = 0; i < 3 && !(least && least.blocked < bound); i++) {
    reset?.();
    const r = await blockedWhile(f);
    if (!least || r.blocked < least.blocked) least = r;
  }
  return least!;
}

let s: TestServer;
let u: Session;
let org: string;
const fleets: string[] = [];
const drones: string[] = [];
const pilots: string[] = [];
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
/** Flights in the last 60 days (the most recent 30 days hold fewer than a report's most), most of them flown by one pilot. */
const FLIGHTS = 30_000;

beforeAll(async () => {
  s = await startServer();
  u = await signup(s.app, { name: 'Fran Fleet' });
  org = `/api/v2/organisations/${u.orgId}`;
  const { db } = s.ctx;
  let seed = 48;
  const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };
  db.tx(() => {
    for (let k = 0; k < 20; k++) {
      const id = randomUUID();
      fleets.push(id);
      db.run('INSERT INTO fleets (id, org_id, name, description, created_at) VALUES (?, ?, ?, ?, ?)', id, u.orgId, `Fleet ${k}`, '', iso(now));
    }
    for (let k = 0; k < 400; k++) {
      const id = randomUUID();
      drones.push(id);
      db.run(
        'INSERT INTO drones (id, org_id, fleet_id, name, link_key_hash, link_key_prefix, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id,
        u.orgId,
        k % 7 === 6 ? null : fleets[k % 20]!,
        `Drone ${k % 50}`,
        randomUUID(),
        'k',
        iso(now),
      );
    }
    for (let k = 0; k < 150; k++) {
      const id = randomUUID();
      pilots.push(id);
      db.run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)', id, `fleet-pilot-${k}-${id.slice(0, 6)}@example.com`, `Pilot ${k % 40}`, 'x', iso(now));
      db.run('INSERT INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)', u.orgId, id, k % 4 ? 'pilot' : 'viewer', iso(now));
    }
    for (let n = 0; n < FLIGHTS; n++) {
      const started = now - Math.floor(random() * 60 * DAY);
      const fid = randomUUID();
      const c = random();
      db.run(
        `INSERT INTO flights (id, org_id, drone_id, pilot_id, source, status, started_at, ended_at, duration_s, distance_m, max_alt_m, health_score, start_lat, start_lon, compliance, created_at)
         VALUES (?, ?, ?, ?, 'upload', 'completed', ?, ?, ?, ?, 60, ?, ?, ?, ?, ?)`,
        fid,
        u.orgId,
        drones[Math.floor(random() * drones.length)]!,
        random() < 0.1 ? null : random() < 0.7 ? pilots[1]! : pilots[Math.floor(random() * pilots.length)]!,
        iso(started),
        iso(started + 600_000),
        Math.round(random() * 36_000) / 10,
        Math.round(random() * 10_000),
        random() < 0.2 ? null : Math.round(random() * 1000) / 10,
        random() < 0.05 ? null : HOME.lat + random() * 0.1,
        HOME.lon + random() * 0.1,
        c < 0.2 ? null : JSON.stringify({ compliant: c < 0.8, violations: [] }),
        iso(started),
      );
      if (random() < 0.6) db.run('INSERT INTO flight_analyses (flight_id, score, findings, metrics, computed_at) VALUES (?, 80, ?, ?, ?)', fid, JSON.stringify([{ severity: random() < 0.5 ? 'warning' : 'critical', code: 'x', title: 'T', detail: 'D' }]), JSON.stringify({ batteryRatePctPerMin: Math.round(random() * 300) / 100 }), iso(started));
    }
    for (const [k, d] of drones.slice(0, 60).entries()) {
      db.run(
        `INSERT INTO maintenance_tasks (id, org_id, drone_id, name, interval_hours, interval_flights, interval_days, notes, last_done_at, last_done_hours, last_done_flights, base_at, base_hours, base_flights, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, 0, 0, ?, 0, 0, ?, ?)`,
        randomUUID(),
        u.orgId,
        d,
        `Task ${k}`,
        k % 3 === 0 ? 2 + (k % 5) : null,
        k % 3 === 1 ? 10 + (k % 7) : null,
        k % 3 === 2 ? 20 : null,
        iso(now - 50 * DAY),
        iso(now - (40 - (k % 30)) * DAY),
        iso(now - 50 * DAY),
        iso(now - 50 * DAY),
      );
    }
  });
}, 120_000);

afterAll(async () => {
  await s.close();
});

const get = (path: string) => s.app.inject({ method: 'GET', url: path, headers: { cookie: u.cookie } });
const range = `from=${encodeURIComponent(iso(now - 61 * DAY))}&to=${encodeURIComponent(iso(now + DAY))}`;

describe('a large fleet with a long history', () => {
  it('the dashboard and the drone and pilot statistics: as plain SQL sums them, the event loop never held long', async () => {
    const { db } = s.ctx;
    const dash = await blockedWhile(() => get(`${org}/analytics/dashboard?${range}`));
    expect(dash.value.statusCode, dash.value.body).toBe(200);
    expect(dash.blocked, 'dashboard: longest stretch of work (ms)').toBeLessThan(BLOCK_MS);
    const d = dash.value.json();
    const all = db.get<{ n: number; t: number; m: number }>('SELECT COUNT(*) AS n, SUM(duration_s) AS t, SUM(distance_m) AS m FROM flights WHERE org_id = ?', u.orgId)!;
    expect(d.totals.flights).toBe(FLIGHTS);
    expect(d.totals.flightTimeS).toBeCloseTo(all.t, 6);
    expect(d.totals.distanceM).toBeCloseTo(all.m, 6);
    expect(d.flightsPerDay.reduce((n: number, x: { flights: number }) => n + x.flights, 0)).toBe(FLIGHTS);
    const ops = await blockedWhile(() => get(`${org}/analytics/drones-operators?${range}&fleetId=${fleets[3]}`));
    expect(ops.value.statusCode).toBe(200);
    expect(ops.blocked, 'drones-operators: longest stretch of work (ms)').toBeLessThan(BLOCK_MS);
    const o = ops.value.json();
    // Per drone of the fleet and per pilot (of its drones' flights): the plain sums.
    const perDrone = new Map(
      db
        .all<{ id: string; n: number; t: number; h: number | null; p: number }>(
          `SELECT d.id, COUNT(f.id) AS n, COALESCE(SUM(f.duration_s), 0) AS t, AVG(f.health_score) AS h, COUNT(DISTINCT f.pilot_id) AS p
             FROM drones d LEFT JOIN flights f ON f.drone_id = d.id WHERE d.org_id = ? AND d.fleet_id = ? GROUP BY d.id`,
          u.orgId,
          fleets[3],
        )
        .map((r) => [r.id, r]),
    );
    expect(o.drones).toHaveLength(perDrone.size);
    for (const x of o.drones) {
      const want = perDrone.get(x.droneId)!;
      expect([x.flights, x.pilots, x.avgHealthScore]).toEqual([want.n, want.p, want.h === null ? null : Math.round(want.h)]);
      expect(x.flightTimeS).toBeCloseTo(want.t, 6);
    }
    const perPilot = new Map(
      db
        .all<{ id: string; n: number; t: number; dr: number; l: number }>(
          `SELECT f.pilot_id AS id, COUNT(*) AS n, SUM(f.duration_s) AS t, COUNT(DISTINCT f.drone_id) AS dr, MAX(f.duration_s) AS l
             FROM flights f WHERE f.org_id = ? AND f.pilot_id IS NOT NULL AND f.drone_id IN (SELECT id FROM drones WHERE fleet_id = ?) GROUP BY f.pilot_id`,
          u.orgId,
          fleets[3],
        )
        .map((r) => [r.id, r]),
    );
    for (const x of o.operators) {
      const want = perPilot.get(x.userId);
      expect([x.flights, x.dronesFlown, x.longestFlightS]).toEqual([want?.n ?? 0, want?.dr ?? 0, want?.l ?? 0]);
      expect(x.flightTimeS).toBeCloseTo(want?.t ?? 0, 6);
    }
    // Most flight time first.
    expect(o.drones.map((x: { flightTimeS: number }) => x.flightTimeS)).toEqual([...o.drones.map((x: { flightTimeS: number }) => x.flightTimeS)].sort((a, b) => b - a));
  }, 120_000);

  it('the flight logs and locations: counted and paged in the index, with what was checked compliant – the event loop never held long', async () => {
    const { db } = s.ctx;
    const list = await blockedWhile(() => get(`${org}/flights?limit=500&offset=${FLIGHTS - 300}`));
    expect(list.value.statusCode).toBe(200);
    expect(list.blocked, 'flight logs: longest stretch of work (ms)').toBeLessThan(BLOCK_MS);
    const l = list.value.json();
    expect([l.total, l.items.length]).toEqual([FLIGHTS, 300]);
    const oldest = db.all<{ id: string }>('SELECT id FROM flights WHERE org_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 300 OFFSET ?', u.orgId, FLIGHTS - 300).map((r) => r.id);
    expect(l.items.map((x: { id: string }) => x.id)).toEqual(oldest);
    const loc = await blockedWhile(() => get(`${org}/analytics/locations?${range}&compliance=non_compliant&limit=100`));
    expect(loc.value.statusCode).toBe(200);
    expect(loc.blocked, 'locations: longest stretch of work (ms)').toBeLessThan(BLOCK_MS);
    const want = db.get<{ n: number; c: number; nc: number }>(
      `SELECT COUNT(*) AS n, SUM(json_extract(compliance, '$.compliant') = 1) AS c, SUM(json_extract(compliance, '$.compliant') = 0) AS nc FROM flights WHERE org_id = ? AND start_lat IS NOT NULL`,
      u.orgId,
    )!;
    const x = loc.value.json();
    expect(x.summary).toEqual({ flights: want.n, compliant: want.c, nonCompliant: want.nc, unchecked: want.n - want.c - want.nc });
    expect(x.total).toBe(want.nc);
    expect(x.points.every((p: { compliant: boolean | null }) => p.compliant === false)).toBe(true);
  }, 120_000);

  it('the trends, the heatmap, the maintenance overview and the drone list: the event loop never held long', async () => {
    for (const path of [`${org}/analytics/trends?metric=batteryRatePctPerMin&${range}`, `${org}/analytics/heatmap?${range}`, `${org}/maintenance`, `${org}/drones`]) {
      const r = await blockedWhile(() => get(path));
      expect(r.value.statusCode, path).toBe(200);
      expect(r.blocked, `${path}: longest stretch of work (ms)`).toBeLessThan(BLOCK_MS);
    }
    const listed = (await get(`${org}/drones`)).json();
    expect(listed).toHaveLength(drones.length);
    expect(listed.map((d: { name: string }) => d.name)).toEqual([...listed.map((d: { name: string }) => d.name)].sort());
    // Many drones of few flights each (and a task each): the overview a drone at a time too.
    const many = await signup(s.app, { name: 'Mo Many' });
    const { db } = s.ctx;
    db.tx(() => {
      for (let k = 0; k < 800; k++) {
        const id = randomUUID();
        db.run('INSERT INTO drones (id, org_id, name, link_key_hash, link_key_prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, many.orgId, `Small ${k}`, randomUUID(), 'k', iso(now));
        for (let j = 0; j < k % 20; j++) {
          db.run(`INSERT INTO flights (id, org_id, drone_id, source, status, started_at, duration_s, created_at) VALUES (?, ?, ?, 'upload', 'completed', ?, 900, ?)`, randomUUID(), many.orgId, id, iso(now - j * DAY), iso(now));
        }
        db.run(
          `INSERT INTO maintenance_tasks (id, org_id, drone_id, name, interval_hours, notes, last_done_at, base_at, created_at, updated_at) VALUES (?, ?, ?, 'Props', 3, '', ?, ?, ?, ?)`,
          randomUUID(),
          many.orgId,
          id,
          iso(now - 30 * DAY),
          iso(now - 30 * DAY),
          iso(now),
          iso(now),
        );
      }
    });
    const overview = await blockedWhile(() => s.app.inject({ method: 'GET', url: `/api/v2/organisations/${many.orgId}/maintenance`, headers: { cookie: many.cookie } }));
    expect(overview.value.statusCode).toBe(200);
    expect(overview.blocked, 'maintenance of many drones: longest stretch of work (ms)').toBeLessThan(BLOCK_MS);
    expect(overview.value.json().drones).toHaveLength(800);
  }, 120_000);

  it('filters that keep few of the flights – a drone\'s, a pilot\'s, an idle fleet\'s – and the Fleet map never hold the loop', async () => {
    const { db } = s.ctx;
    // An idle fleet: one drone that never flew.
    const idle = randomUUID();
    db.run('INSERT INTO fleets (id, org_id, name, description, created_at) VALUES (?, ?, ?, ?, ?)', idle, u.orgId, 'Idle fleet', '', iso(now));
    db.run('INSERT INTO drones (id, org_id, fleet_id, name, link_key_hash, link_key_prefix, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', randomUUID(), u.orgId, idle, 'Idle drone', randomUUID(), 'k', iso(now));
    const rare = db.get<{ p: string }>('SELECT pilot_id AS p FROM flights WHERE org_id = ? AND pilot_id IS NOT NULL GROUP BY pilot_id ORDER BY COUNT(*), pilot_id LIMIT 1', u.orgId)!.p;
    const paths = [
      `${org}/analytics/dashboard?${range}&fleetId=${idle}`,
      `${org}/analytics/heatmap?${range}&fleetId=${idle}`,
      `${org}/analytics/trends?metric=healthScore&${range}&droneId=${drones[17]}`,
      `${org}/analytics/trends?metric=batteryRatePctPerMin&${range}&fleetId=${idle}`,
      `${org}/reports/flights?${range}&droneId=${drones[17]}`,
      `${org}/reports/flights?${range}&pilotId=${rare}`,
      // Twice: the flights' tracks are stored the first time (and read as stored the second).
      `${org}/fleet/tracks?days=60`,
      `${org}/fleet/tracks?days=60`,
    ];
    // Tried again, the Fleet map's first time finds the tracks it stored unstored again.
    const unstored = new Set(db.all<{ id: string }>('SELECT id FROM flights WHERE org_id = ? AND track_preview IS NULL', u.orgId).map((r) => r.id));
    const unstore = () => {
      const ids = db.all<{ id: string }>('SELECT id FROM flights WHERE org_id = ? AND track_preview IS NOT NULL', u.orgId).map((r) => r.id).filter((id) => unstored.has(id));
      for (let i = 0; i < ids.length; i += 500) {
        const part = ids.slice(i, i + 500);
        db.run(`UPDATE flights SET track_preview = NULL WHERE id IN (${part.map(() => '?').join(',')})`, ...part);
      }
    };
    for (const [i, path] of paths.entries()) {
      const r = await leastBlocked(() => get(path), SPARSE_BLOCK_MS, path.includes('fleet/tracks') && paths.indexOf(path) === i ? unstore : undefined);
      expect(r.value.statusCode, `${path}: ${r.value.body.slice(0, 200)}`).toBe(200);
      expect(r.blocked, `${path}: longest stretch of work (ms)`).toBeLessThan(SPARSE_BLOCK_MS);
    }
  });

  it('the report: flights flown with overdue maintenance as checked one by one; a period of more flights than a report holds is refused, saying so', async () => {
    const { db } = s.ctx;
    // Overdue at each flight's start, from the drone's tasks, completions and flights read once.
    const lookup = new OverdueLookup(db);
    const flights = db.all<{ drone_id: string; started_at: string }>('SELECT drone_id, started_at FROM flights WHERE org_id = ? AND drone_id IN (' + drones.slice(0, 80).map(() => '?').join(',') + ')', u.orgId, ...drones.slice(0, 80));
    let overdue = 0;
    for (const f of flights) {
      runAtOnce(lookup.prepare(f.drone_id));
      const got = lookup.at(f.drone_id, f.started_at);
      expect(got).toEqual(s.ctx.maintenance.overdueAt(f.drone_id, f.started_at));
      if (got.length) overdue++;
    }
    expect(overdue).toBeGreaterThan(100);
    // The latest 30 days: fewer flights than a report holds (most of them of one pilot).
    const since = iso(now - 30 * DAY);
    const recent = `from=${encodeURIComponent(since)}&to=${encodeURIComponent(iso(now + DAY))}`;
    const n = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM flights WHERE org_id = ? AND started_at >= ?', u.orgId, since)!.n;
    expect(n).toBeLessThan(REPORT_MAX_FLIGHTS);
    expect(n).toBeGreaterThan(12_000);
    const report = await blockedWhile(() => get(`${org}/reports/flights?${recent}`));
    expect(report.value.statusCode).toBe(200);
    expect(report.blocked, 'report: longest stretch of work (ms)').toBeLessThan(BLOCK_MS);
    const r = report.value.json();
    expect(r.summary.flights).toBe(n);
    expect(r.flights).toHaveLength(n);
    expect(r.performance.byPilot.reduce((k: number, p: { flights: number }) => k + p.flights, 0)).toBe(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM flights WHERE org_id = ? AND started_at >= ? AND pilot_id IS NOT NULL', u.orgId, since)!.n);
    // The whole period: refused.
    const all = await get(`${org}/reports/flights?${range}`);
    expect(all.statusCode).toBe(400);
    expect(all.json().message).toBe(`The report would cover ${FLIGHTS} flights – at most ${REPORT_MAX_FLIGHTS} fit in one: choose a shorter period, or a fleet, drone or pilot`);
    // Asked first (as the Reports page does): how many it would cover, and how many one can – no refusal.
    const counted = await get(`${org}/reports/flights/count?${range}`);
    expect(counted.statusCode).toBe(200);
    expect(counted.json()).toMatchObject({ flights: FLIGHTS, max: REPORT_MAX_FLIGHTS });
    const oneDrone = await get(`${org}/reports/flights/count?${range}&droneId=${drones[17]}`);
    expect(oneDrone.json().flights).toBe(s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM flights WHERE drone_id = ?', drones[17])!.n);
  }, 120_000);

  it('whether a flight was compliant is kept from its compliance check – whoever writes it', () => {
    const { db } = s.ctx;
    const id = randomUUID();
    db.run(`INSERT INTO flights (id, org_id, drone_id, source, status, started_at, created_at, compliance) VALUES (?, ?, ?, 'upload', 'completed', ?, ?, ?)`, id, u.orgId, drones[0], iso(now), iso(now), JSON.stringify({ compliant: false, violations: [] }));
    const compliant = () => db.get<{ c: number | null }>('SELECT compliant AS c FROM flights WHERE id = ?', id)!.c;
    expect(compliant()).toBe(0);
    db.run('UPDATE flights SET compliance = ? WHERE id = ?', JSON.stringify(checkCompliance({ samples: [], maxAltitudeM: 120, zones: [], authorizations: [], geofence: null })), id);
    expect(compliant()).toBe(1);
    db.run("UPDATE flights SET compliance = 'not json' WHERE id = ?", id);
    expect(compliant()).toBeNull();
    db.run('UPDATE flights SET compliance = NULL WHERE id = ?', id);
    expect(compliant()).toBeNull();
    db.run('DELETE FROM flights WHERE id = ?', id);
  });
});

describe('counting and paging in windows of the flights\' start (flights/windows.ts)', () => {
  it('counts and pages as one plain query would – whatever the window size, the bounds and the flights started at the same moment', async () => {
    const { db } = s.ctx;
    const w = await signup(s.app, { name: 'Wendy Windows' });
    const ds = [randomUUID(), randomUUID(), randomUUID()];
    const T = Date.parse('2026-03-01T00:00:00.000Z');
    // Few distinct starts (many flights at each), some unique ones; every kind of flight.
    const starts = [...Array.from({ length: 12 }, (_, k) => iso(T + k * 60_000)), ...Array.from({ length: 30 }, (_, k) => iso(T + 3_600_000 + k * 7_000))];
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    db.tx(() => {
      for (const [k, d] of ds.entries()) db.run('INSERT INTO drones (id, org_id, fleet_id, name, link_key_hash, link_key_prefix, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)', d, w.orgId, `W${k}`, randomUUID(), 'k', iso(T));
      for (let n = 0; n < 700; n++) {
        const c = random();
        db.run(
          `INSERT INTO flights (id, org_id, drone_id, pilot_id, source, status, started_at, duration_s, distance_m, start_lat, start_lon, compliance, created_at)
           VALUES (?, ?, ?, ?, 'upload', ?, ?, 60, 100, ?, ?, ?, ?)`,
          randomUUID(),
          w.orgId,
          ds[Math.floor(random() * 3)]!,
          random() < 0.5 ? w.userId : null,
          random() < 0.8 ? 'completed' : 'processing',
          starts[n < 500 ? Math.floor(random() * 12) : 12 + Math.floor(random() * 30)]!,
          random() < 0.1 ? null : HOME.lat,
          HOME.lon,
          c < 0.25 ? null : JSON.stringify({ compliant: c < 0.7, violations: [] }),
          iso(T),
        );
      }
    });
    type Counts = { flights: number; compliant: number; unchecked: number };
    const cases: { from: string | null; to: string | null; where: string; args: string[]; pageWhere: string; key: keyof Counts; order: string }[] = [
      { from: null, to: null, where: '', args: [], pageWhere: '', key: 'flights', order: 'f.started_at DESC, f.rowid DESC' },
      { from: starts[3]!, to: starts[9]!, where: ' AND f.start_lat IS NOT NULL', args: [], pageWhere: ' AND f.compliant = 1', key: 'compliant', order: 'f.started_at DESC, f.id' },
      { from: starts[0]!, to: starts[41]!, where: ' AND f.drone_id = ?', args: [ds[1]!], pageWhere: ' AND f.compliant IS NULL', key: 'unchecked', order: 'f.started_at DESC, f.id' },
      { from: starts[5]!, to: starts[5]!, where: " AND f.status = 'completed' AND f.pilot_id = ?", args: [w.userId], pageWhere: '', key: 'flights', order: 'f.started_at DESC, f.rowid DESC' },
      { from: starts[20]!, to: null, where: '', args: [], pageWhere: '', key: 'flights', order: 'f.started_at DESC, f.rowid DESC' },
    ];
    const before = { ...windows };
    try {
      for (const size of [1, 2, 3, 7, 64, 4000]) {
        windows.size = size;
        for (const c of cases) {
          const bounds = `${c.from === null ? '' : ' AND f.started_at >= ?'}${c.to === null ? '' : ' AND f.started_at <= ?'}`;
          const bArgs = [...(c.from === null ? [] : [c.from]), ...(c.to === null ? [] : [c.to])];
          const plain = db.get<Counts>(
            `SELECT COUNT(*) AS flights, COALESCE(SUM(f.compliant = 1), 0) AS compliant, COALESCE(SUM(f.compliant IS NULL), 0) AS unchecked FROM flights f WHERE f.org_id = ?${bounds}${c.where}`,
            w.orgId,
            ...bArgs,
            ...c.args,
          )!;
          for (const [offset, limit] of [[0, 10], [0, 1000], [37, 25], [150, 300], [plain[c.key] - 3, 10], [plain[c.key] + 5, 10]] as const) {
            const page = runAtOnce(
              periodPageSteps<Counts>(db, {
                orgId: w.orgId,
                from: c.from,
                to: c.to,
                where: c.where,
                args: c.args,
                sums: 'COUNT(*) AS flights, SUM(f.compliant = 1) AS compliant, SUM(f.compliant IS NULL) AS unchecked',
                keys: ['flights', 'compliant', 'unchecked'],
                pageWhere: c.pageWhere,
                pageCount: (x) => x[c.key],
                order: c.order,
                offset: Math.max(0, offset),
                limit,
              }),
            );
            const expected = db
              .all<{ rid: number }>(`SELECT f.rowid AS rid FROM flights f WHERE f.org_id = ?${bounds}${c.where}${c.pageWhere} ORDER BY ${c.order} LIMIT ? OFFSET ?`, w.orgId, ...bArgs, ...c.args, limit, Math.max(0, offset))
              .map((r) => r.rid);
            expect(page.sums, `window ${size}, ${JSON.stringify(c)}`).toEqual(plain);
            expect(page.rowids, `window ${size}, offset ${offset}, limit ${limit}, ${JSON.stringify(c)}`).toEqual(expected);
          }
        }
        // Read in windows, either way: the rows plain SQL gives, in its order.
        windows.rows = size;
        for (const c of cases) {
          const bounds = `${c.from === null ? '' : ' AND f.started_at >= ?'}${c.to === null ? '' : ' AND f.started_at <= ?'}`;
          const bArgs = [...(c.from === null ? [] : [c.from]), ...(c.to === null ? [] : [c.to])];
          for (const dir of ['asc', 'desc'] as const) {
            const order = dir === 'asc' ? 'f.started_at, f.rowid' : 'f.started_at DESC, f.rowid DESC';
            const read = [...flightsInWindows<{ rid: number } | null>(db, { orgId: w.orgId, from: c.from, to: c.to, dir, select: 'f.rowid AS rid', where: `${c.where}${c.pageWhere}`, args: c.args, order })]
              .filter((r): r is { rid: number } => r !== null)
              .map((r) => r.rid);
            const plain = db.all<{ rid: number }>(`SELECT f.rowid AS rid FROM flights f WHERE f.org_id = ?${bounds}${c.where}${c.pageWhere} ORDER BY ${order}`, w.orgId, ...bArgs, ...c.args).map((r) => r.rid);
            expect(read, `rows in windows of ${size}, ${dir}, ${JSON.stringify(c)}`).toEqual(plain);
          }
        }
        // Through the flight list and Flight Locations: the same pages and totals as plain SQL, deep into them.
        const call = async (path: string) => {
          const r = await s.app.inject({ method: 'GET', url: `/api/v2/organisations/${w.orgId}/${path}`, headers: { cookie: w.cookie } });
          expect(r.statusCode, r.body).toBe(200);
          return r.json();
        };
        const list = await call('flights?limit=40&offset=610');
        expect(list.total).toBe(700);
        expect(list.items.map((f: { id: string }) => f.id)).toEqual(
          db.all<{ id: string }>('SELECT id FROM flights WHERE org_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 40 OFFSET 610', w.orgId).map((r) => r.id),
        );
        const period = `from=${encodeURIComponent(starts[2]!)}&to=${encodeURIComponent(starts[30]!)}`;
        const locations = await call(`analytics/locations?${period}&compliance=non_compliant&limit=30&offset=40`);
        const inPeriod = 'org_id = ? AND started_at >= ? AND started_at <= ? AND start_lat IS NOT NULL';
        const counts = db.get<{ n: number; c: number; nc: number }>(`SELECT COUNT(*) AS n, SUM(compliant = 1) AS c, SUM(compliant = 0) AS nc FROM flights WHERE ${inPeriod}`, w.orgId, starts[2]!, starts[30]!)!;
        expect(locations.summary).toEqual({ flights: counts.n, compliant: counts.c, nonCompliant: counts.nc, unchecked: counts.n - counts.c - counts.nc });
        expect(locations.total).toBe(counts.nc);
        expect(locations.points.map((p: { flightId: string }) => p.flightId)).toEqual(
          db.all<{ id: string }>(`SELECT id FROM flights WHERE ${inPeriod} AND compliant = 0 ORDER BY started_at DESC, id LIMIT 30 OFFSET 40`, w.orgId, starts[2]!, starts[30]!).map((r) => r.id),
        );
      }
    } finally {
      Object.assign(windows, before);
    }
  });
});

describe('flights read by their rowid in a later step', () => {
  it('are only ever the organisation\'s own – a deleted flight\'s rowid can go to another organisation\'s next one', async () => {
    const { db } = s.ctx;
    const a = await signup(s.app, { name: 'Rowan Rowid' });
    const b = await signup(s.app, { name: 'Bea Rowid' });
    const droneOf = (orgId: string) => {
      const id = randomUUID();
      db.run('INSERT INTO drones (id, org_id, fleet_id, name, link_key_hash, link_key_prefix, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)', id, orgId, 'R', randomUUID(), 'k', iso(now));
      return id;
    };
    const fly = (orgId: string, droneId: string) => {
      const id = randomUUID();
      db.run(`INSERT INTO flights (id, org_id, drone_id, source, status, started_at, start_lat, start_lon, created_at) VALUES (?, ?, ?, 'upload', 'completed', ?, 25, 121, ?)`, id, orgId, droneId, iso(now), iso(now));
      return { id, rid: db.get<{ r: number }>('SELECT rowid AS r FROM flights WHERE id = ?', id)!.r };
    };
    // A's newest flight is found (its rowid the highest), then deleted; B's next flight takes the rowid.
    const mine = fly(a.orgId, droneOf(a.orgId));
    db.run('DELETE FROM flights WHERE id = ?', mine.id);
    const theirs = fly(b.orgId, droneOf(b.orgId));
    expect(theirs.rid).toBe(mine.rid);
    expect(runAtOnce(flightsByRowid(db, a.orgId, [mine.rid], (r) => r.id))).toEqual([]);
    expect(runAtOnce(flightsByRowid(db, b.orgId, [mine.rid], (r) => r.id))).toEqual([theirs.id]);
  });

  it("are only those the lookup still keeps – a rowid taken by another drone's flight of another time, or another fleet's drone, is not listed", async () => {
    const { db } = s.ctx;
    const o = await signup(s.app, { name: 'Lou Lookup' });
    const call = api(s.app, o);
    const org = `/api/v2/organisations/${o.orgId}`;
    const fleet = (name: string) => {
      const id = randomUUID();
      db.run('INSERT INTO fleets (id, org_id, name, created_at) VALUES (?, ?, ?, ?)', id, o.orgId, name, iso(now));
      return id;
    };
    const [f1, f2] = [fleet('One'), fleet('Two')];
    const drone = (fleetId: string, name: string) => {
      const id = randomUUID();
      db.run('INSERT INTO drones (id, org_id, fleet_id, name, link_key_hash, link_key_prefix, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, o.orgId, fleetId, name, randomUUID(), 'k', iso(now));
      return id;
    };
    const x = drone(f1, 'X');
    const y = drone(f2, 'Y');
    const fly = (droneId: string, at: string, located: boolean) => {
      const id = randomUUID();
      db.run(
        `INSERT INTO flights (id, org_id, drone_id, source, status, started_at, start_lat, start_lon, created_at) VALUES (?, ?, ?, 'upload', 'completed', ?, ?, ?, ?)`,
        id,
        o.orgId,
        droneId,
        at,
        located ? 25 : null,
        located ? 121 : null,
        iso(now),
      );
      return id;
    };
    const from = iso(now - 2 * DAY);
    const to = iso(now + 60_000);
    // Right after the rows were found (before they are read): the newest of X's (the highest rowid)
    // deleted, and another flight – kept by all but one condition of the lookup – takes its rowid.
    // (`nth`: after the lookup of that many – the dashboard looks for its alerts first, reading them
    // in the same step, then for its recent flights.)
    const swapped = async <T>(request: () => Promise<T>, next: { droneId: string; at: string; located: boolean }, nth = 1): Promise<{ res: T; theirs: string }> => {
      const mine = [fly(x, iso(now - DAY), true), fly(x, iso(now - DAY / 2), true), fly(x, iso(now - 60_000), true)];
      const all = db.all.bind(db);
      let theirs = '';
      let seen = 0;
      const spy = vi.spyOn(db, 'all').mockImplementation(((sql: string, ...args: unknown[]) => {
        const out = all(sql, ...(args as never[]));
        if (!theirs && sql.startsWith('SELECT f.rowid AS rid FROM flights f WHERE f.org_id = ?') && args[0] === o.orgId && ++seen === nth) {
          const rid = db.get<{ r: number }>('SELECT rowid AS r FROM flights WHERE id = ?', mine[2])!.r;
          db.run('DELETE FROM flights WHERE id = ?', mine[2]);
          theirs = fly(next.droneId, next.at, next.located);
          expect(db.get<{ r: number }>('SELECT rowid AS r FROM flights WHERE id = ?', theirs)!.r).toBe(rid);
        }
        return out;
      }) as typeof db.all);
      try {
        const res = await request();
        expect(theirs).not.toBe('');
        return { res, theirs };
      } finally {
        spy.mockRestore();
      }
    };
    const q = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    // X's own flight – of 2019, before the period.
    const list = await swapped(() => call('GET', `${org}/flights?droneId=${x}&${q}`), { droneId: x, at: '2019-06-01T10:00:00.000Z', located: true });
    const items = list.res.json().items as { id: string; droneId: string; startedAt: string }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((f) => f.droneId === x && f.startedAt >= from)).toBe(true);
    expect(items.map((f) => f.id)).not.toContain(list.theirs);
    // Y's – of the period, with no position (as the review found it: a point with no position).
    const places = await swapped(() => call('GET', `${org}/analytics/locations?droneId=${x}&${q}`), { droneId: y, at: iso(now - DAY / 4), located: false });
    const points = places.res.json().points as { flightId: string; lat: number | null }[];
    expect(points.length).toBeGreaterThan(0);
    expect(points.every((p) => p.lat !== null)).toBe(true);
    expect(points.map((p) => p.flightId)).not.toContain(places.theirs);
    // Y's – of the period, in fleet Two.
    const dash = await swapped(() => call('GET', `${org}/analytics/dashboard?fleetId=${f1}&${q}`), { droneId: y, at: iso(now - DAY / 4), located: true }, 2);
    const recent = dash.res.json().recentFlights as { id: string; droneId: string }[];
    expect(recent.length).toBeGreaterThan(0);
    expect(recent.every((f) => f.droneId === x)).toBe(true);
    expect(recent.map((f) => f.id)).not.toContain(dash.theirs);
    // The drones of a fleet: the last of fleet One deleted once its rows were found – fleet Two's new
    // drone takes its rowid.
    const last = drone(f1, 'Z');
    const lastRid = db.get<{ rid: number }>('SELECT rowid AS rid FROM drones WHERE id = ?', last)!.rid;
    const all = db.all.bind(db);
    let other = '';
    const spy = vi.spyOn(db, 'all').mockImplementation(((sql: string, ...args: unknown[]) => {
      const out = all(sql, ...(args as never[]));
      if (!other && sql.startsWith('SELECT d.rowid AS rid FROM drones d') && args[0] === o.orgId) {
        db.run('DELETE FROM drones WHERE id = ?', last);
        other = drone(f2, 'Not of One');
      }
      return out;
    }) as typeof db.all);
    let fleetOne;
    try {
      fleetOne = (await call('GET', `${org}/drones?fleetId=${f1}`)).json() as { id: string; name: string }[];
    } finally {
      spy.mockRestore();
    }
    expect(other).not.toBe('');
    expect(db.get<{ rid: number }>('SELECT rowid AS rid FROM drones WHERE id = ?', other)!.rid).toBe(lastRid);
    expect(fleetOne.map((d) => d.name)).toEqual(['X']);
  });
});

describe('the maintenance check of every drone, a page at a time', () => {
  it('goes through every task and every drone of every organisation – more than a page of each – and a single drone by itself', async () => {
    const { db } = s.ctx;
    const m = await signup(s.app, { name: 'Max Maintenance' });
    const T = new Date(now - 30 * DAY).toISOString();
    const mine: string[] = [];
    db.tx(() => {
      for (let k = 0; k < 250; k++) {
        const id = randomUUID();
        mine.push(id);
        db.run('INSERT INTO drones (id, org_id, fleet_id, name, link_key_hash, link_key_prefix, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)', id, m.orgId, `M${k}`, randomUUID(), 'k', T);
      }
      // Overdue by days (every 1 day, last done 30 days ago): more than two pages of tasks.
      for (let k = 0; k < 1100; k++) {
        db.run(
          `INSERT INTO maintenance_tasks (id, org_id, drone_id, name, interval_hours, interval_flights, interval_days, notes, last_done_at, last_done_hours, last_done_flights, base_at, base_hours, base_flights, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, NULL, 1, '', ?, 0, 0, ?, 0, 0, ?, ?)`,
          randomUUID(),
          m.orgId,
          mine[k % mine.length]!,
          `Check ${k}`,
          T,
          T,
          T,
          T,
        );
      }
      // A stale predictive alert on every drone of the server: cleared when its drone is checked.
      for (const r of db.all<{ id: string }>('SELECT id FROM drones')) db.run("INSERT INTO maintenance_alerts (drone_id, key, level, at) VALUES (?, 'stale', 'action', ?)", r.id, T);
    });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM drones')!.n).toBeGreaterThan(500);
    // One drone by itself: only its own.
    s.ctx.maintenance.check(mine[0]!);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM maintenance_alerts WHERE key = 'stale'")!.n).toBe(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM drones')!.n - 1);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM maintenance_tasks WHERE org_id = ? AND notified_status = 'overdue'", m.orgId)!.n).toBe(Math.ceil(1100 / 250));
    // Every drone and every task.
    await s.ctx.maintenance.checkAsync();
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM maintenance_alerts WHERE key = 'stale'")!.n).toBe(0);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM maintenance_tasks WHERE org_id = ? AND notified_status = 'overdue'", m.orgId)!.n).toBe(1100);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE org_id = ? AND code = 'maintenance_overdue'", m.orgId)!.n).toBe(1100);
  });
});
