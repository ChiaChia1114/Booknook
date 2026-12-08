/**
 * Helpers of the web application: where signing in leads, names on map tags, loading the new
 * version of the application after a server update, and what the pages ask for while signing out.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, sessionStarted, signOut } from '../src/api/client';
import { orgSwitchTarget, safeNext } from '../src/lib/navigation';
import { tagName } from '../src/lib/labels';
import { isChunkLoadError, reloadForUpdate } from '../src/lib/update';
import { calendarBounds, customProblem, daysIncluded, periodProblem, plausibleDay, shiftDay } from '../src/lib/period';
import { requestOutcome } from '../src/lib/authorization';
import { liveCounts } from '../src/lib/live-counts';
import { canLeaveOut, commandQuestion, inSwarmOperation, leftOut, swarmLeaveText } from '../src/lib/swarm-member';
import { CIRCLE_AS_POINTS_LAT, MAP_MAX_LAT, areaAround, bboxParam, beyondMap, capOutline, fitAcross, holds, lonCopies, worldCopies, type MapBounds } from '../src/lib/map-area';
import type { AuthorizationDto } from '@athena-sky/shared';
import { circlePolygon } from '@athena-sky/shared';
import { VISIBLE_NAME_PATTERN, cleanName, hasVisibleText, invisibleCodePoints } from '@athena-sky/shared';

describe('after signing in', () => {
  it('goes to a page of the application only', () => {
    expect(safeNext('/fleet/2f0d6c1e?tab=flights')).toBe('/fleet/2f0d6c1e?tab=flights');
    expect(safeNext('/missions/abc')).toBe('/missions/abc');
    for (const bad of [null, '', 'https://evil.example/x', '//evil.example/x', '/\\evil.example', '/\\/evil.example', 'javascript:alert(1)', '/ok\nSet-Cookie: x', 'fleet']) {
      expect(safeNext(bad), String(bad)).toBe('/');
    }
  });
});

describe('choosing another organisation', () => {
  it('keeps the page but nothing its address selects in the previous one; Settings keeps its tab', () => {
    expect(orgSwitchTarget('/flights', '?drone=2f0d6c1e&period=all')).toBe('/flights');
    expect(orgSwitchTarget('/locations', '?drone=2f0d6c1e')).toBe('/locations');
    expect(orgSwitchTarget('/maintenance', '?drone=2f0d6c1e')).toBe('/maintenance');
    expect(orgSwitchTarget('/live', '?drone=2f0d6c1e&panel=swarm')).toBe('/live');
    expect(orgSwitchTarget('/', '')).toBe('/');
    expect(orgSwitchTarget('/settings', '?tab=audit')).toBe('/settings?tab=audit');
    expect(orgSwitchTarget('/settings', '?tab=a%26b&x=1')).toBe('/settings?tab=a%26b');
    expect(orgSwitchTarget('/settings', '')).toBe('/settings');
  });
  it("leaves a page of one of the previous organisation's items for the list of its section", () => {
    expect(orgSwitchTarget('/fleet/2f0d6c1e', '')).toBe('/fleet');
    expect(orgSwitchTarget('/flights/2f0d6c1e/', '')).toBe('/flights');
    expect(orgSwitchTarget('/missions/2f0d6c1e', '?x=1')).toBe('/missions');
    expect(orgSwitchTarget('/fleet', '')).toBe('/fleet');
  });
});

describe('map tags', () => {
  it('shorten long names with an ellipsis and keep short ones', () => {
    expect(tagName('Falcon-1')).toBe('Falcon-1');
    expect(tagName('12345678901234567890')).toBe('12345678901234567890');
    const long = tagName('R12 Extremely Long Drone Name For Layout Testing');
    expect(long).toBe('R12 Extremely Long…');
    expect(Array.from(long).length).toBeLessThanOrEqual(20);
    // Characters outside the basic plane are not cut in half.
    expect(tagName('無人機'.repeat(10))).toBe(`${'無人機'.repeat(6)}無…`);
    expect(tagName('🚁'.repeat(30)).endsWith('🚁…')).toBe(true);
  });
});

describe('after a server update', () => {
  const g = globalThis as unknown as { sessionStorage?: unknown; window?: unknown };
  afterEach(() => {
    delete g.sessionStorage;
    delete g.window;
  });

  it('recognises bundles of the previous version that are gone', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: http://h/assets/MissionPlanner-4cOQnR2F.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('error loading dynamically imported module'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/index-X.css'))).toBe(true);
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'name')"))).toBe(false);
  });

  it('reloads the page once – not again and again when that did not help', () => {
    const store = new Map<string, string>();
    let reloads = 0;
    g.sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    g.window = { location: { reload: () => reloads++ } };
    expect(reloadForUpdate()).toBe(true);
    expect(reloads).toBe(1);
    expect(reloadForUpdate()).toBe(false);
    expect(reloads).toBe(1);
    // Later (a next update): once more.
    store.set('athena.reloadedForUpdate', String(Date.now() - 60_000));
    expect(reloadForUpdate()).toBe(true);
    expect(reloads).toBe(2);
    // Without storage the page cannot tell, and does not reload.
    g.sessionStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
    };
    expect(reloadForUpdate()).toBe(false);
    expect(reloads).toBe(2);
  });
});

describe('names in forms', () => {
  it('need a character that shows – as browsers check the pattern of name inputs (v flag)', () => {
    const re = new RegExp(`^(?:${VISIBLE_NAME_PATTERN})$`, 'v');
    for (const ok of ['Falcon', '無人機 1', 'a\u200Bb', '🚁', ' x ']) {
      expect(re.test(ok), JSON.stringify(ok)).toBe(true);
      expect(hasVisibleText(ok), JSON.stringify(ok)).toBe(true);
    }
    for (const bad of ['', ' ', '\u200B', '\u200B\u200C\u200D', '\uFEFF', '\u3164', '\u2800', '\u00A0\u00AD', '\uFE0F', '\u{E0101}\u{E0102}', '\u{E0041}\u{E007F}', '\u{1D173}']) {
      expect(re.test(bad), JSON.stringify(bad)).toBe(false);
      expect(hasVisibleText(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(cleanName('\u200B Merlin \uFEFF')).toBe('Merlin');
    // The database is cleaned of the same characters (migration 13).
    const cps = invisibleCodePoints();
    expect(cps).toContain(0x200b);
    expect(cps).toContain(0xe0101);
    expect(cps).toContain(0xe0041);
    expect(cps.every((cp) => !hasVisibleText(String.fromCodePoint(cp)))).toBe(true);
    expect(cps).not.toContain('a'.codePointAt(0));
  });
});

describe('period filters', () => {
  it('takes only complete dates of plausible years (a year typed digit by digit passes 0002, 0020, 0202)', () => {
    for (const v of ['0002-08-26', '0020-08-26', '0202-08-26', '1969-12-31', '2101-01-01', '2024-02-30', '', '2024-8-26']) expect(plausibleDay(v), v).toBe(false);
    for (const v of ['2024-08-26', '1970-01-01', '2100-12-31', '2024-02-29']) expect(plausibleDay(v), v).toBe(true);
  });

  it('counts whole calendar days, both ends included, across daylight saving changes', () => {
    expect(daysIncluded('2026-11-25', '2026-11-25')).toBe(1);
    expect(daysIncluded('2024-01-01', '2025-12-31')).toBe(731);
    expect(daysIncluded('2026-03-01', '2026-03-31')).toBe(31);
    expect(daysIncluded('2026-11-26', '2026-11-25')).toBe(0);
    expect(shiftDay('2024-12-31', 1)).toBe('2025-01-01');
    expect(shiftDay('2026-11-25', -730)).toBe('2024-11-25');
  });

  it('names what keeps a pair of dates from being a period the page accepts', () => {
    expect(periodProblem('2026-11-26', '2026-11-25', 731)).toBe('From is after To');
    expect(periodProblem('2024-01-01', '2025-12-31', 731)).toBeNull();
    expect(periodProblem('2024-01-01', '2026-01-01', 731)).toBe('a period can be at most 731 days');
    expect(periodProblem('2016-01-01', '2026-01-01', 3660)).toBeNull();
    expect(periodProblem('2016-01-01', '2026-12-31', 3660)).toBe('a period can be at most 3,660 days');
  });

  it('says why the fields are not applied, also for years outside 1970–2100 and empty fields', () => {
    expect(customProblem('2025-06-01', '1969-01-01', 731)).toBe('To must be a date from 1970 to 2100');
    expect(customProblem('2025-06-01', '2101-01-01', 731)).toBe('To must be a date from 1970 to 2100');
    expect(customProblem('2150-12-01', '2025-06-30', 3660)).toBe('From must be a date from 1970 to 2100');
    expect(customProblem('0202-06-01', '2025-06-30', 3660)).toBe('From must be a date from 1970 to 2100');
    expect(customProblem('', '2025-06-30', 3660)).toBe('enter both dates');
    expect(customProblem('2025-06-01', '', 3660)).toBe('enter both dates');
    expect(customProblem('2025-07-01', '2025-06-30', 731)).toBe('From is after To');
    expect(customProblem('2025-06-01', '2025-06-30', 731)).toBeNull();
  });

  it('offers in the calendars only days of a period the page accepts – bounded by the period shown when the other field is unusable', () => {
    const shown = { from: '2025-06-01', to: '2025-06-30' };
    expect(calendarBounds('2025-06-01', '2025-06-30', shown, 731)).toEqual({ from: { min: '2023-07-01', max: '2025-06-30' }, to: { min: '2025-06-01', max: '2027-06-01' } });
    // To typed outside 1970–2100 (or cleared): From still offers days up to the To shown.
    expect(calendarBounds('2025-06-01', '2101-01-01', shown, 731).from).toEqual({ min: '2023-07-01', max: '2025-06-30' });
    expect(calendarBounds('', '', shown, 731)).toEqual({ from: { min: '2023-07-01', max: '2025-06-30' }, to: { min: '2025-06-01', max: '2027-06-01' } });
    // Never before 1970 or after 2100.
    expect(calendarBounds('1970-03-01', '1971-01-01', { from: '1970-03-01', to: '1971-01-01' }, 3660).from.min).toBe('1970-01-01');
    expect(calendarBounds('2099-01-01', '2099-02-01', { from: '2099-01-01', to: '2099-02-01' }, 3660).to.max).toBe('2100-12-31');
  });
});

describe('authorisation request outcome', () => {
  const base = { reference: 'ATH-1', status: 'pending', authority: 'Mock UTM', authorityState: 'submitted', authorityError: null } as unknown as AuthorizationDto;
  it('tells a request awaiting the authority from one whose submission got no answer yet', () => {
    expect(requestOutcome(base)).toEqual({ message: 'ATH-1: submitted to Mock UTM – awaiting its decision', tone: 'info' });
    expect(requestOutcome({ ...base, authorityState: 'submitting', authorityError: 'no answer in time' })).toEqual({ message: 'ATH-1: not submitted to Mock UTM yet (no answer in time) – retrying', tone: 'info' });
    expect(requestOutcome({ ...base, status: 'approved' })).toEqual({ message: 'ATH-1: approved by Mock UTM', tone: 'ok' });
    expect(requestOutcome({ ...base, status: 'rejected', authority: null })).toEqual({ message: 'ATH-1: rejected', tone: 'error' });
    expect(requestOutcome({ ...base, authority: null })).toEqual({ message: "ATH-1: pending – awaiting a mission manager's decision", tone: 'info' });
  });
});

describe('the top bar\'s count of the live drones', () => {
  it('counts a drone with no new data as such – not as flying (what it does is not known); nothing while the link is lost', () => {
    const drones = [
      { online: true, late: false, telemetry: { inAir: true } },
      { online: true, late: true, telemetry: { inAir: true } },
      { online: true, late: true, telemetry: null },
      { online: true, late: false, telemetry: { inAir: false } },
      { online: false, late: false, telemetry: { inAir: true } },
    ];
    expect(liveCounts(drones, true)).toEqual({ online: 4, flying: 1, noData: 2 });
    expect(liveCounts(drones, false)).toEqual({ online: 0, flying: 0, noData: 0 });
  });
});

describe('a command to a drone flying in a swarm operation', () => {
  it('counts a member of an operation not over yet – not one that left it or is done with it', () => {
    expect(inSwarmOperation(null)).toBe(false);
    expect(inSwarmOperation(undefined)).toBe(false);
    for (const state of ['uploaded', 'flying', 'waiting', 'paused', 'returning']) expect(inSwarmOperation({ label: 'slot 2', state })).toBe(true);
    for (const state of ['detached', 'done']) expect(inSwarmOperation({ label: 'slot 2', state })).toBe(false);
  });

  it('says first that the command takes it out of the operation and what the others then do – a photo, or a drone not in one, is sent as before', () => {
    const leave = 'Falcon-2 flies in a swarm operation. A command from here takes it out of the operation: the others no longer wait for it, and keep clear of where it may fly – they hold, or are moved up or down, where their way comes within 10 m of it.';
    expect(swarmLeaveText('Falcon-2')).toBe(leave);
    expect(swarmLeaveText('Falcon-2', 'Flying it by hand')).toBe(leave.replace('A command from here', 'Flying it by hand'));
    expect(commandQuestion('Falcon-2', 'mission_pause', true)).toBe(`${leave}\n\nSend "mission pause" to Falcon-2?`);
    expect(commandQuestion('Falcon-2', 'rtl', true, 'Return Falcon-2 home?')).toBe(`${leave}\n\nReturn Falcon-2 home?`);
    expect(commandQuestion('Falcon-2', 'camera_photo', true)).toBeNull();
    expect(commandQuestion('Falcon-2', 'camera_photo', true, 'Take a photo?')).toBe('Take a photo?');
    expect(commandQuestion('Falcon-2', 'hold', false)).toBeNull();
    expect(commandQuestion('Falcon-2', 'land', false, 'Land Falcon-2?')).toBe('Land Falcon-2?');
  });

  it('offers to leave out a member whose data link is lost while the others wait for it – not one left out already, done, or after its operation ended with none of its drones in the air', () => {
    const up = { online: true, telemetry: { inAir: true } };
    const down = { online: true, telemetry: { inAir: false } };
    const off = { online: false, telemetry: { inAir: true } };
    const lost = 'Data link lost – it is paused once it is back – until then it flies on to its next sync point and holds there';
    const member = (droneId: string, state: string, message: string | null) => ({ droneId, state, message });
    const op = (state: string) => ({ state, members: [{ droneId: 'a' }, { droneId: 'b' }, { droneId: 'c' }] });
    // Running: offline, or said to have lost its link (its connection open but silent).
    expect(canLeaveOut(op('running'), member('a', 'paused', lost), { a: up, b: up, c: up })).toBe(true);
    expect(canLeaveOut(op('running'), member('a', 'flying', null), { a: off, b: up, c: up })).toBe(true);
    expect(canLeaveOut(op('running'), member('a', 'flying', null), { a: up, b: up, c: up })).toBe(false);
    // One that left the operation, offline: the others keep clear of it – not by its old message.
    expect(canLeaveOut(op('paused'), member('a', 'detached', 'Held by Ada Pilot'), { a: off, b: up, c: up })).toBe(true);
    expect(canLeaveOut(op('paused'), member('a', 'detached', lost), { a: up, b: up, c: up })).toBe(false);
    // Done with it, never uploaded to, or left out already (by its message): none waits for it.
    expect(canLeaveOut(op('returning'), member('a', 'done', lost), { a: off, b: up, c: up })).toBe(false);
    expect(canLeaveOut(op('ready'), member('a', 'upload_failed', null), { a: off, b: down, c: down })).toBe(false);
    const left = 'Left out by Ada Owner: no data link – the others no longer wait for it, nor keep clear of where it may fly';
    expect(canLeaveOut(op('running'), member('a', 'detached', left), { a: off, b: up, c: up })).toBe(false);
    const leftAfter = `${lost} – left out by Ada Owner: the others no longer keep clear of where it may fly`;
    expect(canLeaveOut(op('aborted'), member('a', 'paused', leftAfter), { a: off, b: up, c: up })).toBe(false);
    // Ended: while another of its drones is in the air – once all of them are down, none waits for it.
    expect(canLeaveOut(op('aborted'), member('a', 'paused', lost), { a: up, b: up, c: down })).toBe(true);
    expect(canLeaveOut(op('completed'), member('a', 'flying', null), { a: off, b: down, c: up })).toBe(true);
    expect(canLeaveOut(op('aborted'), member('a', 'paused', lost), { a: up, b: down, c: down })).toBe(false);
    expect(canLeaveOut(op('failed'), member('a', 'flying', null), { a: off, b: down })).toBe(false);
    expect(leftOut(left)).toBe(true);
    expect(leftOut(leftAfter)).toBe(true);
    expect(leftOut(lost)).toBe(false);
    expect(leftOut(null)).toBe(false);
  });
});

describe('the area of the safety map asked for around the view', () => {
  const NUMBER = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*$/i;
  const onGrid = (v: number, span: number) => {
    const step = 2 ** Math.ceil(Math.log2(span / 4));
    return Number.isInteger(v / step) && step >= span / 4 && step < span / 2;
  };
  it('holds the view and a quarter of it more on each side, its edges on a grid of a power of two degrees', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 2000; i++) {
      const lonSpan = 10 ** (-3 + rnd() * 5.3);
      const latSpan = Math.min(170, lonSpan * (0.3 + rnd()));
      const west = -540 + rnd() * 1000;
      const south = -85 + rnd() * (170 - latSpan);
      const view: MapBounds = { west, south, east: west + lonSpan, north: south + latSpan };
      const a = areaAround(view);
      expect(holds(a, view)).toBe(true);
      expect(a.south).toBeGreaterThanOrEqual(-90);
      expect(a.north).toBeLessThanOrEqual(90);
      expect(a.south === -90 || a.south <= view.south - latSpan / 4).toBe(true);
      expect(a.north === 90 || a.north >= view.north + latSpan / 4).toBe(true);
      expect(a.south === -90 || onGrid(a.south, latSpan)).toBe(true);
      if (a.east - a.west < 360) {
        expect(a.west).toBeLessThanOrEqual(view.west - lonSpan / 4);
        expect(a.east).toBeGreaterThanOrEqual(view.east + lonSpan / 4);
        expect(onGrid(a.west, lonSpan) && onGrid(a.east, lonSpan)).toBe(true);
        // Not much more than asked for: at most a step more on each side.
        expect(a.east - a.west).toBeLessThanOrEqual(lonSpan * 2.5);
      } else expect([a.west, a.east]).toEqual([-180, 180]);
      // As the API reads it: four numbers, the same ones.
      const param = bboxParam(a);
      expect(param.split(',').every((p) => NUMBER.test(p))).toBe(true);
      expect(param.split(',').map(Number)).toEqual([a.west, a.south, a.east, a.north].map((n) => n + 0));
    }
  });
  it('a small move asks for the same area, a larger one for another', () => {
    const view = { west: 121.5, south: 25.0, east: 121.6, north: 25.06 };
    const a = areaAround(view);
    const moved = (d: number) => areaAround({ ...view, west: view.west + d, east: view.east + d });
    expect([-0.005, 0.005].filter((d) => bboxParam(moved(d)) === bboxParam(a)).length).toBeGreaterThan(0);
    expect(holds(a, { ...view, west: view.west + 0.2, east: view.east + 0.2 })).toBe(false);
    expect(bboxParam(moved(0.2))).not.toBe(bboxParam(a));
  });
  it('a view of all the world (or more) asks for every longitude; one across the antimeridian as it is', () => {
    expect(areaAround({ west: -300, south: -80, east: 300, north: 80 })).toEqual({ west: -180, south: -90, east: 180, north: 90 });
    const across = areaAround({ west: 170, south: -10, east: 190, north: 10 });
    expect(across.west).toBeLessThan(170);
    expect(across.east).toBeGreaterThan(190);
    expect(holds({ west: -180, south: -90, east: 180, north: 90 }, { west: 400, south: 0, east: 420, north: 1 })).toBe(true);
    expect(across).toEqual({ west: 160, south: -16, east: 200, north: 16 });
    expect(holds(across, { west: 150, south: -10, east: 165, north: 10 })).toBe(false);
    expect(holds(across, { west: 165, south: -10, east: 195, north: 10 })).toBe(true);
  });
});

describe('places near the antimeridian on the maps', () => {
  it('are drawn across it (not round the world) and on both sides of it; a view of places either side is fitted across it', () => {
    // A line or area across 180° the short way round from its first point – and a turn the other way too.
    expect(worldCopies([[-15, 179], [-15, -179]])).toEqual([[[-15, 179], [-15, 181]], [[-15, -181], [-15, -179]]]);
    expect(worldCopies([[-15, -179], [-15, 179]])).toEqual([[[-15, -179], [-15, -181]], [[-15, 181], [-15, 179]]]);
    expect(worldCopies([[-15, 170], [-15, 175]])).toEqual([[[-15, 170], [-15, 175]], [[-15, -190], [-15, -185]]]);
    // One going on round a pole: each leg the short way round from the one before, as the checks take it.
    expect(worldCopies([[-84, 0], [-84, 100], [-84, -160], [-84, -60]])).toEqual([
      [[-84, 0], [-84, 100], [-84, 200], [-84, 300]],
      [[-84, -360], [-84, -260], [-84, -160], [-84, -60]],
    ]);
    // An area round a pole: closed round it – the cap it holds; the same points as a line are not.
    const cap: [number, number][] = [[-84, 0], [-84, 90], [-84, 180], [-84, -90]];
    expect(worldCopies(cap, true)).toEqual([
      [[-84, 0], [-84, 90], [-84, 180], [-84, 270], [-84, 360], [-90, 360], [-90, 0]],
      [[-84, -360], [-84, -270], [-84, -180], [-84, -90], [-84, 0], [-90, 0], [-90, -360]],
    ]);
    expect(worldCopies(cap)[0]).toEqual([[-84, 0], [-84, 90], [-84, 180], [-84, 270]]);
    expect(worldCopies(cap.map(([lat, lon]) => [-lat, lon]), true)[0]!.slice(-2)).toEqual([[90, 360], [90, 0]]);
    expect(capOutline(cap)).toEqual([[-84, 0], [-84, 90], [-84, 180], [-84, 270], [-84, 360]]);
    // A line going on round a pole a turn and a half: what is a turn and more on is drawn where the map shows it too.
    const spiral = Array.from({ length: 16 }, (_, i): [number, number] => [-84.5, ((40 * i + 180) % 360) - 180]);
    expect(worldCopies(spiral).map((c) => [c[0]![1], c[c.length - 1]![1]])).toEqual([[0, 600], [-360, 240], [-720, -120]]);
    expect(capOutline([[-15, 179], [-15, -179], [-16, 179]])).toBeNull();
    // An area round a pole with a bay across the meridian of a corner (the round-57 review's): closed
    // round the pole from its corner nearest it, not through the bay – whatever corner its list
    // starts at, drawn either way – and outlined along its own edges only.
    const bay: [number, number][] = [[-80, 0], [-80, 120], [-80, -120], [-80, -10], [-84, -10], [-84, 10], [-82, 10]];
    expect(capOutline(bay)).toEqual([[-84, -10], [-84, 10], [-82, 10], [-80, 0], [-80, 120], [-80, 240], [-80, 350], [-84, 350]]);
    expect(worldCopies(bay, true)).toEqual([
      [...capOutline(bay)!, [-90, 350], [-90, -10]],
      [...capOutline(bay)!, [-90, 350], [-90, -10]].map(([lat, lon]) => [lat, lon - 360]),
    ]);
    /** Whether a copy of an area as drawn fills a place (even–odd, as the map fills a polygon). */
    const fills = (rings: [number, number][][], lat: number, lon: number) =>
      rings.some((ring) => {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [ya, xa] = ring[i]!;
          const [yb, xb] = ring[j]!;
          if (ya > lat !== yb > lat && lon < ((xb - xa) * (lat - ya)) / (yb - ya) + xa) inside = !inside;
        }
        return inside;
      });
    for (const drawn of [bay, [...bay].reverse()]) {
      for (let i = 0; i < drawn.length; i++) {
        const corners = [...drawn.slice(i), ...drawn.slice(0, i)];
        const rings = worldCopies(corners, true);
        const label = `${corners[0]} ${drawn === bay ? 'east' : 'west'}`;
        for (const [lat, lon] of [[-83, 5], [-83, -5], [-82.5, 0], [-80.5, -9.5], [-79, 0], [-70, 100]]) expect(fills(rings, lat, lon), `${label} ${lat} ${lon}`).toBe(false);
        for (const [lat, lon] of [[-85, 0], [-80.5, 5], [-82, 60], [-85, 170], [-85, -170], [-81, -100]]) expect(fills(rings, lat, lon), `${label} ${lat} ${lon}`).toBe(true);
        // The outline: its own edges, round once from the corner nearest the pole.
        const outline = capOutline(corners)!;
        expect(outline).toHaveLength(bay.length + 1);
        expect(outline[0]![0]).toBe(-84);
        expect(Math.abs(outline[outline.length - 1]![1] - outline[0]![1])).toBe(360);
      }
    }
    // Far from it, as it is.
    expect(worldCopies([[25, 121], [25.1, 121.2]])).toEqual([[[25, 121], [25.1, 121.2]]]);
    expect(worldCopies([])).toEqual([]);
    // Markers and circles near it on both sides; a circle reaching that near too.
    expect(lonCopies(-15, 179.99)).toEqual([179.99, 179.99 - 360]);
    expect(lonCopies(-15, -179.99)).toEqual([-179.99, -179.99 + 360]);
    expect(lonCopies(25, 121, 5000)).toEqual([121]);
    expect(lonCopies(0, 149.9, 50_000)).toEqual([149.9, 149.9 - 360]);
    expect(lonCopies(0, 149.9, 5_000)).toEqual([149.9]);
    // Places on both sides of 180°, all near it: the view is across it. Otherwise as they are.
    expect(fitAcross([[-15, 179], [-15, -179]])).toEqual([[-15, 179], [-15, 181]]);
    expect(fitAcross([[-15, -179.5]])).toEqual([[-15, -179.5]]);
    expect(fitAcross([[25, 121], [-15, -179]])).toEqual([[25, 121], [-15, -179]]);
    expect(fitAcross([[-15, 179], [-15, 178]])).toEqual([[-15, 179], [-15, 178]]);
  });

  it('a place wholly beyond where the 2D maps end (85°) is not drawn; a circle near a pole is drawn as its own points – round the pole, the cap it holds', () => {
    // The round-60 review's: a 300 m cylinder at -89.999° – Leaflet drew it as a line round the world.
    const ring = (lat: number, lon: number, r: number) => circlePolygon({ lat, lon }, r, 96).map((q): [number, number] => [q.lat, q.lon]);
    const polar = ring(-89.999, 0, 300);
    expect(capOutline(polar)).not.toBeNull();
    expect(beyondMap(polar)).toBe(true);
    expect(beyondMap(polar.map(([lat, lon]) => [-lat, lon]))).toBe(true);
    // Partly on the map: drawn (what lies beyond is along the map's edge); north and south together: drawn.
    expect(beyondMap([[-89.9, 0], [-84, 120]])).toBe(false);
    expect(beyondMap([[86, 0], [-86, 0]])).toBe(false);
    expect(beyondMap([[MAP_MAX_LAT, 0]])).toBe(false);
    expect(beyondMap([])).toBe(false);
    // A circle round the north pole from 84° (1000 km): its points go round it – closed round it.
    const big = ring(84, 30, 1_000_000);
    expect(84 + 1_000_000 / 111_195).toBeGreaterThan(CIRCLE_AS_POINTS_LAT);
    expect(capOutline(big)).not.toBeNull();
    expect(beyondMap(big)).toBe(false);
    expect(worldCopies(big, true)[0]!.slice(-2).map(([lat]) => lat)).toEqual([90, 90]);
    // One near a pole that does not hold it: not closed round it.
    expect(capOutline(ring(82, 30, 100_000))).toBeNull();
  });
});

