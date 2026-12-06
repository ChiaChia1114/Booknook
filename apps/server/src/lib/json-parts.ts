/**
 * Long JSON answers written a few hundred array items at a time, each part in a turn of its own
 * (see `runSliced`): a long answer – a flight's samples, a heatmap, a report – is neither written
 * in one go nor joined into one string while the live connections wait.
 */
import { Readable } from 'node:stream';
import type { FastifyReply } from 'fastify';
import { SLICE_MS, isSteps, runSliced, type Steps } from './slice';
import { ownerOfWork, turns } from './turns';

/** Array items written per part – fewer once a part is this long (characters): large items (a mission's plan) one or a few at a time. */
const ITEMS_PER_PART = 256;
const PART_CHARS = 65_536;
/**
 * The longest piece of a long row (characters): shorter than V8's large objects (strings of more
 * than ~128 KB are freed only by a full collection – a list of hundreds of megabytes of them made
 * long pauses); written as it is, it is gone at the next minor collection.
 */
export const ROW_PIECE_CHARS = 32_768;

/**
 * `text` in pieces of `max` characters at most (UTF-16 code units) – never between the two halves
 * of a character beyond the 16-bit range (a surrogate pair: each piece is written – encoded – by
 * itself, a half alone would be written as U+FFFD).
 */
export function piecesOf(text: string, max = ROW_PIECE_CHARS): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + max, text.length);
    const last = text.charCodeAt(end - 1);
    // Not after a first half: it goes with its second half (a piece of only that half: both).
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end += end - at > 1 ? -1 : 1;
    out.push(text.slice(at, end));
    at = end;
  }
  return out;
}
/** Answers up to this size (bytes) are sent as one string (with their length). */
const JOINED_BYTES = 262_144;

/**
 * The JSON text of `value` in parts – as `JSON.stringify(value)` would write it, the items of its
 * arrays (the value's own, or its top-level properties') a few hundred at a time.
 */
export function* jsonPartsSteps(value: unknown): Steps<string[]> {
  const parts: string[] = [];
  function* array(items: readonly unknown[]): Steps<void> {
    parts.push('[');
    let chunk: string[] = [];
    let chars = 0;
    for (let i = 0; i < items.length; i++) {
      const text = JSON.stringify(items[i]) ?? 'null';
      chunk.push(text);
      chars += text.length;
      if (chunk.length >= ITEMS_PER_PART || chars >= PART_CHARS) {
        parts.push((i + 1 > chunk.length ? ',' : '') + chunk.join(','));
        chunk = [];
        chars = 0;
        yield;
      }
    }
    if (chunk.length) parts.push((items.length > chunk.length ? ',' : '') + chunk.join(','));
    parts.push(']');
  }
  const plain = value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON !== 'function';
  if (Array.isArray(value)) yield* array(value);
  else if (plain) {
    parts.push('{');
    let first = true;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      parts.push(`${first ? '' : ','}${JSON.stringify(k)}:`);
      first = false;
      if (Array.isArray(v) && v.length > 1) yield* array(v);
      else parts.push(JSON.stringify(v));
    }
    parts.push('}');
  } else parts.push(JSON.stringify(value) ?? 'null');
  return parts;
}

/** Lists longer than this (items) are written in parts – a value's own, or one of its properties'. */
const LONG_LIST = 64;

/** Whether `value` has a list long enough to be written in parts (see `jsonPartsSteps`). */
export function hasLongList(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > LONG_LIST;
  if (value === null || typeof value !== 'object' || Buffer.isBuffer(value) || typeof (value as { pipe?: unknown }).pipe === 'function') return false;
  for (const v of Object.values(value as Record<string, unknown>)) if (Array.isArray(v) && v.length > LONG_LIST) return true;
  return false;
}

/**
 * The parts as an answer's body: one string when short, else a stream of them – not joined in one
 * go, and written about `JOINED_BYTES` a turn of the owner's (see turns.ts): to a fast reader the
 * stream would otherwise be written whole in one stretch of the event loop.
 */
export function partsBody(parts: string[], owner: string = ownerOfWork()): string | Readable {
  let bytes = 0;
  for (const p of parts) bytes += p.length;
  if (bytes <= JOINED_BYTES) return parts.join('');
  async function* body(): AsyncGenerator<string> {
    let sent = 0;
    for (const p of parts) {
      if (sent >= JOINED_BYTES) {
        await turns.next(owner);
        sent = 0;
      }
      yield p;
      sent += p.length;
    }
  }
  return Readable.from(body());
}

