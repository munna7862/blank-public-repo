import type { Db } from '../db/index.js';
import { badRequest, conflict, forbidden, notFound } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type { Actor } from '../domain/types.js';
import type { EventBus } from '../events.js';
import type { RoomService } from '../rooms/service.js';
import { pickFor, THEMES } from './themes.js';
import { isWord } from './words.js';

export const GRACE_MS = 3 * 3600 * 1000;
export const TARGET_LENGTH = 12;

interface GameRow {
  id: string;
  room_id: string;
  day: string;
  theme: string;
  target_length: number;
  state: 'open' | 'won' | 'closed';
  version: number;
  created_at: string;
}
interface TurnRow {
  id: string;
  principal_id: string;
  kind: 'word' | 'pass' | 'timeout';
  word: string | null;
  seq: number;
  created_at: string;
}

/**
 * Daily crew chain: one shared word chain per day in the games room.
 * Each word starts with the last letter of the previous one; no repeats; the crew wins together
 * at the target length. Turns rotate through the room's members; after a grace period with no
 * move, the turn passes to the next player (a 'timeout' turn, no penalty).
 */
export class GameService {
  constructor(
    private readonly db: Db,
    private readonly rooms: RoomService,
    private readonly events: EventBus,
    private readonly now: () => Date,
  ) {}

  private gamesRoom(actor: Actor): string {
    const row = this.db
      .prepare(
        "SELECT id FROM rooms WHERE workspace_id = ? AND kind = 'game' ORDER BY created_at LIMIT 1",
      )
      .get(actor.workspaceId) as { id: string } | undefined;
    if (!row) throw notFound('This workspace has no games room.');
    return row.id;
  }

  /** Today's game (created on first look). The actor must have joined the games room. */
  today(actor: Actor) {
    const roomId = this.gamesRoom(actor);
    this.rooms.requireMember(actor, roomId);
    const day = this.now().toISOString().slice(0, 10);
    return this.db.transaction(() => {
      this.closeOldRounds(roomId, day);
      let game = this.db
        .prepare('SELECT * FROM games WHERE room_id = ? AND day = ?')
        .get(roomId, day) as GameRow | undefined;
      if (!game) {
        const id = newId();
        this.db
          .prepare(
            "INSERT INTO games (id, room_id, day, theme, target_length, state, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)",
          )
          .run(
            id,
            roomId,
            day,
            pickFor(THEMES, `${actor.workspaceId}:${day}`),
            TARGET_LENGTH,
            this.now().toISOString(),
          );
        game = this.db.prepare('SELECT * FROM games WHERE id = ?').get(id) as GameRow;
      }
      this.applyTimeouts(actor.workspaceId, game);
      return this.view(game.id);
    })();
  }

  get(actor: Actor, gameId: string) {
    const game = this.gameFor(actor, gameId);
    return this.db.transaction(() => {
      this.closeOldRounds(game.room_id, this.now().toISOString().slice(0, 10));
      this.applyTimeouts(actor.workspaceId, game);
      return this.view(game.id);
    })();
  }

  /** Rounds from earlier days end when the day does, so nobody can keep playing them. */
  private closeOldRounds(roomId: string, day: string): void {
    this.db
      .prepare(
        "UPDATE games SET state = 'closed', version = version + 1 WHERE room_id = ? AND state = 'open' AND day < ?",
      )
      .run(roomId, day);
  }

  /** Throws unless the actor can see this game. Used to re-check access on replays. */
  requireAccess(actor: Actor, gameId: string): void {
    this.gameFor(actor, gameId);
  }

  private gameFor(actor: Actor, gameId: string): GameRow {
    const game = this.db.prepare('SELECT * FROM games WHERE id = ?').get(gameId) as
      | GameRow
      | undefined;
    if (!game) throw notFound('Game not found.');
    this.rooms.requireMember(actor, game.room_id);
    return game;
  }

  private players(roomId: string): string[] {
    return (
      this.db
        .prepare(
          `SELECT p.id FROM room_members m JOIN principals p ON p.id = m.principal_id
           WHERE m.room_id = ? AND p.status = 'active' ORDER BY p.id`,
        )
        .all(roomId) as Array<{ id: string }>
    ).map((r) => r.id);
  }

  private turns(gameId: string): TurnRow[] {
    return this.db
      .prepare('SELECT * FROM game_turns WHERE game_id = ? ORDER BY seq')
      .all(gameId) as TurnRow[];
  }

  /** Who should move next, given the turns so far. */
  private nextPlayer(players: string[], turns: TurnRow[]): string | undefined {
    if (players.length === 0) return undefined;
    const last = turns.at(-1);
    if (!last) return players[0];
    const idx = players.indexOf(last.principal_id);
    // If the last player left, continue from where they would have been.
    if (idx === -1) {
      const after = players.find((p) => p > last.principal_id);
      return after ?? players[0];
    }
    return players[(idx + 1) % players.length];
  }

