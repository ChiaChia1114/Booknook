# Engineering notes for round 62

Written on 2026-12-23, when the work was paused. Start with [README.md](README.md); this file holds what cannot be read from the code: the open findings, the design of the batches not started, and what was learnt on the way.

An earlier container was replaced before round 62 had been pushed. Most of the design below comes from that lost version. Pieces of its code that could be recovered are in `fragments/`; about 400 lines of the lost `swarm.ts` (`protect`, `askLater`, `protectReleased`) were not, and have to be written again from this file.

## 1. The swarm clearance model in short

- Each drone has a "way" (capsules: where it may go) and each command a "volume" (where it takes the drone). They must stay at least `SWARM_MIN_SEPARATION_M` (10 m) apart. The header of `apps/server/src/realtime/swarm-ways.ts` explains it.
- Drones on the spot are judged as vertical columns of air (`column`, `besideColumn`).
- `nearerOnward(droneId, timing, among?, now)` compares stopping now with stopping `DEFER_S` (1 s) later, by what every drone does now (`course`, `approach`). It names the drone the one asked about would come nearer to (or as near, but sooner). `volume(droneId, kind, timing, target?)` no longer takes `laterS`.
- A member flying on whose climb or landing is not clear yet is stopped first (`stopFirst` in `swarm.ts`, `fliesOn` in `swarm-ways.ts`), then climbs or lands from there.
- One told to stop is owed its climb where that stop takes it, not at its next hold (`owedClimb`).
- Why a step can always finish: among drones on the spot in the height order of the plan, the one with the highest return altitude can always go (the lowest first for descents). `lets` makes a drone wait only where the other going first is better for the pair, so two never wait for each other. `backPast` leaves half a metre for coming back past one passed on the way up.
- `capsulesDistance(a, b, below)`: with the third argument the answer only says whether the distance is below it. It is then not the least distance.

## 2. The unstable test (first step)

`apps/server/test/swarm-clearance.test.ts`, `"Pause all" in a column 11 m apart …`: it failed in 2 of 3 traced runs. The members kept saying "Pauses once that keeps it at least 10 m from where Col-1 may still go – it flies on…".

The trace shows two telemetry messages with the same `t` every 200 ms:

```
Y Col-1 t 1798017612548 prev 1798017612548 d 0 mode MISSION recent 5
Z Col-1 low 0 recent 1 span 0
```

The simulator moves in steps of 50 ms (`PHYSICS_HZ = 20`, `apps/simulator/src/link-client.ts`), and `t` is the time of the step. The test sends telemetry at 25 Hz (every 40 ms), so every fifth message repeats the time of the one before. In `heard()`:

```ts
// A gap in what it said (or its clock set back): measured anew.
if (prev && (t.t <= prev.t || t.t - prev.t > 3000)) b.recent = [];
```

`t.t <= prev.t` clears the positions the speed is measured from. Then `low` is 0 and `pace` falls back to the speed the drone says. These links run at 4 times real time, so it says 8 m/s while it moves at 32. `fliesOff` answers false for `low < 1`, and the members behind are not told to stop.

Fix: a message with the same time takes the place of the last entry. Clear only when the time goes back, or after a gap of more than 3 s. A real drone sending telemetry faster than its position is updated would show the same fault.

Tests: the same time twice still counts what the drone surely flew (`waits` stays null); a mutation that brings the clearing back must be caught.

## 3. Findings of the review of d200358 that are still open

The reviewer's own words for part of them are in `fragments/findings-1.txt` to `findings-3.txt`.

