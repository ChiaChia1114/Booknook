/**
 * Flow control of a live viewer that acknowledges what it receives (`ack`): the cloud sends it no
 * more than its link carries, so that what it gets is never late because of what was sent before
 * it – whether the link is slow, far away (a long round trip) or both.
 *
 * From the acknowledgements the cloud learns the link's shortest round trip and its delivery rate –
 * what was acknowledged over as long as it took to come, or to be sent should that have been longer
 * (acknowledgements that come at once after a busy page do not tell a faster link) – and also from
 * each message: its round trip beyond the shortest is how long it held the link up at most, so that
 * its bytes tell the link's rate however far away it is (what is in flight alone would tell no more
 * than a frame a round trip on a far link). The shortest round trip is that of any message of the
 * last 10–20 s for a frame – a measurement of the round trip again never makes it longer – and that
 * of a message sent while nothing was in flight for any other (a message that holds the link up a
 * short while is not measured from one that waited in a queue); the messages are reckoned again
 * whenever a shorter one is seen: on a link whose delay varies, the first round trips (as long as
 * the delay happened to be) do not make a slow link look fast.
 *
 * What was sent before the viewer first acknowledged anything (the hello, the snapshot, what came
 * in the first round trip) counts from the start: until it is acknowledged – the link's first round
 * trip – no video goes and of what only matters at its latest (a drone's telemetry, its detections)
 * no more than `INITIAL_LATEST_WINDOW` is in flight; a slow link is not filled before its rate is
 * known. Once a message is seen to wait in a queue in front of the viewer (`QUEUE_SEEN_MS` beyond
 * the round trip), the link is slower than what is sent: its delivery rate is its own, and of what
 * only matters at its latest no more is in flight than the link delivers in its round trip and a
 * short queue (`FLOW_QUEUE_MS`; on a link far away for its messages, one more than its round trip
 * holds at least – messages go whole) – the latest of each kind waits (`held`), the one waiting longest
 * going first: on a link too slow for all the telemetry each drone's comes as often as the link
 * carries it, never late.
 *
 * Video frames go only while what is in flight stays within what the link delivers in a round trip
 * plus a short queue (`FLOW_QUEUE_MS` at its rate, at most `FLOW_QUEUE_BYTES` – or the frames of all
 * its streams that come at once; at least one frame at a time), and while no telemetry waits: the
 * queue in front of the viewer – in the cloud's and the network's buffers, invisible to the socket –
 * stays a fraction of a second however far away the viewer is. On a link that takes its frames a
 * while (`FRAME_TAKES_MS`), a frame goes only once what was sent before it has (nearly) left the
 * link's queue, as its rate tells: what follows never waits behind two frames. A frame that would
 * hold the link up longer than `MAX_FRAME_MS` at its rate is not sent (what follows it would wait
 * that long) – but one now and then (`VIDEO_PROBE_MS`), so that a link that became faster is seen
 * to. Video is paced at the delivery rate (a quarter faster), so that a window refilled at once –
 * after a pause – never queues up in front of what follows.
 *
 * Should a message still wait for its acknowledgement `FLOW_LAG_MS` after it should have come –
 * once it left the link's queue at the link's rate (what was sent before it going first) and the
 * round trip passed – the link slowed down, became farther or stalled (or the page is busy): it is
 * congested. Then no video goes, and – once that lasts `HOLD_AFTER_MS` – of what only matters at
 * its latest only the latest of each is kept back until the acknowledgements catch up. What was in
 * flight is waited for (no more video until it is acknowledged); the rate at which it came
 * meanwhile is the link's rate from then on – should it have come slower than it was sent (it
 * waited in front of the link; what came as it was sent, at the pace it was made, tells only that
 * pace) – (a link that slowed down is sent no more than it carries now: what was on its way as it
 * slowed down passes at its new rate first – about a round trip of video – and no new queue builds
 * up behind it), and the round trip is measured again: a link that became farther starts again (its
 * video comes back within a few round trips).
 *
 * Like BBR (Cardwell et al., "BBR: Congestion-Based Congestion Control", ACM Queue 2016): the
 * delivery rate is the highest measured lately; starting, what is in flight may double each round
 * trip while the window holds video back and the rate grows – until it stops growing or a queue
 * builds up (the round trip grows, as HyStart tells the end of TCP's slow start); and the round
 * trip is measured again (video paused until the queue drained) when a short one was not seen for
 * a while – so that a queue is never taken for the link's own round trip.
 */

/**
 * A viewer's link may queue this much beyond its round trip: this long at its delivery rate (ms),
 * and never more than `FLOW_QUEUE_BYTES` (what a link that suddenly became much slower has to
 * deliver before it is caught up with) – or than the frames of all its video streams that come at
 * once, should they be more.
 */
export const FLOW_QUEUE_MS = 250;
export const FLOW_QUEUE_BYTES = 64 * 1024;
/** What only matters at its latest is kept back once the link has been congested this long (ms; a page busy for a moment gets it all). */
export const HOLD_AFTER_MS = 1000;
/** A message may come this long after it should have before the link is congested (ms). */
export const FLOW_LAG_MS = 500;
/**
 * A video frame that would hold the link up longer than this at its rate is not sent (ms): what
 * follows it would wait that long.
 */
