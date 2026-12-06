/**
 * A live viewer's link, simulated (the flow-control tests and measurements use it): drones sending
 * telemetry and video through the cloud's flow control to a viewer over a link of a given
 * distance and rate, the viewer acknowledging what it receives as the web app does – the cloud
 * sending as the live hub does (`Hub.sendLatest`, `Hub.flushHeld`).
 *
 * The viewer's page says it acknowledges what it receives (`flow=1`): flow control starts with the
 * connection – the hello, the snapshot and the users online its first messages. As the connection
 * opens, the page acknowledges nothing (`n: 0`) and asks for video. (An older page, that does not
 * say so – `flowFromAck` – has flow control from its first acknowledgement on, a round trip later,
 * with what was sent meanwhile counted in flight.)
 */
import { FlowControl, type EarlyMessage, type SentKind } from '../src/realtime/flow';

export interface LinkSpec {
  /** Cloud → viewer: propagation (ms; or as a function of time) and bottleneck rate (bytes per ms, Infinity: none). */
  down: number | ((t: number) => number);
  rate: (t: number) => number;
  /** Viewer → cloud (acknowledgements). */
  up: number;
  /** The viewer does not take in messages during these intervals (a busy page). */
  busy?: [number, number][];
  /** The page takes this long to show each video frame (ms): meanwhile it takes in nothing. */
  perFrameMs?: number;
  /**
   * The link's delay varies: each message cloud → viewer is delayed up to this much more (ms), its
   * acknowledgement up to 0.3 of it (in order; drawn from `seed`).
   */
  jitter?: number;
  seed?: number;
}

export interface SimOptions {
  seconds: number;
  /** What is measured is taken from then on (ms; 10 s by default). */
  warmup?: number;
  video?: 'sd' | 'hd' | null;
  videoOn?: (t: number) => boolean;
  /** Size of a telemetry message (bytes). */
  telemetryBytes?: number;
  /** Size of a video frame (bytes; `FRAME_BYTES` of the quality by default). */
  frameBytes?: number;
  /** Sizes of the messages sent as the connection is made (the hello, the snapshot, the users online). */
  early?: number[];
  /** The viewer does not say it acknowledges what it receives: flow control starts at its first acknowledgement. */
  flowFromAck?: boolean;
  /** Size of the other messages, one a second (the answers to the page's probes: about 80 bytes). */
  otherBytes?: number;
}

export interface Run {
  /** Telemetry samples: share of those taken that reached the viewer (after the warm-up). */
  telemetryShare: number;
  /** Age of the newest telemetry the viewer has, sampled every 250 ms (after the warm-up): percentiles and maximum (ms). */
  p50: number;
  p90: number;
  max: number;
  /** Video frames: share of those taken that reached the viewer, and the oldest one on arrival (ms). */
  frameShare: number;
  frameMaxAge: number;
  /** Video frames that reached the viewer (after the warm-up). */
  framesGot: number;
  /** The longest any other message (answers to the viewer's probes, events) took to reach the viewer (after the warm-up; ms). */
  otherMaxWait: number;
  /** The flow control at the end. */
  flow: FlowControl;
  /** Ages of what the viewer has, per 250-ms sample, with their times. */
  ages: { t: number; age: number }[];
  /** Share of the video frames taken between `from` and `to` (ms) that reached the viewer. */
  frameShareBetween(from: number, to: number): number;
  /** When the link became congested (ms). */
  congestedAt: number[];
  /** The link's rate as the flow control reckons it (bytes per ms), each second. */
  rates: { t: number; rate: number }[];
  /** The link's shortest round trip as the flow control reckons it (ms), each second. */
  rtts: { t: number; rtt: number }[];
}

export const DRONES = 3;
export const TELEMETRY_HZ = 5;
/** Video frames as the simulator's camera makes them (JPEG of 640×360 and 1280×720). */
export const FRAME_BYTES = { sd: 20_000, hd: 60_000 };
const TELEMETRY_BYTES = 600;
/** The hello, the snapshot of three drones and the users online, as the cloud sends them. */
export const EARLY_BYTES = [171, 2970, 133];

