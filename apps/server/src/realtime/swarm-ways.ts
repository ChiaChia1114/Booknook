/**
 * Where the drones of a swarm operation may go – the geometry of the operation's clearance rule
 * (see `SwarmService`): it tells a drone nothing that could take it within `SWARM_MIN_SEPARATION_M`
 * of where another drone of the operation may still go.
 *
 * A drone's way is where it goes from what it last said, without a further command of the
 * operation:
 *  - flying the operation's mission: along its route from where it is to its next hold (an
 *    unlimited loiter it keeps by itself until the operation releases it), or to the end;
 *  - holding: from where it switched to HOLD to where it is, and on as far as its speed takes it;
 *  - repositioning (GUIDED): on to where the operation sent it;
 *  - landing: down to the ground below it; returning home (RTL): up to 30 m, home (or a rally
 *    point) and down;
 *  - in any other mode (a pilot flies it), or flying a mission that is not the operation's: around
 *    where it is, as far as it gets in a moment;
 *  - on the ground: where it stands – in no one's way while nothing is sent to it.
 * A command it has not confirmed yet – answered, and said since what it set it doing – adds where
 * that command takes it; so does a member's (a pilot's) command it took (see `SwarmService`). One
 * whose data link is lost has the way of what it said last: flying its mission it flies on to its
 * next hold (its data-link failsafe leaves a mission flight alone); held or repositioning, the way
 * home of its data-link failsafe is added. One left out by the operator (`forget`) is in no one's
 * way until it is heard from again.
 *
 * One owed its climb (see `owes`) climbs where it waits for it at the latest – at its next hold,
 * where it was sent, or where it holds (`owedClimb`): no other drone is sent where it would end up
 * keeping that climb from being clear – where a command leaves a drone (`Volume.rest`: its climb's
 * top, above its home …) keeps at least `SWARM_MIN_SEPARATION_M` from that climb. Only where it
 * ends up: on its way there it is checked against what the others do now, as any command is, and
 * the climb owed is checked against where the drone is when it is sent. (Counting the whole of a
 * command against the climbs to come – its start too – held drones hovering 15 m apart back from
 * climbing for each other for ever.)
 *
 * Where a command takes a drone (`volume`): on along its way until the command reaches it (how old
 * what it said is, the link's round trip and the sending), then its stop – its speed carries it a
 * little further – and what the command does from there: a pause holds there, a climb goes up to
 * its return altitude (or the altitude it is sent to) over that stretch, a reposition on to where it
 * is sent, a landing down below it, a return home (RTL) up, home and down, a release on along its
 * route to the hold after the one it is at.
 *
 * The check is in time (`blocker`): while the drone gets along its stretch – no faster than it
 * flies – a drone flying on along its way is no nearer than it surely gets to by then (most of its
 * speed until it nears the next point of its way, counted from when it said where it was), so a
 * drone flying away from where another stops does not hold it back; what another may do in the
 * rest of its way counts whole. Positions are metres in a local projection, heights above each
 * drone's take-off spot. Ways are the lines the drones fly along – walls and fans (a climb, a
 * landing, a way home from any point of a stretch) are lines a metre apart with half a metre to
 * either side – so what is kept is the distance between the lines the drones fly.
 *
 * Two drones on the spot – each holding, or on its way up or down where it is (`column`) – are each in
 * one column of air: how near they get is told by how far apart the columns are and by the heights
 * each goes between, with no margins for ways that are not known (`besideColumn`). One goes up or down
 * unless that takes it nearer to the other than `SWARM_MIN_SEPARATION_M` – or, where the plan has the
 * two nearer than that (as its warnings said), than the plan has them – and nearer than the two hold
 * already; and it stops where that would hold the other's climb owed back only if the plan has it so.
 * So one of the drones holding can always go – of those going up, the one that goes highest: with
 * margins added, drones holding 10–12 m apart waited for each other for ever.
 *
 * A drone holding where it is is not held back by another holding where it is (and heard from) from
 * what takes it no nearer to that one than holding on would – flying off away from it, say
 * (`besideHeld`). Once one has its command, the other waits for it as for any drone on its way. One at
 * a hold of its mission (or where it was sent) holds on there: stopping it where it is – arriving,
 * past that point towards the other – is nearer.
 *
 * Nor is a drone flying on along its way held back from stopping by one that flies off from it along
 * its own (`fliesOff`) – ahead of it in a column, beside it in a line: by what the two do now, stopping
 * takes it no nearer to that one than they are, or than flying on would, and that one does not come by
 * where it stops later. (Counting the one as fast and the other as slow as it may be, none of a column
 * less than 15–18 m apart could ever be told to stop before its next hold.)
 */
import { LocalProjection, SWARM_MIN_SEPARATION_M, capsulesDistance, p3Distance, p3Lerp, pathCapsules, pathLength, splitPath } from '@athena-sky/shared';
import type { Capsule, LatLon, MissionPlan, P3, Telemetry } from '@athena-sky/shared';

/** What the operation (or a member, see `SwarmService`) tells a drone to do. */
export type Maneuver = 'start' | 'pause' | 'hold' | 'resume' | 'climb' | 'home' | 'goto' | 'land' | 'rtl';

/** Where a command sends a drone, when not where the operation's plan has it (see `volume`). */
export interface Target {
  /** A climb (or descent) on the spot to this altitude (m above its take-off spot) – not its return altitude. */
  alt?: number;
  /** A reposition to this place (`goto`). */
  to?: LatLon & { alt: number };
}

/** How old what a drone said is, and its link's round trip (see `Hub.linkTiming`). */
export interface LinkTiming {
  ageMs: number;
  rttMs: number;
}

/** Half-width of the lines walls and fans are drawn as (m): nothing between two of them is missed. */
export const SIDE_M = 0.5;
/** Walls and fans are drawn as lines this far apart (twice `SIDE_M`). */
const STEP_M = 2 * SIDE_M;
/** Half-width of the lines a drone flies along (m): the distance kept is between the lines. */
const LINE_R = 0;
/** From deciding a command to sending it (s), on top of the link's own delays. */
const SEND_S = 0.3;
/** A drone's own return home (RTL) flies at least this high (m), as the simulator and PX4's 30 m default. */
const RTL_ALT_M = 30;
/** Modes a drone is in once it has taken a command. */
const EXPECTED: Record<Maneuver, readonly string[]> = {
  start: ['MISSION', 'TAKEOFF'],
  pause: ['HOLD'],
  hold: ['HOLD'],
  resume: ['MISSION'],
  climb: ['GUIDED', 'HOLD'],
  home: ['GUIDED', 'HOLD'],
  goto: ['GUIDED', 'HOLD'],
  land: ['LAND'],
  rtl: ['RTL', 'LAND'],
};
/** Kinds of command that stop a drone where it is, or take it off its way on. */
const STOPS = new Set<Maneuver>(['pause', 'hold', 'climb', 'home', 'goto', 'land', 'rtl']);
/** Modes in which a drone whose data link is lost returns home by itself (its data-link failsafe). */
const LINK_FAILSAFE = new Set(['HOLD', 'GUIDED', 'POSCTL']);
/** A drone not in the mode a command sets this long after it was sent did not take it (ms). */
const NOT_TAKEN_MS = 5000;
/** Of its speed, what a drone flying on its way surely keeps until it nears the next point of it. */
const KEEPS = 0.85;
/** Steps the time a drone takes to stop is checked in (see `blocker`). */
const TIME_STEPS = 24;
/**
 * What a drone surely flew on along its way is left out of it in whole metres, rounded down – a
 * little more of its way, never less (see `way`): the ways a check asks for over and over (in steps
 * of time, for one command and the next) are worked out once.
 */
const TRIM_STEP_M = 1;
/** Recent positions a drone's speed over ground is measured from (ms). */
const SPEED_WINDOW_MS = 1000;
/** How much longer a drone flies on before a command held back is tried again, at most (s; see `nearerOnward`). */
const DEFER_S = 1;
/** Less nearer than this is as near (m; see `nearerOnward`). */
const NEARER_M = 0.5;
/** What two drones do is followed this far on, in these steps (s; see `approach`). */
const COURSE_S = 12;
const COURSE_STEP_S = 0.25;

/** By when a command sent now reaches a drone (s from now). */
const reachS = (timing: LinkTiming | null): number => (timing?.rttMs ?? 0) / 1000 + SEND_S;
/** How far a drone at a speed (m/s) goes on when it is told to stop (m). */
const brakeM = (speed: number): number => speed + 1;
/** How far before a point of its way a drone at a speed starts to slow down for it (m). */
const slowsM = (speed: number): number => 1.7 * speed + 2;
/** How far a drone that stops where a command leaves it may drift from there (m) – its way once it holds. */
const REST_DRIFT_M = 1.5;
/**
 * Around where a drone owed its climb waits for it, flying on to it (m; see `owedClimb`): what its
 * climb there takes – it may still be braking from the 2 m/s it is counted at, along the way it
 * came (`volume`), with the half-width of the climb's lines – and the drift of a drone that stops
 * next to it meanwhile. Holding already, its climb is worked out as it would be sent now.
 */