export const MAX_FRAME_MS = 500;
/**
 * But one goes now and then, so that a link that became faster is seen to: every `VIDEO_PROBE_MS`
 * one that holds the link up no longer than `PROBE_FRAME_MS` (one that holds it up longer, the more
 * seldom) – none that, with the link's round trip, holds what follows it up longer than
 * `MAX_PROBE_MS` (the viewer's page takes a link whose probes come back after 3 s as delayed: a
 * probe frame never makes it so) – and only once the link has carried what only matters at its
 * latest for `PROBE_QUIET_MS` without keeping any of it back (counted from its first round trip).
 */
export const VIDEO_PROBE_MS = 30_000;
export const PROBE_FRAME_MS = 1500;
export const MAX_PROBE_MS = 2500;
const PROBE_QUIET_MS = 5000;
/**
 * What only matters at its latest may be in flight before the link's first round trip is measured
 * (bytes; one message at least – the telemetry of three drones): a slow link is not filled with
 * what would wait in front of it.
 */
export const INITIAL_LATEST_WINDOW = 2048;
/** What may be in flight before the link's delivery rate is known (bytes). */
const INITIAL_WINDOW = 64 * 1024;
/** The round trip assumed before one is measured (ms). */
const INITIAL_RTT_MS = 3000;
/** The longest a message's queue at the link's rate is waited for beyond the round trip (ms). */
const MAX_DELIVERY_MS = 2000;
/** The delivery rate is the highest of this window and the one before; the round trip is measured again after it. */
const WINDOW_MS = 10_000;
/** A round trip within this of the shortest confirms it (ms, and a fraction of it). */
const RTT_CONFIRM_MS = 5;
const RTT_CONFIRM_FRACTION = 0.05;
/** Starting ends once the shortest round trip of a round grows by this much, or by a quarter, on the round before (ms). */
const STARTUP_RTT_GROWTH_MS = 50;
/** The longest queue allowed while starting, at the rate measured (ms). */
const STARTUP_QUEUE_MS = 1000;
/** Video paced at the delivery rate may go in bursts of this long at it (ms; two frames at least). */
const PACING_BURST_MS = 100;
/** A round trip measured again this much longer (and by a quarter) than before: the link became farther (ms). */
const FARTHER_MS = 50;
/** The viewer acknowledges at most this often (ms): what it acknowledges may have come this much earlier. */
const ACK_SPACING_MS = 50;
/** Frames that hold the link up longer than this (ms) are not let wait behind each other. */
const FRAME_TAKES_MS = 2 * ACK_SPACING_MS;
/** Messages acknowledged lately whose round trips are kept (see `boundRate`), in each window. */
const MESSAGES_SEEN = 256;
/**
 * A message tells the link's rate by its round trip beyond the shortest only if it is this many
 * times the size of the message of the shortest (whose round trip holds its own time on the link):
 * the rate it tells is then at most a seventh too high.
 */
const BOUND_SIZE_RATIO = 8;
/**
 * A message that waits this much longer than the shortest round trip for its acknowledgement waited
 * in a queue in front of the viewer (ms) – beyond the spacing of the acknowledgements and a delay
 * that varies by a few tenths of a second.
 */
const QUEUE_SEEN_MS = FLOW_QUEUE_MS + 3 * ACK_SPACING_MS;
/** The first video frame goes only while nothing sent waits longer than this beyond the round trip (ms). */
const FIRST_FRAME_WAIT_MS = 2 * ACK_SPACING_MS;

/** What a message is to flow control: a video frame, what only matters at its latest (telemetry, detections), or anything else. */
export type SentKind = 'frame' | 'latest' | 'other';

/** A message sent before flow control started (before the viewer's first acknowledgement): its count, size, when, what. */
export interface EarlyMessage {
  n: number;
  bytes: number;
  at: number;
  kind: SentKind;
}

/** The latest of a kind of message kept back (see `FlowControl.held`), and since when one of its kind waits. */
export interface Held {
  out: string;
  bytes: number;
  since: number;
}

interface Mark {
  /** The count of messages sent, this one included. */
  n: number;
  at: number;
  /** Bytes sent, this message included. */
  bytes: number;
  /** Bytes acknowledged, and when last, as this message was sent (its delivery-rate sample; what was in flight). */
  delivered: number;
  deliveredAt: number;
  /**
   * When the latest message acknowledged then was sent: what is acknowledged with this one was sent
   * since – it came no faster than it was sent (acknowledgements that come at once, after a busy
   * page or a link that holds them back, do not tell a faster link; as BBR's delivery-rate samples).
   */
  firstAt: number;
  /** Its own size (bytes). */
  size: number;
  /** When it leaves the link's queue, as the link's rate tells (what was sent before it going first). */
  dep: number;
  kind: SentKind;
  /** Nothing was in flight as it was sent: nothing waited in front of it (see `clearCur`). */
  alone: boolean;
}

/** The shortest round trip of any message (ms), and that message's size (bytes). */
interface Path {
  rtt: number;
  bytes: number;
}

