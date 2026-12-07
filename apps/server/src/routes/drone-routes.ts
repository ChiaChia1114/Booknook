import type { FastifyInstance } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import { Nullable } from '../lib/schema';
import type { DroneCreatedDto, DroneDto, FirmwarePackageDto, FirmwareUpdateDto, FleetTracksDto, MissionPlan, NextMissionDto } from '@athena-sky/shared';
import { COMMANDS, airframeById, can, flownFrom, missionPath, normalizePlan } from '@athena-sky/shared';
import type { AppContext } from '../context';
import { orgAccess } from '../auth/auth';
import { refuseTooMany } from '../auth/request-budget';
import { parseJson } from '../db/database';
import { audit } from '../lib/audit';
import { randomToken, sha256Hex } from '../lib/crypto';
import { HttpError, badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { deleteFlightsInBatches, dronesInFlight, storedFilesOf } from '../flights/cleanup';
import { clearInBatches, deleteInBatches } from '../db/batches';
import { trackPreviewAsync } from '../flights/flight-service';
import { readMultipart } from '../lib/multipart';
import { nowIso, uuid } from '../lib/util';
import { indexPages, rowsInParts } from '../lib/json-parts';
import { pacer, runInTurns, type Steps } from '../lib/slice';
import { batteryHealthOf, droneTotalsSteps, healthAverage } from '../flights/drone-totals';
import { ownerOfWork } from '../lib/turns';

const OrgParams = Type.Object({ orgId: Type.String({ format: 'uuid' }) });
const TracksQuery = Type.Object({
  days: Type.Optional(Type.Integer({ minimum: 1, maximum: 365 })),
  fleetId: Type.Optional(Type.String({ format: 'uuid' })),
  droneId: Type.Optional(Type.String({ format: 'uuid' })),
  perDrone: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
});
const DroneParams = Type.Object({ orgId: Type.String({ format: 'uuid' }), droneId: Type.String({ format: 'uuid' }) });
type DroneP = Static<typeof DroneParams>;

const DroneBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 100 }),
  model: Type.Optional(Type.String({ maxLength: 100 })),
  serial: Type.Optional(Type.String({ maxLength: 100 })),
  fleetId: Type.Optional(Nullable(Type.String({ format: 'uuid' }))),
  notes: Type.Optional(Type.String({ maxLength: 2000 })),
  airframeId: Type.Optional(Nullable(Type.String({ maxLength: 60 }))),
});
const DronePatch = Type.Partial(DroneBody);
const CommandBody = Type.Object({
  command: Type.Union(COMMANDS.map((c) => Type.Literal(c))),
  params: Type.Optional(
    Type.Object({
      alt: Type.Optional(Type.Number()),
      lat: Type.Optional(Type.Number()),
      lon: Type.Optional(Type.Number()),
      mode: Type.Optional(Type.String({ maxLength: 16 })),
      speed: Type.Optional(Type.Number()),
      fromSeq: Type.Optional(Type.Integer()),
    }),
  ),
});
const FirmwareUpdateBody = Type.Object({ packageId: Type.String({ format: 'uuid' }) });

const tag = { tags: ['drones'] };