const OWED_CLIMB_R = brakeM(2) + SIDE_M + REST_DRIFT_M;
/** A drone moved out of another's way (`freeAltitude`) is tried at heights this far apart (m). */
const ALT_STEP_M = 1;
/**
 * How far the way of a drone holding at a height may reach from it (m; see `freeAltitude`): where its
 * position hold lets it wander (half a metre), on by what it takes to stop at the speed it wanders at
 * (`brakeM(0.5)`) – with half a metre to spare. More than the drift of one that stops (`REST_DRIFT_M`).
 */
const HOLD_REACH_M = 0.5 + brakeM(0.5) + 0.5;
/** A drone goes up or down on the spot when where it is sent is within this far of it from above (m; see `column`). */
const SPOT_M = 1.5;
/** How long after it was heard its speed still tells where a drone flying on is (ms; see `fliesOff`). */
const PACE_KNOWN_MS = 3000;
/** A drone on the spot moves no faster than this over ground (m/s). */
const SPOT_MS = 1;
/** A drone in HOLD that kept within this far of one place (m) for this long (ms) has stopped there for good (see `Body.anchor`). */
const SETTLED_M = 1;
const SETTLED_MS = 3000;
/**
 * How much nearer than it should be a drone may seem to be to another by what the two say (m): each
 * holds to about half a metre of its place (see `asNearAs`).
 */
const SEEMS_M = 1;
/** How near two drones may come that are `d` metres apart as the plan has them (or as they would fly on): `SWARM_MIN_SEPARATION_M`, or – no further apart than about that anyway – as near as that, to `SEEMS_M`. */
const asNearAs = (d: number): number => Math.min(SWARM_MIN_SEPARATION_M, d - SEEMS_M);

const add = (p: P3, q: P3): P3 => ({ x: p.x + q.x, y: p.y + q.y, z: p.z + q.z });
const sub = (p: P3, q: P3): P3 => ({ x: p.x - q.x, y: p.y - q.y, z: p.z - q.z });
const times = (p: P3, k: number): P3 => ({ x: p.x * k, y: p.y * k, z: p.z * k });
const unit = (p: P3): P3 | null => {
  const n = Math.hypot(p.x, p.y, p.z);
  return n > 1e-9 ? times(p, 1 / n) : null;
};
const atAlt = (p: P3, z: number): P3 => ({ x: p.x, y: p.y, z });
/** How far apart two places are from above (m). */
const fromAbove = (p: P3, q: P3): number => Math.hypot(p.x - q.x, p.y - q.y);
/** How far apart two spans of heights are (m; 0 when they overlap). */
const heightGap = (lo: number, hi: number, lo2: number, hi2: number): number => Math.max(0, lo - hi2, lo2 - hi);
const point = (p: P3, r = LINE_R): Capsule => ({ a: p, b: p, r });
const HERE = point({ x: 0, y: 0, z: 0 });

/** Points along lines no further apart than `STEP_M` (their own points among them). */
function samples(lines: readonly (readonly P3[])[]): P3[] {
  const out: P3[] = [];
  for (const l of lines) {
    for (let i = 0; i < l.length; i++) {
      const a = l[i]!;
      out.push(a);
      const b = l[i + 1];
      if (!b) continue;
      const n = Math.ceil(p3Distance(a, b) / STEP_M);
      for (let k = 1; k < n; k++) out.push(p3Lerp(a, b, k / n));
    }
  }
  return out;
}

/** Vertical lines from each point to height `z`: the wall over (or under) the line they lie on. */
const wall = (pts: readonly P3[], z: number): Capsule[] => pts.map((p) => ({ a: p, b: atAlt(p, z), r: SIDE_M }));

/** Lines from each point to `to`. */
const fan = (pts: readonly P3[], to: P3): Capsule[] => pts.map((p) => ({ a: p, b: to, r: SIDE_M }));

/** How near two drones get by what they do in the next `COURSE_S` (m), and when they first get within `SWARM_MIN_SEPARATION_M` (s; Infinity: never). */
function approach(a: (t: number) => P3, b: (t: number) => P3): { d: number; t: number } {
  let d = Infinity;
  let first = Infinity;
  // Where the one is from the other, in steps – also passing by between two of them.
  let was = sub(a(0), b(0));
  for (let t = COURSE_STEP_S; t <= COURSE_S; t += COURSE_STEP_S) {
    const is = sub(a(t), b(t));
    const x = capsulesDistance([{ a: was, b: is, r: 0 }], [HERE]);
    if (x < SWARM_MIN_SEPARATION_M && first === Infinity) first = t;
    d = Math.min(d, x);
    was = is;
  }
  return { d, t: first };
}

interface Fix {
  p: P3;
  /** When it said it (ms, by the clock here: when heard, less how old it was then). */
  at: number;
  /** Its own time of it (ms). */
  t: number;
  mode: string;
  inAir: boolean;
  /** Its speed as it says it (m/s). */
  speed: number;
  /** How fast it gets on by the clock here (m/s): at most (`up`), and surely (`low`). */
  up: number;
  low: number;
  /** How fast it got on in the last second (m/s; see `fliesOff`). */
  pace: number;
  /** Its speed over ground as it says it (m/s). */
  level: number;
  /** Which way it moves (unit), null when it hardly does. */
  dir: P3 | null;
}

/** A drone on the spot (see `SwarmWays.column`): where it is, and the lowest and highest it is or goes on to there. */
interface Column {
  p: P3;
  lo: number;
  hi: number;
}

interface RoutePoint {
  /** The mission item it belongs to. */
  index: number;
  p: P3;
  /** Radius of a loiter circle there (m). */
  r: number;
  /** The take-off's foot (left behind once the drone is up). */
  foot?: boolean;
}

interface Sent {
  kind: Maneuver;
  vol: Capsule[];
  at: number;
  answeredAt: number | null;
  /** A release from the hold at this item: taken once its mission has moved on past it. */
  pastSeq: number | null;
  /** Where a reposition takes it (its way once it has taken it). */
  goto: P3 | null;
  /** The height it takes the drone to on the spot – where it is, for one that stops it there; null when it takes it elsewhere. */
  to: number | null;
  /** The command before it, not confirmed either (its volume is in this one's): back when this one is refused. */
  prev: Sent | null;
}

class Body {
  fix: Fix | null = null;
  recent: { p: P3; t: number }[] = [];
  /**
   * Where it was before it switched to HOLD: it holds between there and its first fix in HOLD – until
   * it has stopped for good (it may fly past where it is to hold, and back: see `SETTLED_MS`).
   */
  anchor: P3 | null = null;
  /** In HOLD: a place it has kept to since (its own time, ms; see `SETTLED_MS`). */
  kept: { p: P3; t: number } | null = null;
  seq = 0;
  total: number;
  lost = false;
  /** Nothing new from it for a while (see `SwarmWays.linkQuiet`): its link may be lost. */
  quiet = false;
  /** Left out by the operator (see `SwarmWays.forget`): in no one's way until it is heard from again. */
  gone = false;
  /** It flies a mission of another operation now (see `otherMission`). */
  other = false;
  /** It is owed its climb (see `SwarmWays.owes`). */
  owesClimb = false;
  goto: P3 | null = null;
  sent: Sent | null = null;
  /** Its way (`SwarmWays.way`) and its route ahead (`routeAhead`: to its next hold, past the one it is at) by what is known of it now. */
  memo: Capsule[] | null = null;
  /** Its way with what it surely flew on along it left out (by the metres left out, see `TRIM_STEP_M`), by what is known of it now. */
  trimmed: Map<number, Capsule[]> | null = null;
  ahead: [Ahead | null | undefined, Ahead | null | undefined] = [undefined, undefined];
  /** Its climb owed (`SwarmWays.owedClimb`) by what is known of it now. */
  owed: Capsule[] | null | undefined = undefined;
  /** Where it goes back to, moved out of another's way (see `SwarmWays.keepPlace`). */
  place: Capsule[] | null = null;
  constructor(
    readonly id: string,
    readonly name: string,
    readonly route: RoutePoint[],
    readonly holds: readonly number[],
    readonly planTotal: number,
    readonly maxSpeed: number,
    /** Where its own return home ends: home and the rally points (on the ground). */
    readonly dests: P3[],
    readonly home: P3 | null,
    readonly returnAlt: number | null,
  ) {
    this.total = planTotal;
  }

  /** What is known of it changed: what was worked out from it is worked out again. */
  changed(): void {
    this.memo = null;
    this.trimmed = null;
    this.ahead = [undefined, undefined];
    this.owed = undefined;
  }
}

