import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { startServer, type TestServer } from './helpers';
import { seedDemo, DEMO_EMAIL, DEMO_PASSWORD } from '../src/demo/demo';
import { hashPassword, sha256Hex } from '../src/lib/crypto';
import { nowIso, uuid } from '../src/lib/util';

/** Flights a complete demo seeding records: 29 days back, two on every third day. */
const DEMO_FLIGHTS = 38;

const placedLogs = (dataDir: string) => {
  const dir = join(dataDir, 'files', 'logs');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};

/** The demo as complete as a seeding never cut short leaves it, with nothing else left over. */
async function expectCompleteDemo(s: TestServer) {
  const { db } = s.ctx;
  const count = (sql: string) => db.get<{ n: number }>(sql)!.n;
  expect(count('SELECT COUNT(*) AS n FROM organisations')).toBe(1);
  expect(db.all<{ email: string }>('SELECT email FROM users ORDER BY email').map((u) => u.email)).toEqual([
    DEMO_EMAIL,
    'maya@athena-sky.local',
    'owen@athena-sky.local',
    'pia@athena-sky.local',
  ]);
  expect(count('SELECT COUNT(*) AS n FROM memberships')).toBe(4);
  expect(count('SELECT COUNT(*) AS n FROM drones')).toBe(3);
  expect(count('SELECT COUNT(*) AS n FROM flights')).toBe(DEMO_FLIGHTS);
  expect(count("SELECT COUNT(*) AS n FROM flights WHERE status = 'completed'")).toBe(DEMO_FLIGHTS);
  expect(count('SELECT COUNT(*) AS n FROM missions')).toBe(3);
  expect(count('SELECT COUNT(*) AS n FROM airspace_zones')).toBe(4);
  expect(count('SELECT COUNT(*) AS n FROM schedules')).toBe(3);
  expect(count('SELECT COUNT(*) AS n FROM authorizations')).toBe(1);
  expect(count('SELECT COUNT(*) AS n FROM maintenance_records')).toBeGreaterThan(12);
  expect(db.get("SELECT 1 FROM startup_tasks WHERE name = 'demo_seeding'")).toBeUndefined();
  // Every log on disk is one a flight refers to, and every one a flight refers to is there.
  const logs = db.all<{ p: string }>('SELECT storage_path AS p FROM flight_files ORDER BY storage_path').map((r) => r.p.split('/')[1]);
  expect(logs.length).toBeGreaterThan(5);
  expect(placedLogs(s.dataDir)).toEqual(logs.sort());
  // The keys file is that of the drones there are: the virtual drones can connect.
  const keys = JSON.parse(readFileSync(join(s.dataDir, 'demo-keys.json'), 'utf8')) as { id: string; key: string }[];
  expect(keys).toHaveLength(3);
  for (const k of keys) expect(db.get('SELECT 1 FROM drones WHERE id = ? AND link_key_hash = ?', k.id, sha256Hex(k.key))).toBeTruthy();
  const login = await s.app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: { email: DEMO_EMAIL, password: DEMO_PASSWORD } });
  expect(login.statusCode).toBe(200);
  expect(login.json().memberships).toHaveLength(1);
}

describe('a demo seeding cut short (round-59 review, polish 4)', () => {
  it('is removed and the demo seeded again from the start at the next start in demo mode', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-demo-cut-'));
    let s = await startServer({ dataDir });
    try {
      // Cut short in the middle of the flights – as a server stopped there: the third flight log is never written.
      let saves = 0;
      const storage = new Proxy(s.ctx.storage, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target) as unknown;
          if (prop === 'saveBuffer') {
            return async (...args: Parameters<typeof target.saveBuffer>) => {
              if (++saves === 3) throw new Error('server stopped');
              return target.saveBuffer(...args);
            };
          }
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
      await expect(seedDemo({ ...s.ctx, storage })).rejects.toThrow('server stopped');
      const partial = s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM flights')!.n;
      expect(partial).toBeGreaterThan(0);
      expect(partial).toBeLessThan(DEMO_FLIGHTS);
      expect(placedLogs(dataDir)).toHaveLength(2);
      expect(s.ctx.db.get("SELECT 1 FROM startup_tasks WHERE name = 'demo_seeding'")).toBeTruthy();
      const before = JSON.parse(readFileSync(join(dataDir, 'demo-keys.json'), 'utf8')) as { id: string }[];

      await s.close();
      s = await startServer({ dataDir });
      const drones = await seedDemo(s.ctx);
      expect(drones).toHaveLength(3);
      // A new demo: none of the drones (or files) of the one cut short is left.
      for (const d of before) expect(drones.map((x) => x.id)).not.toContain(d.id);
      await expectCompleteDemo(s);
      // Complete now: started again, it is kept as it is.
      const again = await seedDemo(s.ctx);
      expect(again.map((d) => d.id)).toEqual(drones.map((d) => d.id));
      await expectCompleteDemo(s);

      // Cut short before its organisation was created: only the owner was written.
      await s.close();
      rmSync(dataDir, { recursive: true, force: true });
      mkdirSync(dataDir);
      s = await startServer({ dataDir });
      s.ctx.db.run("INSERT INTO startup_tasks (name, created_at) VALUES ('demo_seeding', ?)", nowIso());
      s.ctx.db.run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)', uuid(), DEMO_EMAIL, 'Demo Pilot', await hashPassword(DEMO_PASSWORD), nowIso());
      expect(await seedDemo(s.ctx)).toHaveLength(3);
      await expectCompleteDemo(s);
    } finally {
      await s.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 180_000);
});
