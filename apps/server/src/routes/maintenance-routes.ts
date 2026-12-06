import type { FastifyInstance } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import type { HeatmapDto, ReportSection, TrendDto } from '@athena-sky/shared';
import { HEALTH_INDICATORS, REPORT_SECTIONS, linearTrend, DASHBOARD_WIDGETS } from '@athena-sky/shared';
import { Nullable } from '../lib/schema';
import type { AppContext } from '../context';
import { orgAccess } from '../auth/auth';
import { parseJson } from '../db/database';
import { audit } from '../lib/audit';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { nowIso, resolveRange, zonedDay } from '../lib/util';
import { REPORT_MAX_FLIGHTS, buildReportSteps, reportCsvSteps, reportFlightCountSteps, reportHtmlSteps } from '../reports/report';
import { samplePagesSteps } from '../flights/flight-service';
import { runInTurns, runSliced, sortSteps, type Steps } from '../lib/slice';
import { flightsInWindows } from '../flights/windows';

/** Flights per window when the trends are read (each with its analysis): a step of a few ms. */
const TREND_WINDOW = 250;

/** `linearTrend` of many points in slices – the same sums in the same order, so the same result. */
function* linearTrendSteps<T>(items: readonly T[], x: (p: T) => number, y: (p: T) => number): Steps<ReturnType<typeof linearTrend>> {
  const n = items.length;
  if (n < 2) return null;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    if ((i & 8191) === 8191) yield;
    xs[i] = x(items[i]!);
    ys[i] = y(items[i]!);
    sx += xs[i]!;
    sy += ys[i]!;
  }
  // As linearTrend: points that are not finite left out.
  if (!xs.every(Number.isFinite) || !ys.every(Number.isFinite)) return linearTrend(Array.from(xs, (v, i) => ({ x: v, y: ys[i]! })));
  const mx = sx / n;
  const my = sy / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    if ((i & 16383) === 16383) yield;
    sxx += (xs[i]! - mx) ** 2;
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    syy += (ys[i]! - my) ** 2;
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  return { slope, intercept: my - slope * mx, r2: syy === 0 ? 1 : (sxy * sxy) / (sxx * syy), n };
}
import { sendJsonInParts } from '../lib/json-parts';

/** Most samples counted on a heatmap. */
const HEATMAP_POINTS = 400_000;
/** Room for the samples of a heatmap (lat, lon, …), kept for the next one (no new memory per request). */
const heatmapRooms: Float64Array[] = [];

const Uuid = Type.String({ format: 'uuid' });
const OrgParams = Type.Object({ orgId: Uuid });
const DroneParams = Type.Object({ orgId: Uuid, droneId: Uuid });
const TaskParams = Type.Object({ orgId: Uuid, taskId: Uuid });
const Interval = Type.Optional(Nullable(Type.Number({ exclusiveMinimum: 0, maximum: 100_000 })));
const TaskBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
  intervalHours: Interval,
  intervalFlights: Interval,
  intervalDays: Interval,
  notes: Type.Optional(Type.String({ maxLength: 2000 })),
  assigneeId: Type.Optional(Nullable(Uuid)),
});
const TaskPatch = Type.Partial(TaskBody);
const DoneBody = Type.Object({ notes: Type.Optional(Type.String({ maxLength: 2000 })), doneAt: Type.Optional(Type.String({ format: 'date-time' })) });
const RecordBody = Type.Object({ title: Type.String({ minLength: 1, maxLength: 200 }), notes: Type.Optional(Type.String({ maxLength: 2000 })), doneAt: Type.Optional(Type.String({ format: 'date-time' })) });
const ReportQuery = Type.Object({
  from: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
  fleetId: Type.Optional(Uuid),
  droneId: Type.Optional(Uuid),
  pilotId: Type.Optional(Uuid),
  sections: Type.Optional(Type.String({ maxLength: 200 })),
  format: Type.Optional(Type.Union([Type.Literal('json'), Type.Literal('csv'), Type.Literal('html')])),
});
const ReportCountQuery = Type.Object({
  from: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
  fleetId: Type.Optional(Uuid),
  droneId: Type.Optional(Uuid),
  pilotId: Type.Optional(Uuid),
});
const RangeQuery = Type.Object({ from: Type.Optional(Type.String()), to: Type.Optional(Type.String()), fleetId: Type.Optional(Uuid) });
const TrendQuery = Type.Object({
  metric: Type.String({ maxLength: 40 }),
  from: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
  fleetId: Type.Optional(Uuid),
  droneId: Type.Optional(Uuid),
  tz: Type.Optional(Type.String({ maxLength: 64, description: 'IANA time zone the daily means are counted in (default UTC)' })),
});
const PrefParams = Type.Object({ orgId: Uuid, key: Type.String({ pattern: '^[a-z0-9][a-z0-9_.-]{0,39}$' }) });

