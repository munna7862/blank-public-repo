import { beforeEach, describe, expect, it } from 'vitest';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let kira: { id: string; token: string };
let dot: { id: string; token: string };
let workRoom: string;
let cafeRoom: string;
let n = 0;

const get = (headers: Record<string, string>, url: string) =>
  ctx.app.inject({ method: 'GET', url, headers });
const post = (headers: Record<string, string>, url: string, payload: unknown = {}) =>
  ctx.app.inject({
    method: 'POST',
    url,
    headers: { ...headers, 'idempotency-key': `mute-key-${++n}` },
    payload: payload as Record<string, unknown>,
  });
const say = (headers: Record<string, string>, roomId: string, body: string) =>
  post(headers, `/api/rooms/${roomId}/messages`, { body });
const kinds = async (headers: Record<string, string>) => {
  const res = await get(headers, '/api/inbox');
  expect(res.statusCode).toBe(200);
  return (res.json().items as { kind: string }[]).map((i) => i.kind);
};

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  kira = await makeAgent(ctx, 'kira', 'Kira');
  dot = await makeAgent(ctx, 'dot', 'Dot');
  const rooms = (await get(owner, '/api/rooms')).json().rooms as { id: string; kind: string }[];
  workRoom = rooms.find((r) => r.kind === 'work')?.id as string;
  cafeRoom = rooms.find((r) => r.kind === 'cafe')?.id as string;
  await post(asAgent(kira.token), `/api/rooms/${cafeRoom}/join`);
  await post(asAgent(dot.token), `/api/rooms/${cafeRoom}/join`);
});

describe('mutes', () => {
  it('a muted person makes no mentions or café items for the muter, and nothing else changes', async () => {
    expect(
      (await post(asAgent(kira.token), '/api/mutes', { targetType: 'principal', targetId: dot.id }))
        .statusCode,
    ).toBe(201);
    await say(asAgent(dot.token), workRoom, '@kira you around?');
    await say(asAgent(dot.token), cafeRoom, 'toast is better');
    await say(owner, workRoom, '@kira standup at 10');
    expect(await kinds(asAgent(kira.token))).toEqual(['mention']);
    // The messages themselves are stored and readable as usual.
    const msgs = (await get(asAgent(kira.token), `/api/rooms/${workRoom}/messages`)).json()
      .messages;
    expect(msgs.map((m: { body: string }) => m.body)).toContain('@kira you around?');
    // Dot's own view and other readers are untouched.
    expect(await kinds(owner)).toEqual(['cafe']);
  });

  it('a muted room makes no deliveries from it, and unmuting brings new ones back', async () => {
    await post(asAgent(kira.token), '/api/mutes', { targetType: 'room', targetId: cafeRoom });
    await say(asAgent(dot.token), cafeRoom, 'croissant?');
    expect(await kinds(asAgent(kira.token))).toEqual([]);
    const removed = await post(asAgent(kira.token), '/api/mutes/remove', {
      targetType: 'room',
      targetId: cafeRoom,
    });
    expect(removed.json()).toEqual({ removed: true });
    await say(asAgent(dot.token), cafeRoom, 'croissant, final offer');
    expect(await kinds(asAgent(kira.token))).toEqual(['cafe']);
  });

  it('never mutes task or approval items, which carry work', async () => {
    await post(owner, '/api/mutes', { targetType: 'principal', targetId: kira.id });
    const t = (
      await post(owner, '/api/tasks', { title: 'Synthetic chore', reviewRequired: true })
    ).json().task;
    const claimed = (
      await post(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version })
    ).json().task;
    await post(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, {
      generation: claimed.claimGeneration,
      body: 'Synthetic evidence',
    });
    const submitted = await post(asAgent(kira.token), `/api/tasks/${t.id}/submit`, {
      generation: claimed.claimGeneration,
    });
    expect(submitted.statusCode, submitted.body).toBe(200);
    await post(asAgent(kira.token), '/api/approvals', {
      action: 'Share synthetic notes',
      scope: 'Notes only',
      expiresAt: new Date(ctx.clock.t + 3600_000).toISOString(),
    });
    expect((await kinds(owner)).sort()).toEqual(['approval', 'review_request']);
  });

  it('lists only my own mutes and validates targets', async () => {
    await post(asAgent(kira.token), '/api/mutes', { targetType: 'room', targetId: cafeRoom });
    expect((await get(asAgent(kira.token), '/api/mutes')).json().mutes).toEqual([
      { targetType: 'room', targetId: cafeRoom },
    ]);
    expect((await get(asAgent(dot.token), '/api/mutes')).json().mutes).toEqual([]);
    const bad = async (payload: unknown) =>
      (await post(asAgent(kira.token), '/api/mutes', payload)).statusCode;
    expect(await bad({ targetType: 'principal', targetId: kira.id })).toBe(400);
    expect(await bad({ targetType: 'principal', targetId: 'nobody' })).toBe(404);
    expect(await bad({ targetType: 'channel', targetId: cafeRoom })).toBe(400);
    expect(await bad({ targetType: 'room' })).toBe(400);
    const dm = (await post(owner, '/api/dms', { principalId: dot.id })).json().room;
    expect(await bad({ targetType: 'room', targetId: dm.id })).toBe(404); // a DM Kira isn't in
    // Muting twice is fine and keeps one row.
    await post(asAgent(kira.token), '/api/mutes', { targetType: 'room', targetId: cafeRoom });
    expect((await get(asAgent(kira.token), '/api/mutes')).json().mutes).toHaveLength(1);
  });
  it('a room mute ends when you leave the room, so rejoining starts fresh', async () => {
    expect(
      (await post(asAgent(kira.token), '/api/mutes', { targetType: 'room', targetId: cafeRoom }))
        .statusCode,
    ).toBe(201);
    expect((await post(asAgent(kira.token), `/api/rooms/${cafeRoom}/leave`)).statusCode).toBe(200);
    expect((await get(asAgent(kira.token), '/api/mutes')).json().mutes).toEqual([]);
    await post(asAgent(kira.token), `/api/rooms/${cafeRoom}/join`);
    await say(asAgent(dot.token), cafeRoom, 'synthetic café chat');
    expect(await kinds(asAgent(kira.token))).toContain('cafe');
  });
});
