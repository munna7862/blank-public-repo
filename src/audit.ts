import type { Db } from './db/index.js';
import { newId } from './domain/ids.js';

/** Records who did what. Never pass message bodies, tokens or passwords. */
export function audit(
  db: Db,
  workspaceId: string,
  actorId: string | null,
  action: string,
  target: string | null,
  now: Date,
): void {
  db.prepare(
    'INSERT INTO audit_events (id, workspace_id, actor_id, action, target, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(newId(), workspaceId, actorId, action, target, now.toISOString());
}
