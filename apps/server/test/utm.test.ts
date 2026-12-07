import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { destinationPoint, normalizeLon, type Telemetry } from '@athena-sky/shared';
import { api, signup, startServer, type Session, type TestServer } from './helpers';
import { authShape, checkVolume, reservedWindow } from '../src/airspace/geometry';

const HOME = { lat: 25.0732, lon: 121.5355 };

let s: TestServer;
let owner: Session;
let call: ReturnType<typeof api>;
let droneId: string;

const tel = (p: { lat: number; lon: number }, altRel = 40, inAir = true): Telemetry =>
  ({ t: Date.now(), lat: p.lat, lon: p.lon, altMsl: altRel + 10, altRel, heading: 0, groundSpeed: 0, climbRate: 0, roll: 0, pitch: 0, yaw: 0, battery: { pct: 80, voltage: 22 }, gps: { fix: 3, sats: 12 }, mode: 'MISSION', armed: inAir, inAir }) as unknown as Telemetry;
const codes = async (p: { lat: number; lon: number }, altRel = 40, now = Date.now()) => (await s.ctx.utm.detectWhenReady(owner.orgId, droneId, 'Falcon', tel(p, altRel), now)).map((d) => `${d.code}:${d.level}`);

beforeAll(async () => {
  s = await startServer();
  owner = await signup(s.app);
  call = api(s.app, owner);
  droneId = (await call('POST', `/api/v2/organisations/${owner.orgId}/drones`, { name: 'Falcon', model: 'X4' })).json().id;
  const zone = (body: Record<string, unknown>) => call('POST', `/api/v2/organisations/${owner.orgId}/airspace/zones`, body);
  // Restricted circle 1 km north, controlled polygon 1 km east, power line 1 km west, future TFR 1 km south.
  await zone({ name: 'Helipad', type: 'restricted', geometry: { kind: 'circle', center: destinationPoint(HOME, 0, 1000), radiusM: 200 }, floorM: 0, ceilingM: 100 });
  await zone({
    name: 'CTR',
    type: 'controlled',
    geometry: { kind: 'polygon', polygon: [0, 90, 180, 270].map((b) => destinationPoint(destinationPoint(HOME, 90, 1000), b + 45, 300)) },
    floorM: 0,
    ceilingM: 600,
  });
  await zone({ name: 'Power line', type: 'hazard_powerline', geometry: { kind: 'line', line: [destinationPoint(HOME, 270, 1000), destinationPoint(destinationPoint(HOME, 270, 1000), 0, 500)], bufferM: 20 }, floorM: 0, ceilingM: 60 });
  await zone({
    name: 'Stadium TFR',
    type: 'temporary',
    geometry: { kind: 'circle', center: destinationPoint(HOME, 180, 1000), radiusM: 300 },
    floorM: 0,
    ceilingM: 1000,
    activeFrom: new Date(Date.now() + 86_400_000).toISOString(),
    activeTo: new Date(Date.now() + 2 * 86_400_000).toISOString(),
  });
});

afterAll(async () => {
  await s.close();
});

