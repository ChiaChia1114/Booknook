/**
 * Swarm members kept apart while one of them has lost its data link, flown. In a column the members
 * fly one behind the other on the same track (so do the rows of a grid): the rear one, cut off,
 * flies on with its mission to its next sync point and holds there by itself – the cloud cannot see
 * it. "Pause all", "Return all", "Land all" and "End" pressed then – or as its link is cut – stop,
 * turn or land each of the others only where that keeps it at least 10 m from where the lost one may
 * still go: until then it flies on ahead of it. One whose link goes silent – its connection open,
 * nothing passing – is sent nothing that sets it moving until what it says is new, and counts as
 * lost once a command goes unanswered or nothing new has come from it for 10 s. Measured from where
 * the drones really are (the simulators' own positions, also while the cloud hears nothing from one).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { destinationPoint, haversineDistance, newItemId, type LatLon, type MissionPlan, type SwarmDto } from '@athena-sky/shared';
import { LinkClient, VirtualDrone } from '@athena-sky/simulator';
import { api, cutDataLink, signup, stallDataLink, startServer, Viewer, waitFor, type Session, type TestServer } from './helpers';

const HOME = { lat: 47.3977, lon: 8.5456 };
const at = (east: number, north: number) => destinationPoint(destinationPoint(HOME, 90, east), 0, north);
/** The first waypoint: the members are released from it together. */
const WP1 = at(0, 60);

/** take-off 30 m → 60 m N → 300 m N → home. */
const route = (): MissionPlan => ({
  home: { ...HOME, alt: 0 },
  items: [
    { id: newItemId(), type: 'takeoff', alt: 30 },
    { id: newItemId(), type: 'waypoint', ...WP1, alt: 30 },
    { id: newItemId(), type: 'waypoint', ...at(0, 300), alt: 30 },
    { id: newItemId(), type: 'rtl' },
  ],
  rallyPoints: [],
  geofence: null,
  defaultSpeed: 8,
  defaultAlt: 30,
});

/** One behind the other, 20 m apart (the formation's own spacing), on the leader's track. */
const LINE_HOMES = [at(0, 0), at(0, -20), at(0, -40)];
const ROW_HOMES = [at(0, 0), at(12, 0), at(24, 0), at(36, 0)];
const formation = (pattern: 'column' | 'grid', altStepM: number) => ({ mode: 'formation', pattern, spacingM: 20, altStepM, syncWaypoints: true, syncLanding: true });

interface Drone {
  id: string;
  name: string;
  client: LinkClient;
  sim: VirtualDrone;
  /** The commands it carried out. */
  taken: string[];
}

let s: TestServer;
let owner: Session;
let call: ReturnType<typeof api>;
let viewer: Viewer;
let missionId: string;
let org: string;
const drones: Drone[] = [];

beforeAll(async () => {
  s = await startServer({ utm: { intervalMs: 0, clearAfterMs: 600 } });
  owner = await signup(s.app, { name: 'Column Owner' });
  call = api(s.app, owner);
  org = `/api/v2/organisations/${owner.orgId}`;
  for (let i = 0; i < 4; i++) {
    const name = `Col-${i + 1}`;
    const created = (await call('POST', `${org}/drones`, { name, model: 'X4' })).json();
    // The fourth waits off the tracks until a grid takes it.
    const sim = new VirtualDrone({ home: i < 3 ? LINE_HOMES[i]! : at(-60, -60), groundAltMsl: 10, seed: 80 + i });
    const taken: string[] = [];
    const handle = sim.handleCommand.bind(sim);
    sim.handleCommand = (command, params) => {
      taken.push(command);
      return handle(command, params);
    };
    const client = new LinkClient({ url: `${s.wsBase}/api/v2/link`, key: created.linkKey, drone: sim, timeScale: 4, telemetryHz: 25 });
    client.start();
    drones.push({ id: created.id, name, client, sim, taken });
  }
  viewer = new Viewer(`${s.wsBase}/api/v2/live?org=${owner.orgId}`, { cookie: owner.cookie, origin: s.baseUrl });
  await viewer.opened;
  await waitFor(() => drones.every((d) => s.ctx.hub.droneState(d.id)?.telemetry), 15_000);
  missionId = (await call('POST', `${org}/missions`, { name: 'Long leg north', plan: route() })).json().id;
}, 30_000);

