import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { destinationPoint, haversineDistance, lonSpan, missionPath, newItemId, normalizeLon, spanRefusal, type MissionPlan, type SwarmDto } from '@athena-sky/shared';
import { LinkClient, VirtualDrone } from '@athena-sky/simulator';
import { addMember, api, cutDataLink, dropProgress, recordCommands, signup, stallDataLink, startServer, Viewer, waitFor, type Session, type TestServer } from './helpers';

const HOME = { lat: 25.0732, lon: 121.5355 };

let s: TestServer;
let owner: Session;
let pilot2: Session;
let call: ReturnType<typeof api>;
let viewer: Viewer;
const drones: { id: string; name: string; home: { lat: number; lon: number }; client: LinkClient; sim: VirtualDrone }[] = [];
let missionId: string;

/** Leader route: 100 m north, then 80 m east, return home. */
const basePlan = (): MissionPlan => ({
  home: { ...HOME, alt: 0 },
  items: [
    { id: newItemId(), type: 'takeoff', alt: 12 },
    { id: newItemId(), type: 'waypoint', ...destinationPoint(HOME, 0, 100), alt: 12 },
    { id: newItemId(), type: 'waypoint', ...destinationPoint(destinationPoint(HOME, 0, 100), 90, 80), alt: 12 },
    { id: newItemId(), type: 'rtl' },
  ],
  rallyPoints: [],
  geofence: null,
  defaultSpeed: 8,
  defaultAlt: 12,
});

beforeAll(async () => {
  s = await startServer({ utm: { intervalMs: 0, clearAfterMs: 600 } });
  owner = await signup(s.app, { name: 'Olivia Owner' });
  pilot2 = await signup(s.app, { name: 'Second Pilot' });
  call = api(s.app, owner);
  await addMember(s.app, owner, pilot2, 'pilot');
  for (let i = 0; i < 3; i++) {
    const created = (await call('POST', `/api/v2/organisations/${owner.orgId}/drones`, { name: `Swarm-${i + 1}`, model: 'X4' })).json();
    const home = destinationPoint(HOME, 90, i * 40);
    const sim = new VirtualDrone({ home, groundAltMsl: 10, seed: 20 + i });
    const client = new LinkClient({ url: `${s.wsBase}/api/v2/link`, key: created.linkKey, drone: sim, timeScale: 10 });
    client.start();
    drones.push({ id: created.id, name: `Swarm-${i + 1}`, home, client, sim });
  }
  viewer = new Viewer(`${s.wsBase}/api/v2/live?org=${owner.orgId}`, { cookie: owner.cookie, origin: s.baseUrl });
  await viewer.opened;
  await waitFor(() => drones.every((d) => s.ctx.hub.droneState(d.id)?.telemetry), 15_000);
  missionId = (await call('POST', `/api/v2/organisations/${owner.orgId}/missions`, { name: 'Formation route', plan: basePlan() })).json().id;
}, 30_000);

// Every test flies the same three drones: each starts with a full battery (a battery swap) – one
// drained by the earlier tests would otherwise be taken home by its low-battery failsafe.
beforeEach(() => {
  for (const d of drones) d.sim.recharge();
});

afterAll(async () => {
  viewer?.close();
  await Promise.all(drones.map((d) => d.client.stop()));
  await s.close();
});

const swarmUpdates = (id: string): SwarmDto[] => viewer.messages.filter((m) => m.type === 'swarm' && m.swarm.id === id).map((m) => m.swarm);
const finalState = (id: string, timeoutMs = 90_000) =>
  waitFor(() => swarmUpdates(id).find((x) => ['completed', 'failed', 'aborted'].includes(x.state)), timeoutMs);
const landed = () => waitFor(() => drones.every((d) => !s.ctx.hub.droneState(d.id)?.telemetry?.armed), 60_000);
/** Where each drone stands before a test flies it (each landing lands a little beside its take-off). */
const standing = () =>
  new Map(
    drones.map((d) => {
      const t = s.ctx.hub.droneState(d.id)!.telemetry!;
      return [d.id, { lat: t.lat, lon: t.lon }] as const;
    }),
  );
/** Each drone has landed back where it took off. */
const backWhereTheyStarted = (start: Map<string, { lat: number; lon: number }>) => {
  for (const d of drones) expect(haversineDistance(s.ctx.hub.droneState(d.id)!.telemetry!, start.get(d.id)!), d.name).toBeLessThan(5);
};
type Drone = (typeof drones)[number];
/** A member's message as its link counts as lost, a pause sent to it unanswered: heard from again by then (not judged yet) – and not. */
const HEARD_AGAIN = 'Its data link was lost for a while – heard again, it is paused once it has told where it is in its mission';
const LOST_PAUSE = 'Data link lost – it is paused once it is back – until then it flies on to its next sync point and holds there';
/** The drone loiters at a hold of its swarm mission (an unlimited loiter), in MISSION mode. */
const atHold = (d: (typeof drones)[number]) => {
  const it = d.sim.mission?.items[d.sim.missionIndex];
  return d.sim.mode === 'MISSION' && it?.type === 'loiter' && !!it.unlimited && haversineDistance(d.sim.telemetry(), it as { lat: number; lon: number }) < 3;
};
/** Every drone holds where it is: paused (HOLD), or waiting at a hold of its mission to be released. */
const allHolding = () => drones.every((d) => s.ctx.hub.droneState(d.id)?.telemetry?.mode === 'HOLD' || atHold(d)) || null;
/** The operation as the cloud runs it: where it has each member in its mission (`seq`). */
const runtime = (id: string) => (s.ctx.swarms as unknown as { ops: Map<string, { members: { droneId: string; seq: number }[] }> }).ops.get(id)!;
/** Links cut or silenced by the test running (see `cutLink`, `stallLink`). */
const cut: { back(): void }[] = [];
/** Cuts a drone's data link (it flies on by itself); `back` connects it again (once). */
const cutLink = (d: (typeof drones)[number]) => {
  const link = cutDataLink(d.client);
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
/**
 * Silences a drone's data link, its connection open: nothing of the drone passes either way while
 * its link computer still answers the cloud's keepalive (see `stallDataLink`); `back` ends it (once).
 */
const stallLink = (d: (typeof drones)[number]) => {
  const link = stallDataLink(d.client, { pongs: true });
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

// Every test flies the same three drones: one that failed (or timed out) half way is put right for
// the next – its cut links connected again, its operation ended and its drones landed – so a
// failure is that test's alone.
afterEach(async () => {
  for (const link of cut.splice(0)) link.back();
  const org = `/api/v2/organisations/${owner.orgId}`;
  const ops = (await call('GET', `${org}/swarms`)).json() as SwarmDto[];
  for (const op of ops) if (!['completed', 'failed', 'aborted'].includes(op.state)) await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'end' });
  if (drones.every((d) => !d.sim.armed)) return;
  await waitFor(() => drones.every((d) => s.ctx.hub.droneState(d.id)?.online) || null, 20_000).catch(() => null);
  for (const d of drones) if (d.sim.armed) await call('POST', `${org}/drones/${d.id}/commands`, { command: 'land' });
  await waitFor(() => drones.every((d) => !d.sim.armed) || null, 90_000).catch(() => null);
}, 150_000);
const body = (extra: Record<string, unknown> = {}) => ({ missionId, droneIds: drones.map((d) => d.id), options: { mode: 'formation', pattern: 'line', spacingM: 20, altStepM: 5, syncWaypoints: true }, ...extra });

