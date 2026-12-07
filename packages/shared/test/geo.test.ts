import { describe, expect, it } from 'vitest';
import {
  bboxOf,
  boxesOverlap,
  bufferPolyline,
  centroidOf,
  circlePolygon,
  destinationPoint,
  distancePointToPolylineM,
  haversineDistance,
  initialBearing,
  LocalProjection,
  lerpLon,
  normalBox,
  pointInPolygon,
  pointSegmentM,
  pointShapeDistance,
  shapeDistanceM,
  shapeNearBox,
  type Shape,
  polygonAreaM2,
  segmentCrossesPolygon,
  shapesOverlap,
  unwrapLons,
} from '../src/geo';

const LONDON = { lat: 51.5074, lon: -0.1278 };
const PARIS = { lat: 48.8566, lon: 2.3522 };

describe('geodesy', () => {
  it('computes great-circle distance (London–Paris ≈ 343.5 km)', () => {
    expect(haversineDistance(LONDON, PARIS) / 1000).toBeCloseTo(343.5, 0);
  });

  it('computes initial bearing (London→Paris ≈ 148°)', () => {
    expect(initialBearing(LONDON, PARIS)).toBeCloseTo(148.1, 0);
  });

  it('destinationPoint is the inverse of distance/bearing', () => {
    const p = destinationPoint(LONDON, 77, 12_345);
    expect(haversineDistance(LONDON, p)).toBeCloseTo(12_345, 3);
    expect(initialBearing(LONDON, p)).toBeCloseTo(77, 3);
  });

  it('local projection round-trips', () => {
    const proj = new LocalProjection(LONDON);
    const xy = proj.toXY({ lat: 51.51, lon: -0.12 });
    const back = proj.toLatLon(xy.x, xy.y);
    expect(back.lat).toBeCloseTo(51.51, 9);
    expect(back.lon).toBeCloseTo(-0.12, 9);
    // 1 km east ≈ 1000 m in x
    const east = destinationPoint(LONDON, 90, 1000);
    expect(proj.toXY(east).x).toBeCloseTo(1000, 0);
  });
});

