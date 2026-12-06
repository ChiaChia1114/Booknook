import type { FastifyInstance } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import { Nullable } from '../lib/schema';
import type { MissionDto, MissionPlan, MissionUploadResult, Role, ScheduleDto } from '@athena-sky/shared';
import {
  ROLE_LABELS,
  can,
  missionPath,
  missionStats,
  normalizePlan,
  toQgcPlan,
  toWpl,
  validateMission,
} from '@athena-sky/shared';
import type { AppContext } from '../context';
import { orgAccess } from '../auth/auth';
import { parseJson } from '../db/database';
import { audit } from '../lib/audit';
import { HttpError, badRequest, conflict, notFound } from '../lib/errors';
import { nowIso, parseDate, resolveRange, uuid } from '../lib/util';
import { scheduleWindow } from '../lib/schedule-window';
import { assertPilot, getOrgSettings } from '../orgs/org-service';
import { checkMissionAirspaceAsync, enforceMissionAirspace } from '../airspace/mission-check';
import { chargeTiles } from '../geo/tile-store';
import { ROW_PIECE_CHARS, indexPages, piecesOf, rowsInParts } from '../lib/json-parts';
import { ownerOfWork } from '../lib/turns';
import { clearInBatches, restoreInBatches } from '../db/batches';

const OrgParams = Type.Object({ orgId: Type.String({ format: 'uuid' }) });
const MissionParams = Type.Object({ orgId: Type.String({ format: 'uuid' }), missionId: Type.String({ format: 'uuid' }) });
type MissionP = Static<typeof MissionParams>;
const MissionBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
  description: Type.Optional(Type.String({ maxLength: 5000 })),
  plan: Type.Unknown(),
});
const MissionPatch = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  description: Type.Optional(Type.String({ maxLength: 5000 })),
  plan: Type.Optional(Type.Unknown()),
});
const ImportBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
  format: Type.Union([Type.Literal('plan'), Type.Literal('waypoints')]),
  content: Type.String({ minLength: 1, maxLength: 5_000_000 }),
});
const UploadBody = Type.Object({
  droneId: Type.String({ format: 'uuid' }),
  acceptAirspaceConflicts: Type.Optional(
    Type.Boolean({ description: 'Upload although the airspace check is blocked (owners and administrators only – it takes both drone control and authorisation decisions; recorded in the audit log)' }),
  ),
  start: Type.Optional(
    Type.Boolean({
      description:
        'Start the mission once the drone has it (`mission_start`: on the ground it arms and takes off) – in the same request: not if the drone was told to stop (hold, land, return or pause) after this request was received. The answer says how the start went (`start`).',
    }),
  ),
});
/** Most scheduled operations one answer lists (`limit`) … */
export const MAX_LISTED_SCHEDULES = 10_000;
/** … and how many unless it says otherwise. */
const SCHEDULES_LISTED = 1000;
/** The order of a list is read this many operations at a time: no long statement however many it lists. */
const SCHEDULE_IDS_PAGE = 1000;
const ScheduleListQuery = Type.Object({
  from: Type.Optional(Type.String({ description: 'Start of the period (ISO 8601; default: 7 days ago)' })),
  to: Type.Optional(Type.String({ description: 'End of the period (ISO 8601; default: in 90 days)' })),
  droneId: Type.Optional(Type.String({ maxLength: 64, description: "Only the drone's operations" })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LISTED_SCHEDULES, description: `Operations listed, the earliest first (default ${SCHEDULES_LISTED.toLocaleString('en')})` })),
});
const ScheduleBody = Type.Object({
  missionId: Type.String({ format: 'uuid' }),
  droneId: Type.String({ format: 'uuid' }),
  pilotId: Type.Optional(Nullable(Type.String({ format: 'uuid' }))),
  plannedAt: Type.String({ format: 'date-time' }),
});
const SchedulePatch = Type.Object({
  plannedAt: Type.Optional(Type.String({ format: 'date-time' })),
  pilotId: Type.Optional(Nullable(Type.String({ format: 'uuid' }))),
  status: Type.Optional(Type.Literal('cancelled')),
});
const CheckBody = Type.Object({
  droneId: Type.Optional(Type.String({ format: 'uuid', description: 'Drone that will fly the mission' })),
  startAt: Type.Optional(Type.String({ format: 'date-time' })),
  endAt: Type.Optional(Type.String({ format: 'date-time' })),
  bufferM: Type.Optional(Type.Number({ minimum: 5, maximum: 2000 })),
});

