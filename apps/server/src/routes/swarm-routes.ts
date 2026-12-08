import type { FastifyInstance } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import { FORMATION_PATTERNS } from '@athena-sky/shared';
import type { AppContext } from '../context';
import { sendJsonInParts } from '../lib/json-parts';
import { orgAccess } from '../auth/auth';
import { parseDate } from '../lib/util';
import { badRequest } from '../lib/errors';

const Uuid = Type.String({ format: 'uuid' });
const OrgParams = Type.Object({ orgId: Uuid });
const SwarmParams = Type.Object({ orgId: Uuid, swarmId: Uuid });
const Options = Type.Object({
  mode: Type.Union([Type.Literal('formation'), Type.Literal('split')]),
  pattern: Type.Optional(Type.Union(FORMATION_PATTERNS.map((p) => Type.Literal(p)))),
  spacingM: Type.Optional(Type.Number({ minimum: 2, maximum: 500 })),
  altStepM: Type.Optional(Type.Number({ minimum: 0, maximum: 50 })),
  syncWaypoints: Type.Optional(Type.Boolean()),
  syncLanding: Type.Optional(Type.Boolean()),
});
const PlanBody = Type.Object({
  missionId: Uuid,
  droneIds: Type.Array(Uuid, { minItems: 2, maxItems: 12 }),
  options: Options,
});
const CreateBody = Type.Object({
  missionId: Uuid,
  droneIds: Type.Array(Uuid, { minItems: 2, maxItems: 12 }),
  options: Options,
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  acceptWarnings: Type.Optional(Type.Boolean()),
  acceptAirspaceConflicts: Type.Optional(
    Type.Boolean({ description: 'Upload although the airspace check of a drone is blocked (owners and administrators only – it takes both drone control and authorisation decisions; recorded in the audit log)' }),
  ),
});
const ActionBody = Type.Object({
  action: Type.Union(['start', 'pause', 'resume', 'rtl', 'land', 'end'].map((a) => Type.Literal(a))),
});
const NotificationQuery = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  before: Type.Optional(Type.String({ format: 'date-time', description: 'Those made before this time – with beforeId, the page after the notification of this time and id' })),
  beforeId: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description: "The id of a page's last notification (its createdAt as before): the next page – those of the same millisecond included, none twice",
    }),
  ),
  active: Type.Optional(Type.Boolean()),
});
const ReadBody = Type.Object({ until: Type.Optional(Type.String({ format: 'date-time' })) });

export function registerSwarmRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db, swarms, notifications, hub } = ctx;
  /** How many commands stopping each of its drones had been sent when an action was received (see `Hub.stopsSentTo`). */
  const receivedStops = new WeakMap<object, ReadonlyMap<string, number>>();
  const tag = { tags: ['swarms'] };

  app.post<{ Params: Static<typeof OrgParams>; Body: Static<typeof PlanBody> }>(
    '/api/v2/organisations/:orgId/swarms/preview',
    { schema: { ...tag, summary: 'Plan a swarm operation (per-drone missions, sync points, timing, separation) without uploading', params: OrgParams, body: PlanBody } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'mission.edit');
      // Long plans of many drones: written a part at a time.
      return sendJsonInParts(reply, await swarms.preview(a.orgId, req.body));
    },
  );

  app.post<{ Params: Static<typeof OrgParams>; Body: Static<typeof CreateBody> }>(
    '/api/v2/organisations/:orgId/swarms',
    { schema: { ...tag, summary: 'Create a swarm operation and upload the missions to its drones', params: OrgParams, body: CreateBody } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.control');
      const out = await swarms.create(a.orgId, { id: a.userId, name: a.userName, role: a.role }, req.body);
      reply.code(201);
      return out;
    },
  );

  app.get<{ Params: Static<typeof OrgParams> }>('/api/v2/organisations/:orgId/swarms', { schema: { ...tag, summary: 'Recent swarm operations', params: OrgParams } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId);
    return swarms.list(a.orgId);
  });

  app.get<{ Params: Static<typeof SwarmParams> }>('/api/v2/organisations/:orgId/swarms/:swarmId', { schema: { ...tag, params: SwarmParams } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId);
    return swarms.get(a.orgId, req.params.swarmId);
  });

  app.post<{ Params: Static<typeof SwarmParams>; Body: Static<typeof ActionBody> }>(
    '/api/v2/organisations/:orgId/swarms/:swarmId/actions',
    {
      schema: {
        ...tag,
        summary: 'Start (synchronised take-off), pause, resume, return home, land or end a swarm operation',
        params: SwarmParams,
        body: ActionBody,
      },
      // When it is received – before it waits for its turns: a drone told to stop since is not set
      // flying by it (see `SwarmService.action`).
      onRequest: (req, _reply, done) => {
        const { swarmId } = req.params as Static<typeof SwarmParams>;
        receivedStops.set(req, new Map(swarms.memberDrones(swarmId).map((id) => [id, hub.stopsSentTo(id)])));
        done();
      },
    },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.control');
      return swarms.action(a.orgId, req.params.swarmId, { id: a.userId, name: a.userName, role: a.role }, req.body.action as 'start', receivedStops.get(req));
    },
  );

  const MemberParams = Type.Object({ orgId: Uuid, swarmId: Uuid, droneId: Uuid });
  app.post<{ Params: Static<typeof MemberParams> }>(
    '/api/v2/organisations/:orgId/swarms/:swarmId/members/:droneId/leave',
    {
      schema: {
        ...tag,
        summary: 'Leave out a drone whose data link is lost (you know where it is): the others no longer wait for it, nor keep clear of where it may fly, until it is heard from again',
        params: MemberParams,
      },
    },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.control');
      return swarms.leaveOut(a.orgId, req.params.swarmId, { id: a.userId, name: a.userName, role: a.role }, req.params.droneId);
    },
  );

  // --- Notification centre ------------------------------------------------------------------

  app.get<{ Params: Static<typeof OrgParams>; Querystring: Static<typeof NotificationQuery> }>(
    '/api/v2/organisations/:orgId/notifications',
    { schema: { tags: ['notifications'], summary: 'UTM, traffic, separation, drone and swarm notifications (newest first) with the unread count', params: OrgParams, querystring: NotificationQuery } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId);
      // As the times are stored (UTC, as `toISOString()` writes them – compared as text): however it was written.
      const before = req.query.before ? parseDate(req.query.before, 'before').toISOString() : null;
      if (req.query.beforeId && !before) throw badRequest('beforeId goes with before (the time of the notification it is)');
      return notifications.list(a.orgId, a.userId, { limit: req.query.limit, before, beforeId: req.query.beforeId ?? null, active: req.query.active });
    },
  );

  app.post<{ Params: Static<typeof OrgParams>; Body: Static<typeof ReadBody> }>(
    '/api/v2/organisations/:orgId/notifications/read',
    { schema: { tags: ['notifications'], summary: 'Mark notifications as read up to a time (default: now)', params: OrgParams, body: ReadBody } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId);
      // Never beyond now: what comes later is unread (see `markRead`).
      const until = req.body?.until ? parseDate(req.body.until, 'until') : new Date();
      return { readUntil: notifications.markRead(a.orgId, a.userId, until.toISOString()) };
    },
  );
}
