/**
 * Athena Link client – reference implementation of the drone side of the protocol
 * (what an on-board companion computer / LTE datalink runs). Drives a VirtualDrone.
 */
import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import {
  destinationPoint,
  encodeLinkVideoFrame,
  type DetectedAircraft,
  type LinkDownMessage,
  type LinkUpMessage,
  type VideoQuality,
} from '@athena-sky/shared';
import { VirtualDrone } from './drone';
import { CAMERA, FrameRenderer, VIDEO_PRESETS, cameraPose, visibleObjects } from './video';
import type { GroundImagery } from './imagery';
import { SimWorld, worldAnchor } from './world';
import { OnboardLogger } from './onboard-log';

export interface LinkClientOptions {
  /** ws(s)://host/api/v2/link */
  url: string;
  key: string;
  drone: VirtualDrone;
  telemetryHz?: number;
  video?: boolean;
  adsb?: boolean;
  payload?: boolean;
  /** Upload an on-board ULog after every flight (post-flight sync). */
  onboardLog?: boolean;
  /** Physics speed-up factor (tests); 1 = real time. */
  timeScale?: number;
  /** Aerial imagery of the real ground for the camera (else a procedural landscape). */
  imagery?: GroundImagery | null;
  /**
   * On-board object detection: declared in `hello`; while the cloud has it on (`ai` message) the
   * drone reports the people and vehicles of the simulated world in its camera view
   * (`detections`, 5 Hz) – as a drone with its own AI computer would.
   */
  onboardAi?: boolean;
  log?: (msg: string) => void;
}

const PHYSICS_HZ = 20;

export class LinkClient {
  /** A stalled camera: while true it sends no video frame (the drone's telemetry goes on). */
  cameraStalled = false;
  /**
   * A slow uplink (or a drone slow to take them): each command is carried out this many ms after it
   * came, in the order they came – the drone's telemetry goes on meanwhile.
   */
  commandDelayMs = 0;
  /**
   * A drone that says where it is in its mission late: its progress is sent this many ms after it
   * moved on – after its answer to the command that moved it on (the protocol does not order them).
   */
  progressDelayMs = 0;
  /** Where it is in its mission as last told (told again every second while a mission is loaded, see `aux`). */
  private progress: { seq: number; total: number } | null = null;
  /** Missions loaded so far: progress told late (`progressDelayMs`) of one replaced since is not sent. */
  private loads = 0;
  private ws: WebSocket | null = null;
  private physics: ReturnType<typeof setInterval> | null = null;
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;
  private videoTimer: ReturnType<typeof setInterval> | null = null;
  private auxTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 1000;
  private stopped = false;
  private renderer: FrameRenderer | null = null;
  private world: SimWorld | null = null;
  private aiTimer: ReturnType<typeof setInterval> | null = null;
  private videoQuality: VideoQuality | null = null;
  private readonly logger: OnboardLogger;
  private wasArmed = false;
  private traffic: (DetectedAircraft & { vN: number; vE: number; until: number }) | null = null;
  private lastTrafficAt = 0;
  private updating = false;
  droneId: string | null = null;
  connected = false;

