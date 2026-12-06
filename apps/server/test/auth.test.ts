import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAX_USER_SESSIONS } from '../src/auth/auth';
import { MAX_USER_TOKENS, OPEN_RESETS_KEPT } from '../src/routes/auth-routes';
import { MAX_ORG_WEBHOOKS } from '../src/routes/integration-routes';
import { addMember, api, cookieHeader, signup, startServer, undoMigration30, Viewer, waitFor, type Session, type TestServer } from './helpers';

/** How long the server's look-ups of a name take here at least (ms) – as long as they may take on a real network – and how many it made. */
const dns = vi.hoisted(() => ({ delayMs: 0, lookups: 0 }));
vi.mock('node:dns/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:dns/promises')>();
  const lookup = (async (...args: Parameters<typeof real.lookup>) => {
    dns.lookups++;
    if (dns.delayMs) await new Promise((r) => setTimeout(r, dns.delayMs));
    return real.lookup(...args);
  }) as typeof real.lookup;
  return { ...real, lookup, default: { ...real, lookup } };
});

let s: TestServer;
beforeAll(async () => {
  s = await startServer();
});
afterAll(async () => {
  await s.close();
});

describe('F1 sign up, log in, password reset', () => {
  it('signs up, creates a personal organisation and returns a session', async () => {
    const u = await signup(s.app, { email: 'alice@example.com', name: 'Alice', organisationName: 'Alice Aerial' });
    expect(u.orgId).toBeTruthy();
    const me = await api(s.app, u)('GET', '/api/v2/auth/me');
    expect(me.statusCode).toBe(200);
    expect(me.json().user.email).toBe('alice@example.com');
    expect(me.json().memberships[0]).toMatchObject({ orgName: 'Alice Aerial', role: 'owner' });
  });

  it('rejects duplicate e-mail, weak passwords and invalid e-mails', async () => {
    const dup = await s.app.inject({ method: 'POST', url: '/api/v2/auth/signup', payload: { email: 'alice@example.com', password: 'whatever123', name: 'X' } });
    expect(dup.statusCode).toBe(409);
    const weak = await s.app.inject({ method: 'POST', url: '/api/v2/auth/signup', payload: { email: 'b@example.com', password: 'short', name: 'X' } });
    expect(weak.statusCode).toBe(400);
    const bad = await s.app.inject({ method: 'POST', url: '/api/v2/auth/signup', payload: { email: 'not-an-email', password: 'whatever123', name: 'X' } });
    expect(bad.statusCode).toBe(400);
  });

  it('logs in and out; wrong password is 401', async () => {
    const wrong = await s.app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: { email: 'alice@example.com', password: 'nope-nope' } });
    expect(wrong.statusCode).toBe(401);
    const ok = await s.app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: { email: 'ALICE@example.com', password: 'correct-horse-battery' } });
    expect(ok.statusCode).toBe(200);
    const cookie = cookieHeader(ok.headers['set-cookie']);
    expect(cookie).toContain('athena_session=');
    const csrf = ok.json().csrfToken;
    const out = await s.app.inject({ method: 'POST', url: '/api/v2/auth/logout', headers: { cookie, 'x-csrf-token': csrf } });
    expect(out.statusCode).toBe(200);
    const me = await s.app.inject({ method: 'GET', url: '/api/v2/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(401);
  });

  it('reports the session state without a 401 (used by the web app on start-up)', async () => {
    const anon = await s.app.inject({ method: 'GET', url: '/api/v2/auth/session' });
    expect(anon.statusCode).toBe(200);
    expect(anon.json()).toEqual({ authenticated: false });
    const u = await signup(s.app);
    const res = await api(s.app, u)('GET', '/api/v2/auth/session');
    expect(res.json()).toMatchObject({ authenticated: true, user: { id: u.userId }, csrfToken: u.csrf });
    // terrain availability probe for the 3D planner (disabled in tests)
    expect((await api(s.app, u)('GET', '/api/v2/terrain')).json()).toEqual({ enabled: false });
  });

  it('enforces CSRF tokens on cookie-authenticated mutations', async () => {
    const u = await signup(s.app);
    const noToken = await s.app.inject({ method: 'POST', url: `/api/v2/organisations/${u.orgId}/fleets`, headers: { cookie: u.cookie }, payload: { name: 'F' } });
    expect(noToken.statusCode).toBe(403);
    const wrong = await s.app.inject({ method: 'POST', url: `/api/v2/organisations/${u.orgId}/fleets`, headers: { cookie: u.cookie, 'x-csrf-token': 'x' }, payload: { name: 'F' } });
    expect(wrong.statusCode).toBe(403);
    const good = await api(s.app, u)('POST', `/api/v2/organisations/${u.orgId}/fleets`, { name: 'F' });
    expect(good.statusCode).toBe(201);
  });

  it('resets a forgotten password via the e-mailed link', async () => {
    const u = await signup(s.app, { email: 'reset@example.com' });
    const req = await s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset', payload: { email: 'reset@example.com' } });
    expect(req.statusCode).toBe(200);
    // unknown accounts get the same answer
    const unknown = await s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset', payload: { email: 'nobody@example.com' } });
    expect(unknown.statusCode).toBe(200);
    const mail = await waitFor(() => s.ctx.db.get<{ body: string }>("SELECT body FROM outbox WHERE to_addr = 'reset@example.com' ORDER BY created_at DESC"));
    const token = decodeURIComponent(/token=([^\s]+)/.exec(mail.body)![1]!);
    const bad = await s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset/confirm', payload: { token: 'x'.repeat(20), password: 'new-password-1' } });
    expect(bad.statusCode).toBe(400);
    const ok = await s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset/confirm', payload: { token, password: 'new-password-1' } });
    expect(ok.statusCode).toBe(200);
    // old sessions are revoked, token cannot be reused
    expect((await api(s.app, u)('GET', '/api/v2/auth/me')).statusCode).toBe(401);
    expect((await s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset/confirm', payload: { token, password: 'other-password-2' } })).statusCode).toBe(400);
    const login = await s.app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: { email: 'reset@example.com', password: 'new-password-1' } });
    expect(login.statusCode).toBe(200);
  });

  it('answers a password reset at once and the same way, whether or not the account exists or mail can be sent', async () => {
    await signup(s.app, { email: 'slowmail@example.com' });
    const real = s.ctx.mailer;
    const sent: string[] = [];
    try {
      // A slow mail server: the answer does not wait for it (nor tells that a mail is sent).
      s.ctx.mailer = { send: async (to) => void (await new Promise((r) => setTimeout(r, 400)), sent.push(to)) };
      const t0 = Date.now();
      const known = await s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset', payload: { email: 'slowmail@example.com' } });
      expect(Date.now() - t0).toBeLessThan(250);
      const unknown = await s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset', payload: { email: 'nobody-here@example.com' } });
      expect([known.statusCode, unknown.statusCode]).toEqual([200, 200]);
      expect(known.body).toBe(unknown.body);
      await waitFor(() => sent.includes('slowmail@example.com'));
      // A failing mail server: still the same answer (the failure is logged) – and the link it could
      // not send ends (it would count toward the open ones for an hour).
      const links = () => s.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM password_resets WHERE user_id = (SELECT id FROM users WHERE email = 'slowmail@example.com')")!.n;
      expect(links()).toBe(1);
      let failed = 0;
      s.ctx.mailer = {
        send: async () => {
          failed++;
          throw new Error('SMTP unreachable');
        },
      };
      const down = await s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset', payload: { email: 'slowmail@example.com' } });
      expect(down.statusCode).toBe(200);
      expect(down.body).toBe(unknown.body);
      await waitFor(() => (failed === 1 && links() === 1) || undefined);
      // However often it fails: none stays.
      for (let i = 0; i < OPEN_RESETS_KEPT + 2; i++) await s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset', payload: { email: 'slowmail@example.com' } });
      await waitFor(() => (failed === OPEN_RESETS_KEPT + 3 && links() === 1) || undefined);
    } finally {
      s.ctx.mailer = real;
    }
    expect(sent).toEqual(['slowmail@example.com']);
  });

  it('changes the password with the current password', async () => {
    const u = await signup(s.app);
    const call = api(s.app, u);
    expect((await call('POST', '/api/v2/auth/password/change', { currentPassword: 'wrong-one', newPassword: 'brand-new-pass' })).statusCode).toBe(400);
    expect((await call('POST', '/api/v2/auth/password/change', { currentPassword: 'correct-horse-battery', newPassword: 'brand-new-pass' })).statusCode).toBe(200);
    expect((await call('GET', '/api/v2/auth/me')).statusCode).toBe(200);
  });
});

