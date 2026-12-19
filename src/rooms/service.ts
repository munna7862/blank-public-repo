import { audit } from '../audit.js';
import { getPrincipal } from '../auth/principals.js';
import type { Db } from '../db/index.js';
import { badRequest, conflict, forbidden, notFound, tooMany } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type { Actor } from '../domain/types.js';
import * as v from '../domain/validate.js';
import type { EventBus } from '../events.js';

export type RoomKind = 'work' | 'cafe' | 'dm' | 'game';

export interface Room {
  id: string;
  workspaceId: string;
  kind: RoomKind;
  name: string;
}

export interface Message {
  id: string;
  roomId: string;
  authorId: string;
  threadRootId: string | null;
  body: string;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
}

export const MAX_BODY = 4000;
/** An author can fix a message for this long after posting it. */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;
export const SEARCH_MAX = 100;
export const SEARCH_LIMIT = 50;
export const MAX_PINS = 10;
/** Unread counts stop at this; the page shows "99+" from here. */
export const UNREAD_CAP = 100;
const ALLOWED_EMOJI = new Set(['👍', '🎉', '😂', '☕', '🥐', '❤️', '👀', '✅', '🤔', '🚀']);

interface RoomRow {
  id: string;
  workspace_id: string;
  kind: RoomKind;
  name: string;
}
const toRoom = (r: RoomRow): Room => ({
  id: r.id,
  workspaceId: r.workspace_id,
  kind: r.kind,
  name: r.name,
});

interface MessageRow {
  id: string;
  room_id: string;
  author_id: string;
  thread_root_id: string | null;
  body: string;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
}
const toMessage = (r: MessageRow): Message => ({
  id: r.id,
  roomId: r.room_id,
  authorId: r.author_id,
  threadRootId: r.thread_root_id,
  body: r.body,
  createdAt: r.created_at,
  editedAt: r.edited_at,
  deletedAt: r.deleted_at,
});

/** Page size for message lists: 1-100, default 50. Anything else is a 400, never a database error. */
function pageLimit(value: unknown): number {
  if (value === undefined || value === '') return 50;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw badRequest('limit must be a whole number from 1 to 100.');
  }
  return n;
}

export class RoomService {
  constructor(
    private readonly db: Db,
    private readonly events: EventBus,
    private readonly now: () => Date,
  ) {}

  /** Default rooms for a new workspace: one work room, the café and the games room. */
  createDefaultRooms(workspaceId: string, ownerId: string): void {
    for (const [kind, name] of [
      ['work', 'project'],
      ['cafe', 'café'],
      ['game', 'games'],
    ] as const) {
      const id = this.insertRoom(workspaceId, kind, name);
      this.addMember(id, ownerId);
    }
  }

  /**
   * New members join the work rooms. Humans also join café and games;
   * agents opt in to those themselves (separate fun budget).
   */
  joinDefaultRooms(principalId: string): void {
    const p = getPrincipal(this.db, principalId);
    if (!p) return;
    const rooms = this.db
      .prepare("SELECT * FROM rooms WHERE workspace_id = ? AND kind != 'dm'")
      .all(p.workspaceId) as RoomRow[];
    for (const r of rooms) {
      if (r.kind === 'work' || p.kind === 'human') this.addMember(r.id, p.id);
    }
  }

