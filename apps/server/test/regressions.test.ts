/**
 * Regression tests for the defects found by the independent acceptance review
 * (stored XSS, ULog DoS, analysis on long logs, CSV time units, anomaly z-score floors,
 * live-socket authorisation, analytics range cap, IPv6 SSRF) and for the pluggable
 * airspace providers.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { LinkClient, ULogWriter, VirtualDrone } from '@athena-sky/simulator';
import { destinationPoint, normalizePlan, type FlightSampleDto } from '@athena-sky/shared';
import { parseULog, ULogError } from '../src/flights/ulog';
import { LogFormatError, normalizeCsv, normalizeLog } from '../src/flights/ingest';
import { analyzeFlight } from '../src/flights/analysis';
import { assertPublicTarget, isPrivateAddress, safeFetch } from '../src/lib/net';
import { loadConfig, parseAirspaceFeeds, trustProxyOf } from '../src/config';
import { FileStorage, SYNC_EVERY_BYTES } from '../src/lib/storage';
import { feedOrigin, type GeoJsonFeedProvider } from '../src/airspace/providers';
import { isoInstant } from '../src/lib/util';
import { AUTH_SELECT } from '../src/airspace/airspace-service';
import { Db, type Param } from '../src/db/database';
import { createHash, randomUUID } from 'node:crypto';
import { addMember, api, cookieHeader, multipart, signup, startServer, undoMigration26, undoMigration28, undoMigration35, Viewer, waitFor, type Session, type TestServer } from './helpers';

const HOME = { lat: 25.0732, lon: 121.5355 };
// 1×1 transparent PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

let s: TestServer;
let owner: Session;
let pilot: Session;
let droneId: string;

/** A simple CSV flight: `rows` samples every `stepMs`, header configurable. */
function csvFlight(rows: number, stepMs: number, timeHeader: string | null, timeOf: (ms: number) => string): string {
  const head = [...(timeHeader ? [timeHeader] : []), 'latitude', 'longitude', 'altitude_msl', 'altitude_rel', 'battery', 'voltage', 'current', 'armed'];
  const lines = [head.join(',')];
  for (let i = 0; i < rows; i++) {
    const p = destinationPoint(HOME, 90, (i / rows) * 2000);
    const alt = Math.min(40, i * 0.5);
    lines.push(
      [...(timeHeader ? [timeOf(i * stepMs)] : []), p.lat.toFixed(7), p.lon.toFixed(7), (10 + alt).toFixed(2), alt.toFixed(2), (100 - (60 * i) / rows).toFixed(1), (24.6 - i / rows).toFixed(2), '18.5', '1'].join(','),
    );
  }
  return lines.join('\n');
}

