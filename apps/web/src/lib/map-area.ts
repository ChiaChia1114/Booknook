/**
 * The area of the public safety map asked for around the map's view – when the map has more
 * reservations than one answer shows (see SafetyMap.tsx) – and how the maps draw and fit places
 * near the antimeridian (see MapView.tsx).
 */
import { poleOf, unwrapLon } from '@athena-sky/shared';

/** Edges of a map's view or of an area, in degrees: west and east may lie beyond ±180 (a map panned around the world). */
export interface MapBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** A grid of a power of two degrees, a quarter to a half of `span`. */
const gridOf = (span: number) => 2 ** Math.ceil(Math.log2(Math.max(span, 1e-9) / 4));

/**
 * The area around `view`: the view and a quarter of its size more on each side, its edges on a grid
 * of a power of two degrees (a quarter to a half of its size) – a small move of the map asks for the
 * same area again (an answer the server keeps), a larger one for the area around the new view.
 */
export function areaAround(view: MapBounds): MapBounds {
  const lonSpan = view.east - view.west;
  const latSpan = view.north - view.south;
  const lonStep = gridOf(lonSpan);
  const latStep = gridOf(latSpan);
  const south = Math.max(-90, Math.floor((view.south - latSpan / 4) / latStep) * latStep);
  const north = Math.min(90, Math.ceil((view.north + latSpan / 4) / latStep) * latStep);
  const west = Math.floor((view.west - lonSpan / 4) / lonStep) * lonStep;
  const east = Math.ceil((view.east + lonSpan / 4) / lonStep) * lonStep;
  // Around the world: every longitude.
  if (east - west >= 360) return { west: -180, south, east: 180, north };
  return { west, south, east, north };
}

/** Whether `area` holds all of `view` (an area around the world holds every longitude). */
export function holds(area: MapBounds, view: MapBounds): boolean {
  const lons = area.east - area.west >= 360 || (area.west <= view.west && view.east <= area.east);
  return lons && area.south <= view.south && view.north <= area.north;
}

/** The area as the API's `bbox` takes it: west,south,east,north. */
export function bboxParam(a: MapBounds): string {
  return [a.west, a.south, a.east, a.north].map((n) => String(n + 0)).join(',');
}

/**
 * Longitudes this close to the antimeridian are drawn on both sides of it (see `worldCopies`): a view
 * of places on both sides is fitted across it, and shows them all.
 */
const NEAR_ANTIMERIDIAN = 150;

/**
 * A line's or polygon's (`closed`) points each the short way round from the one before, as the
 * checks take a shape's edges – one across the antimeridian is drawn across it, not round the
 * world; a polygon going round a pole closed round that pole, the cap it holds (`turnsRoundPole`)
 * – and, for one near ±180°, the same a turn the other way too: it shows whichever side of the
 * antimeridian the map shows.
 */
export function worldCopies(points: [number, number][], closed = false): [number, number][][] {
  if (points.length === 0) return [];
  let prev = points[0]![1];
  let min = Infinity;
  let max = -Infinity;
  const flat = points.map(([lat, lon]): [number, number] => {
    const u = unwrapLon(lon, prev);
    prev = u;
    if (u < min) min = u;
    if (u > max) max = u;
    return [lat, u];
  });
  if (closed && points.length > 2) {
    const [lat0, lon0] = flat[0]!;
    const back = unwrapLon(lon0, prev);
    if (Math.round((back - lon0) / 360) !== 0) {
      const pole = poleOf(points.map(([lat, lon]) => ({ lat, lon })));
      flat.push([lat0, back], [pole, back], [pole, lon0]);
      if (back < min) min = back;
      if (back > max) max = back;
    }
  }
  const out = [flat];
  if (max > NEAR_ANTIMERIDIAN) out.push(flat.map(([lat, lon]): [number, number] => [lat, lon - 360]));
  if (min < -NEAR_ANTIMERIDIAN) out.push(flat.map(([lat, lon]): [number, number] => [lat, lon + 360]));
  return out;
}

/** The longitudes a circle (or, with no radius, a marker) is drawn at: its own – and, near ±180°, a turn the other way too (see `worldCopies`). */
export function lonCopies(lat: number, lon: number, radiusM = 0): number[] {
  const dLon = radiusM / (111_000 * Math.max(0.01, Math.cos((Math.min(89, Math.abs(lat)) * Math.PI) / 180)));
  return [lon, ...(lon + dLon > NEAR_ANTIMERIDIAN ? [lon - 360] : []), ...(lon - dLon < -NEAR_ANTIMERIDIAN ? [lon + 360] : [])];
}

/**
 * The points a map is fitted to – those of places on both sides of the antimeridian, all near it,
 * taken east of it (a view across it, not round the world: what is near it is drawn on both sides).
 */
export function fitAcross(points: [number, number][]): [number, number][] {
  const near = points.every(([, lon]) => Math.abs(lon) >= NEAR_ANTIMERIDIAN);
  if (!near || !points.some(([, lon]) => lon < 0) || !points.some(([, lon]) => lon > 0)) return points;
  return points.map(([lat, lon]) => [lat, lon < 0 ? lon + 360 : lon]);
}
