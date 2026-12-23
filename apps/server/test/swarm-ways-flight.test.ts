/**
 * Formations told to pause, climb to their return altitudes or land, together – flown. `SwarmWays` is
 * asked as `SwarmService.advance` asks it: each member is told once that is clear – its climb or landing
 * held back, it is stopped first, once that is clear or flying on would be the nearer of the two. The drones are
 * a simple model of the simulator's: they take a moment to change their speed and hold where they were
 * as they switched to HOLD; their link has a delay, and they say where they are a few times a second, a
 * little off. Every member is to be told, and no two to come nearer than 10 m – or, where the plan has
 * two nearer than that (its preview warns of it), than the plan has them.
 */
import { describe, expect, it } from 'vitest';
import { LocalProjection, SWARM_MIN_SEPARATION_M, destinationPoint, newItemId, planSwarm, type MissionPlan, type SwarmPlanOptions, type Telemetry } from '@athena-sky/shared';
import { SwarmWays } from '../src/realtime/swarm-ways';

const HOME = { lat: 47.3977, lon: 8.5456 };
const proj = new LocalProjection(HOME);
const at = (east: number, north: number) => destinationPoint(destinationPoint(HOME, 90, east), 0, north);

/** Take-off 40 m → 100 m N → 600 m N → 700 m N, 200 m E → home. */
const route = (speed: number): MissionPlan => ({
  home: { ...HOME, alt: 0 },
  items: [
    { id: newItemId(), type: 'takeoff', alt: 40 },
    { id: newItemId(), type: 'waypoint', ...at(0, 100), alt: 40 },
    { id: newItemId(), type: 'waypoint', ...at(0, 600), alt: 40 },
    { id: newItemId(), type: 'waypoint', ...at(200, 700), alt: 40 },
    { id: newItemId(), type: 'rtl' },
  ],
  rallyPoints: [],
  geofence: null,
  defaultSpeed: speed,
  defaultAlt: 40,
});

/** The formation's plan for `n` drones taking off 20 m apart in a line. */
const formation = (n: number, options: Pick<SwarmPlanOptions, 'pattern' | 'spacingM' | 'altStepM'>, speed: number, maxAltM: number) =>
  planSwarm(
    route(speed),
    Array.from({ length: n }, (_, i) => ({ id: `D${i + 1}`, name: `D${i + 1}`, position: at((i - (n - 1) / 2) * 20, 0) })),
    { mode: 'formation', syncWaypoints: true, syncLanding: true, maxAltM, ...options },
  );

const telemetry = (t: number, p: P, v: P, mode: string, inAir: boolean): Telemetry => ({
  t,
  ...proj.toLatLon(p.x, p.y),
  altMsl: p.z + 100,
  altRel: p.z,
  heading: (Math.atan2(v.x, v.y) * 180) / Math.PI,
  groundSpeed: Math.hypot(v.x, v.y),
  climbRate: v.z,
  roll: 0,
  pitch: 0,
  yaw: 0,
  battery: {} as Telemetry['battery'],
  gps: {} as Telemetry['gps'],
  mode: mode as Telemetry['mode'],
  armed: inAir,
  inAir,
});

interface P {
  x: number;
  y: number;
  z: number;
}
const apart = (p: P, q: P) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);

interface Case {
  pattern: NonNullable<SwarmPlanOptions['pattern']>;
  n: number;
  spacingM: number;
  altStepM: number;
  /** What they are told: "Pause all", "Return all" (each climbs to its return altitude first) or "Land all". */
  told: 'pause' | 'climb' | 'land';
  /** What they do then: fly along the leg 100 → 600 m N, `leftM` before its end; or hold – at the hold 100 m N, or paused on that leg a moment ago. */
  doing: 'flying' | 'at a hold' | 'paused';
  leftM: number;
  speed: number;
  maxAltM: number;
  /** The link's round trip (s), how often they say where they are (s), and how far off that is (m). */
  delayS: number;
  everyS: number;
  offM: number;
  seed: number;
}