  /** Lazily records 'timeout' turns for every grace period that passed with no move. */
  private applyTimeouts(workspaceId: string, game: GameRow): void {
    if (game.state !== 'open') return;
    // Only today's round catches up on missed turns; older rounds are closed instead.
    if (game.day !== this.now().toISOString().slice(0, 10)) return;
    const players = this.players(game.room_id);
    if (players.length < 2) return;
    const nowMs = this.now().getTime();
    let turns = this.turns(game.id);
    let lastAt = Date.parse(turns.at(-1)?.created_at ?? game.created_at);
    let added = 0;
    // Cap the catch-up so a long-idle game does not write unbounded rows.
    while (nowMs - lastAt >= GRACE_MS && added < players.length * 2) {
      const who = this.nextPlayer(players, turns) as string;
      lastAt += GRACE_MS;
      const seq = (turns.at(-1)?.seq ?? 0) + 1;
      this.db
        .prepare(
          "INSERT INTO game_turns (id, game_id, principal_id, kind, seq, created_at) VALUES (?, ?, ?, 'timeout', ?, ?)",
        )
        .run(newId(), game.id, who, seq, new Date(lastAt).toISOString());
      turns = this.turns(game.id);
      added++;
    }
    if (added > 0) {
      this.bumpVersion(game.id);
      this.announceTurn(workspaceId, game.id, players, turns);
    }
  }

  private bumpVersion(gameId: string): void {
    this.db.prepare('UPDATE games SET version = version + 1 WHERE id = ?').run(gameId);
  }

  private announceTurn(
    workspaceId: string,
    gameId: string,
    players: string[],
    turns: TurnRow[],
  ): void {
    const next = this.nextPlayer(players, turns);
    if (next) {
      this.events.emit({
        type: 'game.turn',
        workspaceId,
        gameId,
        recipientId: next,
        seq: (turns.at(-1)?.seq ?? 0) + 1,
      });
    }
  }

  /**
   * Plays a word or a pass. `expectedSeq` must equal the next sequence number, so a stale client
   * gets a 409 instead of a surprise move.
   */
  move(
    actor: Actor,
    gameId: string,
    input: { word?: unknown; pass?: unknown; expectedSeq?: unknown },
  ) {
    const game = this.gameFor(actor, gameId);
    const expectedSeq = input.expectedSeq;
    if (typeof expectedSeq !== 'number' || !Number.isSafeInteger(expectedSeq) || expectedSeq < 1) {
      throw badRequest('expectedSeq is required: send the number of the move you are making.');
    }
    return this.db.transaction(() => {
      this.closeOldRounds(game.room_id, this.now().toISOString().slice(0, 10));
      this.applyTimeouts(actor.workspaceId, game);
      const fresh = this.db.prepare('SELECT * FROM games WHERE id = ?').get(game.id) as GameRow;
      if (fresh.state !== 'open') throw conflict('This round is over.', 'game_over');
      const players = this.players(fresh.room_id);
      const turns = this.turns(fresh.id);
      const nextSeq = (turns.at(-1)?.seq ?? 0) + 1;
      if (expectedSeq !== nextSeq) {
        throw conflict(`The game moved on. Next move is #${nextSeq}.`, 'stale_turn');
      }
      const next = this.nextPlayer(players, turns);
      if (next !== actor.id) throw forbidden("It's not your turn yet.", 'not_your_turn');

      let kind: 'word' | 'pass' = 'pass';
      let word: string | null = null;
      if (input.pass !== true) {
        if (typeof input.word !== 'string') throw badRequest('Send a word, or pass.');
        word = input.word.trim().toLowerCase();
        if (!/^[a-z]{2,20}$/.test(word)) throw badRequest('Words are 2-20 letters, a to z.');
        const played = turns.filter((t) => t.kind === 'word').map((t) => t.word as string);
        const prev = played.at(-1);
        if (prev && word[0] !== prev.at(-1)) {
          throw badRequest(`Your word must start with "${prev.at(-1)}".`, 'wrong_letter');
        }
        if (played.includes(word))
          throw badRequest('That word was already played this round.', 'repeat');
        if (!isWord(word))
          throw badRequest("That's not in our dictionary. Nice try 😄", 'not_a_word');
        kind = 'word';
      }
      this.db
        .prepare(
          'INSERT INTO game_turns (id, game_id, principal_id, kind, word, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(newId(), fresh.id, actor.id, kind, word, nextSeq, this.now().toISOString());
      const wordCount = turns.filter((t) => t.kind === 'word').length + (kind === 'word' ? 1 : 0);
      if (wordCount >= fresh.target_length) {
        this.db
          .prepare("UPDATE games SET state = 'won', version = version + 1 WHERE id = ?")
          .run(fresh.id);
      } else {
        this.bumpVersion(fresh.id);
        this.announceTurn(actor.workspaceId, fresh.id, players, this.turns(fresh.id));
      }
      return this.view(fresh.id);
    })();
  }

  private view(gameId: string) {
    const game = this.db.prepare('SELECT * FROM games WHERE id = ?').get(gameId) as GameRow;
    const turns = this.turns(gameId);
    const players = this.players(game.room_id);
    const words = turns.filter((t) => t.kind === 'word');
    const lastWord = words.at(-1)?.word ?? null;
    return {
      id: game.id,
      day: game.day,
      theme: game.theme,
      state: game.state,
      version: game.version,
      targetLength: game.target_length,
      chainLength: words.length,
      nextLetter: lastWord ? lastWord.at(-1) : null,
      nextSeq: (turns.at(-1)?.seq ?? 0) + 1,
      nextPlayerId:
        game.state === 'open' && players.length > 0 ? this.nextPlayer(players, turns) : null,
      players,
      turns: turns.map((t) => ({
        seq: t.seq,
        principalId: t.principal_id,
        kind: t.kind,
        word: t.word,
        at: t.created_at,
      })),
    };
  }
}
