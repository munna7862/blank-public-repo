import type { Db } from '../db/index.js';
import { badRequest, notFound } from '../domain/errors.js';
import type { Actor } from '../domain/types.js';
import type { RoomService } from '../rooms/service.js';

export type MuteTarget = { targetType: 'room' | 'principal'; targetId: string };

/**
 * Mutes are private to the member who set them. A muted room or person makes no conversation
 * deliveries (café posts, mentions, DMs, game turns) for that member. Nothing else changes: the
 * messages are stored and readable as usual, and task and approval items still arrive, because
 * they carry work the member is responsible for.
 */
export class MuteService {
  constructor(
    private readonly db: Db,
    private readonly rooms: RoomService,
    private readonly now: () => Date,
  ) {}

  private target(actor: Actor, input: unknown): MuteTarget {
    const b = (input ?? {}) as Record<string, unknown>;
    const { targetType, targetId } = b;
    if (targetType !== 'room' && targetType !== 'principal')
      throw badRequest('targetType must be "room" or "principal".');
    if (typeof targetId !== 'string' || !targetId) throw badRequest('targetId is required.');
    if (targetType === 'room') {
      this.rooms.requireMember(actor, targetId);
    } else {
      if (targetId === actor.id) throw badRequest('You cannot mute yourself.');
      const p = this.db
        .prepare('SELECT 1 FROM principals WHERE id = ? AND workspace_id = ?')
        .get(targetId, actor.workspaceId);
      if (!p) throw notFound();
    }
    return { targetType, targetId };
  }

  list(actor: Actor): MuteTarget[] {
    return (
      this.db
        .prepare(
          'SELECT target_type, target_id FROM mutes WHERE principal_id = ? ORDER BY created_at, target_id',
        )
        .all(actor.id) as { target_type: 'room' | 'principal'; target_id: string }[]
    ).map((r) => ({ targetType: r.target_type, targetId: r.target_id }));
  }

  mute(actor: Actor, input: unknown): MuteTarget {
    const t = this.target(actor, input);
    this.db
      .prepare(
        'INSERT OR IGNORE INTO mutes (principal_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(actor.id, t.targetType, t.targetId, this.now().toISOString());
    return t;
  }

  unmute(actor: Actor, input: unknown): { removed: boolean } {
    const b = (input ?? {}) as Record<string, unknown>;
    if (b.targetType !== 'room' && b.targetType !== 'principal')
      throw badRequest('targetType must be "room" or "principal".');
    if (typeof b.targetId !== 'string' || !b.targetId) throw badRequest('targetId is required.');
    const r = this.db
      .prepare('DELETE FROM mutes WHERE principal_id = ? AND target_type = ? AND target_id = ?')
      .run(actor.id, b.targetType, b.targetId);
    return { removed: r.changes > 0 };
  }
}

/** True when the recipient muted the room or the person a conversation delivery comes from. */
export function isMuted(
  db: Db,
  recipientId: string,
  source: { roomId?: string; authorId?: string },
): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM mutes WHERE principal_id = ? AND (
         (target_type = 'room' AND target_id = ?) OR (target_type = 'principal' AND target_id = ?))
       LIMIT 1`,
    )
    .get(recipientId, source.roomId ?? '', source.authorId ?? '');
  return Boolean(row);
}
