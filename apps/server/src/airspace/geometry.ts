import type { AirspaceZoneDto, AuthGeometry, ConflictDto, ZoneGeometry, ZoneType } from '@athena-sky/shared';
import { MAX_LON_SPAN, isValidLatLon, lonSpan, polygonAreaM2, type LatLon, type Shape } from '@athena-sky/shared';
import { badRequest } from '../lib/errors';
import { runAtOnce, type Steps } from '../lib/slice';
import { PreparedVolume } from './volume';
import { boxesOverlap, grow, shapeBox, zoneActiveIn, zoneInfo } from './zone-index';

export function zoneShape(g: ZoneGeometry): Shape {
  switch (g.kind) {
    case 'polygon':
      return { kind: 'polygon', polygon: g.polygon };
    case 'circle':
      return { kind: 'point', point: g.center, radiusM: g.radiusM };
    case 'line':
      return { kind: 'line', line: g.line, radiusM: g.bufferM };
  }
}

/** Points (vertices; one for a circle) of a zone's geometry. */
export function zonePoints(g: ZoneGeometry): number {
  return g.kind === 'polygon' ? g.polygon.length : g.kind === 'line' ? g.line.length : 1;
}

export function authShape(g: AuthGeometry): Shape {
  return g.kind === 'cylinder' ? { kind: 'point', point: g.center, radiusM: g.radiusM } : { kind: 'line', line: g.line, radiusM: g.widthM / 2 };
}

const pts = (v: unknown, min: number, field: string): LatLon[] => {
  if (!Array.isArray(v) || v.length < min) throw badRequest(`${field} needs at least ${min} points`);
  if (v.length > 5000) throw badRequest(`${field} has too many points`);
  const out = v.map((p, i) => {
    const q = p as LatLon;
    if (!isValidLatLon(q)) throw badRequest(`${field}[${i}] is not a valid position`);
    return { lat: q.lat, lon: q.lon };
  });
  // Its edges go the short way round between their ends: one going on round a pole (or the world)
  // more than twice is not a place a drone flies (every check compares it at each turn).
  const span = lonSpan(out);
  if (span > MAX_LON_SPAN) throw badRequest(`${field} goes round a pole (or the world) more than twice: its points span ${Math.round(span)}° of longitude, each the short way round from the one before (at most ${MAX_LON_SPAN}°)`);
  return out;
};

/** Validates untrusted zone geometry. */
export function parseZoneGeometry(raw: unknown): ZoneGeometry {
  const g = raw as Record<string, unknown> | null;
  switch (g?.kind) {
    case 'polygon': {
      const polygon = pts(g.polygon, 3, 'polygon');
      // Corners on one line (or repeated) enclose nothing a drone could be in. (One going round a
      // pole holds the cap round it – see `polygonAreaM2`.)
      if (!(polygonAreaM2(polygon) >= 1)) throw badRequest('polygon encloses no area (its corners lie on one line)');
      return { kind: 'polygon', polygon };
    }
    case 'circle': {
      if (!isValidLatLon(g.center as LatLon)) throw badRequest('circle centre is not a valid position');
      const r = Number(g.radiusM);
      if (!(r > 0 && r <= 500_000)) throw badRequest('radiusM must be within (0, 500000]');
      const c = g.center as LatLon;
      return { kind: 'circle', center: { lat: c.lat, lon: c.lon }, radiusM: r };
    }
    case 'line': {
      const b = Number(g.bufferM);
      // A line without width covers nothing a drone could be in.
      if (!(b >= 1 && b <= 50_000)) throw badRequest('bufferM must be within [1, 50000] (metres either side of the line)');
      return { kind: 'line', line: pts(g.line, 2, 'line'), bufferM: b };
    }
    default:
      throw badRequest("geometry.kind must be 'polygon', 'circle' or 'line'");
  }
}

/** Validates untrusted authorization geometry (cylinder or corridor flight plan). */
export function parseAuthGeometry(raw: unknown): AuthGeometry {
  const g = raw as Record<string, unknown> | null;
  if (g?.kind === 'cylinder') {
    if (!isValidLatLon(g.center as LatLon)) throw badRequest('cylinder centre is not a valid position');
    const r = Number(g.radiusM);
    if (!(r >= 10 && r <= 50_000)) throw badRequest('radiusM must be within [10, 50000]');
    const c = g.center as LatLon;
    return { kind: 'cylinder', center: { lat: c.lat, lon: c.lon }, radiusM: r };
  }
  if (g?.kind === 'corridor') {
    const w = Number(g.widthM);
    if (!(w >= 10 && w <= 10_000)) throw badRequest('widthM must be within [10, 10000]');
    return { kind: 'corridor', line: pts(g.line, 2, 'line'), widthM: w };
  }
  throw badRequest("geometry.kind must be 'cylinder' or 'corridor'");
}

export const ZONE_SEVERITY: Record<ZoneType, ConflictDto['severity']> = {
  prohibited: 'blocking',
  restricted: 'blocking',
  temporary: 'blocking',
  controlled: 'review',
  danger: 'review',
  hazard_powerline: 'advisory',
  hazard_obstacle: 'advisory',
};

export const ZONE_LABEL: Record<ZoneType, string> = {
  prohibited: 'Prohibited area',
  restricted: 'Restricted area',
  temporary: 'Temporary restriction',
  controlled: 'Controlled airspace',
  danger: 'Danger area',
  hazard_powerline: 'Power line',
  hazard_obstacle: 'Obstacle',
};

