/**
 * The flight compliance check among many authorisations: a point is held against those whose box
 * reaches its cell (and the very large ones) – the same answers as holding it against every one –
 * and a point held against many is, in turns: between two looks at the time, a step holds a
 * bounded number of authorisations, however many an organisation has.
 */
import { describe, expect, it } from 'vitest';
import { destinationPoint, pointShapeDistance, type AuthGeometry, type LatLon } from '@athena-sky/shared';
import { authShape } from '../src/airspace/geometry';
import { checkCompliance, complianceSteps, MANY_AT_ONCE, WORK_PER_STEP, type ComplianceInput } from '../src/flights/compliance';

type Auth = ComplianceInput['authorizations'][number];

const T0 = Date.UTC(2026, 3, 1, 8);
const HOUR = 3_600_000;

/** Pseudo-random numbers from a seed: the same cases every run. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const controlled = (id: string, geometry: unknown) => ({ id, name: id, type: 'controlled', geometry, floorM: 0, ceilingM: 10_000, activeFrom: null, activeTo: null, source: 'org', notes: '', createdAt: '', readOnly: false }) as never;

describe('authorisations in the compliance check', () => {
  it('finds the same authorisations as holding every point against every one – small and very large ones, on the edges of cells, near the poles and across the antimeridian', () => {
    const random = seeded(47);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
    const places: LatLon[] = [
      { lat: 0, lon: 0 },
      { lat: 25.0732, lon: 121.5355 },
      { lat: 25, lon: 121.5 },
      { lat: -33.9, lon: 18.4 },
      { lat: 0.004, lon: -0.004 },
      { lat: 78.2, lon: 15.6 },
      { lat: -17.7, lon: 179.995 },
      { lat: 64.5, lon: -179.9 },
    ];
    const sizes = [1, 10, 60, 400, 3000, 20_000, 80_000];
    const windows: [number | undefined, number | undefined][] = [
      [undefined, undefined],
      [T0 - HOUR, T0 + HOUR],
      [T0 + 60_000, T0 + HOUR],
      [T0 - HOUR, T0 - 60_000],
      [undefined, T0 + 1],
    ];
    let covered = 0;
    let uncovered = 0;
    const wrong: string[] = [];
    const check = (what: string, auths: Auth[], p: LatLon, altRel: number) => {
      const expected = auths.some((x) => (x.startAt === undefined || T0 >= x.startAt) && (x.endAt === undefined || T0 <= x.endAt) && altRel <= x.maxAltM + 5 && pointShapeDistance(authShape(x.geometry), 15)(p) <= 15);
      const result = checkCompliance({
        samples: [{ t: T0, lat: p.lat, lon: p.lon, altRel, armed: true }],
        maxAltitudeM: 10_000,
        zones: [controlled('z', { kind: 'circle', center: p, radiusM: 500 })],
        authorizations: auths,
        geofence: null,
      });
      const authorised = !result.violations.some((v) => v.type === 'zone');
      if (authorised !== expected) wrong.push(`${what} at ${p.lat.toFixed(6)},${p.lon.toFixed(6)} ${altRel} m: ${authorised ? 'authorised' : 'not authorised'}, expected the opposite`);
      if (expected) covered++;
      else uncovered++;
    };
    // On the edges of cells: an authorisation ending 5 m (or 14 m) short of an edge covers the
    // points just beyond the edge (within the 15 m tolerance) – in the next cell – and not those further.
    for (const edge of [{ lat: 25.07, lon: 121.53 }, { lat: -33.9, lon: 18.4 }, { lat: 0, lon: 0 }, { lat: 78.2, lon: 15.6 }]) {
      for (const r of [1, 10, 60, 400, 3000]) {
        for (const bearing of [0, 90, 180, 270]) {
          for (const [short, beyond] of [[5, 8], [5, 12], [5, 25], [14, 14.6], [14, 25]] as const) {
            const centre = destinationPoint(edge, bearing + 180, r + short);
            const auth: Auth = { reference: 'EDGE', geometry: { kind: 'cylinder', center: centre, radiusM: r }, maxAltM: 120 };
            check(`${r} m ending ${short} m short of an edge at ${bearing}°, +${beyond} m`, [auth], destinationPoint(centre, bearing, r + beyond), 50);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    for (let c = 0; c < 240; c++) {
      const place = pick(places);
      const auths: Auth[] = Array.from({ length: 12 }, (_, k) => {
        const centre = destinationPoint(place, random() * 360, random() * 3000);
        const size = pick(sizes);
        let geometry: AuthGeometry;
        if (random() < 0.5) geometry = { kind: 'cylinder', center: centre, radiusM: size };
        else {
          const line = [centre];
          for (let i = 1 + Math.floor(random() * 5); i > 0; i--) line.push(destinationPoint(line[line.length - 1]!, random() * 360, pick(sizes)));
          geometry = { kind: 'corridor', line, widthM: 2 * Math.max(1, size / 10) };
        }
        const [startAt, endAt] = pick(windows);
        return { reference: `C${c}-${k}`, geometry, maxAltM: pick([40, 120]), startAt, endAt };
      });
      for (let q = 0; q < 30; q++) {
        // Near an edge of an authorisation (within a few metres of the tolerance), or anywhere around.
        const a = pick(auths);
        const corners = a.geometry.kind === 'cylinder' ? [a.geometry.center] : a.geometry.line;
        const r = a.geometry.kind === 'cylinder' ? a.geometry.radiusM : a.geometry.widthM / 2;
        const p = random() < 0.7 ? destinationPoint(pick(corners), random() * 360, Math.max(0, r + 15 + (random() - 0.5) * 40)) : destinationPoint(place, random() * 360, random() * 6000);
        check(`case ${c} point ${q}`, auths, p, pick([30, 100, 130]));
      }
    }
    expect(wrong).toEqual([]);
    // Both answers came up often: the cases test something.
    expect(covered).toBeGreaterThan(1000);
    expect(uncovered).toBeGreaterThan(1000);
  });

  it('holds the points of a flight against a bounded number of authorisations between two looks at the time, however many there are', () => {
    // Every authorisation counts how often it is held against a point (each time its start is read).
    let held = 0;
    const counted = (a: Omit<Auth, 'startAt'>): Auth => {
      const x = { ...a } as Auth;
      Object.defineProperty(x, 'startAt', {
        enumerable: true,
        get: () => {
          held++;
          return undefined;
        },
      });
      return x;
    };
    const centre = destinationPoint({ lat: 25.0732, lon: 121.5355 }, 90, 40_000);
    const ring = Array.from({ length: 8 }, (_, i) => destinationPoint(centre, i * 45, 1000));
    const zone = controlled('Control zone', { kind: 'polygon', polygon: ring });
    const flight = (n: number) =>
      Array.from({ length: n }, (_, i) => {
        const p = destinationPoint(centre, (i * 360) / n, 150);
        return { t: T0 + i * 200, lat: p.lat, lon: p.lon, altRel: 50, armed: true };
      });
    // Authorisations over the flight but below it (its points are held against each of them), and
    // – after them – the one it flew in.
    const below = (n: number) => Array.from({ length: n }, (_, k) => counted({ reference: `LOW-${k}`, geometry: { kind: 'cylinder', center: centre, radiusM: 900 }, maxAltM: 20 }));
    const all = counted({ reference: 'ATH-ALL', geometry: { kind: 'cylinder', center: centre, radiusM: 900 }, maxAltM: 120 });
    const run = (input: ComplianceInput) => {
      const steps = complianceSteps(input);
      let most = 0;
      for (;;) {
        const before = held;
        const r = steps.next();
        most = Math.max(most, held - before);
        if (r.done) return { result: r.value, most };
      }
    };

    // Twenty thousand below the flight and twenty thousand requested for its mission elsewhere
    // (the flight is held to them all): done at once, a single point costs forty thousand.
    const elsewhere = Array.from({ length: 20_000 }, (_, k) => counted({ reference: `M-${k}`, geometry: { kind: 'cylinder', center: destinationPoint(centre, k % 360, 5000 + k), radiusM: 50 }, maxAltM: 120, missionId: 'm1' }));
    held = 0;
    const many = run({ samples: flight(300), maxAltitudeM: 120, zones: [zone], authorizations: [...below(20_000), ...elsewhere, all], missionId: 'm1', geofence: null });
    expect(many.result).toEqual({ compliant: true, violations: [] });
    expect(held, 'authorisations held against points in all').toBeGreaterThan(300 * 40_000);
    expect(many.most, 'held against points in one step at most').toBeLessThanOrEqual(WORK_PER_STEP + MANY_AT_ONCE);

    // A few hundred each – held at once, the next look at the time as soon as the budget is used up.
    held = 0;
    const few = run({ samples: flight(2000), maxAltitudeM: 120, zones: [zone], authorizations: [...below(250), all], geofence: null });
    expect(few.result).toEqual({ compliant: true, violations: [] });
    expect(held).toBeGreaterThan(2000 * 250);
    expect(few.most, 'held against points in one step at most').toBeLessThanOrEqual(WORK_PER_STEP + MANY_AT_ONCE);
  }, 60_000);

  it('names a few of many authorisations a flight left, and how many more', () => {
    const centre = destinationPoint({ lat: 25.0732, lon: 121.5355 }, 180, 40_000);
    const auths: Auth[] = Array.from({ length: 12 }, (_, k) => ({ reference: `ATH-${k}`, geometry: { kind: 'cylinder', center: centre, radiusM: 100 }, maxAltM: 120, missionId: 'm1' }));
    const samples = [0, 300].map((d, i) => ({ t: T0 + i * 5000, ...destinationPoint(centre, 90, d), altRel: 50, armed: true }));
    const result = checkCompliance({ samples, maxAltitudeM: 120, zones: [], authorizations: auths, missionId: 'm1', geofence: null });
    expect(result.violations).toEqual([{ type: 'authorization', message: '1 track point(s) outside the authorised volume (ATH-0, ATH-1, ATH-2, ATH-3, ATH-4 and 7 more)' }]);
  });
});
