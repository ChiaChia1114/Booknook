// Cost of the swarm clearance checks at the largest operation (12 drones in a 4 x 3 grid 15 m apart),
// long lawnmower missions (argv[2] waypoints, default 1000; a sync hold every tenth of them).
// Each sample: every drone is heard anew (its way rebuilt, as with live telemetry), then one pass of
// the step for all 12 (way, blocker, and – if blocked – nearerOnward). Median, p90, max over N samples.
import { destinationPoint, newItemId, type MissionPlan, type Telemetry } from '../../packages/shared/src/index.ts';
import { SwarmWays } from '../../apps/server/src/realtime/swarm-ways.ts';

const HOME = { lat: 47.3977, lon: 8.5456 };
const at = (east: number, north: number) => destinationPoint(destinationPoint(HOME, 90, east), 0, north);
const TIMING = { ageMs: 100, rttMs: 10 };
const WPS = Number(process.argv[2] ?? 1000);
const N = Number(process.argv[3] ?? 200);
const HOLDS = 10;

function plan(east: number, back: number): { plan: MissionPlan; holds: number[] } {
  const items: MissionPlan['items'] = [{ id: newItemId(), type: 'takeoff', alt: 30 }];
  const holds: number[] = [];
  for (let i = 0; i < WPS; i++) {
    const leg = Math.floor(i / 2);
    const north = (leg % 2 === 0) === (i % 2 === 0) ? 0 : 300;
    const p = at(east + leg * 30, north - back);
    if (i % Math.max(1, Math.floor(WPS / HOLDS)) === 0 && i > 0) {
      holds.push(items.length);
      items.push({ id: newItemId(), type: 'loiter', ...p, alt: 30, unlimited: true } as any);
    } else items.push({ id: newItemId(), type: 'waypoint', ...p, alt: 30 } as any);
  }
  items.push({ id: newItemId(), type: 'rtl' });
  return { plan: { home: { ...at(east, -back), alt: 0 }, items, rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 30 }, holds };
}
const tel = (t: number, p: { lat: number; lon: number }, mode: string, alt = 30, gs = 8): Telemetry => ({
  t, lat: p.lat, lon: p.lon, altMsl: alt + 10, altRel: alt, heading: 0, groundSpeed: gs, climbRate: 0, roll: 0, pitch: 0, yaw: 0,
  battery: {} as Telemetry['battery'], gps: {} as Telemetry['gps'], mode: mode as Telemetry['mode'], armed: true, inAir: true,
});
const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (f: number) => s[Math.min(s.length - 1, Math.floor(f * s.length))]!;
  return `median ${q(0.5).toFixed(2)}  p90 ${q(0.9).toFixed(2)}  max ${s[s.length - 1]!.toFixed(2)} ms`;
};

function setup(lost: string[]) {
  const ways = new SwarmWays(HOME);
  const ids: string[] = [];
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 3; c++) {
      const id = `D${ids.length + 1}`;
      const { plan: p, holds } = plan(c * 15, r * 15);
      ways.add(id, id, p, holds, 40 + ids.length * 5);
      ways.progress(id, 3, p.items.length);
      ids.push(id);
    }
  let now = 1_000_000;
  let k = 0;
  // Every drone heard anew, a little further along its first leg (north at 8 m/s, a fix every 200 ms).
  const hearAll = () => {
    ids.forEach((id, i) => ways.heard(id, tel(now, at((i % 3) * 15, 20 + (k % 100) * 1.6 - Math.floor(i / 3) * 15), 'MISSION'), now));
    now += 200;
    k++;
  };
  for (let j = 0; j < 10; j++) hearAll();
  for (const id of lost) ways.linkLost(id);
  return { ways, ids, hearAll, now: () => now };
}

