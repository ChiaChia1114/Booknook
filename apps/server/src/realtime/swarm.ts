/**
 * Swarm operations: several drones flying one mission in formation (or a mission split between
 * them) with a synchronised take-off, barrier synchronisation and a common return.
 *
 *  - create: plans the per-drone missions (shared `planSwarm`), stores them as missions of the
 *    operation and uploads them to all drones in parallel;
 *  - start: sends `mission_start` to every drone at the same moment (synchronised take-off);
 *  - barriers: the sync points (above the take-off spot, waypoints or the last waypoint, the
 *    return altitude, above home) are holds the drones keep by themselves – unlimited loiters – and
 *    the operation releases them together (`mission_resume`) once every drone waits at the same
 *    one and every one can be reached (its data link up, its data new);
 *  - pause / resume / return home / land act on every drone of the operation at once.
 *
 * A drone leaves the operation (and stops holding the others back) when another pilot takes
 * control of it, it changes to a mode the operation did not command (e.g. a battery failsafe) or
 * a command is refused. One whose data link is lost stays in it: flying its mission it holds by
 * itself at its next sync point, where the others wait for it; once it is back, what it says
 * tells what it took of the commands sent as its link was lost, and what it missed is sent (see
 * `relinked`). Every change is pushed to live viewers.
 */
import type { AirspaceCheckDto, MissionPlan, Role, SwarmAction, SwarmDto, SwarmMemberDto, SwarmMemberState, SwarmOptionsDto, SwarmPreviewDto, SwarmState, Telemetry } from '@athena-sky/shared';
import { MOVING_COMMANDS, SWARM_MIN_SEPARATION_M, airframeById, can, flownFrom, haversineDistance, type SwarmMemberInput, type SwarmPlanResult } from '@athena-sky/shared';
import type { Planner } from '../planning/planner';
import { turns } from '../lib/turns';
import type { Db } from '../db/database';
import { parseJson } from '../db/database';
import type { WebhookDispatcher } from '../integrations/webhooks';
import { audit } from '../lib/audit';
import { HttpError, badRequest, conflict, notFound } from '../lib/errors';
import { nowIso, uuid } from '../lib/util';
import { getOrgSettings } from '../orgs/org-service';
import type { AirspaceService } from '../airspace/providers';
import { checkMissionAirspaceAsync, enforceMissionAirspace } from '../airspace/mission-check';
import type { CommandOutcome, Hub } from './hub';
import type { NotificationService } from './notifications';
import { SwarmWays, type Maneuver, type Volume } from './swarm-ways';

export interface SwarmActor {
  id: string;
  name: string;
  role: Role;
}

interface MemberRt extends SwarmMemberDto {
  syncPoints: number[];
  /** Ordinal of the sync point the drone holds at, waiting for the others. */
  waitingAt: number | null;
  /** Last command sent by the operation (mode changes shortly after it are expected). */
  commandAt: number;
  /**
   * When the drone answered the operation's last command – null until it has: what it says before
   * that may be from before it took it.
   */
  answeredAt: number | null;
  /** Commands the operation sent it (an answer counts only for the last one). */
  commands: number;
  airborne: boolean;
  /**
   * In the air by its last telemetry – kept with the member: when its link is lost, the hub has
   * dropped the connection (and its telemetry) before the operation hears of it.
   */
  inAir: boolean;
  /**
   * Sync points where the drone holds by itself (unlimited loiters: the last waypoint, the return
   * altitude, above home) until the operation releases it; `ordinal` is the sync point's number.
   */
  holds: { index: number; ordinal: number; lat: number; lon: number; alt: number }[];
  /** The member's own altitude on the way home (m above take-off). */
  returnAltM: number | null;
  /**
   * Its data link is lost (the hub said so – or it went silent, see `silent`): it is sent nothing –
   * the others wait for it (see `evaluate`, `homewardNext`) – until it is back (`linkBack`: it said
   * hello again, its mission re-established) and its data is new (see `relinked`).
   */
  linkLost: boolean;
  linkBack: boolean;
  /**
   * Lost without its connection closing: a command of the operation went unanswered while nothing
   * new came from it either (see `command`), or nothing new came from it for `SILENT_MS` (see
   * `checkSilent`). It is back once its data is new again and it has told where it is in its
   * mission since (`lostAt`; it tells that every second – what it told while silent went nowhere) –
   * over the same connection, or a new one once that has closed (see `onLinkLost`).
   */
  silent: boolean;
  /** When its data link counted as lost (see `onLinkLost`). */
  lostAt: number;
  /**
   * Commands of the operation sent to it and not answered yet. Back after its data link was lost,
   * it is judged only once they are: one sent as it went silent went nowhere – it does not answer
   * it, and that is not a refusal (see `command`, `onTelemetry`).
   */
  awaiting: number;
  /**
   * The command of the operation it did not answer as its link was lost: whether it took it is
   * told by what it says once it is back (its state was set as if it had).
   */
  inDoubt: 'mission_start' | 'mission_pause' | 'mission_resume' | null;
  /**
   * What it is to be told and has not been yet: a pause, or a step of "Return all home" or the
   * landing – sent once it can be reached and that keeps it clear of the others' ways (see
   * `advance`); until then it flies on (with its mission it holds at its next hold).
   */
  owed: Owed | null;
  /**
   * What it is owed that is on its way to it – sent, not answered yet: its data link lost meanwhile,
   * it is owed that again (see `sendOwed`, `whileLost`).
   */
  sending: Owed | null;
  /** The message it was given while it waits for that (see `defer`). */
  deferred?: string | null;
  /** It holds at a sync point the others have left (its release did not reach it): said once. */
  leftBehind: boolean;
  /**
   * The hold (its ordinal) it took its last release from: still there a while after it answered,
   * the release only took it back to its loiter there (switched to HOLD meanwhile) – it is released
   * again (see `evaluate`).
   */
  releasedFrom: number | null;
  home: { lat: number; lon: number } | null;
  /** "Return all home": the member has reached the current step (return altitude, above home). */
  homewardReady: boolean;
  /**
   * `Hub.stopsSentTo` of its drone after the operation's own last stop of it (from the start): one
   * more since is a member's (hold, land, return, pause) – the operation does not set it moving
   * again (it leaves the operation, as when it answers that stop).
   */
  stops?: number;
}

/**
 * Steps of "return all home": climb (or descend) on the spot to the members' own return
 * altitudes, fly home once all are there, land once all are above their homes.
 */
type HomewardStep = 'climb' | 'home' | 'land';
/** What a member can be owed (see `MemberRt.owed`). */
type Owed = HomewardStep | 'pause';

interface SwarmRt {
  id: string;
  orgId: string;
  name: string;
  baseMissionId: string | null;
  options: SwarmOptionsDto;
  state: SwarmState;
  message: string | null;
  actor: SwarmActor;
  members: MemberRt[];
  /** The step of "return all home" in progress (state `returning`). */
  homeward: HomewardStep | null;
  /** Where its drones are and may go (see `SwarmWays`). */
  ways: SwarmWays;
  /** When owed steps were last tried (see `advance`). */
  advancedAt: number;
  /** Releases held back (their ways on not clear) are not tried again before this (see `evaluate`). */
  gateUntil: number;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

const FINAL = new Set<SwarmState>(['completed', 'aborted', 'failed']);

/** Why an action is not possible in a state (null: it is). */
const ACTION_REFUSAL: Record<SwarmAction, (state: SwarmState) => string | null> = {
  start: (s) => (s === 'ready' ? null : `The operation cannot start while ${s}`),
  pause: (s) => (s === 'running' ? null : `The operation cannot pause while ${s}`),
  resume: (s) => (s === 'paused' ? null : `The operation cannot resume while ${s}`),
  rtl: (s) => (s === 'running' || s === 'paused' ? null : `Not possible while the operation is ${s}`),
  land: (s) => (s === 'running' || s === 'paused' || s === 'returning' ? null : `Not possible while the operation is ${s}`),
  end: (s) => (FINAL.has(s) ? 'The swarm operation has ended' : null),
};
const MEMBER_FINAL = new Set<SwarmMemberState>(['done', 'detached', 'upload_failed']);
/** Modes a drone reports shortly after an operation command are not judged for this long. */
const MODE_GRACE_MS = 5000;
/** How a member's message starts while its data link is lost (see `onLinkLost`). */
const LINK_LOST = 'Data link lost';
/** How a member's message starts while its step home waits for new data from it (see `advance`). */
const NO_NEW_DATA = 'No new data';
/**
 * Nothing new from a member for this long – its connection open – and its data link counts as lost
 * (see `MemberRt.silent`): as long as a command of the operation may go unanswered (see `command`).
 */
const SILENT_MS = 10_000;
/** How often the members of the operations under way are checked for that (ms; see `checkSilent`). */
const SILENT_CHECK_MS = 1000;
/** How a member's message starts while it is left behind (see `evaluate`, `relinked`). */
const LEFT_BEHIND = 'Left behind';
/** What each command of the operation does, for its ways (see `SwarmWays`). */
const KIND: Record<'mission_start' | 'mission_pause' | 'mission_resume' | 'goto' | 'land' | 'rtl', Maneuver> = {
  mission_start: 'start',
  mission_pause: 'pause',
  mission_resume: 'resume',
  goto: 'climb',
  land: 'land',
  rtl: 'rtl',
};
/** Owed steps are tried again at most this often (ms; see `advance`). */
const ADVANCE_MS = 200;
/** Modes of a member not sent its step yet: flying on with its mission, holding, on its way (see `homewardProgress`). */
const OWED_MODES = ['MISSION', 'TAKEOFF', 'HOLD', 'GUIDED', 'LAND'];
/** What a member held back from its step does once it is sent (see `defer`). */
const DEFERRED: Record<Owed, string> = { pause: 'Pauses', climb: 'Climbs to its return altitude', home: 'Flies home', land: 'Lands' };

const memberDto = (m: MemberRt | SwarmMemberDto): SwarmMemberDto => ({
  droneId: m.droneId,
  name: m.name,
  slot: m.slot,
  missionId: m.missionId,
  state: m.state,
  syncPassed: m.syncPassed,
  syncTotal: m.syncTotal,
  seq: m.seq,
  total: m.total,
  message: m.message,
});

export class SwarmService {
  private readonly ops = new Map<string, SwarmRt>();
  private readonly byDrone = new Map<string, string>();
  /**
   * Drones that left an operation (it was ended, or they were detached) while flying its mission:
   * the holds of the operation still ahead in it (unlimited loiters) are released as they reach
   * them – they fly on by themselves instead of waiting for an operation that is gone.
   */
  private readonly released = new Map<
    string,
    {
      orgId: string;
      actor: SwarmActor;
      holds: MemberRt['holds'];
      seq: number;
      total: number;
      pending: boolean;
      /**
       * The hold (item) last released, until the drone's progress has moved on from it: what it
       * sends before that – an answer can come before its progress – may still show it there.
       */
      releasedAt: number | null;
      /** When the drone answered its last release (see `releaseHold`). */
      answeredAt: number;
      at: number;
      /**
       * `Hub.stopsSentTo` of the drone when its holds are released: told to stop since (hold, land,
       * return, pause), none is released before it has taken the stop (see `releaseHold`).
       */
      stops: number;
      /** Where the drones of its operation are and may go: a release goes only where that is clear. */
      ways: SwarmWays;
      /** Ended on its way home ("Return all") or owed the landing: told so once that is clear (see `releaseHold`). */
      owed: 'rtl' | 'land' | null;
      /** When that was last tried. */
      triedAt: number;
    }
  >();
  /** The ways of the running operations and of those with drones still released (see `prune`). */
  private readonly groups = new Set<SwarmWays>();
  /** Checks for members gone silent (see `checkSilent`). */
  private readonly silence: ReturnType<typeof setInterval>;

