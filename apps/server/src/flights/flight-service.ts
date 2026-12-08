import type {
  AirspaceZoneDto,
  AlertDto,
  AuthGeometry,
  BBox,
  FlightAnalysisDto,
  FlightDto,
  FlightEventDto,
  FlightSampleDto,
  MissionPlan,
} from '@athena-sky/shared';
import type { Db } from '../db/database';
import { parseJson } from '../db/database';
import { listZones } from '../airspace/airspace-service';
import { authShape } from '../airspace/geometry';
import { inEffectRow, inEffectSteps } from '../airspace/in-effect';
import { boxesOverlap, grow, shapeBox } from '../airspace/zone-index';
import { getOrgSettings } from '../orgs/org-service';
import { MAX_ANALYSIS_SAMPLES, addEvent, analyzeFlight, emptyEventSummary, type EventSummary } from './analysis';
import { flownFrom, missionPath, normalBox, normalizePlan, routeDeviationSteps, unwrapLon, type AnalysisFinding } from '@athena-sky/shared';
import { checkCompliance, checkComplianceAsync, type ComplianceInput } from './compliance';
import type { GeofencePeriod } from './recorder';
import { nowIso } from '../lib/util';
import { runAtOnce, runSliced, type Steps } from '../lib/slice';
// (windows.ts reads flights as FLIGHT_SELECT does: each uses the other only when called.)
import { flightsInWindows } from './windows';

export const FLIGHT_SELECT = `SELECT f.*, d.name AS drone_name, d.fleet_id AS fleet_id, u.name AS pilot_name
  FROM flights f JOIN drones d ON d.id = f.drone_id LEFT JOIN users u ON u.id = f.pilot_id`;

export function flightDto(r: any): FlightDto {
  return {
    id: r.id,
    droneId: r.drone_id,
    droneName: r.drone_name,
    fleetId: r.fleet_id ?? null,
    pilotId: r.pilot_id,
    pilotName: r.pilot_name ?? null,
    missionId: r.mission_id,
    source: r.source,
    status: r.status,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationS: r.duration_s,
    distanceM: r.distance_m,
    maxAltM: r.max_alt_m,
    maxSpeedMs: r.max_speed_ms,
    batteryStartPct: r.battery_start,
    batteryEndPct: r.battery_end,
    startLat: r.start_lat,
    startLon: r.start_lon,
    endLat: r.end_lat,
    endLon: r.end_lon,
    healthScore: r.health_score,
    compliance: parseJson(r.compliance, null),
    notes: r.notes,
    createdAt: r.created_at,
  };
}

export function getFlight(db: Db, orgId: string, flightId: string): FlightDto | null {
  const r = db.get(`${FLIGHT_SELECT} WHERE f.id = ? AND f.org_id = ?`, flightId, orgId);
  return r ? flightDto(r) : null;
}

export function sampleDto(r: any): FlightSampleDto {
  return {
    t: r.t,
    lat: r.lat,
    lon: r.lon,
    altMsl: r.alt_msl,
    altRel: r.alt_rel,
    groundSpeed: r.ground_speed ?? 0,
    climbRate: r.climb_rate ?? 0,
    heading: r.heading ?? 0,
    roll: r.roll ?? 0,
    pitch: r.pitch ?? 0,
    yaw: r.yaw ?? 0,
    batteryPct: r.battery_pct ?? 0,
    voltage: r.voltage ?? 0,
    current: r.current ?? 0,
    satellites: r.satellites ?? 0,
    hdop: r.hdop ?? 0,
    mode: r.mode ?? 'UNKNOWN',
    armed: r.armed === 1,
    vibration: r.vibration,
    motors: parseJson<number[] | null>(r.motors, null),
  };
}

export function loadSamples(db: Db, flightId: string): FlightSampleDto[] {
  return runAtOnce(loadSamplesSteps(db, flightId));
}

/** Samples read per query (a page takes well under a slice: see `runSliced`). */
const SAMPLE_PAGE = 250;

/**
 * The samples of a flight in order of time, a page (one short query) at a time: `each` is given
 * every row (`columns` of it, by default all), yielding between pages (see `runSliced`).
 */