/**
 * A message acknowledged: its size, its round trip, and the shortest round trip known then it is
 * reckoned from – of any message (`clear` false: a frame), or of a message nothing waited in front
 * of (`clear`: any other; see `FlowControl.clearCur`).
 */
interface Seen {
  size: number;
  rtt: number;
  path: Path;
  clear: boolean;
}

/** A congestion: what was in flight is waited for, the rate it is delivered at measured. */
interface Episode {
  /** When it began. */
  since: number;
  /** Bytes sent as it began: once they are acknowledged, the rate they came at since the first acknowledgement is the link's. */
  target: number;
  /** When the last of them was sent. */
  targetAt: number;
  /** The first acknowledgement meanwhile: when, of how many bytes, and when what it acknowledged last was sent. */
  firstAck: { at: number; bytes: number; sentAt: number } | null;
  rate: number | null;
  /** The shortest round trip seen meanwhile. */
  minRtt: number;
}

/** What was in flight as a congestion began must be this much (bytes) for the rate it comes at to tell the link's. */
const MEASURED_BYTES = 16 * 1024;

export class FlowControl {
  private acked: number;
  private ackedBytes = 0;
  private sentBytes = 0;
  private lastSent: number;
  private lastAckAt: number;
  /** When the latest message acknowledged was sent (see `Mark.firstAt`). */
  private ackedSentAt: number;
  /** When the latest message sent leaves the link's queue (see `Mark.dep`). */
  private lastDep = 0;
  /** A message was sent once the link's rate was known: `lastDep` tells when what was sent leaves the link's queue. */
  private paced = false;
  /** The message from which on the link's queue (as its rate tells) has not been empty: their times hang together. */
  private queuedFrom = Infinity;
  /**
   * The latest frame acknowledged held the link up a while (`FRAME_TAKES_MS`, well beyond the
   * spacing of acknowledgements): the rate measured is the link's – not a bound of a faster one.
   */
  private framesTake = false;
  /** When the latest video frame was sent. */
  private lastFrameAt = -Infinity;
  private readonly marks: Mark[] = [];
  private frames = 0;
  /** What only matters at its latest in flight: messages, bytes. */
  private latestCount = 0;
  private latestBytes = 0;
  /** The size of the latest video frame sent (bytes). */
  private frameBytes = 0;
  /** Shortest round trip lately (ms), and when a round trip confirmed it last. */
  rttMin = Infinity;
  private rttMinAt = 0;
  /** Delivery rate (bytes/ms): the highest of the current and the previous window. */
  private rateCur = 0;
  private ratePrev = 0;
  /**
   * The shortest round trip of any message of the current and the previous window (ms) – never set
   * longer by a measurement of the round trip again (one probe's round trip can be a moment's
   * delay): messages are measured from it.
   */
  private pathCur: Path = { rtt: Infinity, bytes: 0 };
  private pathPrev: Path = { rtt: Infinity, bytes: 0 };
  /**
   * The same of the messages sent while nothing was in flight (`Mark.alone`): nothing waited in
   * front of them – what the rate a message other than a frame tells is reckoned from
   * (`boundRate`). Such a message holds the link up for so short a while that the shortest round
   * trip of any message, should that one have waited in a queue the whole window (behind another, as
   * the window lets one wait), would make one that did not wait look fast: a link of 2 KiB/s was
   * taken for three times as fast, and filled with three times what it carries. (A frame holds the
   * link up long enough that what that one waited for matters little – and the shortest round trip
   * of any message, of many, is not made long by a delay that varies.)
   */
  private clearCur: Path = { rtt: Infinity, bytes: 0 };
  private clearPrev: Path = { rtt: Infinity, bytes: 0 };
  /**
   * Messages acknowledged in the current and the previous window: their size, round trip, and the
   * shortest round trip known then they are reckoned from (`Seen`). The rate they tell is reckoned
   * from the shortest one known now, should it be shorter (`boundRate`): one that looked shorter
   * than it was – a delay that varies (jitter) made the first round trips long – tells a lower rate
   * as soon as a shorter round trip is seen; one measured before the link became farther still
   * tells what it did.
   */
  private seenCur: Seen[] = [];
  private seenPrev: Seen[] = [];
  private boundRateNow = 0;
  private rateWindowAt: number;
  private limitedInWindow = false;
  /** The rate is the link's – measured while it was kept busy (not only what little was sent). */
  private rateKnown = false;
  /** A message was seen to wait in a queue in front of the viewer (`QUEUE_SEEN_MS`): the delivery rate is the link's. */
  private queueSeen = false;
  /** The link's first round trip passed: what was sent before flow control started is acknowledged. */
  private settled = false;
  /**
   * When what only matters at its latest was last kept back (the link did not carry it all) – or
   * the link's first round trip passed, if later: it is not known to carry it all before.
   */
  private latestHeldAt = -Infinity;
  /** Delivery-rate samples are taken of the messages after this one only (those before were in flight as it was measured again). */
  private sampleFrom: number;
  /** Starting: what is in flight may double each round trip until the delivery rate stops growing. */
  private startup = true;
  private fullRate = 0;
  private fullRounds = 0;
  private roundEnd: number;
  private limitedInRound = false;
  /**
   * The window held video back in the round before, and the delivery rate grew in it (starting,
   * the queue may then be as large as what fills the link: what is in flight doubles).
   */
  private limitedLastRound = false;
  private grewLastRound = true;
  /** The shortest round trip of this round, and of the one before. */
  private roundRtt = Infinity;
  private lastRoundRtt = Infinity;
  /**
   * Measuring the round trip again: video waits until `drainUntil` is acknowledged; `probe` is then
   * the message measured (the next one that is not a frame), `probeBefore` the round trip before.
   */
  private drainUntil: number | null = null;
  private probe: number | 'next' | null = null;
  private probeAt = 0;
  private probeBefore = Infinity;
  /**
   * After a congestion, until the round trip is measured again: the shortest round trip seen
   * meanwhile – what a message is waited for at least (`congested`; a link that became farther is
   * not taken for congested again), but not what may be in flight (what waited in a queue then
   * would make it larger: the queue would stay).
   */
  private rttFloor = 0;
  private episode: Episode | null = null;
  /** Video is paced: bytes it may send now (they accrue at the delivery rate, a little faster). */
  private tokens = 0;
  private tokensAt: number;
  /** Frames offered lately, and the most of them that came at once (bytes; within `PACING_BURST_MS`) – kept for a window. */
  private readonly offered: { at: number; bytes: number }[] = [];
  private burst = 0;
  private burstAt = 0;
  /**
   * The latest of each kind of message that only matters at its latest, kept back (by key: the kind
   * and the drone) while the link does not carry it – in the order they began to wait (one replaced
   * by a newer keeps its place): the one waiting longest goes first.
   */
  readonly held = new Map<string, Held>();

