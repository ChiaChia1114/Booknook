import { destinationPoint, newItemId } from '@athena-sky/shared';
const O = await import(process.env.ORIG!); const M = await import(process.env.MUT!);
const HOME = { lat: 47.3977, lon: 8.5456 }; const at = (e: number, n: number) => destinationPoint(destinationPoint(HOME, 90, e), 0, n);
const plan = (e: number, b: number): any => ({ home: { ...at(e, -b), alt: 0 }, items: [{ id: newItemId(), type: 'takeoff', alt: 30 }, { id: newItemId(), type: 'loiter', ...at(e, 100 - b), alt: 30, unlimited: true }, { id: newItemId(), type: 'loiter', ...at(e, 400 - b), alt: 30, unlimited: true }, { id: newItemId(), type: 'rtl' }], rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 30 });
const tel = (t: number, e: number, n: number, mode: string, gs: number, alt: number): any => ({ t, ...at(e, n), altMsl: 40, altRel: alt, heading: 0, groundSpeed: gs, climbRate: 0, mode, inAir: true, armed: true });
let n = 0;
for (const planned of [8, 9.5, 10.5, 11, 12]) for (const gap of [7.6, 8, 9, 9.6, 10.1, 10.5, 11]) for (const altA of [10, 45, 60]) for (const altB of [30, 40, 55]) for (const modeB of ['MISSION', 'HOLD', 'LAND', 'GUIDED']) for (const owes of [0, 1]) for (const speedB of [0, 0.7]) {
  if (Math.abs(planned - gap) > 1.1) continue;
  const ask = (W: any) => { const now = 2e6; const w = new W.SwarmWays(HOME); w.add('A', 'A', plan(0, 0), [1, 2], 40); w.add('B', 'B', plan(0, planned), [1, 2], 50); w.progress('A', 2, 4); w.progress('B', 2, 4);
    for (let k = 25; k >= 0; k--) { const t = now - k * 200; w.heard('A', tel(t, 0, 400, 'HOLD', 0, altA), t); w.heard('B', tel(t, 0, 400 - gap, modeB, speedB, altB), t); }
    if (owes) w.owes('B', true); return w.blocker(w.volume('A', 'resume', { ageMs: 0, rttMs: 10 }), undefined, now); };
  const [o, m] = [ask(O), ask(M)]; if (o !== m && n++ < 14) console.log(JSON.stringify({ planned, gap, altA, altB, modeB, owes, speedB }), o, m);
}
console.log(n);