  constructor(
    private readonly deps: {
      db: Db;
      hub: Hub;
      notifications: NotificationService;
      webhooks: WebhookDispatcher;
      airspace: AirspaceService;
      planner: Planner;
      log?: { error(obj: unknown, msg?: string): void };
    },
  ) {
    // Coordination lives in this process: operations interrupted by a restart are over.
    deps.db.run(
      "UPDATE swarm_operations SET state = 'aborted', message = 'Interrupted by a server restart', updated_at = ? WHERE state NOT IN ('completed', 'aborted', 'failed')",
      nowIso(),
    );
    this.silence = setInterval(() => {
      try {
        this.checkSilent();
      } catch (err) {
        deps.log?.error({ err }, 'checking swarm members for silence failed');
      }
    }, SILENT_CHECK_MS);
    this.silence.unref();
    deps.hub.setCommandGuard((_orgId, droneId, user, command, params) => this.guardCommand(droneId, user, command, params));
    deps.hub.events.on('commanded', (_orgId, droneId, user, command, sent) => this.onCommanded(droneId, user, command, sent));
    deps.hub.events.on('progress', (_orgId, droneId, seq, total) => this.onProgress(droneId, seq, total));
    deps.hub.events.on('telemetry', (_orgId, droneId, t) => this.onTelemetry(droneId, t));
    // A member whose data link is lost stays in its operation (the others wait for it); one that
    // left an operation has its holds released also once it is back (the entry goes when it lands,
    // gets another mission or joins another operation).
    deps.hub.events.on('offline', (_orgId, droneId) => {
      for (const g of this.groups) g.linkLost(droneId);
      this.onLinkLost(droneId);
    });
    deps.hub.events.on('hello', (_orgId, droneId) => {
      const m = this.opOf(droneId)?.members.find((x) => x.droneId === droneId);
      if (m?.linkLost) m.linkBack = true;
    });
    deps.hub.events.on('control', (_orgId, droneId, c) => {
      const op = this.opOf(droneId);
      if (op && c && c.userId !== op.actor.id) this.detachDrone(droneId, `${c.name} took control`);
    });
    // The operator was demoted or removed: synchronisation commands would be sent in their
    // name, so the operation ends; the drones keep flying their own missions (or hold).
    deps.hub.events.on('member', (orgId, userId, role) => {
      if (role && can(role, 'drone.control')) return;
      for (const op of [...this.ops.values()]) {
        if (op.orgId === orgId && op.actor.id === userId && !FINAL.has(op.state)) this.finish(op, 'aborted', `${op.actor.name} can no longer control drones – synchronisation stopped, take over the drones`);
      }
    });
  }

  shutdown(): void {
    clearInterval(this.silence);
  }

  // =======================================================================================
  // Planning and creation
  // =======================================================================================

  private loadBase(orgId: string, missionId: string): { id: string; name: string; plan: MissionPlan } {
    const r = this.deps.db.get<{ id: string; name: string; plan: string }>('SELECT id, name, plan FROM missions WHERE id = ? AND org_id = ? AND swarm_id IS NULL', missionId, orgId);
    if (!r) throw notFound('Mission');
    return { id: r.id, name: r.name, plan: parseJson<MissionPlan>(r.plan, { home: null, items: [], rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 50 }) };
  }

  private memberInputs(orgId: string, droneIds: string[], requireOnline: boolean): SwarmMemberInput[] {
    const ids = [...new Set(droneIds)];
    if (ids.length < 2) throw badRequest('Select at least two drones');
    if (ids.length > 12) throw badRequest('A swarm can have at most 12 drones');
    return ids.map((id) => {
      const row = this.deps.db.get<{ id: string; name: string; airframe_id: string | null; last_lat: number | null; last_lon: number | null }>(
        'SELECT id, name, airframe_id, last_lat, last_lon FROM drones WHERE id = ? AND org_id = ?',
        id,
        orgId,
      );
      if (!row) throw notFound('Drone');
      const st = this.deps.hub.droneState(id);
      if (requireOnline && !st?.online) throw conflict(`${row.name} is offline`);
      const t = st?.telemetry;
      const position = t ? { lat: t.lat, lon: t.lon } : row.last_lat !== null && row.last_lon !== null ? { lat: row.last_lat, lon: row.last_lon } : null;
      if (!position) throw conflict(`${row.name} has no known position`);
      return { id: row.id, name: row.name, position, maxSpeedMs: airframeById(row.airframe_id)?.maxSpeedMs };
    });
  }

  /** Planned in the planning worker (long missions of many drones never hold up the server); with what uploading would refuse. */
  private async plan(orgId: string, base: MissionPlan, inputs: SwarmMemberInput[], options: SwarmOptionsDto) {
    const maxAltitude = getOrgSettings(this.deps.db, orgId).maxAltitudeM;
    const { members: texts, invalidMissions, ...rest } = await this.deps.planner.run('planSwarm', { base, members: inputs, options: { ...options, maxAltM: maxAltitude }, maxAltitude });
    // Each drone's mission read in a turn of its own (see lib/turns.ts).
    const members: SwarmPlanResult['members'] = [];
    for (const text of texts) {
      await turns.next();
      members.push(JSON.parse(text) as SwarmPlanResult['members'][number]);
    }
    const invalid = (m: { droneId: string }) => invalidMissions.find((x) => x.droneId === m.droneId)?.messages ?? [];
    return { ...rest, members, invalid };
  }

  async preview(orgId: string, body: { missionId: string; droneIds: string[]; options: SwarmOptionsDto }): Promise<SwarmPreviewDto> {
    const base = this.loadBase(orgId, body.missionId);
    const r = await this.plan(orgId, base.plan, this.memberInputs(orgId, body.droneIds, false), body.options);
    // Each drone's airspace check a slice at a time (see lib/slice.ts). A route that cannot be
    // checked (one going on round a pole more than twice, flown from where the drone is) is listed
    // with what uploading would refuse – the other drones' checks are still shown.
    const airspace: SwarmPreviewDto['airspace'] = [];
    const unchecked: string[] = [];
    for (const m of r.members) {
      let check: AirspaceCheckDto | null;
      try {
        check = await checkMissionAirspaceAsync(this.deps.db, this.deps.airspace, orgId, this.deps.hub.flownFromHere(m.droneId, m.plan), { droneId: m.droneId });
      } catch (e) {
        if (!(e instanceof HttpError) || e.status !== 400) throw e;
        unchecked.push(`Airspace of ${m.name}'s mission not checked: ${e.message}`);
        continue;
      }
      airspace.push({ droneId: m.droneId, name: m.name, verdict: check?.verdict ?? 'clear', conflicts: check?.conflicts ?? [] });
    }
    return {
      // What uploading would refuse (create checks the same).
      errors: [...r.members.flatMap((m) => r.invalid(m).map((message) => `Mission of ${m.name} is not valid: ${message}`)), ...unchecked],
      members: r.members.map((m) => ({ droneId: m.droneId, name: m.name, slot: m.slot, plan: m.plan, syncPoints: m.syncPoints, distanceM: m.distanceM, durationS: m.durationS })),
      separation: r.separation
        ? { droneA: r.separation.droneA, droneB: r.separation.droneB, t: r.separation.t, distanceM: r.separation.distanceM, horizontalM: r.separation.horizontalM, verticalM: r.separation.verticalM }
        : null,
      durationS: r.durationS,
      warnings: r.warnings,
      airspace,
    };
  }