afterAll(async () => {
  viewer?.close();
  await Promise.all(drones.map((d) => d.client.stop()));
  await s.close();
});

/** Links cut or silenced by the test running (see `keep`). */
const cut: { back(): void }[] = [];
/** A cut or silenced link, back (once) when the test ends – also one that failed half way. */
const keep = (link: { back(): void }) => {
  let isBack = false;
  const handle = {
    back: () => {
      if (isBack) return;
      isBack = true;
      link.back();
    },
  };
  cut.push(handle);
  return handle;
};

// Every test flies the same drones: one that failed (or timed out) half way is put right for the
// next – its cut links connected again, its operation ended and its drones landed – so a failure
// is that test's alone.
afterEach(async () => {
  for (const link of cut.splice(0)) link.back();
  const ops = (await call('GET', `${org}/swarms`)).json() as SwarmDto[];
  for (const op of ops) if (!['completed', 'failed', 'aborted'].includes(op.state)) await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'end' });
  if (drones.every((d) => !d.sim.armed)) return;
  await waitFor(() => drones.every((d) => s.ctx.hub.droneState(d.id)?.online) || null, 20_000).catch(() => null);
  for (const d of drones) if (d.sim.armed) await call('POST', `${org}/drones/${d.id}/commands`, { command: 'land' });
  await waitFor(() => drones.every((d) => !d.sim.armed) || null, 120_000).catch(() => null);
}, 180_000);

const swarmUpdates = (id: string): SwarmDto[] => viewer.messages.filter((m) => m.type === 'swarm' && m.swarm.id === id).map((m) => m.swarm);
const latest = (id: string): SwarmDto => swarmUpdates(id).at(-1)!;
const memberOf = (op: SwarmDto, d: Drone) => op.members.find((m) => m.droneId === d.id)!;
const finalState = (id: string) => waitFor(() => swarmUpdates(id).find((x) => ['completed', 'failed', 'aborted'].includes(x.state)), 200_000);
const landed = (used: Drone[]) => waitFor(() => used.every((d) => !d.sim.armed), 120_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const action = (op: SwarmDto, name: string) => call('POST', `${org}/swarms/${op.id}/actions`, { action: name });

/** The drone loiters at a hold of its swarm mission (an unlimited loiter), in MISSION mode. */
const atHold = (d: Drone) => {
  const it = d.sim.mission?.items[d.sim.missionIndex];
  return d.sim.mode === 'MISSION' && it?.type === 'loiter' && !!it.unlimited && haversineDistance(d.sim.telemetry(), it as LatLon) < 3;
};
/** Not moving (paused, holding, loitering at a hold). */
const still = (d: Drone) => {
  const t = d.sim.telemetry();
  return t.inAir && t.groundSpeed < 0.5 && Math.abs(t.climbRate) < 0.5;
};

/**
 * Notes where the drones really are (their own positions, also while the cloud hears nothing from
 * one) every 50 ms; `closest(from)` is the closest approach of two of them airborne (above 3 m) since.
 */
function trueTracks(used: Drone[]): { stop(): void; closest(from: number): { distanceM: number; horizontalM: number; verticalM: number; afterS: number; pair: string } } {
  const samples: { t: number; ps: { lat: number; lon: number; alt: number; up: boolean }[] }[] = [];
  const timer = setInterval(() => {
    samples.push({
      t: Date.now(),
      ps: used.map((d) => {
        const t = d.sim.telemetry();
        return { lat: t.lat, lon: t.lon, alt: t.altRel, up: t.inAir && t.altRel > 3 };
      }),
    });
  }, 50);
  return {
    stop: () => clearInterval(timer),
    closest: (from) => {
      let best = { distanceM: Infinity, horizontalM: Infinity, verticalM: Infinity, afterS: 0, pair: '' };
      for (const { t, ps } of samples) {
        if (t < from) continue;
        for (let i = 0; i < ps.length; i++) {
          for (let j = i + 1; j < ps.length; j++) {
            const a = ps[i]!;
            const b = ps[j]!;
            if (!a.up || !b.up) continue;
            const h = haversineDistance(a, b);
            const v = Math.abs(a.alt - b.alt);
            const d = Math.hypot(h, v);
            if (d < best.distanceM) best = { distanceM: d, horizontalM: h, verticalM: v, afterS: Math.round((t - from) / 100) / 10, pair: `${used[i]!.name}/${used[j]!.name}` };
          }
        }
      }
      return best;
    },
  };
}

/**
 * Puts the first drones on the ground at `homes` with full batteries (a battery swap) and starts
 * them as a swarm; returns them by slot (0 = the leader). Waits until all are released from the
 * first waypoint and the leader is `intoLegM` on into the long leg north.
 */
async function launch(name: string, homes: LatLon[], options: ReturnType<typeof formation>, intoLegM = 60): Promise<{ op: SwarmDto; used: Drone[]; bySlot: Drone[] }> {
  const used = drones.slice(0, homes.length);
  await waitFor(() => used.every((d) => !d.sim.armed && !s.ctx.swarms.operationOf(d.id)), 60_000);
  for (const [i, d] of used.entries()) {
    d.sim.recharge();
    d.sim.lat = homes[i]!.lat;
    d.sim.lon = homes[i]!.lon;
    d.taken.length = 0;
  }
  await waitFor(() => used.every((d, i) => haversineDistance(s.ctx.hub.droneState(d.id)!.telemetry!, homes[i]!) < 0.5), 5_000);
  const created = await call('POST', `${org}/swarms`, { missionId, droneIds: used.map((d) => d.id), options, name, acceptWarnings: true });
  expect(created.statusCode, created.body).toBe(201);
  const op: SwarmDto = created.json();
  const bySlot = [...op.members].sort((a, b) => a.slot - b.slot).map((m) => used.find((d) => d.id === m.droneId)!);
  const started = await action(op, 'start');
  expect(started.statusCode, started.body).toBe(200);
  // Released from the first waypoint (sync points: above the take-off, the first waypoint).
  await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 2 && m.state === 'flying')), 90_000);
  await waitFor(() => (haversineDistance(bySlot[0]!.sim.telemetry(), WP1) >= intoLegM ? true : null), 60_000, 10);
  return { op, used, bySlot };
}

