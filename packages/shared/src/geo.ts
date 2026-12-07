/**
 * Geodesy and planar geometry helpers.
 *
 * Long-range values (distance, bearing, destination) use spherical formulas.
 * Shape-vs-shape checks (airspace conflicts, geofences, corridors) take the
 * edges of shapes as straight in latitude and longitude and decide what touches
 * or contains what in a local equirectangular projection (which keeps straight
 * lines straight); the distance between two shapes is the sphere's, between the
 * nearest points – the projection only finds which pairs of edges can be the
 * nearest (`LocalProjection.spread`). Not within 1° of a pole.
 */

export interface LatLon {
  lat: number;
  lon: number;
}

export interface LatLonAlt extends LatLon {
  alt: number;
}

export interface XY {
  x: number;
  y: number;
}

export interface BBox {
  minLat: number;
  minLon: number;
  maxLat: number;
  maxLon: number;
}

export const EARTH_RADIUS_M = 6_371_008.8;
const D2R = Math.PI / 180;

export const toRad = (deg: number): number => deg * D2R;
export const toDeg = (rad: number): number => rad / D2R;

/** Normalises a longitude into [-180, 180). */
export function normalizeLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** Normalises an angle into [0, 360). */
export function normalizeDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

export function isValidLatLon(p: Partial<LatLon> | null | undefined): p is LatLon {
  return (
    !!p &&
    typeof p.lat === 'number' &&
    typeof p.lon === 'number' &&
    Number.isFinite(p.lat) &&
    Number.isFinite(p.lon) &&
    p.lat >= -90 &&
    p.lat <= 90 &&
    p.lon >= -180 &&
    p.lon <= 180
  );
}

/** Great-circle distance in metres. */
export function haversineDistance(a: LatLon, b: LatLon): number {
  return greatCircleM(a.lat, a.lon, b.lat, b.lon);
}

/** Great-circle distance in metres between two positions (degrees; only the difference of their longitudes counts). */
function greatCircleM(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const sLat = Math.sin(((bLat - aLat) * D2R) / 2);
  const sLon = Math.sin(((bLon - aLon) * D2R) / 2);
  const s = sLat * sLat + Math.cos(aLat * D2R) * Math.cos(bLat * D2R) * sLon * sLon;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Where the search for a segment's nearest point stops: a step of less than this along it, in metres² (a tenth of a millimetre). */
const NEAREST_STEP_M2 = 1e-8;

/**
 * The distance in metres on the sphere from a point to a segment straight in latitude and
 * longitude – as the edges of shapes are drawn and checked – their longitudes as given: the
 * segment from `aLon` to `bLon`, the point's within 180° of them (unwrapped, as a projection gives
 * them). The segment's nearest point is found in a projection around the point – its scale there –
 * and then on the sphere: Newton's method on the slope of the cosine of the angle from the point
 * (largest at the nearest point), each step kept between the places already found before and after
 * the nearest point – half way between them where a step would leave them – until a step moves
 * less than a tenth of a millimetre along the segment. The distance is the great circle's to it:
 * within a tenth of a millimetre for segments and distances up to 500 km at latitudes up to 85°
 * (see the tests); not within 1° of a pole, nor across one.
 */
export function pointSegmentM(pLat: number, pLon: number, aLat: number, aLon: number, bLat: number, bLon: number): number {
  const dLat = bLat - aLat;
  const dLon = bLon - aLon;
  const cp = Math.cos(pLat * D2R);
  const ex = dLon * cp;
  const len2 = ex * ex + dLat * dLat;
  if (len2 === 0) return greatCircleM(pLat, pLon, aLat, aLon);
  // In the projection around the point.
  let t = clamp(-((aLon - pLon) * cp * ex + (aLat - pLat) * dLat) / len2, 0, 1);
  // On the sphere: where the cosine of the angle from the point (g) is largest – its slope (g1) is
  // positive before that place and negative after it.
  const sp = Math.sin(pLat * D2R);
  const A = dLat * D2R;
  const B = dLon * D2R;
  // (Metres along the segment per unit of t)², at most: a step moves no farther than this says.
  const m2 = (A * A + B * B) * EARTH_RADIUS_M * EARTH_RADIUS_M;
  // Places found before (lo) and after (hi) the nearest point – the ends until one is.
  let lo = 0;
  let hi = 1;
  let loFound = false;
  let hiFound = false;
  for (let step = 0; step < 64; step++) {
    const u = (aLat + t * dLat) * D2R;
    const v = (aLon + t * dLon - pLon) * D2R;
    const su = Math.sin(u);
    const cu = Math.cos(u);
    const sv = Math.sin(v);
    const cv = Math.cos(v);
    const g1 = A * sp * cu - A * cp * su * cv - B * cp * cu * sv;
    if (g1 > 0) {
      if (t === 1) break; // nearer still beyond the end: the end
      lo = t;
      loFound = true;
    } else if (g1 < 0) {
      if (t === 0) break; // nearer still before the start: the start
      hi = t;
      hiFound = true;
    } else break;
    const g = sp * su + cp * cu * cv;
    const g2 = -A * A * g + 2 * A * B * cp * su * sv - B * B * cp * cu * cv;
    let next = t - g1 / g2;
    if (g2 < 0 && (next - t) * (next - t) * m2 < NEAREST_STEP_M2) {
      t = clamp(next, lo, hi);
      break;
    }
    if (!(g2 < 0) || (loFound && next <= lo) || (hiFound && next >= hi)) {
      if ((hi - lo) * (hi - lo) * m2 < NEAREST_STEP_M2) {
        t = (lo + hi) / 2;
        break;
      }
      next = (lo + hi) / 2;
    } else next = clamp(next, lo, hi);
    t = next;
  }
  return greatCircleM(pLat, pLon, aLat + t * dLat, aLon + t * dLon);
}

/** Initial bearing from a to b in degrees [0, 360), clockwise from true north. */
export function initialBearing(a: LatLon, b: LatLon): number {
  const p1 = toRad(a.lat);
  const p2 = toRad(b.lat);
  const dl = toRad(b.lon - a.lon);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return normalizeDeg(toDeg(Math.atan2(y, x)));
}

/** Point reached travelling `distanceM` from `origin` on initial bearing `bearingDeg`. */
export function destinationPoint(origin: LatLon, bearingDeg: number, distanceM: number): LatLon {
  const d = distanceM / EARTH_RADIUS_M;
  const t = toRad(bearingDeg);
  const p1 = toRad(origin.lat);
  const l1 = toRad(origin.lon);
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(t));
  const l2 = l1 + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return { lat: toDeg(p2), lon: normalizeLon(toDeg(l2)) };
}

