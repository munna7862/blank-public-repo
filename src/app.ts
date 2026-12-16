import Fastify, { type FastifyInstance } from 'fastify';
import type { Db } from './db/index.js';

export interface AppDeps {
  db: Db;
  now?: () => Date;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    bodyLimit: 64 * 1024,
  });

  app.get('/health', async () => {
    deps.db.prepare('select 1').get();
    return { ok: true, service: 'commonroom' };
  });

  return app;
}
