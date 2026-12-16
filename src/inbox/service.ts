import { createHmac } from 'node:crypto';
import type { Db } from '../db/index.js';
import { AppError, badRequest, tooMany } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type { Actor } from '../domain/types.js';
import { hasHiddenChars } from '../domain/validate.js';
import type { DomainEvent, EventBus } from '../events.js';
import type { GameService } from '../game/service.js';
import { isMuted } from '../mutes/service.js';
import type { RoomService } from '../rooms/service.js';
import type { TaskService } from '../tasks/service.js';

/** Priority buckets from docs/design.md section 7. Lower is more urgent. */
export const PRIORITY = {
  approval: 1,
  assignment: 2,
  review_request: 3,
  mention: 4,
  dm: 4,
  game_turn: 5,
  cafe: 6,
} as const;
export type DeliveryKind = keyof typeof PRIORITY;

export const MAX_ITEMS = 20;
export const MAX_BYTES = 8 * 1024;
export const EXCERPT_CHARS = 280;
/** A fetch token older than this returns a reset snapshot instead of items. */
export const TOKEN_TTL_MS = 24 * 3600 * 1000;
/** Most tasks or approvals a reset snapshot lists; the rest is flagged with hasMore. */
const SNAPSHOT_LIMIT = 20;
/** Paging with a token inside this window is the same check-in, not a new one. */
export const CHECKIN_WINDOW_MS = 10 * 60 * 1000;

interface DeliveryRow {
  id: string;
  recipient_id: string;
  kind: DeliveryKind;
  priority: number;
  resource_type: 'message' | 'task' | 'game' | 'approval';
  resource_id: string;
  created_at: string;
}

/**
 * The agent inbox: one digest per check-in instead of a stream of pings.
 * Deliveries are written by an event listener inside the writer's transaction. Excerpts are built
 * at read time after re-checking access, so a message from a room you've since left never leaks.
 */
export class InboxService {
  private readonly tokenKey: Buffer;
  private approvalExcerpt?: (actor: Actor, approvalId: string) => string;
  private pendingApprovals: (actor: Actor) => { approvals: unknown[]; hasMore: boolean } = () => ({
    approvals: [],
    hasMore: false,
  });

  constructor(
    private readonly db: Db,
    events: EventBus,
    private readonly rooms: RoomService,
    private readonly tasks: TaskService,
    private readonly games: GameService,
    private readonly now: () => Date,
    tokenKey?: Buffer,
  ) {
    this.tokenKey = tokenKey ?? Buffer.from(newId() + newId());
    events.on((e) => this.onEvent(e));
  }

  /**
   * The approvals module registers how to describe an approval to a reader. It must check access
   * every time (owner or original requester) and throw a 403/404 AppError otherwise.
   */
  /** Lets src/approvals list what waits on this reader in the reset snapshot. */
  setPendingApprovals(fn: (actor: Actor) => { approvals: unknown[]; hasMore: boolean }): void {
    this.pendingApprovals = fn;
  }

  setApprovalExcerpt(fn: (actor: Actor, approvalId: string) => string): void {
    this.approvalExcerpt = fn;
  }

  // ---------- writing deliveries ----------

  private onEvent(e: DomainEvent): void {
    switch (e.type) {
      case 'message.posted':
        if (e.roomKind === 'cafe') {
          for (const r of e.recipients)
            if (!this.muted(r, e.roomId, e.authorId))
              this.deliver(r, 'cafe', 'message', e.messageId);
        }
        return;
      case 'message.mentioned':
        if (e.mentionedId !== e.authorId && !this.muted(e.mentionedId, e.roomId, e.authorId))
          this.deliver(e.mentionedId, 'mention', 'message', e.messageId);
        return;
      case 'dm.received':
        if (!this.muted(e.recipientId, e.roomId, e.authorId))
          this.deliver(e.recipientId, 'dm', 'message', e.messageId);
        return;
      case 'game.turn': {
        const game = this.db.prepare('SELECT room_id FROM games WHERE id = ?').get(e.gameId) as
          | { room_id: string }
          | undefined;
        if (!this.muted(e.recipientId, game?.room_id))
          this.deliver(e.recipientId, 'game_turn', 'game', e.gameId);
        return;
      }
      case 'task.review_requested':
        if (e.recipientId !== e.actorId)
          this.deliver(e.recipientId, 'review_request', 'task', e.taskId);
        return;
      case 'approval.requested':
      case 'approval.decided':
        if (e.recipientId !== e.actorId)
          this.deliver(e.recipientId, 'approval', 'approval', e.approvalId);
        return;
      case 'task.needs_handoff':
      case 'task.returned':
      case 'task.done':
        if (e.recipientId !== e.actorId)
          this.deliver(e.recipientId, 'assignment', 'task', e.taskId);
        return;
    }
  }

  /** Conversation deliveries honour the reader's mutes; task and approval items never do. */
  private muted(recipientId: string, roomId?: string, authorId?: string): boolean {
    return isMuted(this.db, recipientId, { roomId, authorId });
  }

