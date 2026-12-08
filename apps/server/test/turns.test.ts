/**
 * The cloud's work in turns of the event loop (lib/turns.ts): one turn at a time, the loop's other
 * work (the live connections) between any two; members in turn; the loop busy half the time at
 * most while work waits (what it was busy beyond that owed for a second at most); at most two long
 * computations of one member at once.
 */
import { describe, expect, it } from 'vitest';
import { FairLock, JOBS_PER_OWNER, JOBS_WAITING_PER_MEMBER, JobSlots, Turns, jobSlots, workOwner } from '../src/lib/turns';
import { runAtOnce, runSliced, type Steps } from '../src/lib/slice';
import { ROW_PIECE_CHARS, hasLongList, jsonPartsSteps, partsBody, piecesOf, rowsInParts } from '../src/lib/json-parts';

const busy = (ms: number) => {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // Work.
  }
};

describe('turns of the event loop', () => {
  it('one turn at a time, a turn of the loop apart: what else the loop has to do is done between two', async () => {
    const turns = new Turns();
    const order: string[] = [];
    const jobs = ['first', 'second', 'third'].map(async (name) => {
      await turns.next('member-a');
      order.push(name);
    });
    // Something the loop has to do meanwhile (a live connection's message).
    setImmediate(() => order.push('live'));
    await Promise.all(jobs);
    // In the order asked for, the live message before the second (also before the first, when the
    // loop rests first – a loaded machine makes even setting this up count as busy).
    expect(order.filter((x) => x !== 'live')).toEqual(['first', 'second', 'third']);
    expect(order.indexOf('live')).toBeLessThan(order.indexOf('second'));
  });

  it('members in turn: one member\'s many requests do not hold up another\'s', async () => {
    const turns = new Turns();
    const order: string[] = [];
    const ask = async (who: string, name: string) => {
      await turns.next(who);
      order.push(name);
    };
    await Promise.all([ask('a', 'a1'), ask('a', 'a2'), ask('a', 'a3'), ask('a', 'a4'), ask('b', 'b1'), ask('c', 'c1')]);
    expect(order).toEqual(['a1', 'b1', 'c1', 'a2', 'a3', 'a4']);
  });

  it('while work waits, the loop is busy half the time at most', async () => {
    const turns = new Turns();
    const start = performance.now();
    let worked = 0;
    await Promise.all(
      Array.from({ length: 30 }, async () => {
        await turns.next('flooding member');
        const t = performance.now();
        busy(4);
        worked += performance.now() - t;
      }),
    );
    const took = performance.now() - start;
    expect(worked).toBeGreaterThanOrEqual(110);
    // Rests between the turns (the live connections have the loop meanwhile).
    expect(took).toBeGreaterThan(1.7 * worked);
  });

  it('a long stretch the loop was kept busy outside the turns holds the work up about a second at most – then work goes on at its share', async () => {
    const turns = new Turns();
    await turns.next('member');
    // Four seconds busy outside any turn (a burst of the live connections' messages, say): owed
    // without a limit, it would hold the next 40 turns up two seconds (50 ms rests).
    busy(4000);
    const start = performance.now();
    for (let i = 0; i < 40; i++) await turns.next('member');
    const took = performance.now() - start;
    // About ten rests of 50 ms (each paying 100 ms of the second owed: itself and the idle time).
    expect(took).toBeGreaterThan(400);
    expect(took).toBeLessThan(1400);
  });

  it('a long computation runs in slices, each a turn of its own; at most two of one member at once', async () => {
    let running = 0;
    let most = 0;
    const steps = function* (): Steps<number> {
      running++;
      most = Math.max(most, running);
      for (let i = 0; i < 6; i++) {
        busy(3);
        yield;
      }
      running--;
      return 1;
    };
    const order: string[] = [];
    const other = workOwner.run('user:other', async () => {
      await runSliced(steps());
      order.push('other');
    });
    const own = workOwner.run('user:busy', () =>
      Promise.all(
        Array.from({ length: 5 }, async () => {
          await runSliced(steps());
          order.push('busy');
        }),
      ),
    );
    await Promise.all([own, other]);
    // The busy member's five went two at a time; the other's alongside – not after them.
    expect(JOBS_PER_OWNER).toBe(2);
    expect(most).toBeLessThanOrEqual(JOBS_PER_OWNER + 1);
    expect(order.indexOf('other')).toBeLessThan(2);
    // Slots given back: a new computation of the busy member starts at once.
    const release = await jobSlots.take('user:busy');
    release();
  });
});

