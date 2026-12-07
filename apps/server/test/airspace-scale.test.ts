/**
 * Airspace work at scale (airspace/volume.ts, geometry.ts, mission-check.ts, providers.ts,
 * utm-monitor.ts, realtime/hub.ts): an organisation's most zones checked against long corridors a
 * slice at a time – the same answers, the event loop never held long; the most points an
 * organisation's zones may have; its zones kept at hand and changed in place, let go when many
 * organisations' are; the live monitor waiting for what it checks against after a change; a start
 * being checked never sent after a later stop.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { destinationPoint, distancePointToSegmentM, lonSpan, missionPath, normalizeLon, pointShapeDistance, shapeDistanceM, spanRefusal, type LatLon, type MissionPlan, type Shape, type Telemetry } from '@athena-sky/shared';
import { LinkClient, VirtualDrone } from '@athena-sky/simulator';
import { PreparedVolume } from '../src/airspace/volume';
import { checkVolumeSteps } from '../src/airspace/geometry';
import { AirspaceService, OrgZoneProvider } from '../src/airspace/providers';
import { checkMissionAirspaceAsync, checkOrgVolumeAsync } from '../src/airspace/mission-check';
import { inEffectRow, inEffectSteps, inEffectWindows } from '../src/airspace/in-effect';
import { runAtOnce } from '../src/lib/slice';
import { JOBS_PER_OWNER, JOBS_WAITING_PER_MEMBER, jobSlots, workOwner } from '../src/lib/turns';
import { START_WAITING_MAX } from '../src/realtime/hub';
import { api, signup, startServer, threadCpuMs, waitFor, type Session, type TestServer } from './helpers';

const HOME = { lat: 25.0732, lon: 121.5355 };

let s: TestServer;
let owner: Session;
let call: ReturnType<typeof api>;
let org: string;
beforeAll(async () => {
  s = await startServer();
  owner = await signup(s.app, { name: 'Zelda Zones' });
  call = api(s.app, owner);
  org = `/api/v2/organisations/${owner.orgId}`;
});
afterAll(async () => {
  await s.close();
});

/** A polygon of `n` corners around `c` (radius `r` m). */
const ring = (c: LatLon, r: number, n: number) => Array.from({ length: n }, (_, k) => destinationPoint(c, (k * 360) / n, r));

/** Stores zones directly (as many as an organisation may have, quickly). */
function storeZones(orgId: string, zones: { name: string; type?: string; polygon: LatLon[] }[]): void {
  s.ctx.db.tx(() => {
    for (const z of zones) {
      s.ctx.db.run(
        `INSERT INTO airspace_zones (id, org_id, name, type, geometry, floor_m, ceiling_m, source, notes, created_at) VALUES (?, ?, ?, ?, ?, 0, 120, 'manual', '', ?)`,
        crypto.randomUUID(),
        orgId,
        z.name,
        z.type ?? 'controlled',
        JSON.stringify({ kind: 'polygon', polygon: z.polygon }),
        new Date().toISOString(),
      );
    }
  });
  s.ctx.airspace.invalidate(orgId);
}

/**
 * The event loop's longest stretch of work of its own while `f` runs: between two turns, the CPU
 * time of its thread (at most the time that passed) – a stretch made long by other load on the
 * machine, which keeps the thread from running, adds nothing to it. The garbage of the set-up is
 * collected first: only the work of `f` is measured.
 */
async function longestStretch<T>(f: () => Promise<T>): Promise<{ value: T; longestMs: number }> {
  (globalThis as { gc?: () => void }).gc?.();
  let last = performance.now();
  let lastCpu = threadCpuMs();
  let longest = 0;
  const gap = () => {
    const now = performance.now();
    const cpu = threadCpuMs();
    longest = Math.max(longest, Math.min(now - last, cpu - lastCpu));
    last = now;
    lastCpu = cpu;
  };
  const tick = setInterval(gap, 1);
  try {
    await new Promise((r) => setTimeout(r, 20));
    last = performance.now();
    lastCpu = threadCpuMs();
    longest = 0;
    const value = await f();
    gap();
    return { value, longestMs: longest };
  } finally {
    clearInterval(tick);
  }
}

