import { beforeEach, describe, expect, it } from 'vitest';
import { exportWorkspace, restoreWorkspace } from '../src/backup/service.js';
import { openDb } from '../src/db/index.js';
import { asAgent, asHuman, makeAgent, setup, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let owner: Record<string, string>;
let pip: { id: string; token: string };
let moss: { id: string; token: string };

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
      payload === undefined ? headers : { ...headers, 'idempotency-key': `due-key-${++seq}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

describe('due dates', () => {
  it('a task can be created with a due day, and it shows in the task and its history', async () => {
    const t = (await call(owner, '/api/tasks', { title: 'Menu', dueOn: '2026-12-21' })).json().task;
    expect(t.dueOn).toBe('2026-12-21');
    const none = (await call(owner, '/api/tasks', { title: 'Plain' })).json().task;
    expect(none.dueOn).toBeNull();
    const detail = (await call(asAgent(pip.token), `/api/tasks/${t.id}`)).json();
    expect(detail.task.dueOn).toBe('2026-12-21');
    expect(detail.events.find((e: { kind: string }) => e.kind === 'due_set').body).toBe(
      '2026-12-21',
    );
    const listed = (await call(asAgent(pip.token), '/api/tasks')).json().tasks;
    expect(listed.find((x: { id: string }) => x.id === t.id).dueOn).toBe('2026-12-21');
  });

  it('refuses dates that are not real calendar days', async () => {
    for (const bad of ['2026-02-30', '2026-13-01', '21-12-2026', 'friday', 20261221]) {
      const res = await call(owner, '/api/tasks', { title: 'Bad', dueOn: bad });
      expect(res.statusCode, String(bad)).toBe(400);
      expect(res.json().error).toBe('bad_due');
    }
    expect(
      (await call(owner, '/api/tasks', { title: 'Leap', dueOn: '2028-02-29' })).json().task.dueOn,
    ).toBe('2028-02-29');
  });

  it('the owner or the creator can move or clear it; others cannot; not once done', async () => {
    const byPip = (await call(asAgent(pip.token), '/api/tasks', { title: 'Pip made it' })).json()
      .task;
    const moved = (
      await call(asAgent(pip.token), `/api/tasks/${byPip.id}/due`, {
        dueOn: '2026-12-20',
        version: byPip.version,
      })
    ).json().task;
    expect(moved.dueOn).toBe('2026-12-20');
    // Leaving dueOn out is refused, and the date stays as it was.
    const omitted = await call(owner, `/api/tasks/${byPip.id}/due`, { version: moved.version });
    expect(omitted.json().error).toBe('bad_due');
    expect((await call(owner, `/api/tasks/${byPip.id}`)).json().task.dueOn).toBe('2026-12-20');
    const denied = await call(asAgent(moss.token), `/api/tasks/${byPip.id}/due`, {
      dueOn: '2026-12-22',
      version: moved.version,
    });
    expect(denied.json().error).toBe('not_allowed');
    const stale = await call(owner, `/api/tasks/${byPip.id}/due`, {
      dueOn: '2026-12-22',
      version: byPip.version,
    });
    expect(stale.json().error).toBe('stale_version');
    const cleared = (
      await call(owner, `/api/tasks/${byPip.id}/due`, { dueOn: null, version: moved.version })
    ).json().task;
    expect(cleared.dueOn).toBeNull();
    const kinds = (await call(owner, `/api/tasks/${byPip.id}`))
      .json()
      .events.map((e: { kind: string }) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['due_set', 'due_cleared']));

    const quick = (
      await call(owner, '/api/tasks', {
        title: 'Quick',
        reviewRequired: false,
        dueOn: '2026-12-18',
      })
    ).json().task;
    const c = (
      await call(asAgent(moss.token), `/api/tasks/${quick.id}/claim`, {
        version: quick.version,
      })
    ).json().task;
    await call(asAgent(moss.token), `/api/tasks/${quick.id}/evidence`, {
      generation: c.claimGeneration,
      body: 'Done',
    });
    const done = (
      await call(asAgent(moss.token), `/api/tasks/${quick.id}/submit`, {
        generation: c.claimGeneration,
      })
    ).json().task;
    expect(done.state).toBe('done');
    const late = await call(owner, `/api/tasks/${quick.id}/due`, {
      dueOn: '2026-12-30',
      version: done.version,
    });
    expect(late.json().error).toBe('bad_state');
  });

  it('backups keep the due day, and schema 4 and 5 files still restore', async () => {
    const t = (await call(owner, '/api/tasks', { title: 'Keep', dueOn: '2026-12-24' })).json().task;
    const backup = exportWorkspace(ctx.db);
    expect(backup.schemaVersion).toBe(10);
    const fresh = openDb(':memory:');
    restoreWorkspace(fresh, backup, 'a-new-owner-password');
    expect(
      (fresh.prepare('SELECT due_on FROM tasks WHERE id = ?').get(t.id) as { due_on: string })
        .due_on,
    ).toBe('2026-12-24');

    for (const version of [4, 5]) {
      const old = structuredClone(backup) as unknown as {
        schemaVersion: number;
        tables: { tasks: Record<string, unknown>[] };
      };
      old.schemaVersion = version;
      for (const row of old.tables.tasks) {
        delete row.due_on;
        if (version === 4) delete row.peer_id;
      }
      const db = openDb(':memory:');
      restoreWorkspace(db, old, 'a-new-owner-password');
      expect(
        (db.prepare('SELECT due_on FROM tasks WHERE id = ?').get(t.id) as { due_on: null }).due_on,
        `schema ${version}`,
      ).toBeNull();
    }
  });
});