  /**
   * `sent`: the messages sent on the connection before flow control started; `early`: those of
   * them (the last ones, up to `sent`) that are counted in flight from when they were sent – the
   * rest count as acknowledged.
   */
  constructor(now: number, sent: number, early: readonly EarlyMessage[] = []) {
    const first = early.length && early.at(-1)!.n === sent ? early[0]!.n - 1 : sent;
    this.acked = first;
    this.lastSent = first;
    this.lastAckAt = early.length && first < sent ? early[0]!.at : now;
    this.ackedSentAt = this.lastAckAt;
    this.rateWindowAt = now;
    this.tokensAt = now;
    this.sampleFrom = first;
    if (first < sent) for (const m of early) this.sent(m.n, m.bytes, m.at, m.kind);
    this.roundEnd = sent;
  }

  /**
   * Flow control from the connection on – the viewer said it acknowledges what it receives: its
   * first round ends once the connection's first messages (those sent before anything else was
   * asked for or acknowledged: the hello, the snapshot, the users online) are acknowledged.
   */
  static fromConnection(now: number): FlowControl {
    const flow = new FlowControl(now, 0);
    flow.roundEnd = Infinity;
    return flow;
  }

  /** The connection's first messages were sent (see `fromConnection`). */
  private firstRound(): void {
    if (this.roundEnd === Infinity) this.roundEnd = this.lastSent;
  }

  /** The delivery rate (bytes/ms; 0: not known yet). */
  get rate(): number {
    return Math.max(this.rateCur, this.ratePrev, this.boundRateNow);
  }

  /**
   * The rate the messages acknowledged lately tell: how long each held the link up at most is its
   * round trip beyond the shortest – of any message for a frame, of one nothing waited in front of
   * for any other (`clearCur`) – what it waited for, and its acknowledgement's spacing, included:
   * the link carries its bytes in that time at least, however far away it is.
   */
  private boundRate(): number {
    const clearNow = this.clear();
    const pathNow = this.path();
    let best = 0;
    for (const list of [this.seenCur, this.seenPrev]) {
      for (const m of list) {
        const now = m.clear ? clearNow : pathNow;
        const path = m.path.rtt <= now.rtt ? m.path : now;
        if (m.size >= BOUND_SIZE_RATIO * path.bytes) best = Math.max(best, m.size / (Math.max(0, m.rtt - path.rtt) + ACK_SPACING_MS));
      }
    }
    return best;
  }

  /** The shortest round trip of any message of the current and the previous window. */
  private path(): Path {
    return this.pathCur.rtt <= this.pathPrev.rtt ? this.pathCur : this.pathPrev;
  }

  /** The shortest round trip of a message sent while nothing was in flight, of the current and the previous window. */
  private clear(): Path {
    return this.clearCur.rtt <= this.clearPrev.rtt ? this.clearCur : this.clearPrev;
  }

  /**
   * Whether the link is far away for a message of `bytes`: its shortest round trip of any message,
   * without that message's time on the link at its rate, is a quarter of this one's time on it at
   * least – with one such message alone in flight, the link would be idle a fifth of the time or
   * more. (On a link near, one that followed it would wait for it a while instead.)
   */
  private farFor(bytes: number): boolean {
    const path = this.path();
    const rate = this.rate;
    return Number.isFinite(path.rtt) && rate > 0 && path.rtt - path.bytes / rate >= (0.25 * bytes) / rate;
  }

  /** Bytes sent and not acknowledged yet. */
  get inflight(): number {
    return this.sentBytes - this.ackedBytes;
  }

