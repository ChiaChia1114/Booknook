/**
 * Long lists a page at a time (migration 29, lib/keyset.ts): the audit trail and an organisation's
 * airspace authorisation requests. How many there are is kept by triggers – never counted at a
 * request; a deep page is found a step at a time in the index the list is read by (the most recent
 * first, those of the same time the last written first); the active requests (what the airspace map
 * draws) are found by their end, however many ended before. No request holds the event loop long,
 * however long the list.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db, type Param } from '../src/db/database';
import { audit } from '../src/lib/audit';
import { afterWhere, SKIP_PER_STEP, skipSteps, type After, type IndexedList } from '../src/lib/keyset';
import { api, blockedWhile, signup, startServer, threadCpuMs, undoMigration29, type Session, type TestServer } from './helpers';

/**
 * The longest a list request may hold the event loop (ms of CPU time). Read in one statement each,
 * the count and a deep page of these lists took 40–100 ms at the sizes here (270–350 ms at a million).
 */
const BLOCK_MS = 20;
/**
 * The longest one statement of a list request may take (ms of CPU time): a step of a deep page takes
 * about 1 ms, a page a fraction of that; counting the lists here took 7–17 ms, a deep page in one
 * statement 16–45 ms.
 */
const STATEMENT_MS = 5;
/** Entries of the long audit trail, and authorisation requests that ended (a few hundred a day for years). */
const LONG = 200_000;
const VOLUME = JSON.stringify({ kind: 'cylinder', center: { lat: -40, lon: -100 }, radiusM: 50 });
const STATUSES = ['approved', 'cancelled', 'rejected', 'pending'] as const;

/** Writes `n` audit entries of `orgId` in one statement: three of each second from `from` (ids `${prefix}${i}`). */
function auditEntries(s: TestServer, orgId: string, n: number, prefix: string, from = '2025-01-01') {
  s.ctx.db.run(
    `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ? - 1)
     INSERT INTO audit_log (id, org_id, user_id, action, target, details, created_at)
     SELECT ? || i, ?, NULL, 'drone.command', 'drone-' || (i % 7), '{"command":"rtl"}', strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || (i / 3) || ' seconds') FROM k`,
    n,
    prefix,
    orgId,
    from,
  );
}

/**
 * Writes `n` authorisation requests of `orgId` in one statement, of the statuses in turn, three made
 * in each second from `from`, whose windows ended in 2025 (references `${prefix}${i}`).
 */
function endedRequests(s: TestServer, orgId: string, n: number, prefix: string, from = '2025-01-01') {
  s.ctx.db.run(
    `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ? - 1)
     INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, is_public, created_at)
     SELECT ? || 'id-' || i, ?, ? || i, ?, 60, '2025-06-01T10:00:00.000Z', '2025-06-01T11:00:00.000Z',
       CASE i % 4 WHEN 0 THEN 'approved' WHEN 1 THEN 'cancelled' WHEN 2 THEN 'rejected' ELSE 'pending' END, '[]', 0,
       strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || (i / 3) || ' seconds') FROM k`,
    n,
    prefix,
    orgId,
    prefix,
    VOLUME,
    from,
  );
}

/** A request whose window has not ended (pending or approved: what the airspace map draws), made at `createdAt`. */
function openRequest(s: TestServer, orgId: string, reference: string, status: 'pending' | 'approved', createdAt: string) {
  s.ctx.db.run(
    `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, is_public, created_at)
     VALUES (?, ?, ?, ?, 60, '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', ?, '[]', 0, ?)`,
    crypto.randomUUID(),
    orgId,
    reference,
    VOLUME,
    status,
    createdAt,
  );
}

/** A statement run through a database: its time (ms of CPU, bounded by the wall time) and the rows it gave. */
interface Ran {
  sql: string;
  ms: number;
  rows: number;
}

/**
 * Runs `f` (a request) watching the statements run through `db` meanwhile – how long each took, the
 * rows it gave – and how long the event loop was held at most (see blockedWhile).
 */
