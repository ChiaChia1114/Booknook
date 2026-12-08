/**
 * The public drone safety map: the approved public reservations of a window – of an area when asked
 * – found in the R*Tree of them (migration 28), at most so many at once; what an anonymous request
 * costs is bounded by what it shows, however many reservations there are.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { destinationPoint, normalizeLon, type AuthGeometry, type LatLon } from '@athena-sky/shared';
import { authBox, storedAuthBox } from '../src/airspace/auth-box';
import { MAP_MAX_POINTS, MAP_MAX_RESERVATIONS, publicReservationJson } from '../src/airspace/public-map';
import { publicReservationDto } from '../src/airspace/airspace-service';
import { api, blockedWhile, signup, startServer, undoMigration28, undoMigration35, type TestServer } from './helpers';

let s: TestServer;
beforeAll(async () => {
  s = await startServer();
});
afterAll(async () => {
  await s.close();
});

const iso = (ms: number) => new Date(ms).toISOString();
/** A request from an address of its own (each address may ask 60 times a minute). */
let address = 0;
const ask = (t: TestServer, query: string) => {
  address++;
  return t.app.inject({ method: 'GET', url: `/api/v2/public/safety-map${query}`, remoteAddress: `10.9.${(address >> 8) & 255}.${address & 255}` });
};
const q = (from: number, to: number, bbox?: number[]) => `?from=${encodeURIComponent(iso(from))}&to=${encodeURIComponent(iso(to))}${bbox ? `&bbox=${bbox.join(',')}` : ''}`;

let seed = 7;
const random = () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};

/** Stores an authorisation as the API does (its box with it) – or with no box (`box: false`, as stored before migration 28). */
function store(t: TestServer, orgId: string, a: { ref: string; geometry: AuthGeometry | string; start: number; end: number; status?: string; isPublic?: boolean; box?: boolean }): void {
  const geometry = typeof a.geometry === 'string' ? a.geometry : JSON.stringify(a.geometry);
  const box = a.box === false || typeof a.geometry === 'string' ? null : authBox(a.geometry);
  t.ctx.db.run(
    `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, is_public, created_at, points, min_lat, max_lat, min_lon, max_lon)
     VALUES (?, ?, ?, ?, 100, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?)`,
    crypto.randomUUID(),
    orgId,
    a.ref,
    geometry,
    iso(a.start),
    iso(a.end),
    a.status ?? 'approved',
    a.isPublic === false ? 0 : 1,
    iso(a.start),
    typeof a.geometry === 'string' || a.geometry.kind === 'cylinder' ? 1 : a.geometry.line.length,
    box?.minLat ?? null,
    box?.maxLat ?? null,
    box?.minLon ?? null,
    box?.maxLon ?? null,
  );
}

/**
 * The box the releases before migration 31 kept with a volume (a710ea5 airspace/auth-box.ts): its
 * points' longitudes as they are, every longitude only where the margin went past ±180°.
 */
function earlierBox(g: AuthGeometry): { minLat: number; maxLat: number; minLon: number; maxLon: number } {
  const points = g.kind === 'cylinder' ? [g.center] : g.line;
  const r = g.kind === 'cylinder' ? g.radiusM : g.widthM / 2;
  const dLat = r / 110_000;
  const minLat = Math.max(-90, Math.min(...points.map((p) => p.lat)) - dLat);
  const maxLat = Math.min(90, Math.max(...points.map((p) => p.lat)) + dLat);
  const cos = Math.cos((Math.max(Math.abs(minLat), Math.abs(maxLat)) * Math.PI) / 180);
  const dLon = cos > 0.01 ? r / (111_000 * cos) : Infinity;
  const minLon = Math.min(...points.map((p) => p.lon)) - dLon;
  const maxLon = Math.max(...points.map((p) => p.lon)) + dLon;
  return minLon >= -180 && maxLon <= 180 ? { minLat, maxLat, minLon, maxLon } : { minLat, maxLat, minLon: -180, maxLon: 180 };
}

/**
 * The box the releases with migrations 31 and 32 kept with a volume (4d310f0 airspace/auth-box.ts):
 * a corridor's points each the short way round from its first.
 */
function boxFromFirst(g: AuthGeometry): { minLat: number; maxLat: number; minLon: number; maxLon: number } {
  const points = g.kind === 'cylinder' ? [g.center] : g.line.map((p) => ({ lat: p.lat, lon: g.line[0]!.lon + normalizeLon(p.lon - g.line[0]!.lon) }));
  const r = g.kind === 'cylinder' ? g.radiusM : g.widthM / 2;
  const dLat = r / 110_000;
  const minLat = Math.max(-90, Math.min(...points.map((p) => p.lat)) - dLat);
  const maxLat = Math.min(90, Math.max(...points.map((p) => p.lat)) + dLat);
  const cos = Math.cos((Math.max(Math.abs(minLat), Math.abs(maxLat)) * Math.PI) / 180);
  const dLon = cos > 0.01 ? r / (111_000 * cos) : Infinity;
  const minLon = Math.min(...points.map((p) => p.lon)) - dLon;
  const maxLon = Math.max(...points.map((p) => p.lon)) + dLon;
  if (!(maxLon - minLon < 360)) return { minLat, maxLat, minLon: -180, maxLon: 180 };
  const west = minLon >= -180 && minLon < 180 ? minLon : normalizeLon(minLon);
  return { minLat, maxLat, minLon: west, maxLon: maxLon + (west - minLon) };
}