  async create(
    orgId: string,
    actor: SwarmActor,
    body: { name?: string; missionId: string; droneIds: string[]; options: SwarmOptionsDto; acceptWarnings?: boolean; acceptAirspaceConflicts?: boolean },
  ): Promise<SwarmDto> {
    const base = this.loadBase(orgId, body.missionId);
    const inputs = this.memberInputs(orgId, body.droneIds, true);
    for (const m of inputs) {
      const st = this.deps.hub.droneState(m.id)!;
      if (st.controller && st.controller.userId !== actor.id) throw conflict(`${m.name} is controlled by ${st.controller.name}`);
      if (this.byDrone.has(m.id)) throw conflict(`${m.name} already belongs to a running swarm operation`);
      if (st.telemetry?.inAir && st.telemetry.mode === 'MISSION') throw conflict(`${m.name} is flying a mission`);
    }
    const r = await this.plan(orgId, base.plan, inputs, body.options);
    if (r.warnings.length && !body.acceptWarnings) throw conflict(r.warnings.join(' '));
    for (const m of r.members) {
      const err = r.invalid(m)[0];
      if (err) throw badRequest(`Mission of ${m.name} is not valid: ${err}`);
    }
    const checks: { droneId: string; label: string; check: AirspaceCheckDto | null }[] = [];
    for (const m of r.members) {
      checks.push({ droneId: m.droneId, label: m.name, check: await checkMissionAirspaceAsync(this.deps.db, this.deps.airspace, orgId, this.deps.hub.flownFromHere(m.droneId, m.plan), { droneId: m.droneId }) });
    }
    const airspaceAccepted = enforceMissionAirspace(this.deps.db, { orgId, userId: actor.id, role: actor.role }, base.id, checks, body.acceptAirspaceConflicts);
    // Taken by another operation while the plan was computed and checked: refused.
    for (const m of inputs) if (this.byDrone.has(m.id)) throw conflict(`${m.name} already belongs to a running swarm operation`);
    const now = nowIso();
    const ways = new SwarmWays(inputs[0]!.position);
    const op: SwarmRt = {
      id: uuid(),
      orgId,
      name: body.name?.trim() || `${base.name} – swarm`,
      baseMissionId: base.id,
      options: body.options,
      state: 'uploading',
      message: null,
      actor,
      members: r.members.map((m) => ({
        droneId: m.droneId,
        name: m.name,
        slot: m.slot,
        missionId: uuid(),
        state: 'uploaded',
        syncPassed: 0,
        syncTotal: m.syncPoints.length,
        seq: 0,
        total: m.plan.items.length,
        message: null,
        syncPoints: m.syncPoints,
        waitingAt: null,
        commandAt: 0,
        answeredAt: null,
        commands: 0,
        airborne: false,
        inAir: false,
        holds: m.syncPoints.flatMap((index, ordinal) => {
          const it = m.plan.items[index];
          return it && it.type === 'loiter' && it.unlimited && it.lat !== undefined && it.lon !== undefined ? [{ index, ordinal, lat: it.lat, lon: it.lon, alt: it.alt ?? m.plan.defaultAlt }] : [];
        }),
        returnAltM: m.returnAltM,
        home: m.plan.home ? { lat: m.plan.home.lat, lon: m.plan.home.lon } : null,
        homewardReady: false,
        linkLost: false,
        linkBack: false,
        silent: false,
        lostAt: 0,
        awaiting: 0,
        inDoubt: null,
        owed: null,
        sending: null,
        leftBehind: false,
        releasedFrom: null,
      })),
      homeward: null,
      ways,
      advancedAt: 0,
      gateUntil: 0,
      createdBy: actor.id,
      createdByName: actor.name,
      createdAt: now,
      updatedAt: now,
    };
    const missionName = (m: MemberRt) => `${base.name} · ${m.name} (swarm)`;
    this.deps.db.tx(() => {
      this.deps.db.run(
        'INSERT INTO swarm_operations (id, org_id, name, base_mission_id, options, members, state, message, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        op.id,
        orgId,
        op.name,
        base.id,
        JSON.stringify(op.options),
        JSON.stringify(op.members),
        op.state,
        null,
        actor.id,
        now,
        now,
      );
      op.members.forEach((m, i) => {
        this.deps.db.run(
          'INSERT INTO missions (id, org_id, name, description, plan, created_by, created_at, updated_at, swarm_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          m.missionId,
          orgId,
          missionName(m),
          `Swarm operation "${op.name}" – ${body.options.mode === 'formation' ? `formation slot ${m.slot + 1}` : `route part ${m.slot + 1}`}`,
          JSON.stringify(r.members[i]!.plan),
          actor.id,
          now,
          now,
          op.id,
        );
      });
    });
    audit(this.deps.db, orgId, actor.id, 'swarm.create', op.id, { name: op.name, drones: op.members.map((m) => m.droneId), options: op.options });
    this.ops.set(op.id, op);
    for (const m of op.members) this.byDrone.set(m.droneId, op.id);
    // Where its drones are and may go – in operations they left, they fly another mission now.
    op.members.forEach((m, i) => {
      for (const g of this.groups) g.otherMission(m.droneId);
      ways.add(m.droneId, m.name, r.members[i]!.plan, m.holds.map((h) => h.index), m.returnAltM);
      const t = this.deps.hub.telemetryOf(m.droneId);
      if (t) ways.heard(m.droneId, t, Date.now(), this.madeAt(m.droneId));
    });
    this.groups.add(ways);
    this.changed(op);

    const results = await Promise.all(
      op.members.map((m, i) =>
        this.deps.hub.uploadMission(orgId, m.droneId, actor, { id: m.missionId!, name: missionName(m), plan: r.members[i]!.plan, pilotId: actor.id, airspaceAccepted }),
      ),
    );
    // Ended while the missions were being uploaded: it stays ended.
    if (FINAL.has(op.state)) return this.dto(op);
    results.forEach((res, i) => {
      const m = op.members[i]!;
      if (res.result === 'accepted' || res.result === 'completed') m.state = 'uploaded';
      else {
        m.state = 'upload_failed';
        m.message = `Upload ${res.result}${res.message ? `: ${res.message}` : ''}`;
      }
    });
    const failed = op.members.filter((m) => m.state === 'upload_failed');
    if (failed.length) this.finish(op, 'failed', `Mission upload failed for ${failed.map((m) => `${m.name} (${m.message})`).join(', ')}`);
    else {
      op.state = 'ready';
      this.changed(op);
    }
    return this.dto(op);
  }

  // =======================================================================================
  // Operator actions
  // =======================================================================================

  /** The drones of a running operation (none when it is not running here). */
  memberDrones(swarmId: string): string[] {
    return this.ops.get(swarmId)?.members.map((m) => m.droneId) ?? [];
  }

