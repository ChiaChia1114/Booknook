// Property: "Return all" – every member of a holding formation gets its climb (none waits for good).
import { planSwarm, destinationPoint, newItemId, type MissionPlan, type Telemetry, SWARM_MIN_SEPARATION_M } from '../../packages/shared/src/index.ts';
const { SwarmWays } = await import(process.env.WAYS ?? '../../apps/server/src/realtime/swarm-ways.ts');
const HOME = { lat: 47.3977, lon: 8.5456 };
const at = (east: number, north: number) => destinationPoint(destinationPoint(HOME, 90, east), 0, north);
const TIMING = { ageMs: 100, rttMs: 10 };
const base: MissionPlan = {
  home: { ...HOME, alt: 0 },
  items: [
    { id: newItemId(), type: 'takeoff', alt: 30 },
    { id: newItemId(), type: 'waypoint', ...at(0, 100), alt: 30 } as any,
    { id: newItemId(), type: 'waypoint', ...at(0, 400), alt: 30 } as any,
    { id: newItemId(), type: 'rtl' },
  ],
  rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 30,
};
const tel = (t: number, p: { lat: number; lon: number }, mode: string, alt: number, gs = 0): Telemetry => ({
  t, lat: p.lat, lon: p.lon, altMsl: alt + 10, altRel: alt, heading: 0, groundSpeed: gs, climbRate: 0, roll: 0, pitch: 0, yaw: 0,
  battery: {} as any, gps: {} as any, mode: mode as any, armed: true, inAir: true,
});
let tried = 0, dead = 0, unsafe = 0;
const deadBy = new Map<string, number>();
const spacings = (process.argv[2] ?? '10,10.5,11,12,13,14,15,20').split(',').map(Number);
const steps = (process.argv[3] ?? '0,2,5,10').split(',').map(Number);
const caps = (process.argv[4] ?? '120,80').split(',').map(Number);
for (const mode of ['paused', 'atHold'] as const)
for (const pattern of ['line', 'column', 'echelon', 'v', 'grid'] as const)
for (const spacingM of spacings)
for (const altStepM of steps)
for (const maxAltM of caps)
for (let n = 2; n <= 12; n++) {
  // Take-off spots: the formation itself, 20 m apart in a line.
  const members = Array.from({ length: n }, (_, i) => ({ id: `D${i + 1}`, name: `D${i + 1}`, position: at((i - (n - 1) / 2) * 20, 0) }));
  let r;
  try { r = planSwarm(base, members, { mode: 'formation', pattern, spacingM, altStepM, syncWaypoints: true, syncLanding: true, maxAltM }); } catch { continue; }
  const ways = new SwarmWays(HOME);
  let now = 1_000_000;
  const pos = new Map<string, { lat: number; lon: number; alt: number }>();
  for (const m of r.members) {
    const holds = m.syncPoints.filter((i) => m.plan.items[i]?.type === 'loiter');
    ways.add(m.droneId, m.droneId, m.plan, holds, m.returnAltM);
    // The hold at the first waypoint.
    const idx = holds[1]!;
    const it = m.plan.items[idx]!;
    ways.progress(m.droneId, mode === 'atHold' ? idx : holds[2]!, m.plan.items.length);
    pos.set(m.droneId, { lat: it.lat!, lon: it.lon!, alt: it.alt! });
  }
  const up = new Set<string>();
  const hear = () => { for (let k = 0; k < 6; k++, now += 200) for (const m of r.members) { const p = pos.get(m.droneId)!; ways.heard(m.droneId, tel(now, p, up.has(m.droneId) ? 'GUIDED' : mode === 'atHold' ? 'MISSION' : 'HOLD', p.alt), now); } };
  hear();
  for (const m of r.members) ways.owes(m.droneId, true);
  tried++;
  for (;;) {
    const sent: string[] = [];
    for (const m of r.members) {
      if (up.has(m.droneId)) continue;
      const vol = ways.volume(m.droneId, 'climb', TIMING);
      if (ways.blockerOf(vol, undefined, now)) continue;
      const p = pos.get(m.droneId)!;
      ways.owes(m.droneId, false);
      const token = ways.sent(m.droneId, 'climb', vol.all, { ...p, alt: m.returnAltM }, now);
      ways.answered(m.droneId, token, true, now + 50);
      sent.push(m.droneId);
    }
    if (!sent.length) break;
    for (const id of sent) { up.add(id); const m = r.members.find((x) => x.droneId === id)!; pos.get(id)!.alt = m.returnAltM; }
    hear();
  }
  if (up.size < n) {
    dead++;
    const step = r.members.map((m) => m.returnAltM).sort((a, b) => a - b);
    const key = `${mode} ${pattern} spacing ${spacingM} step ${altStepM} cap ${maxAltM}`;
    deadBy.set(key, (deadBy.get(key) ?? 0) + 1);
    if (process.env.V) console.log(key, 'n', n, 'return alts', step.join('/'), 'stuck', r.members.filter((m) => !up.has(m.droneId)).map((m) => `${m.droneId}@${pos.get(m.droneId)!.alt}->${m.returnAltM} by ${ways.blocker(ways.volume(m.droneId, 'climb', TIMING), undefined, now)}`).join(', '));
  }
}
console.log({ tried, dead });
for (const [k, v] of deadBy) console.log(v, k);
