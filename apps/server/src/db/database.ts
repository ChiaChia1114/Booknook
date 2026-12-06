import { chmodSync, closeSync, openSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { MIGRATIONS } from './schema';

export type SqlValue = string | number | bigint | null | Uint8Array;
export type Param = SqlValue | boolean | undefined;

const toSql = (v: Param): SqlValue => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);

/**
 * Thin synchronous wrapper around node:sqlite with a statement cache,
 * boolean/undefined parameter coercion and nested transactions (savepoints).
 */
export class Db {
  readonly raw: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();
  private txDepth = 0;

  constructor(file: string) {
    // The database holds the organisations' data: readable by the server's user only. SQLite
    // gives the WAL and shared-memory files the database file's permissions.
    if (file !== ':memory:') {
      closeSync(openSync(file, 'a', 0o600));
      try {
        chmodSync(file, 0o600);
      } catch {
        // e.g. a file system without POSIX permissions
      }
    }
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    if (file !== ':memory:') this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  get<T = Record<string, unknown>>(sql: string, ...params: Param[]): T | undefined {
    return this.stmt(sql).get(...params.map(toSql)) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: Param[]): T[] {
    return this.stmt(sql).all(...params.map(toSql)) as T[];
  }

  run(sql: string, ...params: Param[]): { changes: number } {
    const r = this.stmt(sql).run(...params.map(toSql));
    return { changes: Number(r.changes) };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /** Runs fn inside a transaction (savepoint when nested). Rolls back on throw. */
  tx<T>(fn: () => T): T {
    const name = `sp${this.txDepth}`;
    this.raw.exec(this.txDepth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
    this.txDepth++;
    try {
      const result = fn();
      this.txDepth--;
      this.raw.exec(this.txDepth === 0 ? 'COMMIT' : `RELEASE ${name}`);
      return result;
    } catch (err) {
      this.txDepth--;
      this.raw.exec(this.txDepth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
      throw err;
    }
  }

  migrate(): void {
    this.raw.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    const row = this.get<{ version: number }>('SELECT version FROM schema_version');
    let version = row?.version ?? 0;
    if (!row) this.run('INSERT INTO schema_version (version) VALUES (0)');
    for (let i = version; i < MIGRATIONS.length; i++) {
      this.tx(() => {
        const migration = MIGRATIONS[i]!;
        if (typeof migration === 'string') this.raw.exec(migration);
        else migration(this);
        this.run('UPDATE schema_version SET version = ?', i + 1);
      });
      version = i + 1;
    }
  }

  /** The thread that checkpoints the WAL (see `checkpointInBackground`), while it runs. */
  private checkpointer: Worker | null = null;

  /**
   * Checkpoints of the write-ahead log – copying what was written into the database file – in a
   * thread of their own. SQLite makes one every ~4 MB written, in the statement that writes:
   * ~15–30 ms with the event loop held. This connection makes none (`wal_autocheckpoint = 0`);
   * the thread's connection makes one every `everyMs` (the server's writes never wait for it).
   * Should the thread stop, this connection makes them again.
   */
  checkpointInBackground(file: string, everyMs = CHECKPOINT_EVERY_MS): void {
    if (this.checkpointer) return;
    const worker = new Worker(CHECKPOINTER, { eval: true, workerData: { file, everyMs } });
    worker.unref();
    const fallBack = () => {
      if (this.checkpointer !== worker) return;
      this.checkpointer = null;
      try {
        this.raw.exec(`PRAGMA wal_autocheckpoint = ${AUTO_CHECKPOINT_PAGES}`);
      } catch {
        // closed meanwhile
      }
    };
    worker.on('error', fallBack);
    worker.on('exit', fallBack);
    this.checkpointer = worker;
    this.raw.exec('PRAGMA wal_autocheckpoint = 0');
  }

  close(): void {
    const worker = this.checkpointer;
    this.checkpointer = null;
    // The thread closes its connection (the last one closed checkpoints what is left).
    worker?.postMessage('stop');
    this.cache.clear();
    this.raw.close();
  }
}

/** How often the checkpoint thread checkpoints (ms). */
const CHECKPOINT_EVERY_MS = 500;
/** SQLite's own checkpoints: every this many pages written (its default). */
const AUTO_CHECKPOINT_PAGES = 1000;

/** The checkpoint thread (see `Db.checkpointInBackground`). */
const CHECKPOINTER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(workerData.file);
db.exec('PRAGMA busy_timeout = 0');
const timer = setInterval(() => {
  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  } catch {
    // busy or locked: the next time
  }
}, workerData.everyMs);
parentPort.on('message', (m) => {
  if (m !== 'stop') return;
  clearInterval(timer);
  try {
    db.close();
  } catch {
    // already gone
  }
  parentPort.close();
});
`;

export function openDb(file: string): Db {
  const db = new Db(file);
  db.migrate();
  if (file !== ':memory:') db.checkpointInBackground(file);
  return db;
}

/** Parses a JSON column, returning the fallback on null/invalid content. */
export function parseJson<T>(text: unknown, fallback: T): T {
  if (typeof text !== 'string' || text === '') return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}