export function* samplePagesSteps(
  db: Db,
  flightId: string,
  each: (row: any) => void,
  opts: {
    /** The columns read (SQL, written in the code). */
    columns?: string;
    /** Which samples (an SQL condition, written in the code). */
    where?: string;
    /** Stop after the page in hand. */
    done?: () => boolean;
    /** Samples per page (fewer when much is done with each). */
    pageSize?: number;
  } = {},
): Steps<void> {
  const page = opts.pageSize ?? SAMPLE_PAGE;
  let t = -Infinity;
  let rid = -Infinity;
  for (;;) {
    const rows = db.all<any>(
      `SELECT rowid AS _rid, t AS _t, ${opts.columns ?? '*'} FROM flight_samples
        WHERE flight_id = ? AND (t, rowid) > (?, ?)${opts.where ? ` AND (${opts.where})` : ''} ORDER BY t, rowid LIMIT ${page}`,
      flightId,
      t,
      rid,
    );
    for (const r of rows) each(r);
    if (rows.length < page || opts.done?.()) return;
    t = rows[rows.length - 1]._t;
    rid = rows[rows.length - 1]._rid;
    yield;
  }
}

export function* loadSamplesSteps(db: Db, flightId: string): Steps<FlightSampleDto[]> {
  const out: FlightSampleDto[] = [];
  yield* samplePagesSteps(db, flightId, (r) => out.push(sampleDto(r)));
  return out;
}

/** The samples of a flight, read in slices: a long flight never stalls the server. */
export function loadSamplesAsync(db: Db, flightId: string): Promise<FlightSampleDto[]> {
  return runSliced(loadSamplesSteps(db, flightId));
}

/** What route conformance and compliance need of each sample. */
export type TrackSample = Pick<FlightSampleDto, 't' | 'lat' | 'lon' | 'altRel' | 'armed' | 'mode'>;

/** The track of a flight: every sample, with only what route and compliance checks need (in slices). */
export async function loadTrackAsync(db: Db, flightId: string): Promise<TrackSample[]> {
  const out: TrackSample[] = [];
  await runSliced(
    samplePagesSteps(db, flightId, (r) => out.push({ t: r.t, lat: r.lat, lon: r.lon, altRel: r.alt_rel, armed: r.armed === 1, mode: r.mode ?? 'UNKNOWN' }), {
      columns: 'lat, lon, alt_rel, armed, mode, t',
    }),
  );
  return out;
}

/** Up to 100 points of a track (every k-th sample), as the flight map shows it. */
export function trackPreview(samples: readonly { lat: number; lon: number }[]): [number, number][] {
  const k = Math.max(1, Math.ceil(samples.length / 100));
  const out: [number, number][] = [];
  for (let i = 0; i < samples.length; i += k) out.push([samples[i]!.lat, samples[i]!.lon]);
  return out;
}

/**
 * A flight's track preview: the one stored with it, or one read from its samples (a page at a
 * time) – then stored, once the flight is over.
 */
export async function trackPreviewAsync(db: Db, f: { id: string; status: string; track_preview: string | null }): Promise<[number, number][]> {
  if (f.track_preview) return parseJson<[number, number][]>(f.track_preview, []);
  const n = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM flight_samples WHERE flight_id = ?', f.id)!.n;
  const k = Math.max(1, Math.ceil(n / 100));
  const out: [number, number][] = [];
  let i = 0;
  await runSliced(samplePagesSteps(db, f.id, (r) => i++ % k === 0 && out.push([r.lat, r.lon]), { columns: 'lat, lon' }));
  if (f.status !== 'in_progress' && f.status !== 'processing') db.run('UPDATE flights SET track_preview = ? WHERE id = ?', JSON.stringify(out), f.id);
  return out;
}

/**
 * At most `max` samples of a flight, evenly spread over it (the first and the last included) –
 * as `decimate(all samples, max)`, read a page at a time without holding them all.
 */
export function loadSampleSpreadAsync(db: Db, flightId: string, max: number): Promise<FlightSampleDto[]> {
  const n = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM flight_samples WHERE flight_id = ?', flightId)!.n;
  const step = n > max ? (n - 1) / (max - 1) : 1;
  const out: FlightSampleDto[] = [];
  let k = 0;
  return runSliced(
    (function* () {
      yield* samplePagesSteps(db, flightId, (r) => {
        if (k++ === Math.round(out.length * step) && out.length < max) out.push(sampleDto(r));
      });
      return out;
    })(),
  );
}

