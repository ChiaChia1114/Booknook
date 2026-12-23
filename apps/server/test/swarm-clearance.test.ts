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
 * The drone says a new mode late – as a flight controller that says it once a second (its
 * heartbeat): set flying its mission again from a hold, it still says it holds for `ms` (real time)
 * while it flies on. While `busy` is set, it refuses a resume.
 */
const modeSaidLate = (d: Drone, ms: number) => {
  const sim = d.sim;
  const handle = sim.handleCommand;
  const said = { busy: false };
  let until = 0;
  sim.handleCommand = (command, params) => {
    if (command === 'mission_resume' && said.busy) return { result: 'rejected', message: 'Busy' };
    const before = sim.mode;
    const r = handle(command, params);
    if (command === 'mission_resume' && r.result === 'accepted' && before !== 'MISSION') until = Date.now() + ms;
    return r;
  };
  sim.telemetry = () => {
    const t = VirtualDrone.prototype.telemetry.call(sim);
    return Date.now() < until && t.mode === 'MISSION' ? { ...t, mode: 'HOLD' } : t;
  };
  keep({
    back: () => {
      sim.handleCommand = handle;
      Reflect.deleteProperty(sim, 'telemetry');
    },
  });
  return said;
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

/** Names as the operation lists them: "A", "A and B", "A, B and C". */
const listed = (ms: readonly { name: string }[]) => (ms.length <= 1 ? (ms[0]?.name ?? '') : `${ms.slice(0, -1).map((m) => m.name).join(', ')} and ${ms[ms.length - 1]!.name}`);

/** What that notification says of a member paused as its data link was lost (as its message does). */
const lostSaid = (op: SwarmDto, d: Drone) =>
  `${d.name} in "${op.name}": data link lost – it is paused once it is back – until then it flies on to its next sync point and holds there. The others keep at least 10 m from where it may fly. If it does not come back, the others go on waiting for it – after Return all at their next step home, after Land all or End wherever their way would come within 10 m of where it may go: once you know where it is (landed, or out of their way), leave it out and they no longer wait for it.`;

/** What it says of one lost while flying its mission (the operation not paused yet). */
const heldSaid = (op: SwarmDto, d: Drone) =>
  `${d.name} in "${op.name}": data link lost – it holds by itself at its next sync point, where the others wait for it. The others keep at least 10 m from where it may fly. If it does not come back, the others go on waiting for it – after Return all at their next step home, after Land all or End wherever their way would come within 10 m of where it may go: once you know where it is (landed, or out of their way), leave it out and they no longer wait for it.`;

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
      // The one right ahead of it would stop in its way: it flies on until it is clear – saying, if
      // it is the lost one it keeps clear of, that this waits until it is back (once the cloud knows).
      expect(memberOf(latest(op.id), middle).message ?? '').toMatch(/^Pauses once that keeps it at least 10 m from where (Col-\d) may still go( – \1 has no data link: this waits until it is back, or until you leave it out)? – it flies on with its mission until then, holding at its next sync point$|^$/);
      const refused = await action(op, 'resume');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toBe(`${rear.name} has no data link – resuming waits for it; once you know where it is, leave it out (or return all home, land all, end the operation)`);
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
      expect(refused.json().message).toBe(`${rear.name} has no data link – resuming waits for it; once you know where it is, leave it out (or return all home, land all, end the operation)`);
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
      // The operation says who is held up – all three: the two ahead of it, and it.
      expect(dto).toMatchObject({ state: 'returning', message: `Climbing to separate return altitudes – ${listed(dto.members)} are held up (see their message)` });
      expect(memberOf(dto, rear)).toMatchObject({ state: 'returning', message: 'Data link lost – it is sent on its way home once it is back – the others wait for it at their next step home' });
      // The two ahead of it would climb through its way: each flies on with its mission until clear of
      // it – held back by it, saying that this waits for it as it has no data link – or held back by
      // the other one ahead, whichever is found first.
      const climbs = (by: Drone) =>
        `Climbs to its return altitude once that keeps it at least 10 m from where ${by.name} may still go${by === rear ? ` – ${rear.name} has no data link: this waits until it is back, or until you leave it out` : ''} – it flies on with its mission until then, holding at its next sync point`;
      expect([climbs(rear), climbs(leader)]).toContain(memberOf(dto, middle).message);
      expect([climbs(rear), climbs(middle)]).toContain(memberOf(dto, leader).message);
      // It holds at its next sync point; the others climb and wait – nobody flies home.
      const rt = runtime(op)!;
      await waitFor(() => (atHold(rear) && rt.members.every((m) => m.droneId === rear.id || m.homewardReady) ? true : null), 60_000);
      await sleep(1500);
      expect(latest(op.id).message).toBe(`Climbing to separate return altitudes – ${rear.name} is held up (see its message)`);
      for (const m of [leader, middle]) expect(memberOf(latest(op.id), m).message).toBe(`At its return altitude – waits for ${rear.name} before flying home`);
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
      // Held up: it (no new data), and whichever of the two ahead climbs only once clear of it (the
      // operation lists them in its order – the rear one may be named anywhere in it).
      expect(dto.state).toBe('returning');
      const held = /^Climbing to separate return altitudes – (.+) (?:is|are) held up \(see (?:its|their) message\)$/.exec(dto.message ?? '');
      expect(held, dto.message ?? '').not.toBeNull();
      expect(held![1]!.split(/, | and /)).toContain(rear.name);
      // What it does is not known: it is sent nothing – it stays in the operation.
      expect(memberOf(dto, rear)).toMatchObject({ state: 'returning', message: 'No new data – it is sent on its way home once its data is new – the others wait for it at their next step home' });
      // Nothing new from it for 10 s – nothing was sent to it – and its data link counts as lost
      // (its connection still open): said once, as its message says it.
      const lost = 'Data link lost – it is sent on its way home once it is back – the others wait for it at their next step home';
      await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, rear).message === lost), 15_000);
      expect(s.ctx.hub.isOnline(rear.id)).toBe(true);
      expect((await lostNote(op, rear)).notification.message).toBe(
        `${rear.name} in "${op.name}": data link lost – it is sent on its way home once it is back – the others wait for it at their next step home. The others keep at least 10 m from where it may fly. If it does not come back, the others go on waiting for it – after Return all at their next step home, after Land all or End wherever their way would come within 10 m of where it may go: once you know where it is (landed, or out of their way), leave it out and they no longer wait for it.`,
      );
      // The middle one, held back by it, flies on to its sync point and climbs there; the leader
      // climbs where it does not keep the middle one from climbing through its altitude – both get
      // to their return altitudes, horizontally well apart.
      const rt = runtime(op)!;
      await waitFor(() => (rt.members.every((m) => m.droneId === rear.id || m.homewardReady) ? true : null), 60_000);
      expect(haversineDistance(leader.sim.telemetry(), middle.sim.telemetry())).toBeGreaterThan(15);
      await sleep(1500);
      expect(latest(op.id).message).toBe(`Climbing to separate return altitudes – ${rear.name} is held up (see its message)`);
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
      // Each says what it does from now on: home now, or once that is clear – of the drone named, and
      // why that may not end (the one cut off: until it is back, or left out); it once it is back.
      for (const d of used) {
        const said = memberOf(dto, d).message;
        if (d === rear) expect(said).toBe('Data link lost – it flies home by itself (RTL) once it is back and that keeps it at least 10 m from where the others may go');
        else if (!waiting.includes(d.name)) expect(said, d.name).toBe('Flies home by itself (RTL)');
        else {
          const by = /^It flies home by itself \(RTL\) once that keeps it at least 10 m from where (Col-\d) may go( – \1 has no data link: this waits until it is back, or until you leave it out)?$/.exec(said ?? '');
          expect(by, `${d.name}: ${said}`).not.toBeNull();
          expect(by![1], said!).not.toBe(d.name);
          expect(!!by![2], said!).toBe(by![1] === rear.name);
        }
      }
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

  it('"End" while a grid of four is paused (no altitude step): each goes on with its mission by itself, as the confirmation says – one at a time where their ways on meet, one busy as it ended once it takes it – and lands at its home; flying their plan, they fly as one operation all along – also while one set going still says it holds (its new mode said a second late) – no separation alert', async () => {
    const { op, used, bySlot } = await launch('Grid paused end', ROW_HOMES, formation('grid', 0));
    const leader = bySlot[0]!;
    const tracks = trueTracks(used);
    const from = Date.now();
    const seen = viewer.messages.length;
    // As the UTM monitor sees them, 100 times a second: any two in the air are one operation's (the
    // swarm's separation) – counted, each time one flies its mission while the cloud's last word from
    // it says it holds.
    const apart = new Set<string>();
    const saidLate = new Map<string, number>();
    const sampler = setInterval(() => {
      const air = used.filter((d) => s.ctx.hub.droneState(d.id)?.telemetry?.inAir);
      for (const d of air) if (d.sim.mode === 'MISSION' && s.ctx.hub.droneState(d.id)?.telemetry?.mode === 'HOLD') saidLate.set(d.name, (saidLate.get(d.name) ?? 0) + 1);
      for (const [i, x] of air.entries()) for (const y of air.slice(i + 1)) if (!s.ctx.swarms.sameOperation(x.id, y.id)) apart.add(`${x.name}/${y.name}`);
    }, 10);
    try {
      expect((await action(op, 'pause')).statusCode).toBe(200);
      await waitFor(() => (used.every(still) ? true : null), 30_000);
      // Each says a new mode a second late (250 ms here, at 4× time); the leader is busy as the
      // operation ends – it refuses to go on.
      const said = new Map(used.map((d) => [d, modeSaidLate(d, 250)]));
      const before = used.map((d) => d.taken.length);
      said.get(leader)!.busy = true;
      const ended = await action(op, 'end');
      said.get(leader)!.busy = false;
      expect(ended.statusCode, ended.body).toBe(200);
      const dto: SwarmDto = ended.json();
      expect(dto.state).toBe('aborted');
      // Nothing else said than who goes on later: the leader – and a rear one whose way on runs
      // through where the one ahead of it holds; one or more went on as it ended.
      const later = /^Ended by Column Owner – (.+) go(?:es)? on (?:by itself|one at a time) once (?:its way on is|their ways on are) at least 10 m from where the others may go$/.exec(dto.message ?? '');
      expect(later, dto.message ?? '').not.toBeNull();
      const waiting = later![1]!.split(', ');
      expect(waiting).toContain(leader.name);
      expect(waiting.length, dto.message ?? '').toBeLessThan(used.length);
      // Each says what it does from now on: one going on later – once its way on is clear (of the
      // one in it, if any); the others nothing – they fly their missions, nothing waited for.
      for (const m of dto.members) {
        if (!waiting.includes(m.name)) expect(m.message, m.name).toBeNull();
        else {
          const by = /^Goes on with its mission by itself once its way on is at least 10 m from where (.+) may go$/.exec(m.message ?? '');
          expect(by, `${m.name}: ${m.message}`).not.toBeNull();
          expect(['the others', ...used.map((d) => d.name).filter((n) => n !== m.name)], m.message!).toContain(by![1]);
        }
      }
      // Each flies its mission to its end – released from its holds ahead – and lands at its home.
      await landed(used);
      for (const [i, d] of used.entries()) {
        const since = d.taken.slice(before[i]);
        expect(since.length, d.name).toBeGreaterThan(0);
        expect(since.every((c) => c === 'mission_resume'), `${d.name}: ${since.join(', ')}`).toBe(true);
        expect(haversineDistance(d.sim.telemetry(), ROW_HOMES[i]!), `${d.name} home`).toBeLessThan(3);
      }
    } finally {
      clearInterval(sampler);
      tracks.stop();
    }
    expect([...apart]).toEqual([]);
    // Said late: the leader, set going once it took it; others, set going as the operation ended.
    expect(saidLate.get(leader.name) ?? 0, JSON.stringify([...saidLate])).toBeGreaterThan(0);
    expect([...saidLate.keys()].filter((n) => n !== leader.name).length, JSON.stringify([...saidLate])).toBeGreaterThan(0);
    const ids = new Set(used.map((d) => d.id));
    const alerts = viewer.messages
      .slice(seen)
      .filter((m) => m.type === 'notification' && m.notification.code === 'loss_of_separation' && ids.has(m.notification.droneId ?? ''));
    expect(alerts.map((m) => (m.type === 'notification' ? m.notification.message : ''))).toEqual([]);
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);
});

