import type { AirspaceCheckDto, AirspaceZoneDto, ConflictDto, MissionPlan, Role } from '@athena-sky/shared';
import { can, maxOf, missionPath, missionSpanRefusal, missionStats, type Shape } from '@athena-sky/shared';
import type { Db } from '../db/database';
import { audit } from '../lib/audit';
import { HttpError, badRequest, forbidden } from '../lib/errors';
import { runAtOnce, runSliced, type Steps } from '../lib/slice';
import { activeReservationsSteps } from './airspace-service';
import { checkVolumeSteps, verdictOf } from './geometry';
import { grow, shapeBox } from './zone-index';
import type { AirspaceService } from './providers';

export interface MissionCheckOptions {
  /** The drone that will fly the mission (flags reservations the organisation holds for its other drones). */
  droneId?: string | null;
  startAt?: Date;
  endAt?: Date;
  /** Half-width of the flight corridor around the path (m). */
  bufferM?: number;
  /** The organisation's zones, read before (see `AirspaceService.zonesReady`). */
  zonesAtHand?: AirspaceZoneDto[];
}

/**
 * Checks an operation volume of an organisation against its airspace zones and hazards and the
 * approved reservations of every operator. Another operator's reservation blocks. The
 * organisation's own approved authorisations are its permission to fly there, not a conflict –
 * except one held for a different drone than the one that will fly, which is flagged for review
 * (two of its drones in the same airspace at the same time).
 */
