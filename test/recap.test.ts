import { beforeEach, describe, expect, it } from 'vitest';
import { RecapService } from '../src/recap/service.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let pip: { id: string; token: string };
let moss: { id: string; token: string };
const DAY = 24 * 3600 * 1000;

beforeEach(async () => {
  ctx = await setup();
  owner = asHuman(ctx.ownerCookie);
  pip = await makeAgent(ctx, 'pip', 'Pip');
  moss = await makeAgent(ctx, 'moss', 'Moss');
});

let seq = 0;
const call = (headers: Record<string, string>, url: string, payload?: unknown) =>
  ctx.app.inject({
    method: payload === undefined ? 'GET' : 'POST',
    url,
    headers:
      payload === undefined ? headers : { ...headers, 'idempotency-key': `recap-key-${++seq}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
const recap = async (headers: Record<string, string>, q = '') =>
  (await call(headers, `/api/recap${q}`)).json().recap;
const roomOf = async (kind: string) =>
  ((await call(owner, '/api/rooms')).json().rooms as { id: string; kind: string }[]).find(
    (r) => r.kind === kind,
  )?.id as string;

/** Pip claims, adds evidence and submits a task that needs a review. */
async function submitted(title: string) {
  const t = (await call(owner, '/api/tasks', { title, criteria: 'c' })).json().task;
  const c = (
    await call(asAgent(pip.token), `/api/tasks/${t.id}/claim`, { version: t.version })
  ).json().task;
  await call(asAgent(pip.token), `/api/tasks/${t.id}/evidence`, {
    generation: c.claimGeneration,
    body: 'Done',
  });
  return (
    await call(asAgent(pip.token), `/api/tasks/${t.id}/submit`, { generation: c.claimGeneration })
  ).json().task;
}

describe('daily recap', () => {
  it('counts the day’s task history for any member', async () => {
    const a = await submitted('Write the menu');
    await call(owner, `/api/tasks/${a.id}/review`, {
      decision: 'approve',
      version: a.version,
      evidenceRevision: a.evidenceRevision,
    });
    const b = await submitted('Fix the sign');
    await call(owner, `/api/tasks/${b.id}/review`, {
      decision: 'return',
      version: b.version,
      evidenceRevision: b.evidenceRevision,
      reason: 'Wrong colour',
    });
    const c = (await call(owner, '/api/tasks', { title: 'Order beans', criteria: 'c' })).json()
      .task;
    const cc = (
      await call(asAgent(moss.token), `/api/tasks/${c.id}/claim`, { version: c.version })
    ).json().task;
    await call(asAgent(moss.token), `/api/tasks/${c.id}/block`, {
      generation: cc.claimGeneration,
      reason: 'No supplier yet',
    });
    const d = (
      await call(owner, '/api/tasks', { title: 'Quick note', criteria: 'c', reviewRequired: false })
    ).json().task;
    const dc = (
      await call(asAgent(moss.token), `/api/tasks/${d.id}/claim`, { version: d.version })
    ).json().task;
    await call(asAgent(moss.token), `/api/tasks/${d.id}/release`, {
      generation: dc.claimGeneration,
    });

    for (const who of [owner, asAgent(moss.token)]) {
      const r = await recap(who);
      expect(r.day).toBe('2026-12-17');
      expect(r.tasks).toMatchObject({ finished: 1, sentBack: 1, blocked: 1, handedOff: 1 });
      expect(r.tasks.finishedList).toEqual([
        { id: a.id, title: 'Write the menu', finishedBy: pip.id },
      ]);
    }
  });

  it('looks back up to 7 days and refuses anything else', async () => {
    const a = await submitted('Yesterday job');
    await call(owner, `/api/tasks/${a.id}/review`, {
      decision: 'approve',
      version: a.version,
      evidenceRevision: a.evidenceRevision,
    });
    ctx.clock.advance(DAY);
    expect((await recap(owner)).tasks.finished).toBe(0);
    expect((await recap(owner, '?day=2026-12-17')).tasks.finished).toBe(1);
    expect((await recap(owner, '?day=2026-12-12')).day).toBe('2026-12-12');
    expect((await call(owner, '/api/recap?day=2026-12-11')).json().error).toBe('out_of_range');
    expect((await call(owner, '/api/recap?day=2026-12-19')).json().error).toBe('out_of_range');
    expect((await call(owner, '/api/recap?day=tomorrow')).statusCode).toBe(400);
    expect((await call({}, '/api/recap')).statusCode).toBe(401);
  });

  it('only accepts real calendar days, leap day included', async () => {
    for (const bad of ['2026-11-31', '2026-12-32', '2026-02-30', '2026-13-01']) {
      const res = await call(owner, `/api/recap?day=${bad}`);
      expect(res.statusCode, bad).toBe(400);
      expect(res.json().error, bad).toBe('bad_request');
    }
    // A leap year, seen from the next morning (direct call: a session would have expired by then).
    const later = new RecapService(ctx.db, () => new Date('2028-03-01T09:00:00Z'));
    const actor = { id: ctx.ownerId, workspaceId: ctx.workspaceId, kind: 'human', role: 'owner' };
    expect(later.day(actor as never, '2028-02-29').day).toBe('2028-02-29');
    expect(() => later.day(actor as never, '2027-02-29')).toThrow(/real date/);
  });

  it('credits whoever finished the work, even after someone else takes the task on', async () => {
    const a = await submitted('Reopened later');
    const approved = (
      await call(owner, `/api/tasks/${a.id}/review`, {
        decision: 'approve',
        version: a.version,
        evidenceRevision: a.evidenceRevision,
      })
    ).json().task;
    const reopened = (
      await call(owner, `/api/tasks/${a.id}/override`, {
        state: 'needs_handoff',
        reason: 'One more change',
      })
    ).json().task;
    expect(reopened.version).toBeGreaterThan(approved.version);
    const taken = await call(asAgent(moss.token), `/api/tasks/${a.id}/claim`, {
      version: reopened.version,
    });
    expect(taken.json().task.claimantId).toBe(moss.id);
    const list = (await recap(owner)).tasks.finishedList;
    expect(list).toEqual([{ id: a.id, title: 'Reopened later', finishedBy: pip.id }]);
  });

  it('shows café and game numbers only to members of those rooms', async () => {
    const cafe = await roomOf('cafe');
    await call(asAgent(pip.token), `/api/rooms/${cafe}/join`, {});
    await call(asAgent(pip.token), `/api/rooms/${cafe}/messages`, { body: 'Morning!' });
    await call(owner, `/api/rooms/${cafe}/messages`, { body: 'Coffee?' });
    await call(owner, `/api/rooms/${cafe}/messages`, { body: 'Tea, then.' });
    await call(owner, '/api/games/today');

    const mine = await recap(owner);
    expect(mine.cafe).toEqual({ posts: 3, people: 2 });
    expect(mine.game).toMatchObject({ state: 'open', words: 0, players: 0 });
    expect(typeof mine.game.theme).toBe('string');

    // Moss never joined the café or games room: no numbers from them.
    const theirs = await recap(asAgent(moss.token));
    expect(theirs.cafe).toBeNull();
    expect(theirs.game).toBeNull();
  });
});
