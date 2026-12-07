/**
 * Post-flight regulatory compliance: legal altitude limit, restricted / prohibited
 * airspace, controlled airspace without authorisation, authorised volume, airspace
 * reserved by other operators and mission geofence.
 */
import type { AirspaceZoneDto, AuthGeometry, ComplianceDto, ComplianceViolation, FlightSampleDto, Geofence } from '@athena-sky/shared';
import { bboxOf, haversineDistance, lerpLon, normalBox, pointShapeDistance, shapeNearBox, unwrapLon } from '@athena-sky/shared';
import { authShape } from '../airspace/geometry';
import { boxesOverlap, grow, shapeBox, zoneActiveIn, zoneDistance, zoneInfo } from '../airspace/zone-index';
import { runAtOnce, runSliced, SLICE_MS, type Steps } from '../lib/slice';

export interface ComplianceInput {
  samples: readonly Pick<FlightSampleDto, 't' | 'lat' | 'lon' | 'altRel' | 'armed'>[];
  maxAltitudeM: number;
  zones: AirspaceZoneDto[];
  /**
   * Approved authorisations overlapping the flight: of this drone (`drone`), or
   * organisation-wide ones without a drone (`org`).
   */
  authorizations: { reference: string; geometry: AuthGeometry; maxAltM: number; scope?: 'drone' | 'org'; missionId?: string | null; startAt?: number; endAt?: number }[];
  /** The mission the flight flew (an authorisation requested for it binds the flight). */
  missionId?: string | null;
  /** Approved reservations of other operators overlapping the flight (times in ms). */
  reservations?: { label: string; geometry: AuthGeometry; maxAltM: number; startAt: number; endAt: number }[];
  /** The mission geofence, for the whole flight (a flight recorded without its geofences). */
  geofence: Geofence | null;
  /**
   * The geofences the drone enforced during the flight, each from `from` until `to` (ms): that of
   * the mission loaded on it, whether the flight flew that mission or not.
   */
  geofences?: { from: number; to: number; fence: Geofence }[];
}

/** How far inside another operator's reserved volume a track point must be (GNSS noise, m). */
const RESERVATION_MARGIN_M = 5;

/** Tolerance for GNSS noise when testing containment in an authorised volume (m). */
const AUTH_TOLERANCE_M = 15;

/** Between samples at most this far apart in time the track is a straight line (ms). */
const INTERPOLATE_GAP_MS = 1000;
/** Spacing of the points checked along such a stretch (m). */
const CHECK_STEP_M = 2;
/**
 * Faster than any drone flies (m/s): two samples further apart than that in their time are a jump
 * of the position (a GNSS error, a corrupt log) – not a stretch flown, so not bridged.
 */
const BRIDGED_SPEED_MAX_MS = 100;

type TrackPoint = { t: number; lat: number; lon: number; altRel: number };

/**
 * A test of a point of the track: its answer, or the steps that work it out (a point held against
 * many authorisations is, in turns – see `WORK_PER_STEP`).
 */
type PointTest = (p: TrackPoint) => boolean | Steps<boolean>;

/**
 * The first point of the checked track that passes `test`, yielding now and then (every `STEP`
 * points tested). The checked track is every point flown and, between samples recorded close
 * together (at most a second apart, and no further than a drone flies in that time), points every
 * 2 m along the straight line joining them: a fast drone crossing a small zone between two samples
 * is caught too. Longer gaps (link loss, a landing) and jumps are not bridged. The points between
 * samples are made as they are tested, never kept: a long log is checked in little memory.
 */
function* findOnTrack(flown: readonly TrackPoint[], test: PointTest, work?: Work): Steps<TrackPoint | undefined> {
  let tested = 0;
  // A look at the time every few points – sooner when they cost much (see `Work`).
  const pause = () => {
    if (++tested % STEP !== 0 && !(work && work.done >= WORK_PER_STEP)) return false;
    if (work) work.done = 0;
    return true;
  };
  for (let i = 0; i < flown.length; i++) {
    const s = flown[i]!;
    const p = i > 0 ? flown[i - 1]! : null;
    const dt = p ? s.t - p.t : 0;
    if (p && dt > 0 && dt <= INTERPOLATE_GAP_MS) {
      const d = haversineDistance(p, s);
      if (d <= (BRIDGED_SPEED_MAX_MS * dt) / 1000) {
        const n = Math.min(100, Math.floor(d / CHECK_STEP_M));
        for (let k = 1; k < n; k++) {
          if (pause()) yield;
          const f = k / n;
          const q = { t: p.t + dt * f, lat: p.lat + (s.lat - p.lat) * f, lon: lerpLon(p.lon, s.lon, f), altRel: p.altRel + (s.altRel - p.altRel) * f };
          const r = test(q);
          if (r === true || (r !== false && (yield* r))) return q;
        }
      }
    }
    if (pause()) yield;
    const r = test(s);
    if (r === true || (r !== false && (yield* r))) return s;
  }
  return undefined;
}

