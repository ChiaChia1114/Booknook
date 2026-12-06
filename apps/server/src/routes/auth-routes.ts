import type { FastifyInstance } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import { Nullable } from '../lib/schema';
import type { ApiTokenCreatedDto, ApiTokenDto } from '@athena-sky/shared';
import { isRole } from '@athena-sky/shared';
import type { AppContext } from '../context';
import {
  clearSessionCookies,
  createSession,
  orgAccess,
  requireAuth,
  setSessionCookies,
} from '../auth/auth';
import { hashPassword, randomToken, sha256Hex, verifyPassword } from '../lib/crypto';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../lib/errors';
import { nowIso, uuid } from '../lib/util';
import { buildMe, createOrganisation } from '../orgs/org-service';

const Email = Type.String({ format: 'email', maxLength: 200 });
const Password = Type.String({ minLength: 8, maxLength: 200 });

const SignupBody = Type.Object({
  email: Email,
  password: Password,
  name: Type.String({ minLength: 1, maxLength: 100 }),
  organisationName: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
  inviteToken: Type.Optional(Type.String({ minLength: 10, maxLength: 200 })),
});
const SignupConfirmBody = Type.Object({
  token: Type.String({ minLength: 10, maxLength: 200 }),
  password: Type.String({ minLength: 1, maxLength: 200, description: 'The password chosen at sign-up' }),
});
const LoginBody = Type.Object({ email: Email, password: Type.String({ minLength: 1, maxLength: 200 }) });
const ResetRequestBody = Type.Object({ email: Email });
const ResetConfirmBody = Type.Object({ token: Type.String({ minLength: 10, maxLength: 200 }), password: Password });
const ChangePasswordBody = Type.Object({ currentPassword: Type.String({ minLength: 1, maxLength: 200 }), newPassword: Password });
const ProfileBody = Type.Object({ name: Type.String({ minLength: 1, maxLength: 100 }) });
const TokenBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 100 }),
  orgId: Type.Optional(Nullable(Type.String({ format: 'uuid' }))),
  expiresInDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
});
const InviteAcceptBody = Type.Object({ token: Type.String({ minLength: 10, maxLength: 200 }) });

const tag = { tags: ['auth'] };
/**
 * Password reset links open at once for an account (each sent by e-mail, each valid an hour): asked
 * for again past them, none is added – nor sent – until one ends.
 */
export const OPEN_RESETS_KEPT = 5;
/** API tokens an account keeps at most (expired ones too, until revoked). */
export const MAX_USER_TOKENS = 100;

