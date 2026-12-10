import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { canConfigure, canControl } from '@openplayer/shared';
import type { UserRow } from '../db/schema.ts';
import { forbidden, unauthorized } from '../errors.ts';
import { safeEqual } from '../security/crypto.ts';
import type { SessionStore } from './sessions.ts';

export const SESSION_COOKIE = 'op_session';
export const CSRF_HEADER = 'x-csrf-token';

declare module 'fastify' {
  interface FastifyRequest {
    user: UserRow | null;
    csrfToken: string | null;
  }
}

export interface AuthOptions {
  sessions: SessionStore;
  allowedOrigins: string[];
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Resolves the session cookie on every request into request.user, and protects state-changing
 * requests with (1) an Origin check and (2) the per-session CSRF token header.
 */
export function registerAuth(app: FastifyInstance, opts: AuthOptions): void {
  app.decorateRequest('user', null);
  app.decorateRequest('csrfToken', null);

  app.addHook('onRequest', async (req) => {
    const session = await opts.sessions.resolve(req.cookies[SESSION_COOKIE]);
    req.user = session?.user ?? null;
    req.csrfToken = session?.csrfToken ?? null;
  });

  app.addHook('preHandler', async (req) => {
    if (SAFE_METHODS.has(req.method) || !req.url.startsWith('/api/')) return;
    if (!originAllowed(req, opts.allowedOrigins)) throw forbidden('origin not allowed');
    if (req.url === '/api/auth/login') return; // no session yet
    if (req.user) {
      const sent = req.headers[CSRF_HEADER];
      if (typeof sent !== 'string' || !req.csrfToken || !safeEqual(sent, req.csrfToken)) {
        throw forbidden('missing or invalid CSRF token');
      }
    }
  });
}

/**
 * Browsers always send Origin on cross-site POST/PUT/DELETE and on WebSocket upgrades. Allowed:
 * no Origin (non-browser clients), the API's own origin, or a configured origin.
 */
export function originAllowed(req: FastifyRequest, allowed: string[]): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (allowed.includes(origin)) return true;
  const host = req.headers['x-forwarded-host'] ?? req.headers.host;
  return origin === `${req.protocol}://${host}`;
}

export async function requireUser(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  if (!req.user) throw unauthorized();
}

export async function requireAdmin(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  if (!req.user) throw unauthorized();
  if (!canConfigure(req.user.role)) throw forbidden('administrator role required');
}

/** Play/Stop: administrators and operators. */
export async function requireOperator(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  if (!req.user) throw unauthorized();
  if (!canControl(req.user.role)) throw forbidden('operator role required');
}

/** The authenticated user; only call after requireUser/requireAdmin. */
export function currentUser(req: FastifyRequest): UserRow {
  if (!req.user) throw unauthorized();
  return req.user;
}
