/**
 * The geometry of the swarm operation's clearance rule (`SwarmWays`): where a drone may go, where a
 * command takes it, and which drone a command would bring within `SWARM_MIN_SEPARATION_M` of.
 */
import { describe, expect, it } from 'vitest';
import { SWARM_MIN_SEPARATION_M, destinationPoint, newItemId, type MissionPlan, type Telemetry } from '@athena-sky/shared';
import { SwarmWays } from '../src/realtime/swarm-ways';

const HOME = { lat: 47.3977, lon: 8.5456 };
const at = (east: number, north: number) => destinationPoint(destinationPoint(HOME, 90, east), 0, north);
const TIMING = { ageMs: 100, rttMs: 10 };

/** A drone's plan: take-off, a hold 100 m north, a hold 400 m north, home (`east`, `back`: its slot's offsets). */
function plan(east: number, back: number): MissionPlan {
  return {
    home: { ...at(east, -back), alt: 0 },
    items: [
      { id: newItemId(), type: 'takeoff', alt: 30 },
      { id: newItemId(), type: 'loiter', ...at(east, 100 - back), alt: 30, unlimited: true },
      { id: newItemId(), type: 'loiter', ...at(east, 400 - back), alt: 30, unlimited: true },
      { id: newItemId(), type: 'rtl' },
    ],
    rallyPoints: [],
    geofence: null,
    defaultSpeed: 8,
    defaultAlt: 30,
  };
}

const tel = (t: number, east: number, north: number, mode: string, opts: { gs?: number; alt?: number; inAir?: boolean } = {}): Telemetry => {
  const p = at(east, north);
  return {
    t,
    lat: p.lat,
    lon: p.lon,
    altMsl: 40,
    altRel: opts.alt ?? 30,
    heading: 0,
    groundSpeed: opts.gs ?? 8,
    climbRate: 0,
    roll: 0,
    pitch: 0,
    yaw: 0,
    battery: {} as Telemetry['battery'],
    gps: {} as Telemetry['gps'],
    mode: mode as Telemetry['mode'],
    armed: opts.inAir ?? true,
    inAir: opts.inAir ?? true,
  };
};

/**
 * Three drones flying north along their leg at 8 m/s, heard for 1.6 s; `now` is the clock after
 * that. A column: one behind the other, 20 m apart, A in front; a line: side by side `gap` m apart.
 */
function formation(pattern: 'column' | 'line', gap = 15) {
  const ways = new SwarmWays(HOME);
  const slots: [number, number][] = pattern === 'column' ? [[0, 0], [0, 20], [0, 40]] : [[0, 0], [gap, 0], [2 * gap, 0]];
  const ids = ['A', 'B', 'C'];
  ids.forEach((id, i) => ways.add(id, id, plan(slots[i]![0], slots[i]![1]), [1, 2], 40 + i * 10));
  for (const id of ids) ways.progress(id, 2, 4);
  let now = 1_000_000;
  const north = (i: number, k: number) => 160 - slots[i]![1] + k * 0.2 * 8;
  for (let k = 0; k < 9; k++) {
    ids.forEach((id, i) => ways.heard(id, tel(now, slots[i]![0], north(i, k), 'MISSION'), now));
    if (k < 8) now += 200;
  }
  /** Where drone `i` is now (north of home, m). */
  const pos = (i: number) => north(i, 8);
  return { ways, ids, now, pos };
}

const onlyA = (id: string) => id === 'A';

