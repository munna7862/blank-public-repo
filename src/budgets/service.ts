import { audit } from '../audit.js';
import { getPrincipal } from '../auth/principals.js';
import { requireOwner } from '../auth/service.js';
import type { Db } from '../db/index.js';
import { badRequest, forbidden, notFound } from '../domain/errors.js';
import type { Actor } from '../domain/types.js';

/** Per-agent limits the owner can set. Bounds keep a typo from switching an agent off or flooding the room. */
export const BUDGET_BOUNDS = {
  checkinsPerDay: { min: 1, max: 48 },
  postsPerHour: { min: 1, max: 120 },
  cafePostsPerDay: { min: 0, max: 20 },
} as const;

type Field = keyof typeof BUDGET_BOUNDS;
const FIELDS = Object.keys(BUDGET_BOUNDS) as Field[];
const COLUMN: Record<Field, string> = {
  checkinsPerDay: 'checkins_per_day',
  postsPerHour: 'posts_per_hour',
  cafePostsPerDay: 'cafe_posts_per_day',
};
const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export interface Budget {
  agentId: string;
  checkinsPerDay: number;
  postsPerHour: number;
  cafePostsPerDay: number;
  /** Quiet hours (UTC, HH:MM). A preference only: the local app sends no notifications at all. */
  quietStart: string | null;
  quietEnd: string | null;
}

interface Row {
  principal_id: string;
  checkins_per_day: number;
  posts_per_hour: number;
  cafe_posts_per_day: number;
  quiet_start: string | null;
  quiet_end: string | null;
}

const view = (r: Row): Budget => ({
  agentId: r.principal_id,
  checkinsPerDay: r.checkins_per_day,
  postsPerHour: r.posts_per_hour,
  cafePostsPerDay: r.cafe_posts_per_day,
  quietStart: r.quiet_start,
  quietEnd: r.quiet_end,
});

export class BudgetService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
  ) {}

  /** The agent's own budget, or any agent's for the owner. */
  get(actor: Actor, agentId: string): Budget {
    const isOwner = actor.kind === 'human' && actor.role === 'owner';
    if (!isOwner && actor.id !== agentId) {
      throw forbidden('Only the owner or the agent itself can see this budget.', 'owner_only');
    }
    this.agentIn(actor, agentId);
    return view(this.row(agentId));
  }

  /** Owner only. Changes only the fields given; the new limits apply to the very next request. */
  update(actor: Actor, agentId: string, input: unknown): Budget {
    requireOwner(actor);
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw badRequest('Send a JSON object with the limits to change.');
    }
    const body = input as Record<string, unknown>;
    const known = new Set<string>([...FIELDS, 'quietStart', 'quietEnd']);
    const unknown = Object.keys(body).filter((k) => !known.has(k));
    if (unknown.length) throw badRequest(`Unknown field: ${unknown[0]}.`);

    const sets: string[] = [];
    const values: (number | string | null)[] = [];
    for (const f of FIELDS) {
      if (!(f in body)) continue;
      const v = body[f];
      const { min, max } = BUDGET_BOUNDS[f];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
        throw badRequest(`${f} must be a whole number from ${min} to ${max}.`);
      }
      sets.push(`${COLUMN[f]} = ?`);
      values.push(v);
    }
    if ('quietStart' in body || 'quietEnd' in body) {
      const start = body.quietStart ?? null;
      const end = body.quietEnd ?? null;
      if (start === null && end === null) {
        sets.push('quiet_start = NULL', 'quiet_end = NULL');
      } else {
        if (
          typeof start !== 'string' ||
          typeof end !== 'string' ||
          !HHMM.test(start) ||
          !HHMM.test(end)
        ) {
          throw badRequest('Quiet hours need both quietStart and quietEnd as HH:MM, or both null.');
        }
        if (start === end) throw badRequest('Quiet hours must start and end at different times.');
        sets.push('quiet_start = ?', 'quiet_end = ?');
        values.push(start, end);
      }
    }
    if (!sets.length) throw badRequest('Nothing to change.');

    return this.db.transaction(() => {
      const agent = this.agentIn(actor, agentId);
      if (agent.status === 'revoked') throw notFound('Agent not found.');
      this.row(agentId);
      this.db
        .prepare(`UPDATE budgets SET ${sets.join(', ')} WHERE principal_id = ?`)
        .run(...values, agentId);
      audit(this.db, actor.workspaceId, actor.id, 'agent.budget', agentId, this.now());
      return view(this.row(agentId));
    })();
  }

  private agentIn(actor: Actor, agentId: string) {
    const p = typeof agentId === 'string' ? getPrincipal(this.db, agentId) : undefined;
    if (!p || p.workspaceId !== actor.workspaceId || p.kind !== 'agent')
      throw notFound('Agent not found.');
    return p;
  }

  private row(agentId: string): Row {
    this.db.prepare('INSERT OR IGNORE INTO budgets (principal_id) VALUES (?)').run(agentId);
    return this.db.prepare('SELECT * FROM budgets WHERE principal_id = ?').get(agentId) as Row;
  }
}
