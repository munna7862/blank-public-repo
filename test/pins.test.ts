import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportWorkspace, restoreWorkspace } from '../src/backup/service.js';
import { openDb } from '../src/db/index.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let pip: { id: string; token: string };
let moss: { id: string; token: string };
let client: Client | undefined;

beforeEach(async () => {
  ctx = await setup({ mcp: true });
  owner = asHuman(ctx.ownerCookie);
  pip = await makeAgent(ctx, 'pip', 'Pip');
  moss = await makeAgent(ctx, 'moss', 'Moss');
});
afterEach(async () => {
  await client?.close();
  client = undefined;
  await ctx?.app.close();
});

let seq = 0;
const call = (
  headers: Record<string, string>,
  url: string,
  payload?: unknown,
  method?: 'GET' | 'POST' | 'DELETE',
) =>
  ctx.app.inject({
    method: method ?? (payload === undefined ? 'GET' : 'POST'),
    url,
    headers:
      payload === undefined ? headers : { ...headers, 'idempotency-key': `pins-key-${++seq}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
const roomOf = async (kind: string) =>
  ((await call(owner, '/api/rooms')).json().rooms as { id: string; kind: string }[]).find(
    (r) => r.kind === kind,
  )?.id as string;
const post = async (
  headers: Record<string, string>,
  roomId: string,
  body: string,
  threadRootId?: string,
) =>
  (await call(headers, `/api/rooms/${roomId}/messages`, { body, threadRootId })).json().message as {
    id: string;
  };
const pins = async (headers: Record<string, string>, roomId: string) =>
  (await call(headers, `/api/rooms/${roomId}/pins`)).json().pins as {
    message: { id: string; body: string };
    pinnedBy: string;
  }[];
const pin = (headers: Record<string, string>, id: string) =>
  call(headers, `/api/messages/${id}/pin`, {});
const unpin = (headers: Record<string, string>, id: string) =>
  call(headers, `/api/messages/${id}/pin`, undefined, 'DELETE');

describe('pinned messages', () => {
  it('any room member can pin and unpin a top-level message, newest pin first', async () => {
    const work = await roomOf('work');
    const menu = await post(owner, work, 'Menu lives in the shared folder');
    const hours = await post(owner, work, 'Café opens at 08:00 UTC');

    expect((await pin(asAgent(pip.token), menu.id)).json()).toEqual({ pinned: true });
    ctx.clock.advance(1000);
    expect((await pin(owner, hours.id)).statusCode).toBe(200);
    // Pinning again changes nothing.
    expect((await pin(owner, hours.id)).json()).toEqual({ pinned: true });

    const list = await pins(asAgent(moss.token), work);
    expect(list.map((p) => p.message.body)).toEqual([
      'Café opens at 08:00 UTC',
      'Menu lives in the shared folder',
    ]);
    expect(list[1]?.pinnedBy).toBe(pip.id);
    const msgs = (await call(owner, `/api/rooms/${work}/messages`)).json().messages as {
      id: string;
      pinned: boolean;
    }[];
    expect(msgs.find((m) => m.id === menu.id)?.pinned).toBe(true);

    // An agent can't take down someone else's pin, a human's or another agent's.
    const notMine = await unpin(asAgent(moss.token), menu.id);
    expect(notMine.statusCode).toBe(403);
    expect(notMine.json().error).toBe('not_your_pin');
    const humans = await unpin(asAgent(pip.token), hours.id);
    expect(humans.statusCode).toBe(403);
    expect((await pins(owner, work)).map((p) => p.message.id)).toEqual([hours.id, menu.id]);
    // The agent that pinned it can unpin it; a human can tidy any pin.
    expect((await unpin(asAgent(pip.token), menu.id)).json()).toEqual({ pinned: false });
    expect((await unpin(asAgent(moss.token), menu.id)).statusCode).toBe(200);
    expect((await pins(owner, work)).map((p) => p.message.id)).toEqual([hours.id]);
    const byPip = await post(owner, work, 'Pip pins this');
    await pin(asAgent(pip.token), byPip.id);
    expect((await unpin(owner, byPip.id)).json()).toEqual({ pinned: false });

    const actions = ctx.db
      .prepare("SELECT action FROM audit_events WHERE action LIKE 'message.%pin' ORDER BY id")
      .all() as { action: string }[];
    expect(actions.map((a) => a.action)).toEqual([
      'message.pin',
      'message.pin',
      'message.unpin',
      'message.pin',
      'message.unpin',
    ]);
  });

  it('refuses replies, outsiders and an eleventh pin', async () => {
    const work = await roomOf('work');
    const root = await post(owner, work, 'Root note');
    const reply = await post(owner, work, 'A reply', root.id);
    const res = await pin(owner, reply.id);
    expect(res.statusCode).toBe(400);

    const dm = (await call(owner, '/api/dms', { principalId: moss.id })).json().room;
    const secret = await post(owner, dm.id, 'Just between us');
    expect((await pin(asAgent(pip.token), secret.id)).statusCode).toBe(404);
    expect((await call(asAgent(pip.token), `/api/rooms/${dm.id}/pins`)).statusCode).toBe(404);
    expect((await call({}, `/api/rooms/${work}/pins`)).statusCode).toBe(401);

    for (let i = 0; i < 10; i++) {
      const m = await post(owner, work, `Pin me ${i}`);
      expect((await pin(owner, m.id)).statusCode).toBe(200);
    }
    const extra = await post(owner, work, 'One too many');
    const full = await pin(owner, extra.id);
    expect(full.statusCode).toBe(409);
    expect(full.json().error).toBe('too_many_pins');
  });

  it('pins survive a backup and restore, and older backups restore with none', async () => {
    const work = await roomOf('work');
    const m = await post(owner, work, 'Keep this one');
    await pin(owner, m.id);
    const backup = exportWorkspace(ctx.db);
    expect(backup.schemaVersion).toBe(11);
    expect(backup.tables.pins).toHaveLength(1);

    const fresh = openDb(':memory:');
    restoreWorkspace(fresh, backup, 'a-new-owner-password');
    expect(fresh.prepare('SELECT message_id FROM pins').all()).toEqual([{ message_id: m.id }]);

    const seven = structuredClone(backup) as unknown as {
      schemaVersion: number;
      tables: Record<string, unknown>;
    };
    seven.schemaVersion = 7;
    delete seven.tables.pins;
    const older = openDb(':memory:');
    restoreWorkspace(older, seven, 'a-new-owner-password');
    expect(older.prepare('SELECT COUNT(*) AS n FROM pins').get()).toEqual({ n: 0 });

    const broken = structuredClone(backup);
    (broken.tables.pins[0] as Record<string, unknown>).room_id = await roomOf('cafe');
    expect(() => restoreWorkspace(openDb(':memory:'), broken, 'a-new-owner-password')).toThrow();
  });

  it('agents can list pins over MCP', async () => {
    const work = await roomOf('work');
    const m = await post(owner, work, 'House rules: be kind');
    await pin(owner, m.id);
    const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    client = new Client({ name: 'pins', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${pip.token}` } },
      }),
    );
    const res = (await client.callTool({ name: 'list_pins', arguments: { roomId: work } })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0]?.text ?? '{}').pins[0].message.body).toBe(
      'House rules: be kind',
    );
  });
});