/** The way along a drone's route from where it is (see `SwarmWays.routeAhead`). */
interface Ahead {
  readonly pts: P3[];
  readonly circles: Capsule[];
  /** It ends at a hold (not at the end of the mission). */
  readonly toHold: boolean;
}

/** A command's volume: where it takes the drone (see `SwarmWays.volume`). */
export interface Volume {
  readonly droneId: string;
  readonly kind: Maneuver;
  /** All of it. */
  readonly all: Capsule[];
  /** Where it can be once it has got `arc` metres along its stretch, and what it does from there (null: all of it at once). */
  readonly upTo: ((arc: number) => Capsule[]) | null;
  /** Length of its stretch (m; from where it said it was), how fast it gets along it at most (m/s, by the clock here) and by when it has surely stopped (s from now). */
  readonly length: number;
  readonly speed: number;
  readonly time: number;
  /** How old what the drone said is (s): it has flown on along its stretch since. */
  readonly age: number;
  /**
   * Where it holds once the command is done, with no further command – its climb's top, above its
   * home, the next hold of a release, where it stops (all of it, for a pause); none when it ends on
   * the ground. Kept clear of the climbs owed (see `owedClimb`).
   */
  readonly rest: Capsule[];
  /**
   * Where it stops – on along its way until the command reaches it, and braking (all of a pause) –
   * and what the command does from there (the rest of `all`). See `blocker`.
   */
  readonly stop: Capsule[];
  readonly then: Capsule[];
  /** Where the command sends it, when not where the plan has it (see `SwarmWays.volume`). */
  readonly target: Target | undefined;
}

/** The drones of one swarm operation: where each is and may go. */
export class SwarmWays {
  private readonly proj: LocalProjection;
  private readonly bodies = new Map<string, Body>();

  constructor(ref: LatLon) {
    this.proj = new LocalProjection(ref);
  }

  private xyz(p: LatLon, z: number): P3 {
    const { x, y } = this.proj.toXY(p);
    return { x, y, z };
  }

  /** A drone of the operation: its mission's route and holds (item indices), and its return altitude. */
  add(droneId: string, name: string, plan: MissionPlan, holds: readonly number[], returnAltM: number | null): void {
    const home = plan.home ? this.xyz(plan.home, 0) : null;
    const dests = [...(home ? [home] : []), ...plan.rallyPoints.map((r) => this.xyz(r, 0))];
    const speeds = plan.items.map((it) => it.speed ?? 0);
    const maxSpeed = Math.max(plan.defaultSpeed || 0, ...speeds, 1);
    this.bodies.set(droneId, new Body(droneId, name, this.routeOf(plan, home, dests), holds, plan.items.length, maxSpeed, dests, home, returnAltM));
  }

  has(droneId: string): boolean {
    return this.bodies.has(droneId);
  }

  /** Where a mission's items take the drone, in order (the items that go nowhere left out). */
  private routeOf(plan: MissionPlan, home: P3 | null, dests: P3[]): RoutePoint[] {
    const out: RoutePoint[] = [];
    let cur: P3 | null = home;
    plan.items.forEach((it, index) => {
      if (it.type === 'takeoff') {
        if (!cur) return;
        out.push({ index, p: cur, r: 0, foot: true });
        cur = atAlt(cur, it.alt ?? plan.defaultAlt);
        out.push({ index, p: cur, r: 0 });
      } else if ((it.type === 'waypoint' || it.type === 'loiter') && it.lat !== undefined && it.lon !== undefined) {
        cur = this.xyz(it as LatLon, it.alt ?? cur?.z ?? plan.defaultAlt);
        out.push({ index, p: cur, r: it.type === 'loiter' && it.radiusM ? it.radiusM : 0 });
      } else if (it.type === 'land') {
        const at = it.lat !== undefined && it.lon !== undefined ? this.xyz(it as LatLon, cur?.z ?? 0) : cur;
        if (!at) return;
        out.push({ index, p: at, r: 0 });
        cur = atAlt(at, 0);
        out.push({ index, p: cur, r: 0 });
      } else if (it.type === 'rtl') {
        if (!cur) return;
        const from: P3 = cur;
        const z = Math.max(RTL_ALT_M, from.z);
        const dest = [...dests].sort((a, b) => Math.hypot(a.x - from.x, a.y - from.y) - Math.hypot(b.x - from.x, b.y - from.y))[0];
        if (!dest) return;
        out.push({ index, p: atAlt(from, z), r: 0 }, { index, p: atAlt(dest, z), r: 0 });
        cur = dest;
        out.push({ index, p: cur, r: 0 });
      }
    });
    return out;
  }

  /** What a drone said (its telemetry), heard here at `now` and said at `made` (by the clock here). */
  heard(droneId: string, t: Telemetry, now = Date.now(), made = now): void {
    const b = this.bodies.get(droneId);
    if (!b) return;
    const p = this.xyz(t, t.altRel);
    const prev = b.fix;
    const speed = Math.hypot(t.groundSpeed, t.climbRate);
    // A gap in what it said (or its clock set back): measured anew.
    if (prev && (t.t <= prev.t || t.t - prev.t > 3000)) b.recent = [];
    b.recent.push({ p, t: t.t });
    while (b.recent.length > 2 && t.t - b.recent[1]!.t >= SPEED_WINDOW_MS) b.recent.shift();
    let up = speed;
    let low = 0;
    let pace = speed;
    let dir: P3 | null = null;
    const first = b.recent[0]!;
    const last = b.recent[b.recent.length - 2];
    if (last && t.t > last.t) {
      // The last step (noisy: an upper bound) and the window (a lower one; what it says can be off).
      up = Math.max(up, Math.min(150, p3Distance(last.p, p) / ((t.t - last.t) / 1000)));
      const span = (t.t - first.t) / 1000;
      const moved = p3Distance(first.p, p);
      if (span >= 0.2) {
        const win = moved / span;
        up = Math.max(up, win);
        low = Math.max(0, Math.min(win * 0.95, win - 0.3));
        pace = win;
      }
      if (moved > 0.3) dir = unit(sub(p, first.p));
    }
    if (!dir && t.groundSpeed > 0.5) {
      const h = (t.heading * Math.PI) / 180;
      dir = unit({ x: Math.sin(h) * t.groundSpeed, y: Math.cos(h) * t.groundSpeed, z: t.climbRate });
    }
    if (t.mode !== 'HOLD') b.anchor = b.kept = null;
    else {
      if (prev && prev.mode !== 'HOLD') b.anchor = prev.p;
      if (!b.kept || t.t < b.kept.t || p3Distance(b.kept.p, p) > SETTLED_M) b.kept = { p, t: t.t };
      else if (t.t - b.kept.t >= SETTLED_MS) b.anchor = null;
    }
    b.fix = { p, at: Math.min(made, now), t: t.t, mode: t.mode, inAir: t.inAir, speed, up, low, pace, level: t.groundSpeed, dir };
    // Heard from again: where it is is known (also one left out by the operator), and its link is up.
    b.gone = false;
    b.quiet = false;
    // Back after its link was lost: what it says now tells what it took.
    if (b.lost) {
      b.lost = false;
      if (b.sent?.goto && EXPECTED[b.sent.kind].includes(t.mode)) b.goto = b.sent.goto;
      b.sent = null;
    }
    const s = b.sent;
    if (s) {
      if (!t.inAir && s.kind !== 'start' && now - s.at > 1000) b.sent = null;
      else if (EXPECTED[s.kind].includes(t.mode)) {
        if (s.answeredAt !== null && now > s.answeredAt && (s.pastSeq === null || b.seq > s.pastSeq)) {
          if (s.goto) b.goto = s.goto;
          b.sent = null;
        }
      } else if (now - s.at > NOT_TAKEN_MS) b.sent = null;
    }
    b.changed();
  }

  /** Where a drone is in its mission. */
  progress(droneId: string, seq: number, total: number): void {
    const b = this.bodies.get(droneId);
    if (!b) return;
    b.seq = seq;
    b.total = total;
    if (b.sent && b.sent.pastSeq !== null && seq > b.sent.pastSeq) b.sent = null;
    b.changed();
  }

  /** Its data link is lost: it has the way of what it said last (see the top). */
  linkLost(droneId: string): void {
    const b = this.bodies.get(droneId);
    if (!b || b.lost) return;
    b.lost = true;
    b.changed();
  }

  /**
   * Nothing new from it for a while, its link not known to be lost (yet): the way home of its
   * data-link failsafe is counted as well (see `way`) – until it is heard from again. Commands it
   * may be taking still count (unlike `linkLost`, being heard from again does not tell what it took).
   */
  linkQuiet(droneId: string): void {
    const b = this.bodies.get(droneId);
    if (!b || b.quiet || b.lost) return;
    b.quiet = true;
    b.changed();
  }