/** Metrics available for trends: flight-analysis metrics and flight fields. */
const TREND_METRICS: Record<string, { label: string; unit: string; source: 'metric' | 'flight' }> = {
  ...Object.fromEntries(HEALTH_INDICATORS.filter((i) => i.metric !== 'healthScore').map((i) => [i.metric, { label: i.label, unit: i.unit, source: 'metric' as const }])),
  routeMeanM: { label: 'Route deviation', unit: 'm', source: 'metric' },
  healthScore: { label: 'Flight health score', unit: '', source: 'flight' },
  durationS: { label: 'Flight duration', unit: 's', source: 'flight' },
  distanceM: { label: 'Flight distance', unit: 'm', source: 'flight' },
  maxAltM: { label: 'Maximum altitude', unit: 'm', source: 'flight' },
};
const FLIGHT_COLUMN: Record<string, string> = { healthScore: 'health_score', durationS: 'duration_s', distanceM: 'distance_m', maxAltM: 'max_alt_m' };

/** The dashboard layout: `{ widgets: [widget id, …] }` – known widgets, each once (or nothing: the default layout). */
function checkDashboardLayout(value: unknown): void {
  if (value === null) return;
  const widgets = typeof value === 'object' && !Array.isArray(value) ? (value as { widgets?: unknown }).widgets : undefined;
  const known = (w: unknown) => typeof w === 'string' && (DASHBOARD_WIDGETS as readonly string[]).includes(w);
  const ok = Array.isArray(widgets) && widgets.every(known) && new Set(widgets).size === widgets.length;
  if (!ok) throw badRequest(`The dashboard layout is { widgets: [...] } with each widget at most once, of: ${DASHBOARD_WIDGETS.join(', ')}`);
}