async function watched<T>(db: Db, f: () => Promise<T>): Promise<{ value: T; blocked: number; ran: Ran[]; longest: number }> {
  const ran: Ran[] = [];
  const own = db as unknown as Record<string, unknown>;
  for (const k of ['get', 'all', 'run'] as const) {
    const orig = Db.prototype[k] as (this: Db, sql: string, ...args: Param[]) => unknown;
    own[k] = (sql: string, ...args: Param[]) => {
      const wall = performance.now();
      const cpu = threadCpuMs();
      const out = orig.call(db, sql, ...args);
      ran.push({ sql, ms: Math.min(performance.now() - wall, threadCpuMs() - cpu), rows: Array.isArray(out) ? out.length : out ? 1 : 0 });
      return out;
    };
  }
  try {
    const { value, blocked } = await blockedWhile(f);
    return { value, blocked, ran, longest: Math.max(0, ...ran.map((r) => r.ms)) };
  } finally {
    for (const k of ['get', 'all', 'run'] as const) delete own[k];
  }
}

/** The statements of `ran` that counted the rows of a list (the counts are kept: none should). */
const countsOf = (ran: Ran[]) => ran.filter((r) => /COUNT\s*\(/i.test(r.sql) && /\b(audit_log|authorizations)\b/.test(r.sql)).map((r) => r.sql);

/** How many of `orgId`'s rows of `table` there are – counted (what the kept counts must say). */
const counted = (s: TestServer, table: 'audit_log' | 'authorizations', orgId: string, status?: string) =>
  s.ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE org_id = ?${status ? ' AND status = ?' : ''}`, orgId, ...(status ? [status] : []))!.n;

describe('long lists a page at a time', () => {
  let s: TestServer;
  let o: Session;
  let org: string;
  let call: ReturnType<typeof api>;
  /** The audit trail's ids in the list's order – as one statement reads them (for comparison only). */
  let auditOrder: string[];
  /** The requests' references in the list's order, all of them and of each status. */
  let requestOrder: string[];
  const statusOrder = new Map<string, string[]>();

  beforeAll(async () => {
    s = await startServer();
    o = await signup(s.app, { name: 'Olga Longhistory' });
    org = `/api/v2/organisations/${o.orgId}`;
    call = api(s.app, o);
    auditEntries(s, o.orgId, LONG, 'h-');
    // And a few as the server writes them: now, by a member.
    for (let k = 0; k < 3; k++) audit(s.ctx.db, o.orgId, o.userId, 'org.settings.update', `recent-${k}`, { k });
    endedRequests(s, o.orgId, LONG, 'E-');
    // Open requests: some made long before the ended ones, some after.
    for (let k = 0; k < 30; k++) openRequest(s, o.orgId, `OPEN-${k}`, k % 3 === 0 ? 'pending' : 'approved', k < 10 ? `2024-0${1 + (k % 9)}-15T08:00:00.000Z` : `2026-0${1 + (k % 9)}-15T08:00:00.000Z`);
    // Two made at the very same time: the last written first.
    openRequest(s, o.orgId, 'OPEN-TWIN-A', 'approved', '2026-03-03T03:03:03.000Z');
    openRequest(s, o.orgId, 'OPEN-TWIN-B', 'pending', '2026-03-03T03:03:03.000Z');
    auditOrder = s.ctx.db.all<{ id: string }>('SELECT id FROM audit_log WHERE org_id = ? ORDER BY created_at DESC, rowid DESC', o.orgId).map((r) => r.id);
    requestOrder = s.ctx.db.all<{ reference: string }>('SELECT reference FROM authorizations WHERE org_id = ? ORDER BY created_at DESC, rowid DESC', o.orgId).map((r) => r.reference);
    for (const status of STATUSES) statusOrder.set(status, s.ctx.db.all<{ reference: string }>('SELECT reference FROM authorizations WHERE org_id = ? AND status = ? ORDER BY created_at DESC, rowid DESC', o.orgId, status).map((r) => r.reference));
  }, 120_000);

  afterAll(async () => {
    await s?.close();
  });

  it('the audit trail: how many, and any page – the deepest too – in order, without holding the server', async () => {
    const total = auditOrder.length;
    expect(total).toBe(LONG + 3);
    const page = async (offset: number, limit: number) => {
      const r = await watched(s.ctx.db, () => call('GET', `${org}/audit?limit=${limit}&offset=${offset}`));
      expect(r.value.statusCode).toBe(200);
      expect(r.blocked, `offset ${offset}`).toBeLessThan(BLOCK_MS);
      expect(r.longest, `offset ${offset}`).toBeLessThan(STATEMENT_MS);
      expect(countsOf(r.ran)).toEqual([]);
      const body = r.value.json() as { items: { id: string; action: string; target: string; details: unknown; userId: string | null; userName: string | null }[]; total: number; limit: number; offset: number };
      expect(body.total).toBe(total);
      expect(body).toMatchObject({ limit, offset });
      return body.items;
    };
    // Pages around the steps a deep page is found by (three entries a second: steps end among those
    // of the same time), and the last ones.
    for (const offset of [0, 1, 99, SKIP_PER_STEP - 1, SKIP_PER_STEP, SKIP_PER_STEP + 1, 3 * SKIP_PER_STEP + 7, 10 * SKIP_PER_STEP + 2, total - 500, total - 1]) {
      const items = await page(offset, 500);
      expect(items.map((e) => e.id), `offset ${offset}`).toEqual(auditOrder.slice(offset, offset + 500));
    }
    // Pages one after another: none left out, none twice.
    const run = [...(await page(SKIP_PER_STEP - 700, 500)), ...(await page(SKIP_PER_STEP - 200, 500)), ...(await page(SKIP_PER_STEP + 300, 500))].map((e) => e.id);
    expect(run).toEqual(auditOrder.slice(SKIP_PER_STEP - 700, SKIP_PER_STEP + 800));
    expect(new Set(run).size).toBe(1500);
    // As written: the most recent first, with who wrote them.
    const [latest] = await page(0, 1);
    expect(latest).toMatchObject({ id: auditOrder[0], action: 'org.settings.update', target: 'recent-2', details: { k: 2 }, userId: o.userId, userName: 'Olga Longhistory' });
    const [deep] = await page(total - 1, 1);
    expect(deep).toMatchObject({ id: 'h-0', action: 'drone.command', target: 'drone-0', details: { command: 'rtl' } });
    // Past the end: none (how many there are said all the same).
    expect(await page(total, 100)).toEqual([]);
    expect(await page(total + 12_345, 100)).toEqual([]);
  });

  it("the authorisation requests: any page of all of them or of a status, how many in X-Total-Count, without holding the server", async () => {
    const list = async (query: string) => {
      const r = await watched(s.ctx.db, () => call('GET', `${org}/airspace/authorizations?${query}`));
      expect(r.value.statusCode).toBe(200);
      expect(r.blocked, query).toBeLessThan(BLOCK_MS);
      expect(r.longest, query).toBeLessThan(STATEMENT_MS);
      expect(countsOf(r.ran)).toEqual([]);
      return { total: Number(r.value.headers['x-total-count']), refs: (r.value.json() as { reference: string }[]).map((x) => x.reference) };
    };
    const all = requestOrder;
    for (const offset of [0, SKIP_PER_STEP - 1, SKIP_PER_STEP + 1, 7 * SKIP_PER_STEP + 3, all.length - 120]) {
      expect(await list(`limit=100&offset=${offset}`), `offset ${offset}`).toEqual({ total: all.length, refs: all.slice(offset, offset + 100) });
    }
    for (const status of STATUSES) {
      const of = statusOrder.get(status)!;
      expect(of.length).toBe(counted(s, 'authorizations', o.orgId, status));
      for (const offset of [0, SKIP_PER_STEP + 2, of.length - 60]) {
        expect(await list(`status=${status}&limit=100&offset=${offset}`), `${status} at ${offset}`).toEqual({ total: of.length, refs: of.slice(offset, offset + 100) });
      }
    }
    expect(await list(`limit=100&offset=${all.length}`)).toEqual({ total: all.length, refs: [] });
    expect(await list('status=expired&limit=100')).toEqual({ total: 0, refs: [] });
  });

  it('the active requests – what the airspace map draws – among 200 000 that ended: only those read, in order', async () => {
    const open = requestOrder.filter((ref) => ref.startsWith('OPEN-'));
    expect(open).toHaveLength(32);
    // Made at the same time: the last written first.
    expect(open.indexOf('OPEN-TWIN-B')).toBe(open.indexOf('OPEN-TWIN-A') - 1);
    const r = await watched(s.ctx.db, () => call('GET', `${org}/airspace/authorizations?active=true&limit=500`));
    expect(r.value.statusCode).toBe(200);
    expect(r.blocked).toBeLessThan(BLOCK_MS);
    expect(r.value.headers['x-total-count']).toBe('32');
    expect((r.value.json() as { reference: string }[]).map((x) => x.reference)).toEqual(open);
    // Found by their end: no statement takes long (none goes through those that ended), none counts.
    expect(r.longest).toBeLessThan(STATEMENT_MS);
    expect(countsOf(r.ran)).toEqual([]);
    // The rows read for the list: the open ones (then each by itself, as it is when written).
    expect(r.ran.filter((x) => x.sql.includes('FROM authorizations') && x.rows > 1).map((x) => x.rows)).toEqual([32]);
    const pending = await call('GET', `${org}/airspace/authorizations?active=true&status=pending`);
    const pendingOpen = s.ctx.db.all<{ reference: string }>("SELECT reference FROM authorizations WHERE org_id = ? AND status = 'pending' AND end_at > ? ORDER BY created_at DESC, rowid DESC", o.orgId, new Date().toISOString()).map((x) => x.reference);
    expect(pendingOpen.length).toBeGreaterThan(5);
    expect(pending.headers['x-total-count']).toBe(String(pendingOpen.length));
    expect(pending.json().map((x: { reference: string }) => x.reference)).toEqual(pendingOpen);
    const some = await call('GET', `${org}/airspace/authorizations?active=true&limit=5&offset=10`);
    expect(some.headers['x-total-count']).toBe('32');
    expect(some.json().map((x: { reference: string }) => x.reference)).toEqual(open.slice(10, 15));
    expect((await call('GET', `${org}/airspace/authorizations?active=true&status=cancelled`)).json()).toEqual([]);
  });

  it('how many there are is kept as entries are written and deleted, and requests change status, move or are deleted', async () => {
    const t = await startServer();
    try {
      const a = await signup(t.app, { name: 'Ada Accountant' });
      const b = await signup(t.app, { name: 'Bo Bookkeeper' });
      const total = async (who: Session, status?: string) => {
        const audits = (await api(t.app, who)('GET', `/api/v2/organisations/${who.orgId}/audit?limit=1`)).json().total as number;
        const res = await api(t.app, who)('GET', `/api/v2/organisations/${who.orgId}/airspace/authorizations?limit=1${status ? `&status=${status}` : ''}`);
        return { audits, requests: Number(res.headers['x-total-count']) };
      };
      const agree = async (who: Session) => {
        expect((await total(who)).audits).toBe(counted(t, 'audit_log', who.orgId));
        expect((await total(who)).requests).toBe(counted(t, 'authorizations', who.orgId));
        for (const status of STATUSES) expect((await total(who, status)).requests, status).toBe(counted(t, 'authorizations', who.orgId, status));
      };
      // Written through the API: audited, and requests of their own.
      for (let k = 0; k < 3; k++) {
        const made = await api(t.app, a)('POST', `/api/v2/organisations/${a.orgId}/airspace/authorizations`, {
          geometry: { kind: 'cylinder', center: { lat: -33.86 + k * 0.05, lon: 151.2 }, radiusM: 100 },
          maxAltM: 80,
          startAt: new Date(Date.now() + 3_600_000).toISOString(),
          endAt: new Date(Date.now() + 7_200_000).toISOString(),
        });
        expect(made.statusCode).toBe(201);
        if (k === 0) expect((await api(t.app, a)('POST', `/api/v2/organisations/${a.orgId}/airspace/authorizations/${made.json().id}/cancel`)).statusCode).toBe(200);
      }
      auditEntries(t, a.orgId, 500, 'x-');
      endedRequests(t, a.orgId, 41, 'A-');
      endedRequests(t, b.orgId, 13, 'B-');
      await agree(a);
      await agree(b);
      expect((await total(a, 'cancelled')).requests).toBeGreaterThan(10);
      // Status changed, moved to another organisation, deleted; entries deleted.
      t.ctx.db.run("UPDATE authorizations SET status = 'cancelled' WHERE org_id = ? AND status = 'pending'", a.orgId);
      t.ctx.db.run("UPDATE authorizations SET status = 'approved' WHERE org_id = ? AND status = 'approved'", a.orgId);
      t.ctx.db.run("UPDATE authorizations SET org_id = ? WHERE reference IN ('A-0', 'A-1', 'A-2')", b.orgId);
      t.ctx.db.run("UPDATE authorizations SET org_id = ?, status = 'rejected' WHERE reference = 'A-3'", b.orgId);
      t.ctx.db.run("DELETE FROM authorizations WHERE reference IN ('A-4', 'A-5', 'B-0')");
      t.ctx.db.run("DELETE FROM audit_log WHERE id IN ('x-0', 'x-1', 'x-2', 'x-3')");
      await agree(a);
      await agree(b);
      expect((await total(a, 'pending')).requests).toBe(0);
      // An organisation deleted: its counts too.
      expect((await api(t.app, b)('DELETE', `/api/v2/organisations/${b.orgId}`)).statusCode).toBe(200);
      expect(t.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM list_counts WHERE org_id = ?', b.orgId)!.n).toBe(0);
      await agree(a);
    } finally {
      await t.close();
    }
  });

  it('counts what an earlier release stored (migration 29)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-lists-'));
    try {
      const first = await startServer({ dataDir });
      const a = await signup(first.app, { name: 'Ola Oldtimer' });
      const b = await signup(first.app, { name: 'Pia Pioneer' });
      undoMigration29(first.ctx.db);
      first.ctx.db.run('UPDATE schema_version SET version = 28');
      // As the earlier release wrote them: nothing counted.
      auditEntries(first, a.orgId, 2_345, 'old-');
      endedRequests(first, a.orgId, 1_001, 'OLD-A-');
      endedRequests(first, b.orgId, 77, 'OLD-B-');
      await first.close();
      const second = await startServer({ dataDir });
      try {
        for (const who of [a, b]) {
          const audits = (await api(second.app, who)('GET', `/api/v2/organisations/${who.orgId}/audit?limit=1`)).json().total;
          expect(audits).toBe(counted(second, 'audit_log', who.orgId));
          for (const status of [undefined, ...STATUSES]) {
            const res = await api(second.app, who)('GET', `/api/v2/organisations/${who.orgId}/airspace/authorizations?limit=1${status ? `&status=${status}` : ''}`);
            expect(Number(res.headers['x-total-count']), `${who.orgId} ${status}`).toBe(counted(second, 'authorizations', who.orgId, status));
          }
        }
        expect(counted(second, 'audit_log', a.orgId)).toBe(2_345);
        expect(counted(second, 'authorizations', a.orgId)).toBe(1_001);
        // And from then on.
        auditEntries(second, a.orgId, 10, 'new-', '2026-02-01');
        expect((await api(second.app, a)('GET', `/api/v2/organisations/${a.orgId}/audit?limit=1`)).json().total).toBe(counted(second, 'audit_log', a.orgId));
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('a deep page found a step at a time (keyset.ts)', () => {
  it('passes over SKIP_PER_STEP entries a step – those of the same time by their rowid – and says when the list ends before the page', () => {
    const db = new Db(':memory:');
    try {
      db.run('CREATE TABLE t (g TEXT NOT NULL, at TEXT NOT NULL)');
      db.run('CREATE INDEX t_g ON t(g, at)');
      // Two and a half steps of entries, seven of each time (steps end among those of the same time),
      // written in an order of their own; and another list's.
      const n = 25_003;
      db.run(`WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ? - 1) INSERT INTO t SELECT 'a', printf('%08d', ((i * 7919) % ?) / 7) FROM k`, n, n);
      db.run(`WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < 999) INSERT INTO t SELECT 'b', printf('%08d', i) FROM k`);
      const list: IndexedList = { from: 't INDEXED BY t_g', col: 't.at', rowid: 't.rowid', where: 't.g = ?', args: ['a'] };
      const order = db.all<{ at: string; rid: number }>("SELECT at, rowid AS rid FROM t WHERE g = 'a' ORDER BY at DESC, rowid DESC");
      expect(order).toHaveLength(n);
      for (const offset of [0, 1, 6, 7, SKIP_PER_STEP - 1, SKIP_PER_STEP, SKIP_PER_STEP + 1, 2 * SKIP_PER_STEP + 3, n - 1, n, n + 1, n + 2 * SKIP_PER_STEP]) {
        const steps = skipSteps(db, list, offset);
        let yields = 0;
        let r: IteratorResult<void, After | null | undefined>;
        while (!(r = steps.next()).done) yields++;
        if (offset > n) {
          // The list ends before the page: as many steps as found entries.
          expect(r.value, `offset ${offset}`).toBeUndefined();
          expect(yields).toBe(Math.floor(n / SKIP_PER_STEP));
          continue;
        }
        expect(yields, `offset ${offset}`).toBe(Math.ceil(offset / SKIP_PER_STEP));
        expect(r.value, `offset ${offset}`).toEqual(offset === 0 ? null : { at: order[offset - 1]!.at, rowid: order[offset - 1]!.rid });
        const from = afterWhere(list, r.value ?? null);
        const page = db.all<{ at: string; rid: number }>(`SELECT t.at, t.rowid AS rid FROM ${list.from} WHERE ${list.where}${from.sql} ORDER BY t.at DESC, t.rowid DESC LIMIT 100`, ...list.args, ...from.args);
        expect(page, `offset ${offset}`).toEqual(order.slice(offset, offset + 100));
      }
    } finally {
      db.close();
    }
  });
});
