import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
const call = (headers: Record<string, string>, url: string, payload?: unknown) =>
  ctx.app.inject({
    method: payload === undefined ? 'GET' : 'POST',
    url,
    headers:
      payload === undefined ? headers : { ...headers, 'idempotency-key': `search-key-${++seq}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
const roomOf = async (kind: string) =>
  ((await call(owner, '/api/rooms')).json().rooms as { id: string; kind: string }[]).find(
    (r) => r.kind === kind,
  )?.id as string;
const post = (headers: Record<string, string>, roomId: string, body: string) =>
  call(headers, `/api/rooms/${roomId}/messages`, { body });
const search = async (headers: Record<string, string>, q: string) =>
  (await call(headers, `/api/search?q=${encodeURIComponent(q)}`)).json();

describe('message search', () => {
  it('finds messages only in rooms and DMs you belong to, newest first', async () => {
    const work = await roomOf('work');
    const cafe = await roomOf('cafe');
    await post(owner, work, 'The croissant order is due Friday');
    await post(owner, cafe, 'Croissant tasting in the café');
    const dm = (await call(owner, '/api/dms', { principalId: moss.id })).json().room;
    await post(owner, dm.id, 'Private croissant budget');

    // Pip is in the work room only (agents opt in to the café, and the DM is owner and Moss).
    const pipFound = await search(asAgent(pip.token), 'CROISSANT');
    expect(pipFound.results.map((m: { body: string }) => m.body)).toEqual([
      'The croissant order is due Friday',
    ]);

    const ownerFound = await search(owner, 'croissant');
    expect(ownerFound.results.map((m: { body: string }) => m.body)).toEqual([
      'Private croissant budget',
      'Croissant tasting in the café',
      'The croissant order is due Friday',
    ]);
    expect(ownerFound.results[0]).toMatchObject({ roomKind: 'dm', roomId: dm.id });

    const mossFound = await search(asAgent(moss.token), 'croissant');
    expect(mossFound.results.map((m: { body: string }) => m.body)).toContain(
      'Private croissant budget',
    );
    expect(mossFound.results.map((m: { body: string }) => m.body)).not.toContain(
      'Croissant tasting in the café',
    );
  });

  it('matches % and _ literally, checks the query, and caps results', async () => {
    const work = await roomOf('work');
    await post(owner, work, 'Discount is 50% today');
    await post(owner, work, 'Discount is 50 today');
    await post(owner, work, 'file_name here');
    await post(owner, work, 'filename here');
    expect((await search(owner, '50%')).results).toHaveLength(1);
    expect((await search(owner, 'file_name')).results).toHaveLength(1);

    for (const bad of ['a', ' ', 'x'.repeat(101)]) {
      const res = await call(owner, `/api/search?q=${encodeURIComponent(bad)}`);
      expect(res.statusCode).toBe(400);
    }
    expect((await call(owner, '/api/search')).statusCode).toBe(400);
    expect((await call({}, '/api/search?q=hello')).statusCode).toBe(401);

    for (let i = 0; i < 55; i++) await post(owner, work, `bulk note ${i}`);
    const capped = await search(owner, 'bulk note');
    expect(capped.results).toHaveLength(50);
    expect(capped.hasMore).toBe(true);
    const few = (await call(owner, '/api/search?q=bulk%20note&limit=3')).json();
    expect(few.results.map((m: { body: string }) => m.body)).toEqual([
      'bulk note 54',
      'bulk note 53',
      'bulk note 52',
    ]);
  });

  it('agents can search over MCP', async () => {
    await post(owner, await roomOf('work'), 'Menu draft is in the folder');
    const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    client = new Client({ name: 'search', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${pip.token}` } },
      }),
    );
    const res = (await client.callTool({
      name: 'search_messages',
      arguments: { q: 'menu draft' },
    })) as { content: { text: string }[]; isError?: boolean };
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0]?.text ?? '{}').results[0].body).toBe(
      'Menu draft is in the folder',
    );
  });
});