/** Linear interpolation between two nearby positions (f in [0, 1]). */
export function interpolateLatLon(a: LatLon, b: LatLon, f: number): LatLon {
  const dLon = normalizeLon(b.lon - a.lon);
  return { lat: a.lat + (b.lat - a.lat) * f, lon: normalizeLon(a.lon + dLon * f) };
}

/**
 * The points with their longitudes taken the short way round from `ref` (the first point's, by
 * default) – as `LocalProjection`, and so every check, takes them: a line across the antimeridian
 * goes on east past 180° (or west past -180°), not back round the world. For boxes and flat maps,
 * where longitudes 360° apart are the same place; the points within 180° of `ref` stay as they are.
 */
export function unwrapLons<T extends LatLon>(points: readonly T[], ref: number | undefined = points[0]?.lon): T[] {
  if (ref === undefined) return [];
  return points.map((p) => {
    const lon = unwrapLon(p.lon, ref);
    return lon === p.lon ? p : { ...p, lon };
  });
}

/** A longitude taken the short way round from `ref` (see `unwrapLons`): within 180° of it. */
export function unwrapLon(lon: number, ref: number): number {
  const d = lon - ref;
  return d >= -180 && d < 180 ? lon : ref + normalizeLon(d);
}

/**
 * The longitude a fraction `f` of the way from `a` to `b` – the short way round: between 179.9° and
 * -179.9° it is near 180°, not near 0°.
 */
export function lerpLon(a: number, b: number, f: number): number {
  const lon = a + (unwrapLon(b, a) - a) * f;
  return lon >= -180 && lon <= 180 ? lon : normalizeLon(lon);
}

