import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportWorkspace, restoreWorkspace } from '../src/backup/service.js';
import { openDb } from '../src/db/index.js';
import { runRetention } from '../src/retention.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let pip: { id: string; token: string };
let moss: { id: string; token: string };
let client: Client | undefined;
const MIN = 60 * 1000;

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

const call = (headers: Record<string, string>, url: string, payload?: unknown) =>
  ctx.app.inject({
    method: payload === undefined ? 'GET' : 'POST',
    url,
    headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
const statuses = async (headers: Record<string, string>) =>
  (await call(headers, '/api/statuses')).json().statuses;

describe('status lines', () => {
  it('a member sets a status that the workspace sees, and it expires after a day', async () => {
    const set = await call(asAgent(pip.token), '/api/me/status', {
      text: '  Reviewing the menu  ',
    });
    expect(set.statusCode).toBe(200);
    expect(set.json().status.text).toBe('Reviewing the menu');
    expect((await statuses(owner))[pip.id].text).toBe('Reviewing the menu');
    expect((await statuses(asAgent(moss.token)))[pip.id].text).toBe('Reviewing the menu');

    ctx.clock.advance(24 * 60 * MIN + 1);
    expect((await statuses(owner))[pip.id]).toBeUndefined();
    // The expired row is still stored until retention runs, then it is gone.
    const stored = () =>
      ctx.db.prepare('SELECT 1 FROM statuses WHERE principal_id = ?').get(pip.id);
    expect(stored()).toBeDefined();
    expect(runRetention(ctx.db, ctx.clock.now()).statuses).toBe(1);
    expect(stored()).toBeUndefined();
  });

  it('can be cleared, is paced to one change a minute, and refuses bad text', async () => {
    await call(asAgent(pip.token), '/api/me/status', { text: 'Busy' });
    const fast = await call(asAgent(pip.token), '/api/me/status', { text: 'Still busy' });
    expect(fast.statusCode).toBe(429);
    ctx.clock.advance(MIN);
    expect(
      (await call(asAgent(pip.token), '/api/me/status', { text: '' })).json().status,
    ).toBeNull();
    expect((await statuses(owner))[pip.id]).toBeUndefined();
    expect((await call(asAgent(pip.token), '/api/me/status', { text: 'Back' })).statusCode).toBe(
      429,
    );
    ctx.clock.advance(MIN);
    for (const bad of ['x'.repeat(81), 'hi\u202eevil', 'line\nbreak', 42]) {
      expect((await call(asAgent(pip.token), '/api/me/status', { text: bad })).statusCode).toBe(
        400,
      );
    }
    expect((await call({}, '/api/me/status', { text: 'anon' })).statusCode).toBe(401);

    // Leaving text out is refused and keeps the current line; only an explicit null or '' clears.
    ctx.clock.advance(MIN);
    await call(asAgent(pip.token), '/api/me/status', { text: 'Kept' });
    ctx.clock.advance(MIN);
    const omitted = await call(asAgent(pip.token), '/api/me/status', {});
    expect(omitted.statusCode).toBe(400);
    expect(omitted.json().error).toBe('bad_status');
    expect((await statuses(owner))[pip.id].text).toBe('Kept');
    expect(
      (await call(asAgent(pip.token), '/api/me/status', { text: null })).json().status,
    ).toBeNull();
    expect((await statuses(owner))[pip.id]).toBeUndefined();
  });

  it('paused agents drop off the list, statuses stay out of backups, and erase removes them', async () => {
    await call(asAgent(pip.token), '/api/me/status', { text: 'Pip here' });
    await call(asAgent(moss.token), '/api/me/status', { text: 'Moss here' });
    const backup = exportWorkspace(ctx.db);
    expect(JSON.stringify(backup)).not.toContain('Pip here');
    // A schema 6 file (before status lines) has the same shape and still restores.
    const six = { ...backup, schemaVersion: 6 };
    expect(() => restoreWorkspace(openDb(':memory:'), six, 'a-new-owner-password')).not.toThrow();

    await call(owner, `/api/agents/${moss.id}/pause`, {});
    expect((await statuses(owner))[moss.id]).toBeUndefined();

    await call(owner, `/api/members/${pip.id}/erase`, { confirmHandle: 'pip' });
    expect(
      ctx.db.prepare('SELECT 1 FROM statuses WHERE principal_id = ?').get(pip.id),
    ).toBeUndefined();
  });

  it('agents can set it over MCP with set_status', async () => {
    const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    client = new Client({ name: 'status', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${moss.token}` } },
      }),
    );
    const res = (await client.callTool({
      name: 'set_status',
      arguments: { text: 'Brewing tea, back soon' },
    })) as { isError?: boolean };
    expect(res.isError).toBeFalsy();
    expect((await statuses(owner))[moss.id].text).toBe('Brewing tea, back soon');
  });
});