describe('long answers written in parts (lib/json-parts.ts)', () => {
  const written = (value: unknown) => runAtOnce(jsonPartsSteps(value));
  it('the parts make up exactly what JSON.stringify writes', () => {
    const sample = (i: number) => ({ t: i * 100, lat: 25 + i * 1e-6, alt: i % 7 === 0 ? null : i / 3, name: `p"${i}\u2028`, skip: undefined, f: () => 1, tags: i % 3 ? [] : ['a', i] });
    const values: unknown[] = [
      [],
      [1],
      Array.from({ length: 1000 }, (_, i) => sample(i)),
      { samples: Array.from({ length: 700 }, (_, i) => sample(i)), one: [sample(1)], none: [], at: new Date(0), gone: undefined, n: 3, text: 'x' },
      // Items each longer than a part: one at a time.
      Array.from({ length: 5 }, (_, i) => ({ i, plan: 'w'.repeat(100_000) })),
      { rooms: Array.from({ length: 300 }, (_, i) => [i, i * 2, [i]]) },
      new Date(5),
      { toJSON: () => ({ replaced: [1, 2, 3] }) },
      null,
      'text',
      42,
      [undefined, () => 1, Symbol('s'), NaN, Infinity],
    ];
    for (const v of values) expect(written(v).join('')).toBe(JSON.stringify(v));
  });

  it('a few hundred items, or about 64 K characters, per part', () => {
    const many = written(Array.from({ length: 2000 }, (_, i) => ({ i })));
    expect(many.length).toBeGreaterThan(8);
    for (const p of many) expect(p.split('{').length - 1).toBeLessThanOrEqual(256);
    const large = written(Array.from({ length: 40 }, (_, i) => ({ i, plan: 'w'.repeat(10_000) })));
    for (const p of large) expect(p.length).toBeLessThan(65_536 + 10_100);
    expect(large.length).toBeGreaterThan(5);
  });

  it('rows read one by one – a long one as pieces written as they are: the same JSON, never one long string', async () => {
    const long = 'x'.repeat(ROW_PIECE_CHARS - 2);
    const rows: (string | string[] | null)[] = ['{"a":1}', ['{"b":', `"${long}"`, ',"c":[1,2]}'], null, ['{"d":', '"é✈\u{1F681}"', '}'], '{"e":2}', ['{"f":', '3}']];
    const written: string[] = [];
    for await (const part of rowsInParts<number>('reader', (after) => (after === null ? rows.map((_, i) => i) : []), (i) => rows[i]!, 100)) written.push(String(part));
    expect(JSON.parse(written.join(''))).toEqual([{ a: 1 }, { b: long, c: [1, 2] }, { d: 'é✈\u{1F681}' }, { e: 2 }, { f: 3 }]);
    expect(Math.max(...written.map((p) => p.length))).toBe(ROW_PIECE_CHARS);
    // The first row a long one; none at all.
    const one: string[] = [];
    for await (const part of rowsInParts<number>('reader', (after) => (after === null ? [0] : []), () => ['{"g":', '[]}'], 10)) one.push(String(part));
    expect(JSON.parse(one.join(''))).toEqual([{ g: [] }]);
    const none: string[] = [];
    for await (const part of rowsInParts<number>('reader', () => [], () => null, 10)) none.push(String(part));
    expect(JSON.parse(none.join(''))).toEqual([]);
  });

  it('a long text in pieces: never cut between the two halves of a character', () => {
    // Every place a character beyond the 16-bit range can take at a piece's end.
    for (let shift = 0; shift < 4; shift++) {
      const text = `${'a'.repeat(5 + shift)}\u{1F681}b\u{1F681}\u{1F681}${'c'.repeat(7)}é`;
      for (const max of [1, 2, 3, 4, 5, 6, 7, 8]) {
        const pieces = piecesOf(text, max);
        expect(pieces.join('')).toBe(text);
        for (const p of pieces) {
          expect(p.length).toBeGreaterThan(0);
          expect(p.length).toBeLessThanOrEqual(Math.max(max, 2));
          // Written by itself: the same characters (no half of a pair at either end).
          expect(Buffer.from(p, 'utf8').toString('utf8')).toBe(p);
        }
      }
    }
    const long = `${'x'.repeat(ROW_PIECE_CHARS - 1)}\u{1F681}y`;
    expect(piecesOf(long).map((p) => p.length)).toEqual([ROW_PIECE_CHARS - 1, 3]);
    expect(piecesOf('')).toEqual([]);
  });

  it('long lists, and only those, are written in parts; a long answer is sent as a stream', () => {
    expect(hasLongList(Array.from({ length: 65 }, () => 0))).toBe(true);
    expect(hasLongList(Array.from({ length: 64 }, () => 0))).toBe(false);
    expect(hasLongList({ items: Array.from({ length: 65 }, () => 0) })).toBe(true);
    expect(hasLongList({ a: 1, b: [1, 2] })).toBe(false);
    expect(hasLongList('x'.repeat(10_000))).toBe(false);
    expect(hasLongList(Buffer.alloc(100))).toBe(false);
    expect(typeof partsBody(['[', '1', ']'])).toBe('string');
    expect(typeof partsBody(['[', 'x'.repeat(300_000), ']'])).not.toBe('string');
  });
});