export function polylineLengthM(points: LatLon[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += haversineDistance(points[i - 1]!, points[i]!);
  return total;
}

/**
 * The box of points – their longitudes the short way round from the first, as every check takes a
 * shape (`unwrapLons`): the box of one across the antimeridian is across it (its east past 180°,
 * see `normalBox`), not the rest of the world.
 */
export function bboxOf(points: readonly LatLon[]): BBox | null {
  if (points.length === 0) return null;
  const ref = points[0]!.lon;
  let minLat = Infinity;
  let minLon = Infinity;
  let maxLat = -Infinity;
  let maxLon = -Infinity;
  for (const p of points) {
    const lon = unwrapLon(p.lon, ref);
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }
  return normalBox({ minLat, minLon, maxLat, maxLon });
}

/**
 * A box as the checks take it: its west from -180° up to 180°, its east as far east of it as the
 * box is wide – past 180° for one across the antimeridian – or every longitude (-180° to 180°) once
 * it is 360° wide (or its width is not a number).
 */
export function normalBox(b: BBox): BBox {
  if (!(b.maxLon - b.minLon < 360)) return { minLat: b.minLat, maxLat: b.maxLat, minLon: -180, maxLon: 180 };
  if (b.minLon >= -180 && b.minLon < 180) return b;
  const west = normalizeLon(b.minLon);
  return { minLat: b.minLat, maxLat: b.maxLat, minLon: west, maxLon: b.maxLon + (west - b.minLon) };
}

/**
 * Whether two boxes overlap – longitudes 360° apart being the same place: either may reach past
 * ±180° (one across the antimeridian, or grown past it) or span every longitude.
 */
export function boxesOverlap(a: BBox, b: BBox): boolean {
  if (!(a.minLat <= b.maxLat && a.maxLat >= b.minLat)) return false;
  const p = normalBox(a);
  const q = normalBox(b);
  // Both wests from -180° up to 180°: the other box as it is, a turn east or a turn west of it.
  for (const k of [0, 360, -360]) if (p.minLon <= q.maxLon + k && p.maxLon >= q.minLon + k) return true;
  return false;
}

/** The mean of the points – their longitudes the short way round from the first (`unwrapLons`): the middle of a shape across the antimeridian is on it, not on the other side of the Earth. */
export function centroidOf(points: readonly LatLon[]): LatLon | null {
  if (points.length === 0) return null;
  const ref = points[0]!.lon;
  let lat = 0;
  let lon = 0;
  for (const p of points) {
    lat += p.lat;
    lon += unwrapLon(p.lon, ref);
  }
  const mean = lon / points.length;
  return { lat: lat / points.length, lon: mean >= -180 && mean <= 180 ? mean : normalizeLon(mean) };
}

/** Local east/north metric projection around a reference point. */
export class LocalProjection {
  readonly ref: LatLon;
  /** Metres per degree of longitude and of latitude around the reference point. */
  readonly kx: number;
  readonly ky: number;

  constructor(ref: LatLon) {
    this.ref = ref;
    this.ky = D2R * EARTH_RADIUS_M;
    this.kx = D2R * EARTH_RADIUS_M * Math.cos(toRad(ref.lat));
  }

  toXY(p: LatLon): XY {
    return { x: normalizeLon(p.lon - this.ref.lon) * this.kx, y: (p.lat - this.ref.lat) * this.ky };
  }

  toLatLon(x: number, y: number): LatLon {
    return { lat: this.ref.lat + y / this.ky, lon: normalizeLon(this.ref.lon + x / this.kx) };
  }

  /**
   * The distance on the sphere (`pointSegmentM`) from a projected point to a projected segment –
   * their longitudes as the projection has them (from the reference's, unwrapped).
   */
  pointSegmentM(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
    const { lat } = this.ref;
    return pointSegmentM(lat + py / this.ky, px / this.kx, lat + ay / this.ky, ax / this.kx, lat + by / this.ky, bx / this.kx);
  }

  /**
   * The distance on the sphere between two projected segments that do not cross: the nearest of
   * each one's ends to the other.
   */
  segmentsM(p1: XY, p2: XY, q1: XY, q2: XY): number {
    return Math.min(
      this.pointSegmentM(p1.x, p1.y, q1.x, q1.y, q2.x, q2.y),
      this.pointSegmentM(p2.x, p2.y, q1.x, q1.y, q2.x, q2.y),
      this.pointSegmentM(q1.x, q1.y, p1.x, p1.y, p2.x, p2.y),
      this.pointSegmentM(q2.x, q2.y, p1.x, p1.y, p2.x, p2.y),
    );
  }

  /**
   * The most this projection makes the distance between two points at latitudes from `minLat` to
   * `maxLat` longer or shorter than on the sphere, as a factor (at least 1): its scale east–west is
   * that of the reference's latitude everywhere. The great circle between two such points, up to
   * `reachM` long, can bulge towards the pole beyond their latitudes – by less than the square of
   * its angle times the tangent of the latitude over 2 (up to 0.2 rad: in fact under a quarter),
   * and never by more than half its angle – which is included. Infinity where that comes within
   * 0.1° of a pole.
   */
  spread(minLat: number, maxLat: number, reachM: number): number {
    const far = Math.max(Math.abs(minLat), Math.abs(maxLat));
    const near = minLat <= 0 && maxLat >= 0 ? 0 : Math.min(Math.abs(minLat), Math.abs(maxLat));
    const angle = Math.max(0, reachM) / EARTH_RADIUS_M;
    const bulge = Math.min(angle / 2, angle <= 0.2 ? (angle * angle * Math.tan(Math.min(far, 89.9) * D2R)) / 2 : Infinity);
    const top = far + bulge / D2R;
    if (!(top < 89.9)) return Infinity;
    const c0 = Math.cos(this.ref.lat * D2R);
    return Math.max(c0 / Math.cos(top * D2R), Math.cos(near * D2R) / c0, 1) * (1 + 1e-9);
  }
}

/** `m` metres times a projection's `spread` – none for none (also with a spread of Infinity). */
export function spreadOf(spread: number, m: number): number {
  return m > 0 ? spread * m : 0;
}

// ---------------------------------------------------------------------------
// Planar primitives
// ---------------------------------------------------------------------------

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export function distPointSegmentXY(p: XY, a: XY, b: XY): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len2, 0, 1);
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function orient(a: XY, b: XY, c: XY): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a: XY, b: XY, p: XY): boolean {
  return (
    Math.min(a.x, b.x) - 1e-9 <= p.x &&
    p.x <= Math.max(a.x, b.x) + 1e-9 &&
    Math.min(a.y, b.y) - 1e-9 <= p.y &&
    p.y <= Math.max(a.y, b.y) + 1e-9
  );
}

