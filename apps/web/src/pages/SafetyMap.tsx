import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { PublicSafetyMapDto } from '@athena-sky/shared';
import { useApi } from '../hooks';
import { Logo } from '../components/Layout';
import { MapView } from '../components/MapView';
import { AsyncButton, Card, Empty, ErrorBox, Loading, fmtDate, loadError } from '../components/ui';
import { areaAround, bboxParam, holds, type MapBounds } from '../lib/map-area';
import { authLayers } from './Airspace';

/** How long the map rests before the area around its view is asked for (moves in a row ask once). */
const RESTING_MS = 500;

/**
 * Public (no login) drone safety map with approved airspace reservations: all of them when one
 * answer shows them all; else (more than the API shows at once – `truncated`) those around the
 * map's view, asked for again as the map moves.
 */
export function SafetyMapPage() {
  const [days, setDays] = useState(7);
  const worldPath = `/api/v2/public/safety-map?to=${encodeURIComponent(new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 13) + ':00:00Z')}`;
  // The window each path asked for is of (its end moves on with the hour; a new window is fitted, the same one later is not).
  const pathDays = useRef(new Map<string, number>());
  pathDays.current.set(worldPath, days);
  const daysOf = (path: string | null) => (path === null ? undefined : pathDays.current.get(path.split('&bbox=')[0]!));
  const world = useApi<PublicSafetyMapDto>(worldPath);

  // The map's view once it rests, and the area asked for around it.
  const [view, setView] = useState<MapBounds | null>(null);
  const [area, setArea] = useState<MapBounds | null>(null);
  const resting = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(resting.current), []);
  const onMove = useCallback((_center: unknown, _zoom: number, bounds: MapBounds) => {
    window.clearTimeout(resting.current);
    resting.current = window.setTimeout(() => setView(bounds), RESTING_MS);
  }, []);
  // Another window: the view its answer is fitted to is the one asked for.
  useEffect(() => {
    window.clearTimeout(resting.current);
    setView(null);
    setArea(null);
  }, [days]);
  const many = !!world.data?.truncated && daysOf(world.dataPath) === days;
  const areaPath = (a: MapBounds) => `${worldPath}&bbox=${bboxParam(a)}`;
  const near = useApi<PublicSafetyMapDto>(many && area ? areaPath(area) : null, [], { keepOnError: () => true });
  useEffect(() => {
    if (!view) return;
    // An area all of whose reservations were shown is kept while it holds the view.
    setArea((a) => (a && holds(a, view) && near.dataPath === areaPath(a) && near.data?.truncated === false ? a : areaAround(view)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  const nearShown = many && near.data && daysOf(near.dataPath) === days ? near.data : null;
  const shown = nearShown ?? world.data;
  const list = useMemo(() => shown?.reservations ?? [], [shown]);
  const layers = useMemo(() => {
    const now = Date.now();
    return authLayers(list.map((r) => ({ id: r.reference, geometry: r.geometry, color: Date.parse(r.startAt) <= now ? '#ef4444' : '#f97316', label: `${r.reference} – ${r.operator}, ≤${r.maxAltM} m, ${fmtDate(r.startAt)} → ${fmtDate(r.endAt)}` })));
  }, [list]);
  // The map is fitted to the answer for all the map once per window (not to the areas of it).
  const fit = useMemo(
    () => (world.data?.reservations ?? []).flatMap((r) => (r.geometry.kind === 'cylinder' ? [[r.geometry.center.lat, r.geometry.center.lon] as [number, number]] : r.geometry.line.map((p) => [p.lat, p.lon] as [number, number]))),
    [world.data],
  );
  const fitKey = world.dataPath === null ? undefined : `days-${daysOf(world.dataPath)}`;
  const now = Date.now();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <header className="topbar safety-head">
        <div className="brand" style={{ padding: 0 }}>
          <Logo /> <span className="brand-name">Athena-sky</span> <span className="safety-title">Drone Safety Map</span>
        </div>
        <span className="spacer" />
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Window">
          <option value={1}>Next 24 hours</option>
          <option value={7}>Next 7 days</option>
          <option value={30}>Next 30 days</option>
        </select>
        <Link to="/login" className="btn small">
          Operator log in
        </Link>
      </header>
      <div className="grid main-side w3 safety-body">
        <Card tight className="map-card">
          <MapView className="fill" fit={fit} fitKey={fitKey} onMove={onMove} circles={layers.circles} polygons={layers.polygons} lines={layers.lines} testId="safety-map" />
        </Card>
        <Card title={shown ? `Reserved airspace (${list.length}${shown.truncated ? '+' : ''})` : 'Reserved airspace'}>
          <ErrorBox error={loadError('The reservations', world.error)} />
          {many && near.error ? (
            <div className="col" style={{ gap: 8 }}>
              <ErrorBox error={loadError("The reservations around the map's view", near.error)} />
              <AsyncButton className="btn small" onClick={() => near.reload()}>
                Try again
              </AsyncButton>
            </div>
          ) : null}
          <p className="small muted">Approved drone operations. Red: active now · orange: upcoming.</p>
          {shown?.truncated ? (
            <div className="notice" role="status" data-testid="safety-map-truncated">
              Showing {list.length} – more reservations than can be shown at once: zoom in or choose a shorter window.
            </div>
          ) : nearShown ? (
            <p className="small muted" data-testid="safety-map-area">
              Those around the map&apos;s view – move the map to see others.
            </p>
          ) : null}
          {!shown ? (
            world.error ? null : <Loading />
          ) : list.length === 0 ? (
            <Empty>{nearShown ? "No reservations around the map's view in this window." : 'No reservations in this window.'}</Empty>
          ) : (
            list.map((r) => (
              <div key={r.reference} className="finding" style={{ borderLeftColor: Date.parse(r.startAt) <= now ? 'var(--danger)' : 'var(--warn)' }}>
                <b>{r.reference}</b> · {r.operator}
                <div className="small muted">
                  {fmtDate(r.startAt)} – {fmtDate(r.endAt)} · {r.geometry.kind} · up to {r.maxAltM} m
                </div>
              </div>
            ))
          )}
        </Card>
      </div>
    </div>
  );
}