/** Sends `value` as JSON written in parts (see `jsonPartsSteps`): a long answer as a stream. */
export async function sendJsonInParts(reply: FastifyReply, value: unknown): Promise<FastifyReply> {
  const parts = await runSliced(jsonPartsSteps(value));
  reply.type('application/json; charset=utf-8');
  return reply.send(partsBody(parts));
}

/**
 * The pages of the indexes of `n` keys read beforehand (for `rowsInParts`): a list written in the
 * order its keys had when it was asked for – a row changed meanwhile (moved in that order) is written
 * once, where it was, never skipped nor twice.
 */
export function indexPages(n: number, pageSize: number): (after: number | null) => number[] {
  return (after) => {
    const from = after === null ? 0 : after + 1;
    return Array.from({ length: Math.max(0, Math.min(pageSize, n - from)) }, (_, i) => from + i);
  };
}

/**
 * A JSON array of rows read one by one: `keys(after)` gives the next page of rows' keys in order
 * (read without their large columns; fewer than `pageSize` – or none – at the end), `row(key)`
 * the row's JSON (null: gone meanwhile) – a long one as pieces (`ROW_PIECE_CHARS` at most each),
 * written one after the other: never one long string. Written as it goes, each part in a turn of
 * the owner's own (see turns.ts) and only as fast as the answer is taken: many large rows never
 * hold up the server. A turn begins no row it would likely end beyond `SLICE_MS` (by what the
 * latest rows took), nor one more once it wrote `PART_CHARS`: a long row (a mission's plan) is a
 * turn of its own, not one more at the end of a turn. A row made in steps (`row` gives steps – a
 * drone of a long history adding up its flights) is made a slice at a time, its slices in turns of
 * their own.
 * `before` / `after` wrap the array (an object around it); `separator` goes between rows (a comma:
 * a JSON array; none for lines that end themselves – CSV).
 */
export function rowsInParts<K>(
  owner: string,
  keys: (after: K | null) => K[],
  row: (key: K) => string | readonly string[] | null | Steps<string | readonly string[] | null>,
  pageSize: number,
  wrap: { before: string; after: string; separator?: string } = { before: '[', after: ']' },
): Readable {
  const separator = wrap.separator ?? ',';
  async function* body(): AsyncGenerator<string> {
    yield wrap.before;
    let first = true;
    let last: K | null = null;
    /** About what a row takes (ms): the latest rows', the longer ones weighing more. */
    let rowMs = 0;
    for (;;) {
      await turns.next(owner);
      const page = keys(last);
      let start = performance.now();
      let rows = 0;
      let text = '';
      /** Written in this turn (characters). */
      let written = 0;
      for (const key of page) {
        // A turn's part ends once it would likely last beyond SLICE_MS – or is long already (large
        // rows, a mission's plan, are written one or a few at a time, not megabytes at once).
        if (rows > 0 && (performance.now() - start + rowMs >= SLICE_MS || written >= PART_CHARS)) {
          if (text) yield text;
          text = '';
          await turns.next(owner);
          start = performance.now();
          rows = 0;
          written = 0;
        }
        let began = performance.now();
        const made = row(key);
        let json: string | readonly string[] | null;
        if (isSteps<string | readonly string[] | null>(made)) {
          // Made a slice at a time: once this turn's slice is used up, what was written goes and the
          // row goes on in a turn of its own.
          let took = 0;
          for (;;) {
            const r = made.next();
            if (r.done) {
              json = r.value;
              break;
            }
            if (performance.now() - start < SLICE_MS) continue;
            took = Math.max(took, performance.now() - began);
            if (text) yield text;
            text = '';
            await turns.next(owner);
            start = began = performance.now();
            rows = 0;
            written = 0;
          }
          // What a slice of it took, at most: a row of many slices does not keep the next rows from sharing a turn.
          rowMs = Math.max(Math.min(Math.max(took, performance.now() - began), SLICE_MS), rowMs * 0.75);
        } else {
          json = made;
          rowMs = Math.max(performance.now() - began, rowMs * 0.75);
        }
        rows++;
        if (json === null) continue;
        if (typeof json === 'string') {
          text += (first ? '' : separator) + json;
          written += json.length;
        } else {
          // Its pieces as they are (each short: no long string made of them).
          text += first ? '' : separator;
          if (text) yield text;
          text = '';
          for (const piece of json) {
            yield piece;
            written += piece.length;
          }
        }
        first = false;
      }
      if (text) yield text;
      if (page.length < pageSize) break;
      last = page[page.length - 1]!;
    }
    yield wrap.after;
  }
  return Readable.from(body());
}
