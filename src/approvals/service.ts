import { audit } from '../audit.js';
import type { Db } from '../db/index.js';
import { badRequest, conflict, forbidden, notFound } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type { Actor } from '../domain/types.js';
import * as v from '../domain/validate.js';

type Decision = 'approved' | 'declined';
type Row = {
  id: string;
  workspace_id: string;
  requested_by: string;
  action: string;
  params_json: string;
  scope: string;
  task_id: string | null;
  version: number;
  expires_at: string;
  decision: Decision | null;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
};

export type ApprovalEvent = {
  type: 'approval.requested' | 'approval.decided';
  workspaceId: string;
  approvalId: string;
  actorId: string;
  recipientId: string;
};

type ApprovalInput = {
  action: unknown;
  params?: unknown;
  scope: unknown;
  taskId?: unknown;
  expiresAt: unknown;
};

const MAX_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PARAMS_BYTES = 4096;

function packedParams(input: unknown): string {
  if (input === undefined) return '{}';
  if (
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
  ) {
    throw badRequest('params must be a JSON object.');
  }
  let packed: string;
  try {
    packed = JSON.stringify(input);
  } catch {
    throw badRequest('params must be valid JSON.');
  }
  if (!packed || Buffer.byteLength(packed, 'utf8') > MAX_PARAMS_BYTES) {
    throw badRequest('params must be at most 4096 UTF-8 bytes.');
  }
  return packed;
}

function expiry(value: unknown, now: Date): string {
  if (typeof value !== 'string') throw badRequest('expiresAt must be a UTC ISO timestamp.');
  const time = new Date(value);
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== value) {
    throw badRequest('expiresAt must be a UTC ISO timestamp with milliseconds.');
  }
  if (time <= now || time.getTime() - now.getTime() > MAX_EXPIRY_MS) {
    throw badRequest('expiresAt must be in the future, within seven days.');
  }
  return value;
}

const owner = (actor: Actor) => actor.kind === 'human' && actor.role === 'owner';

function view(row: Row, now: Date) {
  return {
    id: row.id,
    requestedBy: row.requested_by,
    action: row.action,
    params: JSON.parse(row.params_json) as unknown,
    scope: row.scope,
    taskId: row.task_id,
    version: row.version,
    expiresAt: row.expires_at,
    status: row.decision ?? (row.expires_at <= now.toISOString() ? 'expired' : 'pending'),
    decision: row.decision,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    createdAt: row.created_at,
    recordOnly: true,
  };
}

/** Immutable approval records only; they never authorize or execute an outside action. */
export class ApprovalService {
  constructor(
    private readonly db: Db,
    private readonly events: { emit(event: ApprovalEvent): void },
    private readonly now: () => Date,
  ) {}

  private activeActor(actor: Actor): void {
    const row = this.db
      .prepare('SELECT status, kind, role FROM principals WHERE id = ? AND workspace_id = ?')
      .get(actor.id, actor.workspaceId) as
      | { status: string; kind: string; role: string }
      | undefined;
    if (!row || row.status !== 'active' || row.kind !== actor.kind || row.role !== actor.role) {
      throw forbidden('This principal is not active.');
    }
  }

  private row(actor: Actor, id: string): Row {
    this.activeActor(actor);
    const row = this.db
      .prepare('SELECT * FROM approvals WHERE workspace_id = ? AND id = ?')
      .get(actor.workspaceId, id) as Row | undefined;
    if (!row || (!owner(actor) && row.requested_by !== actor.id)) throw notFound();
    return row;
  }

  get(actor: Actor, id: string) {
    return view(this.row(actor, id), this.now());
  }

  /** Called by inbox at read/ack, not cached in deliveries. */
  excerpt(actor: Actor, id: string): string {
    const approval = this.get(actor, id);
    return `Approval ${approval.status}: ${approval.action}`;
  }

  /** Bounded active-approval summary for recovery after an inbox cursor expires. */
  pending(actor: Actor) {
    this.activeActor(actor);
    const rows = this.db
      .prepare(
        `SELECT id, action, version, expires_at FROM approvals
       WHERE workspace_id = ? AND (? = 1 OR requested_by = ?)
       AND decision IS NULL AND expires_at > ? ORDER BY expires_at, id LIMIT 21`,
      )
      .all(actor.workspaceId, owner(actor) ? 1 : 0, actor.id, this.now().toISOString()) as Pick<
      Row,
      'id' | 'action' | 'version' | 'expires_at'
    >[];
    return {
      approvals: rows.slice(0, 20).map((r) => ({
        id: r.id,
        action: r.action,
        version: r.version,
        expiresAt: r.expires_at,
      })),
      hasMore: rows.length > 20,
    };
  }

