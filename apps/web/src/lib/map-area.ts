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

/** Points each the short way round from the one before (`unwrapLon`), as the checks take a shape's edges. */
function unwrapped(points: [number, number][]): [number, number][] {
  let prev = points[0]?.[1] ?? 0;
  return points.map(([lat, lon]): [number, number] => {
    prev = unwrapLon(lon, prev);
    return [lat, prev];
  });
}

/**
 * The edges of a polygon going round a pole (`turnsRoundPole`) – each the short way round from the
 * one before – from its point nearest that pole (the first of those as near; at its own longitude)
 * on round to that point again, as many turns on: null for one going round none. The map draws them
 * as its outline (what `worldCopies` adds to close the cap is not an edge).
 */
export function capOutline(points: [number, number][]): [number, number][] | null {
  if (points.length < 3) return null;
  const flat = unwrapped(points);
  const lon0 = flat[0]![1];
  const shift = Math.round((unwrapLon(lon0, flat[flat.length - 1]![1]) - lon0) / 360) * 360;
  if (shift === 0) return null;
  const south = poleOf(points.map(([lat, lon]) => ({ lat, lon }))) < 0;
  let m = 0;
  for (let i = 1; i < flat.length; i++) if (south ? flat[i]![0] < flat[m]![0] : flat[i]![0] > flat[m]![0]) m = i;
  const own = Math.round((points[m]![1] - flat[m]![1]) / 360) * 360;
  const out = [...flat.slice(m), ...flat.slice(0, m).map(([lat, lon]): [number, number] => [lat, lon + shift])].map(([lat, lon]): [number, number] => [lat, lon + own]);
  out.push([out[0]![0], out[0]![1] + shift]);
  return out;
}

/** How far east and west of 0° the map can show what it draws: a little past ±180° (see `NEAR_ANTIMERIDIAN`). */
const SHOWN = 360 - NEAR_ANTIMERIDIAN;

/**
 * A line's or polygon's (`closed`) points each the short way round from the one before, as the
 * checks take a shape's edges – one across the antimeridian is drawn across it, not round the
 * world; a polygon going round a pole closed round that pole, the cap it holds (`turnsRoundPole`):
 * its edges from its point nearest the pole (`capOutline`), then to the pole and along it back – no
 * edge comes nearer the pole than that point, so what is added lies in the cap, whatever point the
 * polygon's list starts at – and the same a turn (or two) east or west wherever that reaches what
 * the map shows (near ±180°): it shows whichever side of the antimeridian the map shows.
 */
export function worldCopies(points: [number, number][], closed = false): [number, number][][] {
  if (points.length === 0) return [];
  const cap = closed ? capOutline(points) : null;
  const pole = poleOf(points.map(([lat, lon]) => ({ lat, lon })));
  const flat = cap ? [...cap, [pole, cap[cap.length - 1]![1]] as [number, number], [pole, cap[0]![1]] as [number, number]] : unwrapped(points);
  let min = Infinity;
  let max = -Infinity;
  for (const [, lon] of flat) {
    if (lon < min) min = lon;
    if (lon > max) max = lon;
  }
  const out = [flat];
  for (const k of [-1, 1, -2, 2]) {
    if (min + 360 * k < SHOWN && max + 360 * k > -SHOWN) out.push(flat.map(([lat, lon]): [number, number] => [lat, lon + 360 * k]));
  }
  return out;
}

/** Latitudes beyond this are not on the 2D maps (Web Mercator, as Leaflet draws it): they end there. */
export const MAP_MAX_LAT = 85.0511287798;

/**
 * Whether all of a shape lies beyond where the 2D maps end (north or south of `MAP_MAX_LAT`): drawn,
 * it would be squeezed into a line along the map's edge – it is not drawn, and the map says so.
 */
export function beyondMap(points: readonly (readonly [number, number])[]): boolean {
  return points.length > 0 && (points.every(([lat]) => lat > MAP_MAX_LAT) || points.every(([lat]) => lat < -MAP_MAX_LAT));
}

/**
 * Circles reaching this far north or south are drawn as their own points (round a pole: the cap
 * they hold – see `worldCopies`): Leaflet draws a circle as an ellipse of the scale at its centre,
 * far off near a pole (one round a pole: a line round the world).
 */
export const CIRCLE_AS_POINTS_LAT = 80;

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
