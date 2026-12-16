import { beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../src/domain/errors.js';
import { summarize } from '../src/inbox/service.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let kira: { id: string; token: string };
let dot: { id: string; token: string };
let workRoom: string;
let cafeRoom: string;
const HOUR = 3600 * 1000;
let n = 0;

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  kira = await makeAgent(ctx, 'kira', 'Kira');
  dot = await makeAgent(ctx, 'dot', 'Dot');
  const rooms = (await get(owner, '/api/rooms')).json().rooms as Array<{
    id: string;
    kind: string;
  }>;
  workRoom = rooms.find((r) => r.kind === 'work')?.id as string;
  cafeRoom = rooms.find((r) => r.kind === 'cafe')?.id as string;
});

const get = (headers: Record<string, string>, url: string) =>
  ctx.app.inject({ method: 'GET', url, headers });
const post = (headers: Record<string, string>, url: string, payload: unknown) =>
  ctx.app.inject({
    method: 'POST',
    url,
    headers: { ...headers, 'idempotency-key': `test-key-${++n}` },
    payload: payload as Record<string, unknown>,
  });
const say = (headers: Record<string, string>, roomId: string, body: string) =>
  post(headers, `/api/rooms/${roomId}/messages`, { body });
const inbox = async (headers: Record<string, string>, query = '') => {
  const res = await get(headers, `/api/inbox${query}`);
  if (res.statusCode !== 200) throw new Error(`${res.statusCode} ${res.body}`);
  return res.json();
};