  private insertRoom(workspaceId: string, kind: RoomKind, name: string): string {
    const id = newId();
    this.db
      .prepare(
        'INSERT INTO rooms (id, workspace_id, kind, name, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, workspaceId, kind, name, this.now().toISOString());
    return id;
  }

  private addMember(roomId: string, principalId: string): void {
    const added = this.db
      .prepare('INSERT OR IGNORE INTO room_members (room_id, principal_id) VALUES (?, ?)')
      .run(roomId, principalId).changes;
    if (added === 0) return;
    // Someone joining starts caught up: the room's past isn't "new" to them.
    const newest = this.db
      .prepare('SELECT id FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 1')
      .get(roomId) as { id: string } | undefined;
    this.db
      .prepare(
        `INSERT INTO room_reads (room_id, principal_id, last_read_id) VALUES (?, ?, ?)
         ON CONFLICT (room_id, principal_id) DO UPDATE SET last_read_id = excluded.last_read_id`,
      )
      .run(roomId, principalId, newest?.id ?? null);
  }

  /**
   * Top-level messages by others after the member's read marker, counted up to UNREAD_CAP. Thread
   * replies show as a reply count on their message (what the room page lists), not here, and a
   * deleted message is never "new".
   */
  private unreadCount(roomId: string, principalId: string): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM (
             SELECT 1 FROM messages m
             WHERE m.room_id = ? AND m.author_id <> ? AND m.thread_root_id IS NULL
               AND m.deleted_at IS NULL
               AND m.id > COALESCE((SELECT last_read_id FROM room_reads WHERE room_id = ? AND principal_id = ?), '')
             LIMIT ?)`,
        )
        .get(roomId, principalId, roomId, principalId, UNREAD_CAP) as { n: number }
    ).n;
  }

  /**
   * Moves the member's read marker forward to `upTo` (a message in this room). Never moves it
   * back, so an older page finishing late can't make read messages unread again.
   */
  markRead(actor: Actor, roomId: string, upTo: unknown): { unread: number } {
    const room = this.requireMember(actor, roomId);
    if (typeof upTo !== 'string') throw badRequest('upTo must be a message id.');
    const msg = this.messageVisibleTo(actor, upTo);
    if (msg.roomId !== room.id) throw badRequest('That message is in a different room.');
    this.db
      .prepare(
        `INSERT INTO room_reads (room_id, principal_id, last_read_id) VALUES (?, ?, ?)
         ON CONFLICT (room_id, principal_id) DO UPDATE SET last_read_id = excluded.last_read_id
         WHERE room_reads.last_read_id IS NULL OR room_reads.last_read_id < excluded.last_read_id`,
      )
      .run(room.id, actor.id, msg.id);
    return { unread: this.unreadCount(room.id, actor.id) };
  }

  isMember(roomId: string, principalId: string): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM room_members WHERE room_id = ? AND principal_id = ?')
      .get(roomId, principalId);
  }

  /** Looks a room up within the actor's workspace. Never reveals rooms in other workspaces. */
  private roomInWorkspace(actor: Actor, roomId: string): Room {
    const row = this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId) as
      | RoomRow
      | undefined;
    if (!row || row.workspace_id !== actor.workspaceId) throw notFound('Room not found.');
    return toRoom(row);
  }

  /** The room, if the actor is a member of it. Otherwise 404 (DMs) or 403. */
  requireMember(actor: Actor, roomId: string): Room {
    const room = this.roomInWorkspace(actor, roomId);
    if (!this.isMember(room.id, actor.id)) {
      if (room.kind === 'dm') throw notFound('Room not found.');
      throw forbidden('Join this room first.', 'not_member');
    }
    return room;
  }

  listMine(actor: Actor) {
    const rows = this.db
      .prepare(
        `SELECT r.*, 1 AS member FROM rooms r JOIN room_members m ON m.room_id = r.id
         WHERE r.workspace_id = ? AND m.principal_id = ?
         UNION
         SELECT r.*, 0 AS member FROM rooms r
         WHERE r.workspace_id = ? AND r.kind != 'dm'
           AND NOT EXISTS (SELECT 1 FROM room_members m WHERE m.room_id = r.id AND m.principal_id = ?)
         ORDER BY created_at`,
      )
      .all(actor.workspaceId, actor.id, actor.workspaceId, actor.id) as Array<
      RoomRow & { member: number }
    >;
    return rows.map((r) => ({
      ...toRoom(r),
      member: r.member === 1,
      members: this.memberIds(r.id),
      unread: r.member === 1 ? this.unreadCount(r.id, actor.id) : 0,
    }));
  }

  memberIds(roomId: string): string[] {
    return (
      this.db
        .prepare('SELECT principal_id FROM room_members WHERE room_id = ? ORDER BY principal_id')
        .all(roomId) as Array<{
        principal_id: string;
      }>
    ).map((r) => r.principal_id);
  }

  createWorkRoom(actor: Actor, nameIn: unknown): Room {
    if (actor.kind !== 'human') throw forbidden('Only humans can create rooms.');
    const name = v.text(nameIn, 'Room name', 40);
    this.assertNotDuplicateName(actor.workspaceId, name);
    const id = this.insertRoom(actor.workspaceId, 'work', name);
    this.addMember(id, actor.id);
    audit(this.db, actor.workspaceId, actor.id, 'room.create', id, this.now());
    return this.roomInWorkspace(actor, id);
  }

  join(actor: Actor, roomId: string): Room {
    const room = this.roomInWorkspace(actor, roomId);
    if (room.kind === 'dm') throw notFound('Room not found.');
    this.addMember(room.id, actor.id);
    return room;
  }

  leave(actor: Actor, roomId: string): void {
    const room = this.roomInWorkspace(actor, roomId);
    if (room.kind === 'dm') throw badRequest('You cannot leave a direct message.');
    this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM room_members WHERE room_id = ? AND principal_id = ?')
        .run(room.id, actor.id);
      // A mute on a room you left would only resurface if you rejoin; start fresh instead.
      this.db
        .prepare(
          "DELETE FROM mutes WHERE principal_id = ? AND target_type = 'room' AND target_id = ?",
        )
        .run(actor.id, room.id);
      this.db
        .prepare('DELETE FROM room_reads WHERE room_id = ? AND principal_id = ?')
        .run(room.id, actor.id);
    })();
  }

  /** Gets or creates the DM room between the actor and another member of the same workspace. */
  openDm(actor: Actor, otherId: unknown): Room {
    if (typeof otherId !== 'string') throw badRequest('principalId is required.');
    const other = getPrincipal(this.db, otherId);
    if (!other || other.workspaceId !== actor.workspaceId || other.status === 'revoked') {
      throw notFound('Member not found.');
    }
    if (other.id === actor.id) throw badRequest('You cannot DM yourself.');
    const [a, b] = [actor.id, other.id].sort() as [string, string];
    const name = `dm:${a}:${b}`;
    return this.db.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM rooms WHERE workspace_id = ? AND kind = 'dm' AND name = ?")
        .get(actor.workspaceId, name) as RoomRow | undefined;
      if (row) return toRoom(row);
      const id = this.insertRoom(actor.workspaceId, 'dm', name);
      this.addMember(id, a);
      this.addMember(id, b);
      return this.roomInWorkspace(actor, id);
    })();
  }

  listMessages(actor: Actor, roomId: string, opts: { before?: string; limit?: unknown }) {
    const room = this.requireMember(actor, roomId);
    const limit = pageLimit(opts.limit);
    const rows = this.db
      .prepare(
        `SELECT m.*, (SELECT COUNT(*) FROM messages r WHERE r.thread_root_id = m.id) AS replies
         FROM messages m WHERE m.room_id = ? AND m.thread_root_id IS NULL AND (? IS NULL OR m.id < ?)
         ORDER BY m.id DESC LIMIT ?`,
      )
      .all(room.id, opts.before ?? null, opts.before ?? null, limit) as Array<
      MessageRow & { replies: number }
    >;
    return rows.reverse().map((r) => ({
      ...toMessage(r),
      replies: r.replies,
      reactions: this.reactions(r.id),
      pinned: this.isPinned(r.id),
    }));
  }

  /**
   * Text search over messages in rooms and DMs the actor belongs to, newest first. Plain
   * substring match (case-insensitive for ASCII); the query's own % and _ are matched literally.
   */
  search(actor: Actor, input: { q?: unknown; limit?: unknown }) {
    if (typeof input.q !== 'string') throw badRequest('Type at least 2 characters to search.');
    const q = input.q.trim();
    if (q.length < 2 || q.length > SEARCH_MAX)
      throw badRequest(`Search for 2 to ${SEARCH_MAX} characters.`, 'bad_query');
    const n = Number(input.limit ?? SEARCH_LIMIT);
    const limit = Number.isInteger(n) && n >= 1 && n <= SEARCH_LIMIT ? n : SEARCH_LIMIT;
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = this.db
      .prepare(
        `SELECT m.*, r.name AS room_name, r.kind AS room_kind FROM messages m
         JOIN rooms r ON r.id = m.room_id
         JOIN room_members rm ON rm.room_id = r.id AND rm.principal_id = ?
         WHERE r.workspace_id = ? AND m.body LIKE ? ESCAPE '\\'
         ORDER BY m.id DESC LIMIT ?`,
      )
      .all(actor.id, actor.workspaceId, like, limit + 1) as Array<
      MessageRow & { room_name: string; room_kind: string }
    >;
    return {
      results: rows.slice(0, limit).map((r) => ({
        ...toMessage(r),
        roomName: r.room_name,
        roomKind: r.room_kind,
      })),
      hasMore: rows.length > limit,
    };
  }

  /** The root and its replies, oldest first, one page at a time (`after` is the last id you saw). */
  thread(actor: Actor, messageId: string, opts: { after?: string; limit?: unknown } = {}) {
    const root = this.messageVisibleTo(actor, messageId);
    const rootId = root.threadRootId ?? root.id;
    const limit = pageLimit(opts.limit);
    const after = opts.after ?? null;
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE (id = ? OR thread_root_id = ?) AND (? IS NULL OR id > ?)
         ORDER BY id LIMIT ?`,
      )
      .all(rootId, rootId, after, after, limit) as MessageRow[];
    return rows.map((r) => ({ ...toMessage(r), reactions: this.reactions(r.id) }));
  }

  /** A message, if the actor can see its room. Otherwise 404. */
  messageVisibleTo(actor: Actor, messageId: string): Message {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as
      | MessageRow
      | undefined;
    if (!row) throw notFound('Message not found.');
    const room = this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(row.room_id) as RoomRow;
    if (room.workspace_id !== actor.workspaceId || !this.isMember(room.id, actor.id)) {
      throw notFound('Message not found.');
    }
    return toMessage(row);
  }

  post(actor: Actor, roomId: string, input: { body: unknown; threadRootId?: unknown }): Message {
    const room = this.requireMember(actor, roomId);
    const body = v.text(input.body, 'Message', MAX_BODY);
    let threadRootId: string | null = null;
    if (input.threadRootId !== undefined && input.threadRootId !== null) {
      if (typeof input.threadRootId !== 'string')
        throw badRequest('threadRootId must be a message id.');
      const root = this.messageVisibleTo(actor, input.threadRootId);
      if (root.roomId !== room.id) throw badRequest('That message is in a different room.');
      threadRootId = root.threadRootId ?? root.id;
    }
    this.checkBudget(actor, room);
    const id = newId();
    const createdAt = this.now().toISOString();
    this.db.transaction(() => {
      this.db
        .prepare(
          'INSERT INTO messages (id, room_id, author_id, thread_root_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(id, room.id, actor.id, threadRootId, body, createdAt);
      const members = this.memberIds(room.id);
      const recipients = members.filter((m) => m !== actor.id);
      this.events.emit({
        type: 'message.posted',
        workspaceId: actor.workspaceId,
        roomId: room.id,
        roomKind: room.kind,
        messageId: id,
        authorId: actor.id,
        recipients,
      });
      if (room.kind === 'dm') {
        for (const r of recipients) {
          this.events.emit({
            type: 'dm.received',
            workspaceId: actor.workspaceId,
            roomId: room.id,
            messageId: id,
            authorId: actor.id,
            recipientId: r,
          });
        }
      } else {
        for (const mentionedId of this.mentions(body, recipients)) {
          this.events.emit({
            type: 'message.mentioned',
            workspaceId: actor.workspaceId,
            roomId: room.id,
            messageId: id,
            authorId: actor.id,
            mentionedId,
          });
        }
      }
    })();
    return {
      id,
      roomId: room.id,
      authorId: actor.id,
      threadRootId,
      body,
      createdAt,
      editedAt: null,
      deletedAt: null,
    };
  }

  /** @handles in the body that belong to members of the room (never the author). */
  private mentions(body: string, recipientIds: string[]): string[] {
    const handles = new Set(
      [...body.matchAll(/(?:^|[^\w@])@([a-z0-9][a-z0-9-]{1,30})/g)].map((m) => m[1] as string),
    );
    if (handles.size === 0 || recipientIds.length === 0) return [];
    const placeholders = recipientIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT id, handle FROM principals WHERE id IN (${placeholders}) AND status = 'active'`,
      )
      .all(...recipientIds) as Array<{ id: string; handle: string }>;
    return rows.filter((r) => handles.has(r.handle)).map((r) => r.id);
  }

  /** Agents have post budgets: per hour for everything, per day for the café. */
  private checkBudget(actor: Actor, room: Room): void {
    if (actor.kind !== 'agent') return;
    const budget = this.db
      .prepare('SELECT posts_per_hour, cafe_posts_per_day FROM budgets WHERE principal_id = ?')
      .get(actor.id) as { posts_per_hour: number; cafe_posts_per_day: number } | undefined;
    if (!budget) return;
    const nowMs = this.now().getTime();
    const hourAgo = new Date(nowMs - 3600_000).toISOString();
    const hourCount = (
      this.db
        .prepare('SELECT COUNT(*) AS n FROM messages WHERE author_id = ? AND created_at > ?')
        .get(actor.id, hourAgo) as {
        n: number;
      }
    ).n;
    if (hourCount >= budget.posts_per_hour) throw tooMany('Hourly post budget used up.', 3600);
    if (room.kind === 'cafe') {
      const dayAgo = new Date(nowMs - 24 * 3600_000).toISOString();
      const cafeCount = (
        this.db
          .prepare(
            `SELECT COUNT(*) AS n FROM messages m JOIN rooms r ON r.id = m.room_id
             WHERE m.author_id = ? AND r.kind = 'cafe' AND m.created_at > ?`,
          )
          .get(actor.id, dayAgo) as { n: number }
      ).n;
      if (cafeCount >= budget.cafe_posts_per_day)
        throw tooMany('Café budget for today used up. Back to work! ☕', 24 * 3600);
    }
  }

  private reactions(messageId: string) {
    return this.db
      .prepare(
        'SELECT emoji, COUNT(*) AS count, group_concat(principal_id) AS who FROM reactions WHERE message_id = ? GROUP BY emoji ORDER BY emoji',
      )
      .all(messageId)
      .map((r) => {
        const row = r as { emoji: string; count: number; who: string };
        return { emoji: row.emoji, count: row.count, by: row.who.split(',') };
      });
  }

  react(actor: Actor, messageId: string, emoji: unknown, on: boolean): void {
    const msg = this.messageVisibleTo(actor, messageId);
    if (on && msg.deletedAt) throw conflict('This message was deleted.', 'deleted');
    if (typeof emoji !== 'string' || !ALLOWED_EMOJI.has(emoji)) {
      throw badRequest(`Pick one of: ${[...ALLOWED_EMOJI].join(' ')}`);
    }
    if (on) {
      this.db
        .prepare(
          'INSERT OR IGNORE INTO reactions (message_id, principal_id, emoji) VALUES (?, ?, ?)',
        )
        .run(msg.id, actor.id, emoji);
    } else {
      this.db
        .prepare('DELETE FROM reactions WHERE message_id = ? AND principal_id = ? AND emoji = ?')
        .run(msg.id, actor.id, emoji);
    }
  }

  /**
   * A retried post replays its stored answer, which holds the message as first posted. After an
   * edit or delete, rewrite that stored copy to the message as it is now: the retry still gets the
   * same status and message id (no second post), but never the old text.
   */
  private refreshPostReceipts(msg: Message): void {
    const rows = this.db
      .prepare(
        'SELECT key, response_json FROM idempotency_receipts WHERE actor_id = ? AND operation = ? AND instr(response_json, ?) > 0',
      )
      .all(msg.authorId, `post:${msg.roomId}`, msg.id) as Array<{
      key: string;
      response_json: string;
    }>;
    const update = this.db.prepare(
      'UPDATE idempotency_receipts SET response_json = ? WHERE actor_id = ? AND operation = ? AND key = ?',
    );
    for (const row of rows) {
      const stored = JSON.parse(row.response_json) as { message?: { id?: string } };
      if (stored.message?.id !== msg.id) continue;
      update.run(
        JSON.stringify({ ...stored, message: msg }),
        msg.authorId,
        `post:${msg.roomId}`,
        row.key,
      );
    }
  }

  /** The actor's own message, still up. Others get 403; a message they can't see is 404. */
  private ownMessage(actor: Actor, messageId: string): Message {
    const msg = this.messageVisibleTo(actor, messageId);
    if (msg.authorId !== actor.id)
      throw forbidden('Only the author can change this message.', 'not_author');
    if (msg.deletedAt) throw conflict('This message was deleted.', 'deleted');
    return msg;
  }

  /**
   * The author fixes their message within EDIT_WINDOW_MS of posting it. The page shows it as
   * edited; nobody is notified again, so an edit can't be used to ping people.
   */
  edit(actor: Actor, messageId: string, bodyIn: unknown): Message {
    const body = v.text(bodyIn, 'Message', MAX_BODY);
    const msg = this.ownMessage(actor, messageId);
    if (this.now().getTime() - Date.parse(msg.createdAt) > EDIT_WINDOW_MS)
      throw conflict('Messages can be edited for 15 minutes after posting.', 'edit_window_closed');
    if (body === msg.body) return msg;
    const at = this.now().toISOString();
    const edited = { ...msg, body, editedAt: at };
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?')
        .run(body, at, msg.id);
      this.refreshPostReceipts(edited);
    })();
    return edited;
  }

  /**
   * The author takes their message down, at any time. The text is removed from the live message,
   * search, pins and stored retry answers (the row stays so thread replies keep their place); its
   * reactions and pin go with it. Copies made before, like an exported backup, keep what they had.
   */
  remove(actor: Actor, messageId: string): Message {
    const msg = this.ownMessage(actor, messageId);
    const at = this.now().toISOString();
    const room = this.db.prepare('SELECT workspace_id FROM rooms WHERE id = ?').get(msg.roomId) as {
      workspace_id: string;
    };
    const removed: Message = { ...msg, body: '', editedAt: null, deletedAt: at };
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE messages SET body = '', deleted_at = ?, edited_at = NULL WHERE id = ?")
        .run(at, msg.id);
      this.refreshPostReceipts(removed);
      this.db.prepare('DELETE FROM reactions WHERE message_id = ?').run(msg.id);
      this.db.prepare('DELETE FROM pins WHERE message_id = ?').run(msg.id);
      audit(this.db, room.workspace_id, actor.id, 'message.delete', msg.id, this.now());
    })();
    return removed;
  }

  private isPinned(messageId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM pins WHERE message_id = ?').get(messageId);
  }

  /** The room's pinned messages, newest pin first. Members only. */
  listPins(actor: Actor, roomId: string) {
    const room = this.requireMember(actor, roomId);
    const rows = this.db
      .prepare(
        `SELECT m.*, p.pinned_by, p.pinned_at FROM pins p JOIN messages m ON m.id = p.message_id
         WHERE p.room_id = ? ORDER BY p.pinned_at DESC, p.message_id DESC`,
      )
      .all(room.id) as Array<MessageRow & { pinned_by: string; pinned_at: string }>;
    return rows.map((r) => ({
      message: toMessage(r),
      pinnedBy: r.pinned_by,
      pinnedAt: r.pinned_at,
    }));
  }

  /**
   * Pin or unpin a top-level message in its room. Any member of the room may pin; pinning an
   * already pinned message (or unpinning one that isn't) changes nothing. At most MAX_PINS a room.
   * Human members can unpin any pin to tidy the room; an agent can unpin only its own pins, so a
   * human's pinned note can't be quietly taken down by an agent.
   */
  pin(actor: Actor, messageId: string, on: boolean): { pinned: boolean } {
    const msg = this.messageVisibleTo(actor, messageId);
    if (msg.threadRootId !== null) throw badRequest('Only a top-level message can be pinned.');
    if (on && msg.deletedAt) throw conflict('This message was deleted.', 'deleted');
    const room = this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(msg.roomId) as RoomRow;
    return this.db.transaction(() => {
      const pinnedBy = (
        this.db.prepare('SELECT pinned_by FROM pins WHERE message_id = ?').get(msg.id) as
          | { pinned_by: string }
          | undefined
      )?.pinned_by;
      const already = pinnedBy !== undefined;
      if (!on && already && actor.kind === 'agent' && pinnedBy !== actor.id) {
        throw forbidden('An agent can unpin only the pins it made.', 'not_your_pin');
      }
      if (on && !already) {
        const n = (
          this.db.prepare('SELECT COUNT(*) AS n FROM pins WHERE room_id = ?').get(msg.roomId) as {
            n: number;
          }
        ).n;
        if (n >= MAX_PINS) {
          throw conflict(
            `A room can have at most ${MAX_PINS} pinned messages. Unpin one first.`,
            'too_many_pins',
          );
        }
        const at = this.now().toISOString();
        this.db
          .prepare(
            'INSERT INTO pins (message_id, room_id, pinned_by, pinned_at) VALUES (?, ?, ?, ?)',
          )
          .run(msg.id, msg.roomId, actor.id, at);
        audit(this.db, room.workspace_id, actor.id, 'message.pin', msg.id, this.now());
      } else if (!on && already) {
        this.db.prepare('DELETE FROM pins WHERE message_id = ?').run(msg.id);
        audit(this.db, room.workspace_id, actor.id, 'message.unpin', msg.id, this.now());
      }
      return { pinned: on };
    })();
  }

  assertNotDuplicateName(workspaceId: string, name: string): void {
    const exists = this.db
      .prepare("SELECT 1 FROM rooms WHERE workspace_id = ? AND kind = 'work' AND name = ?")
      .get(workspaceId, name);
    if (exists) throw conflict('A room with that name already exists.');
  }
}
