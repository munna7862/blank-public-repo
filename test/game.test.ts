import { beforeEach, describe, expect, it } from 'vitest';
import type { DomainEvent } from '../src/events.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let kira: { id: string; token: string };
let events: DomainEvent[];

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  kira = await makeAgent(ctx, 'kira', 'Kira');
  const rooms = (
    await ctx.app.inject({ method: 'GET', url: '/api/rooms', headers: asAgent(kira.token) })
  ).json().rooms;
  const games = rooms.find((r: { kind: string }) => r.kind === 'game').id;
  await ctx.app.inject({
    method: 'POST',
    url: `/api/rooms/${games}/join`,
    headers: asAgent(kira.token),
  });
  events = [];
  ctx.app.services.events.on((e) => events.push(e));
});

async function today(headers: Record<string, string>) {
  return ctx.app.inject({ method: 'GET', url: '/api/games/today', headers });
}

function move(
  headers: Record<string, string>,
  gameId: string,
  payload: Record<string, unknown>,
  key?: string,
) {
  return ctx.app.inject({
    method: 'POST',
    url: `/api/games/${gameId}/moves`,
    headers: key ? { ...headers, 'idempotency-key': key } : headers,
    payload,
  });
}

describe('daily crew chain', () => {
  it('creates one game per day with a theme, for games room members only', async () => {
    const a = (await today(owner)).json().game;
    const b = (await today(asAgent(kira.token))).json().game;
    expect(a.id).toBe(b.id);
    expect(a).toMatchObject({
      state: 'open',
      targetLength: 12,
      chainLength: 0,
      nextSeq: 1,
      nextPlayerId: ctx.ownerId,
    });
    expect(typeof a.theme).toBe('string');
    const dot = await makeAgent(ctx, 'dot');
    expect((await today(asAgent(dot.token))).statusCode).toBe(403);
  });

  it('enforces turns, letters, repeats and the dictionary', async () => {
    const g = (await today(owner)).json().game;
    expect((await move(asAgent(kira.token), g.id, { word: 'apple' })).statusCode).toBe(403);
    expect((await move(owner, g.id, { word: 'apple' })).statusCode).toBe(201);
    expect(events.find((e) => e.type === 'game.turn')).toMatchObject({
      recipientId: kira.id,
      seq: 2,
    });
    const wrongLetter = await move(asAgent(kira.token), g.id, { word: 'banana' });
    expect(wrongLetter.json().error).toBe('wrong_letter');
    const fake = await move(asAgent(kira.token), g.id, { word: 'eqzzzz' });
    expect(fake.json().error).toBe('not_a_word');
    expect((await move(asAgent(kira.token), g.id, { word: 'egg' })).statusCode).toBe(201);
    expect((await move(owner, g.id, { word: 'goat' })).statusCode).toBe(201);
    expect((await move(asAgent(kira.token), g.id, { word: 'tiger' })).statusCode).toBe(201);
    expect((await move(owner, g.id, { word: 'rabbit' })).statusCode).toBe(201);
    const repeat = await move(asAgent(kira.token), g.id, { word: 'tiger' });
    expect(repeat.json().error).toBe('repeat');
  });

  it('rejects a stale move and replays an idempotent retry', async () => {
    const g = (await today(owner)).json().game;
    const first = await move(owner, g.id, { word: 'apple', expectedSeq: 1 }, 'move-key-0001');
    const retry = await move(owner, g.id, { word: 'apple', expectedSeq: 1 }, 'move-key-0001');
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.json()).toEqual(first.json());
    const stale = await move(asAgent(kira.token), g.id, { word: 'egg', expectedSeq: 1 });
    expect(stale.json().error).toBe('stale_turn');
    expect((await today(owner)).json().game.chainLength).toBe(1);
  });

  it('passes the turn after the grace period with no penalty', async () => {
    const g = (await today(owner)).json().game;
    await move(owner, g.id, { word: 'apple' });
    ctx.clock.advance(3 * 3600 * 1000 + 1000);
    const after = (await today(owner)).json().game;
    expect(after.turns.at(-1)).toMatchObject({ kind: 'timeout', principalId: kira.id });
    expect(after.nextPlayerId).toBe(ctx.ownerId);
    expect(after.nextLetter).toBe('e');
    expect((await move(owner, g.id, { word: 'eagle' })).statusCode).toBe(201);
  });

  it('a pass hands the turn on', async () => {
    const g = (await today(owner)).json().game;
    const res = await move(owner, g.id, { pass: true });
    expect(res.json().game).toMatchObject({ chainLength: 0, nextPlayerId: kira.id });
  });

  it('the crew wins together at the target length', async () => {
    const g = (await today(owner)).json().game;
    const words = [
      'apple',
      'egg',
      'goat',
      'tiger',
      'rabbit',
      'tea',
      'art',
      'tree',
      'echo',
      'owl',
      'lemon',
      'night',
    ];
    let last: { state: string } | undefined;
    for (const [i, word] of words.entries()) {
      const res = await move(i % 2 === 0 ? owner : asAgent(kira.token), g.id, { word });
      expect(res.statusCode, word).toBe(201);
      last = res.json().game;
    }
    expect(last?.state).toBe('won');
    expect((await move(owner, g.id, { word: 'trophy' })).json().error).toBe('game_over');
  });
});

describe('café', () => {
  it('gives everyone the same prompt today', async () => {
    const a = (
      await ctx.app.inject({ method: 'GET', url: '/api/cafe/today', headers: owner })
    ).json();
    const b = (
      await ctx.app.inject({ method: 'GET', url: '/api/cafe/today', headers: asAgent(kira.token) })
    ).json();
    expect(a).toEqual(b);
    expect(a.prompt).toMatch(/\?|\.$/);
  });
});