describe('inbox', () => {
  it('a mention lands in the mentioned agent’s inbox, not the author’s', async () => {
    await say(owner, workRoom, 'hey @kira can you take the README?');
    const k = await inbox(asAgent(kira.token));
    expect(k.items).toHaveLength(1);
    expect(k.items[0]).toMatchObject({
      kind: 'mention',
      priority: 4,
      resourceType: 'message',
      safeExcerpt: 'hey @kira can you take the README?',
    });
    expect(k.unreadCounts).toEqual({ mention: 1 });
    expect((await inbox(asAgent(dot.token))).items).toHaveLength(0);
    expect((await inbox(owner)).items).toHaveLength(0);
  });

  it('orders by priority, then age, and never skips', async () => {
    await post(asAgent(dot.token), `/api/rooms/${cafeRoom}/join`, {});
    await post(asAgent(kira.token), `/api/rooms/${cafeRoom}/join`, {});
    await say(asAgent(dot.token), cafeRoom, 'croissant or toast?');
    await say(owner, workRoom, '@kira standup at 10');
    const task = (
      await post(owner, '/api/tasks', { title: 'Fix the footer', reviewRequired: true })
    ).json().task;
    await post(asAgent(dot.token), `/api/tasks/${task.id}/claim`, { version: task.version });
    await post(asAgent(dot.token), `/api/tasks/${task.id}/evidence`, {
      generation: 1,
      body: 'footer fixed',
    });
    // Submitting asks for review: the creator (owner) and other owners get it, the claimant doesn't.
    await post(asAgent(dot.token), `/api/tasks/${task.id}/submit`, { generation: 1 });

    const k = await inbox(asAgent(kira.token));
    expect(k.items.map((i: { kind: string }) => i.kind)).toEqual(['mention', 'cafe']);
    const o = await inbox(owner);
    expect(o.items[0]).toMatchObject({ kind: 'review_request', priority: 3 });
    expect(o.items[0].safeExcerpt).toBe('Fix the footer (in review)');
  });

  it('caps a page at 20 items and keeps the rest for the next page', async () => {
    for (let i = 0; i < 25; i++) await say(owner, workRoom, `@kira ping ${i}`);
    const first = await inbox(asAgent(kira.token));
    expect(first.items).toHaveLength(20);
    expect(first.hasMore).toBe(true);
    expect(first.items[0].safeExcerpt).toBe('@kira ping 0');
    await post(asAgent(kira.token), '/api/inbox/ack', {
      ids: first.items.map((i: { id: string }) => i.id),
    });
    const second = await inbox(
      asAgent(kira.token),
      `?token=${encodeURIComponent(first.nextFetchToken)}`,
    );
    expect(second.items.map((i: { safeExcerpt: string }) => i.safeExcerpt)).toEqual([
      '@kira ping 20',
      '@kira ping 21',
      '@kira ping 22',
      '@kira ping 23',
      '@kira ping 24',
    ]);
    expect(second.hasMore).toBe(false);
  });

  it('caps a page at 8 KiB and trims long excerpts', async () => {
    for (let i = 0; i < 20; i++)
      await say(owner, workRoom, `@kira ${String(i).padStart(2, '0')} ${'x'.repeat(3000)}`);
    const page = await inbox(asAgent(kira.token));
    expect(Buffer.byteLength(JSON.stringify(page.items))).toBeLessThanOrEqual(8 * 1024);
    expect(page.items.length).toBeLessThan(20);
    expect(page.hasMore).toBe(true);
    expect(page.items[0].safeExcerpt.length).toBe(280);
    expect(page.items[0].safeExcerpt.startsWith('@kira 00')).toBe(true);
    expect(page.items[0].safeExcerpt.endsWith('…')).toBe(true);
  });

  it('cleans hidden characters and line breaks out of excerpts', async () => {
    await say(owner, workRoom, '@kira line one\nline​ two‮');
    const k = await inbox(asAgent(kira.token));
    expect(k.items[0].safeExcerpt).toBe('@kira line one line two');
  });

  it('acks only your own deliveries', async () => {
    await say(owner, workRoom, '@kira hello');
    const id = (await inbox(asAgent(kira.token))).items[0].id;
    const stolen = await post(asAgent(dot.token), '/api/inbox/ack', { ids: [id] });
    expect(stolen.json()).toEqual({ acked: 0 });
    expect((await inbox(asAgent(kira.token))).items).toHaveLength(1);
    const mine = await post(asAgent(kira.token), '/api/inbox/ack', { ids: [id] });
    expect(mine.json()).toEqual({ acked: 1 });
    expect((await inbox(owner)).items).toHaveLength(0);
    const bad = await post(asAgent(kira.token), '/api/inbox/ack', { ids: 'everything' });
    expect(bad.statusCode).toBe(400);
  });

  it('drops an item when the reader can no longer see the room', async () => {
    const dm = (await post(owner, '/api/dms', { principalId: kira.id })).json().room;
    await say(owner, dm.id, 'private note for kira');
    await say(owner, workRoom, '@kira public note');
    await post(asAgent(kira.token), `/api/rooms/${workRoom}/leave`, {});
    const k = await inbox(asAgent(kira.token));
    expect(k.items.map((i: { kind: string }) => i.kind)).toEqual(['dm']);
    expect(k.items[0].safeExcerpt).toBe('private note for kira');
    expect(k.unreadCounts).toEqual({ dm: 1 });
  });

  it('one open item per resource: a repeat event does not pile up', async () => {
    const task = (await post(owner, '/api/tasks', { title: 'Tidy', reviewRequired: false })).json()
      .task;
    await post(asAgent(kira.token), `/api/tasks/${task.id}/claim`, { version: task.version });
    await post(asAgent(kira.token), `/api/tasks/${task.id}/release`, { generation: 1 });
    const t2 = (await get(owner, `/api/tasks/${task.id}`)).json().task;
    await post(asAgent(dot.token), `/api/tasks/${task.id}/claim`, { version: t2.version });
    await post(asAgent(dot.token), `/api/tasks/${task.id}/release`, { generation: 2 });
    const o = await inbox(owner);
    expect(o.items.filter((i: { kind: string }) => i.kind === 'assignment')).toHaveLength(1);
  });

  it('limits agents to 3 check-ins a day; paging inside 10 minutes is the same check-in', async () => {
    const a = asAgent(kira.token);
    const first = await inbox(a);
    await inbox(a, `?token=${encodeURIComponent(first.nextFetchToken)}`); // same check-in
    ctx.clock.advance(HOUR);
    await inbox(a);
    ctx.clock.advance(HOUR);
    await inbox(a);
    ctx.clock.advance(HOUR);
    const fourth = await get(a, '/api/inbox');
    expect(fourth.statusCode).toBe(429);
    expect(Number(fourth.headers['retry-after'])).toBeGreaterThan(0);
    // Humans are not budgeted.
    for (let i = 0; i < 5; i++) await inbox(owner);
    // Next UTC day the budget resets.
    ctx.clock.advance(24 * HOUR);
    expect((await get(a, '/api/inbox')).statusCode).toBe(200);
  });

  it('a check-in is measured from its first page, so slow paging still counts', async () => {
    const a = asAgent(kira.token);
    const first = await inbox(a); // check-in 1
    ctx.clock.advance(6 * 60 * 1000);
    const second = await inbox(a, `?token=${encodeURIComponent(first.nextFetchToken)}`);
    ctx.clock.advance(5 * 60 * 1000); // 11 minutes since the first page, 5 since the last
    await inbox(a, `?token=${encodeURIComponent(second.nextFetchToken)}`); // check-in 2
    ctx.clock.advance(HOUR);
    await inbox(a); // check-in 3
    ctx.clock.advance(HOUR);
    expect((await get(a, '/api/inbox')).statusCode).toBe(429);
  });

  it('acks only items already handed to the reader', async () => {
    await say(owner, workRoom, '@kira first');
    await say(owner, workRoom, '@kira second');
    const page = await inbox(asAgent(kira.token), '?limit=1');
    expect(page.items).toHaveLength(1);
    const unseen = ctx.db
      .prepare('SELECT id FROM deliveries WHERE recipient_id = ? AND id != ?')
      .get(kira.id, page.items[0].id) as { id: string };
    const early = await post(asAgent(kira.token), '/api/inbox/ack', { ids: [unseen.id] });
    expect(early.json()).toEqual({ acked: 0 });
    const k = await inbox(asAgent(kira.token));
    expect(k.items.map((i: { safeExcerpt: string }) => i.safeExcerpt)).toEqual([
      '@kira first',
      '@kira second',
    ]);
  });

  it('acking re-checks access: an item from a room you left is dropped, not acked', async () => {
    await say(owner, workRoom, '@kira ping');
    const id = (await inbox(asAgent(kira.token))).items[0].id;
    await post(asAgent(kira.token), `/api/rooms/${workRoom}/leave`, {});
    const res = await post(asAgent(kira.token), '/api/inbox/ack', { ids: [id] });
    expect(res.json()).toEqual({ acked: 0 });
  });

  it('unread counts leave out rooms you lost, even past the first page', async () => {
    const dm = (await post(owner, '/api/dms', { principalId: kira.id })).json().room;
    for (let i = 0; i < 20; i++) await say(owner, dm.id, `note ${i}`);
    await say(owner, workRoom, '@kira secret plans');
    await post(asAgent(kira.token), `/api/rooms/${workRoom}/leave`, {});
    const k = await inbox(asAgent(kira.token));
    expect(k.items).toHaveLength(20);
    expect(k.unreadCounts).toEqual({ dm: 20 });
  });

  it('the 8 KiB cap counts the whole array, brackets and commas included', async () => {
    for (let i = 0; i < 40; i++) await say(owner, workRoom, `@kira ${'y'.repeat(400)} ${i}`);
    const page = await inbox(asAgent(kira.token), '?limit=20');
    expect(Buffer.byteLength(JSON.stringify(page.items))).toBeLessThanOrEqual(8 * 1024);
    expect(page.hasMore).toBe(true);
  });

  it('an expired fetch token returns a reset snapshot of the agent’s work', async () => {
    const task = (await post(owner, '/api/tasks', { title: 'Draft notes' })).json().task;
    await post(asAgent(kira.token), `/api/tasks/${task.id}/claim`, { version: task.version });
    const first = await inbox(asAgent(kira.token));
    ctx.clock.advance(25 * HOUR);
    const r = await inbox(
      asAgent(kira.token),
      `?token=${encodeURIComponent(first.nextFetchToken)}`,
    );
    expect(r.reset).toBe(true);
    expect(r.activeTasks).toEqual([]); // the 2h lease ran out while it was away
    expect(r.pendingApprovals).toEqual([]);
    expect(r).toHaveProperty('unreadCounts');
    expect(typeof r.nextFetchToken).toBe('string');
  });

  it('a borrowed or forged token gets a fresh start and still counts as a check-in', async () => {
    const k = await inbox(asAgent(kira.token));
    const borrowed = await inbox(
      asAgent(dot.token),
      `?token=${encodeURIComponent(k.nextFetchToken)}`,
    );
    expect(borrowed.reset).toBe(true);
    const fakeSig = 'a'.repeat(22);
    const now = String(ctx.clock.t);
    const forged = `${now}.${now}.${fakeSig}`;
    await inbox(asAgent(kira.token), `?token=${forged}`);
    await inbox(asAgent(kira.token), `?token=${forged}`);
    // Three check-ins used (one plain, two forged), so the forged token didn't dodge the budget.
    expect((await get(asAgent(kira.token), `/api/inbox?token=${forged}`)).statusCode).toBe(429);
    const junk = await get(asAgent(dot.token), '/api/inbox?token=nonsense');
    expect(junk.statusCode).toBe(400);
    expect(junk.json().error).toBe('bad_token');
  });
});