  constructor(private readonly opts: LinkClientOptions) {
    this.logger = new OnboardLogger(Date.now() - 60_000);
    opts.drone.listener = {
      event: (e) => {
        this.send({ type: 'event', level: e.level, code: e.code, message: e.message });
        this.logger.event(this.opts.drone.now, e.level, e.message);
      },
      missionProgress: (seq, total) => {
        this.progress = { seq, total };
        this.tellProgress(seq, total);
      },
      photo: (p) => {
        this.send({ type: 'payload', kind: 'photo', data: { seq: p.seq, lat: p.lat, lon: p.lon, altMsl: p.altMsl } });
        // Survey photos (distance triggering) are only reported as payload records.
        if (!p.auto) this.send({ type: 'event', level: 'info', code: 'photo', message: `Photo #${p.seq} captured` });
      },
    };
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  /**
   * Tells the cloud where it is in its mission – `progressDelayMs` later, in the order told (never
   * once another connection or mission has replaced the one it was told on or for).
   */
  private tellProgress(seq: number, total: number): void {
    if (this.progressDelayMs <= 0) return this.send({ type: 'mission_progress', seq, total });
    const ws = this.ws;
    const loads = this.loads;
    setTimeout(() => {
      if (this.ws === ws && this.loads === loads) this.send({ type: 'mission_progress', seq, total });
    }, this.progressDelayMs);
  }

  get httpBase(): string {
    const u = new URL(this.opts.url);
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = '';
    u.search = '';
    return u.toString().replace(/\/$/, '');
  }

  start(): void {
    this.stopped = false;
    const drone = this.opts.drone;
    let last = Date.now();
    this.physics = setInterval(() => {
      const now = Date.now();
      const dt = Math.min(0.2, (now - last) / 1000);
      last = now;
      const scale = Math.max(1, this.opts.timeScale ?? 1);
      for (let i = 0; i < scale; i++) drone.step(dt);
      drone.now = now;
      if (drone.armed) this.logger.record(drone.telemetry());
      if (this.wasArmed && !drone.armed) void this.flightEnded();
      this.wasArmed = drone.armed;
    }, 1000 / PHYSICS_HZ);
    this.telemetryTimer = setInterval(() => this.send({ type: 'telemetry', ...drone.telemetry() }), 1000 / (this.opts.telemetryHz ?? 5));
    this.auxTimer = setInterval(() => this.aux(), 1000);
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of [this.physics, this.telemetryTimer, this.videoTimer, this.auxTimer, this.aiTimer]) if (t) clearInterval(t);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close(1000, 'simulator stopped');
        setTimeout(resolve, 1000);
      });
    } else ws?.terminate();
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.opts.url, { headers: { authorization: `Bearer ${this.opts.key}` } });
    this.ws = ws;
    ws.on('open', () => {
      this.connected = true;
      this.backoffMs = 1000;
      this.opts.drone.setLink(true);
      const d = this.opts.drone;
      this.send({
        type: 'hello',
        firmware: d.firmware,
        model: d.opts.model,
        serial: d.opts.serial || undefined,
        capabilities: { video: this.opts.video !== false, manualControl: true, adsb: this.opts.adsb === true, ai: this.opts.onboardAi === true },
        camera: { hfovDeg: CAMERA.hfovDeg, pitchDeg: CAMERA.pitchDeg },
        mission: d.mission && d.missionId ? { id: d.missionId, seq: d.missionIndex, total: d.mission.items.length } : null,
        // Its clock (that of the telemetry) as it introduces itself.
        t: Date.now(),
      });
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        this.onMessage(JSON.parse(data.toString()) as LinkDownMessage);
      } catch (err) {
        this.log(`bad message: ${(err as Error).message}`);
      }
    });
    ws.on('close', (code, reason) => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.opts.drone.setLink(false);
      this.setVideo(null);
      if (code === 4403 || code === 4410) {
        this.log(`link closed permanently: ${reason.toString()}`);
        if (code === 4403) return; // invalid key – do not hammer the server
      }
      this.scheduleReconnect();
    });
    ws.on('error', (err) => this.log(`link error: ${err.message}`));
  }

  private scheduleReconnect(delay = this.backoffMs): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.backoffMs = Math.min(30_000, this.backoffMs * 2);
  }

  /** Carries out a command from the cloud and answers it. */
  private takeCommand(msg: Extract<LinkDownMessage, { type: 'command' }>): void {
    const r = this.opts.drone.handleCommand(msg.command, msg.params ?? {});
    this.send({ type: 'ack', id: msg.id, result: r.result, message: r.message });
    if (msg.command === 'reboot' && r.result === 'accepted') {
      this.ws?.close(1000, 'rebooting');
      this.scheduleReconnect(3000);
    }
  }

  private send(msg: LinkUpMessage): void {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  private onMessage(msg: LinkDownMessage): void {
    const drone = this.opts.drone;
    switch (msg.type) {
      case 'welcome':
        this.droneId = msg.droneId;
        this.log(`connected as ${msg.name} (${msg.droneId})`);
        return;
      case 'command': {
        if (this.commandDelayMs > 0) {
          const ws = this.ws;
          setTimeout(() => {
            if (this.ws === ws && !this.stopped) this.takeCommand(msg);
          }, this.commandDelayMs);
        } else this.takeCommand(msg);
        return;
      }
      case 'mission_clear':
        drone.clearMission(msg.missionId);
        return;
      case 'mission_upload': {
        const r = drone.loadMission(msg.missionId, msg.plan);
        if (r.result === 'accepted') {
          // Another mission: where it got to in the one before is not told again.
          this.loads++;
          this.progress = null;
        }
        this.send({ type: 'mission_ack', id: msg.id, result: r.result, message: r.message });
        return;
      }
      case 'manual_control':
        drone.manualControl(msg.x, msg.y, msg.z, msg.r);
        return;
      case 'video':
        this.setVideo(msg.action === 'start' && this.opts.video !== false ? msg.quality : null);
        return;
      case 'ai':
        this.setOnboardAi(msg.enabled === true && this.opts.onboardAi === true);
        return;
      case 'firmware_update':
        void this.updateFirmware(msg);
        return;
      case 'ping':
        this.send({ type: 'pong', id: msg.id, t: Date.now() });
        return;
      case 'error':
        this.log(`server error: ${msg.message}`);
        return;
    }
  }

  private setVideo(quality: VideoQuality | null): void {
    if (quality === this.videoQuality) return;
    if (this.videoTimer) clearInterval(this.videoTimer);
    this.videoTimer = null;
    this.videoQuality = quality;
    if (!quality) return;
    const preset = VIDEO_PRESETS[quality];
    this.renderer = new FrameRenderer(preset, this.opts.imagery ?? null);
    // One world (terrain, people, vehicles) for every simulated drone near the same anchor.
    this.world ??= new SimWorld(worldAnchor(this.opts.drone.home));
    const world = this.world;
    this.videoTimer = setInterval(() => {
      const ws = this.ws;
      if (this.cameraStalled || !ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 2_000_000 || !this.renderer) return;
      const t = this.opts.drone.telemetry();
      const jpeg = this.renderer.render(t, world.anchor, world.targetsAt(t.t));
      // Taken at the time of the pose it shows – the drone's clock, as its telemetry.
      ws.send(encodeLinkVideoFrame(t.t, 0, jpeg));
    }, 1000 / preset.fps);
  }

  /** On-board detection: the visible people and vehicles of the simulated world, 5 times a second. */
  private setOnboardAi(on: boolean): void {
    if (this.aiTimer) clearInterval(this.aiTimer);
    this.aiTimer = null;
    if (!on) return;
    this.world ??= new SimWorld(worldAnchor(this.opts.drone.home));
    const world = this.world;
    const { width: w, height: h } = VIDEO_PRESETS.sd;
    this.aiTimer = setInterval(() => {
      const t = this.opts.drone.telemetry();
      this.send({ type: 'detections', t: t.t, objects: visibleObjects(cameraPose(t, world.anchor, w, h), world.targetsAt(t.t)) });
    }, 200);
  }

  /**
   * Once per second: simulated ADS-B receiver and payload sensor. The receiver reports what it
   * tracks every second – an empty list once nothing is in range (the cloud then shows none).
   */
  private aux(): void {
    const drone = this.opts.drone;
    const now = Date.now();
    // Where it is in its mission, again every second while one is loaded (as a flight controller
    // streams it): told while its link was silent – a radio link drops what it cannot carry – it
    // went nowhere; told again, the cloud has it.
    if (this.progress && drone.mission) this.tellProgress(this.progress.seq, this.progress.total);
    if (this.opts.adsb) {
      if (drone.inAir && !this.traffic && now - this.lastTrafficAt > 90_000) {
        this.lastTrafficAt = now;
        const start = destinationPoint(drone, Math.random() * 360, 1800);
        const heading = (Math.atan2(drone.lon - start.lon, drone.lat - start.lat) * 180) / Math.PI;
        const speed = 45;
        this.traffic = {
          icao: `4CA${Math.floor(Math.random() * 0xfff).toString(16).toUpperCase().padStart(3, '0')}`,
          callsign: 'HEMS21',
          lat: start.lat,
          lon: start.lon,
          altMsl: drone.home.altMsl + drone.altRel + 120,
          heading: (heading + 360) % 360,
          speed,
          t: now,
          vN: speed * Math.cos((heading * Math.PI) / 180),
          vE: speed * Math.sin((heading * Math.PI) / 180),
          until: now + 80_000,
        };
      }
      const tr = this.traffic;
      if (tr) {
        tr.lat += tr.vN / 111_320;
        tr.lon += tr.vE / (111_320 * Math.cos((tr.lat * Math.PI) / 180));
        tr.t = now;
        this.send({ type: 'adsb', aircraft: [{ icao: tr.icao, callsign: tr.callsign, lat: tr.lat, lon: tr.lon, altMsl: tr.altMsl, heading: tr.heading, speed: tr.speed, t: now }] });
        if (now > tr.until) this.traffic = null;
      } else {
        this.send({ type: 'adsb', aircraft: [] });
      }
    }
    if (this.opts.payload && drone.inAir && now % 2000 < 1000) {
      this.send({
        type: 'payload',
        kind: 'environment',
        data: {
          temperatureC: Math.round((18 - drone.altRel * 0.0065 + Math.random()) * 10) / 10,
          humidityPct: Math.round(55 + Math.random() * 10),
          pm25: Math.round(8 + Math.random() * 6),
          lat: drone.lat,
          lon: drone.lon,
          altRel: Math.round(drone.altRel * 10) / 10,
        },
      });
    }
  }

  /** Post-flight: upload the on-board ULog (like syncing the SD-card log over LTE). */
  private async flightEnded(): Promise<void> {
    if (this.opts.onboardLog === false || this.logger.size < 20) {
      this.logger.reset();
      return;
    }
    const d = this.opts.drone;
    const buf = this.logger.build({ sysName: 'Athena FC', firmware: d.firmware, hardware: d.opts.model, serial: d.opts.serial || undefined, airframe: d.opts.airframe ?? null });
    this.logger.reset();
    const filename = `log_${new Date().toISOString().replace(/[:.]/g, '-')}.ulg`;
    // Sent again while the cloud says so (503 with Retry-After: the flight it belongs to is still
    // being imported) – a few times, as long as the client runs.
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(`${this.httpBase}/api/v2/link/logs`, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.opts.key}`, 'content-type': 'application/octet-stream', 'x-filename': filename },
          body: buf,
        });
        this.log(`on-board log uploaded: HTTP ${res.status}`);
        const wait = Number(res.headers.get('retry-after'));
        if (res.status !== 503 || !(wait > 0) || attempt >= 10 || this.stopped) return;
        await new Promise((r) => setTimeout(r, Math.min(wait, 300) * 1000));
        if (this.stopped) return;
      } catch (err) {
        this.log(`log upload failed: ${(err as Error).message}`);
        return;
      }
    }
  }

  private async updateFirmware(msg: Extract<LinkDownMessage, { type: 'firmware_update' }>): Promise<void> {
    const progress = (status: 'downloading' | 'verifying' | 'installing' | 'completed' | 'failed', p: number, message?: string) =>
      this.send({ type: 'firmware_progress', updateId: msg.updateId, status, progress: p, message });
    if (this.opts.drone.armed) return progress('failed', 0, 'Vehicle is armed');
    if (this.updating) return progress('failed', 0, 'Another update is in progress');
    this.updating = true;
    try {
      progress('downloading', 0);
      const res = await fetch(msg.url);
      if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
      const hash = createHash('sha256');
      let received = 0;
      let lastReport = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hash.update(value);
        received += value.length;
        const pct = msg.size ? Math.floor((received / msg.size) * 100) : 50;
        if (pct - lastReport >= 20) {
          lastReport = pct;
          progress('downloading', pct);
        }
      }
      progress('verifying', 100);
      if (hash.digest('hex') !== msg.sha256) throw new Error('checksum mismatch');
      progress('installing', 50);
      await new Promise((r) => setTimeout(r, 1500));
      this.opts.drone.firmware = msg.version;
      progress('completed', 100);
      // Reboot into the new firmware: reconnect and announce the new version.
      setTimeout(() => {
        this.ws?.close(1000, 'rebooting after update');
        this.scheduleReconnect(1000);
      }, 300);
    } catch (err) {
      progress('failed', 0, (err as Error).message);
    } finally {
      this.updating = false;
    }
  }
}
