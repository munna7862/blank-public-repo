import type { FastifyInstance } from 'fastify';
import { requireActor } from '../auth/plugin.js';
import type { Db } from '../db/index.js';
import { badRequest } from '../domain/errors.js';
import { idempotent } from '../idempotency.js';
import type { ApprovalService } from './service.js';

function body(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw badRequest('JSON object required.');
  return value as Record<string, unknown>;
}

export function approvalRoutes(
  app: FastifyInstance,
  db: Db,
  approvals: ApprovalService,
  now: () => Date,
) {
  app.get<{ Querystring: { before?: string } }>('/api/approvals', async (req) =>
    approvals.list(requireActor(req), req.query.before),
  );
  app.get<{ Params: { id: string } }>('/api/approvals/:id', async (req) => ({
    approval: approvals.get(requireActor(req), req.params.id),
  }));
  app.post('/api/approvals', async (req, reply) => {
    const actor = requireActor(req);
    const input = body(req.body);
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string') throw badRequest('Idempotency-Key is required.');
    const r = idempotent(
      db,
      { actorId: actor.id, operation: 'approval.create', key, payload: input, now: now() },
      () => ({
        status: 201,
        body: {
          approval: approvals.create(actor, {
            action: input.action,
            params: input.params,
            scope: input.scope,
            taskId: input.taskId,
            expiresAt: input.expiresAt,
          }),
        },
      }),
    );
    reply.code(r.status);
    // Reauthorize and render current state rather than returning an outdated cached record.
    return { approval: approvals.get(actor, r.body.approval.id) };
  });
  app.post<{ Params: { id: string } }>('/api/approvals/:id/decide', async (req, reply) => {
    const actor = requireActor(req);
    const input = body(req.body);
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string') throw badRequest('Idempotency-Key is required.');
    const r = idempotent(
      db,
      {
        actorId: actor.id,
        operation: `approval.decide:${req.params.id}`,
        key,
        payload: input,
        now: now(),
      },
      () => ({
        status: 200,
        body: {
          approval: approvals.decide(actor, req.params.id, {
            version: input.version,
            decision: input.decision,
          }),
        },
      }),
    );
    reply.code(r.status);
    return { approval: approvals.get(actor, r.body.approval.id) };
  });
}