  /** Whether its data link is lost, or may be (see `linkLost`, `linkQuiet`) – and it is not left out (see `forget`). */
  unheard(droneId: string): boolean {
    const b = this.bodies.get(droneId);
    return !!b && (b.lost || b.quiet) && !b.gone;
  }

  /** Whether its data link is lost, or may be (see `linkLost`, `linkQuiet`), where its data-link failsafe may fly it home: held or repositioning. */
  mayFailsafe(droneId: string): boolean {
    const b = this.bodies.get(droneId);
    return !!b && (b.lost || b.quiet) && !b.gone && !!b.fix?.inAir && LINK_FAILSAFE.has(b.fix.mode);
  }

  /** Whether the operator left it out (see `forget`) and it has not been heard from since. */
  leftOut(droneId: string): boolean {
    return !!this.bodies.get(droneId)?.gone;
  }

  /**
   * Left out by the operator, who knows where it is (its data link lost): the others no longer keep
   * clear of where it may go – until it is heard from again (see `heard`).
   */
  forget(droneId: string): boolean {
    const b = this.bodies.get(droneId);
    if (!b || b.gone) return false;
    b.gone = true;
    b.changed();
    return true;
  }

  /** The drone flies a mission of another operation now: its route here is not what it flies. */
  otherMission(droneId: string): void {
    const b = this.bodies.get(droneId);
    if (!b) return;
    b.other = true;
    b.changed();
  }

  /**
   * Whether the drone is owed its climb to its return altitude – held back, or not reachable yet –
   * that is, has it to come: its way has that climb where it waits for it at the latest (see `way`).
   */
  owes(droneId: string, climb: boolean): void {
    const b = this.bodies.get(droneId);
    if (!b || b.owesClimb === climb) return;
    b.owesClimb = climb;
    b.changed();
  }

  /**
   * A drone moved up (or down) on the spot out of another's way goes back to where it was – `from`
   * (m above its take-off spot) – once that is clear: its place there, up (or down) to `to` where it
   * is moved, with how far the way of a drone holding there may reach (`HOLD_REACH_M`), is kept clear
   * by the others' commands too (see `blocker`). None flies on past it meanwhile: back, it has no one
   * ahead of it the plan does not have there. Null: it goes back no more.
   */
  keepPlace(droneId: string, span: { from: number; to: number } | null): void {
    const b = this.bodies.get(droneId);
    if (!b) return;
    const f = b.fix;
    b.place = span && f ? [{ a: atAlt(f.p, span.from), b: atAlt(f.p, span.to), r: HOLD_REACH_M }] : null;
  }

  /**
   * A command sent to a drone, and where it takes it (`goto`: the target of a reposition). Returns
   * what `answered` takes. One sent before it and not confirmed either still counts.
   */
  sent(droneId: string, kind: Maneuver, vol: readonly Capsule[], goto?: LatLon & { alt: number }, now = Date.now()): object | null {
    const b = this.bodies.get(droneId);
    if (!b) return null;
    const prev = b.sent;
    const f = b.fix;
    const place = goto ? this.xyz(goto, goto.alt) : null;
    b.sent = {
      kind,
      vol: [...(prev?.vol ?? []), ...vol],
      at: now,
      answeredAt: null,
      // Away from its hold (moved out of another's way), a release takes it back there first: taken once it flies its mission.
      pastSeq: kind === 'resume' && b.holds.includes(b.seq) && !this.awayFromHold(b) ? b.seq : null,
      goto: place,
      to: !f ? null : kind === 'land' ? 0 : kind === 'pause' || kind === 'hold' ? f.p.z : place && fromAbove(f.p, place) < SPOT_M ? place.z : null,
      prev,
    };
    b.changed();
    return b.sent;
  }

  /** The drone's answer to a command `sent` returned: taken (true), refused (false) or not known (null: no answer). */
  answered(droneId: string, token: object | null, ok: boolean | null, now = Date.now()): void {
    const b = this.bodies.get(droneId);
    if (!b || !token || b.sent !== token) return;
    if (ok === false) b.sent = b.sent.prev;
    else if (ok) b.sent.answeredAt = now;
    b.changed();
  }

  // =======================================================================================
  // Ways
  // =======================================================================================

  /**
   * The way along its route from where it is: to its next hold – past the one it is at (`past`) –
   * or to the end. Null when the mission it flies is not the operation's.
   */
  private routeAhead(b: Body, past: boolean): Ahead | null {
    const known = b.ahead[past ? 1 : 0];
    if (known !== undefined) return known;
    const r = this.routeAheadOf(b, past);
    b.ahead[past ? 1 : 0] = r;
    return r;
  }

  private routeAheadOf(b: Body, past: boolean): Ahead | null {
    const f = b.fix;
    if (!f || b.other || !b.route.length || b.total !== b.planTotal) return null;
    const seq = b.seq;
    const atHold = b.holds.includes(seq);
    const end = (past && atHold ? b.holds.find((h) => h > seq) : b.holds.find((h) => h >= seq)) ?? Infinity;
    const pts: P3[] = [f.p];
    const circles: Capsule[] = [];
    for (const rp of b.route) {
      if (rp.index < seq || rp.index > end || (rp.index === seq && (rp.foot || (past && atHold)))) continue;
      pts.push(rp.p);
      if (rp.r > 0) circles.push(point(rp.p, rp.r));
    }
    return { pts, circles, toHold: end !== Infinity };
  }

  /**
   * The line it flies on along its way (flying its mission or repositioning); null when it holds –
   * also at a hold of its mission (see `holding`: the way to the point it holds at is no way on;
   * still moving, it goes on as it moves) – or is flown otherwise.
   */
  private line(b: Body): P3[] | null {
    const f = b.fix;
    if (!f?.inAir) return null;
    if (f.mode === 'MISSION') return this.atHold(b) ? null : (this.routeAhead(b, false)?.pts ?? null);
    if (f.mode === 'GUIDED' && b.goto) return [f.p, b.goto];
    return null;
  }

  /** Its return home (RTL) from any of these points: up to 30 m (or as high as it is), on to home or a rally point, down. */
  private rtlFrom(b: Body, pts: readonly P3[]): Capsule[] {
    const out: Capsule[] = [];
    let top = 0;
    for (const s of pts) {
      const z = Math.max(RTL_ALT_M, s.z);
      top = Math.max(top, z);
      const up = atAlt(s, z);
      out.push({ a: s, b: up, r: SIDE_M });
      for (const d of b.dests) out.push({ a: up, b: atAlt(d, z), r: SIDE_M });
    }
    for (const d of b.dests) out.push({ a: atAlt(d, top), b: d, r: SIDE_M });
    return out;
  }

  /** Its way by what it said last, the first `trim` metres of what it flies on along left out (see `blocker`). */
  private baseWay(b: Body, trim = 0): Capsule[] {
    const f = b.fix;
    if (!f) return [];
    if (!f.inAir) return [point(atAlt(f.p, 0))];
    const brake = brakeM(f.speed);
    const goesOn = f.dir ? pathCapsules([f.p, add(f.p, times(f.dir, brake))], LINE_R) : [point(f.p, brake)];
    switch (f.mode) {
      case 'MISSION': {
        const r = this.routeAhead(b, false);
        if (r) return [...pathCapsules(trim > 0 ? splitPath(r.pts, trim).after : r.pts, LINE_R), ...r.circles];
        break;
      }
      case 'GUIDED':
        if (b.goto) return pathCapsules(trim > 0 ? splitPath([f.p, b.goto], trim).after : [f.p, b.goto], LINE_R);
        break;
      case 'HOLD':
        return [...pathCapsules(b.anchor ? [b.anchor, f.p] : [f.p], LINE_R), ...goesOn];
      case 'LAND':
        return wall(samples([f.dir ? [f.p, add(f.p, times(f.dir, brake))] : [f.p]]), 0);
      case 'RTL':
        return [...goesOn, ...this.rtlFrom(b, samples([f.dir ? [f.p, add(f.p, times(f.dir, brake))] : [f.p]]))];
    }
    // Flown by a pilot, or a mission not the operation's: around where it is.
    return [point(f.p, brake + 3)];
  }

  /**
   * Its whole way (see the top), the first `trim` metres of what it flies on along left out – in
   * whole metres, rounded down (see `TRIM_STEP_M`).
   */
  private way(b: Body, trim = 0): Capsule[] {
    trim = trim > 0 ? Math.floor(trim / TRIM_STEP_M) * TRIM_STEP_M : 0;
    const known = trim > 0 ? b.trimmed?.get(trim) : b.memo;
    if (known) return known;
    const w = this.baseWay(b, trim);
    if (b.sent) w.push(...b.sent.vol);
    const f = b.fix;
    if ((b.lost || b.quiet) && f?.inAir && LINK_FAILSAFE.has(f.mode)) {
      const from = f.mode === 'HOLD' && b.anchor ? [b.anchor, f.p] : f.mode === 'GUIDED' && b.goto ? [f.p, b.goto] : [f.p];
      w.push(...this.rtlFrom(b, samples([from])));
    }
    if (trim <= 0) b.memo = w;
    else (b.trimmed ??= new Map()).set(trim, w);
    return w;
  }