  /**
   * `stopsWhenReceived`: `Hub.stopsSentTo` of its drones when the action was received (before it
   * waited for its turns). A drone told to stop since (hold, land, return, pause – by a member) is
   * not set flying by it, as when it had answered that stop already (it leaves the operation then,
   * see `onCommanded`): the start is refused – every drone takes off together or none does – and
   * resuming leaves it out (it leaves the operation).
   */
  async action(orgId: string, swarmId: string, actor: SwarmActor, action: SwarmAction, stopsWhenReceived?: ReadonlyMap<string, number>): Promise<SwarmDto> {
    const op = this.ops.get(swarmId);
    if (!op || op.orgId !== orgId) {
      if (this.deps.db.get('SELECT 1 FROM swarm_operations WHERE id = ? AND org_id = ?', swarmId, orgId)) throw conflict('The swarm operation has ended');
      throw notFound('Swarm operation');
    }
    // Refused actions change nothing (neither the acting user nor the audit trail).
    const refusal = ACTION_REFUSAL[action](op.state);
    if (refusal) throw conflict(refusal);
    const stoppedSince = (action === 'start' || action === 'resume') && stopsWhenReceived
      ? op.members.filter((m) => !MEMBER_FINAL.has(m.state) && stopsWhenReceived.has(m.droneId) && this.deps.hub.stopsSentTo(m.droneId) !== stopsWhenReceived.get(m.droneId))
      : [];
    if (action === 'start' && stoppedSince.length) {
      throw conflict(`${stoppedSince.map((m) => m.name).join(', ')} ${stoppedSince.length === 1 ? 'was' : 'were'} told to stop (hold, land, return or pause) after the start was asked for – not started`);
    }
    if (action === 'start') {
      const unavailable = op.members.filter((m) => MEMBER_FINAL.has(m.state) || !this.deps.hub.isOnline(m.droneId));
      if (unavailable.length) {
        throw conflict(`Not every drone is available: ${unavailable.map((m) => `${m.name}${m.message ? ` (${m.message})` : !this.deps.hub.isOnline(m.droneId) ? ' (no data link)' : ''}`).join(', ')}`);
      }
    }
    // One whose data link is lost would be left behind where it is: resuming waits for it.
    if (action === 'resume') {
      const lost = op.members.filter((m) => !MEMBER_FINAL.has(m.state) && this.linkDown(m));
      if (lost.length) {
        const one = lost.length === 1;
        throw conflict(`${lost.map((m) => m.name).join(', ')} ${one ? 'has' : 'have'} no data link – resuming waits for ${one ? 'it' : 'them'}`);
      }
    }
    // A drone with no new data (what it is doing is not known) is never set flying with the others.
    if (action === 'start' || action === 'resume') {
      const late = op.members.filter((m) => !MEMBER_FINAL.has(m.state)).map((m) => [m, this.deps.hub.dataLate(m.droneId)] as const).filter(([, why]) => why);
      if (late.length) throw conflict(`Not every drone has new data: ${late.map(([m, why]) => `${m.name} ${why}`).join(', ')} – ${action === 'start' ? 'the take-off' : 'resuming'} waits for it`);
    }
    // Every member resumed goes on clear of where the drones not resumed with it may go – those that
    // left the operation (the members go on together as planned).
    if (action === 'resume') {
      const leaving = new Set(stoppedSince.map((m) => m.droneId));
      const resumed = op.members.filter((m) => !MEMBER_FINAL.has(m.state) && !leaving.has(m.droneId));
      const inIt = new Set(resumed.map((m) => m.droneId));
      const minPassed = Math.min(...resumed.map((m) => m.syncPassed));
      for (const m of resumed.filter((x) => x.state === 'paused' && x.syncPassed <= minPassed)) {
        const vol = op.ways.volume(m.droneId, 'resume', this.deps.hub.linkTiming(m.droneId));
        const by = vol ? op.ways.blocker(vol, (id) => !inIt.has(id)) : null;
        if (by) throw conflict(`${m.name}'s way on comes within ${SWARM_MIN_SEPARATION_M} m of where ${by} may go – not resumed; end the operation and fly them apart`);
      }
    }
    op.actor = actor;
    audit(this.deps.db, orgId, actor.id, `swarm.${action}`, op.id, {});
    const active = () => op.members.filter((m) => !MEMBER_FINAL.has(m.state));
    switch (action) {
      case 'start': {
        op.state = 'running';
        for (const m of op.members) m.stops = this.deps.hub.stopsSentTo(m.droneId);
        // Synchronised take-off: every drone gets the start command at the same moment.
        const ok = await Promise.all(op.members.map((m) => this.command(op, m, 'mission_start', 'flying')));
        op.members.forEach((m, i) => {
          if (!ok[i]) this.notTaken(op, m, 'Start refused');
        });
        // (One whose link was lost as it was sent may have taken it – see `relinked`.)
        const going = op.members.filter((m) => !MEMBER_FINAL.has(m.state)).length;
        if (!going) this.finish(op, 'failed', 'No drone started the mission');
        else
          this.deps.notifications.create(orgId, {
            level: 'info',
            category: 'swarm',
            code: 'swarm_started',
            title: 'Swarm operation started',
            message: `"${op.name}" took off with ${going} drones (${op.options.mode === 'formation' ? `${op.options.pattern ?? 'line'} formation` : 'split route'}).`,
            data: { swarmId: op.id },
          });
        break;
      }
      case 'pause': {
        if (op.state !== 'running') throw conflict(`The operation cannot pause while ${op.state}`);
        op.state = 'paused';
        // Each is paused once that keeps it clear of where the others may still go – one whose data
        // link is lost once it is back; until then it flies on with its mission (see `advance`).
        for (const m of active()) if (m.state === 'flying') this.owe(op, m, 'pause');
        await this.advance(op);
        break;
      }
      case 'resume': {
        if (op.state !== 'paused') throw conflict(`The operation cannot resume while ${op.state}`);
        for (const m of stoppedSince) this.detach(op, m, `${m.name} was told to stop (hold, land, return or pause) after resuming was asked for – not resumed`);
        op.state = 'running';
        // Not paused yet: it flies on with the others.
        for (const m of active()) {
          if (m.owed !== 'pause') continue;
          this.setOwed(op, m, null);
          this.undefer(m);
        }
        const minPassed = Math.min(...active().map((m) => m.syncPassed));
        await Promise.all(
          active()
            .filter((m) => m.state === 'paused')
            .map(async (m) => {
              // A drone that passed a sync point during the pause keeps waiting for the others.
              if (m.syncPassed > minPassed) {
                m.state = 'waiting';
                m.waitingAt = m.syncPassed - 1;
                return;
              }
              if (!(await this.command(op, m, 'mission_resume', 'flying'))) this.notTaken(op, m, 'Resume refused');
            }),
        );
        this.evaluate(op);
        break;
      }
      case 'rtl': {
        if (op.state !== 'running' && op.state !== 'paused') throw conflict(`Not possible while the operation is ${op.state}`);
        // Home on separated altitudes, like the planned way home: each drone climbs (or descends)
        // on the spot to its own return altitude, they fly home once all are there and land once
        // all are above their homes – crossing ways home stay vertically separated.
        op.state = 'returning';
        op.homeward = 'climb';
        op.message = 'Climbing to separate return altitudes';
        for (const m of active()) {
          m.waitingAt = null;
          m.homewardReady = false;
          this.notBehind(m);
          const t = this.deps.hub.telemetryOf(m.droneId);
          // A drone on the ground has nothing to return from (one whose link is lost: as last heard).
          if (!(t ? t.inAir : m.inAir)) {
            m.state = 'done';
            this.setOwed(op, m, null);
            this.undefer(m);
            continue;
          }
          // Each climbs once that keeps it clear of where the others may still go – one whose data
          // link is lost once it is back; the others wait for it to fly home (see `advance`).
          this.owe(op, m, 'climb');
        }
        await this.advance(op);
        break;
      }
      case 'land': {
        if (op.state !== 'running' && op.state !== 'paused' && op.state !== 'returning') throw conflict(`Not possible while the operation is ${op.state}`);
        op.state = 'returning';
        op.homeward = null;
        op.message = 'Landing where they are';
        for (const m of active()) {
          m.waitingAt = null;
          this.notBehind(m);
          const t = this.linkDown(m) ? null : this.deps.hub.telemetryOf(m.droneId);
          // A drone on the ground has nothing to land (one whose link is lost: as last heard).
          if (t ? !t.inAir && !t.armed : !m.inAir) {
            m.state = 'done';
            this.setOwed(op, m, null);
            this.undefer(m);
            continue;
          }
          // Each lands once that keeps it clear of where the others may still go – one whose data
          // link is lost once it is back (see `advance`).
          this.owe(op, m, 'land');
        }
        await this.advance(op);
        break;
      }
      case 'end': {
        if (FINAL.has(op.state)) throw conflict('The swarm operation has ended');
        // Drones held at a barrier continue their missions on their own: those at the same sync point
        // together, once that is clear of where the drones not going on with them may go – else each
        // by itself once its own way on is (see `releaseHold`). One with no new data holds where it is
        // (see `command`); one whose data link is lost goes on by itself once it is back.
        const held: string[] = [];
        const later: string[] = [];
        const rel = new Map<MemberRt, { owed?: 'rtl' | 'land'; releasedAt?: number }>();
        const lost = op.members.filter((m) => !MEMBER_FINAL.has(m.state) && this.linkDown(m));
        const atSync = new Map<number, MemberRt[]>();
        for (const m of op.members) if (m.state === 'waiting' && m.waitingAt !== null && !this.linkDown(m)) atSync.set(m.waitingAt, [...(atSync.get(m.waitingAt) ?? []), m]);
        await Promise.all(
          [...atSync.values()].map(async (group) => {
            const inIt = new Set(group.map((m) => m.droneId));
            const fresh = group.filter((m) => !this.deps.hub.dataLate(m.droneId));
            const blocked = fresh.some((m) => {
              const vol = op.ways.volume(m.droneId, 'resume', this.deps.hub.linkTiming(m.droneId));
              return !vol || !!op.ways.blocker(vol, (id) => !inIt.has(id));
            });
            await Promise.all(
              group.map(async (m) => {
                if (!fresh.includes(m)) {
                  if (!(await this.command(op, m, 'mission_resume', 'flying')) && this.deps.hub.dataLate(m.droneId)) held.push(m.name);
                  return;
                }
                if (blocked) {
                  later.push(m.name);
                  return;
                }
                const at = m.holds.find((h) => h.ordinal === m.waitingAt)?.index ?? m.seq;
                if (await this.command(op, m, 'mission_resume', 'flying')) rel.set(m, { releasedAt: at });
              }),
            );
          }),
        );
        // On their way home ("Return all"): each finishes it by itself (RTL), once that is clear of
        // where the others may go; one owed the landing ("Land all") lands once it is.
        if (op.state === 'returning') {
          const owed = new Map<MemberRt, 'rtl' | 'land'>();
          for (const m of op.members) {
            if (m.state !== 'returning') continue;
            if (m.owed === 'climb' || m.owed === 'home' || (!m.owed && op.homeward && op.homeward !== 'land')) owed.set(m, 'rtl');
            else if (m.owed === 'land') owed.set(m, 'land');
          }
          const homeward = op.homeward;
          op.homeward = null;
          // What they are owed now is their return home: no climb to come.
          for (const m of owed.keys()) op.ways.owes(m.droneId, false);
          const owedIds = new Set([...owed.keys()].map((m) => m.droneId));
          await Promise.all(
            [...owed].map(async ([m, what]) => {
              rel.set(m, { owed: what });
              if (this.linkDown(m)) return;
              const vol = op.ways.volume(m.droneId, what, this.deps.hub.linkTiming(m.droneId));
              // The planned landing at the homes is kept apart by the plan (see `advance`).
              const planned = what === 'land' && homeward === 'land';
              if (!vol || op.ways.blocker(vol, planned ? (id) => !owedIds.has(id) : undefined)) return;
              if (await this.command(op, m, what, 'returning', {}, what, vol)) rel.delete(m);
            }),
          );
        }
        const pending = (what: 'rtl' | 'land') => op.members.filter((m) => rel.get(m)?.owed === what).map((m) => m.name);
        const lostOn = lost.filter((m) => !rel.get(m)?.owed).map((m) => m.name);
        const list = (names: string[], one: string, many: string) => `${names.join(', ')} ${names.length === 1 ? one : many}`;
        const allDone = op.members.every((m) => m.state === 'done');
        this.finish(
          op,
          allDone ? 'completed' : 'aborted',
          `Ended by ${actor.name}` +
            (held.length ? ` – ${list(held, 'has no new data and holds where it is', 'have no new data and hold where they are')}` : '') +
            (lostOn.length ? ` – ${list(lostOn, 'has no data link and goes on by itself once back', 'have no data link and go on by themselves once back')}` : '') +
            (later.length ? ` – ${list(later, 'goes on by itself once its way on is', 'go on one at a time once their ways on are')} at least ${SWARM_MIN_SEPARATION_M} m from where the others may go` : '') +
            (pending('rtl').length ? ` – ${list(pending('rtl'), 'returns home', 'return home')} once ${pending('rtl').length === 1 ? 'it' : 'they'} can be told and that keeps ${pending('rtl').length === 1 ? 'it' : 'them'} at least ${SWARM_MIN_SEPARATION_M} m from where the others may go` : '') +
            (pending('land').length ? ` – ${list(pending('land'), 'lands', 'land')} once ${pending('land').length === 1 ? 'it' : 'they'} can be told and that keeps ${pending('land').length === 1 ? 'it' : 'them'} at least ${SWARM_MIN_SEPARATION_M} m from where the others may go` : ''),
          rel,
        );
        return this.dto(op);
      }
    }
    this.changed(op);
    return this.dto(op);
  }

  /**
   * Sends a command to one member as the acting user; sets the expected state first. One that would
   * set it moving is not sent while the member has no new data (what it is doing is not known): it
   * is held where it is instead – the callers let it go from its operation. Nothing is sent to one
   * whose data link is lost (see `notTaken`). The operation's ways are told what was sent and how
   * it was answered (`kind`: what it does; `vol`: where it takes the drone, worked out now if not
   * given – see `SwarmWays`).
   */
  private async command(
    op: SwarmRt,
    m: MemberRt,
    command: 'mission_start' | 'mission_pause' | 'mission_resume' | 'goto' | 'land' | 'rtl',
    next: SwarmMemberState,
    params: { lat?: number; lon?: number; alt?: number } = {},
    kind: Maneuver = KIND[command],
    vol?: Volume | null,
  ): Promise<boolean> {
    if (this.linkDown(m)) return false;
    if ((MOVING_COMMANDS as readonly string[]).includes(command)) {
      const late = this.deps.hub.dataLate(m.droneId);
      if (late) {
        m.message = `${m.name} ${late} – what it is doing is not known: held where it is instead of "${command.replace(/_/g, ' ')}"`;
        const before = this.deps.hub.stopsSentTo(m.droneId);
        const held = op.ways.sent(m.droneId, 'hold', op.ways.volume(m.droneId, 'hold', this.deps.hub.linkTiming(m.droneId))?.all ?? []);
        void this.deps.hub.sendCommand(op.orgId, m.droneId, op.actor, 'hold', {}, null, { audit: false, swarm: true }).then((r) => this.answered(op, m, held, r));
        // The operation's own stop (see below).
        if (m.stops !== undefined && before === m.stops) m.stops = this.deps.hub.stopsSentTo(m.droneId);
        return false;
      }
    }
    // Told to stop by a member since the operation's own last stop of it (it has not answered yet –
    // then it would have left the operation): not set moving again by the operation.
    const moving = command === 'mission_start' || command === 'mission_resume' || command === 'goto';
    if (moving && m.stops !== undefined && this.deps.hub.stopsSentTo(m.droneId) !== m.stops) {
      this.detach(op, m, `${m.name} was told to stop (hold, land, return or pause) – not set moving again by the operation`);
      return false;
    }
    const prev = m.state;
    m.state = next;
    m.commandAt = Date.now();
    const nth = ++m.commands;
    m.answeredAt = null;
    // Swarm actions are audited as such (swarm.start, swarm.pause …), not every member command.
    const before = this.deps.hub.stopsSentTo(m.droneId);
    const v = vol === undefined ? op.ways.volume(m.droneId, kind, this.deps.hub.linkTiming(m.droneId)) : vol;
    const goto = command === 'goto' && params.lat !== undefined && params.lon !== undefined && params.alt !== undefined ? { lat: params.lat, lon: params.lon, alt: params.alt } : undefined;
    const token = op.ways.sent(m.droneId, kind, v?.all ?? [], goto);
    const sending = this.deps.hub.sendCommand(op.orgId, m.droneId, op.actor, command, params, null, { audit: false, swarm: true });
    // Its own stop (sent by now) counted as the operation's – unless a member's came before it.
    if (!moving && m.stops !== undefined && before === m.stops) m.stops = this.deps.hub.stopsSentTo(m.droneId);
    m.awaiting++;
    let r: CommandOutcome;
    try {
      r = await sending;
    } finally {
      m.awaiting--;
    }
    this.answered(op, m, token, r);
    if (m.commands === nth) m.answeredAt = Date.now();
    const ok = r.result === 'accepted' || r.result === 'completed' || r.result === 'in_progress';
    if (ok && command !== 'mission_pause') this.notBehind(m);
    if (!ok) {
      // No answer while nothing new comes from it either: its data link is lost, though its
      // connection has not closed (yet) – it went silent.
      if (r.result === 'timeout' && !this.linkDown(m) && this.deps.hub.dataLate(m.droneId)) this.lostSilently(m.droneId);
      // Its data link lost as it was sent: whether it took it is told by what it says once it is
      // back – its state stays as if it had (see `relinked`).
      if (this.linkDown(m)) {
        if (command === 'mission_start' || command === 'mission_pause' || command === 'mission_resume') m.inDoubt = command;
        return false;
      }
      if (m.state === next) m.state = prev;
      m.message = `${command.replace('_', ' ')} ${r.result}${r.message ? `: ${r.message}` : ''}`;
    }
    return ok;
  }