export function segmentsIntersectXY(p1: XY, p2: XY, q1: XY, q2: XY): boolean {
  const d1 = orient(q1, q2, p1);
  const d2 = orient(q1, q2, p2);
  const d3 = orient(p1, p2, q1);
  const d4 = orient(p1, p2, q2);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  const eps = 1e-9;
  if (Math.abs(d1) < eps && onSegment(q1, q2, p1)) return true;
  if (Math.abs(d2) < eps && onSegment(q1, q2, p2)) return true;
  if (Math.abs(d3) < eps && onSegment(p1, p2, q1)) return true;
  if (Math.abs(d4) < eps && onSegment(p1, p2, q2)) return true;
  return false;
}

export function distSegmentSegmentXY(p1: XY, p2: XY, q1: XY, q2: XY): number {
  if (segmentsIntersectXY(p1, p2, q1, q2)) return 0;
  return Math.min(
    distPointSegmentXY(p1, q1, q2),
    distPointSegmentXY(p2, q1, q2),
    distPointSegmentXY(q1, p1, p2),
    distPointSegmentXY(q2, p1, p2),
  );
}

/** Ray casting point-in-polygon; points on the boundary count as inside. */
export function pointInPolygonXY(p: XY, poly: XY[]): boolean {
  const n = poly.length;
  if (n < 3) return false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    if (distPointSegmentXY(p, poly[j]!, poly[i]!) < 1e-6) return true;
  }
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = poly[i]!;
    const b = poly[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export function pointInPolygon(p: LatLon, polygon: LatLon[]): boolean {
  if (polygon.length < 3) return false;
  const proj = new LocalProjection(polygon[0]!);
  return pointInPolygonXY(proj.toXY(p), polygon.map((v) => proj.toXY(v)));
}

/** The distance on the sphere from a point to a segment (`pointSegmentM`), the segment's ends the short way round from the point. */
export function distancePointToSegmentM(p: LatLon, a: LatLon, b: LatLon): number {
  return pointSegmentM(p.lat, 0, a.lat, normalizeLon(a.lon - p.lon), b.lat, normalizeLon(b.lon - p.lon));
}

export function distancePointToPolylineM(p: LatLon, line: LatLon[]): number {
  if (line.length === 0) return Infinity;
  if (line.length === 1) return haversineDistance(p, line[0]!);
  let best = Infinity;
  for (let i = 1; i < line.length; i++) best = Math.min(best, distancePointToSegmentM(p, line[i - 1]!, line[i]!));
  return best;
}

export function polygonAreaM2(polygon: LatLon[]): number {
  if (polygon.length < 3) return 0;
  const proj = new LocalProjection(polygon[0]!);
  const pts = polygon.map((p) => proj.toXY(p));
  let s = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) s += (pts[j]!.x + pts[i]!.x) * (pts[j]!.y - pts[i]!.y);
  return Math.abs(s) / 2;
}