describe('steps told to a swarm in flight, all of it heard', () => {
  /** How far a drone has still to go on the leg north, before its next sync point (m). */
  const toHold = (d: Drone) => haversineDistance(d.sim.telemetry(), at(0, 300));

  it('"Pause all" in a column 11 m apart, long before the next sync point: each stops at once, none nearer to another than planned – and all land from there', async () => {
    const { op, used } = await launch('Column 11 m', LINE_HOMES, { ...formation('column', 0), spacingM: 11 }, 40);
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      const paused = await action(op, 'pause');
      expect(paused.statusCode, paused.body).toBe(200);
      await waitFor(() => (used.every((d) => d.sim.mode === 'HOLD' && still(d)) ? true : null), 5_000);
      for (const d of used) expect(toHold(d), d.name).toBeGreaterThan(80);
      expect(latest(op.id).members.map((m) => [m.state, m.message])).toEqual(used.map(() => ['paused', null]));
      expect((await action(op, 'land')).statusCode).toBe(200);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      await landed(used);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);

  it('"Land all" in a column flown stacked – 4 m apart from above, 10 m between their altitudes: those behind stop where they are, and land one after the other – none through the air another still holds in', async () => {
    const { op, used } = await launch('Stacked column', LINE_HOMES, { ...formation('column', 10), spacingM: 4 }, 40);
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      const landing = await action(op, 'land');
      expect(landing.statusCode, landing.body).toBe(200);
      // One held back from landing stops first, saying why, long before its next sync point.
      const says = /^Lands once that keeps it at least 10 m from where Col-\d may still go – stopped where it is until then(: flying on would take it nearer to where Col-\d may have stopped)?$/;
      await waitFor(() => swarmUpdates(op.id).find((u) => u.members.some((m) => says.test(m.message ?? ''))), 5_000);
      await waitFor(() => (used.every((d) => d.sim.mode !== 'MISSION') ? true : null), 5_000);
      for (const d of used) expect(toHold(d), d.name).toBeGreaterThan(80);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.map((m) => m.state)).toEqual(used.map(() => 'done'));
      await landed(used);
      expect(used.filter((d) => d.taken.includes('mission_pause')).length).toBeGreaterThan(0);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);
});