  /**
   * What may be in flight (bytes): what the link delivers in its round trip, and a short queue –
   * starting, while the window holds video back, up to as much again (what is in flight doubles each
   * round trip), but never more than `STARTUP_QUEUE_MS` at the rate measured; else `FLOW_QUEUE_MS`
   * (at most `FLOW_QUEUE_BYTES`) – no more is in flight than video needs, should the link slow down.
   * The queue holds a frame at least: the link is never left idle between two frames.
   */
  window(): number {
    const rate = this.rate;
    if (!rate || !Number.isFinite(this.rttMin)) return INITIAL_WINDOW;
    const pipe = rate * this.rttMin;
    const growing = this.startup && this.limitedLastRound && this.grewLastRound;
    const queue = growing ? Math.min(pipe, rate * STARTUP_QUEUE_MS) : Math.min(rate * FLOW_QUEUE_MS, Math.max(FLOW_QUEUE_BYTES, this.burst));
    return pipe + Math.max(this.frameBytes, queue);
  }

  /**
   * When what was sent leaves the link's queue (`lastDep`), within what is in flight (`inflight`
   * bytes) tells at the link's `rate`: no later than all of it leaves; no sooner than what the link
   * cannot hold – beyond its rate times its round trip – does (should the rate have been measured
   * higher since, or the acknowledgements have told of a shorter queue before it was).
   */
  private queueWithin(lastDep: number, now: number, inflight: number, rate: number): number {
    const atLeast = Number.isFinite(this.rttMin) ? Math.max(0, inflight - rate * this.rttMin) / rate : 0;
    return Math.min(Math.max(lastDep, now + atLeast), now + inflight / rate);
  }

  /** The `n`-th message of the connection, of `bytes`, was sent at `now`. */
  sent(n: number, bytes: number, now: number, kind: SentKind = 'other'): void {
    this.lastSent = n;
    const alone = this.sentBytes === this.ackedBytes;
    this.sentBytes += bytes;
    const rate = this.rate;
    // (While the link's rate is not known, it may wait for `MAX_DELIVERY_MS`.)
    let dep = now + MAX_DELIVERY_MS;
    if (rate > 0) {
      // What was sent before the link's rate was known (the snapshot…) is reckoned to wait in front
      // of what follows, all of it – until the acknowledgements tell it does not (see `ack`).
      if (!this.paced) {
        this.paced = true;
        this.lastDep = now + (this.sentBytes - bytes - this.ackedBytes) / rate;
        this.queuedFrom = n;
      }
      this.lastDep = this.queueWithin(this.lastDep, now, this.sentBytes - bytes - this.ackedBytes, rate);
      if (this.lastDep <= now) this.queuedFrom = n;
      dep = this.lastDep = Math.max(now, this.lastDep) + bytes / rate;
    }
    this.marks.push({ n, at: now, bytes: this.sentBytes, delivered: this.ackedBytes, deliveredAt: this.lastAckAt, firstAt: this.ackedSentAt, size: bytes, dep, kind, alone });
    if (kind === 'frame') {
      this.frames++;
      this.frameBytes = bytes;
      this.lastFrameAt = now;
    } else if (kind === 'latest') {
      this.latestCount++;
      this.latestBytes += bytes;
    }
    if (this.probe === 'next' && kind !== 'frame') {
      this.probe = n;
      this.probeAt = now;
    }
    // A viewer that stops acknowledging keeps its oldest message waiting (its link stays congested);
    // the marks after it are thinned out.
    if (this.marks.length > 4096) {
      this.marks.splice(1, 2048);
      this.frames = 0;
      this.latestCount = 0;
      this.latestBytes = 0;
      for (const m of this.marks) {
        if (m.kind === 'frame') this.frames++;
        else if (m.kind === 'latest') {
          this.latestCount++;
          this.latestBytes += m.size;
        }
      }
    }
  }