const kinds = ['pause', 'climb', 'home', 'land', 'rtl', 'resume'] as const;
for (const lost of [[], ['D12']]) {
  console.log(`-- ${WPS} waypoints, ${lost.length ? `${lost.join(',')} lost` : 'all heard'}`);
  for (const kind of kinds) {
    const { ways, ids, hearAll, now } = setup(lost);
    const pass = () => {
      for (const id of ids) {
        const v = ways.volume(id, kind as any, TIMING);
        if (v && ways.blocker(v, undefined, now())) ways.nearerOnward(v, TIMING);
      }
    };
    for (let i = 0; i < 20; i++) {
      hearAll();
      pass();
    }
    const xs: number[] = [];
    for (let i = 0; i < N; i++) {
      hearAll();
      const t0 = performance.now();
      pass();
      xs.push(performance.now() - t0);
    }
    console.log(`${kind.padEnd(7)} ${stats(xs)}`);
  }
}

// freeAltitude: all 12 paused (holding), the others' ways as threats.
function holding(lost: string[]) {
  const ways = new SwarmWays(HOME);
  const ids: string[] = [];
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 3; c++) {
      const id = `D${ids.length + 1}`;
      const { plan: p, holds } = plan(c * 15, r * 15);
      ways.add(id, id, p, holds, 40 + ids.length * 5);
      ways.progress(id, 3, p.items.length);
      ids.push(id);
    }
  let now = 1_000_000;
  for (let k = 0; k < 10; k++) {
    ids.forEach((id, i) => {
      const spot = at((i % 3) * 15, 20 + Math.min(k, 7) * 1.6 - Math.floor(i / 3) * 15);
      ways.heard(id, tel(now, spot, k >= 7 ? 'HOLD' : 'MISSION', 30, k >= 7 ? 0 : 8), now);
    });
    now += 200;
  }
  for (const id of lost) ways.linkLost(id);
  return { ways, ids, now };
}
const timeEach = (f: () => void, n: number) => {
  for (let i = 0; i < 10; i++) f();
  const xs: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    f();
    xs.push(performance.now() - t0);
  }
  return xs;
};
{
  // One lost in HOLD (its failsafe's way home counts): every member's threats, and a height for each threatened one.
  const { ways, ids, now } = holding(['D3']);
  const among = (id: string) => id === 'D3';
  const xs = timeEach(() => {
    for (const id of ids) {
      const t = ways.threats(id, among, now);
      if (t.length) ways.freeAltitude(id, t.map((x) => x.id), TIMING, { min: 15, max: 115 }, undefined, now);
    }
  }, N);
  console.log(`protect pass, one lost in HOLD: ${stats(xs)}`);
}
{
  // One member, the 11 others lost in HOLD and all counted as threats.
  const { ways, ids, now } = holding(['D1', 'D2', 'D3', 'D4', 'D6', 'D7', 'D8', 'D9', 'D10', 'D11', 'D12']);
  const threatIds = ids.filter((id) => id !== 'D5');
  const xs = timeEach(() => void ways.freeAltitude('D5', threatIds, TIMING, { min: 15, max: 115 }, undefined, now), N);
  console.log(`freeAltitude, 11 threats: ${stats(xs)} -> ${ways.freeAltitude('D5', threatIds, TIMING, { min: 15, max: 115 }, undefined, now)}`);
}
for (const others of [false, true]) {
  // No height found: a lost drone holding at 110 m whose home is right where D5 holds.
  const { ways, ids, now } = holding(others ? ['D1', 'D2', 'D3', 'D4', 'D6', 'D7', 'D8', 'D9', 'D10', 'D11', 'D12'] : []);
  const d5 = at(15, 20 + 7 * 1.6 - 15);
  const p: MissionPlan = { home: { ...d5, alt: 0 }, items: [{ id: newItemId(), type: 'takeoff', alt: 110 }, { id: newItemId(), type: 'waypoint', ...at(60, 60), alt: 110 } as any], rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 110 };
  ways.add('X', 'X', p, [], 110);
  ways.progress('X', 1, p.items.length);
  ways.heard('X', tel(now, at(60, 60), 'HOLD', 110, 0), now);
  ways.linkLost('X');
  const threatIds = others ? [...ids.filter((id) => id !== 'D5'), 'X'] : ['X'];
  const xs = timeEach(() => void ways.freeAltitude('D5', threatIds, TIMING, { min: 15, max: 115 }, undefined, now), N);
  console.log(`freeAltitude, no height (${threatIds.length} threats): ${stats(xs)} -> ${ways.freeAltitude('D5', threatIds, TIMING, { min: 15, max: 115 }, undefined, now)}`);
}