describe('the box of a volume', () => {
  it('is never smaller than the volume – near the poles and across the antimeridian too', () => {
    // Its longitudes – its east past 180° for one across the antimeridian – a whole turn either way too.
    const inside = (b: ReturnType<typeof authBox>, p: LatLon) => {
      const lonIn = [-360, 0, 360].some((k) => p.lon + k >= b.minLon - 1e-9 && p.lon + k <= b.maxLon + 1e-9);
      return p.lat >= b.minLat - 1e-9 && p.lat <= b.maxLat + 1e-9 && lonIn;
    };
    let wrapped = 0;
    for (let k = 0; k < 3000; k++) {
      const lat = k % 10 === 0 ? (random() < 0.5 ? -1 : 1) * (85 + random() * 5) : random() * 170 - 85;
      const lon = k % 7 === 0 ? (random() < 0.5 ? -1 : 1) * (179 + random()) : random() * 360 - 180;
      const center = { lat, lon };
      const g: AuthGeometry =
        k % 2 === 0
          ? { kind: 'cylinder', center, radiusM: 10 + random() * 49_990 }
          : { kind: 'corridor', line: Array.from({ length: 2 + Math.floor(random() * 4) }, (_, i) => (i === 0 ? center : destinationPoint(center, random() * 360, random() * 30_000))), widthM: 10 + random() * 9990 };
      const b = authBox(g);
      expect(b.minLat).toBeGreaterThanOrEqual(-90);
      expect(b.maxLat).toBeLessThanOrEqual(90);
      expect(b.minLon).toBeGreaterThanOrEqual(-180);
      expect(b.minLon).toBeLessThan(180);
      expect(b.maxLon).toBeGreaterThanOrEqual(b.minLon);
      // Every longitude (-180° to 180°), or less than a turn.
      if (b.maxLon - b.minLon >= 360) expect([b.minLon, b.maxLon]).toEqual([-180, 180]);
      else if (b.maxLon > 180) wrapped++;
      const r = g.kind === 'cylinder' ? g.radiusM : g.widthM / 2;
      // Its edge: every way from every point of its line (a corridor's sides and round ends).
      for (const p of g.kind === 'cylinder' ? [g.center] : g.line) {
        for (let bearing = 0; bearing < 360; bearing += 15) {
          const e = destinationPoint(p, bearing, r);
          expect(inside(b, e), `${JSON.stringify(g)} – ${JSON.stringify(e)} not in ${JSON.stringify(b)}`).toBe(true);
        }
      }
    }
    expect(wrapped).toBeGreaterThan(30);
    // As stored: none for what is not a volume.
    expect(storedAuthBox('{}')).toBeNull();
    expect(storedAuthBox('not json')).toBeNull();
    expect(storedAuthBox(JSON.stringify({ kind: 'corridor', line: [], widthM: 50 }))).toBeNull();
    expect(storedAuthBox(JSON.stringify({ kind: 'cylinder', center: { lat: 91, lon: 0 }, radiusM: 50 }))).toBeNull();
    expect(storedAuthBox(JSON.stringify({ kind: 'cylinder', center: { lat: 25, lon: 121 }, radiusM: 1100 }))).toEqual(authBox({ kind: 'cylinder', center: { lat: 25, lon: 121 }, radiusM: 1100 }));
  });

  it('of a volume across the antimeridian is around it there – however its line is written – not every longitude', () => {
    const across = (g: AuthGeometry) => {
      const b = authBox(g);
      expect(b.maxLon - b.minLon, JSON.stringify(b)).toBeLessThan(0.5);
      return b;
    };
    // The corridor of the review (about 43 km near Fiji), written east to west and west to east.
    const east = across({ kind: 'corridor', line: [{ lat: -16.5, lon: 179.8 }, { lat: -16.5, lon: -179.8 }], widthM: 200 });
    const west = across({ kind: 'corridor', line: [{ lat: -16.5, lon: -179.8 }, { lat: -16.5, lon: 179.8 }], widthM: 200 });
    for (const b of [east, west]) {
      expect(b.minLon).toBeGreaterThan(179.79);
      expect(b.minLon).toBeLessThan(179.8);
      expect(b.maxLon).toBeGreaterThan(180.2);
      expect(b.maxLon).toBeLessThan(180.21);
    }
    expect(west.minLon).toBeCloseTo(east.minLon, 9);
    expect(west.maxLon).toBeCloseTo(east.maxLon, 9);
    // On it: 180° and -180° written, the same meridian.
    const at180 = across({ kind: 'cylinder', center: { lat: 10, lon: 180 }, radiusM: 1000 });
    const atMinus180 = across({ kind: 'cylinder', center: { lat: 10, lon: -180 }, radiusM: 1000 });
    expect(atMinus180.minLon).toBeCloseTo(at180.minLon, 9);
    expect(at180.minLon).toBeLessThan(180);
    expect(at180.maxLon).toBeGreaterThan(180);
    // A corridor that zigzags across it: every point the short way from the first, as the checks take it.
    const zig = across({ kind: 'corridor', line: [{ lat: 5, lon: -179.9 }, { lat: 5.1, lon: 179.9 }, { lat: 5.2, lon: -179.95 }, { lat: 5.3, lon: 179.85 }], widthM: 50 });
    expect(zig.minLon).toBeLessThan(179.85);
    expect(zig.maxLon).toBeGreaterThan(180.1);
    // Not across it: as before.
    const near = authBox({ kind: 'corridor', line: [{ lat: -16.5, lon: 179.2 }, { lat: -16.5, lon: 179.7 }], widthM: 200 });
    expect(near.maxLon).toBeLessThan(180);
    // One reaching a pole: every longitude.
    expect(authBox({ kind: 'cylinder', center: { lat: 89.99, lon: 179.9 }, radiusM: 5000 })).toMatchObject({ minLon: -180, maxLon: 180 });
  });
});

