/**
 * Swarm members kept clear of the drones of the operation that do not fly with them as planned,
 * flown at real time (time scale 1). A PX4 drone's own data-link failsafe flies it home by itself 10 s
 * after its link is lost; the cloud sees that nothing new comes from a silent one after 3 s, and from
 * then on the others keep clear of where that failsafe may fly it – before it does:
 *  - held, a member whose link goes silent may fly home straight through the others: those in that
 *    way home are moved up (or down) out of it first; once the operator knows where it is (down) and
 *    leaves it out, they go back – and the operation can finish; ended meanwhile, they go on with
 *    their missions only once it is left out – which the ended operation says too;
 *  - a member a pilot takes out of the operation (a hold) stays where it is: the one behind it gives
 *    way short of it, and a step home that would come within 10 m of it waits – said so, by whom and
 *    until when – until the pilot has it out of the way;
 *  - one whose link goes silent while it flies on with its mission may fly past a member giving way
 *    to it: that member is moved up out of its way first and waits for it, the one behind (heard)
 *    keeps behind the place it left; heard again before it comes by, it is behind as planned (on from
 *    the next sync points too, it follows that member, which gives way to it no more) – heard again
 *    too late to stop short of it, it flies on under it: that member stays up until it is by, then
 *    goes back and gives way to it there;
 *  - one whose link is quiet for a few seconds only, as it is told to pause: the pause went nowhere
 *    – it stays in the operation, not said to be lost (it is back by then), and is paused once it
 *    has told where it is in its mission; silent again before that, its link is lost – said then;
 *  - one giving way whose answer to its pause is lost (taken): back and paused, it still gives way,
 *    and goes on once its way is clear; one whose pause itself was lost: back and flying on, it no
 *    longer gives way – the one behind, kept clear of it meanwhile, goes on.
 * Measured from where the drones really are (the simulators' own positions, also while the cloud
 * hears nothing from one).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { destinationPoint, haversineDistance, newItemId, type LatLon, type MissionPlan, type SwarmDto } from '@athena-sky/shared';
import { LinkClient, VirtualDrone } from '@athena-sky/simulator';
import { api, dropProgress, recordCommands, signup, stallDataLink, startServer, Viewer, waitFor, type Session, type TestServer } from './helpers';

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

/** As `route`, on to 420 m N after 300 m N (a sync point too) before home. */
const routeOn = (): MissionPlan => {
  const plan = route();
  plan.items.splice(3, 0, { id: newItemId(), type: 'waypoint', ...at(0, 420), alt: 30 });
  return plan;
};

/**
 * One behind the other, 20 m apart (the formation's own spacing), on the leader's track – no altitude
 * step: all at 30 m. The fourth flies only in a column of four.
 */
const LINE_HOMES = [at(0, 0), at(0, -20), at(0, -40), at(0, -60)];
const COLUMN = { mode: 'formation', pattern: 'column', spacingM: 20, altStepM: 0, syncWaypoints: true, syncLanding: true };

interface Drone {
  id: string;
  name: string;
  client: LinkClient;
  sim: VirtualDrone;
}

let s: TestServer;
let owner: Session;
let call: ReturnType<typeof api>;
let viewer: Viewer;
let missionId: string;
let onwardId: string;
let org: string;
const drones: Drone[] = [];

beforeAll(async () => {
  s = await startServer({ utm: { intervalMs: 0, clearAfterMs: 600 } });
  owner = await signup(s.app, { name: 'Failsafe Owner' });
  call = api(s.app, owner);
  org = `/api/v2/organisations/${owner.orgId}`;
  for (let i = 0; i < 4; i++) {
    const name = `Way-${i + 1}`;
    const created = (await call('POST', `${org}/drones`, { name, model: 'X4' })).json();
    const sim = new VirtualDrone({ home: LINE_HOMES[i]!, groundAltMsl: 10, seed: 90 + i });
    // Real time: the drone's own failsafe 10 s after its link is lost is 10 s here too.
    const client = new LinkClient({ url: `${s.wsBase}/api/v2/link`, key: created.linkKey, drone: sim, timeScale: 1, telemetryHz: 10 });
    client.start();
    drones.push({ id: created.id, name, client, sim });
  }
  viewer = new Viewer(`${s.wsBase}/api/v2/live?org=${owner.orgId}`, { cookie: owner.cookie, origin: s.baseUrl });
  await viewer.opened;
  await waitFor(() => drones.every((d) => s.ctx.hub.droneState(d.id)?.telemetry), 15_000);
  missionId = (await call('POST', `${org}/missions`, { name: 'Long leg north', plan: route() })).json().id;
  onwardId = (await call('POST', `${org}/missions`, { name: 'Long leg north, then on', plan: routeOn() })).json().id;
}, 30_000);

afterAll(async () => {
  viewer?.close();
  await Promise.all(drones.map((d) => d.client.stop()));
  await s.close();
});

/** Links silenced by the test running: back (once) when the test ends – also one that failed half way. */
const silenced: { back(): void }[] = [];
const keep = (link: { back(): void }) => {
  let isBack = false;
  const handle = {
    back: () => {
      if (isBack) return;
      isBack = true;
      link.back();
    },
  };
  silenced.push(handle);
  return handle;
};

