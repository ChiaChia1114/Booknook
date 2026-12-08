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
 * that command takes it. One whose data link is lost has the way of what it said last: flying its
 * mission it flies on to its next hold (its data-link failsafe leaves a mission flight alone); held
 * or repositioning, the way home of its data-link failsafe is added. One owed its climb (see
 * `owes`) also has that climb where it waits for it at the latest – at its next hold, where it was
 * sent, or where it holds: no other drone stops where it would keep that climb from being clear.
 *
 * Where a command takes a drone (`volume`): on along its way until the command reaches it (how old
 * what it said is, the link's round trip and the sending), then its stop – its speed carries it a
 * little further – and what the command does from there: a pause holds there, a climb goes up to
 * its return altitude over that stretch, a landing down below it, a return home (RTL) up, home and
 * down, a release on along its route to the hold after the one it is at.
 *
 * The check is in time (`blocker`): while the drone gets along its stretch – no faster than it
 * flies – a drone flying on along its way is no nearer than it surely gets to by then (most of its
 * speed until it nears the next point of its way, counted from when it said where it was), so a
 * drone flying away from where another stops does not hold it back; what another may do in the
 * rest of its way counts whole. Positions are metres in a local projection, heights above each
 * drone's take-off spot. Ways are the lines the drones fly along – walls and fans (a climb, a
 * landing, a way home from any point of a stretch) are lines a metre apart with half a metre to
 * either side – so what is kept is the distance between the lines the drones fly.
 */
import { LocalProjection, SWARM_MIN_SEPARATION_M, capsulesDistance, p3Distance, p3Lerp, pathCapsules, pathLength, splitPath } from '@athena-sky/shared';
import type { Capsule, LatLon, MissionPlan, P3, Telemetry } from '@athena-sky/shared';

/** What the operation tells a drone to do. */
export type Maneuver = 'start' | 'pause' | 'hold' | 'resume' | 'climb' | 'home' | 'land' | 'rtl';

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
  land: ['LAND'],
  rtl: ['RTL', 'LAND'],
};
/** Kinds of command that stop a drone where it is, or take it off its way on. */
const STOPS = new Set<Maneuver>(['pause', 'hold', 'climb', 'home', 'land', 'rtl']);
/** Modes in which a drone whose data link is lost returns home by itself (its data-link failsafe). */
const LINK_FAILSAFE = new Set(['HOLD', 'GUIDED', 'POSCTL']);
/** A drone not in the mode a command sets this long after it was sent did not take it (ms). */
const NOT_TAKEN_MS = 5000;
/** Of its speed, what a drone flying on its way surely keeps until it nears the next point of it. */
const KEEPS = 0.85;
/** Steps the time a drone takes to stop is checked in (see `blocker`). */
const TIME_STEPS = 24;
/** Recent positions a drone's speed over ground is measured from (ms). */
const SPEED_WINDOW_MS = 1000;
/** How much longer a drone may fly on before a command held back is tried again (s; see `nearerOnward`). */
const DEFER_S = 1;

/** How far a drone at a speed (m/s) goes on when it is told to stop (m). */
const brakeM = (speed: number): number => speed + 1;
/** How far before a point of its way a drone at a speed starts to slow down for it (m). */
const slowsM = (speed: number): number => 1.7 * speed + 2;
/**
 * Around where a drone owed its climb waits for it (m; see `owes`): what its climb from a hover
 * there takes (`volume`: braking from the 2 m/s it is counted at, the half-width of the climb's
 * lines) and the drift of a drone that stops next to it meanwhile – that drone's way once it holds.
 */
const OWED_CLIMB_R = brakeM(2) + SIDE_M + 1.5;

const add = (p: P3, q: P3): P3 => ({ x: p.x + q.x, y: p.y + q.y, z: p.z + q.z });
const sub = (p: P3, q: P3): P3 => ({ x: p.x - q.x, y: p.y - q.y, z: p.z - q.z });
const times = (p: P3, k: number): P3 => ({ x: p.x * k, y: p.y * k, z: p.z * k });
const unit = (p: P3): P3 | null => {
  const n = Math.hypot(p.x, p.y, p.z);
  return n > 1e-9 ? times(p, 1 / n) : null;
};
const atAlt = (p: P3, z: number): P3 => ({ x: p.x, y: p.y, z });
const point = (p: P3, r = LINE_R): Capsule => ({ a: p, b: p, r });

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
  /** Which way it moves (unit), null when it hardly does. */
  dir: P3 | null;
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
  /** The command before it, not confirmed either (its volume is in this one's): back when this one is refused. */
  prev: Sent | null;
}

