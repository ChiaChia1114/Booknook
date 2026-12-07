/**
 * The public drone safety map (`GET /api/v2/public/safety-map`, no login): the approved public
 * reservations in effect at some time of a window – of an area when asked – found in the R*Tree of
 * them (`public_reservations`, migration 28: the box of each one's volume and the hours of its
 * window), at most `MAP_MAX_RESERVATIONS` of `MAP_MAX_POINTS` points in all; more: `truncated` (a
 * smaller area or a shorter window shows them all). What an answer reads and writes is bounded by
 * what it shows, however many reservations there are – the anonymous asking for it costs the server
 * little. An answer asked for again before what the map shows changes (the count of
 * `change_counters`, kept by triggers) is the one made before: a few are kept, and one being made
 * is waited for, not made again.
 */
import type { PublicSafetyMapDto } from '@athena-sky/shared';
import type { Db } from '../db/database';
import { badRequest } from '../lib/errors';
import { piecesOf, ROW_PIECE_CHARS } from '../lib/json-parts';
import { runSliced, type Steps } from '../lib/slice';
import { publicReservationDto } from './airspace-service';
import { boxLonRanges } from './auth-box';

/** Reservations an answer shows at most. */
export const MAP_MAX_RESERVATIONS = 500;
/** Points of their volumes (a corridor's line; a cylinder: 1) an answer shows at most (a corridor has 5000 at most). */
export const MAP_MAX_POINTS = 50_000;
/** Characters of their volumes' JSON an answer writes at most (50 000 points take 3 MB at most: this holds for any). */
export const MAP_MAX_CHARS = 4_000_000;
/** Answers kept at most – and their characters in all. */
const KEPT_ANSWERS = 32;
const KEPT_CHARS = 16 * 1024 * 1024;
/** Characters of a part of an answer (written a part at a time). */
const PART_CHARS = 65_536;

/**
 * An area of the map: the latitudes from `south` to `north`, and the longitudes of one range – two
 * across the antimeridian – or every one (`lons` null). `bbox`: as it was asked for (west, south,
 * east, north – the numbers as written), and so answered.
 */
export interface MapArea {
  bbox: [number, number, number, number];
  south: number;
  north: number;
  lons: [number, number][] | null;
}

const NUMBER = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*$/i;

/** Longitudes farther round the world than this (some 2,800 turns) are not a map's: refused. */
export const MAP_MAX_LON = 1_000_000;

/** A longitude from -180 (included) to 180, whole turns taken off – exactly (`%` is). */
function wrapLon(lon: number): number {
  const r = lon % 360;
  return r >= 180 ? r - 360 : r < -180 ? r + 360 : r;
}

/**
 * The area of `bbox` – west,south,east,north in degrees (as GeoJSON writes a box) – or none (every
 * reservation). Longitudes may lie beyond ±180 (a map panned around the world – up to
 * `MAP_MAX_LON`); a west beyond its east is a box across the antimeridian; one spanning 360° or
 * more is every longitude.
 */
export function parseMapArea(v: string | undefined): MapArea | null {
  if (v === undefined || v === '') return null;
  const nums = v.split(',').map((p) => (NUMBER.test(p) ? Number(p) : NaN));
  if (nums.length !== 4 || !nums.every(Number.isFinite)) throw badRequest('bbox must be west,south,east,north – four numbers (degrees)');
  const [west, south, east, north] = nums as [number, number, number, number];
  if (!(south >= -90 && north <= 90 && south <= north)) throw badRequest('bbox: south and north must be latitudes from -90 to 90, south not north of north');
  if (!(Math.abs(west) <= MAP_MAX_LON && Math.abs(east) <= MAP_MAX_LON)) throw badRequest(`bbox: west and east must be longitudes within ±${MAP_MAX_LON} degrees`);
  const bbox: MapArea['bbox'] = [west, south, east, north];
  const span = east >= west ? east - west : east - west + 360;
  if (span >= 360) return { bbox, south, north, lons: null };
  const w = wrapLon(west);
  const e = wrapLon(east) + (wrapLon(east) < w ? 360 : 0);
  return { bbox, south, north, lons: e <= 180 ? [[w, e]] : [[w, 180], [-180, e - 360]] };
}

interface Found {
  id: number;
  start_at: string;
  end_at: string;
  points: number;
  chars: number;
}

interface Answer {
  parts: string[];
  chars: number;
}

const HOUR_MS = 3_600_000;

interface PublicRow {
  reference: string;
  valid: number;
  geometry: string;
  max_alt_m: number;
  start_at: string;
  end_at: string;
  org_name: string;
}

/**
 * A reservation's JSON as `publicReservationDto` makes it – its volume as stored (JSON written by
 * `JSON.stringify`, checked: valid JSON, else as the DTO reads one that is not), not read and
 * written again: a long corridor costs no more than copying it.
 */
export function publicReservationJson(r: PublicRow): string {
  const geometry = r.valid === 1 ? r.geometry : JSON.stringify(publicReservationDto({ ...r, geometry: null }).geometry);
  return `{"reference":${JSON.stringify(r.reference)},"operator":${JSON.stringify(r.org_name)},"geometry":${geometry},"maxAltM":${JSON.stringify(r.max_alt_m)},"startAt":${JSON.stringify(r.start_at)},"endAt":${JSON.stringify(r.end_at)}}`;
}

export class PublicMap {
  private kept = new Map<string, Answer>();
  private keptChars = 0;
  /** The count of changes the kept answers were made at. */
  private keptAt = -1;
  private making = new Map<string, Promise<Answer>>();

  constructor(private readonly db: Db) {}

