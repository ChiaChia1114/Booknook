/**
 * Geodesy and planar geometry helpers.
 *
 * Long-range values (distance, bearing, destination) use spherical formulas.
 * Shape-vs-shape checks (airspace conflicts, geofences, corridors) take the
 * edges of shapes as straight in latitude and longitude, each the short way
 * round between its own ends (`unwrapLon`), and decide what touches or contains
 * what in a local equirectangular projection (which keeps straight lines
 * straight), a shape with its copies 360° apart (`copyShifts`);
 * the distance between two shapes is the sphere's, between the nearest points –
 * the projection only finds which pairs of edges can be the nearest
 * (`LocalProjection.spread`). A polygon whose edges go round a pole holds the
 * cap between them and that pole (`turnsRoundPole`). Distances are accurate
 * up to 500 km and 85° of latitude (`pointSegmentM`); not within 1° of a pole.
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
 * The points with their longitudes as the edges between them go – as `LocalProjection.toXYs`, and
 * so every check, takes a shape: each the short way round from the one before (`unwrapLon`; the
 * first from `ref`, by default as it is). An edge goes the same way whichever end it is drawn
 * from; a line across the antimeridian goes on east past 180° (or west past -180°), not back round
 * the world; and a shape going on round a pole more than half way from its first point goes on
 * past 180° from it. For boxes and flat maps, where longitudes 360° apart are the same place;
 * points already so stay as they are.
 */
export function unwrapLons<T extends LatLon>(points: readonly T[], ref: number | undefined = points[0]?.lon): T[] {
  if (ref === undefined) return [];
  let prev = ref;
  return points.map((p) => {
    const lon = unwrapLon(p.lon, prev);
    prev = lon;
    return lon === p.lon ? p : { ...p, lon };
  });
}

/**
 * A longitude taken the short way round from `ref`: within 180° of it. Exactly 180° from it, the
 * way by the side whose middle is from -90° up to 90° – from either end, the same way.
 */
export function unwrapLon(lon: number, ref: number): number {
  const d = lon - ref;
  if (d > -180 && d < 180) return lon;
  const n = normalizeLon(d);
  if (n !== -180) return ref + n;
  const west = normalizeLon(ref - 90);
  return west >= -90 && west < 90 ? ref - 180 : ref + 180;
}

/**
 * Most degrees of longitude a shape's points may span, each the short way round from the one
 * before (`lonSpan`): twice round a pole (or the world) – a drone's volume or a zone goes round at
 * most once; more is refused (every check compares a shape with the others at each place 360°
 * apart along it).
 */
export const MAX_LON_SPAN = 720;

/** Why `what` – a shape whose points span `span`° of longitude (`lonSpan`) – is refused: over `MAX_LON_SPAN`. */
export function spanRefusal(what: string, span: number): string {
  return `${what} goes round a pole (or the world) more than twice: its points span ${Math.round(span)}° of longitude, each the short way round from the one before (at most ${MAX_LON_SPAN}°)`;
}

/**
 * The degrees of longitude a shape's points span, each the short way round from the one before
 * (`unwrapLons`): over 360° only for one going on round a pole (or the world) more than once.
 */
export function lonSpan(points: readonly LatLon[]): number {
  if (points.length === 0) return 0;
  let prev = points[0]!.lon;
  let lo = prev;
  let hi = prev;
  for (const p of points) {
    prev = unwrapLon(p.lon, prev);
    if (prev < lo) lo = prev;
    if (prev > hi) hi = prev;
  }
  return hi - lo;
}

/**
 * How many times a polygon's edges – each the short way round between its ends (`unwrapLons`),
 * the last back to its first – go round a pole: 0 for one that holds no pole. One that does is the
 * cap between its edges and that pole (`poleOf`, `LocalProjection.ringXYs`).
 */
export function turnsRoundPole(polygon: readonly LatLon[]): number {
  if (polygon.length < 3) return 0;
  let lon = polygon[0]!.lon;
  for (let i = 1; i < polygon.length; i++) lon = unwrapLon(polygon[i]!.lon, lon);
  return Math.round((unwrapLon(polygon[0]!.lon, lon) - polygon[0]!.lon) / 360);
}