  /**
   * Its climb owed (see `owes`), where it waits for it at the latest – its next hold (flying on with
   * its mission), where it was sent (repositioning), where it holds, or anywhere it may stop, told to
   * stop – with the drift of a drone that stops next to it meanwhile; null when it owes none, or lands
   * by itself first (its mission ends). Flying on to where it climbs, its climb is counted as from
   * arriving there (`OWED_CLIMB_R`);
   * holding (see `holding` – in HOLD, where it was sent, or at a hold of its mission), as it would
   * be sent now: no wider than the climb it is then sent, or members holding near each other, each
   * owed its climb, would each wait for the others' (a climb's top a step above another's, 11 m
   * to its side, is within 10 m of the 5 m around that one's).
   */
  private owedClimb(b: Body): Capsule[] | null {
    if (b.owed !== undefined) return b.owed;
    const f = b.fix;
    let out: Capsule[] | null = null;
    if (b.owesClimb && f?.inAir && b.returnAlt !== null && b.sent && this.stopping(b.id)) {
      out = wall(samples(b.sent.vol.map((c) => [c.a, c.b])), b.returnAlt).map((c) => ({ ...c, r: c.r + REST_DRIFT_M }));
    } else if (b.owesClimb && f?.inAir && b.returnAlt !== null) {
      const held = this.holding(b.id);
      const r = !held && f.mode === 'MISSION' ? this.routeAhead(b, false) : null;
      const at = held ? null : r ? (r.toHold ? r.pts[r.pts.length - 1]! : null) : f.mode === 'GUIDED' && b.goto && p3Distance(f.p, b.goto) > 1 ? b.goto : null;
      if (at) out = [{ a: at, b: atAlt(at, b.returnAlt), r: OWED_CLIMB_R }];
      else if (!r) out = this.volumeOf(b, 'climb', null)?.all.map((c) => ({ ...c, r: c.r + REST_DRIFT_M })) ?? null;
    }
    b.owed = out;
    return out;
  }

  /**
   * How far along what it flies on a drone surely is `t` seconds from `now`, from where it said it
   * was: flying on along its way – its mission's route, or to where it was sent – it keeps most of
   * its speed until it nears the next point of it (0 for any other). Also one whose data link is
   * lost: a mission flight goes on without it; a command it may have taken counts whole (see `way`).
   */
  private surelyOn(b: Body, t: number, now: number): number {
    const f = b.fix;
    if (!f || f.low < 1) return 0;
    const l = this.line(b);
    if (!l || l.length < 2) return 0;
    const room = p3Distance(l[0]!, l[1]!) - slowsM(f.speed);
    return Math.max(0, Math.min(KEEPS * f.low * (Math.max(0, t) + Math.max(0, now - f.at) / 1000), room));
  }

  // =======================================================================================
  // Commands
  // =======================================================================================

  /**
   * Where a command sent now takes the drone (null: nothing is known of it). `timing`: how old what
   * it said is and its link's round trip – it flies on that long (and the sending) before it takes it.
   * `target`: where it is sent, when not where the plan has it – a climb to
   * another altitude than its return altitude, a reposition (`goto`).
   */
  volume(droneId: string, kind: Maneuver, timing: LinkTiming | null, target?: Target): Volume | null {
    const b = this.bodies.get(droneId);
    return b ? this.volumeOf(b, kind, timing, target) : null;
  }

  private volumeOf(b: Body, kind: Maneuver, timing: LinkTiming | null, target?: Target): Volume | null {
    const f = b.fix;
    if (!f) return null;
    const droneId = b.id;
    // Its speed when the command reaches it: a little more than now (up to its mission's), by the clock here.
    const own = Math.min(Math.max(f.speed, b.maxSpeed), f.speed + 2);
    const pace = f.speed >= 1 ? f.up / f.speed : 1;
    const speed = Math.max(f.up, own * pace, 0.5);
    const age = (timing?.ageMs ?? 0) / 1000;
    /** By when the command reaches it (s from now). */
    const latS = reachS(timing);
    const brake = brakeM(own);
    const ahead = (f.inAir ? this.line(b) : null) ?? [f.p];
    const { before: P, after } = splitPath(ahead, speed * (age + latS) + SIDE_M);
    const L = P[P.length - 1]!;
    const dir = (P.length > 1 ? unit(sub(L, P[P.length - 2]!)) : null) ?? f.dir;
    // Near the end of its way – its next hold, or where it was sent – it has slowed down for that: told to stop, it gets hardly past it.
    const goesOn = ahead.length > 1 ? Math.min(brake, pathLength(after) + REST_DRIFT_M) : brake;
    const E1 = dir ? [L, add(L, times(dir, goesOn))] : null;
    const E2 = splitPath(after, goesOn).before;
    const lenP = pathLength(P);
    const fixed: Capsule[] = [];
    if (f.mode === 'HOLD' && b.anchor) fixed.push(...pathCapsules([b.anchor, f.p], LINE_R));
    if (!dir) fixed.push(point(L, brake));
    const stretch = (arc: number): P3[][] => {
      const out = [splitPath(P, arc).before];
      if (arc > lenP) {
        if (E1) out.push(splitPath(E1, arc - lenP).before);
        if (E2.length > 1) out.push(splitPath(E2, arc - lenP).before);
      }
      return out;
    };
    const length = lenP + goesOn;
    // A release goes on past the hold it is at – one away from it (moved out of another's way) goes back to it first.
    const route = kind === 'resume' || kind === 'start' ? this.routeAhead(b, kind === 'resume' && !this.awayFromHold(b)) : null;
    const climbTo = target?.alt ?? b.returnAlt ?? f.p.z;
    const to = target?.to ? this.xyz(target.to, target.to.alt) : null;
    // Where it stops first (see `stop` below), then what the command does from there.
    const build = (arc: number): Capsule[] => {
      const ls = stretch(Math.min(arc, length));
      const caps = [...fixed, ...ls.flatMap((l) => pathCapsules(l, LINE_R))];
      switch (kind) {
        case 'climb':
          return [...caps, ...wall(samples(ls), climbTo)];
        case 'land':
          return [...caps, ...wall(samples(ls), 0)];
        case 'home':
          return b.home ? [...caps, ...fan(samples(ls), atAlt(b.home, b.returnAlt ?? f.p.z))] : caps;
        case 'goto':
          return to ? [...caps, ...fan(samples(ls), to)] : [...caps, point(L, brake + 3)];
        case 'rtl':
          return [...caps, ...this.rtlFrom(b, samples(ls))];
        case 'resume':
        case 'start':
          return route ? [...caps, ...pathCapsules(route.pts, LINE_R), ...route.circles] : caps;
        default:
          return caps;
      }
    };
    const all = build(length);
    const stop = [...fixed, ...stretch(length).flatMap((l) => pathCapsules(l, LINE_R))];
    const then = all.slice(stop.length);
    // Where it holds once it is done (see `Volume.rest`).
    const rest = ((): Capsule[] => {
      switch (kind) {
        case 'climb':
          return samples(stretch(length)).map((p) => point(atAlt(p, climbTo), SIDE_M));
        case 'land':
        case 'rtl':
          return [];
        case 'home':
          return b.home ? [point(atAlt(b.home, b.returnAlt ?? f.p.z), SIDE_M)] : all;
        case 'goto':
          return to ? [point(to, SIDE_M)] : all;
        case 'resume':
        case 'start':
          return route ? (route.toHold ? [point(route.pts[route.pts.length - 1]!), ...route.circles] : []) : all;
        default:
          return all;
      }
    })();
    const timed = kind !== 'resume' && kind !== 'start';
    // Stopped by the time the command has reached it and it has braked (slowing down evenly, as fast as `brakeM` has it).
    const time = latS + (2 * brake) / (Math.max(own, 0.5) * pace);
    return { droneId, kind, all, stop, then, upTo: timed ? build : null, length, speed, time, age, rest, target };
  }

  /** At its hold (the item it is at): where it is from it, horizontally (beyond its loiter circle) and vertically (m) – null when it is at none. */
  private offHold(b: Body): { h: number; v: number } | null {
    const f = b.fix;
    if (!f || !b.holds.includes(b.seq)) return null;
    const at = this.holdPoint(b, b.seq);
    return at ? { h: Math.max(0, fromAbove(at.p, f.p) - at.r), v: Math.abs(at.p.z - f.p.z) } : null;
  }

  /** At its hold (the item it is at), but away from it: on its way there – or moved up or down out of another's way (see `freeAltitude`). */
  private awayFromHold(b: Body): boolean {
    const o = this.offHold(b);
    return !!o && (o.h > 3 || o.v > 2);
  }

