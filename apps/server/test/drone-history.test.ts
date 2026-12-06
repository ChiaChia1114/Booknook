/**
 * A drone's history a page at a time (flights/drone-totals.ts, maintenance-service.ts, migration 26):
 * its flights in the order of their start – those started at the same moment in the order of their
 * id – each page read from where the last one ended, in the index of its flights; what they add up
 * to (its page and the drone list: flights, flight time, distance, battery cycles and health, health
 * score) and its maintenance (hours and flights, the tasks overdue at a past moment, the trends of
 * its health metrics) as one plain query of its flights gives them – however many share a start –
 * and a drone of a long history never holds the event loop long.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HEALTH_INDICATORS } from '@athena-sky/shared';
import { Db, type Param } from '../src/db/database';
import { DRONE_FLIGHTS_PAGE, droneFlightPages, droneTotalsSteps, healthAverage } from '../src/flights/drone-totals';
import { OverdueLookup } from '../src/maintenance/maintenance-service';
import { runAtOnce } from '../src/lib/slice';
import { api, blockedWhile, signup, startServer, type Session, type TestServer } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
/**
 * The longest the server's thread may work without a turn of its event loop while a drone of a long
 * history is read (ms, CPU time): its 60,000 flights read at once took ~100 ms.
 */
const BLOCK_MS = 40;

let s: TestServer;
let owner: Session;
let o: string;
let call: ReturnType<typeof api>;

/** A drone of 2,345 flights, three started at each moment; another one's started at the same moments. */
let tern: { id: string };
let skua: { id: string };
const TERN_FLIGHTS = 2_345;
const FROM = Date.parse('2026-03-01T00:00:00.000Z');

let seed = 52;
const random = () => {
  seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
  return seed / 4_294_967_296;
};

interface FlightSpec {
  startedAt: string;
  durationS: number;
  distanceM: number;
  health: number | null;
  batteryStart: number | null;
  batteryEnd: number | null;
  status: string;
  metrics: Record<string, number> | null;
}

