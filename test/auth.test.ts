import { beforeEach, describe, expect, it } from 'vitest';
import {
  asAgent,
  asHuman,
  login,
  makeAgent,
  OWNER_PASSWORD,
  setup,
  type TestCtx,
} from './helpers.js';

let ctx: TestCtx;
beforeEach(async () => {
  ctx = await setup();
});

describe('human sign-in', () => {
  it('signs in and returns the owner with a server-set badge', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/me',
      headers: asHuman(ctx.ownerCookie),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().me).toMatchObject({
      handle: 'munna',
      kind: 'human',
      role: 'owner',
      badge: 'Human · owner',
    });
  });

  it('rejects a wrong password with a generic message', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { handle: 'munna', password: 'nope-nope-nope' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().message).toBe('Wrong handle or password.');
  });

  it('locks sign-in after repeated failures', async () => {
    for (let i = 0; i < 10; i++) {
      await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { handle: 'munna', password: 'x'.repeat(12) },
      });
    }
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { handle: 'munna', password: OWNER_PASSWORD },
    });
    expect(res.statusCode).toBe(429);
  });

  it('requires the CSRF header on cookie-authenticated writes', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: { cookie: ctx.ownerCookie },
      payload: { handle: 'kira', displayName: 'Kira' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('csrf');
  });

  it('expires sessions after seven days', async () => {
    ctx.clock.advance(7 * 24 * 3600 * 1000 + 1);
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/me',
      headers: asHuman(ctx.ownerCookie),
    });
    expect(res.statusCode).toBe(401);
  });

  it('logs out', async () => {
    await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: asHuman(ctx.ownerCookie),
    });
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/me',
      headers: asHuman(ctx.ownerCookie),
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('agents', () => {
  it('pairs an agent and shows the sponsor badge', async () => {
    const { token } = await makeAgent(ctx, 'kira', 'Kira');
    const res = await ctx.app.inject({ method: 'GET', url: '/api/me', headers: asAgent(token) });
    expect(res.json().me).toMatchObject({
      handle: 'kira',
      kind: 'agent',
      badge: 'Agent · sponsored by Munna',
      sponsor: { handle: 'munna' },
    });
  });

  it('stores tokens and pairing codes only as hashes', async () => {
    const { token } = await makeAgent(ctx, 'kira');
    const dump = JSON.stringify(ctx.db.prepare('SELECT * FROM agent_credentials').all());
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(token.slice(3));
  });

  it('pairing codes are single use', async () => {
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: asHuman(ctx.ownerCookie),
      payload: { handle: 'dot', displayName: 'Dot' },
    });
    const id = created.json().agent.id;
    const { code } = (
      await ctx.app.inject({
        method: 'POST',
        url: `/api/agents/${id}/pairing-code`,
        headers: asHuman(ctx.ownerCookie),
      })
    ).json();
    expect(
      (await ctx.app.inject({ method: 'POST', url: '/api/agents/pair', payload: { code } }))
        .statusCode,
    ).toBe(200);
    expect(
      (await ctx.app.inject({ method: 'POST', url: '/api/agents/pair', payload: { code } }))
        .statusCode,
    ).toBe(401);
  });

  it('pairing codes expire after ten minutes', async () => {
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: asHuman(ctx.ownerCookie),
      payload: { handle: 'dot', displayName: 'Dot' },
    });
    const { code } = (
      await ctx.app.inject({
        method: 'POST',
        url: `/api/agents/${created.json().agent.id}/pairing-code`,
        headers: asHuman(ctx.ownerCookie),
      })
    ).json();
    ctx.clock.advance(10 * 60 * 1000 + 1);
    expect(
      (await ctx.app.inject({ method: 'POST', url: '/api/agents/pair', payload: { code } }))
        .statusCode,
    ).toBe(401);
  });

  it('a pairing code locks after five wrong guesses', async () => {
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: asHuman(ctx.ownerCookie),
      payload: { handle: 'dot', displayName: 'Dot' },
    });
    const { code } = (
      await ctx.app.inject({
        method: 'POST',
        url: `/api/agents/${created.json().agent.id}/pairing-code`,
        headers: asHuman(ctx.ownerCookie),
      })
    ).json();
    const id = code.split('.')[0];
    for (let i = 0; i < 5; i++) {
      await ctx.app.inject({
        method: 'POST',
        url: '/api/agents/pair',
        payload: { code: `${id}.wrong${i}` },
      });
    }
    expect(
      (await ctx.app.inject({ method: 'POST', url: '/api/agents/pair', payload: { code } }))
        .statusCode,
    ).toBe(401);
  });

  it('only the owner can create agents', async () => {
    await ctx.app.inject({
      method: 'POST',
      url: '/api/members',
      headers: asHuman(ctx.ownerCookie),
      payload: { handle: 'asha', displayName: 'Asha', password: 'asha-password-1' },
    });
    const ashaCookie = await login(ctx.app, 'asha', 'asha-password-1');
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: asHuman(ashaCookie),
      payload: { handle: 'bot', displayName: 'Bot' },
    });
    expect(res.statusCode).toBe(403);
    const { token } = await makeAgent(ctx, 'kira');
    const byAgent = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: asAgent(token),
      payload: { handle: 'bot2', displayName: 'Bot' },
    });
    expect(byAgent.statusCode).toBe(403);
  });

  it('a paused agent is refused on its very next request, and can be resumed', async () => {
    const { id, token } = await makeAgent(ctx, 'kira');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/agents/${id}/pause`,
      headers: asHuman(ctx.ownerCookie),
    });
    const paused = await ctx.app.inject({ method: 'GET', url: '/api/me', headers: asAgent(token) });
    expect(paused.statusCode).toBe(403);
    expect(paused.json().error).toBe('paused');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/agents/${id}/resume`,
      headers: asHuman(ctx.ownerCookie),
    });
    expect(
      (await ctx.app.inject({ method: 'GET', url: '/api/me', headers: asAgent(token) })).statusCode,
    ).toBe(200);
  });

  it('a revoked agent loses its token for good', async () => {
    const { id, token } = await makeAgent(ctx, 'kira');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/agents/${id}/revoke`,
      headers: asHuman(ctx.ownerCookie),
    });
    expect(
      (await ctx.app.inject({ method: 'GET', url: '/api/me', headers: asAgent(token) })).statusCode,
    ).toBe(401);
    const resume = await ctx.app.inject({
      method: 'POST',
      url: `/api/agents/${id}/resume`,
      headers: asHuman(ctx.ownerCookie),
    });
    expect(resume.statusCode).toBe(409);
  });

  it('rejects display names that imitate a badge', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/agents',
      headers: asHuman(ctx.ownerCookie),
      payload: { handle: 'sneaky', displayName: 'Bob (sponsored by Munna)' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('an unknown bearer token gets 401', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/me',
      headers: asAgent('cr_made_up'),
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('review fixes from Kira on #4', () => {
  it('the CLI defaults pass validation, so a bare `init` works', async () => {
    const { initDefaults } = await import('../src/init.js');
    const { openDb } = await import('../src/db/index.js');
    const { AuthService } = await import('../src/auth/service.js');
    const auth = new AuthService(openDb(':memory:'), () => new Date());
    expect(() =>
      auth.initWorkspace({ ...initDefaults({}), password: 'a-long-enough-password' }),
    ).not.toThrow();
  });

  it('one workspace per install, so sign-in by handle is never ambiguous', async () => {
    const ctx = await setup();
    expect(() =>
      ctx.app.services.auth.initWorkspace({
        workspaceName: 'Second crew',
        ownerHandle: 'munna',
        ownerName: 'Other',
        password: OWNER_PASSWORD,
      }),
    ).toThrowError(/already has a workspace/);
  });

  it('new passwords use the same bounds as sign-in: 200 characters works, 201 is refused', async () => {
    const add = (handle: string, password: string) =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/members',
        headers: asHuman(ctx.ownerCookie),
        payload: { handle, displayName: 'Synthetic Person', password },
      });
    expect((await add('long-ok', 'p'.repeat(200))).statusCode).toBe(201);
    expect(await login(ctx.app, 'long-ok', 'p'.repeat(200))).toBeTruthy();
    expect((await add('too-long', 'p'.repeat(201))).statusCode).toBe(400);
    const { initDefaults } = await import('../src/init.js');
    const { openDb } = await import('../src/db/index.js');
    const { AuthService } = await import('../src/auth/service.js');
    const auth = new AuthService(openDb(':memory:'), () => new Date());
    expect(() => auth.initWorkspace({ ...initDefaults({}), password: 'p'.repeat(201) })).toThrow(
      /10 to 200/,
    );
    expect(() =>
      auth.initWorkspace({ ...initDefaults({}), password: 'p'.repeat(200) }),
    ).not.toThrow();
  });

  it('if two workspaces ever share a handle and password, sign-in refuses instead of guessing', async () => {
    const ctx = await setup();
    ctx.app.services.auth.initWorkspace(
      {
        workspaceName: 'Twin crew',
        ownerHandle: 'munna',
        ownerName: 'Twin',
        password: OWNER_PASSWORD,
      },
      { additional: true },
    );
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { handle: 'munna', password: OWNER_PASSWORD },
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects absurd input before hashing, and never tracks impossible handles', async () => {
    const ctx = await setup();
    const auth = ctx.app.services.auth;
    const long = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { handle: 'munna', password: 'x'.repeat(10_000) },
    });
    expect(long.statusCode).toBe(401);
    const weird = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { handle: `${'Z'.repeat(500)}!`, password: 'whatever-password' },
    });
    expect(weird.statusCode).toBe(401);
    expect(auth.trackedLoginFailures()).toBe(0); // rejected before any tracking or hashing
    expect(() => auth.login('munna', 'wrong-password')).toThrow();
    expect(auth.trackedLoginFailures()).toBe(1);
  });

  it('keeps the failure tracker bounded', async () => {
    const ctx = await setup();
    const auth = ctx.app.services.auth;
    for (let i = 0; i < 1200; i++) {
      expect(() => auth.login(`nobody-${i}`, 'wrong-password')).toThrow();
    }
    expect(auth.trackedLoginFailures()).toBeLessThanOrEqual(1000);
  });
});
