import { createHash } from 'node:crypto';
import { chmodSync, createReadStream, mkdirSync, rmSync, statSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, Writable, type Readable } from 'node:stream';
import { uuid } from './util';
import { HttpError } from './errors';

export type StorageCategory = 'logs' | 'firmware' | 'payload';

export interface StoredFile {
  storagePath: string;
  size: number;
  sha256: string;
}

/**
 * A stored file's data is put on disk every this many bytes as it is written, and at its end. Left
 * to the kernel, a big upload (a 144 MB log) is written out later in one go – and a small sync of
 * the database meanwhile (SQLite's, on the event loop: e.g. when its write-ahead log starts again)
 * waits for all of it: 50–190 ms. A few MB at a time, such a sync waits a few ms at most. (The file
 * is also on disk before the flight or update that refers to it is committed.)
 */
export const SYNC_EVERY_BYTES = 4 * 1_048_576;

/** A new file (`wx`: never one already there), written in order – its data synced every `SYNC_EVERY_BYTES` and at its end. */
class SyncedFile extends Writable {
  private handle: FileHandle | null = null;
  private unsynced = 0;

  constructor(private readonly path: string) {
    super();
  }

  override _construct(cb: (err?: Error | null) => void): void {
    open(this.path, 'wx', 0o600).then((h) => {
      this.handle = h;
      cb();
    }, cb);
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.put(chunk).then(() => cb(), cb);
  }

  override _final(cb: (err?: Error | null) => void): void {
    this.handle!.datasync().then(() => cb(), cb);
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    const h = this.handle;
    this.handle = null;
    if (!h) return cb(err);
    h.close().then(
      () => cb(err),
      () => cb(err),
    );
  }

  private async put(chunk: Buffer): Promise<void> {
    const h = this.handle!;
    for (let at = 0; at < chunk.length; ) at += (await h.write(chunk, at, chunk.length - at)).bytesWritten;
    this.unsynced += chunk.length;
    if (this.unsynced < SYNC_EVERY_BYTES) return;
    this.unsynced = 0;
    await h.datasync();
  }
}

/** Content-addressed-ish local file storage below <dataDir>/files. Paths are always server-generated. */
export class FileStorage {
  private readonly root: string;

  constructor(dataDir: string) {
    this.root = resolve(dataDir, 'files');
    for (const c of ['logs', 'firmware', 'payload'] as const) {
      mkdirSync(join(this.root, c), { recursive: true, mode: 0o700 });
      try {
        chmodSync(join(this.root, c), 0o700);
      } catch {
        // not the owner: the files are still created 0600
      }
    }
    try {
      chmodSync(this.root, 0o700);
    } catch {
      // see above
    }
  }

  /** Streams data into a new file (put on disk as it is written), computing size and SHA-256. Enforces maxBytes. */
  async save(category: StorageCategory, source: Readable, maxBytes: number): Promise<StoredFile> {
    const rel = join(category, uuid());
    const abs = this.abs(rel);
    const hash = createHash('sha256');
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        if (size > maxBytes) {
          cb(new HttpError(413, 'too_large', `File exceeds the ${Math.round(maxBytes / 1048576)} MB limit`));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(source, meter, new SyncedFile(abs));
    } catch (err) {
      rmSync(abs, { force: true });
      throw err;
    }
    return { storagePath: rel, size, sha256: hash.digest('hex') };
  }

  async saveBuffer(category: StorageCategory, data: Buffer): Promise<StoredFile> {
    const { Readable } = await import('node:stream');
    return this.save(category, Readable.from([data]), Number.MAX_SAFE_INTEGER);
  }

  abs(storagePath: string): string {
    const abs = resolve(this.root, storagePath);
    if (!abs.startsWith(this.root + sep)) throw new Error('invalid storage path');
    return abs;
  }

  stream(storagePath: string): Readable {
    return createReadStream(this.abs(storagePath));
  }

  size(storagePath: string): number {
    return statSync(this.abs(storagePath)).size;
  }

  remove(storagePath: string): void {
    rmSync(this.abs(storagePath), { force: true });
  }
}