describe('decisions one at a time (FairLock)', () => {
  it('held by one at a time; owners in turn – one owner\'s many never keep another\'s waiting behind all of them', async () => {
    const lock = new FairLock();
    const order: string[] = [];
    let holding = 0;
    let most = 0;
    const job = async (owner: string, name: string) => {
      const release = await lock.acquire(owner);
      holding++;
      most = Math.max(most, holding);
      order.push(name);
      await new Promise((r) => setTimeout(r, 2));
      holding--;
      release();
      release();
    };
    await Promise.all([job('a', 'a1'), job('a', 'a2'), job('a', 'a3'), job('a', 'a4'), job('b', 'b1'), job('b', 'b2')]);
    expect(most).toBe(1);
    expect(order).toEqual(['a1', 'a2', 'b1', 'a3', 'b2', 'a4']);
  });
});

describe('what may wait (JobSlots, FairLock)', () => {
  const settle = () => new Promise((r) => setImmediate(r));
  it("a member's computations: two at a time, eight more waiting – more are refused at once (429); everyone's together, 503 beyond; the cloud's own always wait", async () => {
    expect(JOBS_WAITING_PER_MEMBER).toBe(8);
    const slots = new JobSlots(8, 12);
    const running = [await slots.take('user:a'), await slots.take('user:a')];
    const waiting = Array.from({ length: 8 }, () => slots.take('user:a'));
    await settle();
    expect(slots.waitingOf('user:a')).toBe(8);
    await expect(slots.take('user:a')).rejects.toMatchObject({ status: 429, message: 'Your earlier requests are still being worked on – try again once they are done' });
    // Another member: two running, four waiting – then everyone's waiting are twelve: 503.
    const others = [await slots.take('ip:10.0.0.9'), await slots.take('ip:10.0.0.9')];
    const theirs = Array.from({ length: 4 }, () => slots.take('ip:10.0.0.9'));
    await settle();
    await expect(slots.take('user:b').then(() => slots.take('user:b')).then(() => slots.take('user:b'))).rejects.toMatchObject({ status: 503 });
    // The cloud's own work is never refused.
    const cloud = [await slots.take('cloud'), await slots.take('cloud')];
    const cloudWaiting = Array.from({ length: 20 }, () => slots.take('cloud'));
    await settle();
    expect(slots.waitingOf('cloud')).toBe(20);
    // As slots are given back, those waiting go on (and room is made for more).
    running.forEach((r) => r());
    await settle();
    expect(slots.waitingOf('user:a')).toBe(6);
    const more = slots.take('user:a');
    await settle();
    expect(slots.waitingOf('user:a')).toBe(7);
    const done = (list: Promise<() => void>[]) => Promise.all(list.map((p) => p.then((release) => release())));
    others.forEach((r) => r());
    cloud.forEach((r) => r());
    await Promise.all([done([...waiting, more]), done(theirs), done(cloudWaiting)]);
    expect(slots.waitingOf('user:a') + slots.waitingOf('ip:10.0.0.9') + slots.waitingOf('cloud')).toBe(0);
  });

  it('decisions waiting for the lock: eight of a member at most (429); the cloud\'s always wait', async () => {
    const lock = new FairLock(8, 100);
    const held = await lock.acquire('user:a');
    const waiting = Array.from({ length: 8 }, () => lock.acquire('user:a'));
    await expect(lock.acquire('user:a')).rejects.toMatchObject({ status: 429 });
    const cloud = Array.from({ length: 12 }, () => lock.acquire('cloud'));
    held();
    // Each given back as soon as it is held: every one of them gets it.
    await Promise.all([...waiting, ...cloud].map((p) => p.then((release) => release())));
  });
});