describe("F1 an account's sessions, reset links, API tokens and an organisation's webhooks are bounded", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const sessionsOf = (userId: string) => s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', userId)!.n;
  /** Sessions stored as a login stores them (their tokens unknown), `created` ms ago, expiring in `expires` ms. */
  const storeSessions = (userId: string, n: number, created: number, expires: number) => {
    for (let i = 0; i < n; i++) {
      s.ctx.db.run(
        'INSERT INTO sessions (id, user_id, csrf, created_at, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
        randomUUID(),
        userId,
        'c',
        iso(Date.now() - created + i),
        iso(Date.now() + expires),
        'test',
        '127.0.0.1',
      );
    }
  };
  const login = (email: string, password = 'correct-horse-battery') => s.app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: { email, password } });
  /** The code and reason a live connection is closed with: "session ended" when what ended its session closed it (the live connections' own periodic check says "authentication expired"). */
  const closedWith = (v: Viewer) => new Promise<[number, string]>((r) => v.ws.on('close', (code: number, reason: Buffer) => r([code, reason.toString()])));

  it(`keeps an account's newest ${MAX_USER_SESSIONS} sessions: logging in past them ends the oldest (its live connection too) and the expired ones`, async () => {
    const u = await signup(s.app, { email: 'many-logins@example.com' });
    // The sign-up's session (the oldest, from two hours ago) watches live.
    s.ctx.db.run('UPDATE sessions SET created_at = ? WHERE user_id = ?', iso(Date.now() - 7_200_000), u.userId);
    const watching = new Viewer(`${s.wsBase}/api/v2/live?org=${u.orgId}`, { cookie: u.cookie, origin: s.baseUrl });
    await watching.opened;
    await watching.wait((m) => m.type === 'hello');
    const closed = closedWith(watching);
    // Newer ones (as logins on other devices stored them), and expired ones.
    storeSessions(u.userId, MAX_USER_SESSIONS - 1, 60_000, 86_400_000);
    storeSessions(u.userId, 3, 1_000, -1_000);
    expect(sessionsOf(u.userId)).toBe(MAX_USER_SESSIONS + 3);
    const res = await login('many-logins@example.com');
    expect(res.statusCode).toBe(200);
    // Closed by the login that ended its session (not later, by the live connections' own checks).
    expect(await closed).toEqual([4401, 'session ended']);
    expect(sessionsOf(u.userId)).toBe(MAX_USER_SESSIONS);
    expect((await api(s.app, u)('GET', '/api/v2/auth/me')).statusCode).toBe(401);
    expect(s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at <= ?', u.userId, iso(Date.now()))!.n).toBe(0);
    const latest = { cookie: cookieHeader(res.headers['set-cookie']), csrf: res.json().csrfToken };
    expect((await api(s.app, { ...u, ...latest })('GET', '/api/v2/auth/me')).statusCode).toBe(200);
    // Again: still the newest of them, this login's kept.
    const oldest = () => s.ctx.db.get<{ id: string }>('SELECT id FROM sessions WHERE user_id = ? ORDER BY created_at, rowid LIMIT 1', u.userId)!.id;
    const before = oldest();
    expect((await login('many-logins@example.com')).statusCode).toBe(200);
    expect(sessionsOf(u.userId)).toBe(MAX_USER_SESSIONS);
    expect(s.ctx.db.get('SELECT 1 FROM sessions WHERE id = ?', before)).toBeUndefined();
    expect((await api(s.app, { ...u, ...latest })('GET', '/api/v2/auth/me')).statusCode).toBe(200);
    // Another account's are not touched.
    const other = await signup(s.app);
    storeSessions(other.userId, 5, 1_000, -1_000);
    expect((await login('many-logins@example.com')).statusCode).toBe(200);
    expect(sessionsOf(other.userId)).toBe(6);
  });

  it(`sends at most ${OPEN_RESETS_KEPT} reset links open at once; a link works once and ends the others, as a password change does`, async () => {
    const email = 'reset-often@example.com';
    const u = await signup(s.app, { email });
    const mails = () => s.ctx.db.all<{ body: string }>('SELECT body FROM outbox WHERE to_addr = ? ORDER BY created_at, rowid', email);
    const links = () => s.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ?', u.userId)!.n;
    const ask = () => s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset', payload: { email } });
    const tokenOf = (body: string) => decodeURIComponent(/token=([^\s]+)/.exec(body)![1]!);
    const confirm = (token: string, password: string) => s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset/confirm', payload: { token, password } });
    for (let i = 0; i < OPEN_RESETS_KEPT + 3; i++) expect((await ask()).statusCode).toBe(200);
    // The asks past them are answered the same, but nothing is added or sent.
    await waitFor(() => mails().length >= OPEN_RESETS_KEPT || undefined);
    await new Promise((r) => setTimeout(r, 100));
    expect(mails()).toHaveLength(OPEN_RESETS_KEPT);
    expect(links()).toBe(OPEN_RESETS_KEPT);
    // One expires: another can be sent (the expired one ends).
    s.ctx.db.run('UPDATE password_resets SET expires_at = ? WHERE rowid = (SELECT MIN(rowid) FROM password_resets WHERE user_id = ?)', iso(Date.now() - 1), u.userId);
    expect((await ask()).statusCode).toBe(200);
    await waitFor(() => mails().length === OPEN_RESETS_KEPT + 1 || undefined);
    expect(links()).toBe(OPEN_RESETS_KEPT);
    // Two uses of one link at once: one sets the password.
    const tokens = mails().map((m) => tokenOf(m.body));
    const both = await Promise.all([confirm(tokens[1]!, 'first-new-pass'), confirm(tokens[1]!, 'second-new-pass')]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    const winner = both[0]!.statusCode === 200 ? 'first-new-pass' : 'second-new-pass';
    expect((await login(email, winner)).statusCode).toBe(200);
    expect((await login(email, winner === 'first-new-pass' ? 'second-new-pass' : 'first-new-pass')).statusCode).toBe(401);
    // The others sent before end with it.
    expect(links()).toBe(0);
    for (const t of tokens) expect((await confirm(t, 'third-new-pass')).statusCode).toBe(400);
    // A password changed ends those sent before it too.
    const res = await login(email, winner);
    const session = { ...u, cookie: cookieHeader(res.headers['set-cookie']), csrf: res.json().csrfToken };
    expect((await ask()).statusCode).toBe(200);
    await waitFor(() => links() === 1 || undefined);
    const sent = tokenOf(mails().at(-1)!.body);
    expect((await api(s.app, session)('POST', '/api/v2/auth/password/change', { currentPassword: winner, newPassword: 'changed-pass-4' })).statusCode).toBe(200);
    expect(links()).toBe(0);
    expect((await confirm(sent, 'fifth-new-pass')).statusCode).toBe(400);
    expect((await login(email, 'changed-pass-4')).statusCode).toBe(200);
  });

  it('a password change closes the live connections of the sessions it ends at once – its own stays open; a reset link used closes them all', async () => {
    const email = 'live-sessions@example.com';
    const u = await signup(s.app, { email });
    const res = await login(email);
    const other: Session = { ...u, cookie: cookieHeader(res.headers['set-cookie']), csrf: res.json().csrfToken };
    const watch = async (who: Session) => {
      const v = new Viewer(`${s.wsBase}/api/v2/live?org=${u.orgId}`, { cookie: who.cookie, origin: s.baseUrl });
      await v.opened;
      await v.wait((m) => m.type === 'hello');
      return v;
    };
    const own = await watch(u);
    const others = await watch(other);
    const othersClosed = closedWith(others);
    expect((await api(s.app, u)('POST', '/api/v2/auth/password/change', { currentPassword: 'correct-horse-battery', newPassword: 'changed-live-pass' })).statusCode).toBe(200);
    expect(await othersClosed).toEqual([4401, 'session ended']);
    expect((await api(s.app, other)('GET', '/api/v2/auth/me')).statusCode).toBe(401);
    expect(own.ws.readyState).toBe(own.ws.OPEN);
    expect((await api(s.app, u)('GET', '/api/v2/auth/me')).statusCode).toBe(200);
    // A reset link used: every session of the account ends, the one that asked for nothing too.
    const ownClosed = closedWith(own);
    expect((await s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset', payload: { email } })).statusCode).toBe(200);
    const mail = await waitFor(() => s.ctx.db.get<{ body: string }>('SELECT body FROM outbox WHERE to_addr = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', email));
    const token = decodeURIComponent(/token=([^\s]+)/.exec(mail.body)![1]!);
    expect((await s.app.inject({ method: 'POST', url: '/api/v2/auth/password/reset/confirm', payload: { token, password: 'reset-live-pass' } })).statusCode).toBe(200);
    expect(await ownClosed).toEqual([4401, 'session ended']);
    expect((await api(s.app, u)('GET', '/api/v2/auth/me')).statusCode).toBe(401);
    expect((await login(email, 'reset-live-pass')).statusCode).toBe(200);
  });

  it(`keeps at most ${MAX_USER_TOKENS} API tokens an account (expired ones too, until revoked)`, async () => {
    const u = await signup(s.app);
    const call = api(s.app, u);
    for (let i = 0; i < MAX_USER_TOKENS; i++) expect((await call('POST', '/api/v2/tokens', { name: `t${i}`, ...(i === 0 ? { expiresInDays: 1 } : {}) })).statusCode).toBe(201);
    // The first one expired: still counted (and listed) until revoked.
    s.ctx.db.run("UPDATE api_tokens SET expires_at = ? WHERE user_id = ? AND name = 't0'", iso(Date.now() - 1), u.userId);
    const refused = await call('POST', '/api/v2/tokens', { name: 'one too many' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toBe(`An account keeps at most ${MAX_USER_TOKENS} API tokens – revoke one it no longer needs (an expired one too) first`);
    const listed = (await call('GET', '/api/v2/tokens')).json() as { id: string; name: string }[];
    expect(listed).toHaveLength(MAX_USER_TOKENS);
    expect((await call('DELETE', `/api/v2/tokens/${listed.find((t) => t.name === 't0')!.id}`)).statusCode).toBe(200);
    expect((await call('POST', '/api/v2/tokens', { name: 'in its place' })).statusCode).toBe(201);
    // Another account's are its own.
    expect((await api(s.app, await signup(s.app))('POST', '/api/v2/tokens', { name: 'first' })).statusCode).toBe(201);
  });

  it(`keeps at most ${MAX_ORG_WEBHOOKS} webhooks an organisation – counted with the address checked, however many are added at once`, async () => {
    const u = await signup(s.app);
    const call = api(s.app, u);
    const add = (i: number, host = '8.8.8.8') => call('POST', `/api/v2/organisations/${u.orgId}/webhooks`, { url: `https://${host}/hook-${i}`, events: ['flight.ended'] });
    for (let i = 0; i < MAX_ORG_WEBHOOKS - 5; i++) expect((await add(i)).statusCode).toBe(201);
    // Added at once by name: each waits for its address to be looked up and checked (a name never found –
    // RFC 2606 – looked up as slowly as on a real network), all of them counted before any was added.
    s.ctx.allowPrivateTargets = false;
    dns.delayMs = 300;
    const at = await Promise.all(Array.from({ length: 12 }, (_, i) => add(100 + i, `hooks-${i}.athena.invalid`))).finally(() => {
      dns.delayMs = 0;
      s.ctx.allowPrivateTargets = true;
    });
    expect(at.filter((r) => r.statusCode === 201)).toHaveLength(5);
    const refused = at.filter((r) => r.statusCode === 409);
    expect(refused).toHaveLength(7);
    expect(refused[0]!.json().message).toBe(`An organisation keeps at most ${MAX_ORG_WEBHOOKS} webhooks – delete one it no longer needs first`);
    const hooks = (await call('GET', `/api/v2/organisations/${u.orgId}/webhooks`)).json() as { id: string }[];
    expect(hooks).toHaveLength(MAX_ORG_WEBHOOKS);
    expect((await call('DELETE', `/api/v2/organisations/${u.orgId}/webhooks/${hooks[0]!.id}`)).statusCode).toBe(200);
    expect((await add(200)).statusCode).toBe(201);
    expect((await add(201)).statusCode).toBe(409);
    // Refused before its address is looked up.
    s.ctx.allowPrivateTargets = false;
    const lookups = dns.lookups;
    try {
      expect((await add(202, 'one-more.athena.invalid')).statusCode).toBe(409);
    } finally {
      s.ctx.allowPrivateTargets = true;
    }
    expect(dns.lookups).toBe(lookups);
  });

  it('ends what an earlier release kept without bound (migration 30): expired sessions, those beyond the newest of an account, used or expired reset links', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'athena-accounts-'));
    try {
      const first = await startServer({ dataDir });
      const a = await signup(first.app, { email: 'old-a@example.com' });
      const b = await signup(first.app, { email: 'old-b@example.com' });
      undoMigration30(first.ctx.db);
      first.ctx.db.run('UPDATE schema_version SET version = 29');
      // As an earlier release kept them: every login's session, expired ones, every reset link.
      const store = (userId: string, n: number, created: number, expires: number) => {
        for (let i = 0; i < n; i++) {
          first.ctx.db.run('INSERT INTO sessions (id, user_id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', randomUUID(), userId, 'c', iso(Date.now() - created + i), iso(Date.now() + expires));
        }
      };
      store(a.userId, 150, 3_600_000, 86_400_000);
      store(a.userId, 20, 60_000, -1_000);
      store(b.userId, 30, 3_600_000, 86_400_000);
      const reset = (userId: string, expires: number, used: string | null) =>
        first.ctx.db.run('INSERT INTO password_resets (id, user_id, expires_at, used_at) VALUES (?, ?, ?, ?)', randomUUID(), userId, iso(Date.now() + expires), used);
      for (let i = 0; i < 40; i++) reset(a.userId, i % 2 ? -1_000 : 3_600_000, i % 4 === 0 ? iso(Date.now()) : null);
      // Its newest sessions: the sign-up's (now) and the newest stored.
      const newest = first.ctx.db.all<{ id: string }>('SELECT id FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC, rowid DESC LIMIT 100', a.userId, iso(Date.now())).map((r) => r.id);
      await first.close();
      const second = await startServer({ dataDir });
      try {
        const kept = second.ctx.db.all<{ id: string }>('SELECT id FROM sessions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC', a.userId).map((r) => r.id);
        expect(kept).toEqual(newest);
        expect(second.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', b.userId)!.n).toBe(31);
        // Reset links: those open (neither used nor expired) only.
        expect(second.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ?', a.userId)!.n).toBe(10);
        expect(second.ctx.db.get('SELECT 1 FROM password_resets WHERE used_at IS NOT NULL OR expires_at <= ?', iso(Date.now()))).toBeUndefined();
        // The sign-up's sessions are among those kept: they work.
        expect((await api(second.app, a)('GET', '/api/v2/auth/me')).statusCode).toBe(200);
        expect((await api(second.app, b)('GET', '/api/v2/auth/me')).statusCode).toBe(200);
        // Read by the account: the indexes of migration 30.
        const plan = (sql: string, ...args: string[]) => second.ctx.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((r) => r.detail).join(' | ');
        expect(plan('SELECT id FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC', a.userId)).toMatch(/api_tokens_user/);
        expect(plan('SELECT COUNT(*) FROM password_resets WHERE user_id = ?', a.userId)).toMatch(/password_resets_user/);
      } finally {
        await second.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('F1 sign-up with e-mail confirmation (SMTP configured)', () => {
  let c: TestServer;
  beforeAll(async () => {
    c = await startServer({ config: { signupConfirmEmail: true } });
  });
  afterAll(async () => {
    await c.close();
  });
  const signupReq = (email: string, extra: Record<string, unknown> = {}) =>
    c.app.inject({ method: 'POST', url: '/api/v2/auth/signup', payload: { email, password: 'correct-horse-battery', name: 'Nina Newcomer', ...extra } });
  const mails = (to: string) => c.ctx.db.all<{ subject: string; body: string }>('SELECT subject, body FROM outbox WHERE to_addr = ? ORDER BY rowid', to);
  /** The newest e-mail to the address, waiting for the n-th one (sent after the response). */
  const lastMail = async (to: string, n = 1) => (await waitFor(() => mails(to).length >= n && mails(to)))[mails(to).length - 1]!;
  /** Signs up and follows the confirmation link. */
  const register = async (email: string, name: string): Promise<Session> => {
    await signupReq(email, { name });
    const token = decodeURIComponent(/token=([^\s]+)/.exec((await lastMail(email)).body)![1]!);
    const res = await c.app.inject({ method: 'POST', url: '/api/v2/auth/signup/confirm', payload: { token, password: 'correct-horse-battery' } });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    return { cookie: cookieHeader(res.headers['set-cookie']), csrf: body.csrfToken, userId: body.user.id, orgId: body.memberships[0]?.orgId, email };
  };

  it('creates the account only from the e-mailed link – and never tells whether an address is registered', async () => {
    const existing = await register('taken@example.com', 'Theo Taken');
    const fresh = await signupReq('nina@example.com', { organisationName: 'Nina Aerial' });
    const taken = await signupReq('taken@example.com');
    // Same status and body shape either way, no session.
    expect([fresh.statusCode, taken.statusCode]).toEqual([202, 202]);
    expect(fresh.json()).toEqual({ confirmationRequired: true, email: 'nina@example.com' });
    expect(taken.json()).toEqual({ confirmationRequired: true, email: 'taken@example.com' });
    expect(fresh.headers['set-cookie']).toBeUndefined();
    expect(taken.headers['set-cookie']).toBeUndefined();
    // The owner of the registered address is told so by e-mail; their account is untouched.
    expect(await lastMail('taken@example.com', 2)).toMatchObject({ subject: 'Your Athena-sky account', body: expect.stringContaining('already has one') });
    expect((await api(c.app, existing)('GET', '/api/v2/auth/me')).statusCode).toBe(200);
    // The new address has no account until it is confirmed.
    expect(c.ctx.db.get("SELECT 1 FROM users WHERE email = 'nina@example.com'")).toBeUndefined();
    expect((await c.app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: { email: 'nina@example.com', password: 'correct-horse-battery' } })).statusCode).toBe(401);
    const mail = await lastMail('nina@example.com');
    expect(mail.subject).toBe('Confirm your Athena-sky account');
    const token = decodeURIComponent(/signup\/confirm\?token=([^\s]+)/.exec(mail.body)![1]!);
    expect((await c.app.inject({ method: 'POST', url: '/api/v2/auth/signup/confirm', payload: { token: 'x'.repeat(30), password: 'correct-horse-battery' } })).statusCode).toBe(400);
    // The link alone is not enough: the password chosen at sign-up goes with it.
    expect((await c.app.inject({ method: 'POST', url: '/api/v2/auth/signup/confirm', payload: { token } })).statusCode).toBe(400);
    expect((await c.app.inject({ method: 'POST', url: '/api/v2/auth/signup/confirm', payload: { token, password: 'not-my-password' } })).json().message).toMatch(/not the password chosen when signing up/);
    const ok = await c.app.inject({ method: 'POST', url: '/api/v2/auth/signup/confirm', payload: { token, password: 'correct-horse-battery' } });
    expect(ok.statusCode).toBe(201);
    expect(cookieHeader(ok.headers['set-cookie'])).toContain('athena_session=');
    expect(ok.json()).toMatchObject({ user: { email: 'nina@example.com', name: 'Nina Newcomer' }, memberships: [{ orgName: 'Nina Aerial', role: 'owner' }] });
    // A link works once; the password chosen at sign-up is the account's password.
    expect((await c.app.inject({ method: 'POST', url: '/api/v2/auth/signup/confirm', payload: { token, password: 'correct-horse-battery' } })).statusCode).toBe(400);
    expect((await c.app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: { email: 'nina@example.com', password: 'correct-horse-battery' } })).statusCode).toBe(200);
  });

  it('keeps no link it could not send', async () => {
    const real = c.ctx.mailer;
    let failed = 0;
    const pending = () => c.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM pending_signups WHERE email = 'unsent@example.com'")!.n;
    try {
      c.ctx.mailer = {
        send: async () => {
          failed++;
          throw new Error('SMTP unreachable');
        },
      };
      expect((await signupReq('unsent@example.com')).statusCode).toBe(202);
      await waitFor(() => (failed === 1 && pending() === 0) || undefined);
    } finally {
      c.ctx.mailer = real;
    }
    // Sent: kept.
    expect((await signupReq('unsent@example.com')).statusCode).toBe(202);
    await lastMail('unsent@example.com');
    expect(pending()).toBe(1);
  });

  it('creates the account of whoever owns the address – not of someone who signed up with it later, and lets an invitation create the account at once', async () => {
    const confirm = (token: string, password: string) => c.app.inject({ method: 'POST', url: '/api/v2/auth/signup/confirm', payload: { token, password } });
    const linkOf = async (n: number) => decodeURIComponent(/token=([^\s]+)/.exec((await lastMail('twice@example.com', n)).body)![1]!);
    // Alice signs up; Eve then signs up with Alice's address (her own name and password).
    await signupReq('twice@example.com', { name: 'Alice Owner', password: 'alice-password-1' });
    const alices = await linkOf(1);
    await signupReq('twice@example.com', { name: 'Eve Intruder', password: 'eve-password-12' });
    const eves = await linkOf(2);
    // Alice clicking the link of Eve's request does not create Eve's account: her password does not fit it.
    expect((await confirm(eves, 'alice-password-1')).statusCode).toBe(400);
    // Her own link still works, with her details.
    const ok = await confirm(alices, 'alice-password-1');
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ user: { name: 'Alice Owner' }, memberships: [{ orgName: "Alice Owner's organisation" }] });
    // Confirming one request ends the others.
    expect((await confirm(eves, 'eve-password-12')).statusCode).toBe(400);
    expect((await c.app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: { email: 'twice@example.com', password: 'eve-password-12' } })).statusCode).toBe(401);
    expect((await c.app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: { email: 'twice@example.com', password: 'alice-password-1' } })).statusCode).toBe(200);
    // Confirmed twice at the same moment (a double click, or two links): one account, and the
    // other confirmation is told to log in – not an error of the server.
    for (const [addr, links] of [['double@example.com', 1], ['pair@example.com', 2]] as const) {
      for (let k = 0; k < links; k++) await signupReq(addr, { name: 'Dana Double', password: 'dana-password-1' });
      const tokens = await Promise.all(Array.from({ length: links }, async (_, k) => decodeURIComponent(/token=([^\s]+)/.exec((await lastMail(addr, k + 1)).body)![1]!)));
      const both = await Promise.all([confirm(tokens[0]!, 'dana-password-1'), confirm(tokens[links - 1]!, 'dana-password-1')]);
      expect(both.map((r) => r.statusCode).sort(), addr).toEqual([201, 409]);
      expect(both.find((r) => r.statusCode === 409)!.json().message).toBe('An account with this e-mail already exists – log in instead');
      expect(c.ctx.db.all('SELECT id FROM users WHERE email = ?', addr)).toHaveLength(1);
    }
    // The invitation was sent to the address: no further confirmation.
    const admin = await register('boss@example.com', 'Bea Boss');
    const invited = await api(c.app, admin)('POST', `/api/v2/organisations/${admin.orgId}/members`, { email: 'crew@example.com', role: 'pilot' });
    expect(invited.statusCode).toBe(201);
    // The link goes to the invited mailbox only: the inviter could otherwise create the account
    // of an address they do not own (or learn whether it has one).
    expect(invited.json().invitation.acceptUrl).toBeUndefined();
    const invite = decodeURIComponent(/invite=([^\s]+)/.exec((await lastMail('crew@example.com')).body)![1]!);
    const joined = await signupReq('crew@example.com', { inviteToken: invite });
    expect(joined.statusCode).toBe(201);
    expect(joined.json().memberships[0]).toMatchObject({ orgId: admin.orgId, role: 'pilot' });
  });
});