/** Numbers that look random, the same for the same seed. */
function numbers(seed: number): () => number {
  let a = seed * 7919 + 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Flies the formation and tells it: when each was told (s after the first could be; null: never) and the nearest any two came (m), with how near the plan has them. */
function fly(c: Case): { toldAt: (number | null)[]; nearestM: number; plannedM: number; order: string } {
  const random = numbers(c.seed);
  const ways = new SwarmWays(HOME);
  const DT = 0.05;
  let now = 1_000_000;
  const drones = formation(c.n, { pattern: c.pattern, spacingM: c.spacingM, altStepM: c.altStepM }, c.speed, c.maxAltM).members.map((m) => {
    const holds = m.syncPoints.filter((i) => m.plan.items[i]?.type === 'loiter');
    ways.add(m.droneId, m.droneId, m.plan, holds, m.returnAltM);
    const point = (i: number): P => ({ ...proj.toXY(m.plan.items[i] as { lat: number; lon: number }), z: m.plan.items[i]!.alt! });
    const [from, to] = [point(holds[1]!), point(holds[2]!)];
    const leg = apart(from, to);
    // The speed the plan has it fly the leg at (all of them get there together).
    const speed = m.plan.items.slice(0, holds[2]!).reduce((v, it) => it.speed ?? v, c.speed);
    const holding = c.doing === 'at a hold';
    ways.progress(m.droneId, holding ? holds[1]! : holds[2]!, m.plan.items.length);
    const f = holding ? 0 : (leg - c.leftM + (random() - 0.5) * 2) / leg;
    const along = (k: number): P => ({ x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, z: from.z + (to.z - from.z) * k });
    return {
      id: m.droneId,
      p: along(f),
      v: holding ? { x: 0, y: 0, z: 0 } : { x: ((to.x - from.x) / leg) * speed, y: ((to.y - from.y) / leg) * speed, z: 0 },
      mode: 'MISSION',
      target: holding ? from : to,
      hold: holding ? from : to,
      speed,
      top: m.returnAltM!,
      off: { x: (random() - 0.5) * c.offM, y: (random() - 0.5) * c.offM },
      says: random() * c.everyS,
      last: null as { t: Telemetry; made: number } | null,
      toldAt: null as number | null,
    };
  });
  // How near the plan has any two: as they are, as they hold next – and (told to climb) at their return altitudes.
  let plannedM = Infinity;
  for (const a of drones) {
    for (const b of drones) {
      if (a.id >= b.id) continue;
      plannedM = Math.min(plannedM, apart(a.p, b.p), apart(a.hold, b.hold));
      if (c.told !== 'climb') continue;
      for (const [p, q] of [[a.p, b.p], [a.hold, b.hold]] as const) plannedM = Math.min(plannedM, apart({ ...p, z: a.top }, { ...q, z: b.top }));
    }
  }
  /** What is on its way over the links. */
  const link: { at: number; does: () => void }[] = [];
  const after = (s: number, does: () => void) => link.push({ at: now + s * 1000, does });
  type Drone = (typeof drones)[number];
  const takes = (d: Drone, mode: string, target: P) => {
    if (d.mode === mode && mode === 'HOLD') return;
    d.mode = mode;
    d.target = target;
  };
  const says = (d: Drone) => {
    const wobble = () => (random() - 0.5) * 0.3 * c.offM;
    const t = telemetry(now, { x: d.p.x + d.off.x + wobble(), y: d.p.y + d.off.y + wobble(), z: d.p.z }, d.v, d.mode, d.p.z > 0.3);
    const made = now;
    after(c.delayS / 2, () => {
      d.last = { t, made };
      ways.heard(d.id, t, now, made);
    });
  };
  /** A command (what it does, and how the drone takes it) sent over its link, and its answer. */
  const send = (d: Drone, kind: 'pause' | 'climb' | 'land', all: Parameters<SwarmWays['sent']>[2], takesIt: () => void, goto?: Parameters<SwarmWays['sent']>[3]) => {
    const token = ways.sent(d.id, kind, all, goto, now);
    after(c.delayS / 2, () => {
      takesIt();
      after(c.delayS / 2, () => ways.answered(d.id, token, true, now));
    });
  };
  /** One pass over the members still to be told (see `SwarmService.advance`). */
  const advance = (since: number) => {
    for (const d of drones) {
      if (d.toldAt !== null || !d.last) continue;
      const { t, made } = d.last;
      const timing = { ageMs: now - made, rttMs: c.delayS * 1000 };
      // Paused all, one that holds at its hold needs no pause.
      if (c.told === 'pause' && (c.doing !== 'flying' || apart(d.p, d.hold) < 2.5)) {
        d.toldAt = (now - since) / 1000;
        continue;
      }
      const vol = ways.volume(d.id, c.told, timing)!;
      if (ways.blockerOf(vol, undefined, now)) {
        const nearer = !!ways.nearerOnward(d.id, timing, undefined, now);
        if (c.told !== 'pause') {
          const stop = ways.volume(d.id, 'pause', timing)!;
          if (!ways.stopping(d.id) && ways.fliesOn(d.id) && (nearer || !ways.blockerOf(stop, undefined, now))) send(d, 'pause', stop.all, () => takes(d, 'HOLD', { ...d.p }));
          continue;
        }
        if (!nearer) continue;
      }
      d.toldAt = (now - since) / 1000;
      ways.owes(d.id, false);
      const from = proj.toXY(t);
      if (c.told === 'pause') send(d, 'pause', vol.all, () => takes(d, 'HOLD', { ...d.p }));
      else if (c.told === 'land') send(d, 'land', vol.all, () => takes(d, 'LAND', d.p));
      else send(d, 'climb', vol.all, () => takes(d, 'GUIDED', { ...from, z: d.top }), { lat: t.lat, lon: t.lon, alt: d.top });
    }
  };
  const flies = (d: Drone) => {
    const dx = d.target.x - d.p.x;
    const dy = d.target.y - d.p.y;
    const h = Math.hypot(dx, dy);
    if (d.mode === 'GUIDED' && h < 1.5 && Math.abs(d.target.z - d.p.z) < 0.5) takes(d, 'HOLD', { ...d.p });
    const v = d.mode === 'LAND' || h === 0 ? 0 : Math.min(d.speed, h * 0.6) / h;
    const up = d.mode === 'LAND' ? (d.p.z > 10 ? -2.5 : -0.8) : Math.max(-2, Math.min(3, d.target.z - d.p.z));
    d.v = { x: d.v.x + ((dx * v - d.v.x) * DT) / 0.8, y: d.v.y + ((dy * v - d.v.y) * DT) / 0.8, z: d.v.z + ((up - d.v.z) * DT) / 0.5 };
    d.p = { x: d.p.x + d.v.x * DT, y: d.p.y + d.v.y * DT, z: Math.max(0, d.p.z + d.v.z * DT) };
  };
  /** It has done what it was told. */
  const done = (d: Drone) =>
    d.toldAt !== null && (c.told === 'land' ? d.p.z < 0.3 : Math.hypot(d.v.x, d.v.y) < 0.1 && (c.told === 'pause' || Math.abs(d.p.z - d.top) < 1.5));
  let nearestM = Infinity;
  let settled = 0;
  // Heard for a moment first; paused a moment before they are told.
  const begun = now;
  const first = begun + (c.doing === 'paused' ? 6000 + random() * 6000 : 1600);
  for (let k = 0; now < first + 400_000 && settled < 2; k++, now += DT * 1000) {
    for (const d of drones) if (k === 0 || Math.floor((k * DT + d.says) / c.everyS) !== Math.floor(((k - 1) * DT + d.says) / c.everyS)) says(d);
    for (let i = link.findIndex((x) => x.at <= now); i >= 0; i = link.findIndex((x) => x.at <= now)) link.splice(i, 1)[0]!.does();
    if (c.doing === 'paused' && k * DT >= 1.6) for (const d of drones) if (d.mode === 'MISSION') takes(d, 'HOLD', { ...d.p });
    if (now >= first) {
      if (c.told === 'climb') for (const d of drones) if (d.toldAt === null) ways.owes(d.id, true);
      if (k % 4 === 0) advance(first);
      settled = drones.every(done) ? settled + DT : 0;
    }
    drones.forEach(flies);
    for (const a of drones) for (const b of drones) if (a.id < b.id && a.p.z > 0.5 && b.p.z > 0.5) nearestM = Math.min(nearestM, apart(a.p, b.p));
  }
  const order = drones.filter((d) => d.toldAt !== null).sort((a, b) => a.toldAt! - b.toldAt!).map((d) => d.id).join(' ');
  return { toldAt: drones.map((d) => d.toldAt), nearestM, plannedM, order };
}

const usual = { altStepM: 0, leftM: 250, speed: 8, maxAltM: 120, delayS: 0.05, everyS: 0.2, offM: 0.05, seed: 1 };
/** The nearest two may come: as near as the plan has them (10 m, when further) – half a metre either way that each holds to, and how far off they say they are. */
const floorOf = (c: Case, plannedM: number) => Math.min(SWARM_MIN_SEPARATION_M, plannedM) - 1 - c.offM;

describe('formations told to pause, climb home or land (SwarmWays), flown', () => {
  it('11 m apart in flight, one behind the other: every member is told within seconds – not only at its next hold, 250 m on – and none comes nearer than planned', () => {
    for (const pattern of ['column', 'grid', 'v', 'echelon'] as const) {
      for (const told of ['pause', 'climb', 'land'] as const) {
        const c: Case = { ...usual, pattern, n: 5, spacingM: 11, told, doing: 'flying' };
        const r = fly(c);
        for (const s of r.toldAt) expect(s, `${pattern} ${told}: ${r.order}`).not.toBeNull();
        expect(Math.max(...r.toldAt.map((s) => s!)), `${pattern} ${told}: ${r.order}`).toBeLessThan(12);
        expect(r.nearestM, `${pattern} ${told}: ${r.order}`).toBeGreaterThan(floorOf(c, r.plannedM));
      }
    }
  });

  it('stacked – a few metres apart from above, 10 m between their altitudes – they land one after the other: none lands through the air another still holds in', () => {
    for (const doing of ['flying', 'at a hold', 'paused'] as const) {
      const c: Case = { ...usual, pattern: 'echelon', n: 5, spacingM: 3.5, altStepM: 10, told: 'land', doing, leftM: 38, speed: 4, delayS: 0.4 };
      const r = fly(c);
      expect(r.plannedM, doing).toBeGreaterThan(10);
      for (const s of r.toldAt) expect(s, `${doing}: ${r.order}`).not.toBeNull();
      expect(r.nearestM, `${doing}: ${r.order}`).toBeGreaterThan(9);
    }
  });

  it('one flying off ahead of a drone that lands behind it is not stopped right there: it flies on until its stop is clear', () => {
    const c: Case = { ...usual, pattern: 'column', n: 8, spacingM: 10.5, altStepM: 10, told: 'land', doing: 'flying', leftM: 351, speed: 4, everyS: 0.1, offM: 0 };
    const r = fly(c);
    for (const s of r.toldAt) expect(s, r.order).not.toBeNull();
    expect(r.nearestM, r.order).toBeGreaterThan(9);
  });

  it('paused about 9 m apart, still coming to rest: the one that goes highest climbs first – the lower one does not stop in its way', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const c: Case = { ...usual, pattern: 'v', n: 5, spacingM: 10.5, altStepM: 2, told: 'climb', doing: 'paused', leftM: 80, speed: 6, everyS: 0.5, offM: 0, seed };
      const r = fly(c);
      for (const s of r.toldAt) expect(s, `seed ${seed}: ${r.order}`).not.toBeNull();
      expect(r.nearestM, `seed ${seed}: ${r.order}`).toBeGreaterThan(floorOf(c, r.plannedM));
    }
  });

  it('any formation, spacing, speed and link: every member is told, none comes nearer than planned', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const random = numbers(1000 + seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
      const c: Case = {
        pattern: pick(['line', 'column', 'echelon', 'v', 'grid'] as const),
        n: 2 + Math.floor(random() * 6),
        spacingM: pick([4, 6, 8, 10, 10.5, 11, 12, 13, 15, 18, 22]),
        altStepM: pick([0, 0, 2, 5, 10]),
        told: pick(['pause', 'climb', 'land'] as const),
        doing: pick(['flying', 'flying', 'at a hold', 'paused'] as const),
        leftM: pick([12, 25, 40, 150, 350]),
        speed: pick([4, 6, 8, 12, 15]),
        maxAltM: pick([120, 80, 200]),
        delayS: pick([0.02, 0.05, 0.15, 0.4, 0.8]),
        everyS: pick([0.1, 0.2, 0.5, 1]),
        offM: pick([0, 0.05, 0.2, 0.4]),
        seed,
      };
      const r = fly(c);
      for (const s of r.toldAt) expect(s, `${JSON.stringify(c)}: ${r.order}`).not.toBeNull();
      expect(r.nearestM, `${JSON.stringify(c)}: ${r.order}`).toBeGreaterThan(floorOf(c, r.plannedM));
    }
  });
});

