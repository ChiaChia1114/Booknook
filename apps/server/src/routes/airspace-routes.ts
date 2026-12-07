import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import { Nullable } from '../lib/schema';
import type { AirspaceCheckDto, AuthGeometry, AuthorizationDto, ZoneType } from '@athena-sky/shared';
import { ZONE_TYPES, isValidLatLon } from '@athena-sky/shared';
import type { AppContext } from '../context';
import { orgAccess, requireAuth } from '../auth/auth';
import { audit } from '../lib/audit';
import { badRequest, conflict, forbidden, notFound, refuseWhileDeleted } from '../lib/errors';
import { nowIso, parseDate, uuid } from '../lib/util';
import { authShape, parseAuthGeometry, parseZoneGeometry, verdictOf, zonePoints } from '../airspace/geometry';
import { checkOrgVolumeAsync } from '../airspace/mission-check';
import { AUTH_SELECT, authorizationDto, zoneDto } from '../airspace/airspace-service';
import { authBox } from '../airspace/auth-box';
import { MAP_MAX_POINTS, MAP_MAX_RESERVATIONS, PublicMap, parseMapArea } from '../airspace/public-map';
import { zoneDefaults } from '../airspace/geojson';
import { runSliced } from '../lib/slice';
import { afterWhere, skipSteps, type IndexedList } from '../lib/keyset';
import { decisions, ownerOfWork, turns } from '../lib/turns';
import { indexPages, partsBody, rowsInParts } from '../lib/json-parts';
import type { GeoJsonFeedProvider } from '../airspace/providers';
import { chargeTiles } from '../geo/tile-store';
import { can } from '@athena-sky/shared';

const OrgParams = Type.Object({ orgId: Type.String({ format: 'uuid' }) });
/** Most authorisation requests listed at a time (the most recent first). */
const AUTH_LIST_MAX = 10_000;
/** Authorisations read per query of a list (each then read by itself). */
const AUTH_PAGE = 100;
const AuthListQuery = Type.Object({
  status: Type.Optional(Type.String({ maxLength: 20 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: AUTH_LIST_MAX, description: 'Requests listed (default 500)' })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000_000, description: 'Requests skipped (the most recent first)' })),
  active: Type.Optional(Type.Boolean({ description: 'Only requests still pending or approved whose window has not ended (what the airspace map draws)' })),
});
const ZoneTypeSchema = Type.Union(ZONE_TYPES.map((t) => Type.Literal(t)));
const ZoneBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
  type: ZoneTypeSchema,
  geometry: Type.Unknown(),
  floorM: Type.Optional(Type.Number({ minimum: -500, maximum: 20000 })),
  ceilingM: Type.Optional(Type.Number({ minimum: 0, maximum: 20000 })),
  activeFrom: Type.Optional(Nullable(Type.String({ format: 'date-time' }))),
  activeTo: Type.Optional(Nullable(Type.String({ format: 'date-time' }))),
  notes: Type.Optional(Type.String({ maxLength: 2000 })),
});
const ZonePatch = Type.Partial(ZoneBody);
const CheckBody = Type.Object({
  geometry: Type.Unknown(),
  maxAltM: Type.Number({ minimum: 1, maximum: 10000 }),
  startAt: Type.String({ format: 'date-time' }),
  endAt: Type.String({ format: 'date-time' }),
  droneId: Type.Optional(Type.String({ format: 'uuid', description: 'Drone that will fly (flags your reservations for other drones)' })),
});
const AuthBody = Type.Object({
  geometry: Type.Unknown(),
  maxAltM: Type.Number({ minimum: 1, maximum: 10000 }),
  startAt: Type.String({ format: 'date-time' }),
  endAt: Type.String({ format: 'date-time' }),
  droneId: Type.Optional(Nullable(Type.String({ format: 'uuid' }))),
  missionId: Type.Optional(Nullable(Type.String({ format: 'uuid' }))),
  isPublic: Type.Optional(Type.Boolean()),
});
const DecisionBody = Type.Object({
  decision: Type.Union([Type.Literal('approve'), Type.Literal('reject')]),
  reason: Type.Optional(Type.String({ maxLength: 1000 })),
});

const SafetyMapQuery = Type.Object({
  from: Type.Optional(Type.String({ maxLength: 64, description: 'Start of the window (ISO 8601 date and time with its time zone; default: the start of this minute)' })),
  to: Type.Optional(Type.String({ maxLength: 64, description: 'End of the window (default: 7 days after its start; 31 days at most)' })),
  bbox: Type.Optional(Type.String({ maxLength: 200, description: 'Only those whose volume is in this area – west,south,east,north in degrees (a west beyond its east: across the antimeridian; longitudes up to ±1000000, a map panned round the world); answered as written; default: everywhere' })),
});
const tag = { tags: ['airspace'] };