async function upload(session: Session, filename: string, content: Buffer | string) {
  const mp = multipart({ droneId }, [{ field: 'file', filename, content: Buffer.from(content) }]);
  return s.app.inject({
    method: 'POST',
    url: `/api/v2/organisations/${owner.orgId}/flights/upload`,
    headers: { cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': mp.contentType },
    payload: mp.body,
  });
}

beforeAll(async () => {
  s = await startServer();
  owner = await signup(s.app, { name: 'Rita Owner' });
  pilot = await signup(s.app, { name: 'Paul Pilot' });
  const call = api(s.app, owner);
  await addMember(s.app, owner, pilot, 'pilot');
  droneId = (await call('POST', `/api/v2/organisations/${owner.orgId}/drones`, { name: 'Kestrel', model: 'X4' })).json().id;
});

afterAll(async () => {
  await s.close();
});

describe('data files are private to the server user', () => {
  it('creates the data directory and the database (and its WAL file) without access for others', () => {
    const mode = (f: string) => statSync(f).mode & 0o777;
    expect(mode(s.dataDir) & 0o077).toBe(0);
    expect(mode(join(s.dataDir, 'athena.db'))).toBe(0o600);
    const wal = join(s.dataDir, 'athena.db-wal');
    if (existsSync(wal)) expect(mode(wal) & 0o077).toBe(0);
  });

  it('tightens a data directory that already exists (a container volume) and stores uploads privately', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'athena-perm-'));
    try {
      chmodSync(dir, 0o755);
      loadConfig({ ATHENA_DATA_DIR: dir });
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      const storage = new FileStorage(dir);
      const f = await storage.saveBuffer('firmware', Buffer.from('firmware image'));
      expect(statSync(f.pendingPath).mode & 0o777).toBe(0o600);
      storage.adopt(f.storagePath);
      expect(statSync(storage.abs(f.storagePath)).mode & 0o777).toBe(0o600);
      for (const sub of ['firmware', 'incoming', 'incoming/firmware']) expect(statSync(join(dir, 'files', sub)).mode & 0o777, sub).toBe(0o700);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a big stored file is put on disk as it is written – never all of it at once later', () => {
  it('syncs its data every 4 MB and at its end – keeping its content, size and hash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'athena-sync-'));
    // The file handles' own sync, seen with the size of the file at each call.
    const probe = await open(join(dir, 'probe'), 'w');
    const proto = Object.getPrototypeOf(probe) as { datasync(this: FileHandle): Promise<void> };
    await probe.close();
    const datasync = proto.datasync;
    const synced: number[] = [];
    const spy = vi.spyOn(proto, 'datasync').mockImplementation(async function (this: FileHandle) {
      synced.push((await this.stat()).size);
      return datasync.call(this);
    });
    try {
      const MB = 1_048_576;
      expect(SYNC_EVERY_BYTES).toBe(4 * MB);
      // 19 MB coming in 64 KiB at a time (as an upload does).
      const data = Buffer.alloc(19 * MB);
      for (let i = 0; i < data.length; i += 4096) data.writeUInt32LE(i, i);
      const chunks = function* () {
        for (let at = 0; at < data.length; at += 65_536) yield data.subarray(at, at + 65_536);
      };
      const storage = new FileStorage(dir);
      const f = await storage.save('logs', Readable.from(chunks()), 20 * MB);
      expect(synced).toEqual([4 * MB, 8 * MB, 12 * MB, 16 * MB, 19 * MB]);
      expect(f.size).toBe(data.length);
      expect(f.sha256).toBe(createHash('sha256').update(data).digest('hex'));
      // Below incoming/ until a row refers to it (adopted).
      expect(f.pendingPath).toBe(join(dir, 'files', 'incoming', f.storagePath));
      expect(readFileSync(f.pendingPath).equals(data)).toBe(true);
      expect(statSync(f.pendingPath).mode & 0o777).toBe(0o600);
      expect(existsSync(storage.abs(f.storagePath))).toBe(false);
      // Too big: refused, and nothing is left.
      synced.length = 0;
      await expect(storage.save('logs', Readable.from(chunks()), 10 * MB)).rejects.toThrow('File exceeds the 10 MB limit');
      expect(synced).toEqual([4 * MB, 8 * MB]);
      expect(readdirSync(join(dir, 'files', 'incoming', 'logs'))).toEqual([f.storagePath.split('/')[1]]);
      // Adopted: in its place, as it was.
      storage.adopt(f.storagePath);
      expect(readdirSync(join(dir, 'files', 'incoming', 'logs'))).toEqual([]);
      expect(readdirSync(join(dir, 'files', 'logs'))).toEqual([f.storagePath.split('/')[1]]);
      expect(readFileSync(storage.abs(f.storagePath)).equals(data)).toBe(true);
      expect(statSync(storage.abs(f.storagePath)).mode & 0o777).toBe(0o600);
    } finally {
      spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('files a stopped server left being written are removed at the next start (round-58 review, polish 2)', () => {
  it('removes what no row refers to, and moves what one does to its place', () => {
    const dir = mkdtempSync(join(tmpdir(), 'athena-sweep-'));
    try {
      const storage = new FileStorage(dir);
      const incoming = (rel: string) => join(dir, 'files', 'incoming', rel);
      // Stopped in the middle of an upload; after an image was read but before it was recorded;
      // right after the firmware package's row was committed.
      writeFileSync(incoming('logs/partial'), Buffer.alloc(1_048_576, 7));
      writeFileSync(incoming('payload/unrecorded'), PNG);
      writeFileSync(incoming('firmware/committed'), 'firmware image');
      const asked: string[] = [];
      expect(
        storage.sweep((category, path) => {
          asked.push(`${category} ${path}`);
          return path === 'firmware/committed';
        }),
      ).toEqual({ removed: 2, adopted: 1 });
      expect(asked.sort()).toEqual(['firmware firmware/committed', 'logs logs/partial', 'payload payload/unrecorded']);
      for (const c of ['logs', 'payload', 'firmware']) expect(readdirSync(join(dir, 'files', 'incoming', c)), c).toEqual([]);
      expect(readFileSync(storage.abs('firmware/committed'), 'utf8')).toBe('firmware image');
      expect(readdirSync(join(dir, 'files', 'logs'))).toEqual([]);
      expect(readdirSync(join(dir, 'files', 'payload'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('at start: an upload cut short leaves nothing, a log stopped right after its commit is kept and read', async () => {
    // Given: kept when the server stops.
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-sweep-'));
    const first = await startServer({ dataDir });
    let firstUp = true;
    let again: TestServer | null = null;
    try {
      const me = await signup(first.app);
      const call = api(first.app, me);
      const drone = (await call('POST', `/api/v2/organisations/${me.orgId}/drones`, { name: 'Sweep' })).json().id as string;
      const mp = multipart({ droneId: drone }, [{ field: 'file', filename: 'kept.csv', content: Buffer.from(csvFlight(120, 1000, 'time(s)', (ms) => String(ms / 1000))) }]);
      const r = await first.app.inject({
        method: 'POST',
        url: `/api/v2/organisations/${me.orgId}/flights/upload`,
        headers: { cookie: me.cookie, 'x-csrf-token': me.csrf, 'content-type': mp.contentType },
        payload: mp.body,
      });
      expect(r.statusCode).toBe(201);
      const flightId = r.json().id as string;
      const files = (await call('GET', `/api/v2/organisations/${me.orgId}/flights/${flightId}/files`)).json() as { id: string }[];
      expect(files).toHaveLength(1);
      const row = first.ctx.db.get<{ storage_path: string }>('SELECT storage_path FROM flight_files WHERE flight_id = ?', flightId)!;
      // Recorded: in its place, nothing left below incoming/.
      expect(existsSync(first.ctx.storage.abs(row.storage_path))).toBe(true);
      expect(readdirSync(join(dataDir, 'files', 'incoming', 'logs'))).toEqual([]);
      await first.close();
      firstUp = false;
      // As a server stopped in the middle of another upload leaves it – and one stopped between the
      // commit of this log's row and moving it to its place.
      writeFileSync(join(dataDir, 'files', 'incoming', 'logs', randomUUID()), Buffer.alloc(3_000_000, 1));
      renameSync(join(dataDir, 'files', row.storage_path), join(dataDir, 'files', 'incoming', row.storage_path));
      again = await startServer({ dataDir });
      expect(readdirSync(join(dataDir, 'files', 'incoming', 'logs'))).toEqual([]);
      expect(readdirSync(join(dataDir, 'files', 'logs'))).toEqual([row.storage_path.split('/')[1]]);
      const back = await again.app.inject({
        method: 'GET',
        url: `/api/v2/organisations/${me.orgId}/flights/${flightId}/files/${files[0]!.id}/download`,
        headers: { cookie: me.cookie },
      });
      expect(back.statusCode).toBe(200);
      expect(back.body).toBe(csvFlight(120, 1000, 'time(s)', (ms) => String(ms / 1000)));
    } finally {
      if (firstUp) await first.close();
      await again?.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('files an earlier release left partly written in their place are removed once after upgrading (round-59 review, polish 1)', () => {
  it('removes those no row refers to at the first start after the upgrade, and keeps every file a row refers to', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-legacy-'));
    const servers: TestServer[] = [];
    try {
      const first = await startServer({ dataDir });
      servers.push(first);
      const me = await signup(first.app);
      const drone = (await api(first.app, me)('POST', `/api/v2/organisations/${me.orgId}/drones`, { name: 'Legacy' })).json().id as string;
      const mp = multipart({ droneId: drone }, [{ field: 'file', filename: 'kept.csv', content: Buffer.from(csvFlight(120, 1000, 'time(s)', (ms) => String(ms / 1000))) }]);
      const r = await first.app.inject({
        method: 'POST',
        url: `/api/v2/organisations/${me.orgId}/flights/upload`,
        headers: { cookie: me.cookie, 'x-csrf-token': me.csrf, 'content-type': mp.contentType },
        payload: mp.body,
      });
      expect(r.statusCode).toBe(201);
      const kept = first.ctx.db.get<{ storage_path: string }>('SELECT storage_path FROM flight_files WHERE flight_id = ?', r.json().id)!.storage_path;
      // As before migration 35 – an earlier release, which wrote uploads in their place: stopped in
      // the middle of a firmware package and of a log, it left the parts written there.
      undoMigration35(first.ctx.db);
      first.ctx.db.run('UPDATE schema_version SET version = 34');
      await first.close();
      servers.length = 0;
      const partLog = randomUUID();
      writeFileSync(join(dataDir, 'files', 'logs', partLog), Buffer.alloc(2_000_000, 3));
      writeFileSync(join(dataDir, 'files', 'firmware', randomUUID()), Buffer.alloc(1_000_000, 4));
      const upgraded = await startServer({ dataDir });
      servers.push(upgraded);
      expect(readdirSync(join(dataDir, 'files', 'logs'))).toEqual([kept.split('/')[1]]);
      expect(readdirSync(join(dataDir, 'files', 'firmware'))).toEqual([]);
      expect(upgraded.ctx.db.all('SELECT * FROM startup_tasks')).toEqual([]);
      // Done once: not at every start (this release leaves nothing in place that no row refers to).
      await upgraded.close();
      servers.length = 0;
      writeFileSync(join(dataDir, 'files', 'payload', 'later'), 'x');
      servers.push(await startServer({ dataDir }));
      expect(readdirSync(join(dataDir, 'files', 'payload'))).toEqual(['later']);
      expect(readdirSync(join(dataDir, 'files', 'logs'))).toEqual([kept.split('/')[1]]);
    } finally {
      for (const x of servers) await x.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('payload images cannot carry scripts (review defect 1)', () => {
  let flightId: string;
  const uploadImage = (filename: string, content: Buffer, type: string) => {
    const mp = multipart({}, [{ field: 'files', filename, content, type }]);
    return s.app.inject({
      method: 'POST',
      url: `/api/v2/organisations/${owner.orgId}/flights/${flightId}/images`,
      headers: { cookie: pilot.cookie, 'x-csrf-token': pilot.csrf, 'content-type': mp.contentType },
      payload: mp.body,
    });
  };

  beforeAll(async () => {
    const r = await upload(pilot, 'short.csv', csvFlight(120, 1000, 'time(s)', (ms) => String(ms / 1000)));
    expect(r.statusCode).toBe(201);
    flightId = r.json().id;
  });

  it('neutralises spreadsheet formulas in the flight CSV export', async () => {
    const evil = "=1+2+cmd|' /C calc'!A0";
    const rows = csvFlight(30, 1000, 'time(s)', (ms) => String(ms / 1000)).split('\n');
    const csv = [`${rows[0]},mode`, ...rows.slice(1).map((r, i) => `${r},${i === 5 ? evil : 'MISSION'}`)].join('\n');
    const up = await upload(pilot, 'formula.csv', csv);
    expect(up.statusCode).toBe(201);
    const out = await api(s.app, owner)('GET', `/api/v2/organisations/${owner.orgId}/flights/${up.json().id}/export?format=csv`);
    expect(out.statusCode).toBe(200);
    expect(out.body).toContain(`,'=1+2+cmd|' /C calc'!A0,`);
    expect(out.body).not.toMatch(/(^|,)=1\+2/m);
    // Numbers, including negative ones, stay numbers.
    expect(out.body.split('\n')[1]).toMatch(/^\d{4}-\d\d-\d\dT[^,]+,\d+,25\.\d+,121\.\d+,/);
  });

  it('rejects SVG and HTML whatever the declared type or file name', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(document.cookie)"><rect width="10" height="10"/></svg>');
    const svgRes = await uploadImage('photo.svg', svg, 'image/svg+xml');
    expect(svgRes.statusCode).toBe(400);
    expect(svgRes.json().message).toMatch(/Only JPEG, PNG, WebP, GIF or TIFF/);
    const disguised = await uploadImage('photo.png', Buffer.from('<html><script>alert(1)</script></html>'), 'image/png');
    expect(disguised.statusCode).toBe(400);
    const list = await api(s.app, owner)('GET', `/api/v2/organisations/${owner.orgId}/flights/${flightId}/images`);
    expect(list.json()).toHaveLength(0);
  });

  it('serves accepted images with their sniffed type inside a CSP sandbox', async () => {
    const res = await uploadImage('photo.jpg', PNG, 'image/jpeg');
    expect(res.statusCode).toBe(201);
    const img = res.json()[0];
    const get = await s.app.inject({ method: 'GET', url: `/api/v2/organisations/${owner.orgId}/flights/${flightId}/images/${img.id}`, headers: { cookie: owner.cookie } });
    expect(get.statusCode).toBe(200);
    expect(get.headers['content-type']).toBe('image/png');
    expect(get.headers['content-security-policy']).toMatch(/default-src 'none'.*sandbox/);
    expect(get.headers['x-content-type-options']).toBe('nosniff');
    expect(get.headers['content-disposition']).toMatch(/^inline; filename="photo\.jpg"/);
    expect(get.rawPayload.equals(PNG)).toBe(true);
  });
});

describe('hostile ULog files are rejected quickly (review defect 3)', () => {
  const nested = () => {
    // fan-out 30, depth 5: ≈ 24 million leaves if expanded naively
    const w = new ULogWriter(0);
    w.format('l5:float v');
    w.format('l4:l5[30] a');
    w.format('l3:l4[30] a');
    w.format('l2:l3[30] a');
    w.format('l1:l2[30] a');
    w.format('top:uint64_t timestamp;l1[30] a');
    w.subscribe('top');
    return w.toBuffer();
  };
  const wide = () => {
    // 54 001 leaves in one (otherwise valid, < 64 KiB) topic
    const w = new ULogWriter(0);
    w.format('b:uint8_t v');
    w.format('c:b[30] a');
    w.format('d:c[30] a');
    w.format('e:d[30] a');
    w.format('top:uint64_t timestamp;e[2] a');
    w.subscribe('top');
    return w.toBuffer();
  };
  const many = () => {
    // 40 subscriptions × 8 001 leaves = 320 040 leaves in total
    const w = new ULogWriter(0);
    w.format('wide:uint64_t timestamp;uint8_t[8000] a');
    for (let i = 0; i < 40; i++) w.subscribe('wide', i);
    return w.toBuffer();
  };

  it.each([
    ['nested', nested],
    ['wide', wide],
    ['many', many],
  ])('rejects the %s attack in well under a second', (_name, build) => {
    const buf = build();
    expect(buf.length).toBeLessThan(2048);
    const t0 = performance.now();
    expect(() => parseULog(buf, { include: () => true })).toThrow(ULogError);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('answers 400 to an upload and keeps serving', async () => {
    const r = await upload(pilot, 'bomb.ulg', nested());
    expect(r.statusCode).toBe(400);
    expect((await s.app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
  });
});

describe('long high-rate CSV logs (review defects 4 and 6)', () => {
  it('stores and analyses a 140 000-row 50 Hz log', async () => {
    const t0 = Date.UTC(2026, 2, 1, 8, 0, 0);
    const r = await upload(pilot, 'long.csv', csvFlight(140_000, 20, 'timestamp', (ms) => new Date(t0 + ms).toISOString()));
    expect(r.statusCode).toBe(201);
    const flight = r.json();
    expect(flight.durationS).toBeCloseTo(2800, -1);
    const analysis = await api(s.app, owner)('GET', `/api/v2/organisations/${owner.orgId}/flights/${flight.id}/analysis`);
    expect(analysis.statusCode).toBe(200);
    expect(analysis.json().metrics.durationS).toBeGreaterThan(2700);
    const file = (await api(s.app, owner)('GET', `/api/v2/organisations/${owner.orgId}/flights/${flight.id}/files`)).json()[0];
    const dl = await api(s.app, owner)('GET', `/api/v2/organisations/${owner.orgId}/flights/${flight.id}/files/${file.id}/download`);
    expect(dl.statusCode).toBe(200);
  }, 60_000);

  const duration = (csv: string) => {
    const n = normalizeCsv(csv, 0);
    return { s: (n.endedAt - n.startedAt) / 1000, events: n.events.map((e) => e.code) };
  };

  it('honours explicit time units in the header', () => {
    expect(duration(csvFlight(6000, 100, 'time(millisecond)', (ms) => String(ms))).s).toBeCloseTo(599.9, 1);
    expect(duration(csvFlight(6000, 100, 'Time (ms)', (ms) => String(ms))).s).toBeCloseTo(599.9, 1);
    expect(duration(csvFlight(6000, 100, 'time_ms', (ms) => String(ms))).s).toBeCloseTo(599.9, 1);
    expect(duration(csvFlight(6000, 100, 'time_boot_us', (ms) => String(ms * 1000))).s).toBeCloseTo(599.9, 1);
    expect(duration(csvFlight(6000, 100, 'time(s)', (ms) => String(ms / 1000))).s).toBeCloseTo(599.9, 1);
  });

  it('detects unit-less millisecond columns and reports assumptions as events', () => {
    const ms = duration(csvFlight(6000, 100, 'time', (v) => String(v)));
    expect(ms.s).toBeCloseTo(599.9, 1);
    expect(ms.events).toContain('csv_time_unit');
    const seconds = duration(csvFlight(600, 1000, 'time', (v) => String(v / 1000)));
    expect(seconds.s).toBe(599);
    expect(seconds.events).not.toContain('csv_time_unit');
    const none = duration(csvFlight(600, 1000, null, () => ''));
    expect(none.s).toBe(599);
    expect(none.events).toContain('csv_no_time');
  });

  it('rejects a present but unparseable time column instead of guessing', () => {
    const csv = csvFlight(10, 1000, 'time', (v) => (v === 5000 ? 'n/a' : String(v / 1000)));
    expect(() => normalizeCsv(csv, 0)).toThrow(LogFormatError);
    expect(() => normalizeCsv(csv, 0)).toThrow(/Row 7: cannot parse time value "n\/a"/);
  });

  it('reads a time as the instant it is – never a day that does not exist, the server’s time zone, nor beyond the years 0000–9999 (400, never a failure)', async () => {
    const t0 = Date.UTC(2026, 2, 1, 10, 0, 0);
    const log = (timeOf: (ms: number) => string, header = 'timestamp') => csvFlight(10, 1000, header, timeOf);
    const iso = (ms: number) => new Date(t0 + ms).toISOString();
    // A day that does not exist is not rolled over to another.
    expect(() => normalizeCsv(log((ms) => (ms === 3000 ? '2026-02-30T10:00:03Z' : iso(ms))), 0)).toThrow(
      /^Row 5: cannot parse time value "2026-02-30T10:00:03Z" – it is not a day and time that exists$/,
    );
    // Written without its time zone, a time is UTC in a column that says so – and no time otherwise.
    const zoneless = (ms: number) => iso(ms).slice(0, 19).replace('T', ' ');
    expect(() => normalizeCsv(log(zoneless), 0)).toThrow(/^Row 2: cannot parse time value "2026-03-01 10:00:00" – it has no time zone/);
    expect(() => normalizeCsv(log(zoneless, 'gps_time'), 0)).toThrow(/^Row 2: cannot parse time value "2026-03-01 10:00:00" – it has no time zone/);
    for (const header of ['datetime(utc)', 'Time (UTC)', 'time_utc']) {
      const n = normalizeCsv(log(zoneless, header), 0);
      expect([n.startedAt, n.endedAt, n.kind]).toEqual([t0, t0 + 9000, 'csv']);
    }
    expect(normalizeCsv(log((ms) => iso(ms).replace('Z', '+08:00')), 0).startedAt).toBe(t0 - 8 * 3_600_000);
    // A time zone in a UTC column is the one written.
    expect(normalizeCsv(log((ms) => iso(ms).replace('Z', '+08:00'), 'datetime(utc)'), 0).startedAt).toBe(t0 - 8 * 3_600_000);
    // Text that is no ISO 8601 date and time – nor one without seconds – is no time.
    expect(() => normalizeCsv(log(() => '"March 1, 2026 10:00:30"'), 0)).toThrow(/^Row 2: cannot parse time value "March 1, 2026 10:00:30" – it is not an ISO 8601 date, or a date and time \(to the second\) with its time zone$/);
    expect(() => normalizeCsv(log((ms) => iso(ms).slice(0, 16) + 'Z'), 0)).toThrow(/^Row 2: cannot parse time value "2026-03-01T10:00Z" – it is not an ISO 8601 date/);
    // An epoch beyond the year 9999 (a clock never set, or a unit other than the column says) is no time.
    expect(() => normalizeCsv(log((ms) => String(2.6e14 + ms), 'time(ms)'), 0)).toThrow(/^Row 2: cannot parse time value "260000000000000" – it is beyond the years 0000–9999 \(UTC\)$/);
    expect(() => normalizeCsv(log(() => '1e400', 'time(ms)'), 0)).toThrow(/^Row 2: cannot parse time value "1e400" – it is too large a number$/);
    expect(() => normalizeCsv(log((ms) => iso(ms).replace('2026', '+275760'), 'timestamp'), 0)).toThrow(/^Row 2: cannot parse time value/);

    // Uploaded: 400 with the reason – nothing stored, nothing listed.
    const before = (await api(s.app, owner)('GET', `/api/v2/organisations/${owner.orgId}/flights?droneId=${droneId}`)).json();
    for (const [name, content, reason] of [
      ['far.csv', log((ms) => String(8.7e15 + ms), 'time(ms)'), /Row 2: cannot parse time value "8700000000000000" – it is beyond the years 0000–9999 \(UTC\)/],
      ['epoch.csv', log((ms) => String(2.6e14 + ms), 'time(ms)'), /beyond the years 0000–9999/],
      ['rolled.csv', log((ms) => (ms === 3000 ? '2026-02-30T10:00:03Z' : iso(ms))), /is not a day and time that exists/],
      ['local.csv', log(zoneless), /has no time zone/],
      [
        'far.json',
        JSON.stringify({ format: 'athena-sky-flight', samples: [0, 1000, 2000].map((ms) => ({ t: 2.6e14 + ms, lat: HOME.lat, lon: HOME.lon })) }),
        /^Its times are beyond the years 0000–9999 \(UTC\)/,
      ],
      [
        'before.json',
        JSON.stringify({ format: 'athena-sky-flight', samples: [0, 1000, 2000].map((ms) => ({ t: -6.3e13 + ms, lat: HOME.lat, lon: HOME.lon })) }),
        /^Its times are beyond the years 0000–9999 \(UTC\)/,
      ],
    ] as const) {
      const r = await upload(pilot, name, content);
      expect(r.statusCode, name).toBe(400);
      expect(r.json().message, name).toMatch(reason);
    }
    const after = (await api(s.app, owner)('GET', `/api/v2/organisations/${owner.orgId}/flights?droneId=${droneId}`)).json();
    expect(after).toEqual(before);

    // A message of the log at such a time is left out, and said to be; the flight is kept.
    const json = (events: { t: number; message: string }[]) =>
      Buffer.from(JSON.stringify({ format: 'athena-sky-flight', samples: [0, 1000, 2000].map((ms) => ({ t: t0 + ms, lat: HOME.lat, lon: HOME.lon })), events }));
    const kept = normalizeLog(json([{ t: t0 + 500, message: 'Takeoff' }, { t: 9e15, message: 'Broken entry' }, { t: -1e15, message: 'Another' }]), 'x.json');
    expect(kept.events.map((e) => [e.t, e.code, e.message])).toEqual([
      [t0, 'log_event_times', '2 log messages at times beyond the years 0000–9999 (UTC) not imported'],
      [t0 + 500, null, 'Takeoff'],
    ]);
    expect(normalizeLog(json([{ t: t0 + 500, message: 'Takeoff' }]), 'x.json').events.map((e) => e.message)).toEqual(['Takeoff']);
    const r = await upload(pilot, 'events.json', json([{ t: t0 + 500, message: 'Takeoff' }, { t: 9e15, message: 'Broken entry' }]));
    expect(r.statusCode).toBe(201);
    const events = (await api(s.app, owner)('GET', `/api/v2/organisations/${owner.orgId}/flights/${r.json().id}/events`)).json();
    expect(events.map((e: { message: string }) => e.message)).toEqual(['1 log message at times beyond the years 0000–9999 (UTC) not imported', 'Takeoff']);
  });
});

describe('anomaly detection against history (review defect 7)', () => {
  const flight = (imbalance: number): FlightSampleDto[] =>
    Array.from({ length: 300 }, (_, i) => ({
      t: i * 1000,
      ...destinationPoint(HOME, 0, i * 5),
      altMsl: 40,
      altRel: i < 5 || i > 295 ? 0 : 30,
      groundSpeed: 5,
      climbRate: 0,
      heading: 0,
      roll: 0,
      pitch: 0,
      yaw: 0,
      batteryPct: 100 - i * 0.1,
      voltage: 24,
      current: 15,
      satellites: 14,
      hdop: 0.7,
      mode: 'MISSION',
      armed: true,
      vibration: 8,
      motors: [0.5 * (1 + imbalance), 0.5, 0.5, 0.5],
    }));

  it('does not turn a tiny change of a constant metric into an absurd critical alarm', () => {
    const history = Array.from({ length: 10 }, () => ({ motorImbalance: 0, vibrationMean: 8, meanCurrentA: 15, batteryRatePctPerMin: 6 }));
    const r = analyzeFlight({ samples: flight(0.04), events: [], history });
    expect(r.metrics.motorImbalance).toBeCloseTo(0.04, 2);
    expect(r.metrics.motorImbalanceZ).toBeCloseTo(2, 0);
    expect(r.findings.filter((f) => f.code.startsWith('anomaly_'))).toEqual([]);
  });

  it('still flags a real deviation from the drone history', () => {
    const history = Array.from({ length: 10 }, (_, i) => ({ motorImbalance: 0.02 + (i % 2) * 0.005 }));
    const r = analyzeFlight({ samples: flight(0.2), events: [], history });
    const f = r.findings.find((x) => x.code === 'anomaly_motorImbalance');
    expect(f?.severity).toBe('critical');
    expect(f!.metric!).toBeLessThan(99);
  });
});

describe('analytics period cap (review defect 9)', () => {
  it('refuses multi-century ranges and accepts a year, or two (as its heatmap and trends)', async () => {
    const call = api(s.app, owner);
    const huge = await call('GET', `/api/v2/organisations/${owner.orgId}/analytics/dashboard?from=0001-01-01&to=9999-12-30`);
    expect(huge.statusCode).toBe(400);
    expect(huge.json().message).toMatch(/cannot exceed 731 days/);
    const year = await call('GET', `/api/v2/organisations/${owner.orgId}/analytics/dashboard?from=2026-01-01&to=2026-12-31`);
    expect(year.statusCode).toBe(200);
    expect(year.json().flightsPerDay.length).toBeGreaterThanOrEqual(364);
    expect(year.json().flightsPerDay.length).toBeLessThanOrEqual(366);
    // Two whole calendar days of years (731 days, from midnight to the end of the last day) – also
    // with the hour a period gains where daylight saving time ends – but not a day more.
    const two = await call('GET', `/api/v2/organisations/${owner.orgId}/analytics/dashboard?from=2024-01-01T00:00:00.000Z&to=2025-12-31T23:59:59.999Z`);
    expect(two.statusCode).toBe(200);
    expect(two.json().flightsPerDay).toHaveLength(731);
    expect((await call('GET', `/api/v2/organisations/${owner.orgId}/analytics/dashboard?from=2024-01-01T00:00:00.000Z&to=2026-01-01T00:59:59.999Z`)).statusCode).toBe(200);
    expect((await call('GET', `/api/v2/organisations/${owner.orgId}/analytics/dashboard?from=2024-01-01T00:00:00.000Z&to=2026-01-01T23:59:59.999Z`)).statusCode).toBe(400);
  });

  it('takes dates of the years 0000–9999 only – none beyond fails (500) or is compared out of order', async () => {
    const call = api(s.app, owner);
    const org = `/api/v2/organisations/${owner.orgId}`;
    const paths = ['analytics/dashboard', 'analytics/drones-operators', 'analytics/locations', 'flights', 'reports/flights/count', 'reports/flights', 'analytics/heatmap', 'analytics/trends?metric=routeMeanM', 'schedules'];
    const q = (p: string) => (p.includes('?') ? `${p}&` : `${p}?`);
    for (const p of paths) {
      const path = q(p);
      // The earliest dates JavaScript knows (the default start, a period before them, is no date),
      // the last, and the first and last days of the years 0000 and 9999 (a day in some time zone
      // of another year): refused as such.
      for (const to of ['-271821-04-20T00:00:00.000Z', '-271821-04-27T00:00:00.000Z', '+275760-09-13T00:00:00.000Z', '-000001-12-31T00:00:00.000Z', '+010000-01-01T00:00:00.000Z', '0000-01-01T23:59:59.999Z', '9999-12-31T00:00:00.000Z']) {
        const res = await call('GET', `${org}/${path}to=${encodeURIComponent(to)}`);
        expect(res.statusCode, `${p} to=${to}`).toBe(400);
        expect(res.json().message).toBe('to must be a date from 0000-01-02 to 9999-12-30');
      }
      const from = await call('GET', `${org}/${path}from=${encodeURIComponent('+010000-01-01T00:00:00.000Z')}&to=${encodeURIComponent('+010000-01-02T00:00:00.000Z')}`);
      expect(from.statusCode, p).toBe(400);
      expect((await call('GET', `${org}/${path}from=${encodeURIComponent('0000-01-02T00:00:00.000Z')}&to=${encodeURIComponent('0000-01-15T00:00:00.000Z')}`)).statusCode, p).toBe(200);
      expect((await call('GET', `${org}/${path}from=${encodeURIComponent('9999-12-01T00:00:00.000Z')}&to=${encodeURIComponent('9999-12-30T23:59:59.999Z')}`)).statusCode, p).toBe(200);
      // The default period ending in the first days of the year 0000 starts with them.
      if (p !== 'schedules') expect((await call('GET', `${org}/${path}to=${encodeURIComponent('0000-01-15T00:00:00.000Z')}`)).statusCode, p).toBe(200);
    }
    // Its days – also in a time zone a day away from UTC – with four-digit years, in order.
    for (const tz of ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const days = (await call('GET', `${org}/analytics/dashboard?to=${encodeURIComponent('0000-01-15T23:59:59.999Z')}&tz=${tz}`)).json().flightsPerDay.map((d: { date: string }) => d.date);
      expect(days[0], tz).toMatch(/^0000-01-0[12]$/);
      expect(days.length, tz).toBeGreaterThanOrEqual(14);
      expect(days.every((d: string) => /^0000-01-\d\d$/.test(d)), tz).toBe(true);
      expect([...days].sort(), tz).toEqual(days);
      const late = (await call('GET', `${org}/analytics/dashboard?from=${encodeURIComponent('9999-12-20T00:00:00.000Z')}&to=${encodeURIComponent('9999-12-30T23:59:59.999Z')}&tz=${tz}`)).json().flightsPerDay.map((d: { date: string }) => d.date);
      expect(late.every((d: string) => /^9999-12-\d\d$/.test(d)), tz).toBe(true);
      expect(late.length, tz).toBeGreaterThanOrEqual(11);
    }
  });
});

describe('outbound requests cannot reach private networks (review defect 10)', () => {
  let local: Server;
  let port: number;
  beforeAll(async () => {
    local = createServer((_req, res) => res.writeHead(200).end('internal'));
    await new Promise<void>((r) => local.listen(0, '127.0.0.1', () => r()));
    port = (local.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => local.close(() => r())));

  it('classifies IPv4-mapped and embedded IPv6 forms as private', () => {
    for (const ip of ['::ffff:a9fe:a9fe', '::ffff:169.254.169.254', '::ffff:7f00:1', '[::ffff:7f00:1]', '::1', '::', 'fe80::1%eth0', 'fd12::1', '64:ff9b::a9fe:a9fe', '2002:a9fe:a9fe::1', '127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254', '0.0.0.0']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8']) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('rejects literal mapped addresses and hostnames resolving to loopback', async () => {
    await expect(assertPublicTarget(new URL('http://[::ffff:169.254.169.254]/latest/meta-data'), false)).rejects.toThrow(/private or loopback/);
    await expect(assertPublicTarget(new URL(`http://localhost:${port}/`), false)).rejects.toThrow(/private or loopback/);
    // the connect-time check (DNS rebinding) blocks the request itself
    await expect(safeFetch(false)(`http://localhost:${port}/`)).rejects.toThrow();
    expect(await (await safeFetch(true)(`http://localhost:${port}/`)).text()).toBe('internal');
  });

  it('never delivers a webhook to a mapped-IPv6 loopback address', async () => {
    const strict = await startServer({ allowPrivateTargets: false });
    try {
      const o = await signup(strict.app);
      const call = api(strict.app, o);
      // Refused when saved …
      const refused = await call('POST', `/api/v2/organisations/${o.orgId}/webhooks`, { url: `http://[::ffff:7f00:1]:${port}/x`, events: ['flight.ended'] });
      expect(refused.statusCode).toBe(400);
      // … and when delivering, should the address change behind a name later.
      const hook = await call('POST', `/api/v2/organisations/${o.orgId}/webhooks`, { url: 'https://8.8.8.8/x', events: ['flight.ended'] });
      expect(hook.statusCode).toBe(201);
      strict.ctx.db.run('UPDATE webhooks SET url = ? WHERE id = ?', `http://[::ffff:7f00:1]:${port}/x`, hook.json().id);
      strict.ctx.webhooks.invalidate(o.orgId);
      const test = await call('POST', `/api/v2/organisations/${o.orgId}/webhooks/${hook.json().id}/test`);
      const d = await waitFor(async () => {
        const list = (await call('GET', `/api/v2/organisations/${o.orgId}/webhooks/${hook.json().id}/deliveries`)).json();
        return list.find((x: any) => x.id === test.json().deliveryId && x.error);
      });
      expect(d.delivered).toBe(false);
      expect(d.error).toMatch(/private or loopback/);
    } finally {
      await strict.close();
    }
  });
});

describe('authorisation list order', () => {
  it('lists the most recently requested authorisation first', async () => {
    const call = api(s.app, owner);
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const geometry = { kind: 'cylinder', center: destinationPoint(HOME, 200, 3000), radiusM: 50 };
    const first = await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/authorizations`, { geometry, maxAltM: 50, startAt: at(48), endAt: at(49) });
    const second = await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/authorizations`, { geometry, maxAltM: 50, startAt: at(24), endAt: at(25) });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    const list = (await call('GET', `/api/v2/organisations/${owner.orgId}/airspace/authorizations`)).json();
    expect(list.slice(0, 2).map((a: any) => a.id)).toEqual([second.json().id, first.json().id]);
  });
});

describe('live sockets follow membership, role, session and token changes (review defect 8)', () => {
  let client: LinkClient;
  let liveDroneId: string;
  const closeCode = (v: Viewer) => new Promise<number>((r) => v.ws.on('close', (code) => r(code)));
  /** Code and reason: "session ended" when what ended the session closed it (the periodic check says "authentication expired"). */
  const closedWith = (v: Viewer) => new Promise<[number, string]>((r) => v.ws.on('close', (code: number, reason: Buffer) => r([code, reason.toString()])));

  beforeAll(async () => {
    const created = (await api(s.app, owner)('POST', `/api/v2/organisations/${owner.orgId}/drones`, { name: 'Live-1' })).json();
    liveDroneId = created.id;
    client = new LinkClient({ url: `${s.wsBase}/api/v2/link`, key: created.linkKey, drone: new VirtualDrone({ home: HOME, groundAltMsl: 10, seed: 3 }), timeScale: 4 });
    client.start();
  });
  afterAll(async () => {
    await client.stop();
  });

  it('applies a role downgrade to an open socket and removes access on member deletion', async () => {
    const member = await signup(s.app, { name: 'Mia Member' });
    await addMember(s.app, owner, member, 'pilot');
    const v = new Viewer(`${s.wsBase}/api/v2/live?org=${owner.orgId}`, { cookie: member.cookie, origin: s.baseUrl });
    await v.opened;
    await v.wait((m) => m.type === 'hello' && m.canControl === true);
    await waitFor(() => [...v.messages].reverse().find((m) => (m.type === 'snapshot' && m.drones.some((d: any) => d.droneId === liveDroneId && d.online)) || (m.type === 'status' && m.drone.droneId === liveDroneId && m.drone.online)));

    await api(s.app, owner)('PATCH', `/api/v2/organisations/${owner.orgId}/members/${member.userId}`, { role: 'viewer' });
    await v.wait((m) => m.type === 'hello' && m.canControl === false);
    v.send({ type: 'command', droneId: liveDroneId, command: 'arm', requestId: 'r-downgraded' });
    const ack = await v.wait((m) => m.type === 'ack' && m.requestId === 'r-downgraded');
    expect(ack.result).toBe('rejected');
    expect(ack.message).toMatch(/cannot control/);

    const closed = closeCode(v);
    await api(s.app, owner)('DELETE', `/api/v2/organisations/${owner.orgId}/members/${member.userId}`);
    expect(await closed).toBe(4403);
  });

  it('re-checks membership on every command even without a role-change notification', async () => {
    const member = await signup(s.app, { name: 'Sam Silent' });
    await addMember(s.app, owner, member, 'pilot');
    const v = new Viewer(`${s.wsBase}/api/v2/live?org=${owner.orgId}`, { cookie: member.cookie, origin: s.baseUrl });
    await v.opened;
    await v.wait((m) => m.type === 'hello');
    // membership removed directly in the database (e.g. by another server process)
    s.ctx.db.run('DELETE FROM memberships WHERE org_id = ? AND user_id = ?', owner.orgId, member.userId);
    const closed = closeCode(v);
    v.send({ type: 'command', droneId: liveDroneId, command: 'arm', requestId: 'r-removed' });
    expect(await closed).toBe(4403);
    expect(v.find((m) => m.type === 'ack' && m.requestId === 'r-removed')).toBeUndefined();
  });

  it('closes sockets of a session that logs out and of a revoked API token', async () => {
    const login = await s.app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: { email: owner.email, password: 'correct-horse-battery' } });
    const second = { cookie: cookieHeader(login.headers['set-cookie']), csrf: login.json().csrfToken };
    const bySession = new Viewer(`${s.wsBase}/api/v2/live?org=${owner.orgId}`, { cookie: second.cookie, origin: s.baseUrl });
    await bySession.opened;
    const sessionClosed = closedWith(bySession);
    await s.app.inject({ method: 'POST', url: '/api/v2/auth/logout', headers: { cookie: second.cookie, 'x-csrf-token': second.csrf } });
    expect(await sessionClosed).toEqual([4401, 'session ended']);

    const token = (await api(s.app, owner)('POST', '/api/v2/tokens', { name: 'ops', orgId: owner.orgId })).json();
    const byToken = new Viewer(`${s.wsBase}/api/v2/live?org=${owner.orgId}`, { authorization: `Bearer ${token.token}` });
    await byToken.opened;
    await byToken.wait((m) => m.type === 'hello');
    const tokenClosed = closedWith(byToken);
    await api(s.app, owner)('DELETE', `/api/v2/tokens/${token.id}`);
    expect(await tokenClosed).toEqual([4401, 'session ended']);
  });
});

describe('pluggable airspace providers (external GeoJSON feed)', () => {
  let feed: TestServer;
  let o: Session;
  let p: Session;
  let feedStatus = 200;
  const feedUrl = 'https://airspace.example.org/uas-zones.geojson?api_key=feed-secret-123';
  const center = destinationPoint(HOME, 45, 5000);
  const square = [0, 90, 180, 270, 0].map((b) => destinationPoint(center, b + 45, 400)).map((q) => [q.lon, q.lat]);
  const geojson = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', id: 'TW-R-17', properties: { name: 'Restricted area R17', type: 'restricted', floor: 0, ceiling: 300 }, geometry: { type: 'Polygon', coordinates: [square] } },
      { type: 'Feature', properties: { name: 'Broken' }, geometry: { type: 'MultiPoint', coordinates: [] } },
    ],
  };
  const fetchImpl: typeof fetch = async (input) => {
    if (String(input) !== feedUrl) return new Response('not found', { status: 404 });
    return feedStatus === 200 ? new Response(JSON.stringify(geojson), { status: 200, headers: { 'content-type': 'application/geo+json' } }) : new Response('down', { status: feedStatus });
  };

  beforeAll(async () => {
    feed = await startServer({ fetchImpl, config: { airspaceFeeds: [{ id: 'caa', name: 'CAA UAS zones', url: feedUrl, refreshMinutes: 60 }] } });
    o = await signup(feed.app, { name: 'Feed Owner' });
    p = await signup(feed.app, { name: 'Feed Pilot' });
    await addMember(feed.app, o, p, 'pilot');
  });
  afterAll(async () => {
    await feed.close();
  });

  it('loads the feed, reports its status and serves its zones read-only to every organisation', async () => {
    const call = api(feed.app, o);
    const status = await waitFor(async () => (await call('GET', '/api/v2/airspace/providers')).json().find((x: any) => x.id === 'caa' && x.lastFetchAt));
    expect(status).toMatchObject({ kind: 'geojson-feed', name: 'CAA UAS zones', zoneCount: 1, skipped: 1, lastError: null });
    // What was skipped, and why.
    expect(status.issues).toEqual([expect.stringMatching(/^Skipped Broken: unsupported geometry MultiPoint/)]);
    // Any signed-in account can list the feeds: the key in the address is not shown.
    expect(status.url).toBe('https://airspace.example.org/…');
    expect(JSON.stringify((await api(feed.app, p)('GET', '/api/v2/airspace/providers')).json())).not.toContain('feed-secret-123');
    expect(feedOrigin('https://user:pw@feeds.example.com:8443/v1/KEY/zones')).toBe('https://feeds.example.com:8443/…');
    expect(feedOrigin('https://feeds.example.com')).toBe('https://feeds.example.com');
    const zones = (await call('GET', `/api/v2/organisations/${o.orgId}/airspace/zones`)).json();
    const z = zones.find((x: any) => x.name === 'Restricted area R17');
    expect(z).toMatchObject({ id: 'feed:caa:TW-R-17', source: 'feed:caa', readOnly: true, ceilingM: 300 });
    expect((await call('PATCH', `/api/v2/organisations/${o.orgId}/airspace/zones/${z.id}`, { name: 'x' })).statusCode).toBe(409);
    expect((await call('DELETE', `/api/v2/organisations/${o.orgId}/airspace/zones/${z.id}`)).statusCode).toBe(409);
  });

  it('includes feed zones in airspace checks and authorisations', async () => {
    const call = api(feed.app, p);
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const body = { geometry: { kind: 'cylinder', center, radiusM: 100 }, maxAltM: 60, startAt: at(1), endAt: at(2) };
    const check = (await call('POST', `/api/v2/organisations/${o.orgId}/airspace/check`, body)).json();
    expect(check.verdict).toBe('blocked');
    expect(check.conflicts.map((c: any) => c.name)).toContain('Restricted area R17');
    const auth = (await call('POST', `/api/v2/organisations/${o.orgId}/airspace/authorizations`, body)).json();
    expect(auth.status).toBe('rejected');
  });

  it('keeps serving the last good copy when the feed fails; manual refreshes are throttled', async () => {
    feedStatus = 503;
    // the feed was downloaded less than a minute ago: a manual refresh is a no-op
    const throttled = (await api(feed.app, p)('POST', '/api/v2/airspace/providers/caa/refresh')).json();
    expect(throttled).toMatchObject({ lastError: null, zoneCount: 1 });
    await (feed.ctx.airspace.provider('caa') as GeoJsonFeedProvider).refresh();
    const after = (await api(feed.app, o)('GET', '/api/v2/airspace/providers')).json().find((x: any) => x.id === 'caa');
    expect(after).toMatchObject({ lastError: 'HTTP 503', zoneCount: 1 });
    expect((await api(feed.app, o)('GET', `/api/v2/organisations/${o.orgId}/airspace/zones`)).json().some((x: any) => x.id === 'feed:caa:TW-R-17')).toBe(true);
    expect((await api(feed.app, o)('POST', '/api/v2/airspace/providers/org/refresh')).statusCode).toBe(404);
    feedStatus = 200;
  });

  it('validates ATHENA_AIRSPACE_FEEDS', () => {
    expect(parseAirspaceFeeds(undefined)).toEqual([]);
    expect(parseAirspaceFeeds('[{"id":"caa","url":"https://x.example/z.json"}]')).toEqual([{ id: 'caa', name: 'caa', url: 'https://x.example/z.json', refreshMinutes: 60 }]);
    expect(() => parseAirspaceFeeds('{')).toThrow(/JSON array/);
    expect(() => parseAirspaceFeeds('[{"id":"Bad Id","url":"https://x.example"}]')).toThrow(/slug/);
    expect(() => parseAirspaceFeeds('[{"id":"org","url":"https://x.example"}]')).toThrow(/slug/);
    expect(() => parseAirspaceFeeds('[{"id":"a","url":"ftp://x.example"}]')).toThrow(/http/);
    expect(() => parseAirspaceFeeds('[{"id":"a","url":"https://x.example"},{"id":"a","url":"https://y.example"}]')).toThrow(/duplicate/);
  });
});

describe('rate limits behind a reverse proxy', () => {
  it('believes X-Forwarded-For only from a proxy on this host or a private network', async () => {
    expect(trustProxyOf('0')).toBe(false);
    expect(trustProxyOf('')).toBe(false);
    expect(trustProxyOf('1')).toBe('loopback, linklocal, uniquelocal');
    expect(trustProxyOf(' 10.0.0.2 ,10.0.0.3/32 ')).toBe('10.0.0.2, 10.0.0.3/32');
    const srv = await startServer({ config: { authRateLimitPerMin: 5, trustProxy: trustProxyOf('1') } });
    try {
      const login = (remoteAddress: string, forwardedFor: string) =>
        srv.app.inject({
          method: 'POST',
          url: '/api/v2/auth/login',
          remoteAddress,
          headers: { 'x-forwarded-for': forwardedFor },
          payload: { email: 'nobody@example.com', password: 'not-the-password' },
        });
      // A client reaching the app directly from the internet cannot pose as many others.
      const direct: number[] = [];
      for (let i = 0; i < 8; i++) direct.push((await login('203.0.113.9', `198.51.100.${i}`)).statusCode);
      expect(direct).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
      // Through the proxy (on the private network), every client has a limit of its own.
      const proxied: number[] = [];
      for (let i = 0; i < 8; i++) proxied.push((await login('172.18.0.5', `198.51.100.${i}`)).statusCode);
      expect(proxied.every((c) => c === 401)).toBe(true);
    } finally {
      await srv.close();
    }
  });
});

describe('the drones the live hub holds (nothing read per drone)', () => {
  it('lists the connected drones by name as the database orders them – a replaced connection once, a deleted or closed one not – and every drone in the snapshot', async () => {
    const WebSocket = (await import('ws')).default;
    const boss = await signup(s.app, { name: 'Hub Owner' });
    const stranger = await signup(s.app, { name: 'Other Organisation' });
    const make = async (session: Session, name: string) => (await api(s.app, session)('POST', `/api/v2/organisations/${session.orgId}/drones`, { name })).json() as { id: string; linkKey: string };
    const b = await make(boss, 'a-drone');
    const a = await make(boss, 'B-drone');
    await make(boss, 'c-drone');
    const x = await make(stranger, 'X-drone');
    const open = async (key: string) => {
      const ws = new WebSocket(`${s.wsBase}/api/v2/link`, { headers: { authorization: `Bearer ${key}` } });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      return ws;
    };
    const online = async () => (await api(s.app, boss)('GET', `/api/v2/organisations/${boss.orgId}/online`)).json().drones.map((d: any) => `${d.name}:${d.online}`) as string[];
    const linkB = await open(b.linkKey);
    const linkA = await open(a.linkKey);
    const linkX = await open(x.linkKey);
    await waitFor(async () => (await online()).length === 2);
    // Upper case before lower case (BINARY – not as a locale orders them), and only this organisation's.
    expect(await online()).toEqual(['B-drone:true', 'a-drone:true']);
    // The dashboard counts the connected drones of the fleet asked for.
    const fleet = (await api(s.app, boss)('POST', `/api/v2/organisations/${boss.orgId}/fleets`, { name: 'Night shift' })).json();
    expect((await api(s.app, boss)('PATCH', `/api/v2/organisations/${boss.orgId}/drones/${a.id}`, { fleetId: fleet.id })).statusCode).toBe(200);
    const dashOnline = async (q: string) => (await api(s.app, boss)('GET', `/api/v2/organisations/${boss.orgId}/analytics/dashboard${q}`)).json().totals.dronesOnline;
    expect(await dashOnline('')).toBe(2);
    expect(await dashOnline(`?fleetId=${fleet.id}`)).toBe(1);
    const v = new Viewer(`${s.wsBase}/api/v2/live?org=${boss.orgId}`, { cookie: boss.cookie, origin: s.baseUrl });
    await v.opened;
    const snapshot = await v.wait((m) => m.type === 'snapshot');
    expect(snapshot.drones.map((d: any) => `${d.name}:${d.online}`)).toEqual(['B-drone:true', 'a-drone:true', 'c-drone:false']);
    // A newer connection of the same drone replaces the older one: listed once, also once the older one closed.
    const replaced = new Promise<number>((resolve) => linkB.once('close', (code) => resolve(code)));
    const linkB2 = await open(b.linkKey);
    expect(await replaced).toBe(4409);
    expect(await online()).toEqual(['B-drone:true', 'a-drone:true']);
    // A deleted drone is not listed, even while its link is still closing.
    const removed = new Promise<number>((resolve) => linkA.once('close', (code) => resolve(code)));
    s.ctx.hub.removeDrone(a.id);
    expect(s.ctx.hub.onlineDroneStates(boss.orgId).map((d) => d.name)).toEqual(['a-drone']);
    expect(s.ctx.hub.connectedDrones(boss.orgId).map((d) => d.name)).toEqual(['a-drone']);
    expect(await removed).toBe(4410);
    expect(await online()).toEqual(['a-drone:true']);
    linkB2.close();
    await waitFor(async () => (await online()).length === 0);
    v.close();
    linkX.close();
  });
});

describe('the write-ahead log is checkpointed in a thread of its own', () => {
  it('writes never checkpoint (the thread does, the database file grows) – and SQLite checkpoints again should the thread stop', async () => {
    const { openDb } = await import('../src/db/database');
    const dir = mkdtempSync(join(tmpdir(), 'athena-wal-'));
    const file = join(dir, 'athena.db');
    const db = openDb(file);
    try {
      expect(db.get<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint')!.wal_autocheckpoint).toBe(0);
      db.exec('CREATE TABLE blob_rows (id INTEGER PRIMARY KEY, v TEXT)');
      await new Promise((r) => setTimeout(r, 1200));
      const before = statSync(file).size;
      // ~5 MB in many small writes (SQLite alone would checkpoint every ~4 MB): none of them copies
      // the log into the database file itself.
      for (let i = 0; i < 2500; i++) db.run('INSERT INTO blob_rows (v) VALUES (?)', 'x'.repeat(2000));
      expect(statSync(file).size).toBe(before);
      await waitFor(() => statSync(file).size > before + 3_000_000, 10_000);
      // The thread is gone: SQLite's own checkpoints again.
      const worker = (db as unknown as { checkpointer: { terminate(): Promise<number> } }).checkpointer;
      await worker.terminate();
      await waitFor(() => db.get<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint')!.wal_autocheckpoint === 1000, 5000);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('dates as they are written, and lists as they were when asked for (round 51)', () => {
  it('takes a date, or a date and time with its time zone, however it is written – never a day or a time that does not exist (400, never rolled over nor a failure)', async () => {
    // The same instant however it is written.
    for (const text of ['2026-03-01T10:00:00Z', '2026-03-01T10:00:00.000Z', '2026-03-01T18:00:00+08:00', '2026-03-01T18:00:00+0800', '2026-03-01T18:00:00+08', '2026-03-01t10:00:00z', '2026-03-01 10:00:00Z', '2026-03-01T05:30:00-04:30', '2026-03-01T10:00:00.000000000Z']) {
      expect(isoInstant(text), text).toBe('2026-03-01T10:00:00.000Z');
    }
    expect(isoInstant('2024-02-29')).toBe('2024-02-29T00:00:00.000Z');
    expect(isoInstant('0000-02-29T00:00:00Z')).toBe('0000-02-29T00:00:00.000Z');
    expect(isoInstant('0050-03-01')).toBe('0050-03-01T00:00:00.000Z');
    // The first and the last instant of the years 0000–9999 in UTC – however written.
    expect(isoInstant('0000-01-01T00:00:00Z')).toBe('0000-01-01T00:00:00.000Z');
    expect(isoInstant('0000-01-01T01:00:00+01:00')).toBe('0000-01-01T00:00:00.000Z');
    expect(isoInstant('9999-12-31T23:59:59.999Z')).toBe('9999-12-31T23:59:59.999Z');
    expect(isoInstant('9999-12-31T09:59:59.999-14:00')).toBe('9999-12-31T23:59:59.999Z');
    // Days and times that do not exist, a time without its zone (the server's own would be taken) or
    // its seconds (a body's `date-time` has them), and other text.
    for (const text of ['2026-02-29', '2026-02-30T00:00:00Z', '2026-04-31', '2100-02-29', '0050-02-29', '2026-13-01', '2026-00-10', '2026-03-00', '2026-03-01T24:00:00Z', '2026-03-01T10:60:00Z', '2026-03-01T10:00:60Z', '2026-03-01T23:59:60Z', '2026-03-01T10:00:00', '2026-03-01T10:00Z', '2026-03-01T05:30-04:30', '2026-03-01T10:00:00+15:00', '2026-03-01T10:00:00+08:60', 'March 1, 2026', '1772359200000', '']) {
      expect(isoInstant(text), text).toBeNull();
    }
    // Days that exist, at an instant beyond the years 0000–9999 in UTC (as text, '+010000-…' and
    // '-000001-…' would order before every other time).
    for (const text of ['9999-12-31T23:00:00-14:00', '9999-12-31T10:00:00-14:00', '0000-01-01T00:00:00+01:00', '0000-01-01T13:59:59+14:00']) {
      expect(isoInstant(text), text).toBeNull();
    }
    const call = api(s.app, owner);
    const org = `/api/v2/organisations/${owner.orgId}`;
    for (const p of ['analytics/dashboard', 'flights', 'reports/flights/count']) {
      // (A time to the second, as a body's `date-time` is: not 10:00Z.)
      for (const q of ['from=2026-02-30', 'from=2026-02-29&to=2026-03-02', 'to=2026-04-31T10:00:00Z', `to=${encodeURIComponent('2026-03-01T24:00:00Z')}`, 'to=2026-03-01T10:00:00', 'to=2026-03-01T10:00Z', `to=${encodeURIComponent('2026-03-01T05:30-04:30')}`]) {
        const res = await call('GET', `${org}/${p}?${q}`);
        expect(res.statusCode, `${p}?${q}`).toBe(400);
        expect(res.json().message, `${p}?${q}`).toMatch(/must be an ISO 8601 date/);
      }
      const leap = await call('GET', `${org}/${p}?from=2024-02-29&to=2024-03-01`);
      expect(leap.statusCode, p).toBe(200);
      // A period's end written with an offset of hours alone: the instant it is.
      const z = await call('GET', `${org}/${p}?from=2026-01-01&to=${encodeURIComponent('2026-03-01T10:00:00Z')}`);
      const offset = await call('GET', `${org}/${p}?from=2026-01-01&to=${encodeURIComponent('2026-03-01T18:00:00+08')}`);
      expect(offset.statusCode, p).toBe(200);
      expect(offset.body, p).toBe(z.body);
    }
    // Times sent in a body: as the instant they are – one the schema takes but no day or time has, refused.
    const record = await call('POST', `${org}/drones/${droneId}/maintenance/records`, { title: 'Props', doneAt: '2026-03-01T18:00:00+08' });
    expect(record.statusCode).toBe(201);
    expect(record.json().doneAt).toBe('2026-03-01T10:00:00.000Z');
    const leapSecond = await call('POST', `${org}/drones/${droneId}/maintenance/records`, { title: 'Props', doneAt: '2026-03-01T23:59:60Z' });
    expect(leapSecond.statusCode).toBe(400);
    for (const doneAt of ['9999-12-31T23:00:00-14:00', '0000-01-01T00:00:00+01:00']) {
      const beyond = await call('POST', `${org}/drones/${droneId}/maintenance/records`, { title: 'Props', doneAt });
      expect(beyond.statusCode, doneAt).toBe(400);
      expect(beyond.json().message, doneAt).toBe('doneAt must be a date of the years 0000 to 9999 (UTC)');
    }
    const mission = (
      await call('POST', `${org}/missions`, {
        name: 'Dated',
        plan: { home: { ...HOME, alt: 0 }, items: [{ type: 'takeoff', alt: 30 }, { type: 'waypoint', ...destinationPoint(HOME, 45, 100), alt: 30 }, { type: 'rtl' }], rallyPoints: [], defaultSpeed: 8, defaultAlt: 30 },
      })
    ).json();
    const scheduled = await call('POST', `${org}/schedules`, { missionId: mission.id, droneId, plannedAt: '2031-03-01T18:00:00+08' });
    expect(scheduled.statusCode).toBe(201);
    expect(scheduled.json().plannedAt).toBe('2031-03-01T10:00:00.000Z');
    const moved = await call('PATCH', `${org}/schedules/${scheduled.json().id}`, { plannedAt: '2031-03-02T18:00:00+0800' });
    expect(moved.json().plannedAt).toBe('2031-03-02T10:00:00.000Z');
    expect((await call('PATCH', `${org}/schedules/${scheduled.json().id}`, { plannedAt: '2031-03-02T23:59:60Z' })).statusCode).toBe(400);
    const check = await call('POST', `${org}/missions/${mission.id}/airspace-check`, { startAt: '2031-03-01T18:00:00+08', endAt: '2031-03-01T23:59:60Z' });
    expect(check.statusCode).toBe(400);
    // A zone's active window: kept as the instants it is – and so active then (one kept as it was sent
    // by an earlier release, read as the instant it is).
    const square = { kind: 'polygon', polygon: [HOME, destinationPoint(HOME, 0, 300), destinationPoint(HOME, 90, 300)] };
    const zone = await call('POST', `${org}/airspace/zones`, { name: 'Show', type: 'temporary', geometry: square, activeFrom: '2031-03-01T18:00:00+08', activeTo: '2031-03-01T20:00:00+0800' });
    expect(zone.statusCode).toBe(201);
    expect(zone.json()).toMatchObject({ activeFrom: '2031-03-01T10:00:00.000Z', activeTo: '2031-03-01T12:00:00.000Z' });
    const patched = await call('PATCH', `${org}/airspace/zones/${zone.json().id}`, { activeTo: '2031-03-01T21:00:00+08' });
    expect(patched.json()).toMatchObject({ activeFrom: '2031-03-01T10:00:00.000Z', activeTo: '2031-03-01T13:00:00.000Z' });
    expect((await call('PATCH', `${org}/airspace/zones/${zone.json().id}`, { activeTo: '2031-03-01T09:00:00+08' })).json().message).toBe('activeTo must be after activeFrom');
    s.ctx.db.run('UPDATE airspace_zones SET active_from = ?, active_to = ? WHERE id = ?', '2031-03-01T18:00:00+08', '2031-03-01T21:00:00+08', zone.json().id);
    s.ctx.airspace.invalidate(owner.orgId);
    const zones = (await call('GET', `${org}/airspace/zones`)).json() as { id: string; activeFrom: string; activeTo: string }[];
    expect(zones.find((z) => z.id === zone.json().id)).toMatchObject({ activeFrom: '2031-03-01T10:00:00.000Z', activeTo: '2031-03-01T13:00:00.000Z' });
    const during = (await call('POST', `${org}/missions/${mission.id}/airspace-check`, { startAt: '2031-03-01T11:00:00Z', endAt: '2031-03-01T11:30:00Z' })).json();
    const after = (await call('POST', `${org}/missions/${mission.id}/airspace-check`, { startAt: '2031-03-01T14:00:00Z', endAt: '2031-03-01T14:30:00Z' })).json();
    expect(JSON.stringify(during)).toContain(zone.json().id);
    expect(JSON.stringify(after)).not.toContain(zone.json().id);
  });

  it('lists the notifications before a moment however it is written, and marks them read up to now at most', async () => {
    const member = await signup(s.app, { name: 'Nora Notes' });
    const call = api(s.app, member);
    const org = `/api/v2/organisations/${member.orgId}`;
    const add = (at: string) =>
      s.ctx.db.run("INSERT INTO notifications (id, org_id, created_at, level, category, code, title, message) VALUES (?, ?, ?, 'warning', 'drone', 'x', 'x', 'x')", randomUUID(), member.orgId, at);
    for (let i = 0; i < 12; i++) add(new Date(Date.parse('2026-03-01T09:54:00.000Z') + i * 60_000).toISOString());
    const listed = async (before: string) => {
      const res = await call('GET', `${org}/notifications?limit=200&before=${encodeURIComponent(before)}`);
      expect(res.statusCode, before).toBe(200);
      return (res.json().items as { createdAt: string }[]).map((n) => n.createdAt);
    };
    // Those created before 10:00 UTC: six – however that moment is written.
    for (const before of ['2026-03-01T10:00:00Z', '2026-03-01T10:00:00.000Z', '2026-03-01T18:00:00+08:00', '2026-03-01T18:00:00+08', '2026-03-01T10:00:00.000+00:00', '2026-03-01t10:00:00z']) {
      expect(await listed(before), before).toEqual(['2026-03-01T09:59:00.000Z', '2026-03-01T09:58:00.000Z', '2026-03-01T09:57:00.000Z', '2026-03-01T09:56:00.000Z', '2026-03-01T09:55:00.000Z', '2026-03-01T09:54:00.000Z']);
    }
    expect((await call('GET', `${org}/notifications?before=${encodeURIComponent('2026-02-30T00:00:00Z')}`)).statusCode).toBe(400);
    // Read up to the end of time: up to now – what comes later is unread.
    const read = await call('POST', `${org}/notifications/read`, { until: '9999-12-31T00:00:00Z' });
    expect(read.statusCode).toBe(200);
    expect(Date.parse(read.json().readUntil)).toBeLessThanOrEqual(Date.now());
    expect((await call('GET', `${org}/notifications`)).json().unread).toBe(0);
    add(new Date(Date.now() + 1000).toISOString());
    await new Promise((r) => setTimeout(r, 1100));
    expect((await call('GET', `${org}/notifications`)).json().unread).toBe(1);
    // Read with an offset of hours alone: the instant it is (the mark only moves forward).
    const offset = await call('POST', `${org}/notifications/read`, { until: '2026-03-01T18:00:00+08' });
    expect(offset.statusCode).toBe(200);
    expect(offset.json().readUntil).toBe(read.json().readUntil);
  });

  it('sets a mark beyond now kept by an earlier release to the time of the upgrade: what comes later is unread', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-reads-'));
    try {
      const first = await startServer({ dataDir });
      const ahead = await signup(first.app, { name: 'Ada Ahead' });
      const past = await signup(first.app, { name: 'Pia Past' });
      const add = (db: Db, orgId: string, at: string) =>
        db.run("INSERT INTO notifications (id, org_id, created_at, level, category, code, title, message) VALUES (?, ?, ?, 'warning', 'drone', 'x', 'x', 'x')", randomUUID(), orgId, at);
      // (Within the time notifications are kept: those older are removed when the server starts.)
      const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
      for (const who of [ahead, past]) add(first.ctx.db, who.orgId, ago(1));
      const mark = (who: Session, at: string) => first.ctx.db.run('INSERT INTO notification_reads (org_id, user_id, read_until) VALUES (?, ?, ?)', who.orgId, who.userId, at);
      mark(ahead, '9999-12-31T00:00:00.000Z');
      const pastMark = ago(2);
      mark(past, pastMark);
      undoMigration26(first.ctx.db);
      first.ctx.db.run('UPDATE schema_version SET version = 25');
      await first.close();
      const upgradedAt = Date.now();
      const second = await startServer({ dataDir });
      try {
        const reads = (who: Session) => api(second.app, who)('GET', `/api/v2/organisations/${who.orgId}/notifications`).then((r) => r.json() as { unread: number; readUntil: string });
        const kept = await reads(ahead);
        expect(Date.parse(kept.readUntil)).toBeGreaterThanOrEqual(upgradedAt);
        expect(Date.parse(kept.readUntil)).toBeLessThanOrEqual(Date.now());
        expect(second.ctx.db.get<{ read_until: string }>('SELECT read_until FROM notification_reads WHERE user_id = ?', ahead.userId)!.read_until).toBe(kept.readUntil);
        expect(kept.unread).toBe(0);
        // One that comes later: unread – then as well as once it is in the past.
        await new Promise((r) => setTimeout(r, 20));
        const later = new Date().toISOString();
        expect(later > kept.readUntil).toBe(true);
        add(second.ctx.db, ahead.orgId, later);
        expect((await reads(ahead)).unread).toBe(1);
        await new Promise((r) => setTimeout(r, 20));
        expect(await reads(ahead)).toMatchObject({ unread: 1, readUntil: kept.readUntil });
        // A mark not beyond now: as it was.
        expect(await reads(past)).toMatchObject({ unread: 1, readUntil: pastMark });
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reads the zone windows an earlier release kept as they were sent – a leap second too – as the instants they are, in force then (migration 27)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-windows-'));
    try {
      const first = await startServer({ dataDir });
      const owner = await signup(first.app, { name: 'Lena Leap' });
      const org = `/api/v2/organisations/${owner.orgId}`;
      const mission = (
        await api(first.app, owner)('POST', `${org}/missions`, {
          name: 'Through',
          plan: { home: { ...HOME, alt: 0 }, items: [{ type: 'takeoff', alt: 30 }, { type: 'waypoint', ...destinationPoint(HOME, 45, 100), alt: 30 }, { type: 'rtl' }], rallyPoints: [], defaultSpeed: 8, defaultAlt: 30 },
        })
      ).json();
      const square = (c: typeof HOME) => JSON.stringify({ kind: 'polygon', polygon: [destinationPoint(c, 225, 400), destinationPoint(c, 315, 400), destinationPoint(c, 45, 400), destinationPoint(c, 135, 400)] });
      // As an earlier release kept them – as sent, checked as JSON Schema's date-time only.
      const zone = (name: string, from: string | null, to: string | null, notes = '') => {
        const id = randomUUID();
        first.ctx.db.run(
          "INSERT INTO airspace_zones (id, org_id, name, type, geometry, floor_m, ceiling_m, active_from, active_to, source, notes, created_at) VALUES (?, ?, ?, 'prohibited', ?, 0, 500, ?, ?, 'manual', ?, ?)",
          id,
          owner.orgId,
          name,
          square(HOME),
          from,
          to,
          notes,
          new Date().toISOString(),
        );
        return id;
      };
      const leap = zone('Leap', '2016-12-31T23:59:60Z', '9999-12-31T23:59:59Z');
      const offset = zone('Offset', '2017-01-01T07:59:60+08:00', '2099-01-01T08:00:00+0800');
      const unread = zone('Unread', 'not a time', '2099-01-01T00:00:00Z', 'Mast');
      const ended = zone('Ended', '2016-12-31T00:00:00Z', '2016-12-31T23:59:60Z');
      undoMigration28(first.ctx.db);
      first.ctx.db.run('UPDATE schema_version SET version = 26');
      await first.close();
      const second = await startServer({ dataDir });
      try {
        const call = api(second.app, owner);
        const rows = second.ctx.db.all<{ id: string; active_from: string | null; active_to: string | null; notes: string }>('SELECT id, active_from, active_to, notes FROM airspace_zones WHERE org_id = ?', owner.orgId);
        const row = (id: string) => rows.find((r) => r.id === id)!;
        expect(row(leap)).toMatchObject({ active_from: '2017-01-01T00:00:00.000Z', active_to: '9999-12-31T23:59:59.000Z' });
        expect(row(offset)).toMatchObject({ active_from: '2017-01-01T00:00:00.000Z', active_to: '2099-01-01T00:00:00.000Z' });
        // One that is no time at all bounds nothing – in force rather than never – and its notes say so.
        expect(row(unread)).toMatchObject({ active_from: null, active_to: '2099-01-01T00:00:00.000Z', notes: 'Mast\n[Upgrade: active from "not a time" is no time that exists – the zone is in force without it]' });
        expect(row(ended)).toMatchObject({ active_from: '2016-12-31T00:00:00.000Z', active_to: '2017-01-01T00:00:00.000Z' });
        const zones = (await call('GET', `${org}/airspace/zones`)).json() as { id: string; activeFrom: string | null; activeTo: string | null }[];
        expect(zones.find((z) => z.id === leap)).toMatchObject({ activeFrom: '2017-01-01T00:00:00.000Z', activeTo: '9999-12-31T23:59:59.000Z' });
        // In force now: a mission through them is blocked by each – not by the one that ended in 2017.
        const check = (await call('POST', `${org}/missions/${mission.id}/airspace-check`, {})).json() as { verdict: string; conflicts: { id?: string }[] };
        expect(check.verdict).toBe('blocked');
        const by = new Set(check.conflicts.map((c) => c.id));
        expect([leap, offset, unread, ended].map((id) => by.has(id))).toEqual([true, true, true, false]);
        // Edited, it keeps its window as it is.
        const edited = await call('PATCH', `${org}/airspace/zones/${leap}`, { name: 'Leap second' });
        expect(edited.json()).toMatchObject({ activeFrom: '2017-01-01T00:00:00.000Z', activeTo: '9999-12-31T23:59:59.000Z' });
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('writes a list in the order it had when asked for: a mission, a drone or a request changed meanwhile is listed once – where it was – never skipped nor twice', async () => {
    const lister = await signup(s.app, { name: 'Lea Lister' });
    const call = api(s.app, lister);
    const org = `/api/v2/organisations/${lister.orgId}`;
    const { db } = s.ctx;
    const plan = JSON.stringify(normalizePlan({}));
    const t0 = Date.parse('2026-01-01T00:00:00.000Z');
    db.tx(() => {
      for (let i = 0; i < 120; i++) {
        db.run('INSERT INTO missions (id, org_id, name, description, plan, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', randomUUID(), lister.orgId, `Mission ${i}`, '', plan, lister.userId, new Date(t0 + i * 60_000).toISOString(), new Date(t0 + i * 60_000).toISOString());
      }
      for (let i = 0; i < 450; i++) {
        db.run('INSERT INTO drones (id, org_id, name, link_key_hash, link_key_prefix, created_at) VALUES (?, ?, ?, ?, ?, ?)', randomUUID(), lister.orgId, `Drone ${String(i).padStart(3, '0')}`, randomUUID(), 'k', new Date(t0).toISOString());
      }
    });
    /** Runs `change` before the `n`th read of a row of the list (by `sql`). */
    const midway = async <T>(sql: string, n: number, change: () => void, read: () => Promise<T>): Promise<T> => {
      const get = Db.prototype.get as (this: Db, q: string, ...args: Param[]) => unknown;
      let seen = 0;
      (db as unknown as Record<string, unknown>).get = (q: string, ...args: Param[]) => {
        if (q.startsWith(sql) && ++seen === n) change();
        return get.call(db, q, ...args);
      };
      try {
        return await read();
      } finally {
        Reflect.deleteProperty(db, 'get');
      }
    };
    const order = db.all<{ id: string }>('SELECT id FROM missions WHERE org_id = ? ORDER BY updated_at DESC, id DESC', lister.orgId).map((r) => r.id);
    const added = randomUUID();
    const missions = await midway(
      'SELECT m.id, m.name, m.description',
      70,
      () => {
        // The oldest changed (now the latest), one not listed yet deleted, another added.
        db.run("UPDATE missions SET name = 'Mission renamed', updated_at = ? WHERE id = ?", new Date().toISOString(), order.at(-1)!);
        db.run('DELETE FROM missions WHERE id = ?', order[100]!);
        db.run('INSERT INTO missions (id, org_id, name, description, plan, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', added, lister.orgId, 'Mission added', '', plan, lister.userId, new Date().toISOString(), new Date().toISOString());
      },
      async () => (await call('GET', `${org}/missions`)).json() as { id: string; name: string }[],
    );
    expect(missions.map((m) => m.id)).toEqual(order.filter((id) => id !== order[100]));
    expect(missions.at(-1)!.name).toBe('Mission renamed');

    const names = db.all<{ id: string }>('SELECT id FROM drones WHERE org_id = ? ORDER BY name, rowid', lister.orgId).map((r) => r.id);
    const drones = await midway(
      'SELECT d.*, f.name AS fleet_name FROM drones d',
      250,
      () => {
        // The last renamed to come first, the first to come last.
        db.run("UPDATE drones SET name = 'Aardvark' WHERE id = ?", names.at(-1)!);
        db.run("UPDATE drones SET name = 'Zebra' WHERE id = ?", names[0]!);
      },
      async () => (await call('GET', `${org}/drones`)).json() as { id: string; name: string }[],
    );
    expect(drones.map((d) => d.id)).toEqual(names);
    expect([drones[0]!.name, drones.at(-1)!.name]).toEqual(['Drone 000', 'Aardvark']);

    // Authorisation requests by their status: one decided meanwhile is left out of the pending ones –
    // and listed as it is now, where it was, in the list of all of them.
    const requests = db.tx(() =>
      Array.from({ length: 150 }, (_, i) => {
        const id = randomUUID();
        db.run(
          `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, is_public, created_at)
           VALUES (?, ?, ?, '{"kind":"cylinder","center":{"lat":25,"lon":121},"radiusM":100}', 60, '2031-01-01T10:00:00.000Z', '2031-01-01T11:00:00.000Z', 'pending', '[]', 0, ?)`,
          id,
          lister.orgId,
          `ATH-L${i}`,
          new Date(t0 + i * 60_000).toISOString(),
        );
        return id;
      }),
    );
    const newest = [...requests].reverse();
    const pending = await midway(
      AUTH_SELECT,
      60,
      () => db.run("UPDATE authorizations SET status = 'approved' WHERE id = ?", newest[120]!),
      async () => (await call('GET', `${org}/airspace/authorizations?status=pending`)).json() as { id: string }[],
    );
    expect(pending.map((x) => x.id)).toEqual(newest.filter((id) => id !== newest[120]));
    const all = await midway(
      AUTH_SELECT,
      60,
      () => db.run("UPDATE authorizations SET status = 'rejected' WHERE id = ?", newest[130]!),
      async () => (await call('GET', `${org}/airspace/authorizations`)).json() as { id: string; status: string }[],
    );
    expect(all.map((x) => x.id)).toEqual(newest);
    expect([all[120]!.status, all[130]!.status]).toEqual(['approved', 'rejected']);
  });
});
