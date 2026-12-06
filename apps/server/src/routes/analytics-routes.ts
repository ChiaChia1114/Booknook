import type { FastifyInstance } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import type {
  DashboardDto,
  DroneStatsDto,
  DronesOperatorsDto,
  FlightLocationsDto,
  LocationPointDto,
  OperatorStatsDto,
} from '@athena-sky/shared';
import { can, daysBetween } from '@athena-sky/shared';
import type { AppContext } from '../context';
import { orgAccess } from '../auth/auth';
import { parseJson } from '../db/database';
import { resolveRange, zonedDay } from '../lib/util';
import { flightDto, recentAlertsSteps, trackPreviewAsync } from '../flights/flight-service';
import { activitySteps, droneStatsOf, operatorStatsOf } from '../flights/activity';
import { pacer, runSliced } from '../lib/slice';
import { flightsByRowid, flightsInWindows, periodPageSteps } from '../flights/windows';
import { turns } from '../lib/turns';

const OrgParams = Type.Object({ orgId: Type.String({ format: 'uuid' }) });
const RangeQuery = Type.Object({
  from: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
  fleetId: Type.Optional(Type.String({ format: 'uuid' })),
  tz: Type.Optional(Type.String({ maxLength: 64, description: 'IANA time zone the days are counted in (default UTC), e.g. Asia/Taipei' })),
});
type Q = Static<typeof RangeQuery>;
const LocationsQuery = Type.Object({
  from: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
  fleetId: Type.Optional(Type.String({ format: 'uuid' })),
  droneId: Type.Optional(Type.String({ format: 'uuid' })),
  compliance: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('compliant'), Type.Literal('non_compliant'), Type.Literal('unchecked')])),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000_000 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
});

const tag = { tags: ['analytics'] };

/** Most flights (with their tracks) returned per page of the flight locations. */
export const LOCATIONS_PAGE_MAX = 2000;