describe('F10 API tokens', () => {
  it('creates, uses, scopes and revokes personal API tokens', async () => {
    const u = await signup(s.app);
    const other = await api(s.app, u)('POST', '/api/v2/organisations', { name: 'Second org' });
    const secondOrg = other.json().id;
    const created = await api(s.app, u)('POST', '/api/v2/tokens', { name: 'CI', orgId: u.orgId });
    expect(created.statusCode).toBe(201);
    const token = created.json().token as string;
    expect(token.startsWith('ast_')).toBe(true);
    const auth = { authorization: `Bearer ${token}` };
    // bearer requests need no CSRF token
    const fleet = await s.app.inject({ method: 'POST', url: `/api/v2/organisations/${u.orgId}/fleets`, headers: auth, payload: { name: 'API fleet' } });
    expect(fleet.statusCode).toBe(201);
    // scoped to the first organisation
    const scoped = await s.app.inject({ method: 'GET', url: `/api/v2/organisations/${secondOrg}/drones`, headers: auth });
    expect(scoped.statusCode).toBe(403);
    const list = await s.app.inject({ method: 'GET', url: '/api/v2/organisations', headers: auth });
    expect(list.json()).toHaveLength(1);
    // tokens cannot mint tokens
    expect((await s.app.inject({ method: 'POST', url: '/api/v2/tokens', headers: auth, payload: { name: 'x' } })).statusCode).toBe(403);
    const tokens = await api(s.app, u)('GET', '/api/v2/tokens');
    expect(tokens.json()[0].prefix).toBe(token.slice(0, 10));
    expect(JSON.stringify(tokens.json())).not.toContain(token);
    expect((await api(s.app, u)('DELETE', `/api/v2/tokens/${created.json().id}`)).statusCode).toBe(200);
    expect((await s.app.inject({ method: 'GET', url: '/api/v2/auth/me', headers: auth })).statusCode).toBe(401);
  });

  it('publishes the OpenAPI schema and API root', async () => {
    const schema = await s.app.inject({ method: 'GET', url: '/api/v2/schema/' });
    expect(schema.statusCode).toBe(200);
    const doc = schema.json();
    expect(doc.openapi).toBe('3.0.3');
    expect(Object.keys(doc.paths)).toContain('/api/v2/organisations/{orgId}/drones');
    expect(Object.keys(doc.paths).length).toBeGreaterThan(60);
    const root = await s.app.inject({ method: 'GET', url: '/api/v2/' });
    expect(root.json().organisations).toMatch(/\/api\/v2\/organisations\/$/);
    const docs = await s.app.inject({ method: 'GET', url: '/api/v2/docs/' });
    expect(docs.statusCode).toBe(200);
  });
});