  /** Tells the operation's ways how a member answered a command (see `SwarmWays.answered`). */
  private answered(op: SwarmRt, m: MemberRt, token: object | null, r: CommandOutcome): void {
    const ok = r.result === 'accepted' || r.result === 'completed' || r.result === 'in_progress';
    // Not delivered, or refused over a link that is up: not taken. No answer (its link lost, a timeout): not known.
    op.ways.answered(m.droneId, token, ok ? true : !r.delivered || (!this.linkDown(m) && r.result !== 'timeout') ? false : null);
  }

  /** When what a drone last said was said, by the clock here (see `Hub.linkTiming`). */
  private madeAt(droneId: string): number {
    const timing = this.deps.hub.linkTiming(droneId);
    return Date.now() - (timing?.ageMs ?? 0);
  }

  /** Forgets the ways of operations no longer running and with no drone of them released any more. */
  private prune(): void {
    for (const g of this.groups) {
      if ([...this.ops.values()].some((o) => o.ways === g) || [...this.released.values()].some((r) => r.ways === g)) continue;
      this.groups.delete(g);
    }
  }

  /** Its data link is lost – or it is back, not yet judged (see `relinked`). */
  private linkDown(m: MemberRt): boolean {
    return m.linkLost || !this.deps.hub.isOnline(m.droneId);
  }

  /** The operation can set it moving: its data link is up and its data new. */
  private reachable(m: MemberRt): boolean {
    return !this.linkDown(m) && !this.deps.hub.dataLate(m.droneId);
  }

  /**
   * A command of the operation the member did not take. Refused, it leaves the operation. Not sent,
   * or not answered, as its data link was lost: it stays in it – a pause, a step of the way home or
   * the landing (`step`) is sent once it is back, what else it took is told by what it says then.
   */
  private notTaken(op: SwarmRt, m: MemberRt, refused: string, step?: Owed): void {
    if (MEMBER_FINAL.has(m.state) || FINAL.has(op.state)) return;
    if (!this.linkDown(m)) {
      this.detach(op, m, m.message ?? refused);
      return;
    }
    if (step) this.owe(op, m, step);
  }

  /**
   * A pause, a step of the way home or the landing a member is to be sent: once it can be reached
   * and that keeps it clear of where the others may go (see `advance`).
   */
  private owe(op: SwarmRt, m: MemberRt, step: Owed): void {
    if (step !== 'pause') m.state = 'returning';
    this.setOwed(op, m, step);
    if (m.linkLost) m.message = `${LINK_LOST} – ${this.whileLost(op, m)}`;
  }

  /** What the member is owed (see `owe`): the operation's ways are told whether it is its climb (see `SwarmWays.owes`). */
  private setOwed(op: SwarmRt, m: MemberRt, step: Owed | null): void {
    m.owed = step;
    op.ways.owes(m.droneId, step === 'climb');
  }

  /** What becomes of a member whose data link is lost (said in its message, see `onLinkLost`). */
  private whileLost(op: SwarmRt, m: MemberRt): string {
    // What it is owed – or was sent and has not answered: it is owed that again (see `sendOwed`).
    const due = m.owed ?? m.sending;
    if (op.state === 'returning') {
      if (due === 'land') return 'it is told to land once it is back, unless it has landed by then';
      if (due) return 'it is sent on its way home once it is back – the others wait for it at their next step home';
      return op.homeward && op.homeward !== 'land' ? 'the others wait for it at their next step home' : 'it was told to land and lands by itself';
    }
    if (due === 'pause') return 'it is paused once it is back – until then it flies on to its next sync point and holds there';
    if (m.state === 'flying') return 'it holds by itself at its next sync point, where the others wait for it';
    if (m.state === 'waiting') return 'it holds by itself at its sync point, where the others wait for it';
    return 'the others wait for it';
  }

  /**
   * Sends the members what they are owed – a pause, a step of the way home, the landing – once it
   * keeps them at least `SWARM_MIN_SEPARATION_M` from where the others may still go (see
   * `SwarmWays`). Until then a member flies on with its mission (holding at its next hold) or holds
   * where it is – unless flying on would take it nearer to where another may have stopped than
   * being told now does: it is told now then. Returns once the commands sent now are answered.
   */
  private async advance(op: SwarmRt): Promise<void> {
    if (FINAL.has(op.state) || op.state === 'uploading' || op.state === 'ready') return;
    op.advancedAt = Date.now();
    const going = new Set(op.members.filter((x) => x.state === 'returning').map((x) => x.droneId));
    const sends: Promise<void>[] = [];
    let changed = false;
    for (const m of op.members) {
      const step = m.owed;
      if (!step || MEMBER_FINAL.has(m.state) || this.linkDown(m)) continue;
      const t = this.deps.hub.telemetryOf(m.droneId);
      if (!t) continue;
      // A pause is owed only while the operation is paused and the member flies on.
      if (step === 'pause' && (op.state !== 'paused' || m.state !== 'flying')) {
        this.setOwed(op, m, null);
        changed = this.undefer(m) || changed;
        continue;
      }
      // On the ground: nothing to climb, fly home or land from.
      if (step !== 'pause' && !t.inAir && !t.armed) {
        this.setOwed(op, m, null);
        this.undefer(m);
        m.state = 'done';
        changed = true;
        continue;
      }
      // With no new data what it is doing is not known: a step that sets it moving (its climb, its
      // way home) waits until what it says is new – like one whose data link is lost, it stays in
      // the operation and the others wait for it at their next step home.
      if ((step === 'climb' || step === 'home') && this.deps.hub.dataLate(m.droneId)) {
        changed = this.holdBack(m, `${NO_NEW_DATA} – it is sent on its way home once its data is new – the others wait for it at their next step home`) || changed;
        continue;
      }
      const kind: Maneuver = step;
      const timing = this.deps.hub.linkTiming(m.droneId);
      const vol = op.ways.volume(m.droneId, kind, timing);
      // The planned steps home – each drone at its own return altitude – are kept apart by the plan:
      // checked against the drones not taking them with it.
      const planned = step === 'home' || (step === 'land' && op.homeward === 'land');
      const by = vol ? op.ways.blocker(vol, planned ? (id) => !going.has(id) : undefined) : null;
      if (by && vol) {
        const nearer = op.ways.nearerOnward(vol, timing);
        if (!nearer) {
          changed = this.defer(m, step, by, t.mode) || changed;
          continue;
        }
        m.deferred = null;
        m.message = `${DEFERRED[step]} now although that comes within ${SWARM_MIN_SEPARATION_M} m of where ${by} may go: flying on would take it nearer to where ${nearer} may have stopped`;
      } else this.undefer(m);
      this.setOwed(op, m, null);
      changed = true;
      const sent = this.sendOwed(op, m, step, kind, vol);
      // One with nothing new may not answer for a while (see `command`): the others' answers are
      // not held up by it.
      if (!this.deps.hub.dataLate(m.droneId)) sends.push(sent);
    }
    if (changed) this.changed(op);
    await Promise.all(sends);
  }

  /** Sends a member what it was owed (see `advance`). */
  private async sendOwed(op: SwarmRt, m: MemberRt, step: Owed, kind: Maneuver, vol: Volume | null): Promise<void> {
    let ok = false;
    // On its way until it answers: its data link lost meanwhile, that is what is said of it (see `whileLost`).
    m.sending = step;
    try {
      if (step === 'pause') ok = await this.command(op, m, 'mission_pause', 'paused', {}, kind, vol);
      else if (step === 'land') ok = await this.command(op, m, 'land', 'returning', {}, kind, vol);
      else {
        const t = this.deps.hub.telemetryOf(m.droneId);
        const target = step === 'climb' ? t : (m.home ?? t);
        if (target) ok = await this.command(op, m, 'goto', 'returning', { lat: target.lat, lon: target.lon, alt: m.returnAltM ?? t?.altRel }, kind, vol);
      }
    } finally {
      // Another step sent since is on its way now.
      if (m.sending === step) m.sending = null;
    }
    if (!ok) this.notTaken(op, m, step === 'pause' ? 'Pause refused' : step === 'land' ? 'LAND refused' : 'Return refused', step);
    this.changed(op);
  }

  /** A member held back from what it is owed (see `advance`): says why, and what it does meanwhile. Returns whether that changed. */
  private defer(m: MemberRt, step: Owed, by: string, mode: string): boolean {
    const meanwhile = mode === 'MISSION' ? 'it flies on with its mission until then, holding at its next sync point' : mode === 'GUIDED' ? 'it flies on to where it was sent until then' : 'it holds where it is until then';
    return this.holdBack(m, `${DEFERRED[step]} once that keeps it at least ${SWARM_MIN_SEPARATION_M} m from where ${by} may still go – ${meanwhile}`);
  }

  /** A member held back from what it is owed, and why (see `advance`). Returns whether that changed. */
  private holdBack(m: MemberRt, text: string): boolean {
    if (m.deferred === text && m.message === text) return false;
    m.deferred = text;
    m.message = text;
    return true;
  }

  /** No longer held back (see `defer`): its message goes. Returns whether that changed. */
  private undefer(m: MemberRt): boolean {
    if (!m.deferred) return false;
    if (m.message === m.deferred) m.message = null;
    m.deferred = null;
    return true;
  }

  // =======================================================================================
  // Synchronisation
  // =======================================================================================

  /**
   * Commands sent to a member by a user (not by its operation). Whatever would set it flying the
   * operation's mission on its own – start, resume, MISSION mode – is refused: it would leave its
   * barrier while the others still climb or fly below its way. Any other flight command (hold,
   * land, return, reposition …) is the user taking the drone over: it leaves the operation first,
   * so that the others no longer wait for it and the operation no longer commands it.
   */
  private guardCommand(droneId: string, user: { id: string; name: string }, command: string, params: { mode?: string }): string | null {
    const op = this.opOf(droneId);
    const m = op?.members.find((x) => x.droneId === droneId);
    if (!op || !m || MEMBER_FINAL.has(m.state) || FINAL.has(op.state) || op.state === 'uploading') return null;
    if (command === 'camera_photo') return null;
    const fliesMission = command === 'mission_start' || command === 'mission_resume' || (command === 'set_mode' && String(params.mode ?? '').toUpperCase() === 'MISSION');
    if (fliesMission) {
      return `${m.name} flies in the swarm operation "${op.name}" – use the operation's controls (Pause all, Resume all, Return all, Land all) or end the operation first`;
    }
    void user;
    return null;
  }

