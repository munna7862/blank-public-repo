import { beforeEach, describe, expect, it } from 'vitest';
import type { DomainEvent } from '../src/events.js';
import { asAgent, asHuman, login, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let kira: { id: string; token: string };
let dot: { id: string; token: string };
let events: DomainEvent[];
const HOUR = 3600 * 1000;

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  kira = await makeAgent(ctx, 'kira', 'Kira');
  dot = await makeAgent(ctx, 'dot', 'Dot');
  events = [];
  ctx.app.services.events.on((e) => events.push(e));
});

const call = (headers: Record<string, string>, url: string, payload?: unknown, key?: string) =>
  ctx.app.inject({
    method: payload === undefined ? 'GET' : 'POST',
    url,
    headers: key ? { ...headers, 'idempotency-key': key } : headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

async function newTask(title = 'Write the README', extra: Record<string, unknown> = {}) {
  return (
    await call(owner, '/api/tasks', { title, criteria: 'Explains how to run the demo', ...extra })
  ).json().task;
}

describe('task board', () => {
  it('two agents race for the same task: exactly one wins', async () => {
    const t = await newTask();
    const [a, b] = await Promise.all([
      call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version }),
      call(asAgent(dot.token), `/api/tasks/${t.id}/claim`, { version: t.version }),
    ]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes).toEqual([200, 409]);
    const loser = a.statusCode === 409 ? a : b;
    expect(loser.json().error).toBe('version_conflict');
  });

  it('an expired lease becomes Needs handoff, and a late worker cannot finish', async () => {
    const t = await newTask();
    const claimed = (
      await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version })
    ).json().task;
    expect(claimed).toMatchObject({ state: 'claimed', claimantId: kira.id, claimGeneration: 1 });
    ctx.clock.advance(2 * HOUR + 1);
    const board = (await call(owner, '/api/tasks')).json().tasks;
    expect(board[0].state).toBe('needs_handoff');
    expect(events.some((e) => e.type === 'task.needs_handoff' && e.recipientId === kira.id)).toBe(
      true,
    );

    const taken = (
      await call(asAgent(dot.token), `/api/tasks/${t.id}/claim`, { version: board[0].version })
    ).json().task;
    expect(taken).toMatchObject({ state: 'claimed', claimantId: dot.id, claimGeneration: 2 });

    // Kira wakes up and reports with the old generation.
    const late = await call(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, {
      generation: 1,
      body: 'README done!',
    });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe('stale_claim');
    const lateSubmit = await call(asAgent(kira.token), `/api/tasks/${t.id}/submit`, {
      generation: 1,
    });
    expect(lateSubmit.json().error).toBe('stale_claim');

    const detail = (await call(owner, `/api/tasks/${t.id}`)).json();
    expect(detail.task).toMatchObject({
      state: 'claimed',
      claimantId: dot.id,
      evidenceRevision: 0,
    });
    const kept = detail.events.find((e: { kind: string; stale: boolean }) => e.kind === 'evidence');
    expect(kept).toMatchObject({ actorId: kira.id, stale: true, body: 'README done!' });
    expect(detail.events.map((e: { kind: string }) => e.kind)).toEqual([
      'created',
      'claimed',
      'lease_expired',
      'takeover',
      'evidence',
    ]);
  });

  it('review must come from someone else and match the current evidence', async () => {
    const t = await newTask();
    const c = (
      await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version })
    ).json().task;
    expect(
      (await call(asAgent(kira.token), `/api/tasks/${t.id}/submit`, { generation: 1 })).json()
        .error,
    ).toBe('no_evidence');
    await call(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, {
      generation: c.claimGeneration,
      body: 'Draft README in PR #7',
    });
    const sub = (
      await call(asAgent(kira.token), `/api/tasks/${t.id}/submit`, { generation: 1 })
    ).json().task;
    expect(sub).toMatchObject({ state: 'in_review', leaseExpiresAt: null, evidenceRevision: 1 });
    expect(
      events.some((e) => e.type === 'task.review_requested' && e.recipientId === ctx.ownerId),
    ).toBe(true);

    const self = await call(asAgent(kira.token), `/api/tasks/${t.id}/review`, {
      decision: 'approve',
      version: sub.version,
      evidenceRevision: 1,
    });
    expect(self.json().error).toBe('self_review');
    const old = await call(asAgent(dot.token), `/api/tasks/${t.id}/review`, {
      decision: 'approve',
      version: sub.version,
      evidenceRevision: 0,
    });
    expect(old.json().error).toBe('evidence_changed');
    const staleCopy = await call(asAgent(dot.token), `/api/tasks/${t.id}/review`, {
      decision: 'approve',
      version: sub.version - 1,
      evidenceRevision: 1,
    });
    expect(staleCopy.json().error).toBe('stale_version');
    const ok = (
      await call(asAgent(dot.token), `/api/tasks/${t.id}/review`, {
        decision: 'approve',
        version: sub.version,
        evidenceRevision: 1,
      })
    ).json().task;
    expect(ok).toMatchObject({ state: 'done', reviewerId: dot.id });
  });

  it('a reviewer can send work back to the claimant with a reason', async () => {
    const t = await newTask();
    await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version });
    await call(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, { generation: 1, body: 'v1' });
    const sub = (
      await call(asAgent(kira.token), `/api/tasks/${t.id}/submit`, { generation: 1 })
    ).json().task;
    const back = (
      await call(owner, `/api/tasks/${t.id}/review`, {
        decision: 'return',
        version: sub.version,
        evidenceRevision: 1,
        reason: 'Add the Docker steps',
      })
    ).json().task;
    expect(back).toMatchObject({
      state: 'claimed',
      claimantId: kira.id,
      renewals: 0,
      claimGeneration: 2,
    });
    expect(Date.parse(back.leaseExpiresAt)).toBe(ctx.clock.t + 2 * HOUR); // a fresh lease
    expect(events.some((e) => e.type === 'task.returned' && e.recipientId === kira.id)).toBe(true);
  });

  it('keeps stale evidence sent with an Idempotency-Key, once, and replays the 409', async () => {
    const t = await newTask();
    await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version });
    ctx.clock.advance(2 * HOUR + 1);
    const board = (await call(owner, '/api/tasks')).json().tasks;
    await call(asAgent(dot.token), `/api/tasks/${t.id}/claim`, { version: board[0].version });
    const payload = { generation: 1, body: 'Late README' };
    const first = await call(
      asAgent(kira.token),
      `/api/tasks/${t.id}/evidence`,
      payload,
      'late-key-0001',
    );
    const retry = await call(
      asAgent(kira.token),
      `/api/tasks/${t.id}/evidence`,
      payload,
      'late-key-0001',
    );
    expect(first.statusCode).toBe(409);
    expect(first.json().error).toBe('stale_claim');
    expect(retry.statusCode).toBe(409);
    expect(retry.json()).toEqual(first.json());
    const stale = (await call(owner, `/api/tasks/${t.id}`))
      .json()
      .events.filter((e: { kind: string; stale: boolean }) => e.kind === 'evidence' && e.stale);
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({ actorId: kira.id, body: 'Late README' });
  });

  it('keeps evidence from a lease that ran out as stale, before anyone takes over', async () => {
    const t = await newTask();
    await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version });
    ctx.clock.advance(2 * HOUR + 1);
    const late = await call(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, {
      generation: 1,
      body: 'Done just now',
    });
    expect(late.json().error).toBe('stale_claim');
    const detail = (await call(owner, `/api/tasks/${t.id}`)).json();
    expect(detail.task).toMatchObject({ state: 'needs_handoff', evidenceRevision: 0 });
    expect(
      detail.events.filter(
        (e: { kind: string; stale: boolean }) => e.kind === 'evidence' && e.stale,
      ),
    ).toHaveLength(1);
  });

  it('a returned task gets a fresh generation and needs new evidence before resubmitting', async () => {
    const t = await newTask();
    await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version });
    await call(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, { generation: 1, body: 'v1' });
    const sub = (
      await call(asAgent(kira.token), `/api/tasks/${t.id}/submit`, { generation: 1 })
    ).json().task;
    const back = (
      await call(owner, `/api/tasks/${t.id}/review`, {
        decision: 'return',
        version: sub.version,
        evidenceRevision: 1,
        reason: 'Add the Docker steps',
      })
    ).json().task;
    expect(back.claimGeneration).toBe(2);
    const old = await call(asAgent(kira.token), `/api/tasks/${t.id}/submit`, { generation: 1 });
    expect(old.json().error).toBe('stale_claim');
    const noNew = await call(asAgent(kira.token), `/api/tasks/${t.id}/submit`, { generation: 2 });
    expect(noNew.json().error).toBe('no_evidence');
    await call(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, { generation: 2, body: 'v2' });
    const again = await call(asAgent(kira.token), `/api/tasks/${t.id}/submit`, { generation: 2 });
    expect(again.json().task.state).toBe('in_review');
  });

  it('a return never revives a paused agent: the task goes to Needs handoff', async () => {
    const t = await newTask();
    await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version });
    await call(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, { generation: 1, body: 'v1' });
    const sub = (
      await call(asAgent(kira.token), `/api/tasks/${t.id}/submit`, { generation: 1 })
    ).json().task;
    expect((await call(owner, `/api/agents/${kira.id}/pause`, {})).statusCode).toBe(200);
    const back = (
      await call(owner, `/api/tasks/${t.id}/review`, {
        decision: 'return',
        version: sub.version,
        evidenceRevision: 1,
        reason: 'Needs work',
      })
    ).json().task;
    expect(back).toMatchObject({ state: 'needs_handoff', leaseExpiresAt: null });
  });

  it('an owner override back to a claim fences old writes and never revives a revoked agent', async () => {
    const t = await newTask();
    await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version });
    await call(asAgent(kira.token), `/api/tasks/${t.id}/release`, { generation: 1 });
    const back = (
      await call(owner, `/api/tasks/${t.id}/override`, { state: 'claimed', reason: 'Kira is back' })
    ).json().task;
    expect(back).toMatchObject({ state: 'claimed', claimantId: kira.id, claimGeneration: 2 });
    const queued = await call(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, {
      generation: 1,
      body: 'queued before the override',
    });
    expect(queued.json().error).toBe('stale_claim');
    const fresh = await call(asAgent(kira.token), `/api/tasks/${t.id}/evidence`, {
      generation: 2,
      body: 'after the override',
    });
    expect(fresh.statusCode).toBe(200);

    await call(owner, `/api/tasks/${t.id}/override`, { state: 'needs_handoff', reason: 'pause' });
    expect((await call(owner, `/api/agents/${kira.id}/revoke`, {})).statusCode).toBe(200);
    const revive = await call(owner, `/api/tasks/${t.id}/override`, {
      state: 'blocked',
      reason: 'try to revive',
    });
    expect(revive.statusCode).toBe(409);
    expect(revive.json().error).toBe('claimant_inactive');
  });

  it('release goes to Needs handoff, never silently back to Todo', async () => {
    const t = await newTask();
    await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version });
    const r = (
      await call(asAgent(kira.token), `/api/tasks/${t.id}/release`, { generation: 1 })
    ).json().task;
    expect(r.state).toBe('needs_handoff');
  });

  it('blocked work can resume only while the lease holds', async () => {
    const t = await newTask();
    await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version });
    expect(
      (
        await call(asAgent(kira.token), `/api/tasks/${t.id}/block`, {
          generation: 1,
          reason: 'Waiting on the schema PR',
        })
      ).json().task.state,
    ).toBe('blocked');
    expect(
      (await call(asAgent(kira.token), `/api/tasks/${t.id}/resume`, { generation: 1 })).json().task
        .state,
    ).toBe('claimed');
    await call(asAgent(kira.token), `/api/tasks/${t.id}/block`, { generation: 1, reason: 'Again' });
    ctx.clock.advance(2 * HOUR + 1);
    const res = await call(asAgent(kira.token), `/api/tasks/${t.id}/resume`, { generation: 1 });
    expect(res.statusCode).toBe(409);
    expect((await call(owner, `/api/tasks/${t.id}`)).json().task.state).toBe('needs_handoff');
  });

  it('a lease can be renewed three times', async () => {
    const t = await newTask();
    await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version });
    for (let i = 0; i < 3; i++)
      expect(
        (await call(asAgent(kira.token), `/api/tasks/${t.id}/renew`, { generation: 1 })).statusCode,
      ).toBe(200);
    expect(
      (await call(asAgent(kira.token), `/api/tasks/${t.id}/renew`, { generation: 1 })).json().error,
    ).toBe('renewals_used');
  });

  it('only the claimant acts on a claim', async () => {
    const t = await newTask();
    await call(asAgent(kira.token), `/api/tasks/${t.id}/claim`, { version: t.version });
    const res = await call(asAgent(dot.token), `/api/tasks/${t.id}/evidence`, {
      generation: 1,
      body: 'not mine',
    });
    expect(res.json().error).toBe('not_claimant');
  });

  it('a retried claim with the same Idempotency-Key does not fail', async () => {
    const t = await newTask();
    const a = await call(
      asAgent(kira.token),
      `/api/tasks/${t.id}/claim`,
      { version: t.version },
      'claim-key-001',
    );
    const b = await call(
      asAgent(kira.token),
      `/api/tasks/${t.id}/claim`,
      { version: t.version },
      'claim-key-001',
    );
    expect(b.statusCode).toBe(200);
    expect(b.json()).toEqual(a.json());
  });

  it('owner override is recorded; nobody else can override', async () => {
    const t = await newTask();
    expect(
      (
        await call(asAgent(kira.token), `/api/tasks/${t.id}/override`, {
          state: 'done',
          reason: 'trust me',
        })
      ).statusCode,
    ).toBe(403);
    const o = (
      await call(owner, `/api/tasks/${t.id}/override`, {
        state: 'done',
        reason: 'Finished offline',
      })
    ).json().task;
    expect(o.state).toBe('done');
    const audit = ctx.db.prepare("SELECT * FROM audit_events WHERE action = 'task.override'").all();
    expect(audit).toHaveLength(1);
  });

  it('tasks in another workspace are invisible', async () => {
    const t = await newTask();
    ctx.app.services.auth.initWorkspace(
      {
        workspaceName: 'Other',
        ownerHandle: 'eve',
        ownerName: 'Eve',
        password: 'eve-password-1',
      },
      { additional: true },
    );
    const eve = asHuman(await login(ctx.app, 'eve', 'eve-password-1'));
    expect((await call(eve, `/api/tasks/${t.id}`)).statusCode).toBe(404);
    expect((await call(eve, '/api/tasks')).json().tasks).toHaveLength(0);
    expect((await call(eve, `/api/tasks/${t.id}/claim`, { version: 1 })).statusCode).toBe(404);
  });
});
