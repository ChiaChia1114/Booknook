import { describe, expect, it } from 'vitest';
import { capsulesDistance, p3Distance, p3Lerp, pathCapsules, pathLength, segmentDistance3, splitPath, type Capsule, type P3 } from '../src/clearance';

/** Seeded random numbers (the same cases every run). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Closest distance of two segments by dense sampling and local refinement (reference). */
function bruteSegments(p1: P3, q1: P3, p2: P3, q2: P3): number {
  const n = 120;
  let best = Infinity;
  let bi = 0;
  let bj = 0;
  for (let i = 0; i <= n; i++) {
    const a = p3Lerp(p1, q1, i / n);
    for (let j = 0; j <= n; j++) {
      const d = p3Distance(a, p3Lerp(p2, q2, j / n));
      if (d < best) {
        best = d;
        bi = i;
        bj = j;
      }
    }
  }
  // Refine around the best sample pair (as parameters of the two segments from here on).
  let lo1 = Math.max(0, (bi - 1) / n);
  let hi1 = Math.min(1, (bi + 1) / n);
  let lo2 = Math.max(0, (bj - 1) / n);
  let hi2 = Math.min(1, (bj + 1) / n);
  bi /= n;
  bj /= n;
  for (let k = 0; k < 40; k++) {
    for (let i = 0; i <= 20; i++) {
      const s = lo1 + ((hi1 - lo1) * i) / 20;
      for (let j = 0; j <= 20; j++) {
        const t = lo2 + ((hi2 - lo2) * j) / 20;
        const d = p3Distance(p3Lerp(p1, q1, s), p3Lerp(p2, q2, t));
        if (d < best) {
          best = d;
          bi = s;
          bj = t;
        }
      }
    }
    const w1 = (hi1 - lo1) / 4;
    const w2 = (hi2 - lo2) / 4;
    lo1 = Math.max(0, bi - w1);
    hi1 = Math.min(1, bi + w1);
    lo2 = Math.max(0, bj - w2);
    hi2 = Math.min(1, bj + w2);
  }
  return best;
}