describe('F1.4 organisations, members, roles and isolation', () => {
  it('keeps no invitation whose e-mail could not be sent', async () => {
    const owner = await signup(s.app);
    const real = s.ctx.mailer;
    try {
      s.ctx.mailer = { send: async () => Promise.reject(new Error('SMTP unreachable')) };
      const r = await api(s.app, owner)('POST', `/api/v2/organisations/${owner.orgId}/members`, { email: 'unreached@example.com', role: 'pilot' });
      expect(r.statusCode).toBe(502);
      expect(r.json()).toMatchObject({ error: 'mail_failed' });
    } finally {
      s.ctx.mailer = real;
    }
    const pending = (await api(s.app, owner)('GET', `/api/v2/organisations/${owner.orgId}/invitations`)).json();
    expect(pending.map((i: any) => i.email)).not.toContain('unreached@example.com');
    // With the mail server back, inviting again works.
    expect((await api(s.app, owner)('POST', `/api/v2/organisations/${owner.orgId}/members`, { email: 'unreached@example.com', role: 'pilot' })).statusCode).toBe(201);
  });

  it('invites a new user who signs up with the invitation and gets the role', async () => {
    const owner = await signup(s.app);
    const inv = await api(s.app, owner)('POST', `/api/v2/organisations/${owner.orgId}/members`, { email: 'newpilot@example.com', role: 'pilot' });
    expect(inv.statusCode).toBe(201);
    const url: string = inv.json().invitation.acceptUrl;
    const token = decodeURIComponent(url.split('invite=')[1]!);
    const info = await s.app.inject({ method: 'GET', url: `/api/v2/invitations/${encodeURIComponent(token)}` });
    expect(info.json()).toMatchObject({ email: 'newpilot@example.com', role: 'pilot' });
    const wrongEmail = await s.app.inject({ method: 'POST', url: '/api/v2/auth/signup', payload: { email: 'other@example.com', password: 'whatever123', name: 'X', inviteToken: token } });
    expect(wrongEmail.statusCode).toBe(400);
    const pilot = await signup(s.app, { email: 'newpilot@example.com', inviteToken: token });
    expect(pilot.orgId).toBe(owner.orgId);
    const me = await api(s.app, pilot)('GET', '/api/v2/auth/me');
    expect(me.json().memberships).toEqual([{ orgId: owner.orgId, orgName: expect.any(String), role: 'pilot' }]);
    const members = await api(s.app, owner)('GET', `/api/v2/organisations/${owner.orgId}/members`);
    expect(members.json().map((m: any) => m.role).sort()).toEqual(['owner', 'pilot']);
  });

  it('invites existing users too (they join after accepting) and enforces the permission matrix', async () => {
    const owner = await signup(s.app);
    const viewer = await signup(s.app);
    const add = await api(s.app, owner)('POST', `/api/v2/organisations/${owner.orgId}/members`, { email: viewer.email, role: 'viewer' });
    expect(add.statusCode).toBe(201);
    // Same answer as for an unknown address: no member yet, an invitation – nothing tells whether the account exists.
    const unknown = await api(s.app, owner)('POST', `/api/v2/organisations/${owner.orgId}/members`, { email: `nobody-${Date.now()}@example.com`, role: 'viewer' });
    expect(Object.keys(add.json()).sort()).toEqual(Object.keys(unknown.json()).sort());
    expect(add.json()).toMatchObject({ member: null, invitation: { email: viewer.email, role: 'viewer' } });
    expect((await api(s.app, viewer)('GET', `/api/v2/organisations/${owner.orgId}/drones`)).statusCode).toBe(404);
    // Accepting with the invited account.
    const token = new URL(add.json().invitation.acceptUrl).searchParams.get('invite');
    expect((await api(s.app, owner)('POST', '/api/v2/invitations/accept', { token })).statusCode).toBe(403);
    expect((await api(s.app, viewer)('POST', '/api/v2/invitations/accept', { token })).statusCode).toBe(200);
    expect((await api(s.app, owner)('POST', `/api/v2/organisations/${owner.orgId}/members`, { email: viewer.email, role: 'viewer' })).statusCode).toBe(409);
    const v = api(s.app, viewer);
    expect((await v('GET', `/api/v2/organisations/${owner.orgId}/drones`)).statusCode).toBe(200);
    expect((await v('POST', `/api/v2/organisations/${owner.orgId}/drones`, { name: 'X' })).statusCode).toBe(403);
    expect((await v('POST', `/api/v2/organisations/${owner.orgId}/missions`, { name: 'M', plan: { items: [] } })).statusCode).toBe(403);
    expect((await v('POST', `/api/v2/organisations/${owner.orgId}/members`, { email: 'x@example.com', role: 'owner' })).statusCode).toBe(403);
    // a viewer may leave on their own
    expect((await v('DELETE', `/api/v2/organisations/${owner.orgId}/members/${viewer.userId}`)).statusCode).toBe(200);
    // the last owner cannot be demoted or removed
    expect((await api(s.app, owner)('PATCH', `/api/v2/organisations/${owner.orgId}/members/${owner.userId}`, { role: 'pilot' })).statusCode).toBe(400);
    expect((await api(s.app, owner)('DELETE', `/api/v2/organisations/${owner.orgId}/members/${owner.userId}`)).statusCode).toBe(400);
  });

  it('keeps only the latest invitation, and a removed member cannot come back with an old one', async () => {
    const owner = await signup(s.app);
    const eve = await signup(s.app);
    const call = api(s.app, owner);
    const tokenOf = (r: any) => new URL(r.json().invitation.acceptUrl).searchParams.get('invite');
    const asPilot = tokenOf(await call('POST', `/api/v2/organisations/${owner.orgId}/members`, { email: eve.email, role: 'pilot' }));
    const asViewer = tokenOf(await call('POST', `/api/v2/organisations/${owner.orgId}/members`, { email: eve.email, role: 'viewer' }));
    expect((await api(s.app, eve)('POST', '/api/v2/invitations/accept', { token: asPilot })).statusCode).toBe(400);
    expect((await api(s.app, eve)('POST', '/api/v2/invitations/accept', { token: asViewer })).statusCode).toBe(200);
    expect((await call('DELETE', `/api/v2/organisations/${owner.orgId}/members/${eve.userId}`)).statusCode).toBe(200);
    expect((await api(s.app, eve)('POST', '/api/v2/invitations/accept', { token: asPilot })).statusCode).toBe(400);
    expect((await api(s.app, eve)('POST', '/api/v2/invitations/accept', { token: asViewer })).statusCode).toBe(400);
    expect((await api(s.app, eve)('GET', `/api/v2/organisations/${owner.orgId}/drones`)).statusCode).toBe(404);
  });

  it('admins cannot grant or remove owners', async () => {
    const owner = await signup(s.app);
    const admin = await signup(s.app);
    await addMember(s.app, owner, admin, 'admin');
    const a = api(s.app, admin);
    expect((await a('POST', `/api/v2/organisations/${owner.orgId}/members`, { email: 'y@example.com', role: 'owner' })).statusCode).toBe(403);
    expect((await a('DELETE', `/api/v2/organisations/${owner.orgId}/members/${owner.userId}`)).statusCode).toBe(403);
    expect((await a('DELETE', `/api/v2/organisations/${owner.orgId}`)).statusCode).toBe(403);
  });

  it('isolates organisations from each other (404, not 403)', async () => {
    const a = await signup(s.app);
    const b = await signup(s.app);
    const drone = await api(s.app, a)('POST', `/api/v2/organisations/${a.orgId}/drones`, { name: 'Private drone' });
    expect(drone.statusCode).toBe(201);
    const bb = api(s.app, b);
    expect((await bb('GET', `/api/v2/organisations/${a.orgId}`)).statusCode).toBe(404);
    expect((await bb('GET', `/api/v2/organisations/${a.orgId}/drones/${drone.json().id}`)).statusCode).toBe(404);
    expect((await bb('GET', `/api/v2/organisations/${b.orgId}/drones/${drone.json().id}`)).statusCode).toBe(404);
  });

  it('records configuration changes in the audit trail', async () => {
    const owner = await signup(s.app);
    await api(s.app, owner)('POST', `/api/v2/organisations/${owner.orgId}/fleets`, { name: 'Audited fleet' });
    const log = await api(s.app, owner)('GET', `/api/v2/organisations/${owner.orgId}/audit`);
    expect(log.json().items.some((e: any) => e.action === 'fleet.create' && e.details.name === 'Audited fleet')).toBe(true);
  });
});