  /** At its hold (the item it is at), and there: within 3 m of it and 2 m of its altitude. */
  private atHold(b: Body): boolean {
    return !!this.offHold(b) && !this.awayFromHold(b);
  }

  /**
   * Whether the drone holds where it is, with no command on its way to it: in HOLD, repositioned
   * and there, or at a hold of its mission.
   */
  holding(droneId: string): boolean {
    const b = this.bodies.get(droneId);
    const f = b?.fix;
    if (!b || !f?.inAir || b.sent) return false;
    if (f.mode === 'HOLD') return true;
    if (f.mode === 'GUIDED') return !b.goto || p3Distance(f.p, b.goto) < 1.5;
    return f.mode === 'MISSION' && this.atHold(b);
  }

  /** Whether the drone flies on along its way: its mission's route to its next hold (or the end), or to where it was sent. */
  fliesOn(droneId: string): boolean {
    const b = this.bodies.get(droneId);
    return !!b && !!this.line(b) && !this.holding(droneId);
  }

  /** Whether a command that stops the drone where it is (a pause, a hold) is on its way to it – not confirmed yet. */
  stopping(droneId: string): boolean {
    const kind = this.bodies.get(droneId)?.sent?.kind;
    return kind === 'pause' || kind === 'hold';
  }

  /**
   * The first drone (its name) whose way the volume comes within `SWARM_MIN_SEPARATION_M` of, of
   * those `among` takes in (the volume's own drone never; one on the ground with nothing sent to it
   * neither, nor one left out) – null when it is clear of every one. Checked in steps of the time
   * the drone takes along its stretch: in each, it is no further on than it gets at its speed by the
   * step's end, a drone flying on along its way no less far on than it surely gets by the step's
   * start; after that, all of the volume against what is left of their ways. Where the volume leaves
   * the drone (`Volume.rest`) is also kept that far from the climbs owed (see `owedClimb`), and all of
   * it from where a drone moved out of another's way goes back to (see `keepPlace`). Two on the spot
   * are judged by their columns instead (see `besideColumn`). A drone holding where it is is not held
   * back by another holding where it is that it takes no nearer to than it already is (see
   * `besideHeld`), nor one that stops by one that flies off from it (see `fliesOff`).
   */
  blocker(vol: Volume, among?: (droneId: string) => boolean, now = Date.now()): string | null {
    return this.blocking(vol, among, now)?.name ?? null;
  }

  /** The first drone in the way of the volume (see `blocker`): its id and name. */
  blockerOf(vol: Volume, among?: (droneId: string) => boolean, now = Date.now()): { id: string; name: string } | null {
    const b = this.blocking(vol, among, now);
    return b ? { id: b.id, name: b.name } : null;
  }

  private blocking(vol: Volume, among: ((droneId: string) => boolean) | undefined, now: number): Body | null {
    // The volume as far as it gets by the end of each step: the same against every drone.
    const steps: Capsule[][] = [];
    const upTo = (k: number): Capsule[] =>
      (steps[k] ??= k < TIME_STEPS && vol.upTo ? vol.upTo(Math.min(vol.length, vol.speed * (vol.age + ((k + 1) * vol.time) / TIME_STEPS))) : vol.all);
    // Holding where it is: the lines of where it stops (see `besideHeld`).
    const self = this.bodies.get(vol.droneId);
    const here = self && this.holding(vol.droneId) ? vol.stop.map((c) => ({ ...c, r: 0 })) : null;
    // Told to go up or down on the spot: to this height.
    const to = self ? this.upOrDown(self, vol) : null;
    next: for (const [id, b] of this.bodies) {
      if (id === vol.droneId || b.gone || !b.fix || !(among?.(id) ?? true)) continue;
      const beside = self && to !== null ? this.besideColumn(self, vol, to, b) : null;
      if (beside === true) continue;
      if (beside === false) return b;
      if (b.place && b.fix.inAir && capsulesDistance(vol.all, b.place, SWARM_MIN_SEPARATION_M) < SWARM_MIN_SEPARATION_M) return b;
      if (vol.rest.length) {
        const owed = this.owedClimb(b);
        if (owed && capsulesDistance(vol.rest, owed, SWARM_MIN_SEPARATION_M) < SWARM_MIN_SEPARATION_M) return b;
      }
      if (!b.fix.inAir && !b.sent) continue;
      // Clear of all of its way: clear at every moment.
      if (capsulesDistance(vol.all, this.way(b), SWARM_MIN_SEPARATION_M) >= SWARM_MIN_SEPARATION_M) continue;
      if (here && self && this.besideHeld(b, self, vol.then, here)) continue;
      if (!vol.upTo || this.surelyOn(b, vol.time, now) <= 0) return b;
      for (let k = 0; k <= TIME_STEPS; k++) {
        if (capsulesDistance(upTo(k), this.way(b, this.surelyOn(b, (k * vol.time) / TIME_STEPS, now)), SWARM_MIN_SEPARATION_M) >= SWARM_MIN_SEPARATION_M) continue;
        if (self && this.fliesOff(b, self, vol, now)) continue next;
        return b;
      }
    }
    return null;
  }

  /**
   * A drone on the spot: heard from, all it does from what it last said – and by the commands on their
   * way to it – is to hold where it is, or go up or down there. Null for any other: still moving over
   * ground, not stopped for good yet (`Body.anchor`), on its way elsewhere, or its link lost (its own
   * failsafe may fly it home).
   */
  private column(b: Body): Column | null {
    const f = b.fix;
    if (!f?.inAir || b.lost || b.quiet || f.level >= SPOT_MS) return null;
    let lo = f.p.z;
    let hi = f.p.z;
    const goes = (z: number): void => {
      lo = Math.min(lo, z);
      hi = Math.max(hi, z);
    };
    if (f.mode === 'LAND') goes(0);
    else if (f.mode === 'GUIDED') {
      if (!b.goto || fromAbove(f.p, b.goto) >= SPOT_M) return null;
      goes(b.goto.z);
    } else if (f.mode === 'MISSION') {
      const at = this.atHold(b) ? this.holdPoint(b, b.seq) : null;
      if (!at || at.r > 0 || fromAbove(f.p, at.p) >= SPOT_M) return null;
      goes(at.p.z);
    } else if (f.mode !== 'HOLD' || b.anchor) return null;
    for (let s = b.sent; s; s = s.prev) {
      if (s.to === null) return null;
      goes(s.to);
    }
    return { p: f.p, lo, hi };
  }

  /**
   * The height the command takes the drone to on the spot – null when it takes it elsewhere, or only
   * stops it: a climb, a landing, a reposition straight up or down, or back to the hold of its mission
   * it was moved up or down from (see `freeAltitude`).
   */
  private upOrDown(b: Body, vol: Volume): number | null {
    const f = b.fix;
    if (!f) return null;
    switch (vol.kind) {
      case 'climb':
        return vol.target?.alt ?? b.returnAlt ?? f.p.z;
      case 'land':
        return 0;
      case 'goto': {
        const to = vol.target?.to ? this.xyz(vol.target.to, vol.target.to.alt) : null;
        return to && fromAbove(f.p, to) < SPOT_M ? to.z : null;
      }
      case 'resume': {
        const at = this.awayFromHold(b) ? this.holdPoint(b, b.seq) : null;
        return at && at.r <= 0 && fromAbove(f.p, at.p) < SPOT_M ? at.p.z : null;
      }
      default:
        return null;
    }
  }

  /** The point of its route at a hold (the item `index`). */
  private holdPoint(b: Body, index: number): RoutePoint | null {
    return b.route.find((rp) => rp.index === index && !rp.foot) ?? null;
  }

  /**
   * How near the plan has two drones hold: at the hold either is at, or flies on to, each at its own
   * of the same number (m) – Infinity with none ahead.
   */
  private plannedApart(a: Body, b: Body): number {
    let d = Infinity;
    for (const x of [a, b]) {
      const k = x.holds.findIndex((h) => h >= x.seq);
      const p = k >= 0 && a.holds[k] !== undefined ? this.holdPoint(a, a.holds[k]) : null;
      const q = k >= 0 && b.holds[k] !== undefined ? this.holdPoint(b, b.holds[k]) : null;
      if (p && q) d = Math.min(d, p3Distance(p.p, q.p));
    }
    return d;
  }

