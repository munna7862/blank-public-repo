import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { approvalRoutes } from '../src/approvals/routes.js';
import { type ApprovalEvent, ApprovalService } from '../src/approvals/service.js';
import { hashPassword } from '../src/auth/crypto.js';
import { type Db, openDb } from '../src/db/index.js';
import { newId } from '../src/domain/ids.js';

describe('approval records', () => {
  let db: Db;
  let app: FastifyInstance;
  let ownerHeaders: Record<string, string>;
  let agentHeaders: Record<string, string>;
  let otherHeaders: Record<string, string>;
  let foreignHeaders: Record<string, string>;
  let time: number;
  let events: ApprovalEvent[];
  let service: ApprovalService;
  let requestorId: string;
  let ownerId: string;
  let taskId: string;
  const password = 'synthetic-test-password';
  const makePayload = () => ({
    action: 'Review a synthetic artifact',
    scope: 'Only fixture A',
    params: { artifact: 'fixture-a', count: 1 },
    expiresAt: new Date(time + 60_000).toISOString(),
    taskId,
  });
  beforeEach(async () => {
    db = openDb(':memory:');
    time = Date.parse('2026-12-19T10:00:00.000Z');
    const now = () => new Date(time);
    events = [];
    app = await buildApp({ db, now });
    const auth = app.services.auth;
    const workspace = auth.initWorkspace({
      workspaceName: 'Synthetic crew',
      ownerHandle: 'alpha',
      ownerName: 'Alpha',
      password,
    });
    ownerId = workspace.ownerId;
    const ownerSession = auth.login('alpha', password).sessionId;
    const owner = auth.actorFromSession(ownerSession);
    if (!owner) throw new Error('missing owner');
    const first = auth.createAgent(owner, { handle: 'agent-a', displayName: 'Agent A' });
    requestorId = first.id;
    const second = auth.createAgent(owner, { handle: 'agent-b', displayName: 'Agent B' });
    const pair = (id: string) =>
      auth.redeemPairingCode(auth.issuePairingCode(owner, id).code).token;
    ownerHeaders = { cookie: `cr_session=${ownerSession}`, 'x-commonroom': '1' };
    agentHeaders = { authorization: `Bearer ${pair(first.id)}` };
    otherHeaders = { authorization: `Bearer ${pair(second.id)}` };
    // The local demo allows one workspace; seed a second tenant directly to test
    // defense-in-depth against accidental cross-tenant exposure.
    const foreignWorkspace = newId();
    db.prepare('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)').run(
      foreignWorkspace,
      'Other crew',
      now().toISOString(),
    );
    db.prepare(
      "INSERT INTO principals (id, workspace_id, kind, handle, display_name, role, status, password_hash, created_at) VALUES (?, ?, 'human', 'other-human', 'Other Human', 'owner', 'active', ?, ?)",
    ).run(newId(), foreignWorkspace, hashPassword(password), now().toISOString());
    foreignHeaders = {
      cookie: `cr_session=${auth.login('other-human', password).sessionId}`,
      'x-commonroom': '1',
    };
    taskId = app.services.tasks.create(owner, {
      title: 'Synthetic task',
      criteria: 'Fixture only',
      reviewRequired: true,
    }).id;
    app.services.events.on((event) => {
      if (event.type === 'approval.requested' || event.type === 'approval.decided')
        events.push(event);
    });
    service = new ApprovalService(db, app.services.events, now);
    // Independently runnable while shared app wiring is landing on the adjacent PR.
    if (!app.hasRoute({ method: 'POST', url: '/api/approvals' })) {
      app.services.inbox.setApprovalExcerpt((actor, id) => service.excerpt(actor, id));
      approvalRoutes(app, db, service, now);
    }
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });
  async function create(payload = makePayload(), key = 'approval-create-a') {
    return app.inject({
      method: 'POST',
      url: '/api/approvals',
      headers: { ...agentHeaders, 'idempotency-key': key },
      payload,
    });
  }
  async function decide(
    id: string,
    headers = ownerHeaders,
    version: unknown = 1,
    decision = 'approved',
    key = 'decision-key-a',
  ) {
    return app.inject({
      method: 'POST',
      url: `/api/approvals/${id}/decide`,
      headers: { ...headers, 'idempotency-key': key },
      payload: { version, decision },
    });
  }
  it('creates an immutable scoped request, sends priority-event input, and records owner decision', async () => {
    const created = await create();
    expect(created.statusCode).toBe(201);
    const a = created.json().approval;
    expect(a).toMatchObject({
      ...makePayload(),
      requestedBy: requestorId,
      status: 'pending',
      version: 1,
      recordOnly: true,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'approval.requested',
      approvalId: a.id,
      recipientId: ownerId,
    });
    const answer = await decide(a.id);
    expect(answer.statusCode).toBe(200);
    expect(answer.json().approval).toMatchObject({
      action: a.action,
      params: a.params,
      scope: a.scope,
      version: 2,
      status: 'approved',
      decidedBy: ownerId,
      recordOnly: true,
    });
    expect(events[1]).toMatchObject({
      type: 'approval.decided',
      approvalId: a.id,
      recipientId: requestorId,
    });
    const audit = db
      .prepare(
        "SELECT action, target FROM audit_events WHERE action LIKE 'approval.%' ORDER BY rowid",
      )
      .all();
    expect(audit).toEqual([
      { action: 'approval.requested', target: a.id },
      { action: 'approval.decided', target: a.id },
    ]);
  });
  it('delivers approval events at priority one and filters pending summaries', async () => {
    const a = (await create()).json().approval;
    const ownerInbox = await app.inject({
      method: 'GET',
      url: '/api/inbox',
      headers: ownerHeaders,
    });
    expect(ownerInbox.json().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ resourceId: a.id, resourceType: 'approval', priority: 1 }),
      ]),
    );
    const owner = app.services.auth.actorFromSession(
      (ownerHeaders.cookie ?? '').slice('cr_session='.length),
    );
    const stranger = app.services.auth.actorFromToken(
      (otherHeaders.authorization ?? '').slice('Bearer '.length),
    );
    if (!owner || !stranger) throw new Error('missing actors');
    expect(service.pending(owner).approvals).toHaveLength(1);
    expect(service.pending(stranger).approvals).toHaveLength(0);
    await decide(a.id);
    expect(service.pending(owner).approvals).toHaveLength(0);
    const agentInbox = await app.inject({
      method: 'GET',
      url: '/api/inbox',
      headers: agentHeaders,
    });
    expect(agentInbox.json().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: a.id,
          resourceType: 'approval',
          priority: 1,
          safeExcerpt: expect.stringContaining('approved'),
        }),
      ]),
    );
  });
  it('limits approval visibility to owner and original requester and hides other workspaces', async () => {
    const a = (await create()).json().approval;
    for (const headers of [otherHeaders, foreignHeaders]) {
      expect(
        (await app.inject({ method: 'GET', url: `/api/approvals/${a.id}`, headers })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: 'GET', url: '/api/approvals', headers })).json().approvals,
      ).toEqual([]);
    }
    for (const headers of [ownerHeaders, agentHeaders]) {
      expect(
        (await app.inject({ method: 'GET', url: `/api/approvals/${a.id}`, headers })).statusCode,
      ).toBe(200);
      expect(
        (await app.inject({ method: 'GET', url: '/api/approvals', headers })).json().approvals,
      ).toHaveLength(1);
    }
    expect((await decide(a.id, foreignHeaders)).statusCode).toBe(404);
  });
  it('prevents agent decisions, missing version, stale version and concurrent second decisions', async () => {
    const a = (await create()).json().approval;
    expect((await decide(a.id, agentHeaders)).statusCode).toBe(403);
    expect((await decide(a.id, ownerHeaders, 2)).statusCode).toBe(409);
    expect((await decide(a.id, ownerHeaders, '1')).statusCode).toBe(400);
    const [first, second] = await Promise.all([
      decide(a.id, ownerHeaders, 1, 'approved', 'race-key-first'),
      decide(a.id, ownerHeaders, 1, 'declined', 'race-key-second'),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    expect(events).toHaveLength(2);
  });
  it('rejects approvals at expiry and exposes derived expired state without changing history', async () => {
    const a = (await create()).json().approval;
    time += 60_000;
    expect((await decide(a.id)).statusCode).toBe(409);
    const current = await app.inject({
      method: 'GET',
      url: `/api/approvals/${a.id}`,
      headers: agentHeaders,
    });
    expect(current.json().approval).toMatchObject({
      status: 'expired',
      version: 1,
      decision: null,
    });
    expect(events).toHaveLength(1);
  });
  it('deduplicates creation and decisions and rejects reuse with changed payload', async () => {
    const original = await create();
    const retry = await create();
    expect(retry.json()).toEqual(original.json());
    expect((await create({ ...makePayload(), scope: 'Changed scope' })).statusCode).toBe(409);
    const id = original.json().approval.id;
    const first = await decide(id);
    const second = await decide(id);
    expect(second.json()).toEqual(first.json());
    expect((await decide(id, ownerHeaders, 1, 'declined')).statusCode).toBe(409);
    expect(events).toHaveLength(2);
  });
  it('rejects malformed input, unowned task reference and unbounded expiry', async () => {
    for (const patch of [
      { params: [] },
      { params: { data: 'x'.repeat(4100) } },
      { action: ' ' },
      { scope: ' ' },
      { expiresAt: 'not a date' },
      { expiresAt: new Date(time + 8 * 86400000).toISOString() },
    ]) {
      expect(
        (await create({ ...makePayload(), ...patch } as ReturnType<typeof makePayload>)).statusCode,
      ).toBe(400);
    }
    expect((await create({ ...makePayload(), taskId: 'unknown' })).statusCode).toBe(404);
    expect(events).toHaveLength(0);
  });
  it('rolls back an approval and audit if delivery recording fails', async () => {
    const owner = app.services.auth.actorFromSession(
      (ownerHeaders.cookie ?? '').slice('cr_session='.length),
    );
    if (!owner) throw new Error('missing owner');
    const broken = new ApprovalService(
      db,
      {
        emit: () => {
          throw new Error('synthetic delivery error');
        },
      },
      () => new Date(time),
    );
    expect(() => broken.create(owner, makePayload())).toThrow('synthetic delivery error');
    expect(db.prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 });
    expect(
      db
        .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'approval.requested'")
        .get(),
    ).toEqual({ n: 0 });
  });
  it('enforces CSRF, missing idempotency header, paused and revoked access', async () => {
    const a = (await create()).json().approval;
    expect((await decide(a.id, { cookie: ownerHeaders.cookie ?? '' })).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/approvals',
          headers: agentHeaders,
          payload: makePayload(),
        })
      ).statusCode,
    ).toBe(400);
    const paused = await app.inject({
      method: 'POST',
      url: `/api/agents/${requestorId}/pause`,
      headers: ownerHeaders,
    });
    expect(paused.statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: `/api/approvals/${a.id}`, headers: agentHeaders }))
        .statusCode,
    ).toBe(403);
    const revoked = await app.inject({
      method: 'POST',
      url: `/api/agents/${requestorId}/revoke`,
      headers: ownerHeaders,
    });
    expect(revoked.statusCode).toBe(200);
    expect((await create()).statusCode).toBe(401);
  });
});
