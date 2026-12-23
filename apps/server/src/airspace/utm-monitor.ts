/**
 * Real-time UTM monitoring: checks every airborne drone against the airspace (zones of all
 * providers, approved authorisations, airspace reserved by other operators), the
 * organisation's altitude limit, the other drones of
 * the fleet (loss of separation) and turns manned-traffic advisories and drone faults into
 * notifications. Conditions are de-duplicated while they last and resolved when they end.
 */
import type { AirspaceZoneDto, AuthGeometry, BBox, NotificationCategory, NotificationLevel, Telemetry } from '@athena-sky/shared';
import { haversineDistance, lerpLon, shapeDistanceM, type Shape } from '@athena-sky/shared';
import { runSliced, type Steps } from '../lib/slice';
import { MONITOR_WORK, workOwner } from '../lib/turns';
import { binaryCompare } from '../lib/util';
import type { Db } from '../db/database';
import { parseJson } from '../db/database';
import { getOrgSettings } from '../orgs/org-service';
import type { Hub } from '../realtime/hub';
import type { NotificationService } from '../realtime/notifications';
import { ZONE_LABEL, ZONE_SEVERITY, authShape } from './geometry';
import { boxesOverlap, grow, shapeBox, zoneActiveIn, zoneDistance, zoneInfo } from './zone-index';
import type { AirspaceService } from './providers';
import { inEffectRow, inEffectSteps } from './in-effect';

/** Distance at which an approach to a prohibited / restricted / temporary zone is reported. */
export const APPROACH_WARNING_M = 150;
/** Distance to a hazard (power line, obstacle) buffer that is reported. */
export const HAZARD_WARNING_M = 50;
/** Loss of separation between two own drones. */
export const SEPARATION_HORIZONTAL_M = 20;
export const SEPARATION_VERTICAL_M = 10;
/** Drones of the same swarm operation fly close on purpose (planned and deconflicted). */
export const SWARM_SEPARATION_HORIZONTAL_M = 5;
export const SWARM_SEPARATION_VERTICAL_M = 3;

interface Reservation {
  id: string;
  orgId: string;
  reference: string;
  /** Operator name – only for reservations shown on the public safety map. */
  operator: string | null;
  shape: Shape;
  /** The shape's box (its radius included): drones elsewhere are not measured. */
  box: BBox;
  maxAltM: number;
  startAt: number;
  endAt: number;
}

interface OwnAuth {
  droneId: string | null;
  shape: Shape;
  box: BBox;
  maxAltM: number;
  startAt: number;
  endAt: number;
}

interface OrgData {
  at: number;
  maxAltM: number;
  auths: OwnAuth[];
}

/** Authorisations and reservations are read again this often (ms) – a slice at a time, the last copy used meanwhile. */
const REFRESH_MS = 10_000;

/** Whether a point lies in a box (near the antimeridian: yes). */
const inBox = (b: BBox, p: { lat: number; lon: number }) => boxesOverlap(b, { minLat: p.lat, maxLat: p.lat, minLon: p.lon, maxLon: p.lon });

/** A position of a drone. */
interface Fix {
  /**
   * When it was there, in the cloud's clock: when that was made (see `HubEvents.telemetry`) – while
   * that is not known (`timed` false), when it came.
   */
  t: number;
  timed: boolean;
  lat: number;
  lon: number;
  altMsl: number;
  inAir: boolean;
  /**
   * The swarm operation it flew as one of (see `SwarmService.operationFlown`) as this came – until the
   * next: two drones are held to a swarm's separation only where both flew as one then, not by what
   * they are now (one that has landed, or left the operation since, flew with it before).
   */
  swarm: object | null;
}

/** The recent positions of a drone. */
interface Track {
  /** In the order they were made (see `TRACK_KEEP_MS`). */
  fixes: Fix[];
  /**
   * The box they lie in – it may be larger: older ones too, until it is measured again (every
   * longitude if they lie on both sides of the antimeridian). Drones elsewhere are not measured.
   */
  box: BBox;
  /** How many of those in the box have gone since. */
  gone: number;
}

