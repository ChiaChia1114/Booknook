/**
 * Flow control of a live viewer, simulated over links of every kind (fast, far away, slow, slow
 * and far away, slowing down, stalling, a viewer that cannot keep up): what the viewer shows of
 * each drone stays as new as its link allows – it never waits behind what was sent before it – and
 * the link is used (a far-away link gets everything, a slow one as much video as it carries).
 */
import { describe, expect, it } from 'vitest';
import { FlowControl, MAX_FRAME_MS, MAX_PROBE_MS } from '../src/realtime/flow';
import { FRAME_BYTES, KiB, simulate, TELEMETRY_HZ } from './flow-sim';
describe('Flow control: what a viewer shows stays as new as its link allows', () => {
  it('a fast link gets everything at once', () => {
    const r = simulate({ down: 20, up: 20, rate: () => Infinity }, { seconds: 40 });
    expect(r.telemetryShare).toBeGreaterThan(0.99);
    expect(r.max).toBeLessThan(260);
    expect(r.frameShare).toBeGreaterThan(0.95);
  });

  for (const video of ['sd', 'hd'] as const) {
    for (const down of [400, 800, 1600, 2500]) {
      it(`a far-away link (${down} ms out, nothing else limiting) gets every telemetry sample, as new as the distance allows – and all its ${video.toUpperCase()} video`, () => {
        const r = simulate({ down, up: 10, rate: () => Infinity }, { seconds: 60, video });
        expect(r.telemetryShare).toBe(1);
        // The newest sample is the distance old, plus the time to the next one.
        expect(r.max).toBeLessThan(down + 1000 / TELEMETRY_HZ + 60);
        // Every frame within 10 s: a frame's round trip beyond the shortest tells how long it held
        // the link up – the link's rate, however far away it is (what is in flight would tell no
        // more than a frame a round trip).
        expect(r.frameShareBetween(10_000, 55_000)).toBeGreaterThan(0.98);
      });
    }
  }

  it('a fast link far away (1 MiB/s, 2.5 s out) gets its video within 20 s – SD and HD', () => {
    for (const video of ['sd', 'hd'] as const) {
      // Every telemetry sample once its first round trip passed (before, what the link carries is
      // not known: the first of each drone's goes).
      const r = simulate({ down: 2500, up: 10, rate: () => 1024 * KiB }, { seconds: 60, video, warmup: 2 * 2500 + 1500 });
      expect(r.telemetryShare).toBe(1);
      // As much as the link carries (HD of three drones is a little more than it: 1080 KB/s).
      const carried = Math.min(1, (1024 * KiB * 1000) / (3 * FRAME_BYTES[video] * (video === 'hd' ? 6 : 10)));
      expect(r.frameShareBetween(20_000, 55_000)).toBeGreaterThan(0.85 * carried);
    }
  });

  it('a slow link far away gets every telemetry sample from its first data on – video of both qualities included', () => {
    for (const video of ['sd', 'hd'] as const) {
      for (const [kib, down] of [
        [100, 2000],
        [150, 2500],
        [300, 2500],
        [100, 3000],
      ] as const) {
        const r = simulate({ down, up: 10, rate: () => kib * KiB }, { seconds: 40, warmup: 2 * down + 1500, video });
        expect(r.telemetryShare).toBe(1);
        // The newest telemetry is never older than the distance, a frame in front of it and a second.
        const frameTime = FRAME_BYTES[video] / (kib * KiB);
        expect(r.max).toBeLessThan(down + frameTime + 1000);
      }
    }
  });

  it('a link that becomes farther while only telemetry goes (the video closed) keeps its rate: video opened again comes at once', () => {
    const rate = 200 * KiB;
    const r = simulate(
      { down: (t) => (t < 40_000 ? 2000 : 3500), up: 30, rate: () => rate },
      { seconds: 90, warmup: 10_000, videoOn: (t) => t < 30_000 || t >= 60_000 },
    );
    // (Until it is seen to be farther – not stalled – what comes late is kept back but its latest.)
    expect(r.telemetryShare).toBeGreaterThan(0.95);
    // The congestion as it became farther came of telemetry alone (sent at its own pace, it came
    // at that pace): no measure of the link's rate.
    expect(r.congestedAt.some((t) => t > 40_000 && t < 45_000)).toBe(true);
    for (const { t, rate: reckoned } of r.rates) if (t >= 20_000 && t < 60_000) expect(reckoned).toBeGreaterThan(0.8 * rate);
    const carried = (rate * 1000) / (3 * FRAME_BYTES.sd * 10);
    expect(r.frameShareBetween(62_000, 85_000)).toBeGreaterThan(0.5 * carried);
  });

  it('a congestion that only what was sent as it was made was in flight for (no queue in front of the link) does not tell the link\'s rate', () => {
    // HD of three drones over 50 KiB/s, 1.6 s away: each frame holds the link up more than a second.
    const r = simulate({ down: 1600, up: 30, rate: () => 50 * KiB }, { seconds: 120, warmup: 30_000, video: 'hd' });
    expect(r.telemetryShare).toBe(1);
    // Once measured, the rate reckoned stays the link's (it never drops to what telemetry alone came at).
    for (const { t, rate } of r.rates) if (t >= 15_000) expect(rate).toBeGreaterThan(0.8 * 50 * KiB);
    expect(r.max).toBeLessThan(1600 + FRAME_BYTES.hd / (50 * KiB) + 1000);
  });

  for (const [name, kib, down, video] of [
    ['150 KiB/s', 150, 20, 'sd'],
    ['50 KiB/s', 50, 20, 'sd'],
    ['80 KiB/s and 800 ms out (a far-away link with a small window)', 80, 800, 'sd'],
    ['100 KiB/s and 2 s out', 100, 2000, 'sd'],
  ] as const) {
    it(`a slow link (${name}) still gets its telemetry new; video takes what is left`, () => {
      // Measured once started (what is in flight grows round trip by round trip).
      const r = simulate({ down, up: 10, rate: () => kib * KiB }, { seconds: 70, warmup: 20_000 + 5 * down, video });
      // The newest telemetry is never older than the distance, a frame in front of it, and a
      // fraction of a second.
      const frameTime = FRAME_BYTES[video] / (kib * KiB);
      expect(r.max).toBeLessThan(down + frameTime + 700);
      expect(r.p90).toBeLessThan(down + frameTime + 400);
      expect(r.telemetryShare).toBeGreaterThan(0.9);
      // Video as much as the link carries (not starved), never old (SD: 10 frames a second).
      const carried = (kib * KiB * 1000) / (3 * FRAME_BYTES[video] * 10);
      expect(r.frameShare).toBeGreaterThan(carried * 0.4);
      expect(r.frameMaxAge).toBeLessThan(down + frameTime + 700);
    });
  }

  it('a slow link far away is not flooded as it starts (video paced at its rate): the newest telemetry is never much older than the distance', () => {
    for (const [kib, down, extra] of [
      [80, 800, 1000],
      [100, 2000, 1300],
    ] as const) {
      // From the first data on (what is in flight grows from nothing, round trip by round trip).
      const r = simulate({ down, up: 10, rate: () => kib * KiB }, { seconds: 40, warmup: 2 * down + 1500 });
      expect(r.max).toBeLessThan(down + extra);
      expect(r.telemetryShare).toBeGreaterThan(0.99);
    }
  });

  it('a slow link far away whose delay varies (jitter up to 0.2 s) starts without a queue: from its second round trip on, every telemetry sample, never much older than the distance', () => {
    for (const [kib, down] of [
      [150, 2500],
      [300, 2500],
      [100, 3000],
      [150, 1000],
    ] as const) {
      for (let seed = 1; seed <= 8; seed++) {
        // The first round trips are as long as the delay happened to be (a frame measured from them
        // would make the link look faster than it is): the frames tell the rate from the shortest
        // round trip known – also later, once a shorter one is seen; and one measured again (a
        // moment's delay) does not make them look faster either.
        const r = simulate({ down, up: 30, rate: () => kib * KiB, jitter: 200, seed }, { seconds: 25, warmup: 2 * down + 1500 });
        expect(r.telemetryShare).toBe(1);
        const frameTime = FRAME_BYTES.sd / (kib * KiB);
        const newest = r.ages.filter((a) => a.t < 20_000).reduce((m, a) => Math.max(m, a.age), 0);
        expect(newest).toBeLessThan(down + 200 + frameTime + 1000);
      }
    }
  });

  it('a link that becomes farther (another route, a satellite hand-over) is measured again: its video comes back', () => {
    for (const [from, to, rate, video] of [
      [20, 800, Infinity, 0.9],
      [20, 800, 300 * KiB, 0.5 * ((300 * KiB * 1000) / (3 * FRAME_BYTES.sd * 10))],
      [400, 1600, Infinity, 0.9],
      [1000, 2500, Infinity, 0.85],
    ] as const) {
      const r = simulate({ down: (t) => (t < 25_000 ? from : to), up: 10, rate: () => rate }, { seconds: 90 });
      // The round trip used is the new one (not the shorter one seen before)…
      expect(r.flow.rttMin).toBeGreaterThan(to);
      expect(r.flow.rttMin).toBeLessThan(to + 150);
      // …the telemetry arrives as new as the distance allows…
      const after = r.ages.filter((a) => a.t > 45_000).map((a) => a.age);
      expect(Math.max(...after)).toBeLessThan(to + 600);
      expect(r.telemetryShare).toBeGreaterThan(0.9);
      // …and the video comes back within a few round trips – as much as the link carries.
      expect(r.frameShareBetween(25_000 + 5 * to + 5000, 80_000)).toBeGreaterThan(video);
    }
  });

  it('a far link that suddenly becomes slower holds up only what was on its way: then nothing builds up', () => {
    for (const [down, kib] of [
      [400, 50],
      [1000, 50],
      [1000, 150],
    ] as const) {
      const SLOW_AT = 40_000;
      const r = simulate({ down, up: 10, rate: (t) => (t < SLOW_AT ? Infinity : kib * KiB) }, { seconds: 130 });
      // What was on its way as it slowed down – a round trip of video (600 KB/s), a short queue and
      // a frame or two – passes at its new rate first…
      const held = (600 * (down + 100) + 96 * 1024) / (kib * KiB);
      const around = r.ages.filter((a) => a.t >= SLOW_AT && a.t < SLOW_AT + held + 10_000).map((a) => a.age);
      expect(Math.max(...around)).toBeLessThan(held + down + 2000);
      // …then the cloud sends no more than the link carries: the newest telemetry is never much
      // older than the distance and a frame in front of it – it never builds up again.
      const frameTime = FRAME_BYTES.sd / (kib * KiB);
      const later = r.ages.filter((a) => a.t >= SLOW_AT + held + 15_000).map((a) => a.age);
      expect(Math.max(...later)).toBeLessThan(down + frameTime + 1000);
      // Video as much as the link carries.
      const carried = (kib * KiB * 1000) / (3 * FRAME_BYTES.sd * 10);
      expect(r.frameShareBetween(SLOW_AT + held + 15_000, 120_000)).toBeGreaterThan(carried * 0.4);
    }
  });

  it(`a frame that would hold a slow link up for longer than ${MAX_FRAME_MS} ms is not sent – but one now and then (the link is measured again)`, () => {
    // HD video (60 KB frames) over 30 KiB/s: two seconds a frame.
    const r = simulate({ down: 20, up: 10, rate: () => 30 * KiB }, { seconds: 100, warmup: 5000, video: 'hd' });
    // The telemetry waits behind such a frame only now and then (one every half minute).
    expect(r.p90).toBeLessThan(300);
    expect(r.ages.filter((a) => a.age > 1000).length / r.ages.length).toBeLessThan(0.1);
    // One now and then: what the link carries is measured again.
    expect(r.frameShare).toBeGreaterThan(0);
    expect(r.frameShare).toBeLessThan(0.01);
    // So too HD over 50 KiB/s (1.2 s a frame) and SD over 30 KiB/s 1.2 s out (0.65 s a frame): the
    // telemetry as new as the link and the distance allow.
    for (const [kib, down, video] of [
      [50, 20, 'hd'],
      [30, 1200, 'sd'],
    ] as const) {
      const t = simulate({ down, up: 10, rate: () => kib * KiB }, { seconds: 100, warmup: 20_000 + 5 * down, video });
      expect(t.frameShare).toBeGreaterThan(0);
      expect(t.frameShare).toBeLessThan(0.01);
      expect(t.telemetryShare).toBe(1);
      expect(t.p90).toBeLessThan(down + 300);
      expect(t.ages.filter((a) => a.age > down + 1000).length / t.ages.length).toBeLessThan(0.05);
    }
    // One that, with the round trip, would hold what follows up longer than MAX_PROBE_MS (the
    // page would take the link as delayed) is never sent: SD over 30 KiB/s 2 s out.
    const far = simulate({ down: 2000, up: 10, rate: () => 30 * KiB }, { seconds: 100, warmup: 30_000, video: 'sd' });
    expect(far.flow.rttMin + FRAME_BYTES.sd / (30 * KiB)).toBeGreaterThan(MAX_PROBE_MS);
    expect(far.framesGot).toBe(0);
    expect(far.telemetryShare).toBe(1);
    expect(far.max).toBeLessThan(2000 + 600);
    // A link fast enough for its frames gets them.
    const s = simulate({ down: 20, up: 10, rate: () => 150 * KiB }, { seconds: 70, warmup: 20_000, video: 'hd' });
    expect(s.frameShare).toBeGreaterThan(0.05);
  });

  it('a slow link (2–32 KiB/s: a poor mobile connection) settles: the telemetry as new as the link carries it, the page\'s probes answered at once – video only as the link carries it', () => {
    // As the simulator's drones send them: telemetry of 660 bytes, SD frames of 14 KB; the hello,
    // the snapshot of three drones and the users online first.
    for (const [kib, down, p90, max] of [
      // Each drone's telemetry about once a second (the link carries three messages a second) – one
      // message in flight at a time on a link near (what follows does not wait for another), one
      // more on a link far away (it is not left idle while what it delivered is acknowledged).
      [2, 2, 1600, 1900],
      [2, 150, 2000, 2400],
      [2, 300, 2000, 2600],
      [4, 2, 1000, 1200],
      [8, 2, 800, 900],
      [8, 300, 1200, 1400],
      // A probe frame now and then (0.85 s of the link).
      [16, 2, 350, 1300],
      [16, 300, 650, 1500],
      // SD video (0.43 s a frame).
      [32, 2, 800, 1000],
    ] as const) {
      const warmup = 3 * down + 5000;
      const r = simulate({ down, up: 10, rate: () => kib * KiB }, { seconds: 120, warmup, telemetryBytes: 660, frameBytes: 14_000 });
      const name = `${kib} KiB/s, ${down} ms out`;
      expect(r.p90, name).toBeLessThan(p90);
      expect(r.max, name).toBeLessThan(max);
      // What the link carries of the telemetry (no more is sent: nothing waits in front of it)…
      expect(r.telemetryShare, name).toBeGreaterThan(Math.min(0.98, (kib * KiB * 1000) / (3 * TELEMETRY_HZ * 660) - 0.06));
      // …the page's probes answered at once (it never takes the link as delayed: 3 s)…
      expect(r.otherMaxWait, name).toBeLessThan(down + 900);
      // …and once started, never congested.
      expect(r.congestedAt.filter((t) => t >= warmup), name).toEqual([]);
      // Video only as the link carries it: none that would hold it up longer than MAX_FRAME_MS but
      // a probe now and then – and none while it does not carry all the telemetry.
      if (kib <= 8) expect(r.framesGot, name).toBe(0);
      else if (kib === 16) expect(r.frameShare, name).toBeLessThan(0.01);
      else {
        expect(r.frameShare, name).toBeGreaterThan(0.03);
        expect(r.frameMaxAge, name).toBeLessThan(down + 900);
      }
    }
  });

  it('a link that slows down is caught up with within seconds', () => {
    const r = simulate({ down: 20, up: 20, rate: (t) => (t < 25_000 ? Infinity : 50 * KiB) }, { seconds: 60 });
    const after = r.ages.filter((a) => a.t > 30_000).map((a) => a.age);
    expect(Math.max(...after)).toBeLessThan(1000);
    const around = r.ages.filter((a) => a.t >= 25_000 && a.t <= 30_000).map((a) => a.age);
    expect(Math.max(...around)).toBeLessThan(3500);
  });

  it('a stall of a far-away link is noticed a round trip and half a second after it began', () => {
    const r = simulate({ down: 1000, up: 10, rate: (t) => (t >= 40_000 && t < 44_000 ? 0 : Infinity) }, { seconds: 60 });
    const first = r.congestedAt.find((t) => t >= 40_000)!;
    expect(first - 40_000).toBeLessThan(1010 + 500 + 400);
  });

  it('a stalled link resumes with the latest data, not with what was waiting', () => {
    const r = simulate({ down: 20, up: 20, rate: (t) => (t >= 20_000 && t < 26_000 ? 0 : Infinity) }, { seconds: 40 });
    const stalled = r.ages.filter((a) => a.t >= 21_000 && a.t < 26_000).map((a) => a.age);
    expect(Math.min(...stalled)).toBeGreaterThan(900);
    const after = r.ages.filter((a) => a.t >= 27_000).map((a) => a.age);
    expect(Math.max(...after)).toBeLessThan(400);
  });

  it('a viewer whose page is busy for a moment is caught up with, nothing building up – and gets every telemetry sample', () => {
    for (const ms of [400, 900]) {
      const busy: [number, number][] = [];
      for (let t = 12_000; t < 60_000; t += 3000) busy.push([t, t + ms]);
      const r = simulate({ down: 30, up: 30, rate: () => 400 * KiB, busy }, { seconds: 60 });
      // (Kept back – only the latest – once the link has been congested for a while.)
      expect(r.telemetryShare).toBeGreaterThan(0.99);
      expect(r.max).toBeLessThan(ms + 1100);
    }
  });

  it('a slow link whose page is busy now and then (a loaded computer), or whose delay varies, is never taken for faster than it is: nothing builds up in front of it', () => {
    // Acknowledgements that came at once after a busy page, and messages measured from one that had
    // waited in the link's queue, made a link of 2 KiB/s look up to six times as fast: what was sent
    // then waited seconds in front of the viewer, and the link was taken as congested again and again.
    for (const [down, jitter, busyMs] of [
      [10, 0, 250],
      [150, 0, 250],
      [300, 0, 250],
      [10, 100, 0],
    ] as const) {
      for (let seed = 1; seed <= 6; seed++) {
        // The page busy now and then: up to `busyMs` at a time, about every 0.8 s.
        let state = seed * 7919;
        const random = () => {
          state = (state * 1103515245 + 12345) & 0x7fffffff;
          return state / 0x7fffffff;
        };
        const busy: [number, number][] = [];
        if (busyMs) for (let t = 3000; t < 75_000; t += 800 * (0.5 + random())) busy.push([Math.round(t), Math.round(t + busyMs * random())]);
        const r = simulate({ down, up: 10, rate: () => 2 * KiB, jitter, seed, busy }, { seconds: 75, warmup: 15_000, telemetryBytes: 660, frameBytes: 14_000 });
        const name = `${down} ms out, jitter ${jitter} ms, busy ${busyMs} ms, seed ${seed}`;
        for (const { t, rate } of r.rates) if (t >= 5000) expect(rate, name).toBeLessThan(1.3 * 2 * KiB);
        expect(r.congestedAt.filter((t) => t >= 15_000), name).toEqual([]);
        // Each drone's telemetry about once a second (the link carries three messages a second), as
        // new as the link and the busy page let it be; the page's probes answered within a second.
        expect(r.max, name).toBeLessThan(down + 2300);
        expect(r.otherMaxWait, name).toBeLessThan(down + 1100);
      }
    }
  });

  it('after a congestion, the round trip seen meanwhile is waited for – not taken for the link\'s: what may be in flight stays as it was', () => {
    const flow = FlowControl.fromConnection(0);
    let n = 0;
    const pending: { n: number; at: number }[] = [];
    // A link 100 ms away, each message acknowledged a round trip after it was sent.
    let t = 0;
    for (; t < 5000; t += 50) {
      flow.sent(++n, 600, t, 'latest');
      pending.push({ n, at: t });
      while (pending.length && pending[0]!.at + 100 <= t) flow.ack(pending.shift()!.n, t);
    }
    expect(flow.rttMin).toBe(100);
    const window = flow.window();
    // The page takes nothing for 3 s (nothing more is sent meanwhile): congested.
    let congested = false;
    for (; t < 8000; t += 50) congested ||= flow.congested(t);
    expect(congested).toBe(true);
    flow.ack(n, 8000);
    // What it was acknowledged after (3 s) is not the link's round trip: what may be in flight is as before…
    expect(flow.rttMin).toBe(100);
    expect(flow.window()).toBeLessThan(1.2 * window);
    // …but a message is waited for that long at least until the round trip is measured again (a
    // link that became farther is not taken for congested again meanwhile).
    flow.sent(++n, 600, 8000, 'latest');
    expect(flow.congested(10_000)).toBe(false);
    expect(flow.congested(12_000)).toBe(true);
  });

  it('a page that takes long to show each frame gets as many as it shows – and every telemetry sample, new', () => {
    for (const [video, perFrameMs] of [
      ['sd', 60],
      ['hd', 100],
    ] as const) {
      const r = simulate({ down: 30, up: 30, rate: () => Infinity, perFrameMs }, { seconds: 60, video });
      expect(r.telemetryShare).toBeGreaterThan(0.99);
      expect(r.max).toBeLessThan(1000);
      // As many frames as the page shows (a frame each `perFrameMs` at most).
      expect(r.frameShare).toBeGreaterThan(0.6 * (1000 / perFrameMs) / (3 * (video === 'hd' ? 6 : 10)));
    }
  });

  it('HD video of several drones over a fast link: every frame (their frames that come at once fit in the queue)', () => {
    const r = simulate({ down: 30, up: 30, rate: () => Infinity }, { seconds: 40, video: 'hd' });
    expect(r.frameShare).toBeGreaterThan(0.95);
    expect(r.max).toBeLessThan(300);
  });

  it('a link kept full for minutes keeps its queue short (the round trip is measured again)', () => {
    // 300 KiB/s, 60 ms out, HD video asking for more than it carries – for six minutes.
    const r = simulate({ down: 60, up: 20, rate: () => 300 * KiB }, { seconds: 360, video: 'hd' });
    const last = r.ages.filter((a) => a.t > 300_000).map((a) => a.age);
    expect(Math.max(...last)).toBeLessThan(800);
    // Measured again and again: the round trip is the link's (60 + 20 ms), not its queue's.
    expect(r.flow.rttMin).toBeLessThan(150);
    expect(r.frameShare).toBeGreaterThan(0.12);
  });
});
