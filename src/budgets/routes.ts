import type { FastifyInstance } from 'fastify';
import { requireActor } from '../auth/plugin.js';
import type { BudgetService } from './service.js';

export function budgetRoutes(app: FastifyInstance, budgets: BudgetService) {
  app.get<{ Params: { id: string } }>('/api/agents/:id/budget', async (req) => ({
    budget: budgets.get(requireActor(req), req.params.id),
  }));
  app.get('/api/crew', async (req) => ({ crew: budgets.crew(requireActor(req)) }));
  app.post<{ Params: { id: string } }>('/api/agents/:id/budget', async (req) => ({
    budget: budgets.update(requireActor(req), req.params.id, req.body),
  }));
}
