/**
 * Swarm ways home, flown: three drones in a row 12 m apart fly a line formation (15 m spacing)
 * whose ways home cross. The members never come closer than the planned separation – neither on
 * the planned way home (they hold at their return altitudes, then above their homes, until all
 * are there) nor when the operator sends them all home in the middle of the mission.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { destinationPoint, haversineDistance, newItemId, type MissionPlan, type SwarmDto } from '@athena-sky/shared';
import { LinkClient, VirtualDrone } from '@athena-sky/simulator';
import { api, cutDataLink, signup, stallDataLink, startServer, Viewer, waitFor, type Session, type TestServer } from './helpers';

const HOME = { lat: 47.3977, lon: 8.5456 };
const at = (east: number, north: number) => destinationPoint(destinationPoint(HOME, 90, east), 0, north);

let s: TestServer;
let owner: Session;
let call: ReturnType<typeof api>;
let viewer: Viewer;
let missionId: string;
const drones: { id: string; home: { lat: number; lon: number }; client: LinkClient; sim: VirtualDrone }[] = [];
/** Every telemetry update of every drone, on the server's clock. */
const fixes = new Map<string, { t: number; lat: number; lon: number; alt: number }[]>();
/** The commands each drone carried out. */
const taken = new Map<string, string[]>();

/** take-off 30 m → 150 m N → 150 m N + 150 m E → 150 m E → return home. */
const route = (): MissionPlan => ({
  home: { ...HOME, alt: 0 },
  items: [
    { id: newItemId(), type: 'takeoff', alt: 30 },
    { id: newItemId(), type: 'waypoint', ...at(0, 150), alt: 30 },
    { id: newItemId(), type: 'waypoint', ...at(150, 150), alt: 30 },
    { id: newItemId(), type: 'waypoint', ...at(150, 0), alt: 30 },
    { id: newItemId(), type: 'rtl' },
  ],
  rallyPoints: [],
  geofence: null,
  defaultSpeed: 8,
  defaultAlt: 30,
});

const options = { mode: 'formation', pattern: 'line', spacingM: 15, altStepM: 5, syncWaypoints: true, syncLanding: true };

beforeAll(async () => {
  s = await startServer({ utm: { intervalMs: 0, clearAfterMs: 600 } });
  owner = await signup(s.app, { name: 'Row Owner' });
  call = api(s.app, owner);
  for (let i = 0; i < 3; i++) {
    const created = (await call('POST', `/api/v2/organisations/${owner.orgId}/drones`, { name: `Row-${i + 1}`, model: 'X4' })).json();
    const home = at(i * 12, 0);
    const sim = new VirtualDrone({ home, groundAltMsl: 10, seed: 60 + i });
    const handle = sim.handleCommand.bind(sim);
    taken.set(created.id, []);
    sim.handleCommand = (command, params) => {
      taken.get(created.id)!.push(command);
      return handle(command, params);
    };
    const client = new LinkClient({ url: `${s.wsBase}/api/v2/link`, key: created.linkKey, drone: sim, timeScale: 4, telemetryHz: 25 });
    client.start();
    drones.push({ id: created.id, home, client, sim });
    fixes.set(created.id, []);
  }
  s.ctx.hub.events.on('telemetry', (_orgId, droneId, t) => {
    if (t.inAir && t.altRel > 3) fixes.get(droneId)?.push({ t: Date.now(), lat: t.lat, lon: t.lon, alt: t.altRel });
  });
  viewer = new Viewer(`${s.wsBase}/api/v2/live?org=${owner.orgId}`, { cookie: owner.cookie, origin: s.baseUrl });
  await viewer.opened;
  await waitFor(() => drones.every((d) => s.ctx.hub.droneState(d.id)?.telemetry), 15_000);
  missionId = (await call('POST', `/api/v2/organisations/${owner.orgId}/missions`, { name: 'Crossing ways home', plan: route() })).json().id;
}, 30_000);

