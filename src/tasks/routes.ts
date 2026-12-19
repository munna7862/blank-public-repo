import type { FastifyInstance } from 'fastify';
import { requireActor } from '../auth/plugin.js';
import type { Db } from '../db/index.js';
import { idempotent } from '../idempotency.js';
import type { TaskService } from './service.js';

type Body = Record<string, unknown>;

export function taskRoutes(app: FastifyInstance, db: Db, tasks: TaskService, now: () => Date) {
  const key = (h: unknown) => (typeof h === 'string' ? h : undefined);

  app.get<{ Querystring: { state?: string } }>('/api/tasks', async (req) => ({
    tasks: tasks.list(requireActor(req), { state: req.query.state }),
  }));

  app.post('/api/tasks', async (req, reply) => {
    const actor = requireActor(req);
    const body = (req.body ?? {}) as Body;
    const r = idempotent(
      db,
      {
        actorId: actor.id,
        operation: 'task.create',
        key: key(req.headers['idempotency-key']),
        payload: body,
        now: now(),
      },
      () => ({
        status: 201,
        body: {
          task: tasks.create(actor, {
            title: body.title,
            criteria: body.criteria,
            reviewRequired: body.reviewRequired,
            peerId: body.peerId,
            dueOn: body.dueOn,
          }),
        },
      }),
    );
    reply.code(r.status);
    return r.body;
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id', async (req) =>
    tasks.get(requireActor(req), req.params.id),
  );

  const action = (
    name: string,
    fn: (actor: ReturnType<typeof requireActor>, id: string, body: Body) => unknown,
    wrap = true,
  ) => {
    app.post<{ Params: { id: string } }>(`/api/tasks/:id/${name}`, async (req, reply) => {
      const actor = requireActor(req);
      const body = (req.body ?? {}) as Body;
      const r = idempotent(
        db,
        {
          actorId: actor.id,
          operation: `task.${name}:${req.params.id}`,
          key: key(req.headers['idempotency-key']),
          payload: body,
          now: now(),
          authorize: () => tasks.requireAccess(actor, req.params.id),
        },
        () => {
          const result = fn(actor, req.params.id, body);
          return { status: 200, body: wrap ? { task: result } : result };
        },
      );
      reply.code(r.status);
      return r.body;
    });
  };

  action('claim', (a, id, b) => tasks.claim(a, id, b.version));
  action('renew', (a, id, b) => tasks.renew(a, id, b.generation));
  action('block', (a, id, b) => tasks.block(a, id, b.generation, b.reason));
  action('resume', (a, id, b) => tasks.resume(a, id, b.generation));
  action('evidence', (a, id, b) => tasks.addEvidence(a, id, b.generation, b.body));
  action('submit', (a, id, b) => tasks.submit(a, id, b.generation));
  action('review', (a, id, b) =>
    tasks.review(a, id, {
      decision: b.decision,
      version: b.version,
      evidenceRevision: b.evidenceRevision,
      reason: b.reason,
      to: b.to,
    }),
  );
  action('due', (a, id, b) =>
    tasks.setDue(a, id, {
      dueOn: Object.hasOwn(b, 'dueOn') ? b.dueOn : undefined,
      version: b.version,
    }),
  );
  action('peer', (a, id, b) => tasks.setPeer(a, id, { peerId: b.peerId, version: b.version }));
  action('second-opinion', (a, id, b) =>
    tasks.secondOpinion(a, id, {
      verdict: b.verdict,
      note: b.note,
      evidenceRevision: b.evidenceRevision,
    }),
  );
  // Checklist actions answer with the task and its whole checklist.
  action(
    'checklist',
    (a, id, b) => tasks.addCheck(a, id, { text: b.text, version: b.version }),
    false,
  );
  action(
    'checklist-remove',
    (a, id, b) => tasks.removeCheck(a, id, { checkId: b.checkId, version: b.version }),
    false,
  );
  action(
    'check',
    (a, id, b) =>
      tasks.tickCheck(a, id, {
        checkId: b.checkId,
        done: b.done,
        generation: b.generation,
        version: b.version,
      }),
    false,
  );
  action('release', (a, id, b) => tasks.release(a, id, b.generation));
  action('override', (a, id, b) => tasks.override(a, id, { state: b.state, reason: b.reason }));
}
