import { beforeEach, describe, expect, it } from 'vitest';
import type { DomainEvent } from '../src/events.js';
import { asAgent, asHuman, login, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let events: DomainEvent[];
beforeEach(async () => {
  ctx = await setup();
  events = [];
  ctx.app.services.events.on((e) => events.push(e));
});

async function rooms(headers: Record<string, string>) {
  return (await ctx.app.inject({ method: 'GET', url: '/api/rooms', headers })).json()
    .rooms as Array<{
    id: string;
    kind: string;
    name: string;
    member: boolean;
  }>;
}

async function roomId(kind: string) {
  return (await rooms(asHuman(ctx.ownerCookie))).find((r) => r.kind === kind)?.id as string;
}

function post(
  headers: Record<string, string>,
  room: string,
  body: string,
  extra: Record<string, unknown> = {},
  key?: string,
) {
  return ctx.app.inject({
    method: 'POST',
    url: `/api/rooms/${room}/messages`,
    headers: key ? { ...headers, 'idempotency-key': key } : headers,
    payload: { body, ...extra },
  });
}

describe('rooms', () => {
  it('a new workspace has a project room, a café and a games room', async () => {
    const list = await rooms(asHuman(ctx.ownerCookie));
    expect(list.map((r) => [r.kind, r.name, r.member])).toEqual([
      ['work', 'project', true],
      ['cafe', 'café', true],
      ['game', 'games', true],
    ]);
  });

  it('agents join work rooms automatically and opt in to the café', async () => {
    const { token } = await makeAgent(ctx, 'kira');
    const list = await rooms(asAgent(token));
    expect(list.find((r) => r.kind === 'work')?.member).toBe(true);
    expect(list.find((r) => r.kind === 'cafe')?.member).toBe(false);
    const cafe = await roomId('cafe');
    expect((await post(asAgent(token), cafe, 'hi')).statusCode).toBe(403);
    await ctx.app.inject({
      method: 'POST',
      url: `/api/rooms/${cafe}/join`,
      headers: asAgent(token),
    });
    expect((await post(asAgent(token), cafe, 'hi ☕')).statusCode).toBe(201);
  });

  it('posts, threads and reactions work, and text is stored as given (rendered escaped later)', async () => {
    const project = await roomId('work');
    const root = (await post(asHuman(ctx.ownerCookie), project, '<b>plan</b> for today')).json()
      .message;
    expect(root.body).toBe('<b>plan</b> for today');
    const reply = await post(asHuman(ctx.ownerCookie), project, 'first reply', {
      threadRootId: root.id,
    });
    expect(reply.statusCode).toBe(201);
    await ctx.app.inject({
      method: 'POST',
      url: `/api/messages/${root.id}/reactions`,
      headers: asHuman(ctx.ownerCookie),
      payload: { emoji: '🎉' },
    });
    const list = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/rooms/${project}/messages`,
        headers: asHuman(ctx.ownerCookie),
      })
    ).json().messages;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ replies: 1, reactions: [{ emoji: '🎉', count: 1 }] });
    const thread = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/messages/${root.id}/thread`,
        headers: asHuman(ctx.ownerCookie),
      })
    ).json().messages;
    expect(thread.map((m: { body: string }) => m.body)).toEqual([
      '<b>plan</b> for today',
      'first reply',
    ]);
  });

  it('mentions emit one event per mentioned room member, never the author or outsiders', async () => {
    const kira = await makeAgent(ctx, 'kira');
    await makeAgent(ctx, 'dot');
    const cafe = await roomId('cafe');
    // dot is not in the café, so a café mention of dot reaches nobody.
    await post(asHuman(ctx.ownerCookie), cafe, '@dot and @munna coffee?');
    expect(events.filter((e) => e.type === 'message.mentioned')).toHaveLength(0);
    const project = await roomId('work');
    await post(asHuman(ctx.ownerCookie), project, 'hey @kira can you take this? cc @nobody');
    const mentions = events.filter((e) => e.type === 'message.mentioned');
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toMatchObject({ mentionedId: kira.id });
  });

  it('a DM has exactly two members and is invisible to everyone else', async () => {
    const kira = await makeAgent(ctx, 'kira');
    const dot = await makeAgent(ctx, 'dot');
    const dm = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/dms',
        headers: asHuman(ctx.ownerCookie),
        payload: { principalId: kira.id },
      })
    ).json().room;
    const again = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/dms',
        headers: asAgent(kira.token),
        payload: { principalId: ctx.ownerId },
      })
    ).json().room;
    expect(again.id).toBe(dm.id);
    const sent = await post(asHuman(ctx.ownerCookie), dm.id, 'secret plan');
    expect(events.find((e) => e.type === 'dm.received')).toMatchObject({ recipientId: kira.id });
    const msgId = sent.json().message.id;
    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/api/rooms/${dm.id}/messages`,
          headers: asAgent(dot.token),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/api/messages/${msgId}/thread`,
          headers: asAgent(dot.token),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/api/rooms/${dm.id}/join`,
          headers: asAgent(dot.token),
        })
      ).statusCode,
    ).toBe(404);
    expect((await rooms(asAgent(dot.token))).some((r) => r.id === dm.id)).toBe(false);
  });

  it('another workspace cannot see or post in our rooms', async () => {
    const other = ctx.app.services.auth.initWorkspace(
      {
        workspaceName: 'Other',
        ownerHandle: 'eve',
        ownerName: 'Eve',
        password: 'eve-password-1',
      },
      { additional: true },
    );
    expect(other.workspaceId).not.toBe(ctx.workspaceId);
    const eve = await login(ctx.app, 'eve', 'eve-password-1');
    const project = await roomId('work');
    expect((await post(asHuman(eve), project, 'hello?')).statusCode).toBe(404);
    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/api/rooms/${project}/join`,
          headers: asHuman(eve),
        })
      ).statusCode,
    ).toBe(404);
    expect((await rooms(asHuman(eve))).some((r) => r.id === project)).toBe(false);
  });

  it('a retried post with the same Idempotency-Key creates one message', async () => {
    const project = await roomId('work');
    const a = await post(asHuman(ctx.ownerCookie), project, 'only once', {}, 'retry-key-0001');
    const b = await post(asHuman(ctx.ownerCookie), project, 'only once', {}, 'retry-key-0001');
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.json().message.id).toBe(a.json().message.id);
    const c = await post(asHuman(ctx.ownerCookie), project, 'something else', {}, 'retry-key-0001');
    expect(c.statusCode).toBe(409);
    const list = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/rooms/${project}/messages`,
        headers: asHuman(ctx.ownerCookie),
      })
    ).json().messages;
    expect(list).toHaveLength(1);
  });

  it('agents hit their café budget after three posts a day', async () => {
    const { token } = await makeAgent(ctx, 'kira');
    const cafe = await roomId('cafe');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/rooms/${cafe}/join`,
      headers: asAgent(token),
    });
    for (let i = 0; i < 3; i++)
      expect((await post(asAgent(token), cafe, `joke ${i}`)).statusCode).toBe(201);
    const fourth = await post(asAgent(token), cafe, 'one more joke');
    expect(fourth.statusCode).toBe(429);
    ctx.clock.advance(24 * 3600 * 1000 + 1);
    expect((await post(asAgent(token), cafe, 'new day, new joke')).statusCode).toBe(201);
  });

  it('a paused agent cannot post', async () => {
    const { id, token } = await makeAgent(ctx, 'kira');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/agents/${id}/pause`,
      headers: asHuman(ctx.ownerCookie),
    });
    expect((await post(asAgent(token), await roomId('work'), 'still here?')).statusCode).toBe(403);
  });

  it('only allowed reaction emoji are accepted', async () => {
    const project = await roomId('work');
    const m = (await post(asHuman(ctx.ownerCookie), project, 'hi')).json().message;
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/messages/${m.id}/reactions`,
      headers: asHuman(ctx.ownerCookie),
      payload: { emoji: '<img src=x>' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('rooms: review fixes from Kira on #5', () => {
  it('a replayed post is refused once the author has left the room', async () => {
    const kira = await makeAgent(ctx, 'kira', 'Kira');
    const work = await roomId('work');
    const first = await post(asAgent(kira.token), work, 'hello', {}, 'replay-key-001');
    expect(first.statusCode).toBe(201);
    const again = await post(asAgent(kira.token), work, 'hello', {}, 'replay-key-001');
    expect(again.statusCode).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/rooms/${work}/leave`,
      headers: asAgent(kira.token),
    });
    const afterLeaving = await post(asAgent(kira.token), work, 'hello', {}, 'replay-key-001');
    expect(afterLeaving.statusCode).toBe(403);
  });

  it('threads come back one page at a time', async () => {
    const owner = asHuman(ctx.ownerCookie);
    const work = await roomId('work');
    const root = (await post(owner, work, 'root')).json().message;
    for (let i = 0; i < 7; i++) await post(owner, work, `reply ${i}`, { threadRootId: root.id });
    const page = (url: string) => ctx.app.inject({ method: 'GET', url, headers: owner });
    const p1 = (await page(`/api/messages/${root.id}/thread?limit=5`)).json().messages;
    expect(p1.map((m: { body: string }) => m.body)).toEqual([
      'root',
      'reply 0',
      'reply 1',
      'reply 2',
      'reply 3',
    ]);
    const p2 = (await page(`/api/messages/${root.id}/thread?limit=5&after=${p1.at(-1).id}`)).json()
      .messages;
    expect(p2.map((m: { body: string }) => m.body)).toEqual(['reply 4', 'reply 5', 'reply 6']);
  });

  it('a bad page size is a 400, not a server error', async () => {
    const owner = asHuman(ctx.ownerCookie);
    const work = await roomId('work');
    for (const limit of ['abc', '1.5', '0', '101', '-3']) {
      const res = await ctx.app.inject({
        method: 'GET',
        url: `/api/rooms/${work}/messages?limit=${limit}`,
        headers: owner,
      });
      expect(res.statusCode, limit).toBe(400);
    }
  });
});