describe('F1.4 links to an item of another organisation', () => {
  it("says which of the caller's organisations holds a drone, flight or mission – never one of somebody else's", async () => {
    const u = await signup(s.app);
    const second = (await api(s.app, u)('POST', '/api/v2/organisations', { name: 'Locate org' })).json().id as string;
    const drone = (await api(s.app, u)('POST', `/api/v2/organisations/${second}/drones`, { name: 'Far-1', model: 'X4' })).json().id as string;
    const plan = { home: null, items: [], rallyPoints: [], geofence: null, defaultSpeed: 8, defaultAlt: 30 };
    const mission = (await api(s.app, u)('POST', `/api/v2/organisations/${second}/missions`, { name: 'Far mission', plan })).json().id as string;
    const where = async (who: Session, kind: string, id: string) => {
      const r = await api(s.app, who)('GET', `/api/v2/locate/${kind}/${id}`);
      expect(r.statusCode).toBe(200);
      return r.json().orgId as string | null;
    };
    expect(await where(u, 'drones', drone)).toBe(second);
    expect(await where(u, 'missions', mission)).toBe(second);
    // Unknown ids and other users' items: none of the caller's organisations (no hint of another).
    expect(await where(u, 'flights', '00000000-0000-4000-8000-000000000000')).toBeNull();
    const stranger = await signup(s.app);
    expect(await where(stranger, 'drones', drone)).toBeNull();
    expect(await where(stranger, 'missions', mission)).toBeNull();
    // A member of that organisation finds it too; an API token limited to another organisation does not.
    const member = await signup(s.app);
    await addMember(s.app, u, member, 'viewer', second);
    expect(await where(member, 'drones', drone)).toBe(second);
    const scoped = (await api(s.app, u)('POST', '/api/v2/tokens', { name: 'Scoped', orgId: u.orgId })).json().token as string;
    const viaToken = await s.app.inject({ method: 'GET', url: `/api/v2/locate/drones/${drone}`, headers: { authorization: `Bearer ${scoped}` } });
    expect(viaToken.json().orgId).toBeNull();
    // Not signed in: refused.
    expect((await s.app.inject({ method: 'GET', url: `/api/v2/locate/drones/${drone}` })).statusCode).toBe(401);
  });
});