/** `n` flights of varied figures, `together` started at each moment (one an hour from `from`) – listed in no particular order. */
function variedFlights(n: number, from: number, together: number): FlightSpec[] {
  const out = Array.from({ length: n }, (_, i): FlightSpec => ({
    startedAt: iso(from + Math.floor(i / together) * HOUR),
    // Some shorter than a minute (no battery rate) – in whole hundredths of an hour (36 s): the
    // hours as rounded are the same however they were added.
    durationS: 36 * Math.floor(random() * 84),
    distanceM: random() * 9000,
    health: random() < 0.25 ? null : Math.round(random() * 1000) / 10,
    batteryStart: random() < 0.1 ? null : 40 + Math.floor(random() * 61),
    // Some above the start (charged meanwhile: none used).
    batteryEnd: random() < 0.1 ? null : Math.floor(random() * 101),
    status: random() < 0.05 ? 'in_progress' : random() < 0.1 ? 'aborted' : 'completed',
    metrics: random() < 0.3 ? null : { vibrationMean: random() * 40, motorImbalance: random() * 0.2, voltageSagPerCell: random() * 0.5, batteryRatePctPerMin: random() * 8 },
  }));
  // Recorded in no particular order: the order read is never the order written.
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function addFlights(droneId: string, flights: FlightSpec[]): void {
  const { db } = s.ctx;
  db.tx(() => {
    for (const f of flights) {
      const id = randomUUID();
      db.run(
        `INSERT INTO flights (id, org_id, drone_id, source, status, started_at, duration_s, distance_m, battery_start, battery_end, health_score, created_at)
         VALUES (?, ?, ?, 'upload', ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        owner.orgId,
        droneId,
        f.status,
        f.startedAt,
        f.durationS,
        f.distanceM,
        f.batteryStart,
        f.batteryEnd,
        f.health,
        f.startedAt,
      );
      if (f.metrics) db.run("INSERT INTO flight_analyses (flight_id, score, findings, metrics, computed_at) VALUES (?, 80, '[]', ?, ?)", id, JSON.stringify(f.metrics), f.startedAt);
    }
  });
}

/** The statements `f` reads through `db` (`all`), with their arguments. */
function readsOf<T>(db: Db, f: () => T): { value: T; reads: { sql: string; args: Param[] }[] } {
  const reads: { sql: string; args: Param[] }[] = [];
  const all = Db.prototype.all as (this: Db, sql: string, ...args: Param[]) => unknown;
  (db as unknown as Record<string, unknown>).all = (sql: string, ...args: Param[]) => {
    reads.push({ sql, args });
    return all.call(db, sql, ...args);
  };
  try {
    return { value: f(), reads };
  } finally {
    Reflect.deleteProperty(db, 'all');
  }
}

const planOf = (sql: string, args: Param[]) => s.ctx.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((r) => r.detail);

beforeAll(async () => {
  s = await startServer();
  owner = await signup(s.app, { name: 'Hana History' });
  o = `/api/v2/organisations/${owner.orgId}`;
  call = api(s.app, owner);
  const add = async (name: string) => (await call('POST', `${o}/drones`, { name, model: 'X4' })).json() as { id: string };
  tern = await add('Tern');
  skua = await add('Skua');
  addFlights(tern.id, variedFlights(TERN_FLIGHTS, FROM, 3));
  // Another drone's flights started at the same moments: never read as the first one's.
  addFlights(skua.id, variedFlights(600, FROM, 2));
});
afterAll(async () => {
  await s.close();
});

describe("A drone's flights", () => {
  it('are read a page at a time in the order of their start (those started at the same moment by their id), each page from where the last ended – in the index, however many share a start', () => {
    const { db } = s.ctx;
    const order = (before?: string) =>
      db.all<{ id: string }>(`SELECT id FROM flights WHERE drone_id = ?${before === undefined ? '' : ' AND started_at < ?'} ORDER BY started_at, id`, tern.id, ...(before === undefined ? [] : [before])).map((r) => r.id);
    const starts = db.all<{ t: string }>('SELECT DISTINCT started_at AS t FROM flights WHERE drone_id = ? ORDER BY 1', tern.id).map((r) => r.t);
    expect(starts).toHaveLength(Math.ceil(TERN_FLIGHTS / 3));
    // Pages ending within the flights of a moment (7, the page sizes of the code – 1000 and 2000:
    // neither a multiple of 3), and as many flights as pages hold (2345 = 7 × 335 = 5 × 469).
    for (const pageSize of [1, 2, 5, 7, 1000, DRONE_FLIGHTS_PAGE, 2000, 2345, 5000]) {
      for (const before of [undefined, '0000', starts[0], starts[1], starts[333], starts[334], starts.at(-1), iso(Date.parse(starts[500]!) + 1), '9999']) {
        const pages = [...droneFlightPages<{ id: string; started_at: string }>(db, tern.id, 'duration_s', before, pageSize)];
        const want = order(before);
        expect(pages.flat().map((f) => f.id), `pages of ${pageSize} before ${before}`).toEqual(want);
        // Full pages, but for the last – and none empty.
        expect(pages.map((p) => p.length)).toEqual(Array.from({ length: Math.ceil(want.length / pageSize) }, (_, i) => Math.min(pageSize, want.length - i * pageSize)));
      }
    }
    // Each page found in the index of the drone's flights in that order – up to `before`, when given:
    // neither read through nor sorted.
    for (const before of [undefined, starts[700]]) {
      const { reads } = readsOf(db, () => [...droneFlightPages(db, tern.id, 'duration_s, distance_m, health_score, battery_start, battery_end, status', before, 1000)]);
      expect(reads.length).toBe(3);
      for (const { sql, args } of reads) {
        expect(planOf(sql, args)).toEqual([`SEARCH flights USING COVERING INDEX flights_drone_history (drone_id=? AND (started_at,id)>(?,?)${before ? ' AND started_at<?' : ''})`]);
      }
    }
  });

  it('add up as one plain query of them gives it – on the drone\'s page and in the drone list', async () => {
    const { db } = s.ctx;
    const one = (sql: string) => db.get<{ v: number | null }>(sql, tern.id)!.v;
    /** The drone's flights (those `where` keeps) in the order of their start. */
    const ordered = (columns: string, where = '1') => `SELECT ${columns} FROM flights WHERE drone_id = ? AND ${where} ORDER BY started_at, id`;
    const finished = "status != 'in_progress'";
    const metered = `${finished} AND battery_start IS NOT NULL AND battery_end IS NOT NULL`;
    const { value: totals, reads } = readsOf(db, () => runAtOnce(droneTotalsSteps(db, tern.id)));
    expect(reads.length).toBe(Math.ceil(TERN_FLIGHTS / DRONE_FLIGHTS_PAGE));
    expect(totals.flights).toBe(TERN_FLIGHTS);
    // Summed in the same order as the database sums: the same to the last bit.
    const time = one(`SELECT SUM(duration_s) AS v FROM (${ordered('duration_s')})`)!;
    const distance = one(`SELECT SUM(distance_m) AS v FROM (${ordered('distance_m')})`)!;
    expect(totals.time.value).toBe(time);
    expect(totals.distance.value).toBe(distance);
    expect(totals.finished).toBe(one(`SELECT COUNT(*) AS v FROM flights WHERE drone_id = ? AND ${finished}`));
    const used = one(`SELECT SUM(MAX(0, battery_start - battery_end)) AS v FROM (${ordered('battery_start, battery_end', metered)})`)!;
    expect(totals.batteryUsedPct).toBe(used);
    const rates = db
      .all<{ r: number }>(`SELECT (battery_start - battery_end) / (duration_s / 60.0) AS r FROM (${ordered('battery_start, battery_end, duration_s', `${metered} AND duration_s >= 60 AND battery_start > battery_end`)})`, tern.id)
      .map((x) => x.r);
    expect(rates.length).toBeGreaterThan(500);
    expect(totals.rates).toEqual({ n: rates.length, first: rates.slice(0, 5), last: rates.slice(-5) });
    const latest = 'SELECT health_score FROM flights WHERE drone_id = ? AND health_score IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT 10';
    expect(totals.health).toEqual(db.all<{ health_score: number }>(latest, tern.id).map((r) => r.health_score));
    const health = one(`SELECT AVG(health_score) AS v FROM (${latest})`)!;
    expect(healthAverage(totals.health)).toBe(health);

    // The drone's page: its flights (those no longer in progress), flight time, distance, battery
    // cycles (packs used), battery health (the first flights' use over the latest's) and health score
    // (of its latest ten flights with one).
    const k = Math.min(5, Math.floor(rates.length / 2));
    const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
    const want = {
      flightCount: totals.finished,
      flightTimeS: time,
      distanceM: distance,
      batteryCycles: Math.round(used) / 100,
      batteryHealthPct: Math.round(Math.max(0, Math.min(100, (100 * mean(rates.slice(0, k))) / mean(rates.slice(-k))))),
      healthScore: Math.round(health),
    };
    const page = (await call('GET', `${o}/drones/${tern.id}`)).json();
    expect(page).toMatchObject(want);
    // The drone list: the same.
    const listed = (await call('GET', `${o}/drones`)).json() as { id: string }[];
    expect(listed.find((d) => d.id === tern.id)).toEqual(page);
    // A drone that never flew, and one whose flights have no health score nor battery readings.
    const idle = (await call('POST', `${o}/drones`, { name: 'Idle' })).json() as { id: string };
    expect(idle).toMatchObject({ flightCount: 0, flightTimeS: 0, distanceM: 0, batteryCycles: 0, batteryHealthPct: null, healthScore: null });
    const bare = (await call('POST', `${o}/drones`, { name: 'Bare' })).json() as { id: string };
    addFlights(bare.id, variedFlights(40, FROM, 4).map((f) => ({ ...f, health: null, batteryStart: null, status: 'completed' })));
    expect((await call('GET', `${o}/drones/${bare.id}`)).json()).toMatchObject({ flightCount: 40, batteryCycles: 0, batteryHealthPct: null, healthScore: null });
  });

  it('give its maintenance as one plain query of them does: hours and flights before any moment, the trends of its latest flights and the tasks overdue at any past moment', () => {
    const { db, maintenance } = s.ctx;
    const starts = db.all<{ t: string }>('SELECT DISTINCT started_at AS t FROM flights WHERE drone_id = ? ORDER BY 1', tern.id).map((r) => r.t);
    const moments = ['0000', starts[0]!, starts[1]!, starts[333]!, starts[334]!, starts[666]!, iso(Date.parse(starts[500]!) + 1), starts.at(-1)!, '9999'];
    for (const before of [undefined, ...moments]) {
      const r = db.get<{ s: number; n: number }>(
        `SELECT COALESCE(SUM(duration_s), 0) AS s, COUNT(*) AS n FROM flights WHERE drone_id = ?${before === undefined ? '' : ' AND started_at < ?'}`,
        tern.id,
        ...(before === undefined ? [] : [before]),
      )!;
      expect(runAtOnce(maintenance.usageSteps(tern.id, before)), `before ${before}`).toEqual({ hours: Math.round((r.s / 3600) * 10) / 10, flights: r.n });
    }

    // The trends: the metrics of its latest flights, at the hours flown up to each – of all of its flights.
    const all = db.all<{ started_at: string; duration_s: number; health_score: number | null; metrics: string | null }>(
      'SELECT f.started_at, f.duration_s, f.health_score, a.metrics FROM flights f LEFT JOIN flight_analyses a ON a.flight_id = f.id WHERE f.drone_id = ? ORDER BY f.started_at, f.id',
      tern.id,
    );
    const trends = (latest: number) => {
      let hours = 0;
      const points = all
        .map((r) => {
          hours += r.duration_s / 3600;
          const m: Record<string, number> = r.metrics ? JSON.parse(r.metrics) : {};
          if (r.health_score !== null) m.healthScore = r.health_score;
          return { hours: Math.round(hours * 100) / 100, at: r.started_at, m };
        })
        .slice(-latest);
      return Object.fromEntries(HEALTH_INDICATORS.map((ind) => [ind.metric, points.filter((p) => Number.isFinite(p.m[ind.metric])).map((p) => ({ hours: p.hours, value: p.m[ind.metric], at: p.at }))]));
    };
    for (const latest of [1, 2, 7, 60, 999, 1000, 1999, 2000, 2001, 2345, 5000]) {
      expect(runAtOnce(maintenance.seriesSteps(tern.id, latest)), `latest ${latest}`).toEqual(trends(latest));
    }
    expect(trends(60).healthScore!.length).toBeGreaterThan(30);
    expect(runAtOnce(maintenance.seriesSteps(randomUUID()))).toEqual(Object.fromEntries(HEALTH_INDICATORS.map((ind) => [ind.metric, []])));

    // Tasks by hours, flights and days, from a moment of its history; completed twice at the same
    // moment (the one recorded last counts).
    const task = (name: string, interval: { hours?: number; flights?: number; days?: number }, base: string) => {
      const id = randomUUID();
      db.run(
        `INSERT INTO maintenance_tasks (id, org_id, drone_id, name, interval_hours, interval_flights, interval_days, notes, last_done_at, base_at, base_hours, base_flights, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?)`,
        id,
        owner.orgId,
        tern.id,
        name,
        interval.hours ?? null,
        interval.flights ?? null,
        interval.days ?? null,
        base,
        base,
        runAtOnce(maintenance.usageSteps(tern.id, base)).hours,
        runAtOnce(maintenance.usageSteps(tern.id, base)).flights,
        base,
        base,
      );
      return id;
    };
    const record = (taskId: string, doneAt: string, hours: number, flights: number) =>
      db.run(
        "INSERT INTO maintenance_records (id, org_id, drone_id, task_id, title, done_at, done_by, hours, flights, notes, created_at) VALUES (?, ?, ?, ?, 'Done', ?, NULL, ?, ?, '', ?)",
        randomUUID(),
        owner.orgId,
        tern.id,
        taskId,
        doneAt,
        hours,
        flights,
        doneAt,
      );
    const props = task('Propellers', { hours: 40 }, starts[100]!);
    const motors = task('Motors', { flights: 90 }, starts[10]!);
    task('Inspection', { days: 9 }, starts[200]!);
    const both = task('Batteries', { hours: 60, flights: 150 }, starts[0]!);
    // Done at a moment flights were started at; twice at the same moment – first as of then, then
    // recorded again as of much later (the latter counts, whatever the order they are found in).
    record(props, starts[300]!, runAtOnce(maintenance.usageSteps(tern.id, starts[300])).hours, 0);
    record(motors, starts[400]!, 0, runAtOnce(maintenance.usageSteps(tern.id, starts[400])).flights);
    record(both, starts[500]!, runAtOnce(maintenance.usageSteps(tern.id, starts[500])).hours, runAtOnce(maintenance.usageSteps(tern.id, starts[500])).flights);
    record(both, starts[500]!, runAtOnce(maintenance.usageSteps(tern.id, starts[700])).hours, runAtOnce(maintenance.usageSteps(tern.id, starts[700])).flights);
    const lookup = new OverdueLookup(db);
    runAtOnce(lookup.prepare(tern.id));
    let overdue = 0;
    let checked = 0;
    for (const t of [...starts, ...starts.map((x) => iso(Date.parse(x) + 1)), ...moments]) {
      const want = maintenance.overdueAt(tern.id, t);
      expect(lookup.at(tern.id, t), `at ${t}`).toEqual(want);
      if (want.length) overdue++;
      checked++;
    }
    expect(overdue).toBeGreaterThan(checked / 4);
    expect(overdue).toBeLessThan(checked);
    // The batteries as completed the second time: not overdue by hours nor flights until long after.
    expect(maintenance.overdueAt(tern.id, starts[600]!)).not.toContain('Batteries');
  });
});

describe('A drone of a long history', () => {
  it('its page, the drone list, its maintenance and what is done to it never hold the event loop long', async () => {
    const long = (await call('POST', `${o}/drones`, { name: 'Albatross' })).json() as { id: string };
    const fleet = (await call('POST', `${o}/fleets`, { name: 'Long haul' })).json() as { id: string };
    expect((await call('PATCH', `${o}/drones/${long.id}`, { fleetId: fleet.id })).statusCode).toBe(200);
    const { db } = s.ctx;
    const from = Date.now() - 80 * DAY;
    db.tx(() => {
      for (let i = 0; i < 60_000; i++) {
        const at = iso(from + Math.floor(i / 2) * 200_000);
        db.run(
          `INSERT INTO flights (id, org_id, drone_id, source, status, started_at, duration_s, distance_m, battery_start, battery_end, health_score, created_at)
           VALUES (?, ?, ?, 'upload', 'completed', ?, 600, 2500.5, 100, 70, 88.5, ?)`,
          randomUUID(),
          owner.orgId,
          long.id,
          at,
          at,
        );
      }
    });
    const timed = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
      const r = await blockedWhile(() => call(method, path, body));
      expect(r.value.statusCode, `${method} ${path}: ${r.value.body.slice(0, 200)}`).toBeLessThan(300);
      expect(r.blocked, `${method} ${path}: longest stretch of work (ms)`).toBeLessThan(BLOCK_MS);
      return r.value.json();
    };
    const page = await timed('GET', `${o}/drones/${long.id}`);
    expect(page).toMatchObject({ flightCount: 60_000, flightTimeS: 36_000_000, batteryCycles: 18_000, batteryHealthPct: 100, healthScore: 89 });
    const listed = (await timed('GET', `${o}/drones`)) as { id: string }[];
    expect(listed.find((d) => d.id === long.id)).toEqual(page);
    expect(await timed('GET', `${o}/drones?fleetId=${fleet.id}`)).toEqual([page]);
    const plan = (await timed('POST', `${o}/drones/${long.id}/maintenance/default-plan`)) as { id: string; name: string }[];
    expect(plan.length).toBeGreaterThan(2);
    const task = await timed('POST', `${o}/drones/${long.id}/maintenance/tasks`, { name: 'Gimbal', intervalHours: 50 });
    expect(task).toMatchObject({ name: 'Gimbal', lastDoneHours: 10_000 });
    expect(await timed('POST', `${o}/maintenance/tasks/${plan[0]!.id}/complete`, { doneAt: iso(from + 40 * DAY) })).toMatchObject({ lastDoneFlights: 34_560 });
    expect(await timed('POST', `${o}/drones/${long.id}/maintenance/records`, { title: 'Arm replaced' })).toMatchObject({ hours: 10_000, flights: 60_000 });
    const m = await timed('GET', `${o}/drones/${long.id}/maintenance`);
    expect(m.usage).toEqual({ hours: 10_000, flights: 60_000 });
    expect(m.series.healthScore).toHaveLength(60);
    expect(m.series.healthScore.at(-1)).toMatchObject({ hours: 10_000, value: 88.5 });
    await timed('GET', `${o}/maintenance`);
  }, 120_000);
});
