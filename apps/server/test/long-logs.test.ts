/**
 * Long logs and long flights: reading, storing, analysing, exporting and deleting them never
 * stalls the server – live telemetry, video and commands of every organisation go on meanwhile.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { destinationPoint, newItemId, type FlightSampleDto, type MissionPlan } from '@athena-sky/shared';
import { ULogWriter, simulateMission } from '@athena-sky/simulator';
import { insertLogSteps, loadTrackAsync, runCompliance, runComplianceAsync } from '../src/flights/flight-service';
import { checkComplianceAsync } from '../src/flights/compliance';
import { LogFormatError, MAX_LOG_EVENTS, normalizeCsv, normalizeJson, normalizeLog } from '../src/flights/ingest';
import { runAtOnce } from '../src/lib/slice';
import { api, multipart, signup, startServer, threadCpuMs, type Session, type TestServer } from './helpers';

const HOME = { lat: 25.0732, lon: 121.5355 };
/**
 * The longest the server may not answer while a long log or flight is handled (ms), in wall time:
 * slices take a few milliseconds; other tests running alongside, or other load on the machine,
 * can stretch one (a full run measured up to ~320 ms under heavy load).
 */
const STALL_MS = 400;

/**
 * The longest the server's thread may work without a turn of its event loop (ms), as CPU time:
 * however loaded the machine is, a slice uses only a few milliseconds of it (a thread that is not
 * running uses none), so this limit can be far below `STALL_MS`. Each step's input is sized so that,
 * done at once, it is well above this limit – measured with the slicing switched off (the event
 * loop never given a turn), on a quiet machine: upload ~1.6 s, analysis ~3.9 s, CSV / JSON export
 * ~0.6 s, samples ~1.2 s, delete ~0.6 s, ULog topics ~0.35 s, ULog series ~0.5 s (sliced: 12–31 ms).
 * Every step is checked against both limits (a failing one does not hide the others).
 */
const BLOCK_MS = 100;

/** The garbage of a test's own set-up (large logs built in memory) collected before measuring. */
const collectGarbage = () => (globalThis as { gc?: () => void }).gc?.();

/**
 * Runs `work` while the server is asked how it is every 20 ms: the longest time it could not
 * answer (beyond the 20 ms between questions), and the longest it was kept from answering by
 * work of its own – the CPU time of its thread over that wait (a wait made long by other load on
 * the machine, which keeps the thread from running, adds nothing to it).
 */
async function stallOf<T>(s: TestServer, work: () => Promise<T>): Promise<{ result: T; worst: number; blocked: number; took: number }> {
  collectGarbage();
  let worst = 0;
  let blocked = 0;
  let polling = true;
  const poll = (async () => {
    let last = performance.now();
    let lastCpu = threadCpuMs();
    while (polling) {
      await new Promise((r) => setTimeout(r, 20));
      await s.app.inject({ method: 'GET', url: '/healthz' });
      const now = performance.now();
      const cpu = threadCpuMs();
      const gap = now - last - 20;
      worst = Math.max(worst, gap);
      blocked = Math.max(blocked, Math.min(gap, cpu - lastCpu));
      last = now;
      lastCpu = cpu;
    }
  })();
  const t0 = performance.now();
  const result = await work();
  const took = performance.now() - t0;
  polling = false;
  await poll;
  return { result, worst, blocked, took };
}

/** Both limits, each failure reported (a failing step does not hide the others). */
function expectNoStall(step: string, m: { worst: number; blocked: number; took: number }): void {
  if (process.env.ATHENA_STALL_REPORT) console.log(`${step}: worst ${Math.round(m.worst)} ms, blocked ${Math.round(m.blocked)} ms, took ${Math.round(m.took)} ms`);
  expect.soft(m.worst, `${step}: the server did not answer for ${Math.round(m.worst)} ms (step took ${Math.round(m.took)} ms)`).toBeLessThan(STALL_MS);
  expect.soft(m.blocked, `${step}: the server worked ${Math.round(m.blocked)} ms without answering (step took ${Math.round(m.took)} ms)`).toBeLessThan(BLOCK_MS);
}