/** True if the segment a-b crosses any edge of the polygon. */
export function segmentCrossesPolygon(a: LatLon, b: LatLon, polygon: LatLon[]): boolean {
  if (polygon.length < 3) return false;
  const proj = new LocalProjection(a);
  const pa = proj.toXY(a);
  const pb = proj.toXY(b);
  const ring = polygon.map((p) => proj.toXY(p));
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    if (segmentsIntersectXY(pa, pb, ring[j]!, ring[i]!)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Shapes (used for airspace, reservations, corridors, hazards)
// ---------------------------------------------------------------------------

export type Shape =
  | { kind: 'point'; point: LatLon; radiusM: number }
  | { kind: 'line'; line: LatLon[]; radiusM: number }
  | { kind: 'polygon'; polygon: LatLon[]; radiusM?: number };

function shapeRef(s: Shape): LatLon {
  if (s.kind === 'point') return s.point;
  if (s.kind === 'line') return s.line[0]!;
  return s.polygon[0]!;
}

function shapeSegments(s: Shape, proj: LocalProjection): [XY, XY][] {
  if (s.kind === 'point') {
    const p = proj.toXY(s.point);
    return [[p, p]];
  }
  if (s.kind === 'line') {
    const pts = s.line.map((p) => proj.toXY(p));
    if (pts.length === 1) return [[pts[0]!, pts[0]!]];
    const segs: [XY, XY][] = [];
    for (let i = 1; i < pts.length; i++) segs.push([pts[i - 1]!, pts[i]!]);
    return segs;
  }
  const ring = s.polygon.map((p) => proj.toXY(p));
  const segs: [XY, XY][] = [];
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) segs.push([ring[j]!, ring[i]!]);
  return segs;
}

function shapeVertices(s: Shape, proj: LocalProjection): XY[] {
  if (s.kind === 'point') return [proj.toXY(s.point)];
  if (s.kind === 'line') return s.line.map((p) => proj.toXY(p));
  return s.polygon.map((p) => proj.toXY(p));
}

function shapeRadius(s: Shape): number {
  return s.kind === 'polygon' ? (s.radiusM ?? 0) : s.radiusM;
}

function isValidShape(s: Shape): boolean {
  if (s.kind === 'point') return isValidLatLon(s.point);
  if (s.kind === 'line') return s.line.length >= 1 && s.line.every(isValidLatLon);
  return s.polygon.length >= 3 && s.polygon.every(isValidLatLon);
}

/** The latitudes of a shape's points, lowest and highest. */
function latRange(s: Shape): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of s.kind === 'point' ? [s.point] : s.kind === 'line' ? s.line : s.polygon) {
    if (p.lat < lo) lo = p.lat;
    if (p.lat > hi) hi = p.lat;
  }
  return [lo, hi];
}

/**
 * Minimum horizontal distance between two shapes in metres after subtracting
 * their buffer radii. Zero or negative means the shapes overlap.
 *
 * Whether they touch, cross or one holds the other is decided in a projection around `a`'s
 * first point (straight lines stay straight in it, as the edges are); otherwise the distance is
 * the sphere's between the nearest pair of edges – each pair the projection can have made farther
 * than it is (`spread`) measured on the sphere (`pointSegmentM`) – the same whichever way round
 * either shape is drawn.
 */
export function shapeDistanceM(a: Shape, b: Shape): number {
  if (!isValidShape(a) || !isValidShape(b)) return Infinity;
  const proj = new LocalProjection(shapeRef(a));
  const ra = shapeRadius(a);
  const rb = shapeRadius(b);
  let core = Infinity;
  if (a.kind === 'polygon') {
    const ring = a.polygon.map((p) => proj.toXY(p));
    if (shapeVertices(b, proj).some((v) => pointInPolygonXY(v, ring))) core = 0;
  }
  if (core > 0 && b.kind === 'polygon') {
    const ring = b.polygon.map((p) => proj.toXY(p));
    if (shapeVertices(a, proj).some((v) => pointInPolygonXY(v, ring))) core = 0;
  }
  if (core > 0) {
    const sa = shapeSegments(a, proj);
    const sb = shapeSegments(b, proj);
    // The nearest pair in the projection.
    let planar = Infinity;
    let nearest: [number, number] = [0, 0];
    for (let i = 0; i < sa.length && planar > 0; i++) {
      for (let j = 0; j < sb.length; j++) {
        const d = distSegmentSegmentXY(sa[i]![0], sa[i]![1], sb[j]![0], sb[j]![1]);
        if (d < planar) {
          planar = d;
          nearest = [i, j];
          if (d === 0) break;
        }
      }
    }
    if (planar === 0) core = 0;
    else {
      // On the sphere: that pair, then every pair the projection can have made farther than the
      // nearest so far (the nearest pair is at most `f · planar` apart on the sphere).
      const [aLo, aHi] = latRange(a);
      const [bLo, bHi] = latRange(b);
      const lo = Math.min(aLo, bLo);
      const hi = Math.max(aHi, bHi);
      const spread = proj.spread(lo, hi, proj.spread(lo, hi, 0) * planar);
      const [i0, j0] = nearest;
      core = proj.segmentsM(sa[i0]![0], sa[i0]![1], sb[j0]![0], sb[j0]![1]);
      for (let i = 0; i < sa.length; i++) {
        for (let j = 0; j < sb.length; j++) {
          if (i === i0 && j === j0) continue;
          const [p1, p2] = sa[i]!;
          const [q1, q2] = sb[j]!;
          if (!(distSegmentSegmentXY(p1, p2, q1, q2) <= spreadOf(spread, core))) continue;
          const d = proj.segmentsM(p1, p2, q1, q2);
          if (d < core) core = d;
        }
      }
    }
  }
  return core - ra - rb;
}

