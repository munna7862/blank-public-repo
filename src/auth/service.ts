import { audit } from '../audit.js';
import type { Db } from '../db/index.js';
import { badRequest, conflict, forbidden, tooMany, unauthorized } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type { Actor, Principal } from '../domain/types.js';
import * as v from '../domain/validate.js';
import { hashPassword, randomSecret, sameHash, sha256, verifyPassword } from './crypto.js';
import { getPrincipal, toPrincipal } from './principals.js';

export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const PAIRING_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
/** Failure counters kept in memory; pruned so made-up handles can't grow it without bound. */
const LOGIN_TRACKED_MAX = 1000;
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 200;

export interface AuthHooks {
  workspaceCreated?(workspaceId: string, ownerId: string): void;
  principalCreated?(principalId: string): void;
}

/** Every new password gets the same bounds that sign-in uses, so no account is born unusable. */
function newPassword(p: unknown): string {
  if (typeof p !== 'string' || p.length < PASSWORD_MIN || p.length > PASSWORD_MAX) {
    throw badRequest(`Password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`);
  }
  return p;
}

export class AuthService {
  private loginFailures = new Map<string, { count: number; since: number }>();

  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
    private readonly hooks: AuthHooks = {},
  ) {}

  /** Creates a workspace and its owner. Used by the CLI and tests. */
  initWorkspace(
    input: {
      workspaceName: string;
      ownerHandle: string;
      ownerName: string;
      password: string;
    },
    opts: { additional?: boolean } = {},
  ) {
    const password = newPassword(input.password);
    const now = this.now().toISOString();
    // v1 runs one workspace per install, which keeps sign-in by handle unambiguous.
    // `additional` exists only so tests can prove tenant isolation; nothing in the app passes it.
    if (!opts.additional && this.db.prepare('SELECT 1 FROM workspaces LIMIT 1').get()) {
      throw conflict('This CommonRoom already has a workspace.', 'already_initialized');
    }
    const workspaceId = newId();
    const ownerId = newId();
    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)')
        .run(workspaceId, v.text(input.workspaceName, 'Workspace name', 60), now);
      this.db
        .prepare(
          `INSERT INTO principals (id, workspace_id, kind, handle, display_name, role, status, password_hash, created_at)
           VALUES (?, ?, 'human', ?, ?, 'owner', 'active', ?, ?)`,
        )
        .run(
          ownerId,
          workspaceId,
          v.handle(input.ownerHandle),
          v.displayName(input.ownerName),
          hashPassword(password),
          now,
        );
      audit(this.db, workspaceId, ownerId, 'workspace.init', workspaceId, this.now());
      this.hooks.workspaceCreated?.(workspaceId, ownerId);
    })();
    return { workspaceId, ownerId };
  }

  /** Owner adds a human member with an initial password. */
  addHuman(actor: Actor, input: { handle: unknown; displayName: unknown; password: unknown }) {
    requireOwner(actor);
    const password = newPassword(input.password);
    return this.insertPrincipal(
      actor,
      'human',
      input.handle,
      input.displayName,
      hashPassword(password),
    );
  }

  /** Owner creates an agent they sponsor. */
  createAgent(actor: Actor, input: { handle: unknown; displayName: unknown }) {
    requireOwner(actor);
    const agent = this.insertPrincipal(actor, 'agent', input.handle, input.displayName, null);
    this.db.prepare('INSERT INTO budgets (principal_id) VALUES (?)').run(agent.id);
    return agent;
  }

  private insertPrincipal(
    actor: Actor,
    kind: 'human' | 'agent',
    handleIn: unknown,
    nameIn: unknown,
    passwordHash: string | null,
  ): Principal {
    const handle = v.handle(handleIn);
    const displayName = v.displayName(nameIn);
    const exists = this.db
      .prepare('SELECT 1 FROM principals WHERE workspace_id = ? AND handle = ?')
      .get(actor.workspaceId, handle);
    if (exists) throw conflict('That handle is already taken.', 'handle_taken');
    const id = newId();
    this.db
      .prepare(
        `INSERT INTO principals (id, workspace_id, kind, handle, display_name, role, sponsor_id, status, password_hash, created_at)
         VALUES (?, ?, ?, ?, ?, 'member', ?, 'active', ?, ?)`,
      )
      .run(
        id,
        actor.workspaceId,
        kind,
        handle,
        displayName,
        kind === 'agent' ? actor.id : null,
        passwordHash,
        this.now().toISOString(),
      );
    audit(this.db, actor.workspaceId, actor.id, `${kind}.create`, id, this.now());
    this.hooks.principalCreated?.(id);
    return getPrincipal(this.db, id) as Principal;
  }

  login(handleIn: unknown, password: unknown): { sessionId: string; principal: Principal } {
    if (typeof handleIn !== 'string' || typeof password !== 'string') {
      throw unauthorized('Wrong handle or password.');
    }
    const key = handleIn.toLowerCase();
    const nowMs = this.now().getTime();
    // Cheap checks before any scrypt work. A handle that can't exist is never tracked.
    if (
      !/^[a-z0-9][a-z0-9-]{1,30}$/.test(key) ||
      password.length < 1 ||
      password.length > PASSWORD_MAX
    ) {
      throw unauthorized('Wrong handle or password.');
    }
    const f = this.loginFailures.get(key);
    if (f && nowMs - f.since < LOGIN_WINDOW_MS && f.count >= LOGIN_MAX_FAILURES) {
      throw tooMany(
        'Too many failed sign-ins. Try again later.',
        Math.ceil((f.since + LOGIN_WINDOW_MS - nowMs) / 1000),
      );
    }
    const rows = this.db
      .prepare("SELECT * FROM principals WHERE handle = ? AND kind = 'human'")
      .all(key) as Array<Parameters<typeof toPrincipal>[0] & { password_hash: string | null }>;
    // One workspace per install means at most one match. Refuse rather than guess if that ever breaks.
    const row =
      rows.length === 1 && verifyPassword(password, rows[0]?.password_hash ?? null)
        ? rows[0]
        : undefined;
    if (!row || row.status !== 'active') {
      this.recordFailure(key, f, nowMs);
      throw unauthorized('Wrong handle or password.');
    }
    this.loginFailures.delete(key);
    const sessionId = randomSecret();
    this.db
      .prepare('INSERT INTO sessions (id_hash, principal_id, expires_at) VALUES (?, ?, ?)')
      .run(sha256(sessionId), row.id, new Date(nowMs + SESSION_TTL_MS).toISOString());
    const principal = toPrincipal(row);
    audit(this.db, principal.workspaceId, principal.id, 'session.create', null, this.now());
    return { sessionId, principal };
  }

  private recordFailure(
    key: string,
    f: { count: number; since: number } | undefined,
    nowMs: number,
  ) {
    const cur = f && nowMs - f.since < LOGIN_WINDOW_MS ? f : { count: 0, since: nowMs };
    cur.count++;
    this.loginFailures.delete(key);
    this.loginFailures.set(key, cur);
    if (this.loginFailures.size > LOGIN_TRACKED_MAX) {
      for (const [k, v] of this.loginFailures) {
        if (nowMs - v.since >= LOGIN_WINDOW_MS) this.loginFailures.delete(k);
      }
      // Still full: drop the oldest entries (Map keeps insertion order).
      for (const k of this.loginFailures.keys()) {
        if (this.loginFailures.size <= LOGIN_TRACKED_MAX) break;
        this.loginFailures.delete(k);
      }
    }
  }

  /** Number of handles with tracked sign-in failures (for tests and health checks). */
  trackedLoginFailures(): number {
    return this.loginFailures.size;
  }

  logout(sessionId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(sha256(sessionId));
  }

  /** Resolves a session cookie into an actor. Paused or revoked principals get nothing. */
  actorFromSession(sessionId: string): Actor | undefined {
    const row = this.db
      .prepare('SELECT principal_id, expires_at FROM sessions WHERE id_hash = ?')
      .get(sha256(sessionId)) as { principal_id: string; expires_at: string } | undefined;
    if (!row || new Date(row.expires_at) <= this.now()) return undefined;
    const p = getPrincipal(this.db, row.principal_id);
    if (!p || p.kind !== 'human') return undefined;
    return { ...p, via: 'session' };
  }

  /** Resolves a bearer token into an agent actor. Status is checked by the caller on every request. */
  actorFromToken(token: string): Actor | undefined {
    const row = this.db
      .prepare(
        'SELECT principal_id FROM agent_credentials WHERE token_hash = ? AND revoked_at IS NULL',
      )
      .get(sha256(token)) as { principal_id: string } | undefined;
    if (!row) return undefined;
    const p = getPrincipal(this.db, row.principal_id);
    if (!p || p.kind !== 'agent') return undefined;
    return { ...p, via: 'token' };
  }

  /** Owner issues a single-use pairing code for one of their agents. Shown once. */
  issuePairingCode(actor: Actor, agentId: string): { code: string; expiresAt: string } {
    const agent = this.ownedAgent(actor, agentId);
    if (agent.status === 'revoked') throw conflict('This agent is revoked.', 'agent_revoked');
    const id = newId();
    const secret = randomSecret(18);
    const expiresAt = new Date(this.now().getTime() + PAIRING_TTL_MS).toISOString();
    this.db.transaction(() => {
      // Only one live code per agent.
      this.db
        .prepare('UPDATE pairing_codes SET used_at = ? WHERE principal_id = ? AND used_at IS NULL')
        .run(this.now().toISOString(), agent.id);
      this.db
        .prepare(
          'INSERT INTO pairing_codes (id, principal_id, code_hash, expires_at) VALUES (?, ?, ?, ?)',
        )
        .run(id, agent.id, sha256(secret), expiresAt);
    })();
    audit(this.db, actor.workspaceId, actor.id, 'agent.pairing_code', agent.id, this.now());
    return { code: `${id}.${secret}`, expiresAt };
  }

  /** An agent redeems its pairing code for a bearer token. Shown once. */
  redeemPairingCode(code: unknown): { token: string; agent: Principal } {
    const fail = () =>
      unauthorized('That pairing code is not valid. Ask your sponsor for a new one.');
    if (typeof code !== 'string') throw fail();
    const [id, secret] = code.split('.');
    if (!id || !secret) throw fail();
    const row = this.db.prepare('SELECT * FROM pairing_codes WHERE id = ?').get(id) as
      | {
          id: string;
          principal_id: string;
          code_hash: string;
          expires_at: string;
          attempts: number;
          used_at: string | null;
        }
      | undefined;
    if (
      !row ||
      row.used_at ||
      new Date(row.expires_at) <= this.now() ||
      row.attempts >= PAIRING_MAX_ATTEMPTS
    ) {
      throw fail();
    }
    if (!sameHash(sha256(secret), row.code_hash)) {
      this.db.prepare('UPDATE pairing_codes SET attempts = attempts + 1 WHERE id = ?').run(id);
      throw fail();
    }
    const agent = getPrincipal(this.db, row.principal_id);
    if (!agent || agent.status !== 'active') throw fail();
    const token = `cr_${randomSecret()}`;
    const now = this.now().toISOString();
    this.db.transaction(() => {
      const used = this.db
        .prepare('UPDATE pairing_codes SET used_at = ? WHERE id = ? AND used_at IS NULL')
        .run(now, id);
      if (used.changes !== 1) throw fail();
      this.db
        .prepare(
          'INSERT INTO agent_credentials (id, principal_id, token_hash, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(newId(), agent.id, sha256(token), now);
    })();
    audit(this.db, agent.workspaceId, agent.id, 'agent.paired', agent.id, this.now());
    return { token, agent };
  }

  setAgentStatus(
    actor: Actor,
    agentId: string,
    status: 'active' | 'paused' | 'revoked',
  ): Principal {
    const agent = this.ownedAgent(actor, agentId);
    if (agent.status === 'revoked')
      throw conflict('A revoked agent cannot be changed.', 'agent_revoked');
    const now = this.now().toISOString();
    this.db.transaction(() => {
      this.db.prepare('UPDATE principals SET status = ? WHERE id = ?').run(status, agent.id);
      if (status === 'revoked') {
        this.db
          .prepare(
            'UPDATE agent_credentials SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL',
          )
          .run(now, agent.id);
        this.db
          .prepare(
            'UPDATE pairing_codes SET used_at = ? WHERE principal_id = ? AND used_at IS NULL',
          )
          .run(now, agent.id);
      }
    })();
    audit(this.db, actor.workspaceId, actor.id, `agent.${status}`, agent.id, this.now());
    return getPrincipal(this.db, agent.id) as Principal;
  }

  private ownedAgent(actor: Actor, agentId: string): Principal {
    requireOwner(actor);
    const agent = getPrincipal(this.db, agentId);
    if (!agent || agent.workspaceId !== actor.workspaceId || agent.kind !== 'agent') {
      throw forbidden('That agent is not in your workspace.');
    }
    return agent;
  }
}

export function requireOwner(actor: Actor): void {
  if (actor.kind !== 'human' || actor.role !== 'owner') {
    throw forbidden('Only the workspace owner can do this.', 'owner_only');
  }
}
