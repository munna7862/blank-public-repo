import type { FastifyInstance } from 'fastify';
import { requireActor } from '../auth/plugin.js';
import type { Db } from '../db/index.js';
import { badRequest, tooMany } from '../domain/errors.js';
import type { Actor } from '../domain/types.js';
import * as v from '../domain/validate.js';

export const STATUS_MAX = 80;
/**
 * After this long a status is no longer returned (an open page shows it until it reloads), so a
 * stale "back in 5 min" doesn't linger. Retention deletes expired rows later.
 */
export const STATUS_TTL_MS = 24 * 3600 * 1000;
/** One change a minute is plenty for a person and stops an agent from spamming the crew card. */
export const STATUS_MIN_GAP_MS = 60 * 1000;

export interface Status {
  text: string;
  setAt: string;
  expiresAt: string;
}

/**
 * A short, self-expiring "what I'm doing" line for any active member. Plain text only: it is
 * shown escaped, never parsed, and is not kept in backups (it expires within a day anyway).
 */
export class StatusService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
  ) {}

  /** Sets (or clears, with null or '') the caller's own status. */
  set(actor: Actor, input: unknown): Status | null {
    const nowMs = this.now().getTime();
    const prev = this.db
      .prepare('SELECT set_at FROM statuses WHERE principal_id = ?')
      .get(actor.id) as { set_at: string } | undefined;
    if (prev && nowMs - Date.parse(prev.set_at) < STATUS_MIN_GAP_MS)
      throw tooMany('You can change your status once a minute.', 60);
    if (input === null || input === '') {
      this.db.prepare('DELETE FROM statuses WHERE principal_id = ?').run(actor.id);
      // Keep the time of the change so clearing and re-setting still waits a minute.
      this.db
        .prepare("INSERT INTO statuses (principal_id, text, set_at) VALUES (?, '', ?)")
        .run(actor.id, new Date(nowMs).toISOString());
      return null;
    }
    const text = v.text(input, 'Status', STATUS_MAX);
    if (v.hasHiddenChars(text))
      throw badRequest('Status contains characters that are not allowed.');
    const setAt = new Date(nowMs).toISOString();
    this.db
      .prepare(
        `INSERT INTO statuses (principal_id, text, set_at) VALUES (?, ?, ?)
         ON CONFLICT (principal_id) DO UPDATE SET text = excluded.text, set_at = excluded.set_at`,
      )
      .run(actor.id, text, setAt);
    return { text, setAt, expiresAt: new Date(nowMs + STATUS_TTL_MS).toISOString() };
  }

  /** Current, unexpired statuses of active members in the caller's workspace, by member id. */
  forWorkspace(actor: Actor): Record<string, Status> {
    const cutoff = new Date(this.now().getTime() - STATUS_TTL_MS).toISOString();
    const rows = this.db
      .prepare(
        `SELECT s.principal_id, s.text, s.set_at FROM statuses s
         JOIN principals p ON p.id = s.principal_id
         WHERE p.workspace_id = ? AND p.status = 'active' AND s.text <> '' AND s.set_at > ?`,
      )
      .all(actor.workspaceId, cutoff) as { principal_id: string; text: string; set_at: string }[];
    const out: Record<string, Status> = {};
    for (const r of rows)
      out[r.principal_id] = {
        text: r.text,
        setAt: r.set_at,
        expiresAt: new Date(Date.parse(r.set_at) + STATUS_TTL_MS).toISOString(),
      };
    return out;
  }
}

export function statusRoutes(app: FastifyInstance, statuses: StatusService) {
  app.post('/api/me/status', async (req) => {
    const actor = requireActor(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    // Clearing has to be said out loud (text: null or ''); a body without text is a mistake.
    if (!Object.hasOwn(body, 'text'))
      throw badRequest('text is required: your status, or null to clear it.', 'bad_status');
    return { status: statuses.set(actor, body.text) };
  });
  app.get('/api/statuses', async (req) => ({ statuses: statuses.forWorkspace(requireActor(req)) }));
}