describe('UTM conformance rules', () => {
  it('reports infringement inside circles (negative signed distance) and polygons, approach and hazards', async () => {
    expect(await codes(destinationPoint(HOME, 0, 1000))).toEqual(['zone_infringement:critical']);
    expect(await codes(destinationPoint(HOME, 0, 700))).toEqual(['zone_approach:warning']);
    expect(await codes(destinationPoint(HOME, 0, 500))).toEqual([]);
    expect(await codes(destinationPoint(HOME, 90, 1000))).toEqual(['zone_infringement:warning']);
    // 30 m from the line = 10 m outside its 20 m buffer.
    expect(await codes(destinationPoint(destinationPoint(HOME, 270, 1000), 90, 30))).toEqual(['hazard_proximity:warning']);
    expect(await codes(HOME, 40)).toEqual([]);
  });

  it('respects altitude bands, activity windows and the ground', async () => {
    expect(await codes(destinationPoint(HOME, 0, 1000), 110)).toEqual([]);
    expect(await codes(destinationPoint(destinationPoint(HOME, 270, 1000), 90, 30), 80)).toEqual([]);
    expect(await codes(destinationPoint(HOME, 180, 1000))).toEqual([]);
    expect(await codes(destinationPoint(HOME, 180, 1000), 40, Date.now() + 1.5 * 86_400_000)).toEqual(['zone_infringement:critical']);
    expect(await s.ctx.utm.detectWhenReady(owner.orgId, droneId, 'Falcon', tel(destinationPoint(HOME, 0, 1000), 0, false))).toEqual([]);
  });

  it('exempts controlled airspace covered by an approved authorisation, never restricted areas', async () => {
    const now = Date.now();
    const req = await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/authorizations`, {
      geometry: { kind: 'cylinder', center: destinationPoint(HOME, 90, 1000), radiusM: 150 },
      maxAltM: 100,
      startAt: new Date(now - 60_000).toISOString(),
      endAt: new Date(now + 3_600_000).toISOString(),
    });
    expect(req.statusCode).toBe(201);
    const auth = req.json();
    if (auth.status === 'pending') {
      expect((await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/authorizations/${auth.id}/decision`, { decision: 'approve' })).json().status).toBe('approved');
    }
    expect(await codes(destinationPoint(HOME, 90, 1000))).toEqual([]);
    // Above the authorised altitude or outside its cylinder it is reported again.
    expect(await codes(destinationPoint(HOME, 90, 1000), 110)).toEqual(['zone_infringement:warning']);
    expect(await codes(destinationPoint(destinationPoint(HOME, 90, 1000), 0, 200))).toEqual(['zone_infringement:warning']);
  });

  it("never accepts another drone's authorisation", async () => {
    const now = Date.now();
    const other = (await call('POST', `/api/v2/organisations/${owner.orgId}/drones`, { name: 'Heron', model: 'X8' })).json().id;
    // Inside the controlled area, clear of the earlier authorisation (a conflicting request would be refused).
    const corner = destinationPoint(destinationPoint(HOME, 90, 1000), 135, 260);
    const req = await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/authorizations`, {
      geometry: { kind: 'cylinder', center: corner, radiusM: 40 },
      maxAltM: 100,
      startAt: new Date(now - 60_000).toISOString(),
      endAt: new Date(now + 3_600_000).toISOString(),
      droneId: other,
    });
    const auth = req.json();
    expect(auth.status, JSON.stringify(auth.conflicts)).not.toBe('rejected');
    if (auth.status === 'pending') await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/authorizations/${auth.id}/decision`, { decision: 'approve' });
    s.ctx.utm.invalidate(owner.orgId);
    // Covers Heron, not Falcon.
    expect(await codes(corner)).toEqual(['zone_infringement:warning']);
    expect((await s.ctx.utm.detectWhenReady(owner.orgId, other, 'Heron', tel(corner), now)).map((d) => d.code)).toEqual([]);
  });

  it("reports flying into airspace another operator has reserved (named only when public)", async () => {
    const now = Date.now();
    const rival = await signup(s.app, { name: 'Rival Ops' });
    const reserve = (center: { lat: number; lon: number }, isPublic: boolean) =>
      api(s.app, rival)('POST', `/api/v2/organisations/${rival.orgId}/airspace/authorizations`, {
        geometry: { kind: 'cylinder', center, radiusM: 100 },
        maxAltM: 80,
        startAt: new Date(now - 60_000).toISOString(),
        endAt: new Date(now + 3_600_000).toISOString(),
        isPublic,
      });
    const pub = destinationPoint(HOME, 45, 2000);
    const priv = destinationPoint(HOME, 135, 2000);
    const a = (await reserve(pub, true)).json();
    expect(a.status).toBe('approved');
    expect((await reserve(priv, false)).json().status).toBe('approved');
    s.ctx.utm.invalidate(rival.orgId);
    const inside = await s.ctx.utm.detectWhenReady(owner.orgId, droneId, 'Falcon', tel(pub), Date.now());
    expect(inside.map((d) => `${d.code}:${d.level}`)).toEqual(['reservation_infringement:critical']);
    expect(inside[0]!.message).toContain(a.reference);
    const hidden = await s.ctx.utm.detectWhenReady(owner.orgId, droneId, 'Falcon', tel(priv), Date.now());
    expect(hidden.map((d) => d.code)).toEqual(['reservation_infringement']);
    expect(hidden[0]!.message).toContain('another operator');
    expect(hidden[0]!.message).not.toContain('Rival');
    // Above the reserved altitude, outside the cylinder or for the holder itself: nothing.
    expect(await codes(pub, 90)).toEqual([]);
    expect(await codes(destinationPoint(pub, 0, 150))).toEqual([]);
    expect(await s.ctx.utm.detectWhenReady(rival.orgId, droneId, 'Falcon', tel(pub), Date.now())).toEqual([]);
    // A check of our own over the private reservation names nothing that identifies it.
    const check = (await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/check`, {
      geometry: { kind: 'cylinder', center: priv, radiusM: 50 },
      maxAltM: 60,
      startAt: new Date(now).toISOString(),
      endAt: new Date(now + 1_800_000).toISOString(),
    })).json();
    expect(check.verdict).toBe('blocked');
    expect(check.conflicts[0]).toEqual({ kind: 'reservation', severity: 'blocking', name: 'Reserved airspace', message: expect.stringContaining('another operator') });
    // Its window with its dates – the end's too when it is another day.
    expect(check.conflicts[0].message).toMatch(/ \d{4}-\d{2}-\d{2} \d{2}:\d{2}–(\d{4}-\d{2}-\d{2} )?\d{2}:\d{2} UTC$/);
    expect(reservedWindow(Date.parse('2026-12-06T17:18:30Z'), Date.parse('2026-12-09T17:17:00Z'))).toBe('2026-12-06 17:18–2026-12-09 17:17 UTC');
    expect(reservedWindow(Date.parse('2026-12-06T09:00:00Z'), Date.parse('2026-12-06T10:30:00Z'))).toBe('2026-12-06 09:00–10:30 UTC');
    // Cancelling a reservation takes effect for the live monitor at once.
    expect((await api(s.app, rival)('POST', `/api/v2/organisations/${rival.orgId}/airspace/authorizations/${a.id}/cancel`)).json()).toMatchObject({ status: 'cancelled', cancellerName: 'Rival Ops', cancelledAt: expect.any(String) });
    expect(await codes(pub)).toEqual([]);
  });

  it("treats the organisation's own reservations as permission, another drone's as needing review", async () => {
    const now = Date.now();
    const window = { startAt: new Date(now - 60_000).toISOString(), endAt: new Date(now + 3_600_000).toISOString() };
    const heron = (await call('POST', `/api/v2/organisations/${owner.orgId}/drones`, { name: 'Kite', model: 'X4' })).json().id;
    const site = destinationPoint(HOME, 225, 2500);
    const geometry = { kind: 'cylinder', center: site, radiusM: 120 };
    const first = (await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/authorizations`, { geometry, maxAltM: 60, droneId, ...window })).json();
    expect(first.status).toBe('approved');
    // Same drone again: covered by our own reservation – approved.
    expect((await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/authorizations`, { geometry, maxAltM: 60, droneId, ...window })).json().status).toBe('approved');
    // Another of our drones in the same volume and time: a manager decides.
    const second = (await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/authorizations`, { geometry, maxAltM: 60, droneId: heron, ...window })).json();
    expect(second.status).toBe('pending');
    // Both approved reservations of Falcon overlap it.
    expect(second.conflicts.map((c: any) => `${c.kind}:${c.severity}`)).toEqual(['reservation:review', 'reservation:review']);
    expect(second.conflicts[0].message).toContain('Falcon');
    const ok = await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/authorizations/${second.id}/decision`, { decision: 'approve' });
    expect(ok.json().status).toBe('approved');
    // A volume check without a drone: our own airspace is clear; for a drone, others' reservations need review.
    const check = (extra: Record<string, unknown>) => call('POST', `/api/v2/organisations/${owner.orgId}/airspace/check`, { geometry, maxAltM: 60, ...window, ...extra });
    expect((await check({})).json()).toEqual({ verdict: 'clear', conflicts: [] });
    const third = (await call('POST', `/api/v2/organisations/${owner.orgId}/drones`, { name: 'Wren', model: 'X4' })).json().id;
    expect((await check({ droneId: third })).json().verdict).toBe('review');
  });

  it('reports the organisation altitude limit', async () => {
    await call('PATCH', `/api/v2/organisations/${owner.orgId}`, { settings: { maxAltitudeM: 50 } });
    expect(await codes(HOME, 60)).toEqual(['altitude_limit:warning']);
    expect(await codes(HOME, 45)).toEqual([]);
  });
});

describe('airspace across the antimeridian', () => {
  // A restricted area across 180°, its corners 10° either side of it.
  const range = { kind: 'polygon', polygon: [{ lat: -10, lon: 170 }, { lat: -10, lon: -170 }, { lat: -20, lon: -170 }, { lat: -20, lon: 170 }] };

  it('checks volumes against zones across 180°, and near it on the other side', () => {
    const zone = (id: string, geometry: unknown) => ({ id, name: id, type: 'restricted', geometry, floorM: 0, ceilingM: 1000, activeFrom: null, activeTo: null, source: 'manual', notes: '', createdAt: '', readOnly: false }) as never;
    const zones = [zone('range', range), zone('pad', { kind: 'circle', center: { lat: -15, lon: 178.8 }, radiusM: 1000 })];
    const window = { from: Date.now(), to: Date.now() + 3_600_000 };
    const ids = (g: unknown) => checkVolume(authShape(g as never), 0, 120, window, zones, []).map((c) => c.id);
    expect(ids({ kind: 'cylinder', center: { lat: -15, lon: 175 }, radiusM: 100 })).toEqual(['range']);
    expect(ids({ kind: 'cylinder', center: { lat: -15, lon: -175 }, radiusM: 100 })).toEqual(['range']);
    expect(ids({ kind: 'cylinder', center: { lat: -15, lon: 0 }, radiusM: 100 })).toEqual([]);
    expect(ids({ kind: 'cylinder', center: { lat: -15, lon: 165 }, radiusM: 100 })).toEqual([]);
    // A corridor across 180° south of both; one through both.
    expect(ids({ kind: 'corridor', line: [{ lat: -30, lon: 178.5 }, { lat: -30, lon: -178.5 }], widthM: 100 })).toEqual([]);
    expect(ids({ kind: 'corridor', line: [{ lat: -15, lon: 178.5 }, { lat: -15, lon: -178.5 }], widthM: 100 }).sort()).toEqual(['pad', 'range']);
    // From the west side of 180° through a zone east of it; stopping short of that zone.
    expect(ids({ kind: 'corridor', line: [{ lat: -15, lon: -179 }, { lat: -15, lon: 178.7 }], widthM: 100 }).sort()).toEqual(['pad', 'range']);
    expect(ids({ kind: 'corridor', line: [{ lat: -15, lon: -179 }, { lat: -15, lon: 178.9 }], widthM: 100 })).toEqual(['range']);
  });

  it("finds an organisation's zones and others' reservations across 180°, in checks and for drones in flight", async () => {
    const now = Date.now();
    const made = await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/zones`, { name: 'Date Line Range', type: 'restricted', geometry: range, floorM: 0, ceilingM: 1000 });
    expect(made.statusCode).toBe(201);
    const window = { maxAltM: 40, startAt: new Date(now).toISOString(), endAt: new Date(now + 1_800_000).toISOString() };
    const check = async (lat: number, lon: number) => (await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/check`, { geometry: { kind: 'cylinder', center: { lat, lon }, radiusM: 50 }, ...window })).json();
    for (const lon of [175, 179.99, -179.99, -175]) expect((await check(-15, lon)).conflicts.map((c: { kind: string; name: string }) => `${c.kind}:${c.name}`)).toEqual(['zone:Date Line Range']);
    for (const lon of [165, 0, -165]) expect(await check(-15, lon)).toEqual({ verdict: 'clear', conflicts: [] });
    expect(await codes({ lat: -15, lon: 175 })).toEqual(['zone_infringement:critical']);
    expect(await codes({ lat: -15, lon: -175 })).toEqual(['zone_infringement:critical']);
    expect(await codes({ lat: -15, lon: 0 })).toEqual([]);
    // Another operator's corridor reserved across 180°, south of the range.
    const rival = await signup(s.app, { name: 'Dateline Ops' });
    const reserved = (await api(s.app, rival)('POST', `/api/v2/organisations/${rival.orgId}/airspace/authorizations`, {
      geometry: { kind: 'corridor', line: [{ lat: -30, lon: 178.5 }, { lat: -30, lon: -178.5 }], widthM: 200 },
      maxAltM: 80,
      startAt: new Date(now - 60_000).toISOString(),
      endAt: new Date(now + 3_600_000).toISOString(),
      isPublic: true,
    })).json();
    expect(reserved.status).toBe('approved');
    for (const lon of [178.7, 179.99, -179.99, -178.7]) {
      const c = await check(-30, lon);
      expect(c.verdict).toBe('blocked');
      expect(c.conflicts.map((x: { kind: string; name: string }) => `${x.kind}:${x.name}`)).toEqual([`reservation:${reserved.reference}`]);
    }
    for (const lon of [178.3, 0, -178.3]) expect(await check(-30, lon)).toEqual({ verdict: 'clear', conflicts: [] });
    s.ctx.utm.invalidate(rival.orgId);
    expect(await codes({ lat: -30, lon: 179.5 })).toEqual(['reservation_infringement:critical']);
    expect(await codes({ lat: -30, lon: -179.5 })).toEqual(['reservation_infringement:critical']);
    expect(await codes({ lat: -30, lon: 0 })).toEqual([]);
  });
});

describe('airspace distances on the sphere', () => {
  // Drawn on a map around where it starts, a corridor 50 km long gets the scale at its other end
  // wrong by 4.5% at 80°: a circle 1 km off its far end measured 45 m farther than it is – and one
  // 1 km off its near end 43 m nearer with the corridor drawn the other way. Checked on the sphere,
  // it is the same check from either end.
  it('checks a corridor the same from either end of it, far from the equator too', async () => {
    const now = Date.now();
    const window = { maxAltM: 40, startAt: new Date(now).toISOString(), endAt: new Date(now + 1_800_000).toISOString() };
    const zone = async (body: Record<string, unknown>) => expect((await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/zones`, { floorM: 0, ceilingM: 100, ...body })).statusCode).toBe(201);
    for (const [lat, offset] of [[80, 1000], [60, 5000], [45, 5000], [-80, 1000]] as const) {
      // The end nearer the pole, and 50 km from it toward the equator.
      const far = { lat, lon: 10 };
      const near = destinationPoint(far, lat > 0 ? 180 : 0, 50_000);
      // A restricted area 20 m past the far end (30 m into the corridor, 20 m wide), an obstacle 30 m
      // beside it (reported within 50 m), a restricted area 40 m short of the near end.
      await zone({ name: `Into ${lat}`, type: 'restricted', geometry: { kind: 'circle', center: destinationPoint(far, 90, offset), radiusM: offset + 20 } });
      await zone({ name: `Mast ${lat}`, type: 'hazard_obstacle', geometry: { kind: 'circle', center: destinationPoint(far, 270, offset), radiusM: offset - 40 } });
      await zone({ name: `Short of ${lat}`, type: 'restricted', geometry: { kind: 'circle', center: destinationPoint(near, 90, offset), radiusM: offset - 50 } });
      const expectFound = (c: { verdict: string; conflicts: { kind: string; name: string; message: string }[] }) => {
        expect(c.verdict).toBe('blocked');
        expect(c.conflicts.map((x) => `${x.kind}:${x.name}`)).toEqual([`zone:Into ${lat}`, `hazard:Mast ${lat}`]);
        expect(c.conflicts[1]!.message).toMatch(/ within 30 m$/);
      };
      for (const [from, to] of [[near, far], [far, near]]) {
        expectFound((await call('POST', `/api/v2/organisations/${owner.orgId}/airspace/check`, { geometry: { kind: 'corridor', line: [from, to], widthM: 20 }, ...window })).json());
        // A mission flying it (10 m either side of its path).
        const plan = { home: { ...from, alt: 0 }, items: [{ type: 'takeoff', alt: 40 }, { type: 'waypoint', ...to, alt: 40 }, { type: 'land' }], rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 40 };
        const mission = await call('POST', `/api/v2/organisations/${owner.orgId}/missions`, { name: `Hop ${lat}`, plan });
        expect(mission.statusCode).toBe(201);
        expectFound((await call('POST', `/api/v2/organisations/${owner.orgId}/missions/${mission.json().id}/airspace-check`, { bufferM: 10 })).json());
      }
    }
  });
});

