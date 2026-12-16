import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { MAX_BACKUP_BYTES, readBackupFile, writeBackupFile } from '../src/backup/file.js';
import { exportWorkspace, restoreWorkspace, unlockRestoredMember } from '../src/backup/service.js';
import { openDb } from '../src/db/index.js';
import { asAgent, asHuman, login, makeAgent, OWNER_PASSWORD, setup } from './helpers.js';

const NEW_PASSWORD = 'fresh-synthetic-owner-123';

describe('offline backup', () => {
  it('CLI rejects invalid initialization with a friendly line and no stack trace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'commonroom-cli-test-'));
    try {
      const path = join(dir, 'test.db');
      const result = spawnSync(
        process.execPath,
        ['--import', 'tsx', 'src/cli.ts', 'init', '--name=Acceptance Owner'],
        {
          env: {
            ...process.env,
            COMMONROOM_DB: path,
            COMMONROOM_OWNER_PASSWORD: 'synthetic-test-password',
            COMMONROOM_MCP: '0',
          },
          encoding: 'utf8',
          timeout: 20000,
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/^CommonRoom: .*badge words.*\n$/);
      expect(result.stderr).not.toContain('at AuthService');
      const db = openDb(path);
      try {
        expect(db.prepare('SELECT COUNT(*) AS n FROM workspaces').get()).toEqual({ n: 0 });
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves messages, threads, membership, task history and approval records, but not old auth or in-flight claims', async () => {
    const ctx = await setup();
    const dst = openDb(':memory:');
    const owner = asHuman(ctx.ownerCookie);
    const agent = await makeAgent(ctx, 'pip', 'Pip');
    let seq = 0;
    const call = (
      url: string,
      payload: Record<string, unknown>,
      headers: Record<string, string> = owner,
    ) =>
      ctx.app.inject({
        method: 'POST',
        url,
        payload,
        headers: { ...headers, 'idempotency-key': `backup-test-${++seq}` },
      });
    expect(
      (
        await call(`/api/agents/${agent.id}/budget`, {
          checkinsPerDay: 7,
          postsPerHour: 40,
          cafePostsPerDay: 2,
          quietStart: '22:00',
          quietEnd: '06:00',
        })
      ).statusCode,
    ).toBe(200);
    const member = await call('/api/members', {
      handle: 'member',
      displayName: 'Member',
      password: 'old-member-password',
    });
    expect(member.statusCode).toBe(201);
    const work = (await ctx.app.inject({ method: 'GET', url: '/api/rooms', headers: owner }))
      .json()
      .rooms.find((r: { kind: string }) => r.kind === 'work');
    expect(
      (await call('/api/mutes', { targetType: 'principal', targetId: agent.id })).statusCode,
    ).toBe(201);
    expect((await call('/api/mutes', { targetType: 'room', targetId: work.id })).statusCode).toBe(
      201,
    );
    const message = (
      await call(`/api/rooms/${work.id}/messages`, { body: 'Synthetic private text' })
    ).json().message;
    expect(
      (await call(`/api/rooms/${work.id}/messages`, { body: 'A reply', threadRootId: message.id }))
        .statusCode,
    ).toBe(201);
    const task = (
      await call('/api/tasks', { title: 'Test backup', criteria: 'Restore cleanly' })
    ).json().task;
    expect(
      (await call(`/api/tasks/${task.id}/claim`, { version: task.version }, asAgent(agent.token)))
        .statusCode,
    ).toBe(200);
    const approval = (
      await call(
        '/api/approvals',
        {
          action: 'Synthetic decision',
          scope: 'Records only',
          taskId: task.id,
          expiresAt: new Date(ctx.clock.t + 3600_000).toISOString(),
        },
        asAgent(agent.token),
      )
    ).json().approval;
    expect(
      (
        await call(`/api/approvals/${approval.id}/decide`, {
          version: approval.version,
          decision: 'approved',
        })
      ).statusCode,
    ).toBe(200);
    const code = (await call(`/api/agents/${agent.id}/pairing-code`, {})).json().code;
    const backup = exportWorkspace(ctx.db);
    const serialized = JSON.stringify(backup);
    for (const secret of [
      agent.token,
      code,
      ctx.ownerCookie,
      OWNER_PASSWORD,
      'old-member-password',
      'password_hash',
      'token_hash',
      'code_hash',
      'response_json',
    ])
      expect(serialized).not.toContain(secret);
    expect(Object.keys(backup.tables)).not.toContain('sessions');
    expect(restoreWorkspace(dst, JSON.parse(serialized), NEW_PASSWORD)).toEqual({
      ownerHandle: 'munna',
    });
    const app = await buildApp({ db: dst, now: ctx.clock.now });
    try {
      expect(
        dst.prepare('SELECT target_type,target_id FROM mutes ORDER BY target_type').all(),
      ).toEqual([
        { target_type: 'principal', target_id: agent.id },
        { target_type: 'room', target_id: work.id },
      ]);
      expect(
        dst
          .prepare(
            'SELECT checkins_per_day,posts_per_hour,cafe_posts_per_day,quiet_start,quiet_end FROM budgets WHERE principal_id=?',
          )
          .get(agent.id),
      ).toEqual({
        checkins_per_day: 7,
        posts_per_hour: 40,
        cafe_posts_per_day: 2,
        quiet_start: '22:00',
        quiet_end: '06:00',
      });
      expect(dst.prepare('SELECT body FROM messages ORDER BY body').all()).toEqual([
        { body: 'A reply' },
        { body: 'Synthetic private text' },
      ]);
      expect(dst.prepare('SELECT decision FROM approvals WHERE id=?').get(approval.id)).toEqual({
        decision: 'approved',
      });
      expect(
        dst
          .prepare('SELECT state,claim_generation,lease_expires_at FROM tasks WHERE id=?')
          .get(task.id),
      ).toEqual({ state: 'needs_handoff', claim_generation: 2, lease_expires_at: null });
      expect(
        dst.prepare("SELECT kind FROM task_events WHERE task_id=? AND kind='restore'").get(task.id),
      ).toEqual({ kind: 'restore' });
      for (const table of [
        'sessions',
        'agent_credentials',
        'pairing_codes',
        'idempotency_receipts',
        'deliveries',
        'checkins',
      ])
        expect(dst.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
      expect(
        (await app.inject({ method: 'GET', url: '/api/rooms', headers: owner })).statusCode,
      ).toBe(401);
      expect(
        (await app.inject({ method: 'GET', url: '/api/rooms', headers: asAgent(agent.token) }))
          .statusCode,
      ).toBe(401);
      expect(
        (await app.inject({ method: 'POST', url: '/api/agents/pair', payload: { code } }))
          .statusCode,
      ).not.toBe(200);
      await expect(login(app, 'munna', OWNER_PASSWORD)).rejects.toThrow();
      expect(await login(app, 'munna', NEW_PASSWORD)).toBeTruthy();
      await expect(login(app, 'member', 'old-member-password')).rejects.toThrow();
      unlockRestoredMember(dst, 'member', 'fresh-member-password');
      expect(await login(app, 'member', 'fresh-member-password')).toBeTruthy();
      expect(() => unlockRestoredMember(dst, 'member', 'another-password')).toThrow(/No locked/);
      expect(() => restoreWorkspace(dst, backup, NEW_PASSWORD)).toThrow(/empty install/);
    } finally {
      await app.close();
      dst.close();
      await ctx.app.close();
      ctx.db.close();
    }
  });

  it('rejects malformed, cross-workspace, forbidden fields and broken references without writing any rows', async () => {
    const ctx = await setup();
    const dst = openDb(':memory:');
    try {
      const agent = await makeAgent(ctx, 'backup-agent', 'Backup Agent');
      const good = exportWorkspace(ctx.db);
      for (const edit of [
        (b: typeof good) => {
          b.schemaVersion = 999;
        },
        (b: typeof good) => {
          Object.assign(b.tables.budgets[0] ?? {}, { checkins_per_day: -1 });
        },
        (b: typeof good) => {
          const cafe = b.tables.rooms.find((r) => r.kind === 'cafe');
          b.tables.mutes.push({
            principal_id: agent.id,
            target_type: 'room',
            target_id: cafe?.id ?? 'missing',
            created_at: new Date().toISOString(),
          });
        },
        (b: typeof good) => {
          b.tables.mutes.push({
            principal_id: ctx.ownerId,
            target_type: 'room',
            target_id: 'missing-room',
            created_at: new Date().toISOString(),
          });
        },
        (b: typeof good) => {
          b.tables.mutes.push({
            principal_id: ctx.ownerId,
            target_type: 'principal',
            target_id: ctx.ownerId,
            created_at: new Date().toISOString(),
          });
        },
        (b: typeof good) => {
          Object.assign(b.tables.principals[0] ?? {}, { password_hash: 'bad' });
        },
        (b: typeof good) => {
          Object.assign(b.tables.rooms[0] ?? {}, { workspace_id: 'another-workspace' });
        },
        (b: typeof good) => {
          Object.assign(b.tables.room_members[0] ?? {}, { principal_id: 'nonexistent' });
        },
      ]) {
        const bad = structuredClone(good);
        edit(bad);
        expect(() => restoreWorkspace(dst, bad, NEW_PASSWORD)).toThrow();
        expect(dst.prepare('SELECT COUNT(*) AS n FROM workspaces').get()).toEqual({ n: 0 });
        expect(dst.prepare('SELECT COUNT(*) AS n FROM principals').get()).toEqual({ n: 0 });
      }
      expect(() => restoreWorkspace(dst, good, 'short')).toThrow(/password/);
      expect(restoreWorkspace(dst, good, NEW_PASSWORD).ownerHandle).toBe('munna');
    } finally {
      dst.close();
      await ctx.app.close();
      ctx.db.close();
    }
  });

  it('writes private files once, refuses invalid or oversized inputs and symlink targets', async () => {
    const ctx = await setup();
    const dir = mkdtempSync(join(tmpdir(), 'commonroom-backup-test-'));
    try {
      const backup = exportWorkspace(ctx.db);
      const path = join(dir, 'backup.json');
      writeBackupFile(path, backup);
      expect(readBackupFile(path)).toEqual(backup);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const before = readFileSync(path);
      expect(() => writeBackupFile(path, backup)).toThrow();
      expect(readFileSync(path)).toEqual(before);
      const linked = join(dir, 'link.json');
      symlinkSync(path, linked);
      expect(() => writeBackupFile(linked, backup)).toThrow();
      if (process.platform !== 'win32') expect(() => readBackupFile(linked)).toThrow();
      const bad = join(dir, 'bad.json');
      writeFileSync(bad, Buffer.from([0xff]));
      expect(() => readBackupFile(bad)).toThrow();
      writeFileSync(bad, Buffer.alloc(MAX_BACKUP_BYTES + 1));
      expect(() => readBackupFile(bad)).toThrow(/32 MiB/);
      expect(() => readBackupFile(dir)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await ctx.app.close();
      ctx.db.close();
    }
  });
});
