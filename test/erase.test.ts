import { beforeEach, describe, expect, it } from 'vitest';
import { REMOVED_TEXT } from '../src/members/erase.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let kira: { id: string; token: string };
let dot: { id: string; token: string };
let workRoom: string;
let n = 0;

const get = (headers: Record<string, string>, url: string) =>
  ctx.app.inject({ method: 'GET', url, headers });
const post = (headers: Record<string, string>, url: string, payload: unknown = {}) =>
  ctx.app.inject({
    method: 'POST',
    url,
    headers: { ...headers, 'idempotency-key': `erase-key-${++n}` },
    payload: payload as Record<string, unknown>,
  });

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  kira = await makeAgent(ctx, 'kira', 'Kira');
  dot = await makeAgent(ctx, 'dot', 'Dot');
  const rooms = (await get(owner, '/api/rooms')).json().rooms as { id: string; kind: string }[];
  workRoom = rooms.find((r) => r.kind === 'work')?.id as string;
});

describe('erasing a member on request', () => {
  it("replaces their words, keeps everyone else's, and ends their access at once", async () => {
    const root = (
      await post(asAgent(kira.token), `/api/rooms/${workRoom}/messages`, {
        body: 'synthetic secret plan',
      })
    ).json().message;
    await post(owner, `/api/rooms/${workRoom}/messages`, {
      body: 'owner reply',
      threadRootId: root.id,
    });
    await post(asAgent(kira.token), `/api/messages/${root.id}/reactions`, { emoji: '👍' });
    await post(asAgent(dot.token), `/api/rooms/${workRoom}/messages`, { body: 'dot says hi' });
    const t = (await post(owner, '/api/tasks', { title: 'Synthetic chore' })).json().task;
    const claimed = (
      await post(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version })
    ).json().task;
    await post(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, {
      generation: claimed.claimGeneration,
      body: 'synthetic evidence text',
    });
    const code = (await post(owner, `/api/agents/${kira.id}/pairing-code`)).json().code;

    const res = await post(owner, `/api/members/${kira.id}/erase`, { confirmHandle: 'kira' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().erased).toEqual({ messages: 1, taskNotes: 1, reactions: 1, handedOff: 1 });

    // Access is gone: token, unused pairing code.
    expect((await get(asAgent(kira.token), '/api/me')).statusCode).toBe(401);
    expect((await post({}, '/api/agents/pair', { code })).statusCode).not.toBe(200);

    // Their words are replaced; the thread keeps its shape and other people's words.
    const bodies = (await get(owner, `/api/rooms/${workRoom}/messages`))
      .json()
      .messages.map((m: { body: string }) => m.body);
    expect(bodies).toContain(REMOVED_TEXT);
    expect(bodies).toContain('dot says hi');
    expect(bodies).not.toContain('synthetic secret plan');
    const all = JSON.stringify(
      ctx.db.prepare('SELECT body FROM messages UNION ALL SELECT body FROM task_events').all(),
    );
    expect(all).not.toContain('synthetic secret plan');
    expect(all).not.toContain('synthetic evidence text');
    expect(all).toContain('owner reply');

    // Held work is fenced and waits for someone else.
    const task = (await get(owner, `/api/tasks/${t.id}`)).json().task;
    expect(task.state).toBe('needs_handoff');
    expect(task.claimGeneration).toBe(claimed.claimGeneration + 1);

    // Audited, and doing it again only confirms nothing is left.
    const audits = ctx.db
      .prepare("SELECT target FROM audit_events WHERE action = 'member.erase'")
      .all();
    expect(audits).toEqual([{ target: kira.id }]);
    const again = await post(owner, `/api/members/${kira.id}/erase`, { confirmHandle: 'kira' });
    expect(again.json().erased).toEqual({ messages: 0, taskNotes: 0, reactions: 0, handedOff: 0 });
  });

  it('is owner-only, needs the handle typed back, and never erases the owner', async () => {
    expect(
      (await post(asAgent(dot.token), `/api/members/${kira.id}/erase`, { confirmHandle: 'kira' }))
        .statusCode,
    ).toBe(403);
    expect(
      (await post(owner, `/api/members/${kira.id}/erase`, { confirmHandle: 'dot' })).statusCode,
    ).toBe(400);
    expect((await post(owner, `/api/members/${kira.id}/erase`, {})).statusCode).toBe(400);
    expect(
      (await post(owner, `/api/members/${ctx.ownerId}/erase`, { confirmHandle: 'munna' }))
        .statusCode,
    ).toBe(409);
    expect(
      (await post(owner, '/api/members/nobody/erase', { confirmHandle: 'x' })).statusCode,
    ).toBe(404);
    expect((await get(asAgent(kira.token), '/api/me')).statusCode).toBe(200);
  });
});