- **M1.** B2 (column of 4, spacing 20 m, a pilot sends RTL to the leader 100 m into the leg): D2 to D4 say "Gives way to D1 once it can stop … it flies on until then" and never stop; D1 flies back through them at 0.02–0.07 m. M5 (D2 taken over by hand): D3 flies into D2 at 0.02 m. C7 (already paused): D1's RTL passes D2 at 8.40 m. Cause: `giveWay`/`holdHomeward` waited while `nearerOnward` answered nothing. It judges by motion now, so they stop at once. Still missing: nothing moves a flying member aside, or holds the pilot's RTL back.
- **M2.** E6, E7, E8 (column of 4, Pause all, End, one second later D2 goes silent): 10 s later D2's own failsafe flies it home through D3 and D4 (0.00–0.04 m), and nobody is told. GET shows D2 paused 43 s after it landed. D3 and D4 say they wait for D1, but waited for D2 for 91 s until it was left out. Cause: `finish` removes the operation, `onLinkLost` returns early for an ended one, and `checkSilent` covers only running, paused and returning ones.
- **M3.** G2 (D1's ground 20 m above sea level, D2's 10 m, line formation, 20 m apart at 30 m): no warning in the preview, but both are at 50 m above sea level on the stepped return and pass 1.26 m apart. Cause: ways and planner use heights above each drone's own take-off spot.
- **m1.** M10 and M17 (2×2 grid at 11 m, Return all), M13 (column of 12 m plus a 5 m step): members wait for each other's climbs and hover for more than 300 s. The code is written (batch B); the reviewer's scenarios have not been run on it.
- **m3.** Claims that are not true yet: `README.md:23`, `docs/FEATURES.md:115` and `:101`, `docs/PARITY.md:122` (1) and (3), `swarm-member.ts:15-17` (console warning), the notification text of `keptClear` in `swarm.ts`, `SwarmPanel.tsx:219-220` (text that asks before End), the header of `swarm-ways.ts`. Texts saying that a held-back member flies on until its climb or landing is clear must say that it is stopped first.
- **p1.** The preview of a grid of 9 says the separation drops to 0.0 m and advises "increase the spacing or the altitude step". 25 m and 40 m still give 0.0; only an altitude step of 5 m helps. Cause: greedy slot assignment beyond 8 drones, `packages/shared/src/swarm.ts:223-260`.
- **p2.** A demo whose seeding was interrupted under a release before `2d2418e` stays partial after upgrading. `docs/PARITY.md:121` (6) does not say so.
- **p3.** The message of a left-out member still says "no data link" after its link is back (B6).
- **p4.** `docs/ARCHITECTURE.md:57` says "約 0.2–4.6 ms（返航 RTL 最慢…）". The reviewer measured, at 12 drones × 1000 waypoints, medians of 2.2–4.4 ms, p90 up to 9.7 and a maximum of 20–22, resume slowest; `freeAltitude` 0.19–0.25 ms where 0.6–0.9 is claimed.
- **#302** (found here): one pass of a swarm step takes 15–35 ms at 12 drones × 1000 waypoints, because the trimmed ways are built anew for every metre flown.

## 4. Design of the batches not started

### #302, speed

`tools/302-edit.py` is the whole edit: boxes kept per capsule in `clearance.ts`, route capsules shared between trimmed ways in `swarm-ways.ts`. It still applies to the sources of `ceda03b` (tried on a copy; the result was not compiled or tested). The answers must stay identical: compare `blocker`, `nearerOnward` and `freeAltitude` on random scenes before and after (`fragments/ab60-random-comparison.txt` shows how it was done), then measure with `tools/steps.mts`. Capsules are never changed once made.

Medians before the edit, 12 drones × 1000 waypoints, all heard, in ms: pause 4.5, climb 15.0, home 15.2, land 14.9, rtl 18.3, resume 1.5.

### Batch C: M3 and p1

- `Body` gets `ground`, `groundKnown`, `asked` and `returnZ` (`ground + returnAlt`); `setGround` moves route, holds, home and place (`fragments/ways-Body-above-sea-level.txt`, `ways-ground-asked-owedClimb.txt`). `ways-header-above-sea-level.txt` is the text of the header for it.

```ts
const ground = t.altMsl - t.altRel;
if (!b.groundKnown || (!t.inAir && Math.abs(ground - b.ground) > GROUND_TOL_M)) this.setGround(b, ground);
const p = this.xyz(t, b.ground + t.altRel);
```

- Every place that uses z = 0 or a height above the take-off spot must use the ground: the point of a drone on the ground, the LAND wall, `rtlFrom` with its 30 m, `routeOf` for land and rtl, `climbTo`, `to`, `sent` (land 0 and `goto.alt`), `keepPlace`, the range and result of `freeAltitude`, `column` (LAND `goes(0)`), `upOrDown` (land 0, `returnAlt`), `besideColumn` (differences of `returnAlt`, z of `place`), `owedClimb` (wall up to `returnAlt`).
- `planSwarm` steps the return altitudes above sea level, from the members' `groundAltM` (unknown: the average, with a warning). `memberInputs` in the server supplies it. The separation in the preview is computed above sea level.
- The unit tests' `tel` has a fixed `altMsl: 40`; it must follow `altRel`. The flight test uses `altMsl = z + 100`.
- p1: exact assignment (Hungarian method) on squared distances for any number of drones. Squared distances keep synchronised straight paths from crossing (Turpin, Michael and Kumar, CAPT, 2014). Check how the planner times the leg on which the formation joins.

### Batch D: M1

`askLater`, a pilot's command held back:

