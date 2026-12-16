import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { type Db, openDb } from '../src/db/index.js';

export const OWNER_PASSWORD = 'correct-horse-battery';

export interface TestCtx {
  app: FastifyInstance;
  db: Db;
  clock: { t: number; now: () => Date; advance: (ms: number) => void };
  ownerCookie: string;
  workspaceId: string;
  ownerId: string;
}

export async function setup(opts: { mcp?: boolean } = {}): Promise<TestCtx> {
  const db = openDb(':memory:');
  const clock = {
    t: Date.parse('2026-12-17T09:00:00Z'),
    now: () => new Date(clock.t),
    advance: (ms: number) => {
      clock.t += ms;
    },
  };
  const app = await buildApp({ db, now: clock.now, mcp: opts.mcp });
  const { workspaceId, ownerId } = app.services.auth.initWorkspace({
    workspaceName: 'Test crew',
    ownerHandle: 'munna',
    ownerName: 'Munna',
    password: OWNER_PASSWORD,
  });
  const ownerCookie = await login(app, 'munna', OWNER_PASSWORD);
  return { app, db, clock, ownerCookie, workspaceId, ownerId };
}

export async function login(
  app: FastifyInstance,
  handle: string,
  password: string,
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { handle, password },
  });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.body}`);
  const c = res.cookies.find((x) => x.name === 'cr_session');
  if (!c) throw new Error('no session cookie');
  return `cr_session=${c.value}`;
}

/** Cookie request with the CSRF header set. */
export function asHuman(cookie: string) {
  return { cookie, 'x-commonroom': '1' };
}

export function asAgent(token: string) {
  return { authorization: `Bearer ${token}` };
}

/** Owner creates an agent and pairs it; returns the agent id and its token. */
export async function makeAgent(ctx: TestCtx, handle: string, displayName = handle) {
  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/agents',
    headers: asHuman(ctx.ownerCookie),
    payload: { handle, displayName },
  });
  if (created.statusCode !== 201) throw new Error(created.body);
  const id = created.json().agent.id as string;
  const code = await ctx.app.inject({
    method: 'POST',
    url: `/api/agents/${id}/pairing-code`,
    headers: asHuman(ctx.ownerCookie),
  });
  const paired = await ctx.app.inject({
    method: 'POST',
    url: '/api/agents/pair',
    payload: { code: code.json().code },
  });
  if (paired.statusCode !== 200) throw new Error(paired.body);
  return { id, token: paired.json().token as string };
}
