import { useCallback, useEffect, useRef, useState } from 'react';
import type { PublicSafetyMapDto } from '@athena-sky/shared';
import { useApi, type Resource } from '../hooks';
import { areaAround, bboxParam, holds, type MapBounds } from './map-area';

/** How long a map rests before the area around its view is asked for (moves in a row ask once). */
const RESTING_MS = 500;

const withArea = (path: string, a: MapBounds) => `${path}${path.includes('?') ? '&' : '?'}bbox=${bboxParam(a)}`;
const withoutArea = (path: string) => path.replace(/[?&]bbox=[^&]*$/, '');

export interface PublicMap {
  /** The answer shown: of the area around the view when one of this window is loaded, else for all the map. */
  shown: PublicSafetyMapDto | null;
  /** Whether `shown` is of the area around the view. */
  ofArea: boolean;
  /** The answer for all the map (its error: the reservations could not be loaded). */
  world: Resource<PublicSafetyMapDto>;
  /** Why the reservations around the view could not be loaded (null: they were, or were not asked for). */
  areaError: string | null;
  /** For the map's `onMove`: the view it shows now. */
  onMove(center: unknown, zoom: number, bounds: MapBounds): void;
  /** Asks again for what is shown (for all the map, and the area around the view). */
  reload(): Promise<void>;
  /** Asks again for the reservations around the view. */
  reloadArea(): Promise<void>;
  /** The window a path (of `world.dataPath`, say) was asked for: the `windowKey` given with it. */
  windowOf(path: string | null): string | undefined;
}

/**
 * The public reservations a map shows (`GET /api/v2/public/safety-map`): all of them when the answer
 * for all the map shows them all; else (more than one answer shows – `truncated`) those of the area
 * around the map's view, asked for once the map rests (an area all of whose reservations were shown
 * is kept while it holds the view). `worldPath`: the answer for all the map of a window, which
 * `windowKey` names (another window starts afresh: the view asked for is the one after it is loaded).
 */
export function usePublicMap(worldPath: string, windowKey: string): PublicMap {
  const pathWindows = useRef(new Map<string, string>());
  pathWindows.current.set(worldPath, windowKey);
  const windowOf = useCallback((path: string | null) => (path === null ? undefined : pathWindows.current.get(withoutArea(path))), []);
  const world = useApi<PublicSafetyMapDto>(worldPath);

  // The map's view once it rests (none while it moves: `moving`), and the area asked for around it.
  const [view, setView] = useState<MapBounds | null>(null);
  const [area, setArea] = useState<MapBounds | null>(null);
  const resting = useRef<number | undefined>(undefined);
  const moving = useRef(false);
  useEffect(() => () => window.clearTimeout(resting.current), []);
  const onMove = useCallback((_center: unknown, _zoom: number, bounds: MapBounds) => {
    window.clearTimeout(resting.current);
    moving.current = true;
    resting.current = window.setTimeout(() => {
      moving.current = false;
      setView(bounds);
    }, RESTING_MS);
  }, []);
  // Another window: an area of its own (asked for around the view once its answer for all the map is in).
  useEffect(() => setArea(null), [windowKey]);
  const many = !!world.data?.truncated && windowOf(world.dataPath) === windowKey;
  const near = useApi<PublicSafetyMapDto>(many && area ? withArea(worldPath, area) : null, [], { keepOnError: () => true });
  useEffect(() => {
    // Not while the map moves (fitted to the answer just loaded, say): the view it comes to rest at is asked for.
    if (!view || !many || moving.current) return;
    // An area all of whose reservations were shown is kept while it holds the view.
    setArea((a) => (a && holds(a, view) && near.dataPath === withArea(worldPath, a) && near.data?.truncated === false ? a : areaAround(view)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, many]);

  const ofArea = many && !!near.data && windowOf(near.dataPath) === windowKey;
  const reloadWorld = world.reload;
  const reloadArea = near.reload;
  const reload = useCallback(async () => {
    await Promise.all([reloadWorld(), many && area ? reloadArea() : undefined]);
  }, [reloadWorld, reloadArea, many, area]);
  return { shown: ofArea ? near.data : world.data, ofArea, world, areaError: many ? near.error : null, onMove, reload, reloadArea, windowOf };
}