describe('airspace round a pole', () => {
  // The round-56 review's corridor: 84.5°S, five legs of about 440 km west round the pole – its last
  // across the meridian opposite its first point. Each edge goes the short way round between its
  // ends, whichever end it is drawn from: earlier releases took each point the short way round
  // from the first, and drew the last leg back east round the world – the other side of the pole.
  const west = [0, -42, -84, -126, -168, 150].map((lon) => ({ lat: -84.5, lon }));

  it('checks a corridor going on round a pole the same from either end: airspace checks, authorisations, missions and drones in flight', async () => {
    const pia = await signup(s.app, { name: 'Pia Polar' });
    const p = api(s.app, pia);
    const org = `/api/v2/organisations/${pia.orgId}`;
    const zone = async (body: Record<string, unknown>) => expect((await p('POST', `${org}/airspace/zones`, { floorM: 0, ceilingM: 1000, ...body })).statusCode).toBe(201);
    // A prohibited area on its last leg (171°E); a restricted one at 105°E – between its ends the other way round, where it does not go.
    await zone({ name: 'On the last leg', type: 'prohibited', geometry: { kind: 'circle', center: { lat: -84.5, lon: 171 }, radiusM: 500 } });
    await zone({ name: 'Off the corridor', type: 'restricted', geometry: { kind: 'circle', center: { lat: -84.5, lon: 105 }, radiusM: 500 } });
    const now = Date.now();
    const window = { maxAltM: 100, startAt: new Date(now + 3_600_000).toISOString(), endAt: new Date(now + 7_200_000).toISOString() };
    for (const line of [west, [...west].reverse()]) {
      const c = (await p('POST', `${org}/airspace/check`, { geometry: { kind: 'corridor', line, widthM: 2000 }, ...window })).json();
      expect(c.verdict).toBe('blocked');
      expect(c.conflicts.map((x: { kind: string; name: string }) => `${x.kind}:${x.name}`)).toEqual(['zone:On the last leg']);
      const a = (await p('POST', `${org}/airspace/authorizations`, { geometry: { kind: 'corridor', line, widthM: 2000 }, ...window })).json();
      expect(a.status).toBe('rejected');
      expect(a.conflicts.map((x: { name: string }) => x.name)).toEqual(['On the last leg']);
      // A mission flying it.
      const plan = { home: { ...line[0]!, alt: 0 }, items: [{ type: 'takeoff', alt: 40 }, ...line.slice(1).map((q) => ({ type: 'waypoint', ...q, alt: 50 })), { type: 'land' }], rallyPoints: [], geofence: null, defaultSpeed: 10, defaultAlt: 50 };
      const mission = await p('POST', `${org}/missions`, { name: 'Round the pole', plan });
      expect(mission.statusCode).toBe(201);
      const m = (await p('POST', `${org}/missions/${mission.json().id}/airspace-check`, {})).json();
      expect(m.verdict).toBe('blocked');
      expect(m.conflicts.map((x: { kind: string; name: string }) => `${x.kind}:${x.name}`)).toEqual(['zone:On the last leg']);
    }
    // Another operator's drone in the corridor reserved half a degree north, drawn either way.
    const rex = await signup(s.app, { name: 'Rex Rival' });
    const rexDrone = (await api(s.app, rex)('POST', `/api/v2/organisations/${rex.orgId}/drones`, { name: 'Skua', model: 'X4' })).json().id;
    const at = async (lat: number, lon: number) => (await s.ctx.utm.detectWhenReady(rex.orgId, rexDrone, 'Skua', tel({ lat, lon }), Date.now())).map((d) => `${d.code}:${d.level}`);
    for (const line of [west, [...west].reverse()]) {
      const reserved = (await p('POST', `${org}/airspace/authorizations`, {
        geometry: { kind: 'corridor', line: line.map((q) => ({ lat: -84, lon: q.lon })), widthM: 2000 },
        maxAltM: 80,
        startAt: new Date(Date.now() - 60_000).toISOString(),
        endAt: new Date(Date.now() + 3_600_000).toISOString(),
        isPublic: true,
      })).json();
      expect(reserved.status).toBe('approved');
      s.ctx.utm.invalidate(pia.orgId);
      expect(await at(-84, 171)).toEqual(['reservation_infringement:critical']);
      expect(await at(-84, -100)).toEqual(['reservation_infringement:critical']);
      expect(await at(-84, 105)).toEqual([]);
      expect((await p('POST', `${org}/airspace/authorizations/${reserved.id}/cancel`, {})).statusCode).toBe(200);
      s.ctx.utm.invalidate(pia.orgId);
      expect(await at(-84, 171)).toEqual([]);
    }
  });

  it('takes a zone or a geofence going round a pole as the cap it holds: checks, missions, drones in flight', async () => {
    const ivo = await signup(s.app, { name: 'Ivo Ice' });
    const p = api(s.app, ivo);
    const org = `/api/v2/organisations/${ivo.orgId}`;
    const drone = (await p('POST', `${org}/drones`, { name: 'Petrel', model: 'X4' })).json().id as string;
    const now = Date.now();
    const window = { maxAltM: 40, startAt: new Date(now).toISOString(), endAt: new Date(now + 1_800_000).toISOString() };
    const check = async (geometry: unknown) => (await p('POST', `${org}/airspace/check`, { geometry, ...window })).json();
    const at = async (lat: number, lon: number) => (await s.ctx.utm.detectWhenReady(ivo.orgId, drone, 'Petrel', tel({ lat, lon }), Date.now())).map((d) => `${d.code}:${d.level}`);
    // A prohibited area round the South Pole, its corners at 84°S each 90° east of the one before –
    // on one parallel: the cap south of it (earlier releases took that for no area at all) – drawn
    // either way.
    const cap = [0, 90, 180, -90].map((lon) => ({ lat: -84, lon }));
    for (const polygon of [cap, [...cap].reverse()]) {
      const made = await p('POST', `${org}/airspace/zones`, { name: 'South Pole', type: 'prohibited', geometry: { kind: 'polygon', polygon }, floorM: 0, ceilingM: 1000 });
      expect(made.statusCode).toBe(201);
      for (const [lat, lon] of [[-88, 30], [-89.9, -170], [-84.1, 135], [-86, 0]]) {
        expect((await check({ kind: 'cylinder', center: { lat, lon }, radiusM: 50 })).conflicts.map((c: { kind: string; name: string }) => `${c.kind}:${c.name}`), `${lat} ${lon}`).toEqual(['zone:South Pole']);
      }
      for (const [lat, lon] of [[-83.9, 135], [-80, 0], [60, 30]]) expect(await check({ kind: 'cylinder', center: { lat, lon }, radiusM: 50 }), `${lat} ${lon}`).toEqual({ verdict: 'clear', conflicts: [] });
      // A corridor along 83°S stays out of it; one south from there goes in.
      expect(await check({ kind: 'corridor', line: [{ lat: -83, lon: -30 }, { lat: -83, lon: 30 }], widthM: 100 })).toEqual({ verdict: 'clear', conflicts: [] });
      expect((await check({ kind: 'corridor', line: [{ lat: -83, lon: 45 }, { lat: -85, lon: 45 }], widthM: 100 })).verdict).toBe('blocked');
      // A drone flying in it – near the pole, or across the meridian of a corner – and one outside.
      expect(await at(-88, 100)).toEqual(['zone_infringement:critical']);
      expect(await at(-85, 0)).toEqual(['zone_infringement:critical']);
      expect(await at(-83, 100)).toEqual([]);
      expect((await p('DELETE', `${org}/airspace/zones/${made.json().id}`)).statusCode).toBeLessThan(300);
    }
    // A mission round the pole inside a geofence round it (85°S): every leg in it – across the
    // meridian of its first corner too; a waypoint at 84°S is outside it.
    const fence = { polygon: [0, 120, -120].map((lon) => ({ lat: -85, lon })), maxAlt: null, action: 'rtl' };
    const flying = (points: { lat: number; lon: number }[]) => ({ home: { lat: -87, lon: -10, alt: 0 }, items: [{ type: 'takeoff', alt: 40 }, ...points.map((q) => ({ type: 'waypoint', ...q, alt: 50 })), { type: 'land' }], rallyPoints: [], geofence: fence, defaultSpeed: 10, defaultAlt: 50 });
    const issues = async (points: { lat: number; lon: number }[]) => {
      const m = await p('POST', `${org}/missions`, { name: 'Polar loop', plan: flying(points) });
      expect(m.statusCode).toBe(201);
      return ((await p('GET', `${org}/missions/${m.json().id}/validate`)).json().issues as { level: string; message: string }[]).filter((i) => /geofence/.test(i.message)).map((i) => i.message);
    };
    expect(await issues([{ lat: -87, lon: 10 }, { lat: -88, lon: 130 }, { lat: -86, lon: -100 }, { lat: -87, lon: -10 }])).toEqual([]);
    expect(await issues([{ lat: -87, lon: 10 }, { lat: -84, lon: 60 }, { lat: -87, lon: 120 }])).toEqual(expect.arrayContaining([expect.stringMatching(/outside the geofence/)]));
  });

  it('takes a zone or a geofence round a pole with a bay across the meridian of a corner the same whatever corner its list starts at', async () => {
    const una = await signup(s.app, { name: 'Una Notch' });
    const p = api(s.app, una);
    const org = `/api/v2/organisations/${una.orgId}`;
    const drone = (await p('POST', `${org}/drones`, { name: 'Prion', model: 'X4' })).json().id as string;
    const now = Date.now();
    const window = { maxAltM: 40, startAt: new Date(now).toISOString(), endAt: new Date(now + 1_800_000).toISOString() };
    const check = async (lat: number, lon: number) => (await p('POST', `${org}/airspace/check`, { geometry: { kind: 'cylinder', center: { lat, lon }, radiusM: 50 }, ...window })).json();
    const at = async (lat: number, lon: number) => (await s.ctx.utm.detectWhenReady(una.orgId, drone, 'Prion', tel({ lat, lon }), Date.now())).map((d) => `${d.code}:${d.level}`);
    // The round-57 review's area round the South Pole along 80°S, with a bay from 10°W to 10°E down
    // to `floor` – across the meridian of its corner at 0° (earlier releases closed it along the
    // meridian of the first corner listed: through the bay).
    const capWithBay = (floor: number) => [
      { lat: -80, lon: 0 },
      { lat: -80, lon: 120 },
      { lat: -80, lon: -120 },
      { lat: -80, lon: -10 },
      { lat: floor, lon: -10 },
      { lat: floor, lon: 10 },
      { lat: -82, lon: 10 },
    ];
    const orders = (ring: { lat: number; lon: number }[]) => [ring, [...ring].reverse()].flatMap((r) => r.map((_, i) => [...r.slice(i), ...r.slice(0, i)]));
    for (const polygon of orders(capWithBay(-84))) {
      const made = await p('POST', `${org}/airspace/zones`, { name: 'Notched', type: 'prohibited', geometry: { kind: 'polygon', polygon }, floorM: 0, ceilingM: 1000 });
      expect(made.statusCode).toBe(201);
      const label = JSON.stringify(polygon[0]);
      // In the bay, either side of 0°: clear; south of it and in the strip east of 0°: in the zone.
      for (const [lat, lon] of [[-83, 5], [-83, -5]]) expect(await check(lat, lon), `${label} ${lat} ${lon}`).toEqual({ verdict: 'clear', conflicts: [] });
      for (const [lat, lon] of [[-85, 0], [-80.5, 5]]) expect((await check(lat, lon)).conflicts.map((c: { name: string }) => c.name), `${label} ${lat} ${lon}`).toEqual(['Notched']);
      // A drone in the bay: neither in the zone nor near it; south of the bay: in it.
      expect(await at(-83, 5), label).toEqual([]);
      expect(await at(-85, 3), label).toEqual(['zone_infringement:critical']);
      expect((await p('DELETE', `${org}/airspace/zones/${made.json().id}`)).statusCode).toBeLessThan(300);
    }
    // A mission flying in the bay of a geofence (down to 87°S) is outside it – whatever corner the
    // fence's list starts at; one south of the bay is inside it.
    const outside = async (polygon: { lat: number; lon: number }[], points: { lat: number; lon: number }[]) => {
      const plan = { home: { ...points[0]!, alt: 0 }, items: [{ type: 'takeoff', alt: 40 }, ...points.map((q) => ({ type: 'waypoint', ...q, alt: 50 })), { type: 'land' }], rallyPoints: [], geofence: { polygon, maxAlt: null, action: 'rtl' }, defaultSpeed: 10, defaultAlt: 50 };
      const m = await p('POST', `${org}/missions`, { name: 'Bay', plan });
      expect(m.statusCode).toBe(201);
      return ((await p('GET', `${org}/missions/${m.json().id}/validate`)).json().issues as { message: string }[]).filter((i) => /outside the geofence/.test(i.message)).length;
    };
    for (const polygon of orders(capWithBay(-87))) {
      expect(await outside(polygon, [{ lat: -84, lon: 3 }, { lat: -85, lon: 6 }, { lat: -83, lon: 8 }, { lat: -84.5, lon: 2 }]), JSON.stringify(polygon[0])).toBeGreaterThanOrEqual(4);
      expect(await outside(polygon, [{ lat: -88, lon: 3 }, { lat: -88, lon: 60 }, { lat: -81, lon: 100 }]), JSON.stringify(polygon[0])).toBe(0);
    }
  });

  it('refuses a shape going round a pole (or the world) more than twice – every check compares it at each turn', async () => {
    const pia = await signup(s.app, { name: 'Sol Spiral' });
    const p = api(s.app, pia);
    const org = `/api/v2/organisations/${pia.orgId}`;
    // 42° a leg west at 84.5°S: 18 points span 714°, 19 span 756°.
    const spiral = Array.from({ length: 19 }, (_, i) => ({ lat: -84.5, lon: normalizeLon(-42 * i) }));
    const window = { maxAltM: 100, startAt: new Date(Date.now() + 3_600_000).toISOString(), endAt: new Date(Date.now() + 7_200_000).toISOString() };
    const refused = [
      await p('POST', `${org}/airspace/check`, { geometry: { kind: 'corridor', line: spiral, widthM: 100 }, ...window }),
      await p('POST', `${org}/airspace/authorizations`, { geometry: { kind: 'corridor', line: spiral, widthM: 100 }, ...window }),
      await p('POST', `${org}/airspace/zones`, { name: 'Spiral', type: 'restricted', geometry: { kind: 'line', line: spiral, bufferM: 10 }, floorM: 0, ceilingM: 100 }),
      await p('POST', `${org}/airspace/zones`, { name: 'Coil', type: 'restricted', geometry: { kind: 'polygon', polygon: [...spiral, ...[...spiral].reverse().map((q) => ({ lat: -85, lon: q.lon }))] }, floorM: 0, ceilingM: 100 }),
    ];
    for (const r of refused) {
      expect(r.statusCode).toBe(400);
      expect(r.json().message).toMatch(/goes round a pole \(or the world\) more than twice: its points span 756° of longitude/);
    }
    // Twice round at most: checked.
    const twice = await p('POST', `${org}/airspace/check`, { geometry: { kind: 'corridor', line: spiral.slice(0, 18), widthM: 100 }, ...window });
    expect(twice.statusCode).toBe(200);
    expect(twice.json().verdict).toBe('clear');
    // A mission flying it, or fenced by it: not valid (not sent to a drone); its airspace check
    // refused – and the start of one loaded before (a drone's start is checked again).
    const plan = (route: typeof spiral, fence: typeof spiral | null) => ({
      home: { ...route[0]!, alt: 0 },
      items: [{ type: 'takeoff', alt: 40 }, ...route.slice(1).map((q) => ({ type: 'waypoint', ...q, alt: 50 })), { type: 'land' }],
      rallyPoints: [],
      geofence: fence ? { polygon: fence, maxAlt: null, action: 'rtl' } : null,
      defaultSpeed: 10,
      defaultAlt: 50,
    });
    const drone = (await p('POST', `${org}/drones`, { name: 'Gyre', model: 'X4' })).json().id as string;
    const coil = [...spiral, ...[...spiral].reverse().map((q) => ({ lat: -85, lon: q.lon }))];
    for (const [route, fence, what] of [
      [spiral, null, 'The route'],
      [spiral.slice(0, 3), coil, 'The geofence'],
    ] as [typeof spiral, typeof spiral | null, string][]) {
      const m = (await p('POST', `${org}/missions`, { name: what, plan: plan(route, fence) })).json();
      const issues = (await p('GET', `${org}/missions/${m.id}/validate`)).json().issues as { level: string; message: string }[];
      const message = `${what} goes round a pole (or the world) more than twice: its points span 756° of longitude, each the short way round from the one before (at most 720°)`;
      expect(issues.filter((i) => i.level === 'error').map((i) => i.message)).toEqual([message]);
      const upload = await p('POST', `${org}/missions/${m.id}/upload`, { droneId: drone });
      expect(upload.statusCode).toBe(400);
      expect(upload.json().message).toBe(`Mission is not valid: ${message}`);
      // Its airspace check is refused (400) – the geofence's too (round-58 review, minor 1).
      const check = await p('POST', `${org}/missions/${m.id}/airspace-check`, {});
      expect(check.statusCode).toBe(400);
      expect(check.json().message).toBe(message);
      await expect(s.ctx.hub.missionStartCheck!(pia.orgId, drone, plan(route, fence) as never, pia.userId)).rejects.toThrow(message);
    }
    // Twice round at most: valid.
    const valid = (await p('POST', `${org}/missions`, { name: 'Twice', plan: plan(spiral.slice(0, 18), null) })).json();
    expect(((await p('GET', `${org}/missions/${valid.id}/validate`)).json().issues as { level: string }[]).filter((i) => i.level === 'error')).toEqual([]);
    expect((await p('POST', `${org}/missions/${valid.id}/airspace-check`, {})).statusCode).toBe(200);
    // Imported (GeoJSON, as an external feed reads it): that zone skipped, saying why – the others imported.
    const line = (q: typeof spiral) => q.map((x) => [x.lon, x.lat]);
    const imported = await p('POST', `${org}/airspace/zones/import`, {
      geojson: {
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', properties: { name: 'Spiral', bufferM: 10 }, geometry: { type: 'LineString', coordinates: line(spiral) } },
          { type: 'Feature', properties: { name: 'Twice', bufferM: 10 }, geometry: { type: 'LineString', coordinates: line(spiral.slice(0, 18)) } },
        ],
      },
    });
    expect(imported.statusCode).toBe(201);
    expect(imported.json()).toMatchObject({
      imported: 1,
      skipped: ['Spiral: line goes round a pole (or the world) more than twice: its points span 756° of longitude, each the short way round from the one before (at most 720°)'],
    });
  });
});
