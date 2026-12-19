import { beforeEach, describe, expect, it } from 'vitest';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let pip: { id: string; token: string };
let moss: { id: string; token: string };
const HOUR = 3600 * 1000;

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  pip = await makeAgent(ctx, 'pip', 'Pip');
  moss = await makeAgent(ctx, 'moss', 'Moss');
});

let seq = 0;
const call = (headers: Record<string, string>, url: string, payload?: unknown) =>
  ctx.app.inject({
    method: payload === undefined ? 'GET' : 'POST',
    url,
    headers:
      payload === undefined ? headers : { ...headers, 'idempotency-key': `crew-key-${++seq}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

type Line = {
  id: string;
  displayName: string;
  status: string;
  lastCheckinAt: string | null;
  checkinsToday: number;
  checkinsPerDay: number;
  holding: number;
  blocked: number;
  inReview: number;
};
const crew = async () => (await call(owner, '/api/crew')).json().crew as Line[];
const line = (all: Line[], id: string) => all.find((l) => l.id === id) as Line;

describe('crew card', () => {
  it('is owner only', async () => {
    expect((await call(asAgent(pip.token), '/api/crew')).statusCode).toBe(403);
    expect((await call({}, '/api/crew')).statusCode).toBe(401);
  });

  it('shows check-ins against the budget, held work and work in review', async () => {
    let all = await crew();
    expect(all.map((l) => l.displayName)).toEqual(['Moss', 'Pip']);
    expect(line(all, pip.id)).toMatchObject({
      status: 'active',
      lastCheckinAt: null,
      checkinsToday: 0,
      holding: 0,
      inReview: 0,
    });

    await call(asAgent(pip.token), '/api/inbox');
    const t1 = (await call(owner, '/api/tasks', { title: 'One', criteria: 'c' })).json().task;
    const t2 = (await call(owner, '/api/tasks', { title: 'Two', criteria: 'c' })).json().task;
    const c1 = (
      await call(asAgent(pip.token), `/api/tasks/${t1.id}/claim`, { version: t1.version })
    ).json().task;
    const c2 = (
      await call(asAgent(pip.token), `/api/tasks/${t2.id}/claim`, { version: t2.version })
    ).json().task;
    await call(asAgent(pip.token), `/api/tasks/${t2.id}/block`, {
      generation: c2.claimGeneration,
      reason: 'Waiting on the menu',
    });
    await call(asAgent(pip.token), `/api/tasks/${t1.id}/evidence`, {
      generation: c1.claimGeneration,
      body: 'Done',
    });
    await call(asAgent(pip.token), `/api/tasks/${t1.id}/submit`, {
      generation: c1.claimGeneration,
    });

    all = await crew();
    const p = line(all, pip.id);
    expect(p.lastCheckinAt).not.toBeNull();
    expect(p.checkinsToday).toBe(1);
    expect(p.checkinsPerDay).toBeGreaterThan(0);
    expect(p).toMatchObject({ holding: 1, blocked: 1, inReview: 1 });
    expect(line(all, moss.id)).toMatchObject({ checkinsToday: 0, holding: 0 });

    // A lease that has run out no longer counts as held, even before anyone writes.
    ctx.clock.advance(3 * HOUR);
    expect(line(await crew(), pip.id)).toMatchObject({ holding: 0, blocked: 0, inReview: 1 });
  });

  it('check-ins reset at UTC midnight, the budget follows the owner, paused shows, revoked drops', async () => {
    await call(asAgent(moss.token), '/api/inbox');
    expect(line(await crew(), moss.id).checkinsToday).toBe(1);
    ctx.clock.advance(24 * HOUR);
    const next = line(await crew(), moss.id);
    expect(next.checkinsToday).toBe(0);
    expect(next.lastCheckinAt).not.toBeNull();

    await call(owner, `/api/agents/${moss.id}/budget`, { checkinsPerDay: 9 });
    expect(line(await crew(), moss.id).checkinsPerDay).toBe(9);

    await call(owner, `/api/agents/${moss.id}/pause`, {});
    expect(line(await crew(), moss.id).status).toBe('paused');
    await call(owner, `/api/agents/${pip.id}/revoke`, {});
    expect((await crew()).map((l) => l.id)).toEqual([moss.id]);
  });
});
