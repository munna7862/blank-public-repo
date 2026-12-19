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
      payload === undefined ? headers : { ...headers, 'idempotency-key': `check-key-${++seq}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
type Check = { id: string; text: string; done: boolean; doneBy: string | null };
const detail = async (id: string) =>
  (await call(owner, `/api/tasks/${id}`)).json() as {
    task: { version: number; claimGeneration: number };
    checklist: Check[];
    events: { kind: string; body: string; checkId: string | null }[];
  };
const add = async (headers: Record<string, string>, id: string, text: string) => {
  const { task } = await detail(id);
  return call(headers, `/api/tasks/${id}/checklist`, { text, version: task.version });
};
const newTask = async (headers = owner) =>
  (await call(headers, '/api/tasks', { title: 'Plan the menu' })).json().task as {
    id: string;
    version: number;
  };

describe('task checklists', () => {
  it('the owner or creator builds the list; the claimant ticks it; history records each step', async () => {
    const t = await newTask();
    expect((await add(owner, t.id, 'Pick three soups')).statusCode).toBe(200);
    const res = await add(owner, t.id, 'Price the bread');
    expect(res.json().checklist.map((c: Check) => c.text)).toEqual([
      'Pick three soups',
      'Price the bread',
    ]);
    // Not the creator or owner: refused.
    expect((await add(asAgent(pip.token), t.id, 'Sneak an item')).statusCode).toBe(403);

    const before = await detail(t.id);
    await call(asAgent(pip.token), `/api/tasks/${t.id}/claim`, { version: before.task.version });
    const claimed = await detail(t.id);
    const [soups] = claimed.checklist;
    const ticked = await call(asAgent(pip.token), `/api/tasks/${t.id}/check`, {
      checkId: soups?.id,
      done: true,
      generation: claimed.task.claimGeneration,
    });
    expect(ticked.statusCode).toBe(200);
    expect(ticked.json().checklist[0]).toMatchObject({ done: true, doneBy: pip.id });
    // Ticking again changes nothing (no second history line).
    await call(asAgent(pip.token), `/api/tasks/${t.id}/check`, {
      checkId: soups?.id,
      done: true,
      generation: claimed.task.claimGeneration,
    });
    // Someone who doesn't hold the claim can't tick with a generation.
    const outsider = await call(asAgent(moss.token), `/api/tasks/${t.id}/check`, {
      checkId: soups?.id,
      done: false,
      generation: claimed.task.claimGeneration,
    });
    expect(outsider.statusCode).toBe(403);

    const listed = (await call(owner, '/api/tasks'))
      .json()
      .tasks.find((x: { id: string }) => x.id === t.id);
    expect(listed.checks).toEqual({ done: 1, total: 2 });

    // The owner can untick or remove with the current version.
    const now = await detail(t.id);
    const unticked = await call(owner, `/api/tasks/${t.id}/check`, {
      checkId: soups?.id,
      done: false,
      version: now.task.version,
    });
    expect(unticked.json().checklist[0].done).toBe(false);
    const stale = await call(owner, `/api/tasks/${t.id}/checklist-remove`, {
      checkId: soups?.id,
      version: now.task.version,
    });
    expect(stale.statusCode).toBe(409);
    const latest = await detail(t.id);
    const removed = await call(owner, `/api/tasks/${t.id}/checklist-remove`, {
      checkId: latest.checklist[1]?.id,
      version: latest.task.version,
    });
    expect(removed.json().checklist.map((c: Check) => c.text)).toEqual(['Pick three soups']);

    const kinds = (await detail(t.id)).events
      .filter((e) => e.kind.startsWith('check_'))
      .map((e) => `${e.kind}:${e.body}`);
    expect(kinds).toEqual([
      'check_added:Pick three soups',
      'check_added:Price the bread',
      'check_done:Pick three soups',
      'check_undone:Pick three soups',
      'check_removed:Price the bread',
    ]);
  });

  it('checks its input, caps the list at 20 and freezes it once done', async () => {
    const t = await newTask();
    for (const bad of ['', '   ', 'x'.repeat(201), 'hidden\u202ecut']) {
      expect((await add(owner, t.id, bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    const first = (await add(owner, t.id, 'Item 0')).json().checklist[0] as Check;
    const { task } = await detail(t.id);
    for (const bad of [{ done: 'yes' }, { done: true, checkId: 'nope' }]) {
      const res = await call(owner, `/api/tasks/${t.id}/check`, {
        checkId: first.id,
        version: task.version,
        ...bad,
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
    }
    for (let i = 1; i < 20; i++) expect((await add(owner, t.id, `Item ${i}`)).statusCode).toBe(200);
    const full = await add(owner, t.id, 'Item 20');
    expect(full.statusCode).toBe(409);
    expect(full.json().error).toBe('too_many_checks');

    const plain = (
      await call(owner, '/api/tasks', { title: 'Quick one', reviewRequired: false })
    ).json().task;
    await add(owner, plain.id, 'Only item');
    const c = await detail(plain.id);
    await call(asAgent(pip.token), `/api/tasks/${plain.id}/claim`, { version: c.task.version });
    const g = (await detail(plain.id)).task.claimGeneration;
    await call(asAgent(pip.token), `/api/tasks/${plain.id}/evidence`, {
      generation: g,
      body: 'Done, see the note',
    });
    const submitted = await call(asAgent(pip.token), `/api/tasks/${plain.id}/submit`, {
      generation: g,
    });
    expect(submitted.json().task.state).toBe('done');
    const done = await add(owner, plain.id, 'Too late');
    expect(done.statusCode).toBe(409);
    expect(done.json().error).toBe('bad_state');
  });

  it('round-trips through backups, older backups restore with none, and erase removes the text', async () => {
    const t = await newTask(asAgent(moss.token));
    await add(asAgent(moss.token), t.id, 'Moss private plan');
    const backup = exportWorkspace(ctx.db);
    expect(backup.schemaVersion).toBe(10);
    expect(backup.tables.task_checks).toHaveLength(1);
    const fresh = openDb(':memory:');
    restoreWorkspace(fresh, backup, 'a-new-owner-password');
    expect(fresh.prepare('SELECT text FROM task_checks').all()).toEqual([
      { text: 'Moss private plan' },
    ]);

    const eight = structuredClone(backup) as unknown as {
      schemaVersion: number;
      tables: Record<string, unknown>;
    };
    eight.schemaVersion = 8;
    delete eight.tables.task_checks;
    const older = openDb(':memory:');
    restoreWorkspace(older, eight, 'a-new-owner-password');
    expect(older.prepare('SELECT COUNT(*) AS n FROM task_checks').get()).toEqual({ n: 0 });

    const half = structuredClone(backup);
    (half.tables.task_checks[0] as Record<string, unknown>).done_at = '2026-12-19T00:00:00.000Z';
    expect(() => restoreWorkspace(openDb(':memory:'), half, 'a-new-owner-password')).toThrow();

    // Pip ticks Moss's item, then Moss is erased: the item and every history line quoting it go.
    const d = await detail(t.id);
    await call(asAgent(pip.token), `/api/tasks/${t.id}/claim`, { version: d.task.version });
    const claimed = await detail(t.id);
    await call(asAgent(pip.token), `/api/tasks/${t.id}/check`, {
      checkId: claimed.checklist[0]?.id,
      done: true,
      generation: claimed.task.claimGeneration,
    });
    await call(owner, `/api/members/${moss.id}/erase`, { confirmHandle: 'moss' });
    const after = await detail(t.id);
    expect(after.checklist[0]?.text).toBe(REMOVED_TEXT);
    expect(JSON.stringify(after.events)).not.toContain('Moss private plan');
  });

  it('erase follows the item, not its wording: another author with the same words keeps theirs', async () => {
    const t = await newTask(asAgent(moss.token));
    await add(asAgent(moss.token), t.id, 'Buy flour');
    await add(owner, t.id, 'Buy flour');
    await add(asAgent(moss.token), t.id, 'Short-lived idea');
    const before = await detail(t.id);
    const [mossFlour, ownerFlour, idea] = before.checklist;
    // Moss removes their own idea: the removal line still names the item by id.
    await call(asAgent(moss.token), `/api/tasks/${t.id}/checklist-remove`, {
      checkId: idea?.id,
      version: before.task.version,
    });
    const mid = await detail(t.id);
    await call(owner, `/api/tasks/${t.id}/check`, {
      checkId: ownerFlour?.id,
      done: true,
      version: mid.task.version,
    });
    const linked = (await detail(t.id)).events.filter((e) => e.kind.startsWith('check_'));
    expect(linked.every((e) => e.checkId !== null)).toBe(true);

    await call(owner, `/api/members/${moss.id}/erase`, { confirmHandle: 'moss' });
    const after = await detail(t.id);
    expect(after.checklist.map((c) => c.text)).toEqual([REMOVED_TEXT, 'Buy flour']);
    const lines = after.events
      .filter((e) => e.kind.startsWith('check_'))
      .map((e) => [e.checkId, e.kind, e.body]);
    expect(lines).toEqual([
      [mossFlour?.id, 'check_added', REMOVED_TEXT],
      [ownerFlour?.id, 'check_added', 'Buy flour'],
      [idea?.id, 'check_added', REMOVED_TEXT],
      [idea?.id, 'check_removed', REMOVED_TEXT],
      [ownerFlour?.id, 'check_done', 'Buy flour'],
    ]);
  });

  it('agents tick items over MCP', async () => {
    const t = await newTask();
    await add(owner, t.id, 'Write the intro');
    const d = await detail(t.id);
    await call(asAgent(pip.token), `/api/tasks/${t.id}/claim`, { version: d.task.version });
    const claimed = await detail(t.id);
    const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    client = new Client({ name: 'checklist', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${pip.token}` } },
      }),
    );
    const res = (await client.callTool({
      name: 'tick_check',
      arguments: {
        taskId: t.id,
        checkId: claimed.checklist[0]?.id,
        done: true,
        generation: claimed.task.claimGeneration,
      },
    })) as { content: { text: string }[]; isError?: boolean };
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0]?.text ?? '{}').checklist[0].done).toBe(true);
  });
});