describe('distances from a prepared volume', () => {
  it('as shapeDistanceM up to the limit asked for – above it, only that', () => {
    let seed = 11;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const near = (c: LatLon, r: number) => destinationPoint(c, rnd() * 360, rnd() * r);
    const shape = (kind: number, c: LatLon, size: number): Shape => {
      if (kind === 0) return { kind: 'point', point: near(c, size), radiusM: rnd() * size * 0.3 };
      if (kind === 1) {
        const line = [near(c, size)];
        for (let i = 1, n = 1 + Math.floor(rnd() * 40); i < n; i++) line.push(destinationPoint(line[i - 1]!, rnd() * 360, rnd() * size * 0.4));
        return { kind: 'line', line, radiusM: rnd() * size * 0.2 };
      }
      const n = 3 + Math.floor(rnd() * 60);
      const centre = near(c, size);
      return { kind: 'polygon', polygon: Array.from({ length: n }, (_, i) => destinationPoint(centre, (i * 360) / n + rnd() * (300 / n), size * (0.1 + rnd() * 0.5))), ...(rnd() < 0.3 ? { radiusM: rnd() * 30 } : {}) };
    };
    let within = 0;
    // Here, far north (where a projection's scale east–west changes fastest) and far south across 180°.
    for (const [centre, n, sizes] of [
      [HOME, 3000, [50, 500, 5000]],
      [{ lat: 80.5, lon: 20 }, 900, [500, 5000, 50_000]],
      [{ lat: -83, lon: 179.9 }, 900, [500, 5000, 50_000]],
    ] as [LatLon, number, number[]][]) {
      for (let t = 0; t < n; t++) {
        const size = sizes[t % 3]!;
        const a = shape(Math.floor(rnd() * 3), centre, size);
        const b = shape(Math.floor(rnd() * 3), near(centre, size), size);
        const exact = shapeDistanceM(a, b);
        const volume = new PreparedVolume(a);
        for (const limit of [0, 50, 300, 3000, Infinity]) {
          const got = runAtOnce(volume.distanceSteps(b, limit));
          if (exact <= limit) {
            within++;
            expect(got, `${JSON.stringify(centre)} ${t} ${limit}`).toBe(exact);
          } else expect(got).toBeGreaterThan(limit);
        }
      }
    }
    expect(within).toBeGreaterThan(9000);
  });

  it('as shapeDistanceM for shapes going on round a pole – from either end', () => {
    let seed = 57;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pts = (s: Shape) => (s.kind === 'point' ? [s.point] : s.kind === 'line' ? s.line : s.polygon);
    /** A line of legs of 100–440 km round the pole at 82°–85° (10°–45° of longitude each), a circle's polygon, or a point. */
    const shape = (c: LatLon): Shape => {
      const kind = Math.floor(rnd() * 3);
      const start = destinationPoint(c, rnd() * 360, rnd() * 100_000);
      if (kind === 0) return { kind: 'point', point: start, radiusM: rnd() * 2000 };
      if (kind === 1) return { kind: 'polygon', polygon: ring(start, 2000 + rnd() * 50_000, 3 + Math.floor(rnd() * 30)), ...(rnd() < 0.3 ? { radiusM: rnd() * 300 } : {}) };
      const line = [start];
      const way = rnd() < 0.5 ? 1 : -1;
      for (let i = 1, n = 2 + Math.floor(rnd() * 12); i < n; i++) {
        const prev = line[i - 1]!;
        const lat = Math.sign(prev.lat) * Math.min(85, Math.max(82, Math.abs(prev.lat) + rnd() - 0.5));
        const lon = prev.lon + (way * (100 + rnd() * 340)) / (111.195 * Math.cos((lat * Math.PI) / 180));
        line.push({ lat, lon: ((((lon + 180) % 360) + 360) % 360) - 180 });
      }
      return { kind: 'line', line, radiusM: rnd() * 2000 };
    };
    const reversed = (s: Shape): Shape => (s.kind === 'line' ? { ...s, line: [...s.line].reverse() } : s.kind === 'polygon' ? { ...s, polygon: [...s.polygon].reverse() } : s);
    let within = 0;
    let around = 0;
    for (let t = 0; t < 1500; t++) {
      const c = { lat: (rnd() < 0.5 ? -1 : 1) * (82 + rnd() * 2.5), lon: rnd() * 360 - 180 };
      const a = shape(c);
      const b = shape(destinationPoint(c, rnd() * 360, 150_000));
      if ([a, b].some((x) => pts(x).some((q) => Math.abs(q.lat) > 85))) continue;
      const exact = shapeDistanceM(a, b);
      // Within the accuracy claimed (distances up to 500 km): from either end, the same.
      if (!(exact < 450_000)) continue;
      for (const x of [a, reversed(a)]) {
        const d = shapeDistanceM(x, b);
        expect(d, `${t}`).toBeCloseTo(exact, 6);
        const volume = new PreparedVolume(x);
        for (const limit of [0, 500, 5000, 50_000, Infinity]) {
          const got = runAtOnce(volume.distanceSteps(b, limit));
          if (d <= limit) {
            within++;
            // The same pair of edges can be measured at two places 360° apart (as many as are near
            // enough to matter): within a nanometre.
            expect(Math.abs(got - d), `${t} ${limit}`).toBeLessThan(1e-6);
          } else expect(got).toBeGreaterThan(limit);
        }
      }
      if (a.kind === 'line' && a.line.length > 2 && Math.abs(a.line.reduce((sum, q, i) => (i ? sum + ((((q.lon - a.line[i - 1]!.lon + 180) % 360) + 360) % 360) - 180 : 0), 0)) > 180) around++;
    }
    expect(within).toBeGreaterThan(2000);
    expect(around).toBeGreaterThan(100);
  });

  it('as shapeDistanceM for polygons going round a pole – the cap they hold – drawn either way', () => {
    let seed = 58;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const norm = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;
    const reversed = (s: Shape): Shape => (s.kind === 'polygon' ? { ...s, polygon: [...s.polygon].reverse() } : s);
    let inside = 0;
    let outside = 0;
    for (let t = 0; t < 200; t++) {
      const sign = rnd() < 0.5 ? -1 : 1;
      const n = 5 + Math.floor(rnd() * 40);
      const lon0 = rnd() * 360 - 180;
      const way = rnd() < 0.5 ? 1 : -1;
      // Corners round the pole at 82°–85°, each less than 180° on from the one before (as drawn).
      const corners = Array.from({ length: n }, (_, i) => ({ lat: sign * (82 + rnd() * 3), lon: lon0 + (way * (i + 0.8 * (rnd() - 0.5)) * 360) / n }));
      const polygon = corners.map((q) => ({ lat: q.lat, lon: norm(q.lon) }));
      const cap: Shape = { kind: 'polygon', polygon };
      // Where its edges are at a longitude: what is nearer the pole is in it.
      const edgeLat = (lon: number): number => {
        for (let i = 0; i < n; i++) {
          const a = corners[i]!;
          const b = i + 1 < n ? corners[i + 1]! : { lat: corners[0]!.lat, lon: corners[0]!.lon + way * 360 };
          const lo = Math.min(a.lon, b.lon);
          const x = lo + ((((lon - lo) % 360) + 360) % 360);
          if (x <= Math.max(a.lon, b.lon)) return a.lat + ((b.lat - a.lat) * (x - a.lon)) / (b.lon - a.lon);
        }
        return NaN;
      };
      for (let k = 0; k < 8; k++) {
        const q = { lat: sign * (78 + rnd() * 11.9), lon: rnd() * 360 - 180 };
        const edge = edgeLat(q.lon);
        if (!(Math.abs(Math.abs(q.lat) - Math.abs(edge)) > 1e-6)) continue;
        const isIn = Math.abs(q.lat) > Math.abs(edge);
        const point: Shape = { kind: 'point', point: q, radiusM: 0 };
        const d = shapeDistanceM(cap, point);
        expect(d <= 0, `${t} ${k}`).toBe(isIn);
        if (isIn) inside++;
        else {
          outside++;
          // As far as its nearest edge on the sphere (within the accuracy claimed).
          if (Math.abs(q.lat) <= 85 && d < 450_000) {
            let nearest = Infinity;
            for (let i = 0; i < n; i++) nearest = Math.min(nearest, distancePointToSegmentM(q, polygon[i]!, polygon[(i + 1) % n]!));
            expect(d, `${t} ${k}`).toBeCloseTo(nearest, 6);
          }
        }
        for (const x of [cap, reversed(cap)]) {
          expect(shapeDistanceM(x, point), `${t} ${k}`).toBeCloseTo(d, 6);
          expect(shapeDistanceM(point, x), `${t} ${k}`).toBeCloseTo(d, 6);
          expect(pointShapeDistance(x)(q), `${t} ${k}`).toBeCloseTo(d, 6);
          const volume = new PreparedVolume(x);
          for (const limit of [0, 5000, Infinity]) {
            const got = runAtOnce(volume.distanceSteps(point, limit));
            if (d <= limit) expect(Math.abs(got - d), `${t} ${k} ${limit}`).toBeLessThan(1e-6);
            else expect(got, `${t} ${k} ${limit}`).toBeGreaterThan(limit);
          }
          // The cap as the other shape, against a point's volume.
          expect(Math.abs(runAtOnce(new PreparedVolume(point).distanceSteps(x, Infinity)) - d), `${t} ${k}`).toBeLessThan(1e-6);
        }
        // A corridor from outside it to the pole goes in.
        const across: Shape = { kind: 'line', line: [{ lat: sign * 78, lon: q.lon }, { lat: sign * 89, lon: q.lon }], radiusM: 0 };
        expect(shapeDistanceM(cap, across), `${t} ${k}`).toBeLessThanOrEqual(0);
        expect(runAtOnce(new PreparedVolume(cap).distanceSteps(across, 0)), `${t} ${k}`).toBeLessThanOrEqual(0);
        expect(runAtOnce(new PreparedVolume(across).distanceSteps(cap, 0)), `${t} ${k}`).toBeLessThanOrEqual(0);
      }
    }
    expect(inside).toBeGreaterThan(300);
    expect(outside).toBeGreaterThan(300);
  });

  it('as shapeDistanceM for a cap with a bay across the meridian of a corner – whatever corner its list starts at, either way', () => {
    // The round-57 review's zone round the South Pole: along 80°S, a bay from 10°W to 10°E down to
    // 84°S across the meridian of its corner at 0°.
    const ring = [
      { lat: -80, lon: 0 },
      { lat: -80, lon: 120 },
      { lat: -80, lon: -120 },
      { lat: -80, lon: -10 },
      { lat: -84, lon: -10 },
      { lat: -84, lon: 10 },
      { lat: -82, lon: 10 },
    ];
    const ownEdgesM = (p: LatLon) => Math.min(...ring.map((a, i) => distancePointToSegmentM(p, a, ring[(i + 1) % ring.length]!)));
    const inBay: LatLon[] = [{ lat: -83, lon: 5 }, { lat: -83, lon: -5 }, { lat: -82.5, lon: 0 }, { lat: -80.5, lon: -9.5 }];
    const inCap: LatLon[] = [{ lat: -85, lon: 0 }, { lat: -80.5, lon: 5 }, { lat: -82, lon: 60 }];
    const along: Shape = { kind: 'line', line: inBay, radiusM: 100 };
    let orders = 0;
    for (const drawn of [ring, [...ring].reverse()]) {
      for (let i = 0; i < drawn.length; i++) {
        const zone: Shape = { kind: 'polygon', polygon: [...drawn.slice(i), ...drawn.slice(0, i)] };
        const volume = new PreparedVolume(zone);
        for (const p of inBay) {
          const point: Shape = { kind: 'point', point: p, radiusM: 0 };
          const m = ownEdgesM(p);
          expect(m).toBeGreaterThan(5000);
          expect(Math.abs(runAtOnce(volume.distanceSteps(point, Infinity)) - m), `${i} ${JSON.stringify(p)}`).toBeLessThan(1e-3);
          expect(runAtOnce(volume.distanceSteps(point, 1000)), `${i} ${JSON.stringify(p)}`).toBeGreaterThan(1000);
          expect(Math.abs(runAtOnce(new PreparedVolume(point).distanceSteps(zone, Infinity)) - m), `${i} ${JSON.stringify(p)}`).toBeLessThan(1e-3);
        }
        for (const p of inCap) {
          const point: Shape = { kind: 'point', point: p, radiusM: 0 };
          expect(runAtOnce(volume.distanceSteps(point, 0)), `${i} ${JSON.stringify(p)}`).toBeLessThanOrEqual(0);
          expect(runAtOnce(new PreparedVolume(point).distanceSteps(zone, 0)), `${i} ${JSON.stringify(p)}`).toBeLessThanOrEqual(0);
        }
        // A corridor along the bay: out of the cap, from either side.
        expect(runAtOnce(volume.distanceSteps(along, 0)), `${i}`).toBeGreaterThan(5000);
        expect(runAtOnce(new PreparedVolume(along).distanceSteps(zone, 0)), `${i}`).toBeGreaterThan(5000);
        orders++;
      }
    }
    expect(orders).toBe(14);
  });
});

