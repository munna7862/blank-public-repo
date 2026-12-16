import type { FastifyInstance } from 'fastify';
import { requireActor } from '../auth/plugin.js';
import type { MuteService } from './service.js';

export function muteRoutes(app: FastifyInstance, mutes: MuteService) {
  app.get('/api/mutes', async (req) => ({ mutes: mutes.list(requireActor(req)) }));
  app.post('/api/mutes', async (req, reply) => {
    const mute = mutes.mute(requireActor(req), req.body);
    reply.code(201);
    return { mute };
  });
  app.post('/api/mutes/remove', async (req) => mutes.unmute(requireActor(req), req.body));
}
