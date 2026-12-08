/**
 * Clearance geometry of a swarm operation: where a drone may be from now on – its way – as a set of
 * capsules (segments with a radius) in local metres (x east, y north, z up), and the closest
 * distance between two such sets. The swarm controller never stops, climbs or lands a drone, or
 * sends it on, where that would bring it within `SWARM_MIN_SEPARATION_M` of where another drone of
 * the operation may still go without being told anything more (see the server's swarm controller).
 */

export interface P3 {
  x: number;
  y: number;
  z: number;
}

/** A segment `a`–`b` with radius `r` (a point when `a` and `b` coincide). */
export interface Capsule {
  a: P3;
  b: P3;
  r: number;
}

const sub = (p: P3, q: P3): P3 => ({ x: p.x - q.x, y: p.y - q.y, z: p.z - q.z });
const dot = (p: P3, q: P3) => p.x * q.x + p.y * q.y + p.z * q.z;
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

export const p3Distance = (p: P3, q: P3): number => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);

/** The point `t` (0…1) of the way from `p` to `q`. */
export const p3Lerp = (p: P3, q: P3, t: number): P3 => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t, z: p.z + (q.z - p.z) * t });

/**
 * Closest distance between the segments `p1`–`q1` and `p2`–`q2` (exact; either may be a point) –
 * Ericson, "Real-Time Collision Detection", 5.1.9.
 */
export function segmentDistance3(p1: P3, q1: P3, p2: P3, q2: P3): number {
  const d1 = sub(q1, p1);
  const d2 = sub(q2, p2);
  const r = sub(p1, p2);
  const a = dot(d1, d1);
  const e = dot(d2, d2);
  const f = dot(d2, r);
  const EPS = 1e-12;
  let s: number;
  let t: number;
  if (a <= EPS && e <= EPS) return p3Distance(p1, p2);
  if (a <= EPS) {
    s = 0;
    t = clamp01(f / e);
  } else {
    const c = dot(d1, r);
    if (e <= EPS) {
      t = 0;
      s = clamp01(-c / a);
    } else {
      const b = dot(d1, d2);
      const denom = a * e - b * b;
      s = denom > EPS * a * e ? clamp01((b * f - c * e) / denom) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp01(-c / a);
      } else if (t > 1) {
        t = 1;
        s = clamp01((b - c) / a);
      }
    }
  }
  return p3Distance(p3Lerp(p1, q1, s), p3Lerp(p2, q2, t));
}

interface Box {
  lo: P3;
  hi: P3;
}

const boxOf = (c: Capsule): Box => ({
  lo: { x: Math.min(c.a.x, c.b.x) - c.r, y: Math.min(c.a.y, c.b.y) - c.r, z: Math.min(c.a.z, c.b.z) - c.r },
  hi: { x: Math.max(c.a.x, c.b.x) + c.r, y: Math.max(c.a.y, c.b.y) + c.r, z: Math.max(c.a.z, c.b.z) + c.r },
});

const boxGap = (p: Box, q: Box): number => Math.sqrt(boxGap2(p, q));

/** The square of the gap of two boxes (compared with a squared distance: no root taken for each pair). */
const boxGap2 = (p: Box, q: Box): number => {
  const gx = Math.max(0, p.lo.x - q.hi.x, q.lo.x - p.hi.x);
  const gy = Math.max(0, p.lo.y - q.hi.y, q.lo.y - p.hi.y);
  const gz = Math.max(0, p.lo.z - q.hi.z, q.lo.z - p.hi.z);
  return gx * gx + gy * gy + gz * gz;
};

const boxAll = (boxes: Box[]): Box | null => {
  if (!boxes.length) return null;
  const lo = { ...boxes[0]!.lo };
  const hi = { ...boxes[0]!.hi };
  for (const b of boxes) {
    lo.x = Math.min(lo.x, b.lo.x);
    lo.y = Math.min(lo.y, b.lo.y);
    lo.z = Math.min(lo.z, b.lo.z);
    hi.x = Math.max(hi.x, b.hi.x);
    hi.y = Math.max(hi.y, b.hi.y);
    hi.z = Math.max(hi.z, b.hi.z);
  }
  return { lo, hi };
};

