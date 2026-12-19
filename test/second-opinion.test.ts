import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportWorkspace, restoreWorkspace } from '../src/backup/service.js';
import { openDb } from '../src/db/index.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

type Text = { content: { type: string; text: string }[]; isError?: boolean };
const json = (r: unknown) => JSON.parse((r as Text).content[0]?.text ?? '{}');

let ctx: TestCtx;
let owner: Record<string, string>;
let kira: { id: string; token: string };
let dot: { id: string; token: string };
let tori: { id: string; token: string };
let client: Client | undefined;

beforeEach(async () => {
  ctx = await setup({ mcp: true });
  owner = asHuman(ctx.ownerCookie);
  kira = await makeAgent(ctx, 'kira', 'Kira');
  dot = await makeAgent(ctx, 'dot', 'Dot');
  tori = await makeAgent(ctx, 'tori', 'Tori');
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
      payload === undefined ? headers : { ...headers, 'idempotency-key': `second-op-${++seq}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

async function newTask(extra: Record<string, unknown> = {}) {
  const res = await call(owner, '/api/tasks', {
    title: 'Proofread the café menu',
    criteria: 'Three typos fixed',
    ...extra,
  });
  return res;
}

/** Kira claims, adds evidence and submits. Returns the task as it waits for review. */
async function submitted(taskId: string) {
  const t = (await call(owner, `/api/tasks/${taskId}`)).json().task;
  const c = (
    await call(asAgent(kira.token), `/api/tasks/${taskId}/claim`, { version: t.version })
  ).json().task;
  await call(asAgent(kira.token), `/api/tasks/${taskId}/evidence`, {
    generation: c.claimGeneration,
    body: 'Fixed expresso, cappucino and croisant',
  });
  return (
    await call(asAgent(kira.token), `/api/tasks/${taskId}/submit`, {
      generation: c.claimGeneration,
    })
  ).json().task;
}

const inboxKinds = async (headers: Record<string, string>) =>
  ((await call(headers, '/api/inbox')).json().items as { kind: string; resourceId: string }[]).map(
    (i) => `${i.kind}:${i.resourceId}`,
  );

describe('second opinions', () => {
  it('a named peer is asked on submit, gives advice, and the owner still decides', async () => {
    const t = (await newTask({ peerId: dot.id })).json().task;
    expect(t.peerId).toBe(dot.id);

    const sub = await submitted(t.id);
    expect(sub.state).toBe('in_review');
    expect(await inboxKinds(asAgent(dot.token))).toContain(`review_request:${t.id}`);
    expect(await inboxKinds(asAgent(tori.token))).not.toContain(`review_request:${t.id}`);
    const ownerBefore = await inboxKinds(owner);
    expect(ownerBefore.filter((k) => k === `review_request:${t.id}`)).toHaveLength(1);

    const given = await call(asAgent(dot.token), `/api/tasks/${t.id}/second-opinion`, {
      verdict: 'looks_good',
      note: 'All three fixes are right.',
      evidenceRevision: sub.evidenceRevision,
    });
    expect(given.statusCode).toBe(200);
    const after = given.json().task;
    expect(after.state).toBe('in_review');
    expect(after.version).toBeGreaterThan(sub.version);

    // The owner's unread review item is not duplicated.
    expect((await inboxKinds(owner)).filter((k) => k === `review_request:${t.id}`)).toHaveLength(1);

    // An owner looking at the old copy is told to reload, so they see the advice first.
    const stale = await call(owner, `/api/tasks/${t.id}/review`, {
      decision: 'approve',
      version: sub.version,
      evidenceRevision: sub.evidenceRevision,
    });
    expect(stale.json().error).toBe('stale_version');

    const detail = (await call(owner, `/api/tasks/${t.id}`)).json();
    const opinion = detail.events.find((e: { kind: string }) => e.kind === 'second_opinion');
    expect(opinion).toMatchObject({
      actorId: dot.id,
      body: 'Looks good: All three fixes are right.',
      evidenceRevision: 1,
    });

    const done = await call(owner, `/api/tasks/${t.id}/review`, {
      decision: 'approve',
      version: after.version,
      evidenceRevision: after.evidenceRevision,
    });
    expect(done.json().task).toMatchObject({ state: 'done', reviewerId: ctx.ownerId });
  });

  it('only the named peer can give one, once per evidence revision, on current evidence', async () => {
    const t = (await newTask({ peerId: dot.id })).json().task;
    const sub = await submitted(t.id);
    const body = { verdict: 'concerns', note: 'Menu still says expresso.' };

    const stranger = await call(asAgent(tori.token), `/api/tasks/${t.id}/second-opinion`, {
      ...body,
      evidenceRevision: sub.evidenceRevision,
    });
    expect(stranger.statusCode).toBe(403);
    expect(stranger.json().error).toBe('not_peer');

    const ownerTry = await call(owner, `/api/tasks/${t.id}/second-opinion`, {
      ...body,
      evidenceRevision: sub.evidenceRevision,
    });
    expect(ownerTry.json().error).toBe('not_peer');

    const old = await call(asAgent(dot.token), `/api/tasks/${t.id}/second-opinion`, {
      ...body,
      evidenceRevision: 0,
    });
    expect(old.json().error).toBe('evidence_changed');

    const bad = await call(asAgent(dot.token), `/api/tasks/${t.id}/second-opinion`, {
      verdict: 'ship it',
      note: 'x',
      evidenceRevision: sub.evidenceRevision,
    });
    expect(bad.statusCode).toBe(400);

    const ok = await call(asAgent(dot.token), `/api/tasks/${t.id}/second-opinion`, {
      ...body,
      evidenceRevision: sub.evidenceRevision,
    });
    expect(ok.statusCode).toBe(200);
    const twice = await call(asAgent(dot.token), `/api/tasks/${t.id}/second-opinion`, {
      ...body,
      evidenceRevision: sub.evidenceRevision,
    });
    expect(twice.json().error).toBe('already_given');

    // Sent back with new evidence: a fresh revision can get a fresh opinion.
    const cur = (await call(owner, `/api/tasks/${t.id}`)).json().task;
    const back = (
      await call(owner, `/api/tasks/${t.id}/review`, {
        decision: 'return',
        version: cur.version,
        evidenceRevision: cur.evidenceRevision,
        reason: 'Fix the last one',
      })
    ).json().task;
    await call(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, {
      generation: back.claimGeneration,
      body: 'Fixed expresso too',
    });
    const again = (
      await call(asAgent(kira.token), `/api/tasks/${t.id}/submit`, {
        generation: back.claimGeneration,
      })
    ).json().task;
    expect(again.evidenceRevision).toBe(2);
    const second = await call(asAgent(dot.token), `/api/tasks/${t.id}/second-opinion`, {
      verdict: 'looks_good',
      note: 'Now all fixed.',
      evidenceRevision: 2,
    });
    expect(second.statusCode).toBe(200);
  });

  it('refuses a peer that is not an active agent, or on a task with no review', async () => {
    expect((await newTask({ peerId: ctx.ownerId })).json().error).toBe('bad_peer');
    expect((await newTask({ peerId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })).json().error).toBe('bad_peer');
    expect((await newTask({ peerId: dot.id, reviewRequired: false })).json().error).toBe(
      'no_review',
    );
    await call(owner, `/api/agents/${tori.id}/pause`, {});
    expect((await newTask({ peerId: tori.id })).json().error).toBe('bad_peer');
  });

  it('the owner can name, change or clear the peer; others cannot; never the claimant', async () => {
    const t = (await newTask()).json().task;
    const denied = await call(asAgent(tori.token), `/api/tasks/${t.id}/peer`, {
      peerId: tori.id,
      version: t.version,
    });
    expect(denied.json().error).toBe('not_allowed');

    const claimed = (
      await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version })
    ).json().task;
    const self = await call(owner, `/api/tasks/${t.id}/peer`, {
      peerId: kira.id,
      version: claimed.version,
    });
    expect(self.json().error).toBe('self_review');

    const set = (
      await call(owner, `/api/tasks/${t.id}/peer`, { peerId: dot.id, version: claimed.version })
    ).json().task;
    expect(set.peerId).toBe(dot.id);
    const staleSet = await call(owner, `/api/tasks/${t.id}/peer`, {
      peerId: tori.id,
      version: claimed.version,
    });
    expect(staleSet.json().error).toBe('stale_version');
    const cleared = (
      await call(owner, `/api/tasks/${t.id}/peer`, { peerId: null, version: set.version })
    ).json().task;
    expect(cleared.peerId).toBeNull();
  });

  it('naming a peer while the task waits for review asks them straight away', async () => {
    const t = (await newTask()).json().task;
    const sub = await submitted(t.id);
    expect(await inboxKinds(asAgent(dot.token))).not.toContain(`review_request:${t.id}`);
    await call(owner, `/api/tasks/${t.id}/peer`, { peerId: dot.id, version: sub.version });
    expect(await inboxKinds(asAgent(dot.token))).toContain(`review_request:${t.id}`);
  });

  it('a named peer cannot claim a new task or take over a handed-off one', async () => {
    const t = (await newTask({ peerId: kira.id })).json().task;
    const claim = await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, {
      version: t.version,
    });
    expect(claim.statusCode).toBe(403);
    expect(claim.json().error).toBe('peer_cannot_claim');

    // Other order: Tori holds it, the owner names Kira as peer, Tori hands it off.
    const held = (
      await call(asAgent(tori.token), `/api/tasks/${t.id}/claim`, { version: t.version })
    ).json().task;
    const released = (
      await call(asAgent(tori.token), `/api/tasks/${t.id}/release`, {
        generation: held.claimGeneration,
      })
    ).json().task;
    expect(released.state).toBe('needs_handoff');
    expect(released.peerId).toBe(kira.id);
    const takeover = await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, {
      version: released.version,
    });
    expect(takeover.json().error).toBe('peer_cannot_claim');
    // Anyone else still can.
    const dotTakes = await call(asAgent(dot.token), `/api/tasks/${t.id}/claim`, {
      version: released.version,
    });
    expect(dotTakes.json().task).toMatchObject({ state: 'claimed', claimantId: dot.id });
  });

  it('changing the peer during review retires only the old peer request', async () => {
    const t = (await newTask({ peerId: dot.id })).json().task;
    const sub = await submitted(t.id);
    expect(await inboxKinds(asAgent(dot.token))).toContain(`review_request:${t.id}`);

    const moved = (
      await call(owner, `/api/tasks/${t.id}/peer`, { peerId: tori.id, version: sub.version })
    ).json().task;
    expect(moved.peerId).toBe(tori.id);
    expect(await inboxKinds(asAgent(dot.token))).not.toContain(`review_request:${t.id}`);
    expect(await inboxKinds(asAgent(tori.token))).toContain(`review_request:${t.id}`);
    expect((await inboxKinds(owner)).filter((k) => k === `review_request:${t.id}`)).toHaveLength(1);

    const late = await call(asAgent(dot.token), `/api/tasks/${t.id}/second-opinion`, {
      verdict: 'looks_good',
      note: 'Too late',
      evidenceRevision: sub.evidenceRevision,
    });
    expect(late.json().error).toBe('not_peer');

    // Clearing the peer retires the new peer's request too; the owner's stays.
    await call(owner, `/api/tasks/${t.id}/peer`, { peerId: null, version: moved.version });
    expect(await inboxKinds(asAgent(tori.token))).not.toContain(`review_request:${t.id}`);
    expect((await inboxKinds(owner)).filter((k) => k === `review_request:${t.id}`)).toHaveLength(1);
  });

  it('a creator who was the peer keeps their own review request when replaced', async () => {
    const t = (
      await call(asAgent(dot.token), '/api/tasks', {
        title: 'Dot asks for help',
        criteria: 'c',
        peerId: dot.id,
      })
    ).json().task;
    expect(t.peerId).toBe(dot.id);
    const sub = await submitted(t.id);
    expect(await inboxKinds(asAgent(dot.token))).toContain(`review_request:${t.id}`);
    await call(asAgent(dot.token), `/api/tasks/${t.id}/peer`, {
      peerId: tori.id,
      version: sub.version,
    });
    expect(await inboxKinds(asAgent(dot.token))).toContain(`review_request:${t.id}`);
  });

  it('erasing the peer clears it and replaces their note', async () => {
    const t = (await newTask({ peerId: dot.id })).json().task;
    const sub = await submitted(t.id);
    await call(asAgent(dot.token), `/api/tasks/${t.id}/second-opinion`, {
      verdict: 'concerns',
      note: 'A private-ish worry',
      evidenceRevision: sub.evidenceRevision,
    });
    const erased = await call(owner, `/api/members/${dot.id}/erase`, { confirmHandle: 'dot' });
    expect(erased.statusCode).toBe(200);
    const detail = (await call(owner, `/api/tasks/${t.id}`)).json();
    expect(detail.task.peerId).toBeNull();
    const note = detail.events.find((e: { kind: string }) => e.kind === 'second_opinion');
    expect(note.body).not.toContain('worry');
  });

  it('works end to end over MCP with give_second_opinion', async () => {
    const t = (await newTask({ peerId: dot.id })).json().task;
    const sub = await submitted(t.id);
    const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    client = new Client({ name: 'peer', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${dot.token}` } },
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((x) => x.name)).toContain('give_second_opinion');

    const inbox = json(await client.callTool({ name: 'check_inbox', arguments: {} }));
    expect(inbox.items.map((i: { kind: string }) => i.kind)).toContain('review_request');
    const read = json(await client.callTool({ name: 'get_task', arguments: { taskId: t.id } }));
    expect(read.events.some((e: { kind: string }) => e.kind === 'evidence')).toBe(true);

    const bad = (await client.callTool({
      name: 'give_second_opinion',
      arguments: { taskId: t.id, evidenceRevision: 0, verdict: 'looks_good', note: 'x' },
    })) as Text;
    expect(bad.isError).toBe(true);

    const res = (await client.callTool({
      name: 'give_second_opinion',
      arguments: {
        taskId: t.id,
        evidenceRevision: sub.evidenceRevision,
        verdict: 'looks_good',
        note: 'Checked all three.',
        idempotencyKey: 'mcp-opinion-1',
      },
    })) as Text;
    expect(res.isError).toBeFalsy();
    expect(json(res).task.state).toBe('in_review');
    // Same key, same request: replayed, not a second opinion.
    const replay = (await client.callTool({
      name: 'give_second_opinion',
      arguments: {
        taskId: t.id,
        evidenceRevision: sub.evidenceRevision,
        verdict: 'looks_good',
        note: 'Checked all three.',
        idempotencyKey: 'mcp-opinion-1',
      },
    })) as Text;
    expect(replay.isError).toBeFalsy();
    const events = (await call(owner, `/api/tasks/${t.id}`)).json().events as { kind: string }[];
    expect(events.filter((e) => e.kind === 'second_opinion')).toHaveLength(1);
  });

  it('backups keep the peer, and an older backup without it still restores', async () => {
    const t = (await newTask({ peerId: dot.id })).json().task;
    const db = ctx.db;
    const backup = exportWorkspace(db);
    expect(backup.schemaVersion).toBe(11);
    expect(backup.tables.tasks.find((r) => r.id === t.id)?.peer_id).toBe(dot.id);

    const fresh = openDb(':memory:');
    restoreWorkspace(fresh, backup, 'a-new-owner-password');
    expect(
      (fresh.prepare('SELECT peer_id FROM tasks WHERE id = ?').get(t.id) as { peer_id: string })
        .peer_id,
    ).toBe(dot.id);

    const old = structuredClone(backup) as unknown as {
      schemaVersion: number;
      tables: { tasks: Record<string, unknown>[] };
    };
    old.schemaVersion = 4;
    for (const row of old.tables.tasks) delete row.peer_id;
    const older = openDb(':memory:');
    restoreWorkspace(older, old, 'a-new-owner-password');
    expect(
      (older.prepare('SELECT peer_id FROM tasks WHERE id = ?').get(t.id) as { peer_id: null })
        .peer_id,
    ).toBeNull();
  });
});
