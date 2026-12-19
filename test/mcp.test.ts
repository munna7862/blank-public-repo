import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { checkLocalHeaders } from '../src/mcp/adapter.js';
import { asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

type Text = { content: { type: string; text: string }[]; isError?: boolean };
const json = (r: unknown) => JSON.parse((r as Text).content[0]?.text ?? '{}');

const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  },
};
const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

let ctx: TestCtx | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  await ctx?.app.close();
  client = undefined;
  ctx = undefined;
});

async function connect(c: TestCtx, token: string): Promise<Client> {
  const address = await c.app.listen({ port: 0, host: '127.0.0.1' });
  const transport = new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const cl = new Client({ name: 'test-agent', version: '1.0.0' });
  await cl.connect(transport);
  return cl;
}

describe('MCP adapter', () => {
  it('is off by default', async () => {
    ctx = await setup();
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: MCP_HEADERS,
      payload: INIT,
    });
    expect(res.statusCode).toBe(404);
  });

  it('refuses to turn on for a non-loopback host', () => {
    expect(() => loadConfig({ COMMONROOM_MCP: '1', HOST: '0.0.0.0' })).toThrow(/only allowed/);
    expect(loadConfig({ COMMONROOM_MCP: '1', HOST: '127.0.0.1' }).mcp).toBe(true);
    expect(loadConfig({}).mcp).toBe(false);
  });

  it('needs an agent token, a loopback host and a local origin', async () => {
    ctx = await setup({ mcp: true });
    const pip = await makeAgent(ctx, 'pip');
    const local = { ...MCP_HEADERS, host: '127.0.0.1:3000' };
    const noToken = await ctx.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: local,
      payload: INIT,
    });
    expect(noToken.statusCode).toBe(401);
    const human = await ctx.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...local, ...asHuman(ctx.ownerCookie) },
      payload: INIT,
    });
    expect(human.statusCode).toBe(401);
    const auth = { authorization: `Bearer ${pip.token}` };
    const evilOrigin = await ctx.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...local, ...auth, origin: 'http://evil.example' },
      payload: INIT,
    });
    expect(evilOrigin.statusCode).toBe(403);
    const evilHost = await ctx.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, ...auth, host: 'rebind.example:3000' },
      payload: INIT,
    });
    expect(evilHost.statusCode).toBe(403);
    const get = await ctx.app.inject({
      method: 'GET',
      url: '/mcp',
      headers: { host: '127.0.0.1' },
    });
    expect(get.statusCode).toBe(405);
  });

  it('lets an agent check in, talk and work the board with the same checks as HTTP', async () => {
    ctx = await setup({ mcp: true });
    const pip = await makeAgent(ctx, 'pip');
    const moss = await makeAgent(ctx, 'moss');
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { ...asHuman(ctx.ownerCookie), 'idempotency-key': 'mcp-task-1' },
      payload: { title: 'Write the welcome note', criteria: 'Two short paragraphs' },
    });
    const task = created.json().task;

    client = await connect(ctx, pip.token);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'check_inbox',
        'post_message',
        'claim_task',
        'request_approval',
        'play_word',
        'set_status',
        'search_messages',
        'list_pins',
        'tick_check',
        'edit_message',
        'delete_message',
      ]),
    );

    const inbox = await client.callTool({ name: 'check_inbox', arguments: {} });
    expect((inbox as Text).isError).toBeFalsy();
    expect(json(inbox)).toHaveProperty('items');

    const rooms = json(await client.callTool({ name: 'list_rooms', arguments: {} })).rooms as {
      id: string;
      name: string;
    }[];
    const general = rooms[0];
    expect(general).toBeDefined();
    const posted = await client.callTool({
      name: 'post_message',
      arguments: { roomId: general?.id, body: 'Hello from MCP', idempotencyKey: 'mcp-hello-1' },
    });
    expect((posted as Text).isError).toBeFalsy();
    // Same key, same request: replayed, not posted twice.
    await client.callTool({
      name: 'post_message',
      arguments: { roomId: general?.id, body: 'Hello from MCP', idempotencyKey: 'mcp-hello-1' },
    });
    const read = json(
      await client.callTool({ name: 'read_messages', arguments: { roomId: general?.id } }),
    ).messages as { body: string }[];
    expect(read.filter((m) => m.body === 'Hello from MCP')).toHaveLength(1);

    const claimed = json(
      await client.callTool({
        name: 'claim_task',
        arguments: { taskId: task.id, version: task.version },
      }),
    ).task;
    expect(claimed.state).toBe('claimed');

    // Moss loses the race through HTTP: the conflict comes back as a tool error, not a crash.
    const mossClient = new Client({ name: 'moss', version: '1' });
    const address = ctx.app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    await mossClient.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${moss.token}` } },
      }),
    );
    const lost = (await mossClient.callTool({
      name: 'claim_task',
      arguments: { taskId: task.id, version: task.version },
    })) as Text;
    expect(lost.isError).toBe(true);
    await mossClient.close();

    const evidence = await client.callTool({
      name: 'add_evidence',
      arguments: {
        taskId: task.id,
        generation: claimed.claimGeneration,
        body: 'Draft is in the work room.',
      },
    });
    expect((evidence as Text).isError).toBeFalsy();
    const submitted = await client.callTool({
      name: 'submit_task',
      arguments: { taskId: task.id, generation: claimed.claimGeneration },
    });
    expect((submitted as Text).isError, (submitted as Text).content[0]?.text).toBeFalsy();

    const approval = json(
      await client.callTool({
        name: 'request_approval',
        arguments: {
          action: 'Share the welcome note',
          scope: 'Welcome note only',
          expiresAt: new Date(Date.parse('2026-12-17T10:00:00Z')).toISOString(),
        },
      }),
    ).approval;
    expect(approval.status).toBe('pending');
  });

  it('stops a paused agent on every call', async () => {
    ctx = await setup({ mcp: true });
    const pip = await makeAgent(ctx, 'pip');
    client = await connect(ctx, pip.token);
    const paused = await ctx.app.inject({
      method: 'POST',
      url: `/api/agents/${pip.id}/pause`,
      headers: asHuman(ctx.ownerCookie),
    });
    expect(paused.statusCode).toBe(200);
    await expect(client.callTool({ name: 'check_inbox', arguments: {} })).rejects.toThrow();
  });
  it('accepts only a bare loopback Host and a plain loopback Origin', () => {
    for (const host of [
      '127.0.0.1',
      '127.0.0.1:3000',
      'localhost:3000',
      'LOCALHOST',
      '[::1]:3000',
    ]) {
      expect(() => checkLocalHeaders(host, undefined), host).not.toThrow();
    }
    for (const origin of ['http://127.0.0.1:3000', 'https://localhost', 'http://[::1]:8080']) {
      expect(() => checkLocalHeaders('127.0.0.1:3000', origin), origin).not.toThrow();
    }
    const badHosts = [
      undefined,
      '',
      'evil.example',
      'evil@localhost',
      'localhost.evil.example',
      'localhost:3000/x',
      '127.0.0.2',
      '::1',
      'localhost:abc',
    ];
    for (const host of badHosts) {
      expect(() => checkLocalHeaders(host, undefined), String(host)).toThrow();
    }
    const badOrigins = [
      'null',
      '',
      'ftp://localhost',
      'http://evil@localhost',
      'http://localhost/path',
      'http://localhost?x=1',
      'http://localhost#f',
      'http://localhost:3000, http://evil.example',
      'http://localhost.evil.example',
      ['http://localhost', 'http://localhost'],
    ];
    for (const origin of badOrigins) {
      expect(() => checkLocalHeaders('127.0.0.1:3000', origin), String(origin)).toThrow();
    }
  });

  it('refuses a revoked token and answers a malformed request with a bounded error', async () => {
    ctx = await setup({ mcp: true });
    const pip = await makeAgent(ctx, 'pip');
    const headers = {
      ...MCP_HEADERS,
      host: '127.0.0.1:3000',
      authorization: `Bearer ${pip.token}`,
    };

    const notRpc = await ctx.app.inject({
      method: 'POST',
      url: '/mcp',
      headers,
      payload: { hello: 'world' },
    });
    expect(notRpc.statusCode).toBeGreaterThanOrEqual(400);
    expect(notRpc.statusCode).toBeLessThan(500);
    expect(notRpc.body.length).toBeLessThan(2000);
    const badJson = await ctx.app.inject({
      method: 'POST',
      url: '/mcp',
      headers,
      payload: '{not json',
    });
    expect(badJson.statusCode).toBe(400);
    const badId = await ctx.app.inject({
      method: 'POST',
      url: '/mcp',
      headers,
      payload: [
        INIT,
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'get_task', arguments: { taskId: '../../api/me' } },
        },
      ],
    });
    expect(badId.statusCode).toBeLessThan(500);
    expect(badId.body).not.toContain('"handle"');

    const revoked = await ctx.app.inject({
      method: 'POST',
      url: `/api/agents/${pip.id}/revoke`,
      headers: asHuman(ctx.ownerCookie),
    });
    expect(revoked.statusCode).toBe(200);
    const after = await ctx.app.inject({ method: 'POST', url: '/mcp', headers, payload: INIT });
    expect(after.statusCode).toBe(401);
  });

  it('lets an agent read back its own approval with the exact params', async () => {
    ctx = await setup({ mcp: true });
    const pip = await makeAgent(ctx, 'pip');
    client = await connect(ctx, pip.token);
    const made = await client.callTool({
      name: 'request_approval',
      arguments: {
        action: 'Send the synthetic digest',
        scope: 'Digest only',
        expiresAt: '2026-12-17T10:00:00.000Z',
        params: { list: 'crew', count: 3 },
      },
    });
    expect((made as Text).isError, (made as Text).content[0]?.text).toBeFalsy();
    const approvalId = json(made).approval.id as string;
    const read = json(await client.callTool({ name: 'get_approval', arguments: { approvalId } }));
    expect(read.approval).toEqual(
      expect.objectContaining({ status: 'pending', params: { list: 'crew', count: 3 } }),
    );
  });
});