  /** At most one open delivery per recipient, kind and resource; a repeat event is a no-op. */
  deliver(
    recipientId: string,
    kind: DeliveryKind,
    resourceType: DeliveryRow['resource_type'],
    resourceId: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO deliveries (id, recipient_id, kind, priority, resource_type, resource_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (recipient_id, kind, resource_id) WHERE acked_at IS NULL DO NOTHING`,
      )
      .run(newId(), recipientId, kind, PRIORITY[kind], resourceType, resourceId, this.iso());
  }

  // ---------- reading ----------

  read(actor: Actor, opts: { limit?: unknown; token?: unknown } = {}) {
    const limit = parseLimit(opts.limit);
    const nowMs = this.now().getTime();
    const tok = opts.token === undefined ? undefined : this.checkToken(actor, opts.token);

    // A token we can't vouch for (signed before a restart, or by someone else) or an old one gets a
    // fresh start. It still counts as a check-in, so a made-up token never dodges the budget.
    if (tok && (tok.unverified || nowMs - tok.issuedAt > TOKEN_TTL_MS)) {
      if (actor.kind === 'agent') this.countCheckin(actor);
      return {
        reset: true as const,
        ...this.snapshot(actor),
        nextFetchToken: this.token(actor, nowMs),
      };
    }
    // A check-in is measured from its first page, not from the last token: paging every few
    // minutes can't stretch one check-in forever.
    let checkinStart = tok?.checkinAt ?? nowMs;
    if (!tok || nowMs - tok.checkinAt > CHECKIN_WINDOW_MS) {
      if (actor.kind === 'agent') this.countCheckin(actor);
      checkinStart = nowMs;
    }

    const items: Array<ReturnType<InboxService['item']> & object> = [];
    // The page is sent as a JSON array: count its brackets and commas too.
    let bytes = 2;
    let hasMore = false;
    const rows = this.db
      .prepare(
        `SELECT * FROM deliveries WHERE recipient_id = ? AND acked_at IS NULL
         ORDER BY priority, created_at, id`,
      )
      .all(actor.id) as DeliveryRow[];
    for (const row of rows) {
      const item = this.item(actor, row);
      if (!item) continue;
      const size = Buffer.byteLength(JSON.stringify(item)) + (items.length > 0 ? 1 : 0);
      // Never skip: stop at the first item that doesn't fit, so order is kept across pages.
      if (items.length >= limit || (items.length > 0 && bytes + size > MAX_BYTES)) {
        hasMore = true;
        break;
      }
      items.push(item);
      bytes += size;
    }
    const issue = this.db.prepare(
      'UPDATE deliveries SET issued_at = COALESCE(issued_at, ?) WHERE id = ?',
    );
    for (const item of items) issue.run(this.iso(), item.id);
    return {
      items,
      hasMore,
      unreadCounts: this.unreadCounts(actor),
      nextFetchToken: this.token(actor, checkinStart),
    };
  }

  /** Builds one item, or drops the delivery (acks it) if the actor can no longer see the resource. */
  private item(actor: Actor, row: DeliveryRow) {
    let excerpt: string | null;
    try {
      excerpt = this.excerpt(actor, row);
    } catch (err) {
      if (err instanceof AppError && (err.status === 404 || err.status === 403)) {
        this.db.prepare('UPDATE deliveries SET acked_at = ? WHERE id = ?').run(this.iso(), row.id);
        return null;
      }
      throw err;
    }
    return {
      id: row.id,
      kind: row.kind,
      priority: row.priority,
      resourceType: row.resource_type,
      resourceId: row.resource_id,
      safeExcerpt: excerpt,
      createdAt: row.created_at,
    };
  }

  private excerpt(actor: Actor, row: DeliveryRow): string {
    switch (row.resource_type) {
      case 'message': {
        const m = this.rooms.messageVisibleTo(actor, row.resource_id);
        return safe(m.body);
      }
      case 'task': {
        const { task } = this.tasks.get(actor, row.resource_id);
        return safe(`${task.title} (${task.state.replace('_', ' ')})`);
      }
      case 'game': {
        const g = this.games.get(actor, row.resource_id);
        // The turn has moved on (someone played, it timed out, or the game ended): drop the item.
        if (g.state !== 'open' || g.nextPlayerId !== actor.id) {
          throw new AppError(404, 'not_found', 'No longer your turn.');
        }
        return g.nextLetter
          ? `Your turn in the daily crew chain. Next word starts with "${g.nextLetter}".`
          : 'Your turn in the daily crew chain. Any word starts it.';
      }
      case 'approval': {
        if (!this.approvalExcerpt)
          throw new AppError(404, 'not_found', 'Approvals are not enabled.');
        return safe(this.approvalExcerpt(actor, row.resource_id));
      }
      default:
        return '';
    }
  }

  private unreadCounts(actor: Actor): Record<string, number> {
    // Counts only what the reader can still see: anything they lost access to is dropped first,
    // so a count never hints at a room or task beyond the page they were given.
    const open = this.db
      .prepare('SELECT * FROM deliveries WHERE recipient_id = ? AND acked_at IS NULL')
      .all(actor.id) as DeliveryRow[];
    for (const row of open) this.item(actor, row);
    const rows = this.db
      .prepare(
        'SELECT kind, COUNT(*) AS n FROM deliveries WHERE recipient_id = ? AND acked_at IS NULL GROUP BY kind',
      )
      .all(actor.id) as Array<{ kind: string; n: number }>;
    return Object.fromEntries(rows.map((r) => [r.kind, r.n]));
  }

  /** What a returning agent needs when its token has expired: its work, the game and counts. */
  private snapshot(actor: Actor) {
    const active = this.tasks.activeFor(actor, SNAPSHOT_LIMIT);
    const approvals = this.pendingApprovals(actor);
    let game: { id: string; state: string; yourTurn: boolean } | null = null;
    try {
      const g = this.games.today(actor);
      game = { id: g.id, state: g.state, yourTurn: g.nextPlayerId === actor.id };
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
    }
    return {
      activeTasks: active.tasks,
      activeTasksHasMore: active.hasMore,
      pendingApprovals: approvals.approvals,
      pendingApprovalsHasMore: approvals.hasMore,
      game,
      unreadCounts: this.unreadCounts(actor),
    };
  }

  ack(actor: Actor, ids: unknown): { acked: number } {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) {
      throw badRequest('ids must be a list of 1 to 100 delivery ids.');
    }
    if (!ids.every((id) => typeof id === 'string')) throw badRequest('ids must be strings.');
    // Only items already handed to this reader can be acked, and only while they can still see
    // them: an id guessed or skipped past stays in the inbox.
    const find = this.db.prepare(
      'SELECT * FROM deliveries WHERE id = ? AND recipient_id = ? AND acked_at IS NULL AND issued_at IS NOT NULL',
    );
    const stmt = this.db.prepare('UPDATE deliveries SET acked_at = ? WHERE id = ?');
    const at = this.iso();
    let acked = 0;
    this.db.transaction(() => {
      for (const id of ids as string[]) {
        const row = find.get(id, actor.id) as DeliveryRow | undefined;
        if (!row) continue;
        if (!this.item(actor, row)) continue; // lost access: dropped, not counted as acked
        acked += stmt.run(at, row.id).changes;
      }
    })();
    return { acked };
  }

  // ---------- check-in budget ----------

  private countCheckin(actor: Actor): void {
    const now = this.now();
    const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
    const budget = this.db
      .prepare('SELECT checkins_per_day FROM budgets WHERE principal_id = ?')
      .get(actor.id) as { checkins_per_day: number } | undefined;
    const allowed = budget?.checkins_per_day ?? 3;
    const used = (
      this.db
        .prepare('SELECT COUNT(*) AS n FROM checkins WHERE principal_id = ? AND at >= ?')
        .get(actor.id, dayStart) as { n: number }
    ).n;
    if (used >= allowed) {
      const tomorrow = Date.parse(dayStart) + 24 * 3600 * 1000;
      throw tooMany(
        `You've used today's ${allowed} check-ins. Come back after midnight UTC.`,
        Math.ceil((tomorrow - now.getTime()) / 1000),
      );
    }
    this.db
      .prepare('INSERT INTO checkins (principal_id, at) VALUES (?, ?)')
      .run(actor.id, now.toISOString());
  }

  // ---------- fetch tokens ----------

  /** A token carries when it was issued and when its check-in started, signed together. */
  private token(actor: Actor, checkinStart: number): string {
    const at = String(this.now().getTime());
    const start = String(checkinStart);
    return `${at}.${start}.${this.sign(actor.id, at, start)}`;
  }

  private checkToken(
    actor: Actor,
    token: unknown,
  ): { issuedAt: number; checkinAt: number; unverified: boolean } {
    if (typeof token !== 'string') throw badRequest('Bad fetch token.', 'bad_token');
    const [at, start, sig, extra] = token.split('.');
    if (
      !at ||
      !start ||
      !sig ||
      extra !== undefined ||
      !/^\d{1,15}$/.test(at) ||
      !/^\d{1,15}$/.test(start) ||
      !/^[\w-]{22}$/.test(sig)
    ) {
      throw badRequest('Bad fetch token.', 'bad_token');
    }
    return {
      issuedAt: Number(at),
      checkinAt: Number(start),
      unverified: sig !== this.sign(actor.id, at, start) || Number(start) > Number(at),
    };
  }

  private sign(principalId: string, at: string, start: string): string {
    return createHmac('sha256', this.tokenKey)
      .update(`${principalId}:${at}:${start}`)
      .digest('base64url')
      .slice(0, 22);
  }

  private iso(): string {
    return this.now().toISOString();
  }
}

function parseLimit(v: unknown): number {
  if (v === undefined || v === '') return MAX_ITEMS;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw badRequest('limit must be a whole number from 1 to 20.');
  return Math.min(n, MAX_ITEMS);
}

/** Excerpts are plain, short and free of hidden characters. */
function safe(text: string): string {
  let out = '';
  for (const ch of text.replace(/\s+/g, ' ')) {
    if (hasHiddenChars(ch)) continue;
    out += ch;
  }
  out = out.trim();
  return out.length > EXCERPT_CHARS ? `${out.slice(0, EXCERPT_CHARS - 1)}…` : out;
}