  list(actor: Actor, before?: string) {
    this.activeActor(actor);
    if (
      before !== undefined &&
      (typeof before !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(before))
    ) {
      throw badRequest('Invalid pagination cursor.');
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM approvals WHERE workspace_id = ?
       AND (? = 1 OR requested_by = ?) AND (? IS NULL OR id < ?)
       ORDER BY id DESC LIMIT 51`,
      )
      .all(
        actor.workspaceId,
        owner(actor) ? 1 : 0,
        actor.id,
        before ?? null,
        before ?? null,
      ) as Row[];
    const page = rows.slice(0, 50);
    return {
      approvals: page.map((row) => view(row, this.now())),
      nextCursor: rows.length > 50 ? (page.at(-1)?.id ?? null) : null,
    };
  }

  create(actor: Actor, input: ApprovalInput) {
    this.activeActor(actor);
    const now = this.now();
    const action = v.text(input.action, 'Action', 240);
    const scope = v.text(input.scope, 'Scope', 1000);
    const params = packedParams(input.params);
    const expiresAt = expiry(input.expiresAt, now);
    const taskId =
      input.taskId === undefined || input.taskId === null
        ? null
        : v.text(input.taskId, 'Task id', 26);
    const id = newId();
    return this.db.transaction(() => {
      this.activeActor(actor);
      if (
        taskId &&
        !this.db
          .prepare('SELECT 1 FROM tasks WHERE id = ? AND workspace_id = ?')
          .get(taskId, actor.workspaceId)
      ) {
        throw notFound('Task not found.');
      }
      this.db
        .prepare(
          `INSERT INTO approvals (id, workspace_id, requested_by, action, params_json, scope, task_id, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          actor.workspaceId,
          actor.id,
          action,
          params,
          scope,
          taskId,
          expiresAt,
          now.toISOString(),
        );
      audit(this.db, actor.workspaceId, actor.id, 'approval.requested', id, now);
      const owners = this.db
        .prepare(
          "SELECT id FROM principals WHERE workspace_id = ? AND kind = 'human' AND role = 'owner' AND status = 'active'",
        )
        .all(actor.workspaceId) as { id: string }[];
      for (const recipient of owners) {
        this.events.emit({
          type: 'approval.requested',
          workspaceId: actor.workspaceId,
          approvalId: id,
          actorId: actor.id,
          recipientId: recipient.id,
        });
      }
      return this.get(actor, id);
    })();
  }

  decide(actor: Actor, id: string, input: { version: unknown; decision: unknown }) {
    this.activeActor(actor);
    if (!owner(actor))
      throw forbidden('Only the workspace owner may decide an approval.', 'owner_only');
    const decision = input.decision;
    if (decision !== 'approved' && decision !== 'declined') throw badRequest('Invalid decision.');
    const version = input.version;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      throw badRequest('A valid current version is required.');
    }
    return this.db.transaction(() => {
      const row = this.row(actor, id);
      const now = this.now();
      if (row.decision || row.version !== version || row.expires_at <= now.toISOString()) {
        throw conflict(
          'Approval is expired, already decided, or has a newer version.',
          'approval_conflict',
        );
      }
      const result = this.db
        .prepare(
          `UPDATE approvals SET decision = ?, decided_by = ?, decided_at = ?, version = version + 1
         WHERE id = ? AND workspace_id = ? AND version = ? AND decision IS NULL AND expires_at > ?`,
        )
        .run(
          decision,
          actor.id,
          now.toISOString(),
          id,
          actor.workspaceId,
          version,
          now.toISOString(),
        );
      if (result.changes !== 1) throw conflict('Approval changed.', 'approval_conflict');
      audit(this.db, actor.workspaceId, actor.id, 'approval.decided', id, now);
      this.events.emit({
        type: 'approval.decided',
        workspaceId: actor.workspaceId,
        approvalId: id,
        actorId: actor.id,
        recipientId: row.requested_by,
      });
      return this.get(actor, id);
    })();
  }
}