/** Events read per query (each at most 500 characters of message). */
export const EVENT_PAGE = 1000;

/** A stored event of a flight, with its id (the order among those of the same time). */
export interface EventRow {
  id: number;
  t: number;
  level: FlightEventDto['level'];
  code: string | null;
  message: string;
}

export const eventDto = (e: EventRow): FlightEventDto => ({ t: e.t, level: e.level, code: e.code, message: e.message });

/**
 * The next `limit` events of a flight after `after` (none: from the first) in order of time, then
 * as stored – one short query on the index of its events by time, from where the last page ended.
 */
export function eventPage(db: Db, flightId: string, after: Pick<EventRow, 't' | 'id'> | null, limit = EVENT_PAGE): EventRow[] {
  return db.all<EventRow>(
    'SELECT id, t, level, code, message FROM flight_events WHERE flight_id = ? AND (t, id) > (?, ?) ORDER BY t, id LIMIT ?',
    flightId,
    after?.t ?? -Infinity,
    after?.id ?? -Infinity,
    limit,
  );
}

/**
 * The events of a flight in order of time, a page at a time (`each` is given every one; at most
 * `max`), yielding between pages (see `runSliced`): a flight recorded by an earlier release may
 * have any number of them.
 */
export function* eventPagesSteps(db: Db, flightId: string, each: (e: EventRow) => void, max = Infinity): Steps<void> {
  let after: EventRow | null = null;
  let n = 0;
  for (;;) {
    const rows = eventPage(db, flightId, after, Math.min(EVENT_PAGE, max - n));
    for (const r of rows) each(r);
    n += rows.length;
    if (rows.length < EVENT_PAGE || n >= max) return;
    after = rows[rows.length - 1]!;
    yield;
  }
}

/** The first `max` events of a flight (all: none given), read a page at a time. */
export function loadEventsAsync(db: Db, flightId: string, max = Infinity): Promise<FlightEventDto[]> {
  const out: FlightEventDto[] = [];
  return runSliced(eventPagesSteps(db, flightId, (e) => out.push(eventDto(e)), max)).then(() => out);
}

/** What the analysis takes of a flight's events (see `EventSummary`), read a page at a time. */
export async function eventSummaryAsync(db: Db, flightId: string): Promise<EventSummary> {
  const s = emptyEventSummary();
  await runSliced(eventPagesSteps(db, flightId, (e) => addEvent(s, e)));
  return s;
}

/** Rows stored per transaction while a log is imported. */
const INSERT_BATCH = 500;

/**
 * Stores the samples and events of an imported log, a transaction of a few hundred rows at a
 * time (see `runSliced`): other requests go on between them.
 */
