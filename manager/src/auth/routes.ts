import type { FastifyInstance } from 'fastify';
import { ChangePasswordSchema, LoginSchema, type MeResponse } from '@openplayer/shared';
import { badRequest, unauthorized } from '../errors.ts';
import { dummyPasswordHash, verifyPassword } from '../security/crypto.ts';
import type { UserRepository } from '../users/repository.ts';
import { toUserView } from '../users/repository.ts';
import { currentUser, requireUser, SESSION_COOKIE } from './plugin.ts';
import type { SessionStore } from './sessions.ts';

export interface AuthRouteDeps {
  users: UserRepository;
  sessions: SessionStore;
  secureCookie: boolean;
}

export async function authRoutes(app: FastifyInstance, deps: AuthRouteDeps): Promise<void> {
  const cookieOptions = {
    path: '/',
    httpOnly: true,
    secure: deps.secureCookie,
    sameSite: 'strict' as const,
  };

  app.post(
    '/api/auth/login',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const { username, password } = LoginSchema.parse(req.body);
      const user = await deps.users.findByUsername(username);
      // Always run one Argon2 verification so response time does not reveal valid usernames.
      const ok = await verifyPassword(password, user?.password_hash ?? (await dummyPasswordHash()));
      if (!user || !ok || user.disabled === 1) {
        req.log.warn({ username }, 'failed login');
        throw unauthorized('invalid username or password');
      }
      const { token, csrfToken } = await deps.sessions.create(user.id);
      reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: Math.floor(deps.sessions.ttlMs / 1000) });
      req.log.info({ userId: user.id }, 'login');
      const body: MeResponse = { user: toUserView(user), csrfToken };
      return body;
    },
  );

  app.post('/api/auth/logout', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await deps.sessions.destroy(token);
    reply.clearCookie(SESSION_COOKIE, cookieOptions);
    return { ok: true };
  });

  app.get('/api/auth/me', { preHandler: requireUser }, async (req) => {
    const body: MeResponse = { user: toUserView(currentUser(req)), csrfToken: req.csrfToken! };
    return body;
  });

  // Any user can change their own password; all their other sessions end.
  app.post(
    '/api/auth/password',
    { preHandler: requireUser, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const me = currentUser(req);
      const { currentPassword, newPassword } = ChangePasswordSchema.parse(req.body);
      if (!(await verifyPassword(currentPassword, me.password_hash))) throw badRequest('current password is wrong');
      await deps.users.update(me.id, { password: newPassword });
      await deps.sessions.destroyAllForUser(me.id);
      const { token, csrfToken } = await deps.sessions.create(me.id);
      reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: Math.floor(deps.sessions.ttlMs / 1000) });
      const body: MeResponse = { user: toUserView((await deps.users.findById(me.id))!), csrfToken };
      return body;
    },
  );
}
