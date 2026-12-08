/**
 * Loss of separation between own drones is judged along the stretch flown between two telemetry
 * updates: two drones passing each other between updates are reported too.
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

function setup(sameSwarm = false) {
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
  new UtmMonitor({ db: {} as Db, hub, airspace: {} as AirspaceService, notifications, sameSwarm: () => sameSwarm }, { intervalMs: Number.MAX_SAFE_INTEGER, clearAfterMs: 10_000 });
  const report = (droneId: string, p: { lat: number; lon: number }, altRel: number) => {
    const t = { lat: p.lat, lon: p.lon, altRel, altMsl: 400 + altRel, inAir: true, armed: true, t: Date.now(), mode: 'MISSION' } as unknown as Telemetry;
    latest.set(droneId, t);
    events.emit('telemetry', 'org', droneId, t);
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
    const swarm = setup(true);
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
    vi.advanceTimersByTime(500);
    swarm.report('b', destinationPoint(destinationPoint(HOME, 90, -30), 0, 1), 42);
    expect(swarm.created.map((n) => n.code)).toEqual(['loss_of_separation']);
  });
});