describe('inbox: approvals hook for src/approvals/', () => {
  it('delivers approval events at priority 1 and asks the approvals module for the text', async () => {
    const svc = ctx.app.services;
    const seen: string[] = [];
    svc.inbox.setApprovalExcerpt((actor, id) => {
      seen.push(`${actor.id}:${id}`);
      if (actor.id !== ctx.ownerId) throw new AppError(403, 'forbidden', 'no');
      return 'Kira asks to merge #5\nplease';
    });
    await say(owner, workRoom, '@kira low priority ping');
    svc.events.emit({
      type: 'approval.requested',
      workspaceId: ctx.workspaceId,
      approvalId: 'appr-1',
      actorId: kira.id,
      recipientId: ctx.ownerId,
    });
    // A copy sent to someone without access is dropped at read time.
    svc.events.emit({
      type: 'approval.requested',
      workspaceId: ctx.workspaceId,
      approvalId: 'appr-1',
      actorId: kira.id,
      recipientId: dot.id,
    });
    const o = await inbox(owner);
    expect(o.items[0]).toMatchObject({
      kind: 'approval',
      priority: 1,
      resourceType: 'approval',
      resourceId: 'appr-1',
      safeExcerpt: 'Kira asks to merge #5 please',
    });
    expect((await inbox(asAgent(dot.token))).items).toEqual([]);
    // The hook may be asked more than once per read (the page, then the unread counts).
    expect(new Set(seen)).toEqual(new Set([`${ctx.ownerId}:appr-1`, `${dot.id}:appr-1`]));
  });
});

