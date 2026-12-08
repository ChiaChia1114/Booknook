/**
 * Notification centre: persisted alerts (UTM conformance, manned traffic, separation between
 * own drones, drone faults, swarm operations) pushed to the organisation's live viewers and to
 * webhooks. Live conditions ("inside a restricted area") are resolved when they end. Read state
 * is a per-user cursor ("read until").
 */
import { UNREAD_COUNTED, type NotificationCategory, type NotificationDto, type NotificationLevel, type NotificationListDto } from '@athena-sky/shared';
import type { Db } from '../db/database';
import { parseJson } from '../db/database';
import { deleteInBatches } from '../db/batches';
import type { WebhookDispatcher } from '../integrations/webhooks';
import { nowIso, uuid } from '../lib/util';
import type { Hub } from './hub';

export interface NewNotification {
  level: NotificationLevel;
  category: NotificationCategory;
  code: string;
  droneId?: string | null;
  title: string;
  message: string;
  data?: Record<string, unknown> | null;
}

/** Categories forwarded to the `utm.alert` webhook. */
const UTM_CATEGORIES = new Set<NotificationCategory>(['airspace', 'traffic', 'separation', 'altitude']);
const RETENTION_DAYS = 90;
/** UTM alerts are compliance evidence: kept as long as reports can look back (2 years). */
const UTM_RETENTION_DAYS = 731;
/** How long the notifications of each category are kept (days). */
const RETENTION: Record<NotificationCategory, number> = {
  airspace: UTM_RETENTION_DAYS,
  traffic: UTM_RETENTION_DAYS,
  separation: UTM_RETENTION_DAYS,
  altitude: UTM_RETENTION_DAYS,
  drone: RETENTION_DAYS,
  swarm: RETENTION_DAYS,
  maintenance: RETENTION_DAYS,
};

const SELECT = 'SELECT n.*, d.name AS drone_name FROM notifications n LEFT JOIN drones d ON d.id = n.drone_id';

function dto(r: any): NotificationDto {
  return {
    id: r.id,
    createdAt: r.created_at,
    level: r.level,
    category: r.category,
    code: r.code,
    droneId: r.drone_id,
    droneName: r.drone_name ?? null,
    title: r.title,
    message: r.message,
    data: parseJson(r.data, null),
    resolvedAt: r.resolved_at,
  };
}

