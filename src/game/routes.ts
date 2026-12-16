import type { FastifyInstance } from 'fastify';
import { requireActor } from '../auth/plugin.js';
import { cafePrompt } from '../cafe/prompts.js';
import type { Db } from '../db/index.js';
import { idempotent } from '../idempotency.js';
import type { GameService } from './service.js';

type Body = Record<string, unknown>;

export function funRoutes(app: FastifyInstance, db: Db, games: GameService, now: () => Date) {
  app.get('/api/cafe/today', async (req) => {
    const actor = requireActor(req);
    const day = now().toISOString().slice(0, 10);
    return { day, prompt: cafePrompt(actor.workspaceId, day) };
  });

  app.get('/api/games/today', async (req) => ({ game: games.today(requireActor(req)) }));

  app.get<{ Params: { id: string } }>('/api/games/:id', async (req) => ({
    game: games.get(requireActor(req), req.params.id),
  }));

  app.post<{ Params: { id: string } }>('/api/games/:id/moves', async (req, reply) => {
    const actor = requireActor(req);
    const body = (req.body ?? {}) as Body;
    const key = req.headers['idempotency-key'];
    const result = idempotent(
      db,
      {
        actorId: actor.id,
        operation: `move:${req.params.id}`,
        key: typeof key === 'string' ? key : undefined,
        payload: {
          word: body.word ?? null,
          pass: body.pass ?? null,
          expectedSeq: body.expectedSeq ?? null,
        },
        now: now(),
        authorize: () => games.requireAccess(actor, req.params.id),
      },
      () => ({ status: 201, body: { game: games.move(actor, req.params.id, body) } }),
    );
    if (result.replayed) reply.header('idempotent-replayed', 'true');
    reply.code(result.status);
    return result.body;
  });
}