export function registerDroneRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db, hub, storage, config } = ctx;

  /**
   * The drone's next scheduled mission. Its route and terrain – of a mission met before in `routes`
   * (one answer) – are not read again: its plan (hundreds of KB for thousands of items) is read once.
   */
  const nextMission = (droneId: string, routes?: Map<string, { route: [number, number][]; terrain: NextMissionDto['terrain'] }>): NextMissionDto | null => {
    const r = db.get<{ id: string; mission_id: string; planned_at: string; name: string }>(
      `SELECT s.id, s.mission_id, s.planned_at, m.name FROM schedules s JOIN missions m ON m.id = s.mission_id
        WHERE s.drone_id = ? AND s.status IN ('scheduled','uploaded') AND s.planned_at >= ? ORDER BY s.planned_at LIMIT 1`,
      droneId,
      new Date(Date.now() - 6 * 3_600_000).toISOString(),
    );
    if (!r) return null;
    let known = routes?.get(r.mission_id);
    if (!known) {
      const m = db.get<{ plan: string; terrain: string | null }>('SELECT plan, terrain FROM missions WHERE id = ?', r.mission_id);
      const path = missionPath(parseJson<MissionPlan>(m?.plan, normalizePlan({})));
      // At most ~500 points (a survey grid can have thousands): enough for a map.
      const k = Math.max(1, Math.ceil(path.length / 500));
      known = { route: path.filter((_, i) => i % k === 0 || i === path.length - 1).map((p) => [p.lat, p.lon] as [number, number]), terrain: parseJson(m?.terrain, null) };
      routes?.set(r.mission_id, known);
    }
    return { scheduleId: r.id, missionId: r.mission_id, name: r.name, plannedAt: r.planned_at, terrain: known.terrain, route: known.route };
  };

  /**
   * The drone as listed – with what its flights add up to, read from the index of its flights a page
   * at a time (see drone-totals.ts): a drone of a long history never holds up the server.
   */
  function* droneDtoSteps(r: any): Steps<DroneDto> {
    const totals = yield* droneTotalsSteps(db, r.id);
    const health = healthAverage(totals.health);
    const live = hub.droneState(r.id);
    const tel = live?.online ? live.telemetry : null;
    return {
      id: r.id,
      name: r.name,
      model: r.model,
      serial: r.serial,
      fleetId: r.fleet_id,
      fleetName: r.fleet_name ?? null,
      airframeId: r.airframe_id ?? null,
      firmwareVersion: live?.firmware ?? r.firmware_version,
      notes: r.notes,
      createdAt: r.created_at,
      lastSeenAt: live?.online ? nowIso() : r.last_seen_at,
      lastPosition: tel ? { lat: tel.lat, lon: tel.lon, altMsl: tel.altMsl } : r.last_lat !== null ? { lat: r.last_lat, lon: r.last_lon, altMsl: r.last_alt ?? 0 } : null,
      online: live?.online ?? false,
      inFlight: !!live?.flightId,
      flightCount: totals.finished,
      flightTimeS: totals.time.value,
      distanceM: totals.distance.value,
      // Equivalent full cycles: the battery used by all flights, in whole packs.
      batteryCycles: Math.round(totals.batteryUsedPct) / 100,
      batteryHealthPct: batteryHealthOf(totals.rates),
      // The average health of its latest ten flights with one.
      healthScore: health === null ? null : Math.round(health),
      nextMission: nextMission(r.id),
      linkKeyPrefix: r.link_key_prefix,
    };
  }
  const droneDto = (r: any): Promise<DroneDto> => runInTurns(droneDtoSteps(r));
  /** Steps making the JSON of what `steps` make. */
  function* jsonOf<T>(steps: Steps<T>): Steps<string> {
    return JSON.stringify(yield* steps);
  }

  /** How many commands stopping the drone had been sent when a command request was received (see `Hub.stopsSentTo`). */
  const receivedStops = new WeakMap<object, number>();

  const DRONE_SELECT = 'SELECT d.*, f.name AS fleet_name FROM drones d LEFT JOIN fleets f ON f.id = d.fleet_id';

  const loadDrone = (orgId: string, droneId: string): any => {
    const r = db.get(`${DRONE_SELECT} WHERE d.id = ? AND d.org_id = ?`, droneId, orgId);
    if (!r) throw notFound('Drone');
    return r;
  };

  const checkFleet = (orgId: string, fleetId: string | null | undefined) => {
    if (fleetId && !db.get('SELECT 1 FROM fleets WHERE id = ? AND org_id = ?', fleetId, orgId)) throw badRequest('Unknown fleet');
  };
  const checkAirframe = (airframeId: string | null | undefined) => {
    if (airframeId && !airframeById(airframeId)) throw badRequest(`Unknown airframe ${airframeId}`);
  };

  app.get<{ Params: Static<typeof OrgParams>; Querystring: Static<typeof TracksQuery> }>(
    '/api/v2/organisations/:orgId/fleet/tracks',
    {
      schema: {
        ...tag,
        summary: 'Where each drone has been (the tracks of its latest flights of the period) and the route of its next mission – drones a page at a time (by name)',
        params: OrgParams,
        querystring: TracksQuery,
      },
    },
    async (req): Promise<FleetTracksDto> => {
      const a = orgAccess(db, req, req.params.orgId);
      const days = req.query.days ?? 30;
      const perDrone = req.query.perDrone ?? 5;
      const fleetId = req.query.fleetId || null;
      const droneId = req.query.droneId || null;
      const offset = req.query.offset ?? 0;
      const limit = req.query.limit ?? 500;
      const since = new Date(Date.now() - days * 86_400_000).toISOString();
      const where = 'org_id = ? AND (? IS NULL OR fleet_id = ?) AND (? IS NULL OR id = ?)';
      const args = [a.orgId, fleetId, fleetId, droneId, droneId];
      const total = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM drones WHERE ${where}`, ...args)!.n;
      const drones = db.all<{ id: string; name: string }>(`SELECT id, name FROM drones WHERE ${where} ORDER BY name, id LIMIT ? OFFSET ?`, ...args, limit, offset);
      const out: FleetTracksDto['drones'] = [];
      // A few drones a turn (see pacer): hundreds of them, with their flights' tracks and their next
      // missions' routes, never hold up the server; a mission many fly next is read once.
      const routes = new Map<string, { route: [number, number][]; terrain: NextMissionDto['terrain'] }>();
      const pace = pacer();
      for (const d of drones) {
        await pace();
        const rows = db.all<{ id: string; started_at: string; status: string; track_preview: string | null }>(
          `SELECT f.id, f.started_at, f.status, f.track_preview FROM flights f
            WHERE f.drone_id = ? AND f.started_at >= ? AND f.start_lat IS NOT NULL AND f.status != 'processing' ORDER BY f.started_at DESC LIMIT ?`,
          d.id,
          since,
          perDrone,
        );
        const flights: FleetTracksDto['drones'][number]['flights'] = [];
        // Stored with each finished flight (read from its samples, a page at a time, the first time).
        for (const r of rows) flights.push({ flightId: r.id, startedAt: r.started_at, track: await trackPreviewAsync(db, r) });
        out.push({ droneId: d.id, droneName: d.name, flights, nextMission: nextMission(d.id, routes) });
      }
      return { days, total, offset, drones: out };
    },
  );

  app.get<{ Params: Static<typeof OrgParams>; Querystring: { fleetId?: string } }>(
    '/api/v2/organisations/:orgId/drones',
    { schema: { ...tag, summary: 'Fleet assets with live status, firmware, flight hours, battery and next mission', params: OrgParams } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId);
      const fleetId = req.query.fleetId || null;
      // In order of name – as it is when asked for: their rowids in one go, from the index – then
      // each drone read and written by itself in a turn of the event loop's (see json-parts.ts), what
      // its flights add up to read a page of them at a time (a drone of a long history in turns of its
      // own): a large fleet never holds up the server. One renamed meanwhile is listed once, where it
      // was – never skipped nor twice.
      const rids = db
        .all<{ rid: number }>('SELECT d.rowid AS rid FROM drones d WHERE d.org_id = ? AND (? IS NULL OR d.fleet_id = ?) ORDER BY d.name, d.rowid', a.orgId, fleetId, fleetId)
        .map((r) => r.rid);
      const body = rowsInParts(
        ownerOfWork(),
        indexPages(rids.length, 200),
        // Read again only if still of the organisation and the fleet: a drone deleted after its rowid
        // was found can have left it to another drone.
        (i) => {
          const r = db.get<any>(`${DRONE_SELECT} WHERE d.rowid = ? AND d.org_id = ? AND (? IS NULL OR d.fleet_id = ?)`, rids[i]!, a.orgId, fleetId, fleetId);
          return r ? jsonOf(droneDtoSteps(r)) : null;
        },
        200,
      );
      return reply.type('application/json; charset=utf-8').send(body);
    },
  );

  app.post<{ Params: Static<typeof OrgParams>; Body: Static<typeof DroneBody> }>(
    '/api/v2/organisations/:orgId/drones',
    { schema: { ...tag, summary: 'Register a drone (returns its link key once)', params: OrgParams, body: DroneBody } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.manage');
      checkFleet(a.orgId, req.body.fleetId);
      checkAirframe(req.body.airframeId);
      const id = uuid();
      const key = randomToken('adk_', 32);
      db.run(
        `INSERT INTO drones (id, org_id, fleet_id, name, model, serial, notes, link_key_hash, link_key_prefix, created_at, airframe_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        a.orgId,
        req.body.fleetId ?? null,
        req.body.name.trim(),
        req.body.model ?? '',
        req.body.serial ?? '',
        req.body.notes ?? '',
        sha256Hex(key),
        key.slice(0, 10),
        nowIso(),
        req.body.airframeId ?? null,
      );
      audit(db, a.orgId, a.userId, 'drone.create', id, { name: req.body.name });
      reply.code(201);
      const dto: DroneCreatedDto = { ...(await droneDto(loadDrone(a.orgId, id))), linkKey: key };
      return dto;
    },
  );

  app.get<{ Params: DroneP }>('/api/v2/organisations/:orgId/drones/:droneId', { schema: { ...tag, params: DroneParams } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId);
    return droneDto(loadDrone(a.orgId, req.params.droneId));
  });

  app.get<{ Params: DroneP }>(
    '/api/v2/organisations/:orgId/drones/:droneId/loaded-mission',
    {
      schema: {
        ...tag,
        summary: 'The mission loaded on the drone, as uploaded (later edits of the mission do not change it) – its plan flown from the drone\'s home, or from where it was started in the air',
        params: DroneParams,
      },
    },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId);
      const d = loadDrone(a.orgId, req.params.droneId);
      const m = ctx.hub.loadedMission(d.id);
      if (!m) return { mission: null };
      const home = ctx.hub.telemetryOf(d.id)?.home ?? null;
      return {
        mission: {
          missionId: m.missionId,
          name: m.name,
          uploadedAt: m.uploadedAt,
          seq: m.seq,
          total: m.total,
          plan: flownFrom(m.plan, home ? { lat: home.lat, lon: home.lon } : null, m.start),
        },
      };
    },
  );

  app.patch<{ Params: DroneP; Body: Static<typeof DronePatch> }>(
    '/api/v2/organisations/:orgId/drones/:droneId',
    { schema: { ...tag, params: DroneParams, body: DronePatch } },
    async (req) => {
      const onlyFleet = Object.keys(req.body).every((k) => k === 'fleetId');
      const a = orgAccess(db, req, req.params.orgId);
      if (!can(a.role, 'drone.manage') && !(onlyFleet && can(a.role, 'fleet.manage'))) throw forbidden();
      const d = loadDrone(a.orgId, req.params.droneId);
      checkFleet(a.orgId, req.body.fleetId);
      checkAirframe(req.body.airframeId);
      db.run(
        'UPDATE drones SET name = ?, model = ?, serial = ?, fleet_id = ?, notes = ?, airframe_id = ? WHERE id = ?',
        req.body.name?.trim() ?? d.name,
        req.body.model ?? d.model,
        req.body.serial ?? d.serial,
        req.body.fleetId === undefined ? d.fleet_id : req.body.fleetId,
        req.body.notes ?? d.notes,
        req.body.airframeId === undefined ? d.airframe_id : req.body.airframeId,
        d.id,
      );
      hub.refreshDroneMeta(d.id);
      audit(db, a.orgId, a.userId, 'drone.update', d.id, req.body as Record<string, unknown>);
      return droneDto(loadDrone(a.orgId, d.id));
    },
  );

  app.delete<{ Params: DroneP }>(
    '/api/v2/organisations/:orgId/drones/:droneId',
    { schema: { ...tag, summary: 'Delete a drone with its flights and their files (not while it is flying)', params: DroneParams } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.manage');
      const d = loadDrone(a.orgId, req.params.droneId);
      // Its flights go with it: not while one is still being recorded.
      const flying = () => {
        if (dronesInFlight(db, { droneId: d.id }).length) {
          throw new HttpError(409, 'drone_in_flight', `${d.name} is flying – delete it once it has landed and its flight has been closed`);
        }
      };
      // Nor while airspace is reserved for it: released first (cancelled – at the external flight
      // authority too, where one decides), as the operator alone can (see migration 26).
      const unreleased = () => {
        const refs = db
          .all<{ reference: string }>(
            "SELECT reference FROM authorizations WHERE drone_id = ? AND status IN ('pending', 'approved') AND end_at > ? ORDER BY start_at, id LIMIT 6",
            d.id,
            nowIso(),
          )
          .map((r) => r.reference);
        if (refs.length) {
          throw new HttpError(
            409,
            'drone_has_authorizations',
            `${d.name} has airspace authorisations in effect or to come (${refs.slice(0, 5).join(', ')}${refs.length > 5 ? ', …' : ''}) – cancel them, then delete it`,
            { references: refs.slice(0, 5) },
          );
        }
      };
      flying();
      unreleased();
      // Its link closed and refused meanwhile: it cannot take off while its flights are deleted.
      if (!hub.retire({ droneId: d.id })) throw new HttpError(409, 'drone_being_deleted', `${d.name} is being deleted already`);
      try {
        // Its flights a batch at a time, the event loop getting turns in between (see
        // deleteFlightsInBatches), and so what else refers to it – the drone itself then quick to delete.
        // Its notifications and authorisations stay in the history (an authorisation as the deleted
        // drone's: never one for the whole organisation) – those ended or closed; one requested for it
        // meanwhile keeps it from being deleted (see `unreleased`).
        await deleteFlightsInBatches(db, storage, { droneId: d.id });
        await clearInBatches(db, 'notifications', 'drone_id', d.id, { forget: true });
        await clearInBatches(db, 'authorizations', 'drone_id', d.id, {
          where: "status NOT IN ('pending', 'approved') OR end_at <= ?",
          whereArgs: [nowIso()],
          set: 'drone_deleted = 1',
          forget: true,
        });
        await deleteInBatches(db, 'schedules', 'drone_id = ?', [d.id]);
        await deleteInBatches(db, 'maintenance_records', 'drone_id = ?', [d.id]);
        await deleteInBatches(db, 'firmware_updates', 'drone_id = ?', [d.id]);
        if (!db.get('SELECT 1 FROM drones WHERE id = ?', d.id)) return { ok: true };
        flying();
        unreleased();
        // What was added meanwhile, if anything, goes with it.
        const files = storedFilesOf(db, { droneId: d.id });
        db.run('DELETE FROM drones WHERE id = ?', d.id);
        hub.removeDrone(d.id);
        for (const f of files) storage.remove(f);
        audit(db, a.orgId, a.userId, 'drone.delete', d.id, { name: d.name });
        return { ok: true };
      } finally {
        hub.release({ droneId: d.id });
      }
    },
  );

  app.post<{ Params: DroneP }>(
    '/api/v2/organisations/:orgId/drones/:droneId/link-key',
    { schema: { ...tag, summary: 'Rotate the drone link key (disconnects the drone)', params: DroneParams } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.manage');
      loadDrone(a.orgId, req.params.droneId);
      const key = randomToken('adk_', 32);
      db.run('UPDATE drones SET link_key_hash = ?, link_key_prefix = ? WHERE id = ?', sha256Hex(key), key.slice(0, 10), req.params.droneId);
      hub.disconnectDrone(req.params.droneId, 'link key rotated');
      audit(db, a.orgId, a.userId, 'drone.key_rotate', req.params.droneId);
      return { linkKey: key, linkKeyPrefix: key.slice(0, 10) };
    },
  );

  app.get<{ Params: DroneP }>(
    '/api/v2/organisations/:orgId/drones/:droneId/live',
    { schema: { tags: ['realtime'], summary: 'Live state (telemetry, controller, mission) of a drone', params: DroneParams } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId);
      loadDrone(a.orgId, req.params.droneId);
      return hub.droneState(req.params.droneId);
    },
  );

  app.post<{ Params: DroneP; Body: Static<typeof CommandBody> }>(
    '/api/v2/organisations/:orgId/drones/:droneId/commands',
    {
      schema: { tags: ['realtime'], summary: 'Send a flight command (waits for the drone acknowledgement)', params: DroneParams, body: CommandBody },
      // A member's commands – over the API as over the live connection – are within one budget
      // (see `Hub.allowCommand`): more are refused before anything else is done for them. When the
      // command is received – before it waits for its turns: told to stop since, the drone is not
      // sent it (see `Hub.sendCommand`).
      onRequest: async (req, reply) => {
        receivedStops.set(req, hub.stopsSentTo((req.params as DroneP).droneId));
        const a = orgAccess(db, req, (req.params as DroneP).orgId, 'drone.control');
        if (!hub.allowCommand(a.orgId, a.userId)) await refuseTooMany(reply, 'Too many commands at once – wait a moment and try again');
      },
    },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.control');
      loadDrone(a.orgId, req.params.droneId);
      const r = await hub.sendCommand(a.orgId, req.params.droneId, { id: a.userId, name: a.userName, role: a.role }, req.body.command, req.body.params ?? {}, null, {
        stopsWhenReceived: receivedStops.get(req),
      });
      if (!r.delivered) throw conflict(r.message ?? 'Command rejected');
      return { result: r.result, message: r.message ?? null };
    },
  );

  // --- Firmware packages & over-the-air updates -------------------------------------------

  const packageDto = (r: any): FirmwarePackageDto => ({
    id: r.id,
    version: r.version,
    model: r.model,
    filename: r.filename,
    size: r.size,
    sha256: r.sha256,
    notes: r.notes,
    createdAt: r.created_at,
  });
  const updateDto = (r: any): FirmwareUpdateDto => ({
    id: r.id,
    droneId: r.drone_id,
    droneName: r.drone_name,
    packageId: r.package_id,
    version: r.version,
    status: r.status,
    progress: r.progress,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });
  const UPDATE_SELECT = `SELECT u.*, d.name AS drone_name, p.version FROM firmware_updates u
    JOIN drones d ON d.id = u.drone_id JOIN firmware_packages p ON p.id = u.package_id`;

  app.get<{ Params: Static<typeof OrgParams> }>('/api/v2/organisations/:orgId/firmware', { schema: { tags: ['firmware'], params: OrgParams } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId);
    return db.all('SELECT * FROM firmware_packages WHERE org_id = ? ORDER BY created_at DESC', a.orgId).map(packageDto);
  });

  app.post<{ Params: Static<typeof OrgParams> }>(
    '/api/v2/organisations/:orgId/firmware',
    { schema: { tags: ['firmware'], summary: 'Upload a firmware package (multipart: file, version, model, notes)', params: OrgParams, consumes: ['multipart/form-data'] } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'firmware.manage');
      const { fields, files } = await readMultipart(req, storage, 'firmware', config.maxUploadMb * 1_048_576);
      const file = files[0];
      const version = (fields.version ?? '').trim();
      // As drones report theirs, e.g. "athena-fc 2.4.0": words of letters, digits and . + - _ with single spaces between.
      if (!file || version.length > 40 || !/^[\w.+-]+(?: [\w.+-]+)*$/.test(version)) {
        if (file) storage.remove(file.stored.storagePath);
        throw badRequest('A firmware file and a version (up to 40 letters, digits, . + - _ and single spaces) are required');
      }
      const model = (fields.model ?? '').trim().slice(0, 100);
      // One package per version and model: the version is what drones report and updates are chosen by.
      if (db.get('SELECT 1 FROM firmware_packages WHERE org_id = ? AND version = ? AND model = ?', a.orgId, version, model)) {
        storage.remove(file.stored.storagePath);
        throw conflict(`Firmware ${version}${model ? ` for ${model}` : ''} has already been uploaded`);
      }
      const id = uuid();
      db.run(
        'INSERT INTO firmware_packages (id, org_id, version, model, filename, size, sha256, storage_path, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        a.orgId,
        version,
        model,
        file.filename,
        file.stored.size,
        file.stored.sha256,
        file.stored.storagePath,
        (fields.notes ?? '').slice(0, 2000),
        nowIso(),
      );
      storage.adopt(file.stored.storagePath);
      audit(db, a.orgId, a.userId, 'firmware.upload', id, { version, sha256: file.stored.sha256 });
      reply.code(201);
      return packageDto(db.get('SELECT * FROM firmware_packages WHERE id = ?', id));
    },
  );

  app.delete<{ Params: { orgId: string; packageId: string } }>('/api/v2/organisations/:orgId/firmware/:packageId', { schema: { tags: ['firmware'] } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId, 'firmware.manage');
    const p = db.get<{ storage_path: string }>('SELECT storage_path FROM firmware_packages WHERE id = ? AND org_id = ?', req.params.packageId, a.orgId);
    if (!p) throw notFound('Firmware package');
    db.run('DELETE FROM firmware_packages WHERE id = ?', req.params.packageId);
    storage.remove(p.storage_path);
    return { ok: true };
  });

  app.get<{ Params: Static<typeof OrgParams>; Querystring: { droneId?: string } }>(
    '/api/v2/organisations/:orgId/firmware-updates',
    { schema: { tags: ['firmware'], params: OrgParams } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId);
      const droneId = req.query.droneId || null;
      // The latest 200, read from the latest in the index of the organisation's or the drone's
      // updates by time (migration 30): not all of them sorted (each request adds one).
      const rows =
        droneId === null
          ? db.all(
              `SELECT u.*, d.name AS drone_name, p.version FROM firmware_updates u INDEXED BY firmware_updates_org
                JOIN drones d ON d.id = u.drone_id JOIN firmware_packages p ON p.id = u.package_id
                WHERE u.org_id = ? ORDER BY u.created_at DESC, u.rowid DESC LIMIT 200`,
              a.orgId,
            )
          : db.all(
              `SELECT u.*, d.name AS drone_name, p.version FROM firmware_updates u INDEXED BY firmware_updates_drone_time
                JOIN drones d ON d.id = u.drone_id JOIN firmware_packages p ON p.id = u.package_id
                WHERE u.drone_id = ? AND u.org_id = ? ORDER BY u.created_at DESC, u.rowid DESC LIMIT 200`,
              droneId,
              a.orgId,
            );
      return rows.map(updateDto);
    },
  );

  app.post<{ Params: DroneP; Body: Static<typeof FirmwareUpdateBody> }>(
    '/api/v2/organisations/:orgId/drones/:droneId/firmware-updates',
    { schema: { tags: ['firmware'], summary: 'Schedule a remote firmware update (sent immediately if online)', params: DroneParams, body: FirmwareUpdateBody } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'firmware.manage');
      loadDrone(a.orgId, req.params.droneId);
      if (!db.get('SELECT 1 FROM firmware_packages WHERE id = ? AND org_id = ?', req.body.packageId, a.orgId)) throw notFound('Firmware package');
      const state = hub.droneState(req.params.droneId);
      if (state?.telemetry?.armed) throw conflict('Cannot update firmware while the drone is armed');
      const id = uuid();
      db.tx(() => {
        db.run("UPDATE firmware_updates SET status = 'cancelled', updated_at = ? WHERE drone_id = ? AND status = 'pending'", nowIso(), req.params.droneId);
        db.run(
          "INSERT INTO firmware_updates (id, org_id, drone_id, package_id, status, progress, requested_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)",
          id,
          a.orgId,
          req.params.droneId,
          req.body.packageId,
          a.userId,
          nowIso(),
          nowIso(),
        );
      });
      audit(db, a.orgId, a.userId, 'firmware.update', req.params.droneId, { packageId: req.body.packageId });
      hub.dispatchPendingFirmware(req.params.droneId);
      reply.code(201);
      return updateDto(db.get(`${UPDATE_SELECT} WHERE u.id = ?`, id));
    },
  );

  app.post<{ Params: { orgId: string; updateId: string } }>('/api/v2/organisations/:orgId/firmware-updates/:updateId/cancel', { schema: { tags: ['firmware'] } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId, 'firmware.manage');
    const r = db.run("UPDATE firmware_updates SET status = 'cancelled', updated_at = ? WHERE id = ? AND org_id = ? AND status IN ('pending','sent')", nowIso(), req.params.updateId, a.orgId);
    if (r.changes === 0) throw conflict('Update cannot be cancelled in its current state');
    return updateDto(db.get(`${UPDATE_SELECT} WHERE u.id = ?`, req.params.updateId));
  });

  // Drone-side download of a firmware image (one-time token issued when the update is dispatched).
  app.get<{ Params: { updateId: string }; Querystring: { token?: string } }>(
    '/api/v2/link/firmware/:updateId',
    { schema: { tags: ['link'], summary: 'Firmware image download for the drone (tokenised URL)' } },
    async (req, reply) => {
      const u = db.get<{ download_token_hash: string | null; status: string; storage_path: string; filename: string; size: number }>(
        `SELECT u.download_token_hash, u.status, p.storage_path, p.filename, p.size FROM firmware_updates u
          JOIN firmware_packages p ON p.id = u.package_id WHERE u.id = ?`,
        req.params.updateId,
      );
      if (!u || !u.download_token_hash || !req.query.token || sha256Hex(req.query.token) !== u.download_token_hash) throw notFound('Firmware');
      if (['completed', 'failed', 'cancelled'].includes(u.status)) throw new HttpError(410, 'gone', 'Update is no longer active');
      reply.header('content-type', 'application/octet-stream');
      reply.header('content-length', String(u.size));
      reply.header('content-disposition', `attachment; filename="${u.filename}"`);
      return reply.send(storage.stream(u.storage_path));
    },
  );
}

/** Creates a fresh tokenised download URL for an update (called by the hub when dispatching). */
export function createFirmwareDownloadUrl(ctx: Pick<AppContext, 'db' | 'config'>, updateId: string): string {
  const token = randomToken('', 24);
  ctx.db.run('UPDATE firmware_updates SET download_token_hash = ? WHERE id = ?', sha256Hex(token), updateId);
  return `${ctx.config.publicUrl}/api/v2/link/firmware/${updateId}?token=${encodeURIComponent(token)}`;
}
