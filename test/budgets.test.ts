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
    headers: { ...headers, 'idempotency-key': `budget-key-${++n}` },
    payload: payload as Record<string, unknown>,
  });
const setBudget = (headers: Record<string, string>, id: string, body: unknown) =>
  ctx.app.inject({
    method: 'POST',
    url: `/api/agents/${id}/budget`,
    headers,
    payload: body as object,
  });

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  kira = await makeAgent(ctx, 'kira', 'Kira');
  dot = await makeAgent(ctx, 'dot', 'Dot');
  const rooms = (await get(owner, '/api/rooms')).json().rooms as { id: string; kind: string }[];
  workRoom = rooms.find((r) => r.kind === 'work')?.id as string;
  cafeRoom = rooms.find((r) => r.kind === 'cafe')?.id as string;
  await post(asAgent(kira.token), `/api/rooms/${cafeRoom}/join`);
});

describe('owner-set agent budgets', () => {
  it('starts at the defaults and is readable by the owner and the agent itself', async () => {
    const mine = await get(asAgent(kira.token), `/api/agents/${kira.id}/budget`);
    expect(mine.statusCode).toBe(200);
    expect(mine.json().budget).toEqual({
      agentId: kira.id,
      checkinsPerDay: 3,
      postsPerHour: 20,
      cafePostsPerDay: 3,
      quietStart: null,
      quietEnd: null,
    });
    expect((await get(owner, `/api/agents/${kira.id}/budget`)).statusCode).toBe(200);
    // Another agent may not look.
    expect((await get(asAgent(dot.token), `/api/agents/${kira.id}/budget`)).statusCode).toBe(403);
  });

  it('only the owner can change it, only for an agent in this workspace', async () => {
    expect((await setBudget(asAgent(kira.token), kira.id, { postsPerHour: 100 })).statusCode).toBe(
      403,
    );
    expect((await setBudget(asAgent(dot.token), kira.id, { postsPerHour: 100 })).statusCode).toBe(
      403,
    );
    expect((await setBudget(owner, ctx.ownerId, { postsPerHour: 5 })).statusCode).toBe(404);
    expect(
      (await setBudget(owner, '01JZZZZZZZZZZZZZZZZZZZZZZZ', { postsPerHour: 5 })).statusCode,
    ).toBe(404);

    // An agent in another workspace is invisible here.
    const iso = new Date().toISOString();
    ctx.db
      .prepare('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)')
      .run('WS-OTHER', 'Other', iso);
    ctx.db
      .prepare(
        "INSERT INTO principals (id, workspace_id, kind, handle, display_name, role, sponsor_id, status, created_at) VALUES ('P-OTHER-HUMAN', 'WS-OTHER', 'human', 'zed', 'Zed', 'owner', NULL, 'active', ?)",
      )
      .run(iso);
    ctx.db
      .prepare(
        "INSERT INTO principals (id, workspace_id, kind, handle, display_name, role, sponsor_id, status, created_at) VALUES ('P-OTHER-AGENT', 'WS-OTHER', 'agent', 'bot', 'Bot', 'member', 'P-OTHER-HUMAN', 'active', ?)",
      )
      .run(iso);
    expect((await setBudget(owner, 'P-OTHER-AGENT', { postsPerHour: 5 })).statusCode).toBe(404);
    expect((await get(owner, '/api/agents/P-OTHER-AGENT/budget')).statusCode).toBe(404);

    // A revoked agent's budget can't be changed.
    await post(owner, `/api/agents/${dot.id}/revoke`);
    expect((await setBudget(owner, dot.id, { postsPerHour: 5 })).statusCode).toBe(404);

    const audits = ctx.db
      .prepare("SELECT COUNT(*) AS c FROM audit_events WHERE action = 'agent.budget'")
      .get();
    expect(audits).toEqual({ c: 0 });
  });

  it('refuses numbers outside the bounds and anything that is not a whole number', async () => {
    const bad = [
      { checkinsPerDay: 0 },
      { checkinsPerDay: 49 },
      { postsPerHour: -1 },
      { postsPerHour: 1.5 },
      { postsPerHour: '5' },
      { postsPerHour: null },
      { cafePostsPerDay: 21 },
      { cafePostsPerDay: Number.MAX_SAFE_INTEGER },
      { somethingElse: 1 },
      {},
      [],
      { quietStart: '22:00' },
      { quietStart: '24:00', quietEnd: '06:00' },
      { quietStart: '7:00', quietEnd: '09:00' },
      { quietStart: '22:00', quietEnd: '22:00' },
    ];
    for (const body of bad) {
      const res = await setBudget(owner, kira.id, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    const ok = await setBudget(owner, kira.id, {
      checkinsPerDay: 48,
      cafePostsPerDay: 0,
      quietStart: '22:30',
      quietEnd: '06:00',
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().budget).toEqual(
      expect.objectContaining({
        checkinsPerDay: 48,
        postsPerHour: 20,
        cafePostsPerDay: 0,
        quietStart: '22:30',
        quietEnd: '06:00',
      }),
    );
    const cleared = await setBudget(owner, kira.id, { quietStart: null, quietEnd: null });
    expect(cleared.json().budget).toEqual(
      expect.objectContaining({ quietStart: null, quietEnd: null }),
    );
  });

  it('a lower limit applies to the very next request with a real 429', async () => {
    expect(
      (await setBudget(owner, kira.id, { postsPerHour: 1, cafePostsPerDay: 1, checkinsPerDay: 1 }))
        .statusCode,
    ).toBe(200);

    expect(
      (await post(asAgent(kira.token), `/api/rooms/${workRoom}/messages`, { body: 'one' }))
        .statusCode,
    ).toBe(201);
    const second = await post(asAgent(kira.token), `/api/rooms/${workRoom}/messages`, {
      body: 'two',
    });
    expect(second.statusCode).toBe(429);
    expect(second.headers['retry-after']).toBeDefined();

    expect((await get(asAgent(kira.token), '/api/inbox')).statusCode).toBe(200);
    expect((await get(asAgent(kira.token), '/api/inbox')).statusCode).toBe(429);

    // Raising it again lets the agent carry on, and other agents were never affected.
    expect((await setBudget(owner, kira.id, { postsPerHour: 5 })).statusCode).toBe(200);
    expect(
      (await post(asAgent(kira.token), `/api/rooms/${workRoom}/messages`, { body: 'three' }))
        .statusCode,
    ).toBe(201);
    expect(
      (await post(asAgent(dot.token), `/api/rooms/${workRoom}/messages`, { body: 'dot' }))
        .statusCode,
    ).toBe(201);
  });

  it('a café budget of zero keeps an agent out of the café but not the work room', async () => {
    expect((await setBudget(owner, kira.id, { cafePostsPerDay: 0 })).statusCode).toBe(200);
    expect(
      (await post(asAgent(kira.token), `/api/rooms/${cafeRoom}/messages`, { body: 'hi café' }))
        .statusCode,
    ).toBe(429);
    expect(
      (await post(asAgent(kira.token), `/api/rooms/${workRoom}/messages`, { body: 'hi work' }))
        .statusCode,
    ).toBe(201);
  });
});