// Every test flies the same three drones, each from its spot (carried back there – where it landed
// last time is a few metres off) with a full battery (a battery swap).
beforeEach(async () => {
  for (const d of drones) {
    d.sim.recharge();
    d.sim.lat = d.home.lat;
    d.sim.lon = d.home.lon;
  }
  await waitFor(() => drones.every((d) => haversineDistance(s.ctx.hub.droneState(d.id)!.telemetry!, d.home) < 0.5), 5_000);
});

afterAll(async () => {
  viewer?.close();
  await Promise.all(drones.map((d) => d.client.stop()));
  await s.close();
});

const swarmUpdates = (id: string): SwarmDto[] => viewer.messages.filter((m) => m.type === 'swarm' && m.swarm.id === id).map((m) => m.swarm);
const finalState = (id: string) => waitFor(() => swarmUpdates(id).find((x) => ['completed', 'failed', 'aborted'].includes(x.state)), 200_000);
const landed = () => waitFor(() => drones.every((d) => !s.ctx.hub.droneState(d.id)?.telemetry?.armed), 90_000);
/** Loss-of-separation alerts raised since `from` (ms). */
const separationAlerts = (from: number) =>
  viewer.messages.filter((m) => m.type === 'notification' && m.notification.code === 'loss_of_separation' && Date.parse(m.notification.createdAt) >= from).map((m) => m.notification.message);

/** Closest approach of two airborne drones (above 3 m), interpolating between their updates. */
function closestApproach(from: number): { distanceM: number; horizontalM: number; verticalM: number; afterS?: number; alts?: number[] } {
  const pos = (track: { t: number; lat: number; lon: number; alt: number }[], t: number) => {
    let i = track.findIndex((p) => p.t >= t);
    if (i <= 0) return i === 0 && track[0]!.t - t < 50 ? track[0]! : null;
    const a = track[i - 1]!;
    const b = track[i]!;
    // Not across a gap (the drone was on the ground in between).
    if (b.t - a.t > 500) return null;
    const f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
    return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, alt: a.alt + (b.alt - a.alt) * f };
  };
  let best: { distanceM: number; horizontalM: number; verticalM: number; afterS?: number; alts?: number[] } = { distanceM: Infinity, horizontalM: Infinity, verticalM: Infinity };
  const ids = drones.map((d) => d.id);
  const all = ids.map((id) => fixes.get(id)!.filter((p) => p.t >= from));
  const times = [...new Set(all.flatMap((tr) => tr.map((p) => p.t)))].sort((a, b) => a - b);
  for (const t of times) {
    const ps = all.map((tr) => (tr.length ? pos(tr, t) : null));
    for (let i = 0; i < ps.length; i++) {
      for (let j = i + 1; j < ps.length; j++) {
        const a = ps[i];
        const b = ps[j];
        if (!a || !b) continue;
        const h = haversineDistance(a, b);
        const v = Math.abs(a.alt - b.alt);
        if (Math.hypot(h, v) < best.distanceM) best = { distanceM: Math.hypot(h, v), horizontalM: h, verticalM: v, afterS: Math.round((t - from) / 100) / 10, alts: [a.alt, b.alt].map((x) => Math.round(x * 10) / 10) };
      }
    }
  }
  return best;
}

/**
 * Notes where the drones really are (their own positions, also while the server hears nothing from
 * one) every 50 ms; `closest` is the closest approach of two of them airborne (above 3 m) since.
 */