- For rtl and goto (also set_mode RTL) sent by a pilot to any drone in the ways of an operation (member, detached or released), when it comes within 10 m of where another may go and `holdingHelps`. land, hold and manual are never held back.
- The hub sends `hold` instead, and the answer tells the pilot. The asked way counts in the drone's way (`SwarmWays.ask`), so the others give way or are moved aside.
- It is sent once clear (notification `swarm_command_sent`), and dropped on another command, a change of control, or a lost link.
- Sketch: a hook in the hub next to `setCommandGuard`, skipped for swarm and automated commands and for the later sending itself; a map `asked` with user, command, parameters and stops, tried again on telemetry at most every 200–250 ms; role and control checked again before sending; a drone's own asked way is not a threat to itself.
- `keptClear` adds, for a mode flown by hand: "Flown by hand, it goes where its pilot steers it – keep it clear of them."

```ts
holdingHelps(vol, hold, otherId, stops, timing) {
  const told = stops && o.fix.inAir && !o.lost && !o.quiet;
  const kind = o.fix.mode === 'MISSION' && this.routeAhead(o, false) ? 'pause' : 'hold';
  const where = (told ? this.volumeOf(o, kind, timing)?.all : null) ?? this.way(o);
  const d = capsulesDistance(vol.then.length ? vol.then : vol.all, where);
  return d < SWARM_MIN_SEPARATION_M && capsulesDistance(hold.all, where, d + 1) > d + 1;
}
```

The random fleets show the need: with a pilot taking one member by RTL (`TAKEN=rtl`), 70 of 900 runs (spacing from 10 m) and 85 of 900 (from 3 m) come nearer than half the planned distance.

### Batch E: M2 and p3

- A map `released` and `protectReleased`: a released drone hovering in the way of a lost, quiet or taken-over one is moved aside (`freeAltitude`) and goes on from there; one flying into such a way is paused, and resumed once clear.
- `releaseHold`: resume is tried again every 250 ms; holds are released after at least 1 s.
- `releasedRow`, `releasedSays`, `releasedLost` (a notification). The map `ended` keeps the rows of an ended operation live, also in GET.
- Fields of `Released`: orgId, swarmId, opName, name, actor, holds, seq, total, pending, releasedAt, answeredAt, at, stops, ways, owed, home, resume, goingAt, triedAt, row (true when ended), aside, yielding, heldAt, stuck, waitsFor, holdingBack, refusedAt, lostSaid, ceilingM (115 when unknown).
- `releasedWhy`: no data link gives " – X has no data link: this waits until it is back or out of the way, or until you leave it out"; held for an asked command gives " – X holds until "…" sent to it keeps it clear of the others: this waits until it is out of the way"; otherwise " – X no longer flies with the operation: this waits until it is out of the way".
- `releasedOf`: "D2 (released as "Op" ended)" or "D2, which left "Op",".
- p3: `fragments/swarm-p3-left-out-edit.txt` holds the edit (`leftOutBack`, `leftOutRows`, `noteLeftOut`, `leftOutHeard`). Rows are dropped in `prune()` once their operation is in neither `ops` nor `ended`.
- Also check End while a member was stopped first (`stopFirst`).

### Batch F: documents

- Make the claims under m3 true, add the note for p2, measure again for p4.
- Add a line for rounds 61 and 62 to the history in `docs/PARITY.md` (after line 122) and update the test counts in PARITY and FEATURES. History belongs in PARITY only. Batch A already updated F8.8 in FEATURES.
- To mention in that line, all found by our own checks: Pause, Return and Land all in flight were never sent below about 15 m spacing before the next sync point; the age of the data was not counted in the time steps; a member moved aside could not go back beside a neighbour 10–11.5 m away; stacked formations landing side by side, or flying on to their next hold; a drone still settling, or stopped in front of a landing one; two drones each waiting for the other to come back past it; a drone arriving at its hold counted with its whole braking distance; a member flying on into one paused just ahead; the climb owed of one told to stop counted at its next hold; the measured speed started anew on two messages with the same time.

## 5. Tests still to write or change