  /** A command of a user the member accepted (see `guardCommand`): it is out of the operation. */
  private onCommanded(droneId: string, user: { id: string; name: string }, command: string, sent: { params: { mode?: string }; stops: number }): void {
    if (command === 'camera_photo') return;
    const op = this.opOf(droneId);
    const m = op?.members.find((x) => x.droneId === droneId);
    if (op && m && !MEMBER_FINAL.has(m.state) && !FINAL.has(op.state) && op.state !== 'uploading') this.detach(op, m, `${user.name} sent "${command.replace(/_/g, ' ')}" to it`);
    // Set flying its mission again by a member (start, resume, MISSION mode) after it left an
    // operation in the air: its holds ahead are released again – unless it was told to stop after
    // that command was sent (see `releaseHold`).
    const rel = this.released.get(droneId);
    const fliesMission = command === 'mission_start' || command === 'mission_resume' || (command === 'set_mode' && sent.params.mode === 'MISSION');
    if (rel && fliesMission) rel.stops = Math.max(rel.stops, sent.stops);
    // A member flies it now: what the ended operation still owed it (its way home, the landing) is not sent.
    if (rel) rel.owed = null;
  }

  /**
   * True when both drones fly as one operation (the UTM monitor keeps them apart by the swarm's
   * separation, not the fleet's): members of the same running operation – or drones that left the
   * same operation in the air (it was ended, or they left it) and still fly its mission, or are owed
   * their way home by it: their holds are released, and their way home sent, only where that keeps
   * them clear of where the others may go (see `releaseHold`). One a member flies since (any mode but
   * MISSION – a pilot's, its own failsafe's) is on its own.
   */
  sameOperation(a: string, b: string): boolean {
    const x = this.flownWith(a);
    return !!x && x === this.flownWith(b);
  }

  /** The ways of the operation a drone flies as one of (see `sameOperation`), or null. */
  private flownWith(droneId: string): SwarmWays | null {
    const op = this.opOf(droneId);
    const m = op?.members.find((x) => x.droneId === droneId);
    if (op && m && !MEMBER_FINAL.has(m.state)) return op.ways;
    const rel = this.released.get(droneId);
    if (rel && (rel.owed || this.deps.hub.droneState(droneId)?.telemetry?.mode === 'MISSION')) return rel.ways;
    return null;
  }

  /** The running operation a drone belongs to (its mission is the operation's). */
  operationOf(droneId: string): { id: string; name: string } | null {
    const op = this.opOf(droneId);
    return op ? { id: op.id, name: op.name } : null;
  }

  private opOf(droneId: string): SwarmRt | null {
    const id = this.byDrone.get(droneId);
    return id ? (this.ops.get(id) ?? null) : null;
  }

  /**
   * A member's data link is lost: it stays in its operation. Flying its mission it holds by itself
   * at its next sync point (an unlimited loiter), where the others wait for it (see `evaluate`); on
   * its way home the others wait for it at their next step (see `homewardNext`). It is sent nothing
   * until it is back (see `relinked`) – its own failsafe may still take it out (it leaves the
   * operation then). Said once; the operator decides if it does not come back.
   */
  private onLinkLost(droneId: string, silent = false): void {
    const op = this.opOf(droneId);
    const m = op?.members.find((x) => x.droneId === droneId);
    if (!op || !m || MEMBER_FINAL.has(m.state) || FINAL.has(op.state) || op.state === 'uploading' || op.state === 'ready') return;
    // Lost already (it went silent and its connection has closed since, or it is back and not
    // judged yet): said once.
    const again = m.linkLost;
    m.linkLost = true;
    m.linkBack = false;
    m.silent = silent;
    if (!again) m.lostAt = Date.now();
    if (again) {
      this.changed(op);
      return;
    }
    const what = this.whileLost(op, m);
    m.message = `${LINK_LOST} – ${what}`;
    this.deps.notifications.create(op.orgId, {
      level: 'warning',
      category: 'swarm',
      code: 'swarm_member_link_lost',
      droneId: m.droneId,
      title: 'Swarm drone lost its data link',
      message: `${m.name} in "${op.name}": data link lost – ${what}. The others keep at least ${SWARM_MIN_SEPARATION_M} m from where it may fly; return all home, land all or end the operation if it does not come back.`,
      data: { swarmId: op.id },
    });
    this.changed(op);
  }

  /**
   * A command of the operation went unanswered while nothing new came from the member either – or
   * nothing new came from it for `SILENT_MS` (see `checkSilent`): its data link counts as lost,
   * though its connection has not closed (see `MemberRt.silent`).
   */
  private lostSilently(droneId: string): void {
    for (const g of this.groups) g.linkLost(droneId);
    this.onLinkLost(droneId, true);
  }

  /**
   * Nothing new for `SILENT_MS` from a member of an operation under way – its connection open: its
   * data link counts as lost as well (see `lostSilently`), whether or not a command of the operation
   * was sent to it meanwhile. So does that of a drone that left an operation in the air, for where
   * the others may go (see `SwarmWays.linkLost`).
   */
  private checkSilent(): void {
    const now = Date.now();
    const quiet = (droneId: string) => (this.deps.hub.quietFor(droneId, now) ?? 0) >= SILENT_MS;
    for (const op of [...this.ops.values()]) {
      if (op.state !== 'running' && op.state !== 'paused' && op.state !== 'returning') continue;
      for (const m of op.members) if (!MEMBER_FINAL.has(m.state) && !this.linkDown(m) && quiet(m.droneId)) this.lostSilently(m.droneId);
    }
    for (const id of this.released.keys()) if (quiet(id)) for (const g of this.groups) g.linkLost(id);
  }

  /**
   * A member whose data link was lost is back – it said hello again (its mission re-established,
   * where it got to told) and its data is new: what it says tells what it took of the commands
   * sent as its link was lost, and what it missed is sent now. On the way home it is sent the step
   * it is owed (it left the operation if a mode of its own took it meanwhile – a failsafe). Flying
   * the mission: a start it did not take is sent again; a pause it did not take is undone (or sent,
   * the operation paused meanwhile); a resume at a hold it did not take leaves it there – the
   * others wait for it at the next one, and the operator decides (see `evaluate`).
   */
  private relinked(op: SwarmRt, m: MemberRt, t: Telemetry): void {
    m.linkLost = false;
    m.linkBack = false;
    m.silent = false;
    const doubt = m.inDoubt;
    m.inDoubt = null;
    if (m.message?.startsWith(LINK_LOST)) m.message = null;
    if (m.state === 'returning') {
      const step = m.owed;
      this.setOwed(op, m, null);
      if (!step || !t.inAir) return;
      const allowed = ['MISSION', 'HOLD', 'GUIDED', 'TAKEOFF', ...(step === 'land' ? ['LAND'] : [])];
      if (!allowed.includes(t.mode)) {
        this.detach(op, m, `Switched to ${t.mode} mode while its data link was lost`);
        return;
      }
      // The step the others are at ("Land all" since: the landing) – once that is clear (see `advance`).
      this.owe(op, m, op.homeward ?? 'land');
      void this.advance(op);
      return;
    }
    if (doubt === 'mission_start' && !t.inAir && !t.armed) {
      // It took off and came down again by itself meanwhile (its failsafe): out of the operation.
      if (m.seq > 0) {
        this.detach(op, m, 'Landed before the end of its mission');
        return;
      }
      void this.command(op, m, 'mission_start', 'flying').then((ok) => {
        if (!ok) this.notTaken(op, m, 'Start refused');
        this.changed(op);
      });
      return;
    }
    // Paused by itself (it took a pause it was not answered for) or released and gone on: told by
    // its mode. A pause it did not take: it flies on to its next hold.
    if (doubt === 'mission_pause' && t.mode !== 'HOLD' && (m.state === 'paused' || m.state === 'waiting')) {
      m.state = 'flying';
      m.waitingAt = null;
    }
    // A resume it did not take (paused, it still holds where it is): the others went on – they wait
    // for it at their next sync point, the operator decides.
    if (doubt === 'mission_resume' && t.mode === 'HOLD' && m.state === 'flying') {
      m.state = 'paused';
      if (op.state === 'running') {
        this.leaveBehind(
          op,
          m,
          `${LEFT_BEHIND}, paused: resuming did not reach it as its data link was lost – the others wait for it at their next sync point; pause all and resume all to set it going, or return all home, land all or end the operation`,
        );
      }
    }
    // The operation was paused meanwhile: so is it – once that is clear (see `advance`).
    if (op.state === 'paused' && m.state === 'flying' && t.inAir) {
      this.owe(op, m, 'pause');
      void this.advance(op);
    }
  }

  private onProgress(droneId: string, seq: number, total: number): void {
    for (const g of this.groups) g.progress(droneId, seq, total);
    const rel = this.released.get(droneId);
    if (rel) {
      // Another mission was loaded since: its items are not the operation's.
      if (total !== rel.total) {
        this.released.delete(droneId);
        this.prune();
      } else {
        rel.seq = seq;
        if (seq !== rel.releasedAt) rel.releasedAt = null;
      }
    }
    const op = this.opOf(droneId);
    const m = op?.members.find((x) => x.droneId === droneId);
    if (!op || !m) return;
    m.seq = seq;
    m.total = total;
    m.syncPassed = Math.max(m.syncPassed, m.syncPoints.filter((s) => s < seq).length);
    // Waiting at a hold, its mission moved on past it: it took its release (one sent as its link
    // was lost, or whose progress was lost – told now).
    const hold = m.state === 'waiting' ? m.holds.find((h) => h.ordinal === m.waitingAt) : undefined;
    if (hold && seq > hold.index) {
      m.state = 'flying';
      m.waitingAt = null;
      this.notBehind(m);
    }
    this.evaluate(op);
    this.changed(op);
  }