export function* checkOrgVolumeSteps(
  db: Db,
  airspace: AirspaceService,
  orgId: string,
  shape: Shape,
  floorM: number,
  ceilingM: number,
  window: { from: number; to: number },
  opts: { droneId?: string | null; excludeReservationId?: string; zones?: boolean; zonesAtHand?: AirspaceZoneDto[] } = {},
): Steps<ConflictDto[]> {
  // Only reservations reaching into the volume's box can overlap it.
  const reservations = yield* activeReservationsSteps(db, new Date(window.from).toISOString(), new Date(window.to).toISOString(), opts.excludeReservationId, grow(shapeBox(shape), 1));
  const conflicts = yield* checkVolumeSteps(
    shape,
    floorM,
    ceilingM,
    window,
    opts.zones === false ? [] : (opts.zonesAtHand ?? airspace.zones(orgId)),
    reservations.filter((r) => r.orgId !== orgId),
  );
  const droneId = opts.droneId ?? null;
  if (droneId) {
    // (One of a drone deleted since is for no other drone: never one of the whole organisation.)
    const ownOtherDrones = reservations.filter((r) => r.orgId === orgId && ((r.droneId && r.droneId !== droneId) || r.droneDeleted));
    for (const c of yield* checkVolumeSteps(shape, floorM, ceilingM, window, [], ownOtherDrones)) {
      const r = ownOtherDrones.find((x) => x.id === c.id);
      const ref = r?.reference ?? c.name;
      const forWhom = r?.droneName ? ` for ${r.droneName}` : r?.droneDeleted ? ' for a drone deleted since' : ' for another drone';
      conflicts.push({ ...c, name: ref, severity: 'review', message: `Overlaps your authorisation ${ref}${forWhom}` });
    }
  }
  // Another operator's private reservation is reported without anything that identifies it.
  const privateIds = new Set(reservations.filter((r) => r.orgId !== orgId && r.isPublic === false).map((r) => r.id));
  const rank = { blocking: 0, review: 1, advisory: 2 } as const;
  return conflicts
    .map((c) => (c.id && privateIds.has(c.id) ? { kind: c.kind, severity: c.severity, name: c.name, message: c.message } : c))
    .sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/** `checkOrgVolumeSteps` at once (tests, small volumes). */
export function checkOrgVolume(...args: Parameters<typeof checkOrgVolumeSteps>): ConflictDto[] {
  return runAtOnce(checkOrgVolumeSteps(...args));
}

/**
 * `checkOrgVolumeSteps` a slice at a time, the organisation's zones read first (in slices too, see
 * `AirspaceService.zonesReady`) and kept for the check – however long it waits for its turn, they
 * are never read again at once: a long corridor among many large zones never holds the event loop.
 */
export async function checkOrgVolumeAsync(...args: Parameters<typeof checkOrgVolumeSteps>): Promise<ConflictDto[]> {
  const [db, airspace, orgId, shape, floorM, ceilingM, window, opts = {}] = args;
  const zonesAtHand = opts.zones === false ? [] : await airspace.zonesReady(orgId);
  return runSliced(checkOrgVolumeSteps(db, airspace, orgId, shape, floorM, ceilingM, window, { ...opts, zonesAtHand }));
}

/**
 * Checks a mission's flight corridor (from take-off, up to its highest point) with
 * `checkOrgVolume`, from now for the mission's estimated duration (×1.5, at least 10 min).
 * Null when the mission has no flight path; refused (400) for one whose route or geofence goes on
 * round a pole (or the world) more than twice, as every shape checked (`missionSpanRefusal`;
 * `validateMission` says so too) – such a mission is never flown.
 */
export function* checkMissionAirspaceSteps(db: Db, airspace: AirspaceService, orgId: string, plan: MissionPlan, opts: MissionCheckOptions = {}): Steps<AirspaceCheckDto | null> {
  const refusal = missionSpanRefusal(plan);
  if (refusal) throw badRequest(refusal);
  const path = missionPath(plan);
  if (path.length < 2) return null;
  const start = opts.startAt ?? new Date();
  const end = opts.endAt ?? new Date(start.getTime() + Math.max(600, missionStats(plan).estimatedTimeS * 1.5) * 1000);
  const conflicts = yield* checkOrgVolumeSteps(db, airspace, orgId, { kind: 'line', line: path, radiusM: opts.bufferM ?? 30 }, 0, maxOf(path.map((p) => p.alt)), { from: start.getTime(), to: end.getTime() }, { droneId: opts.droneId ?? null, zonesAtHand: opts.zonesAtHand });
  return { conflicts, verdict: verdictOf(conflicts) };
}

/** `checkMissionAirspaceSteps` at once (tests). */
export function checkMissionAirspace(...args: Parameters<typeof checkMissionAirspaceSteps>): AirspaceCheckDto | null {
  return runAtOnce(checkMissionAirspaceSteps(...args));
}

/** `checkMissionAirspaceSteps` a slice at a time, with the zones read before (see `checkOrgVolumeAsync`). */
export async function checkMissionAirspaceAsync(...args: Parameters<typeof checkMissionAirspaceSteps>): Promise<AirspaceCheckDto | null> {
  const [db, airspace, orgId, plan, opts = {}] = args;
  const zonesAtHand = await airspace.zonesReady(orgId);
  return runSliced(checkMissionAirspaceSteps(db, airspace, orgId, plan, { ...opts, zonesAtHand }));
}

export const blockingMessages = (conflicts: ConflictDto[]) => conflicts.filter((c) => c.severity === 'blocking').map((c) => c.message);

/**
 * Refuses to send missions whose airspace check is blocked (prohibited / restricted / temporary
 * restriction areas, other operators' reservations) unless a member allowed to decide on flight
 * authorisations explicitly accepts the conflicts – which is recorded in the audit log.
 * Returns whether blocked conflicts were overridden.
 */
export function enforceMissionAirspace(
  db: Db,
  actor: { orgId: string; userId: string; role: Role },
  missionId: string,
  checks: { droneId: string; label: string | null; check: AirspaceCheckDto | null }[],
  accept: boolean | undefined,
): boolean {
  const blocked = checks.filter((c): c is { droneId: string; label: string | null; check: AirspaceCheckDto } => c.check?.verdict === 'blocked');
  if (!blocked.length) return false;
  const describe = (c: (typeof blocked)[number]) => `${c.label ? `${c.label}: ` : ''}${blockingMessages(c.check.conflicts).join('; ')}`;
  if (!accept) {
    throw new HttpError(409, 'airspace_blocked', `Airspace check blocked – ${blocked.map(describe).join(' | ')}`, {
      drones: blocked.map((c) => ({ droneId: c.droneId, conflicts: c.check.conflicts })),
    });
  }
  if (!can(actor.role, 'authorization.decide')) {
    throw forbidden('Only an owner or administrator can override a blocked airspace check: it takes both flying the drones and deciding on flight authorisations');
  }
  audit(db, actor.orgId, actor.userId, 'mission.airspace_override', missionId, {
    drones: blocked.map((c) => ({ droneId: c.droneId, conflicts: blockingMessages(c.check.conflicts) })),
  });
  return true;
}