  /** The viewer acknowledged the first `n` messages at `now` (n: at most what was sent). */
  ack(n: number, now: number): void {
    this.firstRound();
    if (n < this.acked) return;
    this.acked = n;
    let last: Mark | undefined;
    let minRtt = Infinity;
    let maxRtt = 0;
    const acked: Mark[] = [];
    while (this.marks.length && this.marks[0]!.n <= n) {
      last = this.marks.shift()!;
      acked.push(last);
      if (last.kind === 'frame') this.frames--;
      else if (last.kind === 'latest') {
        this.latestCount--;
        this.latestBytes -= last.size;
      }
      minRtt = Math.min(minRtt, now - last.at);
      maxRtt = Math.max(maxRtt, now - last.at);
    }
    if (last) {
      this.ackedBytes = last.bytes;
      if (now - this.rateWindowAt > WINDOW_MS) {
        // A window in which the link never held anything back says nothing new of its rate.
        this.ratePrev = this.limitedInWindow ? this.rateCur : Math.max(this.rateCur, this.ratePrev);
        this.rateCur = 0;
        this.pathPrev = this.pathCur;
        this.pathCur = { rtt: Infinity, bytes: 0 };
        this.clearPrev = this.clearCur;
        this.clearCur = { rtt: Infinity, bytes: 0 };
        this.seenPrev = this.limitedInWindow ? this.seenCur : [...this.seenPrev, ...this.seenCur].slice(-MESSAGES_SEEN);
        this.seenCur = [];
        this.rateWindowAt = now;
        this.limitedInWindow = false;
      }
      // The bytes acknowledged since this one was sent, over as long as they took to come – or to
      // be sent, should that have been longer (`Mark.firstAt`).
      const dt = Math.max(now - last.deliveredAt, last.at - last.firstAt);
      if (dt > 0 && last.n > this.sampleFrom && !this.episode) this.rateCur = Math.max(this.rateCur, (this.ackedBytes - last.delivered) / dt);
      this.ackedSentAt = last.at;
      // How long a message held the link up at most: its round trip beyond the shortest – of any
      // message for a frame, of one that nothing waited in front of for any other (`clearCur`);
      // what it waited for, and its acknowledgement's spacing, included – the link carries its bytes
      // in that time at least, however far away it is (a frame alone in flight tells no more than
      // its bytes in a round trip otherwise). Measured from the round trips of the acknowledgements
      // before (not from one of this one, which may have waited behind the message), and reckoned
      // again whenever a shorter one is seen (see `boundRate`).
      const path = this.path();
      const clear = this.clear();
      if (Number.isFinite(path.rtt) && !this.episode) {
        const base = Math.min(path.rtt, minRtt);
        for (const m of acked) {
          if (m.n <= this.sampleFrom) continue;
          if (m.kind === 'frame') this.framesTake = now - m.at - base > FRAME_TAKES_MS;
          const ref = m.kind === 'frame' ? path : clear;
          if (!Number.isFinite(ref.rtt) || m.size < BOUND_SIZE_RATIO * ref.bytes) continue;
          this.seenCur.push({ size: m.size, rtt: now - m.at, path: ref, clear: ref === clear });
          if (this.seenCur.length > MESSAGES_SEEN) this.seenCur.shift();
        }
      }
      // One of them waited in a queue in front of the viewer: the link is slower than what was sent.
      if (maxRtt - Math.min(this.rttMin, path.rtt, minRtt) > QUEUE_SEEN_MS) this.queueSeen = true;
      // (The message of the shortest round trip of these is the last one sent.)
      if (minRtt < this.pathCur.rtt) this.pathCur = { rtt: minRtt, bytes: last.size };
      for (const m of acked) if (m.alone && now - m.at < this.clearCur.rtt) this.clearCur = { rtt: now - m.at, bytes: m.size };
      this.boundRateNow = this.boundRate();
      // It left the link's queue a round trip ago at the latest: what is reckoned to wait there yet
      // is no more than that tells (a rate measured low before kept no queue that is not there) –
      // should it have queued with what waits there now (what was sent once the queue was empty
      // waits for nothing before).
      if (last.n >= this.queuedFrom && Number.isFinite(this.rttMin) && last.dep > now - this.rttMin && this.lastDep > now && this.rate > 0) {
        this.lastDep = this.queueWithin(this.lastDep - (last.dep - (now - this.rttMin)), now, this.sentBytes - this.ackedBytes, this.rate);
      }
      const rtt = now - last.at;
      if (!Number.isFinite(this.rttMin) || rtt <= this.rttMin * (1 + RTT_CONFIRM_FRACTION) + RTT_CONFIRM_MS) {
        this.rttMin = Math.min(this.rttMin, rtt);
        this.rttMinAt = now;
      }
      this.roundRtt = Math.min(this.roundRtt, rtt);
    }
    this.lastAckAt = now;
    if (this.episode && last) this.measureEpisode(now, minRtt, last.at);
    // Measuring the round trip again: drained, the next message measures it; once that one is
    // acknowledged, its round trip is the link's.
    if (this.drainUntil !== null && n >= this.drainUntil) {
      this.drainUntil = null;
      if (this.episode) this.endEpisode(now);
      this.probe = 'next';
    }
    if (typeof this.probe === 'number' && n >= this.probe) {
      const rtt = now - this.probeAt;
      // Farther than before: started again (the link's rate is the same, what fills it more).
      if (Number.isFinite(this.probeBefore) && rtt > this.probeBefore * 1.25 + FARTHER_MS) {
        this.startup = true;
        this.fullRate = 0;
        this.fullRounds = 0;
        this.grewLastRound = true;
        this.lastRoundRtt = Infinity;
        this.roundRtt = Infinity;
        this.roundEnd = this.lastSent;
      }
      this.rttMin = rtt;
      this.rttMinAt = now;
      this.rttFloor = 0;
      this.probe = null;
      this.probeBefore = Infinity;
    }
    // A round trip passed: starting ends once a queue builds up (the shortest round trip of the
    // round grew) or the delivery rate stopped growing while the window held video back.
    if (n >= this.roundEnd) {
      if (!this.settled) this.latestHeldAt = Math.max(this.latestHeldAt, now);
      this.settled = true;
      if (this.startup && Number.isFinite(this.roundRtt) && Number.isFinite(this.lastRoundRtt) && this.roundRtt > this.lastRoundRtt + Math.max(STARTUP_RTT_GROWTH_MS, this.lastRoundRtt / 4)) {
        this.startup = false;
      }
      // A round in which the window held something back kept the link busy: its rate is the link's.
      if (this.limitedInRound) this.rateKnown = true;
      if (this.startup) {
        // Starting ends once the rate stopped growing for three rounds the window held video back in.
        const grew = this.rate >= this.fullRate * 1.25;
        if (grew) {
          this.fullRate = this.rate;
          this.fullRounds = 0;
        } else if (this.limitedInRound && ++this.fullRounds >= 3) this.startup = false;
        this.grewLastRound = grew;
      }
      if (Number.isFinite(this.roundRtt)) this.lastRoundRtt = this.roundRtt;
      this.roundRtt = Infinity;
      this.limitedLastRound = this.limitedInRound;
      this.limitedInRound = false;
      this.roundEnd = this.lastSent;
    }
    if (this.drainUntil === null && this.probe === null && Number.isFinite(this.rttMin) && now - this.rttMinAt > WINDOW_MS) {
      this.drainUntil = this.lastSent;
      this.probeBefore = this.rttMin;
    }
  }

