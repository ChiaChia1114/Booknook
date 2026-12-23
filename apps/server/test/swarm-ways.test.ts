/**
 * The geometry of the swarm operation's clearance rule (`SwarmWays`): where a drone may go, where a
 * command takes it, and which drone a command would bring within `SWARM_MIN_SEPARATION_M` of.
 */
import { describe, expect, it } from 'vitest';
import { SWARM_MIN_SEPARATION_M, destinationPoint, newItemId, type MissionPlan, type Telemetry } from '@athena-sky/shared';
import { SwarmWays, type Maneuver, type Target } from '../src/realtime/swarm-ways';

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
      expect(ways.nearerOnward('B', TIMING, undefined, now)).toBeNull();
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
    const { ways: w2, now: n2, pos: pos2 } = formation('column');
    w2.sent('A', 'climb', w2.volume('A', 'climb', TIMING)!.all, undefined, n2);
    w2.linkLost('A');
    const vol = w2.volume('B', 'climb', TIMING)!;
    expect(w2.blocker(vol, undefined, n2)).toBe('A');
    // … a few metres on, B would come within 10 m of there flying on: it is told then.
    expect(w2.nearerOnward('B', TIMING, undefined, n2)).toBeNull();
    for (let k = 1; k <= 3; k++) w2.heard('B', tel(n2 + k * 200, 0, pos2(1) + k * 1.6, 'MISSION'), n2 + k * 200);
    expect(w2.nearerOnward('B', TIMING, undefined, n2 + 600)).toBe('A');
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
    // … but nearer to it, it would keep B, at its hold, from climbing through A's return altitude:
    hear(388, 40, 'at its hold');
    expect(climbB()).toBe('A');
    // So while B, still flying on, is owed its climb, A climbs only where it then holds at least 10 m
    // from where B climbs: B's column at its hold, 5 m round (B braking onto it, the drift of one
    // stopping next to it). 14 or 15 m past B's hold, A would hold too near it …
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
    // From there it keeps clear of B's climb at its hold – as from 14 m past it, B holding there.
    for (const north of [400, 394]) {
      hear(north, 40, 'at its hold');
      expect(climbB(), String(north)).toBeNull();
    }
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
    expect(ways.blocker(ways.volume('A', 'goto', TIMING, { to: { ...at(0, 150), alt: 30 } })!, undefined, now)).toBeNull();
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

  /**
   * Two drones stopped one behind the other (HOLD, for `forS` seconds) after flying north at 8 m/s: A
   * 200 m north, B `gap` m behind it at `altB` m. The plan has them 20 m apart; return altitudes 40 and 50 m.
   */
  function hoveringPair(gap: number, altB = 30, forS = 4) {
    const ways = new SwarmWays(HOME);
    ways.add('A', 'A', plan(0, 0), [1, 2], 40);
    ways.add('B', 'B', plan(0, 20), [1, 2], 50);
    for (const id of ['A', 'B']) ways.progress(id, 2, 4);
    let now = 7_000_000;
    for (let k = 0; k < 10; k++, now += 200) {
      ways.heard('A', tel(now, 0, 192 + k * 0.8, 'MISSION'), now);
      ways.heard('B', tel(now, 0, 192 - gap + k * 0.8, 'MISSION', { alt: altB }), now);
    }
    for (let k = 0; k < forS * 5; k++, now += 200) {
      ways.heard('A', tel(now, 0, 200, 'HOLD', { gs: 0.1 }), now);
      ways.heard('B', tel(now, 0, 200 - gap, 'HOLD', { gs: 0.1, alt: altB }), now);
    }
    return { ways, now };
  }

  it('two drones holding 10 m apart or more land, or climb, on the spot at once: each in its own column of air', () => {
    for (const gap of [10.1, 10.5, 12, 14]) {
      for (const altB of [25, 30, 35]) {
        for (const first of ['land', 'climb'] as const) {
          const { ways, now } = hoveringPair(gap, altB);
          const told = `${gap} m, B at ${altB} m, A told to ${first}`;
          expect(ways.blocker(ways.volume('A', first, TIMING)!, undefined, now), told).toBeNull();
          ways.sent('A', first, ways.volume('A', first, TIMING)!.all, { ...at(0, 200), alt: 40 }, now);
          for (const kind of ['land', 'climb'] as const) expect(ways.blocker(ways.volume('B', kind, TIMING)!, undefined, now), `${told}, then B to ${kind}`).toBeNull();
        }
      }
    }
  });

  it('nearer than 10 m they land, or climb, on the spot one at a time – neither waits for the other for ever', () => {
    for (const gap of [6, 8, 8.9]) {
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
    expect(ways.blocker(ways.volume('A', 'goto', TIMING, { to: { ...at(0, 198), alt: 30 } })!, undefined, now)).toBe('B');
    expect(ways.blocker(ways.volume('A', 'goto', TIMING, { to: { ...at(10, 200), alt: 30 } })!, undefined, now)).toBeNull();
    expect(ways.blocker(ways.volume('A', 'goto', TIMING, { to: { ...at(0, 210), alt: 30 } })!, undefined, now)).toBeNull();
    // B 8 m from A and 5 m below it: A's landing (B's climb) passes the other's height – nearer; B lands first, A climbs first.
    const below = hoveringPair(8, 25);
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
    // Two metres apart: one lands – no nearer to the other than holding on –, the other waits until it is down.
    const near = hoveringPair(2);
    expect(near.ways.blocker(near.ways.volume('A', 'land', TIMING)!, undefined, near.now)).toBeNull();
    near.ways.sent('A', 'land', near.ways.volume('A', 'land', TIMING)!.all, undefined, near.now);
    expect(near.ways.blocker(near.ways.volume('B', 'land', TIMING)!, undefined, near.now)).toBe('A');
    // Sent off sideways: away from the other it may go, past it not.
    const sideways = hoveringPair(2);
    const goTo = (north: number) => sideways.ways.blocker(sideways.ways.volume('A', 'goto', TIMING, { to: { ...at(0, north), alt: 30 } })!, undefined, sideways.now);
    expect(goTo(230)).toBeNull();
    expect(goTo(170)).toBe('B');
  });

  it('owed their climbs 9–10 m apart, the one that goes highest goes first: the other does not stop where it would be in its way', () => {
    const { ways, now } = hoveringPair(9.5);
    for (const id of ['A', 'B']) ways.owes(id, true);
    const climb = (id: string) => ways.blocker(ways.volume(id, 'climb', TIMING)!, undefined, now);
    // A's return altitude (40 m) is on B's way up to its own (50 m); from there B is above A's.
    expect(climb('A')).toBe('B');
    expect(climb('B')).toBeNull();
    // Eleven metres apart neither is in the other's way.
    const apart = hoveringPair(11);
    for (const id of ['A', 'B']) apart.ways.owes(id, true);
    for (const id of ['A', 'B']) expect(apart.ways.blocker(apart.ways.volume(id, 'climb', TIMING)!, undefined, apart.now), id).toBeNull();
  });

  it('just stopped, a drone may still fly back to where it switched to HOLD: it is judged by its column once it has kept to one place for 3 s', () => {
    const climbA = (forS: number) => {
      const { ways, now } = hoveringPair(11, 30, forS);
      for (const id of ['A', 'B']) ways.owes(id, true);
      return ways.blocker(ways.volume('A', 'climb', TIMING)!, undefined, now);
    };
    // Where A stopped is not known to a metre or two yet: it may stop in B's way up …
    expect(climbA(1)).toBe('B');
    expect(climbA(2.8)).toBe('B');
    // … 11 m from it it is not.
    expect(climbA(3.4)).toBeNull();
  });

  it('a drone moved up out of another\'s way goes back down to its place next to a drone holding 10 m away – and is not kept from it by one that stops in between', () => {
    for (const [gap, back] of [[8, 'B'], [10.6, null], [11.5, null]] as const) {
      const { ways, now } = hoveringPair(gap);
      // A holds 15 m above its place, kept clear for it.
      let t = now;
      ways.keepPlace('A', { from: 30, to: 45 });
      for (let k = 0; k < 20; k++, t += 200) {
        ways.heard('A', tel(t, 0, 200, 'HOLD', { gs: 0, alt: 45 }), t);
        ways.heard('B', tel(t, 0, 200 - gap, 'HOLD', { gs: 0 }), t);
      }
      expect(ways.blocker(ways.volume('A', 'goto', TIMING, { to: { ...at(0, 200), alt: 30 } })!, undefined, t), `${gap} m, back`).toBe(back);
      // B told to climb to 38 m: there it would be in A's way back down when that near.
      expect(ways.blocker(ways.volume('B', 'climb', TIMING, { alt: 38 })!, undefined, t), `${gap} m, B up to 38 m`).toBe(gap < 10 ? 'A' : null);
    }
  });

  it('arriving at the hold of its mission, a drone counts where it holds next to one told to land past its height', () => {
    // B, 20 m below A, is 1.3 m short of its hold 80 m north, moving on to it slowly; A holds 10 m from where B is – 8.7 m from where it holds.
    const landA = (aNorth: number) => {
      const ways = new SwarmWays(HOME);
      ways.add('A', 'A', plan(0, 0), [1, 2], 60);
      ways.add('B', 'B', plan(0, 20), [1, 2], 70);
      ways.progress('A', 2, 4);
      ways.progress('B', 1, 4);
      let now = 9_500_000;
      for (let k = 0; k < 20; k++, now += 200) {
        ways.heard('A', tel(now, 0, aNorth, 'HOLD', { gs: 0, alt: 50 }), now);
        ways.heard('B', tel(now, 0, 78.7 - (19 - k) * 0.1, 'MISSION', { gs: 0.5 }), now);
      }
      return ways.blocker(ways.volume('A', 'land', TIMING)!, undefined, now);
    };
    expect(landA(88.7)).toBe('B');
    expect(landA(90.2)).toBeNull();
  });

  it('says a stop is on its way to a drone until the drone says it has stopped', () => {
    const { ways, ids, now, pos } = formation('column');
    expect(ids.map((id) => ways.stopping(id))).toEqual([false, false, false]);
    const token = ways.sent('C', 'pause', ways.volume('C', 'pause', TIMING)!.all, undefined, now);
    ways.sent('B', 'land', ways.volume('B', 'land', TIMING)!.all, undefined, now);
    expect(ids.map((id) => ways.stopping(id))).toEqual([false, false, true]);
    ways.answered('C', token, true, now + 20);
    expect(ways.stopping('C')).toBe(true);
    ways.heard('C', tel(now + 200, 0, pos(2) + 1.6, 'HOLD', { gs: 5 }), now + 200);
    expect(ways.stopping('C')).toBe(false);
    expect(ways.stopping('no such drone')).toBe(false);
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
        ways.answered('B', ways.sent('B', 'goto', ways.volume('B', 'goto', TIMING, { to })!.all, to, now), true, now);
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

/** One drone of a scene: where it is `s` seconds from now (s <= 0), its slot ([east, back] of the first one's) and what it does. */
interface Actor {
  slot?: [number, number];
  /** Its return altitude (40 m unless given) and the hold it is at or flies on to (1: 100 m north, 2: 400 m north, less its slot's `back`). */
  top?: number;
  seq?: number;
  at: (s: number) => { north: number; east?: number; alt?: number; mode?: string; gs?: number };
  /** How old the last it said is (ms). */
  ageMs?: number;
}

/** Drones heard five times a second for `forS` seconds up to now (each up to `ageMs` ago). */
function scene(actors: Record<string, Actor>, forS = 5) {
  const now = 2_000_000;
  const ways = new SwarmWays(HOME);
  for (const [id, a] of Object.entries(actors)) {
    const [east, back] = a.slot ?? [0, 0];
    ways.add(id, id, plan(east, back), [1, 2], a.top ?? 40);
    ways.progress(id, a.seq ?? 2, 4);
    for (let k = forS * 5; k >= 0; k--) {
      const t = now - k * 200 - (a.ageMs ?? 0);
      const p = a.at((t - now) / 1000);
      ways.heard(id, tel(t, p.east ?? east, p.north, p.mode ?? 'HOLD', { gs: p.gs ?? 0, alt: p.alt }), t);
    }
  }
  const timing = (id: string) => ({ ageMs: actors[id]!.ageMs ?? 0, rttMs: 10 });
  const vol = (id: string, kind: Maneuver, target?: Target) => ways.volume(id, kind, timing(id), target)!;
  return {
    ways,
    now,
    timing,
    vol,
    /** Which drone keeps a command to `id` waiting. */
    waits: (id: string, kind: Maneuver, target?: Target) => ways.blocker(vol(id, kind, target), undefined, now),
    /** The command is sent (and answered: taken). */
    send: (id: string, kind: Maneuver, goto?: Parameters<SwarmWays['sent']>[3], target?: Target) => ways.answered(id, ways.sent(id, kind, vol(id, kind, target).all, goto, now), true, now),
  };
}
const still = (north: number, alt = 30, mode = 'HOLD') => () => ({ north, alt, mode });

describe('two drones on the spot (SwarmWays)', () => {
  it('one goes up or down beside another by the heights that one is at, or is on its way to – not when that one is on its way elsewhere', () => {
    // Eight metres apart (20 as planned), B 20 m higher: A climbs home (to 40 m) under it.
    const pair = (gap = 8, b: Partial<Actor> = {}) => scene({ A: { at: still(200) }, B: { slot: [0, 20], top: 60, at: still(200 - gap, 50), ...b } });
    expect(pair().waits('A', 'climb')).toBeNull();
    // Told to land, landing, or sent down (up) past A's height …
    const told = pair();
    told.send('B', 'land');
    expect(told.waits('A', 'climb')).toBe('B');
    expect(pair(8, { at: still(192, 50, 'LAND') }).waits('A', 'climb')).toBe('B');
    for (const [alt, waits] of [[48, null], [25, 'B']] as const) {
      const sent = pair();
      const down = { ...at(0, 192), alt };
      sent.send('B', 'goto', down, { to: down });
      expect(sent.waits('A', 'climb'), `B sent to ${alt} m`).toBe(waits);
      // It says that it is on its way there.
      sent.ways.heard('B', tel(sent.now + 200, 0, 192, 'GUIDED', { gs: 0, alt: 50 }), sent.now + 200);
      expect(sent.ways.blocker(sent.vol('A', 'climb'), undefined, sent.now + 200), `B on its way to ${alt} m`).toBe(waits);
    }
    // … 10.5 m apart that is no matter; sent off past A it is.
    for (const kind of ['land', 'climb'] as const) {
      const beside = pair(10.5, { at: still(189.5) });
      beside.send('B', kind, kind === 'climb' ? { ...at(0, 189.5), alt: 60 } : undefined);
      expect(beside.waits('A', 'climb'), kind).toBeNull();
    }
    const off = pair(10.5, { at: still(189.5) });
    const past = { ...at(0, 260), alt: 30 };
    off.send('B', 'goto', past, { to: past });
    expect(off.waits('A', 'climb')).toBe('B');
  });

  it('one still arriving at its hold is not on the spot yet: it goes on past it a little', () => {
    // A arrives at its hold 400 m north; B holds 10.5 m further on.
    const arriving = (speed: number) => scene({ A: { at: (s) => ({ north: 399 + speed * s, mode: 'MISSION', gs: speed }) }, B: { slot: [0, -10.5], top: 50, at: still(410.5) } });
    expect(arriving(3).waits('A', 'land')).toBe('B');
    expect(arriving(0).waits('A', 'land')).toBeNull();
    // Past its hold, nearer to B than that is, it goes back there before it lands.
    const past = (north: number) => scene({ A: { at: (s) => ({ north: north - 0.4 * s, mode: 'MISSION', gs: 0.4 }) }, B: { slot: [0, -10], top: 50, at: still(410) } });
    expect(past(401.2).waits('A', 'land')).toBe('B');
    expect(past(400.2).waits('A', 'land')).toBeNull();
  });

  it('one that flies back to where it switched to HOLD has not stopped yet, however long that takes', () => {
    // A switched to HOLD 200 m north 4 s ago, flew on, and flies back at 0.6 m/s; B, 11 m behind, is owed its climb like A.
    const back = (stops: boolean) => {
      const s = scene({
        A: { at: (t) => (t < -4 ? { north: 200 + 8 * (t + 4), mode: 'MISSION', gs: 8 } : { north: 200 + 2.4 - (stops ? 0 : 0.6 * (t + 4)), gs: stops ? 0 : 0.6 }) },
        B: { slot: [0, 20], top: 50, at: still(189) },
      }, 8);
      for (const id of ['A', 'B']) s.ways.owes(id, true);
      return s.waits('A', 'climb');
    };
    expect(back(false)).toBe('B');
    expect(back(true)).toBeNull();
  });

  it('where the plan has two nearer than 10 m (its preview warns of it), they go up or down at once as near as that – else one at a time', () => {
    for (const mode of ['MISSION', 'HOLD']) {
      for (const [planned, second] of [[8, null], [20, 'A']] as const) {
        for (const kind of ['land', 'climb'] as const) {
          const s = scene({ A: { at: still(400, 30, mode) }, B: { slot: [0, planned], top: 50, at: still(392, 30, 'HOLD') } });
          expect(s.waits('A', kind), `${kind}, planned ${planned} m`).toBeNull();
          s.send('A', kind, kind === 'climb' ? { ...at(0, 400), alt: 40 } : undefined);
          expect(s.waits('B', kind), `${kind} of the second, planned ${planned} m`).toBe(second);
        }
      }
    }
    // A metre nearer than planned, no more.
    for (const [apart, waits] of [[7.2, null], [6.7, 'A']] as const) {
      const s = scene({ A: { at: still(400) }, B: { slot: [0, 8], top: 50, at: still(400 - apart) } });
      s.send('A', 'land');
      expect(s.waits('B', 'land'), `${apart} m`).toBe(waits);
    }
    // Planned further apart than 11 m, 10 m it is.
    for (const [apart, waits] of [[10.1, null], [9.7, 'A']] as const) {
      const s = scene({ A: { at: still(400) }, B: { slot: [0, 15], top: 50, at: still(400 - apart) } });
      s.send('A', 'land');
      expect(s.waits('B', 'land'), `${apart} m, planned 15 m`).toBe(waits);
      // Up to 2 m below the other one: as near as that, no nearer.
      const up = scene({ A: { at: still(400) }, B: { slot: [0, 15], top: 60, at: still(400 - apart, 42) } });
      expect(up.waits('A', 'climb'), `${apart} m, up to 2 m below`).toBe(waits && 'B');
    }
  });

  it('one moved up out of another\'s way goes back past its neighbour: to its hold, or on its way home – none waits for the other for ever', () => {
    // A was moved up 20 m from its hold, B is at its own, 10.5 m behind: A's release takes it back down.
    const aside = scene({ A: { at: still(400, 50) }, B: { slot: [0, 10.5], top: 50, at: still(389.5, 30, 'MISSION') } });
    expect(aside.waits('A', 'resume')).toBeNull();
    // As near as the plan has them (8 m) it may – no nearer than 10 m where the plan has them further apart.
    for (const [planned, waits] of [[8, null], [15, 'B']] as const) {
      const below = scene({ A: { at: still(400, 10) }, B: { slot: [0, planned], top: 50, at: still(392.4, 30, 'MISSION') } });
      expect(below.waits('A', 'resume'), `planned ${planned} m`).toBe(waits);
    }
    // Told to return while it is up there: A goes down to 40 m, B up to 50 m. They pass each other's height whichever goes first.
    const cross = (gap: number) => {
      const s = scene({ A: { at: still(400, 70) }, B: { slot: [0, 10], top: 50, at: still(400 - gap) } });
      for (const id of ['A', 'B']) s.ways.owes(id, true);
      return s;
    };
    for (const gap of [9.3, 9.9, 10.2]) for (const id of ['A', 'B']) expect(cross(gap).waits(id, 'climb'), `${gap} m, ${id} first`).toBeNull();
    // B up, A comes back down past it: as near as it may have gone up past it – to the little they moved since.
    for (const [gap, waits] of [[8.7, null], [8.3, 'B']] as const) {
      const s = cross(gap);
      s.ways.owes('B', false);
      for (let t = s.now + 200; t <= s.now + 5000; t += 200) {
        s.ways.heard('A', tel(t, 0, 400, 'HOLD', { gs: 0, alt: 70 }), t);
        s.ways.heard('B', tel(t, 0, 400 - gap, 'HOLD', { gs: 0, alt: 50 }), t);
      }
      expect(s.ways.blocker(s.vol('A', 'climb'), undefined, s.now + 5000), `${gap} m`).toBe(waits);
      // Landing past it, it did not go up past it: 9 m, as ever.
      expect(s.ways.blocker(s.vol('A', 'land'), undefined, s.now + 5000), `${gap} m, landing`).toBe('B');
    }
  });

  it('one moved out of another\'s way does not stop where it would keep its neighbour from climbing home – unless that is as near to there already', () => {
    const s = (gap: number, planned: number, altB = 30) => {
      const x = scene({ A: { at: still(400) }, B: { slot: [0, planned], top: 60, at: still(400 - gap, altB) } });
      x.ways.owes('B', true);
      return (alt: number) => x.waits('A', 'climb', { alt });
    };
    // B has yet to climb from 30 to 60 m next to A: not to 45 m, but above where B goes.
    expect(s(8, 20)(45)).toBe('B');
    expect(s(8, 20)(75)).toBeNull();
    // As near as the plan has them it may.
    expect(s(8, 8)(45)).toBeNull();
    // A landed drone is in no one's way: also beside one that has yet to climb from just above the ground …
    const near = scene({ A: { at: still(400, 1) }, B: { slot: [0, 8.7], top: 50, at: still(392, 1) } });
    near.ways.owes('B', true);
    expect(near.waits('A', 'land')).toBeNull();
    // … or goes back down to its place there.
    const low = scene({ A: { at: still(400, 25) }, B: { slot: [0, 20], top: 60, at: still(392, 5) } });
    low.ways.keepPlace('B', { from: 5, to: 60 });
    for (let t = low.now + 200; t <= low.now + 5000; t += 200) {
      low.ways.heard('A', tel(t, 0, 400, 'HOLD', { gs: 0, alt: 25 }), t);
      low.ways.heard('B', tel(t, 0, 392, 'HOLD', { gs: 0, alt: 60 }), t);
    }
    expect(low.ways.blocker(low.vol('A', 'land'), undefined, low.now + 5000)).toBeNull();
  });

  it('next to one whose data link was lost at its hold, owed its climb, a drone 14 m away climbs home', () => {
    const s = (gap: number) => {
      const x = scene({ A: { at: still(400, 30, 'MISSION') }, B: { slot: [0, gap], top: 50, at: still(400 - gap, 30, 'MISSION') } });
      x.ways.owes('A', true);
      x.ways.owes('B', true);
      x.ways.linkLost('B');
      return x.waits('A', 'climb');
    };
    expect(s(14)).toBeNull();
    // Nearer than 10 m to where that one's climb may be, it waits.
    expect(s(11)).toBe('B');
  });
});

describe('drones flying on along their ways (SwarmWays)', () => {
  interface Flying {
    /** How far north of A, and east of it, B is (m). */
    ahead?: number;
    aside?: number;
    /** How far A is from its next hold (m) – B is as far from its own, that much further north. */
    left?: number;
    /** Their speeds (m/s), and what each says of its own (all of it, or some). */
    speedA?: number;
    speedB?: number;
    says?: number;
    ageA?: number;
    ageB?: number;
    c?: Actor;
  }
  /** Two drones flying north, each to its own hold. */
  const flying = ({ ahead = 20, aside = 0, left = 250, speedA = 8, speedB = 8, says = 1, ageA = 0, ageB = 0, c }: Flying = {}) =>
    scene({
      A: { at: (s) => ({ north: 400 - left + speedA * s, mode: 'MISSION', gs: speedA * says }), ageMs: ageA },
      B: { slot: [aside, -ahead], top: 50, at: (s) => ({ north: 400 - left + ahead + speedB * s, mode: 'MISSION', gs: speedB * says }), ageMs: ageB },
      ...(c ? { C: c } : {}),
    });
  const STOPS = ['pause', 'climb', 'land'] as const;

  it('one stops while the one ahead – or beside it – flies on, as near as they are; not in front of one that flies on past it', () => {
    for (const kind of STOPS) {
      for (const ahead of [4, 7, 9, 11, 13]) expect(flying({ ahead }).waits('A', kind), `${kind}, ${ahead} m behind`).toBeNull();
      for (const aside of [4, 8]) expect(flying({ ahead: 0, aside }).waits('A', kind), `${kind}, ${aside} m beside`).toBeNull();
      for (const ahead of [-4, -9, -13]) expect(flying({ ahead }).waits('A', kind), `${kind}, ${-ahead} m ahead`).toBe('B');
      expect(flying({ ahead: -8, aside: 9 }).waits('A', kind), `${kind}, 8 m ahead, 9 m beside`).toBe('B');
      // The clock runs faster than their speeds say (a simulator's): how fast they get on counts.
      expect(flying({ ahead: 15, says: 0.25 }).waits('A', kind), `${kind}, on a fast clock`).toBeNull();
      // Hovering behind it, it does not fly on: by how fast the other surely is alone.
      expect(flying({ ahead: 4, speedA: 0 }).waits('A', kind), `${kind}, hovering`).toBe('B');
    }
  });

  it('what they said is a little old: both have flown on since – one not heard for longer may be anywhere on its way', () => {
    for (const kind of STOPS) {
      // B is 4 m ahead of A – by what it said last (0.8 s ago) a little behind it.
      expect(flying({ ahead: 4, ageB: 800 }).waits('A', kind), kind).toBeNull();
      // B is 4 m behind A – by what A said last a little ahead of it.
      expect(flying({ ahead: -4, ageA: 800 }).waits('A', kind), kind).toBe('B');
      // Its data link lost 20 s ago, 4 m ahead of A if it flew on as it did: it may as well be behind A.
      expect(flying({ ahead: 4, ageB: 20_000 }).waits('A', kind), kind).toBe('B');
    }
    // Paused, still braking from 8 m/s, and heard 0.8 s ago: it is as near to B, 11 m ahead, as it was – not yet as far as it will be.
    const braking = (ageMs: number) => scene({ A: { at: (s) => ({ north: 200 + 8 * s, gs: 8 }), ageMs }, B: { slot: [0, -11], top: 50, at: (s) => ({ north: 211 + 8 * s, mode: 'MISSION', gs: 8 }) } });
    expect(braking(800).waits('A', 'climb')).toBe('B');
  });

  it('one that stops soon does not fly off from a drone behind it: at its next hold – or told to stop', () => {
    for (const kind of STOPS) {
      // Fifteen metres apart, 20 m before their holds.
      expect(flying({ ahead: 15, left: 20 }).waits('A', kind), kind).toBe('B');
      for (const told of STOPS) {
        for (const ahead of [11, -11]) {
          const s = flying({ ahead });
          s.send('B', told);
          expect(s.waits('A', kind), `${kind}, the one ${ahead > 0 ? 'ahead' : 'behind'} told to ${told}`).toBe('B');
          // Behind it, flying on takes A nearer to where that one stops: it is told now. In front of it, it flies on.
          expect(s.ways.nearerOnward('A', s.timing('A'), undefined, s.now), `${kind}, the one ${ahead > 0 ? 'ahead' : 'behind'} told to ${told}`).toBe(ahead > 0 ? 'B' : null);
        }
      }
    }
  });

  it('arriving at its hold it has slowed down for it: told to stop there it does not get far past it', () => {
    // A arrives at 3 m/s, 5 m before its hold; B holds beyond that.
    const arriving = (beyond: number) =>
      scene({ A: { at: (s) => ({ north: 395 + 3 * s, mode: 'MISSION', gs: 3 }) }, B: { slot: [0, -beyond], top: 50, at: still(400 + beyond) } });
    expect(arriving(12.7).waits('A', 'pause')).toBeNull();
    // A metre and a half it may (and B drift by a metre).
    expect(arriving(12.3).waits('A', 'pause')).toBe('B');
    // So may one sent to a place.
    const sent = (beyond: number) => {
      const s = scene({ A: { at: still(380) }, B: { slot: [0, -beyond], top: 50, at: still(400 + beyond) } });
      const to = { ...at(0, 400), alt: 30 };
      s.send('A', 'goto', to, { to });
      for (let k = 1; k <= 5; k++) s.ways.heard('A', tel(s.now + k * 200, 0, 392 + 0.6 * k, 'GUIDED', { gs: 3 }), s.now + k * 200);
      return s.ways.blocker(s.vol('A', 'hold'), undefined, s.now + 1000);
    };
    expect(sent(12.7)).toBeNull();
    expect(sent(12.3)).toBe('B');
    // At its hold and still at 8 m/s it goes on past it.
    const past = (beyond: number) => scene({ A: { at: (s) => ({ north: 400 + 8 * s, mode: 'MISSION', gs: 8 }) }, B: { slot: [0, -beyond], top: 50, at: still(400 + beyond) } });
    expect(past(15).waits('A', 'pause')).toBe('B');
    expect(past(23).waits('A', 'pause')).toBeNull();
    // In mid-leg it goes on as far as it takes to stop from 8 m/s.
    expect(flying().vol('A', 'pause').length).toBeGreaterThan(11);
  });

  it('a drone is better stopped now where flying on would take it nearer to one that holds, lands or stops', () => {
    const onward = (s: ReturnType<typeof scene>) => s.ways.nearerOnward('A', s.timing('A'), undefined, s.now);
    // B holds, 6 m beside A's way and 20 m on; C 24 m on, right on it: the one it would come nearest to is named.
    const holds = (north: number, east: number): Actor => ({ slot: [east, 400 - north], top: 60, at: still(north, 30) });
    const past = (b: Actor, c?: Actor) => scene({ A: { at: (s) => ({ north: 150 + 8 * s, mode: 'MISSION', gs: 8 }) }, B: b, ...(c ? { C: c } : {}) });
    expect(onward(past(holds(170, 6)))).toBe('B');
    expect(onward(past(holds(170, 6), holds(174, 0)))).toBe('C');
    expect(onward(past(holds(174, 0), holds(170, 6)))).toBe('B');
    // Not yet: 40 m on. No nearer: passed either way, behind it, beside it. Hardly any nearer: 10 m beside its way.
    for (const [north, east] of [[190, 0], [154, 0], [140, 0], [150, 6], [170, 9.8]] as const) expect(onward(past(holds(north, east))), `${north - 150} m on, ${east} m beside`).toBeNull();
    // One that flies on stops nowhere before its next hold; one that hovers comes nearer to none.
    expect(onward(flying({ ahead: 15 }))).toBeNull();
    const hovers = flying({ ahead: 15, speedA: 0 });
    hovers.send('B', 'pause');
    expect(onward(hovers)).toBeNull();
    // … nor does one just released, not fast yet. Flying a mission of another operation it counts as it moves.
    const released = flying({ ahead: 15, speedB: 0 });
    expect(onward(released)).toBeNull();
    released.ways.otherMission('B');
    expect(onward(released)).toBe('B');
    // Left out by the operator, on the ground with nothing sent to it, or not to be looked at, one is in no one's way.
    const out = past(holds(170, 6));
    expect(out.ways.nearerOnward('A', TIMING, (id) => id !== 'B', out.now)).toBeNull();
    out.ways.forget('B');
    expect(onward(out)).toBeNull();
    const low = scene({ A: { at: (s) => ({ north: 150 + 8 * s, alt: 5, mode: 'MISSION', gs: 8 }) }, B: { slot: [0, 230], at: still(170, 1) } });
    expect(onward(low)).toBe('B');
    low.ways.heard('B', { ...tel(low.now + 200, 0, 170, 'HOLD', { gs: 0, alt: 0 }), inAir: false }, low.now + 200);
    expect(onward(low)).toBeNull();
    low.ways.sent('B', 'start', [], undefined, low.now + 200);
    expect(onward(low)).toBe('B');
    // What A said 1.6 s ago: it is 13 m further on by now.
    const said = (ageMs: number) => scene({ A: { at: (s) => ({ north: 150 + 8 * s, mode: 'MISSION', gs: 8 }), ageMs }, B: holds(170, 0) });
    for (const ageMs of [0, 1600]) expect(onward(said(ageMs)), `${ageMs} ms old`).toBe('B');
    // Arriving at its hold it is as good as there.
    const there = scene({ A: { at: (s) => ({ north: 398.5 + 2 * s, mode: 'MISSION', gs: 2 }) }, B: { slot: [0, -11], top: 50, at: still(411) } });
    expect(there.waits('A', 'climb')).toBe('B');
    expect(onward(there)).toBeNull();
  });

  it('a drone is better stopped now where flying on takes it sooner to one that moves', () => {
    /** B, `north` m ahead of A (at 8 m/s) and `east` m beside its way, moving. */
    const meets = (north: number, east: number, [vn, ve]: [number, number], mode: string) => {
      const heading = (Math.atan2(ve, vn) * 180) / Math.PI;
      const s = scene({ A: { at: (t) => ({ north: 150 + 8 * t, mode: 'MISSION', gs: 8 }) }, B: { slot: [east, 250 - north], top: 60, at: still(150 + north) } });
      for (let k = 25; k >= 0; k--) {
        const t = s.now + 200 - k * 200;
        s.ways.heard('B', { ...tel(t, east - ve * k * 0.2, 150 + north - vn * k * 0.2, mode, { gs: Math.hypot(vn, ve) }), heading }, t);
        s.ways.heard('A', tel(t, 0, 151.6 - 1.6 * k, 'MISSION', { gs: 8 }), t);
      }
      return s.ways.nearerOnward('A', TIMING, undefined, s.now + 200);
    };
    for (const mode of ['RTL', 'POSCTL']) {
      // Flying towards A from 60 m ahead, they meet either way: stopped, A leaves more time to move out of its way.
      expect(meets(60, 0, [-8, 0], mode), `${mode}, head-on`).toBe('B');
      // Coming up from behind faster than A flies, or passing behind it: flying on is no worse.
      expect(meets(-30, 0, [12, 0], mode), `${mode}, from behind`).toBeNull();
      expect(meets(-15, 20, [0, -8], mode), `${mode}, behind it`).toBeNull();
      // Flying off ahead of it as fast as A, or crossing far ahead: no nearer.
      expect(meets(15, 0, [8, 0], mode), `${mode}, ahead`).toBeNull();
    }
    // In HOLD, or landing, it brakes: 20 m ahead it stops soon – flying off from A or not.
    for (const mode of ['HOLD', 'LAND']) for (const vn of [4, -4]) expect(meets(20, 0, [vn, 0], mode), `${mode}, at ${vn} m/s`).toBe('B');
  });
});
