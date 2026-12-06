/**
 * Compliance and performance reports over a period (filter by fleet, drone, pilot; choose the
 * sections), as JSON for the web app, CSV (one row per flight) or a printable HTML document.
 */
import type { ComplianceDto, ReportDto, ReportFlightRow, ReportPerformanceRow, ReportSection } from '@athena-sky/shared';
import { REPORT_SECTIONS } from '@athena-sky/shared';
import type { Db } from '../db/database';
import { csvCell } from '../lib/csv';
import { parseJson } from '../db/database';
import { OverdueLookup, type MaintenanceService } from '../maintenance/maintenance-service';
import { badRequest } from '../lib/errors';
import { runAtOnce, type Steps } from '../lib/slice';
import { flightsInWindows, periodPageSteps } from '../flights/windows';

export interface ReportOptions {
  from: string;
  to: string;
  fleetId?: string | null;
  droneId?: string | null;
  pilotId?: string | null;
  sections?: ReportSection[];
}

interface FlightRow {
  id: string;
  drone_id: string;
  drone_name: string;
  pilot_id: string | null;
  pilot_name: string | null;
  mission_id: string | null;
  mission_name: string | null;
  started_at: string;
  ended_at: string | null;
  duration_s: number;
  distance_m: number;
  max_alt_m: number;
  battery_start: number | null;
  battery_end: number | null;
  health_score: number | null;
  compliance: string | null;
  metrics: string | null;
  findings: string | null;
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;

export function buildReport(db: Db, maintenance: MaintenanceService, orgId: string, opts: ReportOptions): ReportDto {
  return runAtOnce(buildReportSteps(db, maintenance, orgId, opts));
}

/**
 * Flights a report covers at most: a longer period of a busy organisation is refused, saying so
 * (each flight is held in memory while the report is made).
 */
export const REPORT_MAX_FLIGHTS = 20_000;

/** The categories of the UTM alerts a report counts (see realtime/notifications.ts). */
const UTM_ALERT_CATEGORIES = ['airspace', 'altitude', 'separation', 'traffic'] as const;
const UTM_ALERT_CATEGORY = new Set<string>(UTM_ALERT_CATEGORIES);
/** Notifications read per statement while a report counts its UTM alerts. */
const ALERTS_PER_STEP = 1000;
/** Payload records read per statement while a report counts its AI detections (each at most 16 KB). */
const RECORDS_PER_STEP = 100;
/** Flights gone through per step by a section's passes over the report's flights. */
const FLIGHTS_PER_STEP = 1000;
/** Later than any time as stored: the end of a flight still going on. */
export const STILL_GOING_ON = '\uffff';

/**
 * The flights of each drone, from their start to their end (one still going on: `STILL_GOING_ON`),
 * merged where they overlap as they are added – a report adds them in the order of their start, so
 * each joins or follows the drone's last (one added out of that order is put in its place) – and
 * whether a time falls during one of them, by a binary search.
 */
export class FlownIntervals {
  private readonly byDrone = new Map<string, [string, string][]>();

  add(droneId: string, start: string, end: string): void {
    let list = this.byDrone.get(droneId);
    if (!list) this.byDrone.set(droneId, (list = []));
    // The last one begun at or before this one: the drone's last, unless added out of order.
    let at = list.length - 1;
    if (at >= 0 && list[at]![0] > start) at = lastBegunBy(list, start);
    const before = at >= 0 ? list[at]! : null;
    let cur: number;
    if (before && start <= before[1]) {
      if (end > before[1]) before[1] = end;
      cur = at;
    } else {
      list.splice(at + 1, 0, [start, end]);
      cur = at + 1;
    }
    // Those it reaches now (only one added out of order can reach any).
    const merged = list[cur]!;
    let next = cur + 1;
    while (next < list.length && list[next]![0] <= merged[1]) {
      if (list[next]![1] > merged[1]) merged[1] = list[next]![1];
      next++;
    }
    if (next > cur + 1) list.splice(cur + 1, next - cur - 1);
  }