  /**
   * While congested: the rate at which what was in flight comes, from the first acknowledgement on
   * (what waited in front of the link kept it busy: it came at the link's rate).
   */
  private measureEpisode(now: number, minRtt: number, sentAt: number): void {
    const e = this.episode!;
    e.minRtt = Math.min(e.minRtt, minRtt);
    if (!e.firstAck) {
      e.firstAck = { at: now, bytes: this.ackedBytes, sentAt };
      return;
    }
    if (e.rate === null && this.ackedBytes >= e.target && now > e.firstAck.at) {
      const bytes = this.ackedBytes - e.firstAck.bytes;
      const took = now - e.firstAck.at;
      // Only what came slower than it was sent waited in front of the link (and came at its rate):
      // what came as it was sent (as it was made – telemetry alone) tells no more than that pace.
      const sentIn = Math.max(0, e.targetAt - e.firstAck.sentAt);
      e.rate = bytes >= MEASURED_BYTES && took > sentIn * 1.1 + 20 ? bytes / took : 0;
    }
  }

  /**
   * What was in flight as the link became congested is acknowledged: the link carries what it
   * delivered meanwhile (never more than before) – the rate measured before is forgotten, and so
   * are the samples of what was in flight. Until the round trip is measured again, a message is
   * waited for at least the shortest seen meanwhile (`rttFloor`: a link that became farther is not
   * taken for congested again).
   */
  private endEpisode(now: number): void {
    const e = this.episode!;
    this.episode = null;
    // Enough was in flight to tell the link's rate – once the rate is known, it came no faster than
    // before (a page that was busy, a link that stalled, take up again at the rate before).
    if (e.rate) {
      const rate = this.rateKnown && !this.startup ? Math.min(this.rate, e.rate) : e.rate;
      this.rateKnown = true;
      this.rateCur = rate;
      this.ratePrev = rate;
      this.seenCur = [];
      this.seenPrev = [];
      this.boundRateNow = 0;
      this.rateWindowAt = now;
      this.limitedInWindow = false;
    }
    this.sampleFrom = this.lastSent;
    if (Number.isFinite(e.minRtt) && Number.isFinite(this.rttMin)) this.rttFloor = Math.max(this.rttFloor, e.minRtt);
    else if (Number.isFinite(e.minRtt)) {
      this.rttMin = e.minRtt;
      this.rttMinAt = now;
    }
  }

  /**
   * A message waits too long for its acknowledgement: the link slowed down, became farther or
   * stalled (or the page is busy) – what is in flight is waited for, and the link measured again.
   */
  congested(now: number): boolean {
    const oldest = this.marks[0];
    if (!oldest) return false;
    const base = Number.isFinite(this.rttMin) ? Math.max(this.rttMin, this.rttFloor) : INITIAL_RTT_MS;
    // When it should have been acknowledged at the latest: once it left the link's queue (what was
    // sent before it, and itself, at the link's rate – waited for `MAX_DELIVERY_MS` at most) and
    // the round trip passed.
    const congested = now > Math.min(oldest.dep, oldest.at + MAX_DELIVERY_MS) + base + FLOW_LAG_MS;
    if (congested && !this.episode) {
      this.startup = false;
      this.episode = { since: now, target: this.sentBytes, targetAt: this.marks.at(-1)?.at ?? now, firstAck: null, rate: null, minRtt: Infinity };
      this.drainUntil = this.lastSent;
      this.probe = null;
      if (!Number.isFinite(this.probeBefore)) this.probeBefore = this.rttMin;
    }
    return congested;
  }

  /** Whether what only matters at its latest is kept back now: the link has been congested for `HOLD_AFTER_MS`. */
  holdsLatest(now: number): boolean {
    return this.congested(now) && !!this.episode && now - this.episode.since >= HOLD_AFTER_MS;
  }

  /** How long the oldest message in flight has waited for its acknowledgement beyond the shortest round trip (ms). */
  private waiting(now: number): number {
    const oldest = this.marks[0];
    return oldest && Number.isFinite(this.rttMin) ? now - oldest.at - this.rttMin : 0;
  }

