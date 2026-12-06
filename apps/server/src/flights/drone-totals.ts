/**
 * What a drone's flights add up to – flight time, distance, flights, battery use and the health of
 * its latest flights – read from the index of its flights a page at a time, in the order of their
 * start: however long its history, the event loop is never held long by one drone (each page is a
 * step, see `runSliced`). The sums are made as the database makes them (`Sum`), in the order of the
 * index: the same totals one `SUM()` of its flights gives.
 */
import type { Db } from '../db/database';
import type { Steps } from '../lib/slice';
import { Sum } from './activity';

/** A drone's flights read per page (each page a step). */
export const DRONE_FLIGHTS_PAGE = 1000;

/**
 * The drone's flights – those started before `before`, when given – a page at a time in the order of
 * their start (those started at the same moment in the order of their id): `columns` of each. Each
 * page goes on from the last flight read, found in the index of the drone's flights in that order
 * (`flights_drone_history`) – however many flights share a start, a page reads its own flights only.
 */
export function* droneFlightPages<T extends { id: string; started_at: string }>(
  db: Db,
  droneId: string,
  columns: string,
  before?: string,
  pageSize = DRONE_FLIGHTS_PAGE,
): Generator<T[], void, void> {
  let after: [string, string] = ['', ''];
  for (;;) {
    const page = db.all<T>(
      `SELECT id, started_at, ${columns} FROM flights
        WHERE drone_id = ? AND (started_at, id) > (?, ?)${before === undefined ? '' : ' AND started_at < ?'}
        ORDER BY started_at, id LIMIT ${pageSize}`,
      droneId,
      ...after,
      ...(before === undefined ? [] : [before]),
    );
    if (page.length) yield page;
    if (page.length < pageSize) return;
    const last = page[page.length - 1]!;
    after = [last.started_at, last.id];
  }
}

/** A drone's flight time (s – summed as the database sums) and flights: all of them, or those started before `before`. */
export function* droneUsageSteps(db: Db, droneId: string, before?: string): Steps<{ seconds: number; flights: number }> {
  const time = new Sum();
  let flights = 0;
  for (const page of droneFlightPages<{ id: string; started_at: string; duration_s: number }>(db, droneId, 'duration_s', before)) {
    for (const f of page) {
      time.add(f.duration_s);
      flights++;
    }
    yield;
  }
  return { seconds: time.value, flights };
}

/**
 * Battery use (% of a pack a minute) of a drone's finished flights of a minute or more that used
 * some, in the order of their start: how many, the first five and the last five.
 */
export interface BatteryRates {
  n: number;
  first: number[];
  last: number[];
}

/**
 * Battery health (%): the use of the first flights over that of the latest (as many, five at most) –
 * a battery that drains faster than it did is worn. Null with fewer than six flights to compare.
 */
export function batteryHealthOf(rates: BatteryRates): number | null {
  if (rates.n < 6) return null;
  const k = Math.min(5, Math.floor(rates.n / 2));
  const avg = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  const baseline = avg(rates.first.slice(0, k));
  const recent = avg(rates.last.slice(-k));
  if (!(baseline > 0) || !(recent > 0)) return null;
  return Math.round(Math.max(0, Math.min(100, (100 * baseline) / recent)));
}

export interface DroneTotals {
  /** Its flights (whatever their status), their flight time (s) and distance (m). */
  flights: number;
  time: Sum;
  distance: Sum;
  /** Those no longer in progress, and the battery they used (% of a pack, added in the order of their start). */
  finished: number;
  batteryUsedPct: number;
  rates: BatteryRates;
  /** Health scores of its latest ten flights with one, the latest first. */
  health: number[];
}

/** What all the drone's flights add up to (see `DroneTotals`), a page of flights a step. */
export function* droneTotalsSteps(db: Db, droneId: string): Steps<DroneTotals> {
  const out: DroneTotals = { flights: 0, time: new Sum(), distance: new Sum(), finished: 0, batteryUsedPct: 0, rates: { n: 0, first: [], last: [] }, health: [] };
  type Row = { id: string; started_at: string; duration_s: number; distance_m: number; health_score: number | null; battery_start: number | null; battery_end: number | null; status: string };
  for (const page of droneFlightPages<Row>(db, droneId, 'duration_s, distance_m, health_score, battery_start, battery_end, status')) {
    for (const f of page) {
      out.flights++;
      out.time.add(f.duration_s);
      out.distance.add(f.distance_m);
      if (f.health_score !== null) {
        out.health.unshift(f.health_score);
        if (out.health.length > 10) out.health.pop();
      }
      if (f.status === 'in_progress') continue;
      out.finished++;
      if (f.battery_start === null || f.battery_end === null) continue;
      out.batteryUsedPct += Math.max(0, f.battery_start - f.battery_end);
      if (f.duration_s >= 60 && f.battery_start > f.battery_end) {
        const rate = (f.battery_start - f.battery_end) / (f.duration_s / 60);
        out.rates.n++;
        if (out.rates.first.length < 5) out.rates.first.push(rate);
        out.rates.last.push(rate);
        if (out.rates.last.length > 5) out.rates.last.shift();
      }
    }
    yield;
  }
  return out;
}

/** The average of the latest health scores (`DroneTotals.health`) as the database averages them – null without any. */
export function healthAverage(scores: readonly number[]): number | null {
  if (!scores.length) return null;
  const s = new Sum();
  for (const v of scores) s.add(v);
  return s.value / scores.length;
}
