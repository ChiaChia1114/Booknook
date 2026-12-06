/**
 * The box of an authorisation's volume (kept with it: see migration 28) – what the public safety
 * map finds the reservations of an area by.
 */
import type { AuthGeometry, BBox } from '@athena-sky/shared';

/** Metres a degree of latitude spans at least (110 574 m at the equator, on any model of the Earth used here). */
const M_PER_DEG_LAT = 110_000;
/** Metres a degree of longitude spans at the equator at least (111 320 m) – times the cosine of the latitude elsewhere. */
const M_PER_DEG_LON = 111_000;

/**
 * The box of an authorisation's volume in degrees – its radius or half-width included – never
 * smaller than the volume: what the public safety map finds the reservations of an area by
 * (migration 28). Its sides are straight in latitude and longitude, as the volume's are where it is
 * drawn and checked (a segment's latitudes are between its ends'). One reaching a pole, or across
 * the antimeridian, spans every longitude.
 */
export function authBox(g: AuthGeometry): BBox {
  const points = g.kind === 'cylinder' ? [g.center] : g.line;
  const r = g.kind === 'cylinder' ? g.radiusM : g.widthM / 2;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const p of points) {
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
    minLon = Math.min(minLon, p.lon);
    maxLon = Math.max(maxLon, p.lon);
  }
  const dLat = r / M_PER_DEG_LAT;
  minLat = Math.max(-90, minLat - dLat);
  maxLat = Math.min(90, maxLat + dLat);
  // Widest where farthest from the equator.
  const cos = Math.cos((Math.max(Math.abs(minLat), Math.abs(maxLat)) * Math.PI) / 180);
  const dLon = cos > 0.01 ? r / (M_PER_DEG_LON * cos) : Infinity;
  minLon -= dLon;
  maxLon += dLon;
  if (!(minLon >= -180 && maxLon <= 180)) {
    minLon = -180;
    maxLon = 180;
  }
  return { minLat, maxLat, minLon, maxLon };
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const position = (p: unknown): boolean => {
  const q = p as { lat?: unknown; lon?: unknown } | null;
  return !!q && finite(q.lat) && finite(q.lon) && Math.abs(q.lat) <= 90 && Math.abs(q.lon) <= 180;
};

/**
 * The box of a volume as stored (`authorizations.geometry`, JSON) – null when it is not one (none
 * then: such a reservation is taken as anywhere).
 */
export function storedAuthBox(geometry: unknown): BBox | null {
  let g: Record<string, unknown> | null;
  try {
    g = typeof geometry === 'string' ? (JSON.parse(geometry) as Record<string, unknown> | null) : null;
  } catch {
    return null;
  }
  if (g?.kind === 'cylinder' && position(g.center) && finite(g.radiusM) && g.radiusM >= 0) return authBox(g as unknown as AuthGeometry);
  if (g?.kind === 'corridor' && Array.isArray(g.line) && g.line.length > 0 && g.line.every(position) && finite(g.widthM) && g.widthM >= 0) return authBox(g as unknown as AuthGeometry);
  return null;
}