describe('clearance geometry', () => {
  it('segment distances match a sampled reference (crossing, parallel, collinear, degenerate)', () => {
    const r = rng(7);
    const pt = (scale = 100): P3 => ({ x: (r() - 0.5) * scale, y: (r() - 0.5) * scale, z: (r() - 0.5) * scale });
    for (let k = 0; k < 400; k++) {
      const p1 = pt();
      const q1 = k % 7 === 0 ? { ...p1 } : pt();
      const p2 = pt();
      // Parallel and collinear cases every few rounds.
      const q2 = k % 5 === 0 ? { x: p2.x + (q1.x - p1.x) * 0.7, y: p2.y + (q1.y - p1.y) * 0.7, z: p2.z + (q1.z - p1.z) * 0.7 } : k % 11 === 0 ? { ...p2 } : pt();
      const exact = segmentDistance3(p1, q1, p2, q2);
      expect(Math.abs(exact - bruteSegments(p1, q1, p2, q2))).toBeLessThan(1e-6 * 200);
    }
    // Collinear, overlapping and disjoint.
    const o: P3 = { x: 0, y: 0, z: 0 };
    expect(segmentDistance3(o, { x: 10, y: 0, z: 0 }, { x: 5, y: 0, z: 0 }, { x: 20, y: 0, z: 0 })).toBeCloseTo(0, 9);
    expect(segmentDistance3(o, { x: 10, y: 0, z: 0 }, { x: 13, y: 0, z: 0 }, { x: 20, y: 0, z: 0 })).toBeCloseTo(3, 9);
    // Crossing at different heights: the vertical gap.
    expect(segmentDistance3({ x: -10, y: 0, z: 50 }, { x: 10, y: 0, z: 50 }, { x: 0, y: -10, z: 55 }, { x: 0, y: 10, z: 55 })).toBeCloseTo(5, 9);
  });

  it('capsule sets: surfaces apart, touching is 0, early answer below a bound, boxes far apart', () => {
    const column = (x: number, y: number, z0: number, z1: number, r = 1): Capsule => ({ a: { x, y, z: z0 }, b: { x, y, z: z1 }, r });
    const track: Capsule[] = pathCapsules(
      [
        { x: -100, y: 0, z: 50 },
        { x: 0, y: 0, z: 50 },
        { x: 0, y: 100, z: 50 },
      ],
      1,
    );
    // A climb column 20 m beside the track: 18 m between the surfaces.
    expect(capsulesDistance([column(-50, 20, 50, 80)], track)).toBeCloseTo(18, 9);
    // On the track: they touch.
    expect(capsulesDistance([column(-50, 0, 50, 80)], track)).toBe(0);
    // Below 10 m: answered at the first pair that is.
    expect(capsulesDistance([column(-50, 5, 50, 80)], track, 10)).toBeLessThan(10);
    // Far apart: at least the bound.
    expect(capsulesDistance([column(5000, 5000, 50, 80)], track, 10)).toBeGreaterThanOrEqual(10);
    expect(capsulesDistance([], track)).toBe(Infinity);
    // The exact least distance over many pairs.
    const r = rng(3);
    for (let k = 0; k < 50; k++) {
      const a: Capsule[] = Array.from({ length: 4 }, () => ({ a: { x: r() * 200, y: r() * 200, z: r() * 80 }, b: { x: r() * 200, y: r() * 200, z: r() * 80 }, r: r() * 3 }));
      const b: Capsule[] = Array.from({ length: 5 }, () => ({ a: { x: r() * 200, y: r() * 200, z: r() * 80 }, b: { x: r() * 200, y: r() * 200, z: r() * 80 }, r: r() * 3 }));
      let ref = Infinity;
      for (const x of a) for (const y of b) ref = Math.min(ref, Math.max(0, segmentDistance3(x.a, x.b, y.a, y.b) - x.r - y.r));
      expect(capsulesDistance(a, b)).toBeCloseTo(ref, 9);
    }
  });

  it('answers whether a set comes below a bound as the least distance does, measuring only the pairs whose boxes are nearer', () => {
    const r = rng(11);
    const capsule = (spread: number): Capsule => ({ a: { x: r() * spread, y: r() * spread, z: r() * 40 }, b: { x: r() * spread, y: r() * spread, z: r() * 40 }, r: r() * 2 });
    let below = 0;
    for (let k = 0; k < 400; k++) {
      const spread = [30, 100, 400][k % 3]!;
      const a = Array.from({ length: 1 + (k % 7) }, () => capsule(spread));
      const b = Array.from({ length: 1 + (k % 13) }, () => capsule(spread));
      const least = capsulesDistance(a, b);
      for (const bound of [0, 2, 10, 25]) {
        const asked = capsulesDistance(a, b, bound);
        expect(asked < bound, `case ${k}, bound ${bound}: ${asked} vs ${least}`).toBe(least < bound);
        // Below it: a distance there is (not less than the least).
        if (asked < bound) expect(asked).toBeGreaterThanOrEqual(least - 1e-9);
        if (least < bound) below++;
      }
    }
    expect(below).toBeGreaterThan(200);
  });

  it('measures a list added to since it was last measured with what was added', () => {
    const near: Capsule = { a: { x: 0, y: 3, z: 0 }, b: { x: 0, y: 3, z: 0 }, r: 0 };
    const way: Capsule[] = pathCapsules([{ x: 0, y: 50, z: 0 }, { x: 0, y: 100, z: 0 }], 0);
    expect(capsulesDistance([near], way)).toBeCloseTo(47, 9);
    expect(capsulesDistance([near], way, 10)).toBeGreaterThanOrEqual(10);
    way.push({ a: { x: 0, y: 0, z: 0 }, b: { x: 0, y: 0, z: 0 }, r: 0 });
    expect(capsulesDistance([near], way)).toBeCloseTo(3, 9);
    expect(capsulesDistance([near], way, 10)).toBeLessThan(10);
  });

  it('paths split at a distance along them', () => {
    const path: P3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 10, y: 0, z: 0 },
      { x: 10, y: 10, z: 0 },
    ];
    expect(pathLength(path)).toBe(20);
    const { before, after } = splitPath(path, 15);
    expect(before[before.length - 1]).toEqual({ x: 10, y: 5, z: 0 });
    expect(after).toEqual([
      { x: 10, y: 5, z: 0 },
      { x: 10, y: 10, z: 0 },
    ]);
    expect(pathLength(before)).toBeCloseTo(15, 9);
    // Past the end: all of it before, its end after.
    expect(splitPath(path, 50)).toEqual({ before: path, after: [{ x: 10, y: 10, z: 0 }] });
    expect(splitPath(path, 0).after[0]).toEqual({ x: 0, y: 0, z: 0 });
  });
});