  /** Whether the delivery rate is the link's: it kept the link busy, or a queue in front of the viewer was seen. */
  private trusted(now: number): boolean {
    if (!this.queueSeen && this.waiting(now) > QUEUE_SEEN_MS) this.queueSeen = true;
    return this.rateKnown || this.queueSeen;
  }

  /**
   * Whether a message of `bytes` that only matters at its latest may go now: not while it is kept
   * back (`holdsLatest`); one at a time at least; before the link's first round trip passed, no
   * more in flight than `INITIAL_LATEST_WINDOW`; on a link seen to be slower than what is sent, no
   * more than it delivers in its round trip and `FLOW_QUEUE_MS` (on a link far away for this
   * message, one more than it holds in its round trip at least).
   */
  allowsLatest(bytes: number, now: number): boolean {
    this.firstRound();
    if (this.holdsLatest(now)) {
      this.latestHeldAt = now;
      return false;
    }
    const trusted = this.trusted(now);
    if (this.latestCount === 0) return true;
    if (!this.settled) {
      if (this.latestBytes + bytes <= INITIAL_LATEST_WINDOW) return true;
      this.latestHeldAt = now;
      return false;
    }
    if (!trusted) return true;
    // Measuring the round trip again: no more in flight than the link holds without a queue (a
    // quarter less), so that what waits in front of the viewer drains – the round trip measured is
    // the link's, not its queue's (else what may be in flight would grow with it). Else what the
    // link delivers in its round trip and `FLOW_QUEUE_MS` – on a link far away for this message
    // (`farFor`), one message more than it holds in its round trip at least: messages go whole, and
    // with one alone in flight such a link would wait idle for its acknowledgement (and its rate,
    // measured meanwhile, would tell no more than one message a round trip).
    const measuring = this.drainUntil !== null || this.probe === 'next';
    const limit =
      this.rate <= 0
        ? INITIAL_LATEST_WINDOW
        : measuring
          ? 0.75 * this.rate * this.rttMin
          : Math.max(this.rate * (this.rttMin + FLOW_QUEUE_MS), this.farFor(bytes) ? Math.max(this.rate * this.rttMin, bytes) + bytes : 0);
    if (this.latestBytes + bytes <= limit) return true;
    // The link is kept busy: what it delivers meanwhile is its rate.
    this.latestHeldAt = now;
    this.limitedInRound = true;
    this.limitedInWindow = true;
    return false;
  }

  /**
   * Whether a video frame of `bytes` may go now: not before the link's first round trip passed;
   * not while congested, measuring the round trip, or while what only matters at its latest waits;
   * on a link whose rate is its own, not one that would hold the link up longer than `MAX_FRAME_MS`
   * (but a probe now and then); paced at the delivery rate (starting, twice; then a quarter more – so
   * that a refilled window never arrives at once); within the window (or the only frame in flight).
   */
  allowsFrame(bytes: number, now: number): boolean {
    this.firstRound();
    // The frames that come at once (one of each stream) fit in the queue.
    this.offered.push({ at: now, bytes });
    while (this.offered[0]!.at < now - PACING_BURST_MS) this.offered.shift();
    const burst = this.offered.reduce((sum, f) => sum + f.bytes, 0);
    if (burst >= this.burst || now - this.burstAt > WINDOW_MS) {
      this.burst = burst;
      this.burstAt = now;
    }
    if (!this.settled || this.held.size > 0 || this.congested(now) || this.drainUntil !== null || this.probe === 'next') return false;
    const rate = this.rate;
    if (this.trusted(now)) {
      // A frame that would hold the link up too long goes only as a probe: now and then, while the
      // link carries all of what only matters at its latest.
      if (rate <= 0) return false;
      const takes = bytes / rate;
      if (takes > MAX_FRAME_MS && (this.rttMin + takes > MAX_PROBE_MS || now - this.lastFrameAt < VIDEO_PROBE_MS * Math.max(1, takes / PROBE_FRAME_MS) || now - this.latestHeldAt < PROBE_QUIET_MS)) {
        return false;
      }
    } else if (this.lastFrameAt === -Infinity && this.waiting(now) > FIRST_FRAME_WAIT_MS) {
      // Not the first frame on a link that queues what was sent before it.
      return false;
    }
    // A frame goes once what was sent before it has (nearly) left the link's queue at its rate: what
    // follows never waits behind more than one frame and a short queue – on a link that takes its
    // frames a while (on a faster one the window and the pacing do: its rate is not known so well).
    if (this.framesTake && rate > 0 && this.lastDep - now > FLOW_QUEUE_MS) return false;
    if (rate > 0) {
      const gain = this.startup ? 2 : 1.25;
      this.tokens = Math.min(this.tokens + (now - this.tokensAt) * rate * gain, Math.max(2 * bytes, this.burst, rate * PACING_BURST_MS));
      this.tokensAt = now;
    }
    if (this.frames === 0 || ((rate === 0 || this.tokens >= bytes) && this.inflight + bytes <= this.window())) {
      if (rate > 0) this.tokens -= bytes;
      return true;
    }
    this.limitedInRound = true;
    this.limitedInWindow = true;
    return false;
  }
}
