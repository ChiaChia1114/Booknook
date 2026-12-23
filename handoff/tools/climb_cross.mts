// "Return all" with one or two members moved up out of another's way (they are above, not where their rank has them), positions off by some noise.
import { planSwarm, destinationPoint, newItemId, LocalProjection, type MissionPlan, type Telemetry } from '../../packages/shared/src/index.ts';
const { SwarmWays } = await import(process.env.WAYS ?? '../../apps/server/src/realtime/swarm-ways.ts');
const HOME = { lat: 47.3977, lon: 8.5456 };
const proj = new LocalProjection(HOME);
const at = (east: number, north: number) => destinationPoint(destinationPoint(HOME, 90, east), 0, north);
const TIMING = { ageMs: 100, rttMs: 10 };
let seed = Number(process.argv[2] ?? 1);
const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)]!;
const base: MissionPlan = { home: { ...HOME, alt: 0 }, items: [
  { id: newItemId(), type: 'takeoff', alt: 30 }, { id: newItemId(), type: 'waypoint', ...at(0, 100), alt: 30 } as any,
  { id: newItemId(), type: 'waypoint', ...at(0, 400), alt: 30 } as any, { id: newItemId(), type: 'rtl' } ], rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 30 };
const tel = (t: number, p: { x: number; y: number }, mode: string, alt: number): Telemetry => ({ t, ...proj.toLatLon(p.x, p.y), altMsl: alt + 10, altRel: alt, heading: 0, groundSpeed: 0, climbRate: 0, roll: 0, pitch: 0, yaw: 0, battery: {} as any, gps: {} as any, mode: mode as any, armed: true, inAir: true });
let tried = 0, dead = 0, nearN = 0; const by = new Map<string, number>(); const shown: string[] = [];
const LANDTOO = process.env.KIND ?? 'climb';
for (let run = 0; run < Number(process.argv[3] ?? 4000); run++) {
  const pattern = pick(['line', 'column', 'echelon', 'v', 'grid']); const spacingM = pick([5, 7, 8, 9, 10, 10.5, 11, 12, 15]); const altStepM = pick([0, 0, 2, 5, 10]); const n = 2 + Math.floor(rnd() * 6);
  const noise = pick([0, 0.05, 0.2, 0.4]); const raisedN = pick([0, 1, 1, 2]);
  const members = Array.from({ length: n }, (_, i) => ({ id: `D${i + 1}`, name: `D${i + 1}`, position: at((i - (n - 1) / 2) * 20, 0) }));
  let r: any; try { r = planSwarm(base, members, { mode: 'formation', pattern: pattern as any, spacingM, altStepM, syncWaypoints: true, syncLanding: true, maxAltM: pick([120, 80]) }); } catch { continue; }
  const ways = new SwarmWays(HOME); let now = 1_000_000;
  const ds = r.members.map((m: any) => { const holds = m.syncPoints.filter((i: number) => m.plan.items[i]?.type === 'loiter'); ways.add(m.droneId, m.droneId, m.plan, holds, m.returnAltM); const it = m.plan.items[holds[1]!]!; ways.progress(m.droneId, holds[2]!, m.plan.items.length); const xy = proj.toXY(it);
    return { id: m.droneId, x: xy.x + (rnd() - 0.5) * noise, y: xy.y + (rnd() - 0.5) * noise, z: it.alt, top: m.returnAltM, up: false }; });
  const wob = () => (rnd() - 0.5) * 0.3 * noise;
  const hear = () => { for (let k = 0; k < 6; k++, now += 800) for (const d of ds) ways.heard(d.id, tel(now, { x: d.x + wob(), y: d.y + wob() }, d.up ? 'GUIDED' : 'HOLD', d.z), now); };
  hear();
  for (let k = 0; k < raisedN; k++) { const d = pick(ds) as any; const z = Math.min(115, d.z + pick([12, 15, 20, 25, 40])); const vol = ways.volume(d.id, 'climb', TIMING, 0, { alt: z })!; if (process.env.TELEPORT || !ways.blockerOf(vol, undefined, now)) { d.z = z; hear(); } }
  for (const d of ds) ways.owes(d.id, LANDTOO === 'climb'); tried++;
  let least = Infinity; let quiet = 0;
  while (ds.some((d: any) => !d.up) && quiet < 6) {
    const sent: any[] = [];
    for (const d of ds) { if (d.up) continue; const vol = ways.volume(d.id, LANDTOO, TIMING)!; if (ways.blockerOf(vol, undefined, now)) continue; ways.owes(d.id, false); const g = proj.toLatLon(d.x, d.y); const tk = ways.sent(d.id, LANDTOO, vol.all, { ...g, alt: d.top }, now); ways.answered(d.id, tk, true, now + 50); sent.push(d); }
    quiet = sent.length ? 0 : quiet + 1;
    for (const d of sent) for (const o of ds) if (o !== d) { const h = Math.hypot(d.x - o.x, d.y - o.y); const lo = Math.min(d.z, d.top), hi = Math.max(d.z, d.top); least = Math.min(least, Math.hypot(h, Math.max(0, lo - o.z, o.z - hi))); }
    for (const d of sent) { d.up = true; d.z = LANDTOO === 'climb' ? d.top : 0; }
    hear();
  }
  const stuck = ds.filter((d: any) => !d.up);
  if (stuck.length) { dead++; const k = `sp${spacingM} raised${raisedN} noise${noise}`; by.set(k, (by.get(k) ?? 0) + 1); if (shown.length < 6) shown.push(`${pattern} n${n} sp${spacingM} step${altStepM} noise${noise}: ` + ds.map((d: any) => `${d.id}(${d.x.toFixed(1)},${d.y.toFixed(1)},${d.z}${d.up ? ' up' : '->' + d.top + ' by ' + ways.blocker(ways.volume(d.id, 'climb', TIMING)!, undefined, now)})`).join(' ')); }
}
console.log({ tried, dead }); for (const [k, v] of [...by].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(v, k); for (const s of shown) console.log(s);