/**
 * `shapeDistanceM` of points (radius 0) from one shape, prepared once for testing many points:
 * the shape is projected a single time, and a point more than `beyondM` from the shape returns
 * `Infinity` (or another value above `beyondM`) after a bounding-box test – the box grown by what
 * the projection can make a distance longer than on the sphere (`spread`). The distance is the
 * sphere's, to the nearest edge (`pointSegmentM`): the nearest in the projection, and every other
 * the projection can have made farther than it is.
 *
 * Shapes with many edges (large polygons, long corridors) are indexed in bands across their
 * longer side: a point is tested against the edges of its band only – all edges a ray along the
 * band can cross, and all edges within `beyondM` of it – so the result is the same as testing
 * every edge.
 */
export function pointShapeDistance(shape: Shape, beyondM = Infinity): (p: LatLon) => number {
  if (!isValidShape(shape)) return () => Infinity;
  const proj = new LocalProjection(shapeRef(shape));
  const r = shapeRadius(shape);
  const segs = shapeSegments(shape, proj);
  const ring = shape.kind === 'polygon' ? shapeVertices(shape, proj) : null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const v of shapeVertices(shape, proj)) {
    minX = Math.min(minX, v.x);
    minY = Math.min(minY, v.y);
    maxX = Math.max(maxX, v.x);
    maxY = Math.max(maxY, v.y);
  }
  // The points that matter are within `reach` of the shape on the sphere – of its latitudes too (a
  // degree of latitude is over 110 km): the projection makes their distances from it at most
  // `spread` times longer, so those farther than `pad` in it are farther than `beyondM`.
  const reach = r + Math.max(0, beyondM) + 1;
  const [latLo, latHi] = latRange(shape);
  const dLat = reach / 110_000;
  const spread = Number.isFinite(reach) ? proj.spread(latLo - dLat, latHi + dLat, reach) : Infinity;
  const pad = spreadOf(spread, reach);
  /**
   * The spread for a point: the one above – or, with no `beyondM`, the point's own (its nearest
   * edge in the projection, `planar` from it, is at most `f · planar` from it on the sphere).
   */
  const spreadFor = (lat: number, planar: number): number => {
    if (Number.isFinite(spread) || Number.isFinite(reach)) return spread;
    const lo = Math.min(latLo, lat);
    const hi = Math.max(latHi, lat);
    return proj.spread(lo, hi, proj.spread(lo, hi, 0) * planar);
  };
  /** Each edge's distance from the point in the projection (kept for the one in hand: nothing is allocated per call). */
  const planarOf = new Float64Array(segs.length);
  /** On the sphere: the nearest edge in the projection, then every other the projection can have made farther than the nearest so far. */
  const onSphere = (px: number, py: number, edges: Iterable<number>, nearest: number, f: number): number => {
    const [a0, b0] = segs[nearest]!;
    let core = proj.pointSegmentM(px, py, a0.x, a0.y, b0.x, b0.y);
    for (const k of edges) {
      if (k === nearest || !(planarOf[k]! <= spreadOf(f, core))) continue;
      const [a, b] = segs[k]!;
      const d = proj.pointSegmentM(px, py, a.x, a.y, b.x, b.y);
      if (d < core) core = d;
    }
    return core;
  };
  const index = Number.isFinite(pad) && segs.length > 24 ? bandIndex(segs, { minX, minY, maxX, maxY }, pad) : null;
  if (!index) {
    // Called for every point of long flights: nothing is allocated per call.
    const { ref, kx, ky } = proj;
    const all = segs.map((_, k) => k);
    return (p) => {
      const qx = normalizeLon(p.lon - ref.lon) * kx;
      const qy = (p.lat - ref.lat) * ky;
      if (qx < minX - pad || qx > maxX + pad || qy < minY - pad || qy > maxY + pad) return Infinity;
      if (ring && pointInPolygonXY({ x: qx, y: qy }, ring)) return -r;
      let best = Infinity;
      let nearest = 0;
      for (let k = 0; k < segs.length; k++) {
        const [a, b] = segs[k]!;
        // As distPointSegmentXY.
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len2 = dx * dx + dy * dy;
        const t = len2 === 0 ? 0 : clamp(((qx - a.x) * dx + (qy - a.y) * dy) / len2, 0, 1);
        const d = Math.hypot(qx - (a.x + t * dx), qy - (a.y + t * dy));
        planarOf[k] = d;
        if (d < best) {
          best = d;
          nearest = k;
        }
      }
      if (!(best <= pad)) return Infinity;
      return onSphere(qx, qy, all, nearest, spreadFor(p.lat, best)) - r;
    };
  }
  // In the index's frame (x and y swapped when the shape is wider than tall: bands then run
  // north–south and the ray of the inside test goes north – the parity is the same).
  const { swap, edges, at } = index;
  const lo = edges.map(([a, b]) => Math.min(a.x, b.x));
  const hi = edges.map(([a, b]) => Math.max(a.x, b.x));
  const { ref, kx, ky } = proj;
  return (p) => {
    // Called for every point of long flights: nothing is allocated per call.
    const px = normalizeLon(p.lon - ref.lon) * kx;
    const py = (p.lat - ref.lat) * ky;
    if (px < minX - pad || px > maxX + pad || py < minY - pad || py > maxY + pad) return Infinity;
    const qx = swap ? py : px;
    const qy = swap ? px : py;
    const list = at(qy);
    let best = Infinity;
    let nearest = -1;
    for (const k of list) {
      if (lo[k]! - qx > pad || qx - hi[k]! > pad) {
        planarOf[k] = Infinity;
        continue;
      }
      const [a, b] = edges[k]!;
      // As distPointSegmentXY.
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const t = len2 === 0 ? 0 : clamp(((qx - a.x) * dx + (qy - a.y) * dy) / len2, 0, 1);
      const d = Math.hypot(qx - (a.x + t * dx), qy - (a.y + t * dy));
      planarOf[k] = d;
      if (d < best) {
        best = d;
        nearest = k;
      }
    }
    if (ring) {
      // As pointInPolygonXY: on the boundary counts as inside, then the crossing number.
      if (best < 1e-6) return -r;
      let inside = false;
      for (const k of list) {
        const [b, a] = edges[k]!;
        if (a.y > qy !== b.y > qy && qx < ((b.x - a.x) * (qy - a.y)) / (b.y - a.y) + a.x) inside = !inside;
      }
      if (inside) return -r;
    }
    if (nearest < 0 || !(best <= pad)) return Infinity;
    return onSphere(px, py, list, nearest, spread) - r;
  };
}