const overlaps = (a0: number, a1: number, b0: number, b1: number) => a0 <= b1 && b0 <= a1;

/**
 * Whether a zone is in force at some time of [from, to]. A bound that is no time (none the zones
 * read here have – see `zoneDto`) bounds nothing: the zone is then in force rather than never.
 */
export function zoneActive(z: Pick<AirspaceZoneDto, 'activeFrom' | 'activeTo'>, from: number, to: number): boolean {
  const f = z.activeFrom ? Date.parse(z.activeFrom) : NaN;
  const t = z.activeTo ? Date.parse(z.activeTo) : NaN;
  return overlaps(from, to, Number.isFinite(f) ? f : -Infinity, Number.isFinite(t) ? t : Infinity);
}

export interface ReservationLike {
  id: string;
  /** Organisation holding the reservation. */
  orgId?: string;
  /** Drone the reservation was granted for (null: any drone of the organisation – unless `droneDeleted`). */
  droneId?: string | null;
  /** Granted for a drone deleted since (its `droneId` cleared): for no other drone. */
  droneDeleted?: boolean;
  droneName?: string | null;
  /** Shown on the public safety map: other operators may see who holds it. */
  isPublic?: boolean;
  reference: string;
  geometry: AuthGeometry;
  maxAltM: number;
  startAt: string;
  endAt: string;
  operator: string;
}

/**
 * Checks a requested operation volume against zones and existing reservations – in steps (see
 * `runSliced`): the volume is projected and indexed once, zones and reservations far from it are
 * passed over by their boxes, and each one near it costs the volume's segments near it.
 */
export function* checkVolumeSteps(
  shape: Shape,
  floorM: number,
  ceilingM: number,
  window: { from: number; to: number },
  zones: readonly AirspaceZoneDto[],
  reservations: readonly ReservationLike[],
): Steps<ConflictDto[]> {
  const conflicts: ConflictDto[] = [];
  const volume = new PreparedVolume(shape);
  // Zones whose box is farther than the hazard distance from the volume's box are not tested.
  const near = grow(shapeBox(shape), 60);
  let passed = 0;
  for (const z of zones) {
    if (++passed % 64 === 0) yield;
    const info = zoneInfo(z);
    if (!boxesOverlap(info.box, near)) continue;
    if (!zoneActiveIn(info, window.from, window.to)) continue;
    if (!overlaps(floorM, ceilingM, z.floorM, z.ceilingM)) continue;
    const hazard = z.type.startsWith('hazard_');
    // Hazards are reported when the volume passes within 50 m of their buffer.
    const limit = hazard ? 50 : 0;
    const d = yield* volume.distanceSteps(info.shape, limit);
    if (d > limit) continue;
    const severity = ZONE_SEVERITY[z.type];
    conflicts.push({
      kind: hazard ? 'hazard' : 'zone',
      severity,
      id: z.id,
      name: z.name,
      message: `${ZONE_LABEL[z.type]} "${z.name}" (${Math.round(z.floorM)}–${Math.round(z.ceilingM)} m)${hazard ? ` within ${Math.max(0, Math.round(d))} m` : ''}`,
    });
  }
  for (const r of reservations) {
    if (++passed % 64 === 0) yield;
    const rFrom = new Date(r.startAt).getTime();
    const rTo = new Date(r.endAt).getTime();
    if (!overlaps(window.from, window.to, rFrom, rTo)) continue;
    if (!overlaps(floorM, ceilingM, 0, r.maxAltM)) continue;
    if ((yield* volume.distanceSteps(authShape(r.geometry), 0)) > 0) continue;
    const named = r.isPublic !== false;
    conflicts.push({
      kind: 'reservation',
      severity: 'blocking',
      id: r.id,
      name: named ? r.reference : 'Reserved airspace',
      message: `Overlaps airspace reserved by ${named ? `${r.operator} (${r.reference})` : 'another operator'} ${reservedWindow(rFrom, rTo)}`,
    });
  }
  const rank = { blocking: 0, review: 1, advisory: 2 } as const;
  return conflicts.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/** `checkVolumeSteps` at once (small volumes, tests). */
export function checkVolume(
  shape: Shape,
  floorM: number,
  ceilingM: number,
  window: { from: number; to: number },
  zones: readonly AirspaceZoneDto[],
  reservations: readonly ReservationLike[],
): ConflictDto[] {
  return runAtOnce(checkVolumeSteps(shape, floorM, ceilingM, window, zones, reservations));
}

/**
 * A reservation's window as a conflict says it, in UTC: its start's date and time, its end's time –
 * with its date too when that is another day ("2026-12-06 17:18–2026-12-09 17:17 UTC", not
 * "17:18–17:17 UTC").
 */
export function reservedWindow(from: number, to: number): string {
  const a = new Date(from).toISOString();
  const b = new Date(to).toISOString();
  return `${a.slice(0, 10)} ${a.slice(11, 16)}–${b.slice(0, 10) === a.slice(0, 10) ? '' : `${b.slice(0, 10)} `}${b.slice(11, 16)} UTC`;
}

export function verdictOf(conflicts: ConflictDto[]): 'clear' | 'review' | 'blocked' {
  if (conflicts.some((c) => c.severity === 'blocking')) return 'blocked';
  if (conflicts.some((c) => c.severity === 'review')) return 'review';
  return 'clear';
}
