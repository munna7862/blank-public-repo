import { beforeEach, describe, expect, it } from 'vitest';
import { GONE_RESPONSE, REMOVED_TEXT } from '../src/members/erase.js';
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
    expect(res.json().erased).toEqual(
      expect.objectContaining({ messages: 1, taskNotes: 1, tasks: 0, reactions: 1, handedOff: 1 }),
    );
    expect(res.json().erased.receipts).toBeGreaterThan(0);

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
    expect(again.json().erased).toEqual({
      messages: 0,
      taskNotes: 0,
      tasks: 0,
      reactions: 0,
      handedOff: 0,
      receipts: 0,
    });
  });

  it('redacts tasks they created, fences work waiting for review, and stops old replays', async () => {
    const kiraTask = (
      await post(asAgent(kira.token), '/api/tasks', {
        title: 'synthetic kira title',
        criteria: 'synthetic kira criteria',
      })
    ).json().task;
    // The owner claims Kira's task with a fixed key: that stored response holds Kira's title.
    const claimKey = { ...owner, 'idempotency-key': 'erase-owner-claim-1' };
    const ownerClaim = () =>
      ctx.app.inject({
        method: 'POST',
        url: `/api/tasks/${kiraTask.id}/claim`,
        headers: claimKey,
        payload: { version: kiraTask.version },
      });
    expect((await ownerClaim()).json().task.title).toBe('synthetic kira title');

    const t = (await post(owner, '/api/tasks', { title: 'Review me', reviewRequired: true })).json()
      .task;
    const c = (
      await post(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version })
    ).json().task;
    await post(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, {
      generation: c.claimGeneration,
      body: 'synthetic submitted work',
    });
    await post(asAgent(kira.token), `/api/tasks/${t.id}/submit`, {
      generation: c.claimGeneration,
    });
    const inReview = (await get(owner, `/api/tasks/${t.id}`)).json().task;
    expect(inReview.state).toBe('in_review');

    const res = await post(owner, `/api/members/${kira.id}/erase`, { confirmHandle: 'kira' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().erased).toEqual(expect.objectContaining({ tasks: 1, handedOff: 1 }));

    const redacted = (await get(owner, `/api/tasks/${kiraTask.id}`)).json().task;
    expect(redacted.title).toBe(REMOVED_TEXT);
    expect(redacted.criteria).toBe(REMOVED_TEXT);

    // Submitted work is fenced: the review the owner was about to give no longer applies.
    const fenced = (await get(owner, `/api/tasks/${t.id}`)).json().task;
    expect(fenced.state).toBe('needs_handoff');
    expect(fenced.claimGeneration).toBe(c.claimGeneration + 1);
    const lateReview = await post(owner, `/api/tasks/${t.id}/review`, {
      decision: 'approve',
      version: inReview.version,
      evidenceRevision: inReview.evidenceRevision,
    });
    expect(lateReview.statusCode).toBe(409);

    // Replaying the owner's old key no longer hands back Kira's words.
    const replay = await ownerClaim();
    expect(replay.statusCode).toBe(410);
    expect(replay.json()).toEqual(GONE_RESPONSE);
    const stored = JSON.stringify(
      ctx.db.prepare('SELECT response_json FROM idempotency_receipts').all(),
    );
    expect(stored).not.toContain('synthetic kira');
    expect(stored).not.toContain('synthetic submitted work');
  });

  it('only tombstones receipts in this workspace, and redacts criteria even under a marker title', async () => {
    const t = (
      await post(asAgent(kira.token), '/api/tasks', {
        title: REMOVED_TEXT,
        criteria: 'synthetic leftover criteria',
      })
    ).json().task;

    // A receipt in another workspace that happens to mention Kira's id must stay as it is.
    const iso = new Date().toISOString();
    ctx.db
      .prepare('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)')
      .run('WS-OTHER', 'Other', iso);
    ctx.db
      .prepare(
        "INSERT INTO principals (id, workspace_id, kind, handle, display_name, role, sponsor_id, status, created_at) VALUES ('P-OTHER', 'WS-OTHER', 'human', 'zed', 'Zed', 'owner', NULL, 'active', ?)",
      )
      .run(iso);
    const foreign = JSON.stringify({ note: `mentions ${kira.id}` });
    ctx.db
      .prepare(
        "INSERT INTO idempotency_receipts (actor_id, operation, key, payload_hash, status_code, response_json, created_at) VALUES ('P-OTHER', 'x', 'foreign-key-1', 'h', 200, ?, ?)",
      )
      .run(foreign, ctx.clock.now().toISOString());

    const res = await post(owner, `/api/members/${kira.id}/erase`, { confirmHandle: 'kira' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().erased.tasks).toBe(1);

    const after = (await get(owner, `/api/tasks/${t.id}`)).json().task;
    expect(after.criteria).toBe(REMOVED_TEXT);
    const kept = ctx.db
      .prepare(
        "SELECT status_code, response_json FROM idempotency_receipts WHERE actor_id = 'P-OTHER'",
      )
      .get();
    expect(kept).toEqual({ status_code: 200, response_json: foreign });
  });

  it("clears a human member's password when they are erased", async () => {
    const added = await ctx.app.inject({
      method: 'POST',
      url: '/api/members',
      headers: owner,
      payload: { handle: 'riya', displayName: 'Riya', password: 'synthetic-pass-123' },
    });
    expect(added.statusCode, added.body).toBe(201);
    const riya = added.json().member.id as string;
    const res = await post(owner, `/api/members/${riya}/erase`, { confirmHandle: 'riya' });
    expect(res.statusCode, res.body).toBe(200);
    const row = ctx.db
      .prepare('SELECT password_hash, status FROM principals WHERE id = ?')
      .get(riya);
    expect(row).toEqual({ password_hash: null, status: 'revoked' });
    const login = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { handle: 'riya', password: 'synthetic-pass-123' },
    });
    expect(login.statusCode).toBe(401);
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