  /**
   * Whether a drone on the spot (`self`), told to go up or down there to height `to`, keeps clear of `b`
   * – null when either is not on the spot (see `column`). Both in columns of air, the nearest they get
   * is told by those and the heights each goes between: at least `SWARM_MIN_SEPARATION_M`, or as far
   * as the plan has the two (`plannedApart`; on the way home, at their return altitudes) where that is
   * nearer – to `SEEMS_M` – or, both holding, no nearer than they hold now. Where the drone holds then,
   * it is also to leave `b` a clear way to its climb owed (see `owes`), and back to where it was moved
   * from (see `keepPlace`) – to half of `SEEMS_M` only: how far apart the two seem changes by a little
   * until `b` goes, and the drone stays where it holds then. Else it waits for `b` to go first.
   *
   * Still on its way to the point it holds at (see `holdsOnAt`), and nearer to `b` than there, it waits
   * until it is there.
   */
  private besideColumn(self: Body, vol: Volume, to: number, b: Body): boolean | null {
    const s = this.column(self);
    const o = s && this.column(b);
    if (!s || !o) return null;
    // `b` goes on to the point it holds at, the drone told to go up or down goes from where it is.
    const its = this.holdsOnAt(b)?.[0]?.a ?? o.p;
    const from = (p: P3): number => Math.min(fromAbove(p, o.p), fromAbove(p, its));
    const apart = from(s.p);
    const at = this.holdsOnAt(self)?.[0]?.a;
    if (at && apart < Math.min(SWARM_MIN_SEPARATION_M, from(at)) - SIDE_M) return false;
    const planned = this.plannedApart(self, b);
    const homeward = self.returnAlt !== null && b.returnAlt !== null ? Math.min(planned, Math.hypot(apart, self.returnAlt - b.returnAlt)) : planned;
    /** The nearest two get beside each other, one between the heights `z` and `z2`, the other between `lo` and `hi`. */
    const nearest = (z: number, z2: number, lo: number, hi: number): number => Math.hypot(apart, heightGap(Math.min(z, z2), Math.max(z, z2), lo, hi));
    // Moved up or down past `b` out of another's way, it comes back past it as near – to the little the two may have moved since.
    const above = s.p.z - o.p.z;
    const backPast = vol.kind !== 'land' && vol.target?.alt === undefined && Math.abs(above) > SEEMS_M && above * (to - (b.owesClimb && b.returnAlt !== null ? b.returnAlt : o.p.z)) < 0;
    const least = asNearAs(vol.kind === 'climb' && vol.target?.alt === undefined ? homeward : planned) - (backPast ? SIDE_M : 0);
    if (nearest(Math.min(s.lo, to), Math.max(s.hi, to), o.lo, o.hi) < least) {
      if (!this.holding(self.id) || !this.holding(b.id)) return false;
      if (nearest(s.p.z, to, o.lo, o.hi) < nearest(s.p.z, s.p.z, o.lo, o.hi) - SIDE_M) return false;
    }
    // Landed, it is in no one's way.
    if (vol.kind === 'land') return true;
    /**
     * Whether the drone lets `b` go first, which has yet to go to height `z`: holding at `to`, it would
     * be nearer than `atLeast` to `b`'s way there – nearer than its own way takes it to `b`, gone first.
     * (Where the two pass each other's height whichever goes first, neither waits for the other.) Moved
     * out of another's way (`target`) it is not to stop there at all, unless `b` is as near to that now.
     */
    const lets = (z: number, atLeast: number): boolean => {
      const its = nearest(o.p.z, z, to, to);
      const instead = vol.target?.alt === undefined ? nearest(s.p.z, to, z, z) : nearest(o.p.z, o.p.z, to, to);
      return its < Math.min(atLeast + SIDE_M, instead - SIDE_M);
    };
    if (b.owesClimb && b.returnAlt !== null && lets(b.returnAlt, asNearAs(homeward))) return false;
    const back = b.place?.[0]?.a.z;
    return back === undefined || !lets(back, asNearAs(planned));
  }

  /**
   * Whether `b`, flying on along its way, flies off from a drone (`self`) that flies on along its own and
   * is told to stop by the command: by what the two do now (`Fix.pace`), it is no nearer to `b` at any
   * moment – `SWARM_MIN_SEPARATION_M` counted, and to `SEEMS_M` – than flying on would take it, and what
   * is left of `b`'s way once it has flown on past, with where a command on its way to it takes it, is
   * as far from all of the command as of any (it does not come by there later). How fast `b` may be at
   * least does not matter here: should it slow down or stop, flying on behind it is the nearer of the two.
   * Heard from a while ago (`PACE_KNOWN_MS`) – its data link lost, say – `b` may as well be behind the
   * drone by now: no longer known to fly off from it.
   */
  private fliesOff(b: Body, self: Body, vol: Volume, now: number): boolean {
    const f = self.fix;
    const g = b.fix;
    const mine = this.line(self);
    const its = this.line(b);
    if (!f || !g || !mine || !its || its.length < 2 || !vol.upTo || f.low < 1 || now - g.at > PACE_KNOWN_MS) return false;
    const [from, on] = [its[0]!, its[1]!];
    const leg = p3Distance(from, on);
    // How far along its leg `b` is `t` seconds from now – as far as it keeps its speed on it – and where that is.
    const room = Math.max(0, leg - slowsM(g.speed));
    const arcAt = (t: number): number => Math.min(room, g.pace * (Math.max(0, now - g.at) / 1000 + t));
    const place = (arc: number): P3 => p3Lerp(from, on, leg > 0 ? arc / leg : 0);
    // How far along its own way the drone is by then, flying on.
    const flown = (t: number): number => f.pace * (vol.age + t);
    // By `vol.time` the drone has stopped; by `past`, `b` has flown on past where it did.
    const past = Math.min(room, arcAt(vol.time) + SWARM_MIN_SEPARATION_M);
    if (capsulesDistance(vol.all, this.way(b, past), SWARM_MIN_SEPARATION_M) < SWARM_MIN_SEPARATION_M) return false;
    for (let k = 0; k <= TIME_STEPS; k++) {
      const t = (k * vol.time) / TIME_STEPS;
      const there = place(arcAt(t));
      const least = asNearAs(p3Distance(splitPath(mine, flown(t)).before.at(-1)!, there));
      const told = k < TIME_STEPS ? vol.upTo(Math.min(vol.length, flown(t))) : vol.all;
      if (capsulesDistance(told, [{ a: there, b: place(past), r: LINE_R }], least) < least) return false;
    }
    return true;
  }

  /**
   * Whether the command of a drone holding where it is (`then`: what it does from where it stops,
   * `here`: the lines of where it stops) is not held back by `b`, which it comes within
   * `SWARM_MIN_SEPARATION_M` of: `b` holds where it is as well, heard from (its data-link failsafe
   * flies it nowhere), and the command takes the drone no nearer to `b`'s way than the lines of
   * where it stops are – landing or climbing on the spot, flying off away from it – to the half
   * metre of a wall's width; those lines clear of that way by more than that. Holding on would keep
   * the two no further apart, and each would wait for the other for ever (both told to land, or to
   * climb to their return altitudes – see `SwarmService.defer`): once one has its command, the other
   * waits for it as for any drone on its way.
   *
   * At a hold of its mission, or where it was sent, the drone (`self`) holds on there, not where it
   * is now: stopped where it is – and, still moving, as far as that carries it on (arriving there,
   * it may be past it, towards `b`) – it is to be no nearer to `b`'s way than that point, to the same
   * half metre. (A pause taken there would keep it where it is: nearer than it holds.)
   */
  private besideHeld(b: Body, self: Body, then: readonly Capsule[], here: readonly Capsule[]): boolean {
    if (b.lost || b.quiet || !this.holding(b.id)) return false;
    const w = this.way(b);
    const d = capsulesDistance(here, w) - SIDE_M - 0.01;
    if (!(d > 0 && capsulesDistance(then, w, d) >= d)) return false;
    const at = this.holdsOnAt(self);
    const f = self.fix;
    if (!at || !f) return true;
    const e = capsulesDistance(at, w) - SIDE_M - 0.01;
    const now = f.dir ? pathCapsules([f.p, add(f.p, times(f.dir, brakeM(f.speed)))], LINE_R) : [point(f.p)];
    return capsulesDistance(now, w, e) >= e;
  }

  /**
   * Where a drone holding (see `holding`) holds on to when that is not where it is: the hold of its
   * mission it is at (its loiter circle), or where it was sent – null in HOLD (it holds where it is).
   */
  private holdsOnAt(b: Body): Capsule[] | null {
    const f = b.fix;
    if (f?.mode === 'MISSION') {
      const at = this.holdPoint(b, b.seq);
      return at ? [point(at.p, at.r)] : null;
    }
    if (f?.mode === 'GUIDED' && b.goto) return [point(b.goto)];
    return null;
  }