describe('long logs and long flights', () => {
  let s: TestServer;
  let u: Session;
  let org: string;
  beforeAll(async () => {
    s = await startServer();
    u = await signup(s.app, { name: 'Lena Longflight' });
    org = `/api/v2/organisations/${u.orgId}`;
  });
  afterAll(async () => {
    await s.close();
  });
  const drone = async (name: string) => (await api(s.app, u)('POST', `${org}/drones`, { name, model: 'X4' })).json().id as string;

  it('reads a three-hour 50 Hz CSV log a slice at a time, the flight importing until all its samples are in', async () => {
    const droneId = await drone('Csv');
    const flownAt = Date.now() - 5 * 3_600_000;
    const rows = ['time,latitude,longitude,altitude_rel,battery,voltage,current,ground_speed,heading,mode,armed'];
    for (let i = 0; i < 3 * 3600 * 50; i++) {
      const a = (i / 5000) * 2 * Math.PI;
      rows.push(`${new Date(flownAt + i * 20).toISOString()},${(HOME.lat + 0.002 * Math.sin(a)).toFixed(7)},${(HOME.lon + 0.002 * Math.cos(a)).toFixed(7)},50,${(100 - i / 6000).toFixed(1)},15.2,12.1,8.2,90,MISSION,1`);
    }
    const mp = multipart({ droneId }, [{ field: 'file', filename: 'long.csv', content: Buffer.from(rows.join('\n')) }]);
    rows.length = 0;
    // What others see of the flight meanwhile.
    const seen = new Set<string>();
    let watching = true;
    const watch = (async () => {
      while (watching) {
        await new Promise((r) => setTimeout(r, 5));
        const r = s.ctx.db.get<{ status: string }>('SELECT status FROM flights WHERE drone_id = ?', droneId);
        if (r) seen.add(r.status);
      }
    })();
    const upload = await stallOf(s, () =>
      s.app.inject({ method: 'POST', url: `${org}/flights/upload`, headers: { cookie: u.cookie, 'x-csrf-token': u.csrf, 'content-type': mp.contentType }, payload: mp.body }),
    );
    watching = false;
    await watch;
    // However long the log took to read, store and check, the server kept answering.
    expectNoStall('upload', upload);
    const up = upload.result;
    expect(up.statusCode, up.body).toBe(201);
    expect(up.json().status).toBe('completed');
    // Stored at 5 Hz (and the last sample).
    expect(s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM flight_samples WHERE flight_id = ?', up.json().id)!.n).toBe(54_001);
    expect(seen.has('processing')).toBe(true);
  }, 180_000);

  it('analyses, lists, exports and deletes a long survey flight of a thousand waypoints without stalling', async () => {
    const droneId = await drone('Survey');
    // A survey of 1000 waypoints: 500 lines of 400 m, 6 m apart.
    const start = destinationPoint(HOME, 0, 3000);
    const items: MissionPlan['items'] = [{ id: newItemId(), type: 'takeoff', alt: 40 } as MissionPlan['items'][number]];
    for (let k = 0; k < 500; k++) {
      const a = destinationPoint(start, 0, k * 6);
      const b = destinationPoint(a, 90, 400);
      const [p, q] = k % 2 ? [b, a] : [a, b];
      items.push({ id: newItemId(), type: 'waypoint', lat: p.lat, lon: p.lon, alt: 40 } as MissionPlan['items'][number]);
      items.push({ id: newItemId(), type: 'waypoint', lat: q.lat, lon: q.lon, alt: 40 } as MissionPlan['items'][number]);
    }
    items.push({ id: newItemId(), type: 'rtl' } as MissionPlan['items'][number]);
    const plan = { home: { ...start, alt: 0 }, items, rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 40 };
    // Flown along it at 10 Hz for three hours.
    const t0 = Date.now() - 7 * 3_600_000;
    const n = 108_000;
    const path = items.filter((x) => x.type === 'waypoint') as { lat: number; lon: number }[];
    const samples: FlightSampleDto[] = Array.from({ length: n }, (_, i) => {
      const f = (i / n) * (path.length - 1);
      const a = path[Math.floor(f)]!;
      const b = path[Math.min(path.length - 1, Math.floor(f) + 1)]!;
      const w = f - Math.floor(f);
      return { t: t0 + i * 100, lat: a.lat + (b.lat - a.lat) * w, lon: a.lon + (b.lon - a.lon) * w, altMsl: 48, altRel: 40, groundSpeed: 8, climbRate: 0, heading: 90, roll: 0, pitch: 0, yaw: 90, batteryPct: 90, voltage: 15, current: 12, satellites: 14, hdop: 0.7, mode: 'MISSION', armed: true, vibration: 10 };
    });
    const flightId = '00000000-0000-4000-8000-00000000aa01';
    s.ctx.db.run(
      `INSERT INTO flights (id, org_id, drone_id, source, status, started_at, ended_at, duration_s, start_lat, start_lon, mission_plan, mission_started_at, created_at)
       VALUES (?, ?, ?, 'live', 'completed', ?, ?, ?, ?, ?, ?, ?, ?)`,
      flightId,
      u.orgId,
      droneId,
      new Date(t0).toISOString(),
      new Date(t0 + n * 100).toISOString(),
      n / 10,
      samples[0]!.lat,
      samples[0]!.lon,
      JSON.stringify(plan),
      t0,
      new Date().toISOString(),
    );
    runAtOnce(insertLogSteps(s.ctx.db, flightId, samples, []));
    const call = api(s.app, u);
    const base = `${org}/flights/${flightId}`;

    const analysis = await stallOf(s, () => call('POST', `${base}/analysis`));
    expect(analysis.result.statusCode, analysis.result.body).toBe(200);
    expect(analysis.result.json().metrics.routeCoveragePct).toBeGreaterThan(90);
    expectNoStall('analysis', analysis);

    for (const format of ['csv', 'json']) {
      const exp = await stallOf(s, () => call('GET', `${base}/export?format=${format}`));
      expect(exp.result.statusCode).toBe(200);
      if (format === 'csv') expect(exp.result.body.trimEnd().split('\n')).toHaveLength(n + 1);
      else expect(JSON.parse(exp.result.body).samples).toHaveLength(n);
      expectNoStall(`${format} export`, exp);
    }

    // Fifteen hours more of it (eighteen in all): a spread of so many samples, or deleting so many
    // rows, done at once would take a while.
    const more = 540_000;
    runAtOnce(insertLogSteps(s.ctx.db, flightId, Array.from({ length: more }, (_, i) => ({ ...samples[i % n]!, t: t0 + (n + i) * 100 })), []));
    const spread = await stallOf(s, () => call('GET', `${base}/samples?maxPoints=1000`));
    const got = spread.result.json() as FlightSampleDto[];
    expect(got).toHaveLength(1000);
    expect([got[0]!.t, got[999]!.t]).toEqual([samples[0]!.t, t0 + (n + more - 1) * 100]);
    expectNoStall('samples', spread);

    const del = await stallOf(s, () => call('DELETE', base));
    expect(del.result.statusCode).toBe(200);
    expect(s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM flight_samples WHERE flight_id = ?', flightId)!.n).toBe(0);
    expectNoStall('delete', del);
  }, 180_000);

  it('lists the topics of a large ULog and plots its fields without stalling, reading the file once for both', async () => {
    // An hour of an attitude topic at 250 Hz (900 000 messages) and of a fast sensor topic of
    // small messages at 3 kHz (10 800 000): every message is read to list the topics and to
    // find one field, so the number of messages is what makes the work long.
    const count = 900_000;
    const ticks = 12;
    const w = new ULogWriter(0);
    w.format('vehicle_attitude:uint64_t timestamp;float[4] q;float rollspeed;float pitchspeed;float yawspeed');
    w.format('sensor_tick:uint64_t timestamp');
    const msgId = w.subscribe('vehicle_attitude');
    const tickId = w.subscribe('sensor_tick');
    // The data messages written straight into the file's buffer: 'D', the subscription, the fields
    // (36 bytes for an attitude, 8 for a tick).
    const head = w.toBuffer();
    const file = Buffer.alloc(head.length + count * (41 + ticks * 13));
    head.copy(file, 0);
    let o = head.length;
    for (let i = 0; i < count; i++) {
      file.writeUInt16LE(38, o);
      file[o + 2] = 0x44;
      file.writeUInt16LE(msgId, o + 3);
      file.writeBigUInt64LE(BigInt(i * 4000), o + 5);
      file.writeFloatLE(1, o + 13);
      file.writeFloatLE(Math.sin(i / 1000), o + 25);
      file.writeFloatLE(0.1, o + 29);
      file.writeFloatLE(0.2, o + 33);
      file.writeFloatLE(i % 7, o + 37);
      o += 41;
      for (let k = 0; k < ticks; k++) {
        file.writeUInt16LE(10, o);
        file[o + 2] = 0x44;
        file.writeUInt16LE(tickId, o + 3);
        file.writeBigUInt64LE(BigInt(i * 4000 + k * 333), o + 5);
        o += 13;
      }
    }
    const stored = await s.ctx.storage.saveBuffer('logs', file);
    const droneId = await drone('Explorer');
    const flightId = '00000000-0000-4000-8000-00000000aa04';
    const fileId = '00000000-0000-4000-8000-00000000aa05';
    s.ctx.db.run("INSERT INTO flights (id, org_id, drone_id, source, status, started_at, created_at) VALUES (?, ?, ?, 'upload', 'completed', ?, ?)", flightId, u.orgId, droneId, new Date().toISOString(), new Date().toISOString());
    s.ctx.db.run(
      "INSERT INTO flight_files (id, flight_id, org_id, kind, filename, size, sha256, storage_path, created_at) VALUES (?, ?, ?, 'ulog', 'attitude.ulg', ?, ?, ?, ?)",
      fileId,
      flightId,
      u.orgId,
      stored.size,
      stored.sha256,
      stored.storagePath,
      new Date().toISOString(),
    );
    // Referred to by its row: in its place (as the upload routes do).
    s.ctx.storage.adopt(stored.storagePath);
    const call = api(s.app, u);
    const files = `${org}/flights/${flightId}/files/${fileId}`;
    const topics = await stallOf(s, () => call('GET', `${files}/topics`));
    expect(topics.result.json().topics).toEqual([
      { name: 'vehicle_attitude', multiId: 0, fields: ['timestamp', 'q[0]', 'q[1]', 'q[2]', 'q[3]', 'rollspeed', 'pitchspeed', 'yawspeed'], samples: count },
      { name: 'sensor_tick', multiId: 0, fields: ['timestamp'], samples: count * ticks },
    ]);
    expectNoStall('ULog topics', topics);
    const series = await stallOf(s, () => call('GET', `${files}/series?topic=vehicle_attitude&field=yawspeed&maxPoints=1000`));
    expect(series.result.json().values).toHaveLength(1000);
    expect(series.result.json().t.at(-1)).toBeCloseTo(3_600, 0);
    expectNoStall('ULog series', series);
    // Asked again: kept from the first time.
    const again = await stallOf(s, () => call('GET', `${files}/series?topic=vehicle_attitude&field=yawspeed&maxPoints=1000`));
    expect(again.result.json()).toEqual(series.result.json());
    expect(again.took).toBeLessThan(series.took / 4);
    const listed = await stallOf(s, () => call('GET', `${files}/topics`));
    expect(listed.took).toBeLessThan(topics.took / 4);
  }, 180_000);

  it('checks a flight among thousands of authorisations and reservations with long corridors, reading them a little at a time', async () => {
    const droneId = await drone('Among many');
    // A two-minute flight around a point far from the others' (a log uploaded).
    const centre = destinationPoint(HOME, 135, 30_000);
    const flownAt = Date.now() - 3_600_000;
    const rows = ['time,latitude,longitude,altitude_rel,battery,voltage,current,ground_speed,heading,mode,armed'];
    for (let i = 0; i < 600; i++) {
      const p = destinationPoint(centre, i * 0.6, 150);
      rows.push(`${new Date(flownAt + i * 200).toISOString()},${p.lat.toFixed(7)},${p.lon.toFixed(7)},50,90,15.2,12.1,8.2,90,MISSION,1`);
    }
    const mp = multipart({ droneId }, [{ field: 'file', filename: 'among.csv', content: Buffer.from(rows.join('\n')) }]);
    const up = await s.app.inject({ method: 'POST', url: `${org}/flights/upload`, headers: { cookie: u.cookie, 'x-csrf-token': u.csrf, 'content-type': mp.contentType }, payload: mp.body });
    expect(up.statusCode, up.body).toBe(201);
    const flightId = up.json().id as string;
    // In effect during the flight: two thousand of the organisation's own with corridors of 500
    // points elsewhere (and one the flight took off in), two thousand of another operator's (one
    // across the flight) – a million and a half points.
    const other = await signup(s.app, { name: 'Rhea Reserved' });
    const iso = (ms: number) => new Date(ms).toISOString();
    const corridor = (from: { lat: number; lon: number }, n: number) => ({ kind: 'corridor', line: Array.from({ length: n }, (_, k) => destinationPoint(from, 90, k * 20)), widthM: 40 });
    const store = (orgId: string, reference: string, geometry: unknown) =>
      s.ctx.db.run(
        `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, drone_id, conflicts, is_public, created_at, approved_at) VALUES (?, ?, ?, ?, 120, ?, ?, 'approved', NULL, '[]', 1, ?, ?)`,
        crypto.randomUUID(),
        orgId,
        reference,
        JSON.stringify(geometry),
        iso(flownAt - 3_600_000),
        iso(flownAt + 3_600_000),
        iso(flownAt - 3_600_000),
        iso(flownAt - 3_600_000),
      );
    s.ctx.db.tx(() => {
      for (let k = 0; k < 2000; k++) store(u.orgId, `ATH-OWN-${k}`, corridor(destinationPoint(centre, k % 360, 20_000 + k * 5), 500));
      store(u.orgId, 'ATH-HERE', { kind: 'cylinder', center: centre, radiusM: 400 });
      for (let k = 0; k < 2000; k++) store(other.orgId, `ATH-THEIRS-${k}`, corridor(destinationPoint(centre, k % 360, 20_000 + k * 5), 250));
      store(other.orgId, 'ATH-ACROSS', { kind: 'cylinder', center: destinationPoint(centre, 0, 150), radiusM: 60 });
    });
    const track = await loadTrackAsync(s.ctx.db, flightId);
    collectGarbage();
    // The longest gap between two turns of the event loop while the check runs (as above).
    let worst = 0;
    let blocked = 0;
    let last = performance.now();
    let lastCpu = threadCpuMs();
    const gapEnds = () => {
      const now = performance.now();
      const cpu = threadCpuMs();
      worst = Math.max(worst, now - last);
      blocked = Math.max(blocked, Math.min(now - last, cpu - lastCpu));
      last = now;
      lastCpu = cpu;
    };
    let on = true;
    const tick = () => {
      gapEnds();
      if (on) setImmediate(tick);
    };
    setImmediate(tick);
    const started = performance.now();
    const sliced = await runComplianceAsync(s.ctx.db, flightId, () => [], track);
    const took = performance.now() - started;
    gapEnds();
    on = false;
    // The same answer as read at once: the reservation across the flight entered, nothing else.
    expect(sliced).toEqual(runCompliance(s.ctx.db, flightId, () => []));
    const operator = s.ctx.db.get<{ name: string }>('SELECT name FROM organisations WHERE id = ?', other.orgId)!.name;
    expect(sliced!.violations).toEqual([{ type: 'reservation', message: `Entered airspace reserved by ${operator} (ATH-ACROSS)` }]);
    expectNoStall('compliance among many authorisations', { worst, blocked, took });
  }, 120_000);

  it('removes an import that the server did not finish (it stopped meanwhile), so the log can be uploaded again', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-import-'));
    try {
      const a = await startServer({ dataDir });
      const v = await signup(a.app, { name: 'Ivo Interrupted' });
      const droneId = (await api(a.app, v)('POST', `/api/v2/organisations/${v.orgId}/drones`, { name: 'Cut', model: 'X4' })).json().id;
      const stored = await a.ctx.storage.saveBuffer('logs', Buffer.from('time,latitude,longitude\n0,25,121\n'));
      const flightId = '00000000-0000-4000-8000-00000000aa02';
      a.ctx.db.run(
        `INSERT INTO flights (id, org_id, drone_id, source, status, started_at, created_at) VALUES (?, ?, ?, 'upload', 'processing', ?, ?)`,
        flightId,
        v.orgId,
        droneId,
        new Date().toISOString(),
        new Date().toISOString(),
      );
      a.ctx.db.run(
        "INSERT INTO flight_files (id, flight_id, org_id, kind, filename, size, sha256, storage_path, created_at) VALUES (?, ?, ?, 'csv', 'cut.csv', ?, ?, ?, ?)",
        '00000000-0000-4000-8000-00000000aa03',
        flightId,
        v.orgId,
        stored.size,
        stored.sha256,
        stored.storagePath,
        new Date().toISOString(),
      );
      // An image of it (an earlier release took images while the log was imported): removed with it.
      const image = await a.ctx.storage.saveBuffer('payload', Buffer.from('image'));
      a.ctx.storage.adopt(image.storagePath);
      a.ctx.db.run(
        "INSERT INTO payload_images (id, flight_id, org_id, filename, storage_path, size, mime, created_at) VALUES (?, ?, ?, 'a.jpg', ?, 5, 'image/jpeg', ?)",
        '00000000-0000-4000-8000-00000000aa04',
        flightId,
        v.orgId,
        image.storagePath,
        new Date().toISOString(),
      );
      // Meanwhile it is shown as importing, and cannot be deleted or analysed.
      const f = (await api(a.app, v)('GET', `/api/v2/organisations/${v.orgId}/flights/${flightId}`)).json();
      expect(f.status).toBe('processing');
      expect((await api(a.app, v)('DELETE', `/api/v2/organisations/${v.orgId}/flights/${flightId}`)).statusCode).toBe(409);
      expect((await api(a.app, v)('GET', `/api/v2/organisations/${v.orgId}/flights/${flightId}/analysis`)).statusCode).toBe(409);
      await a.close();
      const b = await startServer({ dataDir });
      try {
        expect(b.ctx.db.get('SELECT 1 FROM flights WHERE id = ?', flightId)).toBeUndefined();
        expect(existsSync(b.ctx.storage.abs(stored.storagePath))).toBe(false);
        expect(existsSync(b.ctx.storage.abs(image.storagePath))).toBe(false);
      } finally {
        await b.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('acknowledges no other log of a flight whose own log is still being imported, and takes no images for it – an import cut short takes nothing acknowledged with it', async () => {
    const created = (await api(s.app, u)('POST', `${org}/drones`, { name: 'Overlap', model: 'X4' })).json();
    const droneId = created.id as string;
    const t0 = Date.now() - 3_600_000;
    // A flight whose log is being imported (one uploaded on the web, say).
    const flightId = '00000000-0000-4000-8000-00000000ab01';
    s.ctx.db.run(
      `INSERT INTO flights (id, org_id, drone_id, source, status, started_at, ended_at, created_at) VALUES (?, ?, ?, 'upload', 'processing', ?, ?, ?)`,
      flightId,
      u.orgId,
      droneId,
      new Date(t0).toISOString(),
      new Date(t0 + 600_000).toISOString(),
      new Date().toISOString(),
    );
    // The drone syncs its own log of the same flight.
    const rows = ['time,latitude,longitude,altitude_rel'];
    for (let i = 0; i <= 600; i += 5) rows.push(`${new Date(t0 + i * 1000).toISOString()},${HOME.lat},${HOME.lon},30`);
    const content = Buffer.from(rows.join('\n'));
    const onDisk = () => readdirSync(s.ctx.storage.abs('logs')).length + readdirSync(s.ctx.storage.abs(join('incoming', 'logs'))).length;
    const before = onDisk();
    const sync = () =>
      s.app.inject({
        method: 'POST',
        url: '/api/v2/link/logs',
        headers: { authorization: `Bearer ${created.linkKey}`, 'content-type': 'application/octet-stream', 'x-filename': 'onboard.csv' },
        payload: content,
      });
    const later = await sync();
    // Not acknowledged: to be sent again (the import may yet be cut short) – nothing of it kept.
    expect(later.statusCode, later.body).toBe(503);
    expect(later.headers['retry-after']).toBe('30');
    expect(s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM flight_files WHERE flight_id = ?', flightId)!.n).toBe(0);
    expect(s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM flights WHERE drone_id = ?', droneId)!.n).toBe(1);
    expect(onDisk()).toBe(before);
    // Uploaded on the web: refused too, nothing kept.
    const mp = multipart({ droneId }, [{ field: 'file', filename: 'same.csv', content }]);
    const web = await s.app.inject({ method: 'POST', url: `${org}/flights/upload`, headers: { cookie: u.cookie, 'x-csrf-token': u.csrf, 'content-type': mp.contentType }, payload: mp.body });
    expect(web.statusCode, web.body).toBe(409);
    expect(web.json().message).toBe('The flight of this log is still being imported – upload it again once it is');
    expect(onDisk()).toBe(before);
    // No images either – a JPEG taken during the flight.
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    const img = multipart({ capturedAt: new Date(t0 + 300_000).toISOString() }, [{ field: 'files', filename: 'IMG_0001.jpg', content: jpg, type: 'image/jpeg' }]);
    const images = await s.app.inject({ method: 'POST', url: `${org}/flights/${flightId}/images`, headers: { cookie: u.cookie, 'x-csrf-token': u.csrf, 'content-type': img.contentType }, payload: img.body });
    expect(images.statusCode, images.body).toBe(409);
    expect(images.json().message).toBe('The log of this flight is still being imported – add the images once it is');
    expect(s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM payload_images WHERE flight_id = ?', flightId)!.n).toBe(0);
    // Imported: the drone's log, sent again, is the flight's.
    s.ctx.db.run("UPDATE flights SET status = 'completed' WHERE id = ?", flightId);
    const again = await sync();
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json()).toEqual({ flightId, attached: true, duplicate: false });
  });
});

describe('reading logs', () => {
  it('takes from an export only what the server stores, in time order, at no more than 10 Hz', () => {
    const t = Date.UTC(2026, 3, 1, 8, 0, 0);
    const sample = (dt: number, extra: Record<string, unknown> = {}) => ({ t: t + dt, lat: 25, lon: 121, altMsl: 10, altRel: 5, armed: true, mode: 'MISSION', ...extra });
    const doc = {
      format: 'athena-sky-flight',
      ['__proto__']: { polluted: true },
      samples: [sample(200), sample(0, { altMsl: 'high', mode: { x: 1 }, motors: [0.5, 'x'], vibration: 'v' }), sample(50), sample(100), sample(150), { t: 'later', lat: 1, lon: 2 }],
      events: [{ t: t + 10, level: 'panic', code: 7, message: 'Odd level' }, { t: t + 20, message: 3 }],
    };
    const log = normalizeJson(Buffer.from(`\uFEFF${JSON.stringify(doc)}`));
    expect(log.samples.map((x) => x.t - t)).toEqual([0, 100, 200]);
    expect(log.samples[0]).toMatchObject({ altMsl: 0, mode: 'UNKNOWN', motors: [0.5, 0], vibration: null, armed: true });
    // One that cannot be read is said to be – which one.
    expect(log.events).toEqual([
      { t, level: 'warning', code: 'log_events_unread', message: '1 log message of the export not imported – each needs a time (t, a number) and a message (text): event 2' },
      { t: t + 10, level: 'info', code: null, message: 'Odd level' },
    ]);
    const unread = normalizeJson(JSON.stringify({ ...doc, events: [{ t: 'soon', message: 'a' }, { t: t + 10, message: 'kept' }, null, { t: t - 5, message: 'earlier' }, { t: t + 30 }] }));
    expect(unread.events.map((e) => e.message)).toEqual(['earlier', '3 log messages of the export not imported – each needs a time (t, a number) and a message (text): the first, event 1', 'kept']);
    // More than a flight keeps, some of them unreadable: ten thousand in all – the earliest, then how
    // many more there were, and which could not be read.
    for (const [readable, bad] of [[10_005, 3], [10_000, 1], [9_999, 1], [9_998, 1]] as const) {
      const events = [...Array.from({ length: readable }, (_, i) => ({ t: t + i, message: `m${i}` })), ...Array.from({ length: bad }, () => ({ t: 'x' }))];
      const many = normalizeJson(JSON.stringify({ ...doc, events })).events;
      expect(many, `${readable}`).toHaveLength(Math.min(MAX_LOG_EVENTS, readable + 1));
      expect(many.filter((e) => e.code === 'log_events_unread'), `${readable}`).toHaveLength(1);
      const truncated = many.filter((e) => e.code === 'log_truncated');
      if (readable + 1 <= MAX_LOG_EVENTS) expect(truncated).toEqual([]);
      else expect(truncated.map((e) => e.message)).toEqual([`${(readable - (MAX_LOG_EVENTS - 2)).toLocaleString('en')} more log messages were not imported`]);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(() => normalizeJson('{"format": "athena-sky-flight", "samples": [1, 2')).toThrow(LogFormatError);
    expect(() => normalizeJson('{"format": "athena-sky-flight", "samples": [1, 2')).toThrow('Invalid JSON');
    expect(() => normalizeJson('{"samples": []}')).toThrow('Not an Athena-sky flight export');
    expect(() => normalizeJson('[{"t": 1, "lat": 1, "lon": 1}]')).toThrow('Not an Athena-sky flight export');
    expect(() => normalizeJson('{"format": "athena-sky-flight", "samples": []} trailing')).toThrow('Invalid JSON');
    expect(() => normalizeJson(`{"format": "athena-sky-flight", "samples": [{"t": 1, "lat": 1, "lon": 1, "mode": "${'x'.repeat(1_100_000)}"}]}`)).toThrow('larger than a megabyte');
  });

  it('reads CSV logs with a byte order mark and rows out of time order', () => {
    const csv = '\uFEFFtime (ms),latitude,longitude\n# a comment\n400,25,121\n0,25.1,121\n\n200,25.2,121\r\n100,25.3,121\n';
    const log = normalizeCsv(csv, 0);
    expect(log.samples.map((x) => [x.t, x.lat])).toEqual([
      [0, 25.1],
      [200, 25.2],
      [400, 25],
    ]);
    expect(() => normalizeCsv(`time,latitude,longitude\n0,1,${'2'.repeat(1_100_000)}\n`, 0)).toThrow('longer than a megabyte');
    expect(() => normalizeCsv(`time,latitude,longitude,${Array.from({ length: 2500 }, (_, i) => `c${i}`).join(',')}\n0,1,2\n`, 0)).toThrow('CSV has more than 2000 columns');
    // Long rows are read as far as the columns used.
    expect(normalizeCsv(`time,latitude,longitude\n0,25,121,${'9,'.repeat(300_000)}\n1,25.1,121\n`, 0).samples.map((x) => x.lat)).toEqual([25, 25.1]);
  });

  it('keeps ten thousand messages of a log, the last one saying how many more it had', () => {
    const home = { lat: 25.03, lon: 121.56 };
    const plan = {
      home: { ...home, alt: 0 },
      items: [{ id: newItemId(), type: 'takeoff' as const, alt: 20 }, { id: newItemId(), type: 'waypoint' as const, ...destinationPoint(home, 45, 80), alt: 20 }, { id: newItemId(), type: 'rtl' as const }],
      rallyPoints: [],
      geofence: null,
      defaultSpeed: 8,
      defaultAlt: 20,
    };
    const sim = simulateMission(plan, { home, startTime: Date.UTC(2026, 3, 1, 8, 0, 0), ulog: true, drone: { groundAltMsl: 8, seed: 3 } });
    const own = normalizeLog(sim.ulog!, 'flight.ulg').events.length;
    // 12 000 more 'L' (logged string) messages at the end of the file.
    const text = Buffer.from('Spam message');
    const one = Buffer.alloc(3 + 9 + text.length);
    one.writeUInt16LE(9 + text.length, 0);
    one.write('L', 2, 'latin1');
    one.writeUInt8(6, 3);
    one.writeBigUInt64LE(5_000_000n, 4);
    text.copy(one, 12);
    const log = normalizeLog(Buffer.concat([sim.ulog!, ...Array.from({ length: 12_000 }, () => one)]), 'spam.ulg');
    expect(log.events).toHaveLength(MAX_LOG_EVENTS);
    expect(log.events[MAX_LOG_EVENTS - 1]).toMatchObject({
      code: 'log_truncated',
      message: `${(own + 12_000 - (MAX_LOG_EVENTS - 1)).toLocaleString('en')} more log messages were not imported`,
    });

    // Messages at a time beyond the years 0000–9999 are left out, and said to be, before ten
    // thousand are kept – they take no place, wherever they are in the file (read again once the
    // log's time base is known): as in a JSON export of the same messages.
    const broken = Buffer.from(one);
    broken.writeBigUInt64LE(2n ** 62n, 4);
    const spam = (parts: [Buffer, number][]) => normalizeLog(Buffer.concat([sim.ulog!, ...parts.flatMap(([b, n]) => Array.from({ length: n }, () => b))]), 'spam.ulg');
    const inYears = (e: { t: number }) => e.t >= Date.UTC(2026, 0, 1) && e.t <= Date.UTC(2027, 0, 1);
    const beyond = (n: number) => `${n.toLocaleString('en')} log messages at times beyond the years 0000–9999 (UTC) not imported`;
    // 5 000 of them among the first ten thousand: the 5 100 others all kept.
    const mixed = spam([
      [broken, 5_000],
      [one, 5_100],
    ]);
    expect(mixed.events).toHaveLength(own + 5_100 + 1);
    expect(mixed.events.every(inYears)).toBe(true);
    expect(mixed.events.filter((e) => e.code === 'log_event_times').map((e) => e.message)).toEqual([beyond(5_000)]);
    expect(mixed.events.filter((e) => e.code === 'log_truncated')).toHaveLength(0);
    // More than room for, those beyond before, after and on both sides of them: ten thousand in
    // all – the earliest at good times, the last of them saying how many more there were.
    const cases: [Buffer, number][][] = [
      [
        [broken, 600],
        [one, 9_900],
      ],
      [
        [broken, 600],
        [one, 10_000],
      ],
      [
        [one, 10_000],
        [broken, 600],
      ],
      [
        [broken, 300],
        [one, 10_200],
        [broken, 300],
      ],
    ];
    for (const parts of cases) {
      const good = own + parts.reduce((n, [b, k]) => n + (b === one ? k : 0), 0);
      const log = spam(parts);
      const label = parts.map(([b, k]) => `${b === one ? 'good' : 'beyond'} ${k}`).join(', ');
      expect(log.events.every(inYears), label).toBe(true);
      expect(log.events.filter((e) => e.code === 'log_event_times').map((e) => e.message), label).toEqual([beyond(600)]);
      if (good + 1 <= MAX_LOG_EVENTS) {
        expect(log.events, label).toHaveLength(good + 1);
        expect(log.events.filter((e) => e.code === 'log_truncated'), label).toHaveLength(0);
      } else {
        expect(log.events, label).toHaveLength(MAX_LOG_EVENTS);
        expect(log.events.filter((e) => e.code === null), label).toHaveLength(MAX_LOG_EVENTS - 2);
        expect(log.events.filter((e) => e.code === 'log_truncated').map((e) => e.message), label).toEqual([`${(good - (MAX_LOG_EVENTS - 2)).toLocaleString('en')} more log messages were not imported`]);
      }
    }
  });

  it('leaves out the messages and dropouts of a ULog without a time base of its own at times beyond the years 0000–9999 as it is dated (ending when received) before keeping ten thousand', () => {
    // Boot times only (no GNSS time): the log is dated to end when it was received – 2 s after
    // its first position at 1 s (all in milliseconds a whole number of 4 µs: exact in doubles).
    const receivedAt = Date.UTC(2026, 3, 1, 8, 0, 0);
    const LAST = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
    /** Positions at 1, 2 and 3 s; dropouts after a topic's sample at a time beyond the years, then after one at a good time. */
    const writer = (beyondDropouts: number): ULogWriter => {
      const w = new ULogWriter(0);
      w.format('vehicle_global_position:uint64_t timestamp;double lat;double lon;float alt');
      w.format('sensor_tick:uint64_t timestamp');
      for (const us of [1_000_000, 2_000_000, 3_000_000]) w.data('vehicle_global_position', { timestamp: us, lat: 25, lon: 121, alt: 10 });
      w.data('sensor_tick', { timestamp: 2 ** 62 });
      for (let i = 0; i < beyondDropouts; i++) w.dropout(20);
      w.data('sensor_tick', { timestamp: 2_000_000 });
      for (let i = 0; i < 2; i++) w.dropout(20);
      return w;
    };
    // Ten thousand dropouts beyond the years take none of the places of the two after them.
    const drops = normalizeLog(writer(10_000).toBuffer(), 'dropouts.ulg', receivedAt);
    expect(drops.events.map((e) => [e.t - receivedAt, e.code, e.message])).toEqual([
      [-2000, 'log_event_times', '10,000 log messages at times beyond the years 0000–9999 (UTC) not imported'],
      [-1000, 'log_dropout', 'Logging dropout 20 ms'],
      [-1000, 'log_dropout', 'Logging dropout 20 ms'],
    ]);
    const w = writer(5);
    for (let i = 0; i < 9_000; i++) w.log(6, 2_000_000, `good ${i}`);
    for (let i = 0; i < 600; i++) w.log(6, 2 ** 62, 'broken');
    // At the last instant of the year 9999 as the log is dated, and a millisecond after it.
    const at = (ms: number) => 1000 * (ms + 2000 - receivedAt) + 1_000_000;
    w.log(6, at(LAST), 'the last instant');
    w.log(6, at(LAST + 1), 'after it');
    for (let i = 0; i < 1_000; i++) w.log(6, 2_000_000, `good ${9_000 + i}`);
    const log = normalizeLog(w.toBuffer(), 'boot-times.ulg', receivedAt);
    expect(log.absoluteTime).toBe(false);
    expect(log.endedAt).toBe(receivedAt);
    expect(log.events).toHaveLength(MAX_LOG_EVENTS);
    expect(log.events.every((e) => e.t >= receivedAt - 2000 && e.t <= LAST)).toBe(true);
    expect(log.events.filter((e) => e.code === 'log_event_times').map((e) => e.message)).toEqual(['606 log messages at times beyond the years 0000–9999 (UTC) not imported']);
    // 10 001 messages and 2 dropouts at good times: 9 998 kept, and how many more.
    expect(log.events.filter((e) => e.code === 'log_truncated').map((e) => e.message)).toEqual(['5 more log messages were not imported']);
  });

  it('leaves out messages at times beyond the years 0000–9999 before keeping ten thousand: they take no room, and the last kept says how many more there were', () => {
    const t = Date.UTC(2026, 3, 1, 8, 0, 0);
    const exported = (events: unknown[]) => Buffer.from(JSON.stringify({ format: 'athena-sky-flight', samples: [0, 1000, 2000].map((ms) => ({ t: t + ms, lat: 25, lon: 121, armed: true })), events }));
    const inYears = (e: { t: number }) => e.t >= Date.UTC(2026, 0, 1) && e.t <= Date.UTC(2027, 0, 1);
    for (const at of [1e15, -1e15]) {
      // 10 500 messages, 600 of the first 10 000 at such a time: the 9 900 others all kept (the
      // 600 took the room of 600 of them, and the one saying how many more there were was lost).
      const events = Array.from({ length: 10_500 }, (_, i) => ({ t: i % 16 === 0 && i < 9_600 ? at : t + i, message: `m${i}` }));
      const log = normalizeLog(exported(events), 'x.json');
      expect(log.events, `${at}`).toHaveLength(9_901);
      expect(log.events.every(inYears)).toBe(true);
      expect(log.events.filter((e) => e.code === null)).toHaveLength(9_900);
      expect(log.events.filter((e) => e.code !== null).map((e) => [e.t, e.code, e.message])).toEqual([[t, 'log_event_times', '600 log messages at times beyond the years 0000–9999 (UTC) not imported']]);
      // More than room for, some of them unreadable too: ten thousand in all – the earliest, the
      // last saying how many more there were, at a time that is kept – and the notes.
      for (const unreadable of [0, 3]) {
        const many = [...Array.from({ length: 11_200 }, (_, i) => ({ t: i % 16 === 0 && i < 9_600 ? at : t + i, message: `m${i}` })), ...Array.from({ length: unreadable }, () => ({ t: 'x' }))];
        const capped = normalizeLog(exported(many), 'x.json').events;
        expect(capped, `${at} ${unreadable}`).toHaveLength(MAX_LOG_EVENTS);
        expect(capped.every(inYears)).toBe(true);
        expect(capped.filter((e) => e.code === 'log_event_times')).toHaveLength(1);
        expect(capped.filter((e) => e.code === 'log_events_unread')).toHaveLength(unreadable ? 1 : 0);
        // 10 600 readable at good times: those kept, and how many more.
        const kept = MAX_LOG_EVENTS - 2 - (unreadable ? 1 : 0);
        expect(capped.filter((e) => e.code === 'log_truncated').map((e) => e.message)).toEqual([`${(10_600 - kept).toLocaleString('en')} more log messages were not imported`]);
        expect(capped.filter((e) => e.code === null)).toHaveLength(kept);
      }
    }
  });
});

describe('checking flights', () => {
  it('checks a long log of position jumps in little memory, bridging only what a drone can fly', async () => {
    const centre = destinationPoint(HOME, 0, 60_000);
    const t0 = Date.UTC(2026, 3, 1, 8);
    const zone = (id: string, at: { lat: number; lon: number }) => ({ id, name: id, type: 'prohibited', geometry: { kind: 'circle', center: at, radiusM: 8 }, floorM: 0, ceilingM: 500, activeFrom: null, activeTo: null, source: 'org', notes: '', createdAt: '', readOnly: false });
    // Forty thousand samples 200 ms apart, jumping between two places 300 m apart (1500 m/s: a
    // corrupt position, not a flight): a small zone half-way between them is not crossed.
    const a = destinationPoint(centre, 90, 150);
    const b = destinationPoint(centre, 270, 150);
    const jumps = Array.from({ length: 40_000 }, (_, i) => ({ t: t0 + i * 200, ...(i % 2 ? b : a), altRel: 50, armed: true }));
    collectGarbage();
    const base = process.memoryUsage().heapUsed;
    let peak = base;
    let on = true;
    const watch = () => {
      peak = Math.max(peak, process.memoryUsage().heapUsed);
      if (on) setImmediate(watch);
    };
    setImmediate(watch);
    // Inside a large geofence: every point of the log is checked against it.
    const fence = { polygon: [0, 90, 180, 270].map((d) => destinationPoint(centre, d + 45, 2000)), maxAlt: null, action: 'rtl' as const };
    const jumped = await checkComplianceAsync({ samples: jumps, maxAltitudeM: 120, zones: [], authorizations: [], geofence: fence });
    on = false;
    expect((peak - base) / 1_048_576, 'heap grown (MB)').toBeLessThan(150);
    expect(jumped).toEqual({ compliant: true, violations: [] });
    expect(await checkComplianceAsync({ samples: jumps, maxAltitudeM: 120, zones: [zone('Between', centre) as never], authorizations: [], geofence: null })).toEqual({ compliant: true, violations: [] });
    // At 60 m/s – as fast as drones fly – the stretch between two samples a second apart is checked.
    const fast = [
      { t: t0, ...destinationPoint(centre, 90, 30), altRel: 50, armed: true },
      { t: t0 + 1000, ...destinationPoint(centre, 270, 30), altRel: 50, armed: true },
    ];
    expect((await checkComplianceAsync({ samples: fast, maxAltitudeM: 120, zones: [zone('Crossed', centre) as never], authorizations: [], geofence: null })).violations).toEqual([
      { type: 'zone', zoneId: 'Crossed', message: 'Entered prohibited airspace "Crossed"' },
    ]);
  }, 60_000);


  it('checks a flight in slices bounded by time, however much each point costs', async () => {
    // Controlled airspace over the whole flight; ten thousand authorisations over it but below it,
    // ten thousand requested for its mission elsewhere (the flight is held to them all) and – last –
    // the one it flew in: every point of the flight is held against twenty thousand of them, twice.
    const centre = destinationPoint(HOME, 90, 40_000);
    const t0 = Date.UTC(2026, 3, 1, 8);
    const ring = Array.from({ length: 8 }, (_, i) => destinationPoint(centre, i * 45, 1000));
    const zone = { id: 'z', name: 'Control zone', type: 'controlled', geometry: { kind: 'polygon', polygon: ring }, floorM: 0, ceilingM: 500, activeFrom: null, activeTo: null, source: 'org', notes: '', createdAt: '', readOnly: false };
    const authorizations = [
      ...Array.from({ length: 10_000 }, (_, k) => ({ reference: `LOW-${k}`, geometry: { kind: 'cylinder' as const, center: centre, radiusM: 900 }, maxAltM: 20 })),
      ...Array.from({ length: 10_000 }, (_, k) => ({ reference: `M-${k}`, geometry: { kind: 'cylinder' as const, center: destinationPoint(centre, k % 360, 3000 + k), radiusM: 50 }, maxAltM: 120, missionId: 'm1' })),
      { reference: 'ATH-ALL', geometry: { kind: 'cylinder' as const, center: centre, radiusM: 900 }, maxAltM: 120 },
    ];
    const samples = Array.from({ length: 1000 }, (_, i) => {
      const p = destinationPoint(centre, ((i * 2) / (2 * Math.PI * 150)) * 360, 150);
      return { t: t0 + i * 200, lat: p.lat, lon: p.lon, altRel: 50, armed: true };
    });
    collectGarbage();
    // The longest gap between two turns of the event loop while the check runs – in wall time and
    // in CPU time of this thread (as `stallOf`) – the last one, up to the end of the check, included:
    // a check that never gives the loop a turn is one single gap.
    let worst = 0;
    let blocked = 0;
    let last = performance.now();
    let lastCpu = threadCpuMs();
    const gapEnds = () => {
      const now = performance.now();
      const cpu = threadCpuMs();
      worst = Math.max(worst, now - last);
      blocked = Math.max(blocked, Math.min(now - last, cpu - lastCpu));
      last = now;
      lastCpu = cpu;
    };
    let on = true;
    const tick = () => {
      gapEnds();
      if (on) setImmediate(tick);
    };
    setImmediate(tick);
    const started = performance.now();
    const result = await checkComplianceAsync({ samples, maxAltitudeM: 120, zones: [zone as never], authorizations, missionId: 'm1', geofence: null });
    const took = performance.now() - started;
    gapEnds();
    on = false;
    expect(result).toEqual({ compliant: true, violations: [] });
    // Slices of a few milliseconds – done at once, the check takes over a second here.
    expectNoStall('compliance check', { worst, blocked, took });
  }, 60_000);
});