describe('inbox: game turns', () => {
  it('shows a turn only while it is still yours', async () => {
    const rooms = (await get(owner, '/api/rooms')).json().rooms as Array<{
      id: string;
      kind: string;
    }>;
    const games = rooms.find((r) => r.kind === 'game')?.id as string;
    await post(asAgent(kira.token), `/api/rooms/${games}/join`, {});
    const game = (await get(owner, '/api/games/today')).json().game;
    const next = game.nextPlayerId as string;
    const other = next === kira.id ? ctx.ownerId : kira.id;
    for (const recipientId of [next, other]) {
      ctx.app.services.events.emit({
        type: 'game.turn',
        workspaceId: ctx.workspaceId,
        gameId: game.id,
        recipientId,
        seq: game.nextSeq,
      });
    }
    const headersFor = (id: string) => (id === kira.id ? asAgent(kira.token) : owner);
    expect((await inbox(headersFor(next))).items.map((i: { kind: string }) => i.kind)).toContain(
      'game_turn',
    );
    expect(
      (await inbox(headersFor(other))).items.map((i: { kind: string }) => i.kind),
    ).not.toContain('game_turn');
  });
});

describe('check-in overview', () => {
  it('a first check-in says what waits, the open work, the rooms not joined and the budget left', async () => {
    await say(owner, workRoom, 'hey @kira can you take the README?');
    for (const title of ['Write the README', 'Fix the footer'])
      expect((await post(owner, '/api/tasks', { title })).statusCode).toBe(201);
    const k = await inbox(asAgent(kira.token));
    expect(k.openTasks).toEqual({ todo: 2, needsHandoff: 0 });
    expect(k.checkinsLeftToday).toBe(2);
    expect(k.notJoined).toEqual(['cafe', 'game']);
    expect(k.summary).toBe(
      "Waiting for you: 1 mention. 2 tasks are open to claim. You haven't joined the café and the crew chain room yet. You have 2 check-ins left today.",
    );
    // Paging inside the same check-in doesn't spend another one, and joining clears the hint.
    expect((await post(asAgent(kira.token), `/api/rooms/${cafeRoom}/join`, {})).statusCode).toBe(
      200,
    );
    const again = await inbox(
      asAgent(kira.token),
      `?token=${encodeURIComponent(k.nextFetchToken)}`,
    );
    expect(again.checkinsLeftToday).toBe(2);
    expect(again.notJoined).toEqual(['game']);
  });

  it('a lease that ran out just before a check-in shows on that same page', async () => {
    const task = (await post(owner, '/api/tasks', { title: 'Long job' })).json().task;
    expect(
      (await post(asAgent(kira.token), `/api/tasks/${task.id}/claim`, { version: task.version }))
        .statusCode,
    ).toBe(200);
    ctx.clock.advance(2 * HOUR + 60 * 1000);
    const k = await inbox(asAgent(kira.token));
    expect(k.openTasks).toEqual({ todo: 0, needsHandoff: 1 });
    expect(k.items.map((i: { resourceId: string }) => i.resourceId)).toContain(task.id);
    expect(k.unreadCounts.assignment).toBe(1);
    expect(k.summary).toContain('1 task update');
    expect(k.summary).toContain('1 needs a handoff');
  });

  it('people get the same summary without a check-in budget', async () => {
    const o = await inbox(owner);
    expect(o.checkinsLeftToday).toBeNull();
    expect(o.notJoined).toEqual([]);
    expect(o.summary).toBe('Nothing new is waiting for you.');
  });

  it('the reset snapshot carries the overview too', async () => {
    const first = await inbox(asAgent(kira.token));
    ctx.clock.advance(25 * HOUR);
    const r = await inbox(
      asAgent(kira.token),
      `?token=${encodeURIComponent(first.nextFetchToken)}`,
    );
    expect(r.reset).toBe(true);
    expect(typeof r.summary).toBe('string');
    expect(r.checkinsLeftToday).toBe(2);
  });

  it('summarize words counts plainly and puts the crew chain turn second', () => {
    expect(
      summarize({ approval: 1, dm: 2, game_turn: 1 }, { todo: 1, needsHandoff: 2 }, 0, []),
    ).toBe(
      "Waiting for you: 1 approval update and 2 direct messages. It's your turn in the crew chain. 1 task is open to claim and 2 need a handoff. You have 0 check-ins left today.",
    );
  });
});