  /**
   * Releases the members waiting at a sync point. At a hold (the drones keep it by themselves) all
   * together: once every member taking part waits at it and every one can be reached – one whose
   * data link is lost, or whose data is old, is waited for. A member still at a hold the others
   * have left (its release did not reach it) stays there – they wait for it at the next one – and
   * the operator decides (Return all, Land all, End). After a sync point that is no hold (none is
   * planned: a take-off without home) a member that is ahead is held by a pause and released once
   * every member reached it. Returns whether a member's state changed.
   */
  private evaluate(op: SwarmRt): boolean {
    if (op.state !== 'running' && op.state !== 'paused') return false;
    const active = op.members.filter((m) => !MEMBER_FINAL.has(m.state));
    if (!active.length) return false;
    let changed = false;
    const inOp = new Set(active.map((m) => m.droneId));
    // Its way on is clear of where the drones that left the operation may go (the members go on
    // together as planned); held back, it is tried again a little later.
    const clear = (ms: MemberRt[]): boolean => {
      if (op.state !== 'running') return true;
      if (Date.now() < op.gateUntil) return false;
      for (const m of ms) {
        const vol = op.ways.volume(m.droneId, 'resume', this.deps.hub.linkTiming(m.droneId));
        const by = vol ? op.ways.blocker(vol, (id) => !inOp.has(id)) : null;
        if (!by) continue;
        op.gateUntil = Date.now() + 250;
        const text = `Holds at its sync point until its way on is at least ${SWARM_MIN_SEPARATION_M} m from where ${by} may go`;
        if (m.deferred !== text) {
          m.deferred = text;
          m.message = text;
          changed = true;
        }
        return false;
      }
      return true;
    };
    const release = (m: MemberRt) => {
      const from = m.waitingAt;
      m.waitingAt = null;
      this.undefer(m);
      changed = true;
      if (op.state === 'paused') {
        m.state = 'paused';
        return;
      }
      void this.command(op, m, 'mission_resume', 'flying').then((ok) => {
        if (ok) m.releasedFrom = from;
        else this.notTaken(op, m, 'Resume refused');
        this.changed(op);
      });
    };
    const isHold = (m: MemberRt, ordinal: number) => m.holds.some((h) => h.ordinal === ordinal);
    const k = active[0]!.waitingAt;
    if (k !== null && active.every((m) => m.state === 'waiting' && m.waitingAt === k) && active.every((m) => isHold(m, k))) {
      // Paused meanwhile: they wait for "Resume all" (they hold there by themselves).
      if (op.state === 'running' && !active.every((m) => this.reachable(m))) return false;
      if (!clear(active)) return changed;
      for (const m of active) release(m);
      return true;
    }
    const minPassed = Math.min(...active.map((m) => m.syncPassed));
    for (const m of active) {
      if (m.state !== 'flying' || m.syncPassed <= minPassed || m.syncPassed === 0 || isHold(m, m.syncPassed - 1) || !this.reachable(m)) continue;
      m.waitingAt = m.syncPassed - 1;
      changed = true;
      void this.command(op, m, 'mission_pause', 'waiting').then((ok) => {
        if (!ok) this.notTaken(op, m, 'Hold refused');
        this.changed(op);
      });
    }
    for (const m of active) {
      const w = m.waitingAt;
      if (m.state !== 'waiting' || w === null) continue;
      if (isHold(m, w)) {
        if (!active.some((x) => x.syncPassed > w + 1 || (x.syncPassed === w + 1 && x.waitingAt !== w))) continue;
        // The others have left it. It took its release there – it only took it back to its loiter
        // (switched to HOLD meanwhile): released again. Its release did not reach it (its data link
        // was lost): it stays there, the others wait for it at their next one.
        if (m.releasedFrom === w) {
          if (op.state === 'paused' || (this.reachable(m) && clear([m]))) release(m);
        } else if (!m.leftBehind) {
          this.leaveBehind(
            op,
            m,
            `${LEFT_BEHIND} at sync point ${w + 1}: its release did not reach it as its data link was lost – the others wait for it at their next one; return all home, land all or end the operation`,
          );
          changed = true;
        }
        continue;
      }
      if (minPassed >= w + 1 && (op.state === 'paused' || (this.reachable(m) && clear([m])))) release(m);
    }
    return changed;
  }

  /** Set going again (or brought home): no longer left behind. */
  private notBehind(m: MemberRt): void {
    m.leftBehind = false;
    if (m.message?.startsWith(LEFT_BEHIND)) m.message = null;
  }

  /** A member stays behind where it is (see `evaluate`, `relinked`): said once, the operator decides. */
  private leaveBehind(op: SwarmRt, m: MemberRt, message: string): void {
    m.leftBehind = true;
    m.message = message;
    this.deps.notifications.create(op.orgId, {
      level: 'warning',
      category: 'swarm',
      code: 'swarm_member_left_behind',
      droneId: m.droneId,
      title: 'Swarm drone left behind',
      message: `${m.name} in "${op.name}": ${message}.`,
      data: { swarmId: op.id },
    });
  }

  private onTelemetry(droneId: string, t: Telemetry): void {
    if (this.groups.size) {
      const made = this.madeAt(droneId);
      for (const g of this.groups) g.heard(droneId, t, Date.now(), made);
    }
    const rel = this.released.get(droneId);
    if (rel) this.releaseHold(droneId, rel, t);
    const op = this.opOf(droneId);
    const m = op?.members.find((x) => x.droneId === droneId);
    // Where any drone of it goes may clear what a member is owed (see `advance`).
    if (op && Date.now() - op.advancedAt >= ADVANCE_MS && op.members.some((x) => x.owed && !MEMBER_FINAL.has(x.state))) void this.advance(op);
    if (!op || !m || MEMBER_FINAL.has(m.state)) return;
    m.inAir = t.inAir;
    if (t.inAir) m.airborne = true;
    if (op.state !== 'running' && op.state !== 'paused' && op.state !== 'returning') return;
    // Back after its data link was lost: judged once it said hello again – or, gone silent, says
    // something new over the same connection: its data, and where it is in its mission (told
    // every second: what it told while silent went nowhere) – and its data is new.
    if (m.linkLost) {
      if (m.silent && !this.deps.hub.dataLate(droneId) && (this.deps.hub.progressAt(droneId) ?? 0) > m.lostAt) m.linkBack = true;
      // A command sent before its link counted as lost, still not answered: judged once it is (or
      // its wait is over) – whether it took it is then told by what it says.
      if (!m.linkBack || this.deps.hub.dataLate(droneId) || m.awaiting) return;
      this.relinked(op, m, t);
      this.changed(op);
      if (MEMBER_FINAL.has(m.state) || !this.ops.has(op.id)) return;
    }
    // Members held for one that could not be reached (its data link lost, its data old): released
    // once every one can be.
    if (op.members.some((x) => x.state === 'waiting') && this.evaluate(op)) this.changed(op);
    if (m.airborne && !t.inAir && !t.armed) {
      // Landed: it completed the operation – at the end of its mission, or brought home by the
      // operation ("Return all", "Land all"). Down before that by itself (its failsafe, a switch
      // the operation had not judged yet): it left the operation.
      const finished = op.state === 'returning' || m.state === 'returning' || (m.syncPassed >= m.syncTotal && m.seq >= m.total - 1);
      if (!finished) {
        this.detach(op, m, 'Landed before the end of its mission');
        this.evaluate(op);
        this.changed(op);
        return;
      }
      m.state = 'done';
      m.waitingAt = null;
      this.evaluate(op);
      this.changed(op);
      return;
    }
    // Touching down (still armed): nothing to judge.
    if (!t.inAir) return;
    if (op.state === 'returning') {
      if (op.homeward) this.homewardProgress(op, m, t);
      return;
    }
    // Arrival at a hold it has not passed (the drone loiters there by itself until released). What
    // it sent before it took its release – on a slow link, after the release was sent – still shows
    // it there, its mission not moved on yet: that hold is not taken again (released twice, the
    // drone would skip the next one – its climb to its return altitude, or its wait above its home).
    // Still there a while after it answered, its mission not moved on: the release only took it back
    // to its loiter there (switched to HOLD there meanwhile, a resume goes on with the item it is
    // at) – it is released again.
    const settled = m.answeredAt !== null && Date.now() - m.answeredAt >= MODE_GRACE_MS;
    const hold = m.state === 'flying' ? m.holds.find((h) => h.index === m.seq && (h.ordinal >= m.syncPassed || settled)) : undefined;
    if (hold && haversineDistance(t, hold) < 3 && Math.abs(t.altRel - hold.alt) < 2) {
      m.syncPassed = Math.max(m.syncPassed, hold.ordinal + 1);
      m.state = 'waiting';
      m.waitingAt = hold.ordinal;
      this.evaluate(op);
      this.changed(op);
      return;
    }
    if (Date.now() - m.commandAt < MODE_GRACE_MS) return;
    // Waiting drones hold in HOLD mode, or in MISSION mode at a loiter of their own.
    const expected = m.state === 'flying' ? ['MISSION', 'TAKEOFF'] : m.holds.some((h) => h.index === m.seq) ? ['HOLD', 'MISSION'] : ['HOLD'];
    // Mission finished (hold at the end) or returning by the mission's own RTL item.
    if (m.seq >= m.total && ['HOLD', 'RTL', 'LAND'].includes(t.mode)) return;
    if (m.state === 'flying' && (t.mode === 'RTL' || t.mode === 'LAND') && m.syncPassed >= m.syncTotal && m.seq >= m.total - 1) return;
    if (!expected.includes(t.mode)) this.detach(op, m, `Switched to ${t.mode} mode`);
  }

  /**
   * "Return all home": notes the members that reached the current step and starts the next one
   * when every member still taking part has. A member that switches to a mode of its own (a
   * failsafe, a pilot) leaves the operation and is no longer commanded.
   */
  private homewardProgress(op: SwarmRt, m: MemberRt, t: Telemetry): void {
    if (m.state !== 'returning' || !op.homeward) return;
    const alt = m.returnAltM ?? t.altRel;
    const settled = Date.now() - m.commandAt >= MODE_GRACE_MS;
    // Not sent its step yet (see `advance`): it flies on with its mission, or holds – a mode of its
    // own (a failsafe, a pilot) takes it out.
    if (m.owed) {
      if (settled && !OWED_MODES.includes(t.mode)) this.detach(op, m, `Switched to ${t.mode} mode`);
      return;
    }
    const expected = op.homeward === 'land' ? ['LAND'] : ['GUIDED', 'HOLD'];
    if (settled && !expected.includes(t.mode)) {
      this.detach(op, m, `Switched to ${t.mode} mode`);
      return;
    }
    if (op.homeward === 'land') return;
    const home = m.home ?? t;
    if (!m.homewardReady) m.homewardReady = op.homeward === 'climb' ? Math.abs(t.altRel - alt) < 1.5 : haversineDistance(t, home) < 3 && Math.abs(t.altRel - alt) < 1.5;
    this.homewardNext(op);
  }

  /** Starts the next step of "return all home" once every member still taking part is ready. */
  private homewardNext(op: SwarmRt): void {
    if (op.state !== 'returning' || !op.homeward || op.homeward === 'land') return;
    const going = op.members.filter((x) => x.state === 'returning');
    if (!going.length || !going.every((x) => x.homewardReady && !x.owed)) return;
    const next: HomewardStep = op.homeward === 'climb' ? 'home' : 'land';
    op.homeward = next;
    op.message = next === 'home' ? 'Flying home, each drone at its own altitude' : 'Landing';
    // Sent once clear of where the others may go – one whose data link is lost (it got there
    // before) once it is back (see `advance`).
    for (const x of going) {
      x.homewardReady = false;
      this.owe(op, x, next);
    }
    this.changed(op);
    void this.advance(op);
  }