describe("an organisation's most zones", () => {
  // 2000 zones of 100 corners (200 000 points) on a grid of 100 × 20 km.
  const corner = { lat: 24, lon: 120 };
  const zoneAt = (k: number) => destinationPoint(destinationPoint(corner, 0, (k % 100) * 1000 + 300), 90, Math.floor(k / 100) * 1000 + 300);

  it('missions, corridors and authorisations checked a slice at a time: the event loop never held long', async () => {
    storeZones(
      owner.orgId,
      Array.from({ length: 2000 }, (_, k) => ({ name: `Zone ${k}`, polygon: ring(zoneAt(k), 200, 100) })),
    );
    // A mission of 2000 items over every zone, a corridor of 5000 points 10 km wide over them all.
    const items = [{ type: 'takeoff', alt: 40 }, ...Array.from({ length: 1998 }, (_, i) => ({ type: 'waypoint', ...destinationPoint(destinationPoint(corner, 0, (i % 200) * 500), 90, Math.floor(i / 200) * 2000), alt: 50 })), { type: 'rtl' }];
    const mission = (await call('POST', `${org}/missions`, { name: 'Over everything', plan: { home: { ...corner, alt: 0 }, items, rallyPoints: [], geofence: null, defaultSpeed: 10, defaultAlt: 50 } })).json();
    const line = Array.from({ length: 5000 }, (_, i) => destinationPoint(destinationPoint(corner, 0, (i % 500) * 200), 90, Math.floor(i / 500) * 2000));
    const window = { startAt: new Date(Date.now() + 3_600_000).toISOString(), endAt: new Date(Date.now() + 7_200_000).toISOString() };
    const checked = await longestStretch(async () => {
      const t0 = performance.now();
      const m = await call('POST', `${org}/missions/${mission.id}/airspace-check`, {});
      const corridor = await call('POST', `${org}/airspace/check`, { geometry: { kind: 'corridor', line, widthM: 10_000 }, maxAltM: 100, ...window });
      const auth = await call('POST', `${org}/airspace/authorizations`, { geometry: { kind: 'corridor', line, widthM: 10_000 }, maxAltM: 100, ...window });
      return { m, corridor, auth, ms: performance.now() - t0 };
    });
    const { m, corridor, auth, ms } = checked.value;
    expect(m.json().verdict).toBe('review');
    expect(m.json().conflicts.length).toBeGreaterThan(300);
    expect(corridor.json().conflicts).toHaveLength(2000);
    expect(auth.statusCode).toBe(201);
    expect(auth.json().status).toBe('pending');
    // Measured about 0.2–0.8 s each, the longest stretch about 5–10 ms (before: a minute or two in one go).
    expect(ms).toBeLessThan(15_000);
    expect(checked.longestMs).toBeLessThan(60);
    // In steps of little work each (about a thousand pairs of segments, or points): many steps, none long.
    const steps = checkVolumeSteps({ kind: 'line', line, radiusM: 5000 }, 0, 100, { from: Date.now(), to: Date.now() + 3_600_000 }, s.ctx.airspace.zones(owner.orgId), []);
    let n = 0;
    let longest = 0;
    for (;;) {
      const t0 = performance.now();
      const r = steps.next();
      longest = Math.max(longest, performance.now() - t0);
      n++;
      if (r.done) {
        expect(r.value).toHaveLength(2000);
        break;
      }
    }
    expect(n).toBeGreaterThan(400);
    expect(longest).toBeLessThan(30);
  }, 120_000);

  it('a member asking for many large checks at once: two run, eight wait, more are refused at once – what waits stays bounded', async () => {
    const line = Array.from({ length: 5000 }, (_, i) => destinationPoint(destinationPoint(corner, 0, (i % 500) * 200), 90, Math.floor(i / 500) * 2000));
    const body = { geometry: { kind: 'corridor', line, widthM: 10_000 }, maxAltM: 100, startAt: new Date(Date.now() + 3_600_000).toISOString(), endAt: new Date(Date.now() + 7_200_000).toISOString() };
    let most = 0;
    const watch = setInterval(() => (most = Math.max(most, jobSlots.waitingOf(`user:${owner.userId}`))), 1);
    const answers = await Promise.all(Array.from({ length: 30 }, () => call('POST', `${org}/airspace/check`, body)));
    clearInterval(watch);
    const codes = answers.map((a) => a.statusCode);
    expect(codes.filter((c) => c === 200).length).toBeGreaterThanOrEqual(JOBS_PER_OWNER + JOBS_WAITING_PER_MEMBER);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
    expect(codes.every((c) => c === 200 || c === 429)).toBe(true);
    expect(answers.find((a) => a.statusCode === 429)!.json().message).toBe('Your earlier requests are still being worked on – try again once they are done');
    expect(most).toBeLessThanOrEqual(JOBS_WAITING_PER_MEMBER);
    // Done: the member may ask again.
    expect((await call('POST', `${org}/airspace/check`, body)).statusCode).toBe(200);
  }, 120_000);

  it('at most 200 000 points in all – a zone, an import or an edit beyond is refused, saying so', async () => {
    const other = await signup(s.app, { name: 'Pia Points' });
    const at = `/api/v2/organisations/${other.orgId}`;
    const theirs = api(s.app, other);
    // 1000 zones of 199 corners, and one of 1000: 200 000 points.
    storeZones(other.orgId, Array.from({ length: 1000 }, (_, k) => ({ name: `P${k}`, polygon: ring(zoneAt(k), 200, 199) })));
    const full = await theirs('POST', `${at}/airspace/zones`, { name: 'The last points', type: 'restricted', geometry: { kind: 'polygon', polygon: ring(HOME, 500, 1000) } });
    expect(full.statusCode).toBe(201);
    const message = "An organisation's airspace zones can have at most 200000 points in all (this one's have 200000, 1 more were asked for) – simplify or delete some first";
    const one = await theirs('POST', `${at}/airspace/zones`, { name: 'One more', type: 'restricted', geometry: { kind: 'circle', center: HOME, radiusM: 50 } });
    expect(one.statusCode).toBe(409);
    expect(one.json().message).toBe(message);
    const geojson = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { name: 'Mast', radiusM: 30 }, geometry: { type: 'Point', coordinates: [HOME.lon, HOME.lat] } }] };
    const imported = await theirs('POST', `${at}/airspace/zones/import`, { geojson });
    expect(imported.statusCode).toBe(409);
    expect(imported.json().message).toBe(message);
    // Edited: one more corner is refused; as many as before fit.
    const zone = (await theirs('GET', `${at}/airspace/zones`)).json().find((z: { name: string }) => z.name === 'P0');
    const bigger = await theirs('PATCH', `${at}/airspace/zones/${zone.id}`, { geometry: { kind: 'polygon', polygon: ring(zoneAt(0), 200, 200) } });
    expect(bigger.statusCode).toBe(409);
    expect((await theirs('PATCH', `${at}/airspace/zones/${zone.id}`, { geometry: { kind: 'polygon', polygon: ring(zoneAt(0), 250, 199) } })).statusCode).toBe(200);
    // Some deleted: room again.
    expect((await theirs('DELETE', `${at}/airspace/zones/${full.json().id}`)).statusCode).toBe(200);
    expect((await theirs('POST', `${at}/airspace/zones/import`, { geojson })).statusCode).toBe(201);
  }, 60_000);

  it('two imports at once never both fit in the room of one – an organisation\'s zones change one after the other', async () => {
    const other = await signup(s.app, { name: 'Rita Race' });
    const at = `/api/v2/organisations/${other.orgId}`;
    const theirs = api(s.app, other);
    const masts = (n: number, from: number) => ({
      type: 'FeatureCollection',
      features: Array.from({ length: n }, (_, k) => ({ type: 'Feature', properties: { name: `Mast ${from + k}`, radiusM: 30 }, geometry: { type: 'Point', coordinates: [zoneAt(from + k).lon, zoneAt(from + k).lat] } })),
    });
    // The member's computations wait meanwhile (as while its checks run elsewhere): both imports
    // are read and waiting to be stored at once.
    const member = `user:${other.userId}`;
    const held = await Promise.all(Array.from({ length: JOBS_PER_OWNER }, () => jobSlots.take(member)));
    const both = Promise.all([theirs('POST', `${at}/airspace/zones/import`, { geojson: masts(1500, 0) }), theirs('POST', `${at}/airspace/zones/import`, { geojson: masts(1500, 1500) })]);
    await new Promise((r) => setTimeout(r, 500));
    for (const release of held) release();
    const answers = await both;
    expect(answers.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(answers.find((r) => r.statusCode === 409)!.json().message).toBe('An organisation can have at most 2000 airspace zones (this one has 1500) – delete some first');
    expect(s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM airspace_zones WHERE org_id = ?', other.orgId)!.n).toBe(1500);
    expect((await theirs('GET', `${at}/airspace/zones`)).json()).toHaveLength(1500);
  }, 60_000);
});

