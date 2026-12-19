import { beforeEach, describe, expect, it } from 'vitest';
import { runRetention } from '../src/retention.js';
import {
  asAgent,
  asHuman,
  login,
  makeAgent,
  OWNER_PASSWORD,
  setup,
  type TestCtx,
} from './helpers.js';

const DAY = 24 * 3600 * 1000;
let ctx: TestCtx;
let owner: Record<string, string>;
let kira: { id: string; token: string };
let n = 0;

const post = (headers: Record<string, string>, url: string, payload: unknown = {}) =>
  ctx.app.inject({
    method: 'POST',
    url,
    headers: { ...headers, 'idempotency-key': `keep-key-${++n}` },
    payload: payload as Record<string, unknown>,
  });
const count = (table: string) =>
  (ctx.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  kira = await makeAgent(ctx, 'kira', 'Kira');
});

describe('retention', () => {
  it('prunes old receipts, acked items and check-ins, and keeps what is still needed', async () => {
    const rooms = (
      await ctx.app.inject({ method: 'GET', url: '/api/rooms', headers: owner })
    ).json().rooms as { id: string; kind: string }[];
    const work = rooms.find((r) => r.kind === 'work')?.id as string;
    await post(owner, `/api/rooms/${work}/messages`, { body: '@kira old note' });
    const first = await ctx.app.inject({
      method: 'GET',
      url: '/api/inbox',
      headers: asAgent(kira.token),
    });
    const ids = (first.json().items as { id: string }[]).map((i) => i.id);
    await post(asAgent(kira.token), '/api/inbox/ack', { ids });

    ctx.clock.advance(8 * DAY);
    owner = asHuman(await login(ctx.app, 'munna', OWNER_PASSWORD)); // sessions last 7 days
    // Fresh activity that must survive: an open delivery, a new receipt, today's check-in.
    await post(owner, `/api/rooms/${work}/messages`, { body: '@kira new note' });
    await ctx.app.inject({ method: 'GET', url: '/api/inbox', headers: asAgent(kira.token) });
    const before = {
      receipts: count('idempotency_receipts'),
      deliveries: count('deliveries'),
      checkins: count('checkins'),
    };

    const r = runRetention(ctx.db, ctx.clock.now());
    expect(r.receipts).toBeGreaterThan(0);
    expect(r.deliveries).toBe(1);
    expect(r.checkins).toBe(1);
    expect(count('idempotency_receipts')).toBe(before.receipts - r.receipts);
    expect(count('deliveries')).toBe(before.deliveries - 1);
    expect(count('checkins')).toBe(1);
    const open = ctx.db
      .prepare('SELECT COUNT(*) AS c FROM deliveries WHERE acked_at IS NULL')
      .get() as { c: number };
    expect(open.c).toBe(1);
    // History stays: both messages are still there.
    expect(count('messages')).toBe(2);
    // Running again right away finds nothing more to do.
    expect(runRetention(ctx.db, ctx.clock.now())).toEqual({
      receipts: 0,
      deliveries: 0,
      checkins: 0,
      sessions: 0,
      pairingCodes: 0,
      statuses: 0,
    });
  });

  it('removes expired sessions and pairing codes, which stop working anyway', async () => {
    await post(owner, `/api/agents/${kira.id}/pairing-code`);
    ctx.clock.advance(31 * DAY);
    const r = runRetention(ctx.db, ctx.clock.now());
    expect(r.pairingCodes).toBeGreaterThanOrEqual(1);
    expect(r.sessions).toBeGreaterThanOrEqual(1);
    expect(count('pairing_codes')).toBe(0);
    const me = await ctx.app.inject({ method: 'GET', url: '/api/me', headers: owner });
    expect(me.statusCode).toBe(401);
  });
});