export function registerAnalyticsRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db, hub } = ctx;

  /** The drones of a fleet (null: no fleet asked for). */
  const fleetDrones = (fleetId: string | null): Set<string> | null => (fleetId ? new Set(db.all<{ id: string }>('SELECT id FROM drones WHERE fleet_id = ?', fleetId).map((r) => r.id)) : null);

  app.get<{ Params: Static<typeof OrgParams>; Querystring: Q }>(
    '/api/v2/organisations/:orgId/analytics/dashboard',
    { schema: { ...tag, summary: 'Dashboard: assets, users, flights and fleet performance (filter by period and fleet)', params: OrgParams, querystring: RangeQuery } },
    async (req): Promise<DashboardDto> => {
      const a = orgAccess(db, req, req.params.orgId, 'analytics.view');
      // The dashboard builds one entry per day: limit it to two years (as its heatmap and trends).
      const { from, to } = resolveRange(req.query.from, req.query.to, 30, 731);
      const f = from.toISOString();
      const t = to.toISOString();
      const fleetId = req.query.fleetId || null;
      // The flights of the period summed up a page at a time (see flights/activity.ts) – in all, per
      // day of the viewer's time zone (a flight at 07:00 in Taipei is on that day, not the UTC day
      // before), per drone and per pilot.
      const day = zonedDay(req.query.tz);
      const inFleet = fleetDrones(fleetId);
      const activity = await runSliced(activitySteps(db, a.orgId, f, t, { drones: inFleet, day }));
      const drones = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM drones WHERE org_id = ? AND (? IS NULL OR fleet_id = ?)', a.orgId, fleetId, fleetId)!.n;
      const members = db.all<{ role: string }>('SELECT role FROM memberships WHERE org_id = ?', a.orgId);
      // The drones connected now (of the fleet): what the hub holds, not a read of every drone.
      const live = hub.onlineDroneStates(a.orgId).filter((d) => !inFleet || inFleet.has(d.droneId));
      const onlineUsers = hub.onlineUsers(a.orgId);
      const perDay = new Map<string, { flights: number; flightTimeS: number }>();
      for (const d of daysBetween(day(from), day(to))) perDay.set(d, { flights: 0, flightTimeS: 0 });
      for (const [k, v] of activity.perDay) perDay.set(k, v);
      // Each part in a turn of its own (see runSliced): a large organisation's never holds up the server.
      const alerts = await runSliced(recentAlertsSteps(db, a.orgId, f, t, fleetId));
      // The latest ten (of the fleet), looked for a window of their start at a time (see
      // flights/windows.ts): an idle fleet's never through every flight of the period at once.
      const recent = await runSliced(
        (function* () {
          const rids: number[] = [];
          for (const r of flightsInWindows<{ rid: number }>(db, {
            orgId: a.orgId,
            from: f,
            to: t,
            dir: 'desc',
            select: 'f.rowid AS rid',
            where: fleetId ? ' AND f.drone_id IN (SELECT id FROM drones WHERE fleet_id = ?)' : '',
            args: fleetId ? [fleetId] : [],
            order: 'f.started_at DESC, f.rowid DESC',
          })) {
            if (r !== null) {
              if (rids.length < 10) rids.push(r.rid);
              continue;
            }
            if (rids.length >= 10) break;
            yield;
          }
          return yield* flightsByRowid(db, a.orgId, rids, flightDto, {
            from: f,
            to: t,
            where: fleetId ? ' AND f.drone_id IN (SELECT id FROM drones WHERE fleet_id = ?)' : '',
            args: fleetId ? [fleetId] : [],
          });
        })(),
      );
      const topDrones = droneStatsOf(db, a.orgId, fleetId, activity).slice(0, 5);
      await turns.next();
      const topPilots = operatorStatsOf(db, a.orgId, activity).slice(0, 5);
      return {
        range: { from: f, to: t },
        fleetId,
        totals: {
          drones,
          members: members.length,
          pilots: members.filter((m) => can(m.role as never, 'drone.control')).length,
          flights: activity.flights,
          flightTimeS: activity.time.value,
          distanceM: activity.distance.value,
          avgFlightS: activity.flights ? activity.time.value / activity.flights : 0,
          dronesOnline: live.length,
          // Online: a live connection, or the person asking (whose live connection may still be opening).
          pilotsOnline: new Set([...onlineUsers.filter((u) => can(u.role as never, 'drone.control')).map((u) => u.userId), ...(can(a.role, 'drone.control') ? [a.userId] : [])]).size,
          flightsInProgress: live.filter((d) => d.flightId).length,
          alerts: alerts.length,
        },
        flightsPerDay: [...perDay.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([date, v]) => ({ date, ...v })),
        topDrones,
        topPilots,
        recentFlights: recent,
        alerts,
      };
    },
  );

  app.get<{ Params: Static<typeof OrgParams>; Querystring: Q }>(
    '/api/v2/organisations/:orgId/analytics/drones-operators',
    { schema: { ...tag, summary: 'Drone and pilot analytics (most used drone, most experienced pilot, …)', params: OrgParams, querystring: RangeQuery } },
    async (req): Promise<DronesOperatorsDto> => {
      const a = orgAccess(db, req, req.params.orgId, 'analytics.view');
      const { from, to } = resolveRange(req.query.from, req.query.to, 365);
      const fleetId = req.query.fleetId || null;
      // The flights of the period summed up a page at a time (see flights/activity.ts).
      const activity = await runSliced(activitySteps(db, a.orgId, from.toISOString(), to.toISOString(), { drones: fleetDrones(fleetId) }));
      const drones = droneStatsOf(db, a.orgId, fleetId, activity);
      const operators = operatorStatsOf(db, a.orgId, activity);
      const byHours = [...operators].sort((x, y) => y.flightTimeS - x.flightTimeS);
      const byFlights = [...operators].sort((x, y) => y.flights - x.flights);
      return {
        range: { from: from.toISOString(), to: to.toISOString() },
        drones,
        operators,
        highlights: {
          mostUsedDrone: drones.find((d) => d.flights > 0) ?? null,
          mostExperiencedPilot: byHours[0]?.flights ? byHours[0] : null,
          mostActivePilot: byFlights[0]?.flights ? byFlights[0] : null,
        },
      };
    },
  );

  app.get<{ Params: Static<typeof OrgParams>; Querystring: Static<typeof LocationsQuery> }>(
    '/api/v2/organisations/:orgId/analytics/locations',
    {
      schema: {
        ...tag,
        summary: 'Flight locations with compliance status (filter by period, fleet, drone and compliance; most recent first, a page at a time)',
        params: OrgParams,
        querystring: LocationsQuery,
      },
    },
    async (req): Promise<FlightLocationsDto> => {
      const a = orgAccess(db, req, req.params.orgId, 'analytics.view');
      const { from, to } = resolveRange(req.query.from, req.query.to, 90);
      const fleetId = req.query.fleetId || null;
      const droneId = req.query.droneId || null;
      const limit = req.query.limit ?? LOCATIONS_PAGE_MAX;
      const offset = req.query.offset ?? 0;
      // Whether a flight was compliant is kept from its compliance check (stored as {"compliant":
      // true|false, …}; NULL until checked) in the index of the organisation's flights (migration
      // 23): the flights are counted and paged there – no flight's row read – a window of their
      // start at a time (see flights/windows.ts), then the page's flights read by themselves.
      let where = ' AND f.start_lat IS NOT NULL';
      const args: string[] = [];
      if (fleetId) {
        where += ' AND f.drone_id IN (SELECT id FROM drones WHERE fleet_id = ?)';
        args.push(fleetId);
      }
      if (droneId) {
        where += ' AND f.drone_id = ?';
        args.push(droneId);
      }
      const filter = req.query.compliance;
      const filterSql = filter === 'compliant' ? ' AND f.compliant = 1' : filter === 'non_compliant' ? ' AND f.compliant = 0' : filter === 'unchecked' ? ' AND f.compliant IS NULL' : '';
      type Counts = { flights: number; compliant: number; non_compliant: number; unchecked: number };
      const kept = (c: Counts) => (filter === 'compliant' ? c.compliant : filter === 'non_compliant' ? c.non_compliant : filter === 'unchecked' ? c.unchecked : c.flights);
      // The summary counts every flight of the period, whatever the page and the compliance filter
      // (and how many the filter keeps – in the same pass).
      const { sums: sum, rowids } = await runSliced(
        periodPageSteps<Counts>(db, {
          orgId: a.orgId,
          from: from.toISOString(),
          to: to.toISOString(),
          where,
          args,
          sums: 'COUNT(*) AS flights, SUM(f.compliant = 1) AS compliant, SUM(f.compliant = 0) AS non_compliant, SUM(f.compliant IS NULL) AS unchecked',
          keys: ['flights', 'compliant', 'non_compliant', 'unchecked'],
          pageWhere: filterSql,
          pageCount: kept,
          order: 'f.started_at DESC, f.id',
          offset,
          limit,
        }),
      );
      const total = kept(sum);
      const rows = await runSliced(flightsByRowid(db, a.orgId, rowids, (r) => r, { from: from.toISOString(), to: to.toISOString(), where: where + filterSql, args }));
      const points: LocationPointDto[] = [];
      // A turn at a time (each flight's track is made the first time it is shown).
      const pace = pacer();
      for (const r of rows) {
        await pace();
        const fd = flightDto(r);
        // Stored with the flight (read from its samples the first time, a page at a time).
        const track = await trackPreviewAsync(db, r);
        const compliance = parseJson<{ compliant: boolean; violations: { message: string }[] } | null>(r.compliance, null);
        points.push({
          flightId: fd.id,
          droneId: fd.droneId,
          droneName: fd.droneName,
          pilotName: fd.pilotName,
          lat: fd.startLat!,
          lon: fd.startLon!,
          startedAt: fd.startedAt,
          durationS: fd.durationS,
          maxAltM: fd.maxAltM,
          compliant: compliance ? compliance.compliant : null,
          violations: compliance?.violations.map((v) => v.message) ?? [],
          track,
        });
      }
      const compliant = sum.compliant;
      const nonCompliant = sum.non_compliant;
      return {
        range: { from: from.toISOString(), to: to.toISOString() },
        points,
        total,
        offset,
        summary: { flights: sum.flights, compliant, nonCompliant, unchecked: sum.flights - compliant - nonCompliant },
      };
    },
  );
}
