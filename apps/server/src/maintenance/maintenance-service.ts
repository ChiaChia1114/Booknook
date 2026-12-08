/**
 * Maintenance: scheduled tasks per drone (by flight hours, flights or calendar time), the
 * maintenance log, predictive maintenance from the trends of per-flight health metrics, and
 * notifications when a task becomes due or a metric is about to reach its limit.
 */
import type { DroneMaintenanceDto, MaintenanceOverviewDto, MaintenanceRecordDto, MaintenanceTaskDto } from '@athena-sky/shared';
import { DEFAULT_MAINTENANCE_PLAN, HEALTH_INDICATORS, maintenanceDue, predictHealth, type MaintenanceDue, type MaintenanceUsage, type MetricPoint } from '@athena-sky/shared';
import type { Db } from '../db/database';
import { parseJson } from '../db/database';
import { badRequest, notFound } from '../lib/errors';
import { nowIso, parseDate, uuid } from '../lib/util';
import { runAtOnce, runSliced, type Steps } from '../lib/slice';
import { CLOUD_WORK, workOwner } from '../lib/turns';
import { Sum } from '../flights/activity';
import { droneFlightPages, droneUsageSteps } from '../flights/drone-totals';
import type { NotificationService } from '../realtime/notifications';

interface TaskRow {
  id: string;
  org_id: string;
  drone_id: string;
  drone_name: string;
  name: string;
  interval_hours: number | null;
  interval_flights: number | null;
  interval_days: number | null;
  notes: string;
  assignee_id: string | null;
  assignee_name: string | null;
  last_done_at: string;
  last_done_hours: number;
  last_done_flights: number;
  base_at: string;
  base_hours: number;
  base_flights: number;
  notified_status: string | null;
}

export interface TaskInput {
  name: string;
  intervalHours?: number | null;
  intervalFlights?: number | null;
  intervalDays?: number | null;
  notes?: string;
  assigneeId?: string | null;
}

const TASK_SELECT = `SELECT t.*, d.name AS drone_name, u.name AS assignee_name FROM maintenance_tasks t
  JOIN drones d ON d.id = t.drone_id LEFT JOIN users u ON u.id = t.assignee_id`;

const r1 = (v: number) => Math.round(v * 10) / 10;
/** A measured value for people: 89.3, 4.12, 0.0083. */
const readable = (v: number) => (Math.abs(v) >= 10 ? v.toFixed(1) : Math.abs(v) >= 1 ? v.toFixed(2) : String(Number(v.toPrecision(2))));

/** A drone's flights read per page (each page a step). */
const FLIGHTS_PAGE = 2000;
/** Tasks or drones read per page by the check of every drone (each page a step). */
const CHECK_PAGE = 500;

export class MaintenanceService {
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly first: ReturnType<typeof setTimeout>;
  /** The check of every drone under way (one at a time). */
  private checking: Promise<void> | null = null;

