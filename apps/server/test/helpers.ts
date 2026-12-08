import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { loadConfig, type Config } from '../src/config';
import { buildApp, type BuildOptions } from '../src/app';
import type { AppContext } from '../src/context';
import { Db, type Param } from '../src/db/database';
import { MIGRATIONS } from '../src/db/schema';
import type { FastifyInstance } from 'fastify';
import type { LinkClient } from '@athena-sky/simulator';

process.removeAllListeners('warning');

export interface TestServer {
  app: FastifyInstance;
  ctx: AppContext;
  baseUrl: string;
  wsBase: string;
  dataDir: string;
  port: number;
  /** Stops the server and deletes its data (kept when the data directory was given). */
  close(): Promise<void>;
}

/** The indexes migration 26 creates – dropped to make a database as it was before it. */
const MIGRATION_26_INDEXES = [...(MIGRATIONS[25] as string).matchAll(/CREATE INDEX (\w+)/g)].map((m) => m[1]!);

/** Makes the database as it was before migration 35: without the tasks done once at a start (`startup_tasks`). */
export function undoMigration35(db: Db): void {
  db.run('DROP TABLE startup_tasks');
}

/**
 * Makes the database as it was before migration 30 (and those after it): notifications without the
 * indexes of the unresolved ones and of a category, a drone's by the drone alone; a flight's images
 * by the flight alone; an organisation's firmware updates by the organisation alone (and a drone's
 * not by time).
 */
export function undoMigration30(db: Db): void {
  undoMigration35(db);
  db.run('DROP INDEX notifications_unresolved');
  db.run('DROP INDEX notifications_org_category');
  db.run('DROP INDEX notifications_drone');
  db.run('CREATE INDEX notifications_drone ON notifications(drone_id) WHERE drone_id IS NOT NULL');
  db.run('DROP INDEX payload_images_flight');
  db.run('CREATE INDEX payload_images_flight ON payload_images(flight_id)');
  db.run('DROP INDEX firmware_updates_drone_time');
  db.run('DROP INDEX firmware_updates_org');
  db.run('CREATE INDEX firmware_updates_org ON firmware_updates(org_id)');
  db.run('DROP INDEX api_tokens_user');
  db.run('DROP INDEX password_resets_user');
}

/** Makes the database as it was before migration 29: without the counts of the lists, their triggers and the index of the authorisations of a status. */
export function undoMigration29(db: Db): void {
  undoMigration30(db);
  for (const trigger of ['audit_log_counted', 'audit_log_uncounted', 'authorizations_counted', 'authorizations_recounted', 'authorizations_uncounted']) db.run(`DROP TRIGGER ${trigger}`);
  db.run('DROP TABLE list_counts');
  db.run('DROP INDEX authorizations_org_status_list');
}

/** Makes the database as it was before migration 28 (and those after it): without the R*Tree of public reservations, its triggers and the boxes. */
export function undoMigration28(db: Db): void {
  undoMigration29(db);
  for (const trigger of ['authorizations_public_added', 'authorizations_public_changed', 'authorizations_public_removed', 'organisations_public_name']) db.run(`DROP TRIGGER ${trigger}`);
  db.run('DROP TABLE public_reservations');
  db.run('DROP TABLE change_counters');
  for (const column of ['min_lat', 'max_lat', 'min_lon', 'max_lon']) db.run(`ALTER TABLE authorizations DROP COLUMN ${column}`);
}

/** Makes the database as it was before migration 26 (and those after it): without its indexes, its trigger and its column. */
export function undoMigration26(db: Db): void {
  undoMigration28(db);
  for (const index of MIGRATION_26_INDEXES) db.run(`DROP INDEX ${index}`);
  db.run('DROP TRIGGER drones_authorizations_kept');
  db.run('ALTER TABLE authorizations DROP COLUMN drone_deleted');
}

/**
 * Starts a server on a fresh data directory – or on `dataDir` and `port` to start it again
 * after a restart (drones then reconnect by themselves).
 */