interface InvitationRow {
  id: string;
  org_id: string;
  email: string;
  role: string;
  expires_at: string;
  accepted_at: string | null;
  org_name: string;
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db, config } = ctx;
  const authLimit = { rateLimit: { max: config.authRateLimitPerMin, timeWindow: '1 minute' } };

  /** Logs the account in: a new session – the sessions it ends (see `createSession`) lose their live connections. */
  const startSession = (userId: string, req: Parameters<typeof createSession>[3]) => {
    const session = createSession(db, config, userId, req);
    for (const id of session.ended) ctx.hub.closeAuth(id);
    return session;
  };

  const findInvitation = (token: string): InvitationRow | undefined =>
    db.get<InvitationRow>(
      `SELECT i.id, i.org_id, i.email, i.role, i.expires_at, i.accepted_at, o.name AS org_name
         FROM invitations i JOIN organisations o ON o.id = i.org_id WHERE i.token_hash = ?`,
      sha256Hex(token),
    );

  const usableInvitation = (inv: InvitationRow | undefined): inv is InvitationRow =>
    !!inv && !inv.accepted_at && new Date(inv.expires_at).getTime() > Date.now() && isRole(inv.role);

  app.post<{ Body: Static<typeof SignupBody> }>(
    '/api/v2/auth/signup',
    {
      schema: {
        ...tag,
        summary:
          'Create an account. With e-mail confirmation (default when SMTP is configured) a self-service sign-up answers 202 and the account is created from the link in the e-mail; the answer is the same whether or not the address is registered.',
        body: SignupBody,
      },
      config: authLimit,
    },
    async (req, reply) => {
      const { email, password, name, organisationName, inviteToken } = req.body;
      let invitation: InvitationRow | undefined;
      if (inviteToken) {
        // The invitation was sent to this address, so it is confirmed – and only its holder learns
        // that the address already has an account (which then accepts the invitation instead).
        invitation = findInvitation(inviteToken);
        if (!usableInvitation(invitation)) throw badRequest('Invitation is invalid or has expired');
        if (invitation.email.toLowerCase() !== email.toLowerCase()) throw badRequest('Invitation was issued for a different e-mail address');
      } else if (config.signupConfirmEmail) {
        // Answered at once and the same way for every address: the work (and any mail server
        // error) happens after the response.
        afterResponse('sign-up e-mail', () => requestSignupConfirmation(email, password, name.trim(), organisationName?.trim() || null));
        reply.code(202);
        return { confirmationRequired: true, email };
      }
      // Without e-mail delivery an address cannot be confirmed: the account is created at once and
      // an address that is already registered is reported (rate limited).
      if (db.get('SELECT 1 FROM users WHERE email = ?', email)) throw conflict('An account with this e-mail already exists');
      const userId = uuid();
      const passwordHash = await hashPassword(password);
      db.tx(() => {
        db.run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)', userId, email, name.trim(), passwordHash, nowIso());
        if (invitation) {
          db.run('INSERT INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)', invitation.org_id, userId, invitation.role, nowIso());
          db.run('UPDATE invitations SET accepted_at = ? WHERE id = ?', nowIso(), invitation.id);
          db.run('DELETE FROM invitations WHERE org_id = ? AND accepted_at IS NULL AND lower(email) = lower(?)', invitation.org_id, invitation.email);
        } else {
          createOrganisation(db, organisationName?.trim() || `${name.trim()}'s organisation`, userId);
        }
      });
      const session = startSession(userId, req);
      setSessionCookies(reply, config, session);
      reply.code(201);
      return { ...buildMe(db, userId), csrfToken: session.csrf };
    },
  );

  /** Sign-up requests kept per address (each with its own link). */
  const PENDING_SIGNUPS_KEPT = 5;

  /** Runs address-dependent work after the response has been sent; failures are logged. */
  const afterResponse = (what: string, work: () => Promise<void>) => {
    setImmediate(() => {
      work().catch((err) => app.log.error({ err }, `${what} failed`));
    });
  };

  /**
   * Self-service sign-up with e-mail confirmation: a new address gets a link that creates the
   * account; an address that already has one gets a note saying so (with log-in and password
   * reset links). It runs after the response, so the caller learns nothing either way.
   */
  const requestSignupConfirmation = async (email: string, password: string, name: string, organisationName: string | null) => {
    const passwordHash = await hashPassword(password);
    const existing = db.get<{ name: string }>('SELECT name FROM users WHERE email = ?', email);
    if (existing) {
      await ctx.mailer.send(
        email,
        'Your Athena-sky account',
        `Hello ${existing.name},\n\nSomeone – hopefully you – tried to create an Athena-sky account with this e-mail address, but it already has one.\n\nLog in: ${config.publicUrl}/login\nForgot your password? ${config.publicUrl}/forgot-password\n\nIf this was not you, you can ignore this e-mail.`,
      );
      return;
    }
    const token = randomToken('', 32);
    db.tx(() => {
      // Each request keeps its own link and details (someone else signing up with this address
      // does not replace them); the newest few are kept.
      db.run('DELETE FROM pending_signups WHERE expires_at < ?', nowIso());
      db.run(
        `DELETE FROM pending_signups WHERE email = ? AND id NOT IN (SELECT id FROM pending_signups WHERE email = ? ORDER BY created_at DESC, rowid DESC LIMIT ${PENDING_SIGNUPS_KEPT - 1})`,
        email,
        email,
      );
      db.run(
        'INSERT INTO pending_signups (id, email, name, password_hash, organisation_name, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        sha256Hex(token),
        email,
        name,
        passwordHash,
        organisationName,
        new Date(Date.now() + 24 * 3_600_000).toISOString(),
        nowIso(),
      );
    });
    const link = `${config.publicUrl}/signup/confirm?token=${encodeURIComponent(token)}`;
    try {
      await ctx.mailer.send(
        email,
        'Confirm your Athena-sky account',
        `Hello ${name},\n\nConfirm your e-mail address to create your Athena-sky account (the link is valid for 24 hours; you will be asked for the password you chose when signing up):\n${link}\n\nIf you did not sign up, you can ignore this e-mail.`,
      );
    } catch (err) {
      // A link never sent ends: it would take the place of one sent among the newest kept.
      db.run('DELETE FROM pending_signups WHERE id = ?', sha256Hex(token));
      throw err;
    }
  };

  app.post<{ Body: Static<typeof SignupConfirmBody> }>(
    '/api/v2/auth/signup/confirm',
    { schema: { ...tag, summary: 'Create the account of a confirmed sign-up (link from the confirmation e-mail) and log in', body: SignupConfirmBody }, config: authLimit },
    async (req, reply) => {
      const id = sha256Hex(req.body.token);
      const p = db.get<{ email: string; name: string; password_hash: string; organisation_name: string | null; expires_at: string }>(
        'SELECT email, name, password_hash, organisation_name, expires_at FROM pending_signups WHERE id = ?',
        id,
      );
      if (!p || new Date(p.expires_at).getTime() < Date.now()) throw badRequest('This confirmation link is invalid or has expired – please sign up again');
      const taken = () => {
        db.run('DELETE FROM pending_signups WHERE email = ?', p.email);
        return conflict('An account with this e-mail already exists – log in instead');
      };
      if (db.get('SELECT 1 FROM users WHERE email = ?', p.email)) throw taken();
      // The link proves the address, the password proves who asked for this account: someone
      // who signed up with another person's address cannot have the link confirmed for them.
      if (!(await verifyPassword(req.body.password, p.password_hash))) {
        throw badRequest('This is not the password chosen when signing up with this link – if you did not sign up yourself, ignore the e-mail, or sign up again');
      }
      const userId = uuid();
      // Checked again after the password check (another confirmation may have created the
      // account meanwhile): the account is created once, the other confirmation is told so.
      db.tx(() => {
        if (db.get('SELECT 1 FROM users WHERE email = ?', p.email) || !db.get('SELECT 1 FROM pending_signups WHERE id = ?', id)) throw taken();
        db.run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)', userId, p.email, p.name, p.password_hash, nowIso());
        createOrganisation(db, p.organisation_name || `${p.name}'s organisation`, userId);
        db.run('DELETE FROM pending_signups WHERE email = ?', p.email);
      });
      const session = startSession(userId, req);
      setSessionCookies(reply, config, session);
      reply.code(201);
      return { ...buildMe(db, userId), csrfToken: session.csrf };
    },
  );

  app.post<{ Body: Static<typeof LoginBody> }>(
    '/api/v2/auth/login',
    { schema: { ...tag, summary: 'Log in with e-mail and password', body: LoginBody }, config: authLimit },
    async (req, reply) => {
      const row = db.get<{ id: string; password_hash: string }>('SELECT id, password_hash FROM users WHERE email = ?', req.body.email);
      // Always run a hash to keep timing similar for unknown accounts.
      const ok = row ? await verifyPassword(req.body.password, row.password_hash) : (await hashPassword(req.body.password), false);
      if (!row || !ok) throw unauthorized('Invalid e-mail or password');
      const session = startSession(row.id, req);
      setSessionCookies(reply, config, session);
      return { ...buildMe(db, row.id), csrfToken: session.csrf };
    },
  );

  app.post('/api/v2/auth/logout', { schema: { ...tag, summary: 'Log out (ends the session)' } }, async (req, reply) => {
    if (req.auth?.sessionId) {
      db.run('DELETE FROM sessions WHERE id = ?', req.auth.sessionId);
      ctx.hub.closeAuth(req.auth.sessionId);
    }
    clearSessionCookies(reply, config);
    return { ok: true };
  });

  app.get('/api/v2/auth/session', { schema: { ...tag, summary: 'Session probe: never 401, tells whether the caller is logged in' } }, async (req) => {
    if (!req.auth) return { authenticated: false };
    return { authenticated: true, ...buildMe(db, req.auth.user.id), csrfToken: req.auth.csrf ?? null };
  });

  app.get('/api/v2/auth/me', { schema: { ...tag, summary: 'Current user and organisation memberships' } }, async (req) => {
    const auth = requireAuth(req);
    return { ...buildMe(db, auth.user.id), csrfToken: auth.csrf ?? null };
  });

  app.patch<{ Body: Static<typeof ProfileBody> }>(
    '/api/v2/auth/me',
    { schema: { ...tag, summary: 'Update profile', body: ProfileBody } },
    async (req) => {
      const auth = requireAuth(req);
      db.run('UPDATE users SET name = ? WHERE id = ?', req.body.name.trim(), auth.user.id);
      return buildMe(db, auth.user.id);
    },
  );

  app.post<{ Body: Static<typeof ChangePasswordBody> }>(
    '/api/v2/auth/password/change',
    { schema: { ...tag, summary: 'Change password', body: ChangePasswordBody }, config: authLimit },
    async (req) => {
      const auth = requireAuth(req);
      const row = db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', auth.user.id)!;
      if (!(await verifyPassword(req.body.currentPassword, row.password_hash))) throw badRequest('Current password is incorrect');
      const hash = await hashPassword(req.body.newPassword);
      // End every other session (and their live sockets) and every reset link sent before.
      const others = db.tx(() => {
        db.run('UPDATE users SET password_hash = ? WHERE id = ?', hash, auth.user.id);
        db.run('DELETE FROM password_resets WHERE user_id = ?', auth.user.id);
        const ids = db.all<{ id: string }>('SELECT id FROM sessions WHERE user_id = ? AND id != ?', auth.user.id, auth.sessionId ?? '');
        db.run('DELETE FROM sessions WHERE user_id = ? AND id != ?', auth.user.id, auth.sessionId ?? '');
        return ids;
      });
      for (const o of others) ctx.hub.closeAuth(o.id);
      return { ok: true };
    },
  );

  app.post<{ Body: Static<typeof ResetRequestBody> }>(
    '/api/v2/auth/password/reset',
    { schema: { ...tag, summary: 'Request a password reset e-mail', body: ResetRequestBody }, config: authLimit },
    async (req) => {
      const email = req.body.email;
      // Same response, at once, whether or not the account exists: the lookup and the e-mail
      // happen after the answer (so neither its timing nor a mail server error tells).
      afterResponse('password reset e-mail', async () => {
        const user = db.get<{ id: string; email: string; name: string }>('SELECT id, email, name FROM users WHERE email = ?', email);
        if (!user) return;
        const token = randomToken('', 32);
        // The account's links used or expired end; at most OPEN_RESETS_KEPT open at once (asked for
        // more often, no more e-mails are sent until one ends).
        const added = db.tx(() => {
          db.run('DELETE FROM password_resets WHERE user_id = ? AND (used_at IS NOT NULL OR expires_at <= ?)', user.id, nowIso());
          if (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ?', user.id)!.n >= OPEN_RESETS_KEPT) return false;
          db.run('INSERT INTO password_resets (id, user_id, expires_at) VALUES (?, ?, ?)', sha256Hex(token), user.id, new Date(Date.now() + 3_600_000).toISOString());
          return true;
        });
        if (!added) return;
        const link = `${config.publicUrl}/reset-password?token=${encodeURIComponent(token)}`;
        try {
          await ctx.mailer.send(
            user.email,
            'Athena-sky password reset',
            `Hello ${user.name},\n\nUse the link below to choose a new password (valid for 1 hour):\n${link}\n\nIf you did not request this, you can ignore this e-mail.`,
          );
        } catch (err) {
          // A link never sent ends: it would count toward the open ones for an hour.
          db.run('DELETE FROM password_resets WHERE id = ?', sha256Hex(token));
          throw err;
        }
      });
      return { ok: true };
    },
  );

  app.post<{ Body: Static<typeof ResetConfirmBody> }>(
    '/api/v2/auth/password/reset/confirm',
    { schema: { ...tag, summary: 'Set a new password with a reset token', body: ResetConfirmBody }, config: authLimit },
    async (req) => {
      const id = sha256Hex(req.body.token);
      const row = db.get<{ user_id: string; expires_at: string; used_at: string | null }>(
        'SELECT user_id, expires_at, used_at FROM password_resets WHERE id = ?',
        id,
      );
      const invalid = () => badRequest('Reset link is invalid or has expired');
      if (!row || row.used_at || new Date(row.expires_at).getTime() < Date.now()) throw invalid();
      const hash = await hashPassword(req.body.password);
      // Used once: checked again (another use of the link may have ended it meanwhile). It and the
      // account's other links end with the account's sessions.
      const sessions = db.tx(() => {
        if (db.run('DELETE FROM password_resets WHERE id = ? AND used_at IS NULL', id).changes === 0) throw invalid();
        db.run('UPDATE users SET password_hash = ? WHERE id = ?', hash, row.user_id);
        db.run('DELETE FROM password_resets WHERE user_id = ?', row.user_id);
        const ids = db.all<{ id: string }>('SELECT id FROM sessions WHERE user_id = ?', row.user_id);
        db.run('DELETE FROM sessions WHERE user_id = ?', row.user_id);
        return ids;
      });
      for (const sess of sessions) ctx.hub.closeAuth(sess.id);
      return { ok: true };
    },
  );

  // --- Invitations (public lookup + accept for existing accounts) ---------------------------

  app.get<{ Params: { token: string } }>(
    '/api/v2/invitations/:token',
    { schema: { tags: ['organisations'], summary: 'Look up an invitation (public)' }, config: authLimit },
    async (req) => {
      const inv = findInvitation(req.params.token);
      if (!usableInvitation(inv)) throw notFound('Invitation');
      return { organisationName: inv.org_name, email: inv.email, role: inv.role, expiresAt: inv.expires_at };
    },
  );

  app.post<{ Body: Static<typeof InviteAcceptBody> }>(
    '/api/v2/invitations/accept',
    { schema: { tags: ['organisations'], summary: 'Accept an invitation with the current account', body: InviteAcceptBody } },
    async (req) => {
      const auth = requireAuth(req);
      const inv = findInvitation(req.body.token);
      if (!usableInvitation(inv)) throw badRequest('Invitation is invalid or has expired');
      if (inv.email.toLowerCase() !== auth.user.email.toLowerCase()) throw forbidden('Invitation was issued for a different e-mail address');
      db.tx(() => {
        db.run(
          'INSERT INTO memberships (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (org_id, user_id) DO NOTHING',
          inv.org_id,
          auth.user.id,
          inv.role,
          nowIso(),
        );
        db.run('UPDATE invitations SET accepted_at = ? WHERE id = ?', nowIso(), inv.id);
        // Other pending invitations to the same organisation are used up with this one.
        db.run('DELETE FROM invitations WHERE org_id = ? AND accepted_at IS NULL AND lower(email) = lower(?)', inv.org_id, inv.email);
      });
      return buildMe(db, auth.user.id);
    },
  );

  // --- Personal API tokens -------------------------------------------------------------------

  const tokenDto = (r: { id: string; name: string; prefix: string; org_id: string | null; created_at: string; last_used_at: string | null; expires_at: string | null }): ApiTokenDto => ({
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    orgId: r.org_id,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    expiresAt: r.expires_at,
  });

  app.get('/api/v2/tokens', { schema: { tags: ['api tokens'], summary: 'List personal API tokens' } }, async (req) => {
    const auth = requireAuth(req);
    return db
      .all<any>('SELECT id, name, prefix, org_id, created_at, last_used_at, expires_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC', auth.user.id)
      .map(tokenDto);
  });

  app.post<{ Body: Static<typeof TokenBody> }>(
    '/api/v2/tokens',
    { schema: { tags: ['api tokens'], summary: 'Create a personal API token (shown once)', body: TokenBody } },
    async (req, reply) => {
      const auth = requireAuth(req);
      if (auth.via === 'token') throw forbidden('API tokens cannot create other API tokens');
      const orgId = req.body.orgId ?? null;
      if (orgId) orgAccess(db, req, orgId);
      if (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?', auth.user.id)!.n >= MAX_USER_TOKENS) {
        throw conflict(`An account keeps at most ${MAX_USER_TOKENS} API tokens – revoke one it no longer needs (an expired one too) first`);
      }
      const token = randomToken('ast_', 32);
      const id = uuid();
      const expires = req.body.expiresInDays ? new Date(Date.now() + req.body.expiresInDays * 86_400_000).toISOString() : null;
      db.run(
        'INSERT INTO api_tokens (id, user_id, org_id, name, token_hash, prefix, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        auth.user.id,
        orgId,
        req.body.name,
        sha256Hex(token),
        token.slice(0, 10),
        nowIso(),
        expires,
      );
      const row = db.get<any>('SELECT id, name, prefix, org_id, created_at, last_used_at, expires_at FROM api_tokens WHERE id = ?', id);
      reply.code(201);
      const dto: ApiTokenCreatedDto = { ...tokenDto(row), token };
      return dto;
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/v2/tokens/:id',
    { schema: { tags: ['api tokens'], summary: 'Revoke a personal API token' } },
    async (req) => {
      const auth = requireAuth(req);
      const r = db.run('DELETE FROM api_tokens WHERE id = ? AND user_id = ?', req.params.id, auth.user.id);
      if (r.changes === 0) throw notFound('API token');
      ctx.hub.closeAuth(req.params.id);
      return { ok: true };
    },
  );
}
