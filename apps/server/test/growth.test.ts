/**
 * What grows with time without a bound of its own is never read in one long statement, nor kept
 * without a bound: an organisation's notifications (UTM alerts are kept two years) – the unread
 * ones counted up to a bound, the latest, the unresolved and older pages each read from an index
 * of its own (migration 30) – a report's UTM alerts and AI detections counted a page at a time, the
 * events and payload records of a live flight stored up to a bound, a flight's images up to a
 * bound and listed a few at a time, its payload records likewise; an organisation's scheduled
 * operations listed up to a bound a few at a time, its latest firmware updates read from an index
 * by time.
 */
import { readdirSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UNREAD_COUNTED, type NotificationListDto, type Telemetry } from '@athena-sky/shared';
import { Db, type Param } from '../src/db/database';
import { csvCell } from '../src/lib/csv';
import { MAX_LIVE_EVENTS, MAX_LIVE_PAYLOAD_RECORDS } from '../src/flights/recorder';
import { FlownIntervals, STILL_GOING_ON } from '../src/reports/report';
import { analyzeFlight } from '../src/flights/analysis';
import { loadEventsAsync } from '../src/flights/flight-service';
import { MAX_FLIGHT_IMAGES } from '../src/routes/flight-routes';
import { MAX_LISTED_SCHEDULES } from '../src/routes/mission-routes';
import { addMember, api, multipart, signup, startServer, waitFor, watched, watchedLeast, type Session, type TestServer, type Ran } from './helpers';

/**
 * The longest a request here may hold the event loop, and one statement of it take (ms of CPU time).
 * In one statement each, an earlier release took 13–60 ms to count the unread notifications at the
 * sizes here, 25–70 ms for a page of the unresolved ones or an older page, a report's UTM alerts and
 * AI detections 100 ms and more, a flight's payload records several hundred.
 */
const BOUNDS = { blocked: 20, statement: 5 };
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** Notifications of the long history: one every 200 s for about 700 days. */
const NOTES = 300_000;

/**
 * Writes `n` notifications of `orgId` in one statement, one every 200 s from `from` (ids `n-<i>`):
 * the UTM categories in turn (every fifth a drone fault), seven codes, a drone of the six in turn
 * (none every 13th), each resolved a minute later – but every 1000th from the 7th, still going on.
 */
function seedNotifications(s: TestServer, orgId: string, drones: readonly string[], n: number, from: number): void {
  s.ctx.db.run(
    `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ? - 1)
     INSERT INTO notifications (id, org_id, created_at, level, category, code, drone_id, title, message, data, resolved_at)
     SELECT 'n-' || i, ?, strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || (i * 200) || ' seconds'), 'warning',
            CASE WHEN i % 5 = 4 THEN 'drone' ELSE (CASE i % 4 WHEN 0 THEN 'airspace' WHEN 1 THEN 'traffic' WHEN 2 THEN 'separation' ELSE 'altitude' END) END,
            'code_' || (i % 7),
            CASE WHEN i % 13 = 0 THEN NULL ELSE (CASE i % 6 WHEN 0 THEN ? WHEN 1 THEN ? WHEN 2 THEN ? WHEN 3 THEN ? WHEN 4 THEN ? ELSE ? END) END,
            'Title', 'Message', NULL,
            CASE WHEN i % 1000 = 7 THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || (i * 200 + 60) || ' seconds') END
       FROM k`,
    n,
    orgId,
    iso(from),
    ...drones,
    iso(from),
  );
}

/** A flight of `droneId` written as an upload would (completed), from `start` for `minutes` (none: still going on). */
function flight(s: TestServer, orgId: string, droneId: string, pilotId: string | null, start: number, minutes: number | null): string {
  const id = crypto.randomUUID();
  s.ctx.db.run(
    `INSERT INTO flights (id, org_id, drone_id, pilot_id, source, status, started_at, ended_at, duration_s, created_at)
     VALUES (?, ?, ?, ?, 'upload', ?, ?, ?, ?, ?)`,
    id,
    orgId,
    droneId,
    pilotId,
    minutes === null ? 'in_progress' : 'completed',
    iso(start),
    minutes === null ? null : iso(start + minutes * 60_000),
    (minutes ?? 10) * 60,
    iso(start),
  );
  return id;
}

