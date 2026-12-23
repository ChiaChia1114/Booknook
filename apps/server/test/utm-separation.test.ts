/**
 * Loss of separation between own drones is judged along the stretch flown between two telemetry
 * updates: two drones passing each other between updates are reported too – each position at when it
 * was made, however late it comes.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destinationPoint, type Telemetry } from '@athena-sky/shared';
import { UtmMonitor } from '../src/airspace/utm-monitor';
import type { AirspaceService } from '../src/airspace/providers';
import type { Db } from '../src/db/database';
import type { Hub } from '../src/realtime/hub';
import type { NotificationService } from '../src/realtime/notifications';

const HOME = { lat: 47.3977, lon: 8.5456 };

/** `swarmOf`: the swarm operation a drone flies as one of now (see `UtmMonitor`'s deps), by default none. */
function setup(swarmOf: (droneId: string) => object | null = () => null) {
  const events = new EventEmitter();
  const latest = new Map<string, Telemetry>();
  const created: { droneId?: string | null; code: string; message: string; data: unknown }[] = [];
  const resolved: string[] = [];
  const updated: { id: string; message: string; data: unknown; at: number }[] = [];
  // Only the drones connected now are looked at (nothing is read with an update).
  const hub = {
    events,
    droneName: (id: string) => id.toUpperCase(),
    connectedDrones: () => [...latest.entries()].map(([droneId, telemetry]) => ({ droneId, name: droneId.toUpperCase(), telemetry })),
  } as unknown as Hub;
  const notifications = {
    create: (_org: string, n: { droneId?: string | null; code: string; message: string; data: unknown }) => {
      created.push(n);
      return { id: `n${created.length}` };
    },
    resolve: (_org: string, id: string) => void resolved.push(id),
    update: (_org: string, id: string, change: { message: string; data: unknown }) => void updated.push({ id, ...change, at: Date.now() }),
  } as unknown as NotificationService;
  // Only the separation check runs (zones are checked at most once per "interval").
  new UtmMonitor({ db: {} as Db, hub, airspace: {} as AirspaceService, notifications, swarmOf }, { intervalMs: Number.MAX_SAFE_INTEGER, clearAfterMs: 10_000 });
  // `at`: when the position was made, in the cloud's clock (null: not known – it is taken as it comes).
  const report = (droneId: string, p: { lat: number; lon: number }, altRel: number, at: number | null = null, inAir = true) => {
    const t = { lat: p.lat, lon: p.lon, altRel, altMsl: 400 + altRel, inAir, armed: inAir, t: Date.now(), mode: inAir ? 'MISSION' : 'LAND' } as unknown as Telemetry;
    latest.set(droneId, t);
    events.emit('telemetry', 'org', droneId, t, at);
  };
  return { report, created, resolved, updated, disconnect: (droneId: string) => latest.delete(droneId) };
}