  /** Whether the time falls during one of the drone's flights. */
  during(droneId: string | null, at: string): boolean {
    const list = droneId === null ? undefined : this.byDrone.get(droneId);
    if (!list) return false;
    const i = lastBegunBy(list, at);
    return i >= 0 && list[i]![1] >= at;
  }
}

/** The index of the last of the intervals (in the order of their start) begun at or before `at`; -1: none. */
function lastBegunBy(list: readonly (readonly [string, string])[], at: string): number {
  let lo = 0;
  let hi = list.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]![0] <= at) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/**
 * The organisation's UTM alerts of the period (and filters) by their code – the most frequent first
 * (then by code) – a page of an index at a time (migration 30): those of a drone in the index of its
 * notifications by time, else those of each category in the index of the organisation's by category
 * and time; each page read from where the last ended, never from the period's start again. Of a
 * fleet: those of its drones. With a pilot: those raised during the flights of the report (`flown`:
 * each drone's, from their start to their end – one still going on, from its start on).
 */
export function* utmAlertSteps(db: Db, orgId: string, opts: Pick<ReportOptions, 'from' | 'to' | 'fleetId' | 'droneId'>, flown: FlownIntervals | null): Steps<{ code: string; count: number }[]> {
  const counts = new Map<string, number>();
  const fleet = opts.fleetId ? new Set(db.all<{ id: string }>('SELECT id FROM drones WHERE org_id = ? AND fleet_id = ?', orgId, opts.fleetId).map((d) => d.id)) : null;
  // Each list: its index, what fixes its leading columns, and whether a row is of the category.
  const lists = opts.droneId
    ? [{ from: 'notifications n INDEXED BY notifications_drone', where: 'n.drone_id = ?', args: [opts.droneId] }]
    : UTM_ALERT_CATEGORIES.map((category) => ({ from: 'notifications n INDEXED BY notifications_org_category', where: 'n.org_id = ? AND n.category = ?', args: [orgId, category] }));
  for (const list of lists) {
    let after: { at: string; rid: number } | null = null;
    for (;;) {
      yield;
      const rows: { rid: number; org_id: string; category: string; code: string; drone_id: string | null; created_at: string }[] = db.all(
        `SELECT n.rowid AS rid, n.org_id, n.category, n.code, n.drone_id, n.created_at FROM ${list.from}
          WHERE ${list.where} AND n.created_at >= ? AND n.created_at <= ?${after ? ' AND (n.created_at > ? OR n.rowid > ?)' : ''}
          ORDER BY n.created_at, n.rowid LIMIT ?`,
        ...list.args,
        after ? after.at : opts.from,
        opts.to,
        ...(after ? [after.at, after.rid] : []),
        ALERTS_PER_STEP,
      );
      for (const r of rows) {
        if (r.org_id !== orgId || !UTM_ALERT_CATEGORY.has(r.category)) continue;
        if (fleet && (r.drone_id === null || !fleet.has(r.drone_id))) continue;
        if (flown && !flown.during(r.drone_id, r.created_at)) continue;
        counts.set(r.code, (counts.get(r.code) ?? 0) + 1);
      }
      if (rows.length < ALERTS_PER_STEP) break;
      const last = rows[rows.length - 1]!;
      after = { at: last.created_at, rid: last.rid };
    }
  }
  return [...counts.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}

/**
 * The AI detections of the flights (`ai.detection` payload records) by the class of the object – the
 * most frequent first (then by class) – and how many of the flights have any: each flight's records
 * read a page at a time in the index of its records by time (only the detections' data), however
 * many it has.
 */
export function* aiDetectionSteps(db: Db, flightIds: readonly string[]): Steps<{ detections: { cls: string; count: number }[]; flightsWithDetections: number }> {
  const counts = new Map<string, number>();
  let flightsWithDetections = 0;
  for (const flightId of flightIds) {
    let after: { t: number; rid: number } | null = null;
    let any = false;
    for (;;) {
      yield;
      const rows: { rid: number; t: number; data: string | null }[] = db.all(
        `SELECT rowid AS rid, t, CASE WHEN kind = 'ai.detection' THEN data END AS data FROM payload_records INDEXED BY payload_records_flight
          WHERE flight_id = ?${after ? ' AND t >= ? AND (t > ? OR rowid > ?)' : ''} ORDER BY t, rowid LIMIT ?`,
        flightId,
        ...(after ? [after.t, after.t, after.rid] : []),
        RECORDS_PER_STEP,
      );
      for (const r of rows) {
        if (r.data === null) continue;
        any = true;
        const cls = String(parseJson<{ cls?: string } | null>(r.data, {})?.cls ?? 'object');
        counts.set(cls, (counts.get(cls) ?? 0) + 1);
      }
      if (rows.length < RECORDS_PER_STEP) break;
      const last = rows[rows.length - 1]!;
      after = { t: last.t, rid: last.rid };
    }
    if (any) flightsWithDetections++;
  }
  return {
    detections: [...counts.entries()].map(([cls, count]) => ({ cls, count })).sort((a, b) => b.count - a.count || (a.cls < b.cls ? -1 : a.cls > b.cls ? 1 : 0)),
    flightsWithDetections,
  };
}

/** The filters of a report beyond the organisation and the period (each ` AND …` on `f`), and their arguments. */
function reportFilters(opts: Pick<ReportOptions, 'fleetId' | 'droneId' | 'pilotId'>): { extra: string; args: string[] } {
  let extra = '';
  const args: string[] = [];
  if (opts.fleetId) {
    extra += ' AND f.drone_id IN (SELECT id FROM drones WHERE fleet_id = ?)';
    args.push(opts.fleetId);
  }
  if (opts.droneId) {
    extra += ' AND f.drone_id = ?';
    args.push(opts.droneId);
  }
  if (opts.pilotId) {
    extra += ' AND f.pilot_id = ?';
    args.push(opts.pilotId);
  }
  return { extra, args };
}

/**
 * The flights a report of the period (and filters) would cover: counted in the index of the
 * organisation's flights – a window of their start at a time (see flights/windows.ts).
 */
export function* reportFlightCountSteps(db: Db, orgId: string, opts: Pick<ReportOptions, 'from' | 'to' | 'fleetId' | 'droneId' | 'pilotId'>): Steps<number> {
  const { extra, args } = reportFilters(opts);
  const counted = yield* periodPageSteps<{ n: number }>(db, { orgId, from: opts.from, to: opts.to, where: extra, args, sums: 'COUNT(*) AS n', keys: ['n'], order: 'f.started_at DESC', offset: 0, limit: 0 });
  return counted.sums.n;
}

/** The report, a few flights (or a section) at a time (see `runSliced`): a long period never holds up the server. */
export function* buildReportSteps(db: Db, maintenance: MaintenanceService, orgId: string, opts: ReportOptions): Steps<ReportDto> {
  const sections = opts.sections?.length ? opts.sections : [...REPORT_SECTIONS];
  // The flights of the period (and filters): counted first, then read a window of their start at a time.
  const { extra, args } = reportFilters(opts);
  const count = yield* reportFlightCountSteps(db, orgId, opts);
  if (count > REPORT_MAX_FLIGHTS) {
    throw badRequest(`The report would cover ${count} flights – at most ${REPORT_MAX_FLIGHTS} fit in one: choose a shorter period, or a fleet, drone or pilot`);
  }
  // Whether each flight was flown with overdue maintenance: each drone's tasks and flights read once.
  const overdueAt = new OverdueLookup(db);
  const toRow = (f: FlightRow): ReportFlightRow & { droneId: string; pilotId: string | null; warnings: number; criticals: number; batteryRate: number | null; overdue: string[]; violations: string[]; durationS: number; distanceM: number } => {
    const metrics = parseJson<Record<string, number>>(f.metrics, {});
    const findings = parseJson<{ severity: string; code: string }[]>(f.findings, []);
    const compliance = parseJson<ComplianceDto | null>(f.compliance, null);
    const violations = (compliance?.violations ?? []).map((v) => v.type);
    const overdue = overdueAt.at(f.drone_id, f.started_at);
    const issues = [...(compliance?.violations ?? []).map((v) => v.message), ...overdue.map((n) => `Flown with overdue maintenance: ${n}`)];
    return {
      id: f.id,
      droneId: f.drone_id,
      pilotId: f.pilot_id,
      startedAt: f.started_at,
      droneName: f.drone_name,
      pilotName: f.pilot_name ?? null,
      missionName: f.mission_name ?? null,
      durationMin: r1(f.duration_s / 60),
      distanceKm: r2(f.distance_m / 1000),
      maxAltM: Math.round(f.max_alt_m),
      batteryUsedPct: f.battery_start !== null && f.battery_end !== null ? r1(f.battery_start - f.battery_end) : null,
      healthScore: f.health_score,
      routeMeanM: Number.isFinite(metrics.routeMeanM) ? metrics.routeMeanM! : null,
      routeOutsidePct: Number.isFinite(metrics.routeOutsidePct) ? metrics.routeOutsidePct! : null,
      issues,
      warnings: findings.filter((x) => x.severity === 'warning').length,
      criticals: findings.filter((x) => x.severity === 'critical').length,
      batteryRate: Number.isFinite(metrics.batteryRatePctPerMin) ? metrics.batteryRatePctPerMin! : null,
      overdue,
      violations,
      // Unrounded: totals are sums of these, rounded once (not sums of rounded rows).
      durationS: f.duration_s,
      distanceM: f.distance_m,
    };
  };
  const flights: ReturnType<typeof toRow>[] = [];
  // With a pilot: the flights of each drone, from their start to their end (one still going on:
  // from its start on), merged as they are read – the UTM alerts of the report are those raised
  // during them.
  const flown = opts.pilotId ? new FlownIntervals() : null;
  // In the order of their start, a window of it at a time (see flights/windows.ts): however few of
  // the period's flights the filters keep, a step looks through at most a window of them.
  let n = 0;
  for (const f of flightsInWindows<FlightRow>(db, {
    orgId,
    from: opts.from,
    to: opts.to,
    dir: 'asc',
    select: `f.id, f.drone_id, d.name AS drone_name, f.pilot_id, u.name AS pilot_name, f.mission_id, m.name AS mission_name, f.started_at, f.ended_at,
             f.duration_s, f.distance_m, f.max_alt_m, f.battery_start, f.battery_end, f.health_score, f.compliance, a.metrics, a.findings`,
    join: ' JOIN drones d ON d.id = f.drone_id LEFT JOIN users u ON u.id = f.pilot_id LEFT JOIN missions m ON m.id = f.mission_id LEFT JOIN flight_analyses a ON a.flight_id = f.id',
    where: extra,
    args,
    order: 'f.started_at, f.rowid',
  })) {
    if (f === null || ++n % 16 === 0) yield;
    if (f === null) continue;
    yield* overdueAt.prepare(f.drone_id);
    flights.push(toRow(f));
    flown?.add(f.drone_id, f.started_at, f.ended_at ?? STILL_GOING_ON);
  }
  // Each section goes through the flights a step of them at a time.
  const each = function* (visit: (f: (typeof flights)[number]) => void): Steps<void> {
    for (let i = 0; i < flights.length; i++) {
      if (i % FLIGHTS_PER_STEP === 0) yield;
      visit(flights[i]!);
    }
    yield;
  };
  const out: ReportDto = { generatedAt: new Date().toISOString(), range: { from: opts.from, to: opts.to }, filters: { fleetId: opts.fleetId ?? null, droneId: opts.droneId ?? null, pilotId: opts.pilotId ?? null }, sections };
  if (sections.includes('summary')) {
    // Sums in the order of the flights (rounded once).
    let durationS = 0;
    let distanceM = 0;
    let missionFlights = 0;
    let healthSum = 0;
    let healthN = 0;
    const drones = new Set<string>();
    const pilots = new Set<string>();
    yield* each((f) => {
      durationS += f.durationS;
      distanceM += f.distanceM;
      drones.add(f.droneId);
      if (f.pilotId) pilots.add(f.pilotId);
      if (f.missionName) missionFlights++;
      if (f.healthScore !== null) {
        healthSum += f.healthScore;
        healthN++;
      }
    });
    out.summary = {
      flights: flights.length,
      hours: r1(durationS / 3600),
      distanceKm: r2(distanceM / 1000),
      drones: drones.size,
      pilots: pilots.size,
      avgDurationMin: flights.length ? r1(durationS / 60 / flights.length) : 0,
      missionFlights,
      avgHealth: healthN ? r1(healthSum / healthN) : null,
    };
  }
  if (sections.includes('performance')) {
    // Each drone's (or pilot's) sums, in the order of its flights; named as its first flight names it.
    interface Sums {
      id: string;
      name: string;
      flights: number;
      durationS: number;
      distanceM: number;
      missionFlights: number;
      warnings: number;
      criticals: number;
      /** Each average's sum and how many it adds up. */
      health: [number, number];
      batteryRate: [number, number];
      routeMean: [number, number];
      routeOutside: [number, number];
    }
    const add = (to: [number, number], v: number | null) => {
      if (v === null) return;
      to[0] += v;
      to[1]++;
    };
    const mean = (of: [number, number]) => (of[1] ? of[0] / of[1] : null);
    const group = function* (key: (f: (typeof flights)[number]) => string | null, name: (f: (typeof flights)[number]) => string): Steps<ReportPerformanceRow[]> {
      const by = new Map<string, Sums>();
      yield* each((f) => {
        const k = key(f);
        if (!k) return;
        let g = by.get(k);
        if (!g) {
          g = { id: k, name: name(f), flights: 0, durationS: 0, distanceM: 0, missionFlights: 0, warnings: 0, criticals: 0, health: [0, 0], batteryRate: [0, 0], routeMean: [0, 0], routeOutside: [0, 0] };
          by.set(k, g);
        }
        g.flights++;
        g.durationS += f.durationS;
        g.distanceM += f.distanceM;
        if (f.missionName) g.missionFlights++;
        g.warnings += f.warnings;
        g.criticals += f.criticals;
        add(g.health, f.healthScore);
        add(g.batteryRate, f.batteryRate);
        add(g.routeMean, f.routeMeanM);
        add(g.routeOutside, f.routeOutsidePct);
      });
      const rows: ReportPerformanceRow[] = [];
      for (const g of by.values()) {
        const health = mean(g.health);
        const batteryRate = mean(g.batteryRate);
        const routeMean = mean(g.routeMean);
        const routeOutside = mean(g.routeOutside);
        rows.push({
          id: g.id,
          name: g.name,
          flights: g.flights,
          hours: r1(g.durationS / 3600),
          distanceKm: r2(g.distanceM / 1000),
          avgHealth: health === null ? null : r1(health),
          avgBatteryRatePctPerMin: batteryRate === null ? null : r2(batteryRate),
          missionFlights: g.missionFlights,
          routeMeanM: routeMean === null ? null : r1(routeMean),
          routeOutsidePct: routeOutside === null ? null : r1(routeOutside),
          warnings: g.warnings,
          criticals: g.criticals,
        });
      }
      return rows.sort((a, b) => b.hours - a.hours);
    };
    const byDrone = yield* group((f) => f.droneId, (f) => f.droneName);
    const byPilot = yield* group((f) => f.pilotId, (f) => f.pilotName ?? 'Unknown');
    out.performance = { byDrone, byPilot };
  }
  if (sections.includes('compliance')) {
    const types = new Map<string, number>();
    let overdueFlights = 0;
    let withIssues = 0;
    yield* each((f) => {
      for (const v of f.violations) types.set(v, (types.get(v) ?? 0) + 1);
      if (f.overdue.length) overdueFlights++;
      if (f.issues.length) withIssues++;
    });
    if (overdueFlights) types.set('maintenance', overdueFlights);
    const utmAlerts = yield* utmAlertSteps(db, orgId, opts, flown);
    out.compliance = {
      flightsWithIssues: withIssues,
      compliantPct: flights.length ? r1(((flights.length - withIssues) / flights.length) * 100) : 100,
      issues: [...types.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
      utmAlerts,
      overdueMaintenanceFlights: overdueFlights,
    };
  }
  yield;
  if (sections.includes('maintenance')) {
    const ov = yield* maintenance.overviewSteps(orgId);
    const scope = new Set(
      db
        .all<{ id: string }>('SELECT id FROM drones WHERE org_id = ? AND (? IS NULL OR fleet_id = ?) AND (? IS NULL OR id = ?)', orgId, opts.fleetId ?? null, opts.fleetId ?? null, opts.droneId ?? null, opts.droneId ?? null)
        .map((d) => d.id),
    );
    const tasks: { droneName: string; name: string; status: string; remaining: string }[] = [];
    for (const d of ov.drones.filter((x) => scope.has(x.droneId))) {
      yield;
      // Deleted meanwhile: none. Its usage as the overview added it up.
      if (!db.get('SELECT 1 FROM drones WHERE id = ? AND org_id = ?', d.droneId, orgId)) continue;
      for (const t of yield* maintenance.tasksSteps(orgId, d.droneId, d.usage)) {
        const left = (v: number, unit: string) => (v < 0 ? `${Math.abs(v)} ${unit} overdue` : `${v} ${unit} left`);
        const rem =
          t.due.driver === 'hours'
            ? left(t.due.remainingHours ?? 0, 'h')
            : t.due.driver === 'flights'
              ? left(t.due.remainingFlights ?? 0, 'flights')
              : t.due.driver === 'days'
                ? left(Math.round(t.due.remainingDays ?? 0), 'days')
                : '—';
        tasks.push({ droneName: d.droneName, name: t.name, status: t.due.status, remaining: rem });
      }
    }
    out.maintenance = { overdue: tasks.filter((t) => t.status === 'overdue').length, dueSoon: tasks.filter((t) => t.status === 'due_soon').length, tasks };
  }
  yield;
  if (sections.includes('ai')) {
    const ids: string[] = [];
    yield* each((f) => ids.push(f.id));
    out.ai = yield* aiDetectionSteps(db, ids);
  }
  if (sections.includes('flights')) {
    const rows: ReportFlightRow[] = [];
    yield* each(({ droneId: _d, pilotId: _p, warnings: _w, criticals: _c, batteryRate: _b, overdue: _o, violations: _v, durationS: _ds, distanceM: _dm, ...row }) => rows.push(row));
    out.flights = rows;
  }
  return out;
}

/** One row per flight. */
export function reportCsv(r: ReportDto): string {
  return runAtOnce(reportCsvSteps(r));
}

/** `reportCsv` a few hundred rows at a time (see `runSliced`). */
export function* reportCsvSteps(r: ReportDto): Steps<string> {
  const head = ['Started (UTC)', 'Drone', 'Pilot', 'Mission', 'Duration (min)', 'Distance (km)', 'Max altitude (m)', 'Battery used (%)', 'Health score', 'Route mean deviation (m)', 'Time off route (%)', 'Issues'];
  const lines = [head.join(',')];
  for (const f of r.flights ?? []) {
    if (lines.length % 256 === 0) yield;
    lines.push([f.startedAt, f.droneName, f.pilotName, f.missionName, f.durationMin, f.distanceKm, f.maxAltM, f.batteryUsedPct, f.healthScore, f.routeMeanM, f.routeOutsidePct, f.issues.join('; ')].map((v) => csvCell(v)).join(','));
  }
  return lines.join('\n') + '\n';
}

const esc = (v: unknown) =>
  String(v ?? '—')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Self-contained printable report (print to PDF from the browser). */
export function reportHtml(r: ReportDto, orgName: string): string {
  return runAtOnce(reportHtmlSteps(r, orgName));
}

/** `reportHtml`, the flights' rows a few hundred at a time (see `runSliced`). */
export function* reportHtmlSteps(r: ReportDto, orgName: string): Steps<string> {
  const table = (head: string[], rows: unknown[][]) =>
    `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.length ? rows.map((row) => `<tr>${row.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${head.length}">No data</td></tr>`}</tbody></table>`;
  const perf = (rows: ReportPerformanceRow[]) =>
    table(
      ['Name', 'Flights', 'Hours', 'Distance (km)', 'Avg health', 'Battery %/min', 'Mission flights', 'Route dev. (m)', 'Off route (%)', 'Warnings', 'Critical'],
      rows.map((p) => [p.name, p.flights, p.hours, p.distanceKm, p.avgHealth, p.avgBatteryRatePctPerMin, p.missionFlights, p.routeMeanM, p.routeOutsidePct, p.warnings, p.criticals]),
    );
  const parts: string[] = [];
  if (r.summary) {
    const s = r.summary;
    parts.push(`<h2>Summary</h2>${table(['Flights', 'Flight hours', 'Distance (km)', 'Drones', 'Pilots', 'Avg duration (min)', 'Mission flights', 'Avg health'], [[s.flights, s.hours, s.distanceKm, s.drones, s.pilots, s.avgDurationMin, s.missionFlights, s.avgHealth]])}`);
  }
  if (r.performance) parts.push(`<h2>Performance by drone</h2>${perf(r.performance.byDrone)}<h2>Performance by pilot</h2>${perf(r.performance.byPilot)}`);
  if (r.compliance) {
    const c = r.compliance;
    parts.push(
      `<h2>Compliance</h2><p>${esc(c.compliantPct)} % of flights without issues · ${esc(c.flightsWithIssues)} with issues · ${esc(c.overdueMaintenanceFlights)} flown with overdue maintenance.</p>${table(
        ['Issue', 'Flights'],
        c.issues.map((i) => [i.type, i.count]),
      )}<h3>Real-time UTM alerts</h3>${table(
        ['Alert', 'Count'],
        c.utmAlerts.map((u) => [u.code, u.count]),
      )}`,
    );
  }
  if (r.maintenance) parts.push(`<h2>Maintenance</h2><p>${esc(r.maintenance.overdue)} overdue · ${esc(r.maintenance.dueSoon)} due soon.</p>${table(['Drone', 'Task', 'Status', 'Remaining'], r.maintenance.tasks.map((t) => [t.droneName, t.name, t.status, t.remaining]))}`);
  if (r.ai) parts.push(`<h2>AI detections</h2><p>${esc(r.ai.flightsWithDetections)} flights with detections.</p>${table(['Class', 'Objects'], r.ai.detections.map((d) => [d.cls, d.count]))}`);
  if (r.flights) {
    const head = ['Started (UTC)', 'Drone', 'Pilot', 'Mission', 'Min', 'km', 'Max alt', 'Battery %', 'Health', 'Route dev.', 'Off route %', 'Issues'];
    const rows: string[] = [];
    for (const f of r.flights) {
      if (rows.length % 256 === 255) yield;
      const cells = [f.startedAt.slice(0, 16).replace('T', ' '), f.droneName, f.pilotName, f.missionName, f.durationMin, f.distanceKm, f.maxAltM, f.batteryUsedPct, f.healthScore, f.routeMeanM, f.routeOutsidePct, f.issues.join('; ')];
      rows.push(`<tr>${cells.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`);
    }
    parts.push(
      `<h2>Flights</h2><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.length ? rows.join('') : `<tr><td colspan="${head.length}">No data</td></tr>`}</tbody></table>`,
    );
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(orgName)} – flight report</title>
<style>body{font:13px/1.45 system-ui,sans-serif;color:#111;margin:32px}h1{font-size:20px;margin:0}h2{font-size:15px;margin:24px 0 6px;border-bottom:1px solid #ccc}h3{font-size:13px}
table{border-collapse:collapse;width:100%;margin:6px 0}th,td{border:1px solid #ddd;padding:4px 6px;text-align:left;vertical-align:top}th{background:#f3f4f6}.meta{color:#555}@media print{body{margin:12mm}}</style>
</head><body><h1>${esc(orgName)} – compliance &amp; performance report</h1>
<p class="meta">Period ${esc(r.range.from.slice(0, 10))} – ${esc(r.range.to.slice(0, 10))} · generated ${esc(r.generatedAt.slice(0, 16).replace('T', ' '))} UTC</p>
${parts.join('\n')}
</body></html>`;
}