export function registerMaintenanceRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db, maintenance } = ctx;
  const tag = { tags: ['maintenance'] };

  app.get<{ Params: Static<typeof OrgParams> }>('/api/v2/organisations/:orgId/maintenance', { schema: { ...tag, summary: 'Maintenance overview: due tasks and predictive alerts per drone', params: OrgParams } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId);
    // A drone at a time (see runSliced): a large fleet with long histories never holds up the server.
    return runSliced(maintenance.overviewSteps(a.orgId));
  });

  app.get<{ Params: Static<typeof DroneParams> }>(
    '/api/v2/organisations/:orgId/drones/:droneId/maintenance',
    { schema: { ...tag, summary: 'Maintenance of a drone: tasks with due state, log and predictive health trends', params: DroneParams } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId);
      // Its flights read a page at a time (see drone-totals.ts): a long history never holds up the server.
      return runInTurns(maintenance.droneMaintenanceSteps(a.orgId, req.params.droneId));
    },
  );

  app.post<{ Params: Static<typeof DroneParams>; Body: Static<typeof TaskBody> }>(
    '/api/v2/organisations/:orgId/drones/:droneId/maintenance/tasks',
    { schema: { ...tag, summary: 'Schedule a maintenance task (every N flight hours, flights and/or days)', params: DroneParams, body: TaskBody } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.manage');
      const t = await runInTurns(maintenance.createTaskSteps(a.orgId, req.params.droneId, req.body));
      audit(db, a.orgId, a.userId, 'maintenance.task.create', t.id, { name: t.name, droneId: t.droneId });
      reply.code(201);
      return t;
    },
  );

  app.post<{ Params: Static<typeof DroneParams> }>(
    '/api/v2/organisations/:orgId/drones/:droneId/maintenance/default-plan',
    { schema: { ...tag, summary: 'Add the default maintenance plan (inspection, propellers, motors, batteries)', params: DroneParams } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.manage');
      return runInTurns(maintenance.applyDefaultPlanSteps(a.orgId, req.params.droneId));
    },
  );

  app.patch<{ Params: Static<typeof TaskParams>; Body: Static<typeof TaskPatch> }>(
    '/api/v2/organisations/:orgId/maintenance/tasks/:taskId',
    { schema: { ...tag, params: TaskParams, body: TaskPatch } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.manage');
      return runInTurns(maintenance.updateTaskSteps(a.orgId, req.params.taskId, req.body));
    },
  );

  app.delete<{ Params: Static<typeof TaskParams> }>('/api/v2/organisations/:orgId/maintenance/tasks/:taskId', { schema: { ...tag, params: TaskParams } }, async (req, reply) => {
    const a = orgAccess(db, req, req.params.orgId, 'drone.manage');
    maintenance.deleteTask(a.orgId, req.params.taskId);
    reply.code(204);
  });

  app.post<{ Params: Static<typeof TaskParams>; Body: Static<typeof DoneBody> }>(
    '/api/v2/organisations/:orgId/maintenance/tasks/:taskId/complete',
    { schema: { ...tag, summary: 'Record that a task was done (restarts its interval); allowed to drone managers and the assignee', params: TaskParams, body: DoneBody } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId);
      const task = db.get<{ assignee_id: string | null }>('SELECT assignee_id FROM maintenance_tasks WHERE id = ? AND org_id = ?', req.params.taskId, a.orgId);
      if (!task) throw notFound('Maintenance task');
      const allowed = task.assignee_id === a.userId || (() => {
        try {
          orgAccess(db, req, req.params.orgId, 'drone.manage');
          return true;
        } catch {
          return false;
        }
      })();
      if (!allowed) throw forbidden('Only drone managers and the assignee can complete this task');
      const t = await runInTurns(maintenance.completeTaskSteps(a.orgId, req.params.taskId, { id: a.userId }, req.body ?? {}));
      audit(db, a.orgId, a.userId, 'maintenance.task.complete', t.id, { name: t.name, droneId: t.droneId });
      return t;
    },
  );

  app.post<{ Params: Static<typeof DroneParams>; Body: Static<typeof RecordBody> }>(
    '/api/v2/organisations/:orgId/drones/:droneId/maintenance/records',
    { schema: { ...tag, summary: 'Log maintenance that is not a scheduled task (repair, part replacement …)', params: DroneParams, body: RecordBody } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'drone.manage');
      reply.code(201);
      return runInTurns(maintenance.addRecordSteps(a.orgId, req.params.droneId, { id: a.userId }, req.body));
    },
  );

  // --- Reports ------------------------------------------------------------------------------

  app.get<{ Params: Static<typeof OrgParams>; Querystring: Static<typeof ReportCountQuery> }>(
    '/api/v2/organisations/:orgId/reports/flights/count',
    {
      schema: {
        tags: ['reports'],
        summary: `How many flights a report of the period (and filters) would cover – and how many one can (${REPORT_MAX_FLIGHTS}): asked first, a period of too many is never asked for`,
        params: OrgParams,
        querystring: ReportCountQuery,
      },
    },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId, 'analytics.view');
      const { from, to } = resolveRange(req.query.from, req.query.to, 30, 731);
      const flights = await runSliced(reportFlightCountSteps(db, a.orgId, { from: from.toISOString(), to: to.toISOString(), fleetId: req.query.fleetId, droneId: req.query.droneId, pilotId: req.query.pilotId }));
      return { range: { from: from.toISOString(), to: to.toISOString() }, flights, max: REPORT_MAX_FLIGHTS };
    },
  );

  app.get<{ Params: Static<typeof OrgParams>; Querystring: Static<typeof ReportQuery> }>(
    '/api/v2/organisations/:orgId/reports/flights',
    {
      schema: {
        tags: ['reports'],
        summary: 'Compliance & performance report (sections: summary, performance, compliance, maintenance, ai, flights) as JSON, CSV or printable HTML',
        params: OrgParams,
        querystring: ReportQuery,
      },
    },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'analytics.view');
      const { from, to } = resolveRange(req.query.from, req.query.to, 30, 731);
      const sections = (req.query.sections ? req.query.sections.split(',').map((s) => s.trim()) : []) as ReportSection[];
      const bad = sections.find((s) => !(REPORT_SECTIONS as readonly string[]).includes(s));
      if (bad) throw badRequest(`Unknown report section "${bad}"`);
      // Built and written a few flights at a time (see runSliced): a long period never holds up the server.
      const options = { from: from.toISOString(), to: to.toISOString(), fleetId: req.query.fleetId, droneId: req.query.droneId, pilotId: req.query.pilotId };
      const r = await runSliced(buildReportSteps(db, maintenance, a.orgId, { ...options, sections }));
      const stamp = `${from.toISOString().slice(0, 10)}_${to.toISOString().slice(0, 10)}`;
      if (req.query.format === 'csv') {
        const flights = r.flights ?? (await runSliced(buildReportSteps(db, maintenance, a.orgId, { ...options, from: r.range.from, to: r.range.to, sections: ['flights'] }))).flights;
        const csv = await runSliced(reportCsvSteps({ ...r, flights }));
        reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="athena-flights_${stamp}.csv"`);
        return csv;
      }
      if (req.query.format === 'html') {
        const org = db.get<{ name: string }>('SELECT name FROM organisations WHERE id = ?', a.orgId)!;
        const html = await runSliced(reportHtmlSteps(r, org.name));
        reply.header('content-type', 'text/html; charset=utf-8').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'");
        return html;
      }
      return sendJsonInParts(reply, r);
    },
  );

  // --- Custom data display: heatmap, trends, preferences --------------------------------------

  app.get<{ Params: Static<typeof OrgParams>; Querystring: Static<typeof RangeQuery> }>(
    '/api/v2/organisations/:orgId/analytics/heatmap',
    { schema: { tags: ['analytics'], summary: 'Flight-activity heatmap: telemetry samples counted on a grid', params: OrgParams, querystring: RangeQuery } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'analytics.view');
      const { from, to } = resolveRange(req.query.from, req.query.to, 90, 731);
      const fleetId = req.query.fleetId ?? null;
      // Airborne samples of the flights in the period (the most recent first), at most
      // HEATMAP_POINTS of them, read a page at a time and counted in slices (see runSliced): a
      // busy organisation's heatmap never holds up the live connections or anyone's requests.
      const heatmap = await runSliced(
        (function* (): Steps<HeatmapDto> {
          // The flights of the period, the most recent first, a window of their start at a time (see
          // flights/windows.ts) – only as many as it takes to fill the heatmap: however few of them
          // the fleet flew, a step looks through at most a window of them.
          const flights = flightsInWindows<{ id: string }>(db, {
            orgId: a.orgId,
            from: from.toISOString(),
            to: to.toISOString(),
            dir: 'desc',
            select: 'f.id',
            where: fleetId ? ' AND f.drone_id IN (SELECT id FROM drones WHERE fleet_id = ?)' : '',
            args: fleetId ? [fleetId] : [],
            order: 'f.started_at DESC, f.rowid DESC',
          });
          const room = heatmapRooms.pop() ?? new Float64Array(2 * HEATMAP_POINTS);
          try {
            let n = 0;
            let minLat = Infinity;
            let maxLat = -Infinity;
            const full = () => n >= HEATMAP_POINTS;
            for (const f of flights) {
              if (full()) break;
              if (f === null) {
                yield;
                continue;
              }
              yield* samplePagesSteps(
                db,
                f.id,
                (r) => {
                  if (full()) return;
                  room[2 * n] = r.lat;
                  room[2 * n + 1] = r.lon;
                  minLat = Math.min(minLat, r.lat);
                  maxLat = Math.max(maxLat, r.lat);
                  n++;
                },
                { columns: 'lat, lon', where: 'alt_rel > 1', done: full },
              );
              yield;
            }
            // ~50 m cells (finer for small areas).
            const span = n ? maxLat - minLat : 0;
            const cell = span > 0.5 ? 0.005 : span > 0.05 ? 0.001 : 0.0005;
            const grid = new Map<string, { lat: number; lon: number; count: number }>();
            for (let i = 0; i < n; i++) {
              if ((i & 2047) === 2047) yield;
              const gy = Math.floor(room[2 * i]! / cell);
              const gx = Math.floor(room[2 * i + 1]! / cell);
              const k = `${gy}:${gx}`;
              const c = grid.get(k);
              if (c) c.count++;
              else grid.set(k, { lat: (gy + 0.5) * cell, lon: (gx + 0.5) * cell, count: 1 });
            }
            const cells: HeatmapDto['cells'] = [];
            let max = 0;
            for (const c of grid.values()) {
              if ((cells.length & 2047) === 2047) yield;
              cells.push({ lat: Math.round(c.lat * 1e6) / 1e6, lon: Math.round(c.lon * 1e6) / 1e6, count: c.count });
              max = Math.max(max, c.count);
            }
            return { cellDeg: cell, max, points: n, cells };
          } finally {
            if (heatmapRooms.length < 4) heatmapRooms.push(room);
          }
        })(),
      );
      return sendJsonInParts(reply, heatmap);
    },
  );

  app.get<{ Params: Static<typeof OrgParams>; Querystring: Static<typeof TrendQuery> }>(
    '/api/v2/organisations/:orgId/analytics/trends',
    { schema: { tags: ['analytics'], summary: 'Trend of a per-flight metric with anomalies (robust z-score) and daily means', params: OrgParams, querystring: TrendQuery } },
    async (req, reply) => {
      const a = orgAccess(db, req, req.params.orgId, 'analytics.view');
      const metric = req.query.metric;
      const m = TREND_METRICS[metric];
      if (!m) throw badRequest(`Unknown metric; one of ${Object.keys(TREND_METRICS).join(', ')}`);
      const { from, to } = resolveRange(req.query.from, req.query.to, 90, 731);
      const fleetId = req.query.fleetId ?? null;
      const droneId = req.query.droneId ?? null;
      const tz = req.query.tz;
      // The flights of the period read a page at a time in the order of their start, the values
      // computed in steps (see runSliced) and written in parts: a long period of a busy
      // organisation never holds up the server.
      const trend = await runSliced(
        (function* (): Steps<TrendDto> {
          const vals: { r: { id: string; started_at: string; drone_name: string }; value: number }[] = [];
          // In the order of their start, a window of it at a time (see flights/windows.ts): however
          // few of the period's flights the fleet or the drone flew, a step looks through at most a
          // window of them.
          for (const r of flightsInWindows<{ id: string; started_at: string; drone_name: string; metrics: string | null; v: number | null }>(db, {
            orgId: a.orgId,
            from: from.toISOString(),
            to: to.toISOString(),
            dir: 'asc',
            select: `f.id, f.started_at, d.name AS drone_name, a.metrics, ${m.source === 'flight' ? `f.${FLIGHT_COLUMN[metric]}` : 'NULL'} AS v`,
            join: ' JOIN drones d ON d.id = f.drone_id LEFT JOIN flight_analyses a ON a.flight_id = f.id',
            where: `${fleetId ? ' AND d.fleet_id = ?' : ''}${droneId ? ' AND f.drone_id = ?' : ''}`,
            args: [...(fleetId ? [fleetId] : []), ...(droneId ? [droneId] : [])],
            order: 'f.started_at, f.rowid',
            size: TREND_WINDOW,
          })) {
            if (r === null) {
              yield;
              continue;
            }
            const value = m.source === 'flight' ? r.v : parseJson<Record<string, number>>(r.metrics, {})[metric];
            if (typeof value === 'number' && Number.isFinite(value)) vals.push({ r: { id: r.id, started_at: r.started_at, drone_name: r.drone_name }, value });
          }
          yield;
          // Robust z-score (median / MAD): one bad flight does not hide the others – the values sorted
          // in slices (a long period has hundreds of thousands).
          const byValue = (x: number) => x;
          const sorted = yield* sortSteps(
            vals.map((v) => v.value),
            byValue,
          );
          const med = sorted.length ? sorted[Math.floor(sorted.length / 2)]! : 0;
          const deviations = new Array<number>(sorted.length);
          for (let i = 0; i < sorted.length; i++) {
            if ((i & 16383) === 16383) yield;
            deviations[i] = Math.abs(sorted[i]! - med);
          }
          const mad = sorted.length ? (yield* sortSteps(deviations, byValue))[Math.floor(sorted.length / 2)]! : 0;
          yield;
          const scale = Math.max(1.4826 * mad, Math.abs(med) * 0.02, 1e-9);
          const points: TrendDto['points'] = [];
          for (let i = 0; i < vals.length; i++) {
            if ((i & 1023) === 1023) yield;
            const { r, value } = vals[i]!;
            const z = (value - med) / scale;
            points.push({ flightId: r.id, at: r.started_at, droneName: r.drone_name, value: Math.round(value * 1000) / 1000, z: Math.round(z * 100) / 100, anomaly: Math.abs(z) > 3.5 && vals.length >= 8 });
          }
          const dayOf = zonedDay(tz);
          const days = new Map<string, number[]>();
          for (let i = 0; i < points.length; i++) {
            if ((i & 1023) === 1023) yield;
            const p = points[i]!;
            const k = dayOf(p.at);
            const list = days.get(k);
            if (list) list.push(p.value);
            else days.set(k, [p.value]);
          }
          yield;
          const daily = [...days.entries()].map(([day, v]) => ({ day, mean: Math.round((v.reduce((s, x) => s + x, 0) / v.length) * 1000) / 1000, n: v.length }));
          const t0 = points.length ? Date.parse(points[0]!.at) : 0;
          const tr = yield* linearTrendSteps(points, (p) => (Date.parse(p.at) - t0) / 86_400_000, (p) => p.value);
          return { metric, label: m.label, unit: m.unit, points, daily, trend: tr ? { slopePerDay: Math.round(tr.slope * 10000) / 10000, r2: Math.round(tr.r2 * 1000) / 1000 } : null };
        })(),
      );
      return sendJsonInParts(reply, trend);
    },
  );

  app.get<{ Params: Static<typeof PrefParams> }>('/api/v2/organisations/:orgId/preferences/:key', { schema: { tags: ['preferences'], summary: 'A preference of the current user (e.g. the dashboard layout)', params: PrefParams } }, async (req) => {
    const a = orgAccess(db, req, req.params.orgId);
    const r = db.get<{ value: string; updated_at: string }>('SELECT value, updated_at FROM user_preferences WHERE user_id = ? AND org_id = ? AND key = ?', a.userId, a.orgId, req.params.key);
    return { key: req.params.key, value: r ? parseJson(r.value, null) : null, updatedAt: r?.updated_at ?? null };
  });

  app.put<{ Params: Static<typeof PrefParams>; Body: { value: unknown } }>(
    '/api/v2/organisations/:orgId/preferences/:key',
    { schema: { tags: ['preferences'], params: PrefParams, body: Type.Object({ value: Type.Unknown() }) } },
    async (req) => {
      const a = orgAccess(db, req, req.params.orgId);
      const json = JSON.stringify(req.body.value ?? null);
      if (json.length > 20_000) throw badRequest('Preference value too large');
      if (req.params.key === 'dashboard') checkDashboardLayout(req.body.value ?? null);
      const now = nowIso();
      db.run(
        'INSERT INTO user_preferences (user_id, org_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, org_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        a.userId,
        a.orgId,
        req.params.key,
        json,
        now,
      );
      return { key: req.params.key, value: req.body.value ?? null, updatedAt: now };
    },
  );
}
