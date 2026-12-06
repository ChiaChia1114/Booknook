import type { AirspaceZoneDto, AuthorizationDto, BBox, PublicReservationDto, ZoneType } from '@athena-sky/shared';
import type { Db } from '../db/database';
import { parseJson } from '../db/database';
import { authShape, type ReservationLike } from './geometry';
import { boxesOverlap, shapeBox } from './zone-index';
import { runAtOnce, type Steps } from '../lib/slice';
import { inEffectRow, inEffectSteps } from './in-effect';
import { feedOrigin, storedIso } from '../lib/util';

export function zoneDto(r: any): AirspaceZoneDto {
  return {
    id: r.id,
    name: r.name,
    type: r.type as ZoneType,
    geometry: parseJson(r.geometry, { kind: 'polygon', polygon: [] }),
    floorM: r.floor_m,
    ceilingM: r.ceiling_m,
    // As `toISOString()` writes them (one stored by an earlier release as it was sent – with an
    // offset of hours alone, or a leap second, say – read as the instant it is; migration 27 wrote
    // them so). One that could not be read at all bounds nothing: the zone is in force without it.
    activeFrom: r.active_from === null ? null : storedIso(r.active_from),
    activeTo: r.active_to === null ? null : storedIso(r.active_to),
    source: r.source,
    notes: r.notes,
    createdAt: r.created_at,
    readOnly: false,
  };
}

/** Zones stored for an organisation (the built-in provider – see providers.ts). */
export function listZones(db: Db, orgId: string): AirspaceZoneDto[] {
  return db.all('SELECT * FROM airspace_zones WHERE org_id = ? ORDER BY name', orgId).map(zoneDto);
}

const AUTH_COLUMNS = 'a.*, d.name AS drone_name, u.name AS requester_name, du.name AS decider_name, cu.name AS canceller_name, o.name AS org_name';
const AUTH_JOINS = `
  LEFT JOIN drones d ON d.id = a.drone_id
  LEFT JOIN users u ON u.id = a.requested_by
  LEFT JOIN users du ON du.id = a.decided_by
  LEFT JOIN users cu ON cu.id = a.cancelled_by
  JOIN organisations o ON o.id = a.org_id`;
export const AUTH_SELECT = `SELECT ${AUTH_COLUMNS}
  FROM authorizations a${AUTH_JOINS}`;

/** `decides`: whether the configured external flight authority decides this request (see AuthorityService.decides). */
export function authorizationDto(r: any, decides = false): AuthorizationDto {
  return {
    id: r.id,
    reference: r.reference,
    geometry: parseJson(r.geometry, { kind: 'cylinder', center: { lat: 0, lon: 0 }, radiusM: 0 }),
    maxAltM: r.max_alt_m,
    startAt: r.start_at,
    endAt: r.end_at,
    status: r.status,
    droneId: r.drone_id,
    droneName: r.drone_name ?? null,
    droneDeleted: r.drone_deleted === 1,
    missionId: r.mission_id,
    requestedBy: r.requested_by,
    requesterName: r.requester_name ?? null,
    conflicts: parseJson(r.conflicts, []),
    decisionReason: r.decision_reason,
    decidedBy: r.decided_by,
    deciderName: r.decider_name ?? null,
    decidedAt: r.decided_at,
    approvedAt: r.approved_at ?? null,
    cancelledAt: r.cancelled_at ?? null,
    cancelledBy: r.cancelled_by ?? null,
    cancellerName: r.canceller_name ?? null,
    cancelReason: r.cancel_reason ?? null,
    isPublic: r.is_public === 1,
    createdAt: r.created_at,
    authority: r.authority ?? null,
    authorityOrigin: feedOrigin(r.authority_id),
    authorityRef: r.authority_ref ?? null,
    authorityUrl: r.authority_url ?? null,
    authorityState: r.authority_state ?? null,
    authorityError: r.authority_error ?? null,
    authorityDecides: decides,
  };
}

/**
 * Approved reservations from every organisation overlapping a window – airspace is
 * shared, so a reservation by one operator blocks overlapping requests by others.
 */
const reservationOf = (r: any): ReservationLike => ({
  id: r.id,
  orgId: r.org_id,
  droneId: r.drone_id ?? null,
  droneDeleted: r.drone_deleted === 1,
  droneName: r.drone_name ?? null,
  isPublic: r.is_public === 1,
  reference: r.reference,
  geometry: parseJson(r.geometry, { kind: 'cylinder', center: { lat: 0, lon: 0 }, radiusM: 0 }),
  maxAltM: r.max_alt_m,
  startAt: r.start_at,
  endAt: r.end_at,
  operator: r.org_name,
});

/**
 * The approved reservations (authorisations) of every operator in effect at some time of
 * [from, to] – found by their end (the ended ones never read: see in-effect.ts) and read one by
 * one, in steps (see `runSliced`); with `near`, only those whose box (their radius included)
 * overlaps it.
 */
export function* activeReservationsSteps(db: Db, from: string, to: string, excludeId?: string, near?: BBox): Steps<ReservationLike[]> {
  const out: ReservationLike[] = [];
  const q = { status: 'approved' };
  for (const key of yield* inEffectSteps(db, { ...q, from, to })) {
    const r = inEffectRow<any>(db, key, q, AUTH_COLUMNS, AUTH_JOINS);
    yield;
    if (!r || r.id === excludeId) continue;
    const res = reservationOf(r);
    if (near && !boxesOverlap(shapeBox(authShape(res.geometry)), near)) continue;
    out.push(res);
  }
  return out;
}

/** `activeReservationsSteps` at once. */
export function activeReservations(db: Db, from: string, to: string, excludeId?: string): ReservationLike[] {
  return runAtOnce(activeReservationsSteps(db, from, to, excludeId));
}

/** A reservation as the public safety map shows it (row of `authorizations` with `org_name`). */
export function publicReservationDto(r: any): PublicReservationDto {
  return {
    reference: r.reference,
    operator: r.org_name,
    geometry: parseJson(r.geometry, { kind: 'cylinder', center: { lat: 0, lon: 0 }, radiusM: 0 }),
    maxAltM: r.max_alt_m,
    startAt: r.start_at,
    endAt: r.end_at,
  };
}