/**
 * The boxes of a list of capsules, and the box round them all – kept with the list: a list is not
 * changed once made (one added to since is boxed again), and the same list is often measured again
 * (a drone's way against each command's volume).
 */
const BOXES = new WeakMap<readonly Capsule[], { each: Box[]; all: Box | null }>();
function boxesOf(cs: readonly Capsule[]): { each: Box[]; all: Box | null } {
  const known = BOXES.get(cs);
  if (known && known.each.length === cs.length) return known;
  const each = cs.map(boxOf);
  const boxes = { each, all: boxAll(each) };
  BOXES.set(cs, boxes);
  return boxes;
}

/**
 * Closest distance between two capsule sets – the surfaces' distance, 0 where they touch or
 * overlap; Infinity when either is empty. With `below`, only whether it is below that is asked: the
 * result is then some distance below it when there is one (the first pair found that is, not the
 * least), else one at least `below` (a lower bound – the boxes' gap when they are that far apart as
 * a whole – or Infinity); pairs whose boxes are at least `below` apart are not measured. Without it,
 * the least.
 */
export function capsulesDistance(a: readonly Capsule[], b: readonly Capsule[], below = -Infinity): number {
  if (!a.length || !b.length) return Infinity;
  const { each: ba, all: ua } = boxesOf(a);
  const { each: bb, all: ub } = boxesOf(b);
  // Far apart as a whole: the gap of their boxes is a lower bound (all that is asked when it is not below `below`).
  const whole = boxGap(ua!, ub!);
  if (whole > 0 && whole >= below && below > -Infinity) return whole;
  // Measured: the pairs whose boxes are nearer than the least distance found so far (and than
  // `below`, when only that is asked) – only those can be nearer still.
  const cap = below > -Infinity ? Math.max(0, below) ** 2 : Infinity;
  const near: number[] = [];
  for (let j = 0; j < b.length; j++) if (boxGap2(bb[j]!, ua!) < cap) near.push(j);
  let best = Infinity;
  let bound = cap;
  for (let i = 0; i < a.length; i++) {
    const ca = a[i]!;
    const box = ba[i]!;
    if (boxGap2(box, ub!) >= bound) continue;
    for (const j of near) {
      if (boxGap2(box, bb[j]!) >= bound) continue;
      const cb = b[j]!;
      const d = Math.max(0, segmentDistance3(ca.a, ca.b, cb.a, cb.b) - ca.r - cb.r);
      if (d < best) {
        best = d;
        if (best < below) return best;
        bound = Math.min(cap, best * best);
      }
    }
  }
  return best;
}

/** Capsules along a path of points (one for a single point). */
export function pathCapsules(points: readonly P3[], r: number): Capsule[] {
  if (points.length === 1) return [{ a: points[0]!, b: points[0]!, r }];
  const out: Capsule[] = [];
  for (let i = 1; i < points.length; i++) out.push({ a: points[i - 1]!, b: points[i]!, r });
  return out;
}

/** Length of a path (m). */
export function pathLength(points: readonly P3[]): number {
  let l = 0;
  for (let i = 1; i < points.length; i++) l += p3Distance(points[i - 1]!, points[i]!);
  return l;
}

/**
 * Splits a path `length` metres along it: the part before (from its start to that point) and the
 * part after (from that point to its end). Past its end, all of it is before and its end is after.
 */
export function splitPath(points: readonly P3[], length: number): { before: P3[]; after: P3[] } {
  if (!points.length) return { before: [], after: [] };
  let left = Math.max(0, length);
  const before: P3[] = [points[0]!];
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1]!;
    const q = points[i]!;
    const l = p3Distance(p, q);
    if (l >= left && l > 0) {
      const cut = p3Lerp(p, q, left / l);
      before.push(cut);
      return { before, after: [cut, ...points.slice(i)] };
    }
    left -= l;
    before.push(q);
  }
  return { before, after: [points[points.length - 1]!] };
}