/** The pole a polygon going round one holds (`turnsRoundPole`): the one on the side of the equator its points are, on average (the south one for the equator itself). */
export function poleOf(polygon: readonly LatLon[]): -90 | 90 {
  let sum = 0;
  for (const p of polygon) sum += p.lat;
  return sum > 0 ? 90 : -90;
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
 * The box of points – their longitudes as a shape's edges go, each the short way round from the
 * one before (`unwrapLons`), as every check takes a shape: the box of one across the antimeridian
 * is across it (its east past 180°, see `normalBox`), not the rest of the world; that of one going
 * on round a pole more than half way holds all of it. A polygon's (`closed`) with its last edge,
 * back to its first point: one going round a pole spans every longitude.
 */
export function bboxOf(points: readonly LatLon[], closed = false): BBox | null {
  if (points.length === 0) return null;
  let prev = points[0]!.lon;
  let minLat = Infinity;
  let minLon = Infinity;
  let maxLat = -Infinity;
  let maxLon = -Infinity;
  const n = points.length + (closed && points.length > 2 ? 1 : 0);
  for (let i = 0; i < n; i++) {
    const p = points[i % points.length]!;
    const lon = unwrapLon(p.lon, prev);
    prev = lon;
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }
  // A polygon going round a pole – back to its first point a turn or more on – holds the cap
  // between its edges and that pole (`turnsRoundPole`): its box reaches the pole.
  if (n > points.length && Math.round((prev - points[0]!.lon) / 360) !== 0) {
    if (poleOf(points) < 0) minLat = -90;
    else maxLat = 90;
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

/** The mean of the points – their longitudes each the short way round from the one before (`unwrapLons`): the middle of a shape across the antimeridian is on it, not on the other side of the Earth. */
export function centroidOf(points: readonly LatLon[]): LatLon | null {
  if (points.length === 0) return null;
  let prev = points[0]!.lon;
  let lat = 0;
  let lon = 0;
  for (const p of points) {
    lat += p.lat;
    prev = unwrapLon(p.lon, prev);
    lon += prev;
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

  /**
   * A shape's points in the projection as its edges go – each the short way round from the one
   * before (`unwrapLons`), the first from the reference's (`x`): a shape going on more than half
   * way round a pole (or the world) from the reference goes on past 180° from it, where the same
   * places come again a `turn` apart (see `copyShifts`).
   */
  toXYs(points: readonly LatLon[]): XY[] {
    const { ref, kx, ky } = this;
    let prev = ref.lon;
    return points.map((p) => {
      prev = unwrapLon(p.lon, prev);
      return { x: (prev - ref.lon) * kx, y: (p.lat - ref.lat) * ky };
    });
  }

  /**
   * A polygon's ring in the projection (`toXYs`) – for one going round a pole (`turnsRoundPole`),
   * closed round that pole from its point nearest the pole: on to that point as many turns on, to
   * the pole there, along the pole as many turns back and to the point again. What the ring holds is
   * then the polygon (the cap round that pole), whatever point its list starts at: no edge comes
   * nearer the pole than that point (each is straight in latitude and longitude), so the edges added
   * lie in the cap – and no point outside it is nearer to them than to the polygon's own.
   */
  ringXYs(polygon: readonly LatLon[]): XY[] {
    return this.roundPole(this.toXYs(polygon), polygon);
  }

  /**
   * `ring` – a polygon's points as `toXYs` gives them – closed round the pole the polygon goes round
   * (as it is for one going round none; see `ringXYs`), in place: it then starts at the point
   * nearest that pole (the first of those as near), the points before it on after the last, as many
   * turns on.
   */
  roundPole(ring: XY[], polygon: readonly LatLon[]): XY[] {
    const turns = turnsRoundPole(polygon);
    if (turns === 0 || ring.length < 3) return ring;
    const south = poleOf(polygon) < 0;
    let m = 0;
    for (let i = 1; i < ring.length; i++) if (south ? ring[i]!.y < ring[m]!.y : ring[i]!.y > ring[m]!.y) m = i;
    const shift = turns * this.turn;
    for (const p of ring.splice(0, m)) ring.push({ x: p.x + shift, y: p.y });
    const { x, y } = ring[0]!;
    const back = x + shift;
    const pole = ((south ? -90 : 90) - this.ref.lat) * this.ky;
    ring.push({ x: back, y }, { x: back, y: pole }, { x, y: pole });
    return ring;
  }

  /** Where a longitude is east of the reference in the projection, the short way round from it (as the first point of `toXYs`). */
  x(lon: number): number {
    return (unwrapLon(lon, this.ref.lon) - this.ref.lon) * this.kx;
  }

  /** 360° of longitude in the projection: the same places come again this far east and west. */
  get turn(): number {
    return 360 * this.kx;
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

/**
 * The shifts east, whole turns of the Earth (`turn`: 360° of longitude in a projection), that take
 * what spans `x0` to `x1` there within `reach` of what spans `minX` to `maxX` – the same places 360°
 * of longitude apart: the nearest points of two shapes are at most 180° apart (half a turn – a
 * larger `reach` is taken as that), so one of these has them at their distance. None shifted
 * (0) first when it is one of them; none at all when none is within reach.
 */
export function copyShifts(x0: number, x1: number, minX: number, maxX: number, reach: number, turn: number): number[] {
  if (!(turn > 0)) return [0];
  // A little more than half a turn: a copy exactly half a turn away is one of them.
  const r = Math.min(Math.max(0, reach), turn / 2 + turn * 1e-9);
  const k0 = Math.ceil((minX - r - x1) / turn);
  const k1 = Math.floor((maxX + r - x0) / turn);
  const out: number[] = k0 <= 0 && k1 >= 0 ? [0] : [];
  for (let k = k0; k <= k1; k++) if (k !== 0) out.push(k * turn);
  return out;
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

/**
 * Whether a point is in a polygon (on its boundary counts) – its edges each the short way round
 * between their ends, as the checks take a shape (`toXYs`): the point at each place 360° of
 * longitude apart within the polygon's (one going on round a pole comes back there).
 */
export function pointInPolygon(p: LatLon, polygon: LatLon[]): boolean {
  if (polygon.length < 3) return false;
  const proj = new LocalProjection(polygon[0]!);
  const ring = proj.ringXYs(polygon);
  const [lo, hi] = xRange(ring);
  const point = { x: 0, y: (p.lat - proj.ref.lat) * proj.ky };
  const x = proj.x(p.lon);
  for (let k = Math.ceil((lo - 1e-6 - x) / proj.turn); x + k * proj.turn <= hi + 1e-6; k++) {
    point.x = x + k * proj.turn;
    if (pointInPolygonXY(point, ring)) return true;
  }
  return false;
}

/** The distance on the sphere from a point to a segment (`pointSegmentM`), the segment the short way round between its ends – its start the short way round from the point. */
export function distancePointToSegmentM(p: LatLon, a: LatLon, b: LatLon): number {
  const aLon = normalizeLon(a.lon - p.lon);
  return pointSegmentM(p.lat, 0, a.lat, aLon, b.lat, unwrapLon(b.lon - p.lon, aLon));
}

export function distancePointToPolylineM(p: LatLon, line: LatLon[]): number {
  if (line.length === 0) return Infinity;
  if (line.length === 1) return haversineDistance(p, line[0]!);
  let best = Infinity;
  for (let i = 1; i < line.length; i++) best = Math.min(best, distancePointToSegmentM(p, line[i - 1]!, line[i]!));
  return best;
}

/**
 * The area of a polygon on the sphere, its edges each the short way round between their ends
 * (latitude and longitude changing in step along each, as the checks take them) – for one going
 * round a pole (`turnsRoundPole`), the cap between its edges and that pole.
 */
export function polygonAreaM2(polygon: LatLon[]): number {
  if (polygon.length < 3) return 0;
  // Along each edge, ∫ sin φ dλ (φ in step with λ: Δλ · sin of the middle · sinc of half the
  // change), and ∫ dλ: R² ∫ (1 ± sin φ) dλ round the ring is what lies between it and a pole.
  let sines = 0;
  let turned = 0;
  let lon = polygon[0]!.lon;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]!;
    const b = polygon[(i + 1) % polygon.length]!;
    const next = unwrapLon(b.lon, lon);
    const dLon = (next - lon) * D2R;
    lon = next;
    const half = ((b.lat - a.lat) * D2R) / 2;
    sines += dLon * Math.sin(((a.lat + b.lat) * D2R) / 2) * (half === 0 ? 1 : Math.sin(half) / half);
    turned += dLon;
  }
  const turns = Math.round(turned / (2 * Math.PI));
  const steradians = turns === 0 ? sines : poleOf(polygon) < 0 ? turned + sines : turned - sines;
  return Math.abs(steradians) * EARTH_RADIUS_M * EARTH_RADIUS_M;
}

/**
 * True if the segment a-b crosses any edge of the polygon – each the short way round between its
 * ends (`toXYs`), the last back to its first (as many turns on for one going round a pole: only
 * its own edges, not those `ringXYs` adds in it), the segment at each place 360° of longitude apart
 * within the polygon's.
 */
export function segmentCrossesPolygon(a: LatLon, b: LatLon, polygon: LatLon[]): boolean {
  if (polygon.length < 3) return false;
  const proj = new LocalProjection(a);
  const [pa, pb] = proj.toXYs([a, b]) as [XY, XY];
  const { turn } = proj;
  const ring = proj.toXYs(polygon);
  ring.push({ x: ring[0]!.x + turnsRoundPole(polygon) * turn, y: ring[0]!.y });
  const [lo, hi] = xRange(ring);
  for (const dx of copyShifts(Math.min(pa.x, pb.x), Math.max(pa.x, pb.x), lo, hi, 0, turn)) {
    const qa = { x: pa.x + dx, y: pa.y };
    const qb = { x: pb.x + dx, y: pb.y };
    for (let i = 1; i < ring.length; i++) {
      if (segmentsIntersectXY(qa, qb, ring[i - 1]!, ring[i]!)) return true;
    }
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

/** The edges of a shape of `kind` through its projected vertices (a point's: one of no length; a polygon's: back to the first). */
function segmentsOf(kind: Shape['kind'], v: readonly XY[]): [XY, XY][] {
  if (v.length === 1) return [[v[0]!, v[0]!]];
  const segs: [XY, XY][] = [];
  if (kind === 'polygon') for (let i = 0, j = v.length - 1; i < v.length; j = i++) segs.push([v[j]!, v[i]!]);
  else for (let i = 1; i < v.length; i++) segs.push([v[i - 1]!, v[i]!]);
  return segs;
}

/** A shape's vertices in a projection, as its edges go (`toXYs`) – a polygon's ring closed round the pole it goes round, if it goes round one (`ringXYs`). */
function shapeVertices(s: Shape, proj: LocalProjection): XY[] {
  return s.kind === 'polygon' ? proj.ringXYs(s.polygon) : proj.toXYs(s.kind === 'point' ? [s.point] : s.line);
}

/** The lowest and highest `x` of points. */
function xRange(v: readonly XY[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of v) {
    if (p.x < lo) lo = p.x;
    if (p.x > hi) hi = p.x;
  }
  return [lo, hi];
}

/** Points moved `dx` east (themselves for none). */
const shifted = (v: XY[], dx: number): XY[] => (dx === 0 ? v : v.map((p) => ({ x: p.x + dx, y: p.y })));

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
 * Each edge goes the short way round between its ends (`toXYs`). Whether they touch, cross or one
 * holds the other is decided in a projection around `a`'s first point (straight lines stay
 * straight in it, as the edges are), with `b` at each place 360° of longitude apart its nearest
 * points to `a` can be at (`copyShifts`: a shape going on round a pole comes back there);
 * otherwise the distance is the sphere's between the nearest pair of edges – each pair the
 * projection can have made farther than it is (`spread`) measured on the sphere (`pointSegmentM`)
 * – the same whichever way round either shape is drawn.
 */
export function shapeDistanceM(a: Shape, b: Shape): number {
  if (!isValidShape(a) || !isValidShape(b)) return Infinity;
  const proj = new LocalProjection(shapeRef(a));
  const ra = shapeRadius(a);
  const rb = shapeRadius(b);
  const va = shapeVertices(a, proj);
  const vb = shapeVertices(b, proj);
  const [ax0, ax1] = xRange(va);
  const [bx0, bx1] = xRange(vb);
  const copies = copyShifts(bx0, bx1, ax0, ax1, Infinity, proj.turn).map((dx) => shifted(vb, dx));
  let core = Infinity;
  if (a.kind === 'polygon' && copies.some((c) => c.some((v) => pointInPolygonXY(v, va)))) core = 0;
  if (core > 0 && b.kind === 'polygon' && copies.some((c) => va.some((v) => pointInPolygonXY(v, c)))) core = 0;
  if (core > 0) {
    const sa = segmentsOf(a.kind, va);
    const sb = copies.flatMap((c) => segmentsOf(b.kind, c));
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
 * the projection can make a distance longer than on the sphere (`spread`). A point is tested at
 * each place 360° of longitude apart within that of the shape's box (`copyShifts`: a shape going
 * on round a pole comes back there). The distance is the sphere's, to the nearest edge
 * (`pointSegmentM`): the nearest in the projection, and every other the projection can have made
 * farther than it is.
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
  const vertices = shapeVertices(shape, proj);
  const segs = segmentsOf(shape.kind, vertices);
  const ring = shape.kind === 'polygon' ? vertices : null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const v of vertices) {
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
  const { ref, ky, turn } = proj;
  // The places of a point 360° apart that can be nearest to the shape: within `pad` of its box –
  // and half a turn (the nearest points of the shape and the point are at most 180° apart).
  const across = Math.min(pad, turn / 2 + turn * 1e-9);
  /** The point at each such place: the nearest it comes (`one` at a place: Infinity beyond `pad`). */
  const nearest = (one: (px: number, py: number, lat: number) => number) => (p: LatLon) => {
    const py = (p.lat - ref.lat) * ky;
    if (py < minY - pad || py > maxY + pad) return Infinity;
    const px = proj.x(p.lon);
    const k1 = Math.floor((maxX + across - px) / turn);
    let best = Infinity;
    for (let k = Math.ceil((minX - across - px) / turn); k <= k1; k++) {
      const d = one(px + k * turn, py, p.lat);
      if (d < best) best = d;
    }
    return best;
  };
  const index = Number.isFinite(pad) && segs.length > 24 ? bandIndex(segs, { minX, minY, maxX, maxY }, pad) : null;
  if (!index) {
    // Called for every point of long flights: nothing is allocated per call.
    const all = segs.map((_, k) => k);
    const point = { x: 0, y: 0 };
    return nearest((qx, qy, lat) => {
      if (qx < minX - pad || qx > maxX + pad) return Infinity;
      if (ring) {
        point.x = qx;
        point.y = qy;
        if (pointInPolygonXY(point, ring)) return -r;
      }
      let best = Infinity;
      let nearestEdge = 0;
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
          nearestEdge = k;
        }
      }
      if (!(best <= pad)) return Infinity;
      return onSphere(qx, qy, all, nearestEdge, spreadFor(lat, best)) - r;
    });
  }
  // In the index's frame (x and y swapped when the shape is wider than tall: bands then run
  // north–south and the ray of the inside test goes north – the parity is the same).
  const { swap, edges, at } = index;
  const lo = edges.map(([a, b]) => Math.min(a.x, b.x));
  const hi = edges.map(([a, b]) => Math.max(a.x, b.x));
  // Called for every point of long flights: nothing is allocated per call.
  return nearest((px, py) => {
    if (px < minX - pad || px > maxX + pad) return Infinity;
    const qx = swap ? py : px;
    const qy = swap ? px : py;
    const list = at(qy);
    let best = Infinity;
    let nearestEdge = -1;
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
        nearestEdge = k;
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
    if (nearestEdge < 0 || !(best <= pad)) return Infinity;
    return onSphere(px, py, list, nearestEdge, spread) - r;
  });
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
 * cheap test before checking many points against the shape; across the antimeridian and round a
 * pole too (see `bboxOf`, `boxesOverlap`).
 */
export function shapeNearBox(shape: Shape, box: BBox, padM = 0): boolean {
  if (!isValidShape(shape)) return false;
  const pts = shape.kind === 'point' ? [shape.point] : shape.kind === 'line' ? shape.line : shape.polygon;
  const b = bboxOf(pts, shape.kind === 'polygon')!;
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