  /** The answer for [from, to] (ISO times as `toISOString()` writes them) and `area`, as JSON text in parts. */
  async answer(from: string, to: string, area: MapArea | null): Promise<string[]> {
    const changes = this.db.get<{ n: number }>("SELECT n FROM change_counters WHERE name = 'public_reservations'")?.n ?? 0;
    if (changes !== this.keptAt) {
      // What the map shows changed: what was kept is out of date.
      this.kept.clear();
      this.keptChars = 0;
      this.keptAt = changes;
    }
    const key = `${changes}|${from}|${to}|${area ? area.bbox.join(',') : '*'}`;
    const hit = this.kept.get(key);
    if (hit) {
      this.kept.delete(key);
      this.kept.set(key, hit);
      return hit.parts;
    }
    let made = this.making.get(key);
    if (!made) {
      made = runSliced(this.steps(from, to, area)).finally(() => this.making.delete(key));
      this.making.set(key, made);
      void made.then(
        (a) => this.keep(key, changes, a),
        () => undefined,
      );
    }
    return (await made).parts;
  }

  private keep(key: string, changes: number, a: Answer): void {
    if (changes !== this.keptAt || this.kept.has(key) || a.chars > KEPT_CHARS / 4) return;
    this.kept.set(key, a);
    this.keptChars += a.chars;
    for (const [k, v] of this.kept) {
      if (this.kept.size <= KEPT_ANSWERS && this.keptChars <= KEPT_CHARS) break;
      this.kept.delete(k);
      this.keptChars -= v.chars;
    }
  }

  /** The reservations found: at most `MAP_MAX_RESERVATIONS` + 1 – one more tells there are more. */
  private found(from: string, to: string, area: MapArea | null): Found[] {
    // The hours a little wider (the R*Tree's are rounded outward; its start and end, kept as they
    // are, decide): none missed for a rounding of the hours.
    const fromH = Date.parse(from) / HOUR_MS - 0.01;
    const toH = Date.parse(to) / HOUR_MS + 0.01;
    const out = new Map<number, Found>();
    for (const lons of area?.lons ? boxLonRanges(area.lons) : [null]) {
      const limit = MAP_MAX_RESERVATIONS + 1 + out.size;
      const rows = this.db.all<Found>(
        `SELECT id, start_at, end_at, points, chars FROM public_reservations
          WHERE max_h >= ? AND min_h <= ?${area ? ' AND max_lat >= ? AND min_lat <= ?' : ''}${lons ? ' AND max_lon >= ? AND min_lon <= ?' : ''}
            AND end_at >= ? AND start_at <= ? LIMIT ${limit}`,
        fromH,
        toH,
        ...(area ? [area.south, area.north] : []),
        ...(lons ?? []),
        from,
        to,
      );
      for (const r of rows) if (out.size <= MAP_MAX_RESERVATIONS) out.set(r.id, r);
    }
    return [...out.values()];
  }

  private *steps(from: string, to: string, area: MapArea | null): Steps<Answer> {
    const found = this.found(from, to, area);
    // Those shown: as many as fit, in the order found.
    const shown: Found[] = [];
    let points = 0;
    let volumeChars = 0;
    let truncated = false;
    for (const f of found) {
      if (shown.length === MAP_MAX_RESERVATIONS || (shown.length > 0 && (points + f.points > MAP_MAX_POINTS || volumeChars + f.chars > MAP_MAX_CHARS))) {
        truncated = true;
        break;
      }
      shown.push(f);
      points += f.points;
      volumeChars += f.chars;
    }
    shown.sort((a, b) => (a.start_at < b.start_at ? -1 : a.start_at > b.start_at ? 1 : a.end_at < b.end_at ? -1 : a.end_at > b.end_at ? 1 : a.id - b.id));
    yield;
    const head: Omit<PublicSafetyMapDto, 'reservations'> = { from, to, bbox: area?.bbox ?? null, truncated };
    const parts: string[] = [];
    let part = `${JSON.stringify(head).slice(0, -1)},"reservations":[`;
    let chars = 0;
    let first = true;
    // Each as it still is: approved, public, in effect then, in the area (a rowid taken by another meanwhile: only if that one is too).
    const lons = area?.lons ? boxLonRanges(area.lons) : null;
    const where = [
      "a.rowid = ? AND a.status = 'approved' AND a.is_public = 1 AND a.end_at >= ? AND a.start_at <= ?",
      ...(area ? ['COALESCE(a.max_lat, 90) >= ? AND COALESCE(a.min_lat, -90) <= ?'] : []),
      ...(lons ? [`(${lons.map(() => '(COALESCE(a.max_lon, 180) >= ? AND COALESCE(a.min_lon, -180) <= ?)').join(' OR ')})`] : []),
    ].join(' AND ');
    const args = [from, to, ...(area ? [area.south, area.north] : []), ...(lons?.flat() ?? [])];
    for (const f of shown) {
      const r = this.db.get<PublicRow>(
        `SELECT a.reference, json_valid(a.geometry) AS valid, a.geometry, a.max_alt_m, a.start_at, a.end_at, o.name AS org_name
           FROM authorizations a JOIN organisations o ON o.id = a.org_id WHERE ${where}`,
        f.id,
        ...args,
      );
      if (r) {
        const json = (first ? '' : ',') + publicReservationJson(r);
        first = false;
        const long = json.length > ROW_PIECE_CHARS;
        if (part && (long || part.length + json.length > PART_CHARS)) {
          parts.push(part);
          chars += part.length;
          part = '';
        }
        if (long) {
          // A long corridor: in pieces of its own (no long string kept).
          for (const piece of piecesOf(json)) {
            parts.push(piece);
            chars += piece.length;
          }
        } else part += json;
      }
      yield;
    }
    part += ']}';
    parts.push(part);
    chars += part.length;
    return { parts, chars };
  }
}