describe('planar geometry', () => {
  const square = [
    { lat: 0, lon: 0 },
    { lat: 0, lon: 0.01 },
    { lat: 0.01, lon: 0.01 },
    { lat: 0.01, lon: 0 },
  ];

  it('point in polygon', () => {
    expect(pointInPolygon({ lat: 0.005, lon: 0.005 }, square)).toBe(true);
    expect(pointInPolygon({ lat: 0.02, lon: 0.005 }, square)).toBe(false);
    expect(pointInPolygon({ lat: 0, lon: 0.005 }, square)).toBe(true); // boundary
  });

  it('polygon area of a ~1.11 km square', () => {
    expect(polygonAreaM2(square) / 1e6).toBeCloseTo(1.236, 2);
  });

  it('distance from point to polyline', () => {
    const line = [
      { lat: 0, lon: 0 },
      { lat: 0, lon: 0.01 },
    ];
    const p = destinationPoint({ lat: 0, lon: 0.005 }, 0, 250);
    expect(distancePointToPolylineM(p, line)).toBeCloseTo(250, 0);
  });

  it('segment crossing a polygon edge', () => {
    expect(segmentCrossesPolygon({ lat: 0.005, lon: -0.01 }, { lat: 0.005, lon: 0.005 }, square)).toBe(true);
    expect(segmentCrossesPolygon({ lat: 0.002, lon: 0.002 }, { lat: 0.008, lon: 0.008 }, square)).toBe(false);
  });

  it('shape distances: cylinders, corridors, polygons', () => {
    const c1 = { kind: 'point' as const, point: { lat: 0, lon: 0 }, radiusM: 100 };
    const c2 = { kind: 'point' as const, point: destinationPoint({ lat: 0, lon: 0 }, 90, 250), radiusM: 100 };
    expect(shapeDistanceM(c1, c2)).toBeCloseTo(50, 0);
    expect(shapesOverlap(c1, c2)).toBe(false);
    const c3 = { ...c2, radiusM: 200 };
    expect(shapesOverlap(c1, c3)).toBe(true);

    const corridor = { kind: 'line' as const, line: [{ lat: -0.01, lon: 0.02 }, { lat: 0.02, lon: 0.02 }], radiusM: 50 };
    const poly = { kind: 'polygon' as const, polygon: square };
    // corridor centreline is ~1.11 km east of the square's east edge
    expect(shapeDistanceM(corridor, poly)).toBeCloseTo(1113 - 50, -1);
    const crossing = { kind: 'line' as const, line: [{ lat: 0.005, lon: -0.01 }, { lat: 0.005, lon: 0.03 }], radiusM: 10 };
    expect(shapesOverlap(crossing, poly)).toBe(true);
    // point fully inside polygon
    expect(shapeDistanceM({ kind: 'point', point: { lat: 0.005, lon: 0.005 }, radiusM: 1 }, poly)).toBeLessThanOrEqual(0);
    // polygon inside a big circle
    expect(shapesOverlap({ kind: 'point', point: { lat: 0.005, lon: 0.005 }, radiusM: 5000 }, poly)).toBe(true);
  });

  it('circle and buffer polygons have the expected radius', () => {
    const c = circlePolygon(LONDON, 500, 36);
    expect(c).toHaveLength(36);
    for (const p of c) expect(haversineDistance(LONDON, p)).toBeCloseTo(500, 3);
    const line = [LONDON, destinationPoint(LONDON, 45, 1000), destinationPoint(LONDON, 0, 2000)];
    const buf = bufferPolyline(line, 50);
    expect(buf.length).toBeGreaterThan(6);
    for (const p of buf) {
      const d = distancePointToPolylineM(p, line);
      expect(d).toBeGreaterThan(45);
      expect(d).toBeLessThan(101);
    }
  });
});

describe('distances of many points from one shape', () => {
  const HOME_ = { lat: 47.3977, lon: 8.5456 };
  // A star-shaped (concave) polygon of 600 vertices, a long winding corridor and a circle.
  const star = circlePolygon(HOME_, 3000, 600).map((p, i) => (i % 2 ? destinationPoint(HOME_, (i * 360) / 600, 1500 + (i % 7) * 120) : p));
  const winding = Array.from({ length: 400 }, (_, i) => destinationPoint(destinationPoint(HOME_, 90, i * 20 - 4000), 0, Math.sin(i / 9) * 600));
  const shapes: Shape[] = [
    { kind: 'polygon', polygon: star },
    { kind: 'line', line: winding, radiusM: 40 },
    // Wider than tall, with a buffer wide for its height: bands run north–south.
    { kind: 'line', line: winding, radiusM: 400 },
    { kind: 'point', point: HOME_, radiusM: 250 },
    { kind: 'polygon', polygon: star.slice(0, 20) },
  ];
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

  it('are those of shapeDistanceM wherever they matter (indexed in bands for shapes with many edges)', () => {
    for (const shape of shapes) {
      for (const beyond of [0, 15, 60]) {
        const fast = pointShapeDistance(shape, beyond);
        for (let k = 0; k < 4000; k++) {
          const p = destinationPoint(HOME_, rnd() * 360, rnd() * 4500);
          const exact = shapeDistanceM({ kind: 'point', point: p, radiusM: 0 }, shape);
          const d = fast(p);
          if (exact <= beyond || d <= beyond) expect(Math.abs(d - exact), `${shape.kind} ${beyond}`).toBeLessThan(0.05);
          else expect(d).toBeGreaterThan(beyond);
        }
      }
    }
  });

  it('decide inside or outside a polygon like pointInPolygon, also on its vertices and edges', () => {
    const fast = pointShapeDistance({ kind: 'polygon', polygon: star }, 0);
    for (const v of star.slice(0, 50)) expect(fast(v)).toBeLessThanOrEqual(0);
    for (let k = 0; k < 4000; k++) {
      const p = destinationPoint(HOME_, rnd() * 360, rnd() * 3500);
      expect(fast(p) <= 0, JSON.stringify(p)).toBe(pointInPolygon(p, star) || shapeDistanceM({ kind: 'point', point: p, radiusM: 0 }, { kind: 'polygon', polygon: star }) <= 0);
    }
  });

  it('say whether a shape can come near a box', () => {
    const box = { minLat: HOME_.lat - 0.01, maxLat: HOME_.lat + 0.01, minLon: HOME_.lon - 0.01, maxLon: HOME_.lon + 0.01 };
    expect(shapeNearBox({ kind: 'point', point: destinationPoint(HOME_, 0, 1500), radiusM: 400 }, box)).toBe(true);
    expect(shapeNearBox({ kind: 'point', point: destinationPoint(HOME_, 0, 5000), radiusM: 400 }, box)).toBe(false);
    expect(shapeNearBox({ kind: 'point', point: destinationPoint(HOME_, 0, 5000), radiusM: 4000 }, box)).toBe(true);
    expect(shapeNearBox({ kind: 'polygon', polygon: star }, { minLat: 10, maxLat: 11, minLon: 10, maxLon: 11 })).toBe(false);
  });
});