describe('signing out', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    sessionStarted();
  });
  const sent: string[] = [];
  const answering = () => {
    sent.length = 0;
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      sent.push(String(url));
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('what the pages ask for meanwhile is not sent once the session ended – nor after it until a session starts again', async () => {
    answering();
    let end!: () => void;
    const out = signOut(() => new Promise<void>((r) => (end = r)));
    const asked = api('/api/v2/organisations/o1/analytics/trends');
    let answered = false;
    void asked.then(() => (answered = true));
    await tick();
    expect(sent).toEqual([]);
    end();
    await out;
    await tick();
    expect(sent).toEqual([]);
    expect(answered).toBe(false);
    // Signed out: what needs a session is not sent; signing in (or the public safety map) is.
    void api('/api/v2/organisations/o1/fleets');
    await api('/api/v2/auth/session');
    await api('/api/v2/public/safety-map');
    expect(sent).toEqual(['/api/v2/auth/session', '/api/v2/public/safety-map']);
    // A session again: requests go out.
    sessionStarted();
    await api('/api/v2/organisations/o1/fleets');
    expect(sent).toEqual(['/api/v2/auth/session', '/api/v2/public/safety-map', '/api/v2/organisations/o1/fleets']);
  });

  it('when signing out fails, what was asked meanwhile goes out after all', async () => {
    answering();
    let fail!: (err: Error) => void;
    const out = signOut(() => new Promise<void>((_, reject) => (fail = reject)));
    const asked = api<{ ok: boolean }>('/api/v2/organisations/o1/fleets');
    await tick();
    expect(sent).toEqual([]);
    fail(new Error('offline'));
    await expect(out).rejects.toThrow('offline');
    expect(await asked).toEqual({ ok: true });
    expect(sent).toEqual(['/api/v2/organisations/o1/fleets']);
  });
});