  constructor(private readonly deps: { db: Db; notifications: NotificationService }) {
    const run = () => {
      if (this.checking) return;
      this.checking = this.checkAsync()
        .catch(() => undefined /* next round */)
        .finally(() => (this.checking = null));
    };
    // Shortly after start (state may have changed while the server was down), then hourly.
    this.first = setTimeout(run, 15_000);
    this.first.unref?.();
    this.timer = setInterval(run, 3_600_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearTimeout(this.first);
    clearInterval(this.timer);
  }

  /**
   * Flight hours and flights of a drone (optionally before a time) – its flights read a page at a
   * time (see drone-totals.ts): a drone of a long history never holds up the server.
   */
  *usageSteps(droneId: string, before?: string): Steps<{ hours: number; flights: number }> {
    const u = yield* droneUsageSteps(this.deps.db, droneId, before);
    return { hours: r1(u.seconds / 3600), flights: u.flights };
  }

  private due(t: Pick<TaskRow, 'interval_hours' | 'interval_flights' | 'interval_days'>, last: MaintenanceUsage, now: MaintenanceUsage): MaintenanceDue {
    return maintenanceDue({ hours: t.interval_hours, flights: t.interval_flights, days: t.interval_days }, last, now);
  }

  private taskDto(t: TaskRow, usage: { hours: number; flights: number }): MaintenanceTaskDto {
    return {
      id: t.id,
      droneId: t.drone_id,
      droneName: t.drone_name,
      name: t.name,
      intervalHours: t.interval_hours,
      intervalFlights: t.interval_flights,
      intervalDays: t.interval_days,
      notes: t.notes,
      assigneeId: t.assignee_id,
      assigneeName: t.assignee_name ?? null,
      lastDoneAt: t.last_done_at,
      lastDoneHours: t.last_done_hours,
      lastDoneFlights: t.last_done_flights,
      due: this.due(t, { hours: t.last_done_hours, flights: t.last_done_flights, at: Date.parse(t.last_done_at) }, { ...usage, at: Date.now() }),
    };
  }

  private droneRow(orgId: string, droneId: string): { id: string; name: string } {
    const d = this.deps.db.get<{ id: string; name: string }>('SELECT id, name FROM drones WHERE id = ? AND org_id = ?', droneId, orgId);
    if (!d) throw notFound('Drone');
    return d;
  }

  private taskRow(orgId: string, taskId: string): TaskRow {
    const t = this.deps.db.get<TaskRow>(`${TASK_SELECT} WHERE t.id = ? AND t.org_id = ?`, taskId, orgId);
    if (!t) throw notFound('Maintenance task');
    return t;
  }

  private validate(input: Partial<TaskInput>, orgId: string): void {
    if (input.name !== undefined && !input.name.trim()) throw badRequest('The task needs a name');
    for (const k of ['intervalHours', 'intervalFlights', 'intervalDays'] as const) {
      const v = input[k];
      if (v !== undefined && v !== null && !(v > 0)) throw badRequest(`${k} must be positive`);
    }
    if (input.assigneeId && !this.deps.db.get('SELECT 1 FROM memberships WHERE org_id = ? AND user_id = ?', orgId, input.assigneeId)) throw badRequest('The assignee is not a member of this organisation');
  }

  /** The drone's tasks, the most used up first – with its usage (`usage`: as added up already). */
  *tasksSteps(orgId: string, droneId: string, usage?: { hours: number; flights: number }): Steps<MaintenanceTaskDto[]> {
    this.droneRow(orgId, droneId);
    return this.taskList(orgId, droneId, usage ?? (yield* this.usageSteps(droneId)));
  }

  private taskList(orgId: string, droneId: string, usage: { hours: number; flights: number }): MaintenanceTaskDto[] {
    return this.deps.db
      .all<TaskRow>(`${TASK_SELECT} WHERE t.org_id = ? AND t.drone_id = ? ORDER BY t.created_at`, orgId, droneId)
      .map((t) => this.taskDto(t, usage))
      .sort((a, b) => b.due.used - a.due.used);
  }

  /** Creates a task, its interval counted from the drone's usage now (`usage`: as added up already). */
  *createTaskSteps(orgId: string, droneId: string, input: TaskInput, usage?: { hours: number; flights: number }): Steps<MaintenanceTaskDto> {
    this.droneRow(orgId, droneId);
    this.validate(input, orgId);
    if (!input.intervalHours && !input.intervalFlights && !input.intervalDays) throw badRequest('Give at least one interval (hours, flights or days)');
    if (!usage) {
      usage = yield* this.usageSteps(droneId);
      // As it is once its flights are added up: deleted meanwhile (or its assignee gone), not created.
      this.droneRow(orgId, droneId);
      this.validate(input, orgId);
    }
    const id = uuid();
    const now = nowIso();
    this.deps.db.run(
      `INSERT INTO maintenance_tasks (id, org_id, drone_id, name, interval_hours, interval_flights, interval_days, notes, assignee_id,
         last_done_at, last_done_hours, last_done_flights, base_at, base_hours, base_flights, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      orgId,
      droneId,
      input.name.trim(),
      input.intervalHours ?? null,
      input.intervalFlights ?? null,
      input.intervalDays ?? null,
      input.notes ?? '',
      input.assigneeId ?? null,
      now,
      usage.hours,
      usage.flights,
      now,
      usage.hours,
      usage.flights,
      now,
      now,
    );
    return this.taskDto(this.taskRow(orgId, id), usage);
  }

  *updateTaskSteps(orgId: string, taskId: string, input: Partial<TaskInput>): Steps<MaintenanceTaskDto> {
    const t = this.taskRow(orgId, taskId);
    this.validate(input, orgId);
    const next = {
      name: input.name?.trim() ?? t.name,
      interval_hours: input.intervalHours !== undefined ? input.intervalHours : t.interval_hours,
      interval_flights: input.intervalFlights !== undefined ? input.intervalFlights : t.interval_flights,
      interval_days: input.intervalDays !== undefined ? input.intervalDays : t.interval_days,
      notes: input.notes ?? t.notes,
      assignee_id: input.assigneeId !== undefined ? input.assigneeId : t.assignee_id,
    };
    if (!next.interval_hours && !next.interval_flights && !next.interval_days) throw badRequest('Give at least one interval (hours, flights or days)');
    // Only a new interval changes when the task is due (and so what was notified).
    const intervalsChanged = next.interval_hours !== t.interval_hours || next.interval_flights !== t.interval_flights || next.interval_days !== t.interval_days;
    this.deps.db.run(
      `UPDATE maintenance_tasks SET name = ?, interval_hours = ?, interval_flights = ?, interval_days = ?, notes = ?, assignee_id = ?,
         notified_status = CASE WHEN ? THEN NULL ELSE notified_status END, updated_at = ? WHERE id = ?`,
      next.name,
      next.interval_hours,
      next.interval_flights,
      next.interval_days,
      next.notes,
      next.assignee_id,
      intervalsChanged ? 1 : 0,
      nowIso(),
      t.id,
    );
    const usage = yield* this.usageSteps(t.drone_id);
    return this.taskDto(this.taskRow(orgId, taskId), usage);
  }

  deleteTask(orgId: string, taskId: string): void {
    const t = this.taskRow(orgId, taskId);
    this.deps.db.run('DELETE FROM maintenance_tasks WHERE id = ?', t.id);
  }

  /** Records that a task was done and restarts its interval. */
  *completeTaskSteps(orgId: string, taskId: string, user: { id: string }, opts: { notes?: string; doneAt?: string } = {}): Steps<MaintenanceTaskDto> {
    const t = this.taskRow(orgId, taskId);
    const doneAt = opts.doneAt ? parseDate(opts.doneAt, 'doneAt').toISOString() : nowIso();
    if (Date.parse(doneAt) > Date.now() + 60_000) throw badRequest('doneAt cannot be in the future');
    const usage = yield* this.usageSteps(t.drone_id, doneAt);
    // Deleted while the drone's flights were added up: nothing is recorded.
    this.taskRow(orgId, taskId);
    this.deps.db.tx(() => {
      this.deps.db.run(
        'INSERT INTO maintenance_records (id, org_id, drone_id, task_id, title, done_at, done_by, hours, flights, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        uuid(),
        orgId,
        t.drone_id,
        t.id,
        t.name,
        doneAt,
        user.id,
        usage.hours,
        usage.flights,
        opts.notes ?? '',
        nowIso(),
      );
      // The interval restarts from the latest completion (of those done at the same moment, the one recorded last).
      const latest = this.deps.db.get<{ done_at: string; hours: number; flights: number }>(
        'SELECT done_at, hours, flights FROM maintenance_records WHERE task_id = ? ORDER BY done_at DESC, rowid DESC LIMIT 1',
        t.id,
      )!;
      this.deps.db.run(
        'UPDATE maintenance_tasks SET last_done_at = ?, last_done_hours = ?, last_done_flights = ?, notified_status = NULL, updated_at = ? WHERE id = ?',
        latest.done_at,
        latest.hours,
        latest.flights,
        nowIso(),
        t.id,
      );
    });
    const now = yield* this.usageSteps(t.drone_id);
    return this.taskDto(this.taskRow(orgId, taskId), now);
  }

  /** A maintenance record that is not tied to a scheduled task (repair, part replacement …). */
  *addRecordSteps(orgId: string, droneId: string, user: { id: string }, input: { title: string; notes?: string; doneAt?: string }): Steps<MaintenanceRecordDto> {
    this.droneRow(orgId, droneId);
    const doneAt = input.doneAt ? parseDate(input.doneAt, 'doneAt').toISOString() : nowIso();
    if (Date.parse(doneAt) > Date.now() + 60_000) throw badRequest('doneAt cannot be in the future');
    const usage = yield* this.usageSteps(droneId, doneAt);
    // Deleted while its flights were added up: nothing is recorded.
    this.droneRow(orgId, droneId);
    const id = uuid();
    this.deps.db.run(
      'INSERT INTO maintenance_records (id, org_id, drone_id, task_id, title, done_at, done_by, hours, flights, notes, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)',
      id,
      orgId,
      droneId,
      input.title.trim(),
      doneAt,
      user.id,
      usage.hours,
      usage.flights,
      input.notes ?? '',
      nowIso(),
    );
    return this.records(orgId, droneId).find((r) => r.id === id)!;
  }

  records(orgId: string, droneId: string, limit = 100): MaintenanceRecordDto[] {
    return this.deps.db
      .all<any>(
        `SELECT r.*, u.name AS done_by_name FROM maintenance_records r LEFT JOIN users u ON u.id = r.done_by WHERE r.org_id = ? AND r.drone_id = ? ORDER BY r.done_at DESC LIMIT ?`,
        orgId,
        droneId,
        limit,
      )
      .map((r) => ({ id: r.id, droneId: r.drone_id, taskId: r.task_id, title: r.title, doneAt: r.done_at, doneBy: r.done_by, doneByName: r.done_by_name ?? null, hours: r.hours, flights: r.flights, notes: r.notes }));
  }

  /** Creates the default plan's tasks the drone does not have yet (its usage added up once). */
  *applyDefaultPlanSteps(orgId: string, droneId: string): Steps<MaintenanceTaskDto[]> {
    this.droneRow(orgId, droneId);
    const usage = yield* this.usageSteps(droneId);
    const have = new Set((yield* this.tasksSteps(orgId, droneId, usage)).map((t) => t.name.toLowerCase()));
    for (const tpl of DEFAULT_MAINTENANCE_PLAN) {
      if (have.has(tpl.name.toLowerCase())) continue;
      yield* this.createTaskSteps(orgId, droneId, { name: tpl.name, intervalHours: tpl.interval.hours ?? null, intervalFlights: tpl.interval.flights ?? null, intervalDays: tpl.interval.days ?? null, notes: tpl.notes }, usage);
    }
    return yield* this.tasksSteps(orgId, droneId, usage);
  }

  // ---------------------------------------------------------------------------------------
  // Predictive maintenance
  // ---------------------------------------------------------------------------------------

  /**
   * The drone's health metrics over its flight hours – of its latest `maxFlights` flights – a page at
   * a time: the hours flown up to each flight count every flight of the drone (read from the index
   * of its flights, in the order of their start), the metrics are read only of the latest ones.
   */
  *seriesSteps(droneId: string, maxFlights = 60): Steps<Record<string, MetricPoint[]>> {
    const db = this.deps.db;
    let hours = 0;
    // The latest flights read: where each is in the index and the hours flown before it.
    let latest: { at: string; id: string; before: number }[] = [];
    for (const page of droneFlightPages<{ id: string; started_at: string; duration_s: number }>(db, droneId, 'duration_s', undefined, FLIGHTS_PAGE)) {
      for (const r of page) {
        latest.push({ at: r.started_at, id: r.id, before: hours });
        hours += r.duration_s / 3600;
      }
      if (latest.length > maxFlights) latest = latest.slice(-maxFlights);
      yield;
    }
    // From the first of the latest on (in the index – flights added meanwhile come last).
    const first = latest[0];
    hours = first?.before ?? 0;
    const rows = db.all<{ started_at: string; duration_s: number; health_score: number | null; metrics: string | null }>(
      `SELECT f.started_at, f.duration_s, f.health_score, a.metrics FROM flights f LEFT JOIN flight_analyses a ON a.flight_id = f.id
        WHERE f.drone_id = ? AND (f.started_at, f.id) >= (?, ?) ORDER BY f.started_at, f.id`,
      droneId,
      first?.at ?? '',
      first?.id ?? '',
    );
    const all: { hours: number; at: string; metrics: Record<string, number> }[] = [];
    for (const r of rows) {
      hours += r.duration_s / 3600;
      const m = parseJson<Record<string, number>>(r.metrics, {});
      if (r.health_score !== null) m.healthScore = r.health_score;
      all.push({ hours: r1(hours * 10) / 10, at: r.started_at, metrics: m });
    }
    // (Flights added meanwhile come last: still only the latest are kept.)
    const recent = all.slice(-maxFlights);
    const out: Record<string, MetricPoint[]> = {};
    for (const ind of HEALTH_INDICATORS) {
      out[ind.metric] = recent.filter((p) => Number.isFinite(p.metrics[ind.metric])).map((p) => ({ hours: Math.round(p.hours * 100) / 100, value: p.metrics[ind.metric]!, at: p.at }));
    }
    return out;
  }

  /** A drone's maintenance: its usage, tasks, latest records and the trends of its health metrics. */
  *droneMaintenanceSteps(orgId: string, droneId: string): Steps<DroneMaintenanceDto> {
    const d = this.droneRow(orgId, droneId);
    const series = yield* this.seriesSteps(droneId);
    const usage = yield* this.usageSteps(droneId);
    return { droneId, droneName: d.name, usage, tasks: yield* this.tasksSteps(orgId, droneId, usage), records: this.records(orgId, droneId, 50), health: predictHealth(series), series };
  }

  /** The maintenance of every drone of the organisation, a drone at a time (see `runSliced`). */
  *overviewSteps(orgId: string): Steps<MaintenanceOverviewDto> {
    const drones = this.deps.db.all<{ id: string; name: string }>('SELECT id, name FROM drones WHERE org_id = ? ORDER BY name', orgId);
    const out: MaintenanceOverviewDto['drones'] = [];
    // The fleet total from the flights themselves – not a sum of per-drone figures rounded to 0.1 h –
    // a drone at a time (in the index of its flights), added as the database adds (see Sum).
    const fleet = new Sum();
    for (const d of drones) {
      yield;
      // Its flight time, a page of its flights at a time.
      const u = yield* droneUsageSteps(this.deps.db, d.id);
      fleet.add(u.seconds);
      const usage = { hours: r1(u.seconds / 3600), flights: u.flights };
      const tasks = this.taskList(orgId, d.id, usage);
      const health = predictHealth(yield* this.seriesSteps(d.id))
        .filter((h) => h.level !== 'ok')
        .map((h) => ({ metric: h.indicator.metric, label: h.indicator.label, level: h.level, remainingHours: h.remainingHours }));
      out.push({
        droneId: d.id,
        droneName: d.name,
        usage,
        overdue: tasks.filter((t) => t.due.status === 'overdue').length,
        dueSoon: tasks.filter((t) => t.due.status === 'due_soon').length,
        next: tasks[0] ?? null,
        health,
      });
    }
    yield;
    return {
      drones: out,
      fleetHours: Math.round((fleet.value / 3600) * 100) / 100,
      counts: {
        overdue: out.reduce((s, d) => s + d.overdue, 0),
        dueSoon: out.reduce((s, d) => s + d.dueSoon, 0),
        healthActions: out.reduce((s, d) => s + d.health.filter((h) => h.level === 'action').length, 0),
      },
    };
  }

  overview(orgId: string): MaintenanceOverviewDto {
    return runAtOnce(this.overviewSteps(orgId));
  }

  /**
   * Whether a drone was flown with overdue maintenance at a past time: the due state of each
   * task with its usage and its latest completion before that time.
   */
  overdueAt(droneId: string, at: string): string[] {
    const tasks = this.deps.db.all<TaskRow>('SELECT * FROM maintenance_tasks WHERE drone_id = ? AND base_at <= ?', droneId, at);
    if (!tasks.length) return [];
    // In one go – the definition `OverdueLookup` answers for many flights (and is checked against).
    const r = this.deps.db.get<{ s: number; n: number }>('SELECT COALESCE(SUM(duration_s), 0) AS s, COUNT(*) AS n FROM flights WHERE drone_id = ? AND started_at < ?', droneId, at)!;
    const usage = { hours: r1(r.s / 3600), flights: r.n };
    const out: string[] = [];
    for (const t of tasks) {
      // (Of those done at the same moment, the one recorded last.)
      const rec = this.deps.db.get<{ done_at: string; hours: number; flights: number }>(
        'SELECT done_at, hours, flights FROM maintenance_records WHERE task_id = ? AND done_at <= ? ORDER BY done_at DESC, rowid DESC LIMIT 1',
        t.id,
        at,
      );
      const last = rec ? { hours: rec.hours, flights: rec.flights, at: Date.parse(rec.done_at) } : { hours: t.base_hours, flights: t.base_flights, at: Date.parse(t.base_at) };
      if (this.due(t, last, { ...usage, at: Date.parse(at) }).status === 'overdue') out.push(t.name);
    }
    return out;
  }

  // ---------------------------------------------------------------------------------------
  // Notifications
  // ---------------------------------------------------------------------------------------

  /** Notifies tasks that became due and predictive alerts (once per change), at once (tests). */
  check(droneId?: string): void {
    runAtOnce(this.checkSteps(droneId));
  }

  /** `check` a slice at a time, as the cloud's own work (see `runSliced`): many drones never hold up the server. */
  checkAsync(droneId?: string): Promise<void> {
    return workOwner.run(CLOUD_WORK, () => runSliced(this.checkSteps(droneId)));
  }

  /** The check, a few tasks or a drone at a time. */
  *checkSteps(droneId?: string): Steps<void> {
    const db = this.deps.db;
    const usageCache = new Map<string, { hours: number; flights: number }>();
    let n = 0;
    for (const t of this.checkedSteps<TaskRow>(droneId, `${TASK_SELECT.replace('SELECT t.*', 'SELECT t.rowid AS rid, t.*')} WHERE t.drone_id = ?`, `${TASK_SELECT.replace('SELECT t.*', 'SELECT t.rowid AS rid, t.*')} WHERE t.rowid > ? ORDER BY t.rowid`)) {
      if (t === null) {
        yield;
        continue;
      }
      if (++n % 64 === 0) yield;
      let usage = usageCache.get(t.drone_id);
      if (!usage) usageCache.set(t.drone_id, (usage = yield* this.usageSteps(t.drone_id)));
      const dto = this.taskDto(t, usage);
      const status = dto.due.status === 'ok' ? null : dto.due.status;
      if (status === t.notified_status) continue;
      // Read before this check yielded: another one (the hourly check and one after a flight run at
      // the same time) may have told it since – told once, by the check that changes it first; this
      // one leaves it then (what changed since, the next check tells).
      if (db.run('UPDATE maintenance_tasks SET notified_status = ? WHERE id = ? AND notified_status IS ?', status, t.id, t.notified_status).changes !== 1) continue;
      if (!status) continue;
      const left =
        dto.due.status === 'overdue'
          ? 'is overdue'
          : `is due in ${dto.due.driver === 'hours' ? `${dto.due.remainingHours} flight hours` : dto.due.driver === 'flights' ? `${dto.due.remainingFlights} flights` : `${Math.ceil(dto.due.remainingDays ?? 0)} days`}`;
      this.deps.notifications.create(t.org_id, {
        level: status === 'overdue' ? 'warning' : 'info',
        category: 'maintenance',
        code: status === 'overdue' ? 'maintenance_overdue' : 'maintenance_due_soon',
        droneId: t.drone_id,
        title: status === 'overdue' ? 'Maintenance overdue' : 'Maintenance due soon',
        message: `${t.name} on ${t.drone_name} ${left}${t.assignee_name ? ` (assigned to ${t.assignee_name})` : ''}.`,
        data: { taskId: t.id },
      });
    }
    for (const d of this.checkedSteps<{ id: string; org_id: string; name: string }>(droneId, 'SELECT rowid AS rid, id, org_id, name FROM drones WHERE id = ?', 'SELECT rowid AS rid, id, org_id, name FROM drones WHERE rowid > ? ORDER BY rowid')) {
      yield;
      if (d === null) continue;
      const preds = predictHealth(yield* this.seriesSteps(d.id));
      const active = new Set<string>();
      for (const p of preds) {
        if (p.level !== 'action') continue;
        active.add(p.indicator.metric);
        const known = db.get<{ level: string }>('SELECT level FROM maintenance_alerts WHERE drone_id = ? AND key = ?', d.id, p.indicator.metric);
        if (known) continue;
        db.run('INSERT INTO maintenance_alerts (drone_id, key, level, at) VALUES (?, ?, ?, ?)', d.id, p.indicator.metric, p.level, nowIso());
        this.deps.notifications.create(d.org_id, {
          level: 'warning',
          category: 'maintenance',
          code: 'predictive_maintenance',
          droneId: d.id,
          title: 'Predictive maintenance',
          message: `${p.indicator.label} of ${d.name} ${p.exceeded ? 'has reached its limit' : `will reach its limit in about ${p.remainingHours} flight hours`} (now ${readable(p.current)}${p.indicator.unit ? ` ${p.indicator.unit}` : ''}, limit ${p.indicator.threshold}${p.indicator.unit ? ` ${p.indicator.unit}` : ''}). ${p.indicator.advice}`,
          data: { metric: p.indicator.metric, current: p.current, remainingHours: p.remainingHours },
        });
      }
      db.run(`DELETE FROM maintenance_alerts WHERE drone_id = ? AND key NOT IN (${[...active].map(() => '?').join(',') || "''"})`, d.id, ...active);
    }
  }

  /**
   * The rows the check goes through: the drone's (`one`, by its id) when it is given, else every
   * one a page at a time (`page`, by rowid after the one given) – `null` between two pages (a step).
   */
  private *checkedSteps<T>(droneId: string | undefined, one: string, page: string): Generator<T | null, void, void> {
    const db = this.deps.db;
    if (droneId) {
      yield* db.all<T & { rid: number }>(one, droneId);
      return;
    }
    let after = -1;
    for (;;) {
      const rows = db.all<T & { rid: number }>(`${page} LIMIT ${CHECK_PAGE}`, after);
      yield* rows;
      if (rows.length < CHECK_PAGE) return;
      after = rows[rows.length - 1]!.rid;
      yield null;
    }
  }
}

/**
 * `MaintenanceService.overdueAt` for many flights (a report's): each drone's tasks, their
 * completions and the start and duration of its flights are read once – a page at a time – and
 * looked up for every flight. The same answers.
 */
export class OverdueLookup {
  private readonly drones = new Map<
    string,
    { tasks: TaskRow[]; records: Map<string, { done_at: string; hours: number; flights: number }[]>; starts: string[]; seconds: number[] } | null
  >();

  constructor(private readonly db: Db) {}

  /** Reads what the drone's flights are looked up against (once). */
  *prepare(droneId: string): Steps<void> {
    if (this.drones.has(droneId)) return;
    const tasks = this.db.all<TaskRow>('SELECT * FROM maintenance_tasks WHERE drone_id = ? ORDER BY rowid', droneId);
    if (!tasks.length) {
      this.drones.set(droneId, null);
      return;
    }
    const records = new Map<string, { done_at: string; hours: number; flights: number }[]>();
    for (const r of this.db.all<{ task_id: string; done_at: string; hours: number; flights: number }>(
      `SELECT task_id, done_at, hours, flights FROM maintenance_records WHERE task_id IN (${tasks.map(() => '?').join(',')}) ORDER BY done_at, rowid`,
      ...tasks.map((t) => t.id),
    )) {
      const list = records.get(r.task_id);
      if (list) list.push(r);
      else records.set(r.task_id, [r]);
    }
    // The flights' starts and the flight time up to each (summed as the database sums them).
    const starts: string[] = [];
    const seconds = [0];
    const sum = new Sum();
    for (const page of droneFlightPages<{ id: string; started_at: string; duration_s: number }>(this.db, droneId, 'duration_s', undefined, FLIGHTS_PAGE)) {
      for (const r of page) {
        starts.push(r.started_at);
        sum.add(r.duration_s);
        seconds.push(sum.value);
      }
      yield;
    }
    this.drones.set(droneId, { tasks, records, starts, seconds });
  }

  /** The tasks of the drone overdue at `at` (see `prepare`). */
  at(droneId: string, at: string): string[] {
    const d = this.drones.get(droneId);
    if (!d) return [];
    const tasks = d.tasks.filter((t) => t.base_at <= at);
    if (!tasks.length) return [];
    // Usage before `at`: the flights started before it.
    let lo = 0;
    let hi = d.starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (d.starts[mid]! < at) lo = mid + 1;
      else hi = mid;
    }
    const usage = { hours: r1(d.seconds[lo]! / 3600), flights: lo };
    const out: string[] = [];
    for (const t of tasks) {
      // The latest completion at or before `at`.
      const recs = d.records.get(t.id) ?? [];
      let i = recs.length - 1;
      while (i >= 0 && recs[i]!.done_at > at) i--;
      const rec = i >= 0 ? recs[i]! : null;
      const last = rec ? { hours: rec.hours, flights: rec.flights, at: Date.parse(rec.done_at) } : { hours: t.base_hours, flights: t.base_flights, at: Date.parse(t.base_at) };
      if (maintenanceDue({ hours: t.interval_hours, flights: t.interval_flights, days: t.interval_days }, last, { ...usage, at: Date.parse(at) }).status === 'overdue') out.push(t.name);
    }
    return out;
  }
}
