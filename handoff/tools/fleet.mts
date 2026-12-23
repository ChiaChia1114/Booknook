// Random formations in flight or holding told to pause / climb / land as SwarmService.advance does it; drones that
// fly like the simulator's (first-order velocity, hold where they switched to HOLD); latency, telemetry rate, noise,
// a member whose link is cut as the command is sent. Reports members never told, and how near any two get.
import { planSwarm, destinationPoint, newItemId, LocalProjection, type MissionPlan, type Telemetry } from '../../packages/shared/src/index.ts';
const { SwarmWays } = await import(process.env.WAYS ?? '../../apps/server/src/realtime/swarm-ways.ts');
const HOME = { lat: 47.3977, lon: 8.5456 };
const proj = new LocalProjection(HOME);
const at = (east: number, north: number) => destinationPoint(destinationPoint(HOME, 90, east), 0, north);
const RUNS = Number(process.argv[2] ?? 2000), SEED = Number(process.argv[3] ?? 1), MINSP = Number(process.argv[4] ?? 10);
let seed = SEED;
const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)]!;
interface D { id: string; p: { x: number; y: number; z: number }; v: { x: number; y: number; z: number }; mode: string; tgt: { x: number; y: number; z: number } | null; route: { i: number; x: number; y: number; z: number }[]; k: number; seq: number; total: number; holds: number[]; top: number; owed: boolean; sentAt: number | null; lost: boolean; bias: { x: number; y: number }; own: number; heldBy: string | null }
const KINDS = ['pause', 'climb', 'land'] as const;
const stats = { runs: 0, untold: 0, near: 0, slow: 0 };
const worst: any[] = [];
const times: number[] = [];
for (let run = 0; run < RUNS; run++) {
  if (process.env.ONLY && process.env.ONLY !== String(run)) continue;
  seed = SEED * 1_000_003 + run * 7919;
  const pattern = pick(['line', 'column', 'echelon', 'v', 'grid']);
  const spacingM = MINSP + pick([0, 0.5, 1, 2, 3, 5, 8, 12]) ;
  const altStepM = pick([0, 0, 2, 5, 10]);
  const n = 2 + Math.floor(rnd() * 7);
  const speed = pick([4, 6, 8, 10, 12, 15]);
  const maxAltM = pick([120, 80, 200]);
  const kind = pick([...KINDS]);
  const where = pick(['flying', 'flying', 'holding', 'arriving', 'paused']);
  const lat = pick([0.02, 0.05, 0.15, 0.4, 0.8]);
  const period = pick([0.1, 0.2, 0.5, 1]);
  const noise = pick([0, 0.05, 0.2, 0.4]);
  let cut = rnd() < 0.35 ? Math.floor(rnd() * n) : -1;
  const TAKEN = process.env.TAKEN; const taken = TAKEN ? Math.floor(rnd() * n) : -1; if (TAKEN) cut = -1;
  const base: MissionPlan = {
    home: { ...HOME, alt: 0 },
    items: [
      { id: newItemId(), type: 'takeoff', alt: 40 },
      { id: newItemId(), type: 'waypoint', ...at(0, 100), alt: 40 } as any,
      { id: newItemId(), type: 'waypoint', ...at(0, 600), alt: 40 } as any,
      { id: newItemId(), type: 'waypoint', ...at(200, 700), alt: 40 } as any,
      { id: newItemId(), type: 'rtl' },
    ],
    rallyPoints: [], geofence: null, defaultSpeed: speed, defaultAlt: 40,
  };
  const members = Array.from({ length: n }, (_, i) => ({ id: `D${i + 1}`, name: `D${i + 1}`, position: at((i - (n - 1) / 2) * 20, 0) }));
  let r: any;
  try { r = planSwarm(base, members, { mode: 'formation', pattern: pattern as any, spacingM, altStepM, syncWaypoints: true, syncLanding: true, maxAltM }); } catch { continue; }
  const ways = new SwarmWays(HOME);
  let now = 1_000_000;
  const onward = (id: string, v: any, timing: any): string | null => (SwarmWays.prototype.nearerOnward.toString().slice(0, 40).includes('droneId') ? (ways as any).nearerOnward(id, timing, undefined, now) : (ways as any).nearerOnward(v, timing));
  const start = pick([50, 150, 300, 420, 470]);
  const togo = 5 + rnd() * 35;
  const ds: D[] = r.members.map((m: any) => {
    const holds = m.syncPoints.filter((i: number) => m.plan.items[i]?.type === 'loiter');
    ways.add(m.droneId, m.droneId, m.plan, holds, m.returnAltM);
    const route = m.plan.items.map((it: any, i: number) => ({ it, i })).filter((x: any) => x.it.lat !== undefined && (x.it.type === 'waypoint' || x.it.type === 'loiter')).map((x: any) => ({ i: x.i, ...proj.toXY(x.it), z: x.it.alt }));
    const h1 = route.find((x: any) => x.i === holds[1])!, h2 = route.find((x: any) => x.i === holds[2])!;
    const L = Math.hypot(h2.x - h1.x, h2.y - h1.y);
    const on = where === 'holding' ? 0 : where === 'arriving' ? L - togo + (rnd() - 0.5) * 2 : start + (rnd() - 0.5) * 2;
    const f = Math.min(1, on / L);
    let own = speed;
    m.plan.items.forEach((it: any, i: number) => { if (i <= holds[2] && it.speed && it.type === 'speed') own = it.speed; });
    const seq = where === 'holding' ? holds[1] : holds[2];
    ways.progress(m.droneId, seq, m.plan.items.length);
    const moving = where !== 'holding';
    const dir = { x: (h2.x - h1.x) / L, y: (h2.y - h1.y) / L };
    const x = rnd() * 0;
    return { id: m.droneId, p: { x: h1.x + (h2.x - h1.x) * f + x, y: h1.y + (h2.y - h1.y) * f, z: h1.z }, own, v: moving ? { x: dir.x * own, y: dir.y * own, z: 0 } : { x: 0, y: 0, z: 0 }, mode: 'MISSION', tgt: moving ? h2 : h1, route, k: 0, seq, total: m.plan.items.length, holds, top: m.returnAltM, owed: false, sentAt: null, lost: false, bias: { x: (rnd() - 0.5) * noise, y: (rnd() - 0.5) * noise }, heldBy: null };
  });
  // What the plan has them at (the least distance of any two as they fly it from here).
  let planned = Infinity;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) planned = Math.min(planned, Math.hypot(ds[i]!.p.x - ds[j]!.p.x, ds[i]!.p.y - ds[j]!.p.y, ds[i]!.p.z - ds[j]!.p.z));
  // … as they hold at the next hold, and at their return altitudes.
  if (kind === 'climb') for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) planned = Math.min(planned, Math.hypot(ds[i]!.p.x - ds[j]!.p.x, ds[i]!.p.y - ds[j]!.p.y, ds[i]!.top - ds[j]!.top));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const a = ds[i]!, b = ds[j]!;
    for (const k of [1, 2]) { const p = a.route.find((x) => x.i === a.holds[k])!, q = b.route.find((x) => x.i === b.holds[k])!; planned = Math.min(planned, Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z)); if (kind === 'climb') planned = Math.min(planned, Math.hypot(p.x - q.x, p.y - q.y, a.top - b.top)); }
  }
  const q: { at: number; f: () => void }[] = [];
  for (const d of ds) (d as any).zb = process.env.ALTN ? (rnd() - 0.5) * 0.4 : 0;
  const later = (s: number, f: () => void) => { q.push({ at: now + s * 1000, f }); };
  const said = (d: D) => { if (d.lost) return; const e = { x: d.p.x + d.bias.x + (rnd() - 0.5) * noise * 0.3, y: d.p.y + d.bias.y + (rnd() - 0.5) * noise * 0.3 }; const ll = proj.toLatLon(e.x, e.y);
    const t: Telemetry = { t: now, lat: ll.lat, lon: ll.lon, altMsl: d.p.z + 100, altRel: d.p.z + (process.env.ALTN ? (d as any).zb + (rnd() - 0.5) * noise * 0.6 : 0), heading: (Math.atan2(d.v.x, d.v.y) * 180) / Math.PI, groundSpeed: Math.hypot(d.v.x, d.v.y), climbRate: d.v.z, roll: 0, pitch: 0, yaw: 0, battery: {} as any, gps: {} as any, mode: d.mode as any, armed: true, inAir: d.p.z > 0.3 };
    const made = now; later(lat / 2, () => { last.set(d.id, { t, made }); ways.heard(d.id, t, now, made + 5); }); };
  const last = new Map<string, { t: Telemetry; made: number }>();
  const setMode = (d: D, m: string, tgt?: any) => { if (d.mode === m && m !== 'GUIDED') return; d.mode = m; if (m === 'HOLD') d.tgt = { ...d.p }; else if (tgt) d.tgt = tgt; };
  let min = Infinity, minAt = '';
  const dt = 0.05;
  const fly = (d: D) => {
    let des = { x: 0, y: 0, z: 0 };
    const to = (t: { x: number; y: number; z: number }) => { const dx = t.x - d.p.x, dy = t.y - d.p.y, h = Math.hypot(dx, dy); const v = Math.min(d.own, h * 0.6); return { x: h > 0 ? (dx / h) * v : 0, y: h > 0 ? (dy / h) * v : 0, z: Math.max(-2, Math.min(3, t.z - d.p.z)) }; };
    if (d.mode === 'LAND') des = { x: 0, y: 0, z: d.p.z > 10 ? -2.5 : -0.8 };
    else if (d.tgt) des = to(d.tgt);
    if (d.mode === 'GUIDED' && d.tgt && Math.hypot(d.tgt.x - d.p.x, d.tgt.y - d.p.y) < 1.5 && Math.abs(d.tgt.z - d.p.z) < 0.5) { setMode(d, 'HOLD'); des = { x: 0, y: 0, z: 0 }; }
    const k = dt / 0.8;
    d.v.x += (des.x - d.v.x) * k; d.v.y += (des.y - d.v.y) * k; d.v.z += (des.z - d.v.z) * (dt / 0.5);
    d.p.x += d.v.x * dt; d.p.y += d.v.y * dt; d.p.z = Math.max(0, d.p.z + d.v.z * dt);
  };
  let tick = 0;
  let t0 = Infinity;
  const settled = () => ds.every((d) => d.lost || (!d.owed && (kind === 'pause' ? Math.hypot(d.v.x, d.v.y) < 0.1 : kind === 'land' ? d.p.z < 0.3 : Math.abs(d.p.z - d.top) < 1.5 && Math.hypot(d.v.x, d.v.y) < 0.1)));
  const lead = where === 'paused' ? 6 + rnd() * 6 : 1.6;
  let done = 0;
  const begun = now;
  if (process.env.ONLY && process.env.ONLY !== String(run)) continue;
  if (process.env.TRACE === String(run)) for (const d of ds) console.log(`  ${d.id} at (${d.p.x.toFixed(1)}, ${d.p.y.toFixed(1)}, ${d.p.z.toFixed(1)}) to (${d.tgt!.x.toFixed(1)}, ${d.tgt!.y.toFixed(1)}, ${d.tgt!.z.toFixed(1)}) return alt ${d.top}`);
  const phase = ds.map(() => rnd() * period);
  for (;;) {
    const s = (now - begun) / 1000;
    ds.forEach((d, i) => { if (Math.floor((s + phase[i]!) / period) !== Math.floor((s - dt + phase[i]!) / period) || tick === 0) said(d); });
    for (let i = 0; i < q.length; ) { if (q[i]!.at <= now) { q.splice(i, 1)[0]!.f(); i = 0; } else i++; }
    if (where === 'paused' && s >= 1.6 && s < 1.6 + dt) for (const d of ds) setMode(d, 'HOLD');
    if (t0 === Infinity && s >= lead) {
      t0 = now;
      for (const d of ds) { if (ds[taken] === d) { setMode(d, TAKEN === 'rtl' ? 'RTL' : TAKEN === 'manual' ? 'POSCTL' : 'HOLD', TAKEN === 'rtl' ? { x: 0, y: 0, z: 40 } : { ...d.p }); if (TAKEN === 'manual') d.tgt = { ...d.p }; continue; } if (kind === 'pause' && (where === 'paused' || where === 'holding')) continue; d.owed = true; if (kind === 'climb') ways.owes(d.id, true); }
      if (cut >= 0) { ds[cut]!.lost = true; const id = ds[cut]!.id; later(0.5 + rnd() * 9, () => ways.linkLost(id)); }
    }
    if (t0 !== Infinity && tick % 4 === 0) {
      for (const d of ds) {
        if (!d.owed || d.lost || !last.has(d.id)) continue;
        const l = last.get(d.id)!;
        // A pause is no more needed once it holds at its hold.
        if (kind === 'pause' && Math.hypot(d.p.x - d.route.find((x) => x.i === d.seq)!.x, d.p.y - d.route.find((x) => x.i === d.seq)!.y) < 2.5) { d.owed = false; d.sentAt = now; continue; }
        const timing = { ageMs: now - l.made, rttMs: lat * 1000 };
        const vol = ways.volume(d.id, kind, timing)!;
        const by = ways.blockerOf(vol, undefined, now);
        d.heldBy = by?.id ?? null;
        const on = by ? onward(d.id, vol, timing) : null;
        if (process.env.PAIR && process.env.TRACE === String(run) && (!by || on)) { const w = ways as any; const [x, y] = process.env.PAIR.split(','); if (x === d.id) { const b = w.bodies.get(d.id), o = w.bodies.get(y); console.log('   pair', x, y, JSON.stringify({ apart: Math.hypot(b.fix.p.x - o.fix.p.x, b.fix.p.y - o.fix.p.y), colS: w.column(b), colO: w.column(o), owes: o.owesClimb, to: w.upOrDown(b, vol), beside: w.besideColumn(b, vol, w.upOrDown(b, vol), o), planned: w.plannedApart(b, o), oMode: o.fix.mode, oAnchor: o.anchor, oSent: o.sent?.kind })); } }
        if (process.env.TRACE === String(run) && (!by || on) && !ways.stopping?.(d.id)) console.log(`  ${((now - t0) / 1000).toFixed(1)}s ${d.id} told ${by && kind !== 'pause' && !process.env.OLDADV ? 'to stop' : kind} at (${d.p.x.toFixed(1)}, ${d.p.y.toFixed(1)}, ${d.p.z.toFixed(1)}) v ${Math.hypot(d.v.x, d.v.y).toFixed(1)}${by ? ` although ${by.name}: nearer to ${on}` : ''}`);
        const first = process.env.STOPFIRST && by && !on && kind !== 'pause' && d.mode === 'MISSION' && Math.hypot(d.v.x, d.v.y) > 1 && !ways.blockerOf(ways.volume(d.id, 'pause', timing)!, undefined, now);
        if (by && !on && !first) continue;
        if (first && process.env.TRACE === String(run) && !ways.stopping(d.id)) console.log(`  ${((now - t0) / 1000).toFixed(1)}s ${d.id} stops first at (${d.p.x.toFixed(1)}, ${d.p.y.toFixed(1)}, ${d.p.z.toFixed(1)})`);
        // Flying on is worse: a climb or a landing not clear yet waits, but the drone stops now (see SwarmService.advance).
        if (by && kind !== 'pause' && !process.env.OLDADV) {
          if (ways.stopping(d.id)) continue;
          const stop = ways.volume(d.id, 'pause', timing)!;
          if (!process.env.STOPFIRST && ways.blockerOf(stop, undefined, now) && !onward(d.id, stop, timing)) continue;
          const tk = ways.sent(d.id, 'pause', stop.all, undefined, now);
          later(lat / 2, () => { if (d.lost) return; setMode(d, 'HOLD'); later(lat / 2, () => ways.answered(d.id, tk, true, now)); });
          continue;
        }
        d.owed = false; d.sentAt = now;
        if (kind === 'climb') ways.owes(d.id, false);
        const token = ways.sent(d.id, kind, vol.all, kind === 'climb' ? { lat: l.t.lat, lon: l.t.lon, alt: d.top } : undefined, now);
        const xy = proj.toXY(l.t);
        later(lat / 2, () => { if (d.lost) return; if (kind === 'pause') setMode(d, 'HOLD'); else if (kind === 'land') setMode(d, 'LAND'); else setMode(d, 'GUIDED', { ...xy, z: d.top }); later(lat / 2, () => ways.answered(d.id, token, true, now)); });
      }
    }
    for (const d of ds) { fly(d); if (t0 !== Infinity && !d.lost && d.mode === 'MISSION') (d as any).on = ((d as any).on ?? 0) + Math.hypot(d.v.x, d.v.y) * dt; }
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) { const a = ds[i]!, b = ds[j]!; if (a.p.z < 0.5 || b.p.z < 0.5) continue; const x = Math.hypot(a.p.x - b.p.x, a.p.y - b.p.y, a.p.z - b.p.z); if (x < min) { min = x; minAt = `${a.id}(${a.p.x.toFixed(1)}, ${a.p.y.toFixed(1)}, ${a.p.z.toFixed(1)} ${a.mode})-${b.id}(${b.p.x.toFixed(1)}, ${b.p.y.toFixed(1)}, ${b.p.z.toFixed(1)} ${b.mode})@${((now - (t0 === Infinity ? now : t0)) / 1000).toFixed(1)}s`; } }
    now += dt * 1000; tick++;
    if (t0 !== Infinity && settled()) { if (++done > 40) break; } else done = 0;
    if (now - begun > 400_000) break;
  }
  stats.runs++;
  const untold = ds.filter((d) => d.owed && !d.lost);
  const floor = Math.min(10, planned) - 1 - noise; if (taken >= 0) { const G = ((globalThis as any).G ??= []); G.push(min / Math.min(10, planned)); }
  const T = Math.max(...ds.filter((d) => d.sentAt !== null && !d.lost).map((d) => (d.sentAt! - t0) / 1000), 0);
  const desc = `#${run} ${pattern} n${n} sp${spacingM} step${altStepM} cap${maxAltM} v${speed} ${kind} ${where} lat${lat} per${period} noise${noise} cut${cut < 0 ? '-' : ds[cut]!.id} planned ${planned.toFixed(1)}`;
  if (cut < 0) { times.push(T); if (where === 'flying') ((globalThis as any).ON ??= []).push(Math.max(...ds.map((d) => (d as any).on ?? 0))); }
  if (cut < 0 && process.env.SLOW && T > Number(process.env.SLOW)) worst.push(['SLOW', T.toFixed(1), desc, ds.map((d) => `${d.id} ${d.sentAt === null ? '-' : ((d.sentAt - t0) / 1000).toFixed(0)}`).join(' ')]);
  if (untold.length && process.env.TRACE === String(run)) for (const d of untold) { const w = ways as any; const b = w.bodies.get(d.id); const o = d.heldBy ? w.bodies.get(d.heldBy) : null; console.log('  untold', d.id, JSON.stringify({ mode: d.mode, p: d.p, top: d.top, col: w.column(b), level: b.fix.level, anchor: b.anchor, by: d.heldBy, oCol: o && w.column(o), oHolding: o && w.holding(o.id), oOwes: o?.owesClimb, oTop: o?.returnAlt, oFix: o?.fix, planned: o && w.plannedApart(b, o) })); }
  if (untold.length) { stats.untold++; if (cut < 0 || process.env.V) worst.push(['UNTOLD', desc, untold.map((d) => `${d.id} by ${d.heldBy}`).join(' ')]); }
  if (min < floor) { stats.near++; worst.push(['NEAR', min.toFixed(2), minAt, desc]); }
}
times.sort((a, b) => a - b);
{ const G = ((globalThis as any).G ?? []).sort((a: number, b: number) => a - b); if (G.length) console.log('nearest / planned: p5', G[Math.floor(G.length * 0.05)].toFixed(2), 'p25', G[Math.floor(G.length * 0.25)].toFixed(2), 'median', G[G.length >> 1].toFixed(2), 'under 0.5:', G.filter((x: number) => x < 0.5).length); }
console.log(stats, 'told by (s, none cut): median', times[times.length >> 1]?.toFixed(1), 'p95', times[Math.floor(times.length * 0.95)]?.toFixed(1), 'max', times.at(-1)?.toFixed(1));
{ const G = ((globalThis as any).ON ?? []).sort((a: number, b: number) => a - b); if (G.length) console.log('flew on before it stopped (m, the last of each fleet in flight): median', G[G.length >> 1].toFixed(0), 'p90', G[Math.floor(G.length * 0.9)].toFixed(0), 'p95', G[Math.floor(G.length * 0.95)].toFixed(0), 'max', G.at(-1).toFixed(0)); }
const lim = Number(process.env.SHOW ?? 25);
for (const w of worst.sort((a, b) => (a[0] === b[0] ? Number(a[1]) - Number(b[1]) : a[0] < b[0] ? -1 : 1)).slice(0, lim)) console.log(w.join(' | '));