describe('authorisations and the public safety map', () => {
  it('at most 1000 requested or in effect, of 200 000 points in all – more are refused, saying so; those ended, cancelled or rejected do not count', async () => {
    const other = await signup(s.app, { name: 'Otto Open' });
    const at = `/api/v2/organisations/${other.orgId}`;
    const theirs = api(s.app, other);
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const far = destinationPoint(HOME, 200, 90_000);
    // Stored directly (as many as an organisation may have, quickly).
    const store = (n: number, status: string, endAt: number) =>
      s.ctx.db.tx(() => {
        for (let k = 0; k < n; k++) {
          s.ctx.db.run(
            `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, is_public, created_at) VALUES (?, ?, ?, ?, 100, ?, ?, ?, '[]', 0, ?)`,
            crypto.randomUUID(),
            other.orgId,
            `ATH-${crypto.randomUUID()}`,
            JSON.stringify({ kind: 'cylinder', center: destinationPoint(far, 90, k * 200), radiusM: 50 }),
            iso(now - 3_600_000),
            iso(endAt),
            status,
            iso(now),
          );
        }
      });
    store(999, 'approved', now + 3_600_000);
    store(30, 'cancelled', now + 3_600_000);
    store(30, 'rejected', now + 3_600_000);
    store(30, 'approved', now - 60_000);
    const request = (k: number, geometry?: unknown) =>
      theirs('POST', `${at}/airspace/authorizations`, { geometry: geometry ?? { kind: 'cylinder', center: destinationPoint(far, 0, 2000 + k * 300), radiusM: 50 }, maxAltM: 100, startAt: iso(now + 60_000), endAt: iso(now + 7_200_000) });
    const last = await request(0);
    expect(last.statusCode, last.body).toBe(201);
    const refused = await request(1);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toBe('An organisation can have at most 1000 authorisations requested or in effect (this one has 1000) – cancel some first, or wait until some end');
    // One cancelled: room again.
    expect((await theirs('POST', `${at}/airspace/authorizations/${last.json().id}/cancel`)).statusCode).toBe(200);
    expect((await request(2)).statusCode).toBe(201);
    // Points: a corridor's line, a cylinder 1 – 199 999 in all, then.
    s.ctx.db.run(`UPDATE authorizations SET status = 'cancelled' WHERE id IN (SELECT id FROM authorizations WHERE org_id = ? AND status = 'approved' AND end_at > ? LIMIT 10)`, other.orgId, iso(Date.now()));
    const open = () => s.ctx.db.get<{ points: number }>(`SELECT SUM(points) AS points FROM authorizations WHERE org_id = ? AND status IN ('pending', 'approved') AND end_at > ?`, other.orgId, iso(Date.now()))!.points;
    s.ctx.db.run(`UPDATE authorizations SET points = points + ? WHERE id = (SELECT id FROM authorizations WHERE org_id = ? AND status = 'approved' AND end_at > ? LIMIT 1)`, 199_999 - open(), other.orgId, iso(Date.now()));
    expect(open()).toBe(199_999);
    const corridor = { kind: 'corridor', line: [destinationPoint(far, 0, 9000), destinationPoint(far, 0, 9500)], widthM: 50 };
    const tooMany = await request(3, corridor);
    expect(tooMany.statusCode).toBe(409);
    expect(tooMany.json().message).toBe(
      "The volumes of an organisation's authorisations requested or in effect can have at most 200000 points in all (this one's have 199999, 2 more were asked for) – cancel some first, or wait until some end",
    );
    const fits = await request(4);
    expect(fits.statusCode, fits.body).toBe(201);
    expect(s.ctx.db.get<{ points: number }>('SELECT points FROM authorizations WHERE id = ?', fits.json().id)!.points).toBe(1);
    expect(open()).toBe(200_000);
    // Room made for the corridor's two points: it is stored with them.
    expect((await theirs('POST', `${at}/airspace/authorizations/${fits.json().id}/cancel`)).statusCode).toBe(200);
    s.ctx.db.run(`UPDATE authorizations SET status = 'cancelled' WHERE id = (SELECT id FROM authorizations WHERE org_id = ? AND status = 'approved' AND points = 1 AND end_at > ? LIMIT 1)`, other.orgId, iso(Date.now()));
    const along = await request(5, corridor);
    expect(along.statusCode, along.body).toBe(201);
    expect(s.ctx.db.get<{ points: number }>('SELECT points FROM authorizations WHERE id = ?', along.json().id)!.points).toBe(2);
    expect(open()).toBe(200_000);
  }, 60_000);

  it('read and written a page at a time: every one, in order, as asked for', async () => {
    const other = await signup(s.app, { name: 'Lena Lists' });
    const at = `/api/v2/organisations/${other.orgId}`;
    const now = Date.now();
    // 250 approved public reservations (a long corridor each), created one second apart, starting in reverse order.
    // Far from where the other checks here are made.
    const away = destinationPoint(HOME, 200, 300_000);
    const line = Array.from({ length: 2000 }, (_, i) => destinationPoint(away, 90, i * 10));
    s.ctx.db.tx(() => {
      for (let i = 0; i < 250; i++) {
        s.ctx.db.run(
          `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, requested_by, conflicts, decision_reason, decided_at, is_public, created_at, approved_at)
           VALUES (?, ?, ?, ?, 100, ?, ?, 'approved', ?, '[]', 'Automatically approved – no conflicts', ?, 1, ?, ?)`,
          crypto.randomUUID(),
          other.orgId,
          `R-${String(i).padStart(3, '0')}`,
          JSON.stringify({ kind: 'corridor', line, widthM: 50 }),
          new Date(now + (300 - i) * 60_000).toISOString(),
          new Date(now + 2 * 86_400_000).toISOString(),
          other.userId,
          new Date(now).toISOString(),
          new Date(now - (250 - i) * 1000).toISOString(),
          new Date(now).toISOString(),
        );
      }
    });
    const theirs = api(s.app, other);
    const all = await theirs('GET', `${at}/airspace/authorizations?limit=300`);
    expect(all.headers['x-total-count']).toBe('250');
    const refs = all.json().map((x: { reference: string }) => x.reference);
    expect(refs).toHaveLength(250);
    // The most recent first.
    expect(refs.slice(0, 2)).toEqual(['R-249', 'R-248']);
    expect(refs.at(-1)).toBe('R-000');
    expect(all.json()[0].geometry.line).toHaveLength(2000);
    const some = (await theirs('GET', `${at}/airspace/authorizations?limit=120&offset=100`)).json().map((x: { reference: string }) => x.reference);
    expect(some).toEqual(refs.slice(100, 220));
    // The safety map of their area: as many as an answer shows (25 of these corridors of 2000 points
    // make its 50 000), the earliest start first – saying there are more (see safety-map.test.ts).
    const box = [away.lon - 0.5, away.lat - 0.5, away.lon + 0.5, away.lat + 0.5].join(',');
    const map = (await s.app.inject({ method: 'GET', url: `/api/v2/public/safety-map?bbox=${box}` })).json();
    expect(map.truncated).toBe(true);
    expect(map.reservations).toHaveLength(25);
    expect(map.reservations.every((r: { operator: string }) => r.operator.includes('Lena'))).toBe(true);
    const shownStarts = map.reservations.map((r: { startAt: string }) => r.startAt);
    expect(shownStarts).toEqual([...shownStarts].sort());
    expect(map.reservations[0].geometry.line).toHaveLength(2000);
    expect(typeof map.from).toBe('string');
  });

  it('in effect at some time of a period: exactly those a full look finds, in the order of their start – whatever the window of the index', async () => {
    const { db } = s.ctx;
    const a = await signup(s.app, { name: 'Ivy Interval' });
    const b = await signup(s.app, { name: 'Ian Interval' });
    const T = Date.parse('2027-03-01T00:00:00.000Z');
    const iso = (ms: number) => new Date(ms).toISOString();
    let seed = 11;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const spans = [60_000, 3_600_000, 6 * 3_600_000, 86_400_000, 7 * 86_400_000];
    const statuses = ['approved', 'approved', 'cancelled', 'pending', 'rejected'];
    // Of every span (up to 7 days), many starting – and ending – at the same moments; two organisations'.
    db.tx(() => {
      for (let k = 0; k < 3000; k++) {
        const start = T + Math.floor(random() * 60) * 4 * 3_600_000;
        db.run(
          `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, is_public, created_at) VALUES (?, ?, ?, '{}', 100, ?, ?, ?, '[]', ?, ?)`,
          crypto.randomUUID(),
          random() < 0.5 ? a.orgId : b.orgId,
          `IV-${k}`,
          iso(start),
          iso(start + spans[Math.floor(random() * spans.length)]!),
          statuses[Math.floor(random() * statuses.length)]!,
          random() < 0.5 ? 1 : 0,
          iso(T),
        );
      }
    });
    const windows = [
      [T, T],
      [T + 8 * 3_600_000, T + 9 * 3_600_000],
      [T - 10 * 86_400_000, T + 20 * 86_400_000],
      [T + 6 * 86_400_000, T + 8 * 86_400_000],
      [T + 4 * 3_600_000, T + 4 * 3_600_000 + 60_000],
      [T + 40 * 86_400_000, T + 41 * 86_400_000],
      [T - 30 * 86_400_000, T - 29 * 86_400_000],
    ];
    const before = inEffectWindows.size;
    try {
      for (const size of [1, 2, 3, 7, 500]) {
        inEffectWindows.size = size;
        for (const [from, to] of windows) {
          for (const status of ['approved', 'cancelled']) {
            for (const scope of [{ orgId: a.orgId }, { where: ' AND a.org_id != ?', args: [a.orgId] }, { where: ' AND a.is_public = 1' }] as const) {
              const keys = runAtOnce(inEffectSteps(db, { status, from: iso(from!), to: iso(to!), ...scope }));
              const plain = db.all(
                `SELECT a.rowid AS rid, a.start_at, a.end_at FROM authorizations a
                  WHERE a.status = ? AND a.start_at <= ? AND a.end_at >= ?${'orgId' in scope ? ' AND a.org_id = ?' : scope.where} ORDER BY a.start_at, a.end_at, a.rowid`,
                status,
                iso(to!),
                iso(from!),
                ...('orgId' in scope ? [scope.orgId] : (scope.args ?? [])),
              );
              expect(keys, `window ${size}, ${iso(from!)}–${iso(to!)}, ${status}, ${JSON.stringify(scope)}`).toEqual(plain);
            }
          }
        }
      }
    } finally {
      inEffectWindows.size = before;
    }
    // A key read later is the row it was – not another's that took its rowid.
    const key = runAtOnce(inEffectSteps(db, { status: 'approved', from: iso(T), to: iso(T + 30 * 86_400_000), orgId: a.orgId })).at(-1)!;
    expect(inEffectRow(db, key, { status: 'approved' }, 'a.reference')).not.toBeNull();
    expect(inEffectRow(db, { ...key, end_at: iso(Date.parse(key.end_at) + 1) }, { status: 'approved' }, 'a.reference')).toBeNull();
    expect(inEffectRow(db, key, { status: 'cancelled' }, 'a.reference')).toBeNull();
    // Its rowid gone to another organisation's authorisation of the same status and times (the
    // last row deleted, a new one takes its rowid): no longer the organisation's – nor read as such.
    const add = (org: string, ref: string): number => {
      db.run(
        `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, is_public, created_at) VALUES (?, ?, ?, '{}', 100, ?, ?, 'approved', '[]', 1, ?)`,
        crypto.randomUUID(),
        org,
        ref,
        iso(T + 3_600_000),
        iso(T + 7_200_000),
        iso(T),
      );
      return db.get<{ rid: number }>('SELECT rowid AS rid FROM authorizations WHERE reference = ?', ref)!.rid;
    };
    const rid = add(a.orgId, 'A-LAST');
    const theirs = { status: 'approved', orgId: a.orgId };
    const found = runAtOnce(inEffectSteps(db, { ...theirs, from: iso(T + 3_600_000), to: iso(T + 3_600_000) })).find((k) => k.rid === rid)!;
    expect(inEffectRow<{ reference: string }>(db, found, theirs, 'a.reference')?.reference).toBe('A-LAST');
    db.run('DELETE FROM authorizations WHERE rowid = ?', rid);
    expect(add(b.orgId, 'B-NOW')).toBe(rid);
    expect(inEffectRow(db, found, theirs, 'a.reference')).toBeNull();
    expect(inEffectRow(db, found, { status: 'approved', where: ' AND a.org_id != ?', args: [b.orgId] }, 'a.reference')).toBeNull();
    // Looked for without an organisation: as it is now.
    expect(inEffectRow<{ reference: string }>(db, found, { status: 'approved' }, 'a.reference')?.reference).toBe('B-NOW');
    // Times past the last ISO year ('+275760-…'): none, no failure – the API takes the years 0000–9999
    // alone; one in effect in the last days of year 9999 is found though a week after them is past it.
    expect(runAtOnce(inEffectSteps(db, { status: 'approved', from: '+275760-09-06T00:00:00.000Z', to: '+275760-09-13T00:00:00.000Z' }))).toEqual([]);
    const map = await s.app.inject({ method: 'GET', url: `/api/v2/public/safety-map?from=${encodeURIComponent('+275760-09-06T00:00:00.000Z')}&to=${encodeURIComponent('+275760-09-13T00:00:00.000Z')}` });
    expect(map.statusCode).toBe(400);
    expect(map.json().message).toBe('from must be a date of the years 0000 to 9999 (UTC)');
    // One written with a year of four digits that a time zone's offset takes beyond them: the same.
    const offset = await s.app.inject({ method: 'GET', url: `/api/v2/public/safety-map?from=${encodeURIComponent('9999-12-31T00:00:00Z')}&to=${encodeURIComponent('9999-12-31T23:00:00-14:00')}` });
    expect(offset.statusCode).toBe(400);
    expect(offset.json().message).toBe('to must be a date of the years 0000 to 9999 (UTC)');
    const last = await s.app.inject({ method: 'GET', url: `/api/v2/public/safety-map?from=${encodeURIComponent('9999-12-30T00:00:00.000Z')}&to=${encodeURIComponent('9999-12-31T23:59:59.999Z')}` });
    expect(last.statusCode).toBe(200);
    expect(last.json().reservations).toEqual([]);
    db.run(
      `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, is_public, created_at) VALUES (?, ?, 'LAST-YEAR', '{}', 100, '9999-12-20T00:00:00.000Z', '9999-12-25T00:00:00.000Z', 'approved', '[]', 1, ?)`,
      crypto.randomUUID(),
      a.orgId,
      iso(T),
    );
    try {
      const late = runAtOnce(inEffectSteps(db, { status: 'approved', from: '9999-12-21T00:00:00.000Z', to: '9999-12-28T00:00:00.000Z', orgId: a.orgId }));
      expect(late.map((k) => inEffectRow<{ reference: string }>(db, k, { status: 'approved', orgId: a.orgId }, 'a.reference')?.reference)).toEqual(['LAST-YEAR']);
    } finally {
      db.run("DELETE FROM authorizations WHERE reference = 'LAST-YEAR'");
    }
  });

  it('however many ended before, finding those in effect never reads through them – checks, the live monitor and compliance stay quick', async () => {
    // A server of its own: what this file's other tests leave in effect (tens of megabytes of public
    // authorisations) is not read here – only what is looked for.
    const t = await startServer();
    try {
      const { db } = t.ctx;
      const c = await signup(t.app, { name: 'Hal History' });
      const now = Date.now();
      const iso = (ms: number) => new Date(ms).toISOString();
      // 400 000 approved, ended over the last year (4 minutes each) – and one public in effect in an hour.
      db.tx(() => {
        for (let k = 0; k < 400_000; k++) {
          const end = now - 60_000 - k * 78_000;
          db.run(
            `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, is_public, created_at) VALUES (?, ?, ?, ?, 100, ?, ?, 'approved', '[]', 1, ?)`,
            crypto.randomUUID(),
            c.orgId,
            `OLD-${k}`,
            JSON.stringify({ kind: 'cylinder', center: destinationPoint(HOME, 180, 50_000), radiusM: 50 }),
            iso(end - 240_000),
            iso(end),
            iso(end - 240_000),
          );
        }
        db.run(
          `INSERT INTO authorizations (id, org_id, reference, geometry, max_alt_m, start_at, end_at, status, conflicts, is_public, created_at) VALUES (?, ?, 'AHEAD', ?, 100, ?, ?, 'approved', '[]', 1, ?)`,
          crypto.randomUUID(),
          c.orgId,
          JSON.stringify({ kind: 'cylinder', center: destinationPoint(HOME, 180, 50_000), radiusM: 50 }),
          iso(now + 3_600_000),
          iso(now + 7_200_000),
          iso(now),
        );
      });
      // Each step of the walk: a window of the index of their end – not the year before (the work of
      // a step: the CPU time of this thread, at most the time it took).
      const steps = inEffectSteps(db, { status: 'approved', from: iso(now), to: iso(now + 3_600_000) });
      let longest = 0;
      for (;;) {
        const t0 = performance.now();
        const c0 = threadCpuMs();
        const r = steps.next();
        longest = Math.max(longest, Math.min(performance.now() - t0, threadCpuMs() - c0));
        if (r.done) break;
      }
      expect(longest).toBeLessThan(10);
      // A check, the public safety map and the live monitor's reading.
      const theirs = api(t.app, c);
      const at = `/api/v2/organisations/${c.orgId}`;
      const window = { startAt: iso(now + 600_000), endAt: iso(now + 4_200_000) };
      const checked = await longestStretch(async () => {
        const check = await theirs('POST', `${at}/airspace/check`, { geometry: { kind: 'cylinder', center: destinationPoint(HOME, 180, 50_000), radiusM: 100 }, maxAltM: 100, ...window });
        const map = await t.app.inject({ method: 'GET', url: `/api/v2/public/safety-map?from=${encodeURIComponent(iso(now))}&to=${encodeURIComponent(iso(now + 86_400_000))}` });
        const tel = { t: now, lat: HOME.lat, lon: HOME.lon, altRel: 40, altMsl: 50, inAir: true } as unknown as Telemetry;
        await t.ctx.utm.detectWhenReady(c.orgId, 'drone', 'Kite', tel);
        return { check, map };
      });
      expect(checked.value.check.statusCode).toBe(200);
      expect(checked.value.map.statusCode).toBe(200);
      expect(checked.value.map.json().reservations.map((r: { reference: string }) => r.reference)).toEqual(['AHEAD']);
      expect(checked.longestMs).toBeLessThan(40);
    } finally {
      await t.close();
    }
  }, 120_000);
});