function window(startAt: string, endAt: string): { start: Date; end: Date } {
  const start = parseDate(startAt, 'startAt');
  const end = parseDate(endAt, 'endAt');
  if (end.getTime() <= start.getTime()) throw badRequest('endAt must be after startAt');
  if (end.getTime() - start.getTime() > 7 * 86_400_000) throw badRequest('Operation window cannot exceed 7 days');
  if (end.getTime() < Date.now()) throw badRequest('Operation window is in the past');
  return { start, end };
}

const reference = () => `ATH-${randomBytes(4).toString('hex').toUpperCase()}`;

/** How far in the past an authorisation request may start (a form filled in a few minutes ago). */
const AUTH_START_TOLERANCE_MS = 5 * 60_000;

/**
 * An organisation's open authorisations – requested or in effect, not yet ended – at most, and the
 * points of their volumes in all (a corridor's line; a cylinder: 1): every check, the live monitor
 * and the flights' compliance go through them.
 */
export const MAX_ORG_OPEN_AUTHORIZATIONS = 1000;
export const MAX_ORG_AUTHORIZATION_POINTS = 200_000;
/** Points of an authorisation's volume (see `MAX_ORG_AUTHORIZATION_POINTS`). */
export const authPoints = (g: AuthGeometry): number => (g.kind === 'corridor' ? g.line.length : 1);

/** A zone's active window must start before it ends (a zone that is never active is a mistake). */
function checkWindow(from: string | null, to: string | null): void {
  if (from && to && Date.parse(from) >= Date.parse(to)) throw badRequest('activeTo must be after activeFrom');
}

/** A time of a zone's active window as it is stored – as `toISOString()` writes it (400 if it is none). */
const windowTime = (v: string | null | undefined, field: string): string | null => (v ? parseDate(v, field).toISOString() : null);

/** Most airspace zones an organisation keeps. */
export const MAX_ORG_ZONES = 2000;
/** Most points (vertices; one for a circle) of an organisation's zones together. */
export const MAX_ORG_ZONE_POINTS = 200_000;

