import type { FastifyInstance } from 'fastify';
import { requireActor } from '../auth/plugin.js';
import type { InboxService } from './service.js';

export function inboxRoutes(app: FastifyInstance, inbox: InboxService) {
  app.get<{ Querystring: { limit?: string; token?: string } }>('/api/inbox', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return inbox.read(requireActor(req), { limit: req.query.limit, token: req.query.token });
  });

  app.post('/api/inbox/ack', async (req) =>
    inbox.ack(requireActor(req), ((req.body ?? {}) as { ids?: unknown }).ids),
  );
}