export function* insertLogSteps(db: Db, flightId: string, samples: FlightSampleDto[], events: FlightEventDto[]): Steps<void> {
  for (let i = 0; i < samples.length; i += INSERT_BATCH) {
    db.tx(() => {
      for (const s of samples.slice(i, i + INSERT_BATCH)) {
        db.run(
          `INSERT INTO flight_samples (flight_id, t, lat, lon, alt_msl, alt_rel, ground_speed, climb_rate, heading, roll, pitch, yaw,
                                       battery_pct, voltage, current, satellites, hdop, mode, armed, vibration, motors)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          flightId,
          s.t,
          s.lat,
          s.lon,
          s.altMsl,
          s.altRel,
          s.groundSpeed,
          s.climbRate,
          s.heading,
          s.roll,
          s.pitch,
          s.yaw,
          s.batteryPct,
          s.voltage,
          s.current,
          s.satellites,
          s.hdop,
          s.mode,
          s.armed,
          s.vibration,
          s.motors ? JSON.stringify(s.motors) : null,
        );
      }
    });
    yield;
  }
  for (let i = 0; i < events.length; i += INSERT_BATCH) {
    db.tx(() => {
      for (const e of events.slice(i, i + INSERT_BATCH)) {
        db.run('INSERT INTO flight_events (flight_id, t, level, code, message) VALUES (?, ?, ?, ?, ?)', flightId, e.t, e.level, e.code, e.message);
      }
    });
    yield;
  }
}

export function analysisDto(r: any): FlightAnalysisDto {
  return { flightId: r.flight_id, score: r.score, computedAt: r.computed_at, findings: parseJson(r.findings, []), metrics: parseJson(r.metrics, {}) };
}

/** Runs post-flight analytics and stores the result; returns the analysis. */
/** Route-deviation tolerance of the post-flight analysis (m). */
export const ROUTE_TOLERANCE_M = 10;
/** Flight modes in which the vehicle returns or lands on its own (PX4, ArduPilot and simulator names). */
const AUTO_RETURN_MODE = /RTL|RETURN|LAND|DESCEND/i;

/**
 * Route conformance of a mission flight: cross-track error of the flown track against the
 * planned route, time outside the tolerance and how much of the route was flown.
 */
export function routeConformance(
  plan: MissionPlan,
  samples: readonly TrackSample[],
  opts: {
    /** When the flight began to fly the mission (ms): earlier samples (e.g. a manual climb and transit before a mission started in the air) are not compared. */
    fromT?: number | null;
  } = {},
): { metrics: Record<string, number>; findings: AnalysisFinding[] } | null {
  return runAtOnce(routeConformanceSteps(plan, samples, opts));
}

/** `routeConformance` in steps (a long flight along a mission of many waypoints). */
export function* routeConformanceSteps(
  plan: MissionPlan,
  samples: readonly TrackSample[],
  opts: { fromT?: number | null } = {},
): Steps<{ metrics: Record<string, number>; findings: AnalysisFinding[] } | null> {
  // The automatic return (RTL) is flown the way the vehicle decides – to home or the closest
  // rally point, at its own return altitude – so it is not part of the route that is checked:
  // neither the plan's final RTL leg nor any part of the flight in a return or landing mode
  // (also a failsafe return, after which the rest of the route counts as not flown).
  const rtl = plan.items[plan.items.length - 1]?.type === 'rtl';
  const route = rtl ? { ...plan, items: plan.items.slice(0, -1) } : plan;
  const fromT = opts.fromT ?? -Infinity;
  const flown: { t: number; lat: number; lon: number; altRel: number }[] = [];
  for (let i = 0; i < samples.length; i++) {
    if ((i & 4095) === 4095) yield;
    const s = samples[i]!;
    if (s.t >= fromT && !AUTO_RETURN_MODE.test(s.mode ?? '')) flown.push({ t: s.t, lat: s.lat, lon: s.lon, altRel: s.altRel });
  }
  const dev = yield* routeDeviationSteps(missionPath(route), flown, ROUTE_TOLERANCE_M, 2);
  if (!dev) return null;
  const metrics: Record<string, number> = {
    routeMeanM: dev.meanM,
    routeP95M: dev.p95M,
    routeMaxM: dev.maxM,
    routeOutsidePct: dev.outsidePct,
    routeCoveragePct: dev.coveragePct,
    routeMaxAltDevM: dev.maxAltDevM,
  };
  if (dev.worst) {
    metrics.routeWorstLat = dev.worst.lat;
    metrics.routeWorstLon = dev.worst.lon;
    metrics.routeWorstT = dev.worst.t;
  }
  const findings: AnalysisFinding[] = [];
  if (dev.outsidePct > 15) {
    findings.push({ code: 'route_deviation', severity: 'warning', title: 'Route deviation', detail: `${dev.outsidePct} % of the flight was more than ${ROUTE_TOLERANCE_M} m off the planned route (95th percentile ${dev.p95M} m, max ${dev.maxM} m).`, metric: dev.outsidePct, t: dev.worst?.t });
  }
  if (dev.coveragePct < 80) {
    findings.push({ code: 'route_incomplete', severity: 'info', title: 'Route not completed', detail: `${dev.coveragePct} % of the planned route was flown within ${ROUTE_TOLERANCE_M} m.`, metric: dev.coveragePct });
  }
  if (dev.maxAltDevM > ROUTE_TOLERANCE_M && dev.worstAlt) {
    findings.push({ code: 'route_altitude', severity: 'info', title: 'Altitude off plan', detail: `Flown up to ${dev.maxAltDevM} m above or below the planned altitude en route.`, metric: dev.maxAltDevM, t: dev.worstAlt.t });
  }
  return { metrics, findings };
}

/**
 * Runs the post-flight analysis and stores it (in slices: the samples are read a page at a time,
 * the route compared a few samples at a time). `loaded`: what the caller has read already – the
 * samples the analysis looks at (`loadSampleSpreadAsync`), and the track (`loadTrackAsync`).
 */
export async function runAnalysis(
  db: Db,
  flightId: string,
  loaded: { spread?: FlightSampleDto[]; track?: readonly TrackSample[] } = {},
): Promise<FlightAnalysisDto | null> {
  const f = db.get<{ id: string; drone_id: string; started_at: string; mission_id: string | null; mission_plan: string | null; mission_started_at: number | null; start_lat: number | null; start_lon: number | null }>(
    'SELECT id, drone_id, started_at, mission_id, mission_plan, mission_started_at, start_lat, start_lon FROM flights WHERE id = ?',
    flightId,
  );
  if (!f) return null;
  const history = db
    .all<{ metrics: string }>(
      `SELECT a.metrics FROM flight_analyses a JOIN flights fl ON fl.id = a.flight_id
        WHERE fl.drone_id = ? AND fl.id != ? AND fl.started_at < ? ORDER BY fl.started_at DESC LIMIT 20`,
      f.drone_id,
      f.id,
      f.started_at,
    )
    .map((r) => parseJson<Record<string, number>>(r.metrics, {}));
  // As many samples as the analysis looks at, evenly spread over the flight (as it would pick them).
  const spread = loaded.spread ?? (await loadSampleSpreadAsync(db, flightId, MAX_ANALYSIS_SAMPLES));
  const res = analyzeFlight({ samples: spread, events: await eventSummaryAsync(db, flightId), history });
  // Mission flights: route conformance (reported, not part of the vehicle health score).
  const mission = flownPlanJson(db, f);
  if (mission) {
    let plan: MissionPlan | null = null;
    try {
      plan = normalizePlan(parseJson(mission.plan, {}));
    } catch {
      plan = null;
    }
    // A live flight's plan already starts where the mission was begun; otherwise (an uploaded log,
    // an older flight) the route starts where the flight took off – not at the plan's drawn home.
    if (plan && f.mission_started_at == null && f.start_lat != null && f.start_lon != null) plan = flownFrom(plan, { lat: f.start_lat, lon: f.start_lon });
    const track = plan ? (loaded.track ?? (await loadTrackAsync(db, flightId))) : null;
    const rc = plan && track ? await runSliced(routeConformanceSteps(plan, track, { fromT: f.mission_started_at })) : null;
    if (rc) {
      Object.assign(res.metrics, rc.metrics);
      res.findings.push(...rc.findings);
    }
  }
  // The flight may have been deleted meanwhile.
  if (!db.get('SELECT 1 FROM flights WHERE id = ?', flightId)) return null;
  const computedAt = nowIso();
  db.run(
    `INSERT INTO flight_analyses (flight_id, score, findings, metrics, computed_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (flight_id) DO UPDATE SET score = excluded.score, findings = excluded.findings, metrics = excluded.metrics, computed_at = excluded.computed_at`,
    flightId,
    res.score,
    JSON.stringify(res.findings),
    JSON.stringify(res.metrics),
    computedAt,
  );
  db.run('UPDATE flights SET health_score = ? WHERE id = ?', res.score, flightId);
  return { flightId, score: res.score, computedAt, findings: res.findings, metrics: res.metrics };
}

/**
 * The plan a flight was flown with: the snapshot taken when the mission was uploaded to the
 * drone, or (flights recorded before snapshots) the mission's current plan.
 */
export function flownPlanJson(db: Db, f: { mission_id: string | null; mission_plan: string | null }): { plan: string; snapshot: boolean } | undefined {
  // The plan kept with the flight – also once its mission has been deleted.
  if (f.mission_plan) return { plan: f.mission_plan, snapshot: true };
  if (!f.mission_id) return undefined;
  const m = db.get<{ plan: string }>('SELECT plan FROM missions WHERE id = ?', f.mission_id);
  return m ? { plan: m.plan, snapshot: false } : undefined;
}

/**
 * When an approved authorisation (or another operator's reservation) took effect: its start, or
 * the moment it was approved when that was later – an approval does not reach back to flights
 * flown before it.
 */
export function effectiveStart(startAt: string, approvedAt: string | null): number {
  const start = Date.parse(startAt);
  const approved = approvedAt ? Date.parse(approvedAt) : NaN;
  return Number.isFinite(approved) ? Math.max(start, approved) : start;
}

/** When it stopped being in effect: its end, or its cancellation when that was earlier. */
export function effectiveEnd(endAt: string, cancelledAt: string | null): number {
  const end = Date.parse(endAt);
  const cancelled = cancelledAt ? Date.parse(cancelledAt) : NaN;
  return Number.isFinite(cancelled) ? Math.min(end, cancelled) : end;
}

/** Runs the compliance check and stores it on the flight (at once: tests, small flights). */
export function runCompliance(db: Db, flightId: string, zonesFor: (orgId: string) => AirspaceZoneDto[] = (orgId) => listZones(db, orgId)) {
  const input = runAtOnce(complianceInputSteps(db, flightId, zonesFor, loadSamples(db, flightId)));
  if (!input) return null;
  const result = checkCompliance(input);
  db.run('UPDATE flights SET compliance = ? WHERE id = ?', JSON.stringify(result), flightId);
  return result;
}

/**
 * The same in slices: the server stays responsive while long flights among large zones are
 * checked. `track`: already read by the caller (`loadTrackAsync`).
 */
export async function runComplianceAsync(
  db: Db,
  flightId: string,
  zonesFor: (orgId: string) => AirspaceZoneDto[] = (orgId) => listZones(db, orgId),
  track?: readonly TrackSample[],
) {
  track ??= await loadTrackAsync(db, flightId);
  const input = await runSliced(complianceInputSteps(db, flightId, zonesFor, track));
  if (!input) return null;
  const result = await checkComplianceAsync(input);
  if (db.get('SELECT 1 FROM flights WHERE id = ?', flightId)) db.run('UPDATE flights SET compliance = ? WHERE id = ?', JSON.stringify(result), flightId);
  return result;
}

/** Other operators' reservations further than this from every sample are not read (m). */
const RESERVATION_NEAR_M = 100;

/**
 * What the compliance check of a flight needs, read a little at a time: the authorisations in
 * effect at some time of the flight – their keys a page at a time in the order of the window index,
 * each row then read by itself (its corridor with it) – so that however many there are, and however
 * long their corridors, the event loop is never held long. Of other operators' reservations only
 * those near the flight are kept.
 */
function* complianceInputSteps(db: Db, flightId: string, zonesFor: (orgId: string) => AirspaceZoneDto[], samples: readonly TrackSample[]): Steps<ComplianceInput | null> {
  const f = db.get<{ org_id: string; drone_id: string; mission_id: string | null; mission_plan: string | null; started_at: string; ended_at: string | null; geofence: string | null }>(
    'SELECT org_id, drone_id, mission_id, mission_plan, started_at, ended_at, geofence FROM flights WHERE id = ?',
    flightId,
  );
  if (!f) return null;
  const end = f.ended_at ?? nowIso();
  /**
   * The rows (`select`ed) of the authorisations in effect at some time of the flight – the
   * organisation's (`own`) or the others' – approved then (cancelled since or not): found by their
   * end (those ended before never read: see airspace/in-effect.ts), each row read in a step.
   */
  function* inEffect<R>(own: boolean, select: string, read: (row: R) => void): Steps<void> {
    // An approval is kept when the authorisation is cancelled (or withdrawn) later.
    for (const status of ['approved', 'cancelled']) {
      const q = { status, ...(own ? { orgId: f!.org_id } : { where: ' AND a.org_id != ?', args: [f!.org_id] }) };
      const keys = yield* inEffectSteps(db, { ...q, from: f!.started_at, to: end });
      for (const key of keys) {
        // Still the organisation's – or another's (a rowid can go to another authorisation).
        const row = inEffectRow<R>(db, key, q, select);
        if (row) read(row);
        yield;
      }
    }
  }
  // The flight's own drone, or an organisation-wide authorisation (no drone – not one of a drone
  // deleted since) – as the live UTM monitor; every one that was in effect during the flight,
  // cancelled since or not.
  const auths: ComplianceInput['authorizations'] = [];
  yield* inEffect<{
    reference: string;
    geometry: string;
    max_alt_m: number;
    drone_id: string | null;
    drone_deleted: number;
    mission_id: string | null;
    start_at: string;
    end_at: string;
    approved_at: string | null;
    cancelled_at: string | null;
  }>(
    true,
    'a.reference, a.geometry, a.max_alt_m, a.drone_id, a.drone_deleted, a.mission_id, a.start_at, a.end_at, a.approved_at, a.cancelled_at',
    (a) => {
      if (!a.approved_at || a.drone_deleted || (a.drone_id !== null && a.drone_id !== f.drone_id)) return;
      const geometry = parseJson<AuthGeometry | null>(a.geometry, null);
      const startAt = effectiveStart(a.start_at, a.approved_at);
      const endAt = effectiveEnd(a.end_at, a.cancelled_at);
      if (!geometry || startAt > endAt) return;
      auths.push({ reference: a.reference, geometry, maxAltM: a.max_alt_m, scope: a.drone_id ? 'drone' : 'org', missionId: a.mission_id, startAt, endAt });
    },
  );
  // Airspace other operators had reserved during the flight (named only when public) – near it (its
  // longitudes each the short way round from the one before, as `bboxOf` takes them and as the
  // flight went between them: across the antimeridian too, and all of one going on round a pole).
  let box: BBox | null = null;
  let prev = 0;
  for (let i = 0; i < samples.length; i++) {
    if ((i & 8191) === 8191) yield;
    const p = samples[i]!;
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    if (!box) {
      box = { minLat: p.lat, maxLat: p.lat, minLon: p.lon, maxLon: p.lon };
      prev = p.lon;
    } else {
      const lon = unwrapLon(p.lon, prev);
      prev = lon;
      if (p.lat < box.minLat) box.minLat = p.lat;
      if (p.lat > box.maxLat) box.maxLat = p.lat;
      if (lon < box.minLon) box.minLon = lon;
      if (lon > box.maxLon) box.maxLon = lon;
    }
  }
  const near = box ? grow(normalBox(box), RESERVATION_NEAR_M) : null;
  const operators = new Map<string, string>();
  const reservations: NonNullable<ComplianceInput['reservations']> = [];
  if (near) {
    yield* inEffect<{ org_id: string; reference: string; geometry: string; max_alt_m: number; start_at: string; end_at: string; approved_at: string | null; cancelled_at: string | null; is_public: number }>(
      false,
      'a.org_id, a.reference, a.geometry, a.max_alt_m, a.start_at, a.end_at, a.approved_at, a.cancelled_at, a.is_public',
      (r) => {
        if (!r.approved_at) return;
        const geometry = parseJson<AuthGeometry | null>(r.geometry, null);
        const startAt = effectiveStart(r.start_at, r.approved_at);
        const endAt = effectiveEnd(r.end_at, r.cancelled_at);
        if (!geometry || startAt > endAt || !boxesOverlap(shapeBox(authShape(geometry)), near)) return;
        let operator = operators.get(r.org_id);
        if (operator === undefined) {
          operator = db.get<{ name: string }>('SELECT name FROM organisations WHERE id = ?', r.org_id)?.name ?? 'another operator';
          operators.set(r.org_id, operator);
        }
        reservations.push({ label: r.is_public === 1 ? `${operator} (${r.reference})` : 'another operator', geometry, maxAltM: r.max_alt_m, startAt, endAt });
      },
    );
  }
  const plan = parseJson<MissionPlan | null>(flownPlanJson(db, f)?.plan, null);
  // The geofences the drone enforced (recorded with live flights – also those that flew no
  // mission while one was loaded); otherwise that of the mission flown.
  const periods = parseJson<GeofencePeriod[] | null>(f.geofence, null);
  return {
    samples,
    maxAltitudeM: getOrgSettings(db, f.org_id).maxAltitudeM,
    zones: zonesFor(f.org_id),
    authorizations: auths,
    missionId: f.mission_id,
    reservations,
    geofence: periods ? null : (plan?.geofence ?? null),
    geofences: (periods ?? []).flatMap((p, i, all) => (p.fence ? [{ from: p.from, to: all[i + 1]?.from ?? Infinity, fence: p.fence }] : [])),
  };
}

/** Most recent warning / critical findings of an organisation's flights. */
export function recentAlerts(db: Db, orgId: string, from: string, to: string, fleetId: string | null, limit = 20): AlertDto[] {
  return runAtOnce(recentAlertsSteps(db, orgId, from, to, fleetId, limit));
}

/**
 * `recentAlerts` a window of flights at a time: the analyses of the latest 200 flights analysed in
 * the period – looked for among the flights (of the fleet), most recent first, a window of their
 * start at a time (see windows.ts): however many of them were not analysed, or flown by other
 * fleets, a step looks through at most a window of them.
 */
export function* recentAlertsSteps(db: Db, orgId: string, from: string, to: string, fleetId: string | null, limit = 20): Steps<AlertDto[]> {
  const rows: any[] = [];
  let window: number[] = [];
  /** The analyses of the window's flights (in the same step as the window was read), in its order. */
  const take = () => {
    if (!window.length) return;
    const found = db.all<any>(
      `SELECT f.rowid AS rid, a.flight_id, a.findings, a.computed_at, f.drone_id, d.name AS drone_name, f.started_at
         FROM flight_analyses a JOIN flights f ON f.id = a.flight_id JOIN drones d ON d.id = f.drone_id
        WHERE f.rowid IN (${window.map(() => '?').join(',')}) AND +f.org_id = ?`,
      ...window,
      orgId,
    );
    const byRowid = new Map(found.map((r) => [r.rid, r]));
    for (const rid of window) {
      const x = byRowid.get(rid);
      if (x && rows.length < 200) rows.push(x);
    }
    window = [];
  };
  for (const r of flightsInWindows<{ rid: number }>(db, {
    orgId,
    from,
    to,
    dir: 'desc',
    select: 'f.rowid AS rid',
    where: fleetId ? ' AND f.drone_id IN (SELECT id FROM drones WHERE fleet_id = ?)' : '',
    args: fleetId ? [fleetId] : [],
    order: 'f.started_at DESC, f.rowid DESC',
  })) {
    if (r !== null) {
      window.push(r.rid);
      continue;
    }
    take();
    if (rows.length >= 200) break;
    yield;
  }
  const alerts: AlertDto[] = [];
  for (const r of rows) {
    for (const f of parseJson<{ severity: string; title: string; detail: string }[]>(r.findings, [])) {
      if (f.severity !== 'warning' && f.severity !== 'critical') continue;
      alerts.push({ flightId: r.flight_id, droneId: r.drone_id, droneName: r.drone_name, severity: f.severity, title: f.title, detail: f.detail, at: r.started_at });
    }
  }
  return alerts.sort((a, b) => (a.severity === b.severity ? b.at.localeCompare(a.at) : a.severity === 'critical' ? -1 : 1)).slice(0, limit);
}

/**
 * The flight a log of the drone belongs to, if one is already recorded (live over the link, or
 * from another log of it): the log's middle falls within the flight (±30 s of clock skew), or
 * they overlap by at least half of the shorter one. Consecutive flights stay apart. `processing`:
 * that flight's own log is still being imported – nothing is added to it until it is in (an import
 * cut short removes its flight; see import.ts).
 */
export function sameFlightAs(db: Db, droneId: string, startMs: number, endMs: number): { id: string; processing: boolean } | null {
  const mid = (startMs + endMs) / 2;
  const rows = db.all<{ id: string; started_at: string; ended_at: string | null; status: string }>(
    `SELECT id, started_at, ended_at, status FROM flights WHERE drone_id = ? AND started_at <= ? AND COALESCE(ended_at, ?) >= ? ORDER BY started_at DESC`,
    droneId,
    new Date(endMs + 120_000).toISOString(),
    nowIso(),
    new Date(startMs - 120_000).toISOString(),
  );
  for (const r of rows) {
    const fs = Date.parse(r.started_at);
    const fe = r.ended_at ? Date.parse(r.ended_at) : Date.now();
    const overlap = Math.min(fe, endMs) - Math.max(fs, startMs);
    if ((mid >= fs - 30_000 && mid <= fe + 30_000) || overlap >= 0.5 * Math.max(1, Math.min(fe - fs, endMs - startMs))) return { id: r.id, processing: r.status === 'processing' };
  }
  return null;
}