// Every test flies the same drones: one that failed (or timed out) half way is put right for the
// next – its silenced links back, its operation ended and its drones landed.
afterEach(async () => {
  for (const link of silenced.splice(0)) link.back();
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
const landed = (used: Drone[]) => waitFor(() => used.every((d) => !d.sim.armed), 150_000);
const action = (op: SwarmDto, name: string) => call('POST', `${org}/swarms/${op.id}/actions`, { action: name });
/** Names as the operation lists them: "A", "A and B", "A, B and C". */
const listed = (ms: readonly { name: string }[]) => (ms.length <= 1 ? (ms[0]?.name ?? '') : `${ms.slice(0, -1).map((m) => m.name).join(', ')} and ${ms[ms.length - 1]!.name}`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** How far north of the leader's home the drone really is (m; the column's track runs north from there). */
const north = (d: Drone) => {
  const t = d.sim.telemetry();
  return haversineDistance(t, HOME) * Math.sign(t.lat - HOME.lat);
};

/** Not moving (paused, holding). */
const still = (d: Drone) => {
  const t = d.sim.telemetry();
  return t.inAir && t.groundSpeed < 0.5 && Math.abs(t.climbRate) < 0.5;
};

/**
 * From the first pause the drone is sent on – which it takes (`takes`), or which goes nowhere – what it
 * says goes nowhere, its answer too, until `back`; all else it is sent still reaches it, and it does
 * not notice: no failsafe of its own.
 */
function muteFromPause(client: LinkClient, takes = true): { back(): void; muted(): boolean } {
  const ws = (client as unknown as { ws: { send(data: unknown, ...rest: unknown[]): void; emit(event: string, ...args: unknown[]): boolean } }).ws;
  const own = ws as unknown as Record<string, unknown>;
  const send = ws.send;
  const emit = ws.emit;
  let muted = false;
  own.emit = function (this: unknown, event: string, ...args: unknown[]) {
    if (event === 'message' && !muted && String(args[0]).includes('"mission_pause"')) {
      muted = true;
      if (!takes) return false;
    }
    return emit.call(this, event, ...args);
  };
  own.send = (data: unknown, ...rest: unknown[]) => {
    if (!muted) send.call(ws, data, ...rest);
  };
  return {
    back: () => {
      delete own.send;
      delete own.emit;
    },
    muted: () => muted,
  };
}

/**
 * Notes where the drones really are every 50 ms; `closest(from)` is the closest approach of two of
 * them airborne (above 3 m) since.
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
 * Puts `count` drones on the ground at their homes with full batteries (a battery swap) and starts
 * them as a column – asked for rear first if `rearFirst` (the operation goes through its members in
 * the order asked for); returns them by slot (0 = the leader). Waits until all are released from the
 * first waypoint and the leader is 60 m on into the long leg north.
 */
async function launch(name: string, options: Record<string, unknown> = COLUMN, count = 3, rearFirst = false, mission = missionId): Promise<{ op: SwarmDto; used: Drone[]; bySlot: Drone[] }> {
  const used = drones.slice(0, count);
  await waitFor(() => used.every((d) => !d.sim.armed && !s.ctx.swarms.operationOf(d.id)), 60_000);
  for (const [i, d] of used.entries()) {
    d.sim.recharge();
    d.sim.lat = LINE_HOMES[i]!.lat;
    d.sim.lon = LINE_HOMES[i]!.lon;
  }
  await waitFor(() => used.every((d, i) => haversineDistance(s.ctx.hub.droneState(d.id)!.telemetry!, LINE_HOMES[i]!) < 0.5), 5_000);
  const droneIds = used.map((d) => d.id);
  if (rearFirst) droneIds.reverse();
  const created = await call('POST', `${org}/swarms`, { missionId: mission, droneIds, options, name, acceptWarnings: true });
  expect(created.statusCode, created.body).toBe(201);
  const op: SwarmDto = created.json();
  const bySlot = [...op.members].sort((a, b) => a.slot - b.slot).map((m) => used.find((d) => d.id === m.droneId)!);
  const started = await action(op, 'start');
  expect(started.statusCode, started.body).toBe(200);
  await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 2 && m.state === 'flying')), 120_000);
  await waitFor(() => (haversineDistance(bySlot[0]!.sim.telemetry(), WP1) >= 60 ? true : null), 60_000, 10);
  return { op, used, bySlot };
}

const MIN_M = 9.5; // 10 m between the ways – the drones' position and altitude hold wobble a little about them

/** A member's message as its link counts as lost: heard from again by then (not judged yet) – and not. */
const HEARD_AGAIN = 'Its data link was lost for a while – heard again, it is paused once it has told where it is in its mission';
const LOST_PAUSE = 'Data link lost – it is paused once it is back – until then it flies on to its next sync point and holds there';
/** The notifications of an operation (their codes), in the order they came. */
const notesOf = (op: SwarmDto): string[] => viewer.messages.filter((m) => m.type === 'notification' && m.notification.data?.swarmId === op.id).map((m) => m.notification.code);