/** The operation's member runtime (to see who is ready to fly home). */
const runtime = (op: SwarmDto) =>
  (s.ctx.swarms as unknown as { ops: Map<string, { members: { droneId: string; homewardReady: boolean }[] }> }).ops.get(op.id);

/** Resumes once the cloud lets it (the lost one is back and its data new). */
const resumeOnceBack = (op: SwarmDto) => waitFor(async () => ((await action(op, 'resume')).statusCode === 200 ? true : null), 20_000, 500);

/** The notification that a member's data link is lost. */
const lostNote = (op: SwarmDto, d: Drone) =>
  viewer.wait((m) => m.type === 'notification' && m.notification.code === 'swarm_member_link_lost' && m.notification.data?.swarmId === op.id && m.notification.droneId === d.id);

/** What that notification says of a member paused as its data link was lost (as its message does). */
const lostSaid = (op: SwarmDto, d: Drone) =>
  `${d.name} in "${op.name}": data link lost – it is paused once it is back – until then it flies on to its next sync point and holds there. The others keep at least 10 m from where it may fly; return all home, land all or end the operation if it does not come back.`;

/** What it says of one lost while flying its mission (the operation not paused yet). */
const heldSaid = (op: SwarmDto, d: Drone) =>
  `${d.name} in "${op.name}": data link lost – it holds by itself at its next sync point, where the others wait for it. The others keep at least 10 m from where it may fly; return all home, land all or end the operation if it does not come back.`;

const MIN_M = 9.5; // 10 m between the ways – the drones' position and altitude hold wobble a little about them