describe('zones at hand', () => {
  it("read a row at a time, only the organisation's – a row freed meanwhile and taken by another organisation's zone is not read as its own", async () => {
    const a = await signup(s.app, { name: 'Rhea Rowid' });
    const b = await signup(s.app, { name: 'Rory Rowid' });
    storeZones(a.orgId, Array.from({ length: 40 }, (_, k) => ({ name: `A ${String(k).padStart(2, '0')}`, polygon: ring(destinationPoint(HOME, 0, 30_000 + k * 500), 100, 8) })));
    // Its last zone: the highest rowid.
    storeZones(a.orgId, [{ name: 'zzz-t', polygon: ring(destinationPoint(HOME, 90, 30_000), 100, 8) }]);
    const { db } = s.ctx;
    const rid = db.get<{ rid: number }>("SELECT rowid AS rid FROM airspace_zones WHERE org_id = ? AND name = 'zzz-t'", a.orgId)!.rid;
    // Right after the reading found its rows (before it read them): the last one deleted, and the
    // other organisation's new zone takes its rowid.
    const all = db.all.bind(db);
    let swapped = false;
    const spy = vi.spyOn(db, 'all').mockImplementation(((sql: string, ...args: unknown[]) => {
      const out = all(sql, ...(args as never[]));
      if (!swapped && sql.startsWith('SELECT rowid AS rid FROM airspace_zones WHERE org_id = ?') && args[0] === a.orgId) {
        swapped = true;
        db.run('DELETE FROM airspace_zones WHERE rowid = ?', rid);
        storeZones(b.orgId, [{ name: 'B secret', type: 'prohibited', polygon: ring(destinationPoint(HOME, 90, 30_000), 100, 8) }]);
      }
      return out;
    }) as typeof db.all);
    try {
      s.ctx.airspace.invalidate(a.orgId);
      await s.ctx.airspace.ready(a.orgId);
    } finally {
      spy.mockRestore();
    }
    expect(swapped).toBe(true);
    expect(db.get<{ rid: number }>('SELECT rowid AS rid FROM airspace_zones WHERE org_id = ?', b.orgId)!.rid).toBe(rid);
    const names = s.ctx.airspace.zones(a.orgId).map((z) => z.name);
    expect(names).toHaveLength(40);
    expect(names).not.toContain('B secret');
    expect(names).not.toContain('zzz-t');
  });

  it('a zone created, edited or deleted is checked at once – the others are not read again', async () => {
    const other = await signup(s.app, { name: 'Hana Hand' });
    const at = `/api/v2/organisations/${other.orgId}`;
    const theirs = api(s.app, other);
    storeZones(other.orgId, Array.from({ length: 50 }, (_, k) => ({ name: `Far ${k}`, polygon: ring(destinationPoint(HOME, 180, 20_000 + k * 1000), 200, 20) })));
    await s.ctx.airspace.ready(other.orgId);
    const before = s.ctx.airspace.zones(other.orgId);
    const check = async () =>
      (await theirs('POST', `${at}/airspace/check`, { geometry: { kind: 'cylinder', center: HOME, radiusM: 100 }, maxAltM: 100, startAt: new Date(Date.now() + 60_000).toISOString(), endAt: new Date(Date.now() + 3_600_000).toISOString() })).json();
    expect((await check()).verdict).toBe('clear');
    const created = (await theirs('POST', `${at}/airspace/zones`, { name: 'Here', type: 'restricted', geometry: { kind: 'circle', center: HOME, radiusM: 50 } })).json();
    expect((await check()).conflicts.map((c: { name: string }) => c.name)).toEqual(['Here']);
    await theirs('PATCH', `${at}/airspace/zones/${created.id}`, { geometry: { kind: 'circle', center: destinationPoint(HOME, 0, 5000), radiusM: 50 } });
    expect((await check()).verdict).toBe('clear');
    await theirs('PATCH', `${at}/airspace/zones/${created.id}`, { geometry: { kind: 'circle', center: HOME, radiusM: 50 }, name: 'A here' });
    expect((await check()).conflicts.map((c: { name: string }) => c.name)).toEqual(['A here']);
    // In name order, as the database orders them; the others the very same objects (not read again).
    const after = s.ctx.airspace.zones(other.orgId);
    expect(after[0]!.name).toBe('A here');
    expect(after.slice(1)).toEqual(before);
    after.slice(1).forEach((z, i) => expect(z).toBe(before[i]));
    await theirs('DELETE', `${at}/airspace/zones/${created.id}`);
    expect((await check()).verdict).toBe('clear');
    expect(s.ctx.airspace.zones(other.orgId)).toHaveLength(50);
  });

  it('a zone changed while the zones are being read is never lost – whatever the moment of the change', async () => {
    const other = await signup(s.app, { name: 'Rita Race' });
    storeZones(other.orgId, Array.from({ length: 300 }, (_, k) => ({ name: `R${String(k).padStart(3, '0')}`, polygon: ring(destinationPoint(HOME, 90, 5000 + k * 500), 100, 20) })));
    const ids = s.ctx.db.all<{ id: string }>('SELECT id FROM airspace_zones WHERE org_id = ? ORDER BY name', other.orgId).map((r) => r.id);
    const provider = new OrgZoneProvider(s.ctx.db);
    for (let k = 0; k < 80; k++) {
      provider.invalidate(other.orgId);
      const reading = provider.ready(other.orgId);
      // A turn of the loop later each time: at every moment of the reading (and after it), once.
      for (let i = 0; i < k; i++) await new Promise((r) => setImmediate(r));
      const type = k % 2 ? 'prohibited' : 'danger';
      s.ctx.db.run('UPDATE airspace_zones SET type = ? WHERE id = ?', type, ids[k]);
      const change = provider.changed(other.orgId, [ids[k]!]);
      await Promise.all([reading, change]);
      expect(provider.zones(other.orgId).find((z) => z.id === ids[k])!.type, `changed after ${k} turns`).toBe(type);
    }
  });

  it('the least recently used organisations’ zones are let go beyond the points kept – and read again when needed', async () => {
    const a = await signup(s.app, { name: 'Ann A' });
    const b = await signup(s.app, { name: 'Ben B' });
    storeZones(a.orgId, [{ name: 'A1', polygon: ring(HOME, 100, 30) }]);
    storeZones(b.orgId, [{ name: 'B1', polygon: ring(HOME, 100, 30) }]);
    // Room for 40 points: one organisation's zones at a time.
    const provider = new OrgZoneProvider(s.ctx.db, 40);
    expect(provider.zonesIfReady(a.orgId)).toBeNull();
    await provider.ready(a.orgId);
    expect(provider.zonesIfReady(a.orgId)!.map((z) => z.name)).toEqual(['A1']);
    await provider.ready(b.orgId);
    expect(provider.zonesIfReady(b.orgId)!.map((z) => z.name)).toEqual(['B1']);
    // A's were let go (B's were used last); read again, they are as before.
    expect(provider.zonesIfReady(a.orgId)).toBeNull();
    await provider.ready(a.orgId);
    expect(provider.zonesIfReady(a.orgId)!.map((z) => z.name)).toEqual(['A1']);
    // One that is not at hand is still answered when asked at once.
    expect(provider.zones(b.orgId).map((z) => z.name)).toEqual(['B1']);
  });

  it('a check waiting for its turn keeps the zones it waited for – let go meanwhile, they are not read again at once', async () => {
    const a = await signup(s.app, { name: 'Pia Pinned' });
    const b = await signup(s.app, { name: 'Quin Queue' });
    storeZones(a.orgId, [{ name: 'A wall', type: 'prohibited', polygon: ring(HOME, 300, 30) }]);
    storeZones(b.orgId, [{ name: 'B1', polygon: ring(HOME, 100, 30) }]);
    // Room for one organisation's zones at a time.
    const provider = new OrgZoneProvider(s.ctx.db, 40);
    const service = new AirspaceService([provider]);
    const atOnce = vi.spyOn(provider, 'zones');
    const cached = (orgId: string) => (provider as unknown as { cache: Map<string, unknown> }).cache.has(orgId);
    const member = `user:${a.userId}`;
    const window = { from: Date.now(), to: Date.now() + 3_600_000 };
    const plan = { home: HOME, items: [{ id: 't', type: 'takeoff' as const, alt: 40 }, { id: 'w', type: 'waypoint' as const, ...destinationPoint(HOME, 0, 50), alt: 40 }], rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 40 };
    for (const which of ['volume', 'mission'] as const) {
      // The member's computations under way: the check, its zones read, waits for one to end.
      const held = await Promise.all(Array.from({ length: JOBS_PER_OWNER }, () => jobSlots.take(member)));
      const check = workOwner.run(member, () =>
        which === 'volume'
          ? checkOrgVolumeAsync(s.ctx.db, service, a.orgId, { kind: 'point', point: HOME, radiusM: 50 }, 0, 100, window)
          : checkMissionAirspaceAsync(s.ctx.db, service, a.orgId, plan as never).then((r) => r!.conflicts),
      );
      await waitFor(() => jobSlots.waitingOf(member) === 1);
      expect(cached(a.orgId)).toBe(true);
      // Meanwhile another organisation's zones are read: A's are let go.
      await provider.ready(b.orgId);
      expect(cached(a.orgId)).toBe(false);
      for (const release of held) release();
      const conflicts = await check;
      expect(conflicts.map((c) => [c.name, c.severity]), which).toEqual([['A wall', 'blocking']]);
      // Checked against the zones it had: none read at once.
      expect(atOnce, which).not.toHaveBeenCalled();
      await provider.ready(a.orgId);
    }
  });

  it('the live monitor checks against what it has read; after a change it waits for it – never a stale answer', async () => {
    const other = await signup(s.app, { name: 'Max Monitor' });
    const at = `/api/v2/organisations/${other.orgId}`;
    const theirs = api(s.app, other);
    const centre = destinationPoint(HOME, 90, 30_000);
    await theirs('POST', `${at}/airspace/zones`, { name: 'Control', type: 'controlled', geometry: { kind: 'circle', center: centre, radiusM: 500 }, ceilingM: 300 });
    const tel = { t: Date.now(), lat: centre.lat, lon: centre.lon, altRel: 40, altMsl: 50, inAir: true } as unknown as Telemetry;
    expect((await s.ctx.utm.detectWhenReady(other.orgId, 'drone', 'Kite', tel)).map((d) => d.code)).toEqual(['zone_infringement']);
    const auth = await theirs('POST', `${at}/airspace/authorizations`, { geometry: { kind: 'cylinder', center: centre, radiusM: 200 }, maxAltM: 100, startAt: new Date().toISOString(), endAt: new Date(Date.now() + 3_600_000).toISOString() });
    const id = auth.json().id;
    if (auth.json().status === 'pending') await theirs('POST', `${at}/airspace/authorizations/${id}/decision`, { decision: 'approve' });
    // Approved just now: what was read before is not used – the check waits for it to be read again.
    expect(s.ctx.utm.detect(other.orgId, 'drone', 'Kite', { ...tel, t: Date.now() })).toBeNull();
    expect(await s.ctx.utm.detectWhenReady(other.orgId, 'drone', 'Kite', { ...tel, t: Date.now() })).toEqual([]);
  });
});