describe('an organisation of a long history', () => {
  let s: TestServer;
  let o: Session;
  let pilot: Session;
  let org: string;
  let call: ReturnType<typeof api>;
  const drones: string[] = [];
  let fleet = '';
  const now = Date.now();
  const first = now - 700 * DAY;

  beforeAll(async () => {
    s = await startServer();
    o = await signup(s.app, { name: 'Hana History' });
    pilot = await signup(s.app, { name: 'Pele Pilot' });
    await addMember(s.app, o, pilot, 'pilot');
    org = `/api/v2/organisations/${o.orgId}`;
    call = api(s.app, o);
    fleet = (await call('POST', `${org}/fleets`, { name: 'North' })).json().id;
    for (let i = 0; i < 6; i++) drones.push((await call('POST', `${org}/drones`, { name: `D${i}`, ...(i < 2 ? { fleetId: fleet } : {}) })).json().id);
    seedNotifications(s, o.orgId, drones, NOTES, first);
    // Three made at the very same time, just now.
    for (const id of ['tie-a', 'tie-c', 'tie-b']) {
      s.ctx.db.run("INSERT INTO notifications (id, org_id, created_at, level, category, code, drone_id, title, message) VALUES (?, ?, ?, 'critical', 'separation', 'tie', ?, 'T', 'M')", id, o.orgId, iso(now - 3_600_000), drones[2]);
    }
  }, 120_000);

  afterAll(async () => {
    await s?.close();
  });

  /** The notifications as one statement reads them (for comparison only). */
  const latest = (where: string, args: Param[], limit: number) =>
    s.ctx.db.all<{ id: string }>(`SELECT id FROM notifications WHERE org_id = ?${where} ORDER BY created_at DESC, id DESC LIMIT ?`, o.orgId, ...args, limit).map((r) => r.id);

  const list = async (query: string) => {
    const r = await watchedLeast(s.ctx.db, () => call('GET', `${org}/notifications?${query}`), BOUNDS);
    expect(r.value.statusCode, query).toBe(200);
    expect(r.blocked, query).toBeLessThan(BOUNDS.blocked);
    expect(r.longest, query).toBeLessThan(BOUNDS.statement);
    return r.value.json() as NotificationListDto;
  };

  it('notifications: the latest, the unresolved and older pages each from an index of its own; the unread counted up to a bound', async () => {
    // Never read: counted up to the bound – not all 300 000.
    const top = await list('limit=30');
    expect(top.unread).toBe(UNREAD_COUNTED);
    expect(top.readUntil).toBeNull();
    expect(top.items.map((n) => n.id)).toEqual(latest('', [], 30));
    // Made at the same time: by id, the greatest first.
    expect(top.items.slice(0, 3).map((n) => n.id)).toEqual(['tie-c', 'tie-b', 'tie-a']);
    // Only the conditions still going on – 300 of them among 300 000 – and of those the older ones.
    const active = await list('active=true&limit=200');
    expect(active.items.map((n) => n.id)).toEqual(latest(' AND resolved_at IS NULL', [], 200));
    expect(active.items.every((n) => n.resolvedAt === null)).toBe(true);
    const deep = iso(first + 90 * DAY);
    expect((await list(`active=true&before=${deep}&limit=50`)).items.map((n) => n.id)).toEqual(latest(' AND resolved_at IS NULL AND created_at < ?', [deep], 50));
    expect((await list(`before=${deep}&limit=100`)).items.map((n) => n.id)).toEqual(latest(' AND created_at < ?', [deep], 100));
    expect((await list(`before=${iso(first)}`)).items).toEqual([]);
    // Page after page – each after the last one of the page before (its time and id): those of the
    // same millisecond are neither skipped nor listed twice (130 more made at once, deep down).
    const atOnce = iso(first + 200 * DAY + 123);
    for (let i = 0; i < 130; i++) {
      s.ctx.db.run(
        "INSERT INTO notifications (id, org_id, created_at, level, category, code, drone_id, title, message) VALUES (?, ?, ?, 'warning', 'drone', 'burst', ?, 'T', 'M')",
        `burst-${String(i).padStart(3, '0')}`,
        o.orgId,
        atOnce,
        drones[i % drones.length],
      );
    }
    const walk = async (query: string, from: string, pages: number) => {
      const seen: string[] = [];
      let page = await list(`${query}&before=${from}`);
      for (let p = 1; ; p++) {
        seen.push(...page.items.map((n) => n.id));
        const last = page.items.at(-1);
        if (!last || p === pages) return seen;
        page = await list(`${query}&before=${encodeURIComponent(last.createdAt)}&beforeId=${encodeURIComponent(last.id)}`);
      }
    };
    const fromBurst = iso(first + 200 * DAY + 124);
    expect(await walk('limit=50', fromBurst, 5)).toEqual(latest(' AND created_at < ?', [fromBurst], 250));
    expect((await walk('limit=50', fromBurst, 5)).filter((id) => id.startsWith('burst-')).length).toBe(130);
    // The three made at the very same time, a page of one each.
    const ties = await walk('limit=1', iso(now - 3_600_000 + 1), 4);
    expect(ties).toEqual(['tie-c', 'tie-b', 'tie-a', latest(' AND created_at < ?', [iso(now - 3_600_000)], 1)[0]]);
    // Only those still going on, page after page, the same.
    const activeFrom = iso(first + 300 * DAY);
    expect(await walk('active=true&limit=40', activeFrom, 3)).toEqual(latest(' AND resolved_at IS NULL AND created_at < ?', [activeFrom], 120));
    // The id of a page's last one goes with its time.
    expect((await call('GET', `${org}/notifications?beforeId=tie-a`)).statusCode).toBe(400);
    // Read up to the eleventh latest: ten unread, counted exactly.
    const eleventh = s.ctx.db.get<{ created_at: string }>('SELECT created_at FROM notifications WHERE org_id = ? ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET 12', o.orgId)!.created_at;
    expect((await call('POST', `${org}/notifications/read`, { until: eleventh })).statusCode).toBe(200);
    const after = await list('limit=1');
    expect(after.unread).toBe(s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE org_id = ? AND created_at > ?', o.orgId, eleventh)!.n);
    expect(after.unread).toBe(12);
    await call('POST', `${org}/notifications/read`, {});
    expect((await list('limit=1')).unread).toBe(0);
  });

  /** A report's UTM alerts as one statement of an earlier release counted them (with a pilot: during any of the pilot's flights of the drone). */
  const counted = (from: string, to: string, f: { fleetId?: string; droneId?: string; pilotId?: string; flightsFrom?: string }) =>
    s.ctx.db
      .all<{ code: string; n: number }>(
        `SELECT n.code, COUNT(*) AS n FROM notifications n LEFT JOIN drones d ON d.id = n.drone_id
          WHERE n.org_id = ? AND n.category IN ('airspace', 'altitude', 'separation', 'traffic') AND n.created_at >= ? AND n.created_at <= ?
            AND (? IS NULL OR d.fleet_id = ?) AND (? IS NULL OR n.drone_id = ?)
            AND (? IS NULL OR EXISTS (SELECT 1 FROM flights f WHERE f.drone_id = n.drone_id AND f.pilot_id = ? AND f.started_at >= COALESCE(?, f.started_at)
                                       AND f.started_at <= n.created_at AND COALESCE(f.ended_at, n.created_at) >= n.created_at))
          GROUP BY n.code`,
        o.orgId,
        from,
        to,
        f.fleetId ?? null,
        f.fleetId ?? null,
        f.droneId ?? null,
        f.droneId ?? null,
        f.pilotId ?? null,
        f.pilotId ?? null,
        f.flightsFrom ?? null,
      )
      .map((r) => ({ code: r.code, count: r.n }))
      .sort((a, b) => b.count - a.count || (a.code < b.code ? -1 : 1));

  it("a report's UTM alerts counted a page at a time – of the period, a fleet, a drone, during the pilot's flights of the report", async () => {
    // The pilot's flights: of two drones over the two years, one still going on; one begun before the period.
    for (let k = 0; k < 60; k++) flight(s, o.orgId, drones[k % 2 ? 1 : 3]!, pilot.userId, first + 5 * DAY + k * 11 * DAY, 45 + (k % 5) * 30);
    for (let k = 0; k < 40; k++) flight(s, o.orgId, drones[1]!, o.userId, first + 7 * DAY + k * 15 * DAY, 60);
    flight(s, o.orgId, drones[4]!, pilot.userId, now - 2 * DAY, null);
    const from = iso(first + 100 * DAY);
    const to = iso(now);
    // Begun before the period, still flying in it: not a flight of the report.
    flight(s, o.orgId, drones[1]!, pilot.userId, first + 99 * DAY, 3 * 24 * 60);
    const report = async (extra: string, fromAt = from, toAt = to) => {
      const r = await watchedLeast(s.ctx.db, () => call('GET', `${org}/reports/flights?from=${fromAt}&to=${toAt}&sections=compliance${extra}`), BOUNDS);
      expect(r.value.statusCode, extra).toBe(200);
      expect(r.blocked, extra).toBeLessThan(BOUNDS.blocked);
      expect(r.longest, extra).toBeLessThan(BOUNDS.statement);
      return r.value.json().compliance.utmAlerts as { code: string; count: number }[];
    };
    const all = await report('');
    expect(all).toEqual(counted(from, to, {}));
    expect(all.reduce((n, a) => n + a.count, 0)).toBeGreaterThan(150_000);
    expect(await report('', iso(first + 300 * DAY), iso(first + 301 * DAY))).toEqual(counted(iso(first + 300 * DAY), iso(first + 301 * DAY), {}));
    expect(await report(`&fleetId=${fleet}`)).toEqual(counted(from, to, { fleetId: fleet }));
    expect(await report(`&droneId=${drones[3]}`)).toEqual(counted(from, to, { droneId: drones[3]! }));
    // A pilot: the alerts raised during the pilot's flights of the report – begun in the period.
    const byPilot = await report(`&pilotId=${pilot.userId}`);
    expect(byPilot).toEqual(counted(from, to, { pilotId: pilot.userId, flightsFrom: from }));
    expect(byPilot.reduce((n, a) => n + a.count, 0)).toBeGreaterThan(100);
    // (An earlier release also counted those during the flight begun before the period.)
    expect(counted(from, to, { pilotId: pilot.userId }).reduce((n, a) => n + a.count, 0)).toBeGreaterThan(byPilot.reduce((n, a) => n + a.count, 0));
    expect(await report(`&pilotId=${pilot.userId}&droneId=${drones[3]}`)).toEqual(counted(from, to, { pilotId: pilot.userId, droneId: drones[3]!, flightsFrom: from }));
    expect(await report(`&pilotId=${pilot.userId}&fleetId=${fleet}`)).toEqual(counted(from, to, { pilotId: pilot.userId, fleetId: fleet, flightsFrom: from }));
  });

  it('a time during flights: merged where they overlap as they are added – in or out of the order of their start – one still going on from its start on', () => {
    const at = (h: number) => iso(Date.UTC(2026, 0, 1, h));
    const added: [string, [string, string][]][] = [
      // Out of the order of their start (a report adds them in order: each joins or follows the last).
      ['a', [[at(10), at(12)], [at(1), at(3)], [at(2), at(5)], [at(20), STILL_GOING_ON]]],
      ['b', [[at(4), at(4)]]],
      // One within another: the longer one counts after the shorter one ends.
      ['d', [[at(1), at(9)], [at(2), at(3)]]],
      // One added after those it reaches into, begun before them: one with those it reaches.
      ['e', [[at(5), at(6)], [at(8), at(9)], [at(11), at(12)], [at(4), at(10)]]],
      // In order, touching: one.
      ['f', [[at(1), at(2)], [at(2), at(3)], [at(6), at(7)]]],
    ];
    const flown = new FlownIntervals();
    for (const [drone, list] of added) for (const [start, end] of list) flown.add(drone, start, end);
    const during = (drone: string | null, t: string) => flown.during(drone, t);
    for (const [drone, h, yes] of [
      ['a', 0, false],
      ['a', 1, true],
      ['a', 4, true],
      ['a', 5, true],
      ['a', 6, false],
      ['a', 11, true],
      ['a', 13, false],
      ['a', 23, true],
      ['b', 4, true],
      ['b', 5, false],
      ['c', 4, false],
      ['d', 5, true],
      ['d', 9, true],
      ['d', 10, false],
      ['e', 3, false],
      ['e', 4, true],
      ['e', 7, true],
      ['e', 10, true],
      ['e', 11, true],
      ['e', 12, true],
      ['e', 13, false],
      ['f', 2, true],
      ['f', 3, true],
      ['f', 4, false],
      ['f', 6, true],
    ] as const) {
      expect(during(drone, at(h)), `${drone} ${h}`).toBe(yes);
    }
    expect(during('e', iso(Date.UTC(2026, 0, 1, 10, 30)))).toBe(false);
    expect(during(null, at(4))).toBe(false);
    // Against each flight looked at on its own, added in no order (two still going on).
    let seed = 7;
    const rnd = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const minute = (m: number) => iso(Date.UTC(2026, 0, 1) + m * 60_000);
    const random = new FlownIntervals();
    const each: [string, string, string][] = [];
    for (let k = 0; k < 450; k++) {
      const start = Math.floor(rnd() * 200);
      const f: [string, string, string] = [`r${k % 3}`, minute(start), k % 150 === 149 ? STILL_GOING_ON : minute(start + Math.floor(rnd() * 6))];
      each.push(f);
      random.add(...f);
    }
    for (const drone of ['r0', 'r1', 'r2']) {
      for (let m = -1; m <= 210; m++) {
        const t = minute(m);
        expect(random.during(drone, t), `${drone} ${m}`).toBe(each.some(([d, start, end]) => d === drone && start <= t && end >= t));
      }
    }
  });

  it("a report's AI detections counted a page of each flight's records at a time – as each record says", async () => {
    const DETECTIONS = 30_001;
    const base = now - 50 * DAY;
    const flights = [0, 1, 2, 3].map((k) => flight(s, o.orgId, drones[5]!, o.userId, base + k * DAY, 30));
    // Many detections – in one statement, an earlier release held the loop for tens of ms – three a
    // millisecond (pages end among those of the same time), between sensor readings; exactly a page
    // of them; none; and ones whose class is not said, not a text, or cut short.
    const records = (flightId: string, n: number, data: string, kind = 'ai.detection', t0 = base) =>
      s.ctx.db.run(
        `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ? - 1)
         INSERT INTO payload_records (id, flight_id, t, kind, data) SELECT 'r-' || ? || '-' || ? || '-' || i, ?, ? + i / 3, ?, replace(?, '#', i % 4) FROM k`,
        n,
        flightId,
        kind,
        flightId,
        t0,
        kind,
        data,
      );
    records(flights[0]!, DETECTIONS, '{"trackId":#,"cls":"person#","score":0.9}');
    records(flights[0]!, 300, '{"v":#}', 'sensor', base + 7);
    records(flights[1]!, 100, '{"cls":"car"}');
    s.ctx.db.run("INSERT INTO payload_records (id, flight_id, t, kind, data) VALUES ('odd-1', ?, ?, 'ai.detection', '{\"trackId\":1}'), ('odd-2', ?, ?, 'ai.detection', '{\"cls\":5}'), ('odd-3', ?, ?, 'ai.detection', '{\"cls\":\"tru'), ('odd-4', ?, ?, 'ai.detection', '[1,2]')", flights[3], base, flights[3], base, flights[3], base, flights[3], base);
    // As an earlier release counted them (each record's class as it says: none – an object).
    const expected = new Map<string, number>();
    const withAny = new Set<string>();
    for (const r of s.ctx.db.all<{ flight_id: string; data: string }>(`SELECT flight_id, data FROM payload_records WHERE kind = 'ai.detection' AND flight_id IN (${flights.map(() => '?').join(',')})`, ...flights)) {
      let parsed: unknown = {};
      try {
        parsed = JSON.parse(r.data);
      } catch {
        /* cut short */
      }
      const cls = String((parsed as { cls?: unknown }).cls ?? 'object');
      expected.set(cls, (expected.get(cls) ?? 0) + 1);
      withAny.add(r.flight_id);
    }
    const r = await watchedLeast(s.ctx.db, () => call('GET', `${org}/reports/flights?from=${iso(base - DAY)}&to=${iso(base + 10 * DAY)}&droneId=${drones[5]}&sections=ai`), BOUNDS);
    expect(r.value.statusCode).toBe(200);
    expect(r.blocked).toBeLessThan(BOUNDS.blocked);
    expect(r.longest).toBeLessThan(BOUNDS.statement);
    const ai = r.value.json().ai as { detections: { cls: string; count: number }[]; flightsWithDetections: number };
    expect(ai.flightsWithDetections).toBe(withAny.size);
    expect(ai.flightsWithDetections).toBe(3);
    expect(ai.detections).toEqual([...expected].map(([cls, count]) => ({ cls, count })).sort((a, b) => b.count - a.count || (a.cls < b.cls ? -1 : 1)));
    expect(ai.detections).toContainEqual({ cls: 'object', count: 3 });
    expect(ai.detections).toContainEqual({ cls: '5', count: 1 });
    expect(ai.detections.reduce((n, d) => n + d.count, 0)).toBe(DETECTIONS + 100 + 4);
  });
});

/** Telemetry of a drone hovering (`armed`, in the air or not). */
const telemetry = (t: number, armed: boolean, inAir: boolean): Telemetry => ({
  t,
  lat: 25.03,
  lon: 121.56,
  altMsl: inAir ? 80 : 30,
  altRel: inAir ? 50 : 0,
  heading: 90,
  groundSpeed: 0,
  climbRate: 0,
  roll: 0,
  pitch: 0,
  yaw: 90,
  battery: { pct: 80, voltage: 16, current: 10 },
  gps: { fix: 3, satellites: 14, hdop: 0.7 },
  mode: 'loiter',
  armed,
  inAir,
});

describe('a live flight stores its events and payload records up to a bound', () => {
  const rows = (s: TestServer, table: 'flight_events' | 'payload_records', flightId: string) => s.ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE flight_id = ?`, flightId)!.n;
  const codes = (s: TestServer, flightId: string, code: string) => s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM flight_events WHERE flight_id = ? AND code = ?', flightId, code)!.n;

  it('the earliest ones, then an event saying the later ones are not stored – the server’s own counted too, over a restart; the end always', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-growth-'));
    try {
      const a = await startServer({ dataDir });
      const u = await signup(a.app, { name: 'Lou Live' });
      const droneId = (await api(a.app, u)('POST', `/api/v2/organisations/${u.orgId}/drones`, { name: 'Chatty' })).json().id as string;
      const ctx = { orgId: u.orgId, droneId, pilotId: u.userId, missionId: null };
      const t0 = Date.now();
      a.ctx.recorder.onTelemetry(ctx, telemetry(t0, true, true), t0);
      const flightId = a.ctx.recorder.activeFlightId(droneId)!;
      expect(flightId).toBeTruthy();
      for (let i = 0; i < MAX_LIVE_EVENTS + 20; i++) expect(a.ctx.recorder.onEvent(droneId, { level: 'info', code: 'chat', message: `event ${i}` })).toBe(flightId);
      for (let i = 0; i < MAX_LIVE_PAYLOAD_RECORDS + 7; i++) expect(a.ctx.recorder.onPayload(droneId, 'sensor', { i })).toBe(flightId);
      // Stored at the next flush: the take-off and the drone's up to the bound less the three kept
      // for the end (one event for each bound reached, the flight's end).
      await waitFor(() => rows(a, 'flight_events', flightId) === MAX_LIVE_EVENTS - 1, 10_000);
      expect(rows(a, 'payload_records', flightId)).toBe(MAX_LIVE_PAYLOAD_RECORDS);
      expect(codes(a, flightId, 'chat')).toBe(MAX_LIVE_EVENTS - 4);
      expect(codes(a, flightId, 'events_not_stored')).toBe(1);
      expect(codes(a, flightId, 'payload_not_stored')).toBe(1);
      expect(a.ctx.db.get<{ message: string }>("SELECT message FROM flight_events WHERE flight_id = ? AND code = 'events_not_stored'", flightId)!.message).toBe(
        `Later events of this flight are not stored (at most ${MAX_LIVE_EVENTS.toLocaleString('en')} a flight)`,
      );
      // The earliest are kept.
      expect(a.ctx.db.get<{ m: string }>("SELECT MAX(CAST(substr(message, 7) AS INTEGER)) AS m FROM flight_events WHERE flight_id = ? AND code = 'chat'", flightId)!.m).toBe(MAX_LIVE_EVENTS - 5);
      // The server stops while the drone flies; it reports again after the restart, still flying.
      await a.close();
      const b = await startServer({ dataDir });
      try {
        const t1 = Date.now();
        b.ctx.recorder.onTelemetry(ctx, telemetry(t1, true, true), t1);
        expect(b.ctx.recorder.activeFlightId(droneId)).toBe(flightId);
        for (let i = 0; i < 50; i++) b.ctx.recorder.onEvent(droneId, { level: 'warning', code: 'chat', message: `later ${i}` });
        for (let i = 0; i < 50; i++) b.ctx.recorder.onPayload(droneId, 'sensor', { later: i });
        b.ctx.recorder.onTelemetry(ctx, telemetry(t1 + 2000, false, false), t1 + 2000);
        // Nothing more of the drone's, nor the server's (the restart is beyond the bound too), no
        // second notice; the end is stored – the bound reached.
        expect(codes(b, flightId, 'chat')).toBe(MAX_LIVE_EVENTS - 4);
        expect(codes(b, flightId, 'events_not_stored')).toBe(1);
        expect(codes(b, flightId, 'payload_not_stored')).toBe(1);
        expect(codes(b, flightId, 'server_restart')).toBe(0);
        expect(codes(b, flightId, 'flight_end')).toBe(1);
        expect(rows(b, 'payload_records', flightId)).toBe(MAX_LIVE_PAYLOAD_RECORDS);
        expect(rows(b, 'flight_events', flightId)).toBe(MAX_LIVE_EVENTS);
        // A later flight of the drone starts afresh.
        const t2 = Date.now() + 10_000;
        b.ctx.recorder.onTelemetry(ctx, telemetry(t2, true, true), t2);
        const next = b.ctx.recorder.activeFlightId(droneId)!;
        expect(next).not.toBe(flightId);
        b.ctx.recorder.onEvent(droneId, { level: 'info', code: 'chat', message: 'event 0' });
        b.ctx.recorder.onPayload(droneId, 'sensor', { i: 0 });
        b.ctx.recorder.onTelemetry(ctx, telemetry(t2 + 2000, false, false), t2 + 2000);
        expect(codes(b, next, 'chat')).toBe(1);
        expect(rows(b, 'payload_records', next)).toBe(1);
      } finally {
        await b.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a link that drops and comes back again and again: its events count – no more than the bound however often', async () => {
    const s = await startServer();
    try {
      const u = await signup(s.app, { name: 'Fla Pping' });
      const droneId = (await api(s.app, u)('POST', `/api/v2/organisations/${u.orgId}/drones`, { name: 'Flappy' })).json().id as string;
      const ctx = { orgId: u.orgId, droneId, pilotId: u.userId, missionId: null };
      const t0 = Date.now();
      s.ctx.recorder.onTelemetry(ctx, telemetry(t0, true, true), t0);
      const flightId = s.ctx.recorder.activeFlightId(droneId)!;
      // Each drop and return within the grace period: a "link lost" and a "link restored".
      for (let i = 0; i < MAX_LIVE_EVENTS; i++) {
        s.ctx.recorder.onDisconnect(droneId);
        s.ctx.recorder.onReconnect(droneId);
      }
      // Still shown live and sent to webhooks: the flight's id for each event.
      expect(s.ctx.recorder.onEvent(droneId, { level: 'info', code: 'chat', message: 'after the flaps' })).toBe(flightId);
      const t1 = Date.now();
      s.ctx.recorder.onTelemetry(ctx, telemetry(t1, false, false), t1);
      expect(s.ctx.recorder.activeFlightId(droneId)).toBeNull();
      // The take-off, the link's events up to the bound less the three kept for the end, the notice
      // and the end (the payload's notice was not needed).
      expect(rows(s, 'flight_events', flightId)).toBe(MAX_LIVE_EVENTS - 1);
      expect(codes(s, flightId, 'takeoff')).toBe(1);
      expect(codes(s, flightId, 'link_lost') + codes(s, flightId, 'link_restored')).toBe(MAX_LIVE_EVENTS - 4);
      expect(codes(s, flightId, 'link_lost')).toBe((MAX_LIVE_EVENTS - 4) / 2);
      expect(codes(s, flightId, 'chat')).toBe(0);
      expect(codes(s, flightId, 'events_not_stored')).toBe(1);
      expect(codes(s, flightId, 'flight_end')).toBe(1);
    } finally {
      await s.close();
    }
  }, 60_000);
});

describe("a flight's images and payload records", () => {
  let s: TestServer;
  let u: Session;
  let org: string;
  let flightId = '';
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
  const t0 = Date.UTC(2026, 2, 1, 10);

  beforeAll(async () => {
    s = await startServer();
    u = await signup(s.app, { name: 'Ima Images' });
    org = `/api/v2/organisations/${u.orgId}`;
    const droneId = (await api(s.app, u)('POST', `${org}/drones`, { name: 'Mapper' })).json().id as string;
    flightId = flight(s, u.orgId, droneId, u.userId, t0, 60);
  }, 60_000);

  afterAll(async () => {
    await s?.close();
  });

  const upload = (n: number) => {
    const mp = multipart({}, Array.from({ length: n }, (_, i) => ({ field: 'files', filename: `NEW_${i}.jpg`, content: Buffer.concat([jpg, Buffer.from([i])]), type: 'image/jpeg' })));
    return s.app.inject({ method: 'POST', url: `${org}/flights/${flightId}/images`, headers: { cookie: u.cookie, 'x-csrf-token': u.csrf, 'content-type': mp.contentType }, payload: mp.body });
  };

  it(`holds at most ${MAX_FLIGHT_IMAGES} images – more are refused, nothing of the request kept – and lists them a few at a time`, async () => {
    // Taken about ten a second over a quarter of an hour (a tenth of them without a time), uploaded in
    // three batches – not in the order they were written; many taken and uploaded at the same times
    // (pages end among them).
    s.ctx.db.run(
      `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ? - 1)
       INSERT INTO payload_images (id, flight_id, org_id, filename, storage_path, size, mime, captured_at, lat, lon, alt_msl, created_at)
       SELECT 'img-' || i, ?, ?, 'IMG_' || i || '.jpg', 'payload/none-' || i, 1000, 'image/jpeg',
              CASE WHEN i % 10 = 3 THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || ((i * 7919) % 900) || ' seconds') END,
              25 + i / 1e6, 121, 40, strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || ((i / 900) % 3) || ' seconds') FROM k`,
      MAX_FLIGHT_IMAGES - 3,
      flightId,
      u.orgId,
      iso(t0),
      iso(t0 + 2 * 3_600_000),
    );
    const images = () => s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM payload_images WHERE flight_id = ?', flightId)!.n;
    const files = () => readdirSync(s.ctx.storage.abs('payload')).length;
    const before = files();
    const over = await upload(5);
    expect(over.statusCode).toBe(409);
    expect(over.json().message).toBe(`A flight holds at most ${MAX_FLIGHT_IMAGES.toLocaleString('en')} images – this one has ${(MAX_FLIGHT_IMAGES - 3).toLocaleString('en')}, 5 more do not fit`);
    expect(images()).toBe(MAX_FLIGHT_IMAGES - 3);
    expect(files()).toBe(before);
    expect((await upload(3)).statusCode).toBe(201);
    expect(images()).toBe(MAX_FLIGHT_IMAGES);
    const one = await upload(1);
    expect(one.statusCode).toBe(409);
    expect(one.json().message).toBe(`A flight holds at most ${MAX_FLIGHT_IMAGES.toLocaleString('en')} images – this one has ${MAX_FLIGHT_IMAGES.toLocaleString('en')}, 1 more does not fit`);
    // In the order they were taken (none known first), then uploaded – as one statement reads them.
    const order = s.ctx.db.all<{ id: string; filename: string; captured_at: string | null; lat: number; lon: number; alt_msl: number }>(
      'SELECT id, filename, captured_at, lat, lon, alt_msl FROM payload_images WHERE flight_id = ? ORDER BY captured_at, created_at, rowid',
      flightId,
    );
    const listed = await watchedLeast(s.ctx.db, () => api(s.app, u)('GET', `${org}/flights/${flightId}/images`), BOUNDS);
    expect(listed.value.statusCode).toBe(200);
    expect(listed.blocked).toBeLessThan(BOUNDS.blocked);
    expect(listed.longest).toBeLessThan(BOUNDS.statement);
    const items = listed.value.json() as { id: string; capturedAt: string | null; url: string }[];
    expect(items.map((i) => i.id)).toEqual(order.map((r) => r.id));
    expect(items[0]).toMatchObject({ capturedAt: null, url: `${org}/flights/${flightId}/images/${order[0]!.id}` });
    const csv = await watchedLeast(s.ctx.db, () => api(s.app, u)('GET', `${org}/flights/${flightId}/images.csv`), BOUNDS);
    expect(csv.value.statusCode).toBe(200);
    expect(csv.blocked).toBeLessThan(BOUNDS.blocked);
    expect(csv.longest).toBeLessThan(BOUNDS.statement);
    expect(csv.value.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(csv.value.body).toBe(['filename,captured_at,latitude,longitude,altitude_msl', ...order.map((r) => [r.filename, r.captured_at, r.lat, r.lon, r.alt_msl].map((v) => csvCell(v)).join(','))].join('\n') + '\n');
  });

  it('lists the payload records – the first ten thousand, in order of time – a few at a time', async () => {
    // Of 1 KB each (the answer is taken whole here: the test's own copy of a larger one would hold the
    // event loop), two a millisecond; a few more than are listed.
    s.ctx.db.run(
      `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ? - 1)
       INSERT INTO payload_records (id, flight_id, t, kind, data) SELECT 'p-' || (i * 7919 % 100003), ?, ? + i / 2, 'sensor', '{"i":' || i || ',"blob":"' || replace(hex(zeroblob(500)), '0', 'x') || '"}' FROM k`,
      MAX_LIVE_PAYLOAD_RECORDS + 3,
      flightId,
      t0,
    );
    const order = s.ctx.db.all<{ id: string }>('SELECT id FROM payload_records WHERE flight_id = ? ORDER BY t, rowid LIMIT ?', flightId, MAX_LIVE_PAYLOAD_RECORDS).map((r) => r.id);
    const r = await watchedLeast(s.ctx.db, () => api(s.app, u)('GET', `${org}/flights/${flightId}/payload`), BOUNDS);
    expect(r.value.statusCode).toBe(200);
    expect(r.blocked).toBeLessThan(BOUNDS.blocked);
    expect(r.longest).toBeLessThan(BOUNDS.statement);
    const records = r.value.json() as { id: string; t: number; kind: string; data: { i: number; blob: string } }[];
    expect(records.map((x) => x.id)).toEqual(order);
    expect(records[9_999]).toMatchObject({ t: t0 + 4_999, kind: 'sensor', data: { i: 9_999 } });
    expect(records[0]!.data.blob).toHaveLength(1000);
  });
});

describe("a flight's events – any number (a live flight recorded by an earlier release)", () => {
  let s: TestServer;
  let u: Session;
  let org: string;
  let flightId = '';
  const t0 = Date.UTC(2026, 4, 1, 9);
  /** More than any flight stores now, three a millisecond (pages end among those of the same time). */
  const EVENTS = 60_002;

  beforeAll(async () => {
    s = await startServer();
    u = await signup(s.app, { name: 'Eve Events' });
    org = `/api/v2/organisations/${u.orgId}`;
    const droneId = (await api(s.app, u)('POST', `${org}/drones`, { name: 'Talker' })).json().id as string;
    flightId = flight(s, u.orgId, droneId, u.userId, t0, 30);
    // A few samples (the analysis looks at the events of a flight of at least two).
    s.ctx.db.run(
      `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < 99)
       INSERT INTO flight_samples (flight_id, t, lat, lon, alt_msl, alt_rel, battery_pct, armed, mode) SELECT ?, ? + i * 1000, 25.03, 121.56, 80, 50, 90 - i * 0.1, 1, 'loiter' FROM k`,
      flightId,
      t0,
    );
    // Levels in turn; now and then a link loss, a failsafe by its code or (in any case) its message.
    s.ctx.db.run(
      `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ? - 1)
       INSERT INTO flight_events (flight_id, t, level, code, message)
       SELECT ?, ? + i / 3, CASE i % 4 WHEN 0 THEN 'info' WHEN 1 THEN 'warning' WHEN 2 THEN 'error' ELSE 'critical' END,
              CASE WHEN i % 97 = 5 THEN 'link_lost' WHEN i % 89 = 7 THEN 'failsafe' ELSE NULL END,
              CASE WHEN i % 101 = 9 THEN 'Battery FailSafe engaged ' || i ELSE 'Event ' || i END
         FROM k`,
      EVENTS,
      flightId,
      t0,
    );
  }, 60_000);

  afterAll(async () => {
    await s?.close();
  });

  /** The events as one statement reads them (for comparison only). */
  const all = () => s.ctx.db.all<{ t: number; level: 'info' | 'warning' | 'error' | 'critical'; code: string | null; message: string }>('SELECT t, level, code, message FROM flight_events WHERE flight_id = ? ORDER BY t, id', flightId);

  it('lists them a page at a time, in order of time', async () => {
    const r = await watchedLeast(s.ctx.db, () => api(s.app, u)('GET', `${org}/flights/${flightId}/events`), BOUNDS);
    expect(r.value.statusCode).toBe(200);
    expect(r.blocked).toBeLessThan(BOUNDS.blocked);
    expect(r.longest).toBeLessThan(BOUNDS.statement);
    expect(r.value.json()).toEqual(all());
    // The first ones, read the same way (as the logbook export takes them).
    expect(await loadEventsAsync(s.ctx.db, flightId, 2500)).toEqual(all().slice(0, 2500));
  });

  it('analyses them a page at a time – as from all of them at once', async () => {
    const r = await watchedLeast(s.ctx.db, () => api(s.app, u)('POST', `${org}/flights/${flightId}/analysis`), BOUNDS);
    expect(r.value.statusCode).toBe(200);
    expect(r.blocked).toBeLessThan(BOUNDS.blocked);
    expect(r.longest).toBeLessThan(BOUNDS.statement);
    const analysis = r.value.json() as { findings: { code: string; detail: string; metric?: number }[]; metrics: Record<string, number> };
    const samples = s.ctx.db
      .all<{ t: number; battery_pct: number }>('SELECT t, battery_pct FROM flight_samples WHERE flight_id = ? ORDER BY t', flightId)
      .map((x) => ({ t: x.t, lat: 25.03, lon: 121.56, altMsl: 80, altRel: 50, groundSpeed: 0, climbRate: 0, heading: 0, roll: 0, pitch: 0, yaw: 0, batteryPct: x.battery_pct, voltage: 0, current: 0, satellites: 0, hdop: 0, mode: 'loiter', armed: true }));
    const once = analyzeFlight({ samples: samples as never, events: all(), history: [] });
    for (const code of ['link_loss', 'autopilot_errors', 'failsafe']) {
      expect(analysis.findings.find((f) => f.code === code), code).toEqual(once.findings.find((f) => f.code === code));
    }
    expect(analysis.metrics.linkLosses).toBe(once.metrics.linkLosses);
    expect(analysis.metrics.criticalEvents).toBe(once.metrics.criticalEvents);
    // As the events say: how many, and the first three messages.
    const errors = all().filter((e) => e.level === 'error' || e.level === 'critical');
    const failsafes = all().filter((e) => e.code === 'failsafe' || /failsafe/i.test(e.message));
    expect(analysis.metrics.linkLosses).toBe(all().filter((e) => e.code === 'link_lost').length);
    expect(analysis.metrics.criticalEvents).toBe(errors.length);
    expect(analysis.findings.find((f) => f.code === 'autopilot_errors')).toMatchObject({ detail: errors.slice(0, 3).map((e) => e.message).join(' · '), metric: errors.length });
    expect(analysis.findings.find((f) => f.code === 'failsafe')).toMatchObject({ detail: failsafes.slice(0, 3).map((e) => e.message).join(' · '), metric: failsafes.length });
    expect(failsafes.some((e) => e.code === null)).toBe(true);
  });

  it('exports them as JSON a page at a time', async () => {
    const r = await watchedLeast(s.ctx.db, () => api(s.app, u)('GET', `${org}/flights/${flightId}/export?format=json`), BOUNDS);
    expect(r.value.statusCode).toBe(200);
    expect(r.blocked).toBeLessThan(BOUNDS.blocked);
    expect(r.longest).toBeLessThan(BOUNDS.statement);
    const json = r.value.json() as { samples: unknown[]; events: unknown[] };
    expect(json.samples).toHaveLength(100);
    expect(json.events).toEqual(all());
  });
});

describe("an organisation's scheduled operations and firmware updates – many of them", () => {
  let s: TestServer;
  let u: Session;
  let org: string;
  let call: ReturnType<typeof api>;
  const drones: string[] = [];
  /** A drone of a few updates, older than the others' (found from its own index, not among the organisation's). */
  let sparse = '';
  const base = Date.UTC(2026, 5, 1, 8);
  /** Operations of the period: every 7 planned at the same time (pages end among them), their ids not in that order. */
  const IN_PERIOD = 12_000;
  /** Firmware updates: every 5 made at the same time; 8 in 10 the first drone's (every request adds one), the others' in turn. */
  const UPDATES = 30_000;
  const updatedDrone = (i: number) => (i % 10 < 8 ? 0 : i % 10 === 8 ? 1 : 2);
  const from = iso(base);
  const to = iso(base + 30 * DAY);
  /** The operations of the period in the order they are planned – and of their ids, at the same time (as seeded below: made in another order). */
  const planned = Array.from({ length: IN_PERIOD }, (_, i) => ({ id: `p-${(i * 7919) % IN_PERIOD}`, drone: i % 3, minute: Math.floor(i / 7) })).sort(
    (a, b) => a.minute - b.minute || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  beforeAll(async () => {
    s = await startServer();
    u = await signup(s.app, { name: 'Sky Scheduler' });
    const other = await signup(s.app, { name: 'Other Operator' });
    org = `/api/v2/organisations/${u.orgId}`;
    call = api(s.app, u);
    for (let i = 0; i < 3; i++) drones.push((await call('POST', `${org}/drones`, { name: `S${i}` })).json().id);
    sparse = (await call('POST', `${org}/drones`, { name: 'Rarely updated' })).json().id;
    const otherDrone = (await api(s.app, other)('POST', `/api/v2/organisations/${other.orgId}/drones`, { name: 'X' })).json().id as string;
    const db = s.ctx.db;
    // Two years of flown operations before the period, those of the period, and another organisation's at the same times.
    db.run(
      `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < 29999)
       INSERT INTO schedules (id, org_id, mission_id, mission_name, drone_id, pilot_id, planned_at, status, created_at)
       SELECT 'old-' || i, ?, NULL, 'Inspection', CASE i % 3 WHEN 0 THEN ? WHEN 1 THEN ? ELSE ? END, NULL,
              strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || (i * 2100 + 60) || ' seconds'), 'completed', ? FROM k`,
      u.orgId,
      ...drones,
      from,
      from,
    );
    db.run(
      `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ? - 1)
       INSERT INTO schedules (id, org_id, mission_id, mission_name, drone_id, pilot_id, planned_at, status, created_at)
       SELECT 'p-' || ((i * 7919) % CAST(? AS INTEGER)), ?, NULL, 'Survey', CASE i % 3 WHEN 0 THEN ? WHEN 1 THEN ? ELSE ? END, ?,
              strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || ((i / 7) * 60) || ' seconds'), 'scheduled', ? FROM k`,
      IN_PERIOD,
      IN_PERIOD,
      u.orgId,
      ...drones,
      u.userId,
      from,
      from,
    );
    db.run(
      `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < 1999)
       INSERT INTO schedules (id, org_id, mission_id, mission_name, drone_id, pilot_id, planned_at, status, created_at)
       SELECT 'x-' || i, ?, NULL, 'Theirs', ?, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || ((i / 7) * 60) || ' seconds'), 'scheduled', ? FROM k`,
      other.orgId,
      otherDrone,
      from,
      from,
    );
    for (const [id, orgId] of [
      ['pkg', u.orgId],
      ['pkg-x', other.orgId],
    ]) {
      db.run("INSERT INTO firmware_packages (id, org_id, version, model, filename, size, sha256, storage_path, created_at) VALUES (?, ?, '1.0.0', '', 'fw.bin', 1, 'x', 'firmware/x', ?)", id, orgId, from);
    }
    db.run(
      `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ? - 1)
       INSERT INTO firmware_updates (id, org_id, drone_id, package_id, status, progress, created_at, updated_at)
       SELECT 'fu-' || ((i * 7919) % CAST(? AS INTEGER)), ?, CASE WHEN i % 10 < 8 THEN ? WHEN i % 10 = 8 THEN ? ELSE ? END, 'pkg', 'completed', 1,
              strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || ((i / 5) * 60) || ' seconds'), ? FROM k`,
      UPDATES,
      UPDATES,
      u.orgId,
      ...drones,
      from,
      from,
    );
    db.run(
      `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < 59)
       INSERT INTO firmware_updates (id, org_id, drone_id, package_id, status, progress, created_at, updated_at)
       SELECT 'fs-' || i, ?, ?, 'pkg', 'completed', 1, strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || (100 * 86400 + i * 60) || ' seconds'), ? FROM k`,
      u.orgId,
      sparse,
      from,
      from,
    );
    db.run(
      `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < 999)
       INSERT INTO firmware_updates (id, org_id, drone_id, package_id, status, progress, created_at, updated_at)
       SELECT 'fx-' || i, ?, ?, 'pkg-x', 'completed', 1, strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || i || ' seconds'), ? FROM k`,
      other.orgId,
      otherDrone,
      from,
      from,
    );
  }, 120_000);

  afterAll(async () => {
    await s?.close();
  });

  const list = async (path: string) => {
    const r = await watchedLeast(s.ctx.db, () => call('GET', path), BOUNDS);
    expect(r.value.statusCode, path).toBe(200);
    expect(r.blocked, path).toBeLessThan(BOUNDS.blocked);
    expect(r.longest, path).toBeLessThan(BOUNDS.statement);
    return r.value.json() as Record<string, unknown>[];
  };

  it(`lists the operations of the period, the earliest first – at most \`limit\` (1000 unless it says otherwise, ${MAX_LISTED_SCHEDULES} at most) – a few at a time`, async () => {
    const period = `from=${from}&to=${to}`;
    const first = await list(`${org}/schedules?${period}`);
    expect(first.map((r) => r.id)).toEqual(planned.slice(0, 1000).map((p) => p.id));
    expect(first[0]).toEqual({
      id: planned[0]!.id,
      missionId: null,
      missionName: 'Survey',
      droneId: drones[0],
      droneName: 'S0',
      pilotId: u.userId,
      pilotName: 'Sky Scheduler',
      plannedAt: from,
      status: 'scheduled',
      flightId: null,
      createdAt: from,
    });
    expect((await list(`${org}/schedules?${period}&limit=${MAX_LISTED_SCHEDULES}`)).map((r) => r.id)).toEqual(planned.slice(0, MAX_LISTED_SCHEDULES).map((p) => p.id));
    // Their order read a thousand at a time: no statement gives more rows, however many are listed.
    const most = await watched(s.ctx.db, () => call('GET', `${org}/schedules?${period}&limit=${MAX_LISTED_SCHEDULES}`));
    expect(most.value.statusCode).toBe(200);
    expect(Math.max(...most.ran.map((r) => r.rows))).toBe(1000);
    // Each page found in the index from where the one before ended (by time and id): none reads
    // again those planned at the same time as the last one read.
    const seeks = (ran: Ran[], index: string) => {
      const sql = [...new Set(ran.filter((r) => r.sql.includes(`INDEXED BY ${index}`)).map((r) => r.sql))];
      expect(sql).toHaveLength(1);
      return s.ctx.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql[0]}`, ...sql[0]!.split('?').slice(1).map(() => 'x')).map((p) => p.detail).join(' | ');
    };
    expect(seeks(most.ran, 'schedules_org')).toMatch(/USING COVERING INDEX schedules_org \(org_id=\? AND \(planned_at,id\)>\(\?,\?\) AND planned_at<\?\)/);
    // One drone's – all 4000 of the period, from its own index.
    expect((await list(`${org}/schedules?${period}&droneId=${drones[1]}&limit=${MAX_LISTED_SCHEDULES}`)).map((r) => r.id)).toEqual(planned.filter((p) => p.drone === 1).map((p) => p.id));
    const ofDrone = await watched(s.ctx.db, () => call('GET', `${org}/schedules?${period}&droneId=${drones[1]}&limit=${MAX_LISTED_SCHEDULES}`));
    expect(seeks(ofDrone.ran, 'schedules_drone')).toMatch(/USING COVERING INDEX schedules_drone \(drone_id=\? AND \(planned_at,id\)>\(\?,\?\) AND planned_at<\?\)/);
    // A period beginning and ending among operations planned at the same time: those planned within it.
    expect((await list(`${org}/schedules?from=${iso(base + 60_000)}&to=${iso(base + 120_000)}`)).map((r) => r.id)).toEqual(planned.slice(7, 21).map((p) => p.id));
    // The default period (a week ago to 90 days ahead) has none of these.
    expect(await list(`${org}/schedules`)).toEqual([]);
    for (const limit of ['0', String(MAX_LISTED_SCHEDULES + 1), '1.5', 'many']) {
      expect((await call('GET', `${org}/schedules?${period}&limit=${limit}`)).statusCode, limit).toBe(400);
    }
  });

  it('lists an operation as it is when it is written – one deleted or moved out of the period meanwhile left out', async () => {
    const [gone, moved] = [planned[3]!.id, planned[4]!.id];
    const db = s.ctx.db;
    const kept = db.all<Record<string, unknown>>('SELECT * FROM schedules WHERE id IN (?, ?)', gone, moved);
    const own = db as unknown as Record<string, unknown>;
    // Once the order is read (the ids), and before the operations are: one deleted, one moved out of the period.
    own.all = (sql: string, ...args: Param[]) => {
      const out = Db.prototype.all.call(db, sql, ...args);
      if (sql.includes('FROM schedules s INDEXED BY schedules_org')) {
        Db.prototype.run.call(db, 'DELETE FROM schedules WHERE id = ?', gone);
        Db.prototype.run.call(db, "UPDATE schedules SET planned_at = '2027-12-01T00:00:00.000Z' WHERE id = ?", moved);
      }
      return out;
    };
    try {
      const r = await call('GET', `${org}/schedules?from=${from}&to=${to}&limit=10`);
      expect(r.statusCode).toBe(200);
      expect((r.json() as { id: string }[]).map((x) => x.id)).toEqual(planned.slice(0, 10).map((p) => p.id).filter((id) => id !== gone && id !== moved));
    } finally {
      delete own.all;
      db.run('DELETE FROM schedules WHERE id IN (?, ?)', gone, moved);
      for (const r of kept) db.run(`INSERT INTO schedules (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`, ...(Object.values(r) as Param[]));
    }
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM schedules WHERE id IN (?, ?) AND planned_at < ?', gone, moved, to)!.n).toBe(2);
  });

  it('firmware updates: the latest 200 of the organisation and of a drone, each from the index of its updates by time', async () => {
    /** The updates as seeded, the latest first: those made at the same time, the last made first. */
    const latest = (drone: number | null) => {
      const out: string[] = [];
      for (let group = 0; out.length < 200 && group * 5 < UPDATES; group++) {
        for (let i = Math.min(group * 5 + 4, UPDATES - 1); i >= group * 5 && out.length < 200; i--) if (drone === null || updatedDrone(i) === drone) out.push(`fu-${(i * 7919) % UPDATES}`);
      }
      return out;
    };
    expect((await list(`${org}/firmware-updates`)).map((r) => r.id)).toEqual(latest(null));
    expect((await list(`${org}/firmware-updates?droneId=${drones[0]}`)).map((r) => r.id)).toEqual(latest(0));
    expect((await list(`${org}/firmware-updates?droneId=${drones[2]}`)).map((r) => r.id)).toEqual(latest(2));
    expect((await list(`${org}/firmware-updates?droneId=${sparse}`)).map((r) => r.id)).toEqual(Array.from({ length: 60 }, (_, i) => `fs-${i}`));
  });
});