describe('swarm members kept clear of drones not flying with them as planned (real time)', () => {
  it('held, a member whose link goes silent may be flown home by its own failsafe: the two in that way are moved up out of it first – left out once down, they go back and land', async () => {
    const { op, used, bySlot } = await launch('Failsafe way home');
    const [leader, middle, rear] = bySlot as [Drone, Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      const paused = await action(op, 'pause');
      expect(paused.statusCode, paused.body).toBe(200);
      await waitFor(() => (used.every(still) ? true : null), 30_000);
      const alt = (d: Drone) => d.sim.telemetry().altRel;
      const pausedAt = new Map([middle, rear].map((d) => [d, alt(d)]));
      // The leader's link goes silent – its connection stays open, nothing passes. In 10 s its own
      // failsafe flies it home: straight back over the two behind it, at their altitude.
      const silentAt = Date.now();
      keep(stallDataLink(leader.client, { pongs: true }));
      const movedText = new RegExp(`^Moved up to (\\d+) m, out of where ${leader.name} may go – ${leader.name} has no data link: this waits until it is back, or until you leave it out – it goes back once its place is clear$`);
      const moved = await waitFor(() => swarmUpdates(op.id).find((u) => [middle, rear].every((d) => movedText.test(memberOf(u, d).message ?? ''))), 9_000);
      // Seen within a few seconds – before its failsafe.
      expect(Date.now() - silentAt).toBeLessThan(7_000);
      expect(leader.sim.mode).toBe('HOLD');
      // Up at least 10 m from its way home (30 m) and how far the way of one holding there may reach.
      for (const d of [middle, rear]) expect(Number(movedText.exec(memberOf(moved, d).message!)![1])).toBeGreaterThanOrEqual(43);
      // Nothing new from it for 10 s: its link counts as lost – said with what the others did.
      const note = await viewer.wait(
        (m) => m.type === 'notification' && m.notification.code === 'swarm_member_link_lost' && m.notification.data?.swarmId === op.id && m.notification.droneId === leader.id,
        15_000,
      );
      const others = moved.members.filter((m) => m.droneId !== leader.id);
      expect(note.notification.message).toBe(
        `${leader.name} in "${op.name}": data link lost – the others wait for it. Holding, its own failsafe may fly it home (a PX4 drone does after 10 s without its data link): ${listed(others)} were moved out of its way home. If it does not come back, the others go on waiting for it – after Return all at their next step home, after Land all or End wherever their way would come within 10 m of where it may go: once you know where it is (landed, or out of their way), leave it out and they no longer wait for it.`,
      );
      const movedNotes = viewer.messages.filter((m) => m.type === 'notification' && m.notification.code === 'swarm_member_moved' && m.notification.data?.swarmId === op.id);
      expect(movedNotes.map((m) => m.notification.droneId).sort()).toEqual([middle.id, rear.id].sort());
      // Its failsafe flies it home – under the two moved up – and lands it.
      await waitFor(() => (leader.sim.mode === 'RTL' ? true : null), 15_000);
      await waitFor(() => (!leader.sim.armed ? true : null), 120_000);
      expect(haversineDistance(leader.sim.telemetry(), LINE_HOMES[used.indexOf(leader)]!)).toBeLessThan(3);
      // Meanwhile resuming waits for it.
      const refused = await action(op, 'resume');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toBe(
        `${leader.name} has no data link – resuming waits for it; once you know where it is, leave it out (or return all home, land all, end the operation)`,
      );
      // Seen down, the operator leaves it out: the two go back to where they were paused.
      const left = await call('POST', `${org}/swarms/${op.id}/members/${leader.id}/leave`);
      expect(left.statusCode, left.body).toBe(200);
      expect(memberOf(left.json(), leader)).toMatchObject({
        state: 'detached',
        message: 'Left out by Failsafe Owner: no data link – the others no longer wait for it, nor keep clear of where it may fly',
      });
      // Said as such – the others keep clear of it no longer.
      const leftNote = await viewer.wait(
        (m) => m.type === 'notification' && m.notification.code === 'swarm_member_detached' && m.notification.data?.swarmId === op.id && m.notification.droneId === leader.id,
        5_000,
      );
      expect(leftNote.notification.message).toBe(`${leader.name} left "${op.name}": Left out by Failsafe Owner: no data link – the others no longer wait for it, nor keep clear of where it may fly.`);
      // Once more is refused: it is left out already.
      const again = await call('POST', `${org}/swarms/${op.id}/members/${leader.id}/leave`);
      expect(again.statusCode).toBe(409);
      expect(again.json().message).toBe(`${leader.name} is left out already – the others no longer wait for it, nor keep clear of where it may fly`);
      for (const d of [middle, rear]) {
        const back = `Moved back: to ${Math.round(pausedAt.get(d)!)} m, where it was paused – its place is clear again`;
        await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, d).message === back), 10_000);
      }
      await waitFor(() => ([middle, rear].every((d) => Math.abs(alt(d) - pausedAt.get(d)!) < 1.5 && memberOf(latest(op.id), d).message === null) ? true : null), 30_000);
      // Down, out of the way: the operation lands the other two where they are and finishes.
      const land = await action(op, 'land');
      expect(land.statusCode, land.body).toBe(200);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      await landed(used);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 360_000);

  it('ended while one of a column is silent – held, its own failsafe flies it home: the two moved out of its way go on only once it is left out, each saying whom it waits for; the ended operation says it was left out, the two no longer that they wait for it – once more is refused', async () => {
    const { op, used, bySlot } = await launch('Failsafe end');
    const [leader, middle, rear] = bySlot as [Drone, Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    const rec = recordCommands(s.ctx);
    try {
      const paused = await action(op, 'pause');
      expect(paused.statusCode, paused.body).toBe(200);
      await waitFor(() => (used.every(still) ? true : null), 30_000);
      keep(stallDataLink(leader.client, { pongs: true }));
      // Moved up out of its way home – and 10 s on, its link counts as lost.
      await waitFor(() => swarmUpdates(op.id).find((u) => [middle, rear].every((d) => (memberOf(u, d).message ?? '').startsWith('Moved up to '))), 9_000);
      await viewer.wait((m) => m.type === 'notification' && m.notification.code === 'swarm_member_link_lost' && m.notification.data?.swarmId === op.id && m.notification.droneId === leader.id, 15_000);
      const endedAt = Date.now();
      const ended = await action(op, 'end');
      expect(ended.statusCode, ended.body).toBe(200);
      const dto: SwarmDto = ended.json();
      expect(dto.state).toBe('aborted');
      // It goes on once back – unless its own failsafe flies it home first; the two once their ways on
      // are clear of where it may go: once it is back, or left out.
      const later = new RegExp(`^Ended by Failsafe Owner – ${leader.name} has no data link and goes on by itself once back – (.+) go on one at a time once their ways on are at least 10 m from where the others may go$`).exec(dto.message ?? '');
      expect(later, dto.message ?? '').not.toBeNull();
      expect(later![1]!.split(', ').sort()).toEqual([middle.name, rear.name].sort());
      const itsLost = 'Data link lost – once it is back it goes on with its mission, once its way on is at least 10 m from where the others may go – unless its own failsafe flies it home first';
      expect(memberOf(dto, leader).message).toBe(itsLost);
      const waitsFor = (by: Drone) =>
        `Goes on with its mission by itself once its way on is at least 10 m from where ${by.name} may go${by === leader ? ` – ${leader.name} has no data link: this waits until it is back, or until you leave it out` : ''}`;
      expect(memberOf(dto, middle).message).toBe(waitsFor(leader));
      expect([waitsFor(leader), waitsFor(middle)]).toContain(memberOf(dto, rear).message);
      // Its failsafe flies it home under the two and lands it; they stay where they are.
      await waitFor(() => (leader.sim.mode === 'RTL' ? true : null), 15_000);
      await waitFor(() => (!leader.sim.armed ? true : null), 120_000);
      expect(haversineDistance(leader.sim.telemetry(), LINE_HOMES[used.indexOf(leader)]!)).toBeLessThan(3);
      await sleep(2000);
      expect(rec.log.filter((c) => c.at >= endedAt && c.command === 'mission_resume')).toEqual([]);
      expect([middle, rear].every((d) => d.sim.mode === 'HOLD' && still(d))).toBe(true);
      // Seen down, the operator leaves it out: the ended operation says so – as shown live and stored …
      const seen = viewer.messages.length;
      const leftAt = Date.now();
      const left = await call('POST', `${org}/swarms/${op.id}/members/${leader.id}/leave`);
      expect(left.statusCode, left.body).toBe(200);
      const leftText = `${itsLost} – left out by Failsafe Owner: the others no longer keep clear of where it may fly`;
      expect(left.json().state).toBe('aborted');
      const shown = await waitFor(() => viewer.messages.slice(seen).find((m) => m.type === 'swarm' && m.swarm.id === op.id), 5_000);
      // … and the two no longer say they wait for it.
      const others = 'Goes on with its mission by itself once its way on is at least 10 m from where the others may go';
      const rearSaid = memberOf(dto, rear).message === waitsFor(leader) ? others : waitsFor(middle);
      for (const after of [left.json() as SwarmDto, shown.swarm, (await call('GET', `${org}/swarms/${op.id}`)).json() as SwarmDto]) {
        expect(memberOf(after, leader).message).toBe(leftText);
        expect(memberOf(after, middle).message).toBe(others);
        expect(memberOf(after, rear).message).toBe(rearSaid);
      }
      // … once more is refused …
      const again = await call('POST', `${org}/swarms/${op.id}/members/${leader.id}/leave`);
      expect(again.statusCode).toBe(409);
      expect(again.json().message).toBe('It is left out already – the drones of the operation no longer keep clear of where it may fly');
      // … and the two go on with their missions, one at a time where their ways on meet.
      await waitFor(() => ([middle, rear].every((d) => rec.log.some((c) => c.droneId === d.id && c.command === 'mission_resume' && c.at >= leftAt)) ? true : null), 30_000);
      await waitFor(() => ([middle, rear].every((d) => d.sim.mode === 'MISSION') ? true : null), 10_000);
      // Landed where they are (by a pilot): all down – none of its drones waits for it any more (its
      // own entry, never heard from since, does not count).
      for (const d of [middle, rear]) expect((await call('POST', `${org}/drones/${d.id}/commands`, { command: 'land' })).statusCode).toBe(200);
      await landed(used);
      const none = 'The swarm operation has ended – none of its drones waits for this one';
      await waitFor(async () => {
        const r = await call('POST', `${org}/swarms/${op.id}/members/${leader.id}/leave`);
        return r.statusCode === 409 && r.json().message === none ? true : null;
      }, 5_000, 250);
    } finally {
      rec.restore();
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 360_000);

  it('a pilot holds the middle of a column (it leaves the operation): the one behind gives way short of it; "Return all" says who waits for it and until when – landed by the pilot, the others come home', async () => {
    const { op, used, bySlot } = await launch('Pilot hold');
    const [leader, middle, rear] = bySlot as [Drone, Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      const held = await call('POST', `${org}/drones/${middle.id}/commands`, { command: 'hold' });
      expect(held.statusCode, held.body).toBe(200);
      expect(held.json().result).toBe('accepted');
      // Out of the operation, it holds where it is: the one behind would fly into it – it gives way.
      const gave = await waitFor(
        () => swarmUpdates(op.id).find((u) => memberOf(u, middle).state === 'detached' && (memberOf(u, rear).message ?? '').startsWith(`Gives way to ${middle.name}`)),
        10_000,
      );
      expect(memberOf(gave, rear).message).toBe(
        `Gives way to ${middle.name}: paused where its way on comes within 10 m of where ${middle.name} may go – ${middle.name} left the operation: this waits until it is out of the way – it goes on once that is clear`,
      );
      await waitFor(() => (still(middle) && still(rear) ? true : null), 30_000);
      expect(haversineDistance(middle.sim.telemetry(), rear.sim.telemetry())).toBeGreaterThan(MIN_M);
      // Return all: the leader's way home, at 40 m, passes 10 m over it – it waits above where it
      // climbed, said so; the rear (60 m) flies home and waits there for it.
      const rtl = await action(op, 'rtl');
      expect(rtl.statusCode, rtl.body).toBe(200);
      const waits = `Flies home once that keeps it at least 10 m from where ${middle.name} may still go – ${middle.name} left the operation: this waits until it is out of the way – it holds where it is until then`;
      const waiting = await waitFor(
        () => swarmUpdates(op.id).find((u) => memberOf(u, leader).message === waits && memberOf(u, rear).message === `Above its home – waits for ${leader.name} before landing`),
        90_000,
      );
      expect(waiting.message).toBe(`Flying home, each drone at its own altitude – ${leader.name} is held up (see its message)`);
      // The pilot lands it: on the ground it is in no one's way – the leader flies home, both land.
      const down = await call('POST', `${org}/drones/${middle.id}/commands`, { command: 'land' });
      expect(down.json().result).toBe('accepted');
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      // Each sent its next step, none still says it waits.
      for (const d of [leader, rear]) expect(memberOf(done, d).message ?? '').not.toContain(' – waits for ');
      await landed(used);
      for (const d of [leader, rear]) expect(haversineDistance(d.sim.telemetry(), LINE_HOMES[used.indexOf(d)]!)).toBeLessThan(3);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 360_000);
  it('a member giving way is flown past by one that cannot be told to keep clear: moved up out of its way first, it then waits for it at its sync point – the one behind, heard, stays behind its place; "Return all" brings all home', async () => {
    // Asked for rear first: the one behind is looked at before the one it follows (see `SwarmService.protect`).
    const { op, used, bySlot } = await launch('Flown past', COLUMN, 4, true);
    const [leader, middle, silent, follower] = bySlot as [Drone, Drone, Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    // How far behind the middle the one behind it stays while the middle is up (m).
    let behind = Infinity;
    let watch: ReturnType<typeof setInterval> | null = null;
    try {
      // The two at the rear set back: the one that will go silent a while behind the middle, the one
      // behind it further.
      for (const [d, m] of [[silent, 80], [follower, 100]] as const) {
        const p = destinationPoint(d.sim.telemetry(), 180, m);
        d.sim.lat = p.lat;
        d.sim.lon = p.lon;
      }
      await waitFor(() => (haversineDistance(s.ctx.hub.droneState(follower.id)!.telemetry!, s.ctx.hub.droneState(middle.id)!.telemetry!) > 130 ? true : null), 5_000, 10);
      // Its speed measured anew after the jump.
      await sleep(1500);
      // It goes silent (its connection open, nothing passing) – and a pilot holds the leader: it leaves
      // the operation. The middle gives way to it; the silent one cannot be told to and flies on.
      const stallAt = Date.now();
      const link = keep(stallDataLink(silent.client, { pongs: true }));
      await sleep(500);
      const held = await call('POST', `${org}/drones/${leader.id}/commands`, { command: 'hold' });
      expect(held.json().result).toBe('accepted');
      // Told to give way too, it does not take that (nothing reaches it): the middle, off the plan, is
      // moved up out of where it may go – said once nothing new has come from it for 3 s, or before.
      const up = new RegExp(`^Moved up to (\\d+) m, out of where ${silent.name} may go( – ${silent.name} has no data link: this waits until it is back, or until you leave it out)? – it goes back once its place is clear$`);
      const moved = await waitFor(() => swarmUpdates(op.id).find((u) => up.test(memberOf(u, middle).message ?? '')), 15_000);
      expect(Number(up.exec(memberOf(moved, middle).message!)![1])).toBeGreaterThanOrEqual(43);
      watch = setInterval(() => {
        behind = Math.min(behind, north(middle) - north(follower));
      }, 50);
      // The pilot lands the leader, out of the way of the silent one.
      await sleep(Math.max(0, stallAt + 5000 - Date.now()));
      const down = await call('POST', `${org}/drones/${leader.id}/commands`, { command: 'land' });
      expect(down.json().result).toBe('accepted');
      // The silent one flies past (under) the middle, on to its sync point, where it holds by itself.
      await waitFor(() => (north(silent) > north(middle) + 20 ? true : null), 40_000, 50);
      await waitFor(() => (still(silent) && north(silent) > 250 ? true : null), 40_000);
      link.back();
      // Back: the middle goes back to its place – and gives way to it there: it is in the middle's way
      // on, where it waits for it. The one behind, heard all along, does not fly on past the middle's place.
      const passer = `Gives way to ${silent.name}: paused where its way on comes within 10 m of where ${silent.name} may go – ${silent.name} flew past it as it could not be told to keep clear, and waits for it at its sync point: return all home, land all or end the operation – it goes on once that is clear`;
      const waits = await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, middle).message === passer && memberOf(u, silent).state === 'waiting'), 30_000);
      await sleep(3000);
      expect(swarmUpdates(op.id).some((u) => memberOf(u, middle).message === 'Moved back: to 30 m, where it was paused – its place is clear again')).toBe(true);
      expect(memberOf(latest(op.id), follower).message).toBe(`Gives way to ${middle.name}: paused where its way on comes within 10 m of where ${middle.name} may go – it goes on once that is clear`);
      expect(behind).toBeGreaterThan(MIN_M);
      // "Return all" – as the middle's message says: all come home.
      const rtl = await action(op, 'rtl');
      expect(rtl.statusCode, rtl.body).toBe(200);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      await landed(used);
      for (const d of [middle, silent, follower]) expect(haversineDistance(d.sim.telemetry(), LINE_HOMES[used.indexOf(d)]!)).toBeLessThan(3);
    } finally {
      if (watch) clearInterval(watch);
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 420_000);

  it('one that could not be told to keep clear, heard again before it comes by the member moved up out of its way, is behind it as planned: that member goes on, the others after it – in order, on from their next sync points too', async () => {
    const { op, used, bySlot } = await launch('Heard again', COLUMN, 4, true, onwardId);
    const [leader, middle, silent, follower] = bySlot as [Drone, Drone, Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    // How far ahead of the one behind it the middle and the silent one stay (m), once it is heard again.
    const gaps = { middle: Infinity, silent: Infinity };
    let watch: ReturnType<typeof setInterval> | null = null;
    try {
      // Far enough back to stop short of the middle's place once heard again (it flies on meanwhile).
      for (const [d, m] of [[silent, 130], [follower, 150]] as const) {
        const p = destinationPoint(d.sim.telemetry(), 180, m);
        d.sim.lat = p.lat;
        d.sim.lon = p.lon;
      }
      await waitFor(() => (haversineDistance(s.ctx.hub.droneState(follower.id)!.telemetry!, s.ctx.hub.droneState(middle.id)!.telemetry!) > 180 ? true : null), 5_000, 10);
      await sleep(1500);
      // As above: it goes silent, the leader is held – the middle is moved up out of its way.
      const stallAt = Date.now();
      const link = keep(stallDataLink(silent.client, { pongs: true }));
      await sleep(500);
      const held = await call('POST', `${org}/drones/${leader.id}/commands`, { command: 'hold' });
      expect(held.json().result).toBe('accepted');
      const up = new RegExp(`^Moved up to (\\d+) m, out of where ${silent.name} may go( – ${silent.name} has no data link: this waits until it is back, or until you leave it out)? – it goes back once its place is clear$`);
      await waitFor(() => swarmUpdates(op.id).find((u) => up.test(memberOf(u, middle).message ?? '')), 15_000);
      await sleep(Math.max(0, stallAt + 5000 - Date.now()));
      const down = await call('POST', `${org}/drones/${leader.id}/commands`, { command: 'land' });
      expect(down.json().result).toBe('accepted');
      // Its link counts as lost (the pause it was sent went unanswered): it is back well short of the middle.
      await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, silent).message === 'Data link lost – the others wait for it'), 20_000);
      expect(north(middle) - north(silent)).toBeGreaterThan(40);
      const backAt = swarmUpdates(op.id).length;
      link.back();
      watch = setInterval(() => {
        gaps.middle = Math.min(gaps.middle, north(middle) - north(silent));
        gaps.silent = Math.min(gaps.silent, north(silent) - north(follower));
      }, 50);
      // It flies with the others again: the middle goes on, it and the one behind after it – and on
      // from their sync points (released together), on the next leg 20 m behind the middle as planned.
      await waitFor(() => (north(middle) > 200 && north(silent) > 150 && north(follower) > 100 ? true : null), 90_000);
      await waitFor(() => (north(middle) > 340 && north(follower) > 300 ? true : null), 120_000);
      // The middle never gave way to it once it was heard again: it is behind it as planned.
      const gave = swarmUpdates(op.id)
        .slice(backAt)
        .map((u) => memberOf(u, middle).message ?? '')
        .filter((t) => t.startsWith(`Gives way to ${silent.name}`) && !t.includes('has no data link'));
      expect(gave).toEqual([]);
      expect(gaps.middle).toBeGreaterThan(MIN_M);
      expect(gaps.silent).toBeGreaterThan(MIN_M);
      const land = await action(op, 'land');
      expect(land.statusCode, land.body).toBe(200);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      await landed(used);
    } finally {
      if (watch) clearInterval(watch);
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 360_000);

  it('one that could not be told to keep clear, heard again too late to stop short of the member moved up out of its way, flies on under it: that member stays up until it is by, the one behind stays behind the place it goes back to – back there, it gives way to it', async () => {
    const { op, used, bySlot } = await launch('Heard too late', COLUMN, 4, true);
    const [leader, middle, silent, follower] = bySlot as [Drone, Drone, Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    // How far behind the middle the one behind it stays (m); what the middle says while the silent one,
    // heard again, is short of it.
    let behind = Infinity;
    let early = '';
    let heard = false;
    let watch: ReturnType<typeof setInterval> | null = null;
    try {
      // As above: its link counts as lost well before it comes near the middle.
      for (const [d, m] of [[silent, 130], [follower, 150]] as const) {
        const p = destinationPoint(d.sim.telemetry(), 180, m);
        d.sim.lat = p.lat;
        d.sim.lon = p.lon;
      }
      await waitFor(() => (haversineDistance(s.ctx.hub.droneState(follower.id)!.telemetry!, s.ctx.hub.droneState(middle.id)!.telemetry!) > 180 ? true : null), 5_000, 10);
      await sleep(1500);
      const stallAt = Date.now();
      const link = keep(stallDataLink(silent.client, { pongs: true }));
      await sleep(500);
      const held = await call('POST', `${org}/drones/${leader.id}/commands`, { command: 'hold' });
      expect(held.json().result).toBe('accepted');
      const up = new RegExp(`^Moved up to (\\d+) m, out of where ${silent.name} may go( – ${silent.name} has no data link: this waits until it is back, or until you leave it out)? – it goes back once its place is clear$`);
      await waitFor(() => swarmUpdates(op.id).find((u) => up.test(memberOf(u, middle).message ?? '')), 15_000);
      // The pilot holds the leader once more: where each may go is checked again (as on any command)
      // while the silent one still counts as heard from (nothing new from it for under 3 s) and could
      // stop short of the middle, told to – it cannot be told after that: it still counts as one that
      // may fly by the middle.
      const again = await call('POST', `${org}/drones/${leader.id}/commands`, { command: 'hold' });
      expect(again.json().result).toBe('accepted');
      watch = setInterval(() => {
        behind = Math.min(behind, north(middle) - north(follower));
        const said = memberOf(latest(op.id), middle).message ?? '';
        if (heard && north(silent) < north(middle) - 2 && said.includes('flew past it')) early ||= said;
      }, 50);
      await sleep(Math.max(0, stallAt + 5000 - Date.now()));
      const down = await call('POST', `${org}/drones/${leader.id}/commands`, { command: 'land' });
      expect(down.json().result).toBe('accepted');
      await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, silent).message === 'Data link lost – the others wait for it'), 20_000);
      // Back once it is too near the middle's place to stop short of it: told to now, it would stop
      // within 10 m of where the middle goes back to – from some 22 m short of it on (9 m to brake
      // at 8 m/s, the 2.5 m a drone holding there may reach, how far it flies before a pause reaches
      // it); 16 m leaves room for how old what the cloud hears from it first is.
      await waitFor(() => (north(middle) - north(silent) < 16 ? true : null), 30_000, 10);
      link.back();
      heard = true;
      // It flies on under the middle – and on to its sync point, where it holds by itself.
      await waitFor(() => (north(silent) > north(middle) + 20 ? true : null), 20_000, 50);
      // By, the middle goes back to its place – and gives way to it there: it is in the middle's way
      // on, where it waits for it. The one behind did not fly on past the middle's place meanwhile.
      const passer = `Gives way to ${silent.name}: paused where its way on comes within 10 m of where ${silent.name} may go – ${silent.name} flew past it as it could not be told to keep clear, and waits for it at its sync point: return all home, land all or end the operation – it goes on once that is clear`;
      await waitFor(() => swarmUpdates(op.id).find((u) => memberOf(u, middle).message === passer && memberOf(u, silent).state === 'waiting'), 40_000);
      await sleep(3000);
      expect(swarmUpdates(op.id).some((u) => memberOf(u, middle).message === 'Moved back: to 30 m, where it was paused – its place is clear again')).toBe(true);
      // Short of it, it had yet to fly past it.
      expect(early).toBe('');
      expect(behind).toBeGreaterThan(MIN_M);
      const rtl = await action(op, 'rtl');
      expect(rtl.statusCode, rtl.body).toBe(200);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      await landed(used);
    } finally {
      if (watch) clearInterval(watch);
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 420_000);

  it('"Pause all" as the rear of a column goes quiet for 6 s (its pause, sent at once, lost on the way), heard again before that pause times out: its link counted as lost meanwhile – not said to be, it is back – it stays in the operation and, judged by what it says, is paused; the leader pauses clear of it', async () => {
    const { op, used, bySlot } = await launch('Short silence', COLUMN, 2);
    const [leader, rear] = bySlot as [Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      // Nothing of the rear passes either way for 6 s, its connection open: what it is sent
      // meanwhile goes nowhere – it flies on with its mission. Its pause is sent at once (no one is
      // behind it), 1.5 s into that – before it counts as a drone with no new data.
      const stallAt = Date.now();
      const link = keep(stallDataLink(rear.client, { pongs: true }));
      await sleep(1500);
      const sentAt = Date.now();
      // (The answer comes once what was sent is answered – or not, 10 s on: see `advance`.)
      const pausing = action(op, 'pause');
      await sleep(Math.max(0, stallAt + 6000 - Date.now()));
      expect(rear.sim.mode).toBe('MISSION');
      expect(memberOf(latest(op.id), rear).message ?? '').not.toMatch(/^Data link lost/);
      link.back();
      const paused = await pausing;
      expect(paused.statusCode, paused.body).toBe(200);
      // Its pause unanswered (10 s after it was sent), its data new again by then: the pause went
      // nowhere as nothing came from it for a while – its link counted as lost meanwhile (not said
      // to be: it is back), and once it has told where it is in its mission it is judged by what it
      // says: flying on, it is paused now – and the leader, kept clear of where it may go
      // meanwhile, once that keeps it clear.
      await waitFor(() => {
        const r = memberOf(latest(op.id), rear);
        if (r.state === 'detached') return true;
        const l = memberOf(latest(op.id), leader);
        return Date.now() - sentAt > 11_000 && r.state === 'paused' && rear.sim.mode === 'HOLD' && still(rear) && l.state === 'paused' && still(leader) ? true : null;
      }, 40_000);
      const updates = swarmUpdates(op.id);
      expect(updates.map((u) => memberOf(u, rear).state)).not.toContain('detached');
      expect(updates.some((u) => memberOf(u, rear).message === HEARD_AGAIN)).toBe(true);
      expect(updates.some((u) => (memberOf(u, rear).message ?? '').startsWith('Data link lost'))).toBe(false);
      expect(memberOf(latest(op.id), rear).message ?? '').not.toMatch(/data link/i);
      expect(memberOf(latest(op.id), leader).state).toBe('paused');
      expect(leader.sim.mode).toBe('HOLD');
      const notes = notesOf(op);
      expect(notes).not.toContain('swarm_member_link_lost');
      expect(notes).not.toContain('swarm_member_detached');
      const land = await action(op, 'land');
      expect(land.statusCode, land.body).toBe(200);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.map((m) => m.state)).toEqual(['done', 'done']);
      await landed(used);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);

  it('"Pause all" as the rear of a column goes quiet for 6 s, heard again before its pause times out – but silent again before it has told where it is in its mission: its link is lost then, and said to be (once); back, it is judged by what it says (paused – or waiting at the sync point it flew on to meanwhile) – the leader keeps clear of it', async () => {
    const { op, used, bySlot } = await launch('Silent again', COLUMN, 2);
    const [leader, rear] = bySlot as [Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    const lost = () => notesOf(op).filter((c) => c === 'swarm_member_link_lost');
    try {
      const stallAt = Date.now();
      const link = keep(stallDataLink(rear.client, { pongs: true }));
      await sleep(1500);
      const pausing = action(op, 'pause');
      await sleep(Math.max(0, stallAt + 6000 - Date.now()));
      link.back();
      // Heard again – but where it is in its mission (told every second) goes nowhere for now.
      const progress = keep(dropProgress(rear.client));
      const paused = await pausing;
      expect(paused.statusCode, paused.body).toBe(200);
      // Its pause timed out, heard from again by then: its link counted as lost meanwhile – not said
      // to be (it is back) – and it is not judged yet.
      await waitFor(() => (memberOf(latest(op.id), rear).message === HEARD_AGAIN ? true : null), 5_000);
      expect(lost()).toHaveLength(0);
      // Meanwhile it has its data link – for the leader, still waiting to pause clear of it, and for
      // the operator, who cannot leave it out.
      const seen = swarmUpdates(op.id).length;
      const out = await call('POST', `${org}/swarms/${op.id}/members/${rear.id}/leave`);
      expect(out.statusCode, out.body).toBe(409);
      // Nor is the operation resumed before it is judged – not for want of a data link.
      const resumed = await action(op, 'resume');
      expect(resumed.statusCode, resumed.body).toBe(409);
      expect(resumed.json().message).toBe(`${rear.name} was heard again after its data link was lost – resuming waits until it has told where it is in its mission: try again in a moment`);
      await sleep(2000);
      expect(memberOf(latest(op.id), rear).message).toBe(HEARD_AGAIN);
      expect(swarmUpdates(op.id).slice(seen).filter((u) => (memberOf(u, leader).message ?? '').includes('no data link'))).toEqual([]);
      // Silent again before it was judged: 10 s on, its link is lost – said now.
      const again = keep(stallDataLink(rear.client, { pongs: true }));
      await waitFor(() => (lost().length ? true : null), 20_000);
      expect(memberOf(latest(op.id), rear).message).toBe(LOST_PAUSE);
      again.back();
      progress.back();
      // Back: judged by what it says – flying on, it is paused now; at its sync point by then (it flew
      // on to it meanwhile), it waits there, holding by itself as the operation is paused. The
      // leader, kept clear of where it may go meanwhile, is paused once that keeps it clear – or holds
      // at its sync point.
      await waitFor(() => {
        const r = memberOf(latest(op.id), rear);
        if (r.state === 'detached') return true;
        const l = memberOf(latest(op.id), leader);
        const judged = (r.state === 'paused' && rear.sim.mode === 'HOLD') || (r.state === 'waiting' && rear.sim.mode === 'MISSION');
        return judged && still(rear) && ['paused', 'waiting'].includes(l.state) && still(leader) ? true : null;
      }, 60_000);
      expect(swarmUpdates(op.id).map((u) => memberOf(u, rear).state)).not.toContain('detached');
      expect(memberOf(latest(op.id), rear).message ?? '').not.toMatch(/data link/i);
      expect(lost()).toHaveLength(1);
      expect(notesOf(op)).not.toContain('swarm_member_detached');
      const land = await action(op, 'land');
      expect(land.statusCode, land.body).toBe(200);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(done.members.map((m) => m.state)).toEqual(['done', 'done']);
      await landed(used);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);
  it('a member giving way whose answer to its pause is lost (taken; its link counted as lost): back, it is judged by its mode – paused, it still gives way, and goes on once its way is clear', async () => {
    const { op, used, bySlot } = await launch('Yield in doubt', COLUMN, 2);
    const [leader, rear] = bySlot as [Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    const lost = () => notesOf(op).filter((c) => c === 'swarm_member_link_lost');
    try {
      // The rear takes the pause it is sent to give way – its answer, and all it says from then on, are lost.
      const mute = muteFromPause(rear.client);
      keep(mute);
      const held = await call('POST', `${org}/drones/${leader.id}/commands`, { command: 'hold' });
      expect(held.statusCode, held.body).toBe(200);
      expect(held.json().result).toBe('accepted');
      await waitFor(() => (mute.muted() && rear.sim.mode === 'HOLD' ? true : null), 10_000);
      // Not answered, nothing new from it: its link counted as lost – said – whether it took the pause not known.
      await waitFor(() => (lost().length ? true : null), 20_000);
      mute.back();
      // Back, it says HOLD: it took the pause – it still gives way to the leader, held by its pilot.
      const gives = `Gives way to ${leader.name}: paused where its way on comes within 10 m of where ${leader.name} may go – ${leader.name} left the operation: this waits until it is out of the way – it goes on once that is clear`;
      await waitFor(() => (memberOf(latest(op.id), rear).message === gives ? true : null), 15_000);
      expect(memberOf(latest(op.id), rear).state).toBe('paused');
      expect(rear.sim.mode).toBe('HOLD');
      // The pilot lands the leader: on the ground it is in no one's way – the rear goes on.
      const down = await call('POST', `${org}/drones/${leader.id}/commands`, { command: 'land' });
      expect(down.json().result).toBe('accepted');
      await waitFor(() => (memberOf(latest(op.id), rear).state === 'flying' && rear.sim.mode === 'MISSION' && !still(rear) ? true : null), 90_000);
      expect(memberOf(latest(op.id), rear).message ?? '').not.toMatch(/gives way|data link/i);
      expect(lost()).toHaveLength(1);
      const land = await action(op, 'land');
      expect(land.statusCode, land.body).toBe(200);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect(memberOf(done, rear).state).toBe('done');
      await landed(used);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);

  it('a member giving way whose pause is lost on the way (it says nothing for a while): back, it is judged by its mode – flying on, it no longer gives way, and the one behind, kept clear of it meanwhile, goes on', async () => {
    const { op, used, bySlot } = await launch('Yield lost', COLUMN, 3);
    const [leader, middle, rear] = bySlot as [Drone, Drone, Drone];
    const tracks = trueTracks(used);
    const from = Date.now();
    try {
      // The middle's pause to give way goes nowhere, nor does all it says from then on: it flies on.
      const mute = muteFromPause(middle.client, false);
      keep(mute);
      // The leader's pilot sends it off ahead to the east: out of the operation, its way crosses the
      // middle's way on – the middle gives way; the rear, behind it, cannot be told where it is: it
      // keeps clear of it.
      const to = destinationPoint(destinationPoint(leader.sim.telemetry(), 0, 40), 90, 40);
      const sent = await call('POST', `${org}/drones/${leader.id}/commands`, { command: 'goto', params: { ...to, alt: 30 } });
      expect(sent.statusCode, sent.body).toBe(200);
      expect(sent.json().result).toBe('accepted');
      await waitFor(() => (mute.muted() ? true : null), 10_000);
      await waitFor(() => ((memberOf(latest(op.id), rear).message ?? '').startsWith(`Gives way to ${middle.name}`) ? true : null), 15_000);
      await sleep(4000);
      expect(middle.sim.mode).toBe('MISSION');
      const seen = swarmUpdates(op.id).length;
      mute.back();
      // Back – it flew on with its mission: judged so, it no longer gives way, and the rear goes on.
      await waitFor(() => (swarmUpdates(op.id).slice(seen).some((u) => memberOf(u, middle).state === 'flying') ? true : null), 20_000);
      expect(memberOf(latest(op.id), middle).message ?? '').not.toMatch(/gives way/i);
      await waitFor(() => (memberOf(latest(op.id), rear).state === 'flying' && rear.sim.mode === 'MISSION' ? true : null), 4_000);
      const land = await action(op, 'land');
      expect(land.statusCode, land.body).toBe(200);
      const done = await finalState(op.id);
      expect(done.state, done.message ?? '').toBe('completed');
      expect([middle, rear].map((d) => memberOf(done, d).state)).toEqual(['done', 'done']);
      const down = await call('POST', `${org}/drones/${leader.id}/commands`, { command: 'land' });
      expect(down.json().result).toBe('accepted');
      await landed(used);
    } finally {
      tracks.stop();
    }
    const closest = tracks.closest(from);
    expect(closest.distanceM, JSON.stringify(closest)).toBeGreaterThanOrEqual(MIN_M);
  }, 300_000);
});