/**
 * Points tested between two looks at the time used: the slices are bounded by time (see
 * `runSliced`), whatever a point costs (many large authorised corridors near the track).
 */
const STEP = 16;
/**
 * Authorisations held against points between two looks at the time used, at most: a point held
 * against more than `MANY_AT_ONCE` is, in turns of this many; against fewer, at once (the next look
 * then comes as soon as the budget is used up – so a step holds at most `WORK_PER_STEP +
 * MANY_AT_ONCE`, however many authorisations an organisation has).
 */
export const WORK_PER_STEP = 2048;
export const MANY_AT_ONCE = 256;
/** Work done since the last look at the time (authorisations held against points). */
interface Work {
  done: number;
}
/** The answer of a test made in turns, negated. */
const not = (r: boolean | Steps<boolean>): boolean | Steps<boolean> => (typeof r === 'boolean' ? !r : negated(r));
function* negated(steps: Steps<boolean>): Steps<boolean> {
  return !(yield* steps);
}
/** At most this many references are named in a message (and how many more there are). */
const REFS_NAMED = 5;
/** Cells of the index of authorisations (degrees); one covering more cells than this is held against every point. */
const AUTH_CELL_DEG = 0.01;
const AUTH_CELLS_MAX = 64;
const cellOf = (lat: number, lon: number) => Math.floor(lat / AUTH_CELL_DEG) * 40_000 + Math.floor(lon / AUTH_CELL_DEG);

/** Runs the compliance check at once (tests, small inputs). */
export function checkCompliance(input: ComplianceInput): ComplianceDto {
  return runAtOnce(complianceSteps(input));
}

/**
 * Runs the compliance check in slices of about `sliceMs`, giving the event loop back in
 * between: a long flight among large zones never stalls the server (live telemetry, video and
 * commands of every organisation go on meanwhile).
 */
export function checkComplianceAsync(input: ComplianceInput, sliceMs = SLICE_MS): Promise<ComplianceDto> {
  return runSliced(complianceSteps(input), sliceMs);
}