class Body {
  fix: Fix | null = null;
  recent: { p: P3; t: number }[] = [];
  /** Where it was before it switched to HOLD: it holds between there and its first fix in HOLD. */
  anchor: P3 | null = null;
  seq = 0;
  total: number;
  lost = false;
  /** It flies a mission of another operation now (see `otherMission`). */
  other = false;
  /** It is owed its climb (see `SwarmWays.owes`). */
  owesClimb = false;
  goto: P3 | null = null;
  sent: Sent | null = null;
  /** Its way (`SwarmWays.way`) and its route ahead (`routeAhead`: to its next hold, past the one it is at) by what is known of it now. */
  memo: Capsule[] | null = null;
  ahead: [Ahead | null | undefined, Ahead | null | undefined] = [undefined, undefined];
  constructor(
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
    this.ahead = [undefined, undefined];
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
  /** Length of its stretch (m), how fast it gets along it at most (m/s, by the clock here) and by when it has surely stopped (s from now). */
  readonly length: number;
  readonly speed: number;
  readonly time: number;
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
    this.bodies.set(droneId, new Body(name, this.routeOf(plan, home, dests), holds, plan.items.length, maxSpeed, dests, home, returnAltM));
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
      }
      if (moved > 0.3) dir = unit(sub(p, first.p));
    }
    if (!dir && t.groundSpeed > 0.5) {
      const h = (t.heading * Math.PI) / 180;
      dir = unit({ x: Math.sin(h) * t.groundSpeed, y: Math.cos(h) * t.groundSpeed, z: t.climbRate });
    }
    if (t.mode !== 'HOLD') b.anchor = null;
    else if (prev && prev.mode !== 'HOLD') b.anchor = prev.p;
    b.fix = { p, at: Math.min(made, now), t: t.t, mode: t.mode, inAir: t.inAir, speed, up, low, dir };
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
   * A command sent to a drone, and where it takes it (`goto`: the target of a reposition). Returns
   * what `answered` takes. One sent before it and not confirmed either still counts.
   */
  sent(droneId: string, kind: Maneuver, vol: readonly Capsule[], goto?: LatLon & { alt: number }, now = Date.now()): object | null {
    const b = this.bodies.get(droneId);
    if (!b) return null;
    const prev = b.sent;
    b.sent = {
      kind,
      vol: [...(prev?.vol ?? []), ...vol],
      at: now,
      answeredAt: null,
      pastSeq: kind === 'resume' && b.holds.includes(b.seq) ? b.seq : null,
      goto: goto ? this.xyz(goto, goto.alt) : null,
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

  /** The line it flies on along its way (flying its mission or repositioning); null when it holds or is flown otherwise. */
  private line(b: Body): P3[] | null {
    const f = b.fix;
    if (!f?.inAir) return null;
    if (f.mode === 'MISSION') return this.routeAhead(b, false)?.pts ?? null;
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

  /** Its whole way (see the top), the first `trim` metres of what it flies on along left out. */
  private way(b: Body, trim = 0): Capsule[] {
    if (trim <= 0 && b.memo) return b.memo;
    const w = this.baseWay(b, trim);
    if (b.sent) w.push(...b.sent.vol);
    const f = b.fix;
    if (b.lost && f?.inAir && LINK_FAILSAFE.has(f.mode)) {
      const from = f.mode === 'HOLD' && b.anchor ? [b.anchor, f.p] : f.mode === 'GUIDED' && b.goto ? [f.p, b.goto] : [f.p];
      w.push(...this.rtlFrom(b, samples([from])));
    }
    // Owed its climb: it climbs where it waits for it at the latest – its next hold (flying on with
    // its mission), where it was sent (repositioning), or where it is – unless it lands by itself
    // first (its mission ends): no other drone stops where that climb would not be clear of it.
    if (b.owesClimb && f?.inAir && b.returnAlt !== null) {
      const r = f.mode === 'MISSION' ? this.routeAhead(b, false) : null;
      const at = r ? (r.toHold ? r.pts[r.pts.length - 1]! : null) : f.mode === 'GUIDED' && b.goto ? b.goto : f.p;
      if (at) w.push({ a: at, b: atAlt(at, b.returnAlt), r: OWED_CLIMB_R });
    }
    if (trim <= 0) b.memo = w;
    return w;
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

  /**
   * Where a drone may stop, or go off its way on: all of its way – unless it flies on along the
   * operation's mission, where only a command it may be taking that stops it counts.
   */
  private resting(b: Body): Capsule[] {
    const f = b.fix;
    if (!f) return [];
    if (f.inAir && f.mode === 'MISSION' && this.routeAhead(b, false)) return b.sent && STOPS.has(b.sent.kind) ? b.sent.vol : [];
    return this.way(b);
  }

  // =======================================================================================
  // Commands
  // =======================================================================================

  /**
   * Where a command sent now takes the drone (null: nothing is known of it). `timing`: how old what
   * it said is and its link's round trip – it flies on that long (and the sending, and `laterS`)
   * before it takes it.
   */
  volume(droneId: string, kind: Maneuver, timing: LinkTiming | null, laterS = 0): Volume | null {
    const b = this.bodies.get(droneId);
    const f = b?.fix;
    if (!b || !f) return null;
    // Its speed when the command reaches it: a little more than now (up to its mission's), by the clock here.
    const own = Math.min(Math.max(f.speed, b.maxSpeed), f.speed + 2);
    const pace = f.speed >= 1 ? f.up / f.speed : 1;
    const speed = Math.max(f.up, own * pace, 0.5);
    const latS = (timing ? (timing.ageMs + timing.rttMs) / 1000 : 0) + SEND_S + laterS;
    const brake = brakeM(own);
    const ahead = (f.inAir ? this.line(b) : null) ?? [f.p];
    const { before: P, after } = splitPath(ahead, speed * latS + SIDE_M);
    const L = P[P.length - 1]!;
    const dir = (P.length > 1 ? unit(sub(L, P[P.length - 2]!)) : null) ?? f.dir;
    const E1 = dir ? [L, add(L, times(dir, brake))] : null;
    const E2 = splitPath(after, brake).before;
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
    const length = lenP + brake;
    const route = kind === 'resume' || kind === 'start' ? this.routeAhead(b, kind === 'resume') : null;
    const build = (arc: number): Capsule[] => {
      const ls = stretch(Math.min(arc, length));
      const caps = [...fixed, ...ls.flatMap((l) => pathCapsules(l, LINE_R))];
      switch (kind) {
        case 'climb':
          return [...caps, ...wall(samples(ls), b.returnAlt ?? f.p.z)];
        case 'land':
          return [...caps, ...wall(samples(ls), 0)];
        case 'home':
          return b.home ? [...caps, ...fan(samples(ls), atAlt(b.home, b.returnAlt ?? f.p.z))] : caps;
        case 'rtl':
          return [...caps, ...this.rtlFrom(b, samples(ls))];
        case 'resume':
        case 'start':
          return route ? [...caps, ...pathCapsules(route.pts, LINE_R), ...route.circles] : caps;
        default:
          return caps;
      }
    };
    const timed = kind !== 'resume' && kind !== 'start';
    // Stopped by the time the command has reached it and it has braked (slowing down evenly, as fast as `brakeM` has it).
    const time = latS + (2 * brake) / (Math.max(own, 0.5) * pace);
    return { droneId, kind, all: build(length), upTo: timed ? build : null, length, speed, time };
  }

  /**
   * The first drone (its name) whose way the volume comes within `SWARM_MIN_SEPARATION_M` of, of
   * those `among` takes in (the volume's own drone never; one on the ground with nothing sent to it
   * neither) – null when it is clear of every one. Checked in steps of the time the drone takes along
   * its stretch: in each, it is no further on than it gets at its speed by the step's end, a drone
   * flying on along its way no less far on than it surely gets by the step's start; after that, all
   * of the volume against what is left of their ways.
   */
  blocker(vol: Volume, among?: (droneId: string) => boolean, now = Date.now()): string | null {
    // The volume as far as it gets by the end of each step: the same against every drone.
    const steps: Capsule[][] = [];
    const upTo = (k: number): Capsule[] =>
      (steps[k] ??= k < TIME_STEPS && vol.upTo ? vol.upTo(Math.min(vol.length, (vol.speed * (k + 1) * vol.time) / TIME_STEPS)) : vol.all);
    for (const [id, b] of this.bodies) {
      if (id === vol.droneId || !b.fix || !(among?.(id) ?? true) || (!b.fix.inAir && !b.sent)) continue;
      // Clear of all of its way: clear at every moment.
      if (capsulesDistance(vol.all, this.way(b), SWARM_MIN_SEPARATION_M) >= SWARM_MIN_SEPARATION_M) continue;
      if (!vol.upTo || this.surelyOn(b, vol.time, now) <= 0) return b.name;
      for (let k = 0; k <= TIME_STEPS; k++) {
        if (capsulesDistance(upTo(k), this.way(b, this.surelyOn(b, (k * vol.time) / TIME_STEPS, now)), SWARM_MIN_SEPARATION_M) < SWARM_MIN_SEPARATION_M) return b.name;
      }
    }
    return null;
  }

  /**
   * A drone (its name) that flying on a little longer (`DEFER_S`) before the volume's command would
   * take its drone nearer than `SWARM_MIN_SEPARATION_M` to where it may stop (see `resting`) – and
   * nearer than the command sent now does: told now, it keeps further from it. Null when there is
   * none, or the drone does not fly on along a way.
   */
  nearerOnward(vol: Volume, timing: LinkTiming | null): string | null {
    const b = this.bodies.get(vol.droneId);
    if (!b?.fix?.inAir || !this.line(b)) return null;
    const later = this.volume(vol.droneId, vol.kind, timing, DEFER_S);
    if (!later) return null;
    for (const [id, o] of this.bodies) {
      if (id === vol.droneId || !o.fix || (!o.fix.inAir && !o.sent)) continue;
      const rest = this.resting(o);
      if (!rest.length) continue;
      const d = capsulesDistance(later.all, rest);
      if (d < SWARM_MIN_SEPARATION_M && d < capsulesDistance(vol.all, rest) - 0.5) return o.name;
    }
    return null;
  }

  /** The closest a volume comes to the drone's way (m) – for tests. */
  distanceTo(vol: Volume, droneId: string): number {
    const b = this.bodies.get(droneId);
    return b ? capsulesDistance(vol.all, this.way(b)) : Infinity;
  }
}
