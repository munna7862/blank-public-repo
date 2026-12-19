import { audit } from '../audit.js';
import { requireOwner } from '../auth/service.js';
import type { Db } from '../db/index.js';
import { badRequest, conflict, notFound } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type { Actor } from '../domain/types.js';

/** What an erased member's words become. The record that something was said stays. */
export const REMOVED_TEXT = '[removed at this member’s request]';

/** What a stored idempotent response becomes once it could replay an erased member's content. */
export const GONE_RESPONSE = {
  error: 'gone',
  message: 'This stored response was removed at a member’s request.',
};

export interface EraseResult {
  messages: number;
  taskNotes: number;
  tasks: number;
  reactions: number;
  handedOff: number;
  receipts: number;
}

/**
 * Owner-only, on a member's request: removes what the member wrote and ends their access.
 * Message and task-note text is replaced (threads and task history keep their shape), as are the
 * title and criteria of tasks they created. Reactions are removed; sessions, tokens, pairing codes
 * and any password stop working at once; open inbox items and mutes go; any work they held,
 * including work waiting for review, is fenced and handed off. Stored idempotent responses that
 * could replay their content are tombstoned: the same key and payload then answer 410.
 * Approval records and the audit log are kept as records of decisions; the erase is audited.
 * This changes the live database only; backups and copies already read are not reached.
 */
export function eraseMember(
  db: Db,
  actor: Actor,
  memberId: string,
  confirmHandle: unknown,
  now: Date,
): EraseResult {
  requireOwner(actor);
  const iso = now.toISOString();
  return db.transaction(() => {
    const m = db
      .prepare('SELECT id, handle, role, kind FROM principals WHERE id = ? AND workspace_id = ?')
      .get(memberId, actor.workspaceId) as
      | { id: string; handle: string; role: string; kind: string }
      | undefined;
    if (!m) throw notFound();
    if (m.role === 'owner' || m.id === actor.id)
      throw conflict('The owner cannot be erased.', 'owner_not_erasable');
    if (confirmHandle !== m.handle)
      throw badRequest(`Type the member's handle (${m.handle}) as confirmHandle to confirm.`);

    // Access ends first, inside the same transaction as the content changes.
    db.prepare("UPDATE principals SET status = 'revoked', password_hash = NULL WHERE id = ?").run(
      m.id,
    );
    db.prepare('DELETE FROM sessions WHERE principal_id = ?').run(m.id);
    db.prepare(
      'UPDATE agent_credentials SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL',
    ).run(iso, m.id);
    db.prepare(
      'UPDATE pairing_codes SET used_at = ? WHERE principal_id = ? AND used_at IS NULL',
    ).run(iso, m.id);

    const messages = db
      .prepare(
        'UPDATE messages SET body = ? WHERE author_id = ? AND body <> ? AND deleted_at IS NULL',
      )
      .run(REMOVED_TEXT, m.id, REMOVED_TEXT).changes;
    // History lines about checklist items they wrote, whoever ticked or removed them. Linked by
    // the item's id (their check_added line names it), never by wording, so another author's item
    // with the same text is left alone. Runs before their own lines are erased.
    const items = db
      .prepare(
        "SELECT DISTINCT check_id FROM task_events WHERE kind = 'check_added' AND actor_id = ? AND check_id IS NOT NULL",
      )
      .all(m.id) as Array<{ check_id: string }>;
    const unquote = db.prepare('UPDATE task_events SET body = ? WHERE check_id = ? AND body <> ?');
    for (const item of items) unquote.run(REMOVED_TEXT, item.check_id, REMOVED_TEXT);
    const taskNotes = db
      .prepare("UPDATE task_events SET body = ? WHERE actor_id = ? AND body <> '' AND body <> ?")
      .run(REMOVED_TEXT, m.id, REMOVED_TEXT).changes;
    const tasks = db
      .prepare(
        "UPDATE tasks SET title = ?, criteria = CASE WHEN criteria = '' THEN '' ELSE ? END, version = version + 1, updated_at = ? WHERE created_by = ? AND (title <> ? OR (criteria <> '' AND criteria <> ?))",
      )
      .run(REMOVED_TEXT, REMOVED_TEXT, iso, m.id, REMOVED_TEXT, REMOVED_TEXT).changes;
    db.prepare(
      'UPDATE tasks SET peer_id = NULL, version = version + 1, updated_at = ? WHERE peer_id = ?',
    ).run(iso, m.id);
    db.prepare('UPDATE task_checks SET text = ? WHERE created_by = ? AND text <> ?').run(
      REMOVED_TEXT,
      m.id,
      REMOVED_TEXT,
    );
    db.prepare('DELETE FROM statuses WHERE principal_id = ?').run(m.id);
    const reactions = db.prepare('DELETE FROM reactions WHERE principal_id = ?').run(m.id).changes;
    db.prepare('DELETE FROM deliveries WHERE recipient_id = ?').run(m.id);
    db.prepare(
      "DELETE FROM mutes WHERE principal_id = ? OR (target_type = 'principal' AND target_id = ?)",
    ).run(m.id, m.id);
    db.prepare('DELETE FROM room_reads WHERE principal_id = ?').run(m.id);
    db.prepare('DELETE FROM room_members WHERE principal_id = ?').run(m.id);

    // Work they held is fenced (old generation) and waits for someone else, as after a restore.
    const held = db
      .prepare(
        "SELECT id, claim_generation FROM tasks WHERE claimant_id = ? AND state IN ('claimed', 'blocked', 'in_review')",
      )
      .all(m.id) as { id: string; claim_generation: number }[];
    const handoff = db.prepare(
      "UPDATE tasks SET state = 'needs_handoff', claim_generation = claim_generation + 1, version = version + 1, lease_expires_at = NULL, renewals = 0, updated_at = ? WHERE id = ?",
    );
    const event = db.prepare(
      'INSERT INTO task_events (id, task_id, actor_id, kind, body, claim_generation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const t of held) {
      handoff.run(iso, t.id);
      event.run(
        newId(),
        t.id,
        actor.id,
        'reclaimed',
        'Member erased; needs handoff',
        t.claim_generation + 1,
        iso,
      );
    }

    // Their own stored responses, and those of anyone in this workspace that would replay their id
    // (and so their content). Other workspaces are never touched.
    const receipts = db
      .prepare(
        `UPDATE idempotency_receipts SET status_code = 410, response_json = ?
         WHERE actor_id IN (SELECT id FROM principals WHERE workspace_id = ?)
           AND (actor_id = ? OR instr(response_json, ?) > 0) AND response_json <> ?`,
      )
      .run(
        JSON.stringify(GONE_RESPONSE),
        actor.workspaceId,
        m.id,
        m.id,
        JSON.stringify(GONE_RESPONSE),
      ).changes;

    audit(db, actor.workspaceId, actor.id, 'member.erase', m.id, now);
    return { messages, taskNotes, tasks, reactions, handedOff: held.length, receipts };
  })();
}