describe('swarm operations', () => {
  it('previews a formation: one mission per drone, sync points, timing and separation', async () => {
    const res = await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/preview`, body());
    expect(res.statusCode).toBe(200);
    const p = res.json();
    expect(p.members).toHaveLength(3);
    expect(new Set(p.members.map((m: any) => m.slot))).toEqual(new Set([0, 1, 2]));
    expect(p.members.every((m: any) => m.syncPoints.length === 5 && m.plan.items[0].type === 'takeoff')).toBe(true);
    expect(p.separation.distanceM).toBeGreaterThan(10);
    expect(p.durationS).toBeGreaterThan(20);
    expect(p.airspace.map((a: any) => a.verdict)).toEqual(['clear', 'clear', 'clear']);
    expect(p.errors).toEqual([]);
    // What uploading would refuse is shown already in the preview.
    const fenced = { ...basePlan(), geofence: { polygon: [destinationPoint(HOME, 225, 500), destinationPoint(HOME, 315, 500), destinationPoint(HOME, 45, 500), destinationPoint(HOME, 135, 500)], maxAlt: 10, action: 'rtl' } };
    const fencedId = (await call('POST', `/api/v2/organisations/${owner.orgId}/missions`, { name: 'Low fence', plan: fenced })).json().id;
    const low = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/preview`, body({ missionId: fencedId }))).json();
    expect(low.errors.length).toBeGreaterThan(0);
    expect(low.errors[0]).toMatch(/^Mission of Swarm-\d is not valid: .*geofence ceiling/);
    const refused = await call('POST', `/api/v2/organisations/${owner.orgId}/swarms`, body({ missionId: fencedId, acceptWarnings: true }));
    expect(refused.statusCode).toBe(400);
    expect(refused.json().message).toBe(low.errors[0]);
    await call('DELETE', `/api/v2/organisations/${owner.orgId}/missions/${fencedId}`);
    // Validation: unknown mission, too few drones.
    expect((await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/preview`, body({ droneIds: [drones[0]!.id] }))).statusCode).toBe(400);
    expect((await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/preview`, body({ missionId: drones[0]!.id }))).statusCode).toBe(404);
  });

  it('a route that cannot be checked (going on round a pole more than twice) is listed with what uploading would refuse', async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    // 42° a leg west at 89.9°S: 18 legs, 756° of longitude.
    const spiral = Array.from({ length: 19 }, (_, i) => ({ lat: -89.9, lon: normalizeLon(-42 * i) }));
    const plan: MissionPlan = {
      ...basePlan(),
      home: { ...spiral[0]!, alt: 0 },
      items: [{ id: newItemId(), type: 'takeoff', alt: 12 }, ...spiral.slice(1).map((q) => ({ id: newItemId(), type: 'waypoint' as const, ...q, alt: 12 })), { id: newItemId(), type: 'land' }],
    };
    const gyreId = (await call('POST', `${org}/missions`, { name: 'Gyre', plan })).json().id;
    try {
      const res = await call('POST', `${org}/swarms/preview`, body({ missionId: gyreId }));
      expect(res.statusCode, res.body).toBe(200);
      const p = res.json();
      // Each drone's route, flown from where it is: not checked, saying why – listed with what
      // uploading would refuse (its mission is not valid either).
      expect(p.airspace).toEqual([]);
      const unchecked = p.members.map((m: { droneId: string; name: string; plan: MissionPlan }) => {
        const span = lonSpan(missionPath(s.ctx.hub.flownFromHere(m.droneId, m.plan)));
        expect(span).toBeGreaterThan(720);
        return `Airspace of ${m.name}'s mission not checked: ${spanRefusal('The route', span)}`;
      });
      expect(p.errors.filter((e: string) => e.startsWith('Airspace of'))).toEqual(unchecked);
      expect(p.errors.filter((e: string) => /^Mission of Swarm-\d is not valid: The route goes round a pole \(or the world\) more than twice/.test(e))).toHaveLength(3);
      const refused = await call('POST', `${org}/swarms`, body({ missionId: gyreId, acceptWarnings: true }));
      expect(refused.statusCode).toBe(400);
      expect(refused.json().message).toMatch(/^Mission of Swarm-\d is not valid: /);
    } finally {
      await call('DELETE', `${org}/missions/${gyreId}`);
    }
  });

  it('flies a synchronised formation: no drone ever gets more than one sync point ahead', async () => {
    const created = await call('POST', `/api/v2/organisations/${owner.orgId}/swarms`, body({ name: 'Formation test' }));
    expect(created.statusCode).toBe(201);
    const op: SwarmDto = created.json();
    expect(op.state).toBe('ready');
    expect(op.members.every((m) => m.state === 'uploaded' && m.missionId)).toBe(true);
    // Per-drone missions are stored with the operation but hidden from the mission list.
    const list = (await call('GET', `/api/v2/organisations/${owner.orgId}/missions`)).json();
    expect(list.map((m: any) => m.id)).toEqual([missionId]);
    const all = (await call('GET', `/api/v2/organisations/${owner.orgId}/missions?swarm=true`)).json();
    expect(all.filter((m: any) => m.swarmId === op.id)).toHaveLength(3);

    const started = await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'start' });
    expect(started.statusCode).toBe(200);
    expect(started.json().state).toBe('running');
    const done = await finalState(op.id);
    expect(done.state).toBe('completed');
    expect(done.members.every((m) => m.state === 'done')).toBe(true);
    const updates = swarmUpdates(op.id);
    // Barriers engaged before the end (take-off / waypoint), not only at the final hold …
    expect(updates.some((u) => u.members.some((m) => m.state === 'waiting' && m.syncPassed < m.syncTotal))).toBe(true);
    // … a waiting drone is released only once every active drone has reached its sync point …
    let releases = 0;
    for (let i = 1; i < updates.length; i++) {
      const active = updates[i]!.members.filter((m) => m.state !== 'detached' && m.state !== 'done');
      for (const m of updates[i]!.members) {
        const before = updates[i - 1]!.members.find((x) => x.droneId === m.droneId)!;
        if (before.state === 'waiting' && m.state === 'flying') {
          releases++;
          expect(Math.min(...active.map((x) => x.syncPassed))).toBeGreaterThanOrEqual(before.syncPassed);
        }
      }
    }
    expect(releases).toBeGreaterThan(0);
    // … and the leading drone is never more than one sync point ahead.
    for (const u of updates) {
      const passed = u.members.filter((m) => m.state !== 'detached' && m.state !== 'done').map((m) => m.syncPassed);
      if (passed.length > 1) expect(Math.max(...passed) - Math.min(...passed)).toBeLessThanOrEqual(1);
    }
    expect(viewer.find((m) => m.type === 'notification' && m.notification.code === 'swarm_started')).toBeTruthy();
    // Formation members are exempt from the fleet separation alert (planned spacing 20 m).
    expect(viewer.find((m) => m.type === 'notification' && m.notification.code === 'loss_of_separation')).toBeFalsy();
    await landed();
  }, 120_000);

  it('takes off – and resumes – only once every drone has new data (what a late one does is not known)', async () => {
    const created = await call('POST', `/api/v2/organisations/${owner.orgId}/swarms`, body({ name: 'Late member' }));
    expect(created.statusCode).toBe(201);
    const op: SwarmDto = created.json();
    const hub = s.ctx.hub;
    const real = hub.dataLate.bind(hub);
    hub.dataLate = (id: string, now?: number) => (id === drones[1]!.id ? 'has sent nothing new for 9 s' : real(id, now));
    try {
      const refused = await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'start' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toBe('Not every drone has new data: Swarm-2 has sent nothing new for 9 s – the take-off waits for it');
      // Nothing was sent: the operation is ready still.
      expect((await call('GET', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}`)).json().state).toBe('ready');
    } finally {
      hub.dataLate = real;
    }
    expect((await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'end' })).statusCode).toBe(200);
  });

  it('sets no drone with no new data moving: "Return all" sends it nothing until its data is new (it stays, the others wait for it), ending holds it at its barrier', async () => {
    const hub = s.ctx.hub;
    const real = hub.dataLate.bind(hub);
    const late = drones[1]!;
    const start = async (name: string) => {
      const op: SwarmDto = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms`, body({ name }))).json();
      await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'start' });
      await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1)), 30_000);
      return op;
    };
    const rec = recordCommands(s.ctx);
    try {
      // "Return all": the others climb on the spot; the late one is sent nothing – no goto to where
      // it was last heard of, what it is doing is not known. It stays in the operation and climbs
      // once its data is new; the others wait for it before they fly home.
      const op = await start('Late return');
      hub.dataLate = (id: string, now?: number) => (id === late.id ? 'has sent nothing new for 9 s' : real(id, now));
      const from = rec.log.length;
      const ret: SwarmDto = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'rtl' })).json();
      expect(ret.state).toBe('returning');
      const m = ret.members.find((x) => x.droneId === late.id)!;
      expect(m.state).toBe('returning');
      expect(m.message).toBe('No new data – it is sent on its way home once its data is new – the others wait for it at their next step home');
      await waitFor(() => (rec.log.slice(from).filter((c) => c.droneId !== late.id && c.command === 'goto').length === 2 ? true : null), 10_000);
      await new Promise((r) => setTimeout(r, 1500));
      expect(rec.log.slice(from).filter((c) => c.droneId === late.id)).toEqual([]);
      expect(swarmUpdates(op.id).at(-1)!.message).toBe(`Climbing to separate return altitudes – ${late.name} is held up (see its message)`);
      hub.dataLate = real;
      const done = await finalState(op.id);
      expect(done.state).toBe('completed');
      expect(done.members.filter((x) => x.state === 'done')).toHaveLength(3);
      expect(rec.log.slice(from).find((c) => c.droneId === late.id)?.command).toBe('goto');
      await landed();

      // Ending while drones wait at a barrier: they continue on their own – the late one holds.
      const op2 = await start('Late end');
      const waiting = await waitFor(() => swarmUpdates(op2.id).at(-1)?.members.find((x) => x.state === 'waiting'), 30_000);
      hub.dataLate = (id: string, now?: number) => (id === waiting.droneId ? 'has sent nothing new for 7 s' : real(id, now));
      const from2 = rec.log.length;
      const ended: SwarmDto = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op2.id}/actions`, { action: 'end' })).json();
      expect(ended.state).toBe('aborted');
      expect(ended.message).toBe(`Ended by Olivia Owner – ${waiting.name} has no new data and holds where it is`);
      await waitFor(() => rec.log.slice(from2).some((c) => c.droneId === waiting.droneId && c.command === 'hold'), 5000);
      expect(rec.log.slice(from2).filter((c) => c.droneId === waiting.droneId && c.command === 'mission_resume')).toHaveLength(0);
      hub.dataLate = real;
      for (const d of drones) await call('POST', `/api/v2/organisations/${owner.orgId}/drones/${d.id}/commands`, { command: 'rtl' });
      await landed();
    } finally {
      hub.dataLate = real;
      rec.restore();
    }
  }, 180_000);

  it('pauses, resumes and returns all drones home together', async () => {
    const op: SwarmDto = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms`, body({ name: 'Pause test' }))).json();
    await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1)), 30_000);
    const paused = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'pause' })).json();
    expect(paused.state).toBe('paused');
    await waitFor(allHolding, 10_000);
    // Double pause is refused.
    expect((await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'pause' })).statusCode).toBe(409);
    expect((await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'resume' })).json().state).toBe('running');
    const ret = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'rtl' })).json();
    expect(ret.state).toBe('returning');
    expect(ret.members.every((m: any) => m.state === 'returning')).toBe(true);
    expect((await finalState(op.id)).state).toBe('completed');
    await landed();
    expect((await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'resume' })).statusCode).toBe(409);
  }, 120_000);

  it('"Resume all" asked for before one of its drones was told to stop leaves that drone out – whether or not it answered the stop yet', async () => {
    const op: SwarmDto = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms`, body({ name: 'Stop first' }))).json();
    await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1)), 30_000);
    expect((await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'pause' })).json().state).toBe('paused');
    await waitFor(allHolding, 10_000);
    const hub = s.ctx.hub;
    const me = { id: owner.userId, name: 'Olivia Owner', role: 'owner' as const };
    const rec = recordCommands(s.ctx);
    // Its answer to the stop – which takes it out of the operation – comes only later.
    const swarms = s.ctx.swarms as unknown as { onCommanded: (...a: unknown[]) => void };
    const answered = swarms.onCommanded.bind(swarms);
    swarms.onCommanded = (...a: unknown[]) => void setTimeout(() => answered(...a), 1500);
    // "Resume all" received – and before its turn, one of its drones is told to hold over the live link.
    const stops = hub.stopsSentTo.bind(hub);
    let held = false;
    const spy = vi.spyOn(hub, 'stopsSentTo').mockImplementation((id: string) => {
      const n = stops(id);
      if (!held) {
        held = true;
        queueMicrotask(() => void hub.sendCommand(owner.orgId, drones[0]!.id, me, 'hold'));
      }
      return n;
    });
    try {
      const resumed: SwarmDto = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'resume' })).json();
      expect(held).toBe(true);
      expect(resumed.state).toBe('running');
      const first = resumed.members.find((m) => m.droneId === drones[0]!.id)!;
      expect(first.state).toBe('detached');
      expect(first.message).toBe('Swarm-1 was told to stop (hold, land, return or pause) after resuming was asked for – not resumed');
      // The others go on (one ahead at a sync point waits there for the others, as always).
      expect(resumed.members.filter((m) => m.droneId !== drones[0]!.id).map((m) => m.state).sort()).toSatisfy((states: string[]) => states.every((x) => x === 'flying' || x === 'waiting'));
      // Its answer to the stop comes: nothing changes for it – it held, and is out of the operation.
      await new Promise((r) => setTimeout(r, 1800));
      expect(rec.log.filter((c) => c.droneId === drones[0]!.id).map((c) => c.command)).toEqual(['hold']);
      expect((await call('GET', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}`)).json().members.find((m: { droneId: string }) => m.droneId === drones[0]!.id).message).toBe(first.message);
    } finally {
      spy.mockRestore();
      swarms.onCommanded = answered;
      rec.restore();
    }
    expect((await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'end' })).statusCode).toBe(200);
    for (const d of drones) await call('POST', `/api/v2/organisations/${owner.orgId}/drones/${d.id}/commands`, { command: 'rtl' });
    await landed();
  }, 120_000);

  it('a drone told to stop by a member is not set moving by the operation – also asked for after the stop, before the drone answered it', async () => {
    const op: SwarmDto = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms`, body({ name: 'Stopped before' }))).json();
    await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1)), 30_000);
    const paused: SwarmDto = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'pause' })).json();
    expect(paused.state).toBe('paused');
    await waitFor(allHolding, 10_000);
    // One that resuming sets flying at once (not one ahead at a sync point, which waits there).
    const now = (await call('GET', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}`)).json() as SwarmDto;
    const min = Math.min(...now.members.map((m) => m.syncPassed));
    const target = now.members.find((m) => m.syncPassed === min)!;
    const hub = s.ctx.hub;
    const me = { id: owner.userId, name: 'Olivia Owner', role: 'owner' as const };
    const rec = recordCommands(s.ctx);
    // Its answer to the stop – which takes it out of the operation – comes only later.
    const swarms = s.ctx.swarms as unknown as { onCommanded: (...a: unknown[]) => void };
    const answered = swarms.onCommanded.bind(swarms);
    swarms.onCommanded = (...a: unknown[]) => void setTimeout(() => answered(...a), 3000);
    try {
      void hub.sendCommand(owner.orgId, target.droneId, me, 'hold');
      const resumed: SwarmDto = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'resume' })).json();
      expect(resumed.state).toBe('running');
      const left = resumed.members.find((m) => m.droneId === target.droneId)!;
      expect(left.state).toBe('detached');
      expect(left.message).toBe(`${target.name} was told to stop (hold, land, return or pause) – not set moving again by the operation`);
      await new Promise((r) => setTimeout(r, 3500));
      expect(rec.log.filter((c) => c.droneId === target.droneId).map((c) => c.command)).toEqual(['hold']);
    } finally {
      swarms.onCommanded = answered;
      rec.restore();
    }
    expect((await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'end' })).statusCode).toBe(200);
    for (const d of drones) await call('POST', `/api/v2/organisations/${owner.orgId}/drones/${d.id}/commands`, { command: 'rtl' });
    await landed();
  }, 120_000);

  it('lets a pilot take over one drone; the others continue without waiting for it', async () => {
    const op: SwarmDto = (await call('POST', `/api/v2/organisations/${owner.orgId}/swarms`, body({ name: 'Takeover test' }))).json();
    // A drone controlled by another pilot cannot join a new operation.
    await call('POST', `/api/v2/organisations/${owner.orgId}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1)), 30_000);
    const other = new Viewer(`${s.wsBase}/api/v2/live?org=${owner.orgId}`, { cookie: pilot2.cookie, origin: s.baseUrl });
    await other.opened;
    other.send({ type: 'control', droneId: drones[2]!.id, action: 'request' });
    const detached = await waitFor(() => swarmUpdates(op.id).find((u) => u.members.find((m) => m.droneId === drones[2]!.id)?.state === 'detached'), 10_000);
    expect(detached.members.find((m) => m.droneId === drones[2]!.id)!.message).toMatch(/Second Pilot took control/);
    expect(await viewer.wait((m) => m.type === 'notification' && m.notification.code === 'swarm_member_detached')).toBeTruthy();
    // The operation can no longer command it: the pilot who took over flies it home.
    const rtlId = 'pilot2-rtl';
    other.send({ type: 'command', droneId: drones[2]!.id, requestId: rtlId, command: 'rtl' });
    expect((await other.wait((m) => m.type === 'ack' && m.requestId === rtlId)).result).toBe('accepted');
    // Flown by that pilot, it is on its own: kept apart from the others by the fleet's separation.
    await waitFor(() => s.ctx.hub.droneState(drones[2]!.id)?.telemetry?.mode === 'RTL' || null, 10_000);
    expect(s.ctx.swarms.sameOperation(drones[0]!.id, drones[2]!.id)).toBe(false);
    expect(s.ctx.swarms.sameOperation(drones[0]!.id, drones[1]!.id)).toBe(true);
    const done = await finalState(op.id);
    expect(done.state).toBe('completed');
    expect(done.members.filter((m) => m.state === 'done')).toHaveLength(2);
    other.send({ type: 'control', droneId: drones[2]!.id, action: 'release' });
    other.close();
    await landed();
    const listed: SwarmDto[] = (await call('GET', `/api/v2/organisations/${owner.orgId}/swarms`)).json();
    expect(listed[0]).toMatchObject({ id: op.id, state: 'completed' });
  }, 120_000);
  it('lets a member its own failsafe takes home leave the operation – the others go on without waiting for it', async () => {
    const start = standing();
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'Failsafe' }))).json();
    await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1)), 60_000);
    // Its battery below the low-battery threshold: the drone returns to launch by itself.
    const c = drones[2]!;
    const sim = c.sim as unknown as { remainingWh: number; opts: { capacityWh: number } };
    sim.remainingWh = sim.opts.capacityWh * 0.2;
    await waitFor(() => (s.ctx.hub.droneState(c.id)?.telemetry?.mode === 'RTL' ? true : null), 10_000);
    // Out of the operation – seen in another mode, or (back home quickly) landed before the end of
    // its mission: not counted as having completed it.
    const left = await waitFor(() => swarmUpdates(op.id).find((u) => u.members.find((m) => m.droneId === c.id)?.state === 'detached'), 15_000);
    expect(['Switched to RTL mode', 'Landed before the end of its mission']).toContain(left.members.find((m) => m.droneId === c.id)!.message);
    const rec = recordCommands(s.ctx);
    try {
      // The others fly the operation to its end; the operation sends it nothing more.
      const end = await finalState(op.id, 90_000);
      expect(end.state).toBe('completed');
      expect(end.members.filter((m) => m.state === 'done').map((m) => m.droneId).sort()).toEqual([drones[0]!.id, drones[1]!.id].sort());
      expect(rec.log.filter((x) => x.droneId === c.id)).toEqual([]);
    } finally {
      rec.restore();
    }
    await landed();
    backWhereTheyStarted(start);
  }, 150_000);

  it("refuses a member's own mission commands while the operation flies; other commands take it out first", async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'Member commands' }))).json();
    await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1)), 30_000);
    const [a, b] = drones;
    // Resuming, (re)starting or switching to MISSION would leave the barrier on its own.
    for (const c of [{ command: 'mission_resume' }, { command: 'mission_start' }, { command: 'set_mode', params: { mode: 'MISSION' } }]) {
      const res = await call('POST', `${org}/drones/${a!.id}/commands`, c);
      expect(res.statusCode, c.command).toBe(409);
      expect(res.json().message).toMatch(/flies in the swarm operation "Member commands" – use the operation's controls/);
    }
    // A photo is no flight command.
    expect((await call('POST', `${org}/drones/${a!.id}/commands`, { command: 'camera_photo' })).statusCode).toBe(200);
    expect(swarmUpdates(op.id).at(-1)!.members.find((m) => m.droneId === a!.id)!.state).not.toBe('detached');
    // Holding, returning, landing … one member: it leaves the operation, the others do not wait for it.
    expect((await call('POST', `${org}/drones/${b!.id}/commands`, { command: 'hold' })).statusCode).toBe(200);
    const left = await waitFor(() => swarmUpdates(op.id).find((u) => u.members.find((m) => m.droneId === b!.id)?.state === 'detached'), 5_000);
    expect(left.members.find((m) => m.droneId === b!.id)!.message).toBe('Olivia Owner sent "hold" to it');
    // Once out, it is the pilot's again.
    expect((await call('POST', `${org}/drones/${b!.id}/commands`, { command: 'rtl' })).statusCode).toBe(200);
    expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'rtl' })).statusCode).toBe(200);
    expect((await finalState(op.id)).state).toBe('completed');
    await landed();
  }, 120_000);

  it('lets another pilot take photos of a member without taking it out of the operation', async () => {
    const start = standing();
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'Photo test' }))).json();
    await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1)), 30_000);
    const other = new Viewer(`${s.wsBase}/api/v2/live?org=${owner.orgId}`, { cookie: pilot2.cookie, origin: s.baseUrl });
    await other.opened;
    other.send({ type: 'command', droneId: drones[1]!.id, requestId: 'photo-1', command: 'camera_photo' });
    expect((await other.wait((m) => m.type === 'ack' && m.requestId === 'photo-1')).result).toBe('accepted');
    // The photo took no control lock: the member stays in the operation.
    expect(s.ctx.hub.droneState(drones[1]!.id)!.controller).toBeNull();
    await new Promise((r) => setTimeout(r, 500));
    expect(swarmUpdates(op.id).at(-1)!.members.find((m) => m.droneId === drones[1]!.id)!.state).not.toBe('detached');
    other.close();
    // Ended in the air: the drones fly their missions on by themselves – through the operation's
    // holds (return altitude, above home) – and land, instead of hovering there for good.
    expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'end' })).json().state).toBe('aborted');
    await landed();
    backWhereTheyStarted(start);
    // An action refused in the state it is in changes nothing (nor is it audited).
    const audited = () => s.ctx.db.all("SELECT 1 FROM audit_log WHERE org_id = ? AND action LIKE 'swarm.%'", owner.orgId).length;
    const ready: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'Refused' }))).json();
    const before = audited();
    expect((await call('POST', `${org}/swarms/${ready.id}/actions`, { action: 'pause' })).statusCode).toBe(409);
    expect(audited()).toBe(before);
    // Ended before take-off while one is off its data link: on the ground, it has nothing to go on
    // with once back – none is said to.
    const off = drones[2]!;
    const link = cutLink(off);
    await waitFor(() => (s.ctx.hub.droneState(off.id)?.online ? null : true), 10_000);
    const endedReady = await call('POST', `${org}/swarms/${ready.id}/actions`, { action: 'end' });
    expect(endedReady.statusCode).toBe(200);
    expect(endedReady.json()).toMatchObject({ state: 'aborted', message: 'Ended by Olivia Owner' });
    expect((endedReady.json() as SwarmDto).members.map((m) => m.message)).toEqual([null, null, null]);
    link.back();
    await waitFor(() => (s.ctx.hub.droneState(off.id)?.online && s.ctx.hub.droneState(off.id)?.telemetry ? true : null), 20_000);
  }, 150_000);

  it('lets a member that left the operation in the air fly through its holds; refused commands keep it in', async () => {
    const start = standing();
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'Leave in the air' }))).json();
    await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 2)), 60_000);
    const b = drones[1]!;
    // A command the drone refuses (a mode it does not know) does not take it out.
    expect((await call('POST', `${org}/drones/${b.id}/commands`, { command: 'set_mode', params: { mode: 'mission' } })).json().result).toBe('rejected');
    await new Promise((r) => setTimeout(r, 300));
    expect(swarmUpdates(op.id).at(-1)!.members.find((m) => m.droneId === b.id)!.state).not.toBe('detached');
    // Paused by hand (accepted: it leaves the operation), then resumed: it flies its mission on –
    // through the operation's holds ahead – and lands at home like the others.
    expect((await call('POST', `${org}/drones/${b.id}/commands`, { command: 'mission_pause' })).statusCode).toBe(200);
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.find((m) => m.droneId === b.id)?.state === 'detached'), 5_000);
    expect((await call('POST', `${org}/drones/${b.id}/commands`, { command: 'mission_resume' })).statusCode).toBe(200);
    await landed();
    backWhereTheyStarted(start);
  }, 150_000);

  it('keeps a member whose data link is lost in the air in the operation: the others wait for it at their next hold, and fly on with it once it is back', async () => {
    const start = standing();
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'Link lost in the air' }))).json();
    await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
    // Paused and resumed on the way (each pause answered): nothing is owed to any of them since.
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1 && m.state === 'flying')), 60_000);
    expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'pause' })).json().state).toBe('paused');
    await waitFor(allHolding, 10_000);
    expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'resume' })).json().state).toBe('running');
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 2 && m.state === 'flying')), 60_000);
    // The link of one member is lost (it flies its mission on by itself) …
    const b = drones[1]!;
    const rec = recordCommands(s.ctx);
    try {
      const link = cutLink(b);
      const lost = await waitFor(() => swarmUpdates(op.id).find((u) => u.members.find((m) => m.droneId === b.id)?.message?.startsWith('Data link lost')), 10_000);
      expect(lost.members.find((m) => m.droneId === b.id)).toMatchObject({ state: 'flying', message: 'Data link lost – it holds by itself at its next sync point, where the others wait for it' });
      const note = await viewer.wait((m) => m.type === 'notification' && m.notification.code === 'swarm_member_link_lost' && m.notification.droneId === b.id);
      expect(note.notification.message).toBe(
        `Swarm-2 in "Link lost in the air": data link lost – it holds by itself at its next sync point, where the others wait for it. The others keep at least 10 m from where it may fly. If it does not come back, the others go on waiting for it – after Return all at their next step home, after Land all or End wherever their way would come within 10 m of where it may go: once you know where it is (landed, or out of their way), leave it out and they no longer wait for it.`,
      );
      // … it holds at its next sync point, and the others wait for it at theirs: none is released.
      await waitFor(() => (atHold(b) && swarmUpdates(op.id).at(-1)!.members.every((m) => m.droneId === b.id || m.state === 'waiting') ? true : null), 30_000);
      const heldFrom = Date.now();
      await new Promise((r) => setTimeout(r, 1500));
      expect(rec.log.filter((c) => c.command === 'mission_resume' && c.at >= heldFrom)).toEqual([]);
      expect(drones.every((d) => d.id === b.id || atHold(d))).toBe(true);
      // Resuming waits for it.
      expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'pause' })).json().state).toBe('paused');
      const refused = await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'resume' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toBe('Swarm-2 has no data link – resuming waits for it; once you know where it is, leave it out (or return all home, land all, end the operation)');
      // Back: it is judged by what it says (at its hold) – paused like the others; resumed, all are
      // released together.
      link.back();
      await waitFor(() => s.ctx.hub.droneState(b.id)?.online, 20_000);
      await waitFor(() => (swarmUpdates(op.id).at(-1)!.members.find((m) => m.droneId === b.id)!.message === null ? true : null), 20_000);
      await waitFor(allHolding, 10_000);
      expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'resume' })).json().state).toBe('running');
    } finally {
      rec.restore();
    }
    const done = await finalState(op.id, 120_000);
    expect(done.state, done.message ?? '').toBe('completed');
    expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done']);
    // It never left the operation.
    expect(swarmUpdates(op.id).some((u) => u.members.some((m) => m.state === 'detached'))).toBe(false);
    await landed();
    backWhereTheyStarted(start);
  }, 180_000);

  it('answers "Pause all" without waiting for a member whose link has gone silent (its connection open): unanswered, it counts as lost and stays in the operation – back, it is judged once it has told where it is in its mission, then all go on together', async () => {
    const start = standing();
    const org = `/api/v2/organisations/${owner.orgId}`;
    const b = drones[1]!;
    // It says where it is in its mission 2 s after it moved on (a slow link): what it says as it is
    // released from the first sync point goes nowhere – its link goes silent first.
    b.client.progressDelayMs = 2000;
    const rec = recordCommands(s.ctx);
    let id = '';
    try {
      id = ((await call('POST', `${org}/swarms`, body({ name: 'Silent link' }))).json() as SwarmDto).id;
      await call('POST', `${org}/swarms/${id}/actions`, { action: 'start' });
      await waitFor(() => swarmUpdates(id).find((u) => u.members.every((m) => m.syncPassed >= 1 && m.state === 'flying')), 60_000);
      // The cloud sees only that nothing new comes from it.
      const link = stallLink(b);
      await waitFor(() => s.ctx.hub.dataLate(b.id), 10_000);
      const asked = Date.now();
      const paused = await call('POST', `${org}/swarms/${id}/actions`, { action: 'pause' });
      expect(paused.statusCode, paused.body).toBe(200);
      // Its pause – clear of where the others may go – is sent at once (its state is what the pause
      // makes it); the answer does not wait for one that sends nothing new: unanswered, that takes 10 s.
      expect(Date.now() - asked).toBeLessThan(5_000);
      expect((paused.json() as SwarmDto).members.find((m) => m.droneId === b.id)!.state).toBe('paused');
      // Nothing new from it for 10 s – before its pause goes unanswered: its data link counts as
      // lost – its connection still open – it stays in the operation, its pause owed until it is back.
      const lost = 'Data link lost – it is paused once it is back – until then it flies on to its next sync point and holds there';
      const lostNow = () => swarmUpdates(id).at(-1)!.members.find((m) => m.droneId === b.id)!.message === lost;
      await waitFor(() => lostNow() || null, 20_000);
      expect(s.ctx.hub.isOnline(b.id)).toBe(true);
      // Said once, as its message says it (its pause was on its way as its link counted as lost).
      const note = await viewer.wait((m) => m.type === 'notification' && m.notification.code === 'swarm_member_link_lost' && m.notification.data?.swarmId === id);
      expect(note.notification.message).toBe(
        `Swarm-2 in "Silent link": data link lost – it is paused once it is back – until then it flies on to its next sync point and holds there. The others keep at least 10 m from where it may fly. If it does not come back, the others go on waiting for it – after Return all at their next step home, after Land all or End wherever their way would come within 10 m of where it may go: once you know where it is (landed, or out of their way), leave it out and they no longer wait for it.`,
      );
      // (Its pause, sent at once, unanswered: 10 s after it was sent.)
      const sent = () => rec.log.filter((c) => c.droneId === b.id && c.command === 'mission_pause');
      await waitFor(() => sent()[0], 12_000);
      expect(sent()).toHaveLength(1);
      expect(sent()[0]!.at - asked).toBeLessThan(1000);
      const refused = await call('POST', `${org}/swarms/${id}/actions`, { action: 'resume' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toBe('Swarm-2 has no data link – resuming waits for it; once you know where it is, leave it out (or return all home, land all, end the operation)');
      // Meanwhile it flew on to its next sync point: where it is in its mission is not known here.
      await waitFor(() => (atHold(b) ? true : null), 20_000);
      const member = () => runtime(id).members.find((m) => m.droneId === b.id)!;
      expect(member().seq).toBeLessThan(b.sim.missionIndex);
      // Back over the same connection: its data is new at once – it is judged, by what it says, only
      // once it has told where it is in its mission too (it tells that every second: what it told
      // while silent went nowhere). Then all go on together.
      const hub = s.ctx.hub;
      const progressAt = hub.progressAt.bind(hub);
      hub.progressAt = (droneId: string) => (droneId === b.id ? null : progressAt(droneId));
      try {
        link.back();
        await waitFor(() => (hub.dataLate(b.id) ? null : true), 5_000);
        await new Promise((r) => setTimeout(r, 1000));
        expect(lostNow()).toBe(true);
      } finally {
        hub.progressAt = progressAt;
      }
      await waitFor(() => (swarmUpdates(id).at(-1)!.members.find((m) => m.droneId === b.id)!.message === null ? true : null), 20_000);
      expect(member().seq).toBe(b.sim.missionIndex);
      await waitFor(allHolding, 10_000);
      expect((await call('POST', `${org}/swarms/${id}/actions`, { action: 'resume' })).json().state).toBe('running');
    } finally {
      rec.restore();
      b.client.progressDelayMs = 0;
    }
    const done = await finalState(id, 120_000);
    expect(done.state, done.message ?? '').toBe('completed');
    expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done']);
    expect(swarmUpdates(id).some((u) => u.members.some((m) => m.state === 'detached'))).toBe(false);
    const notes = viewer.messages.filter((m) => m.type === 'notification' && m.notification.data?.swarmId === id).map((m) => m.notification.code);
    expect(notes.filter((c: string) => c === 'swarm_member_link_lost')).toHaveLength(1);
    await landed();
    backWhereTheyStarted(start);
  }, 180_000);

  it('releases the others waiting for a member that reached a hold while its link was lost only once its data are new – all together', async () => {
    const start = standing();
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'Held while unreachable' }))).json();
    await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1 && m.state === 'flying')), 60_000);
    const b = drones[1]!;
    const link = cutLink(b);
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.find((m) => m.droneId === b.id)?.message?.startsWith('Data link lost')), 10_000);
    // Unreachable, it flies on to its next hold and waits there (its progress unheard); the others
    // wait at theirs.
    await waitFor(() => (atHold(b) && swarmUpdates(op.id).at(-1)!.members.every((m) => m.droneId === b.id || m.state === 'waiting') ? true : null), 60_000);
    await new Promise((r) => setTimeout(r, 500));
    // When its link is back, all fly on together – once its data are new (what comes first may be
    // old: what it does is not known).
    const hub = s.ctx.hub;
    const real = hub.dataLate.bind(hub);
    hub.dataLate = (id: string, now?: number) => (id === b.id ? 'has sent nothing new for 6 s' : real(id, now));
    const rec = recordCommands(s.ctx);
    try {
      link.back();
      await waitFor(() => s.ctx.hub.droneState(b.id)?.online, 20_000);
      await new Promise((r) => setTimeout(r, 2000));
      expect(rec.log.filter((c) => c.command === 'mission_resume')).toEqual([]);
      // Its place in its mission (said again on hello) is known: it is at the hold the others wait at.
      const now = swarmUpdates(op.id).at(-1)!;
      const others = now.members.filter((m) => m.droneId !== b.id);
      expect(now.members.find((m) => m.droneId === b.id)!.syncPassed).toBe(others[0]!.syncPassed - 1);
      hub.dataLate = real;
      await waitFor(() => (drones.every((d) => rec.log.some((c) => c.droneId === d.id && c.command === 'mission_resume')) ? true : null), 10_000);
      // Released together: within a moment of each other, each once.
      const resumes = rec.log.filter((c) => c.command === 'mission_resume');
      expect(resumes.map((c) => c.droneId).sort()).toEqual(drones.map((d) => d.id).sort());
      expect(Math.max(...resumes.map((c) => c.at)) - Math.min(...resumes.map((c) => c.at))).toBeLessThan(200);
    } finally {
      hub.dataLate = real;
      rec.restore();
    }
    const done = await finalState(op.id, 120_000);
    expect(done.state, done.message ?? '').toBe('completed');
    expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done']);
    await landed();
    backWhereTheyStarted(start);
  }, 180_000);

  it('holds the others for a member whose data link is lost while it waits at a hold – released together once it is back', async () => {
    const start = standing();
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'Lost at its hold' }))).json();
    const x = drones[0]!;
    const others = drones.slice(1);
    const rec = recordCommands(s.ctx);
    try {
      expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' })).json().state).toBe('running');
      // The others carry out their commands a second late: released from the hold above their
      // take-off spots, the first reaches its next hold well before them …
      for (const d of others) d.client.commandDelayMs = 1000;
      await waitFor(() => {
        const u = swarmUpdates(op.id).at(-1)!;
        const first = u.members.find((m) => m.droneId === x.id)!;
        return first.state === 'waiting' && first.syncPassed === 2 && u.members.every((m) => m.droneId === x.id || m.syncPassed < 2) ? true : null;
      }, 60_000);
      // … where its data link is lost: it holds there by itself.
      const link = cutLink(x);
      const lost = await waitFor(() => swarmUpdates(op.id).find((u) => u.members.find((m) => m.droneId === x.id)?.message?.startsWith('Data link lost')), 10_000);
      expect(lost.members.find((m) => m.droneId === x.id)).toMatchObject({ state: 'waiting', message: 'Data link lost – it holds by itself at its sync point, where the others wait for it' });
      const cutAt = Date.now();
      // The others arrive: none is released while it cannot be reached.
      await waitFor(() => (drones.every((d) => atHold(d)) && swarmUpdates(op.id).at(-1)!.members.every((m) => m.state === 'waiting' && m.syncPassed === 2) ? true : null), 30_000);
      await new Promise((r) => setTimeout(r, 1500));
      expect(rec.log.filter((c) => c.command === 'mission_resume' && c.at >= cutAt)).toEqual([]);
      expect(drones.every((d) => atHold(d))).toBe(true);
      // Back – its data new: all fly on together, each released once.
      const backAt = Date.now();
      link.back();
      await waitFor(() => (drones.every((d) => rec.log.some((c) => c.droneId === d.id && c.command === 'mission_resume' && c.at >= backAt)) ? true : null), 20_000);
      const resumes = rec.log.filter((c) => c.command === 'mission_resume' && c.at >= backAt);
      expect(resumes.map((c) => c.droneId).sort()).toEqual(drones.map((d) => d.id).sort());
      expect(Math.max(...resumes.map((c) => c.at)) - Math.min(...resumes.map((c) => c.at))).toBeLessThan(200);
    } finally {
      for (const d of others) d.client.commandDelayMs = 0;
      rec.restore();
    }
    const done = await finalState(op.id, 120_000);
    expect(done.state, done.message ?? '').toBe('completed');
    expect(done.members.map((m) => m.state)).toEqual(['done', 'done', 'done']);
    expect(swarmUpdates(op.id).some((u) => u.members.some((m) => m.state === 'detached'))).toBe(false);
    await landed();
    backWhereTheyStarted(start);
  }, 180_000);

  it('releases no hold of a drone that left the operation and was told to stop since – until a member sets its mission flying again', async () => {
    const start = standing();
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'Told to stop after leaving' }))).json();
    await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1)), 60_000);
    const b = drones[1]!;
    const link = cutLink(b);
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.find((m) => m.droneId === b.id)?.message?.startsWith('Data link lost')), 10_000);
    // Ended while its link is lost: it goes on by itself once it is back – through the holds ahead.
    const ended: SwarmDto = (await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'end' })).json();
    expect(ended.message).toBe('Ended by Olivia Owner – Swarm-2 has no data link and goes on by itself once back');
    // What each says from now on: the lost one what it does until and once it is back; the others fly
    // on, nothing waited for.
    expect(ended.members.map((m) => [m.name, m.message])).toEqual([
      ['Swarm-1', null],
      [
        'Swarm-2',
        expect.stringMatching(
          /^Data link lost – (it flies on to its next sync point and holds there|it holds by itself at its sync point); once it is back it goes on with its mission, once its way on is at least 10 m from where the others may go$/,
        ),
      ],
      ['Swarm-3', null],
    ]);
    // Unreachable, it flies on to a hold of the operation and waits there.
    await waitFor(() => (atHold(b) ? true : null), 60_000);
    const hub = s.ctx.hub;
    const real = hub.dataLate.bind(hub);
    hub.dataLate = (id: string, now?: number) => (id === b.id ? 'has sent nothing new for 6 s' : real(id, now));
    const handle = b.sim.handleCommand.bind(b.sim);
    b.sim.handleCommand = (c, p) => (c === 'hold' ? { result: 'rejected', message: 'Not now' } : handle(c, p));
    const rec = recordCommands(s.ctx);
    try {
      link.back();
      await waitFor(() => hub.droneState(b.id)?.online, 20_000);
      // Told to hold by a member before its data are new – it refuses: it stays in its mission, at the hold …
      expect((await call('POST', `${org}/drones/${b.id}/commands`, { command: 'hold' })).json()).toMatchObject({ result: 'rejected', message: 'Not now' });
      hub.dataLate = real;
      await new Promise((r) => setTimeout(r, 3000));
      expect(hub.droneState(b.id)?.telemetry?.mode).toBe('MISSION');
      // … where the operation does not set it moving again: it was told to stop.
      expect(rec.log.filter((c) => c.droneId === b.id && c.command === 'mission_resume')).toHaveLength(0);
      // A member sets its mission flying again: on it goes – through the operation's holds ahead too.
      expect((await call('POST', `${org}/drones/${b.id}/commands`, { command: 'mission_resume' })).json().result).toBe('accepted');
      await waitFor(() => (rec.log.filter((c) => c.droneId === b.id && c.command === 'mission_resume').length >= 2 ? true : null), 60_000);
    } finally {
      hub.dataLate = real;
      b.sim.handleCommand = handle;
      rec.restore();
    }
    await landed();
    backWhereTheyStarted(start);
  }, 180_000);

  it('ended while paused, the pauses of two members lost on the way – one with no data link, one heard again but not judged yet: each goes on with its mission by itself (the one with no data link once back), through the holds ahead', async () => {
    const start = standing();
    const org = `/api/v2/organisations/${owner.orgId}`;
    // A long first leg (600 m, flown in a few seconds at ten times the speed): they are on it as the
    // operation is paused.
    const far = destinationPoint(HOME, 0, 600);
    const plan: MissionPlan = {
      ...basePlan(),
      items: [
        { id: newItemId(), type: 'takeoff', alt: 12 },
        { id: newItemId(), type: 'waypoint', ...far, alt: 12 },
        { id: newItemId(), type: 'waypoint', ...destinationPoint(far, 90, 80), alt: 12 },
        { id: newItemId(), type: 'rtl' },
      ],
    };
    const longLeg = (await call('POST', `${org}/missions`, { name: 'Long first leg', plan })).json().id;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'Pauses lost, then ended', missionId: longLeg }))).json();
    expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' })).statusCode).toBe(200);
    const [, b, c] = drones as [Drone, Drone, Drone];
    const north = (d: Drone) => (d.sim.telemetry().lat - HOME.lat) * 111_320;
    const member = (d: Drone) => swarmUpdates(op.id).at(-1)!.members.find((m) => m.droneId === d.id)!;
    await waitFor(() => (drones.every((d) => member(d).state === 'flying' && north(d) > 60 && north(d) < 300) ? true : null), 60_000, 10);
    // Their links go silent (their connections open) as the operation is paused: their pauses go
    // nowhere – they fly on with their missions, to the holds ahead.
    const lost = stallLink(b);
    const heard = stallLink(c);
    const stalledAt = Date.now();
    const pausing = call('POST', `${org}/swarms/${op.id}/actions`, { action: 'pause' });
    // One is heard again before its pause times out – where it is in its mission (told every second)
    // still going nowhere.
    await new Promise((r) => setTimeout(r, Math.max(0, stalledAt + 6000 - Date.now())));
    heard.back();
    const progress = dropProgress(c.client);
    try {
      const paused = await pausing;
      expect(paused.statusCode, paused.body).toBe(200);
      await waitFor(() => (member(b).message === LOST_PAUSE && member(c).message === HEARD_AGAIN ? true : null), 10_000);
      expect([member(b).state, member(c).state]).toEqual(['paused', 'paused']);
      const rec = recordCommands(s.ctx);
      try {
        const ended = await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'end' });
        expect(ended.json().message).toBe(`Ended by Olivia Owner – ${b.name} has no data link and goes on by itself once back – ${c.name} goes on by itself once its way on is at least 10 m from where the others may go`);
        progress.back();
        // The one heard again flies on to the hold ahead of it, where it is released as the others are.
        await waitFor(() => (rec.log.some((x) => x.droneId === c.id && x.command === 'mission_resume') ? true : null), 30_000);
        // The one with no data link holds at the hold ahead of it …
        await waitFor(() => (atHold(b) ? true : null), 30_000);
        await new Promise((r) => setTimeout(r, 1000));
        expect(rec.log.filter((x) => x.droneId === b.id)).toEqual([]);
        // … until it is back: on it goes.
        lost.back();
        await waitFor(() => (rec.log.some((x) => x.droneId === b.id && x.command === 'mission_resume') ? true : null), 20_000);
      } finally {
        rec.restore();
      }
    } finally {
      progress.back();
    }
    await landed();
    backWhereTheyStarted(start);
  }, 180_000);

  it('ends an operation on its way home: each drone finishes it by itself; ending during the upload keeps it ended', async () => {
    const start = standing();
    const org = `/api/v2/organisations/${owner.orgId}`;
    const op: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'End on the way home' }))).json();
    await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 2)), 60_000);
    expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'rtl' })).json().message).toBe('Climbing to separate return altitudes');
    expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'end' })).json().state).toBe('aborted');
    await landed();
    backWhereTheyStarted(start);
    // Ended while the missions were being uploaded (slow drones): not "ready" afterwards.
    const hub = s.ctx.hub as unknown as { uploadMission: (...a: unknown[]) => Promise<unknown> };
    const upload = hub.uploadMission.bind(hub);
    hub.uploadMission = async (...a: unknown[]) => {
      await new Promise((r) => setTimeout(r, 1500));
      return upload(...a);
    };
    try {
      const creating = call('POST', `${org}/swarms`, body({ name: 'Ended while uploading' }));
      const uploading = await waitFor(() => viewer.messages.find((m) => m.type === 'swarm' && m.swarm.name === 'Ended while uploading' && m.swarm.state === 'uploading'), 5_000);
      expect((await call('POST', `${org}/swarms/${uploading.swarm.id}/actions`, { action: 'end' })).json().state).toBe('aborted');
      const created = await creating;
      expect(created.json().state).toBe('aborted');
      expect((await call('GET', `${org}/swarms/${uploading.swarm.id}`)).json().state).toBe('aborted');
    } finally {
      hub.uploadMission = upload;
    }
  }, 150_000);

  it("ended in the air, its drones flying on its missions are kept apart as one operation (the swarm's separation) – one a member flies since is on its own; one gone silent counts as lost for where it may go", async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    const [a, b, c] = drones as [(typeof drones)[number], (typeof drones)[number], (typeof drones)[number]];
    const same = (x: (typeof drones)[number], y: (typeof drones)[number]) => s.ctx.swarms.sameOperation(x.id, y.id);
    const op: SwarmDto = (await call('POST', `${org}/swarms`, body({ name: 'Ended, flying on' }))).json();
    await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' });
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 2)), 60_000);
    expect(same(a, b) && same(b, c) && same(a, c)).toBe(true);
    expect((await call('POST', `${org}/swarms/${op.id}/actions`, { action: 'end' })).json().state).toBe('aborted');
    // They fly their missions on, their holds released as that is clear of the others: one operation still.
    expect(same(a, b) && same(b, c) && same(a, c)).toBe(true);
    // A member flies one since (holds it where it is): it is on its own – the fleet's separation.
    expect((await call('POST', `${org}/drones/${c.id}/commands`, { command: 'hold' })).statusCode).toBe(200);
    await waitFor(() => s.ctx.hub.droneState(c.id)?.telemetry?.mode === 'HOLD' || null, 10_000);
    expect(same(a, c) || same(b, c)).toBe(false);
    expect(same(a, b)).toBe(true);
    // Set flying its mission again by a member: it flies with them again.
    expect((await call('POST', `${org}/drones/${c.id}/commands`, { command: 'mission_resume' })).statusCode).toBe(200);
    await waitFor(() => s.ctx.hub.droneState(c.id)?.telemetry?.mode === 'MISSION' || null, 10_000);
    expect(same(a, c) && same(b, c)).toBe(true);
    // One of them goes silent – its connection open: nothing new from it for 10 s, and its data link
    // counts as lost for where it may go (as when its connection closes: should it hold, its
    // failsafe's way home too); heard again, it no longer does.
    const groups = () => [...(s.ctx.swarms as unknown as { groups: Set<{ bodies: Map<string, { lost: boolean }> }> }).groups];
    const lost = (id: string) => groups().some((g) => g.bodies.get(id)?.lost);
    expect(groups().some((g) => g.bodies.has(a.id))).toBe(true);
    const link = stallLink(a);
    try {
      await new Promise((r) => setTimeout(r, 5_000));
      expect(lost(a.id)).toBe(false);
      await waitFor(() => lost(a.id) || null, 10_000);
      expect(s.ctx.hub.isOnline(a.id)).toBe(true);
    } finally {
      link.back();
    }
    await waitFor(() => (lost(a.id) ? null : true), 10_000);
    await landed();
    // Landed: none flies it any more.
    expect(same(a, b) || same(b, c) || same(a, c)).toBe(false);
  }, 150_000);

  it('ends the operation when its operator can no longer control drones', async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    const p2 = api(s.app, pilot2);
    const rec = recordCommands(s.ctx);
    const op: SwarmDto = (await p2('POST', `${org}/swarms`, body({ name: 'Demotion test' }))).json();
    expect((await p2('POST', `${org}/swarms/${op.id}/actions`, { action: 'start' })).statusCode).toBe(200);
    await waitFor(() => swarmUpdates(op.id).find((u) => u.members.every((m) => m.syncPassed >= 1)), 30_000);
    // The operation's start went to the drones in the operator's name.
    expect(rec.log.some((c) => c.userId === pilot2.userId && c.command === 'mission_start' && c.delivered)).toBe(true);
    await call('PATCH', `${org}/members/${pilot2.userId}`, { role: 'viewer' });
    const demotedAt = Date.now();
    const ended = await finalState(op.id, 5000);
    expect(ended.state).toBe('aborted');
    expect(ended.message).toMatch(/Second Pilot can no longer control drones/);
    await new Promise((r) => setTimeout(r, 2000));
    expect(rec.log.filter((c) => c.userId === pilot2.userId && c.delivered && c.at > demotedAt)).toHaveLength(0);
    rec.restore();
    // Another pilot takes over and brings the drones home.
    for (const d of drones) expect((await call('POST', `${org}/drones/${d.id}/commands`, { command: 'rtl' })).statusCode).toBe(200);
    await landed();
    await call('PATCH', `${org}/members/${pilot2.userId}`, { role: 'pilot' });
  }, 120_000);

  it("checks every drone's mission against the airspace before uploading", async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    const zone = await call('POST', `${org}/airspace/zones`, { name: 'Prison', type: 'prohibited', geometry: { kind: 'circle', center: destinationPoint(HOME, 0, 1500), radiusM: 60 }, ceilingM: 500 });
    expect(zone.statusCode).toBe(201);
    const plan = basePlan();
    plan.items = [plan.items[0]!, { id: newItemId(), type: 'waypoint', ...destinationPoint(HOME, 0, 1800), alt: 12 }, { id: newItemId(), type: 'rtl' }];
    const over = (await call('POST', `${org}/missions`, { name: 'Over the prison', plan })).json().id;
    const preview = (await call('POST', `${org}/swarms/preview`, body({ missionId: over }))).json();
    expect(preview.airspace).toHaveLength(3);
    expect(preview.airspace.every((a: any) => a.verdict === 'blocked' && a.conflicts[0].name === 'Prison')).toBe(true);
    const before = (await call('GET', `${org}/swarms`)).json().length;
    const refused = await call('POST', `${org}/swarms`, body({ missionId: over }));
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: 'airspace_blocked' });
    expect(refused.json().details.drones.map((d: any) => d.droneId).sort()).toEqual(drones.map((d) => d.id).sort());
    expect((await call('GET', `${org}/swarms`)).json()).toHaveLength(before);
    // Pilots cannot override; the owner can, and the override is audited.
    expect((await api(s.app, pilot2)('POST', `${org}/swarms`, body({ missionId: over, acceptAirspaceConflicts: true }))).statusCode).toBe(403);
    const forced = await call('POST', `${org}/swarms`, body({ missionId: over, acceptAirspaceConflicts: true, name: 'Override test' }));
    expect(forced.statusCode).toBe(201);
    expect(forced.json().state).toBe('ready');
    expect(s.ctx.db.get<any>("SELECT * FROM audit_log WHERE org_id = ? AND action = 'mission.airspace_override' AND target = ?", owner.orgId, over)).toMatchObject({ user_id: owner.userId });
    // While the operation runs, its drones' missions cannot be replaced one by one.
    const replace = await call('POST', `${org}/missions/${missionId}/upload`, { droneId: drones[0]!.id });
    expect(replace.statusCode).toBe(409);
    expect(replace.json().message).toContain('Override test');
    expect((await call('POST', `${org}/swarms/${forced.json().id}/actions`, { action: 'end' })).statusCode).toBe(200);
    expect((await call('POST', `${org}/missions/${missionId}/upload`, { droneId: drones[0]!.id })).json()).toMatchObject({ result: 'accepted' });
    await call('DELETE', `${org}/airspace/zones/${zone.json().id}`);
  }, 60_000);
});

describe('real-time UTM monitoring and the notification centre', () => {
  const cmd = async (droneId: string, command: string, params: Record<string, unknown> = {}) => {
    const requestId = Math.random().toString(36).slice(2);
    viewer.send({ type: 'command', droneId, requestId, command, params });
    return viewer.wait((m) => m.type === 'ack' && m.requestId === requestId);
  };
  const note = (code: string, droneId?: string) => viewer.wait((m) => m.type === 'notification' && m.notification.code === code && (!droneId || m.notification.droneId === droneId), 30_000);

  it('reports approach, infringement and the end of an infringement of a restricted area', async () => {
    const d = drones[0]!;
    // Measured from where it stands (a test that failed half way may have landed it away from its home – see afterEach).
    const stand = { ...s.ctx.hub.droneState(d.id)!.telemetry! };
    const center = destinationPoint(stand, 0, 120);
    const zone = await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/zones`, { name: 'Test helipad', type: 'restricted', geometry: { kind: 'circle', center, radiusM: 30 }, floorM: 0, ceilingM: 150 });
    expect(zone.statusCode).toBe(201);
    expect((await cmd(d.id, 'takeoff', { alt: 15 })).result).toBe('accepted');
    await waitFor(() => (s.ctx.hub.droneState(d.id)?.telemetry?.altRel ?? 0) > 13, 20_000);
    await cmd(d.id, 'goto', { ...center, alt: 15 });
    const near = await note('zone_approach', d.id);
    expect(near.notification.level).toBe('warning');
    const inside = await note('zone_infringement', d.id);
    expect(inside.notification).toMatchObject({ level: 'critical', category: 'airspace', title: 'Inside restricted area' });
    // Leaving the zone resolves the infringement.
    await cmd(d.id, 'goto', { lat: stand.lat, lon: stand.lon, alt: 15 });
    const resolved = await viewer.wait((m) => m.type === 'notification' && m.notification.id === inside.notification.id && m.notification.resolvedAt, 30_000);
    expect(resolved.notification.resolvedAt).toBeTruthy();
  }, 60_000);

  it('reports the altitude limit and a loss of separation between own drones', async () => {
    const [a, b] = drones;
    // Flying at 15 m (each test starts with the drones on the ground – see afterEach).
    expect((await cmd(a!.id, 'takeoff', { alt: 15 })).result).toBe('accepted');
    await waitFor(() => (s.ctx.hub.droneState(a!.id)?.telemetry?.altRel ?? 0) > 13, 20_000);
    await call('PATCH', `/api/v2/organisations/${owner.orgId}`, { settings: { maxAltitudeM: 12 } });
    expect((await note('altitude_limit', a!.id)).notification.message).toMatch(/limit is 12 m/);
    await call('PATCH', `/api/v2/organisations/${owner.orgId}`, { settings: { maxAltitudeM: 120 } });
    expect((await cmd(b!.id, 'takeoff', { alt: 18 })).result).toBe('accepted');
    await waitFor(() => (s.ctx.hub.droneState(b!.id)?.telemetry?.altRel ?? 0) > 15, 20_000);
    const ta = s.ctx.hub.droneState(a!.id)!.telemetry!;
    await cmd(b!.id, 'goto', { lat: ta.lat, lon: ta.lon, alt: 18 });
    const sep = await note('loss_of_separation');
    expect(sep.notification.category).toBe('separation');
    await cmd(a!.id, 'land');
    await cmd(b!.id, 'land');
  }, 60_000);

  it('lists notifications with the unread count and marks them read', async () => {
    const list = (await call('GET', `/api/v2/organisations/${owner.orgId}/notifications?limit=100`)).json();
    expect(list.unread).toBeGreaterThanOrEqual(4);
    expect(list.items[0].createdAt >= list.items.at(-1).createdAt).toBe(true);
    expect(list.items.some((n: any) => n.code === 'zone_infringement' && n.droneName === 'Swarm-1')).toBe(true);
    const read = await call('POST', `/api/v2/organisations/${owner.orgId}/notifications/read`, {});
    expect(read.statusCode).toBe(200);
    expect((await call('GET', `/api/v2/organisations/${owner.orgId}/notifications`)).json().unread).toBe(0);
    // Another member has their own read state.
    expect((await api(s.app, pilot2)('GET', `/api/v2/organisations/${owner.orgId}/notifications`)).json().unread).toBeGreaterThan(0);
    // Not visible to other organisations.
    const stranger = await signup(s.app);
    expect((await api(s.app, stranger)('GET', `/api/v2/organisations/${owner.orgId}/notifications`)).statusCode).toBe(404);
  });
});