describe('loss of separation between telemetry updates', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T10:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('reports two drones that passed each other between two updates a second apart', () => {
    const { report, created } = setup();
    const a = destinationPoint(HOME, 0, 2);
    // B crosses A's position at 42 m/s, 21 m before and 21 m after it at its updates.
    for (let k = 0; k < 4; k++) {
      report('a', a, 40);
      report('b', destinationPoint(HOME, 90, -63 + k * 42), 40);
      vi.advanceTimersByTime(1000);
    }
    const sep = created.filter((n) => n.code === 'loss_of_separation');
    expect(sep).toHaveLength(1);
    expect(sep[0]!.data).toMatchObject({ horizontalM: 2, verticalM: 0 });
    expect(sep[0]!.message).toMatch(/came 2 m apart horizontally and 0 m vertically/);
  });

  it('says how close the two came so far while it lasts: again a metre or more closer, at most once a second – and as it ends', () => {
    const { report, created, updated, resolved } = setup();
    const a = destinationPoint(HOME, 0, 2);
    const t0 = Date.now();
    // B comes 2 m nearer every half second, from 25 m to 1 m away – then goes off the same way.
    const ds = [25, 23, 21, 19, 17, 15, 13, 11, 9, 7, 5, 3, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31];
    for (const d of ds) {
      report('a', a, 40);
      report('b', destinationPoint(a, 90, d), 40);
      vi.advanceTimersByTime(500);
    }
    const sep = created.filter((n) => n.code === 'loss_of_separation');
    expect(sep).toHaveLength(1);
    // Said as they first came within 20 m – B's update a moment after A's: about B and A.
    expect(sep[0]!.message).toBe('B and A came 19 m apart horizontally and 0 m vertically.');
    // Closer by a metre or more: said again – a second after it was last said (with A's update then,
    // as close as B came by its update before), not with every update.
    const said = updated.map((u) => [u.message, (u.at - t0) / 1000]);
    expect(said).toEqual([
      ['B and A came 17 m apart horizontally and 0 m vertically.', 2.5],
      ['B and A came 13 m apart horizontally and 0 m vertically.', 3.5],
      ['B and A came 9 m apart horizontally and 0 m vertically.', 4.5],
      ['B and A came 5 m apart horizontally and 0 m vertically.', 5.5],
      ['B and A came 1 m apart horizontally and 0 m vertically.', 6.5],
    ]);
    expect(updated.at(-1)!.data).toEqual({ otherDroneId: 'a', otherName: 'A', horizontalM: 1, verticalM: 0 });
    expect(updated.every((u) => u.id === 'n1')).toBe(true);
    expect(resolved).toEqual([]);
    // Apart again for the usual wait: it ends – saying the closest they came.
    for (let k = 0; k < 24; k++) {
      report('a', a, 40);
      report('b', destinationPoint(a, 90, 31), 40);
      vi.advanceTimersByTime(500);
    }
    expect(resolved).toEqual(['n1']);
    expect(updated).toHaveLength(5);
  });

  it('says the closest they came as it ends, also when that was within the last second', () => {
    const { report, updated, resolved, disconnect } = setup();
    const a = destinationPoint(HOME, 0, 2);
    // 19 m, then 12 m a quarter of a second later (not said yet: within a second of the first) – then B
    // is gone: the alert ends, saying 12 m.
    report('a', a, 40);
    report('b', destinationPoint(a, 90, 25), 40);
    vi.advanceTimersByTime(250);
    report('a', a, 40);
    report('b', destinationPoint(a, 90, 19), 40);
    vi.advanceTimersByTime(250);
    report('b', destinationPoint(a, 90, 12), 40);
    // (Where A was then is known once its position of then has come.)
    report('a', a, 40);
    expect(updated).toEqual([]);
    disconnect('b');
    vi.advanceTimersByTime(10_500);
    report('a', a, 40);
    expect(updated.map((u) => u.message)).toEqual(['B and A came 12 m apart horizontally and 0 m vertically.']);
    expect(resolved).toEqual(['n1']);
  });

  it('reports two drones that passed each other on the antimeridian between two updates', () => {
    const { report, created } = setup();
    const AM = { lat: -15, lon: 180 };
    const a = destinationPoint(AM, 0, 2);
    // B crosses 180° (and A's position on it) between two updates, 21 m west and 21 m east of it.
    for (let k = 0; k < 4; k++) {
      report('a', a, 40);
      report('b', destinationPoint(AM, 90, -63 + k * 42), 40);
      vi.advanceTimersByTime(1000);
    }
    const sep = created.filter((n) => n.code === 'loss_of_separation');
    expect(sep).toHaveLength(1);
    expect(sep[0]!.data).toMatchObject({ horizontalM: 2, verticalM: 0 });
  });

  it('does not report drones that stay apart, nor stretches across a gap in the telemetry', () => {
    const parallel = setup();
    for (let k = 0; k < 4; k++) {
      parallel.report('a', destinationPoint(HOME, 0, k * 10), 40);
      parallel.report('b', destinationPoint(destinationPoint(HOME, 90, 25), 0, k * 10), 40);
      vi.advanceTimersByTime(1000);
    }
    expect(parallel.created).toHaveLength(0);
    // Ten seconds without telemetry: the straight line in between is not what was flown.
    const gap = setup();
    gap.report('a', HOME, 40);
    gap.report('b', destinationPoint(HOME, 90, -300), 40);
    vi.advanceTimersByTime(10_000);
    gap.report('b', destinationPoint(HOME, 90, 300), 40);
    gap.report('a', HOME, 40);
    expect(gap.created).toHaveLength(0);
    // Nor across a gap of the other's: A hovers, its positions 5 s late – those of the four seconds
    // B said nothing (300 m west of A before them, 300 m east after) come once B is heard again.
    const late = setup();
    const t0 = Date.now();
    for (let k = 0; k <= 20; k++) {
      vi.setSystemTime(t0 + k * 500);
      if (k === 0 || k >= 8) late.report('b', destinationPoint(HOME, 90, k === 0 ? -300 : 300), 40, t0 + k * 500);
      if (k >= 10) late.report('a', HOME, 40, t0 + k * 500 - 5000);
    }
    expect(late.created).toHaveLength(0);
  });

  it('clears a loss of separation once the other drone is no longer connected (and only after the usual wait)', () => {
    const { report, created, resolved, disconnect } = setup();
    report('a', HOME, 40);
    report('b', destinationPoint(HOME, 90, 3), 40);
    expect(created.map((n) => n.code)).toEqual(['loss_of_separation']);
    // B's link is gone: it is not among the connected drones any more.
    disconnect('b');
    vi.advanceTimersByTime(5000);
    report('a', HOME, 40);
    expect(resolved).toEqual([]);
    vi.advanceTimersByTime(6000);
    report('a', HOME, 40);
    expect(resolved).toEqual(['n1']);
    // Cleared once: nothing more to clear with later updates.
    vi.advanceTimersByTime(20_000);
    report('a', HOME, 40);
    expect(resolved).toEqual(['n1']);
  });

  it('uses the tighter limits within a swarm operation, between updates as well', () => {
    const one = {};
    const swarm = setup(() => one);
    const a = HOME;
    // 15 m apart (formation spacing): not reported; passing 1 m apart vertically 2 m: reported.
    swarm.report('a', a, 40);
    swarm.report('b', destinationPoint(HOME, 90, 15), 40);
    vi.advanceTimersByTime(500);
    swarm.report('a', a, 40);
    swarm.report('b', destinationPoint(HOME, 90, 15), 40);
    expect(swarm.created).toHaveLength(0);
    vi.advanceTimersByTime(500);
    swarm.report('b', destinationPoint(destinationPoint(HOME, 90, -10), 0, 1), 42);
    swarm.report('a', a, 40);
    vi.advanceTimersByTime(500);
    swarm.report('b', destinationPoint(destinationPoint(HOME, 90, -30), 0, 1), 42);
    swarm.report('a', a, 40);
    expect(swarm.created.map((n) => n.code)).toEqual(['loss_of_separation']);
  });

  it("holds two drones to a swarm's limits where both flew as one then – not by what each flies as now", () => {
    const one = {};
    const flies = new Map<string, object | null>([
      ['a', one],
      ['b', one],
    ]);
    const b = destinationPoint(HOME, 90, 8);
    // 8 m apart flying as one swarm operation (its limit: 5 m): nothing is said.
    const landing = setup((id) => flies.get(id) ?? null);
    for (let k = 0; k < 2; k++, vi.advanceTimersByTime(500)) {
      landing.report('a', HOME, 40);
      landing.report('b', b, 40);
    }
    // B lands where it is and is done with the operation: the stretch it flew as one with A is
    // not judged by the fleet's limits (20 m) now.
    flies.set('b', null);
    landing.report('b', b, 0, null, false);
    landing.report('a', HOME, 40);
    vi.advanceTimersByTime(500);
    landing.report('a', HOME, 40);
    expect(landing.created).toHaveLength(0);
    // Taken out of the operation in the air (flown by hand, say), still 8 m from A: from then on
    // the two are held to the fleet's limits.
    flies.set('b', one);
    const out = setup((id) => flies.get(id) ?? null);
    out.report('a', HOME, 40);
    out.report('b', b, 40);
    vi.advanceTimersByTime(500);
    flies.set('b', null);
    out.report('b', b, 40);
    out.report('a', HOME, 40);
    expect(out.created.map((n) => n.code)).toEqual(['loss_of_separation']);
    expect(out.created[0]!.data).toMatchObject({ horizontalM: 8, verticalM: 0 });
  });

  /**
   * Two drones crossing at right angles, 10 m/s each, coming `miss` m apart at the closest: their
   * positions every 200 ms as made (`at`, cloud clock) and as they arrive – B's `delay(k)` ms later
   * (its k-th) – then both far apart a while later (an alert there ends, saying the closest).
   */
  function crossing(miss: number, delay: (k: number) => number) {
    const t0 = Date.now();
    const out: { id: string; at: number; s: number; arrive: number; p: { lat: number; lon: number } }[] = [];
    for (let k = 0; k <= 50; k++) {
      const at = t0 + k * 200;
      const d = (k * 200) / 100;
      out.push({ id: 'a', at, s: k / 5, arrive: at, p: destinationPoint(HOME, 90, -50 + d) });
      out.push({ id: 'b', at, s: k / 5, arrive: at + delay(k), p: destinationPoint(HOME, 0, -50 + d + miss * Math.SQRT2) });
    }
    return out.sort((x, y) => x.arrive - y.arrive);
  }
  function fly(x: ReturnType<typeof setup>, samples: ReturnType<typeof crossing>, timed = true) {
    for (const m of samples) {
      vi.setSystemTime(m.arrive);
      x.report(m.id, m.p, 40, timed ? m.at : null);
    }
    vi.advanceTimersByTime(11_000);
    x.report('a', destinationPoint(HOME, 90, 500), 40, timed ? Date.now() : null);
    x.report('b', destinationPoint(HOME, 0, 500), 40, timed ? Date.now() : null);
    const sep = x.created.filter((n) => n.code === 'loss_of_separation');
    // The closest they came, as said last.
    const said = (x.updated.at(-1)?.data ?? sep[0]?.data) as { horizontalM: number; verticalM: number } | undefined;
    return { alerts: sep.length, said };
  }

  it("places each position at when it was made: one drone's coming seconds late over a slow uplink is checked as it comes", () => {
    // B's uplink takes 3 s: its positions come 3 s after A's of the same time. They pass 8.4 m apart.
    const slow = fly(setup(), crossing(8.4, () => 3000));
    expect(slow).toEqual({ alerts: 1, said: { otherDroneId: expect.any(String), otherName: expect.any(String), horizontalM: 8, verticalM: 0 } });
    // Placed by their arrival, B's positions would be 30 m behind where it was: they would seem
    // to come 4 m apart when they were never closer than 25 m.
    expect(fly(setup(), crossing(25, () => 3000)).alerts).toBe(0);
  });

  it('keeps positions in the order they were made when a link delays them by different amounts', () => {
    // Each of B's positions takes 0–2 s on its way (in a fixed, shuffled pattern): they come out of
    // order. 21 m apart at the closest: nothing is reported; 8.4 m apart: it says 8 m.
    const delays = [1700, 300, 1100, 0, 1900, 600, 1400, 200, 900, 1600];
    expect(fly(setup(), crossing(21, (k) => delays[k % delays.length]!)).alerts).toBe(0);
    const near = fly(setup(), crossing(8.4, (k) => delays[k % delays.length]!));
    expect(near.alerts).toBe(1);
    expect(near.said).toMatchObject({ horizontalM: 8, verticalM: 0 });
    // B stops 24 m short of A's line and goes on 0.8 s after A passed: never closer than 22 m.
    for (let turn = 0; turn < delays.length; turn++) {
      const waits = crossing(0, (k) => delays[(k + turn) % delays.length]!).map((m) =>
        m.id === 'a' ? m : { ...m, p: destinationPoint(HOME, 0, m.s < 2.6 ? -50 + m.s * 10 : m.s < 5.8 ? -24 : -24 + (m.s - 5.8) * 10) },
      );
      expect(fly(setup(), waits).alerts).toBe(0);
    }
  });

  it('checks the stretches a late position changes on both sides of it', () => {
    // A hovers; B flies south 30 m west of it, turns there and flies east over it: the position of its turn comes last.
    const { report, created } = setup();
    const t0 = Date.now();
    for (const k of [0, 2, 4]) report('a', HOME, 40, t0 + k * 700);
    report('b', destinationPoint(destinationPoint(HOME, 90, -30), 0, 60), 40, t0);
    vi.advanceTimersByTime(4000);
    report('b', destinationPoint(HOME, 90, 30), 40, t0 + 2800);
    // (Straight from the first to the last it would have passed 21 m from A.)
    expect(created).toHaveLength(0);
    report('b', destinationPoint(HOME, 90, -30), 40, t0 + 1400);
    expect(created.map((n) => n.code)).toEqual(['loss_of_separation']);
    expect(created[0]!.data).toMatchObject({ horizontalM: 0, verticalM: 0 });
  });

  it('takes positions by when they came while a drone has not told its time – and not in one track with those it has', () => {
    // No times at all (and no delay): the passing at 8.4 m is found by their arrival.
    expect(fly(setup(), crossing(8.4, () => 0), false)).toMatchObject({ alerts: 1, said: { horizontalM: 8 } });
    // B sat 30 m west of A as its position came without a time, 2 s late; now, timed, it is 30 m
    // east: the line between the two (over A) is not what it flew.
    const { report, created } = setup();
    report('a', HOME, 40, Date.now());
    report('b', destinationPoint(HOME, 90, -30), 40);
    vi.advanceTimersByTime(400);
    report('a', HOME, 40, Date.now());
    report('b', destinationPoint(HOME, 90, 30), 40, Date.now());
    vi.advanceTimersByTime(400);
    report('a', HOME, 40, Date.now());
    report('b', destinationPoint(HOME, 90, 30), 40, Date.now());
    expect(created).toHaveLength(0);
  });

  it('counts the stretch in which a drone landed or took off as flown', () => {
    const t0 = Date.now();
    // A crosses B's spot 5 m up at 42 m/s, between its updates, 21 m away at either – B lands meanwhile.
    const landing = setup();
    landing.report('b', HOME, 2, t0);
    landing.report('a', destinationPoint(HOME, 90, -21), 5, t0);
    landing.report('a', destinationPoint(HOME, 90, 21), 5, t0 + 1000);
    expect(landing.created).toHaveLength(0);
    landing.report('b', HOME, 0, t0 + 1000, false);
    expect(landing.created.map((n) => n.code)).toEqual(['loss_of_separation']);
    // B takes off meanwhile – its position on the ground comes last.
    const takeoff = setup();
    takeoff.report('a', destinationPoint(HOME, 90, -21), 5, t0);
    takeoff.report('a', destinationPoint(HOME, 90, 21), 5, t0 + 1000);
    takeoff.report('b', HOME, 2, t0 + 1000);
    expect(takeoff.created).toHaveLength(0);
    takeoff.report('b', HOME, 0, t0, false);
    expect(takeoff.created.map((n) => n.code)).toEqual(['loss_of_separation']);
  });

  it('finds a pass after a long flight elsewhere – and nothing where the other flew long before', () => {
    // B flies 600 m west at 10 m/s, turns and comes back, its positions 1.6 s late: over A's place
    // after 10 s – A takes off there only after 40 s – and again after 110 s, 3 m from A.
    const { report, created } = setup();
    const t0 = Date.now();
    const x = (s: number) => (s < 60 ? 100 - s * 10 : -500 + (s - 60) * 10);
    let before = -1;
    for (let k = 8; k <= 600; k++) {
      vi.setSystemTime(t0 + k * 200);
      if (k >= 200) report('a', destinationPoint(HOME, 0, 3), 40, t0 + k * 200);
      report('b', destinationPoint(HOME, 90, x(k / 5 - 1.6)), 40, t0 + k * 200 - 1600);
      if (k === 500) before = created.length;
    }
    expect(before).toBe(0);
    expect(created.map((n) => n.code)).toEqual(['loss_of_separation']);
  });

  it('does not take a drone whose positions stopped coming for where it was last', () => {
    // A stops reporting 50 m west of the crossing point; B flies on through that point later.
    const { report, created } = setup();
    report('a', destinationPoint(HOME, 90, -50), 40);
    for (let k = 0; k <= 20; k++) {
      report('b', destinationPoint(HOME, 90, -50 + (k - 10) * 10), 40);
      vi.advanceTimersByTime(1000);
    }
    expect(created).toHaveLength(0);
  });
});
