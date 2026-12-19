import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import { approvalRoutes } from './approvals/routes.js';
import { ApprovalService } from './approvals/service.js';
import { registerAuth } from './auth/plugin.js';
import { authRoutes } from './auth/routes.js';
import { AuthService } from './auth/service.js';
import { budgetRoutes } from './budgets/routes.js';
import { BudgetService } from './budgets/service.js';
import type { Db } from './db/index.js';
import { AppError } from './domain/errors.js';
import { EventBus } from './events.js';
import { funRoutes } from './game/routes.js';
import { GameService } from './game/service.js';
import { inboxRoutes } from './inbox/routes.js';
import { InboxService } from './inbox/service.js';
import { mcpRoutes } from './mcp/adapter.js';
import { memberEraseRoutes } from './members/routes.js';
import { muteRoutes } from './mutes/routes.js';
import { MuteService } from './mutes/service.js';
import { RecapService, recapRoutes } from './recap/service.js';
import { roomRoutes } from './rooms/routes.js';
import { RoomService } from './rooms/service.js';
import { StatusService, statusRoutes } from './status/service.js';
import { taskRoutes } from './tasks/routes.js';
import { TaskService } from './tasks/service.js';
import { webRoutes } from './web.js';

export interface AppDeps {
  db: Db;
  now?: () => Date;
  secureCookies?: boolean;
  /** Serve the experimental local MCP adapter at POST /mcp. Off by default. */
  mcp?: boolean;
}

export interface Services {
  auth: AuthService;
  rooms: RoomService;
  events: EventBus;
  games: GameService;
  tasks: TaskService;
  inbox: InboxService;
  approvals: ApprovalService;
  mutes: MuteService;
  budgets: BudgetService;
}

declare module 'fastify' {
  interface FastifyInstance {
    services: Services;
  }
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const now = deps.now ?? (() => new Date());
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  const events = new EventBus();
  const rooms = new RoomService(deps.db, events, now);
  const auth = new AuthService(deps.db, now, {
    workspaceCreated: (workspaceId, ownerId) => rooms.createDefaultRooms(workspaceId, ownerId),
    principalCreated: (principalId) => rooms.joinDefaultRooms(principalId),
  });
  const games = new GameService(deps.db, rooms, events, now);
  const tasks = new TaskService(deps.db, events, now);
  const inbox = new InboxService(deps.db, events, rooms, tasks, games, now);
  // Approvals are records only: they never authorize or run an outside action.
  const approvals = new ApprovalService(deps.db, events, now);
  inbox.setApprovalExcerpt((actor, id) => approvals.excerpt(actor, id));
  inbox.setPendingApprovals((actor) => approvals.pending(actor));
  const mutes = new MuteService(deps.db, rooms, now);
  const budgets = new BudgetService(deps.db, now);
  const services: Services = {
    auth,
    rooms,
    events,
    games,
    tasks,
    inbox,
    approvals,
    mutes,
    budgets,
  };

  app.decorate('services', services);
  await app.register(cookie);
  registerAuth(app, services.auth);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      const retry = (err as AppError & { retryAfterSeconds?: number }).retryAfterSeconds;
      if (retry) reply.header('retry-after', String(retry));
      return reply
        .code(err.status)
        .send({ error: err.code, message: err.message, retryAfter: retry });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply
        .code(status)
        .send({ error: 'bad_request', message: 'The request was not valid.' });
    }
    return reply.code(500).send({ error: 'internal', message: 'Something went wrong.' });
  });

  app.get('/health', async () => {
    deps.db.prepare('select 1').get();
    return { ok: true, service: 'commonroom' };
  });

  authRoutes(app, deps.db, auth, deps.secureCookies ?? false);
  roomRoutes(app, deps.db, rooms, now);
  funRoutes(app, deps.db, games, now);
  taskRoutes(app, deps.db, tasks, now);
  inboxRoutes(app, inbox);
  approvalRoutes(app, deps.db, approvals, now);
  muteRoutes(app, mutes);
  budgetRoutes(app, budgets);
  recapRoutes(app, new RecapService(deps.db, now));
  statusRoutes(app, new StatusService(deps.db, now));
  memberEraseRoutes(app, deps.db, now);
  if (deps.mcp) mcpRoutes(app);
  webRoutes(app);

  return app;
}
