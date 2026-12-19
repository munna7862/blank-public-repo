import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportWorkspace, restoreWorkspace } from '../src/backup/service.js';
import { openDb } from '../src/db/index.js';
import { REMOVED_TEXT } from '../src/members/erase.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let pip: { id: string; token: string };
let client: Client | undefined;

beforeEach(async () => {
  ctx = await setup({ mcp: true });
  owner = asHuman(ctx.ownerCookie);
  pip = await makeAgent(ctx, 'pip', 'Pip');
});
afterEach(async () => {
  await client?.close();
  client = undefined;
  await ctx?.app.close();
});

let seq = 0;
const call = (headers: Record<string, string>, url: string, payload?: unknown) =>
  ctx.app.inject({
    method: payload === undefined ? 'GET' : 'POST',
    url,
    headers:
      payload === undefined ? headers : { ...headers, 'idempotency-key': `edit-key-${++seq}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
const workRoom = async () =>
  ((await call(owner, '/api/rooms')).json().rooms as { id: string; kind: string }[]).find(
    (r) => r.kind === 'work',
  )?.id as string;
const post = async (headers: Record<string, string>, roomId: string, body: string) =>
  (await call(headers, `/api/rooms/${roomId}/messages`, { body })).json().message as {
    id: string;
  };
type Msg = { id: string; body: string; editedAt: string | null; deletedAt: string | null };
const list = async (roomId: string) =>
  (await call(owner, `/api/rooms/${roomId}/messages`)).json().messages as Msg[];

describe('editing and deleting your own messages', () => {
  it('the author can fix a message for 15 minutes; others cannot', async () => {
    const work = await workRoom();
    const m = await post(asAgent(pip.token), work, 'Soup at 12:30');
    const fixed = await call(asAgent(pip.token), `/api/messages/${m.id}/edit`, {
      body: 'Soup at 13:00',
    });
    expect(fixed.statusCode).toBe(200);
    expect(fixed.json().message).toMatchObject({ body: 'Soup at 13:00' });
    expect((await list(work)).find((x) => x.id === m.id)?.editedAt).not.toBeNull();

    const notMine = await call(owner, `/api/messages/${m.id}/edit`, { body: 'Owner rewrite' });
    expect(notMine.statusCode).toBe(403);
    expect(notMine.json().error).toBe('not_author');
    expect(
      (await call(asAgent(pip.token), `/api/messages/${m.id}/edit`, { body: '' })).statusCode,
    ).toBe(400);

    ctx.clock.advance(15 * 60 * 1000 + 1);
    const late = await call(asAgent(pip.token), `/api/messages/${m.id}/edit`, { body: 'Too late' });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe('edit_window_closed');
    expect((await list(work)).find((x) => x.id === m.id)?.body).toBe('Soup at 13:00');
  });

  it('the author can delete at any time; text, reactions and pin go, replies stay', async () => {
    const work = await workRoom();
    const m = await post(owner, work, 'Wrong room, sorry');
    await call(asAgent(pip.token), `/api/rooms/${work}/messages`, {
      body: 'No worries',
      threadRootId: m.id,
    });
    await call(asAgent(pip.token), `/api/messages/${m.id}/reactions`, { emoji: '👍' });
    await call(owner, `/api/messages/${m.id}/pin`, {});
    ctx.clock.advance(60 * 60 * 1000);

    expect((await call(asAgent(pip.token), `/api/messages/${m.id}/delete`, {})).statusCode).toBe(
      403,
    );
    const gone = await call(owner, `/api/messages/${m.id}/delete`, {});
    expect(gone.statusCode).toBe(200);
    const row = (await list(work)).find((x) => x.id === m.id) as Msg & {
      replies: number;
      reactions: unknown[];
      pinned: boolean;
    };
    expect(row).toMatchObject({ body: '', replies: 1, reactions: [], pinned: false });
    expect(row.deletedAt).not.toBeNull();
    const thread = (await call(owner, `/api/messages/${m.id}/thread`)).json().messages as Msg[];
    expect(thread.map((x) => x.body)).toEqual(['', 'No worries']);

    // A deleted message can't be edited, deleted again, reacted to or pinned.
    expect((await call(owner, `/api/messages/${m.id}/edit`, { body: 'Back' })).statusCode).toBe(
      409,
    );
    expect((await call(owner, `/api/messages/${m.id}/delete`, {})).statusCode).toBe(409);
    expect((await call(owner, `/api/messages/${m.id}/reactions`, { emoji: '🎉' })).statusCode).toBe(
      409,
    );
    expect((await call(owner, `/api/messages/${m.id}/pin`, {})).statusCode).toBe(409);
    expect(
      (await call(owner, `/api/search?q=${encodeURIComponent('Wrong room')}`)).json().results,
    ).toEqual([]);
    const audit = ctx.db
      .prepare("SELECT target FROM audit_events WHERE action = 'message.delete'")
      .all();
    expect(audit).toEqual([{ target: m.id }]);
  });

  it('backups keep edit and delete marks, older backups restore, and erase leaves deleted rows alone', async () => {
    const work = await workRoom();
    const kept = await post(asAgent(pip.token), work, 'Draft');
    await call(asAgent(pip.token), `/api/messages/${kept.id}/edit`, { body: 'Final' });
    const gone = await post(asAgent(pip.token), work, 'Oops');
    await call(asAgent(pip.token), `/api/messages/${gone.id}/delete`, {});
    const backup = exportWorkspace(ctx.db);
    expect(backup.schemaVersion).toBe(11);
    const fresh = openDb(':memory:');
    restoreWorkspace(fresh, backup, 'a-new-owner-password');
    expect(
      fresh
        .prepare(
          'SELECT body, deleted_at IS NOT NULL AS d FROM messages WHERE id IN (?, ?) ORDER BY id',
        )
        .all(kept.id, gone.id),
    ).toEqual([
      { body: 'Final', d: 0 },
      { body: '', d: 1 },
    ]);

    const ten = structuredClone(backup) as unknown as {
      schemaVersion: number;
      tables: { messages: Record<string, unknown>[] };
    };
    ten.schemaVersion = 10;
    ten.tables.messages = ten.tables.messages
      .filter((r) => r.deleted_at === null)
      .map(({ edited_at: _e, deleted_at: _d, ...rest }) => rest);
    expect(() => restoreWorkspace(openDb(':memory:'), ten, 'a-new-owner-password')).not.toThrow();

    const sneaky = structuredClone(backup);
    const row = sneaky.tables.messages.find((r) => r.id === gone.id) as Record<string, unknown>;
    row.body = 'Still here';
    expect(() => restoreWorkspace(openDb(':memory:'), sneaky, 'a-new-owner-password')).toThrow();

    await call(owner, `/api/members/${pip.id}/erase`, { confirmHandle: 'pip' });
    const after = ctx.db
      .prepare('SELECT id, body FROM messages WHERE id IN (?, ?) ORDER BY id')
      .all(kept.id, gone.id);
    expect(after).toEqual([
      { id: kept.id, body: REMOVED_TEXT },
      { id: gone.id, body: '' },
    ]);
  });

  it('a retried post replays the message as it is now, never the old text, and a deleted post is not new', async () => {
    const work = await workRoom();
    const send = () =>
      ctx.app.inject({
        method: 'POST',
        url: `/api/rooms/${work}/messages`,
        headers: { ...asAgent(pip.token), 'idempotency-key': 'retry-post-0001' },
        payload: { body: 'Secret first draft' },
      });
    const first = await send();
    expect(first.statusCode).toBe(201);
    const id = first.json().message.id as string;
    const receipts = () =>
      JSON.stringify(ctx.db.prepare('SELECT response_json FROM idempotency_receipts').all());
    expect(
      ((await call(owner, '/api/rooms')).json().rooms as { kind: string; unread: number }[]).find(
        (r) => r.kind === 'work',
      )?.unread,
    ).toBe(1);

    await call(asAgent(pip.token), `/api/messages/${id}/edit`, { body: 'Better wording' });
    const afterEdit = await send();
    expect(afterEdit.statusCode).toBe(201);
    expect(afterEdit.json().message).toMatchObject({ id, body: 'Better wording' });
    expect(receipts()).not.toContain('Secret first draft');

    await call(asAgent(pip.token), `/api/messages/${id}/delete`, {});
    const afterDelete = await send();
    expect(afterDelete.statusCode).toBe(201);
    expect(afterDelete.json().message).toMatchObject({ id, body: '' });
    expect(afterDelete.json().message.deletedAt).not.toBeNull();
    expect(receipts()).not.toContain('Better wording');
    // Still exactly one message: the retries never posted again.
    expect(
      ctx.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE author_id = ?').get(pip.id),
    ).toEqual({ n: 1 });
    // The empty tombstone doesn't count as new.
    expect(
      ((await call(owner, '/api/rooms')).json().rooms as { kind: string; unread: number }[]).find(
        (r) => r.kind === 'work',
      )?.unread,
    ).toBe(0);
  });

  it('agents can edit and delete their own messages over MCP', async () => {
    const work = await workRoom();
    const m = await post(asAgent(pip.token), work, 'Typo in teh menu');
    const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    client = new Client({ name: 'edit', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${pip.token}` } },
      }),
    );
    const edited = (await client.callTool({
      name: 'edit_message',
      arguments: { messageId: m.id, body: 'Typo in the menu' },
    })) as { isError?: boolean };
    expect(edited.isError).toBeFalsy();
    const removed = (await client.callTool({
      name: 'delete_message',
      arguments: { messageId: m.id },
    })) as { isError?: boolean };
    expect(removed.isError).toBeFalsy();
    expect((await list(work)).find((x) => x.id === m.id)?.deletedAt).not.toBeNull();
  });
});