/** The compliance check; yields now and then (every `STEP` points tested, sooner when they cost much). */
export function* complianceSteps(input: ComplianceInput): Steps<ComplianceDto> {
  const violations: ComplianceViolation[] = [];
  const flown: TrackPoint[] = [];
  let maxAlt = -Infinity;
  for (let i = 0; i < input.samples.length; i++) {
    if ((i & 4095) === 4095) yield;
    const s = input.samples[i]!;
    if (!s.armed || !(s.altRel > 1)) continue;
    flown.push(s);
    if (s.altRel > maxAlt) maxAlt = s.altRel;
  }
  if (flown.length === 0) return { compliant: true, violations };
  // Every recorded point is checked (and the straight stretches between close samples – see
  // findOnTrack): a short pass through a small zone during a long flight is still a violation.
  const from = flown[0]!.t;
  const to = flown[flown.length - 1]!.t;
  // Zones and reservations nowhere near the flight are not tested point by point. (The points
  // between samples lie between them: the samples' box holds them all – their longitudes each the
  // short way round from the one before, as `bboxOf` takes them and as the flight went between
  // them: a flight across the antimeridian is boxed across it, one going on round a pole holds all
  // of it.)
  let prev = flown[0]!.lon;
  let box = bboxOf(flown.slice(0, 1))!;
  for (let i = 1; i < flown.length; i++) {
    if ((i & 8191) === 8191) yield;
    const p = flown[i]!;
    const lon = unwrapLon(p.lon, prev);
    prev = lon;
    if (p.lat < box.minLat) box = { ...box, minLat: p.lat };
    if (p.lat > box.maxLat) box = { ...box, maxLat: p.lat };
    if (lon < box.minLon) box = { ...box, minLon: lon };
    if (lon > box.maxLon) box = { ...box, maxLon: lon };
  }
  const near = grow(normalBox(box), 1);
  yield;

  if (maxAlt > input.maxAltitudeM + 1) {
    // Heights throughout (limit, zone floors and ceilings, authorisations) are above the take-off point.
    violations.push({ type: 'altitude', message: `Maximum altitude ${maxAlt.toFixed(0)} m above take-off exceeded the ${input.maxAltitudeM} m limit` });
  }

  const work: Work = { done: 0 };
  const auths: { a: ComplianceInput['authorizations'][number]; distance: (p: TrackPoint) => number }[] = [];
  // Indexed by the cells of their boxes: a point is held against the authorisations whose box
  // reaches its cell (and the few very large ones), not against all of them.
  const cells = new Map<number, (typeof auths)[number][]>();
  const wide: (typeof auths)[number][] = [];
  for (const a of input.authorizations) {
    const shape = authShape(a.geometry);
    const x = { a, distance: pointShapeDistance(shape, AUTH_TOLERANCE_M) };
    auths.push(x);
    const b = grow(shapeBox(shape), AUTH_TOLERANCE_M + 1);
    const lat0 = Math.floor(b.minLat / AUTH_CELL_DEG);
    const lat1 = Math.floor(b.maxLat / AUTH_CELL_DEG);
    const lon0 = Math.floor(b.minLon / AUTH_CELL_DEG);
    const lon1 = Math.floor(b.maxLon / AUTH_CELL_DEG);
    if (Math.max(Math.abs(b.minLon), Math.abs(b.maxLon)) > 179 || (lat1 - lat0 + 1) * (lon1 - lon0 + 1) > AUTH_CELLS_MAX) wide.push(x);
    else {
      for (let i = lat0; i <= lat1; i++) {
        for (let j = lon0; j <= lon1; j++) {
          const key = i * 40_000 + j;
          const list = cells.get(key);
          if (list) list.push(x);
          else cells.set(key, [x]);
        }
      }
    }
    yield;
  }
  type Auth = (typeof auths)[number];
  const none: Auth[] = [];
  const valid = ({ a }: Auth, t: number) => (a.startAt === undefined || t >= a.startAt) && (a.endAt === undefined || t <= a.endAt);
  const inside = ({ a, distance }: Auth, s: TrackPoint) => s.altRel <= a.maxAltM + 5 && distance(s) <= AUTH_TOLERANCE_M;
  const covers = (list: readonly Auth[], s: TrackPoint) => {
    for (const x of list) if (valid(x, s.t) && inside(x, s)) return true;
    return false;
  };
  function* coversSteps(lists: readonly (readonly Auth[])[], s: TrackPoint): Steps<boolean> {
    for (const list of lists) {
      for (const x of list) {
        if (++work.done >= WORK_PER_STEP) {
          work.done = 0;
          yield;
        }
        if (valid(x, s.t) && inside(x, s)) return true;
      }
    }
    return false;
  }
  /** An authorisation valid at the time covers the point (controlled airspace and danger areas are then allowed). */
  const authorized = (s: TrackPoint): boolean | Steps<boolean> => {
    const here = cells.get(cellOf(s.lat, s.lon)) ?? none;
    if (here.length + wide.length > MANY_AT_ONCE) return coversSteps([here, wide], s);
    work.done += here.length + wide.length;
    return covers(here, s) || covers(wide, s);
  };
  // The volumes the flight was operated under: the authorisations requested for its mission and
  // those it took off in – of its drone or organisation-wide alike – while they were in effect.
  // An authorisation elsewhere, or not yet (or no longer) in effect, says nothing about this
  // flight: where else it may fly is up to the airspace zones.
  const bound: Auth[] = [];
  for (const x of auths) {
    if (work.done >= WORK_PER_STEP) {
      work.done = 0;
      yield;
    }
    // Its time held against the flight's, and it against the first point: two at most.
    work.done += 2;
    if ((x.a.missionId && x.a.missionId === input.missionId && (x.a.startAt ?? -Infinity) <= to && (x.a.endAt ?? Infinity) >= from) || (valid(x, flown[0]!.t) && inside(x, flown[0]!))) bound.push(x);
  }

  // The live monitor's rules, for every point flown: prohibited / restricted / temporary areas
  // are never to be entered; controlled airspace and danger areas only where an approved
  // authorisation covers the drone at that moment.
  let passed = 0;
  for (const z of input.zones) {
    if (++passed % 64 === 0) yield;
    if (z.type.startsWith('hazard_')) continue;
    // Prepared once per zone (box, shape index), kept while the zone list is cached.
    const info = zoneInfo(z);
    if (!zoneActiveIn(info, from, to) || !boxesOverlap(info.box, near)) continue;
    const activeFrom = info.from;
    const activeTo = info.to;
    const distance = zoneDistance(z, 0);
    const needsAuthorisation = z.type === 'controlled' || z.type === 'danger';
    const offending = yield* findOnTrack(
      flown,
      (s) => {
        if (!(s.t >= activeFrom && s.t <= activeTo && s.altRel >= z.floorM && s.altRel <= z.ceilingM && distance(s) <= 0)) return false;
        return needsAuthorisation ? not(authorized(s)) : true;
      },
      work,
    );
    if (!offending) continue;
    violations.push({
      type: 'zone',
      zoneId: z.id,
      message: needsAuthorisation
        ? `Entered ${z.type === 'danger' ? 'danger area' : 'controlled airspace'} "${z.name}" without an approved authorisation`
        : `Entered ${z.type} airspace "${z.name}"`,
    });
  }

  if (bound.length > 0) {
    const refs =
      bound
        .slice(0, REFS_NAMED)
        .map((x) => x.a.reference)
        .join(', ') + (bound.length > REFS_NAMED ? ` and ${bound.length - REFS_NAMED} more` : '');
    // A point is held to the volumes in effect at its time: outside if some are and it is in none of them.
    const outOf = (s: TrackPoint, x: Auth, seen: boolean): boolean | undefined => (valid(x, s.t) ? (inside(x, s) ? undefined : true) : seen);
    function* outSteps(s: TrackPoint): Steps<boolean> {
      let seen = false;
      for (const x of bound) {
        if (++work.done >= WORK_PER_STEP) {
          work.done = 0;
          yield;
        }
        const r = outOf(s, x, seen);
        if (r === undefined) return false;
        seen = r;
      }
      return seen;
    }
    const out = (s: TrackPoint): boolean | Steps<boolean> => {
      if (bound.length > MANY_AT_ONCE) return outSteps(s);
      work.done += bound.length;
      let seen = false;
      for (const x of bound) {
        const r = outOf(s, x, seen);
        if (r === undefined) return false;
        seen = r;
      }
      return seen;
    };
    let outside = 0;
    for (let i = 0; i < flown.length; i++) {
      if (i % STEP === STEP - 1 || work.done >= WORK_PER_STEP) {
        work.done = 0;
        yield;
      }
      const r = out(flown[i]!);
      if (r === true || (r !== false && (yield* r))) outside++;
    }
    if (outside > 0) {
      violations.push({ type: 'authorization', message: `${outside} track point(s) outside the authorised volume (${refs})` });
    } else if (yield* findOnTrack(flown, out, work)) {
      violations.push({ type: 'authorization', message: `The track left the authorised volume (${refs}) between two recorded points` });
    }
  }

  for (const r of input.reservations ?? []) {
    yield;
    const shape = authShape(r.geometry);
    if (!shapeNearBox(shape, box)) continue;
    const distance = pointShapeDistance(shape, 0);
    const entered = yield* findOnTrack(flown, (s) => s.t >= r.startAt && s.t <= r.endAt && s.altRel <= r.maxAltM && distance(s) <= -RESERVATION_MARGIN_M);
    if (entered) violations.push({ type: 'reservation', message: `Entered airspace reserved by ${r.label}` });
  }

  const fences = [...(input.geofence ? [{ from: -Infinity, to: Infinity, fence: input.geofence }] : []), ...(input.geofences ?? [])];
  for (const { from: f, to: t, fence } of fences) {
    if (fence.polygon.length < 3) continue;
    const distance = pointShapeDistance({ kind: 'polygon', polygon: fence.polygon }, 0);
    const left = yield* findOnTrack(flown, (s) => s.t >= f && s.t < t && (distance(s) > 0 || (fence.maxAlt != null && s.altRel > fence.maxAlt + 2)));
    if (left) {
      violations.push({ type: 'geofence', message: 'Flight left the mission geofence' });
      break;
    }
  }
  return { compliant: violations.length === 0, violations };
}