function trueTracks(): { stop(): void; closest(): { distanceM: number; horizontalM: number; verticalM: number } } {
  const samples: { lat: number; lon: number; alt: number; up: boolean }[][] = [];
  const timer = setInterval(() => {
    samples.push(
      drones.map((d) => {
        const t = d.sim.telemetry();
        return { lat: t.lat, lon: t.lon, alt: t.altRel, up: t.inAir && t.altRel > 3 };
      }),
    );
  }, 50);
  return {
    stop: () => clearInterval(timer),
    closest: () => {
      let best = { distanceM: Infinity, horizontalM: Infinity, verticalM: Infinity };
      for (const ps of samples) {
        for (let i = 0; i < ps.length; i++) {
          for (let j = i + 1; j < ps.length; j++) {
            const a = ps[i]!;
            const b = ps[j]!;
            if (!a.up || !b.up) continue;
            const h = haversineDistance(a, b);
            const v = Math.abs(a.alt - b.alt);
            if (Math.hypot(h, v) < best.distanceM) best = { distanceM: Math.hypot(h, v), horizontalM: h, verticalM: v };
          }
        }
      }
      return best;
    },
  };
}

/** The drone loiters at a hold of its swarm mission (an unlimited loiter), in MISSION mode. */
const atHold = (d: (typeof drones)[number]) => {
  const it = d.sim.mission?.items[d.sim.missionIndex];
  return d.sim.mode === 'MISSION' && it?.type === 'loiter' && !!it.unlimited && haversineDistance(d.sim.telemetry(), it as { lat: number; lon: number }) < 3;
};

/**
 * Switches the drone to HOLD just before it takes its release from its return altitude (its last
 * hold but one) – as its pilot's switch would: a resume then goes on with the item it is at, its
 * loiter there, and it stays. Notes the mission item each `mission_resume` found it at.
 */
function holdBeforeReturnAltitudeRelease(d: (typeof drones)[number]): { resumedAt: number[]; switchedAt: () => number; undo: () => void } {
  const take = d.sim.handleCommand;
  const resumedAt: number[] = [];
  let switchedAt = -1;
  d.sim.handleCommand = (command, params) => {
    if (command === 'mission_resume') {
      const items = d.sim.mission?.items ?? [];
      const cur = items[d.sim.missionIndex];
      resumedAt.push(d.sim.missionIndex);
      const returnAltitude = cur?.type === 'loiter' && !!cur.unlimited && items.slice(d.sim.missionIndex + 1).filter((i) => i.type === 'loiter' && i.unlimited).length === 1;
      if (switchedAt < 0 && returnAltitude && d.sim.mode === 'MISSION') {
        take('mission_pause', {});
        switchedAt = d.sim.missionIndex;
      }
    }
    return take(command, params);
  };
  return {
    resumedAt,
    switchedAt: () => switchedAt,
    undo: () => {
      d.sim.handleCommand = take;
    },
  };
}