/** The box positions lie in (see `Track.box`). */
function boxOf(fixes: readonly Fix[]): BBox {
  const b = { minLat: 90, maxLat: -90, minLon: 180, maxLon: -180 };
  for (const f of fixes) widen(b, f);
  return b;
}

function widen(b: BBox, f: Fix): void {
  b.minLat = Math.min(b.minLat, f.lat);
  b.maxLat = Math.max(b.maxLat, f.lat);
  b.minLon = Math.min(b.minLon, f.lon);
  b.maxLon = Math.max(b.maxLon, f.lon);
}

/** Positions of a drone are kept this long (ms, by when they were made): one drone's may come this much later than another's. */
export const TRACK_KEEP_MS = 20_000;
/** …and at most this many. */
const TRACK_MAX = 400;
/** Not interpolated across a gap in a drone's telemetry longer than this (ms). */
const TRACK_GAP_MS = 3000;

/** The index of the first fix made at `s` or later (the track's length if none). */
function firstFrom(track: Fix[], s: number): number {
  let lo = 0;
  let hi = track.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (track[mid]!.t < s) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Position on a drone's track at time `s` (linear between fixes; in the air if it was at either):
 * null outside the track or within a gap of it (`TRACK_GAP_MS`) – where it was then is not known.
 */
function fixAt(track: Fix[], s: number): Fix | null {
  if (!track.length || s < track[0]!.t || s > track[track.length - 1]!.t) return null;
  const i = firstFrom(track, s);
  const b = track[i]!;
  if (b.t === s || i === 0) return b;
  const a = track[i - 1]!;
  if (b.t - a.t > TRACK_GAP_MS) return null;
  const f = (s - a.t) / (b.t - a.t);
  return { t: s, timed: a.timed, lat: a.lat + (b.lat - a.lat) * f, lon: lerpLon(a.lon, b.lon, f), altMsl: a.altMsl + (b.altMsl - a.altMsl) * f, inAir: a.inAir || b.inAir, swarm: a.swarm };
}

/** Whether two drones flew as one swarm operation all along `lo`–`hi` (see `Fix.swarm`). */
function oneSwarmAlong(a: Fix[], b: Fix[], lo: number, hi: number): boolean {
  const g = fixAt(a, lo)?.swarm;
  if (!g) return false;
  for (const track of [a, b]) {
    for (let i = Math.max(0, firstFrom(track, lo) - 1); i < track.length && track[i]!.t <= hi; i++) if (track[i]!.swarm !== g) return false;
  }
  return true;
}

/** How far a drone flew (horizontally, m) between `from` and `to` along its track – a bound of how far it can have been from where it was at either. */
function flown(track: Fix[], from: number, to: number): number {
  let d = 0;
  let prev = fixAt(track, from);
  for (let i = firstFrom(track, from); i < track.length; i++) {
    const f = track[i]!;
    if (f.t <= from) continue;
    if (f.t >= to) break;
    if (prev) d += haversineDistance(prev, f);
    prev = f;
  }
  const end = fixAt(track, to);
  if (prev && end) d += haversineDistance(prev, end);
  return d;
}

/**
 * The closest two drones came within the separation they are held to – a swarm's where both flew as
 * one operation then, else the fleet's – between `from` and `to`, where both tracks are known: null
 * if they did not. (Not across a gap: `from`–`to` holds none of the first's.)
 */
function closestAlong(mine: Fix[], theirs: Fix[], from: number, to: number): { h: number; v: number } | null {
  const lo = Math.max(from, theirs[0]!.t);
  const hi = Math.min(to, theirs[theirs.length - 1]!.t);
  if (lo > hi) return null;
  const a1 = fixAt(mine, hi);
  const b1 = fixAt(theirs, hi);
  if (a1 && b1) {
    // Too far apart to have come close in between: each was at most as far from where it was then
    // as it flew.
    const reach = oneSwarmAlong(mine, theirs, lo, hi) ? SWARM_SEPARATION_HORIZONTAL_M : SEPARATION_HORIZONTAL_M;
    if (haversineDistance(a1, b1) - flown(mine, lo, hi) - flown(theirs, lo, hi) >= reach) return null;
  }
  let closest: { h: number; v: number } | null = null;
  const steps = Math.min(60, Math.max(1, Math.ceil((hi - lo) / 100)));
  for (let k = 0; k <= steps; k++) {
    const at = lo + ((hi - lo) * k) / steps;
    const a = fixAt(mine, at);
    const b = fixAt(theirs, at);
    if (!a?.inAir || !b?.inAir) continue;
    const swarm = !!a.swarm && a.swarm === b.swarm;
    const maxH = swarm ? SWARM_SEPARATION_HORIZONTAL_M : SEPARATION_HORIZONTAL_M;
    const maxV = swarm ? SWARM_SEPARATION_VERTICAL_M : SEPARATION_VERTICAL_M;
    const h = haversineDistance(a, b);
    const v = Math.abs(a.altMsl - b.altMsl);
    if (h < maxH && v < maxV && (!closest || Math.hypot(h, v) < Math.hypot(closest.h, closest.v))) closest = { h, v };
  }
  return closest;
}

interface Condition {
  notificationId: string;
  lastSeen: number;
}

/** A loss of separation between two drones while it lasts (see `checkSeparation`). */
interface PairCondition extends Condition {
  orgId: string;
  /** The drone the alert is about and the other one, as first said. */
  droneId: string;
  name: string;
  otherId: string;
  otherName: string;
  /** The closest the two came so far (m, horizontally and vertically). */
  closest: { h: number; v: number };
  /** What the alert says now (see `tellClosest`): its message, the distance (3-D, m) and when it was said. */
  said: string;
  told: number;
  toldAt: number;
}

/** What a loss of separation says: the closest the two came so far. */
function separationSaid(c: Pick<PairCondition, 'name' | 'otherId' | 'otherName' | 'closest'>): { message: string; data: Record<string, unknown> } {
  const h = Math.round(c.closest.h);
  const v = Math.round(c.closest.v);
  return {
    message: `${c.name} and ${c.otherName} came ${h} m apart horizontally and ${v} m vertically.`,
    data: { otherDroneId: c.otherId, otherName: c.otherName, horizontalM: h, verticalM: v },
  };
}

interface Detected {
  key: string;
  level: NotificationLevel;
  category: NotificationCategory;
  code: string;
  title: string;
  message: string;
  data: Record<string, unknown>;
}

export interface UtmMonitorOptions {
  /** Minimum time between two checks of the same drone (ms). */
  intervalMs?: number;
  /** A condition must be absent this long before it is resolved (hysteresis, ms). */
  clearAfterMs?: number;
}

export class UtmMonitor {
  private readonly lastCheck = new Map<string, number>();
  /** Recent positions of every drone, to check separation along them. */
  private readonly recent = new Map<string, Track>();
  /** Active conditions by drone, then by condition key. */
  private readonly active = new Map<string, Map<string, Condition>>();
  /** Loss-of-separation conditions by pair key (sorted drone ids). */
  private readonly pairs = new Map<string, PairCondition>();
  /**
   * Each organisation's approved authorisations around now and its altitude limit, and the approved
   * reservations of every operator around now: read again in the background (a slice at a time)
   * every REFRESH_MS – and after a change, which a check waits for (see `detect`).
   */
  private readonly orgCache = new Map<string, OrgData>();
  private readonly orgStale = new Set<string>();
  private readonly orgReading = new Set<string>();
  private reservationCache: { at: number; list: Reservation[] } | null = null;
  private reservationsStale = false;
  private reservationsReading = false;
  private stopped = false;
  private readonly eventDedupe = new Map<string, number>();
  private readonly intervalMs: number;
  private readonly clearAfterMs: number;

  constructor(
    private readonly deps: {
      db: Db;
      hub: Hub;
      airspace: AirspaceService;
      notifications: NotificationService;
      /**
       * The swarm operation a drone flies as one of now – the same for every drone of it (see
       * `SwarmService.operationFlown`) – or null: drones flying as one are held to a swarm's separation.
       */
      swarmOf?: (droneId: string) => object | null;
    },
    opts: UtmMonitorOptions = {},
  ) {
    this.intervalMs = opts.intervalMs ?? 2000;
    this.clearAfterMs = opts.clearAfterMs ?? 10_000;
    deps.hub.events.on('telemetry', (orgId, droneId, t, at) => this.onTelemetry(orgId, droneId, t, at));
    deps.hub.events.on('event', (orgId, droneId, e) => this.onDroneEvent(orgId, droneId, e));
    deps.hub.events.on('offline', (orgId, droneId) => this.clearDrone(orgId, droneId));
  }

  /** The organisation's data – null while it is first read, or read again after a change. */
  private org(orgId: string): OrgData | null {
    const hit = this.orgCache.get(orgId);
    if (!hit || this.orgStale.has(orgId) || Date.now() - hit.at >= REFRESH_MS) this.readOrg(orgId);
    return hit && !this.orgStale.has(orgId) ? hit : null;
  }

  private readOrg(orgId: string): void {
    if (this.orgReading.has(orgId) || this.stopped) return;
    this.orgReading.add(orgId);
    // Changed again while this reading went on: read once more.
    const changedBefore = this.orgChanges.get(orgId) ?? 0;
    void workOwner
      .run(MONITOR_WORK, () => runSliced(this.orgSteps(orgId)))
      .then((data) => {
        this.orgCache.set(orgId, data);
        if ((this.orgChanges.get(orgId) ?? 0) === changedBefore) this.orgStale.delete(orgId);
      })
      .catch(() => undefined)
      .finally(() => {
        this.orgReading.delete(orgId);
        if (this.orgStale.has(orgId)) this.readOrg(orgId);
      });
  }

  private readonly orgChanges = new Map<string, number>();

  private *orgSteps(orgId: string): Steps<OrgData> {
    const now = Date.now();
    const from = new Date(now).toISOString();
    const to = new Date(now + 3_600_000).toISOString();
    const auths: OwnAuth[] = [];
    // Found by their end (those ended before never read: see in-effect.ts), read one by one.
    const q = { status: 'approved', orgId };
    for (const key of yield* inEffectSteps(this.deps.db, { ...q, from, to })) {
      const r = inEffectRow<{ drone_id: string | null; drone_deleted: number; geometry: string; max_alt_m: number; start_at: string; end_at: string }>(
        this.deps.db,
        key,
        q,
        'a.drone_id, a.drone_deleted, a.geometry, a.max_alt_m, a.start_at, a.end_at',
      );
      yield;
      // (One of a drone deleted since covers no other drone.)
      if (!r || r.drone_deleted) continue;
      const shape = authShape(parseJson<AuthGeometry>(r.geometry, { kind: 'cylinder', center: { lat: 0, lon: 0 }, radiusM: 0 }));
      auths.push({ droneId: r.drone_id, shape, box: shapeBox(shape), maxAltM: r.max_alt_m, startAt: Date.parse(r.start_at), endAt: Date.parse(r.end_at) });
    }
    return { at: now, maxAltM: getOrgSettings(this.deps.db, orgId).maxAltitudeM, auths };
  }

  /** Authorisations or settings changed: read again (a check waits for them – see `detect`). */
  invalidate(orgId: string): void {
    this.orgStale.add(orgId);
    this.orgChanges.set(orgId, (this.orgChanges.get(orgId) ?? 0) + 1);
    // Reservations are shared airspace: a change matters to every operator.
    this.reservationsStale = true;
    this.reservationChanges++;
  }

  private reservationChanges = 0;

  /** The approved reservations of every operator around now – null while first read, or read again after a change. */
  private reservations(): Reservation[] | null {
    const hit = this.reservationCache;
    if (!hit || this.reservationsStale || Date.now() - hit.at >= REFRESH_MS) this.readReservations();
    return hit && !this.reservationsStale ? hit.list : null;
  }

  private readReservations(): void {
    if (this.reservationsReading || this.stopped) return;
    this.reservationsReading = true;
    const changedBefore = this.reservationChanges;
    void workOwner
      .run(MONITOR_WORK, () => runSliced(this.reservationSteps()))
      .then((list) => {
        this.reservationCache = { at: Date.now(), list };
        if (this.reservationChanges === changedBefore) this.reservationsStale = false;
      })
      .catch(() => undefined)
      .finally(() => {
        this.reservationsReading = false;
        if (this.reservationsStale) this.readReservations();
      });
  }

  private *reservationSteps(): Steps<Reservation[]> {
    const now = Date.now();
    const from = new Date(now).toISOString();
    const to = new Date(now + 3_600_000).toISOString();
    const list: Reservation[] = [];
    // Found by their end (those ended before never read: see in-effect.ts), read one by one.
    const q = { status: 'approved' };
    for (const key of yield* inEffectSteps(this.deps.db, { ...q, from, to })) {
      const r = inEffectRow<{ id: string; org_id: string; reference: string; geometry: string; max_alt_m: number; start_at: string; end_at: string; is_public: number; org_name: string }>(
        this.deps.db,
        key,
        q,
        'a.id, a.org_id, a.reference, a.geometry, a.max_alt_m, a.start_at, a.end_at, a.is_public, o.name AS org_name',
        ' JOIN organisations o ON o.id = a.org_id',
      );
      yield;
      if (!r) continue;
      const shape = authShape(parseJson<AuthGeometry>(r.geometry, { kind: 'cylinder', center: { lat: 0, lon: 0 }, radiusM: 0 }));
      list.push({
        id: r.id,
        orgId: r.org_id,
        reference: r.reference,
        operator: r.is_public === 1 ? r.org_name : null,
        shape,
        box: shapeBox(shape),
        maxAltM: r.max_alt_m,
        startAt: Date.parse(r.start_at),
        endAt: Date.parse(r.end_at),
      });
    }
    return list;
  }

  /** `detect` once what it checks against has been read (tests, tools): waits at most `timeoutMs`. */
  async detectWhenReady(orgId: string, droneId: string, name: string, t: Telemetry, now = Date.now(), timeoutMs = 10_000): Promise<Detected[]> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const found = this.detect(orgId, droneId, name, t, now);
      if (found) return found;
      if (Date.now() > until) throw new Error('The airspace of the organisation could not be read');
      await new Promise((r) => setTimeout(r, 2));
    }
  }

  /** No more readings in the background (the server is closing). */
  stop(): void {
    this.stopped = true;
  }

  /**
   * An approved authorisation covers the drone's position now: one for this drone or an
   * organisation-wide one (no drone) – the same rule as post-flight compliance.
   */
  private authorized(org: OrgData, droneId: string, t: Telemetry, now: number): boolean {
    return org.auths.some((a) => (a.droneId === null || a.droneId === droneId) && a.startAt <= now && a.endAt >= now && t.altRel <= a.maxAltM && inBox(a.box, t) && shapeDistanceM({ kind: 'point', point: t, radiusM: 0 }, a.shape) <= 0);
  }

  /**
   * Conditions of one drone at one instant – null while what they are checked against is still
   * read (the airspace of an organisation not read yet, authorisations or reservations read again
   * after a change): checked with a later update then, nothing resolved meanwhile.
   */
  detect(orgId: string, droneId: string, name: string, t: Telemetry, now = Date.now()): Detected[] | null {
    const out: Detected[] = [];
    if (!t.inAir) return out;
    const zones = this.deps.airspace.zonesIfReady(orgId);
    const org = this.org(orgId);
    const reservations = this.reservations();
    if (!zones || !org || !reservations) return null;
    const alt = Math.round(t.altRel);
    // Only zones whose box comes within the approach distance are measured.
    const around = grow({ minLat: t.lat, maxLat: t.lat, minLon: t.lon, maxLon: t.lon }, APPROACH_WARNING_M + 10);
    for (const z of zones as AirspaceZoneDto[]) {
      const info = zoneInfo(z);
      if (!boxesOverlap(info.box, around)) continue;
      if (!zoneActiveIn(info, now, now)) continue;
      if (t.altRel < z.floorM || t.altRel > z.ceilingM) continue;
      // Signed distance: negative inside a circle / buffer, 0 inside a polygon.
      const d = zoneDistance(z, APPROACH_WARNING_M)(t);
      const label = ZONE_LABEL[z.type];
      const data = { zoneId: z.id, zoneName: z.name, zoneType: z.type, distanceM: Math.max(0, Math.round(d)), altM: alt, lat: t.lat, lon: t.lon };
      if (z.type.startsWith('hazard_')) {
        if (d <= HAZARD_WARNING_M) {
          out.push({ key: `zone:${z.id}`, level: 'warning', category: 'airspace', code: 'hazard_proximity', title: `Close to ${label.toLowerCase()}`, message: `${name} is ${Math.max(0, Math.round(d))} m from ${label.toLowerCase()} "${z.name}" at ${alt} m.`, data });
        }
        continue;
      }
      const severity = ZONE_SEVERITY[z.type];
      if (d <= 0) {
        // Controlled / danger areas are fine with an approved authorisation covering the drone.
        if (severity !== 'blocking' && this.authorized(org, droneId, t, now)) continue;
        out.push({
          key: `zone:${z.id}:inside`,
          level: severity === 'blocking' ? 'critical' : 'warning',
          category: 'airspace',
          code: 'zone_infringement',
          title: `Inside ${label.toLowerCase()}`,
          message: `${name} is inside ${label.toLowerCase()} "${z.name}" (${Math.round(z.floorM)}–${Math.round(z.ceilingM)} m) at ${alt} m${severity === 'blocking' ? '' : ' without an approved authorisation'}.`,
          data,
        });
      } else if (severity === 'blocking' && d <= APPROACH_WARNING_M) {
        out.push({ key: `zone:${z.id}:near`, level: 'warning', category: 'airspace', code: 'zone_approach', title: `Approaching ${label.toLowerCase()}`, message: `${name} is ${Math.round(d)} m from ${label.toLowerCase()} "${z.name}".`, data });
      }
    }
    // Airspace another operator has reserved (approved authorisation) – shared airspace.
    for (const r of reservations) {
      if (r.orgId === orgId || r.startAt > now || r.endAt < now || t.altRel > r.maxAltM || !inBox(r.box, t)) continue;
      if (shapeDistanceM({ kind: 'point', point: { lat: t.lat, lon: t.lon }, radiusM: 0 }, r.shape) > 0) continue;
      const by = r.operator ? `${r.operator} (${r.reference})` : 'another operator';
      out.push({
        key: `reservation:${r.id}`,
        level: 'critical',
        category: 'airspace',
        code: 'reservation_infringement',
        title: 'Inside airspace reserved by another operator',
        message: `${name} is inside airspace reserved by ${by} (up to ${Math.round(r.maxAltM)} m) at ${alt} m.`,
        data: { reference: r.operator ? r.reference : null, operator: r.operator, altM: alt, lat: t.lat, lon: t.lon },
      });
    }
    const maxAlt = org.maxAltM;
    if (t.altRel > maxAlt) {
      out.push({ key: 'altitude', level: 'warning', category: 'altitude', code: 'altitude_limit', title: 'Altitude limit exceeded', message: `${name} is at ${alt} m – the organisation's limit is ${maxAlt} m.`, data: { altM: alt, limitM: maxAlt } });
    }
    return out;
  }

  private onTelemetry(orgId: string, droneId: string, t: Telemetry, at: number | null = null): void {
    const now = Date.now();
    const timed = at !== null && Number.isFinite(at);
    const fix: Fix = { t: timed ? at : now, timed, lat: t.lat, lon: t.lon, altMsl: t.altMsl, inAir: t.inAir, swarm: this.deps.swarmOf?.(droneId) ?? null };
    let track = this.recent.get(droneId);
    // Those placed by when they came and those placed by when they were made are not in one order
    // (it has just told its time, say): the track starts anew.
    if (!track || track.fixes[0]!.timed !== timed) {
      track = { fixes: [], box: boxOf([]), gone: 0 };
      this.recent.set(droneId, track);
    }
    // In the order the positions were made (what a link delays comes later; a time told better
    // since may put one before the last).
    const fixes = track.fixes;
    let i = fixes.length;
    while (i > 0 && fixes[i - 1]!.t > fix.t) i--;
    fixes.splice(i, 0, fix);
    widen(track.box, fix);
    const newest = fixes[fixes.length - 1]!.t;
    let old = 0;
    while (old < fixes.length - 1 && (newest - fixes[old]!.t > TRACK_KEEP_MS || fixes.length - old > TRACK_MAX)) old++;
    if (old) {
      fixes.splice(0, old);
      track.gone += old;
      if (track.gone > fixes.length) {
        track.box = boxOf(fixes);
        track.gone = 0;
      }
    }
    // Separation is checked with every update, along the stretch flown since the previous one:
    // two drones passing each other between updates are caught too.
    if (i >= old) this.checkSeparation(orgId, droneId, this.deps.hub.droneName(droneId) ?? 'Drone', fixes, i - old, now);
    if (now - (this.lastCheck.get(droneId) ?? 0) < this.intervalMs) return;
    const name = this.deps.hub.droneName(droneId) ?? 'Drone';
    const found = this.detect(orgId, droneId, name, t, now);
    // What it is checked against is still being read: checked with a later update.
    if (!found) return;
    this.lastCheck.set(droneId, now);
    const conds = this.active.get(droneId) ?? new Map<string, Condition>();
    this.active.set(droneId, conds);
    const seen = new Set<string>();
    for (const d of found) {
      seen.add(d.key);
      const c = conds.get(d.key);
      if (c) {
        c.lastSeen = now;
        continue;
      }
      const n = this.deps.notifications.create(orgId, { level: d.level, category: d.category, code: d.code, droneId, title: d.title, message: d.message, data: d.data });
      conds.set(d.key, { notificationId: n.id, lastSeen: now });
    }
    for (const [key, c] of conds) {
      if (!seen.has(key) && now - c.lastSeen > this.clearAfterMs) {
        this.deps.notifications.resolve(orgId, c.notificationId);
        conds.delete(key);
      }
    }
  }

  /**
   * Separation along the stretch of a drone's track (`mine`) round its fix `i` – from the one before
   * to the one after it, not across a gap – against each other drone's track, where that is known:
   * where another's positions come later (a slower link), what is not known of it yet is checked as
   * they come – against this track then (positions are kept `TRACK_KEEP_MS`).
   */
  private checkSeparation(orgId: string, droneId: string, name: string, mine: Fix[], i: number, now: number): void {
    const fix = mine[i]!;
    const prev = i > 0 ? mine[i - 1]! : null;
    const next = i < mine.length - 1 ? mine[i + 1]! : null;
    const from = prev && fix.t - prev.t <= TRACK_GAP_MS ? prev.t : fix.t;
    const to = next && next.t - fix.t <= TRACK_GAP_MS ? next.t : fix.t;
    // On the ground all along: close to none.
    const aloft = fix.inAir || (from < fix.t && prev!.inAir) || (to > fix.t && next!.inAir);
    // Only those that have been near where it flew are measured (see `Track.box`).
    const around = grow(boxOf(mine.slice(from < fix.t ? i - 1 : i, (to > fix.t ? i + 1 : i) + 1)), SEPARATION_HORIZONTAL_M + 1);
    // Only the drones connected now can have come close (what the hub holds – nothing is read with
    // every update, however many drones the organisation has).
    const close: { droneId: string; name: string; closest: { h: number; v: number } }[] = [];
    for (const other of aloft ? this.deps.hub.connectedDrones(orgId) : []) {
      if (other.droneId === droneId) continue;
      const track = this.recent.get(other.droneId);
      const closest = track && boxesOverlap(track.box, around) ? closestAlong(mine, track.fixes, from, to) : null;
      if (closest) close.push({ droneId: other.droneId, name: other.name, closest });
    }
    if (close.length > 1) close.sort((a, b) => binaryCompare(a.name, b.name) || binaryCompare(a.droneId, b.droneId));
    for (const { closest, ...other } of close) {
      const key = [droneId, other.droneId].sort().join('|');
      const c = this.pairs.get(key);
      if (c) {
        // Closer than so far: said (see `tellClosest`).
        c.lastSeen = now;
        if (Math.hypot(closest.h, closest.v) < Math.hypot(c.closest.h, c.closest.v)) c.closest = closest;
        this.tellClosest(c, now);
        continue;
      }
      const said = separationSaid({ name, otherId: other.droneId, otherName: other.name, closest });
      const n = this.deps.notifications.create(orgId, { level: 'warning', category: 'separation', code: 'loss_of_separation', droneId, title: 'Loss of separation', ...said });
      this.pairs.set(key, {
        orgId,
        notificationId: n.id,
        lastSeen: now,
        droneId,
        name,
        otherId: other.droneId,
        otherName: other.name,
        closest,
        said: said.message,
        told: Math.hypot(closest.h, closest.v),
        toldAt: now,
      });
    }
    // Not close for a while (the other apart, on the ground, or no longer connected): it ends.
    for (const [key, c] of this.pairs) {
      if ((c.droneId === droneId || c.otherId === droneId) && now - c.lastSeen > this.clearAfterMs) this.endPair(key, c, now);
    }
  }

  private onDroneEvent(orgId: string, droneId: string, e: { level: string; code?: string; message: string }): void {
    const traffic = e.code === 'traffic';
    if (!traffic && e.level !== 'critical' && e.level !== 'error') return;
    // The same fault reported repeatedly within a minute is one notification.
    const key = `${droneId}:${e.code ?? ''}:${e.message}`;
    const now = Date.now();
    if (now - (this.eventDedupe.get(key) ?? 0) < 60_000) return;
    this.eventDedupe.set(key, now);
    if (this.eventDedupe.size > 5000) this.eventDedupe.clear();
    const name = this.deps.hub.droneName(droneId) ?? 'Drone';
    this.deps.notifications.create(orgId, {
      level: traffic ? 'warning' : e.level === 'critical' ? 'critical' : 'warning',
      category: traffic ? 'traffic' : 'drone',
      code: e.code ?? (traffic ? 'traffic' : 'drone_alert'),
      droneId,
      title: traffic ? 'Manned traffic nearby' : `${name}: ${e.level === 'critical' ? 'critical alert' : 'error'}`,
      message: traffic ? `${name} – ${e.message}` : e.message,
      data: null,
    });
  }

  /**
   * A loss of separation says how close the two drones came so far: told again once they came a
   * metre or more closer than it says – at most once a second (a pass gives a few updates, not one
   * with every telemetry) – and, as it ends, whatever they came to since.
   */
  private tellClosest(c: PairCondition, now: number, ending = false): void {
    const d = Math.hypot(c.closest.h, c.closest.v);
    if (!ending && (d > c.told - 1 || now - c.toldAt < 1000)) return;
    const said = separationSaid(c);
    if (said.message === c.said) return;
    c.said = said.message;
    c.told = d;
    c.toldAt = now;
    this.deps.notifications.update(c.orgId, c.notificationId, said);
  }

  /** A loss of separation that ended: it says the closest they came, then it is resolved. */
  private endPair(key: string, c: PairCondition, now: number): void {
    this.tellClosest(c, now, true);
    this.deps.notifications.resolve(c.orgId, c.notificationId);
    this.pairs.delete(key);
  }

  /** A drone that went offline cannot keep its conditions alive. */
  private clearDrone(orgId: string, droneId: string): void {
    const conds = this.active.get(droneId);
    if (conds) for (const c of conds.values()) this.deps.notifications.resolve(orgId, c.notificationId);
    this.active.delete(droneId);
    this.lastCheck.delete(droneId);
    this.recent.delete(droneId);
    for (const [key, c] of this.pairs) if (c.droneId === droneId || c.otherId === droneId) this.endPair(key, c, Date.now());
  }
}