export function registerAirspaceRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db, webhooks } = ctx;
  /**
   * An organisation keeps at most MAX_ORG_ZONES airspace zones, of MAX_ORG_ZONE_POINTS points in
   * all (every check may go through them all): `more` zones of `morePoints` points (in place of
   * `lessPoints`) fit?
   */
  /**
   * The changes of an organisation's zones, one after another: whether one fits (see roomForZones)
   * is decided with every change before it stored (and its zones at hand) – two requests at once
   * never both fit in the room of one.
   */
  const zoneEdits = new Map<string, Promise<void>>();
  const editZones = <T>(orgId: string, edit: () => Promise<T>): Promise<T> => {
    const run = (zoneEdits.get(orgId) ?? Promise.resolve()).then(edit);
    const done = run.then(
      () => undefined,
      () => undefined,
    );
    zoneEdits.set(orgId, done);
    void done.then(() => {
      if (zoneEdits.get(orgId) === done) zoneEdits.delete(orgId);
    });
    return run;
  };
  const roomForZones = async (orgId: string, more: number, morePoints: number, lessPoints = 0): Promise<void> => {
    const { n } = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM airspace_zones WHERE org_id = ?', orgId)!;
    if (n + more > MAX_ORG_ZONES) throw conflict(`An organisation can have at most ${MAX_ORG_ZONES} airspace zones (this one has ${n}) – delete some first`);
    const points = await ctx.airspace.orgZonePoints(orgId);
    if (points - lessPoints + morePoints > MAX_ORG_ZONE_POINTS) {
      throw conflict(`An organisation's airspace zones can have at most ${MAX_ORG_ZONE_POINTS} points in all (this one's have ${points}${morePoints ? `, ${morePoints} more were asked for` : ''}) – simplify or delete some first`);
    }
  };

  // --- Zones (airspace data & ground hazards) ------------------------------------------------

  app.get<{ Params: Static<typeof OrgParams> }>('/api/v2/organisations/:orgId/airspace/zones', { schema: { ...tag, summary: 'Airspace zones and ground hazards', params: OrgParams } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId);
    // Read a slice at a time if they are not at hand (and written in parts: see json-parts.ts).
    return ctx.airspace.zonesReady(a.orgId);
  });

  app.get('/api/v2/airspace/providers', { schema: { ...tag, summary: 'Airspace data providers (built-in zones and external feeds) and their status' } }, async (req) => {
    requireAuth(req);
    return ctx.airspace.statuses();
  });

  app.post<{ Params: { providerId: string } }>(
    '/api/v2/airspace/providers/:providerId/refresh',
    { schema: { ...tag, summary: 'Re-download an external airspace feed now (at most once per minute)' } },
    async (req) => {
      requireAuth(req);
      const p = ctx.airspace.provider(req.params.providerId);
      if (!p || p.kind !== 'geojson-feed') throw notFound('Airspace feed');
      await (p as GeoJsonFeedProvider).refreshIfOlderThan(60_000);
      return p.status();
    },
  );

  app.post<{ Params: Static<typeof OrgParams>; Body: Static<typeof ZoneBody> }>(
    '/api/v2/organisations/:orgId/airspace/zones',
    { schema: { ...tag, params: OrgParams, body: ZoneBody } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'airspace.manage');
      const b = req.body;
      const geometry = parseZoneGeometry(b.geometry);
      const d = zoneDefaults(b.type);
      const floor = b.floorM ?? d.floor;
      const ceiling = b.ceilingM ?? d.ceiling;
      if (ceiling <= floor) throw badRequest('ceilingM must be above floorM');
      const activeFrom = windowTime(b.activeFrom, 'activeFrom');
      const activeTo = windowTime(b.activeTo, 'activeTo');
      checkWindow(activeFrom, activeTo);
      const id = uuid();
      await editZones(a.orgId, async () => {
        await roomForZones(a.orgId, 1, zonePoints(geometry));
        db.run(
          `INSERT INTO airspace_zones (id, org_id, name, type, geometry, floor_m, ceiling_m, active_from, active_to, source, notes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)`,
          id,
          a.orgId,
          b.name.trim(),
          b.type,
          JSON.stringify(geometry),
          floor,
          ceiling,
          activeFrom,
          activeTo,
          b.notes ?? '',
          nowIso(),
        );
        await ctx.airspace.changed(a.orgId, [id]);
      });
      audit(db, a.orgId, a.userId, 'airspace.zone.create', id, { name: b.name, type: b.type });
      reply.code(201);
      return zoneDto(db.get('SELECT * FROM airspace_zones WHERE id = ?', id));
    },
  );

  app.post<{ Params: Static<typeof OrgParams>; Body: { geojson: unknown; defaultType?: ZoneType } }>(
    '/api/v2/organisations/:orgId/airspace/zones/import',
    {
      schema: {
        ...tag,
        summary:
          'Import airspace from a GeoJSON FeatureCollection: Polygon (holes are covered), MultiPolygon (one zone per polygon), LineString (property bufferM), Point (property radiusM); properties name, type, floor, ceiling (m), activeFrom, activeTo, notes',
        params: OrgParams,
        body: Type.Object({ geojson: Type.Unknown(), defaultType: Type.Optional(ZoneTypeSchema) }),
      },
    },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'airspace.manage');
      // Read in the planning worker, stored a hundred at a time (see runSliced): a large import never
      // holds up the live connections.
      await roomForZones(a.orgId, 1, 0);
      const { zones: parsed, points, skipped, warnings } = await ctx.planner.run('parseZones', { geojson: req.body.geojson, defaultType: req.body.defaultType ?? 'restricted', maxFeatures: 2000 });
      const ids = parsed.map(() => uuid());
      await editZones(a.orgId, async () => {
        await roomForZones(a.orgId, parsed.length, points);
        await runSliced(
          (function* () {
            for (let i = 0; i < parsed.length; i += 100) {
              if (i) yield;
              db.tx(() => {
                for (let k = i; k < Math.min(parsed.length, i + 100); k++) {
                  const z = parsed[k]!;
                  db.run(
                    `INSERT INTO airspace_zones (id, org_id, name, type, geometry, floor_m, ceiling_m, active_from, active_to, source, notes, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'geojson', ?, ?)`,
                    ids[k],
                    a.orgId,
                    z.name,
                    z.type,
                    z.geometryJson,
                    z.floorM,
                    z.ceilingM,
                    z.activeFrom,
                    z.activeTo,
                    z.notes,
                    nowIso(),
                  );
                }
              });
            }
          })(),
        );
        await ctx.airspace.changed(a.orgId, ids);
      });
      const imported = parsed.length;
      audit(db, a.orgId, a.userId, 'airspace.zone.import', null, { imported, skipped: skipped.length });
      reply.code(201);
      return { imported, skipped, warnings };
    },
  );

  app.patch<{ Params: { orgId: string; zoneId: string }; Body: Static<typeof ZonePatch> }>(
    '/api/v2/organisations/:orgId/airspace/zones/:zoneId',
    { schema: { ...tag, body: ZonePatch } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'airspace.manage');
      if (req.params.zoneId.startsWith('feed:')) throw conflict('Zones from an external airspace feed are read-only');
      return editZones(a.orgId, async () => {
        // As it is now (after any change before this one).
        const z = db.get<any>('SELECT * FROM airspace_zones WHERE id = ? AND org_id = ?', req.params.zoneId, a.orgId);
        if (!z) throw notFound('Zone');
        const b = req.body;
        const floor = b.floorM ?? z.floor_m;
        const ceiling = b.ceilingM ?? z.ceiling_m;
        if (ceiling <= floor) throw badRequest('ceilingM must be above floorM');
        const activeFrom = b.activeFrom === undefined ? zoneDto(z).activeFrom : windowTime(b.activeFrom, 'activeFrom');
        const activeTo = b.activeTo === undefined ? zoneDto(z).activeTo : windowTime(b.activeTo, 'activeTo');
        checkWindow(activeFrom, activeTo);
        const geometry = b.geometry === undefined ? null : parseZoneGeometry(b.geometry);
        if (geometry) await roomForZones(a.orgId, 0, zonePoints(geometry), zonePoints(zoneDto(z).geometry));
        db.run(
          'UPDATE airspace_zones SET name = ?, type = ?, geometry = ?, floor_m = ?, ceiling_m = ?, active_from = ?, active_to = ?, notes = ? WHERE id = ?',
          b.name?.trim() ?? z.name,
          b.type ?? z.type,
          geometry ? JSON.stringify(geometry) : z.geometry,
          floor,
          ceiling,
          activeFrom,
          activeTo,
          b.notes ?? z.notes,
          z.id,
        );
        await ctx.airspace.changed(a.orgId, [z.id]);
        return zoneDto(db.get('SELECT * FROM airspace_zones WHERE id = ?', z.id));
      });
    },
  );

  app.delete<{ Params: { orgId: string; zoneId: string } }>('/api/v2/organisations/:orgId/airspace/zones/:zoneId', { schema: tag }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId, 'airspace.manage');
    if (req.params.zoneId.startsWith('feed:')) throw conflict('Zones from an external airspace feed are read-only');
    await editZones(a.orgId, async () => {
      if (db.run('DELETE FROM airspace_zones WHERE id = ? AND org_id = ?', req.params.zoneId, a.orgId).changes === 0) throw notFound('Zone');
      await ctx.airspace.changed(a.orgId, [req.params.zoneId]);
    });
    audit(db, a.orgId, a.userId, 'airspace.zone.delete', req.params.zoneId);
    return { ok: true };
  });

  // --- Checks & real-time flight authorisation -------------------------------------------------

  app.post<{ Params: Static<typeof OrgParams>; Body: Static<typeof CheckBody> }>(
    '/api/v2/organisations/:orgId/airspace/check',
    { schema: { ...tag, summary: 'Check a cylinder/corridor volume against zones, hazards and reservations', params: OrgParams, body: CheckBody } },
    async (req): Promise<AirspaceCheckDto> => {
      const a = orgAccess(db, req, req.params.orgId);
      const geometry = parseAuthGeometry(req.body.geometry);
      const { start, end } = window(req.body.startAt, req.body.endAt);
      const conflicts = await checkOrgVolumeAsync(db, ctx.airspace, a.orgId, authShape(geometry), 0, req.body.maxAltM, { from: start.getTime(), to: end.getTime() }, { droneId: req.body.droneId ?? null });
      return { conflicts, verdict: verdictOf(conflicts) };
    },
  );

  app.get<{ Params: Static<typeof OrgParams>; Querystring: Static<typeof AuthListQuery> }>(
    '/api/v2/organisations/:orgId/airspace/authorizations',
    {
      schema: {
        ...tag,
        summary: 'Flight authorisation requests, the most recent first (500 unless `limit` says otherwise); the X-Total-Count header gives how many there are in all',
        params: OrgParams,
        querystring: AuthListQuery,
      },
    },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId);
      const status = req.query.status || null;
      const active = req.query.active ? 1 : 0;
      const limit = req.query.limit ?? 500;
      const offset = req.query.offset ?? 0;
      const now = nowIso();
      const where = "a.org_id = ? AND (? IS NULL OR a.status = ?) AND (? = 0 OR (a.status IN ('pending', 'approved') AND a.end_at > ?))";
      const args = [a.orgId, status, status, active, now];
      // The order first (ids only), then each request by itself – written as it goes (see
      // json-parts.ts): many requests with long corridors and many conflicts never hold the server.
      let total: number;
      let ids: string[];
      if (active) {
        // Those pending or approved whose window has not ended – no more than an organisation can have
        // (MAX_ORG_OPEN_AUTHORIZATIONS) – found by their end, however many ended before.
        const statuses = ['pending', 'approved'].filter((s) => status === null || s === status);
        const open = statuses.length === 0
          ? []
          : db.all<{ id: string; created_at: string; rid: number }>(
              `SELECT a.id, a.created_at, a.rowid AS rid FROM authorizations a INDEXED BY authorizations_org_open
                WHERE a.org_id = ? AND a.status IN (${statuses.map(() => '?').join(', ')}) AND a.end_at > ?`,
              a.orgId,
              ...statuses,
              now,
            );
        open.sort((x, y) => (x.created_at > y.created_at ? -1 : x.created_at < y.created_at ? 1 : y.rid - x.rid));
        total = open.length;
        ids = open.slice(offset, offset + limit).map((r) => r.id);
      } else {
        // How many: kept by triggers (migration 29), not counted. A deep page found a step at a time in
        // the index of the list (of one status: in that of the status – see keyset.ts).
        total = db.get<{ n: number }>(
          status === null ? "SELECT COALESCE(SUM(n), 0) AS n FROM list_counts WHERE org_id = ? AND list >= 'auth:' AND list < 'auth;'" : 'SELECT COALESCE(SUM(n), 0) AS n FROM list_counts WHERE org_id = ? AND list = ?',
          a.orgId,
          ...(status === null ? [] : [`auth:${status}`]),
        )!.n;
        const list: IndexedList =
          status === null
            ? { from: 'authorizations a INDEXED BY authorizations_org', col: 'a.created_at', rowid: 'a.rowid', where: 'a.org_id = ?', args: [a.orgId] }
            : { from: 'authorizations a INDEXED BY authorizations_org_status_list', col: 'a.created_at', rowid: 'a.rowid', where: 'a.org_id = ? AND a.status = ?', args: [a.orgId, status] };
        const after = offset === 0 ? null : await runSliced(skipSteps(db, list, offset));
        const from = afterWhere(list, after ?? null);
        ids = after === undefined ? [] : db.all<{ id: string }>(`SELECT a.id FROM ${list.from} WHERE ${list.where}${from.sql} ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`, ...list.args, ...from.args, limit).map((r) => r.id);
      }
      reply.header('x-total-count', String(total));
      // Each read as it is then, if still one the list is for (one decided or cancelled meanwhile – no
      // longer of the status asked for – left out).
      const owner = ownerOfWork();
      const body = rowsInParts(
        owner,
        indexPages(ids.length, AUTH_PAGE),
        (i) => {
          const r = db.get<any>(`${AUTH_SELECT} WHERE a.id = ? AND ${where}`, ids[i], ...args);
          return r ? JSON.stringify(authorizationDto(r, ctx.authority.decides(r))) : null;
        },
        AUTH_PAGE,
      );
      return reply.type('application/json; charset=utf-8').send(body);
    },
  );

  app.post<{ Params: Static<typeof OrgParams>; Body: Static<typeof AuthBody> }>(
    '/api/v2/organisations/:orgId/airspace/authorizations',
    {
      schema: {
        ...tag,
        summary: 'Request real-time flight authorisation (cylinder or corridor). Clear requests are approved instantly and reserve the airspace.',
        params: OrgParams,
        body: AuthBody,
      },
    },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'authorization.request');
      const b = req.body;
      const geometry = parseAuthGeometry(b.geometry);
      const { start, end } = window(b.startAt, b.endAt);
      // An authorisation covers flights from now on: a window starting in the past would make
      // flights already flown look authorised (or another operator's flights look intruding).
      if (start.getTime() < Date.now() - AUTH_START_TOLERANCE_MS) throw badRequest('startAt is in the past – an authorisation can start now at the earliest');
      const known = () => {
        if (b.droneId && !db.get('SELECT 1 FROM drones WHERE id = ? AND org_id = ?', b.droneId, a.orgId)) throw notFound('Drone');
        if (b.missionId && !db.get('SELECT 1 FROM missions WHERE id = ? AND org_id = ?', b.missionId, a.orgId)) throw notFound('Mission');
        // None in an organisation – or for a drone – being deleted: a request recorded meanwhile would
        // keep the deletion from finishing (a drone with an authorisation pending or in effect is not
        // deleted), its flights already gone.
        refuseWhileDeleted(ctx.hub, { orgId: a.orgId, droneId: b.droneId }, { org: 'no airspace can be requested in it', drone: 'no airspace can be requested for it' });
      };
      known();
      const id = uuid();
      const ref = reference();
      // With an external flight authority, requests that pass the local checks are decided there.
      const authority = ctx.authority.authority?.name ?? null;
      const authorityId = ctx.authority.authority?.id ?? null;
      // One decision at a time (members in turn): checked and recorded before the next is checked, so
      // two overlapping requests cannot both be approved – the check itself a slice at a time.
      const release = await decisions.acquire();
      let dto: AuthorizationDto;
      try {
        // Room for it among the organisation's open authorisations (counted in their index).
        const open = db.get<{ n: number; points: number }>(
          `SELECT COUNT(*) AS n, COALESCE(SUM(points), 0) AS points FROM authorizations WHERE org_id = ? AND status IN ('pending', 'approved') AND end_at > ?`,
          a.orgId,
          nowIso(),
        )!;
        if (open.n >= MAX_ORG_OPEN_AUTHORIZATIONS) {
          throw conflict(`An organisation can have at most ${MAX_ORG_OPEN_AUTHORIZATIONS} authorisations requested or in effect (this one has ${open.n}) – cancel some first, or wait until some end`);
        }
        const points = authPoints(geometry);
        const box = authBox(geometry);
        if (open.points + points > MAX_ORG_AUTHORIZATION_POINTS) {
          throw conflict(
            `The volumes of an organisation's authorisations requested or in effect can have at most ${MAX_ORG_AUTHORIZATION_POINTS} points in all (this one's have ${open.points}, ${points} more were asked for) – cancel some first, or wait until some end`,
          );
        }
        const conflicts = await checkOrgVolumeAsync(db, ctx.airspace, a.orgId, authShape(geometry), 0, b.maxAltM, { from: start.getTime(), to: end.getTime() }, { droneId: b.droneId ?? null });
        // What is recorded – long for a long volume among many zones – written out in turns of its
        // own before it is recorded: not in one stretch with the recording and the answer.
        const long = points > 1000 || conflicts.length > 100;
        if (long) await turns.next();
        const geometryJson = JSON.stringify(geometry);
        if (long) await turns.next();
        const conflictsJson = JSON.stringify(conflicts);
        if (long) await turns.next();
        dto = db.tx(() => {
          // As things are now (the check took turns): the drone or the mission deleted meanwhile – or the
          // drone being deleted – is refused.
          known();
          const verdict = verdictOf(conflicts);
          const status = verdict === 'blocked' ? 'rejected' : authority || verdict === 'review' ? 'pending' : 'approved';
          const reason =
            verdict === 'blocked'
              ? `Automatically rejected: ${conflicts.filter((c) => c.severity === 'blocking').map((c) => c.message).join('; ')}`
              : authority
                ? "Awaiting the flight authority's decision"
                : verdict === 'review'
                  ? 'Requires review by a mission manager'
                  : 'Automatically approved – no conflicts';
          const toAuthority = authority !== null && status === 'pending';
          db.run(
            `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, drone_id, mission_id, requested_by,
                                         conflicts, decision_reason, decided_at, is_public, created_at, approved_at, authority, authority_id, authority_state, points,
                                         min_lat, max_lat, min_lon, max_lon)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id,
            a.orgId,
            ref,
            geometryJson,
            b.maxAltM,
            start.toISOString(),
            end.toISOString(),
            status,
            b.droneId ?? null,
            b.missionId ?? null,
            a.userId,
            conflictsJson,
            reason,
            status === 'pending' ? null : nowIso(),
            b.isPublic ?? true,
            nowIso(),
            status === 'approved' ? nowIso() : null,
            toAuthority ? authority : null,
            toAuthority ? authorityId : null,
            toAuthority ? 'submitting' : null,
            points,
            box.minLat,
            box.maxLat,
            box.minLon,
            box.maxLon,
          );
          const row = db.get<any>(`${AUTH_SELECT} WHERE a.id = ?`, id);
          return authorizationDto(row, ctx.authority.decides(row));
        });
      } finally {
        release();
      }
      audit(db, a.orgId, a.userId, 'authorization.request', id, { reference: ref, status: dto.status, ...(dto.authority ? { authority: dto.authority } : {}) });
      if (dto.status === 'approved') ctx.utm.invalidate(a.orgId);
      webhooks.emit(a.orgId, 'authorization.updated', { authorization: dto });
      if (dto.authorityState === 'submitting') {
        // Real-time: the authority's answer (approved, pending or rejected) is usually immediate.
        // When it is not reachable the request stays pending and is submitted again later.
        await ctx.authority.sync(id, true);
        const row = db.get<any>(`${AUTH_SELECT} WHERE a.id = ?`, id);
        dto = authorizationDto(row, ctx.authority.decides(row));
      }
      reply.code(201);
      return dto;
    },
  );

  app.post<{ Params: { orgId: string; authId: string }; Body: Static<typeof DecisionBody> }>(
    '/api/v2/organisations/:orgId/airspace/authorizations/:authId/decision',
    { schema: { ...tag, summary: 'Approve or reject a pending authorisation', body: DecisionBody } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'authorization.decide');
      const pending = () => {
        const r = db.get<any>('SELECT * FROM authorizations WHERE id = ? AND org_id = ?', req.params.authId, a.orgId);
        if (!r) throw notFound('Authorisation');
        if (r.status !== 'pending') throw conflict(`Authorisation is already ${r.status}`);
        if (ctx.authority.decides(r)) throw conflict(`This request is decided by ${ctx.authority.authority!.name} – it can be cancelled instead`);
        // Approved after its window, it would never have been in effect.
        if (req.body.decision === 'approve' && Date.parse(r.end_at) <= Date.now()) throw conflict('The requested window has ended – the request can only be rejected');
        return r;
      };
      // An approval is checked (a slice at a time) and recorded before another decision is checked.
      const release = req.body.decision === 'approve' ? await decisions.acquire() : () => {};
      let dto: AuthorizationDto;
      try {
        if (req.body.decision === 'approve') {
          const current = authorizationDto(db.get(`${AUTH_SELECT} WHERE a.id = ?`, pending().id));
          // Since the request was made another operator may have reserved the airspace, or a
          // restriction (e.g. a temporary flight restriction) may have been put in place.
          const clash = (await checkOrgVolumeAsync(db, ctx.airspace, a.orgId, authShape(current.geometry), 0, current.maxAltM, { from: Date.parse(current.startAt), to: Date.parse(current.endAt) }, { droneId: current.droneId, excludeReservationId: current.id })).filter((c) => c.severity === 'blocking');
          if (clash.length > 0) throw conflict(`Cannot approve: ${clash[0]!.message}`);
        }
        dto = db.tx(() => {
          // As it is now (cancelled or decided meanwhile: refused).
          const r = pending();
          const at = nowIso();
          // Decided here although a former authority may hold its flight plan (the server is no longer
          // connected to it): the plan is recorded as one to withdraw there – which cannot happen now.
          // An error of the last call to that authority is no longer the news.
          db.run(
            `UPDATE authorizations SET status = ?, decision_reason = ?, decided_by = ?, decided_at = ?, approved_at = ?,
                    authority_error = NULL,
                    authority_state = CASE
                      WHEN authority_state = 'submitted' THEN 'cancelling'
                      WHEN authority_state = 'submitting' THEN (CASE WHEN authority_sent = 1 THEN 'cancelling' ELSE 'closed' END)
                      ELSE authority_state END
              WHERE id = ?`,
            req.body.decision === 'approve' ? 'approved' : 'rejected',
            req.body.reason ?? (req.body.decision === 'approve' ? 'Approved by mission manager' : 'Rejected by mission manager'),
            a.userId,
            at,
            req.body.decision === 'approve' ? at : null,
            r.id,
          );
          return authorizationDto(db.get(`${AUTH_SELECT} WHERE a.id = ?`, r.id), false);
        });
      } finally {
        release();
      }
      audit(db, a.orgId, a.userId, `authorization.${req.body.decision}`, dto.id, { reference: dto.reference });
      ctx.utm.invalidate(a.orgId);
      webhooks.emit(a.orgId, 'authorization.updated', { authorization: dto });
      return dto;
    },
  );

  app.post<{ Params: { orgId: string; authId: string } }>('/api/v2/organisations/:orgId/airspace/authorizations/:authId/cancel', { schema: tag }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId);
    const r = db.get<any>('SELECT * FROM authorizations WHERE id = ? AND org_id = ?', req.params.authId, a.orgId);
    if (!r) throw notFound('Authorisation');
    if (r.requested_by !== a.userId && !can(a.role, 'authorization.decide')) throw forbidden();
    if (!['pending', 'approved'].includes(r.status)) throw conflict(`Authorisation is already ${r.status}`);
    // The decision (who approved it, when) is kept: flights flown while it was in effect stay
    // covered (or intruding) – the cancellation is recorded beside it.
    // A flight plan at the external authority is withdrawn there too (and again later if it is not reachable now).
    // A submission whose answer has not come (it may have reached the authority) is withdrawn by its reference.
    db.run(
      `UPDATE authorizations SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?,
              decision_reason = CASE WHEN status = 'pending' THEN NULL ELSE decision_reason END,
              authority_error = NULL,
              authority_state = CASE
                WHEN authority_state = 'submitted' THEN 'cancelling'
                WHEN authority_state = 'submitting' THEN (CASE WHEN authority_sent = 1 THEN 'cancelling' ELSE 'closed' END)
                ELSE authority_state END
        WHERE id = ?`,
      nowIso(),
      a.userId,
      r.id,
    );
    // Taken up at once – also if a call for it is under way (then right after that call).
    void ctx.authority.sync(r.id, true);
    // The released airspace (or the coverage it gave) changes what the live monitor reports.
    ctx.utm.invalidate(a.orgId);
    const row = db.get<any>(`${AUTH_SELECT} WHERE a.id = ?`, r.id);
    const dto = authorizationDto(row, ctx.authority.decides(row));
    audit(db, a.orgId, a.userId, 'authorization.cancel', r.id, { reference: r.reference });
    webhooks.emit(a.orgId, 'authorization.updated', { authorization: dto });
    return dto;
  });

  app.get<{ Params: Static<typeof OrgParams> }>(
    '/api/v2/organisations/:orgId/airspace/authority',
    {
      schema: {
        ...tag,
        summary: "The external flight authority (UTM service) authorisation requests are submitted to, if any: the organisation's waiting requests and its exchanges' last contact and error",
        params: OrgParams,
      },
    },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId);
      return ctx.authority.status(a.orgId);
    },
  );

  // --- Public drone safety map (no authentication) --------------------------------------------

  const publicMap = new PublicMap(db);
  app.get<{ Querystring: Static<typeof SafetyMapQuery> }>(
    '/api/v2/public/safety-map',
    {
      schema: {
        tags: ['public'],
        summary: `Approved, public airspace reservations (drone safety map) – of an area when asked: at most ${MAP_MAX_RESERVATIONS} of ${MAP_MAX_POINTS} points in all (more: truncated)`,
        querystring: SafetyMapQuery,
      },
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      // By default from the start of this minute (an answer asked for again within it is the one
      // kept) for 7 days.
      const from = req.query.from ? parseDate(req.query.from, 'from') : new Date(Math.floor(Date.now() / 60_000) * 60_000);
      const to = req.query.to ? parseDate(req.query.to, 'to') : new Date(from.getTime() + 7 * 86_400_000);
      if (from.getTime() > to.getTime()) throw badRequest('from must be before to');
      if (to.getTime() - from.getTime() > 31 * 86_400_000) throw badRequest('Window cannot exceed 31 days');
      const area = parseMapArea(req.query.bbox);
      // Found in the R*Tree of them, at most so many (see airspace/public-map.ts): what an answer
      // costs is bounded by what it shows, however many there are.
      const parts = await publicMap.answer(from.toISOString(), to.toISOString(), area);
      return reply.type('application/json; charset=utf-8').send(partsBody(parts));
    },
  );

  // --- Weather and terrain -----------------------------------------------------------------------

  app.get<{ Querystring: { lat?: string; lon?: string } }>(
    '/api/v2/weather',
    { schema: { tags: ['weather'], summary: 'Current weather and go/no-go assessment for a location' } },
    async (req) => {
      requireAuth(req);
      const lat = Number(req.query.lat);
      const lon = Number(req.query.lon);
      if (!isValidLatLon({ lat, lon })) throw badRequest('lat and lon are required');
      return ctx.weather.current(lat, lon);
    },
  );

  app.post<{ Body: { points: { lat: number; lon: number }[] } }>(
    '/api/v2/terrain/elevation',
    {
      schema: {
        tags: ['terrain'],
        summary: 'Terrain elevation (m AMSL) for up to 500 points',
        body: Type.Object({ points: Type.Array(Type.Object({ lat: Type.Number(), lon: Type.Number() }), { maxItems: 500 }) }),
      },
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      if (!req.body.points.every(isValidLatLon)) throw badRequest('Invalid coordinates');
      const elevations = await ctx.terrain.elevations(req.body.points, (n) => chargeTiles(reply, ctx.tileBudgets.terrain, auth.user.id, n, 'terrain'));
      return { elevations, available: ctx.terrain.enabled };
    },
  );

  app.get('/api/v2/terrain', { schema: { tags: ['terrain'], summary: 'Whether terrain (DEM) data is available' } }, async (req) => {
    requireAuth(req);
    return { enabled: ctx.terrain.enabled };
  });

  app.get<{ Params: { z: string; x: string; y: string } }>(
    '/api/v2/terrain/tiles/:z/:x/:y.png',
    { schema: { tags: ['terrain'], summary: 'Terrarium DEM tile proxy (cached) for the 3D planner' } },
    async (req, reply) => {
      const auth = requireAuth(req);
      const [z, x, y] = [req.params.z, req.params.x, req.params.y].map(Number) as [number, number, number];
      if (!ctx.terrain.enabled) throw notFound('Terrain tile');
      if (!ctx.terrain.inRange(z, x, y)) throw badRequest('Tile coordinates out of range');
      if (!ctx.terrain.isCached(z, x, y)) chargeTiles(reply, ctx.tileBudgets.terrain, auth.user.id, 1, 'terrain');
      const png = await ctx.terrain.tilePng(z, x, y);
      if (!png) throw notFound('Terrain tile');
      return reply.header('content-type', 'image/png').header('cache-control', 'private, max-age=86400').send(png);
    },
  );
}