  /** A drone that left its operation reached one of the operation's holds: on it goes. */
  private releaseHold(droneId: string, rel: NonNullable<ReturnType<SwarmService['released']['get']>>, t: Telemetry): void {
    // Landed, or flying in an operation again (as an active member – a detached one is on its own).
    const op = this.opOf(droneId);
    const member = op?.members.find((x) => x.droneId === droneId);
    if ((!t.inAir && !t.armed) || (member && !MEMBER_FINAL.has(member.state))) {
      this.released.delete(droneId);
      this.prune();
      return;
    }
    // Ended on its way home, or owed the landing: told so once it can be (its data new) and that is
    // clear of where the other drones of its operation may go – tried again a second later. A
    // member's command since takes it over (see `onCommanded`).
    if (rel.owed) {
      if (rel.pending || Date.now() - rel.triedAt < 1000 || this.deps.hub.dataLate(droneId)) return;
      rel.triedAt = Date.now();
      const what = rel.owed;
      const vol = rel.ways.volume(droneId, what, this.deps.hub.linkTiming(droneId));
      if (!vol || rel.ways.blocker(vol)) return;
      rel.pending = true;
      const token = rel.ways.sent(droneId, what, vol.all);
      void this.deps.hub.sendCommand(rel.orgId, droneId, rel.actor, what, {}, null, { audit: false, swarm: true }).then((r) => {
        rel.pending = false;
        rel.triedAt = Date.now();
        const ok = r.result === 'accepted' || r.result === 'completed' || r.result === 'in_progress';
        rel.ways.answered(droneId, token, ok ? true : !r.delivered || (this.deps.hub.isOnline(droneId) && r.result !== 'timeout') ? false : null);
        // Taken: it goes home (or lands) – its holds are behind it.
        if (ok && rel.owed === what && this.released.get(droneId) === rel) {
          this.released.delete(droneId);
          this.prune();
        }
      });
      return;
    }
    // Told to stop since (hold, land, return, pause – by a member, or a loop): no hold is released
    // before the drone has taken the stop – answered it, and said a mode other than MISSION since –
    // or a member has set it flying its mission again (see `onCommanded`). One whose stop timed out,
    // or was refused, and that goes on flying its mission waits at the next hold.
    const sent = this.deps.hub.stopsSentTo(droneId);
    if (sent !== rel.stops) {
      if (!this.deps.hub.stopUnanswered(droneId) && t.mode !== 'MISSION') rel.stops = sent;
      return;
    }
    // A stop sent to it before (the operation's own) not answered yet: what it says is from before
    // the stop – its mission is not resumed (answered, what it says next is after it).
    if (rel.pending || t.mode !== 'MISSION' || this.deps.hub.stopUnanswered(droneId)) return;
    // Where the drone is in its mission: as it says now (also after its link was lost), else as
    // last heard.
    const live = this.deps.hub.droneState(droneId)?.mission;
    const seq = live && live.total === rel.total ? live.seq : rel.seq;
    // Released already: what it says before its progress moves on is not a new arrival there – until
    // a while after it answered: still there then, its mission not moved on, the release only took
    // it back to its loiter there (or it refused it): it is released again.
    const hold = rel.holds.find((h) => h.index === seq && (h.index !== rel.releasedAt || Date.now() - rel.answeredAt >= MODE_GRACE_MS));
    if (!hold || haversineDistance(t, hold) >= 3 || Math.abs(t.altRel - hold.alt) >= 2) return;
    // What it sent is old (its uplink is slow): on it goes once it is new.
    if (this.deps.hub.dataLate(droneId)) return;
    // On it goes once its way on is clear of where the other drones of its operation may go (one at
    // a time where their ways overlap) – tried again at what it says next, a little later.
    if (Date.now() - rel.triedAt < 250) return;
    rel.triedAt = Date.now();
    const vol = rel.ways.volume(droneId, 'resume', this.deps.hub.linkTiming(droneId));
    if (!vol || rel.ways.blocker(vol)) return;
    rel.pending = true;
    rel.releasedAt = hold.index;
    const token = rel.ways.sent(droneId, 'resume', vol.all);
    void this.deps.hub
      .sendCommand(rel.orgId, droneId, rel.actor, 'mission_resume', {}, null, { audit: false, swarm: true })
      .then((r) => {
        const ok = r.result === 'accepted' || r.result === 'completed' || r.result === 'in_progress';
        rel.ways.answered(droneId, token, ok ? true : !r.delivered || (this.deps.hub.isOnline(droneId) && r.result !== 'timeout') ? false : null);
      })
      .finally(() => {
        rel.pending = false;
        // Taken or not (a refusal is tried again then – not at every update it sends).
        rel.answeredAt = Date.now();
      });
  }

  /**
   * Remembers a member leaving its operation in the air, for its holds ahead to be released – or,
   * ended on its way home or owed the landing (`owed`), to be told so (see `releaseHold`).
   * `releasedAt`: the hold (item) it was released from as the operation ended.
   */
  private release(op: SwarmRt, m: MemberRt, opts: { owed?: 'rtl' | 'land'; releasedAt?: number } = {}): void {
    // Entries of drones never heard of again do not pile up.
    for (const [id, r] of this.released) if (Date.now() - r.at > 12 * 3_600_000) this.released.delete(id);
    // In the air: by its telemetry, or – its link just lost, the connection gone – by the last of it.
    const inAir = this.deps.hub.droneState(m.droneId)?.telemetry?.inAir ?? m.inAir;
    if (!inAir || (!opts.owed && !m.holds.some((h) => h.index >= m.seq))) return;
    // A stop sent by a member since the operation's own last stop of it is not forgotten (`MemberRt.stops`).
    const stops = m.stops ?? this.deps.hub.stopsSentTo(m.droneId);
    const released = opts.releasedAt ?? null;
    this.released.set(m.droneId, {
      orgId: op.orgId,
      actor: op.actor,
      holds: m.holds,
      seq: m.seq,
      total: m.total,
      pending: false,
      releasedAt: released,
      answeredAt: released === null ? 0 : Date.now(),
      at: Date.now(),
      stops,
      ways: op.ways,
      owed: opts.owed ?? null,
      triedAt: 0,
    });
  }

  private detachDrone(droneId: string, reason: string): void {
    const op = this.opOf(droneId);
    const m = op?.members.find((x) => x.droneId === droneId);
    if (op && m) this.detach(op, m, reason);
  }

  private detach(op: SwarmRt, m: MemberRt, reason: string): void {
    if (MEMBER_FINAL.has(m.state) || FINAL.has(op.state)) return;
    m.state = 'detached';
    m.waitingAt = null;
    m.message = reason;
    this.setOwed(op, m, null);
    this.release(op, m);
    if (op.state !== 'ready' && op.state !== 'uploading') {
      this.deps.notifications.create(op.orgId, {
        level: 'warning',
        category: 'swarm',
        code: 'swarm_member_detached',
        droneId: m.droneId,
        title: 'Drone left the swarm',
        message: `${m.name} left "${op.name}": ${reason}. The other drones continue without waiting for it.`,
        data: { swarmId: op.id },
      });
    }
    this.evaluate(op);
    this.homewardNext(op);
    this.changed(op);
  }

  private finish(op: SwarmRt, state: SwarmState, message: string, rel?: ReadonlyMap<MemberRt, { owed?: 'rtl' | 'land'; releasedAt?: number }>): void {
    op.state = state;
    op.message = message;
    // Nothing is owed by the operation any more (an ended one's way home: see `releaseHold`).
    for (const m of op.members) op.ways.owes(m.droneId, false);
    for (const m of op.members) if (!MEMBER_FINAL.has(m.state)) this.release(op, m, rel?.get(m));
    for (const m of op.members) if (this.byDrone.get(m.droneId) === op.id) this.byDrone.delete(m.droneId);
    this.ops.delete(op.id);
    this.prune();
    if (state !== 'aborted' || op.members.some((m) => m.airborne)) {
      this.deps.notifications.create(op.orgId, {
        level: state === 'completed' ? 'info' : 'warning',
        category: 'swarm',
        code: `swarm_${state}`,
        title: `Swarm operation ${state}`,
        message: `"${op.name}": ${message}.`,
        data: { swarmId: op.id },
      });
    }
    this.changed(op);
  }

  private lastPublishedState = new Map<string, SwarmState>();

  /** Persists and pushes the operation; completes it when every drone is done or detached. */
  private changed(op: SwarmRt): void {
    if (!FINAL.has(op.state) && op.state !== 'uploading' && op.state !== 'ready' && op.members.every((m) => MEMBER_FINAL.has(m.state))) {
      const done = op.members.filter((m) => m.state === 'done').length;
      this.finish(op, done ? 'completed' : 'failed', done ? `${done} of ${op.members.length} drones completed the operation` : 'No drone completed the operation');
      return;
    }
    op.updatedAt = nowIso();
    this.deps.db.run('UPDATE swarm_operations SET state = ?, message = ?, members = ?, updated_at = ? WHERE id = ?', op.state, op.message, JSON.stringify(op.members), op.updatedAt, op.id);
    const dto = this.dto(op);
    this.deps.hub.broadcast(op.orgId, { type: 'swarm', swarm: dto });
    if (this.lastPublishedState.get(op.id) !== op.state) {
      this.lastPublishedState.set(op.id, op.state);
      this.deps.webhooks.emit(op.orgId, 'swarm.updated', { swarm: dto });
      if (FINAL.has(op.state)) this.lastPublishedState.delete(op.id);
    }
  }

  // =======================================================================================
  // Queries
  // =======================================================================================

  private dto(op: SwarmRt): SwarmDto {
    return {
      id: op.id,
      name: op.name,
      baseMissionId: op.baseMissionId,
      options: op.options,
      state: op.state,
      message: op.message,
      members: op.members.map(memberDto),
      createdBy: op.createdBy,
      createdByName: op.createdByName,
      createdAt: op.createdAt,
      updatedAt: op.updatedAt,
    };
  }

  private rowDto(r: any): SwarmDto {
    const live = this.ops.get(r.id);
    if (live) return this.dto(live);
    return {
      id: r.id,
      name: r.name,
      baseMissionId: r.base_mission_id,
      options: parseJson(r.options, { mode: 'formation' }),
      state: r.state,
      message: r.message,
      members: parseJson<SwarmMemberDto[]>(r.members, []).map(memberDto),
      createdBy: r.created_by,
      createdByName: r.created_by_name ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  list(orgId: string, limit = 20): SwarmDto[] {
    return this.deps.db
      .all(`SELECT s.*, u.name AS created_by_name FROM swarm_operations s LEFT JOIN users u ON u.id = s.created_by WHERE s.org_id = ? ORDER BY s.created_at DESC LIMIT ?`, orgId, limit)
      .map((r) => this.rowDto(r));
  }

  get(orgId: string, id: string): SwarmDto {
    const r = this.deps.db.get(`SELECT s.*, u.name AS created_by_name FROM swarm_operations s LEFT JOIN users u ON u.id = s.created_by WHERE s.id = ? AND s.org_id = ?`, id, orgId);
    if (!r) throw notFound('Swarm operation');
    return this.rowDto(r);
  }
}