  /**
   * Whether the drone, flying on along its way, is better stopped now than a little later (`DEFER_S`): by
   * what they do now (see `course`), stopped later it comes nearer – within `SWARM_MIN_SEPARATION_M` –
   * to another (of those `among` takes in) that does not fly on as planned itself: one ahead of it that
   * holds, lands or is told to stop – or, as near either way, it comes that near sooner (one that flies
   * towards it: stopped, there is more time to move it out of the way). Returns the (name of the) one it
   * would come nearest to then – null when flying on is no worse, or it does not fly on along a way.
   */
  nearerOnward(droneId: string, timing: LinkTiming | null, among?: (droneId: string) => boolean, now = Date.now()): string | null {
    const b = this.bodies.get(droneId);
    if (!b?.fix?.inAir || !this.line(b)) return null;
    const [soon, later] = [this.course(b, now, reachS(timing)), this.course(b, now, reachS(timing) + DEFER_S)];
    let nearer: { name: string; d: number } | null = null;
    for (const [id, o] of this.bodies) {
      if (id === droneId || o.gone || !o.fix || !(among?.(id) ?? true) || (!o.fix.inAir && !o.sent)) continue;
      const told = !!o.sent && STOPS.has(o.sent.kind);
      if (o.fix.mode === 'MISSION' && !told && this.routeAhead(o, false)) continue;
      const its = this.course(o, now, told ? (o.sent!.at - now) / 1000 + SEND_S : o.fix.mode === 'HOLD' || o.fix.mode === 'LAND' ? (o.fix.at - now) / 1000 : Infinity);
      const [now1, then] = [approach(soon, its), approach(later, its)];
      const d = Math.min(now1.d, SWARM_MIN_SEPARATION_M);
      const sooner = now1.d < SWARM_MIN_SEPARATION_M && then.d < d + NEARER_M && then.t < now1.t - 2 * COURSE_STEP_S;
      if ((then.d < d - NEARER_M || sooner) && (!nearer || then.d < nearer.d)) nearer = { name: o.name, d: then.d };
    }
    return nearer?.name ?? null;
  }

  /**
   * Where a drone is `t` seconds from `now` by what it does now: on along its way – to the end of it – or
   * as it moves, as fast as it got on (`Fix.pace`), until it is stopped at `stopS` (s from `now`); braking
   * then, and at rest.
   */
  private course(b: Body, now: number, stopS: number): (t: number) => P3 {
    const f = b.fix!;
    const line = this.line(b);
    const age = Math.max(0, now - f.at) / 1000;
    const brake = brakeM(f.speed);
    const slowS = (2 * brake) / Math.max(f.pace, 1);
    return (t) => {
      // Slowing down evenly from `stopS` on.
      const left = 1 - Math.min(1, Math.max(0, t - stopS) / slowS);
      const arc = f.pace * Math.max(0, age + Math.min(t, stopS)) + (t > stopS ? brake * (1 - left * left) : 0);
      return line ? splitPath(line, arc).before.at(-1)! : f.dir ? add(f.p, times(f.dir, arc)) : f.p;
    };
  }

  /**
   * The drones, of those `among` takes in, whose way comes within `SWARM_MIN_SEPARATION_M` of the
   * drone's (where it holds) – none on the ground with nothing sent to it, none left out. Of one
   * flying on along its way, what is left of it: not what it has surely flown by now (see `surelyOn`
   * – also one not heard from for a while flies on with its mission).
   */
  threats(droneId: string, among: (droneId: string) => boolean, now = Date.now()): { id: string; name: string }[] {
    const b = this.bodies.get(droneId);
    if (!b?.fix?.inAir) return [];
    const mine = this.way(b);
    const out: { id: string; name: string }[] = [];
    for (const [id, o] of this.bodies) {
      if (id === droneId || o.gone || !o.fix || !among(id) || (!o.fix.inAir && !o.sent)) continue;
      if (capsulesDistance(mine, this.wayOn(o, now), SWARM_MIN_SEPARATION_M) < SWARM_MIN_SEPARATION_M) out.push({ id, name: o.name });
    }
    return out;
  }

  /** What is left of its way: not what it has surely flown by now (see `surelyOn`). */
  private wayOn(b: Body, now: number): Capsule[] {
    return this.way(b, this.surelyOn(b, 0, now));
  }

  /**
   * Whether the drone has yet to come by where the other one is: its way on along its route, to its
   * next hold, comes within `SWARM_MIN_SEPARATION_M` of it – holding there, as far as its way may
   * reach; moved out of another's way, all of where it goes back to (see `keepPlace`).
   */
  comesBy(droneId: string, otherId: string, now = Date.now()): boolean {
    const b = this.bodies.get(droneId);
    const there = this.placeOf(otherId);
    const r = b?.fix?.inAir && there ? this.routeAhead(b, false) : null;
    if (!r || r.pts.length < 2) return false;
    // Not what it has surely flown by now (see `threats`).
    const trim = this.surelyOn(b!, 0, now);
    const pts = trim > 0 ? splitPath(r.pts, trim).after : r.pts;
    return pts.length > 1 && capsulesDistance([...pathCapsules(pts, LINE_R), ...r.circles], there!, SWARM_MIN_SEPARATION_M) < SWARM_MIN_SEPARATION_M;
  }

  /**
   * Whether the drone has yet to come by where the other one is (see `comesBy`) and can still stop
   * short of it, told to now: a pause sent now leaves it at least `SWARM_MIN_SEPARATION_M` from there.
   */
  staysBehind(droneId: string, otherId: string, timing: LinkTiming | null, now = Date.now()): boolean {
    if (!this.comesBy(droneId, otherId, now)) return false;
    const stop = this.volume(droneId, 'pause', timing);
    return !!stop && capsulesDistance(stop.all, this.placeOf(otherId)!, SWARM_MIN_SEPARATION_M) >= SWARM_MIN_SEPARATION_M;
  }

  /** Where the drone holds, as far as its way may reach there – moved out of another's way, all of where it goes back to (see `keepPlace`). */
  private placeOf(droneId: string): Capsule[] | null {
    const o = this.bodies.get(droneId);
    const f = o?.fix;
    if (!o || !f?.inAir) return null;
    return o.place ?? [point(f.p, HOLD_REACH_M)];
  }

  /**
   * A height (m above its take-off spot) the drone, holding, can be moved to on the spot out of the
   * ways of `threatIds`: at least `SWARM_MIN_SEPARATION_M` from each, and how far the way of a drone
   * holding there may reach (`HOLD_REACH_M`: once there it is not moved again by its own wobble); no
   * nearer to any of them on its way there than it is now; and its climb (or descent)
   * there clear of every other drone `among` takes in (see `blocker`). Tried a metre apart, up to
   * `max` first – then down to `min`; a climb held back by another drone, the next height whose
   * climb is checked is twice as far on as the last (a climb that comes too near another drone's way
   * comes as near on its way to any height beyond): a few climbs checked, not one a metre. Null when
   * there is none.
   */
  freeAltitude(
    droneId: string,
    threatIds: readonly string[],
    timing: LinkTiming | null,
    range: { min: number; max: number },
    among?: (droneId: string) => boolean,
    now = Date.now(),
  ): number | null {
    const b = this.bodies.get(droneId);
    const f = b?.fix;
    if (!b || !f?.inAir) return null;
    const ways = threatIds.flatMap((id) => {
      const o = this.bodies.get(id);
      return o && !o.gone && o.fix ? [this.wayOn(o, now)] : [];
    });
    if (!ways.length) return null;
    const from = (z: number) => ways.map((w) => capsulesDistance([point(atAlt(f.p, z))], w));
    const d0 = from(f.p.z);
    const others = (id: string) => !threatIds.includes(id) && (among?.(id) ?? true);
    const scan = (dir: 1 | -1): number | null => {
      const first = dir > 0 ? Math.ceil(f.p.z + ALT_STEP_M) : Math.floor(f.p.z - ALT_STEP_M);
      // The last height of the range tried (a whole number of metres, as the ones before it).
      const last = dir > 0 ? Math.floor(range.max) : Math.ceil(range.min);
      // The next height whose climb is checked, and how much further on the one after a held-back one is.
      let next = first;
      let gap = ALT_STEP_M;
      for (let z = first; (last - z) * dir >= 0; z += dir * ALT_STEP_M) {
        const d = from(z);
        // Nearer to one of them on the way there: no further this way.
        if (d.some((x, i) => x < d0[i]! - 0.5)) return null;
        if (d.some((x) => x < SWARM_MIN_SEPARATION_M + HOLD_REACH_M)) continue;
        if ((z - next) * dir < 0) continue;
        const vol = this.volumeOf(b, 'climb', timing, { alt: z });
        if (vol && !this.blocking(vol, others, now)) return z;
        // Held back: further on – the last height of the range is checked too.
        next = z === last ? z + dir : dir > 0 ? Math.min(z + gap, last) : Math.max(z - gap, last);
        gap *= 2;
      }
      return null;
    };
    return scan(1) ?? scan(-1);
  }

  /** The closest a volume comes to the drone's way (m) – for tests. */
  distanceTo(vol: Volume, droneId: string): number {
    const b = this.bodies.get(droneId);
    return b ? capsulesDistance(vol.all, this.way(b)) : Infinity;
  }
}
