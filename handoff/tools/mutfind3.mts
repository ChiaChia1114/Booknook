// Scenes in which a mutated SwarmWays answers otherwise (blocker or nearerOnward): A told, B in any mode and direction, sometimes C.
import { destinationPoint, newItemId } from '@athena-sky/shared';
const O = await import(process.env.ORIG!); const M = await import(process.env.MUT!);
const HOME = { lat: 47.3977, lon: 8.5456 };
const at = (e: number, n: number) => destinationPoint(destinationPoint(HOME, 90, e), 0, n);
const plan = (e: number, b: number): any => ({ home: { ...at(e, -b), alt: 0 }, items: [{ id: newItemId(), type: 'takeoff', alt: 30 }, { id: newItemId(), type: 'loiter', ...at(e, 100 - b), alt: 30, unlimited: true }, { id: newItemId(), type: 'loiter', ...at(e, 400 - b), alt: 30, unlimited: true }, { id: newItemId(), type: 'rtl' }], rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 30 });
const tel = (t: number, e: number, n: number, mode: string, gs: number, alt: number, hd: number, climb = 0): any => ({ t, ...at(e, n), altMsl: 40, altRel: alt, heading: hd, groundSpeed: gs, climbRate: climb, mode, inAir: true, armed: true });
// B moves with vnB (north) and veB (east), vzB (up).
const DEF: any = { left: 250, vA: 8, ageA: 0, kind: 'climb', gapB: 20, eastB: 0, vnB: 0, veB: 0, vzB: 0, ageB: 0, modeB: 'HOLD', altB: 30, topB: 50, toldB: '', sentB: 0, planB: 0, owes: 0, altA: 30, modeA: 'MISSION' };
const VALS: any = { left: [0, 1, 2, 5, 12, 20, 40], vA: [0, 0.5, 1.5, 3, 5, 12], ageA: [400, 800, 1600], kind: ['pause', 'land', 'resume'], gapB: [-40, -30, -20, -12, -8, -4, 0, 4, 7, 9, 11, 13, 15, 30, 40, 60, 80], eastB: [4, 6, 8, 9.5, 10.5, 12, 20, 30], vnB: [-8, -4, -2, 2, 4, 8, 12], veB: [-8, -4, -2, 4], vzB: [-2, 2], ageB: [400, 800, 1600], modeB: ['MISSION', 'LAND', 'POSCTL', 'RTL', 'GUIDED'], altB: [2, 5, 10, 20, 40, 50], topB: [30, 60], toldB: ['pause', 'climb', 'land'], sentB: [500, 1000, 2000], planB: [1], owes: [1], altA: [2, 5, 10, 25, 40, 50], modeA: ['HOLD'] };
function ask(W: any, c: any) {
  const now = 2_000_000; const ways = new W.SwarmWays(HOME); const north = 400 - c.left;
  const ds: any[] = [{ id: 'A', back: 0, east: 0, north, vn: c.modeA === 'HOLD' ? 0 : c.vA, ve: 0, vz: 0, age: c.ageA, top: 40, mode: c.modeA, alt: c.altA }, { id: 'B', back: c.planB ? Math.max(8, Math.abs(c.gapB) + 0.7) : -c.gapB, east: c.eastB, north: north + c.gapB, vn: c.vnB, ve: c.veB, vz: c.vzB, age: c.ageB, top: c.topB, mode: c.modeB, alt: c.altB }];
  for (const d of ds) { ways.add(d.id, d.id, plan(d.east, d.back), [1, 2], d.top); ways.progress(d.id, 2, 4);
    const gs = Math.hypot(d.vn, d.ve); const hd = ((Math.atan2(d.ve, d.vn) * 180) / Math.PI + 360) % 360;
    if (d.mode === 'GUIDED') { const t = now - 9000; ways.heard(d.id, tel(t, d.east, d.north, 'HOLD', 0, d.alt, 0), t); const g = { ...at(d.east + 4 * d.ve, d.north + 4 * d.vn), alt: d.alt }; ways.answered(d.id, ways.sent(d.id, 'goto', [], g, t), true, t); }
    for (let k = 25; k >= 0; k--) { const t = now - k * 200 - d.age; const s = (t - now) / 1000; ways.heard(d.id, tel(t, d.east + d.ve * s, d.north + d.vn * s, d.mode, gs, d.alt + d.vz * s, hd, d.vz), t, t); } }
  const timing = (id: string) => ({ ageMs: ds.find((d) => d.id === id).age, rttMs: 10 });
  if (c.toldB) ways.sent('B', c.toldB, ways.volume('B', c.toldB, timing('B')).all, undefined, now - c.sentB);
  if (c.owes) for (const d of ds) ways.owes(d.id, true);
  const v = ways.volume('A', c.kind, timing('A'));
  return `${ways.blocker(v, undefined, now)}/${ways.nearerOnward('A', timing('A'), undefined, now)}`;
}
let seed = Number(process.argv[2] ?? 1); const N = Number(process.argv[3] ?? 4000);
let a = seed * 7919 + 1; const rnd = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const found: any[] = []; let differ = 0;
for (let i = 0; i < N; i++) {
  const keys = Object.keys(VALS).filter(() => rnd() < 0.3); const c = { ...DEF };
  for (const k of keys) c[k] = VALS[k][Math.floor(rnd() * VALS[k].length)];
  const [o, m] = [ask(O, c), ask(M, c)]; if (o === m) continue; differ++;
  for (const k of Object.keys(DEF)) { if (c[k] === DEF[k]) continue; const e = { ...c, [k]: DEF[k] }; if (ask(O, e) !== ask(M, e)) c[k] = DEF[k]; }
  const [o2, m2] = [ask(O, c), ask(M, c)];
  let firm = 0; for (const [k, dv] of [['gapB', 0.4], ['gapB', -0.4], ['left', 0.4], ['left', -0.4], ['vA', 0.2], ['vnB', 0.2], ['vnB', -0.2], ['eastB', 0.2]] as const) { const e = { ...c, [k]: c[k] + dv }; if (ask(O, e) === o2 && ask(M, e) === m2) firm++; }
  const key = JSON.stringify(Object.fromEntries(Object.keys(DEF).filter((k) => c[k] !== DEF[k]).map((k) => [k, c[k]])));
  if (!found.some((f) => f.key === key)) found.push({ key, o: o2, m: m2, firm, n: Object.keys(DEF).filter((k) => c[k] !== DEF[k]).length });
}
found.sort((x, y) => y.firm - x.firm || x.n - y.n);
console.log(`${process.env.NAME}: ${differ} of ${N} differ`);
for (const f of found.slice(0, Number(process.env.SHOW ?? 5))) console.log('   ', f.firm + '/8', f.key, 'real', f.o, 'mutated', f.m);
