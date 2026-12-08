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

  it('what a drone surely flew on since it was heard is left out of its way – worked out anew as it is heard again: one that flew past where another climbs is in its way no longer', () => {
    const ways = new SwarmWays(HOME);
    // X holds 200 m north of home; D flies north at 8 m/s 3 m east of it, bound for its hold 400 m north.
    ways.add('X', 'X', plan(0, 0), [1, 2], 40);
    ways.add('D', 'D', plan(3, 0), [1, 2], 50);
    ways.progress('D', 2, 4);
    let now = 1_000_000;
    const hear = (k: number) => {
      now += 200;
      ways.heard('X', tel(now, 0, 200, 'HOLD', { gs: 0 }), now);
      ways.heard('D', tel(now, 3, 182 + k * 1.6, 'MISSION'), now);
    };
    // Checked 0.6 s after they were heard: D surely flew on some 4 m since.
    const climb = () => ways.blocker(ways.volume('X', 'climb', TIMING)!, undefined, now + 600);
    for (let k = 0; k <= 5; k++) hear(k);
    // At 190 m: on its way past X.
    expect(climb()).toBe('D');
    for (let k = 6; k <= 18; k++) hear(k);
    // At 210.8 m: its way from there still comes within 10 m of X's climb – not from where it
    // surely is by then: past it, flying away.
    expect(ways.distanceTo(ways.volume('X', 'climb', TIMING)!, 'D')).toBeLessThan(SWARM_MIN_SEPARATION_M);
    expect(climb()).toBeNull();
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
    // So while B is owed its climb, A climbs only where it then holds at least 10 m from where B
    // climbs: B's column at its hold, 5 m round (B braking onto it, the drift of one stopping next
    // to it). 14 or 15 m past B's hold, A would hold too near it …
    hear(394, 30, 'flying');
    ways.owes('B', true);
    expect(climbA()).toBe('B');
    hear(395, 30, 'flying');
    expect(climbA()).toBe('B');
    // … 16 m past it, clear: no further than it needs to (it climbs before its own hold, 20 m past
    // B's – two drones each owed a climb near the other no longer wait for each other for good).
    hear(396, 30, 'flying');
    expect(climbA()).toBeNull();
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

  /** A holds 200 m north of its home (`aMode`: or flies its mission on north, to its hold 400 m north); B holds 100 m north, `bEast` m east. */
  function heldPair(bEast = 6) {
    const ways = new SwarmWays(HOME);
    ways.add('A', 'A', plan(0, 0), [1, 2], 40);
    ways.add('B', 'B', plan(bEast, 0), [1, 2], 50);
    ways.add('C', 'C', plan(12, 0), [1, 2], 60);
    ways.progress('A', 2, 4);
    let now = 4_000_000;
    const hear = (aMode: 'HOLD' | 'MISSION' | null, bAlt = 30) => {
      for (let k = 0; k < 6; k++, now += 200) {
        if (aMode) ways.heard('A', aMode === 'MISSION' ? tel(now, 0, 192 + k * 1.6, 'MISSION') : tel(now, 0, 200, 'HOLD', { gs: 0 }), now);
        ways.heard('B', tel(now, bEast, 100, 'HOLD', { gs: 0, alt: bAlt }), now);
      }
    };
    const landB = () => ways.blocker(ways.volume('B', 'land', TIMING)!, undefined, now);
    return { ways, hear, landB, now: () => now };
  }
  const all = () => true;

  it('a drone heard from no more for a while (its link may be lost) counts the way home of its failsafe while held – not while flying its mission – until it is heard again', () => {
    const { ways, hear, landB } = heldPair();
    hear('MISSION');
    expect(landB()).toBeNull();
    ways.linkQuiet('A');
    expect(ways.unheard('A')).toBe(true);
    // Its data-link failsafe leaves a mission flight alone: on north, away from B.
    expect(ways.mayFailsafe('A')).toBe(false);
    expect(landB()).toBeNull();
    // Heard again – now holding (where it had got to): its link is up.
    hear('HOLD');
    expect(ways.unheard('A')).toBe(false);
    expect(ways.mayFailsafe('A')).toBe(false);
    expect(landB()).toBeNull();
    expect(ways.threats('B', all)).toEqual([]);
    // Quiet while held: its way home – straight over B, 6 m from it – is kept clear.
    ways.linkQuiet('A');
    expect(ways.unheard('A')).toBe(true);
    expect(ways.mayFailsafe('A')).toBe(true);
    expect(landB()).toBe('A');
    expect(ways.threats('B', all)).toEqual([{ id: 'A', name: 'A' }]);
    expect(ways.threats('B', (id) => id !== 'A')).toEqual([]);
    // Heard again: no longer.
    hear('HOLD');
    expect(ways.unheard('A')).toBe(false);
    expect(ways.mayFailsafe('A')).toBe(false);
    expect(landB()).toBeNull();
    expect(ways.threats('B', all)).toEqual([]);
  });

  it('a drone left out by the operator is in no one\'s way – until it is heard from again', () => {
    const { ways, hear, landB, now } = heldPair();
    hear('HOLD');
    ways.linkLost('A');
    expect(landB()).toBe('A');
    expect(ways.forget('A')).toBe(true);
    expect(ways.forget('A')).toBe(false);
    expect(ways.forget('X')).toBe(false);
    expect(ways.unheard('A')).toBe(false);
    expect(ways.mayFailsafe('A')).toBe(false);
    expect(landB()).toBeNull();
    expect(ways.threats('B', all)).toEqual([]);
    expect(ways.freeAltitude('B', ['A'], TIMING, { min: 0, max: 60 }, undefined, now())).toBeNull();
    // Back: where it is is known again – should its link go quiet now, its way home counts again.
    hear('HOLD');
    ways.linkQuiet('A');
    expect(landB()).toBe('A');
  });

  it('a held drone in the way home of one that may fly it is moved to the nearest height clear of it: up first, then down – never nearer to it on the way', () => {
    // B 0.3 m off the line A's way home runs along (no height exactly on the margin).
    const { ways, hear, now } = heldPair(0.3);
    hear('HOLD');
    ways.linkQuiet('A');
    const free = (range: { min: number; max: number }, among?: (id: string) => boolean) => ways.freeAltitude('B', ['A'], TIMING, range, among, now());
    // A's way home runs 30 m up, straight over B: B goes 13 m up – 10 m and how far the way of a drone
    // holding there may reach (2.5 m: its wobble and what stopping from it takes) …
    expect(free({ min: 0, max: 60 })).toBe(43);
    // … with no room up there, 13 m down …
    expect(free({ min: 0, max: 40 })).toBe(17);
    // … and with no room down there either, nowhere.
    expect(free({ min: 20, max: 40 })).toBeNull();
    // C hovers 15 m above B: climbing, B would come within 10 m of it – it goes down (unless C does not count).
    for (let k = 0; k < 6; k++) ways.heard('C', tel(now() + k * 200, 0.3, 100, 'HOLD', { gs: 0, alt: 45 }), now() + k * 200);
    expect(free({ min: 0, max: 60 })).toBe(17);
    expect(free({ min: 0, max: 60 }, (id) => id !== 'C')).toBe(43);
    // B 5 m under A's way home: up would take it nearer to it first – down it goes.
    hear(null, 25);
    expect(free({ min: 0, max: 60 }, (id) => id !== 'C')).toBe(17);
  });

  it('a drone moved out of another\'s way keeps its place: none flies on past it until it is back – one beside it, or the drone itself, as before', () => {
    const ways = new SwarmWays(HOME);
    ways.add('A', 'A', plan(0, 0), [1, 2], 40);
    ways.add('B', 'B', plan(0, 20), [1, 2], 50);
    ways.add('C', 'C', plan(14, 20), [1, 2], 60);
    for (const id of ['A', 'B', 'C']) ways.progress(id, 2, 4);
    let now = 7_000_000;
    // A paused 150 m north and moved 16 m up on the spot; B and C paused 20 m behind it – B on its
    // track, C on one 14 m to the side.
    for (let k = 0; k < 6; k++, now += 200) {
      ways.heard('A', tel(now, 0, 150, 'GUIDED', { gs: 0, alt: 46 }), now);
      ways.heard('B', tel(now, 0, 130, 'HOLD', { gs: 0 }), now);
      ways.heard('C', tel(now, 14, 130, 'HOLD', { gs: 0 }), now);
    }
    // Checked against A (what A does not fly as planned: see `SwarmService.protect`).
    const resumes = (id: string) => ways.blocker(ways.volume(id, 'resume', TIMING)!, onlyA, now);
    // Up there A is clear of B's way on: B would fly on under it – to its hold beyond A, where A,
    // back, would fly into it.
    expect(resumes('B')).toBeNull();
    // Its place kept, B stays behind it; C flies on beside it.
    ways.keepPlace('A', { from: 30, to: 46 });
    expect(resumes('B')).toBe('A');
    expect(resumes('C')).toBeNull();
    // A's way back there is its own.
    expect(ways.blocker(ways.volume('A', 'goto', TIMING, 0, { to: { ...at(0, 150), alt: 30 } })!, undefined, now)).toBeNull();
    // Back (or gone on with its mission from up there): its place is kept no more.
    ways.keepPlace('A', null);
    expect(resumes('B')).toBeNull();
  });

  it('one that may fly past a drone has yet to come by it while its way on along its route comes by where that drone holds – or goes back to; it stays behind it while it can still stop short of it', () => {
    /** A holds 150 m north – `aAlt` m up; B flies on north at 8 m/s on its track, `bNorth` m north; C beside B, 14 m to the east. */
    const scene = (bNorth: number, aAlt = 30) => {
      const ways = new SwarmWays(HOME);
      ways.add('A', 'A', plan(0, 0), [1, 2], 40);
      ways.add('B', 'B', plan(0, 20), [1, 2], 50);
      ways.add('C', 'C', plan(14, 20), [1, 2], 60);
      for (const id of ['A', 'B', 'C']) ways.progress(id, 2, 4);
      let now = 8_000_000;
      for (let k = 0; k < 9; k++, now += 200) {
        ways.heard('A', tel(now, 0, 150, aAlt === 30 ? 'HOLD' : 'GUIDED', { gs: 0, alt: aAlt }), now);
        ways.heard('B', tel(now, 0, bNorth - (8 - k) * 1.6, 'MISSION'), now);
        ways.heard('C', tel(now, 14, bNorth - (8 - k) * 1.6, 'MISSION'), now);
      }
      now -= 200;
      return {
        comesBy: (id: string) => ways.comesBy(id, 'A', now),
        staysBehind: (id: string) => ways.staysBehind(id, 'A', TIMING, now),
        keepPlace: (span: { from: number; to: number }) => ways.keepPlace('A', span),
      };
    };
    // 50 m behind A: B comes by it, and can still stop short of it; C, beside it, does not come by it.
    let a = scene(100);
    expect([a.comesBy('B'), a.staysBehind('B'), a.comesBy('C')]).toEqual([true, true, false]);
    // 15 m behind it: too near to stop short of it.
    a = scene(135);
    expect([a.comesBy('B'), a.staysBehind('B')]).toEqual([true, false]);
    // 20 m past it: it came by it.
    a = scene(170);
    expect([a.comesBy('B'), a.staysBehind('B')]).toEqual([false, false]);
    // A moved 16 m up on the spot: B flies on under it …
    a = scene(100, 46);
    expect(a.comesBy('B')).toBe(false);
    // … but comes by where it goes back to (see `keepPlace`).
    a.keepPlace({ from: 30, to: 46 });
    expect([a.comesBy('B'), a.staysBehind('B')]).toEqual([true, true]);
  });

  it('a drone flying on with its mission – heard from or not – is in the way of one holding by what is left of its way: not what it has surely flown by now', () => {
    const ways = new SwarmWays(HOME);
    ways.add('A', 'A', plan(0, 0), [1, 2], 40);
    ways.add('B', 'B', plan(0, 20), [1, 2], 50);
    for (const id of ['A', 'B']) ways.progress(id, 2, 4);
    let now = 9_000_000;
    // A holds 150 m north; B, last heard 100 m north, flies on north at 8 m/s.
    for (let k = 0; k < 9; k++, now += 200) {
      ways.heard('A', tel(now, 0, 150, 'HOLD', { gs: 0 }), now);
      ways.heard('B', tel(now, 0, 100 - (8 - k) * 1.6, 'MISSION'), now);
    }
    now -= 200;
    const all = () => true;
    expect(ways.threats('A', all, now)).toEqual([{ id: 'B', name: 'B' }]);
    expect(ways.comesBy('B', 'A', now)).toBe(true);
    // Nothing new from it since: 5 s on, it is still to come by A …
    expect(ways.threats('A', all, now + 5_000)).toEqual([{ id: 'B', name: 'B' }]);
    expect(ways.comesBy('B', 'A', now + 5_000)).toBe(true);
    // … 12 s on, it has surely flown by it – and is in A's way no more (nor in that of a climb of A's).
    expect(ways.threats('A', all, now + 12_000)).toEqual([]);
    expect(ways.comesBy('B', 'A', now + 12_000)).toBe(false);
    expect(ways.freeAltitude('A', ['B'], TIMING, { min: 15, max: 60 }, undefined, now)).toBeGreaterThanOrEqual(43);
    expect(ways.freeAltitude('A', ['B'], TIMING, { min: 15, max: 60 }, undefined, now + 12_000)).toBe(31);
  });

  it('heard again after a quiet spell, a command it may be taking still counts; back after its link was lost, what it says tells what it took', () => {
    const { ways, hear, now } = heldPair();
    hear('HOLD');
    expect(ways.holding('A')).toBe(true);
    ways.sent('A', 'land', [], undefined, now());
    expect(ways.holding('A')).toBe(false);
    ways.linkQuiet('A');
    hear('HOLD');
    // Still in HOLD a moment later: the landing may yet be taken.
    expect(ways.holding('A')).toBe(false);
    ways.linkLost('A');
    hear('HOLD');
    // Back in HOLD: it did not take it.
    expect(ways.holding('A')).toBe(true);
  });

  it('a drone holds where it is with no command on its way: in HOLD, where it was repositioned to, or at a hold of its mission', () => {
    const ways = new SwarmWays(HOME);
    ways.add('A', 'A', plan(0, 0), [1, 2], 40);
    let now = 6_000_000;
    const holds = (mode: string, east: number, north: number, opts: { gs?: number; alt?: number; inAir?: boolean } = {}) => {
      ways.heard('A', tel(now, east, north, mode, { gs: 0, ...opts }), now);
      now += 200;
      return ways.holding('A');
    };
    expect(holds('HOLD', 0, 200)).toBe(true);
    // A landing sent – refused: holding again.
    const land = ways.sent('A', 'land', [], undefined, now);
    expect(ways.holding('A')).toBe(false);
    ways.answered('A', land, false, now);
    expect(ways.holding('A')).toBe(true);
    // Repositioned 50 m on: on its way there it does not hold; within 1.5 m of it, it does.
    const go = ways.sent('A', 'goto', [], { ...at(0, 250), alt: 30 }, now);
    ways.answered('A', go, true, now);
    now += 100;
    expect(holds('GUIDED', 0, 210, { gs: 5 })).toBe(false);
    expect(holds('GUIDED', 0, 248.8)).toBe(true);
    // At its mission's first hold (100 m north): within 3 m of it and 2 m of its altitude.
    ways.progress('A', 1, 4);
    expect(holds('MISSION', 0, 102)).toBe(true);
    expect(holds('MISSION', 0, 104)).toBe(false);
    expect(holds('MISSION', 0, 100, { alt: 33 })).toBe(false);
    // On its way home (no hold), landing, returning home, on the ground: no.
    ways.progress('A', 3, 4);
    expect(holds('MISSION', 0, 100)).toBe(false);
    expect(holds('LAND', 0, 100)).toBe(false);
    expect(holds('RTL', 0, 100)).toBe(false);
    expect(holds('HOLD', 0, 100, { alt: 0, inAir: false })).toBe(false);
  });

  /** Two drones stopped one behind the other (HOLD) after flying north at 8 m/s: A 200 m north, B `gap` m behind it at `altB` m. */
  function hoveringPair(gap: number, altB = 30) {
    const ways = new SwarmWays(HOME);
    ways.add('A', 'A', plan(0, 0), [1, 2], 40);
    ways.add('B', 'B', plan(0, 20), [1, 2], 50);
    for (const id of ['A', 'B']) ways.progress(id, 2, 4);
    let now = 7_000_000;
    for (let k = 0; k < 10; k++, now += 200) {
      ways.heard('A', tel(now, 0, 192 + k * 0.8, 'MISSION'), now);
      ways.heard('B', tel(now, 0, 192 - gap + k * 0.8, 'MISSION', { alt: altB }), now);
    }
    for (let k = 0; k < 20; k++, now += 200) {
      ways.heard('A', tel(now, 0, 200, 'HOLD', { gs: 0.1 }), now);
      ways.heard('B', tel(now, 0, 200 - gap, 'HOLD', { gs: 0.1, alt: altB }), now);
    }
    return { ways, now };
  }

  it('two drones holding 10–15 m apart land, or climb, on the spot one at a time – neither waits for the other for ever', () => {
    for (const gap of [10.5, 12, 14]) {
      const { ways, now } = hoveringPair(gap);
      for (const kind of ['land', 'climb', 'pause'] as const) {
        for (const [id, other] of [['A', 'B'], ['B', 'A']] as const) {
          const vol = ways.volume(id, kind, TIMING)!;
          // Within the separation of where the other may go (the margins of both) …
          expect(ways.distanceTo(vol, other), `${gap} ${kind} ${id}`).toBeLessThan(SWARM_MIN_SEPARATION_M);
          // … but no nearer to it than holding on: not held back by it.
          expect(ways.blocker(vol, undefined, now), `${gap} ${kind} ${id}`).toBeNull();
        }
      }
      // One told to land: the other waits for it as for any drone on its way …
      const token = ways.sent('A', 'land', ways.volume('A', 'land', TIMING)!.all, undefined, now);
      expect(ways.blocker(ways.volume('B', 'land', TIMING)!, undefined, now)).toBe('A');
      expect(ways.blocker(ways.volume('B', 'climb', TIMING)!, undefined, now)).toBe('A');
      // … until it is down (2 m/s).
      ways.answered('A', token, true, now + 50);
      let t = now + 100;
      for (let z = 29; z >= 0; z--, t += 500) {
        ways.heard('A', tel(t, 0, 200, 'LAND', { gs: 0, alt: z, inAir: z > 0 }), t);
        ways.heard('B', tel(t, 0, 200 - gap, 'HOLD', { gs: 0.1 }), t);
      }
      expect(ways.blocker(ways.volume('B', 'land', TIMING)!, undefined, t)).toBeNull();
    }
  });

  it('holding next to another holding drone, a step nearer to it than holding on still waits for it – as one next to a drone whose link is lost or quiet', () => {
    const { ways, now } = hoveringPair(12);
    // Repositioned towards it: held back by it; off to the side or away from it: not.
    expect(ways.blocker(ways.volume('A', 'goto', TIMING, 0, { to: { ...at(0, 198), alt: 30 } })!, undefined, now)).toBe('B');
    expect(ways.blocker(ways.volume('A', 'goto', TIMING, 0, { to: { ...at(10, 200), alt: 30 } })!, undefined, now)).toBeNull();
    expect(ways.blocker(ways.volume('A', 'goto', TIMING, 0, { to: { ...at(0, 210), alt: 30 } })!, undefined, now)).toBeNull();
    // B 5 m below A: A's landing (B's climb) passes the other's height – nearer; B lands first, A climbs first.
    const below = hoveringPair(11, 25);
    const blockerOf = (id: string, kind: 'land' | 'climb') => below.ways.blocker(below.ways.volume(id, kind, TIMING)!, undefined, below.now);
    expect([blockerOf('A', 'land'), blockerOf('B', 'land'), blockerOf('A', 'climb'), blockerOf('B', 'climb')]).toEqual(['B', null, null, 'A']);
    // The other's data link lost or quiet (its failsafe may fly it home from there): held back by it as before.
    for (const cut of ['quiet', 'lost'] as const) {
      const pair = hoveringPair(12);
      if (cut === 'quiet') pair.ways.linkQuiet('B');
      else pair.ways.linkLost('B');
      expect(pair.ways.blocker(pair.ways.volume('A', 'land', TIMING)!, undefined, pair.now), cut).toBe('B');
    }
    // Flying on towards it again – not holding itself – its landing waits for it as before.
    const flying = hoveringPair(30);
    for (let k = 1; k <= 5; k++) flying.ways.heard('B', tel(flying.now + k * 200, 0, 170 + k * 1.6, 'MISSION'), flying.now + k * 200);
    expect(flying.ways.blocker(flying.ways.volume('B', 'land', TIMING)!, undefined, flying.now + 1000)).toBe('A');
    // Two metres apart – where it holds already within the other's margins: too near to tell, held back as before.
    const near = hoveringPair(2);
    expect(near.ways.blocker(near.ways.volume('A', 'land', TIMING)!, undefined, near.now)).toBe('B');
  });

  it('at a hold of its mission (or where it was sent) next to a holding drone, a drone holds on there – arriving, past it towards that drone, it is not stopped where it is', () => {
    for (const mode of ['MISSION', 'GUIDED'] as const) {
      // A paused (HOLD) 11 m north of where B holds on: its first hold, 80 m north – or sent there.
      const ways = new SwarmWays(HOME);
      ways.add('A', 'A', plan(0, 0), [1, 2], 40);
      ways.add('B', 'B', plan(0, 20), [1, 2], 50);
      for (const id of ['A', 'B']) ways.progress(id, 1, 4);
      let now = 9_000_000;
      for (let k = 0; k < 5; k++, now += 200) {
        ways.heard('A', tel(now, 0, 87.8 + k * 0.8, 'MISSION', { gs: 4 }), now);
        ways.heard('B', tel(now, 0, 72 + k * 1.6, 'MISSION'), now);
      }
      if (mode === 'GUIDED') {
        const to = { ...at(0, 80), alt: 30 };
        ways.answered('B', ways.sent('B', 'goto', ways.volume('B', 'goto', TIMING, 0, { to })!.all, to, now), true, now);
      }
      for (let k = 0; k < 10; k++, now += 200) {
        ways.heard('A', tel(now, 0, 91, 'HOLD', { gs: 0.1 }), now);
        // Slowing down into it – and on past it by 0.4 m, still moving towards A.
        ways.heard('B', tel(now, 0, 79.05 + k * 0.15, mode, { gs: k < 9 ? 0.75 : 0.5 }), now);
      }
      expect(ways.holding('B'), mode).toBe(true);
      const blockerOf = (kind: 'pause' | 'land' | 'climb') => ways.blocker(ways.volume('B', kind, TIMING)!, undefined, now);
      // Within the separation of where A may go – stopped where it is, nearer to A than where it holds on: held back.
      for (const kind of ['pause', 'land', 'climb'] as const) expect(blockerOf(kind), `${mode} ${kind}`).toBe('A');
      // Settled there: stopped there, no nearer to A than holding on keeps it – not held back.
      for (let k = 0; k < 10; k++, now += 200) {
        ways.heard('A', tel(now, 0, 91, 'HOLD', { gs: 0.1 }), now);
        ways.heard('B', tel(now, 0, 80, mode, { gs: 0 }), now);
      }
      for (const kind of ['pause', 'land', 'climb'] as const) expect(blockerOf(kind), `${mode} ${kind}`).toBeNull();
    }
  });
});
