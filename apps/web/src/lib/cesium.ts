/**
 * Shared CesiumJS set-up for the 3D views (mission planner, live 3D view, flight replay).
 *
 * Terrain, in order of preference:
 *  1. Cesium World Terrain (Cesium ion, when the server provides an ion token);
 *  2. the self-hosted Terrarium DEM served (and cached) by the Athena-sky server;
 *  3. a flat ellipsoid (offline).
 * Imagery: OpenStreetMap, or aerial imagery (Bing Maps through Cesium ion, else Esri) – always
 * over HTTPS. Whether the tiles load is reported, so that a view can say when the tile server
 * cannot be reached (instead of showing a bare globe).
 * 3D buildings: Cesium OSM Buildings (ion).
 *
 * Heights: mission and telemetry altitudes are relative to home. Views position objects at
 * "terrain height at home (as rendered) + relative altitude", which stays consistent whatever
 * the vertical datum of the terrain (ion terrain is ellipsoidal, the DEM is above sea level).
 */
import * as Cesium from 'cesium';
import { api, errorMessage, mayRequest } from '../api/client';
import { ESRI_IMAGERY_URL, SERVER_IMAGERY_URL, clientConfig, type ClientConfig } from './client-config';

export { clientConfig, type ClientConfig };

export type TerrainKind = 'ion' | 'dem' | 'flat';

export const TERRAIN_LABEL: Record<TerrainKind, string> = {
  ion: 'Cesium World Terrain',
  dem: '3D DEM',
  flat: 'flat',
};

// ----------------------------------------------------------------------------------------
// Terrarium DEM tiles served by the Athena-sky server
// ----------------------------------------------------------------------------------------

const tileCache = new Map<string, Promise<Float32Array | null>>();

function loadTerrarium(z: number, x: number, y: number): Promise<Float32Array | null> {
  const key = `${z}/${x}/${y}`;
  let p = tileCache.get(key);
  if (!p) {
    p = (async () => {
      try {
        const path = `/api/v2/terrain/tiles/${z}/${x}/${y}.png`;
        // Not while signing out (see `signOut`): the view is being left.
        if (!(await mayRequest(path))) return null;
        const res = await fetch(path, { credentials: 'same-origin' });
        if (!res.ok) return null;
        const bmp = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
        const canvas = document.createElement('canvas');
        canvas.width = 256;
        canvas.height = 256;
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        ctx.drawImage(bmp, 0, 0);
        const d = ctx.getImageData(0, 0, 256, 256).data;
        const out = new Float32Array(256 * 256);
        for (let i = 0; i < out.length; i++) out[i] = d[i * 4]! * 256 + d[i * 4 + 1]! + d[i * 4 + 2]! / 256 - 32768;
        return out;
      } catch {
        return null;
      }
    })();
    tileCache.set(key, p);
    if (tileCache.size > 256) tileCache.delete(tileCache.keys().next().value!);
  }
  return p;
}

async function demTerrain(): Promise<Cesium.TerrainProvider | string> {
  try {
    const status = await api<{ enabled: boolean }>('/api/v2/terrain');
    if (!status.enabled) return 'no elevation service on this server';
    const first = '/api/v2/terrain/tiles/0/0/0.png';
    if (!(await mayRequest(first))) return 'signed out';
    const probe = await fetch(first, { credentials: 'same-origin' });
    if (!probe.ok) return `the elevation tiles could not be loaded: HTTP ${probe.status}`;
  } catch (err) {
    return `the elevation service could not be reached: ${errorMessage(err)}`;
  }
  const N = 65;
  return new Cesium.CustomHeightmapTerrainProvider({
    width: N,
    height: N,
    tilingScheme: new Cesium.WebMercatorTilingScheme(),
    callback: async (x: number, y: number, level: number) => {
      const zt = Math.min(level, 14);
      const scale = 2 ** (level - zt);
      const px = await loadTerrarium(zt, Math.floor(x / scale), Math.floor(y / scale));
      const out = new Float32Array(N * N);
      if (!px) return out;
      const ox = (x % scale) / scale;
      const oy = (y % scale) / scale;
      for (let j = 0; j < N; j++) {
        for (let i = 0; i < N; i++) {
          const u = Math.min(255, Math.max(0, (ox + i / (N - 1) / scale) * 256 - 0.5));
          const v = Math.min(255, Math.max(0, (oy + j / (N - 1) / scale) * 256 - 0.5));
          const x0 = Math.floor(u);
          const y0 = Math.floor(v);
          const x1 = Math.min(255, x0 + 1);
          const y1 = Math.min(255, y0 + 1);
          const fx = u - x0;
          const fy = v - y0;
          out[j * N + i] =
            px[y0 * 256 + x0]! * (1 - fx) * (1 - fy) + px[y0 * 256 + x1]! * fx * (1 - fy) + px[y1 * 256 + x0]! * (1 - fx) * fy + px[y1 * 256 + x1]! * fx * fy;
        }
      }
      return out;
    },
  });
}

