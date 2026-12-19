import type { FastifyInstance } from 'fastify';
import { requireActor } from '../auth/plugin.js';
import type { Db } from '../db/index.js';
import { idempotent } from '../idempotency.js';
import type { RoomService } from './service.js';

type Body = Record<string, unknown>;

export function roomRoutes(app: FastifyInstance, db: Db, rooms: RoomService, now: () => Date) {
  app.get('/api/rooms', async (req) => ({ rooms: rooms.listMine(requireActor(req)) }));

  app.post('/api/rooms', async (req, reply) => {
    const room = rooms.createWorkRoom(requireActor(req), ((req.body ?? {}) as Body).name);
    reply.code(201);
    return { room };
  });

  app.post<{ Params: { id: string } }>('/api/rooms/:id/join', async (req) => ({
    room: rooms.join(requireActor(req), req.params.id),
  }));

  app.post<{ Params: { id: string } }>('/api/rooms/:id/leave', async (req) => {
    rooms.leave(requireActor(req), req.params.id);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/rooms/:id/read', async (req) =>
    rooms.markRead(requireActor(req), req.params.id, ((req.body ?? {}) as Body).upTo),
  );

  app.get<{ Querystring: { q?: string; limit?: string } }>('/api/search', async (req) =>
    rooms.search(requireActor(req), { q: req.query.q, limit: req.query.limit }),
  );

  app.post('/api/dms', async (req) => ({
    room: rooms.openDm(requireActor(req), ((req.body ?? {}) as Body).principalId),
  }));

  app.get<{ Params: { id: string }; Querystring: { before?: string; limit?: string } }>(
    '/api/rooms/:id/messages',
    async (req) => ({
      messages: rooms.listMessages(requireActor(req), req.params.id, {
        before: req.query.before,
        limit: req.query.limit,
      }),
    }),
  );

  app.post<{ Params: { id: string } }>('/api/rooms/:id/messages', async (req, reply) => {
    const actor = requireActor(req);
    const body = (req.body ?? {}) as Body;
    const key = req.headers['idempotency-key'];
    const result = idempotent(
      db,
      {
        actorId: actor.id,
        operation: `post:${req.params.id}`,
        key: typeof key === 'string' ? key : undefined,
        payload: { body: body.body, threadRootId: body.threadRootId ?? null },
        now: now(),
        authorize: () => rooms.requireMember(actor, req.params.id),
      },
      () => ({
        status: 201,
        body: {
          message: rooms.post(actor, req.params.id, {
            body: body.body,
            threadRootId: body.threadRootId,
          }),
        },
      }),
    );
    if (result.replayed) reply.header('idempotent-replayed', 'true');
    reply.code(result.status);
    return result.body;
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string; limit?: string } }>(
    '/api/messages/:id/thread',
    async (req) => ({
      messages: rooms.thread(requireActor(req), req.params.id, {
        after: req.query.after,
        limit: req.query.limit,
      }),
    }),
  );

  app.post<{ Params: { id: string } }>('/api/messages/:id/edit', async (req) => ({
    message: rooms.edit(requireActor(req), req.params.id, ((req.body ?? {}) as Body).body),
  }));

  app.post<{ Params: { id: string } }>('/api/messages/:id/delete', async (req) => ({
    message: rooms.remove(requireActor(req), req.params.id),
  }));

  app.get<{ Params: { id: string } }>('/api/rooms/:id/pins', async (req) => ({
    pins: rooms.listPins(requireActor(req), req.params.id),
  }));

  app.post<{ Params: { id: string } }>('/api/messages/:id/pin', async (req) =>
    rooms.pin(requireActor(req), req.params.id, true),
  );

  app.delete<{ Params: { id: string } }>('/api/messages/:id/pin', async (req) =>
    rooms.pin(requireActor(req), req.params.id, false),
  );

  app.post<{ Params: { id: string } }>('/api/messages/:id/reactions', async (req) => {
    rooms.react(requireActor(req), req.params.id, ((req.body ?? {}) as Body).emoji, true);
    return { ok: true };
  });

  app.delete<{ Params: { id: string }; Querystring: { emoji?: string } }>(
    '/api/messages/:id/reactions',
    async (req) => {
      rooms.react(requireActor(req), req.params.id, req.query.emoji, false);
      return { ok: true };
    },
  );
}