export class NotificationService {
  private readonly pruneTimer: ReturnType<typeof setInterval>;
  /** The pruning under way, if any. */
  private pruning: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly deps: { db: Db; hub: Hub; webhooks: WebhookDispatcher; log?: { error(obj: unknown, msg?: string): void } }) {
    this.startPruning();
    this.pruneTimer = setInterval(() => this.startPruning(), 6 * 3_600_000);
    this.pruneTimer.unref?.();
  }

  /** Prunes in the background (once at a time); a failure is logged – unless it is the server stopping meanwhile. */
  private startPruning(): void {
    if (this.pruning || this.stopped) return;
    this.pruning = this.prune()
      .catch((err) => {
        if (!this.stopped) this.deps.log?.error({ err }, 'pruning notifications failed');
      })
      .finally(() => (this.pruning = null));
  }

  create(orgId: string, n: NewNotification): NotificationDto {
    const id = uuid();
    this.deps.db.run(
      'INSERT INTO notifications (id, org_id, created_at, level, category, code, drone_id, title, message, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      orgId,
      nowIso(),
      n.level,
      n.category,
      n.code.slice(0, 64),
      n.droneId ?? null,
      n.title.slice(0, 200),
      n.message.slice(0, 1000),
      n.data ? JSON.stringify(n.data) : null,
    );
    const out = this.get(orgId, id)!;
    this.deps.hub.broadcast(orgId, { type: 'notification', notification: out });
    if (UTM_CATEGORIES.has(n.category) && n.level !== 'info') this.deps.webhooks.emit(orgId, 'utm.alert', { notification: out });
    return out;
  }

  /**
   * What a live condition says, changed while it goes on (how close two drones came so far): the
   * notification keeps its id and time; pushed to the viewers and – a UTM alert – sent to the
   * `utm.alert` webhook again, with `updated: true`. Null once it has ended (or is gone).
   */
  update(orgId: string, id: string, change: { message: string; data?: Record<string, unknown> | null }): NotificationDto | null {
    const r = this.deps.db.run(
      'UPDATE notifications SET message = ?, data = ? WHERE id = ? AND org_id = ? AND resolved_at IS NULL',
      change.message.slice(0, 1000),
      change.data ? JSON.stringify(change.data) : null,
      id,
      orgId,
    );
    if (!r.changes) return null;
    const out = this.get(orgId, id);
    if (!out) return null;
    this.deps.hub.broadcast(orgId, { type: 'notification', notification: out });
    if (UTM_CATEGORIES.has(out.category) && out.level !== 'info') this.deps.webhooks.emit(orgId, 'utm.alert', { notification: out, updated: true });
    return out;
  }

  /** Marks a live condition as ended and pushes the update. */
  resolve(orgId: string, id: string): NotificationDto | null {
    const r = this.deps.db.run('UPDATE notifications SET resolved_at = ? WHERE id = ? AND org_id = ? AND resolved_at IS NULL', nowIso(), id, orgId);
    if (!r.changes) return null;
    const out = this.get(orgId, id);
    if (out) this.deps.hub.broadcast(orgId, { type: 'notification', notification: out });
    return out;
  }

  get(orgId: string, id: string): NotificationDto | null {
    const r = this.deps.db.get(`${SELECT} WHERE n.id = ? AND n.org_id = ?`, id, orgId);
    return r ? dto(r) : null;
  }

  /**
   * Up to when the member has read the notifications – never beyond now: one beyond it (the clock set
   * back since it was kept) reads as now. Those an earlier release kept beyond now were set to the
   * time of the upgrade (migration 26).
   */
  private readUntil(orgId: string, userId: string): string | null {
    const until = this.deps.db.get<{ read_until: string }>('SELECT read_until FROM notification_reads WHERE org_id = ? AND user_id = ?', orgId, userId)?.read_until ?? null;
    const now = nowIso();
    return until !== null && until > now ? now : until;
  }

  /**
   * The latest notifications (newest first – by time, then id: those of the same millisecond in a
   * fixed order), those after a page's last one (`before` its time and `beforeId` its id: the page
   * after it, the notifications of its millisecond included – `before` alone: those made before
   * that time), only the conditions still going on (`active`), each read from an index of its own –
   * the organisation's by time, its unresolved ones by time (migration 30) – from where the page
   * begins: however many are kept (UTM alerts two years), however few still go on. The unread ones
   * are counted up to `UNREAD_COUNTED`.
   */
  list(orgId: string, userId: string, opts: { limit?: number; before?: string | null; beforeId?: string | null; active?: boolean } = {}): NotificationListDto {
    const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
    const args: (string | number)[] = [orgId];
    let where = 'n.org_id = ?';
    if (opts.active) where += ' AND n.resolved_at IS NULL';
    if (opts.before && opts.beforeId) {
      // After the page's last one in the list's order: the index finds where its time begins.
      where += ' AND n.created_at <= ? AND (n.created_at < ? OR n.id < ?)';
      args.push(opts.before, opts.before, opts.beforeId);
    } else if (opts.before) {
      where += ' AND n.created_at < ?';
      args.push(opts.before);
    }
    const from = opts.active ? 'notifications n INDEXED BY notifications_unresolved' : 'notifications n INDEXED BY idx_notifications_org';
    const rows = this.deps.db.all(`SELECT n.*, d.name AS drone_name FROM ${from} LEFT JOIN drones d ON d.id = n.drone_id WHERE ${where} ORDER BY n.created_at DESC, n.id DESC LIMIT ?`, ...args, limit);
    const readUntil = this.readUntil(orgId, userId);
    const unread = this.deps.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM (SELECT 1 FROM notifications WHERE org_id = ? AND created_at > ? LIMIT ?)', orgId, readUntil ?? '', UNREAD_COUNTED)!.n;
    return { items: rows.map(dto), unread, readUntil };
  }

  /**
   * Marks the notifications as read up to `until` (UTC, as `toISOString()` writes it) – never beyond
   * now: those that come later are unread. The cursor only moves forward.
   */
  markRead(orgId: string, userId: string, until: string = nowIso()): string {
    const now = nowIso();
    const upTo = until > now ? now : until;
    const cur = this.readUntil(orgId, userId);
    const next = cur && cur > upTo ? cur : upTo;
    this.deps.db.run(
      'INSERT INTO notification_reads (org_id, user_id, read_until) VALUES (?, ?, ?) ON CONFLICT (org_id, user_id) DO UPDATE SET read_until = excluded.read_until',
      orgId,
      userId,
      next,
    );
    return next;
  }

  /**
   * Deletes the notifications kept long enough (see RETENTION), a batch at a time with turns for the
   * rest in between (see db/batches.ts): category by category (each found in the index from the
   * last), each one's read from the index, oldest first.
   */
  async prune(): Promise<void> {
    const { db } = this.deps;
    for (let category = ''; ; ) {
      const next = db.get<{ c: string }>('SELECT category AS c FROM notifications WHERE category > ? ORDER BY category LIMIT 1', category)?.c;
      if (next === undefined || this.stopped) return;
      category = next;
      const days = RETENTION[category as NotificationCategory] ?? RETENTION_DAYS;
      await deleteInBatches(db, 'notifications', 'category = ? AND created_at < ?', [category, new Date(Date.now() - days * 86_400_000).toISOString()]);
    }
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.pruneTimer);
  }
}