describe('across the antimeridian', () => {
  const box = (minLat: number, maxLat: number, minLon: number, maxLon: number) => ({ minLat, maxLat, minLon, maxLon });
  const at = (lat: number, lon: number) => box(lat, lat, lon, lon);

  it('takes longitudes the short way round from the first point (boxes, lines, means)', () => {
    expect(unwrapLons([{ lat: 0, lon: 179 }, { lat: 0, lon: -179 }]).map((p) => p.lon)).toEqual([179, 181]);
    expect(unwrapLons([{ lat: 0, lon: -179 }, { lat: 0, lon: 179 }]).map((p) => p.lon)).toEqual([-179, -181]);
    // Across 180°, from either side: a box 2° wide whose west is 179°E – not the 358° between.
    expect(bboxOf([{ lat: -15, lon: 179 }, { lat: -14, lon: -179 }])).toEqual(box(-15, -14, 179, 181));
    expect(bboxOf([{ lat: -15, lon: -179 }, { lat: -14, lon: 179 }])).toEqual(box(-15, -14, 179, 181));
    expect(bboxOf([{ lat: 1, lon: 10 }, { lat: 2, lon: 20 }])).toEqual(box(1, 2, 10, 20));
    // The middle of a shape across 180° is on it, not on the other side of the Earth.
    expect(Math.abs(centroidOf([{ lat: -10, lon: 170 }, { lat: -10, lon: -170 }, { lat: -20, lon: -170 }, { lat: -20, lon: 170 }])!.lon)).toBe(180);
    expect(centroidOf([{ lat: 0, lon: 179 }, { lat: 0, lon: -177 }])).toEqual({ lat: 0, lon: -179 });
    expect(centroidOf([{ lat: 0, lon: 10 }, { lat: 2, lon: 20 }])).toEqual({ lat: 1, lon: 15 });
    // And so is a point between two either side of it.
    expect(lerpLon(179, -179, 0.25)).toBeCloseTo(179.5, 9);
    expect(lerpLon(-179, 179, 0.25)).toBeCloseTo(-179.5, 9);
    expect(Math.abs(lerpLon(179.9, -179.9, 0.5))).toBeCloseTo(180, 9);
    expect(lerpLon(10, 20, 0.5)).toBe(15);
  });

  it('boxes overlap across 180°, past ±180° and round the world – and only there', () => {
    const across = box(-20, -10, 170, 190);
    expect(boxesOverlap(across, at(-15, 175))).toBe(true);
    expect(boxesOverlap(across, at(-15, -175))).toBe(true);
    expect(boxesOverlap(at(-15, -175), across)).toBe(true);
    expect(boxesOverlap(across, at(-15, 0))).toBe(false);
    expect(boxesOverlap(across, at(-15, 165))).toBe(false);
    expect(boxesOverlap(across, at(-15, -165))).toBe(false);
    expect(boxesOverlap(across, at(-25, 175))).toBe(false);
    // A box grown west past -180° (from a point at -179.9°) reaches 179.95°E.
    expect(boxesOverlap(box(-1, 1, -180.1, -179.8), at(0, 179.95))).toBe(true);
    expect(boxesOverlap(box(-1, 1, -180.1, -179.8), at(0, 179.85))).toBe(false);
    // A box a whole turn wide (or more, or not a number) is every longitude.
    expect(normalBox(box(0, 1, -200, 200))).toEqual(box(0, 1, -180, 180));
    expect(normalBox(box(0, 1, NaN, 5))).toEqual(box(0, 1, -180, 180));
    expect(boxesOverlap(box(0, 1, -200, 200), at(0.5, 123))).toBe(true);
    expect(boxesOverlap(box(0, 1, 100, 470), at(0.5, 20))).toBe(true);
    // A west past ±180° is taken a turn round; the box stays as wide.
    expect(normalBox(box(0, 1, -181, -179))).toEqual(box(0, 1, 179, 181));
    expect(normalBox(box(0, 1, 185, 186))).toEqual(box(0, 1, -175, -174));
    // Boxes far from 180° as they always were.
    expect(boxesOverlap(box(0, 1, 10, 20), box(0.5, 2, 19, 30))).toBe(true);
    expect(boxesOverlap(box(0, 1, 10, 20), box(0.5, 2, 21, 30))).toBe(false);
  });

  it('say whether a shape across 180°, or near it, can come near a box', () => {
    const near = (lon: number) => box(-15.01, -14.99, lon, lon + 0.01);
    // A cylinder at 179.99°E 2.1 km from a box at 179.99°W: near with a 3 km radius, not with 500 m.
    expect(shapeNearBox({ kind: 'point', point: { lat: -15, lon: 179.99 }, radiusM: 3000 }, box(-15.01, -14.99, -179.99, -179.95))).toBe(true);
    expect(shapeNearBox({ kind: 'point', point: { lat: -15, lon: 179.99 }, radiusM: 500 }, box(-15.01, -14.99, -179.99, -179.95))).toBe(false);
    // A corridor across 180° comes near boxes on its way, either side – not near ones round the world.
    const corridor: Shape = { kind: 'line', line: [{ lat: -15, lon: 179.5 }, { lat: -15, lon: -179.5 }], radiusM: 50 };
    expect(shapeNearBox(corridor, near(179.9))).toBe(true);
    expect(shapeNearBox(corridor, near(-179.7))).toBe(true);
    expect(shapeNearBox(corridor, near(0))).toBe(false);
    expect(shapeNearBox(corridor, near(179))).toBe(false);
    // And a polygon across it, the same way.
    const polygon: Shape = { kind: 'polygon', polygon: [{ lat: -10, lon: 170 }, { lat: -10, lon: -170 }, { lat: -20, lon: -170 }, { lat: -20, lon: 170 }] };
    expect(shapeNearBox(polygon, near(175))).toBe(true);
    expect(shapeNearBox(polygon, near(-175))).toBe(true);
    expect(shapeNearBox(polygon, near(0))).toBe(false);
    // Distances across 180° are those on the Earth.
    expect(shapeDistanceM(corridor, { kind: 'point', point: { lat: -15, lon: -179.99 }, radiusM: 0 })).toBeLessThan(0);
    expect(Math.abs(pointShapeDistance(polygon, 0)({ lat: -15, lon: 179.99 }))).toBe(0);
    expect(Math.abs(pointShapeDistance(polygon, 0)({ lat: -15, lon: -175 }))).toBe(0);
    expect(pointShapeDistance(polygon)({ lat: -15, lon: 0 })).toBeGreaterThan(1_000_000);
  });
});

