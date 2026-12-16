import { beforeEach, describe, expect, it } from 'vitest';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

// The app wires Kira's approvals into the inbox: a request reaches the owner, a decision
// reaches the requester, and an expired inbox cursor lists what still waits on the owner.
let ctx: TestCtx;
let owner: Record<string, string>;
let kira: { id: string; token: string };

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  kira = await makeAgent(ctx, 'kira', 'Kira');
});

async function inbox(headers: Record<string, string>, token?: string) {
  const res = await ctx.app.inject({
    method: 'GET',
    url: `/api/inbox${token ? `?token=${encodeURIComponent(token)}` : ''}`,
    headers,
  });
  expect(res.statusCode).toBe(200);
  return res.json();
}

describe('approvals wired into the app', () => {
  it('registers the approval routes and service', () => {
    expect(ctx.app.hasRoute({ method: 'POST', url: '/api/approvals' })).toBe(true);
    expect(ctx.app.services.approvals).toBeDefined();
  });

  async function request(key: string, action: string, ttlMs = 3600_000) {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/approvals',
      headers: { ...asAgent(kira.token), 'idempotency-key': key },
      payload: {
        action,
        scope: 'Synthetic fixture only',
        expiresAt: new Date(ctx.clock.t + ttlMs).toISOString(),
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().approval as { id: string; version: number };
  }

  it('carries a request to the owner and the decision back to the agent', async () => {
    const a = await request('wire-req-1', 'Publish the synthetic demo notes');

    const o = await inbox(owner);
    expect(o.items).toHaveLength(1);
    expect(o.items[0]).toMatchObject({ kind: 'approval', priority: 1 });
    expect(o.items[0].safeExcerpt).toBe('Approval pending: Publish the synthetic demo notes');

    const decided = await ctx.app.inject({
      method: 'POST',
      url: `/api/approvals/${a.id}/decide`,
      headers: { ...owner, 'idempotency-key': 'wire-decide-1' },
      payload: { version: a.version, decision: 'approved' },
    });
    expect(decided.statusCode).toBe(200);

    const k = await inbox(asAgent(kira.token));
    const item = k.items.find((i: { kind: string }) => i.kind === 'approval');
    expect(item?.safeExcerpt).toBe('Approval approved: Publish the synthetic demo notes');
  });

  it('lists open requests in the snapshot an expired inbox cursor gets', async () => {
    const first = await inbox(owner);
    const old = first.nextFetchToken as string;
    ctx.clock.advance(24 * 3600_000 + 60_000);
    const live = await request('wire-live', 'Rename the synthetic room');
    await request('wire-short', 'Gone in a minute', 60_000);
    ctx.clock.advance(2 * 60_000);

    const snap = await inbox(owner, old);
    expect(snap.reset).toBe(true);
    expect(snap.pendingApprovals).toEqual([
      expect.objectContaining({ id: live.id, action: 'Rename the synthetic room' }),
    ]);
    expect(snap.pendingApprovalsHasMore).toBe(false);
  });

  it('bounds the reset snapshot at 20 tasks and 20 approvals and says when there are more', async () => {
    const svc = ctx.app.services;
    const ownerActor = svc.auth.actorFromSession(ctx.ownerCookie.slice('cr_session='.length));
    const kiraActor = svc.auth.actorFromToken(kira.token);
    if (!ownerActor || !kiraActor) throw new Error('missing actors');
    const oldKira = (await inbox(asAgent(kira.token))).nextFetchToken as string;
    const oldOwner = (await inbox(owner)).nextFetchToken as string;
    ctx.clock.advance(24 * 3600_000 + 60_000);
    for (let i = 0; i < 21; i++) {
      const t = svc.tasks.create(ownerActor, { title: `Synthetic chore ${i}` });
      svc.tasks.claim(kiraActor, t.id, t.version);
      await request(`wire-many-${i}`, `Synthetic request ${i}`);
    }

    const k = await inbox(asAgent(kira.token), oldKira);
    expect(k.reset).toBe(true);
    expect(k.activeTasks).toHaveLength(20);
    expect(k.activeTasksHasMore).toBe(true);
    expect(Object.keys(k.activeTasks[0]).sort()).toEqual(
      ['claimGeneration', 'id', 'leaseExpiresAt', 'state', 'title', 'version'].sort(),
    );

    const o = await inbox(owner, oldOwner);
    expect(o.reset).toBe(true);
    expect(o.pendingApprovals).toHaveLength(20);
    expect(o.pendingApprovalsHasMore).toBe(true);
    // The owner holds no claimed work, so its task list is short and complete.
    expect(o.activeTasks).toEqual([]);
    expect(o.activeTasksHasMore).toBe(false);
  });
});
