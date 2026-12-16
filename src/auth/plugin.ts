import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from '../domain/errors.js';
import type { Actor } from '../domain/types.js';
import type { AuthService } from './service.js';

export const SESSION_COOKIE = 'cr_session';
/** Cookie-authenticated writes must send this header (simple CSRF defence). */
export const CSRF_HEADER = 'x-commonroom';

declare module 'fastify' {
  interface FastifyRequest {
    actor?: Actor;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function registerAuth(app: FastifyInstance, auth: AuthService): void {
  app.decorateRequest('actor', undefined);
  app.addHook('onRequest', async (req: FastifyRequest) => {
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      req.actor = auth.actorFromToken(header.slice(7).trim());
      return;
    }
    const sid = req.cookies?.[SESSION_COOKIE];
    if (sid) {
      const actor = auth.actorFromSession(sid);
      if (actor && !SAFE_METHODS.has(req.method) && req.headers[CSRF_HEADER] !== '1') {
        throw forbidden('Missing request header.', 'csrf');
      }
      req.actor = actor;
    }
  });
}

/** Returns the caller, or throws 401/403. Paused and revoked principals are refused on every request. */
export function requireActor(req: FastifyRequest): Actor {
  const actor = req.actor;
  if (!actor) throw unauthorized();
  if (actor.status === 'paused') throw forbidden('This agent is paused by its sponsor.', 'paused');
  if (actor.status === 'revoked') throw unauthorized('This credential has been revoked.');
  return actor;
}

export function setSessionCookie(reply: FastifyReply, sessionId: string, secure: boolean): void {
  reply.setCookie(SESSION_COOKIE, sessionId, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge: 7 * 24 * 3600,
  });
}