- Batch B: unit tests for `owedClimb` of a drone told to stop (another's climb does not end next to where it stops), for `fliesOn`, and for the fault in section 2. Mutations for these and for `stopFirst`.
- The four real-time swarm files may still expect "– it flies on with its mission until then" for climbs and landings. It is now "– stopped where it is until then".
- `swarm-failsafe.test.ts` (`fragments/test-failsafe-*.txt`): after the two moved back, call `link.back()` and wait for the `leftOutBack` text, live and in GET. In the "ended while one of a column is silent" test the answer to the leave-out must be exact; later snapshots may say the text, `waitsFor` one of the other two, or nothing once a `mission_resume` was sent.
- M1: B2, M5, C7; the pilot's RTL held back, sent once clear, and dropped on another command, offline, landed or quiet; a member flown by hand.
- M2: E6, E7, E8; released drones moved out of a silent one's way home; one notification only; rows of the ended operation; leave-out after End.
- M3: G2, and a mutation that takes the heights in `heard()` back.
- `fragments/test-grid-11m.txt`: the 2×2 grid test of the lost version.

## 6. Results so far

On `ceda03b`, or the same `swarm-ways.ts` apart from `fliesOn`:

- Unit tests 47/47; type check of the server clean.
- Random fleets, 900 runs each, with altitude noise and stop-first (`ALTN=1 STOPFIRST=1`): none came too near, except one borderline case (seed 305, run 373: 5.90 m, floor 5.9 m, planned 7.1 m, "Pause all"). Not told in time, always with a cut link: 52, 108, 82, 41, 123 for seeds 304, 303, 305, 402, 41.
- `climb_prop` (hovering drones, Return all): 7040 cases, none stuck.
- `climb_cross` (the same with one or two moved up before): **5 of 6000 scenes stay stuck** (seeds 1 and 2: 3 and 2 of 2000; seed 3: none). `ce2ee59` had none, so `83b575c` brought it in. All five are at a spacing of 5–9 m, where the planner warns. Not looked into yet.
- Mutations (run on `83b575c`): `m1.tsv`, `m2.tsv` and `surv.tsv` all caught, except two that change nothing (`beside-waits`, `course-end`). The control `none` must survive.
- Batch A: utm-separation 15/15, five related files 107/107; an update with 2000 drones went from 2042 to 40 µs (median).

Not run on the code of round 62: the full unit suite, the build, e2e, and the reviewer's scenarios.

## 7. Tools

Run them from the root of the repository. Those that write files need `SCRATCH=<an empty directory outside the repository>`.

| File | What it does |
|---|---|
| `tools/fleet.mts RUNS SEED MINSPACING` | Random fleets in flight. Always set `STOPFIRST=1` (what `swarm.ts` does). Also `ALTN=1` (altitude noise), `TAKEN=pause\|manual\|rtl` (a pilot takes one), `ONLY=run`, `TRACE=run`, `SHOW`, `WAYS=<module>` |
| `tools/cmp.sh "commits" "RUNS SEED MINSP" …` | The same fleets with `swarm-ways.ts` as of each commit (`work` is the working tree) |
| `tools/climb_prop.mts`, `tools/climb_cross.mts SEED RUNS` | Hovering drones, "Return all": does every one get to go? |
| `tools/mutrun.py <tsv …>` | Runs the two unit test files against each mutation, four at a time, in copies |
| `tools/mutfind3.py <tsv> [N]` | Scenes in which a mutation answers otherwise. `resume_find.mts` does it for the resume rule |
| `tools/steps.mts [WAYPOINTS]` | Time of one pass of each swarm step |
| `tools/302-edit.py` | The edit for #302 |
| `tools/ed.py` | `rep(path, old, new, count=1)`: replaces exact text, stops on a wrong count |
| `tools/commit.sh <message file>` | Stages, checks for tokens, the private address (`PRIVATE_EMAIL`), model ids and debug files, commits, pushes |

Mutation lists: one per line, `name<TAB>old<TAB>new`, with `\n` escaped.

## 8. Pitfalls

- Run vitest from the root. `console.log` in a passing test is not shown; use `process.stderr.write`. The real-time tests need spare CPU, so run nothing heavy beside them.
- The real-time links run at `timeScale: 4`: positions move four times as fast as `groundSpeed` says. That is why speeds are measured from positions.
- The speed of a drone no longer heard is carried on for `PACE_KNOWN_MS` (3 s) only. Carrying it on for a minute gave wrong ways.
- Sampling every 0.25 s misses two drones passing in between. `approach` measures the stretch between two steps.
- Temporary tests are named `zz-*` and never committed.
- Do not change source or tests while a reviewer, a mutation run or a benchmark is running.

## 9. Before the review

1. Rebuild a scenario harness and run the reviewer's cases: B1–B6, C1–C7, E1–E8, G0–G2, M1–M22, S1–S4, los3, and the previews P8 and P9. The reviewer's harness is gone; `fragments/harness-config-B6.txt` shows the form of one case, and the cases under section 3 describe themselves.
2. Type check, build, vitest three times, the whole e2e suite with `--trace off`, mutations.
3. Delete `handoff/`, commit, push.
4. Start a new independent reviewer that took no part in the work. It reads the repository only and writes only to a directory of its own. It gets no credentials, reads no earlier review, and stops what it starts. Its report must end in `## Verdict: PASS` or `## Verdict: FAIL`. Every finding is fixed, then the next round starts, until a review passes with nothing open.
