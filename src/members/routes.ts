import type { FastifyInstance } from 'fastify';
import { requireActor } from '../auth/plugin.js';
import type { Db } from '../db/index.js';
import { eraseMember } from './erase.js';

export function memberEraseRoutes(app: FastifyInstance, db: Db, now: () => Date) {
  app.post<{ Params: { id: string } }>('/api/members/:id/erase', async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    return { erased: eraseMember(db, requireActor(req), req.params.id, body.confirmHandle, now()) };
  });
}
