/**
 * The area of the public safety map asked for around the map's view – when the map has more
 * reservations than one answer shows (see SafetyMap.tsx).
 */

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