/** Most entries of a band index (beyond, the bands get wider). */
const BAND_ENTRIES_MAX = 2_000_000;

/**
 * Edges listed by the bands their extent across the bands (widened by `pad`) overlaps: every
 * edge that crosses a band's line, or comes within `pad` of a point, is in the point's band.
 * Bands run across the shape's longer side and are at least `pad / 2` wide, so an edge is listed
 * in a few bands only – also for long corridors with a wide buffer.
 */
function bandIndex(segs: [XY, XY][], box: { minX: number; minY: number; maxX: number; maxY: number }, pad: number): { swap: boolean; edges: [XY, XY][]; at(y: number): number[] } {
  const swap = box.maxX - box.minX > box.maxY - box.minY;
  const edges: [XY, XY][] = swap ? segs.map(([a, b]) => [{ x: a.y, y: a.x }, { x: b.y, y: b.x }]) : segs;
  const y0 = (swap ? box.minX : box.minY) - pad;
  const y1 = (swap ? box.maxX : box.maxY) + pad;
  const extent = Math.max(y1 - y0, 1e-6);
  let span = 0;
  for (const [a, b] of edges) span += Math.abs(a.y - b.y);
  // Wide enough that the entries stay bounded: (span + 2·pad·edges) / h + edges.
  const h = Math.max(extent / 1024, pad / 2, (span + 2 * pad * edges.length) / BAND_ENTRIES_MAX, 1e-6);
  const n = Math.max(1, Math.min(1024, Math.ceil(extent / h)));
  const bands: number[][] = Array.from({ length: n }, () => []);
  const band = (y: number) => Math.min(n - 1, Math.max(0, Math.floor((y - y0) / h)));
  for (let k = 0; k < edges.length; k++) {
    const [a, b] = edges[k]!;
    const from = band(Math.min(a.y, b.y) - pad);
    const to = band(Math.max(a.y, b.y) + pad);
    for (let i = from; i <= to; i++) bands[i]!.push(k);
  }
  return { swap, edges, at: (y) => bands[band(y)]! };
}