describe('a start being checked', () => {
  let client: LinkClient;
  let drone: VirtualDrone;
  let droneId: string;
  beforeAll(async () => {
    const created = (await call('POST', `${org}/drones`, { name: 'Swift', model: 'X4' })).json();
    droneId = created.id;
    drone = new VirtualDrone({ home: HOME, groundAltMsl: 10, seed: 5 });
    client = new LinkClient({ url: `${s.wsBase}/api/v2/link`, key: created.linkKey, drone, timeScale: 4 });
    client.start();
    await waitFor(() => s.ctx.hub.droneState(droneId)?.online && s.ctx.hub.telemetryOf(droneId), 10_000);
    const items = [{ type: 'takeoff', alt: 20 }, { type: 'waypoint', ...destinationPoint(HOME, 45, 150), alt: 20 }, { type: 'land' }];
    const missionId = (await call('POST', `${org}/missions`, { name: 'Short hop', plan: { home: { ...HOME, alt: 0 }, items, rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 20 } })).json().id;
    expect((await call('POST', `${org}/missions/${missionId}/upload`, { droneId })).json().result).toBe('accepted');
  }, 30_000);
  afterAll(async () => {
    await client?.stop();
  });

  it('a stop sent meanwhile goes at once and the start is not sent after it; any other command follows the start', async () => {
    const received: string[] = [];
    const handle = drone.handleCommand.bind(drone);
    drone.handleCommand = (c, p) => {
      received.push(c);
      return handle(c, p);
    };
    const me = { id: owner.userId, name: 'Zelda', role: 'owner' as const };
    const start = s.ctx.hub.sendCommand(owner.orgId, droneId, me, 'mission_start');
    const hold = s.ctx.hub.sendCommand(owner.orgId, droneId, me, 'hold');
    const [started, held] = await Promise.all([start, hold]);
    expect(held.delivered).toBe(true);
    expect(started).toMatchObject({ result: 'rejected', delivered: false });
    expect(started.message).toBe('Swift was told to stop (hold, land, return or pause) while the airspace was checked – mission_start not sent');
    expect(received).toEqual(['hold']);
    // What waits for the start was sent before the stop: it is not sent after it either (start,
    // fly somewhere, hold: the drone holds; start, take off, land: it never takes off after landing).
    for (const [moving, params, stop] of [
      ['goto', { ...destinationPoint(HOME, 0, 40), alt: 20 }, 'hold'],
      ['takeoff', { alt: 10 }, 'land'],
    ] as const) {
      received.length = 0;
      const begin = s.ctx.hub.sendCommand(owner.orgId, droneId, me, 'mission_start');
      const move = s.ctx.hub.sendCommand(owner.orgId, droneId, me, moving, params);
      const halt = s.ctx.hub.sendCommand(owner.orgId, droneId, me, stop);
      const [begun, moved, halted] = await Promise.all([begin, move, halt]);
      expect(halted.delivered).toBe(true);
      expect(begun).toMatchObject({ result: 'rejected', delivered: false });
      expect(moved).toEqual({ result: 'rejected', delivered: false, message: `Swift was told to stop (hold, land, return or pause) after ${moving} was sent – ${moving} not sent` });
      expect(received).toEqual([stop]);
    }
    // Another command waits for the start being checked: the drone gets them in the order sent.
    received.length = 0;
    const again = s.ctx.hub.sendCommand(owner.orgId, droneId, me, 'mission_start');
    const speed = s.ctx.hub.sendCommand(owner.orgId, droneId, me, 'set_speed', { speed: 5 });
    expect((await again).delivered).toBe(true);
    expect((await speed).delivered).toBe(true);
    expect(received).toEqual(['mission_start', 'set_speed']);
    await s.ctx.hub.sendCommand(owner.orgId, droneId, me, 'land');
  }, 30_000);

  it('eight commands at most wait for a start being checked – more are refused at once', async () => {
    const me = { id: owner.userId, name: 'Zelda', role: 'owner' as const };
    const start = s.ctx.hub.sendCommand(owner.orgId, droneId, me, 'mission_start');
    const later = await Promise.all(Array.from({ length: 10 }, () => s.ctx.hub.sendCommand(owner.orgId, droneId, me, 'set_speed', { speed: 5 })));
    expect(START_WAITING_MAX).toBe(8);
    expect(later.filter((o) => o.result === 'rejected' && o.message === '8 commands wait for the airspace check of Swift\'s start – try again once it is answered')).toHaveLength(2);
    await start;
    await s.ctx.hub.sendCommand(owner.orgId, droneId, me, 'land');
  }, 30_000);

  it('a command received over the API before a stop is sent over the live link (while it waited for its turns) is not sent after it', async () => {
    const received: string[] = [];
    const handle = drone.handleCommand.bind(drone);
    drone.handleCommand = (c, p) => {
      received.push(c);
      return handle(c, p);
    };
    const me = { id: owner.userId, name: 'Zelda', role: 'owner' as const };
    const hub = s.ctx.hub;
    // Right after the request is received – before its turns – a stop goes over the live link.
    const stopAfterReceived = async (stop: string, body: object, stopParams: object = {}) => {
      const stops = hub.stopsSentTo.bind(hub);
      let stopped = false;
      const spy = vi.spyOn(hub, 'stopsSentTo').mockImplementation((id: string) => {
        const n = stops(id);
        if (!stopped && id === droneId) {
          stopped = true;
          queueMicrotask(() => void hub.sendCommand(owner.orgId, droneId, me, stop, stopParams));
        }
        return n;
      });
      try {
        const res = await call('POST', `${org}/drones/${droneId}/commands`, body);
        expect(stopped).toBe(true);
        return res;
      } finally {
        spy.mockRestore();
      }
    };
    try {
      for (const [command, params] of [
        ['goto', { ...destinationPoint(HOME, 0, 40), alt: 20 }],
        ['takeoff', { alt: 10 }],
        ['mission_start', {}],
      ] as const) {
        received.length = 0;
        const moved = await stopAfterReceived('hold', { command, params });
        expect(moved.statusCode).toBe(409);
        expect(moved.json().message).toBe(`Swift was told to stop (hold, land, return or pause) after ${command} was received – ${command} not sent`);
        await waitFor(() => received.length > 0, 5000);
        expect(received).toEqual(['hold']);
      }
      // Switching it to a mode that stops it (hold, return, land) is a stop too.
      for (const mode of ['HOLD', 'LOITER', 'RTL', 'LAND']) {
        received.length = 0;
        const moved = await stopAfterReceived('set_mode', { command: 'goto', params: { ...destinationPoint(HOME, 0, 40), alt: 20 } }, { mode });
        expect(moved.statusCode).toBe(409);
        expect(moved.json().message).toBe('Swift was told to stop (hold, land, return or pause) after goto was received – goto not sent');
        await waitFor(() => received.length > 0, 5000);
        expect(received).toEqual(['set_mode']);
      }
      // A stop received before another stop still goes after it (holding, then landing as asked).
      received.length = 0;
      expect((await stopAfterReceived('hold', { command: 'land' })).statusCode).toBe(200);
      await waitFor(() => received.length === 2, 5000);
      expect(received).toEqual(['hold', 'land']);
      // Received after the stop: sent.
      received.length = 0;
      expect((await call('POST', `${org}/drones/${droneId}/commands`, { command: 'set_speed', params: { speed: 5 } })).statusCode).toBe(200);
      expect(received).toEqual(['set_speed']);
    } finally {
      drone.handleCommand = handle;
    }
  }, 30_000);

  it("a mission uploaded and started in one request (the planner's Resume now) is not started after a stop sent since the request was received", async () => {
    const received: string[] = [];
    const handle = drone.handleCommand.bind(drone);
    drone.handleCommand = (c, p) => {
      received.push(c);
      return handle(c, p);
    };
    const me = { id: owner.userId, name: 'Zelda', role: 'owner' as const };
    const hub = s.ctx.hub;
    await waitFor(() => hub.telemetryOf(droneId)?.inAir === false && !hub.telemetryOf(droneId)?.armed, 30_000);
    const items = [{ type: 'takeoff', alt: 20 }, { type: 'waypoint', ...destinationPoint(HOME, 90, 120), alt: 20 }, { type: 'land' }];
    const missionId = (await call('POST', `${org}/missions`, { name: 'Resumed hop', plan: { home: { ...HOME, alt: 0 }, items, rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 20 } })).json().id;
    const sequence = hub.stopSequence.bind(hub);
    const upload = hub.uploadMission.bind(hub);
    try {
      // Told to hold right after the request was received (it then waited for its turns), or while
      // the mission was being uploaded: uploaded – not started.
      for (const when of ['received', 'uploading'] as const) {
        received.length = 0;
        let stopped = false;
        const stopNow = () => {
          if (stopped) return;
          stopped = true;
          queueMicrotask(() => void hub.sendCommand(owner.orgId, droneId, me, 'hold'));
        };
        const spy =
          when === 'received'
            ? vi.spyOn(hub, 'stopSequence').mockImplementation(() => {
                const n = sequence();
                stopNow();
                return n;
              })
            : vi.spyOn(hub, 'uploadMission').mockImplementation((...args) => {
                stopNow();
                return upload(...args);
              });
        try {
          const res = await call('POST', `${org}/missions/${missionId}/upload`, { droneId, start: true });
          expect(stopped, when).toBe(true);
          expect(res.statusCode, `${when}: ${res.body}`).toBe(200);
          expect(res.json(), when).toEqual({
            result: 'accepted',
            message: null,
            start: { result: 'rejected', message: 'Swift was told to stop (hold, land, return or pause) after the start was asked for – mission not started' },
          });
          await waitFor(() => received.length > 0, 5000);
          expect(received, when).toEqual(['hold']);
          expect(hub.droneState(droneId)?.mission?.missionId, when).toBe(missionId);
        } finally {
          spy.mockRestore();
        }
      }
      // No stop since it was asked for: uploaded and started – the drone takes off.
      received.length = 0;
      const res = await call('POST', `${org}/missions/${missionId}/upload`, { droneId, start: true });
      expect(res.json()).toMatchObject({ result: 'accepted', start: { result: 'accepted' } });
      expect(received).toEqual(['mission_start']);
      await waitFor(() => hub.telemetryOf(droneId)?.inAir, 10_000);
      // Not asked to start: only uploaded (as before).
      await hub.sendCommand(owner.orgId, droneId, me, 'land');
      await waitFor(() => hub.telemetryOf(droneId)?.inAir === false && !hub.telemetryOf(droneId)?.armed, 30_000);
      received.length = 0;
      const only = await call('POST', `${org}/missions/${missionId}/upload`, { droneId });
      expect(only.json()).toEqual({ result: 'accepted', message: null });
      expect(received).toEqual([]);
    } finally {
      drone.handleCommand = handle;
    }
  }, 60_000);

  it('a loaded mission going on round a pole more than twice (loaded by an earlier release) is not started – saying why', async () => {
    const received: string[] = [];
    const handle = drone.handleCommand.bind(drone);
    drone.handleCommand = (c, p) => {
      received.push(c);
      return handle(c, p);
    };
    const me = { id: owner.userId, name: 'Zelda', role: 'owner' as const };
    const hub = s.ctx.hub;
    try {
      await waitFor(() => hub.telemetryOf(droneId)?.inAir === false && !hub.telemetryOf(droneId)?.armed, 30_000);
      // 42° a leg west at 84.5°S, 18 legs: 756° of longitude – uploads refuse it now (not valid).
      const spiral = Array.from({ length: 19 }, (_, i) => ({ lat: -84.5, lon: normalizeLon(-42 * i) }));
      const plan = {
        home: { ...spiral[0]!, alt: 0 },
        items: [{ type: 'takeoff', alt: 40 }, ...spiral.slice(1).map((q) => ({ type: 'waypoint', ...q, alt: 50 })), { type: 'land' }],
        rallyPoints: [],
        geofence: null,
        defaultSpeed: 10,
        defaultAlt: 50,
      } as unknown as MissionPlan;
      const gyre = (await call('POST', `${org}/missions`, { name: 'Gyre', plan })).json().id as string;
      expect((await call('POST', `${org}/missions/${gyre}/upload`, { droneId })).statusCode).toBe(400);
      // Loaded as an earlier release did (no limit then).
      expect((await hub.uploadMission(owner.orgId, droneId, me, { id: gyre, name: 'Gyre', plan })).result).toBe('accepted');
      received.length = 0;
      const span = lonSpan(missionPath(hub.flownFromHere(droneId, plan)));
      expect(span).toBeGreaterThan(720);
      expect(await hub.sendCommand(owner.orgId, droneId, me, 'mission_start')).toEqual({
        result: 'rejected',
        delivered: false,
        message: `The airspace check of "Gyre" failed – ${spanRefusal('The route', span)} – mission_start not sent`,
      });
      expect(received).toEqual([]);
      // Sent with a blocked check overridden by an owner: not flown either – started, resumed or
      // switched to MISSION mode.
      expect((await hub.uploadMission(owner.orgId, droneId, me, { id: gyre, name: 'Gyre', plan, airspaceAccepted: true })).result).toBe('accepted');
      expect(hub.droneState(droneId)?.mission?.missionId).toBe(gyre);
      const refusedAll = async (name: string, why: string) => {
        for (const [command, params] of [['mission_start', {}], ['mission_resume', {}], ['set_mode', { mode: 'MISSION' }]] as const) {
          expect(await hub.sendCommand(owner.orgId, droneId, me, command, params), command).toEqual({
            result: 'rejected',
            delivered: false,
            message: `The airspace check of "${name}" failed – ${why} – ${command} not sent`,
          });
        }
      };
      await refusedAll('Gyre', spanRefusal('The route', span));
      expect(received).toEqual([]);
      // A short hop whose geofence goes on round a pole more than twice (42° a vertex west at
      // 84.5°S, 20 vertices): uploads refuse it now, its airspace check is refused (400) – loaded by an
      // earlier release, it is not flown, overridden or not.
      const fence = Array.from({ length: 20 }, (_, i) => ({ lat: -84.5, lon: normalizeLon(-42 * i) }));
      const fenceSpan = lonSpan(fence);
      expect(fenceSpan).toBeGreaterThan(720);
      const hop = {
        home: { ...HOME, alt: 0 },
        items: [{ type: 'takeoff', alt: 20 }, { type: 'waypoint', ...destinationPoint(HOME, 45, 150), alt: 20 }, { type: 'land' }],
        rallyPoints: [],
        geofence: { polygon: fence, maxAlt: null, action: 'rtl' },
        defaultSpeed: 8,
        defaultAlt: 20,
      } as unknown as MissionPlan;
      const fenced = (await call('POST', `${org}/missions`, { name: 'Fenced', plan: hop })).json().id as string;
      const upload = await call('POST', `${org}/missions/${fenced}/upload`, { droneId });
      expect(upload.statusCode).toBe(400);
      expect(upload.body).toContain(spanRefusal('The geofence', fenceSpan));
      const check = await call('POST', `${org}/missions/${fenced}/airspace-check`, { droneId });
      expect(check.statusCode).toBe(400);
      expect(check.json().message).toBe(spanRefusal('The geofence', fenceSpan));
      for (const airspaceAccepted of [false, true]) {
        expect((await hub.uploadMission(owner.orgId, droneId, me, { id: fenced, name: 'Fenced', plan: hop, airspaceAccepted })).result).toBe('accepted');
        await refusedAll('Fenced', spanRefusal('The geofence', fenceSpan));
      }
      expect(received).toEqual([]);
      // The same hop in a fence round it (overridden as well): started as usual.
      const around = [0, 90, 180, 270].map((bearing) => destinationPoint(HOME, bearing + 45, 1000));
      const fine = { ...hop, geofence: { polygon: around, maxAlt: null, action: 'rtl' } } as unknown as MissionPlan;
      expect((await hub.uploadMission(owner.orgId, droneId, me, { id: fenced, name: 'Fenced', plan: fine, airspaceAccepted: true })).result).toBe('accepted');
      expect((await hub.sendCommand(owner.orgId, droneId, me, 'mission_start')).result).toBe('accepted');
      expect(received).toEqual(['mission_start']);
      await hub.sendCommand(owner.orgId, droneId, me, 'land');
      await waitFor(() => hub.telemetryOf(droneId)?.inAir === false && !hub.telemetryOf(droneId)?.armed, 30_000);
    } finally {
      drone.handleCommand = handle;
    }
  }, 90_000);
});