describe('distances on the sphere', () => {
  let seed = 23;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const D2R = Math.PI / 180;
  const R = 6_371_008.8;
  const greatCircle = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => {
    const s = Math.sin(((b.lat - a.lat) * D2R) / 2) ** 2 + Math.cos(a.lat * D2R) * Math.cos(b.lat * D2R) * Math.sin(((b.lon - a.lon) * D2R) / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  };
  /** The nearest a point of the segment (straight in latitude and longitude) comes: every 1/4000th of it, then the best stretch narrowed down. */
  const nearestOnSegment = (p: { lat: number; lon: number }, a: { lat: number; lon: number }, b: { lat: number; lon: number }) => {
    const f = (t: number) => greatCircle(p, { lat: a.lat + t * (b.lat - a.lat), lon: a.lon + t * (b.lon - a.lon) });
    let best = 0;
    for (let i = 1; i <= 4000; i++) if (f(i / 4000) < f(best / 4000)) best = i;
    let lo = Math.max(0, (best - 1) / 4000);
    let hi = Math.min(1, (best + 1) / 4000);
    const g = (Math.sqrt(5) - 1) / 2;
    for (let k = 0; k < 80; k++) {
      const m1 = hi - g * (hi - lo);
      const m2 = lo + g * (hi - lo);
      if (f(m1) < f(m2)) hi = m2;
      else lo = m1;
    }
    return Math.min(f(best / 4000), f((lo + hi) / 2));
  };

  it('from a point to a segment: the nearest its points come – within a tenth of a millimetre up to 500 km away, at latitudes up to 85°', () => {
    let n = 0;
    for (let k = 0; k < 600; k++) {
      const a = { lat: (rnd() * 2 - 1) * 85, lon: rnd() * 360 - 180 };
      const b = destinationPoint(a, rnd() * 360, 50 + rnd() * 100_000);
      const t = rnd();
      const on = { lat: a.lat + t * (b.lat - a.lat), lon: a.lon + t * (normalizeLonOf(b.lon - a.lon)) };
      const p = destinationPoint(on, rnd() * 360, [100, 1000, 20_000, 200_000, 500_000][k % 5]!);
      if (Math.max(Math.abs(a.lat), Math.abs(b.lat), Math.abs(p.lat)) > 85) continue;
      // Longitudes the short way round, as a projection gives them.
      const bLon = a.lon + normalizeLonOf(b.lon - a.lon);
      const pLon = a.lon + normalizeLonOf(p.lon - a.lon);
      const truth = nearestOnSegment({ lat: p.lat, lon: pLon }, a, { lat: b.lat, lon: bLon });
      expect(Math.abs(pointSegmentM(p.lat, pLon, a.lat, a.lon, b.lat, bLon) - truth), JSON.stringify({ a, b, p })).toBeLessThan(0.0001);
      n++;
    }
    expect(n).toBeGreaterThan(400);
  });

  it('from a point to a segment: long segments, far north and south too – within a tenth of a millimetre for segments and distances up to 500 km', () => {
    // Its own numbers: the tests after this one keep theirs.
    let s = 4242;
    const r = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
    // A 490.6 km segment near 85°S 444.8 km away (round-55 review): two steps of Newton's method
    // from the projection's guess left it 3.86 mm too far.
    const p0 = { lat: -84.78542826304718, lon: -153.57756006728928 };
    const a0 = { lat: -81.82454263495704, lon: -178.94291326305168 };
    const b0 = { lat: -80.19733565412213, lon: -152.35354717946942 };
    expect(nearestOnSegment(p0, a0, b0)).toBeCloseTo(444_788.0687, 3);
    expect(Math.abs(pointSegmentM(p0.lat, p0.lon, a0.lat, a0.lon, b0.lat, b0.lon) - nearestOnSegment(p0, a0, b0))).toBeLessThan(0.0001);
    // Far away – 17 457 km, a 2 623 km segment in the south from 78.6°N: Newton's steps alone go
    // the wrong way (484 km too far); kept between the places found before and after the nearest
    // point, they find it.
    const p1 = { lat: 78.55537911120933, lon: -57.03089080263078 };
    const a1 = { lat: -80.91372966766357, lon: -80.6284810602665 };
    const b1 = { lat: -73.06892134554651, lon: 47.24800277279542 };
    expect(nearestOnSegment(p1, a1, b1)).toBeCloseTo(17_457_260.7248, 3);
    expect(Math.abs(pointSegmentM(p1.lat, p1.lon, a1.lat, a1.lon, b1.lat, b1.lon) - nearestOnSegment(p1, a1, b1))).toBeLessThan(0.0001);
    let n = 0;
    let high = 0;
    for (let k = 0; k < 700; k++) {
      // Every other one from 75° to 85° and 100 to 500 km long – where the projection's guess is farthest off.
      const far = k % 2 === 0;
      const a = { lat: (r() < 0.5 ? -1 : 1) * (far ? 75 + r() * 10 : r() * 85), lon: r() * 360 - 180 };
      const b = destinationPoint(a, r() * 360, far ? 100_000 + r() * 400_000 : 50 + r() * 500_000);
      const t = r();
      const on = { lat: a.lat + t * (b.lat - a.lat), lon: a.lon + t * normalizeLonOf(b.lon - a.lon) };
      const p = destinationPoint(on, r() * 360, [0, 1, 1000, 100_000, 300_000, 500_000][Math.floor(k / 2) % 6]!);
      if (Math.max(Math.abs(a.lat), Math.abs(b.lat), Math.abs(p.lat)) > 85) continue;
      const bLon = a.lon + normalizeLonOf(b.lon - a.lon);
      const pLon = a.lon + normalizeLonOf(p.lon - a.lon);
      const truth = nearestOnSegment({ lat: p.lat, lon: pLon }, a, { lat: b.lat, lon: bLon });
      expect(Math.abs(pointSegmentM(p.lat, pLon, a.lat, a.lon, b.lat, bLon) - truth), JSON.stringify({ a, b, p })).toBeLessThan(0.0001);
      n++;
      if (far) high++;
    }
    expect(n).toBeGreaterThan(500);
    expect(high).toBeGreaterThan(250);
  });

  it('between shapes: the same whichever way round each is drawn, and as the nearest of their points come – far north and south too', () => {
    // A 20 m corridor 50 km due north from 80°N, a 1 020 m circle 1 000 m east of its north end:
    // 30 m into each other, drawn either way (a projection around the corridor's first point made
    // it 4.7 % wider east–west there).
    const north = destinationPoint({ lat: 80, lon: 10 }, 0, 50_000);
    const circle: Shape = { kind: 'point', point: destinationPoint(north, 90, 1000), radiusM: 1020 };
    const up: Shape = { kind: 'line', line: [{ lat: 80, lon: 10 }, north], radiusM: 10 };
    const down: Shape = { kind: 'line', line: [north, { lat: 80, lon: 10 }], radiusM: 10 };
    for (const [a, b] of [[up, circle], [down, circle], [circle, up], [circle, down]] as [Shape, Shape][]) expect(shapeDistanceM(a, b)).toBeCloseTo(-30, 1);
    expect(pointShapeDistance(up, 2000)(destinationPoint(north, 90, 1000))).toBeCloseTo(990, 1);
    expect(pointShapeDistance(down, 2000)(destinationPoint(north, 90, 1000))).toBeCloseTo(990, 1);
    // Random shapes from 45° to 85°, north and south, across 180° too: as their nearest pair of
    // edges on the sphere (each pair measured), reversed or not.
    const exact = (a: Shape, b: Shape) => {
      const pts = (s: Shape) => (s.kind === 'point' ? [s.point] : s.kind === 'line' ? s.line : s.polygon);
      const segs = (s: Shape): [LatLonT, LatLonT][] => {
        const v = pts(s);
        if (v.length === 1) return [[v[0]!, v[0]!]];
        const out: [LatLonT, LatLonT][] = [];
        for (let i = 1; i < v.length; i++) out.push([v[i - 1]!, v[i]!]);
        if (s.kind === 'polygon') out.push([v[v.length - 1]!, v[0]!]);
        return out;
      };
      const ref = pts(a)[0]!.lon;
      const u = (q: LatLonT) => ({ lat: q.lat, lon: ref + normalizeLonOf(q.lon - ref) });
      let best = Infinity;
      for (const [p1, p2] of segs(a)) {
        for (const [q1, q2] of segs(b)) {
          for (const [p, [s1, s2]] of [[p1, [q1, q2]], [p2, [q1, q2]], [q1, [p1, p2]], [q2, [p1, p2]]] as [LatLonT, [LatLonT, LatLonT]][]) {
            const P = u(p);
            best = Math.min(best, pointSegmentM(P.lat, P.lon, u(s1).lat, u(s1).lon, u(s2).lat, u(s2).lon));
          }
        }
      }
      return best;
    };
    // Far from where a shape is drawn the projection is far off – drawn at 60°, a metre east–west at
    // 80° is 2.88 in it: the pair nearest in it (1 000 m apart, at 60°) is not the nearest on the
    // sphere (990 m apart at 80°, 2 851 m in it). Every pair it can have made that much too far is measured.
    const across = (lat: number, m: number) => 10 + m / (111_194.93 * Math.cos((lat * Math.PI) / 180));
    const meridian: Shape = { kind: 'line', line: [{ lat: 60, lon: 10 }, { lat: 80, lon: 10 }], radiusM: 0 };
    const beside: Shape = { kind: 'line', line: [{ lat: 60, lon: across(60, 1000) }, { lat: 60.1, lon: across(60, 1000) }, { lat: 79.9, lon: across(80, 990) }, { lat: 80, lon: across(80, 990) }], radiusM: 0 };
    expect(exact(meridian, beside)).toBeCloseTo(990, 0);
    expect(shapeDistanceM(meridian, beside)).toBeCloseTo(exact(meridian, beside), 6);
    expect(shapeDistanceM(beside, meridian)).toBeCloseTo(exact(meridian, beside), 6);
    // So from a point: 1 000 m south of an edge of a shape drawn from 60° (as far in the projection),
    // 990 m west of another (2 851 m in it).
    const hook: Shape = {
      kind: 'line',
      line: [{ lat: 60, lon: 10 }, { lat: 60, lon: 9 }, { lat: 80.5, lon: 9 }, { lat: 80 + 1000 / 111_194.93, lon: 9.97 }, { lat: 80 + 1000 / 111_194.93, lon: 10.03 }, { lat: 80.02, lon: across(80, 990) }, { lat: 79.99, lon: across(80, 990) }],
      radiusM: 0,
    };
    const at80 = { kind: 'point', point: { lat: 80, lon: 10 }, radiusM: 0 } as const;
    expect(shapeDistanceM(at80, hook)).toBeCloseTo(990, 0);
    for (const beyond of [2000, Infinity]) expect(pointShapeDistance(hook, beyond)(at80.point)).toBeCloseTo(shapeDistanceM(at80, hook), 6);
    const shapeNear = (c: LatLonT, size: number): Shape => {
      const kind = Math.floor(rnd() * 2);
      if (kind === 0) return { kind: 'point', point: destinationPoint(c, rnd() * 360, rnd() * size), radiusM: rnd() * 100 };
      const line = [destinationPoint(c, rnd() * 360, rnd() * size)];
      for (let i = 1, n = 2 + Math.floor(rnd() * 6); i < n; i++) line.push(destinationPoint(line[i - 1]!, rnd() * 360, rnd() * size));
      return { kind: 'line', line, radiusM: rnd() * 100 };
    };
    let compared = 0;
    for (let k = 0; k < 400; k++) {
      const c = { lat: (rnd() < 0.5 ? -1 : 1) * (45 + rnd() * 40), lon: k % 4 === 0 ? 179.9 : rnd() * 360 - 180 };
      const size = [2000, 20_000, 60_000][k % 3]!;
      const a = shapeNear(c, size);
      const b = shapeNear(destinationPoint(c, rnd() * 360, size), size);
      const lats = [a, b].flatMap((s) => (s.kind === 'point' ? [s.point] : s.kind === 'line' ? s.line : s.polygon)).map((p) => Math.abs(p.lat));
      if (Math.max(...lats) > 88) continue;
      const d = shapeDistanceM(a, b);
      const ra = a.kind === 'polygon' ? 0 : a.radiusM;
      const rb = b.kind === 'polygon' ? 0 : b.radiusM;
      // Apart (not crossing): as the nearest pair's ends measured on the sphere.
      if (d + ra + rb > 1e-6) expect(d + ra + rb, `${k}`).toBeCloseTo(exact(a, b), 6);
      const reversed = (s: Shape): Shape => (s.kind === 'line' ? { ...s, line: [...s.line].reverse() } : s);
      expect(shapeDistanceM(reversed(a), reversed(b)), `${k}`).toBeCloseTo(d, 6);
      expect(shapeDistanceM(b, a), `${k}`).toBeCloseTo(d, 6);
      compared++;
    }
    expect(compared).toBeGreaterThan(300);
  });

  it('points from a shape (prepared once) as from shapeDistanceM, far north and south too', () => {
    for (const centre of [{ lat: 80, lon: 10 }, { lat: -84, lon: 179.95 }, { lat: 62, lon: -45 }]) {
      const line = [centre];
      for (let i = 1; i < 60; i++) line.push(destinationPoint(line[i - 1]!, i * 37, 2000 + (i % 7) * 900));
      const polygon = Array.from({ length: 40 }, (_, i) => destinationPoint(centre, i * 9, 20_000 + (i % 2) * 8000));
      for (const shape of [{ kind: 'line', line, radiusM: 25 }, { kind: 'polygon', polygon }, { kind: 'line', line: line.slice(0, 5), radiusM: 400 }] as Shape[]) {
        for (const beyond of [0, 60]) {
          const fast = pointShapeDistance(shape, beyond);
          for (let k = 0; k < 800; k++) {
            const p = destinationPoint(centre, rnd() * 360, rnd() * 60_000);
            const want = shapeDistanceM({ kind: 'point', point: p, radiusM: 0 }, shape);
            const got = fast(p);
            if (want <= beyond || got <= beyond) expect(Math.abs(got - want), `${shape.kind} ${JSON.stringify(p)}`).toBeLessThan(1e-6);
            else expect(got).toBeGreaterThan(beyond);
          }
        }
      }
    }
  });

  it('the outline of a corridor is as far from its line as checked all along it', () => {
    const line = [{ lat: 80, lon: 10 }, destinationPoint({ lat: 80, lon: 10 }, 0, 50_000), destinationPoint(destinationPoint({ lat: 80, lon: 10 }, 0, 50_000), 60, 30_000)];
    const outline = bufferPolyline(line, 100);
    const shape: Shape = { kind: 'line', line, radiusM: 0 };
    // The points of the outline beside the line (not those rounding its ends or its corner).
    let beside = 0;
    for (const p of outline) {
      const d = shapeDistanceM({ kind: 'point', point: p, radiusM: 0 }, shape);
      expect(d).toBeGreaterThan(99);
      if (d < 101) beside++;
    }
    expect(beside).toBeGreaterThan(outline.length / 2);
  });
});

type LatLonT = { lat: number; lon: number };
function normalizeLonOf(d: number): number {
  return ((((d + 180) % 360) + 360) % 360) - 180;
}
