# usage, from the root of the repository: python3 handoff/tools/302-edit.py – the #302 edit, written against an earlier swarm-ways.ts
import sys
def rep(p, old, new, count=1):
    s=open(p,encoding='utf-8').read(); n=s.count(old)
    if n!=count: sys.exit(f'{p}: {n} for {old[:80]}')
    open(p,'w',encoding='utf-8').write(s.replace(old,new))
C='packages/shared/src/clearance.ts'
rep(C, """const boxOf = (c: Capsule): Box => ({
  lo: { x: Math.min(c.a.x, c.b.x) - c.r, y: Math.min(c.a.y, c.b.y) - c.r, z: Math.min(c.a.z, c.b.z) - c.r },
  hi: { x: Math.max(c.a.x, c.b.x) + c.r, y: Math.max(c.a.y, c.b.y) + c.r, z: Math.max(c.a.z, c.b.z) + c.r },
});
""", """/** Each capsule's box, kept with it (a capsule is not changed once made): the same one is in many lists – a way and the ways cut from it. */
const BOX = new WeakMap<Capsule, Box>();
const boxOf = (c: Capsule): Box => {
  const known = BOX.get(c);
  if (known) return known;
  const box = {
    lo: { x: Math.min(c.a.x, c.b.x) - c.r, y: Math.min(c.a.y, c.b.y) - c.r, z: Math.min(c.a.z, c.b.z) - c.r },
    hi: { x: Math.max(c.a.x, c.b.x) + c.r, y: Math.max(c.a.y, c.b.y) + c.r, z: Math.max(c.a.z, c.b.z) + c.r },
  };
  BOX.set(c, box);
  return box;
};
""")
W='apps/server/src/realtime/swarm-ways.ts'
rep(W, """  ahead: [Ahead | null | undefined, Ahead | null | undefined] = [undefined, undefined];
""", """  ahead: [Ahead | null | undefined, Ahead | null | undefined] = [undefined, undefined];
  /** The capsules along its route ahead (`SwarmWays.routeCapsules`) by what is known of it now. */
  routeCaps: Capsule[] | null = null;
""")
rep(W, """    this.trimmed = null;
    this.ahead = [undefined, undefined];
    this.owed = undefined;
  }""", """    this.trimmed = null;
    this.ahead = [undefined, undefined];
    this.routeCaps = null;
    this.owed = undefined;
  }""")
rep(W, """      case 'MISSION': {
        const r = this.routeAhead(b, false);
        if (r) return [...pathCapsules(trim > 0 ? splitPath(r.pts, trim).after : r.pts, LINE_R), ...r.circles];
        break;
      }""", """      case 'MISSION': {
        const r = this.routeAhead(b, false);
        if (r) return [...(trim > 0 ? this.routeFrom(b, r, trim) : this.routeCapsules(b, r)), ...r.circles];
        break;
      }""")
rep(W, """  /**
   * Its whole way (see the top), the first `trim` metres of what it flies on along left out – in
   * whole metres, rounded down (see `TRIM_STEP_M`).
   */""", """  /** The capsules along its route ahead (`r`: see `routeAhead`), made once by what is known of it now. */
  private routeCapsules(b: Body, r: Ahead): Capsule[] {
    return (b.routeCaps ??= pathCapsules(r.pts, LINE_R));
  }

  /**
   * Its route ahead (`r`) with the first `trim` metres left out: the capsules of the route from where
   * it is cut (`splitPath`) – after the first, those of `routeCapsules` (each boxed once: a way is cut
   * at many lengths, see `blocker`).
   */
  private routeFrom(b: Body, r: Ahead, trim: number): Capsule[] {
    const pts = r.pts;
    let left = trim;
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i - 1]!;
      const q = pts[i]!;
      const l = p3Distance(p, q);
      if (l >= left && l > 0) return [{ a: p3Lerp(p, q, left / l), b: q, r: LINE_R }, ...this.routeCapsules(b, r).slice(i)];
      left -= l;
    }
    const last = pts[pts.length - 1]!;
    return [{ a: last, b: last, r: LINE_R }];
  }

  /**
   * Its whole way (see the top), the first `trim` metres of what it flies on along left out – in
   * whole metres, rounded down (see `TRIM_STEP_M`).
   */""")
print('ok')