/**
 * The best terrain available: Cesium World Terrain, the server's elevation model, else flat –
 * with why a better one is not used (`note`, null when it is the best the server offers).
 */
export async function createTerrain(cfg: ClientConfig): Promise<{ provider: Cesium.TerrainProvider; kind: TerrainKind; note: string | null }> {
  let ionNote: string | null = null;
  if (cfg.cesiumIonToken) {
    try {
      Cesium.Ion.defaultAccessToken = cfg.cesiumIonToken;
      const provider = await Cesium.CesiumTerrainProvider.fromIonAssetId(1, { requestVertexNormals: true });
      return { provider, kind: 'ion', note: null };
    } catch {
      // Unreachable: the server's elevation model instead.
      ionNote = 'Cesium World Terrain could not be reached';
    }
  }
  const dem = await demTerrain();
  if (typeof dem !== 'string') return { provider: dem, kind: 'dem', note: ionNote };
  const why = cfg.error ? `the server's map settings could not be loaded: ${cfg.error}` : dem;
  return { provider: new Cesium.EllipsoidTerrainProvider(), kind: 'flat', note: ionNote ? `${ionNote}; ${why}` : why };
}

// ----------------------------------------------------------------------------------------
// Imagery and buildings
// ----------------------------------------------------------------------------------------

export type ImageryKind = 'map' | 'satellite';

/**
 * Whether a view's map imagery loads: `failing` once several tiles failed and none loaded.
 * `hint` says what to check then.
 */
export type ImageryStatus = { state: 'loading' | 'ok' | 'failing'; source: string; hint: string };

interface ImagerySource {
  provider: Cesium.ImageryProvider;
  /** Attributions shown while the layer is on. */
  credits: Cesium.Credit[];
  source: string;
  hint: string;
}

