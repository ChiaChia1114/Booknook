/** Thin fetch wrapper for the Athena-sky REST API (cookie session + CSRF double-submit). */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

function csrfToken(): string {
  const m = /(?:^|;\s*)athena_csrf=([^;]+)/.exec(document.cookie);
  return m ? decodeURIComponent(m[1]!) : '';
}

type Query = Record<string, string | number | boolean | null | undefined>;

export function withQuery(path: string, query?: Query): string {
  if (!query) return path;
  const q = Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (q.length === 0) return path;
  return `${path}?${new URLSearchParams(q.map(([k, v]) => [k, String(v)])).toString()}`;
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

/** Paths that need no session: signing in or up (and out), invitations, the public safety map. */
const NO_SESSION = /^\/api\/v2\/(auth|invitations|public)\//;
/** The outcome of a sign-out under way (whether the session ended). */
let leaving: Promise<boolean> | null = null;
/** Signed out, and no session started since. */
let signedOut = false;

/**
 * Signs out with `end` (the request that ends the session). What the pages ask for meanwhile
 * waits for its outcome: if it failed (the session goes on), it goes out; once it succeeded, what
 * needs a session is not sent – nor anything after it until a session starts again (see
 * `sessionStarted`): the server would refuse it (401) while the pages that asked are being left.
 * Left unanswered, it shows nothing.
 */
export async function signOut(end: () => Promise<unknown>): Promise<void> {
  let settle!: (ended: boolean) => void;
  const outcome = new Promise<boolean>((resolve) => (settle = resolve));
  leaving = outcome;
  try {
    await end();
    signedOut = true;
    settle(true);
  } catch (err) {
    settle(false);
    throw err;
  } finally {
    if (leaving === outcome) leaving = null;
  }
}

/** A session started (signed in or up, an invitation accepted, found signed in): requests go out again. */
export function sessionStarted(): void {
  signedOut = false;
}

/** Whether a request to `path` may go out (see `signOut`) – once a sign-out under way is over. */
export async function mayRequest(path: string): Promise<boolean> {
  if (NO_SESSION.test(path)) return true;
  if (leaving && (await leaving)) return false;
  return !signedOut;
}

/** The answer to a request not sent: none. */
const unanswered = <T>(): Promise<T> => new Promise<T>(() => undefined);

async function handle<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T;
  const type = res.headers.get('content-type') ?? '';
  const body = type.includes('application/json') ? await res.json().catch(() => null) : await res.text();
  if (!res.ok) {
    if (res.status === 401) onUnauthorized?.();
    const b = (body && typeof body === 'object' ? body : {}) as { error?: string; message?: string; details?: unknown };
    throw new ApiError(res.status, b.error ?? 'error', b.message ?? (typeof body === 'string' && body ? body : res.statusText), b.details);
  }
  return body as T;
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; query?: Query; signal?: AbortSignal } = {}): Promise<T> {
  if (!(await mayRequest(path))) return unanswered<T>();
  const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD') headers['x-csrf-token'] = csrfToken();
  const res = await fetch(withQuery(path, opts.query), {
    method,
    headers,
    credentials: 'same-origin',
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: opts.signal,
  });
  return handle<T>(res);
}

export async function upload<T = unknown>(path: string, form: FormData): Promise<T> {
  if (!(await mayRequest(path))) return unanswered<T>();
  const res = await fetch(path, { method: 'POST', body: form, credentials: 'same-origin', headers: { 'x-csrf-token': csrfToken() } });
  return handle<T>(res);
}

/** Triggers a browser download of an API resource. */
export function download(path: string): void {
  const a = document.createElement('a');
  a.href = path;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}