describe('a reservation as the map writes it', () => {
  it('is what the DTO makes of it – its volume as stored, one that is not JSON as the DTO reads it', () => {
    const row = { reference: 'ATH-1', valid: 1, geometry: JSON.stringify({ kind: 'corridor', line: [{ lat: 1.5, lon: -2.25 }, { lat: 1.6, lon: -2.2 }], widthM: 30 }), max_alt_m: 120.5, start_at: '2027-01-01T00:00:00.000Z', end_at: '2027-01-01T01:00:00.000Z', org_name: 'Q "uote" \\ \u2028 ✈' };
    expect(publicReservationJson(row)).toBe(JSON.stringify(publicReservationDto(row)));
    const broken = { ...row, valid: 0, geometry: '{"kind":' };
    expect(publicReservationJson(broken)).toBe(JSON.stringify(publicReservationDto(broken)));
    expect(JSON.parse(publicReservationJson(broken)).geometry).toEqual({ kind: 'cylinder', center: { lat: 0, lon: 0 }, radiusM: 0 });
  });
});

describe('the public safety map', () => {
  it('shows exactly the approved public reservations in effect in the window whose box is in the area – the earliest start first', async () => {
    const t = await startServer();
    try {
      const a = await signup(t.app, { name: 'Ada Area' });
      const T = Date.parse('2027-05-01T00:00:00.000Z');
      const statuses = ['approved', 'approved', 'approved', 'pending', 'cancelled', 'rejected'];
      // Anywhere, near the poles and the antimeridian too; some stored before their boxes were kept.
      t.ctx.db.tx(() => {
        for (let k = 0; k < 2500; k++) {
          const lat = k % 13 === 0 ? (random() < 0.5 ? -1 : 1) * (80 + random() * 9) : random() * 160 - 80;
          const lon = k % 11 === 0 ? (random() < 0.5 ? -1 : 1) * (178 + random() * 2) : random() * 360 - 180;
          const center = { lat, lon };
          const start = T + Math.floor(random() * 40) * 6 * 3_600_000;
          store(t, a.orgId, {
            ref: `A-${k}`,
            geometry:
              k % 97 === 0
                ? '{}'
                : k % 2
                  ? { kind: 'cylinder', center, radiusM: 10 + random() * 30_000 }
                  : { kind: 'corridor', line: [center, destinationPoint(center, random() * 360, random() * 200_000)], widthM: 10 + random() * 5000 },
            start,
            end: start + (1 + Math.floor(random() * 7 * 24)) * 3_600_000,
            status: statuses[Math.floor(random() * statuses.length)]!,
            isPublic: random() < 0.8,
            box: k % 89 !== 0,
          });
        }
      });
      // What a full look finds: the rows' boxes (none: anywhere) against the area, every way round the world.
      const expected = (from: number, to: number, bbox?: [number, number, number, number]) => {
        const rows = t.ctx.db.all<{ reference: string; start_at: string; end_at: string; rid: number; min_lat: number | null; max_lat: number | null; min_lon: number | null; max_lon: number | null }>(
          `SELECT reference, start_at, end_at, rowid AS rid, min_lat, max_lat, min_lon, max_lon FROM authorizations
            WHERE status = 'approved' AND is_public = 1 AND start_at <= ? AND end_at >= ? ORDER BY start_at, end_at, rowid`,
          iso(to),
          iso(from),
        );
        return rows
          .filter((r) => {
            if (!bbox) return true;
            const [w, so, e, n] = bbox;
            if ((r.max_lat ?? 90) < so || (r.min_lat ?? -90) > n) return false;
            const span = e >= w ? e - w : e - w + 360;
            if (span >= 360) return true;
            const lo = r.min_lon ?? -180;
            const hi = r.max_lon ?? 180;
            // The area's longitudes shifted by whole turns: any of them overlapping the box.
            return [-720, -360, 0, 360, 720].some((k) => lo + k <= w + span && hi + k >= w);
          })
          .map((r) => r.reference);
      };
      const areas: ([number, number, number, number] | undefined)[] = [
        undefined,
        [-10, -10, 10, 10],
        [120, 20, 125, 30],
        [170, -60, -170, 60],
        [175, -90, 185, 90],
        [-190, -5, -170, 5],
        [-180, 80, 180, 90],
        [-200, -90, 200, 90],
        [0, 0, 0, 0],
        [30.5, 40.25, 31, 41],
        [359, 0, 361, 10],
      ];
      const windows = [
        [T, T],
        [T + 3 * 86_400_000, T + 4 * 86_400_000],
        [T - 2 * 86_400_000, T + 29 * 86_400_000],
        [T + 9 * 86_400_000, T + 12 * 86_400_000],
      ];
      let compared = 0;
      for (const [from, to] of windows) {
        for (const bbox of areas) {
          const res = await ask(t, q(from!, to!, bbox));
          expect(res.statusCode, res.body).toBe(200);
          const body = res.json();
          const want = expected(from!, to!, bbox);
          const got = body.reservations.map((r: { reference: string }) => r.reference);
          if (want.length <= MAP_MAX_RESERVATIONS) {
            expect(body.truncated, `${iso(from!)}–${iso(to!)} ${bbox}`).toBe(false);
            expect(got, `${iso(from!)}–${iso(to!)} ${bbox}`).toEqual(want);
            compared++;
          } else {
            // More than are shown: some of them, in the order of their start, saying so.
            expect(body.truncated).toBe(true);
            expect(got).toHaveLength(MAP_MAX_RESERVATIONS);
            expect(got.every((r: string) => want.includes(r))).toBe(true);
            expect(got).toEqual(want.filter((r) => got.includes(r)));
          }
        }
      }
      expect(compared).toBeGreaterThan(30);
      // The area as it was asked for – the numbers as written, wherever round the world (no
      // rounding noise: 179.1, not 179.10000000000002).
      for (const bbox of [[190, 1, 200, 2], [170, 1, -170, 2], [0, 1, 400, 2], [-179.9, -16.6, -179.7, -16.4], [179.9, 0.1, -179.9, 0.3], [539.1, -17.5, 541.2, -16], [180, 0, 180, 1], [-1_000_000, 0, 1_000_000, 1]]) {
        expect((await ask(t, q(T, T, bbox))).json().bbox).toEqual(bbox);
      }
      expect((await ask(t, q(T, T))).json().bbox).toBeNull();
    } finally {
      await t.close();
    }
  }, 120_000);

  it(`shows at most ${MAP_MAX_RESERVATIONS} reservations of ${MAP_MAX_POINTS} points – more: truncated, all of a smaller area`, async () => {
    const b = await signup(s.app, { name: 'Bea Busy' });
    const now = Date.now();
    const here = { lat: -33.9, lon: 18.4 };
    s.ctx.db.tx(() => {
      for (let k = 0; k < MAP_MAX_RESERVATIONS + 100; k++) {
        store(s, b.orgId, { ref: `B-${k}`, geometry: { kind: 'cylinder', center: destinationPoint(here, 90, (k % 60) * 1000 + Math.floor(k / 60) * 50), radiusM: 20 }, start: now + k * 1000, end: now + 86_400_000 });
      }
    });
    const all = (await ask(s, `?bbox=18,-34.2,19.5,-33.6`)).json();
    expect(all.truncated).toBe(true);
    expect(all.reservations).toHaveLength(MAP_MAX_RESERVATIONS);
    const starts = all.reservations.map((r: { startAt: string }) => r.startAt);
    expect(starts).toEqual([...starts].sort());
    // Those of a smaller area: every one.
    const west = (await ask(s, `?bbox=18,-34.2,18.6,-33.6`)).json();
    const inWest = s.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM authorizations WHERE reference LIKE 'B-%' AND max_lon >= 18 AND min_lon <= 18.6")!.n;
    expect(inWest).toBeLessThan(MAP_MAX_RESERVATIONS);
    expect(west.truncated).toBe(false);
    expect(west.reservations).toHaveLength(inWest);
    // Corridors of 2000 points: 25 of them make the points an answer shows at most.
    const there = { lat: 64.1, lon: -21.9 };
    const line = Array.from({ length: 2000 }, (_, i) => destinationPoint(there, 90, i * 5));
    s.ctx.db.tx(() => {
      for (let k = 0; k < 30; k++) store(s, b.orgId, { ref: `C-${k}`, geometry: { kind: 'corridor', line, widthM: 50 }, start: now, end: now + 86_400_000 });
    });
    const long = await ask(s, `?bbox=-22.5,63.5,-21,64.5`);
    expect(long.json().truncated).toBe(true);
    expect(long.json().reservations).toHaveLength(MAP_MAX_POINTS / 2000);
    expect(long.json().reservations.every((r: { geometry: { line: LatLon[] } }) => r.geometry.line.length === 2000)).toBe(true);
    // Written in parts: the corridors whole.
    expect(JSON.parse(long.body).reservations[24].geometry.line[1999]).toEqual(line[1999]);
  });

  it('refuses a window that ends before it starts, and an area that is none', async () => {
    const now = Date.now();
    const before = await ask(s, q(now + 3_600_000, now));
    expect(before.statusCode).toBe(400);
    expect(before.json().message).toBe('from must be before to');
    for (const bbox of ['a,b,c,d', '1,2,3', '1,2,3,4,5', '0,91,1,92', '0,10,1,5', '1e999,0,1,1', '0,-91,1,0', '0x10,0,1,1', ',,,', '1e20,0,1e20,1', '1e308,0,1e308,1', '0,0,1000000.5,1', '-1000001,0,0,1']) {
      const res = await ask(s, `?bbox=${encodeURIComponent(bbox)}`);
      expect(res.statusCode, bbox).toBe(400);
      expect(res.json().message, bbox).toMatch(/^bbox/);
    }
    for (const bbox of ['-190,0,-170,1', '170,0,-170,1', '0,-90,360,90', ' 1.5 , -2e1 , 3. , .5 ']) expect((await ask(s, `?bbox=${encodeURIComponent(bbox)}`)).statusCode, bbox).toBe(200);
    // At most 31 days, as before; from = to: the reservations in effect then.
    expect((await ask(s, q(now, now + 32 * 86_400_000))).statusCode).toBe(400);
    expect((await ask(s, q(now, now))).statusCode).toBe(200);
  });

  it('an answer kept is never out of date: an approval, a new name, a cancellation and a deletion show at once – and one being made is made once', async () => {
    const owner = await signup(s.app, { name: 'Kay Kept' });
    const call = api(s.app, owner);
    const at = `/api/v2/organisations/${owner.orgId}`;
    const spot = { lat: 47.3769, lon: 8.5417 };
    const now = Date.now();
    const area = `${q(now, now + 86_400_000)}&bbox=8.4,47.3,8.7,47.45`;
    const refs = async () => (await ask(s, area)).json().reservations.map((r: { reference: string; operator: string }) => `${r.reference}/${r.operator}`);
    expect(await refs()).toEqual([]);
    const start = Date.now() + 120_000;
    const reqAuth = (isPublic = true) =>
      call('POST', `${at}/airspace/authorizations`, { geometry: { kind: 'cylinder', center: spot, radiusM: 100 }, maxAltM: 60, startAt: iso(start), endAt: iso(start + 3_600_000), isPublic });
    const first = await reqAuth();
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json().status).toBe('approved');
    const name = s.ctx.db.get<{ name: string }>('SELECT name FROM organisations WHERE id = ?', owner.orgId)!.name;
    expect(await refs()).toEqual([`${first.json().reference}/${name}`]);
    // Asked for again: the answer kept – no reservation read again.
    const get = s.ctx.db.get.bind(s.ctx.db);
    let rowsRead = 0;
    const spy = vi.spyOn(s.ctx.db, 'get').mockImplementation(((sql: string, ...args: unknown[]) => {
      if (sql.includes('FROM authorizations a JOIN organisations o ON o.id = a.org_id WHERE a.rowid = ?')) rowsRead++;
      return get(sql, ...(args as never[]));
    }) as typeof s.ctx.db.get);
    try {
      expect(await refs()).toEqual([`${first.json().reference}/${name}`]);
      expect(rowsRead).toBe(0);
      // A private one changes nothing shown.
      expect((await reqAuth(false)).statusCode).toBe(201);
      expect(await refs()).toEqual([`${first.json().reference}/${name}`]);
      // Its new name.
      expect((await call('PATCH', at, { name: 'Kay Renamed' })).statusCode).toBe(200);
      expect(await refs()).toEqual([`${first.json().reference}/Kay Renamed`]);
      // Eight asking at once for what is not kept: made once.
      rowsRead = 0;
      const eight = await Promise.all(Array.from({ length: 8 }, () => ask(s, `${q(now, now + 2 * 86_400_000)}&bbox=8.4,47.3,8.7,47.45`)));
      expect(eight.every((r) => r.statusCode === 200 && r.body === eight[0]!.body)).toBe(true);
      expect(rowsRead).toBe(1);
    } finally {
      spy.mockRestore();
    }
    // Cancelled: gone.
    expect((await call('POST', `${at}/airspace/authorizations/${first.json().id}/cancel`)).statusCode).toBe(200);
    expect(await refs()).toEqual([]);
    const second = await reqAuth();
    expect(await refs()).toEqual([`${second.json().reference}/Kay Renamed`]);
    // Its organisation deleted: gone with it.
    expect((await call('DELETE', at)).statusCode).toBe(200);
    expect(await refs()).toEqual([]);
    expect(s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM public_reservations WHERE id NOT IN (SELECT rowid FROM authorizations)')!.n).toBe(0);
  });

  it('a reservation cancelled, made private or moved away while its answer is being made is not in it', async () => {
    const owner = await signup(s.app, { name: 'Mid Answer' });
    const start = Date.now() + 3_600_000;
    const spot = { lat: -33.8688, lon: 151.2093 };
    for (let i = 0; i < 6; i++) store(s, owner.orgId, { ref: `MID-${i}`, geometry: { kind: 'cylinder', center: destinationPoint(spot, i * 60, 500), radiusM: 50 }, start: start + i * 60_000, end: start + 3_600_000 });
    const area = `${q(start - 60_000, start + 7_200_000)}&bbox=151.1,-33.95,151.3,-33.8`;
    const get = s.ctx.db.get.bind(s.ctx.db);
    let read = 0;
    const spy = vi.spyOn(s.ctx.db, 'get').mockImplementation(((sql: string, ...args: unknown[]) => {
      // Once the first of them is read (all six found): the others change.
      if (sql.includes('FROM authorizations a JOIN organisations o ON o.id = a.org_id WHERE a.rowid = ?') && read++ === 0) {
        s.ctx.db.run("UPDATE authorizations SET status = 'cancelled' WHERE reference = 'MID-1'");
        s.ctx.db.run("UPDATE authorizations SET is_public = 0 WHERE reference = 'MID-2'");
        s.ctx.db.run("UPDATE authorizations SET end_at = ? WHERE reference = 'MID-3'", iso(start - 3_600_000));
        s.ctx.db.run("UPDATE authorizations SET min_lat = 10, max_lat = 11, min_lon = 10, max_lon = 11, geometry = '{\"kind\":\"cylinder\",\"center\":{\"lat\":10.5,\"lon\":10.5},\"radiusM\":50}' WHERE reference = 'MID-4'");
      }
      return get(sql, ...(args as never[]));
    }) as typeof s.ctx.db.get);
    try {
      const r = await ask(s, area);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().reservations.map((x: { reference: string }) => x.reference)).toEqual(['MID-0', 'MID-5']);
      expect(read).toBe(6);
    } finally {
      spy.mockRestore();
    }
    // Asked for again: as it is now.
    expect((await ask(s, area)).json().reservations.map((x: { reference: string }) => x.reference)).toEqual(['MID-0', 'MID-5']);
  });

  it('sends a corridor across the antimeridian only with the answers for areas around it – from either side, panned round the world too', async () => {
    const owner = await signup(s.app, { name: 'Fia Faraway' });
    const call = api(s.app, owner);
    const now = Date.now();
    const res = await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/authorizations`, {
      geometry: { kind: 'corridor', line: [{ lat: -16.5, lon: 179.8 }, { lat: -16.5, lon: -179.8 }], widthM: 200 },
      startAt: iso(now + 60_000),
      endAt: iso(now + 3 * 86_400_000),
      maxAltM: 120,
      isPublic: true,
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().status).toBe('approved');
    const ref = res.json().reference as string;
    const shown = async (bbox: string) => {
      const body = (await ask(s, `?bbox=${bbox}`)).json();
      expect(body.truncated, bbox).toBe(false);
      return body.reservations.some((r: { reference: string }) => r.reference === ref);
    };
    // Far from it, in its latitudes: not sent.
    for (const bbox of ['0,-17,10,-16', '-100,-17,100,-16', '-179.5,-17,179.5,-16', '170,-17,179.7,-16', '-179.7,-17,-170,-16']) expect(await shown(bbox), bbox).toBe(false);
    // Around it, whichever side the map shows – and the map panned a turn or two round the world.
    for (const bbox of ['179,-17,180,-16', '-180,-17,-179,-16', '179.9,-17,-179.9,-16', '170,-17,190,-16', '-190,-17,-179.9,-16', '539,-17,541,-16', '-541,-17,-539,-16', '-180,-17,180,-16']) {
      expect(await shown(bbox), bbox).toBe(true);
    }
    // North of it: not sent.
    expect(await shown('-180,-16.4,180,-16')).toBe(false);
  });

  it('finds the reservations across the antimeridian stored by earlier releases by their boxes there (migrations 31 and 32)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-map-'));
    try {
      const first = await startServer({ dataDir });
      const o = await signup(first.app, { name: 'Ola Older' });
      const now = Date.now();
      const across = { kind: 'corridor' as const, line: [{ lat: -16.5, lon: 179.8 }, { lat: -16.5, lon: -179.8 }], widthM: 200 };
      const volumes: [string, AuthGeometry, string?][] = [
        ['WRAP-OK', across],
        ['WRAP-PEND', across, 'pending'],
        ['WRAP-GONE', across, 'cancelled'],
        ['WRAP-EDGE', { kind: 'corridor', line: [{ lat: -16.5, lon: -179.99 }, { lat: -16.6, lon: 179.99 }], widthM: 100 }],
        ['WRAP-ZIG', { kind: 'corridor', line: [{ lat: -16.4, lon: 179.9 }, { lat: -16.5, lon: -179.9 }, { lat: -16.6, lon: 179.95 }], widthM: 100 }],
        ['WRAP-180', { kind: 'cylinder', center: { lat: -16.5, lon: 180 }, radiusM: 500 }],
        ['WRAP-POLE', { kind: 'cylinder', center: { lat: 89.99, lon: 179.9 }, radiusM: 5000 }],
        ['WRAP-NEAR', { kind: 'cylinder', center: { lat: -16.5, lon: 10 }, radiusM: 500 }],
      ];
      for (const [ref, geometry, status] of volumes) store(first, o.orgId, { ref, geometry, start: now, end: now + 3_600_000, status });
      // As the releases before migration 31 kept them: their points' longitudes as they are.
      const asEarlier = (t: TestServer, which: (ref: string) => boolean) => {
        for (const [ref, geometry] of volumes.filter(([r]) => which(r))) {
          const b = earlierBox(geometry);
          t.ctx.db.run('UPDATE authorizations SET min_lat = ?, max_lat = ?, min_lon = ?, max_lon = ? WHERE reference = ?', b.minLat, b.maxLat, b.minLon, b.maxLon, ref);
        }
      };
      asEarlier(first, () => true);
      const lons = (t: TestServer, ref: string) => t.ctx.db.get<{ min_lon: number; max_lon: number }>('SELECT min_lon, max_lon FROM authorizations WHERE reference = ?', ref)!;
      expect(lons(first, 'WRAP-OK').min_lon).toBeCloseTo(-179.8009, 4);
      expect(lons(first, 'WRAP-OK').max_lon).toBeCloseTo(179.8009, 4);
      expect(lons(first, 'WRAP-180')).toEqual({ min_lon: -180, max_lon: 180 });
      const refs = async (t: TestServer, bbox: string) => (await ask(t, `?bbox=${bbox}`)).json().reservations.map((r: { reference: string }) => r.reference).sort();
      // Sent for the rest of the world – not for the area where they are.
      expect(await refs(first, '0,-17,20,-16')).toEqual(['WRAP-180', 'WRAP-EDGE', 'WRAP-NEAR', 'WRAP-OK', 'WRAP-ZIG']);
      expect(await refs(first, '179.85,-17.5,-179.85,-14')).toEqual(['WRAP-180', 'WRAP-EDGE', 'WRAP-ZIG']);
      const upgraded = async (t: TestServer) => {
        expect(await refs(t, '0,-17,20,-16')).toEqual(['WRAP-NEAR']);
        for (const bbox of ['-100,-17,-90,-16', '100,-17,110,-16', '179.5,-17,179.7,-16', '-179.7,-17,-179.5,-16']) expect(await refs(t, bbox), bbox).toEqual([]);
        expect(await refs(t, '179,-17,-179,-16')).toEqual(['WRAP-180', 'WRAP-EDGE', 'WRAP-OK', 'WRAP-ZIG']);
        expect(await refs(t, '179.85,-17.5,-179.85,-14')).toEqual(['WRAP-180', 'WRAP-EDGE', 'WRAP-OK', 'WRAP-ZIG']);
        expect(await refs(t, '179.9,-17,180,-16')).toEqual(['WRAP-180', 'WRAP-EDGE', 'WRAP-OK', 'WRAP-ZIG']);
        expect(await refs(t, '0,89,20,90')).toEqual(['WRAP-POLE']);
        for (const ref of ['WRAP-OK', 'WRAP-PEND', 'WRAP-EDGE', 'WRAP-ZIG', 'WRAP-180']) {
          expect(lons(t, ref).min_lon, ref).toBeGreaterThan(179);
          expect(lons(t, ref).max_lon, ref).toBeGreaterThan(180);
          expect(lons(t, ref).max_lon, ref).toBeLessThan(181);
        }
        // Those that can no longer be approved: as they were; the one reaching a pole: every longitude still.
        expect(lons(t, 'WRAP-GONE').min_lon).toBeCloseTo(-179.8009, 4);
        expect(lons(t, 'WRAP-POLE')).toEqual({ min_lon: -180, max_lon: 180 });
      };
      undoMigration35(first.ctx.db);
      first.ctx.db.run('UPDATE schema_version SET version = 30');
      await first.close();
      // From a release before migration 31.
      const second = await startServer({ dataDir });
      try {
        await upgraded(second);
        // Approved later: found by its box there.
        second.ctx.db.run("UPDATE authorizations SET status = 'approved' WHERE reference = 'WRAP-PEND'");
        expect(await refs(second, '-180,-17,-179,-16')).toEqual(['WRAP-180', 'WRAP-EDGE', 'WRAP-OK', 'WRAP-PEND', 'WRAP-ZIG']);
        expect(await refs(second, '0,-17,20,-16')).toEqual(['WRAP-NEAR']);
        second.ctx.db.run("UPDATE authorizations SET status = 'pending' WHERE reference = 'WRAP-PEND'");
        // As the release with migration 31 left them: those given every longitude worked out again, not the others.
        asEarlier(second, (ref) => ref !== 'WRAP-180' && ref !== 'WRAP-POLE');
        undoMigration35(second.ctx.db);
        second.ctx.db.run('UPDATE schema_version SET version = 31');
      } finally {
        await second.close();
      }
      // From the release with migration 31.
      const third = await startServer({ dataDir });
      try {
        await upgraded(third);
        third.ctx.db.run("UPDATE authorizations SET status = 'approved' WHERE reference = 'WRAP-PEND'");
        expect(await refs(third, '-180,-17,-179,-16')).toEqual(['WRAP-180', 'WRAP-EDGE', 'WRAP-OK', 'WRAP-PEND', 'WRAP-ZIG']);
        expect(await refs(third, '0,-17,20,-16')).toEqual(['WRAP-NEAR']);
      } finally {
        await third.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('finds the corridors going on round a pole stored by the release before by their boxes – from either end (migration 34)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-map-'));
    try {
      const first = await startServer({ dataDir });
      const o = await signup(first.app, { name: 'Pia Polar' });
      const now = Date.now();
      // The round-56 review's corridor: 84.5°S, from 0° west round the pole to 150°E – and drawn the other way.
      const west = [0, -42, -84, -126, -168, 150].map((lon) => ({ lat: -84.5, lon }));
      const volumes: [string, AuthGeometry, string?][] = [
        ['POLE-WEST', { kind: 'corridor', line: west, widthM: 2000 }],
        ['POLE-EAST', { kind: 'corridor', line: [...west].reverse(), widthM: 2000 }],
        ['POLE-PEND', { kind: 'corridor', line: west, widthM: 2000 }, 'pending'],
        ['POLE-GONE', { kind: 'corridor', line: west, widthM: 2000 }, 'cancelled'],
        ['WRAP-OK', { kind: 'corridor', line: [{ lat: -16.5, lon: 179.8 }, { lat: -16.5, lon: -179.8 }], widthM: 200 }],
        ['FAR-NEAR', { kind: 'cylinder', center: { lat: -84.5, lon: 105 }, radiusM: 500 }],
      ];
      for (const [ref, geometry, status] of volumes) store(first, o.orgId, { ref, geometry, start: now, end: now + 3_600_000, status });
      const box = (t: TestServer, ref: string) => t.ctx.db.get<{ minLat: number; maxLat: number; minLon: number; maxLon: number }>('SELECT min_lat AS minLat, max_lat AS maxLat, min_lon AS minLon, max_lon AS maxLon FROM authorizations WHERE reference = ?', ref)!;
      // Now: all of it, from 150°E west round to 0° (a little more for its width), either way.
      for (const ref of ['POLE-WEST', 'POLE-EAST']) {
        expect(box(first, ref).minLon, ref).toBeCloseTo(149.9, 1);
        expect(box(first, ref).maxLon, ref).toBeCloseTo(360.1, 1);
      }
      // As the release before kept them.
      for (const [ref, geometry] of volumes) {
        const b = boxFromFirst(geometry);
        first.ctx.db.run('UPDATE authorizations SET min_lat = ?, max_lat = ?, min_lon = ?, max_lon = ? WHERE reference = ?', b.minLat, b.maxLat, b.minLon, b.maxLon, ref);
      }
      const refs = async (t: TestServer, bbox: string) => (await ask(t, `?bbox=${bbox}`)).json().reservations.map((r: { reference: string }) => r.reference).sort();
      // Sent for where they do not go (105°E, between their ends the other way round) – and the one
      // drawn from 0° not for where it does go (171°E, on its last leg).
      expect(await refs(first, '104,-85,106,-84')).toEqual(['FAR-NEAR', 'POLE-EAST', 'POLE-WEST']);
      expect(await refs(first, '170,-85,172,-84')).toEqual(['POLE-EAST']);
      expect(await refs(first, '-101,-85,-99,-84')).toEqual(['POLE-EAST', 'POLE-WEST']);
      undoMigration35(first.ctx.db);
      first.ctx.db.run('UPDATE schema_version SET version = 33');
      await first.close();
      const second = await startServer({ dataDir });
      try {
        expect(await refs(second, '104,-85,106,-84')).toEqual(['FAR-NEAR']);
        expect(await refs(second, '170,-85,172,-84')).toEqual(['POLE-EAST', 'POLE-WEST']);
        expect(await refs(second, '-101,-85,-99,-84')).toEqual(['POLE-EAST', 'POLE-WEST']);
        expect(await refs(second, '-1,-85,1,-84')).toEqual(['POLE-EAST', 'POLE-WEST']);
        for (const ref of ['POLE-WEST', 'POLE-EAST', 'POLE-PEND']) expect(box(second, ref), ref).toEqual(authBox(volumes.find(([r]) => r === ref)![1]));
        // Approved later: found by its box there.
        second.ctx.db.run("UPDATE authorizations SET status = 'approved' WHERE reference = 'POLE-PEND'");
        expect(await refs(second, '170,-85,172,-84')).toEqual(['POLE-EAST', 'POLE-PEND', 'POLE-WEST']);
        // Those that can no longer be approved, and those the release before already boxed as now: as they were.
        expect(box(second, 'POLE-GONE')).toEqual(boxFromFirst(volumes.find(([r]) => r === 'POLE-GONE')![1]));
        expect(box(second, 'WRAP-OK')).toEqual(authBox(volumes.find(([r]) => r === 'WRAP-OK')![1]));
        expect(box(second, 'FAR-NEAR')).toEqual(authBox(volumes.find(([r]) => r === 'FAR-NEAR')![1]));
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('finds the reservations stored by an earlier release (migration 28)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-map-'));
    try {
      const first = await startServer({ dataDir });
      const o = await signup(first.app, { name: 'Olde Operator' });
      const now = Date.now();
      const spot = { lat: 35.68, lon: 139.76 };
      // As an earlier release stored them: without their boxes.
      store(first, o.orgId, { ref: 'OLD-CYL', geometry: { kind: 'cylinder', center: spot, radiusM: 300 }, start: now, end: now + 3_600_000, box: false });
      store(first, o.orgId, { ref: 'OLD-COR', geometry: { kind: 'corridor', line: [spot, destinationPoint(spot, 45, 5000)], widthM: 100 }, start: now, end: now + 3_600_000, box: false });
      store(first, o.orgId, { ref: 'OLD-PEND', geometry: { kind: 'cylinder', center: spot, radiusM: 300 }, start: now, end: now + 3_600_000, status: 'pending', box: false });
      store(first, o.orgId, { ref: 'OLD-PRIV', geometry: { kind: 'cylinder', center: spot, radiusM: 300 }, start: now, end: now + 3_600_000, isPublic: false, box: false });
      store(first, o.orgId, { ref: 'OLD-GONE', geometry: { kind: 'cylinder', center: spot, radiusM: 300 }, start: now, end: now + 3_600_000, status: 'cancelled', box: false });
      store(first, o.orgId, { ref: 'OLD-NONE', geometry: '{}', start: now, end: now + 3_600_000 });
      undoMigration28(first.ctx.db);
      first.ctx.db.run('UPDATE schema_version SET version = 27');
      await first.close();
      const second = await startServer({ dataDir });
      try {
        const refs = async (bbox: string) => (await ask(second, `?bbox=${bbox}`)).json().reservations.map((r: { reference: string }) => r.reference).sort();
        // In the area: those approved and public (one of no volume: anywhere).
        expect(await refs('139.7,35.6,139.9,35.8')).toEqual(['OLD-COR', 'OLD-CYL', 'OLD-NONE']);
        expect(await refs('-10,-10,10,10')).toEqual(['OLD-NONE']);
        const box = (ref: string) => second.ctx.db.get<{ min_lat: number | null }>('SELECT min_lat FROM authorizations WHERE reference = ?', ref)!.min_lat;
        expect(box('OLD-PEND')).not.toBeNull();
        expect(box('OLD-GONE')).toBeNull();
        // Approved later: found by its box.
        second.ctx.db.run("UPDATE authorizations SET status = 'approved' WHERE reference = 'OLD-PEND'");
        expect(await refs('139.7,35.6,139.9,35.8')).toEqual(['OLD-COR', 'OLD-CYL', 'OLD-NONE', 'OLD-PEND']);
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('costs little whatever there is: 10 000 public corridors of 200 points – an answer of about 2 MB, made in short turns, the same one kept', async () => {
    const t = await startServer();
    try {
      const c = await signup(t.app, { name: 'Cora Crowded' });
      const now = Date.now();
      const here = { lat: 51.5, lon: -0.12 };
      t.ctx.db.tx(() => {
        for (let k = 0; k < 10_000; k++) {
          const from = destinationPoint(here, (k * 37) % 360, (k % 100) * 200);
          const line = Array.from({ length: 200 }, (_, i) => destinationPoint(from, 90, i * 20));
          store(t, c.orgId, { ref: `L-${k}`, geometry: { kind: 'corridor', line, widthM: 30 }, start: now, end: now + 6 * 86_400_000 });
        }
      });
      // Different windows: none of them kept before.
      let window = 0;
      const fresh = () => ask(t, q(now, now + 86_400_000 + ++window * 60_000));
      expect((await fresh()).statusCode).toBe(200);
      // What an answer reads: the entries the R*Tree gives (one more than are shown, at most) and
      // the rows shown – never the 10 000.
      const reads = { tree: 0, rows: 0 };
      const all = t.ctx.db.all.bind(t.ctx.db);
      const get = t.ctx.db.get.bind(t.ctx.db);
      vi.spyOn(t.ctx.db, 'all').mockImplementation(((sql: string, ...args: unknown[]) => {
        const out = all(sql, ...(args as never[]));
        if (sql.includes('FROM public_reservations')) reads.tree += out.length;
        return out;
      }) as typeof t.ctx.db.all);
      vi.spyOn(t.ctx.db, 'get').mockImplementation(((sql: string, ...args: unknown[]) => {
        const out = get(sql, ...(args as never[]));
        if (sql.includes('FROM authorizations a JOIN organisations o ON o.id = a.org_id WHERE a.rowid = ?')) reads.rows++;
        return out;
      }) as typeof t.ctx.db.get);
      try {
        const shown = MAP_MAX_POINTS / 200;
        const one = await blockedWhile(fresh);
        expect(one.value.statusCode).toBe(200);
        expect(one.value.json().truncated).toBe(true);
        expect(one.value.json().reservations).toHaveLength(shown);
        expect(one.value.body.length).toBeLessThan(3_000_000);
        expect(reads).toEqual({ tree: MAP_MAX_RESERVATIONS + 1, rows: shown });
        expect(one.blocked).toBeLessThan(40);
        // Eight at once (from eight addresses, for eight windows): each as bounded – in short turns.
        reads.tree = reads.rows = 0;
        const eight = await blockedWhile(() => Promise.all(Array.from({ length: 8 }, fresh)));
        expect(eight.value.every((r) => r.statusCode === 200 && r.json().reservations.length === shown)).toBe(true);
        expect(reads).toEqual({ tree: 8 * (MAP_MAX_RESERVATIONS + 1), rows: 8 * shown });
        expect(eight.blocked).toBeLessThan(40);
        // Asked for again: the answer kept – nothing read (a few of these are kept, 16 MB at most).
        const same = q(now, now + 2 * 86_400_000);
        const made = await ask(t, same);
        reads.tree = reads.rows = 0;
        const kept = await ask(t, same);
        expect(kept.body).toBe(made.body);
        expect(reads).toEqual({ tree: 0, rows: 0 });
      } finally {
        vi.restoreAllMocks();
      }
    } finally {
      await t.close();
    }
  }, 120_000);

  it('60 requests a minute from an address', async () => {
    const res: number[] = [];
    for (let i = 0; i < 62; i++) res.push((await s.app.inject({ method: 'GET', url: '/api/v2/public/safety-map', remoteAddress: '192.0.2.77' })).statusCode);
    expect(res.slice(0, 60).every((c) => c === 200)).toBe(true);
    expect(res.slice(60)).toEqual([429, 429]);
  });
});

