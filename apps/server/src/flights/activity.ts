/**
 * An organisation's flying in a period – in all, per day, per drone and per pilot – summed up from
 * its flights read a page at a time (in the order of their start, the order of the index of the
 * organisation's flights): however many flights and drones it has, the event loop is never held
 * long (see `runSliced`).
 */
import type { DroneStatsDto, OperatorStatsDto, Role } from '@athena-sky/shared';
import { can } from '@athena-sky/shared';
import type { Db } from '../db/database';
import type { Steps } from '../lib/slice';
import { binaryCompare } from '../lib/util';

export { binaryCompare };

/**
 * A sum of floating-point numbers made as SQLite's `SUM()` makes it (Kahan–Babuška–Neumaier, in
 * the order they come): the totals stay what they were when the database added them up.
 */
export class Sum {
  private s = 0;
  private e = 0;
  add(r: number): void {
    const t = this.s + r;
    if (Math.abs(this.s) > Math.abs(r)) this.e += this.s - t + r;
    else this.e += r - t + this.s;
    this.s = t;
  }
  get value(): number {
    return this.s + this.e;
  }
}

export interface DroneActivity {
  flights: number;
  time: Sum;
  distance: Sum;
  last: string | null;
  health: Sum;
  healthCount: number;
  pilots: Set<string>;
}

export interface PilotActivity {
  flights: number;
  time: Sum;
  distance: Sum;
  last: string | null;
  drones: Set<string>;
  longest: number;
}

export interface Activity {
  flights: number;
  time: Sum;
  distance: Sum;
  /** Flights and flight time per day (`day` of the start), when asked for. */
  perDay: Map<string, { flights: number; flightTimeS: number }>;
  drones: Map<string, DroneActivity>;
  pilots: Map<string, PilotActivity>;
}

/** Flights read per page (each page a step). */
const PAGE = 500;

/**
 * The organisation's flights started in [from, to] (both included) – of the `drones` given only,
 * when given (a fleet's) – a page at a time in the order of their start, summed up as they are read.
 */
export function* activitySteps(db: Db, orgId: string, from: string, to: string, opts: { drones?: ReadonlySet<string> | null; day?: (iso: string) => string } = {}): Steps<Activity> {
  const out: Activity = { flights: 0, time: new Sum(), distance: new Sum(), perDay: new Map(), drones: new Map(), pilots: new Map() };
  // After the last flight read: from its start on in the index (the flights started at the same
  // moment told apart by their rowid).
  let after: [string, number] = [from, -1];
  for (;;) {
    const page = db.all<{ rid: number; drone_id: string; pilot_id: string | null; started_at: string; duration_s: number; distance_m: number; health_score: number | null }>(
      `SELECT rowid AS rid, drone_id, pilot_id, started_at, duration_s, distance_m, health_score FROM flights
        WHERE org_id = ? AND started_at >= ? AND started_at <= ? AND (started_at > ? OR rowid > ?)
        ORDER BY started_at, rowid LIMIT ${PAGE}`,
      orgId,
      after[0],
      to,
      ...after,
    );
    for (const r of page) {
      if (opts.drones && !opts.drones.has(r.drone_id)) continue;
      out.flights++;
      out.time.add(r.duration_s);
      out.distance.add(r.distance_m);
      if (opts.day) {
        const k = opts.day(r.started_at);
        const cur = out.perDay.get(k);
        if (cur) {
          cur.flights++;
          cur.flightTimeS += r.duration_s;
        } else out.perDay.set(k, { flights: 1, flightTimeS: r.duration_s });
      }
      let d = out.drones.get(r.drone_id);
      if (!d) out.drones.set(r.drone_id, (d = { flights: 0, time: new Sum(), distance: new Sum(), last: null, health: new Sum(), healthCount: 0, pilots: new Set() }));
      d.flights++;
      d.time.add(r.duration_s);
      d.distance.add(r.distance_m);
      if (d.last === null || r.started_at > d.last) d.last = r.started_at;
      if (r.health_score !== null) {
        d.health.add(r.health_score);
        d.healthCount++;
      }
      if (r.pilot_id !== null) {
        d.pilots.add(r.pilot_id);
        let p = out.pilots.get(r.pilot_id);
        if (!p) out.pilots.set(r.pilot_id, (p = { flights: 0, time: new Sum(), distance: new Sum(), last: null, drones: new Set(), longest: 0 }));
        p.flights++;
        p.time.add(r.duration_s);
        p.distance.add(r.distance_m);
        if (p.last === null || r.started_at > p.last) p.last = r.started_at;
        p.drones.add(r.drone_id);
        if (r.duration_s > p.longest) p.longest = r.duration_s;
      }
    }
    if (page.length < PAGE) return out;
    const last = page[page.length - 1]!;
    after = [last.started_at, last.rid];
    yield;
  }
}

/**
 * Every drone of the organisation (of the fleet, when given) with its flying in the period: most
 * flight time first, then most flights, then by name.
 */
export function droneStatsOf(db: Db, orgId: string, fleetId: string | null, activity: Activity): DroneStatsDto[] {
  const drones = db.all<{ id: string; name: string; fleet_name: string | null }>(
    'SELECT d.id, d.name, fl.name AS fleet_name FROM drones d LEFT JOIN fleets fl ON fl.id = d.fleet_id WHERE d.org_id = ? AND (? IS NULL OR d.fleet_id = ?)',
    orgId,
    fleetId,
    fleetId,
  );
  return drones
    .map((d) => {
      const a = activity.drones.get(d.id);
      const flights = a?.flights ?? 0;
      const time = a ? a.time.value : 0;
      return {
        droneId: d.id,
        name: d.name,
        fleetName: d.fleet_name ?? null,
        flights,
        flightTimeS: time,
        distanceM: a ? a.distance.value : 0,
        lastFlightAt: a?.last ?? null,
        avgDurationS: flights ? time / flights : 0,
        avgHealthScore: a && a.healthCount ? Math.round(a.health.value / a.healthCount) : null,
        pilots: a?.pilots.size ?? 0,
      };
    })
    .sort((x, y) => y.flightTimeS - x.flightTimeS || y.flights - x.flights || binaryCompare(x.name, y.name) || binaryCompare(x.droneId, y.droneId));
}

/**
 * The organisation's members with their flying in the period (those who may fly, and any who flew):
 * most flight time first, then most flights, then by name.
 */
export function operatorStatsOf(db: Db, orgId: string, activity: Activity): OperatorStatsDto[] {
  const members = db.all<{ id: string; name: string; email: string; role: Role }>('SELECT u.id, u.name, u.email, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ?', orgId);
  return members
    .map((u) => {
      const a = activity.pilots.get(u.id);
      return {
        role: u.role,
        row: {
          userId: u.id,
          name: u.name,
          email: u.email,
          flights: a?.flights ?? 0,
          flightTimeS: a ? a.time.value : 0,
          distanceM: a ? a.distance.value : 0,
          lastFlightAt: a?.last ?? null,
          dronesFlown: a?.drones.size ?? 0,
          longestFlightS: a?.longest ?? 0,
        },
      };
    })
    .filter((x) => x.row.flights > 0 || can(x.role, 'drone.control'))
    .map((x) => x.row)
    .sort((x, y) => y.flightTimeS - x.flightTimeS || y.flights - x.flights || binaryCompare(x.name, y.name) || binaryCompare(x.userId, y.userId));
}