describe('swarm ways home', () => {
  it('flies the planned way home with every member at its own altitude while others move', async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    const preview = (await call('POST', `${org}/swarms/preview`, { missionId, droneIds: drones.map((d) => d.id), options })).json();
    expect(preview.warnings).toEqual([]);
    expect(preview.separation.distanceM).toBeGreaterThanOrEqual(10);
    const op: SwarmDto = (await call('POST', `${org}/swarms`, { missionId, droneIds: drones.map((d) => d.id), options, name: 'Planned way home' })).json();
    expect(op.state).toBe('ready');
    // Take-off, three waypoints, the return altitude, above home.
    expect(op.members.every((m) => m.syncTotal === 6)).toBe(true);
    const from = Date.now();
    expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' })).json().state).toBe('running');
    const done = await finalState(op.id);
    expect(done.state).toBe('completed');
    expect(done.members.every((m) => m.state === 'done' && m.syncPassed === 6)).toBe(true);
    await landed();
    // The members held at their return altitudes and above their homes …
    const updates = swarmUpdates(op.id);
    // (The last to arrive is released at once.)
    for (const passed of [5, 6]) {
      const held = drones.filter((d) => updates.some((u) => u.members.some((m) => m.droneId === d.id && m.state === 'waiting' && m.syncPassed === passed)));
      expect(held.length, `held at sync point ${passed}`).toBeGreaterThanOrEqual(drones.length - 1);
    }
    // … and none was released before every member had arrived.
    let releases = 0;
    for (let i = 1; i < updates.length; i++) {
      for (const m of updates[i]!.members) {
        const before = updates[i - 1]!.members.find((x) => x.droneId === m.droneId)!;
        if (before.state !== 'waiting' || m.state !== 'flying') continue;
        releases++;
        expect(Math.min(...updates[i]!.members.map((x) => x.syncPassed))).toBeGreaterThanOrEqual(before.syncPassed);
      }
    }
    expect(releases).toBeGreaterThanOrEqual(6);
    const closest = closestApproach(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(8);
    expect(separationAlerts(from)).toEqual([]);
    for (const d of drones) expect(haversineDistance(s.ctx.hub.droneState(d.id)!.telemetry!, d.home)).toBeLessThan(3);
  }, 240_000);

  it('releases each member once from each hold on a slow link – none flies home before all are at their return altitudes', async () => {
    // Commands carried out 0.4 s after they come, progress said 0.3 s after the answer: what a drone
    // sends meanwhile still shows it at the hold it was just released from, its mission not moved on
    // – that is not an arrival there again (released twice, it skipped the next hold: it flew home
    // still climbing, or landed while others crossed above its home – 3.97 m apart).
    for (const d of drones) {
      d.client.commandDelayMs = 400;
      d.client.progressDelayMs = 300;
    }
    try {
      const org = `/api/v2/organisations/${owner.orgId}`;
      const op: SwarmDto = (await call('POST', `${org}/swarms`, { missionId, droneIds: drones.map((d) => d.id), options, name: 'Slow link home' })).json();
      for (const d of drones) taken.set(d.id, []);
      const from = Date.now();
      expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' })).json().state).toBe('running');
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.every((m) => m.state === 'done' && m.syncPassed === 6)).toBe(true);
      await landed();
      const updates = swarmUpdates(op.id);
      for (const passed of [5, 6]) {
        const held = drones.filter((d) => updates.some((u) => u.members.some((m) => m.droneId === d.id && m.state === 'waiting' && m.syncPassed === passed)));
        expect(held.length, `held at sync point ${passed}`).toBeGreaterThanOrEqual(drones.length - 1);
      }
      // At most one release per sync point (before: one for every update it sent meanwhile).
      for (const d of drones) expect(taken.get(d.id)!.filter((c) => c === 'mission_resume').length).toBeLessThanOrEqual(6);
      const closest = closestApproach(from);
      expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(8);
      expect(separationAlerts(from)).toEqual([]);
      for (const d of drones) expect(haversineDistance(s.ctx.hub.droneState(d.id)!.telemetry!, d.home)).toBeLessThan(3);
    } finally {
      for (const d of drones) {
        d.client.commandDelayMs = 0;
        d.client.progressDelayMs = 0;
      }
    }
  }, 240_000);

  it('releases a member again whose release only took it back to its loiter (switched to HOLD at its hold)', async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, { missionId, droneIds: drones.map((d) => d.id), options, name: 'Held at its hold' })).json();
    const a = drones[0]!;
    const held = holdBeforeReturnAltitudeRelease(a);
    try {
      const from = Date.now();
      await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
      const done = await waitFor(() => swarmUpdates(op.id).find((x) => ['completed', 'failed', 'aborted'].includes(x.state)), 120_000);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.every((m) => m.state === 'done' && m.syncPassed === 6)).toBe(true);
      await landed();
      // Still at its loiter there a while after it answered, its mission not moved on: released
      // again – once.
      expect(held.switchedAt()).toBeGreaterThan(0);
      expect(held.resumedAt.filter((i) => i === held.switchedAt())).toHaveLength(2);
      const closest = closestApproach(from);
      expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(8);
      expect(separationAlerts(from)).toEqual([]);
      for (const d of drones) expect(haversineDistance(s.ctx.hub.droneState(d.id)!.telemetry!, d.home)).toBeLessThan(3);
    } finally {
      held.undo();
    }
  }, 240_000);

  it('releases each hold ahead of a member that left the operation once – also when it says its progress after its answer – and again only if a release just took it back to its loiter', async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, { missionId, droneIds: drones.map((d) => d.id), options, name: 'Left, progress said late' })).json();
    await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
    // Released from the first waypoint (a hold, as every sync point): on their way to the second.
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 2 && m.state === 'flying')), 60_000);
    // Paused by hand, it leaves the operation; resumed, it flies its mission on by itself – the
    // operation's holds ahead of it are released as it reaches them.
    const b = drones[1]!;
    expect((await call('POST', `${org}/drones/${b.id}/commands`, { command: 'mission_pause' })).statusCode).toBe(200);
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.find((m) => m.droneId === b.id)?.state === 'detached'), 5_000);
    // It says where it is in its mission 0.3 s after it answered the command that moved it on: what
    // it sends meanwhile still shows it at the hold it was just released from – not a new arrival
    // there (released again, it skipped the next hold: its climb to its return altitude).
    b.client.progressDelayMs = 300;
    // Switched to HOLD at its return altitude just before it takes its release there: that release
    // only takes it back to its loiter – a while after it answered, still there, it is released
    // again.
    const held = holdBeforeReturnAltitudeRelease(b);
    try {
      expect((await call('POST', `${org}/drones/${b.id}/commands`, { command: 'mission_resume' })).statusCode).toBe(200);
      await landed();
      // Its own resume, then the holds ahead – the second and the last waypoint, its return
      // altitude (twice), above its home.
      expect(held.resumedAt).toHaveLength(6);
      expect(held.switchedAt()).toBeGreaterThan(0);
      expect(held.resumedAt.filter((i) => i === held.switchedAt())).toHaveLength(2);
      expect(haversineDistance(s.ctx.hub.droneState(b.id)!.telemetry!, b.home)).toBeLessThan(3);
    } finally {
      b.client.progressDelayMs = 0;
      held.undo();
    }
  }, 240_000);

  it('sends every member home on its own altitude when the operator returns them all mid-mission', async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, { missionId, droneIds: drones.map((d) => d.id), options, name: 'Return all' })).json();
    const from = Date.now();
    await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
    // On the last leg (heading south, 150 m east – released from the second waypoint): the ways
    // home cross.
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 3 && m.state === 'flying')), 60_000);
    const ret = (await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'rtl' })).json();
    expect(ret).toMatchObject({ state: 'returning', message: 'Climbing to separate return altitudes' });
    const plans = (await call('GET', `${org}/missions?swarm=true`)).json().filter((m: any) => m.swarmId === op.id);
    expect(plans).toHaveLength(3);
    // Climb first, then home, then land: each step only once every member has finished the last.
    await waitFor(() => swarmUpdates(op.id).find((u) => u.message === 'Flying home, each drone at its own altitude'), 60_000);
    const alts = drones.map((d) => s.ctx.hub.droneState(d.id)!.telemetry!.altRel).sort((a, b) => a - b);
    expect(alts[1]! - alts[0]!).toBeGreaterThan(8);
    expect(alts[2]! - alts[1]!).toBeGreaterThan(8);
    await waitFor(() => swarmUpdates(op.id).find((u) => u.message === 'Landing'), 60_000);
    expect((await finalState(op.id)).state).toBe('completed');
    await landed();
    const closest = closestApproach(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(8);
    expect(separationAlerts(from)).toEqual([]);
    for (const d of drones) expect(haversineDistance(s.ctx.hub.droneState(d.id)!.telemetry!, d.home)).toBeLessThan(3);
  }, 240_000);

  it('"Return all" waits for a member whose data link is lost: it is sent on its way home once it is back – nobody comes closer than planned', async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, { missionId, droneIds: drones.map((d) => d.id), options, name: 'Return all, link lost' })).json();
    const from = Date.now();
    const tracks = trueTracks();
    try {
      await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
      // On the last leg (heading south, 150 m east): the ways home cross.
      await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 3 && m.state === 'flying')), 60_000);
      const b = drones[1]!;
      const link = cutDataLink(b.client);
      await waitFor(() => swarmUpdates(op.id).find((u) => u.members.find((m) => m.droneId === b.id)?.message?.startsWith('Data link lost')), 10_000);
      const before = taken.get(b.id)!.length;
      const ret: SwarmDto = (await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'rtl' })).json();
      // Held up: it, its data link lost.
      expect(ret).toMatchObject({ state: 'returning', message: 'Climbing to separate return altitudes – Row-2 is held up (see its message)' });
      expect(ret.members.find((m) => m.droneId === b.id)).toMatchObject({
        state: 'returning',
        message: 'Data link lost – it is sent on its way home once it is back – the others wait for it at their next step home',
      });
      // It flies on to its next hold (the last waypoint) by itself and loiters there; the others
      // climb to their return altitudes and wait there for it – nobody flies home.
      const rt = (s.ctx.swarms as unknown as { ops: Map<string, { members: { droneId: string; homewardReady: boolean }[] }> }).ops.get(op.id)!;
      await waitFor(() => (atHold(b) && rt.members.every((m) => m.droneId === b.id || m.homewardReady) ? true : null), 60_000);
      await new Promise((r) => setTimeout(r, 1500));
      expect(swarmUpdates(op.id).at(-1)!.message).toBe('Climbing to separate return altitudes – Row-2 is held up (see its message)');
      expect(taken.get(b.id)!.length).toBe(before);
      // Back: sent its climb; once it is at its return altitude all fly home, then land together.
      link.back();
      await waitFor(() => swarmUpdates(op.id).find((u) => u.message === 'Flying home, each drone at its own altitude'), 60_000);
      expect(taken.get(b.id)![before]).toBe('goto');
      const alts = drones.map((d) => s.ctx.hub.droneState(d.id)!.telemetry!.altRel).sort((x, y) => x - y);
      expect(alts[1]! - alts[0]!).toBeGreaterThan(8);
      expect(alts[2]! - alts[1]!).toBeGreaterThan(8);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done']);
      expect(swarmUpdates(op.id).some((u) => u.members.some((m) => m.state === 'detached'))).toBe(false);
      await landed();
      // Climb, home, land.
      expect(taken.get(b.id)!.slice(before)).toEqual(['goto', 'goto', 'land']);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest();
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(8);
    expect(separationAlerts(from)).toEqual([]);
    for (const d of drones) expect(haversineDistance(s.ctx.hub.droneState(d.id)!.telemetry!, d.home)).toBeLessThan(3);
  }, 240_000);

  it('"Land all" lands a member whose data link is lost once it is back – it holds at its next sync point meanwhile', async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, { missionId, droneIds: drones.map((d) => d.id), options, name: 'Land all, link lost' })).json();
    const tracks = trueTracks();
    try {
      await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
      await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 3 && m.state === 'flying')), 60_000);
      const b = drones[1]!;
      const link = cutDataLink(b.client);
      await waitFor(() => swarmUpdates(op.id).find((u) => u.members.find((m) => m.droneId === b.id)?.message?.startsWith('Data link lost')), 10_000);
      const before = taken.get(b.id)!.length;
      const landing: SwarmDto = (await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'land' })).json();
      expect(landing.members.find((m) => m.droneId === b.id)).toMatchObject({
        state: 'returning',
        message: 'Data link lost – it is told to land once it is back, unless it has landed by then',
      });
      // The others land where they are; it holds at its next sync point – the operation is not over.
      await waitFor(() => (drones.every((d) => d.id === b.id || !s.ctx.hub.droneState(d.id)?.telemetry?.armed) && atHold(b) ? true : null), 90_000);
      await new Promise((r) => setTimeout(r, 1000));
      expect(swarmUpdates(op.id).at(-1)!.state).toBe('returning');
      expect(taken.get(b.id)!.length).toBe(before);
      // Back: told to land, where it is.
      const held = { lat: b.sim.lat, lon: b.sim.lon };
      link.back();
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done']);
      await landed();
      expect(taken.get(b.id)!.slice(before)).toEqual(['land']);
      expect(haversineDistance(s.ctx.hub.droneState(b.id)!.telemetry!, held)).toBeLessThan(3);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest();
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(8);
  }, 240_000);

  it('"Land all" as the link of a member goes silent (its connection open): its landing unanswered, its data link counts as lost – said as its message says it – it lands once it is back', async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, { missionId, droneIds: drones.map((d) => d.id), options, name: 'Land all, silent' })).json();
    const tracks = trueTracks();
    try {
      await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
      await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 3 && m.state === 'flying')), 60_000);
      const b = drones[1]!;
      const before = taken.get(b.id)!.length;
      // Silent from now on – its link computer still answers the cloud's keepalive – while its data
      // is still new: its landing is sent, and goes nowhere. (How long it has been silent is not
      // counted here – that alone makes it lost after 10 s, see swarm-clearance.test: its landing
      // unanswered is what tells.)
      const hub = s.ctx.hub;
      const quietFor = hub.quietFor.bind(hub);
      hub.quietFor = (droneId: string, now?: number) => (droneId === b.id ? 0 : quietFor(droneId, now));
      const link = stallDataLink(b.client, { pongs: true });
      const lost = 'Data link lost – it is told to land once it is back, unless it has landed by then';
      try {
        expect(s.ctx.hub.dataLate(b.id)).toBeNull();
        const landing = await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'land' });
        expect(landing.statusCode, landing.body).toBe(200);
        // Unanswered: its data link counts as lost – its landing owed until it is back.
        await waitFor(() => (swarmUpdates(op.id).at(-1)!.members.find((m) => m.droneId === b.id)!.message === lost ? true : null), 20_000);
      } finally {
        hub.quietFor = quietFor;
      }
      expect(s.ctx.hub.isOnline(b.id)).toBe(true);
      // Said once, as its message says it (its landing was on its way as its link counted as lost).
      const notes = () => viewer.messages.filter((m) => m.type === 'notification' && m.notification.code === 'swarm_member_link_lost' && m.notification.data?.swarmId === op.id);
      await waitFor(() => notes()[0], 5_000);
      expect(notes().map((m) => m.notification.message)).toEqual([
        `Row-2 in "Land all, silent": data link lost – it is told to land once it is back, unless it has landed by then. The others keep at least 10 m from where it may fly. If it does not come back, the others go on waiting for it – after Return all at their next step home, after Land all or End wherever their way would come within 10 m of where it may go: once you know where it is (landed, or out of their way), leave it out and they no longer wait for it.`,
      ]);
      // The others land where they are; it holds at its next sync point – the operation is not over.
      await waitFor(() => (drones.every((d) => d.id === b.id || !s.ctx.hub.droneState(d.id)?.telemetry?.armed) && atHold(b) ? true : null), 90_000);
      await new Promise((r) => setTimeout(r, 1000));
      expect(swarmUpdates(op.id).at(-1)!.state).toBe('returning');
      expect(taken.get(b.id)!.length).toBe(before);
      // Back: told to land, where it is.
      const held = { lat: b.sim.lat, lon: b.sim.lon };
      link.back();
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done']);
      await landed();
      expect(taken.get(b.id)!.slice(before)).toEqual(['land']);
      expect(haversineDistance(s.ctx.hub.droneState(b.id)!.telemetry!, held)).toBeLessThan(3);
      expect(notes()).toHaveLength(1);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest();
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(8);
  }, 240_000);
});
