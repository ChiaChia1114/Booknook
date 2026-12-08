/**
 * Sending a drone's on-board flight log to the cloud (`POST /api/v2/link/logs`, see
 * docs/LINK_PROTOCOL.md) – again, later, while that may still get it stored:
 *  - the cloud asks for it later: `503` with `Retry-After` (the flight it belongs to is still being
 *    imported) – sent again after that long;
 *  - nothing came back: the connection failed or was cut half way (the server restarting, the
 *    mobile link gone) – or the cloud could not take it just now (another 5xx, 408, 429): sent again
 *    after a while, longer each time.
 * Sending the same file again is safe: one stored already is answered `200` with `duplicate: true`.
 * Any other answer is final – stored (2xx), or refused (another 4xx: not a log, its drone being
 * deleted, …) – and so is the last of `attempts` tries, or the client stopping.
 */

export interface OnboardLogUpload {
  /** The cloud's HTTP(S) base, e.g. `https://cloud.example.com`. */
  base: string;
  /** The drone's link key. */
  key: string;
  /** The log's file name (`X-Filename`). */
  filename: string;
  body: Uint8Array;
  /** Tries at most this many times (default 10). */
  attempts?: number;
  /** How long to wait before try `attempt + 1` when the cloud gives no `Retry-After` (ms; default 5 s, doubling, at most 60 s). */
  backoffMs?: (attempt: number) => number;
  /** Whether to give up now (the client stopped). */
  stopped?: () => boolean;
  log?: (line: string) => void;
  /** How it waits (tests). */
  sleep?: (ms: number) => Promise<void>;
}

/** What came of it: the last answer's HTTP status (null: none came), how many tries it took, and whether the cloud has the log. */
export interface OnboardLogResult {
  status: number | null;
  attempts: number;
  stored: boolean;
}

/** Answers after which the log is sent again: the cloud could not take it now. */
const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
/** The longest `Retry-After` heeded (s). */
const MAX_RETRY_AFTER_S = 300;

const defaultBackoff = (attempt: number): number => Math.min(60_000, 5000 * 2 ** (attempt - 1));
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function sendOnboardLog(u: OnboardLogUpload): Promise<OnboardLogResult> {
  const attempts = Math.max(1, u.attempts ?? 10);
  const backoff = u.backoffMs ?? defaultBackoff;
  const sleep = u.sleep ?? defaultSleep;
  let status: number | null = null;
  for (let n = 1; ; n++) {
    let wait: number;
    try {
      const res = await fetch(`${u.base}/api/v2/link/logs`, {
        method: 'POST',
        headers: { authorization: `Bearer ${u.key}`, 'content-type': 'application/octet-stream', 'x-filename': u.filename },
        body: u.body,
      });
      status = res.status;
      // Read to its end: the connection is free again.
      await res.arrayBuffer().catch(() => undefined);
      u.log?.(`on-board log uploaded: HTTP ${res.status}`);
      if (res.ok) return { status, attempts: n, stored: true };
      if (!RETRY_STATUSES.has(res.status)) return { status, attempts: n, stored: false };
      const after = Number(res.headers.get('retry-after'));
      wait = after > 0 ? Math.min(after, MAX_RETRY_AFTER_S) * 1000 : backoff(n);
    } catch (err) {
      // No answer: whether the cloud stored it is not known – sending it again is safe.
      status = null;
      u.log?.(`on-board log upload failed: ${(err as Error).message}`);
      wait = backoff(n);
    }
    if (n >= attempts || u.stopped?.()) return { status, attempts: n, stored: false };
    await sleep(wait);
    if (u.stopped?.()) return { status, attempts: n, stored: false };
  }
}
