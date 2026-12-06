/**
 * The web application after a server update (bundles of the previous version are gone), names
 * made of spaces, and how many map tiles each user may have the server fetch.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canManageMember, destinationPoint, grantableRoles } from '@athena-sky/shared';
import { GeoJsonFeedProvider, feedIssues } from '../src/airspace/providers';
import { encodeTerrarium } from '../src/geo/terrain';
import { DiskTileCache, TileBudget, chargeTiles } from '../src/geo/tile-store';
import { effectiveStart, runCompliance } from '../src/flights/flight-service';
import { ROW_PIECE_CHARS } from '../src/lib/json-parts';
import { addMember, api, multipart, signup, startServer, undoMigration26, waitFor, type Session, type TestServer } from './helpers';

const HOME = { lat: 25.0732, lon: 121.5355 };

describe('web application files', () => {
  let s: TestServer;
  let web: string;
  beforeAll(async () => {
    web = mkdtempSync(join(tmpdir(), 'athena-web-'));
    mkdirSync(join(web, 'assets'));
    mkdirSync(join(web, 'cesium', 'Workers'), { recursive: true });
    mkdirSync(join(web, 'models'));
    writeFileSync(join(web, 'index.html'), '<!doctype html><title>Athena-sky</title><script type="module" src="/assets/index-B2.js"></script>');
    writeFileSync(join(web, 'assets', 'index-B2.js'), 'console.log("v2")');
    writeFileSync(join(web, 'cesium', 'Workers', 'transferTypedArrayTest.js'), 'self.onmessage=()=>{}');
    writeFileSync(join(web, 'models', 'quad.glb'), Buffer.from('glTF'));
    s = await startServer({ config: { webDist: web } });
  });
  afterAll(async () => {
    await s.close();
    rmSync(web, { recursive: true, force: true });
  });
  const get = (url: string) => s.app.inject({ method: 'GET', url });

  it('checks the application page again on every visit, so an update is picked up at once', async () => {
    for (const url of ['/', '/fleet', '/missions/2f0d6c1e-9a51-4c38-9a59-1d0f2c7c9b10?tab=plan']) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['content-type']).toMatch(/^text\/html/);
      expect(res.headers['cache-control'], url).toBe('no-cache');
      expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    }
  });

  it('keeps hashed bundles for a year and checks every other file again', async () => {
    const bundle = await get('/assets/index-B2.js');
    expect(bundle.statusCode).toBe(200);
    expect(bundle.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const worker = await get('/cesium/Workers/transferTypedArrayTest.js');
    expect(worker.statusCode).toBe(200);
    expect(worker.headers['cache-control']).toBe('no-cache');
    expect((await get('/models/quad.glb')).headers['cache-control']).toBe('no-cache');
    // Files of a new version written while the server runs are served.
    writeFileSync(join(web, 'assets', 'Planner-C3.js'), 'export default 1');
    expect((await get('/assets/Planner-C3.js')).statusCode).toBe(200);
  });

  it('answers files that do not exist (a bundle of the previous version) with 404, not the application page', async () => {
    for (const url of ['/assets/MissionPlanner-4cOQnR2F.js', '/assets/index-OLD.css', '/cesium/Workers/gone.js', '/models/none.glb', '/favicon.ico', '/assets']) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.headers['content-type'], url).not.toMatch(/text\/html/);
    }
    expect((await get('/api/v2/nothing')).statusCode).toBe(404);
    expect((await get('/%E0%A4%A')).statusCode).toBe(400);
    expect((await get('/../package.json')).statusCode).not.toBe(200);
  });
});

describe('names', () => {
  let s: TestServer;
  let u: Session;
  let droneId: string;
  beforeAll(async () => {
    s = await startServer();
    u = await signup(s.app, { name: 'Nora Names' });
    droneId = (await api(s.app, u)('POST', `/api/v2/organisations/${u.orgId}/drones`, { name: 'Wren', model: 'X4' })).json().id;
  });
  afterAll(async () => {
    await s.close();
  });

  it('refuses names made of spaces alone, everywhere a name is given', async () => {
    const call = api(s.app, u);
    const blank = ' \t  ';
    const org = `/api/v2/organisations/${u.orgId}`;
    const attempts: [string, Promise<{ statusCode: number; body: string }>][] = [
      ['drone', call('POST', `${org}/drones`, { name: blank, model: 'X4' })],
      ['drone rename', call('PATCH', `${org}/drones/${droneId}`, { name: blank })],
      ['fleet', call('POST', `${org}/fleets`, { name: blank })],
      ['mission', call('POST', `${org}/missions`, { name: blank })],
      ['zone', call('POST', `${org}/airspace/zones`, { name: blank, type: 'restricted', geometry: { kind: 'circle', center: { lat: 25, lon: 121 }, radiusM: 100 } })],
      ['organisation', call('PATCH', org, { name: blank })],
      ['new organisation', call('POST', '/api/v2/organisations', { name: blank })],
      ['profile', call('PATCH', '/api/v2/auth/me', { name: blank })],
      ['API token', call('POST', '/api/v2/tokens', { name: blank })],
      ['maintenance task', call('POST', `${org}/drones/${droneId}/maintenance/tasks`, { name: blank, intervalFlights: 10 })],
      ['signup', s.app.inject({ method: 'POST', url: '/api/v2/auth/signup', payload: { email: 'blank@example.com', password: 'correct-horse-battery', name: blank } })],
      ['signup organisation', s.app.inject({ method: 'POST', url: '/api/v2/auth/signup', payload: { email: 'blank2@example.com', password: 'correct-horse-battery', name: 'Bea', organisationName: blank } })],
    ];
    for (const [what, p] of attempts) {
      const res = await p;
      expect(res.statusCode, `${what}: ${res.body}`).toBe(400);
    }
    expect((await call('GET', `${org}/drones/${droneId}`)).json().name).toBe('Wren');
  });

  it('stores names without the spaces around them', async () => {
    const d = (await api(s.app, u)('POST', `/api/v2/organisations/${u.orgId}/drones`, { name: '  Kestrel 2 ', model: 'X4' })).json();
    expect(d.name).toBe('Kestrel 2');
  });

  it('refuses names that show nothing (zero-width spaces, joiners, fillers) and strips them around names', async () => {
    const call = api(s.app, u);
    const org = `/api/v2/organisations/${u.orgId}`;
    for (const invisible of ['\u200B', '\u200B\u200C\u200D', '\uFEFF', '\u2060', '\u3164', '\u2800', '\u00A0\u00AD', '\uFE0F', '\u{E0101}']) {
      const attempts: [string, Promise<{ statusCode: number; body: string }>][] = [
        ['drone', call('POST', `${org}/drones`, { name: invisible, model: 'X4' })],
        ['fleet', call('POST', `${org}/fleets`, { name: invisible })],
        ['mission', call('POST', `${org}/missions`, { name: invisible })],
        ['zone', call('POST', `${org}/airspace/zones`, { name: invisible, type: 'restricted', geometry: { kind: 'circle', center: { lat: 25, lon: 121 }, radiusM: 100 } })],
        ['organisation', call('PATCH', org, { name: invisible })],
        ['profile', call('PATCH', '/api/v2/auth/me', { name: invisible })],
        ['API token', call('POST', '/api/v2/tokens', { name: invisible })],
        ['maintenance task', call('POST', `${org}/drones/${droneId}/maintenance/tasks`, { name: invisible, intervalFlights: 10 })],
      ];
      for (const [what, p] of attempts) {
        const res = await p;
        expect(res.statusCode, `${what} ${JSON.stringify(invisible)}: ${res.body}`).toBe(400);
      }
    }
    const d = (await call('POST', `${org}/drones`, { name: '\u200B Merlin\u200B\uFEFF', model: 'X4' })).json();
    expect(d.name).toBe('Merlin');
    // Joiners inside a name are part of it (emoji sequences).
    expect((await call('POST', `${org}/fleets`, { name: '\u{1F468}\u200D\u{1F469}\u200D\u{1F467} crew' })).json().name).toBe('\u{1F468}\u200D\u{1F469}\u200D\u{1F467} crew');
  });

  it('names what was stored nameless before', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-names-'));
    try {
      const a = await startServer({ dataDir });
      const v = await signup(a.app, { name: 'Old Data', email: 'olddata@example.com' });
      const d = (await api(a.app, v)('POST', `/api/v2/organisations/${v.orgId}/drones`, { name: 'Tmp', model: 'X4' })).json();
      a.ctx.db.run("UPDATE drones SET name = '' WHERE id = ?", d.id);
      a.ctx.db.run("UPDATE users SET name = '  ' WHERE id = ?", v.userId);
      a.ctx.db.run("UPDATE organisations SET name = '' WHERE id = ?", v.orgId);
      const fleet = (await api(a.app, v)('POST', `/api/v2/organisations/${v.orgId}/fleets`, { name: 'Tmp' })).json();
      a.ctx.db.run('UPDATE fleets SET name = ? WHERE id = ?', '\u200B\u3164\uFEFF', fleet.id);
      // Tag characters and supplementary variation selectors (migration 13); a line zone without width.
      const mission = (await api(a.app, v)('POST', `/api/v2/organisations/${v.orgId}/missions`, { name: 'Tmp', plan: { home: null, items: [], rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 30 } })).json();
      expect(mission.id).toBeTruthy();
      a.ctx.db.run('UPDATE missions SET name = ? WHERE id = ?', '\u{E0101}\u{E0041}\u{1D173}', mission.id);
      const line = (await api(a.app, v)('POST', `/api/v2/organisations/${v.orgId}/airspace/zones`, { name: 'Wire', type: 'hazard_powerline', geometry: { kind: 'line', line: [HOME, destinationPoint(HOME, 90, 300)], bufferM: 5 } })).json();
      a.ctx.db.run('UPDATE airspace_zones SET geometry = json_set(geometry, ?, 0) WHERE id = ?', '$.bufferM', line.id);
      // As a database of before migration 11 (the columns of migrations 14 to 16 did not exist yet).
      a.ctx.db.run('ALTER TABLE authorizations DROP COLUMN approved_at');
      a.ctx.db.run('ALTER TABLE authorizations DROP COLUMN cancelled_at');
      a.ctx.db.run('ALTER TABLE flights DROP COLUMN track_preview');
      a.ctx.db.run('ALTER TABLE authorizations DROP COLUMN cancelled_by');
      // Migration 26: a drone's flights in an order of their own (replacing migration 23's index by
      // start and flight time); what refers to missions, drones, flights, packages and tasks, and the
      // times of notifications and webhook deliveries, in indexes; authorisations of deleted drones.
      undoMigration26(a.ctx.db);
      // Migration 25: missions' statistics kept by themselves.
      a.ctx.db.run('DROP TRIGGER missions_stats_stale');
      a.ctx.db.run('DROP TABLE mission_stats');
      // Migration 24: authorisations found by their end (it dropped migration 21's indexes by their start).
      a.ctx.db.run('DROP INDEX authorizations_ending');
      // Migration 21: indexes of what lists and checks order and filter by.
      for (const index of ['missions_org_updated', 'authorizations_org_list']) a.ctx.db.run(`DROP INDEX ${index}`);
      // Migration 22: the points of authorisations' volumes.
      a.ctx.db.run('DROP INDEX authorizations_org_open');
      a.ctx.db.run('ALTER TABLE authorizations DROP COLUMN points');
      // Migration 23: what the lists, counts and sums of flights go through.
      for (const trigger of ['flights_compliant_inserted', 'flights_compliant_checked']) a.ctx.db.run(`DROP TRIGGER ${trigger}`);
      for (const index of ['flights_org_list', 'drones_fleet']) a.ctx.db.run(`DROP INDEX ${index}`);
      a.ctx.db.run('ALTER TABLE flights DROP COLUMN compliant');
      a.ctx.db.run('CREATE INDEX flights_drone ON flights(drone_id, started_at)');
      // A flight checked then: whether it was compliant is read from its check (migration 23).
      a.ctx.db.run(
        `INSERT INTO flights (id, org_id, drone_id, source, status, started_at, created_at, compliance) VALUES ('00000000-0000-4000-8000-0000000000f1', ?, ?, 'upload', 'completed', '2026-01-01T10:00:00.000Z', '2026-01-01T10:00:00.000Z', '{"compliant":false,"violations":[]}')`,
        v.orgId,
        d.id,
      );
      // Migrations 17 and 18: requests decided by an external flight authority.
      a.ctx.db.run('DROP INDEX authorizations_authority');
      a.ctx.db.run('DROP INDEX authorizations_authority_open');
      for (const c of ['authority', 'authority_ref', 'authority_state', 'authority_error', 'authority_url', 'cancel_reason', 'authority_id', 'authority_sent']) a.ctx.db.run(`ALTER TABLE authorizations DROP COLUMN ${c}`);
      // An authorisation cancelled then: the cancellation took the place of the decision.
      a.ctx.db.run(
        `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, decision_reason, decided_by, decided_at, is_public, created_at)
         VALUES ('00000000-0000-4000-8000-0000000000c1', ?, 'ATH-OLD', '{"kind":"cylinder","center":{"lat":25,"lon":121},"radiusM":100}', 60, ?, ?, 'cancelled', '[]', 'Cancelled by Old Data', ?, ?, 0, ?)`,
        v.orgId,
        '2026-01-01T10:00:00.000Z',
        '2026-01-01T11:00:00.000Z',
        v.userId,
        '2026-01-01T09:30:00.000Z',
        '2026-01-01T09:00:00.000Z',
      );
      // Placeholder reasons of the releases before migration 19: a cancelled request still "awaiting"
      // a decision, and a pending one naming the authority.
      for (const [id, status, reason] of [
        ['00000000-0000-4000-8000-0000000000c2', 'cancelled', 'Submitted to Old UTM – awaiting its decision (Queued)'],
        ['00000000-0000-4000-8000-0000000000c3', 'pending', 'Submitted to Old UTM – awaiting its decision (Queued for review)'],
        ['00000000-0000-4000-8000-0000000000c4', 'cancelled', 'Requires review by a mission manager'],
      ] as const) {
        a.ctx.db.run(
          `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, decision_reason, is_public, created_at)
           VALUES (?, ?, ?, '{"kind":"cylinder","center":{"lat":25,"lon":121},"radiusM":100}', 60, '2026-01-01T10:00:00.000Z', '2026-01-01T11:00:00.000Z', ?, '[]', ?, 0, '2026-01-01T09:00:00.000Z')`,
          id,
          v.orgId,
          `ATH-${id.slice(-2).toUpperCase()}`,
          status,
          reason,
        );
      }
      // A corridor of three points (migration 22 counts them).
      a.ctx.db.run(
        `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, decision_reason, is_public, created_at)
         VALUES ('00000000-0000-4000-8000-0000000000c5', ?, 'ATH-C5', '{"kind":"corridor","line":[{"lat":25,"lon":121},{"lat":25.01,"lon":121},{"lat":25.01,"lon":121.01}],"widthM":50}', 60, '2026-01-01T10:00:00.000Z', '2026-01-01T11:00:00.000Z', 'rejected', '[]', NULL, 0, '2026-01-01T09:00:00.000Z')`,
        v.orgId,
      );
      a.ctx.db.run('UPDATE schema_version SET version = 10');
      await a.close();
      const b = await startServer({ dataDir });
      try {
        expect(b.ctx.db.get<{ name: string }>('SELECT name FROM drones WHERE id = ?', d.id)?.name).toBe('Unnamed drone');
        expect(b.ctx.db.get<{ name: string }>('SELECT name FROM users WHERE id = ?', v.userId)?.name).toBe('olddata');
        expect(b.ctx.db.get<{ name: string }>('SELECT name FROM organisations WHERE id = ?', v.orgId)?.name).toBe('Unnamed organisation');
        // Made of invisible characters alone (migrations 12 and 13).
        expect(b.ctx.db.get<{ name: string }>('SELECT name FROM fleets WHERE id = ?', fleet.id)?.name).toBe('Unnamed fleet');
        expect(b.ctx.db.get<{ name: string }>('SELECT name FROM missions WHERE id = ?', mission.id)?.name).toBe('Unnamed mission');
        expect(JSON.parse(b.ctx.db.get<{ geometry: string }>('SELECT geometry FROM airspace_zones WHERE id = ?', line.id)!.geometry).bufferM).toBe(1);
        // The cancellation is put where it belongs (migration 16); who approved it is not known.
        const old = (await api(b.app, v)('GET', `/api/v2/organisations/${v.orgId}/airspace/authorizations`)).json().find((x: { reference: string }) => x.reference === 'ATH-OLD');
        expect(old).toMatchObject({ status: 'cancelled', cancelledBy: v.userId, cancelledAt: '2026-01-01T09:30:00.000Z', decidedBy: null, decidedAt: null, decisionReason: null, approvedAt: null });
        // Decided here, not by an external flight authority (migration 17).
        expect(old).toMatchObject({ authority: null, authorityRef: null, authorityState: null, authorityError: null, authorityUrl: null, cancelReason: null });
        // Placeholder reasons (migration 19).
        const reasons = (await api(b.app, v)('GET', `/api/v2/organisations/${v.orgId}/airspace/authorizations`)).json();
        const reasonOf = (ref: string) => reasons.find((x: { reference: string }) => x.reference === ref).decisionReason;
        expect(reasonOf('ATH-C2')).toBeNull();
        expect(reasonOf('ATH-C3')).toBe("Awaiting the flight authority's decision (Queued for review)");
        expect(reasonOf('ATH-C4')).toBeNull();
        // The points of their volumes (migration 22): a corridor's line, a cylinder 1.
        const points = (ref: string) => b.ctx.db.get<{ points: number }>('SELECT points FROM authorizations WHERE reference = ?', ref)!.points;
        expect([points('ATH-C5'), points('ATH-OLD')]).toEqual([3, 1]);
        // Whether the flight checked then was compliant (migration 23), and kept as it is checked again.
        const compliant = () => b.ctx.db.get<{ c: number | null }>("SELECT compliant AS c FROM flights WHERE id = '00000000-0000-4000-8000-0000000000f1'")!.c;
        expect(compliant()).toBe(0);
        b.ctx.db.run(`UPDATE flights SET compliance = '{"compliant":true,"violations":[]}' WHERE id = '00000000-0000-4000-8000-0000000000f1'`);
        expect(compliant()).toBe(1);
      } finally {
        await b.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('map tiles fetched for each user', () => {
  it('allow a burst of half the hourly allowance, refilled over the hour', () => {
    let now = 0;
    const budget = new TileBudget(200, () => now);
    expect(budget.burst).toBe(100);
    expect(budget.take('ann', 60)).toBe(0);
    expect(budget.take('ann', 40)).toBe(0);
    // Spent: one more tile in 18 s (200 an hour).
    expect(budget.take('ann', 1)).toBe(18);
    expect(budget.take('bob', 100)).toBe(0);
    now += 18_000;
    expect(budget.take('ann', 1)).toBe(0);
    expect(budget.take('ann', 1)).toBeGreaterThan(0);
    // Nothing is charged without a limit – not even requests needing many tiles at once.
    expect(new TileBudget(0).take('ann', 10_000)).toBe(0);
    const reply = { header: () => undefined };
    expect(() => chargeTiles(reply, new TileBudget(0), 'ann', 5_000, 'terrain')).not.toThrow();
    expect(() => chargeTiles(reply, new TileBudget(200), 'ann', 101, 'terrain')).toThrow(/at most 100 are fetched at once/);
  });

  it('keep the disk cache within its size, dropping the least recently used tiles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'athena-tiles-'));
    try {
      const tile = Buffer.alloc(1000, 7);
      const cache = new DiskTileCache(dir, 'png', 10_000);
      for (let i = 0; i < 10; i++) cache.put(12, i, 1, tile);
      expect(cache.usage).toEqual({ tiles: 10, bytes: 10_000 });
      // Tile 0 is used again: tile 1 is the least recently used now.
      expect(cache.get(12, 0, 1)?.length).toBe(1000);
      cache.put(12, 10, 1, tile);
      expect(cache.usage.bytes).toBeLessThanOrEqual(9_000);
      expect(cache.has(12, 0, 1)).toBe(true);
      expect(cache.has(12, 1, 1)).toBe(false);
      expect(cache.has(12, 10, 1)).toBe(true);
      // Started again with less room: the tiles on disk are found and trimmed to it.
      const again = new DiskTileCache(dir, 'png', 5_000);
      expect(again.usage.bytes).toBeLessThanOrEqual(5_000);
      expect(again.usage.tiles).toBeGreaterThan(0);
      expect(new DiskTileCache(dir, 'png', 5_000).usage).toEqual(again.usage);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('terrain', () => {
    let s: TestServer;
    let u: Session;
    let w: Session;
    const fetched: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      fetched.push(String(input));
      return new Response(encodeTerrarium(() => 42), { status: 200, headers: { 'content-type': 'image/png' } });
    };
    beforeAll(async () => {
      s = await startServer({ fetchImpl: fakeFetch, config: { terrainUrl: 'https://dem.test/{z}/{x}/{y}.png', tileFetchesPerHour: 200 } });
      u = await signup(s.app, { name: 'Tia Tiles' });
      w = await signup(s.app, { name: 'Walt Wide' });
    });
    afterAll(async () => {
      await s.close();
    });

    it('fetches tiles not cached yet within each user’s allowance; cached tiles stay free', async () => {
      const tile = (sess: Session, x: number) => api(s.app, sess)('GET', `/api/v2/terrain/tiles/12/${x}/1700.png`);
      for (let x = 0; x < 100; x++) expect((await tile(u, x)).statusCode).toBe(200);
      expect(fetched.length).toBe(100);
      const refused = await tile(u, 100);
      expect(refused.statusCode).toBe(429);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      expect(fetched.length).toBe(100);
      // Cached: served; another user has an allowance of their own.
      expect((await tile(u, 5)).statusCode).toBe(200);
      expect((await tile(w, 100)).statusCode).toBe(200);
      expect((await api(s.app, u)('GET', '/api/v2/terrain/tiles/16/0/0.png')).statusCode).toBe(400);
    });

    it('charges the tiles an elevation request needs, and refuses requests needing more than a burst', async () => {
      const points = (n: number, lat: number) => Array.from({ length: n }, (_, i) => ({ lat, lon: -170 + i * 0.1 }));
      const before = fetched.length;
      const big = await api(s.app, w)('POST', '/api/v2/terrain/elevation', { points: points(150, 10) });
      expect(big.statusCode).toBe(400);
      expect(fetched.length).toBe(before);
      const ok = await api(s.app, w)('POST', '/api/v2/terrain/elevation', { points: points(60, 20) });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().elevations.every((e: number | null) => e === 42)).toBe(true);
      // Same points again: cached, free.
      expect((await api(s.app, w)('POST', '/api/v2/terrain/elevation', { points: points(60, 20) })).statusCode).toBe(200);
      expect((await api(s.app, w)('POST', '/api/v2/terrain/elevation', { points: points(60, 30) })).statusCode).toBe(429);
    });
  });
});

describe('pilots of flights', () => {
  let s: TestServer;
  let owner: Session;
  let observer: Session;
  let pilot: Session;
  let droneId: string;
  beforeAll(async () => {
    s = await startServer();
    owner = await signup(s.app, { name: 'Olga Owner' });
    observer = await signup(s.app, { name: 'Otis Observer' });
    pilot = await signup(s.app, { name: 'Pia Pilot' });
    await addMember(s.app, owner, observer, 'viewer');
    await addMember(s.app, owner, pilot, 'pilot');
    droneId = (await api(s.app, owner)('POST', `/api/v2/organisations/${owner.orgId}/drones`, { name: 'Lark', model: 'X4' })).json().id;
  });
  afterAll(async () => {
    await s.close();
  });

  it('are members allowed to fly – for uploaded logs and when a flight is edited', async () => {
    const csv = ['time(s),latitude,longitude,altitude_rel', ...Array.from({ length: 30 }, (_, i) => {
      const p = destinationPoint(HOME, 45, i * 4);
      return `${i},${p.lat.toFixed(7)},${p.lon.toFixed(7)},15`;
    })].join('\n');
    const upload = (pilotId: string, name: string) => {
      const mp = multipart({ droneId, pilotId }, [{ field: 'file', filename: name, content: Buffer.from(csv + `\n# ${name}`) }]);
      return s.app.inject({ method: 'POST', url: `/api/v2/organisations/${owner.orgId}/flights/upload`, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, 'content-type': mp.contentType }, payload: mp.body });
    };
    const refused = await upload(observer.userId, 'a.csv');
    expect(refused.statusCode).toBe(400);
    expect(refused.json().message).toMatch(/cannot fly drones/);
    const ok = await upload(pilot.userId, 'b.csv');
    expect(ok.statusCode).toBe(201);
    expect(ok.json().pilotId).toBe(pilot.userId);
    const flight = `/api/v2/organisations/${owner.orgId}/flights/${ok.json().id}`;
    expect((await api(s.app, owner)('PATCH', flight, { pilotId: observer.userId })).statusCode).toBe(400);
    expect((await api(s.app, owner)('PATCH', flight, { pilotId: owner.userId })).json().pilotId).toBe(owner.userId);
    // A pilot recorded before keeps their place when the flight is edited – also once their role changed.
    expect((await api(s.app, owner)('PATCH', flight, { pilotId: pilot.userId })).statusCode).toBe(200);
    s.ctx.db.run('UPDATE memberships SET role = ? WHERE user_id = ? AND org_id = ?', 'viewer', pilot.userId, owner.orgId);
    const edited = await api(s.app, owner)('PATCH', flight, { notes: 'windy', pilotId: pilot.userId });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({ notes: 'windy', pilotId: pilot.userId });
  });
});

describe('airspace from GeoJSON', () => {
  let s: TestServer;
  let u: Session;
  beforeAll(async () => {
    s = await startServer();
    u = await signup(s.app, { name: 'Gia GeoJSON' });
  });
  afterAll(async () => {
    await s.close();
  });

  it('takes multi-polygons as one zone per polygon, points with a radius, and says what it skipped or simplified', async () => {
    const square = (c: { lat: number; lon: number }, m: number) => {
      const ring = [45, 135, 225, 315].map((b) => destinationPoint(c, b, m)).map((p) => [p.lon, p.lat]);
      return [...ring, ring[0]!];
    };
    const a = destinationPoint(HOME, 0, 2000);
    const b = destinationPoint(HOME, 90, 2000);
    const res = await api(s.app, u)('POST', `/api/v2/organisations/${u.orgId}/airspace/zones/import`, {
      geojson: {
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', id: 'twin', properties: { name: 'Twin parks', type: 'restricted' }, geometry: { type: 'MultiPolygon', coordinates: [[square(a, 300)], [square(b, 300)]] } },
          { type: 'Feature', properties: { name: 'Stadium', type: 'temporary', radius: 400 }, geometry: { type: 'Point', coordinates: [HOME.lon, HOME.lat] } },
          { type: 'Feature', properties: { name: 'Lake', type: 'restricted' }, geometry: { type: 'Polygon', coordinates: [square(HOME, 1500), square(HOME, 500)] } },
          { type: 'Feature', properties: { name: '   ' }, geometry: { type: 'Polygon', coordinates: [square(destinationPoint(HOME, 180, 3000), 200)] } },
          { type: 'Feature', properties: { name: 'Mast' }, geometry: { type: 'Point', coordinates: [HOME.lon, HOME.lat] } },
          { type: 'Feature', properties: { name: 'Route' }, geometry: { type: 'MultiLineString', coordinates: [] } },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { imported: number; skipped: string[]; warnings: string[] };
    expect(body.imported).toBe(5);
    expect(body.skipped).toEqual([expect.stringMatching(/^Mast: a Point needs its radius \(property radiusM: metres, or a text with m, km, ft, NM or mi\)/), expect.stringMatching(/^Route: unsupported geometry MultiLineString/)]);
    expect(body.warnings).toEqual(['Lake: holes are not supported – the zone covers them']);
    const zones = (await api(s.app, u)('GET', `/api/v2/organisations/${u.orgId}/airspace/zones`)).json() as { name: string; geometry: { kind: string; radiusM?: number } }[];
    expect(zones.map((z) => z.name).sort()).toEqual(['Lake', 'Stadium', 'Twin parks (1/2)', 'Twin parks (2/2)', 'Zone 4']);
    expect(zones.find((z) => z.name === 'Stadium')?.geometry).toMatchObject({ kind: 'circle', radiusM: 400 });
  });

  it('lists the reasons of a feed: skipped and simplified features, each list at most forty', () => {
    expect(feedIssues(['A: bad'], ['B: simplified'])).toEqual(['Skipped A: bad', 'B: simplified']);
    // Many skipped features do not hide the simplifications.
    const many = feedIssues(Array.from({ length: 65 }, (_, i) => `F${i}: bad`), Array.from({ length: 5 }, (_, i) => `W${i}: simplified`));
    expect(many).toHaveLength(45);
    expect(many[0]).toBe('Skipped F0: bad');
    expect(many[39]).toBe('… and 26 more skipped');
    expect(many.slice(40)).toEqual(['W0: simplified', 'W1: simplified', 'W2: simplified', 'W3: simplified', 'W4: simplified']);
    expect(feedIssues([], Array.from({ length: 41 }, (_, i) => `W${i}`)).at(-1)).toBe('… and 2 more simplified');
  });

  it('reads heights with units, names the nameless, refuses lines without width and times without a zone', async () => {
    const pt = (m: number) => [destinationPoint(HOME, 120, m).lon, destinationPoint(HOME, 120, m).lat];
    const feature = (name: unknown, props: Record<string, unknown>, k: number) => ({ type: 'Feature', properties: { name, radiusM: 100, ...props }, geometry: { type: 'Point', coordinates: pt(9000 + k * 500) } });
    const res = await api(s.app, u)('POST', `/api/v2/organisations/${u.orgId}/airspace/zones/import`, {
      geojson: {
        type: 'FeatureCollection',
        features: [
          feature('Feet', { floor: '0 ft', ceiling: '400 ft' }, 0),
          feature('Metres', { floor: 'SFC', ceiling: '120 m' }, 1),
          feature('Level', { floor: 'GND', ceiling: 'FL100' }, 2),
          feature('Odd', { floor: 'low', ceiling: 'UNL' }, 3),
          feature('\u200B\u3164', {}, 4),
          feature('Local time', { activeFrom: '12/24/2026', activeTo: '2026-12-25T10:00:00' }, 5),
          { type: 'Feature', properties: { name: 'Thin wire', bufferM: 0 }, geometry: { type: 'LineString', coordinates: [pt(20_000), pt(20_300)] } },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { imported: number; skipped: string[]; warnings: string[] };
    expect(body.skipped).toEqual([expect.stringMatching(/^Thin wire: bufferM must be within \[1, 50000\]/)]);
    expect(body.warnings).toEqual([
      'Level: ceiling FL100 is a flight level – taken as 3048 m',
      'Odd: floor "low" is not a height – 0 m is used',
      'Local time: activeFrom "12/24/2026" is not an ISO 8601 date, or a date and time (to the second) with its time zone – ignored',
      'Local time: activeTo "2026-12-25T10:00:00" is not an ISO 8601 date, or a date and time (to the second) with its time zone – ignored',
    ]);
    const zones = (await api(s.app, u)('GET', `/api/v2/organisations/${u.orgId}/airspace/zones`)).json() as { name: string; floorM: number; ceilingM: number; activeFrom: string | null }[];
    const z = (name: string) => zones.find((x) => x.name === name)!;
    expect([z('Feet').floorM, z('Feet').ceilingM]).toEqual([0, 121.9]);
    expect([z('Metres').floorM, z('Metres').ceilingM]).toEqual([0, 120]);
    expect([z('Level').floorM, z('Level').ceilingM]).toEqual([0, 3048]);
    expect(z('Odd').ceilingM).toBe(20000);
    expect(z('Zone 5')).toBeTruthy();
    expect(z('Local time').activeFrom).toBeNull();
    // Created by hand, a line needs a width too.
    const wire = await api(s.app, u)('POST', `/api/v2/organisations/${u.orgId}/airspace/zones`, { name: 'Wire', type: 'hazard_powerline', geometry: { kind: 'line', line: [HOME, destinationPoint(HOME, 0, 200)], bufferM: 0 } });
    expect(wire.statusCode).toBe(400);
  });

  it('writes every reason of a feed to the server log', async () => {
    const logged: { obj: any; msg?: string }[] = [];
    const features = [
      ...Array.from({ length: 105 }, (_, i) => ({ type: 'Feature', properties: { name: `Mast ${i + 1}` }, geometry: { type: 'Point', coordinates: [121.5 + i * 0.001, 25] } })),
      ...Array.from({ length: 5 }, (_, i) => ({ type: 'Feature', properties: { name: `Wrong way ${i + 1}`, radiusM: 50, floor: 100, ceiling: 50 }, geometry: { type: 'Point', coordinates: [121.6 + i * 0.001, 25] } })),
    ];
    const feed = new GeoJsonFeedProvider({
      id: 'many',
      name: 'Many reasons',
      url: 'https://feeds.example.org/zones.geojson',
      refreshMs: 3_600_000,
      log: { warn: (obj: unknown, msg?: string) => void logged.push({ obj, msg }) },
      fetchImpl: (async () => new Response(JSON.stringify({ type: 'FeatureCollection', features }), { status: 200 })) as typeof fetch,
    });
    await feed.refresh();
    const status = feed.status();
    expect(status.issues).toHaveLength(45);
    expect(status.issues).toContain('… and 66 more skipped');
    const entry = logged.find((l) => l.msg === 'airspace feed: features skipped or simplified')!;
    expect(entry.obj.skippedReasons).toHaveLength(105);
    expect(entry.obj.simplifications).toHaveLength(5);
    expect(entry.obj.skippedReasons[104]).toMatch(/^Mast 105: a Point needs its radius/);
  });

  it('reads lengths with units and types in any case, and says what it cannot use', async () => {
    const pt = (m: number) => [destinationPoint(HOME, 300, m).lon, destinationPoint(HOME, 300, m).lat];
    const point = (name: unknown, props: Record<string, unknown>, k: number) => ({ type: 'Feature', properties: { name, ...props }, geometry: { type: 'Point', coordinates: pt(30_000 + k * 3000) } });
    const res = await api(s.app, u)('POST', `/api/v2/organisations/${u.orgId}/airspace/zones/import`, {
      geojson: {
        type: 'FeatureCollection',
        features: [
          point('Feet radius', { radiusM: '300 ft', type: 'Prohibited' }, 0),
          point('Km radius', { radius: '1 km', type: 'CTR' }, 1),
          point('Odd type', { radiusM: 100, type: 'weird' }, 2),
          point('Underground', { radiusM: 100, floor: -5000, ceiling: -100 }, 3),
          point('Sky high', { radiusM: 100, ceiling: 1e9 }, 4),
          point('No such day', { radiusM: 100, activeFrom: '2026-02-30', activeTo: '2026-03-02T25:00:00Z' }, 5),
          point('Far zone', { radiusM: 100, activeFrom: '2026-03-01T10:00:00+15:00', activeTo: '9999-12-31T23:00:00-14:00' }, 7),
          point('No seconds', { radiusM: 100, activeTo: '2026-03-01T10:00Z' }, 8),
          point({ a: 1 }, { radiusM: 100 }, 6),
          { type: 'Feature', properties: { name: 'Road', bufferM: '100 m' }, geometry: { type: 'LineString', coordinates: [pt(60_000), pt(60_500)] } },
          { type: 'Feature', properties: { name: 'Vague road', bufferM: 'wide' }, geometry: { type: 'LineString', coordinates: [pt(62_000), pt(62_500)] } },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { imported: number; skipped: string[]; warnings: string[] };
    expect(body.skipped).toEqual(['Underground: lies below the ground (ceiling -100 m)', 'Vague road: bufferM "wide" is not a length (metres, or a text with m, km, ft, NM or mi)']);
    expect(body.warnings).toEqual([
      'Odd type: type "weird" is not known – restricted is used',
      'Sky high: ceiling 1000000000 m is above 20000 m – 20000 m is used',
      'No such day: activeFrom "2026-02-30" is not a day and time that exists – ignored',
      'No such day: activeTo "2026-03-02T25:00:00Z" is not a day and time that exists – ignored',
      'Far zone: activeFrom "2026-03-01T10:00:00+15:00" has a time zone beyond ±14:59 – ignored',
      'Far zone: activeTo "9999-12-31T23:00:00-14:00" is beyond the years 0000–9999 (UTC) – ignored',
      'No seconds: activeTo "2026-03-01T10:00Z" is not an ISO 8601 date, or a date and time (to the second) with its time zone – ignored',
      'Zone 9: name is not a text – ignored',
    ]);
    const zones = (await api(s.app, u)('GET', `/api/v2/organisations/${u.orgId}/airspace/zones`)).json() as {
      name: string;
      type: string;
      ceilingM: number;
      activeFrom: string | null;
      activeTo: string | null;
      geometry: { radiusM?: number; bufferM?: number };
    }[];
    const z = (name: string) => zones.find((x) => x.name === name)!;
    expect(z('Feet radius')).toMatchObject({ type: 'prohibited', geometry: { radiusM: 91.4 } });
    expect(z('Km radius')).toMatchObject({ type: 'controlled', geometry: { radiusM: 1000 } });
    expect(z('Road').geometry.bufferM).toBe(100);
    expect(z('Sky high').ceilingM).toBe(20000);
    // The times that are none are left out (the zone is kept, without them).
    for (const name of ['No such day', 'Far zone', 'No seconds']) expect(z(name), name).toMatchObject({ activeFrom: null, activeTo: null });
    expect(z('Zone 9')).toBeTruthy();
  });

  it('reads nautical miles and offsets of hours, and skips rings and heights that cover nothing', async () => {
    const at = (m: number) => destinationPoint(HOME, 120, m);
    const lonLat = (p: { lat: number; lon: number }) => [p.lon, p.lat];
    const a = at(90_000);
    const c = at(91_000);
    const b = { lat: (a.lat + c.lat) / 2, lon: (a.lon + c.lon) / 2 };
    // The 120th character is a family of four: one emoji of eleven code units.
    const long = `Airfield ${'x'.repeat(110)}👨‍👩‍👧‍👦 end`;
    const res = await api(s.app, u)('POST', `/api/v2/organisations/${u.orgId}/airspace/zones/import`, {
      geojson: {
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', properties: { name: 'Sea area', radius: '5 NM', activeFrom: '2026-06-01T08:00:00+08', activeTo: '2026-06-01T18:00:00+0800' }, geometry: { type: 'Point', coordinates: lonLat(at(80_000)) } },
          { type: 'Feature', properties: { name: 'Sliver', type: 'restricted' }, geometry: { type: 'Polygon', coordinates: [[lonLat(a), lonLat(b), lonLat(a)]] } },
          { type: 'Feature', properties: { name: 'Flat', type: 'restricted' }, geometry: { type: 'Polygon', coordinates: [[lonLat(a), lonLat(b), lonLat(c), lonLat(a)]] } },
          { type: 'Feature', properties: { name: 'Cellar', radiusM: 100, ceiling: -10 }, geometry: { type: 'Point', coordinates: lonLat(at(95_000)) } },
          { type: 'Feature', properties: { name: 'Doormat', radiusM: 100, floor: -20, ceiling: 0 }, geometry: { type: 'Point', coordinates: lonLat(at(96_000)) } },
          { type: 'Feature', properties: { name: long, radiusM: 100 }, geometry: { type: 'Point', coordinates: lonLat(at(97_000)) } },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { imported: number; skipped: string[]; warnings: string[] };
    expect(body.skipped).toEqual([
      'Sliver: polygon needs at least 3 points',
      'Flat: polygon encloses no area (its corners lie on one line)',
      'Cellar: lies below the ground (ceiling -10 m)',
      'Doormat: lies at or below the ground (ceiling 0 m)',
    ]);
    expect(body.warnings).toEqual([]);
    const zones = (await api(s.app, u)('GET', `/api/v2/organisations/${u.orgId}/airspace/zones`)).json() as { name: string; activeFrom: string | null; activeTo: string | null; geometry: { radiusM?: number } }[];
    expect(zones.find((z) => z.name === 'Sea area')).toMatchObject({ activeFrom: '2026-06-01T00:00:00.000Z', activeTo: '2026-06-01T10:00:00.000Z', geometry: { radiusM: 9260 } });
    // 120 characters as they are seen: no emoji (nor the family of four) is cut in two.
    const cut = zones.find((z) => z.name.startsWith('Airfield'))!.name;
    expect([...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(cut)]).toHaveLength(120);
    expect(cut.endsWith('x👨‍👩‍👧‍👦')).toBe(true);
    expect(long.startsWith(cut)).toBe(true);
  });

  it('takes altitudes given the wrong way round as the span between them, and refuses windows that end before they start', async () => {
    const at = (m: number) => [destinationPoint(HOME, 200, m).lon, destinationPoint(HOME, 200, m).lat];
    const res = await api(s.app, u)('POST', `/api/v2/organisations/${u.orgId}/airspace/zones/import`, {
      geojson: {
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', properties: { name: 'Upside down', radiusM: 100, floor: 120, ceiling: 60 }, geometry: { type: 'Point', coordinates: at(5000) } },
          { type: 'Feature', properties: { name: 'Backwards', radiusM: 100, activeFrom: '2026-06-02T10:00:00Z', activeTo: '2026-06-01T10:00:00Z' }, geometry: { type: 'Point', coordinates: at(6000) } },
          { type: 'Feature', properties: { name: 'Vague', radiusM: 100, activeFrom: 'next tuesday' }, geometry: { type: 'Point', coordinates: at(7000) } },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { imported: number; skipped: string[]; warnings: string[] };
    expect(body.imported).toBe(2);
    expect(body.skipped).toEqual(['Backwards: active from 2026-06-02T10:00:00.000Z is not before active to 2026-06-01T10:00:00.000Z']);
    expect(body.warnings).toEqual(['Upside down: floor 120 m is above the ceiling 60 m – the zone covers 60–120 m', 'Vague: activeFrom "next tuesday" is not an ISO 8601 date, or a date and time (to the second) with its time zone – ignored']);
    const zones = (await api(s.app, u)('GET', `/api/v2/organisations/${u.orgId}/airspace/zones`)).json() as { id: string; name: string; floorM: number; ceilingM: number }[];
    expect(zones.find((z) => z.name === 'Upside down')).toMatchObject({ floorM: 60, ceilingM: 120 });
    // Created or edited by hand: the window must start before it ends.
    const org = `/api/v2/organisations/${u.orgId}`;
    const zone = { name: 'Fair', type: 'temporary', geometry: { kind: 'circle', center: HOME, radiusM: 100 } };
    const inverted = await api(s.app, u)('POST', `${org}/airspace/zones`, { ...zone, activeFrom: '2026-06-02T10:00:00Z', activeTo: '2026-06-01T10:00:00Z' });
    expect(inverted.statusCode).toBe(400);
    expect(inverted.json().message).toBe('activeTo must be after activeFrom');
    const ok = (await api(s.app, u)('POST', `${org}/airspace/zones`, { ...zone, activeFrom: '2026-06-01T10:00:00Z', activeTo: '2026-06-02T10:00:00Z' })).json();
    expect((await api(s.app, u)('PATCH', `${org}/airspace/zones/${ok.id}`, { activeTo: '2026-05-31T10:00:00Z' })).statusCode).toBe(400);
    expect((await api(s.app, u)('PATCH', `${org}/airspace/zones/${ok.id}`, { activeTo: '2026-06-03T10:00:00Z' })).statusCode).toBe(200);
  });
});

describe('authorisations take effect when they are approved', () => {
  let s: TestServer;
  let owner: Session;
  let rival: Session;
  let droneId: string;
  const site = destinationPoint(HOME, 30, 8000);
  const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
  beforeAll(async () => {
    s = await startServer();
    owner = await signup(s.app, { name: 'Ada Operator' });
    rival = await signup(s.app, { name: 'Rex Rival', organisationName: 'Late Reserver' });
    droneId = (await api(s.app, owner)('POST', `/api/v2/organisations/${owner.orgId}/drones`, { name: 'Kite', model: 'X4' })).json().id;
  });
  afterAll(async () => {
    await s.close();
  });

  it('cannot be approved once their window has ended, and keep who approved them when cancelled', async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    // In controlled airspace: the requests wait for a decision.
    const centre = (km: number) => destinationPoint(site, 180, km * 1000);
    for (const km of [20, 24]) {
      expect((await api(s.app, owner)('POST', `${org}/airspace/zones`, { name: `CTR ${km}`, type: 'controlled', geometry: { kind: 'circle', center: centre(km), radiusM: 1000 }, floorM: 0, ceilingM: 150 })).statusCode).toBe(201);
    }
    const request = async (km: number) =>
      (await api(s.app, owner)('POST', `${org}/airspace/authorizations`, { geometry: { kind: 'cylinder', center: centre(km), radiusM: 200 }, maxAltM: 100, startAt: at(1), endAt: at(30) })).json();
    // Left pending until its window had passed.
    const late = await request(20);
    expect(late.status).toBe('pending');
    s.ctx.db.run('UPDATE authorizations SET start_at = ?, end_at = ? WHERE id = ?', at(-90), at(-30), late.id);
    const refused = await api(s.app, owner)('POST', `${org}/airspace/authorizations/${late.id}/decision`, { decision: 'approve' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toBe('The requested window has ended – the request can only be rejected');
    expect((await api(s.app, owner)('POST', `${org}/airspace/authorizations/${late.id}/decision`, { decision: 'reject' })).json().status).toBe('rejected');
    // Approved, then cancelled: both are kept, each with who and when.
    const kept = await request(24);
    const approved = (await api(s.app, owner)('POST', `${org}/airspace/authorizations/${kept.id}/decision`, { decision: 'approve', reason: 'Fine by me' })).json();
    expect(approved).toMatchObject({ status: 'approved', decidedBy: owner.userId, deciderName: 'Ada Operator', decisionReason: 'Fine by me', cancelledAt: null });
    const cancelled = (await api(s.app, owner)('POST', `${org}/airspace/authorizations/${kept.id}/cancel`)).json();
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      decidedBy: owner.userId,
      deciderName: 'Ada Operator',
      decidedAt: approved.decidedAt,
      decisionReason: 'Fine by me',
      approvedAt: approved.approvedAt,
      cancelledBy: owner.userId,
      cancellerName: 'Ada Operator',
      cancelledAt: expect.any(String),
    });
  });

  it('cannot be requested for a window that has already begun', async () => {
    const body = (startMin: number) => ({ geometry: { kind: 'cylinder', center: destinationPoint(site, 0, 3000), radiusM: 300 }, maxAltM: 100, startAt: at(startMin), endAt: at(60) });
    const late = await api(s.app, rival)('POST', `/api/v2/organisations/${rival.orgId}/airspace/authorizations`, body(-180));
    expect(late.statusCode).toBe(400);
    expect(late.json().message).toMatch(/startAt is in the past/);
    // A form filled in a minute ago is fine.
    expect((await api(s.app, rival)('POST', `/api/v2/organisations/${rival.orgId}/airspace/authorizations`, body(-1))).json().status).toBe('approved');
    expect(effectiveStart('2026-06-01T08:00:00.000Z', '2026-06-01T09:30:00.000Z')).toBe(Date.parse('2026-06-01T09:30:00.000Z'));
    expect(effectiveStart('2026-06-01T08:00:00.000Z', '2026-06-01T07:00:00.000Z')).toBe(Date.parse('2026-06-01T08:00:00.000Z'));
    expect(effectiveStart('2026-06-01T08:00:00.000Z', null)).toBe(Date.parse('2026-06-01T08:00:00.000Z'));
  });

  it('cover – or reserve – the airspace from the moment they were approved, not before', async () => {
    const call = api(s.app, owner);
    const org = `/api/v2/organisations/${owner.orgId}`;
    expect((await call('POST', `${org}/airspace/zones`, { name: 'CTR Kite', type: 'controlled', geometry: { kind: 'circle', center: site, radiusM: 200 }, floorM: 0, ceilingM: 150 })).statusCode).toBe(201);
    // A flight through it two hours ago, uploaded now (absolute times).
    const flownAt = Date.now() - 2 * 3_600_000;
    // Take-off 400 m west of the zone, climb to 50 m, fly east through it.
    const csv = ['time,latitude,longitude,altitude_rel', ...Array.from({ length: 66 }, (_, i) => {
      const p = destinationPoint(destinationPoint(site, 270, 400), 90, Math.max(0, i - 5) * 13);
      return `${new Date(flownAt + i * 1000).toISOString()},${p.lat.toFixed(7)},${p.lon.toFixed(7)},${Math.min(50, i * 10)}`;
    })].join('\n');
    const mp = multipart({ droneId }, [{ field: 'file', filename: 'past.csv', content: Buffer.from(csv) }]);
    const up = await s.app.inject({ method: 'POST', url: `${org}/flights/upload`, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, 'content-type': mp.contentType }, payload: mp.body });
    expect(up.statusCode).toBe(201);
    const flightId = up.json().id as string;
    const types = () => runCompliance(s.ctx.db, flightId)!.violations.map((v) => v.type).sort();
    expect(types()).toEqual(['zone']);
    // Approved only now (a window back to three hours ago – e.g. written straight into the data, or
    // a request decided late): neither the operator's authorisation nor the other operator's
    // reservation reaches back to the flight.
    const insert = (orgId: string, ref: string, approvedMinAgo: number) =>
      s.ctx.db.run(
        `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, decision_reason, decided_at, approved_at, is_public, created_at)
         VALUES (?, ?, ?, ?, 120, ?, ?, 'approved', '[]', 'test', ?, ?, 1, ?)`,
        `00000000-0000-4000-8000-${ref.padStart(12, '0')}`,
        orgId,
        `ATH-${ref}`,
        JSON.stringify({ kind: 'cylinder', center: site, radiusM: 500 }),
        at(-180),
        at(60),
        at(-approvedMinAgo),
        at(-approvedMinAgo),
        at(-approvedMinAgo),
      );
    insert(owner.orgId, '1', 0);
    insert(rival.orgId, '2', 0);
    expect(types()).toEqual(['zone']);
    // Approved before the flight: they count.
    s.ctx.db.run('UPDATE authorizations SET approved_at = ? WHERE reference IN (?, ?)', at(-170), 'ATH-1', 'ATH-2');
    const r = runCompliance(s.ctx.db, flightId)!;
    expect(r.violations.map((v) => v.type)).toEqual(['reservation']);
    expect(r.violations[0]!.message).toBe('Entered airspace reserved by Late Reserver (ATH-2)');
    // Cancelled after the flight: what was in effect while it flew still counts.
    for (const [who, ref] of [[owner, 'ATH-1'], [rival, 'ATH-2']] as const) {
      const id = s.ctx.db.get<{ id: string }>('SELECT id FROM authorizations WHERE reference = ?', ref)!.id;
      expect((await api(s.app, who)('POST', `/api/v2/organisations/${who.orgId}/airspace/authorizations/${id}/cancel`)).statusCode).toBe(200);
    }
    expect(runCompliance(s.ctx.db, flightId)!.violations.map((v) => v.type)).toEqual(['reservation']);
    // Cancelled ten seconds into the flight – before it reached the controlled zone, while it was
    // already inside the (larger) reservation: the zone is no longer covered, the reservation was.
    s.ctx.db.run('UPDATE authorizations SET cancelled_at = ? WHERE reference IN (?, ?)', new Date(flownAt + 10_000).toISOString(), 'ATH-1', 'ATH-2');
    expect(types()).toEqual(['reservation', 'zone']);
    // Cancelled before the flight: neither counts.
    s.ctx.db.run('UPDATE authorizations SET cancelled_at = ? WHERE reference IN (?, ?)', new Date(flownAt - 60_000).toISOString(), 'ATH-1', 'ATH-2');
    expect(types()).toEqual(['zone']);
  });

  it('keep the server answering while a long flight is checked against a heavy zone', async () => {
    const org = `/api/v2/organisations/${owner.orgId}`;
    // A danger area along a wire zigzagging 5000 times across 600 m (every edge near every
    // point), an authorisation over it (so every point is checked), and a two-hour log at 5 Hz
    // circling inside it.
    const centre = destinationPoint(site, 90, 20_000);
    const corner = destinationPoint(destinationPoint(centre, 270, 300), 180, 300);
    const wire = Array.from({ length: 5000 }, (_, i) => destinationPoint(destinationPoint(corner, 90, (i % 2) * 600), 0, (i / 5000) * 600));
    expect((await api(s.app, owner)('POST', `${org}/airspace/zones`, { name: 'Zigzag wire', type: 'danger', geometry: { kind: 'line', line: wire, bufferM: 200 } })).statusCode).toBe(201);
    const flownAt = Date.now() - 2.5 * 3_600_000;
    s.ctx.db.run(
      `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, decision_reason, decided_at, approved_at, is_public, created_at)
       VALUES ('00000000-0000-4000-8000-000000000077', ?, 'ATH-77', ?, 120, ?, ?, 'approved', '[]', 'test', ?, ?, 1, ?)`,
      owner.orgId,
      JSON.stringify({ kind: 'cylinder', center: centre, radiusM: 2000 }),
      new Date(flownAt - 60_000).toISOString(),
      at(60),
      new Date(flownAt - 60_000).toISOString(),
      new Date(flownAt - 60_000).toISOString(),
      new Date(flownAt - 60_000).toISOString(),
    );
    const rows = ['time,latitude,longitude,altitude_rel'];
    for (let i = 0; i < 2 * 3600 * 5; i++) {
      // 10 m/s around a circle of 150 m: consecutive samples 2 m apart.
      const p = destinationPoint(centre, ((i * 2) / (2 * Math.PI * 150)) * 360, 150);
      rows.push(`${new Date(flownAt + i * 200).toISOString()},${p.lat.toFixed(7)},${p.lon.toFixed(7)},${i < 10 ? i * 5 : 50}`);
    }
    // A drone of its own: the log is not taken for one of the flights of the other tests.
    const heavy = (await api(s.app, owner)('POST', `${org}/drones`, { name: 'Heavy', model: 'X4' })).json().id as string;
    const mp = multipart({ droneId: heavy }, [{ field: 'file', filename: 'long.csv', content: Buffer.from(rows.join('\n')) }]);
    // The server is asked how it is every 20 ms while the log is processed: the time from one
    // question to the next answer shows how long it could not answer.
    let worst = 0;
    let polling = true;
    const poll = (async () => {
      let last = performance.now();
      while (polling) {
        await new Promise((r) => setTimeout(r, 20));
        await s.app.inject({ method: 'GET', url: '/healthz' });
        const now = performance.now();
        worst = Math.max(worst, now - last - 20);
        last = now;
      }
    })();
    const started = performance.now();
    const up = await s.app.inject({ method: 'POST', url: `${org}/flights/upload`, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, 'content-type': mp.contentType }, payload: mp.body });
    const took = performance.now() - started;
    polling = false;
    await poll;
    expect(up.statusCode).toBe(201);
    expect(up.json().compliance).toEqual({ compliant: true, violations: [] });
    // However long the check took, the server kept answering.
    expect(worst, `upload took ${Math.round(took)} ms`).toBeLessThan(400);
    expect(took).toBeGreaterThan(0);
  }, 180_000);

  it('constrain a flight to the authorised volume only while they are in effect', async () => {
    // A flight outside any zone while its authorisation was still pending, uploaded after the approval.
    const call = api(s.app, owner);
    const org = `/api/v2/organisations/${owner.orgId}`;
    const far = destinationPoint(site, 180, 6000);
    const flownAt = Date.now() - 3_600_000;
    const csv = ['time,latitude,longitude,altitude_rel', ...Array.from({ length: 66 }, (_, i) => {
      const p = destinationPoint(far, 90, Math.max(0, i - 5) * 20);
      return `${new Date(flownAt + i * 1000).toISOString()},${p.lat.toFixed(7)},${p.lon.toFixed(7)},${Math.min(50, i * 10)}`;
    })].join('\n');
    s.ctx.db.run(
      `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, decision_reason, decided_at, approved_at, is_public, created_at)
       VALUES ('00000000-0000-4000-8000-000000000009', ?, 'ATH-9', ?, 120, ?, ?, 'approved', '[]', 'test', ?, ?, 1, ?)`,
      owner.orgId,
      JSON.stringify({ kind: 'cylinder', center: far, radiusM: 50 }),
      at(-120),
      at(60),
      at(0),
      at(0),
      at(-120),
    );
    const mp = multipart({ droneId }, [{ field: 'file', filename: 'pending.csv', content: Buffer.from(csv) }]);
    const up = await s.app.inject({ method: 'POST', url: `${org}/flights/upload`, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, 'content-type': mp.contentType }, payload: mp.body });
    expect(up.statusCode).toBe(201);
    expect(runCompliance(s.ctx.db, up.json().id)!.violations).toEqual([]);
    // Approved before the flight, the same track leaves the volume.
    s.ctx.db.run("UPDATE authorizations SET approved_at = ? WHERE reference = 'ATH-9'", at(-110));
    expect(runCompliance(s.ctx.db, up.json().id)!.violations.map((v) => v.type)).toEqual(['authorization']);
    // Hovering inside while it is in effect, flying off once it has ended: in order.
    const hoverAt = Date.now() - 1_800_000;
    const hover = ['time,latitude,longitude,altitude_rel', ...Array.from({ length: 70 }, (_, i) => {
      const p = i < 45 ? far : destinationPoint(far, 90, (i - 44) * 20);
      return `${new Date(hoverAt + i * 1000).toISOString()},${p.lat.toFixed(7)},${p.lon.toFixed(7)},${Math.min(40, i * 10)}`;
    })].join('\n');
    s.ctx.db.run("UPDATE authorizations SET approved_at = ?, end_at = ? WHERE reference = 'ATH-9'", new Date(hoverAt - 60_000).toISOString(), new Date(hoverAt + 40_000).toISOString());
    const mp2 = multipart({ droneId }, [{ field: 'file', filename: 'hover.csv', content: Buffer.from(hover) }]);
    const hovered = await s.app.inject({ method: 'POST', url: `${org}/flights/upload`, headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, 'content-type': mp2.contentType }, payload: mp2.body });
    expect(hovered.statusCode).toBe(201);
    expect(runCompliance(s.ctx.db, hovered.json().id)!.violations).toEqual([]);
    // Still in effect when it flew off: outside the volume.
    s.ctx.db.run("UPDATE authorizations SET end_at = ? WHERE reference = 'ATH-9'", at(60));
    expect(runCompliance(s.ctx.db, hovered.json().id)!.violations.map((v) => v.type)).toEqual(['authorization']);
    void call;
  });
});

describe('thousands of airspace zones', () => {
  let s: TestServer;
  let u: Session;
  // A feed of 5000 polygons of 100 vertices over 70 km × 70 km.
  const corner = destinationPoint(destinationPoint(HOME, 180, 35_000), 270, 35_000);
  const features = Array.from({ length: 5000 }, (_, k) => {
    const c = destinationPoint(destinationPoint(corner, 0, Math.floor(k / 71) * 1000), 90, (k % 71) * 1000);
    const ring = Array.from({ length: 100 }, (_, j) => destinationPoint(c, (j * 360) / 100, 150)).map((p) => [p.lon, p.lat]);
    return { type: 'Feature', id: `Z${k}`, properties: { name: `Zone ${k}`, type: 'restricted', floor: 0, ceiling: 300 }, geometry: { type: 'Polygon', coordinates: [[...ring, ring[0]]] } };
  });
  const feedUrl = 'https://feeds.example.org/many.geojson';
  beforeAll(async () => {
    const body = JSON.stringify({ type: 'FeatureCollection', features });
    s = await startServer({
      fetchImpl: (async () => new Response(body, { status: 200 })) as typeof fetch,
      config: { airspaceFeeds: [{ id: 'many', name: 'Many zones', url: feedUrl, refreshMinutes: 60 }] },
    });
    u = await signup(s.app, { name: 'Zed Zones' });
    await waitFor(async () => (await api(s.app, u)('GET', '/api/v2/airspace/providers')).json().find((p: { id: string; zoneCount: number }) => p.id === 'many' && p.zoneCount === 5000), 30_000);
  }, 60_000);
  afterAll(async () => {
    await s.close();
  });

  it('checks missions, volumes and flying drones against the zones near them only', async () => {
    const call = api(s.app, u);
    const org = `/api/v2/organisations/${u.orgId}`;
    // A mission of 20 waypoints between the zones (a restricted one on its way).
    const start = destinationPoint(destinationPoint(corner, 0, 2000), 90, 500);
    const items = [{ type: 'takeoff', alt: 40 }, ...Array.from({ length: 20 }, (_, i) => ({ type: 'waypoint', ...destinationPoint(start, 90, i * 300), alt: 40 })), { type: 'rtl' }];
    const mission = (await call('POST', `${org}/missions`, { name: 'Through the zones', plan: { home: { ...start, alt: 0 }, items, rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 40 } })).json();
    let t0 = performance.now();
    const check = (await call('POST', `${org}/missions/${mission.id}/airspace-check`, {})).json();
    const missionMs = performance.now() - t0;
    expect(check.verdict).toBe('blocked');
    expect(missionMs).toBeLessThan(500);
    t0 = performance.now();
    const volume = await call('POST', `${org}/airspace/check`, { geometry: { kind: 'cylinder', center: start, radiusM: 300 }, maxAltM: 60, startAt: new Date(Date.now() + 60_000).toISOString(), endAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(volume.statusCode).toBe(200);
    expect(performance.now() - t0).toBeLessThan(500);
    // The live monitor, for a drone among the zones.
    const inside = destinationPoint(corner, 0, 0);
    t0 = performance.now();
    const found = await s.ctx.utm.detectWhenReady(u.orgId, 'drone', 'Kite', { lat: inside.lat, lon: inside.lon, altRel: 40, altMsl: 50, inAir: true } as never);
    expect(performance.now() - t0).toBeLessThan(50);
    expect(found.map((d) => d.code)).toContain('zone_infringement');
  });
});

describe('members, roles and preferences', () => {
  let s: TestServer;
  let owner: Session;
  let admin: Session;
  beforeAll(async () => {
    s = await startServer();
    owner = await signup(s.app, { name: 'Olga Owner' });
    admin = await signup(s.app, { name: 'Adam Admin' });
    await addMember(s.app, owner, admin, 'admin');
  });
  afterAll(async () => {
    await s.close();
  });

  it('lets an administrator manage members up to their own role – the owner is out of reach', async () => {
    expect(grantableRoles('owner')).toEqual(['owner', 'admin', 'manager', 'pilot', 'viewer']);
    expect(grantableRoles('admin')).toEqual(['admin', 'manager', 'pilot', 'viewer']);
    expect(grantableRoles('pilot')).toEqual([]);
    expect([canManageMember('admin', 'owner'), canManageMember('admin', 'admin'), canManageMember('owner', 'owner'), canManageMember('manager', 'viewer')]).toEqual([false, true, true, false]);
    const call = api(s.app, admin);
    const org = `/api/v2/organisations/${owner.orgId}`;
    expect((await call('PATCH', `${org}/members/${owner.userId}`, { pilotLicense: 'X-1' })).statusCode).toBe(403);
    expect((await call('DELETE', `${org}/members/${owner.userId}`)).statusCode).toBe(403);
    expect((await call('POST', `${org}/members`, { email: 'new-owner@example.com', role: 'owner' })).statusCode).toBe(403);
  });

  it('keeps the dashboard layout in its shape', async () => {
    const call = api(s.app, admin);
    const url = `/api/v2/organisations/${owner.orgId}/preferences/dashboard`;
    for (const value of [{ widgets: 5 }, { widgets: [1, 2] }, ['kpis'], 'kpis', { widgets: ['kpis', 'kpis'] }, { widgets: ['<img src=x>'] }, { widgets: ['kpis', 'weather'] }]) {
      expect((await call('PUT', url, { value })).statusCode, JSON.stringify(value)).toBe(400);
    }
    expect((await call('PUT', url, { value: { widgets: ['kpis', 'recent'] } })).statusCode).toBe(200);
    // Every widget hidden is a layout too.
    expect((await call('PUT', url, { value: { widgets: [] } })).statusCode).toBe(200);
    expect((await call('PUT', url, { value: null })).statusCode).toBe(200);
    // Other preferences keep any value.
    expect((await call('PUT', `/api/v2/organisations/${owner.orgId}/preferences/theme`, { value: { any: ['thing'] } })).statusCode).toBe(200);
  });
});

describe('addresses', () => {
  it('answers an address naming what cannot exist (an id that is no id) with "not found"', async () => {
    const s = await startServer();
    try {
      const u = await signup(s.app, { name: 'Nora Nowhere' });
      for (const url of [`/api/v2/organisations/${u.orgId}/flights/not-a-uuid`, `/api/v2/organisations/${u.orgId}/drones/123`, '/api/v2/organisations/nope/missions']) {
        const res = await api(s.app, u)('GET', url);
        expect(res.statusCode, url).toBe(404);
        expect(res.json()).toEqual({ error: 'not_found', message: 'Not found' });
      }
      // A body that is not right still says what is wrong with it.
      const bad = await api(s.app, u)('POST', `/api/v2/organisations/${u.orgId}/drones`, { model: 'X4' });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error).toBe('validation_error');
    } finally {
      await s.close();
    }
  });
});

describe('what an organisation keeps', () => {
  let s: TestServer;
  let u: Session;
  beforeAll(async () => {
    s = await startServer();
    u = await signup(s.app, { name: 'Keeper' });
  });
  afterAll(async () => {
    await s.close();
  });
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)).toISOString();

  it('at most 1000 missions – more are refused, saying so; the list has every one, newest first', async () => {
    const call = api(s.app, u);
    const org = `/api/v2/organisations/${u.orgId}`;
    const plan = { home: { ...HOME, alt: 0 }, items: [{ id: 't', type: 'takeoff', alt: 40 }], rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 40 };
    s.ctx.db.tx(() => {
      for (let i = 0; i < 999; i++) {
        s.ctx.db.run(
          'INSERT INTO missions (id, org_id, name, description, plan, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          crypto.randomUUID(),
          u.orgId,
          `M${i}`,
          '',
          JSON.stringify(plan),
          u.userId,
          at(i),
          at(i),
        );
      }
    });
    const thousandth = await call('POST', `${org}/missions`, { name: 'The thousandth', plan });
    expect(thousandth.statusCode).toBe(201);
    const message = 'An organisation can have at most 1000 missions – delete some first';
    for (const [url, body] of [
      [`${org}/missions`, { name: 'One more', plan }],
      [`${org}/missions/import`, { name: 'Imported', format: 'waypoints', content: 'QGC WPL 110\n0\t1\t0\t16\t0\t0\t0\t0\t25.07\t121.53\t10\t1\n' }],
      [`${org}/missions/${thousandth.json().id}/duplicate`, undefined],
    ] as const) {
      const refused = await call('POST', url, body);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().message).toBe(message);
    }
    // Read and written a few at a time: all of them, newest first.
    const list = (await call('GET', `${org}/missions`)).json();
    expect(list).toHaveLength(1000);
    expect(list.slice(0, 3).map((m: { name: string }) => m.name)).toEqual(['The thousandth', 'M998', 'M997']);
    expect(list.at(-1).name).toBe('M0');
    expect(list[1].stats.waypointCount).toBe(0);
  });

  it('each mission listed as it reads by itself – its plan written as stored, its statistics kept (and worked out again once the plan changes)', async () => {
    const other = await signup(s.app, { name: 'Lia List' });
    const call = api(s.app, other);
    const org = `/api/v2/organisations/${other.orgId}`;
    const plan = (n: number) => ({
      home: { ...HOME, alt: 0 },
      items: [{ id: 't', type: 'takeoff', alt: 40 }, ...Array.from({ length: n }, (_, i) => ({ id: `w${i}`, type: 'waypoint', ...destinationPoint(HOME, 90, 100 * (i + 1)), alt: 50 }))],
      rallyPoints: [],
      geofence: null,
      defaultSpeed: 8,
      defaultAlt: 40,
    });
    const a = (await call('POST', `${org}/missions`, { name: 'Ünïcode ✈ \u{1F681} one', description: 'With "quotes"\nand lines', plan: plan(3) })).json();
    const b = (await call('POST', `${org}/missions`, { name: 'Plain', plan: plan(50) })).json();
    const c = (await call('POST', `${org}/missions`, { name: 'Broken', plan: plan(1) })).json();
    // A plan of many pieces (read and written a piece at a time), with characters of every width.
    const long = plan(1500);
    long.items.forEach((it, i) => (it.id = `wé✈\u{1F681}${i}`));
    const d = (await call('POST', `${org}/missions`, { name: 'Long', plan: long })).json();
    const storedLength = s.ctx.db.get<{ n: number }>('SELECT length(plan) AS n FROM missions WHERE id = ?', d.id)!.n;
    expect(storedLength).toBeGreaterThan(4 * ROW_PIECE_CHARS);
    // Terrain stored with one; a stored plan that is not JSON (as a damaged row would be) with another.
    s.ctx.db.run('UPDATE missions SET terrain = ? WHERE id = ?', JSON.stringify({ minM: 1.5, maxM: 2 }), a.id);
    s.ctx.db.run('UPDATE missions SET plan = ? WHERE id = ?', '{not json', c.id);
    // Listed newest first: each changed a second after the one before (created in the same
    // millisecond, two would be listed in the order of their ids).
    [a, b, c, d].forEach((m, i) => s.ctx.db.run('UPDATE missions SET updated_at = ? WHERE id = ?', new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), m.id));
    const statsOf = (id: string) => s.ctx.db.get<{ stats: string }>('SELECT stats FROM mission_stats WHERE mission_id = ?', id)?.stats ?? null;
    // Listed twice: the statistics worked out the first time, kept the second.
    for (let k = 0; k < 2; k++) {
      const list = (await call('GET', `${org}/missions`)).json();
      expect(list.map((m: { name: string }) => m.name)).toEqual(['Long', 'Broken', 'Plain', 'Ünïcode ✈ \u{1F681} one']);
      for (const m of list) expect(m, m.name).toEqual((await call('GET', `${org}/missions/${m.id}`)).json());
      expect(statsOf(b.id)).not.toBeNull();
      expect(list[0].plan.items[1500].id).toBe('wé✈\u{1F681}1500');
    }
    // The plan changed: its statistics are worked out again.
    expect((await call('PUT', `${org}/missions/${b.id}`, { plan: plan(7) })).statusCode).toBe(200);
    expect(statsOf(b.id)).toBeNull();
    const listed = (await call('GET', `${org}/missions`)).json().find((m: { id: string }) => m.id === b.id);
    expect(listed).toEqual((await call('GET', `${org}/missions/${b.id}`)).json());
    expect(listed.stats.waypointCount).toBe(7);
    // The first listing after the plan changed (its pieces cut from the text written then): a
    // character beyond the 16-bit range right at a piece's end – its first half the last of the piece.
    const edge = plan(400);
    edge.items[300]!.id = 'e\u{1F681}';
    const at = JSON.stringify(edge).indexOf('\u{1F681}');
    expect(at).toBeLessThan(ROW_PIECE_CHARS - 1);
    edge.items[300]!.id = `${'x'.repeat(ROW_PIECE_CHARS - 1 - at)}e\u{1F681}`;
    expect(JSON.stringify(edge).indexOf('\u{1F681}')).toBe(ROW_PIECE_CHARS - 1);
    s.ctx.db.run('UPDATE missions SET plan = ? WHERE id = ?', JSON.stringify(edge), b.id);
    expect(statsOf(b.id)).toBeNull();
    for (let k = 0; k < 2; k++) {
      const res = await call('GET', `${org}/missions`);
      expect(res.body).not.toContain('\uFFFD');
      const again = res.json().find((m: { id: string }) => m.id === b.id);
      expect(again.plan.items[300].id.endsWith('e\u{1F681}')).toBe(true);
      expect(again).toEqual((await call('GET', `${org}/missions/${b.id}`)).json());
    }
  });

  it('at most 2000 airspace zones – a zone or an import beyond is refused, saying how many there are', async () => {
    const call = api(s.app, u);
    const org = `/api/v2/organisations/${u.orgId}`;
    s.ctx.db.tx(() => {
      for (let i = 0; i < 1999; i++) {
        s.ctx.db.run(
          `INSERT INTO airspace_zones (id, org_id, name, type, geometry, floor_m, ceiling_m, source, notes, created_at) VALUES (?, ?, ?, 'restricted', ?, 0, 120, 'manual', '', ?)`,
          crypto.randomUUID(),
          u.orgId,
          `Z${i}`,
          JSON.stringify({ kind: 'circle', center: destinationPoint(HOME, 0, 300 * i), radiusM: 50 }),
          at(i),
        );
      }
    });
    s.ctx.airspace.invalidate(u.orgId);
    const zone = { name: 'The last', type: 'restricted', geometry: { kind: 'circle', center: HOME, radiusM: 100 } };
    const last = await call('POST', `${org}/airspace/zones`, zone);
    expect(last.statusCode).toBe(201);
    const message = 'An organisation can have at most 2000 airspace zones (this one has 2000) – delete some first';
    const more = await call('POST', `${org}/airspace/zones`, { ...zone, name: 'One more' });
    expect(more.statusCode).toBe(409);
    expect(more.json().message).toBe(message);
    const geojson = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { name: 'Imported' }, geometry: { type: 'Point', coordinates: [HOME.lon, HOME.lat] } }] };
    const imported = await call('POST', `${org}/airspace/zones/import`, { geojson });
    expect(imported.statusCode).toBe(409);
    expect(imported.json().message).toBe(message);
    expect((await call('GET', `${org}/airspace/zones`)).json()).toHaveLength(2000);
    // One deleted: one fits again.
    expect((await call('DELETE', `${org}/airspace/zones/${last.json().id}`)).statusCode).toBe(200);
    expect((await call('POST', `${org}/airspace/zones/import`, { geojson })).statusCode).toBe(201);
  });
});