const tag = { tags: ['missions'] };

/** A drone that lost its link this recently still counts as carrying its loaded mission. */
const RECONNECT_WINDOW_MS = 10 * 60_000;

/** Most missions an organisation keeps (its swarm operations' own not counted). */
export const MAX_ORG_MISSIONS = 1000;
/** Missions ordered per query of the list. */
const LIST_PAGE = 50;

export function registerMissionRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** Missions being deleted (what refers to each cleared a batch at a time meanwhile). */
  const deletingMissions = new Set<string>();
  const { db, hub, terrain } = ctx;

  const missionDto = (r: any): MissionDto => {
    const plan = parseJson<MissionPlan>(r.plan, normalizePlan({}));
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      plan,
      stats: missionStats(plan),
      createdBy: r.created_by,
      createdByName: r.created_by_name ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      terrain: parseJson(r.terrain, null),
      swarmId: r.swarm_id ?? null,
    };
  };
  const SELECT = 'SELECT m.*, u.name AS created_by_name FROM missions m LEFT JOIN users u ON u.id = m.created_by';
  /**
   * A mission of the list as JSON – `missionDto`'s, its stored plan written as it is (stored as
   * JSON.stringify wrote it: the same text), not read and written again (a plan of thousands of
   * waypoints is hundreds of kB); its statistics kept with it (worked out the first time, and again
   * after the plan changes). Null: gone meanwhile.
   */
  const listedMission = (id: string): string[] | null => {
    // The statistics are kept once worked out (and cleared with every change of the plan): a plan
    // they are kept for was valid JSON when stored – it is not looked at again.
    const r = db.get<any>(
      `SELECT m.id, m.name, m.description, m.created_by, u.name AS created_by_name, m.created_at, m.updated_at, m.swarm_id, s.stats,
              CASE WHEN s.stats IS NULL THEN json_valid(m.plan) ELSE 1 END AS plan_ok, length(m.plan) AS plan_len,
              CASE WHEN json_valid(m.terrain) THEN m.terrain END AS terrain
         FROM missions m LEFT JOIN users u ON u.id = m.created_by LEFT JOIN mission_stats s ON s.mission_id = m.id WHERE m.id = ?`,
      id,
    );
    if (!r) return null;
    let stats: string | null = r.stats;
    let plan: string[];
    if (stats === null) {
      const stored = r.plan_ok ? db.get<{ p: string }>('SELECT plan AS p FROM missions WHERE id = ?', id)!.p : null;
      const parsed = stored === null ? normalizePlan({}) : parseJson<MissionPlan>(stored, normalizePlan({}));
      const text = JSON.stringify(parsed);
      stats = JSON.stringify(missionStats(parsed));
      if (stored !== null) db.run('INSERT OR REPLACE INTO mission_stats (mission_id, stats) VALUES (?, ?)', r.id, stats);
      plan = piecesOf(text);
    } else {
      // The stored text as it is, read a piece at a time (no long string: see json-parts.ts).
      plan = [];
      for (let at = 1; at <= r.plan_len; at += ROW_PIECE_CHARS) plan.push(db.get<{ p: string }>('SELECT substr(plan, ?, ?) AS p FROM missions WHERE id = ?', at, ROW_PIECE_CHARS, id)!.p);
    }
    const j = JSON.stringify;
    return [
      `{"id":${j(r.id)},"name":${j(r.name)},"description":${j(r.description)},"plan":`,
      ...plan,
      `,"stats":${stats},"createdBy":${j(r.created_by)},"createdByName":${j(r.created_by_name ?? null)},"createdAt":${j(r.created_at)},"updatedAt":${j(r.updated_at)},"terrain":${r.terrain ?? 'null'},"swarmId":${j(r.swarm_id ?? null)}}`,
    ];
  };
  const loadMission = (orgId: string, id: string) => {
    const r = db.get(`${SELECT} WHERE m.id = ? AND m.org_id = ?`, id, orgId);
    if (!r) throw notFound('Mission');
    return missionDto(r);
  };
  const parsePlan = (raw: unknown): MissionPlan => {
    try {
      return normalizePlan(raw);
    } catch (err) {
      throw badRequest(`Invalid mission plan: ${(err as Error).message}`);
    }
  };
  const createMission = (orgId: string, userId: string, name: string, description: string, plan: MissionPlan): MissionDto => {
    const { n } = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM missions WHERE org_id = ? AND swarm_id IS NULL', orgId)!;
    if (n >= MAX_ORG_MISSIONS) throw conflict(`An organisation can have at most ${MAX_ORG_MISSIONS} missions – delete some first`);
    const id = uuid();
    db.run(
      'INSERT INTO missions (id, org_id, name, description, plan, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      orgId,
      name.trim(),
      description,
      JSON.stringify(plan),
      userId,
      nowIso(),
      nowIso(),
    );
    return loadMission(orgId, id);
  };

  app.get<{ Params: Static<typeof OrgParams>; Querystring: { swarm?: boolean } }>(
    '/api/v2/organisations/:orgId/missions',
    { schema: { ...tag, params: OrgParams, querystring: Type.Object({ swarm: Type.Optional(Type.Boolean({ description: 'Include the per-drone missions of swarm operations' })) }) } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId);
      const swarm = req.query.swarm ? 1 : 0;
      // Read and written a few missions at a time – a long one by itself – each part in a turn of
      // its own (see lib/turns.ts) and only as fast as the answer is taken: many long missions never
      // hold up the server. The order first – as it is when asked for: their ids in one go, from the
      // index (no plan read for it: sorting whole rows would read every plan) – then each mission by
      // itself: one changed meanwhile (moved to the top) is listed once, where it was, never skipped.
      const ids = db
        .all<{ id: string }>('SELECT m.id FROM missions m WHERE m.org_id = ? AND (? = 1 OR m.swarm_id IS NULL) ORDER BY m.updated_at DESC, m.id DESC', a.orgId, swarm)
        .map((r) => r.id);
      const body = rowsInParts(ownerOfWork(), indexPages(ids.length, LIST_PAGE), (i) => listedMission(ids[i]!), LIST_PAGE);
      return reply.type('application/json; charset=utf-8').send(body);
    },
  );

  app.post<{ Params: Static<typeof OrgParams>; Body: Static<typeof MissionBody> }>(
    '/api/v2/organisations/:orgId/missions',
    { schema: { ...tag, summary: 'Create a mission (waypoints, rally points, geofence)', params: OrgParams, body: MissionBody } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'mission.edit');
      const m = createMission(a.orgId, a.userId, req.body.name, req.body.description ?? '', parsePlan(req.body.plan));
      audit(db, a.orgId, a.userId, 'mission.create', m.id, { name: m.name });
      reply.code(201);
      return m;
    },
  );

  app.post<{ Params: Static<typeof OrgParams>; Body: Static<typeof ImportBody> }>(
    '/api/v2/organisations/:orgId/missions/import',
    { schema: { ...tag, summary: 'Import a QGroundControl .plan or QGC WPL 110 (.waypoints) file', params: OrgParams, body: ImportBody } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'mission.edit');
      // Read in the planning worker (a long file never holds up the server).
      const plan = await ctx.planner.run('importMission', { format: req.body.format === 'plan' ? 'plan' : 'waypoints', content: req.body.content });
      const m = createMission(a.orgId, a.userId, req.body.name, `Imported from ${req.body.format === 'plan' ? 'QGroundControl plan' : 'QGC WPL 110 waypoints'}`, plan);
      audit(db, a.orgId, a.userId, 'mission.import', m.id, { format: req.body.format });
      reply.code(201);
      return m;
    },
  );

  app.get<{ Params: MissionP }>('/api/v2/organisations/:orgId/missions/:missionId', { schema: { ...tag, params: MissionParams } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId);
    return loadMission(a.orgId, req.params.missionId);
  });

  app.put<{ Params: MissionP; Body: Static<typeof MissionPatch> }>(
    '/api/v2/organisations/:orgId/missions/:missionId',
    { schema: { ...tag, params: MissionParams, body: MissionPatch } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'mission.edit');
      const m = loadMission(a.orgId, req.params.missionId);
      const plan = req.body.plan === undefined ? m.plan : parsePlan(req.body.plan);
      db.run(
        'UPDATE missions SET name = ?, description = ?, plan = ?, terrain = ?, updated_at = ? WHERE id = ?',
        req.body.name?.trim() ?? m.name,
        req.body.description ?? m.description,
        JSON.stringify(plan),
        req.body.plan === undefined ? (m.terrain ? JSON.stringify(m.terrain) : null) : null,
        nowIso(),
        m.id,
      );
      return loadMission(a.orgId, m.id);
    },
  );

  app.delete<{ Params: MissionP }>('/api/v2/organisations/:orgId/missions/:missionId', { schema: { ...tag, params: MissionParams } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId, 'mission.edit');
    const m = loadMission(a.orgId, req.params.missionId);
    // A mission loaded on a drone (or being flown) is still in use: its flight is recorded
    // against it and its scheduled operation is linked to that flight.
    const notInUse = () => {
      const loadedOn = hub.dronesWithMission(a.orgId, m.id);
      const flying = db.all<{ name: string }>(
        "SELECT d.name FROM flights f JOIN drones d ON d.id = f.drone_id WHERE f.mission_id = ? AND f.status = 'in_progress'",
        m.id,
      );
      // ...and drones that lost the link a moment ago with it on board (they pick it up again when
      // they reconnect). A drone away for longer reports it as unknown when it is back.
      const away = db.all<{ name: string }>(
        'SELECT d.name FROM drone_missions dm JOIN drones d ON d.id = dm.drone_id WHERE dm.mission_id = ? AND d.org_id = ? AND d.last_seen_at >= ?',
        m.id,
        a.orgId,
        new Date(Date.now() - RECONNECT_WINDOW_MS).toISOString(),
      );
      const inUse = [...new Set([...loadedOn, ...flying.map((r) => r.name), ...away.map((r) => r.name)])];
      if (inUse.length > 0) {
        throw new HttpError(
          409,
          'mission_in_use',
          `"${m.name}" is loaded on ${inUse.join(', ')}. Fly it, or upload another mission to ${inUse.length > 1 ? 'those drones' : 'that drone'}, before deleting it.`,
          { drones: inUse },
        );
      }
    };
    notInUse();
    if (deletingMissions.has(m.id)) throw new HttpError(409, 'mission_being_deleted', `"${m.name}" is being deleted already`);
    deletingMissions.add(m.id);
    try {
      // What refers to it is cleared a batch at a time first, the event loop getting turns in between
      // (see db/batches.ts) – the flights flown with it, its authorisations, the swarm operations based
      // on it, and the operations flown with it (keeping its name in the history) – the mission itself
      // then quick to delete. Given back if it is put to use meanwhile.
      const cleared = [
        await clearInBatches(db, 'flights', 'mission_id', m.id, { where: "status <> 'in_progress'", parent: 'missions' }),
        await clearInBatches(db, 'authorizations', 'mission_id', m.id, { parent: 'missions' }),
        await clearInBatches(db, 'swarm_operations', 'base_mission_id', m.id, { parent: 'missions' }),
        await clearInBatches(db, 'schedules', 'mission_id', m.id, {
          where: "status NOT IN ('scheduled', 'uploaded')",
          set: 'mission_name = ?',
          setArgs: [m.name],
          parent: 'missions',
        }),
      ];
      if (!db.get('SELECT 1 FROM missions WHERE id = ? AND org_id = ?', m.id, a.orgId)) return { ok: true };
      try {
        notInUse();
      } catch (err) {
        for (const c of cleared) await restoreInBatches(db, c);
        throw err;
      }
      db.tx(() => {
        // Operations still to fly go with the mission; those flown stay in the history (with its name).
        db.run("DELETE FROM schedules WHERE mission_id = ? AND status IN ('scheduled', 'uploaded')", m.id);
        db.run('UPDATE schedules SET mission_name = ? WHERE mission_id = ?', m.name, m.id);
        db.run('DELETE FROM missions WHERE id = ? AND org_id = ?', m.id, a.orgId);
      });
    } finally {
      deletingMissions.delete(m.id);
    }
    audit(db, a.orgId, a.userId, 'mission.delete', m.id, { name: m.name });
    return { ok: true };
  });

  app.post<{ Params: MissionP }>('/api/v2/organisations/:orgId/missions/:missionId/duplicate', { schema: { ...tag, params: MissionParams } }, async (req, reply) => {
    const a = orgAccess(db, req, req.params.orgId, 'mission.edit');
    const m = loadMission(a.orgId, req.params.missionId);
    reply.code(201);
    return createMission(a.orgId, a.userId, `${m.name} (copy)`.slice(0, 120), m.description, m.plan);
  });

  app.get<{ Params: MissionP }>(
    '/api/v2/organisations/:orgId/missions/:missionId/validate',
    { schema: { ...tag, summary: 'Validate the mission against the organisation altitude limit and geofence', params: MissionParams } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId);
      const m = loadMission(a.orgId, req.params.missionId);
      return { issues: validateMission(m.plan, { maxAltitude: getOrgSettings(db, a.orgId).maxAltitudeM }), stats: m.stats };
    },
  );

  app.get<{ Params: MissionP; Querystring: { format?: string } }>(
    '/api/v2/organisations/:orgId/missions/:missionId/export',
    { schema: { ...tag, summary: 'Export as QGroundControl .plan (format=plan) or QGC WPL 110 (format=waypoints)', params: MissionParams } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId);
      const m = loadMission(a.orgId, req.params.missionId);
      const safe = m.name.replace(/[^\w.-]+/g, '_').slice(0, 60) || 'mission';
      if ((req.query.format ?? 'plan') === 'plan') {
        return reply
          .header('content-type', 'application/json')
          .header('content-disposition', `attachment; filename="${safe}.plan"`)
          .send(JSON.stringify(toQgcPlan(m.plan), null, 2));
      }
      if (req.query.format === 'waypoints') {
        return reply.header('content-type', 'text/plain; charset=utf-8').header('content-disposition', `attachment; filename="${safe}.waypoints"`).send(toWpl(m.plan));
      }
      throw badRequest('format must be plan or waypoints');
    },
  );

  app.post<{ Params: MissionP }>(
    '/api/v2/organisations/:orgId/missions/:missionId/terrain',
    { schema: { ...tag, summary: 'Compute the terrain profile and clearance along the mission', params: MissionParams } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId);
      const m = loadMission(a.orgId, req.params.missionId);
      const summary = await terrain.profile(missionPath(m.plan), m.plan.home?.alt ?? null, (n) => chargeTiles(reply, ctx.tileBudgets.terrain, a.userId, n, 'terrain'));
      // Cached on the mission (fleet overview) only for members who may edit missions, and only
      // while the plan is still the one the profile was computed for.
      if (can(a.role, 'mission.edit')) db.run('UPDATE missions SET terrain = ? WHERE id = ? AND updated_at = ?', JSON.stringify(summary), m.id, m.updatedAt);
      return summary;
    },
  );

  app.post<{ Params: MissionP; Body: Static<typeof CheckBody> }>(
    '/api/v2/organisations/:orgId/missions/:missionId/airspace-check',
    { schema: { ...tag, summary: 'Check the mission corridor against airspace zones, hazards and reservations', params: MissionParams, body: CheckBody } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId);
      const m = loadMission(a.orgId, req.params.missionId);
      const start = req.body.startAt ? parseDate(req.body.startAt, 'startAt') : undefined;
      const check = await checkMissionAirspaceAsync(db, ctx.airspace, a.orgId, m.plan, {
        droneId: req.body.droneId ?? null,
        startAt: start,
        endAt: req.body.endAt ? parseDate(req.body.endAt, 'endAt') : undefined,
        bufferM: req.body.bufferM,
      });
      if (!check) throw badRequest('Mission has no flight path');
      return check;
    },
  );

  /** `Hub.stopSequence()` when an upload request was received (see `start` of the upload route). */
  const receivedStopSeq = new WeakMap<object, number>();

  app.post<{ Params: MissionP; Body: Static<typeof UploadBody> }>(
    '/api/v2/organisations/:orgId/missions/:missionId/upload',
    {
      schema: { ...tag, summary: 'Upload the mission to an online drone over the link (and start it)', params: MissionParams, body: UploadBody },
      // Noted when the request is received – before it waits for its turns (its drone is named in
      // its body, read later): told to stop since, the drone is not started (`start`).
      onRequest: async (req) => {
        receivedStopSeq.set(req, hub.stopSequence());
      },
    },
    async (req): Promise<MissionUploadResult> => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.control');
      const m = loadMission(a.orgId, req.params.missionId);
      if (!db.get('SELECT 1 FROM drones WHERE id = ? AND org_id = ?', req.body.droneId, a.orgId)) throw notFound('Drone');
      // A swarm member flies the operation's mission: replacing it would break the synchronisation.
      const op = ctx.swarms.operationOf(req.body.droneId);
      if (op) throw conflict(`The drone belongs to the swarm operation "${op.name}" – end the operation before uploading another mission`);
      const errors = validateMission(m.plan, { maxAltitude: Infinity }).filter((i) => i.level === 'error');
      if (errors.length) throw badRequest(`Mission is not valid: ${errors[0]!.message}`, errors);
      // Checked as the drone would fly it from where it is: from its home, or – in the air – from
      // its position, returning to its home (or the nearest rally point).
      const check = await checkMissionAirspaceAsync(db, ctx.airspace, a.orgId, hub.flownFromHere(req.body.droneId, m.plan), { droneId: req.body.droneId });
      const overridden = enforceMissionAirspace(db, a, m.id, [{ droneId: req.body.droneId, label: null, check }], req.body.acceptAirspaceConflicts);
      // The scheduled operation this upload belongs to: same drone and mission, planned around now.
      const w = scheduleWindow();
      const schedule = db.get<{ id: string; pilot_id: string | null }>(
        `SELECT id, pilot_id FROM schedules WHERE drone_id = ? AND mission_id = ? AND status = 'scheduled' AND planned_at BETWEEN ? AND ?
          ORDER BY ABS(julianday(planned_at) - julianday(?)) LIMIT 1`,
        req.body.droneId,
        m.id,
        w.from,
        w.to,
        w.now,
      );
      const r = await hub.uploadMission(a.orgId, req.body.droneId, { id: a.userId, role: a.role }, {
        id: m.id,
        name: m.name,
        plan: m.plan,
        pilotId: schedule?.pilot_id ?? a.userId,
        airspaceAccepted: overridden,
      });
      if (r.result === 'accepted' || r.result === 'completed') {
        // Another mission replaced the one uploaded for a schedule: that operation is pending again.
        db.run("UPDATE schedules SET status = 'scheduled' WHERE drone_id = ? AND status = 'uploaded' AND mission_id != ?", req.body.droneId, m.id);
        if (schedule) db.run("UPDATE schedules SET status = 'uploaded' WHERE id = ?", schedule.id);
        if (!req.body.start) return { result: r.result, message: r.message ?? null };
        // Started in the same step as asked for: a stop sent to the drone since the request was
        // received – while it waited for its turns, was checked or uploaded – is never overtaken.
        const seq = receivedStopSeq.get(req);
        const start =
          seq !== undefined && hub.stoppedSince(req.body.droneId, seq)
            ? { result: 'rejected', message: `${hub.droneName(req.body.droneId) ?? 'The drone'} was told to stop (hold, land, return or pause) after the start was asked for – mission not started` }
            : await hub.sendCommand(a.orgId, req.body.droneId, { id: a.userId, name: a.userName, role: a.role }, 'mission_start', {}, null, {
                stopsWhenReceived: hub.stopsSentTo(req.body.droneId),
              });
        return { result: r.result, message: r.message ?? null, start: { result: start.result, message: start.message ?? null } };
      }
      throw conflict(r.message ?? `Mission upload ${r.result}`);
    },
  );

  // --- Schedules (future operations) ----------------------------------------------------------

  /** The pilot of a scheduled operation must be a member allowed to fly the organisation's drones. */
  const checkPilot = (orgId: string, userId: string) => assertPilot(db, orgId, userId);
  const scheduleDto = (r: any): ScheduleDto => ({
    id: r.id,
    missionId: r.mission_id,
    missionName: r.mission_name,
    droneId: r.drone_id,
    droneName: r.drone_name,
    pilotId: r.pilot_id,
    pilotName: r.pilot_name ?? null,
    plannedAt: r.planned_at,
    status: r.status,
    flightId: r.flight_id,
    createdAt: r.created_at,
  });
  // A flown schedule outlives its mission (deleted since): it keeps the mission's name.
  const SCHED_SELECT = `SELECT s.*, COALESCE(m.name, s.mission_name) AS mission_name, d.name AS drone_name, u.name AS pilot_name FROM schedules s
    LEFT JOIN missions m ON m.id = s.mission_id JOIN drones d ON d.id = s.drone_id LEFT JOIN users u ON u.id = s.pilot_id`;

  app.get<{ Params: Static<typeof OrgParams>; Querystring: Static<typeof ScheduleListQuery> }>(
    '/api/v2/organisations/:orgId/schedules',
    {
      schema: {
        tags: ['schedules'],
        summary: `Planned operations of a period (from 7 days ago to 90 days ahead unless \`from\` / \`to\` say otherwise), the earliest first – at most \`limit\` (${SCHEDULES_LISTED.toLocaleString('en')} unless it says otherwise)`,
        params: OrgParams,
        querystring: ScheduleListQuery,
      },
    },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId);
      const range = resolveRange(req.query.from ?? new Date(Date.now() - 7 * 86_400_000).toISOString(), req.query.to ?? new Date(Date.now() + 90 * 86_400_000).toISOString());
      const from = range.from.toISOString();
      const to = range.to.toISOString();
      const droneId = req.query.droneId || null;
      const limit = req.query.limit ?? SCHEDULES_LISTED;
      // The order first – the ids, from the index of the organisation's (or the drone's) operations
      // by time, from where the period begins, a page at a time (each from where the one before
      // ended: no statement reads more than SCHEDULE_IDS_PAGE, however many are listed – all in this
      // turn, so the order is that of one moment) – then each operation by itself, written as it
      // goes (see json-parts.ts): an organisation flying many operations a day never holds the
      // server with its list.
      const ids: string[] = [];
      let after: { at: string; rid: number } | null = null;
      while (ids.length < limit) {
        const n = Math.min(SCHEDULE_IDS_PAGE, limit - ids.length);
        // From the last one read on: later in time, or at the same time and after it.
        const since = after ? ' AND (s.planned_at > ? OR s.rowid > ?)' : '';
        const rest = after ? [after.at, after.rid] : [];
        const page: { id: string; at: string; rid: number }[] =
          droneId === null
            ? db.all<{ id: string; at: string; rid: number }>(
                `SELECT s.id, s.planned_at AS at, s.rowid AS rid FROM schedules s INDEXED BY schedules_org WHERE s.org_id = ? AND s.planned_at BETWEEN ? AND ?${since} ORDER BY s.planned_at, s.rowid LIMIT ?`,
                a.orgId,
                after?.at ?? from,
                to,
                ...rest,
                n,
              )
            : db.all<{ id: string; at: string; rid: number }>(
                `SELECT s.id, s.planned_at AS at, s.rowid AS rid FROM schedules s INDEXED BY schedules_drone WHERE s.drone_id = ? AND s.planned_at BETWEEN ? AND ?${since} AND s.org_id = ? ORDER BY s.planned_at, s.rowid LIMIT ?`,
                droneId,
                after?.at ?? from,
                to,
                ...rest,
                a.orgId,
                n,
              );
        for (const r of page) ids.push(r.id);
        if (page.length < n) break;
        const last = page[page.length - 1]!;
        after = { at: last.at, rid: last.rid };
      }
      // Each read as it is then – left out if deleted or moved out of the period meanwhile.
      const body = rowsInParts(
        ownerOfWork(),
        indexPages(ids.length, 100),
        (i) => {
          const r = db.get(`${SCHED_SELECT} WHERE s.id = ? AND s.org_id = ? AND s.planned_at BETWEEN ? AND ?`, ids[i]!, a.orgId, from, to);
          return r ? JSON.stringify(scheduleDto(r)) : null;
        },
        100,
      );
      return reply.type('application/json; charset=utf-8').send(body);
    },
  );

  app.post<{ Params: Static<typeof OrgParams>; Body: Static<typeof ScheduleBody> }>(
    '/api/v2/organisations/:orgId/schedules',
    { schema: { tags: ['schedules'], summary: 'Schedule a mission for a drone and pilot', params: OrgParams, body: ScheduleBody } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'mission.edit');
      loadMission(a.orgId, req.body.missionId);
      if (!db.get('SELECT 1 FROM drones WHERE id = ? AND org_id = ?', req.body.droneId, a.orgId)) throw notFound('Drone');
      if (req.body.pilotId) checkPilot(a.orgId, req.body.pilotId);
      const id = uuid();
      db.run(
        "INSERT INTO schedules (id, org_id, mission_id, mission_name, drone_id, pilot_id, planned_at, status, created_at) VALUES (?, ?, ?, (SELECT name FROM missions WHERE id = ?), ?, ?, ?, 'scheduled', ?)",
        id,
        a.orgId,
        req.body.missionId,
        req.body.missionId,
        req.body.droneId,
        req.body.pilotId ?? null,
        parseDate(req.body.plannedAt, 'plannedAt').toISOString(),
        nowIso(),
      );
      // Pre-compute the terrain profile used by the fleet overview ("terrain that will be encountered").
      const m = loadMission(a.orgId, req.body.missionId);
      if (!m.terrain && terrain.enabled) {
        const charge = (n: number) => chargeTiles({ header: () => undefined }, ctx.tileBudgets.terrain, a.userId, n, 'terrain');
        void terrain
          .profile(missionPath(m.plan), m.plan.home?.alt ?? null, charge)
          .then((s) => db.run('UPDATE missions SET terrain = ? WHERE id = ?', JSON.stringify(s), m.id))
          .catch(() => undefined);
      }
      audit(db, a.orgId, a.userId, 'schedule.create', id, { missionId: req.body.missionId, droneId: req.body.droneId });
      reply.code(201);
      return scheduleDto(db.get(`${SCHED_SELECT} WHERE s.id = ?`, id));
    },
  );

  app.patch<{ Params: { orgId: string; scheduleId: string }; Body: Static<typeof SchedulePatch> }>(
    '/api/v2/organisations/:orgId/schedules/:scheduleId',
    { schema: { tags: ['schedules'], body: SchedulePatch } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'mission.edit');
      const s = db.get<any>('SELECT * FROM schedules WHERE id = ? AND org_id = ?', req.params.scheduleId, a.orgId);
      if (!s) throw notFound('Schedule');
      if (req.body.pilotId) checkPilot(a.orgId, req.body.pilotId);
      if (req.body.status === 'cancelled' && ['in_progress', 'completed'].includes(s.status)) throw conflict('Schedule can no longer be cancelled');
      db.run(
        'UPDATE schedules SET planned_at = ?, pilot_id = ?, status = ? WHERE id = ?',
        req.body.plannedAt ? parseDate(req.body.plannedAt, 'plannedAt').toISOString() : s.planned_at,
        req.body.pilotId === undefined ? s.pilot_id : req.body.pilotId,
        req.body.status ?? s.status,
        s.id,
      );
      return scheduleDto(db.get(`${SCHED_SELECT} WHERE s.id = ?`, s.id));
    },
  );

  app.delete<{ Params: { orgId: string; scheduleId: string } }>('/api/v2/organisations/:orgId/schedules/:scheduleId', { schema: { tags: ['schedules'] } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId, 'mission.edit');
    if (db.run("DELETE FROM schedules WHERE id = ? AND org_id = ? AND status != 'in_progress'", req.params.scheduleId, a.orgId).changes === 0) throw notFound('Schedule');
    return { ok: true };
  });
}