describe('swarm members kept apart from one whose data link is lost', () => {
  it('"Pause all" as the rear of a column (no altitude step) is cut off: the others pause only ahead of where it may go; resuming waits for it', async () => {
    const { op, used, bySlot } = await launch('Column pause', LINE_HOMES, formation('column', 0));
    const [leader, middle, rear] = bySlot as [Drone, Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      // Cut as the pause is sent: the cloud may not know yet.
      const link = keep(cutDataLink(rear.client));
      const paused = await action(op, 'pause');
      expect(paused.statusCode, paused.body).toBe(200);
      expect(paused.json().state).toBe('paused');
      await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, rear).message === 'Data link lost – it is paused once it is back – until then it flies on to its next sync point and holds there'), 10_000);
      // Said as it was when its loss was told: before the pause (it holds by itself at its next sync
      // point), or after it – its pause owed, or on its way – as its message says it.
      expect([heldSaid(op, rear), lostSaid(op, rear)]).toContain((await lostNote(op, rear)).notification.message);
      // The one right ahead of it would stop in its way: it flies on until it is clear.
      expect(memberOf(latest(op.id), middle).message ?? '').toMatch(/^Pauses once that keeps it at least 10 m from where Col-\d may still go – it flies on with its mission until then, holding at its next sync point$|^$/);
      const refused = await action(op, 'resume');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toBe(`${rear.name} has no data link – resuming waits for it`);
      // It flies on to its next sync point and holds there; the others stop ahead of it.
      await waitFor(() => (atHold(rear) && still(leader) && still(middle) ? true : null), 60_000);
      const north = (d: Drone) => haversineDistance(at(0, -100), d.sim.telemetry());
      expect(north(middle) - north(rear)).toBeGreaterThan(MIN_M);
      expect(north(leader) - north(middle)).toBeGreaterThan(MIN_M);
      // Back: all three go on together and finish.
      link.back();
      await resumeOnceBack(op);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done']);
      await landed(used);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);

  it('"Pause all" while the rear of a column has gone silent (its connection open): unanswered, it counts as lost – it stays in the operation and the others wait for it', async () => {
    const { op, used, bySlot } = await launch('Column pause, silent', LINE_HOMES, formation('column', 0));
    const [leader, middle, rear] = bySlot as [Drone, Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      // Its link computer still answers the cloud's keepalive – its connection stays open – while
      // nothing of the drone passes either way: the cloud sees only that nothing new comes from it.
      const link = keep(stallDataLink(rear.client, { pongs: true }));
      await waitFor(() => s.ctx.hub.dataLate(rear.id), 10_000);
      expect(s.ctx.hub.isOnline(rear.id)).toBe(true);
      const asked = Date.now();
      const paused = await action(op, 'pause');
      expect(paused.statusCode, paused.body).toBe(200);
      // The answer does not wait for one that sends nothing.
      expect(Date.now() - asked).toBeLessThan(5_000);
      // Its pause unanswered (10 s) – or nothing new from it for 10 s, whichever comes first: its
      // data link counts as lost – it stays in the operation.
      await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, rear).message === 'Data link lost – it is paused once it is back – until then it flies on to its next sync point and holds there'), 20_000);
      // (Its connection still open: its pause unanswered is what told.)
      expect(s.ctx.hub.isOnline(rear.id)).toBe(true);
      // Said as its message says it (its pause was on its way as its link counted as lost).
      expect((await lostNote(op, rear)).notification.message).toBe(lostSaid(op, rear));
      expect(memberOf(latest(op.id), rear).state).not.toBe('detached');
      const refused = await action(op, 'resume');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toBe(`${rear.name} has no data link – resuming waits for it`);
      await waitFor(() => (atHold(rear) && still(leader) && still(middle) ? true : null), 60_000);
      // Back over the same connection (still open): new data from it – all three go on together and finish.
      expect(s.ctx.hub.isOnline(rear.id)).toBe(true);
      link.back();
      await resumeOnceBack(op);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done']);
      await landed(used);
      const notes = viewer.messages.filter((m) => m.type === 'notification' && m.notification.data?.swarmId === op.id).map((m) => m.notification.code);
      expect(notes.filter((c: string) => c === 'swarm_member_link_lost')).toHaveLength(1);
      expect(notes).not.toContain('swarm_member_detached');
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);

  it('"Return all" with the rear of a column cut off: none climbs in its way; the others wait at their return altitudes until it is back, then all fly home', async () => {
    const { op, used, bySlot } = await launch('Column return', LINE_HOMES, formation('column', 5));
    const [leader, middle, rear] = bySlot as [Drone, Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      const link = keep(cutDataLink(rear.client));
      await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, rear).message?.startsWith('Data link lost')), 10_000);
      const before = rear.taken.length;
      const ret = await action(op, 'rtl');
      expect(ret.statusCode, ret.body).toBe(200);
      const dto: SwarmDto = ret.json();
      expect(dto).toMatchObject({ state: 'returning', message: 'Climbing to separate return altitudes' });
      expect(memberOf(dto, rear)).toMatchObject({ state: 'returning', message: 'Data link lost – it is sent on its way home once it is back – the others wait for it at their next step home' });
      // The two ahead of it would climb through its way: each flies on with its mission until clear of it.
      expect(memberOf(dto, middle).message).toMatch(/^Climbs to its return altitude once that keeps it at least 10 m from where Col-\d may still go – it flies on with its mission until then/);
      expect(memberOf(dto, leader).message).toMatch(/^Climbs to its return altitude once that keeps it at least 10 m from where Col-\d may still go – it flies on with its mission until then/);
      // It holds at its next sync point; the others climb and wait – nobody flies home.
      const rt = runtime(op)!;
      await waitFor(() => (atHold(rear) && rt.members.every((m) => m.droneId === rear.id || m.homewardReady) ? true : null), 60_000);
      await sleep(1500);
      expect(latest(op.id).message).toBe('Climbing to separate return altitudes');
      expect(rear.taken.length).toBe(before);
      // Back: it climbs, then all fly home and land together.
      link.back();
      await waitFor(() => swarmUpdates(op.id).find((u) => u.message === 'Flying home, each drone at its own altitude'), 60_000);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done']);
      await landed(used);
      expect(rear.taken.slice(before)).toEqual(['goto', 'goto', 'land']);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);

  it('"Return all" while the rear of a column sends nothing new (its connection open): it is sent nothing until its data is new – nothing new for 10 s, its data link counts as lost; the two ahead climb where neither keeps the other from climbing – all fly home', async () => {
    const { op, used, bySlot } = await launch('Column return, silent', LINE_HOMES, formation('column', 5));
    const [leader, middle, rear] = bySlot as [Drone, Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      // Its link computer still answers the cloud's keepalive – its connection stays open – while
      // nothing of the drone passes either way: the cloud sees only that nothing new comes from it.
      const link = keep(stallDataLink(rear.client, { pongs: true }));
      await waitFor(() => s.ctx.hub.dataLate(rear.id), 10_000);
      const before = rear.taken.length;
      const ret = await action(op, 'rtl');
      expect(ret.statusCode, ret.body).toBe(200);
      const dto: SwarmDto = ret.json();
      expect(dto).toMatchObject({ state: 'returning', message: 'Climbing to separate return altitudes' });
      // What it does is not known: it is sent nothing – it stays in the operation.
      expect(memberOf(dto, rear)).toMatchObject({ state: 'returning', message: 'No new data – it is sent on its way home once its data is new – the others wait for it at their next step home' });
      // Nothing new from it for 10 s – nothing was sent to it – and its data link counts as lost
      // (its connection still open): said once, as its message says it.
      const lost = 'Data link lost – it is sent on its way home once it is back – the others wait for it at their next step home';
      await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, rear).message === lost), 15_000);
      expect(s.ctx.hub.isOnline(rear.id)).toBe(true);
      expect((await lostNote(op, rear)).notification.message).toBe(
        `${rear.name} in "${op.name}": data link lost – it is sent on its way home once it is back – the others wait for it at their next step home. The others keep at least 10 m from where it may fly; return all home, land all or end the operation if it does not come back.`,
      );
      // The middle one, held back by it, flies on to its sync point and climbs there; the leader
      // climbs where it does not keep the middle one from climbing through its altitude – both get
      // to their return altitudes, horizontally well apart.
      const rt = runtime(op)!;
      await waitFor(() => (rt.members.every((m) => m.droneId === rear.id || m.homewardReady) ? true : null), 60_000);
      expect(haversineDistance(leader.sim.telemetry(), middle.sim.telemetry())).toBeGreaterThan(15);
      await sleep(1500);
      expect(latest(op.id).message).toBe('Climbing to separate return altitudes');
      expect(rear.taken.length).toBe(before);
      // Back: it climbs, then all fly home and land.
      link.back();
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done']);
      await landed(used);
      expect(rear.taken.slice(before)).toEqual(['goto', 'goto', 'land']);
      const notes = viewer.messages.filter((m) => m.type === 'notification' && m.notification.data?.swarmId === op.id).map((m) => m.notification.code);
      expect(notes.filter((c: string) => c === 'swarm_member_link_lost')).toHaveLength(1);
      expect(notes).not.toContain('swarm_member_detached');
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);

  it('"Land all" with a rear member of a grid of four cut off: the one ahead on its track lands only clear of it; it lands once back', async () => {
    const { op, used, bySlot } = await launch('Grid land', ROW_HOMES, formation('grid', 5));
    // Rows of two: slot 2 flies behind slot 0, on its track.
    const rear = bySlot[2]!;
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      const link = keep(cutDataLink(rear.client));
      await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, rear).message?.startsWith('Data link lost')), 10_000);
      const before = rear.taken.length;
      const landing = await action(op, 'land');
      expect(landing.statusCode, landing.body).toBe(200);
      expect(memberOf(landing.json(), rear)).toMatchObject({ state: 'returning', message: 'Data link lost – it is told to land once it is back, unless it has landed by then' });
      // The others land; it holds at its next sync point – the operation is not over.
      await waitFor(() => (used.every((d) => d === rear || !d.sim.armed) && atHold(rear) ? true : null), 120_000);
      await sleep(1000);
      expect(latest(op.id).state).toBe('returning');
      expect(rear.taken.length).toBe(before);
      // Back: told to land, where it is.
      const held = { lat: rear.sim.lat, lon: rear.sim.lon };
      link.back();
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done', 'done']);
      await landed(used);
      expect(rear.taken.slice(before)).toEqual(['land']);
      expect(haversineDistance(rear.sim.telemetry(), held)).toBeLessThan(3);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);

  it('"End" on the way home while the rear of a column is cut off (no altitude step): each returns by itself once clear – it once it is back', async () => {
    const { op, used, bySlot } = await launch('Column end', LINE_HOMES, formation('column', 0));
    const rear = bySlot[2]!;
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      const link = keep(cutDataLink(rear.client));
      await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, rear).message?.startsWith('Data link lost')), 10_000);
      const before = rear.taken.length;
      expect((await action(op, 'rtl')).statusCode).toBe(200);
      const rt = runtime(op)!;
      await waitFor(() => (atHold(rear) && rt.members.every((m) => m.droneId === rear.id || m.homewardReady) ? true : null), 60_000);
      // Ended while the others wait at their return altitudes for it: each finishes its way home by
      // itself (RTL) once that is clear of where the others may go – it once it is back.
      const ended = await action(op, 'end');
      expect(ended.statusCode, ended.body).toBe(200);
      const dto: SwarmDto = ended.json();
      expect(dto.state).toBe('aborted');
      const pending = /– ([^–]+?) returns? home once (it|they) can be told and that keeps (it|them) at least 10 m from where the others may go/.exec(dto.message ?? '');
      expect(pending, dto.message ?? '').not.toBeNull();
      const waiting = pending![1]!.split(', ');
      expect(waiting).toContain(rear.name);
      // Those whose way home is clear of where it may go fly home now (RTL); the others wait where they are.
      await sleep(20_000);
      for (const d of used) {
        if (d === rear) continue;
        if (waiting.includes(d.name)) expect(d.sim.armed && d.sim.mode === 'HOLD', `${d.name} waits`).toBe(true);
        else expect(d.taken, d.name).toContain('rtl');
      }
      expect(rear.taken.length).toBe(before);
      // Back: it returns home; then the way home is clear for those that waited.
      link.back();
      await landed(used);
      expect(rear.taken.slice(before)).toEqual(['rtl']);
      for (const d of used) expect(d.taken.filter((c) => c === 'rtl'), d.name).toHaveLength(1);
      for (const [i, d] of bySlot.entries()) expect(haversineDistance(d.sim.telemetry(), LINE_HOMES[used.indexOf(d)]!), `${d.name} (slot ${i}) home`).toBeLessThan(3);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);
});