export async function startServer(opts: BuildOptions & { config?: Partial<Config>; dataDir?: string; port?: number } = {}): Promise<TestServer> {
  const { config: overrides, dataDir: given, port: fixedPort, ...build } = opts;
  const dataDir = given ?? mkdtempSync(join(tmpdir(), 'athena-test-'));
  const config = loadConfig(
    { ATHENA_TERRAIN_URL: 'off', ATHENA_WEATHER_URL: 'off', ATHENA_GEOCODER_URL: 'off', ATHENA_IMAGERY_URL: 'off' },
    { dataDir, port: 0, host: '127.0.0.1', authRateLimitPerMin: 10_000, logLevel: 'warn', webDist: null, linkLossGraceS: 2, ...overrides },
  );
  const { app, ctx } = await buildApp(config, { logger: false, allowPrivateTargets: true, ...build });
  await app.listen({ host: '127.0.0.1', port: fixedPort ?? 0 });
  const port = (app.server.address() as AddressInfo).port;
  config.publicUrl = `http://127.0.0.1:${port}`;
  return {
    app,
    ctx,
    baseUrl: config.publicUrl,
    wsBase: `ws://127.0.0.1:${port}`,
    dataDir,
    port,
    async close() {
      await app.close();
      if (!given) rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/**
 * The CPU time of this process so far (ms) – exact for the calling thread (the server's event loop:
 * the kernel brings its time up to date when asked), the process's other threads (the collector's
 * helpers, the checkpoint worker) counted as their scheduler ticks come, which can only add to it.
 * (A thread's own clock, `process.threadCpuUsage`, is brought up to date at its ticks alone, 4 ms
 * apart here: a 1 ms stretch reads 0 or 4 ms.) Tests run in a process of their own.
 */
export const threadCpuMs = (): number => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};

/**
 * How long the calling thread (the server's event loop, and the clients' in a test) has waited so
 * far for a CPU while ready to run (ms): the time other processes kept it from running, as the
 * kernel counts it (`/proc/thread-self/schedstat`, its second field, in ns) – 0 where it is not
 * counted (the time is then not taken off).
 */
export const runQueueWaitMs = (): number => {
  try {
    return Number(readFileSync('/proc/thread-self/schedstat', 'utf8').split(' ')[1]) / 1e6 || 0;
  } catch {
    return 0;
  }
};

/**
 * The longest stretch of the event loop's work while `f` runs (ms): the CPU time of its thread
 * between two of its turns, bounded by the wall time between them – another process taking the
 * CPU meanwhile is not counted.
 */
export async function blockedWhile<T>(f: () => Promise<T>): Promise<{ value: T; blocked: number }> {
  (globalThis as { gc?: () => void }).gc?.();
  await new Promise((r) => setTimeout(r, 20));
  let blocked = 0;
  let last = performance.now();
  let lastCpu = threadCpuMs();
  const gap = () => {
    const now = performance.now();
    const cpu = threadCpuMs();
    blocked = Math.max(blocked, Math.min(now - last, cpu - lastCpu));
    last = now;
    lastCpu = cpu;
  };
  let on = true;
  const tick = () => {
    gap();
    if (on) setImmediate(tick);
  };
  setImmediate(tick);
  try {
    const value = await f();
    gap();
    return { value, blocked };
  } finally {
    on = false;
  }
}

/** A statement run through a database: its time (ms of CPU, bounded by the wall time) and the rows it gave. */
export interface Ran {
  sql: string;
  ms: number;
  rows: number;
}

/**
 * Runs `f` (a request) watching the statements run through `db` meanwhile – how long each took, the
 * rows it gave – and how long the event loop was held at most (see blockedWhile).
 */
export async function watched<T>(db: Db, f: () => Promise<T>): Promise<{ value: T; blocked: number; ran: Ran[]; longest: number }> {
  const ran: Ran[] = [];
  const own = db as unknown as Record<string, unknown>;
  for (const k of ['get', 'all', 'run'] as const) {
    const orig = Db.prototype[k] as (this: Db, sql: string, ...args: Param[]) => unknown;
    own[k] = (sql: string, ...args: Param[]) => {
      const wall = performance.now();
      const cpu = threadCpuMs();
      const out = orig.call(db, sql, ...args);
      ran.push({ sql, ms: Math.min(performance.now() - wall, threadCpuMs() - cpu), rows: Array.isArray(out) ? out.length : out ? 1 : 0 });
      return out;
    };
  }
  try {
    const { value, blocked } = await blockedWhile(f);
    return { value, blocked, ran, longest: Math.max(0, ...ran.map((r) => r.ms)) };
  } finally {
    for (const k of ['get', 'all', 'run'] as const) delete own[k];
  }
}

/**
 * `watched`, tried again (up to three times) while the event loop was held `bounds.blocked` or more
 * or a statement took `bounds.statement` or more – the try that held it least: a busy machine
 * (another process on the core, a collection) lengthens one now and then; work done in one long
 * statement is long every time. For requests that change nothing.
 */
export async function watchedLeast<T>(db: Db, f: () => Promise<T>, bounds: { blocked: number; statement: number }): Promise<{ value: T; blocked: number; ran: Ran[]; longest: number }> {
  const over = (r: { blocked: number; longest: number }) => Math.max(r.blocked / bounds.blocked, r.longest / bounds.statement);
  let least: { value: T; blocked: number; ran: Ran[]; longest: number } | null = null;
  for (let i = 0; i < 3 && !(least && over(least) < 1); i++) {
    const r = await watched(db, f);
    if (!least || over(r) < over(least)) least = r;
  }
  return least!;
}

export interface Session {
  cookie: string;
  csrf: string;
  userId: string;
  orgId: string;
  email: string;
}

let counter = 0;

/** Signs up a new user (with a personal organisation) and returns the session. */
export async function signup(app: FastifyInstance, extra: Record<string, unknown> = {}): Promise<Session> {
  counter++;
  const email = (extra.email as string) ?? `user${counter}-${Date.now()}@example.com`;
  const res = await app.inject({ method: 'POST', url: '/api/v2/auth/signup', payload: { email, password: 'correct-horse-battery', name: `User ${counter}`, ...extra } });
  if (res.statusCode !== 201) throw new Error(`signup failed: ${res.statusCode} ${res.body}`);
  const body = res.json();
  return { cookie: cookieHeader(res.headers['set-cookie']), csrf: body.csrfToken, userId: body.user.id, orgId: body.memberships[0]?.orgId, email };
}

export function cookieHeader(setCookie: string | string[] | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  return list.map((c) => c.split(';')[0]).join('; ');
}

/** Records every command sent through the hub (also those of automated loops, which are not audited). */
export function recordCommands(ctx: AppContext) {
  const log: { userId: string; droneId: string; command: string; delivered: boolean; at: number }[] = [];
  const hub = ctx.hub;
  const orig = hub.sendCommand.bind(hub);
  hub.sendCommand = (async (...args: Parameters<typeof orig>) => {
    // A start checked against the airspace first is sent by the hub calling itself again (once
    // checked): one command, logged once.
    if (args[6]?.airspaceChecked) return orig(...args);
    const at = Date.now();
    const r = await orig(...args);
    log.push({ userId: args[2].id, droneId: args[1], command: args[3], delivered: r.delivered, at });
    return r;
  }) as typeof hub.sendCommand;
  return { log, restore: () => void (hub.sendCommand = orig) };
}

/**
 * Cuts a simulated drone's data link: the drone flies on by itself, out of reach (its client does
 * not reconnect) until `back` connects it again.
 */
export function cutDataLink(client: LinkClient): { back(): void } {
  const link = client as unknown as { stopped: boolean; backoffMs: number; ws: { terminate(): void } | null; connect(): void };
  link.stopped = true;
  link.ws?.terminate();
  return {
    back: () => {
      link.stopped = false;
      link.backoffMs = 1000;
      link.connect();
    },
  };
}

/**
 * A simulated drone's data link goes silent – out of radio range: nothing passes either way (no
 * telemetry, no answers, no pongs) while its connection stays open; the cloud can tell only from
 * the silence (its keepalive closes the connection after 15–30 s, and the drone does not connect
 * again until `back`). The drone notices too (its data-link failsafe). `back` ends the silence –
 * over the same connection while that is open. `pongs`: the drone's link computer still answers
 * the cloud's keepalive pings while nothing of the drone passes either way (its flight controller
 * cut off from it, say) – its connection is not closed.
 */
export function stallDataLink(client: LinkClient, opts: { pongs?: boolean } = {}): { back(): void } {
  const link = client as unknown as { stopped: boolean; backoffMs: number; ws: WebSocket | null; connect(): void; opts: { drone: { setLink(up: boolean): void } } };
  const ws = link.ws!;
  const own = ws as unknown as Record<string, unknown>;
  const emit = ws.emit;
  link.stopped = true;
  own.send = () => {};
  if (!opts.pongs) own.pong = () => {};
  own.emit = function (this: WebSocket, event: string, ...args: unknown[]) {
    return event === 'message' || (event === 'ping' && !opts.pongs) ? false : emit.call(this, event, ...args);
  };
  link.opts.drone.setLink(false);
  return {
    back: () => {
      delete own.send;
      if (!opts.pongs) delete own.pong;
      delete own.emit;
      link.stopped = false;
      link.backoffMs = 1000;
      if (ws.readyState === WebSocket.OPEN) link.opts.drone.setLink(true);
      else link.connect();
    },
  };
}

/**
 * What a simulated drone tells of where it is in its mission goes nowhere – all else it says passes –
 * until `back`.
 */
export function dropProgress(client: LinkClient): { back(): void } {
  const ws = (client as unknown as { ws: { send(data: unknown, ...rest: unknown[]): void } }).ws;
  const own = ws as unknown as Record<string, unknown>;
  const send = ws.send;
  const filter = (data: unknown, ...rest: unknown[]): void => {
    if (typeof data === 'string' && data.includes('"type":"mission_progress"')) return;
    send.call(ws, data, ...rest);
  };
  own.send = filter;
  return {
    back: () => {
      if (own.send === filter) delete own.send;
    },
  };
}

/** Invites `member` into the admin's organisation and accepts the invitation as `member`. */
export async function addMember(app: FastifyInstance, admin: Session, member: Session, role: string, orgId = admin.orgId): Promise<void> {
  const inv = await api(app, admin)('POST', `/api/v2/organisations/${orgId}/members`, { email: member.email, role });
  if (inv.statusCode !== 201) throw new Error(`invite failed: ${inv.statusCode} ${inv.body}`);
  const token = new URL(inv.json().invitation.acceptUrl).searchParams.get('invite');
  const ok = await api(app, member)('POST', '/api/v2/invitations/accept', { token });
  if (ok.statusCode !== 200) throw new Error(`accept failed: ${ok.statusCode} ${ok.body}`);
}

/** Authenticated request helper (cookie session + CSRF). */
export function api(app: FastifyInstance, s: Session) {
  return async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { cookie: s.cookie, 'x-csrf-token': s.csrf },
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
    return res;
  };
}

/** Builds a multipart/form-data body. */
export function multipart(fields: Record<string, string>, files: { field: string; filename: string; content: Buffer; type?: string }[]) {
  const boundary = `----athena${Math.random().toString(16).slice(2)}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  for (const f of files) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.filename}"\r\nContent-Type: ${f.type ?? 'application/octet-stream'}\r\n\r\n`));
    parts.push(f.content, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Polls `fn` (sync or async) until it returns a truthy value. */
export function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 20_000, intervalMs = 50): Promise<T> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      let v: T | undefined | null | false;
      try {
        v = await fn();
      } catch (err) {
        return reject(err);
      }
      if (v) return resolve(v);
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(() => void tick(), intervalMs);
    };
    void tick();
  });
}

/** A Live WebSocket viewer that records every message. */
export class Viewer {
  readonly messages: any[] = [];
  readonly frames: Buffer[] = [];
  readonly ws: WebSocket;
  readonly opened: Promise<void>;

  constructor(url: string, headers: Record<string, string>) {
    this.ws = new WebSocket(url, { headers });
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      this.ws.once('error', reject);
    });
    this.ws.on('message', (data, isBinary) => {
      if (isBinary) this.frames.push(data as Buffer);
      else this.messages.push(JSON.parse(data.toString()));
    });
  }

  send(msg: unknown): void {
    this.ws.send(JSON.stringify(msg));
  }

  find(pred: (m: any) => boolean): any {
    return this.messages.find(pred);
  }

  wait(pred: (m: any) => boolean, timeoutMs = 20_000): Promise<any> {
    return waitFor(() => this.messages.find(pred), timeoutMs);
  }

  close(): void {
    this.ws.close();
  }
}