export function simulate(link: LinkSpec, opts: SimOptions): Run {
  const end = opts.seconds * 1000;
  let seed = link.seed ?? 1;
  const random = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const jitter = (scale: number) => (link.jitter ? random() * link.jitter * scale : 0);
  const warmup = opts.warmup ?? 10_000;
  const downAt = typeof link.down === 'number' ? () => link.down as number : link.down;
  const counted = end - downAt(end) - 5000;
  let lastArrive = 0;
  const video = opts.video === undefined ? 'sd' : opts.video;
  const fps = video === 'hd' ? 6 : 10;
  const frameBytes = opts.frameBytes ?? FRAME_BYTES[video ?? 'sd'];
  const telemetryBytes = opts.telemetryBytes ?? TELEMETRY_BYTES;
  let flow: FlowControl | null = null;
  const early: EarlyMessage[] = [];
  let sent = 0;
  // In flight to the viewer (in order): when it arrives, what it is.
  const toViewer: { arrive: number; kind: 'telemetry' | 'frame' | 'other'; taken: number; drone: number }[] = [];
  let linkFree = 0;
  const acks: { arrive: number; n: number }[] = [];
  let received = 0;
  let lastAckSent = -Infinity;
  let ackDue: number | null = null;
  const newest: number[] = new Array(DRONES).fill(-Infinity);
  let telemetryTaken = 0;
  let telemetryGot = 0;
  let framesTaken = 0;
  let framesGot = 0;
  let frameMaxAge = 0;
  let otherMaxWait = 0;
  const ages: { t: number; age: number }[] = [];
  const frameTaken: number[] = [];
  const frameGot: number[] = [];
  const congestedAt: number[] = [];
  const rates: { t: number; rate: number }[] = [];
  const rtts: { t: number; rtt: number }[] = [];
  let wasCongested = false;
  let busyUntil = 0;

  const transmit = (now: number, bytes: number, kind: 'telemetry' | 'frame' | 'other', taken: number, drone: number) => {
    sent++;
    const as: SentKind = kind === 'telemetry' ? 'latest' : kind;
    if (flow) flow.sent(sent, bytes, now, as);
    else early.push({ n: sent, bytes, at: now, kind: as });
    // The bottleneck sends in order at its rate; a stalled one (rate 0) waits.
    let start = Math.max(now, linkFree);
    while (link.rate(start) === 0) start++;
    const r = link.rate(start);
    linkFree = start + (Number.isFinite(r) ? bytes / r : 0);
    // In order (a link that gets shorter does not reorder what is on it).
    lastArrive = Math.max(lastArrive, linkFree + downAt(linkFree) + jitter(1));
    toViewer.push({ arrive: lastArrive, kind, taken, drone });
  };
  // Telemetry as the hub sends it: what waits goes first, as far as the link carries it.
  const flushHeld = (now: number) => {
    for (const [key, h] of flow!.held) {
      if (!flow!.allowsLatest(h.bytes, now)) return;
      flow!.held.delete(key);
      transmit(now, h.bytes, 'telemetry', Number(h.out.split(':')[1]), Number(key));
    }
  };
  const sendTelemetry = (now: number, drone: number) => {
    if (!flow) return transmit(now, telemetryBytes, 'telemetry', now, drone);
    if (flow.held.size === 0 && flow.allowsLatest(telemetryBytes, now)) return transmit(now, telemetryBytes, 'telemetry', now, drone);
    const key = String(drone);
    const waiting = flow.held.get(key);
    if (waiting) waiting.out = `${drone}:${now}`;
    else flow.held.set(key, { out: `${drone}:${now}`, bytes: telemetryBytes, since: now });
    flushHeld(now);
  };

  // The connection is made: the hello, the snapshot, the users online. The page acknowledges
  // nothing as it opens (and asks for video): that comes a round trip later.
  if (!opts.flowFromAck) flow = FlowControl.fromConnection(0);
  for (const bytes of opts.early ?? EARLY_BYTES) transmit(0, bytes, 'other', 0, -1);
  const opened = downAt(0) + link.up;
  acks.push({ arrive: opened, n: 0 });

  for (let now = 0; now <= end; now++) {
    // The cloud: acknowledgements arriving; what waits goes as far as the link carries it.
    while (acks.length && acks[0]!.arrive <= now) {
      const n = acks.shift()!.n;
      flow ??= new FlowControl(now, sent, early);
      flow.ack(Math.min(n, sent), now);
      if (flow.held.size) flushHeld(now);
    }
    for (let d = 0; d < DRONES; d++) {
      if ((now + d * 37) % (1000 / TELEMETRY_HZ) === 0) {
        // Counted unless taken too late to arrive before the end.
        if (now >= warmup && now < counted) telemetryTaken++;
        if (flow) {
          const congested = flow.congested(now);
          if (congested && !wasCongested) congestedAt.push(now);
          wasCongested = congested;
        }
        sendTelemetry(now, d);
      }
      if (flow && video && (opts.videoOn?.(now) ?? true) && (now + d * 23) % Math.round(1000 / fps) === 0) {
        frameTaken.push(now);
        if (now >= warmup && now < counted) framesTaken++;
        if (flow.allowsFrame(frameBytes, now)) transmit(now, frameBytes, 'frame', now, d);
      }
    }
    // Other messages now and then (answers to the viewer's probes, events).
    if (now % 1000 === 500) transmit(now, opts.otherBytes ?? 80, 'other', now, -1);
    // The viewer: what arrives, unless the page is busy.
    const busy = now < busyUntil || link.busy?.some(([a, b]) => now >= a && now < b);
    while (!busy && now >= busyUntil && toViewer.length && toViewer[0]!.arrive <= now) {
      const m = toViewer.shift()!;
      received++;
      if (m.kind === 'frame' && link.perFrameMs) busyUntil = now + link.perFrameMs;
      if (m.kind === 'telemetry') {
        if (m.taken > newest[m.drone]!) newest[m.drone] = m.taken;
        if (m.taken >= warmup && m.taken < counted) telemetryGot++;
      } else if (m.kind === 'frame') {
        frameGot.push(m.taken);
        if (m.taken >= warmup && m.taken < counted) {
          framesGot++;
          frameMaxAge = Math.max(frameMaxAge, now - m.taken);
        }
      } else if (m.taken >= warmup && m.taken < counted) otherMaxWait = Math.max(otherMaxWait, now - m.taken);
      // Acknowledged at most every 50 ms (and once more after the last).
      if (now - lastAckSent >= 50) {
        lastAckSent = now;
        acks.push({ arrive: now + link.up + jitter(0.3), n: received });
      } else ackDue ??= lastAckSent + 50;
    }
    if (ackDue !== null && now >= ackDue && !busy) {
      ackDue = null;
      lastAckSent = now;
      acks.push({ arrive: now + link.up + jitter(0.3), n: received });
    }
    if (now >= warmup && now % 250 === 0) for (const t of newest) ages.push({ t: now, age: now - t });
    if (now % 1000 === 0) {
      rates.push({ t: now, rate: flow?.rate ?? 0 });
      rtts.push({ t: now, rtt: flow?.rttMin ?? Infinity });
    }
  }
  const sorted = ages.map((a) => a.age).sort((a, b) => a - b);
  const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
  return {
    telemetryShare: telemetryGot / telemetryTaken,
    p50: pct(0.5),
    p90: pct(0.9),
    max: sorted.at(-1)!,
    frameShare: framesTaken ? framesGot / framesTaken : 0,
    frameMaxAge,
    framesGot,
    otherMaxWait,
    flow: flow!,
    ages,
    congestedAt,
    rates,
    rtts,
    frameShareBetween: (from, to) => {
      const taken = frameTaken.filter((t) => t >= from && t < to).length;
      return taken ? frameGot.filter((t) => t >= from && t < to).length / taken : 0;
    },
  };
}

export const KiB = 1024 / 1000; // bytes per ms of 1 KiB/s
