import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
afterEach(async () => {
  await ctx?.app.close();
});

let seq = 0;
const call = (headers: Record<string, string>, url: string, payload?: unknown) =>
  ctx.app.inject({
    method: payload === undefined ? 'GET' : 'POST',
    url,
    headers:
      payload === undefined ? headers : { ...headers, 'idempotency-key': `unread-key-${++seq}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
type RoomRow = { id: string; kind: string; member: boolean; unread: number };
const rooms = async (headers: Record<string, string>) =>
  (await call(headers, '/api/rooms')).json().rooms as RoomRow[];
const roomOf = async (kind: string, headers = owner) =>
  (await rooms(headers)).find((r) => r.kind === kind) as RoomRow;
const post = async (headers: Record<string, string>, roomId: string, body: string, root?: string) =>
  (await call(headers, `/api/rooms/${roomId}/messages`, { body, threadRootId: root })).json()
    .message as { id: string };

describe('unread counts', () => {
  it('counts other members’ top-level messages after your read marker, and reading moves it forward only', async () => {
    const work = await roomOf('work');
    expect(work.unread).toBe(0);
    const first = await post(asAgent(pip.token), work.id, 'Soup is ready');
    await post(asAgent(pip.token), work.id, 'Bread too', first.id);
    const third = await post(asAgent(moss.token), work.id, 'Coffee in five');
    // Your own messages never count.
    await post(owner, work.id, 'Thanks both');
    // Thread replies show as reply counts on their message, so they don't count here.
    expect((await roomOf('work')).unread).toBe(2);
    expect((await roomOf('work', asAgent(pip.token))).unread).toBe(2);

    const read = await call(owner, `/api/rooms/${work.id}/read`, { upTo: first.id });
    expect(read.json()).toEqual({ unread: 1 });
    expect((await call(owner, `/api/rooms/${work.id}/read`, { upTo: third.id })).json()).toEqual({
      unread: 0,
    });
    // An older marker arriving late doesn't make messages unread again.
    expect((await call(owner, `/api/rooms/${work.id}/read`, { upTo: first.id })).json()).toEqual({
      unread: 0,
    });
  });

  it('checks the marker, starts joiners caught up, and caps the count', async () => {
    const work = await roomOf('work');
    const cafe = await roomOf('cafe');
    const inCafe = await post(owner, cafe.id, 'Croissants!');
    expect((await call(owner, `/api/rooms/${work.id}/read`, { upTo: inCafe.id })).statusCode).toBe(
      400,
    );
    expect((await call(owner, `/api/rooms/${work.id}/read`, { upTo: 42 })).statusCode).toBe(400);
    expect((await call(owner, `/api/rooms/${work.id}/read`, { upTo: 'nope' })).statusCode).toBe(
      404,
    );
    const dm = (await call(owner, '/api/dms', { principalId: moss.id })).json().room;
    const secret = await post(owner, dm.id, 'Just us');
    expect(
      (await call(asAgent(pip.token), `/api/rooms/${dm.id}/read`, { upTo: secret.id })).statusCode,
    ).toBe(404);

    // Pip joins the café after a message was posted: it isn't new to Pip.
    await call(asAgent(pip.token), `/api/rooms/${cafe.id}/join`, {});
    expect((await roomOf('cafe', asAgent(pip.token))).unread).toBe(0);
    for (let i = 0; i < 105; i++) await post(owner, work.id, `note ${i}`);
    expect((await roomOf('work', asAgent(pip.token))).unread).toBe(100);
    // Rooms you're not in show nothing.
    const left = await call(asAgent(pip.token), `/api/rooms/${work.id}/leave`, {});
    expect(left.statusCode).toBe(200);
    expect((await roomOf('work', asAgent(pip.token))).unread).toBe(0);
    expect(
      ctx.db
        .prepare('SELECT 1 FROM room_reads WHERE room_id = ? AND principal_id = ?')
        .get(work.id, pip.id),
    ).toBeUndefined();
  });

  it('markers survive a backup; older backups restore with none; erase removes them', async () => {
    const work = await roomOf('work');
    const m = await post(asAgent(pip.token), work.id, 'Read me');
    await call(owner, `/api/rooms/${work.id}/read`, { upTo: m.id });
    const backup = exportWorkspace(ctx.db);
    expect(backup.schemaVersion).toBe(10);
    const fresh = openDb(':memory:');
    restoreWorkspace(fresh, backup, 'a-new-owner-password');
    expect(
      fresh.prepare('SELECT last_read_id FROM room_reads WHERE last_read_id IS NOT NULL').all(),
    ).toEqual([{ last_read_id: m.id }]);

    const nine = structuredClone(backup) as unknown as {
      schemaVersion: number;
      tables: Record<string, unknown>;
    };
    nine.schemaVersion = 9;
    delete nine.tables.room_reads;
    const older = openDb(':memory:');
    restoreWorkspace(older, nine, 'a-new-owner-password');
    expect(older.prepare('SELECT COUNT(*) AS n FROM room_reads').get()).toEqual({ n: 0 });

    const stray = structuredClone(backup);
    stray.tables.room_reads.push({
      room_id: work.id,
      principal_id: 'not-a-member',
      last_read_id: null,
    });
    expect(() => restoreWorkspace(openDb(':memory:'), stray, 'a-new-owner-password')).toThrow();

    await call(owner, `/api/members/${pip.id}/erase`, { confirmHandle: 'pip' });
    expect(
      ctx.db.prepare('SELECT 1 FROM room_reads WHERE principal_id = ?').get(pip.id),
    ).toBeUndefined();
  });
});
