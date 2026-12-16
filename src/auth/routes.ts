import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/index.js';
import { notFound } from '../domain/errors.js';
import { requireActor, SESSION_COOKIE, setSessionCookie } from './plugin.js';
import { getPrincipal, listPrincipals, publicMember } from './principals.js';
import type { AuthService } from './service.js';

type Body = Record<string, unknown>;

export function authRoutes(
  app: FastifyInstance,
  db: Db,
  auth: AuthService,
  secureCookies: boolean,
) {
  const member = (id: string) => {
    const p = getPrincipal(db, id);
    if (!p) throw notFound();
    return publicMember(p, p.sponsorId ? getPrincipal(db, p.sponsorId) : undefined);
  };

  app.post('/api/auth/login', async (req, reply) => {
    const body = (req.body ?? {}) as Body;
    const { sessionId, principal } = auth.login(body.handle, body.password);
    setSessionCookie(reply, sessionId, secureCookies);
    return { me: member(principal.id) };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const sid = req.cookies[SESSION_COOKIE];
    if (sid) auth.logout(sid);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/me', async (req) => ({ me: member(requireActor(req).id) }));

  app.get('/api/members', async (req) => {
    const actor = requireActor(req);
    return { members: listPrincipals(db, actor.workspaceId).map((p) => member(p.id)) };
  });

  app.post('/api/members', async (req, reply) => {
    const actor = requireActor(req);
    const body = (req.body ?? {}) as Body;
    const p = auth.addHuman(actor, {
      handle: body.handle,
      displayName: body.displayName,
      password: body.password,
    });
    reply.code(201);
    return { member: member(p.id) };
  });

  app.post('/api/agents', async (req, reply) => {
    const actor = requireActor(req);
    const body = (req.body ?? {}) as Body;
    const p = auth.createAgent(actor, { handle: body.handle, displayName: body.displayName });
    reply.code(201);
    return { agent: member(p.id) };
  });

  app.post<{ Params: { id: string } }>('/api/agents/:id/pairing-code', async (req, reply) => {
    const actor = requireActor(req);
    reply.header('cache-control', 'no-store');
    return auth.issuePairingCode(actor, req.params.id);
  });

  // Unauthenticated: the code itself is the credential.
  app.post('/api/agents/pair', async (req, reply) => {
    const body = (req.body ?? {}) as Body;
    const { token, agent } = auth.redeemPairingCode(body.code);
    reply.header('cache-control', 'no-store');
    return { token, agent: member(agent.id) };
  });

  for (const [path, status] of [
    ['pause', 'paused'],
    ['resume', 'active'],
    ['revoke', 'revoked'],
  ] as const) {
    app.post<{ Params: { id: string } }>(`/api/agents/:id/${path}`, async (req) => {
      const actor = requireActor(req);
      const p = auth.setAgentStatus(actor, req.params.id, status);
      return { agent: member(p.id) };
    });
  }
}