const OSM_URL = import.meta.env.VITE_TILE_URL ?? 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const hostOf = (url: string) => url.replace(/^[a-z]+:\/\//i, '').split('/')[0]!;
const unreachable = (url: string) => `this browser cannot reach ${hostOf(url)} (offline network, firewall or proxy)`;

export const osmImagery = () => new Cesium.UrlTemplateImageryProvider({ url: OSM_URL, maximumLevel: 19, credit: '© OpenStreetMap contributors' });

const esriImagery = (url: string) => new Cesium.UrlTemplateImageryProvider({ url, maximumLevel: 19, credit: 'Tiles © Esri' });

interface IonEndpoint {
  externalType?: string;
  options?: { url?: string; key?: string; mapStyle?: string };
  attributions?: { html: string; collapsible?: boolean }[];
}

/**
 * Bing Maps aerial imagery of Cesium ion. Created here rather than with
 * `IonImageryProvider.fromAssetId` so that its tiles are loaded over HTTPS: Cesium would use the
 * protocol of the page – plain HTTP on a site without TLS, which the Content-Security-Policy
 * (rightly) refuses, leaving a black globe.
 */
async function ionBingImagery(token: string): Promise<ImagerySource> {
  const endpoint = (await Cesium.Resource.fetchJson({ url: 'https://api.cesium.com/v1/assets/2/endpoint', queryParameters: { access_token: token } })) as IonEndpoint;
  const o = endpoint?.options;
  if (endpoint?.externalType !== 'BING' || !o?.url || !o.key) throw new Error('Cesium ion did not return Bing Maps imagery');
  const provider = await Cesium.BingMapsImageryProvider.fromUrl(o.url, {
    key: o.key,
    mapStyle: (o.mapStyle as Cesium.BingMapsStyle | undefined) ?? Cesium.BingMapsStyle.AERIAL,
    tileProtocol: 'https',
  });
  return {
    provider,
    credits: (endpoint.attributions ?? []).map((a) => new Cesium.Credit(a.html, !a.collapsible)),
    source: 'Bing Maps (Cesium ion)',
    hint: unreachable('ecn.t0.tiles.virtualearth.net'),
  };
}

async function imagerySource(kind: ImageryKind, cfg: ClientConfig): Promise<ImagerySource> {
  if (kind === 'map') return { provider: osmImagery(), credits: [], source: 'OpenStreetMap', hint: unreachable(OSM_URL) };
  if (cfg.cesiumIonToken) {
    try {
      return await ionBingImagery(cfg.cesiumIonToken);
    } catch {
      /* fall back */
    }
  }
  // Through this server's tile cache when it has one (only this server needs to reach Esri).
  if (cfg.imagery) return { provider: esriImagery(SERVER_IMAGERY_URL), credits: [], source: 'Esri World Imagery', hint: "this server could not fetch the tiles (its ATHENA_IMAGERY_URL or network access)" };
  return { provider: esriImagery(ESRI_IMAGERY_URL), credits: [], source: 'Esri World Imagery', hint: unreachable(ESRI_IMAGERY_URL) };
}

/** Counts the tiles a provider loads and fails to load, and reports the resulting status. */
function watchImagery(src: ImagerySource, onStatus: (s: ImageryStatus) => void): void {
  let loaded = 0;
  let failed = 0;
  const report = (state: ImageryStatus['state']) => onStatus({ state, source: src.source, hint: src.hint });
  report('loading');
  const p = src.provider;
  const request = p.requestImage.bind(p);
  p.requestImage = (x, y, level, req) => {
    const promise = request(x, y, level, req);
    void promise?.then(
      () => {
        if (loaded++ === 0) report('ok');
      },
      () => undefined,
    );
    return promise;
  };
  p.errorEvent.addEventListener(() => {
    failed++;
    if (loaded === 0 && failed === 6) report('failing');
  });
}

/** Static credits a viewer shows for its current imagery layer. */
const layerCredits = new WeakMap<Cesium.Viewer, Cesium.Credit[]>();

function showCredits(viewer: Cesium.Viewer, credits: Cesium.Credit[]): void {
  for (const c of layerCredits.get(viewer) ?? []) viewer.creditDisplay.removeStaticCredit(c);
  for (const c of credits) viewer.creditDisplay.addStaticCredit(c);
  layerCredits.set(viewer, credits);
}

export async function setImagery(viewer: Cesium.Viewer, kind: ImageryKind, cfg: ClientConfig, onStatus?: (s: ImageryStatus) => void): Promise<void> {
  const src = await imagerySource(kind, cfg);
  if (viewer.isDestroyed()) return;
  if (onStatus) watchImagery(src, onStatus);
  viewer.imageryLayers.removeAll();
  viewer.imageryLayers.addImageryProvider(src.provider);
  showCredits(viewer, src.credits);
}

/** Adds Cesium OSM Buildings (ion only). Returns null when unavailable. */
export async function addOsmBuildings(viewer: Cesium.Viewer, cfg: ClientConfig): Promise<Cesium.Cesium3DTileset | null> {
  if (!cfg.cesiumIonToken) return null;
  try {
    Cesium.Ion.defaultAccessToken = cfg.cesiumIonToken;
    const tileset = await Cesium.createOsmBuildingsAsync();
    if (viewer.isDestroyed()) return null;
    viewer.scene.primitives.add(tileset);
    return tileset;
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------------------------------
// Viewer
// ----------------------------------------------------------------------------------------

export interface ViewerOptions {
  timeline?: boolean;
  animation?: boolean;
  imagery?: ImageryKind;
  /** Called as the imagery tiles load (or fail to). */
  onImageryStatus?: (s: ImageryStatus) => void;
}

export interface AthenaViewer {
  viewer: Cesium.Viewer;
  terrain: TerrainKind;
  /** Why the terrain is not a better one (shown with the terrain's name), or null. */
  terrainNote: string | null;
  config: ClientConfig;
}

export async function createViewer(host: HTMLElement, opts: ViewerOptions = {}): Promise<AthenaViewer> {
  // The server's map settings, the terrain and the imagery are found first: meanwhile the view
  // says it is loading (not an empty black box).
  const loading = document.createElement('div');
  loading.className = 'viewer-loading';
  loading.setAttribute('role', 'status');
  loading.innerHTML = '<span class="spinner"></span><span>Loading the 3D view…</span>';
  host.appendChild(loading);
  try {
    return await buildViewer(host, opts);
  } finally {
    loading.remove();
  }
}

async function buildViewer(host: HTMLElement, opts: ViewerOptions): Promise<AthenaViewer> {
  const config = await clientConfig();
  const { provider, kind, note } = await createTerrain(config);
  const imagery = await imagerySource(opts.imagery ?? 'map', config);
  if (opts.onImageryStatus) watchImagery(imagery, opts.onImageryStatus);
  const viewer = new Cesium.Viewer(host, {
    baseLayer: new Cesium.ImageryLayer(imagery.provider),
    terrainProvider: provider,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    navigationHelpButton: false,
    animation: opts.animation ?? false,
    timeline: opts.timeline ?? false,
    fullscreenButton: false,
    infoBox: false,
    selectionIndicator: false,
    shouldAnimate: false,
  });
  viewer.scene.globe.depthTestAgainstTerrain = kind !== 'flat';
  // Neutral ground while imagery tiles load (or when the tile server is unreachable).
  viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString('#1d232b');
  showCredits(viewer, imagery.credits);
  return { viewer, terrain: kind, terrainNote: note, config };
}

/** Rendered terrain heights (m) at positions, in the vertical datum of the viewer's terrain. */
export async function terrainHeights(viewer: Cesium.Viewer, points: { lat: number; lon: number }[]): Promise<number[]> {
  if (points.length === 0) return [];
  if (viewer.terrainProvider instanceof Cesium.EllipsoidTerrainProvider) return points.map(() => 0);
  const carto = points.map((p) => Cesium.Cartographic.fromDegrees(p.lon, p.lat));
  try {
    const out = await Cesium.sampleTerrainMostDetailed(viewer.terrainProvider, carto);
    return out.map((c) => (Number.isFinite(c.height) ? c.height : 0));
  } catch {
    return points.map(() => 0);
  }
}

// ----------------------------------------------------------------------------------------
// Drone models
// ----------------------------------------------------------------------------------------

export { DEFAULT_DRONE_MODEL, droneModelUri, modelOfAirframe, type DroneModel } from './models';

/**
 * Model orientation from compass heading, pitch and roll (degrees). The glTF models point
 * their nose along +X, which Cesium's heading-pitch-roll frame aligns with east at heading 0.
 */
export function droneOrientation(position: Cesium.Cartesian3, headingDeg: number, pitchDeg = 0, rollDeg = 0): Cesium.Quaternion {
  const hpr = new Cesium.HeadingPitchRoll(Cesium.Math.toRadians(headingDeg - 90), Cesium.Math.toRadians(pitchDeg), Cesium.Math.toRadians(rollDeg));
  return Cesium.Transforms.headingPitchRollQuaternion(position, hpr);
}

/** Screen space covered by overlays (px from each edge of the viewer). */
export interface ScreenPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * Camera that shows a sphere (centre, radius in metres) whole and in the middle of the part of
 * the viewer not covered by overlays, looking from the south at the given pitch. Returned as a
 * position and orientation, e.g. for `camera.flyTo`.
 */
export function framedCamera(
  viewer: Cesium.Viewer,
  center: { lat: number; lon: number; alt: number },
  radiusM: number,
  pitchDeg: number,
  pad?: ScreenPadding | null,
): { destination: Cesium.Cartesian3; orientation: { heading: number; pitch: number; roll: number } } {
  const cam = new Cesium.Camera(viewer.scene);
  const live = viewer.camera.frustum as Cesium.PerspectiveFrustum;
  const fr = cam.frustum as Cesium.PerspectiveFrustum;
  fr.fov = live.fov ?? Cesium.Math.toRadians(60);
  fr.aspectRatio = live.aspectRatio || viewer.scene.drawingBufferWidth / Math.max(1, viewer.scene.drawingBufferHeight);
  const tanY = Math.tan((fr.fovy ?? Cesium.Math.toRadians(60)) / 2);
  const tanX = tanY * fr.aspectRatio;
  const w = Math.max(1, viewer.scene.canvas.clientWidth);
  const h = Math.max(1, viewer.scene.canvas.clientHeight);
  // Shares of the height / width covered at each edge; at least 15 % stays visible each way.
  const share = (a: number, b: number, size: number): [number, number] => {
    const x = Math.max(0, a) / size;
    const y = Math.max(0, b) / size;
    return x + y > 0.85 ? [(x * 0.85) / (x + y), (y * 0.85) / (x + y)] : [x, y];
  };
  const [top, bottom] = share(pad?.top ?? 0, pad?.bottom ?? 0, h);
  const [left, right] = share(pad?.left ?? 0, pad?.right ?? 0, w);
  // The visible part in normalised device units: half sizes and centre.
  const halfH = 1 - top - bottom;
  const halfW = 1 - left - right;
  const range = radiusM / Math.min(halfH * tanY, halfW * tanX);
  cam.lookAt(Cesium.Cartesian3.fromDegrees(center.lon, center.lat, center.alt), new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(pitchDeg), range));
  cam.lookAtTransform(Cesium.Matrix4.IDENTITY);
  const yc = bottom - top;
  const xc = left - right;
  if (Math.abs(yc) > 0.001) cam.lookDown(Math.atan(yc * tanY));
  if (Math.abs(xc) > 0.001) cam.lookRight(Math.atan(-xc * tanX));
  return { destination: Cesium.Cartesian3.clone(cam.positionWC), orientation: { heading: cam.heading, pitch: cam.pitch, roll: cam.roll } };
}