/**
 * Whether a shape (with its radius and `padM` more) can reach into a latitude/longitude box – a
 * cheap test before checking many points against the shape; across the antimeridian too (see
 * `bboxOf`, `boxesOverlap`).
 */
export function shapeNearBox(shape: Shape, box: BBox, padM = 0): boolean {
  if (!isValidShape(shape)) return false;
  const pts = shape.kind === 'point' ? [shape.point] : shape.kind === 'line' ? shape.line : shape.polygon;
  const b = bboxOf(pts)!;
  const m = shapeRadius(shape) + Math.max(0, padM) + 1;
  const dLat = m / 111_000;
  const dLon = m / (111_000 * Math.max(0.01, Math.cos(toRad(Math.min(89, Math.max(Math.abs(b.minLat), Math.abs(b.maxLat)) + dLat)))));
  return boxesOverlap({ minLat: b.minLat - dLat, maxLat: b.maxLat + dLat, minLon: b.minLon - dLon, maxLon: b.maxLon + dLon }, box);
}

export function shapesOverlap(a: Shape, b: Shape): boolean {
  return shapeDistanceM(a, b) <= 0;
}

/** Approximates a circle as a polygon (for rendering and polygon checks). */
export function circlePolygon(center: LatLon, radiusM: number, segments = 48): LatLon[] {
  const out: LatLon[] = [];
  for (let i = 0; i < segments; i++) out.push(destinationPoint(center, (360 * i) / segments, radiusM));
  return out;
}

/**
 * Buffers a polyline into a polygon outline (miter joins, round caps).
 * Intended for display of corridors and hazard buffers. Each point of the outline is offset from
 * its point of the line in metres at that point's latitude – the outline is as far from the line
 * as checked (`pointSegmentM`) all along it, also where the line runs far north or south.
 */
export function bufferPolyline(line: LatLon[], radiusM: number, capSegments = 8): LatLon[] {
  if (line.length === 0) return [];
  if (line.length === 1) return circlePolygon(line[0]!, radiusM, capSegments * 4);
  const pts = unwrapLons(line);
  const ky = D2R * EARTH_RADIUS_M;
  // Each segment's direction in metres at its middle latitude.
  const normals: XY[] = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const dx = (b.lon - a.lon) * ky * Math.cos(((a.lat + b.lat) / 2) * D2R);
    const dy = (b.lat - a.lat) * ky;
    const len = Math.hypot(dx, dy) || 1;
    normals.push({ x: -dy / len, y: dx / len });
  }
  /** A point `x` metres east and `y` north of the line's point `i`. */
  const at = (i: number, x: number, y: number): LatLon => {
    const p = pts[i]!;
    return { lat: p.lat + y / ky, lon: normalizeLon(p.lon + x / (ky * Math.max(1e-9, Math.cos(p.lat * D2R)))) };
  };
  /** The offset (metres east and north) of each point of the line to one side. */
  const offsets: XY[] = [];
  for (let i = 0; i < pts.length; i++) {
    let nx: number;
    let ny: number;
    if (i === 0) ({ x: nx, y: ny } = normals[0]!);
    else if (i === pts.length - 1) ({ x: nx, y: ny } = normals[normals.length - 1]!);
    else {
      const n1 = normals[i - 1]!;
      const n2 = normals[i]!;
      const mx = n1.x + n2.x;
      const my = n1.y + n2.y;
      const ml = Math.hypot(mx, my) || 1;
      const cos = (n1.x * n2.x + n1.y * n2.y + 1) / 2; // cos^2 of half angle
      const scale = Math.min(2, 1 / Math.sqrt(Math.max(cos, 0.25)));
      nx = (mx / ml) * scale;
      ny = (my / ml) * scale;
    }
    offsets.push({ x: nx * radiusM, y: ny * radiusM });
  }
  const left = offsets.map((o, i) => at(i, o.x, o.y));
  const right = offsets.map((o, i) => at(i, -o.x, -o.y)).reverse();
  /** Round a point of the line, from the angle of an offset `from`, half a turn clockwise. */
  const cap = (i: number, from: XY): LatLon[] => {
    const a0 = Math.atan2(from.y, from.x);
    const res: LatLon[] = [];
    for (let k = 1; k < capSegments; k++) {
      const a = a0 - (Math.PI * k) / capSegments;
      res.push(at(i, Math.cos(a) * radiusM, Math.sin(a) * radiusM));
    }
    return res;
  };
  const last = pts.length - 1;
  const endCap = cap(last, offsets[last]!);
  const first = offsets[0]!;
  const startCap = cap(0, { x: -first.x, y: -first.y });
  return [...left, ...endCap, ...right, ...startCap];
}