describe('"Return all" for a formation that holds (SwarmWays)', () => {
  it('at any spacing and altitude step every member gets its climb in turn: none waits for another for ever', () => {
    let formations = 0;
    for (const pattern of ['line', 'column', 'echelon', 'v', 'grid'] as const) {
      for (const spacingM of [3, 7, 9, 10, 11, 12, 14]) {
        for (const altStepM of [0, 2, 5, 10]) {
          for (const n of [2, 4, 7]) {
            for (const paused of [false, true]) {
              const ways = new SwarmWays(HOME);
              let now = 1_000_000;
              const drones = formation(n, { pattern, spacingM, altStepM }, 8, 120).members.map((m) => {
                const holds = m.syncPoints.filter((i) => m.plan.items[i]?.type === 'loiter');
                ways.add(m.droneId, m.droneId, m.plan, holds, m.returnAltM);
                ways.progress(m.droneId, holds[paused ? 2 : 1]!, m.plan.items.length);
                ways.owes(m.droneId, true);
                const hold = m.plan.items[holds[1]!]!;
                return { id: m.droneId, p: { ...proj.toXY(hold as { lat: number; lon: number }), z: hold.alt! }, top: m.returnAltM!, up: false };
              });
              const hear = () => {
                for (let k = 0; k < 4; k++, now += 1200) for (const d of drones) ways.heard(d.id, telemetry(now, d.p, { x: 0, y: 0, z: 0 }, d.up ? 'GUIDED' : paused ? 'HOLD' : 'MISSION', true), now);
              };
              hear();
              for (let going = true; going; ) {
                // Those that may go now do – each told before the next is judged – and get there.
                const sent = drones.filter((d) => {
                  if (d.up) return false;
                  const vol = ways.volume(d.id, 'climb', { ageMs: 100, rttMs: 50 })!;
                  if (ways.blocker(vol, undefined, now)) return false;
                  ways.owes(d.id, false);
                  ways.answered(d.id, ways.sent(d.id, 'climb', vol.all, { ...proj.toLatLon(d.p.x, d.p.y), alt: d.top }, now), true, now + 50);
                  return true;
                });
                for (const d of sent) {
                  d.up = true;
                  d.p = { ...d.p, z: d.top };
                }
                hear();
                going = sent.length > 0;
              }
              expect(drones.filter((d) => !d.up).map((d) => d.id), `${pattern} of ${n}, ${spacingM} m apart, ${altStepM} m step, ${paused ? 'paused' : 'at a hold'}`).toEqual([]);
              formations++;
            }
          }
        }
      }
    }
    expect(formations).toBe(5 * 7 * 4 * 3 * 2);
  });
});