describe('swarm clearance (SwarmWays)', () => {
  it('a column stops from the rear: each stop is clear only of a drone that flies away from it or has stopped', () => {
    const { ways, now, pos } = formation('column');
    for (const kind of ['pause', 'climb', 'land'] as const) {
      // The rear (C) stops clear of the two flying on ahead of it …
      expect(ways.blocker(ways.volume('C', kind, TIMING)!, undefined, now)).toBeNull();
      // … the middle (B) would stop on the rear's way, the front (A) on the middle's.
      expect(ways.blocker(ways.volume('B', kind, TIMING)!, undefined, now)).toBe('C');
      expect(ways.blocker(ways.volume('A', kind, TIMING)!, undefined, now)).toBe('B');
    }
    // The rear is paused: until it has taken it (answered, then said HOLD) it may still fly on.
    const token = ways.sent('C', 'pause', ways.volume('C', 'pause', TIMING)!.all, undefined, now);
    expect(ways.blocker(ways.volume('B', 'pause', TIMING)!, undefined, now)).toBe('C');
    ways.answered('C', token, true, now + 100);
    // Stopped 11 m on (what the simulator's drones do), 1 s later: its way is where it holds.
    ways.heard('C', tel(now + 1000, 0, pos(2) + 11, 'HOLD', { gs: 0 }), now + 1000);
    ways.heard('B', tel(now + 1000, 0, pos(1) + 8, 'MISSION'), now + 1000);
    ways.heard('A', tel(now + 1000, 0, pos(0) + 8, 'MISSION'), now + 1000);
    expect(ways.blocker(ways.volume('B', 'pause', TIMING)!, undefined, now + 1000)).toBeNull();
    expect(ways.blocker(ways.volume('A', 'pause', TIMING)!, undefined, now + 1000)).toBe('B');
  });

  it('a line formation stops, climbs and lands at once – also with its drones only 10.9 m apart', () => {
    for (const gap of [15, 10.9]) {
      const { ways, ids, now } = formation('line', gap);
      for (const kind of ['pause', 'climb', 'land'] as const) for (const id of ids) expect(ways.blocker(ways.volume(id, kind, TIMING)!, undefined, now)).toBeNull();
    }
  });

  it('a drone whose data link is lost behind the others flies on to its next hold: they stop only beyond it, and fly on until then', () => {
    const { ways, now } = formation('column');
    ways.linkLost('C');
    for (const kind of ['pause', 'climb', 'land'] as const) {
      const vol = ways.volume('B', kind, TIMING)!;
      expect(ways.blocker(vol, undefined, now)).toBe('C');
      // Flying on keeps it ahead of the lost one (it flies on too): not a reason to stop now.
      expect(ways.nearerOnward(vol, TIMING)).toBeNull();
    }
    // The lost one's hold is 360 m north; the middle's 380 m: 8 m before its own hold the middle
    // is 12 m past the lost one's – stopped there it is clear of all of the lost one's way.
    const later = now + 30_000;
    ways.heard('B', tel(later, 0, 372, 'MISSION', { gs: 1 }), later);
    ways.heard('A', tel(later, 0, 392, 'MISSION', { gs: 1 }), later);
    expect(ways.blocker(ways.volume('B', 'climb', TIMING)!, undefined, later)).toBeNull();
    expect(ways.distanceTo(ways.volume('B', 'climb', TIMING)!, 'C')).toBeGreaterThanOrEqual(SWARM_MIN_SEPARATION_M);
    // 4 m past the lost one's hold it is not.
    ways.heard('B', tel(later + 5000, 0, 364, 'MISSION', { gs: 1 }), later + 5000);
    expect(ways.blocker(ways.volume('B', 'climb', TIMING)!, undefined, later + 5000)).toBe('C');
  });

  it('a drone behind one whose data link is lost stops where the lost one surely is no longer – unless the lost one may have stopped', () => {
    const { ways, now } = formation('column');
    ways.linkLost('A');
    // A flies its mission on ahead: B (20 m behind) stops clear of where A surely is by then.
    expect(ways.blocker(ways.volume('B', 'pause', TIMING)!, onlyA, now)).toBeNull();
    // A was sent a climb as its link was lost: it may be climbing just ahead of B …
    const { ways: w2, now: n2 } = formation('column');
    w2.sent('A', 'climb', w2.volume('A', 'climb', TIMING)!.all, undefined, n2);
    w2.linkLost('A');
    const vol = w2.volume('B', 'climb', TIMING)!;
    expect(w2.blocker(vol, undefined, n2)).toBe('A');
    // … flying on would take B nearer to it than climbing now does: it is told now.
    expect(w2.nearerOnward(vol, TIMING)).toBe('A');
  });

  it('a drone on the ground is in no one\'s way – unless it may be taking off', () => {
    const ways = new SwarmWays(HOME);
    ways.add('A', 'A', plan(0, 0), [1, 2], 40);
    ways.add('G', 'G', plan(5, 0), [1, 2], 50);
    const now = 2_000_000;
    for (let k = 0; k < 6; k++) {
      ways.heard('A', tel(now - 1000 + k * 200, 0, 2, 'HOLD', { gs: 0, alt: 6 }), now - 1000 + k * 200);
      ways.heard('G', tel(now - 1000 + k * 200, 5, 0, 'HOLD', { gs: 0, inAir: false, alt: 0 }), now - 1000 + k * 200);
    }
    // Landing 5 m from a drone standing on the ground.
    expect(ways.blocker(ways.volume('A', 'land', TIMING)!, undefined, now)).toBeNull();
    ways.sent('G', 'start', ways.volume('G', 'start', TIMING)!.all, undefined, now);
    expect(ways.blocker(ways.volume('A', 'land', TIMING)!, undefined, now)).toBe('G');
  });

  it('a reposition counts as its way only once taken; one not taken leaves its way as it was', () => {
    const ways = new SwarmWays(HOME);
    ways.add('A', 'A', plan(0, 0), [1, 2], 40);
    ways.add('B', 'B', plan(30, 0), [1, 2], 50);
    let now = 3_000_000;
    for (let k = 0; k < 6; k++, now += 200) {
      ways.heard('A', tel(now, 0, 200, 'HOLD', { gs: 0 }), now);
      ways.heard('B', tel(now, 30, 200, 'HOLD', { gs: 0 }), now);
    }
    // A is sent 60 m east at its altitude – through where B holds: its way until it has taken it.
    const token = ways.sent('A', 'home', [], { ...at(60, 200), alt: 30 }, now);
    ways.answered('A', token, false, now + 50);
    // Refused: A holds where it is, B is free to climb.
    expect(ways.blocker(ways.volume('B', 'climb', TIMING)!, undefined, now + 100)).toBeNull();
    const again = ways.sent('A', 'home', [], { ...at(60, 200), alt: 30 }, now + 200);
    ways.answered('A', again, true, now + 250);
    ways.heard('A', tel(now + 400, 1, 200, 'GUIDED', { gs: 2 }), now + 400);
    expect(ways.blocker(ways.volume('B', 'climb', TIMING)!, undefined, now + 400)).toBe('A');
  });

  it('a holding drone whose data link is lost may fly home by its failsafe: that way is kept clear too', () => {
    const ways = new SwarmWays(HOME);
    ways.add('A', 'A', plan(0, 0), [1, 2], 40);
    ways.add('B', 'B', plan(6, 0), [1, 2], 50);
    let now = 4_000_000;
    for (let k = 0; k < 6; k++, now += 200) {
      ways.heard('A', tel(now, 0, 200, 'HOLD', { gs: 0 }), now);
      ways.heard('B', tel(now, 6, 100, 'HOLD', { gs: 0 }), now);
    }
    expect(ways.blocker(ways.volume('B', 'land', TIMING)!, undefined, now)).toBeNull();
    // Its way home passes 6 m from B.
    ways.linkLost('A');
    expect(ways.blocker(ways.volume('B', 'land', TIMING)!, undefined, now)).toBe('A');
  });

  it('a drone that flies a mission of another operation may be anywhere around it: no longer counted as flying away', () => {
    const { ways, now } = formation('column');
    expect(ways.blocker(ways.volume('B', 'pause', TIMING)!, onlyA, now)).toBeNull();
    ways.otherMission('A');
    expect(ways.blocker(ways.volume('B', 'pause', TIMING)!, onlyA, now)).toBe('A');
  });

  it('a drone flying its mission goes on from the item it is at: its way is worked out again as it moves on (or is set back)', () => {
    const ways = new SwarmWays(HOME);
    ways.add('A', 'A', plan(0, 0), [1, 2], 40);
    ways.add('D', 'D', plan(0, 0), [1, 2], 50);
    ways.progress('A', 1, 4);
    let now = 1_000_000;
    for (let k = 0; k < 6; k++) {
      ways.heard('A', tel(now, 0, 172 + k * 1.6, 'MISSION'), now);
      ways.heard('D', tel(now, 0, 300, 'HOLD', { gs: 0 }), now);
      if (k < 5) now += 200;
    }
    const land = () => ways.blocker(ways.volume('D', 'land', TIMING)!, undefined, now);
    // Bound for its hold 100 m north of home: away from D, holding 300 m north.
    expect(land()).toBeNull();
    // On to the next, 400 m north: past D.
    ways.progress('A', 2, 4);
    expect(land()).toBe('A');
    // Set back to the first: away from D again.
    ways.progress('A', 1, 4);
    expect(land()).toBeNull();
  });

  it('a drone owed its climb has it where it waits for it at the latest: no one climbs where it would keep that climb from being clear', () => {
    // A column: B 20 m behind A; their next holds 380 and 400 m north, return altitudes 50 and 40 m.
    const ways = new SwarmWays(HOME);
    ways.add('A', 'A', plan(0, 0), [1, 2], 40);
    ways.add('B', 'B', plan(0, 20), [1, 2], 50);
    for (const id of ['A', 'B']) ways.progress(id, 2, 4);
    let now = 1_000_000;
    /** A hovers `aNorth` m north at `aAlt`; B flies on towards its hold – or hovers at it (stopped a centimetre short). */
    const hear = (aNorth: number, aAlt: number, b: 'flying' | 'at its hold') => {
      for (let k = 0; k < 6; k++) {
        ways.heard('A', tel(now, 0, aNorth, 'HOLD', { gs: 0, alt: aAlt }), now);
        ways.heard('B', b === 'flying' ? tel(now, 0, 300 + k * 1.6, 'MISSION') : tel(now, 0, 379.99, 'MISSION', { gs: 0 }), now);
        now += 200;
      }
    };
    const climbA = () => ways.blocker(ways.volume('A', 'climb', TIMING)!, undefined, now);
    const climbB = () => ways.blocker(ways.volume('B', 'climb', TIMING)!, undefined, now);
    // 14 m past where B holds next, A climbs clear of all of B's way …
    hear(394, 30, 'flying');
    expect(climbA()).toBeNull();
    // … but there it would keep B, at its hold, from climbing through A's return altitude:
    hear(394, 40, 'at its hold');
    expect(climbB()).toBe('A');
    // So while B is owed its climb, A climbs only further on – at its own hold, 20 m past B's.
    hear(394, 30, 'flying');
    ways.owes('B', true);
    expect(climbA()).toBe('B');
    hear(398, 30, 'flying');
    expect(climbA()).toBe('B');
    hear(400, 30, 'flying');
    expect(climbA()).toBeNull();
    // From there it keeps clear of B's climb at its hold.
    hear(400, 40, 'at its hold');
    expect(climbB()).toBeNull();
    // Owed nothing (it climbed, or left the operation): no more of it.
    hear(394, 30, 'flying');
    ways.owes('B', false);
    expect(climbA()).toBeNull();
  });
});
