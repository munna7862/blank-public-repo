import { audit } from '../audit.js';
import type { Db } from '../db/index.js';
import { badRequest, conflict, forbidden, notFound } from '../domain/errors.js';
import { newId } from '../domain/ids.js';
import type { Actor } from '../domain/types.js';
import * as v from '../domain/validate.js';
import type { DomainEvent, EventBus } from '../events.js';

export const LEASE_MS = 2 * 3600 * 1000;
export const VERDICTS = { looks_good: 'Looks good', concerns: 'Concerns' } as const;
export const MAX_RENEWALS = 3;
export const MAX_CHECKS = 20;
export const CHECK_MAX = 200;

class StaleClaim extends Error {
  constructor(
    readonly taskId: string,
    readonly actorId: string,
    readonly generation: number,
    readonly body: string | undefined,
  ) {
    super('stale claim');
  }
}

export type TaskState = 'todo' | 'claimed' | 'blocked' | 'needs_handoff' | 'in_review' | 'done';
const STATES: TaskState[] = ['todo', 'claimed', 'blocked', 'needs_handoff', 'in_review', 'done'];

interface TaskRow {
  id: string;
  workspace_id: string;
  title: string;
  criteria: string;
  state: TaskState;
  version: number;
  created_by: string;
  claimant_id: string | null;
  claim_generation: number;
  lease_expires_at: string | null;
  renewals: number;
  evidence_revision: number;
  review_required: number;
  reviewer_id: string | null;
  peer_id: string | null;
  due_on: string | null;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  id: string;
  actor_id: string;
  kind: string;
  body: string;
  claim_generation: number | null;
  evidence_revision: number | null;
  stale: number;
  created_at: string;
  check_id: string | null;
}

interface CheckRow {
  id: string;
  text: string;
  done_by: string | null;
  done_at: string | null;
}
const checkView = (c: CheckRow) => ({
  id: c.id,
  text: c.text,
  done: c.done_by !== null,
  doneBy: c.done_by,
  doneAt: c.done_at,
});

const view = (t: TaskRow) => ({
  id: t.id,
  title: t.title,
  criteria: t.criteria,
  state: t.state,
  version: t.version,
  createdBy: t.created_by,
  claimantId: t.claimant_id,
  claimGeneration: t.claim_generation,
  leaseExpiresAt: t.lease_expires_at,
  renewals: t.renewals,
  evidenceRevision: t.evidence_revision,
  reviewRequired: t.review_required === 1,
  reviewerId: t.reviewer_id,
  peerId: t.peer_id,
  dueOn: t.due_on,
  createdAt: t.created_at,
  updatedAt: t.updated_at,
});
export type TaskView = ReturnType<typeof view>;

/**
 * Task board with handoff cards. Rules (docs/design.md section 6):
 * - every change is compare-and-swap on `version` or fenced by `claim_generation`
 * - expired leases become `needs_handoff`, evaluated lazily on every read and write
 * - a write with an old generation never changes state; it is kept as stale evidence and gets 409
 * - review comes from a different actor and is bound to the current evidence revision
 */
export class TaskService {
  constructor(
    private readonly db: Db,
    private readonly events: EventBus,
    private readonly now: () => Date,
  ) {}

  private nowIso(): string {
    return this.now().toISOString();
  }

  private row(id: string): TaskRow | undefined {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  }

  private taskFor(actor: Actor, id: string): TaskRow {
    const t = this.row(id);
    if (!t || t.workspace_id !== actor.workspaceId) throw notFound('Task not found.');
    return t;
  }

  private addEvent(
    taskId: string,
    actorId: string,
    kind: string,
    body = '',
    extra: { generation?: number; revision?: number; stale?: boolean; checkId?: string } = {},
  ): void {
    this.db
      .prepare(
        `INSERT INTO task_events (id, task_id, actor_id, kind, body, claim_generation, evidence_revision, stale, created_at, check_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newId(),
        taskId,
        actorId,
        kind,
        body,
        extra.generation ?? null,
        extra.revision ?? null,
        extra.stale ? 1 : 0,
        this.nowIso(),
        extra.checkId ?? null,
      );
  }

  private notify(
    type: Extract<DomainEvent, { taskId: string }>['type'],
    t: TaskRow,
    actorId: string,
    recipients: Array<string | null>,
  ): void {
    for (const recipientId of new Set(
      recipients.filter((r): r is string => !!r && r !== actorId),
    )) {
      this.events.emit({ type, workspaceId: t.workspace_id, taskId: t.id, actorId, recipientId });
    }
  }

  private owners(workspaceId: string): string[] {
    return (
      this.db
        .prepare("SELECT id FROM principals WHERE workspace_id = ? AND role = 'owner'")
        .all(workspaceId) as Array<{ id: string }>
    ).map((r) => r.id);
  }

  /** Moves every expired lease in the workspace to needs_handoff. Runs inside the caller's transaction. */
  private expireLeases(workspaceId: string): void {
    const now = this.nowIso();
    const expired = this.db
      .prepare(
        "SELECT * FROM tasks WHERE workspace_id = ? AND state IN ('claimed', 'blocked') AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?",
      )
      .all(workspaceId, now) as TaskRow[];
    for (const t of expired) {
      this.db
        .prepare(
          "UPDATE tasks SET state = 'needs_handoff', version = version + 1, updated_at = ? WHERE id = ? AND version = ?",
        )
        .run(now, t.id, t.version);
      this.addEvent(t.id, t.claimant_id ?? t.created_by, 'lease_expired', '', {
        generation: t.claim_generation,
      });
      this.notify('task.needs_handoff', t, '', [t.claimant_id, t.created_by]);
    }
  }

  /** Runs `fn` in a transaction after expiring leases, then returns the fresh task. */
  private write(actor: Actor, id: string, fn: (t: TaskRow) => void) {
    try {
      return this.db.transaction(() => {
        this.expireLeases(actor.workspaceId);
        const t = this.taskFor(actor, id);
        fn(t);
        return view(this.row(id) as TaskRow);
      })();
    } catch (err) {
      if (!(err instanceof StaleClaim)) throw err;
      // The failed transaction rolled back. Keep the late worker's words as evidence, then refuse.
      this.db.transaction(() => {
        this.expireLeases(actor.workspaceId);
        if (err.body) {
          this.addEvent(err.taskId, err.actorId, 'evidence', err.body, {
            generation: err.generation,
            stale: true,
          });
        }
      })();
      throw this.staleConflict();
    }
  }

  private update(t: TaskRow, fields: Partial<TaskRow>): void {
    const keys = Object.keys(fields) as Array<keyof TaskRow>;
    const sets = keys.map((k) => `${k} = ?, `).join('');
    const res = this.db
      .prepare(
        `UPDATE tasks SET ${sets}version = version + 1, updated_at = ? WHERE id = ? AND version = ?`,
      )
      .run(...keys.map((k) => fields[k] as string | number | null), this.nowIso(), t.id, t.version);
    if (res.changes !== 1)
      throw conflict(
        'Someone else changed this task first. Reload and try again.',
        'version_conflict',
      );
  }

  /** Claimant-only actions are fenced by generation. A stale writer keeps its words as evidence and gets 409. */
  private fence(actor: Actor, t: TaskRow, generation: unknown, staleBody?: string): void {
    if (typeof generation !== 'number') throw badRequest('generation is required.');
    // A lease that ran out ended the claim, even before anyone took the task over.
    if (t.state === 'needs_handoff' && t.claimant_id === actor.id) {
      throw new StaleClaim(t.id, actor.id, generation, staleBody);
    }
    if (t.claimant_id !== actor.id || generation !== t.claim_generation) {
      if (t.claimant_id === actor.id || this.hadClaim(t.id, actor.id, generation)) {
        throw new StaleClaim(t.id, actor.id, generation, staleBody);
      }
      throw forbidden('Only the current claimant can do this.', 'not_claimant');
    }
  }

  private staleConflict() {
    const err = conflict(
      'Your claim on this task ended (it was handed off or taken over). Your update was kept as evidence, but it did not change the task.',
      'stale_claim',
    );
    // The stale evidence was written on purpose: idempotent() must commit it and store this 409.
    err.commit = true;
    return err;
  }

  /** Throws unless the actor can see this task. Used to re-check access on replays. */
  requireAccess(actor: Actor, id: string): void {
    this.taskFor(actor, id);
  }

  private claimantActive(t: TaskRow): boolean {
    if (!t.claimant_id) return false;
    const p = this.db.prepare('SELECT status FROM principals WHERE id = ?').get(t.claimant_id) as
      | { status: string }
      | undefined;
    return p?.status === 'active';
  }

  private hasCurrentEvidence(t: TaskRow): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM task_events WHERE task_id = ? AND kind = 'evidence' AND stale = 0 AND claim_generation = ?",
      )
      .get(t.id, t.claim_generation);
  }

  private hadClaim(taskId: string, actorId: string, generation: number): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM task_events WHERE task_id = ? AND actor_id = ? AND kind IN ('claimed', 'takeover', 'reclaimed') AND claim_generation = ?",
      )
      .get(taskId, actorId, generation);
  }

  create(
    actor: Actor,
    input: {
      title: unknown;
      criteria?: unknown;
      reviewRequired?: unknown;
      peerId?: unknown;
      dueOn?: unknown;
    },
  ): TaskView {
    const title = v.text(input.title, 'Title', 120);
    const criteria =
      input.criteria === undefined || input.criteria === ''
        ? ''
        : v.text(input.criteria, 'Acceptance criteria', 2000);
    const reviewRequired = input.reviewRequired !== false;
    const dueOn = this.dueDay(input.dueOn);
    const id = newId();
    const now = this.nowIso();
    this.db.transaction(() => {
      const peerId =
        input.peerId === undefined || input.peerId === null || input.peerId === ''
          ? null
          : this.validPeer(actor, input.peerId, reviewRequired);
      this.db
        .prepare(
          `INSERT INTO tasks (id, workspace_id, title, criteria, state, created_by, review_required, peer_id, due_on, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          actor.workspaceId,
          title,
          criteria,
          actor.id,
          reviewRequired ? 1 : 0,
          peerId,
          dueOn,
          now,
          now,
        );
      this.addEvent(id, actor.id, 'created');
      if (dueOn) this.addEvent(id, actor.id, 'due_set', dueOn);
      if (peerId) this.addEvent(id, actor.id, 'peer_set', '', {});
    })();
    return view(this.row(id) as TaskRow);
  }

  list(actor: Actor, filter: { state?: string } = {}) {
    return this.db.transaction(() => {
      this.expireLeases(actor.workspaceId);
      if (filter.state && !STATES.includes(filter.state as TaskState))
        throw badRequest('Unknown state.');
      const rows = this.db
        .prepare(
          'SELECT * FROM tasks WHERE workspace_id = ? AND (? IS NULL OR state = ?) ORDER BY updated_at DESC',
        )
        .all(actor.workspaceId, filter.state ?? null, filter.state ?? null) as TaskRow[];
      const counts = new Map(
        (
          this.db
            .prepare(
              `SELECT c.task_id, COUNT(*) AS total, COUNT(c.done_by) AS done FROM task_checks c
               JOIN tasks t ON t.id = c.task_id WHERE t.workspace_id = ? GROUP BY c.task_id`,
            )
            .all(actor.workspaceId) as Array<{ task_id: string; total: number; done: number }>
        ).map((r) => [r.task_id, { done: r.done, total: r.total }]),
      );
      return rows.map((r) => ({ ...view(r), checks: counts.get(r.id) ?? { done: 0, total: 0 } }));
    })();
  }

  /** How much unclaimed work is waiting in the workspace, for the check-in summary. */
  openCounts(actor: Actor): { todo: number; needsHandoff: number } {
    return this.db.transaction(() => {
      this.expireLeases(actor.workspaceId);
      const rows = this.db
        .prepare(
          "SELECT state, COUNT(*) AS n FROM tasks WHERE workspace_id = ? AND state IN ('todo', 'needs_handoff') GROUP BY state",
        )
        .all(actor.workspaceId) as Array<{ state: string; n: number }>;
      const by = Object.fromEntries(rows.map((r) => [r.state, r.n]));
      return { todo: by.todo ?? 0, needsHandoff: by.needs_handoff ?? 0 };
    })();
  }

  /**
   * Bounded summary for an agent's inbox reset: the work it holds and the reviews waiting on
   * others' work, newest first. At most `limit` rows; hasMore says there are more.
   */
  activeFor(actor: Actor, limit = 20) {
    return this.db.transaction(() => {
      this.expireLeases(actor.workspaceId);
      const rows = this.db
        .prepare(
          `SELECT * FROM tasks WHERE workspace_id = ? AND (
             (claimant_id = ? AND state IN ('claimed', 'blocked'))
             OR (state = 'in_review' AND (claimant_id IS NULL OR claimant_id <> ?)))
           ORDER BY updated_at DESC, id DESC LIMIT ?`,
        )
        .all(actor.workspaceId, actor.id, actor.id, limit + 1) as TaskRow[];
      return {
        tasks: rows.slice(0, limit).map((r) => {
          const t = view(r);
          return {
            id: t.id,
            title: t.title,
            state: t.state,
            version: t.version,
            claimGeneration: t.claimGeneration,
            leaseExpiresAt: t.leaseExpiresAt,
          };
        }),
        hasMore: rows.length > limit,
      };
    })();
  }

  get(actor: Actor, id: string) {
    return this.db.transaction(() => {
      this.expireLeases(actor.workspaceId);
      const t = this.taskFor(actor, id);
      const events = (
        this.db
          .prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id')
          .all(id) as EventRow[]
      ).map((e) => ({
        id: e.id,
        actorId: e.actor_id,
        kind: e.kind,
        body: e.body,
        generation: e.claim_generation,
        evidenceRevision: e.evidence_revision,
        stale: e.stale === 1,
        at: e.created_at,
        checkId: e.check_id,
      }));
      return { task: view(t), checklist: this.checklist(t.id), events };
    })();
  }

  claim(actor: Actor, id: string, version: unknown): TaskView {
    if (typeof version !== 'number') throw badRequest('version is required.');
    return this.write(actor, id, (t) => {
      if (t.version !== version)
        throw conflict(
          'This task changed since you looked. Reload and try again.',
          'version_conflict',
        );
      if (t.state !== 'todo' && t.state !== 'needs_handoff') {
        throw conflict(
          `This task is ${t.state.replace('_', ' ')}, so it can't be claimed.`,
          'not_claimable',
        );
      }
      // Keeps the second opinion independent whichever comes first: a named peer can't take the work.
      if (t.peer_id === actor.id)
        throw forbidden(
          'You are named for the second opinion on this task. Ask the owner to name someone else before you take it on.',
          'peer_cannot_claim',
        );
      const generation = t.claim_generation + 1;
      const takeover = t.state === 'needs_handoff';
      this.update(t, {
        state: 'claimed',
        claimant_id: actor.id,
        claim_generation: generation,
        lease_expires_at: new Date(this.now().getTime() + LEASE_MS).toISOString(),
        renewals: 0,
        reviewer_id: null,
      });
      this.addEvent(t.id, actor.id, takeover ? 'takeover' : 'claimed', '', { generation });
    });
  }

  renew(actor: Actor, id: string, generation: unknown): TaskView {
    return this.write(actor, id, (t) => {
      this.fence(actor, t, generation);
      if (t.state !== 'claimed' && t.state !== 'blocked')
        throw conflict('Only an active claim can be renewed.', 'bad_state');
      if (t.renewals >= MAX_RENEWALS)
        throw conflict(
          'This claim has used all its renewals. Hand it off or submit it.',
          'renewals_used',
        );
      this.update(t, {
        lease_expires_at: new Date(this.now().getTime() + LEASE_MS).toISOString(),
        renewals: t.renewals + 1,
      });
      this.addEvent(t.id, actor.id, 'renewed', '', { generation: t.claim_generation });
    });
  }

  block(actor: Actor, id: string, generation: unknown, reason: unknown): TaskView {
    const why = v.text(reason, 'Reason', 500);
    return this.write(actor, id, (t) => {
      this.fence(actor, t, generation);
      if (t.state !== 'claimed') throw conflict('Only a claimed task can be blocked.', 'bad_state');
      this.update(t, { state: 'blocked' });
      this.addEvent(t.id, actor.id, 'blocked', why, { generation: t.claim_generation });
    });
  }

  resume(actor: Actor, id: string, generation: unknown): TaskView {
    return this.write(actor, id, (t) => {
      this.fence(actor, t, generation);
      if (t.state !== 'blocked') throw conflict('Only a blocked task can be resumed.', 'bad_state');
      this.update(t, { state: 'claimed' });
      this.addEvent(t.id, actor.id, 'resumed', '', { generation: t.claim_generation });
    });
  }

  addEvidence(actor: Actor, id: string, generation: unknown, body: unknown): TaskView {
    const text = v.text(body, 'Evidence', 4000);
    return this.write(actor, id, (t) => {
      this.fence(actor, t, generation, text);
      if (t.state !== 'claimed' && t.state !== 'blocked')
        throw conflict('Add evidence while you hold the claim.', 'bad_state');
      const revision = t.evidence_revision + 1;
      this.update(t, { evidence_revision: revision });
      this.addEvent(t.id, actor.id, 'evidence', text, { generation: t.claim_generation, revision });
    });
  }

  /** Claimant hands the work in. With review required it goes to in_review (lease released); otherwise done. */
  submit(actor: Actor, id: string, generation: unknown): TaskView {
    return this.write(actor, id, (t) => {
      this.fence(actor, t, generation);
      if (t.state !== 'claimed')
        throw conflict('Only a claimed task can be submitted.', 'bad_state');
      if (t.evidence_revision === 0 || !this.hasCurrentEvidence(t))
        throw badRequest('Add evidence for this claim before submitting.', 'no_evidence');
      if (t.review_required) {
        this.update(t, { state: 'in_review', lease_expires_at: null });
        this.addEvent(t.id, actor.id, 'submitted', '', {
          generation: t.claim_generation,
          revision: t.evidence_revision,
        });
        this.notify('task.review_requested', t, actor.id, [
          t.created_by,
          ...this.owners(t.workspace_id),
          t.peer_id && t.peer_id !== t.claimant_id && this.isActive(t.peer_id) ? t.peer_id : null,
        ]);
      } else {
        this.update(t, { state: 'done', lease_expires_at: null });
        this.addEvent(t.id, actor.id, 'done', '', {
          generation: t.claim_generation,
          revision: t.evidence_revision,
        });
        this.notify('task.done', t, actor.id, [t.created_by]);
      }
    });
  }

  review(
    actor: Actor,
    id: string,
    input: {
      decision: unknown;
      version: unknown;
      evidenceRevision: unknown;
      reason?: unknown;
      to?: unknown;
    },
  ): TaskView {
    return this.write(actor, id, (t) => {
      if (t.state !== 'in_review')
        throw conflict('This task is not waiting for review.', 'bad_state');
      if (t.claimant_id === actor.id)
        throw forbidden('Someone other than the claimant has to review this.', 'self_review');
      if (typeof input.version !== 'number') throw badRequest('version is required.');
      if (input.version !== t.version) {
        throw conflict(
          'This task changed since you looked. Reload and review again.',
          'stale_version',
        );
      }
      if (input.evidenceRevision !== t.evidence_revision) {
        throw conflict(
          'The evidence changed since you looked. Review the latest version.',
          'evidence_changed',
        );
      }
      if (input.decision === 'approve') {
        this.update(t, { state: 'done', reviewer_id: actor.id });
        this.addEvent(t.id, actor.id, 'approved', '', { revision: t.evidence_revision });
        this.notify('task.done', t, actor.id, [t.claimant_id, t.created_by]);
        return;
      }
      if (input.decision !== 'return') throw badRequest('decision must be "approve" or "return".');
      const reason = v.text(input.reason, 'Reason', 1000);
      const backToClaimant = input.to !== 'needs_handoff' && this.claimantActive(t);
      if (!backToClaimant) {
        this.update(t, { state: 'needs_handoff', lease_expires_at: null });
        this.addEvent(t.id, actor.id, 'returned', reason, { revision: t.evidence_revision });
        this.notify('task.returned', t, actor.id, [t.claimant_id]);
        return;
      }
      // A fresh generation fences anything the claimant sent for the reviewed version.
      const generation = t.claim_generation + 1;
      this.update(t, {
        state: 'claimed',
        claim_generation: generation,
        lease_expires_at: new Date(this.now().getTime() + LEASE_MS).toISOString(),
        renewals: 0,
      });
      this.addEvent(t.id, actor.id, 'returned', reason, { revision: t.evidence_revision });
      this.addEvent(t.id, t.claimant_id as string, 'reclaimed', '', { generation });
      this.notify('task.returned', t, actor.id, [t.claimant_id]);
    });
  }

  /** The claimant lets go. The card goes to needs_handoff, never silently back to todo. */
  release(actor: Actor, id: string, generation: unknown): TaskView {
    return this.write(actor, id, (t) => {
      this.fence(actor, t, generation);
      if (t.state !== 'claimed' && t.state !== 'blocked')
        throw conflict('Only an active claim can be released.', 'bad_state');
      this.update(t, { state: 'needs_handoff', lease_expires_at: null });
      this.addEvent(t.id, actor.id, 'released', '', { generation: t.claim_generation });
      this.notify('task.needs_handoff', t, actor.id, [t.created_by]);
    });
  }

  /** Optional due day: null when absent, otherwise a real UTC calendar day. */
  private dueDay(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (!v.isCalendarDay(value))
      throw badRequest('dueOn must be a real date like 2026-12-21.', 'bad_due');
    return value;
  }

  /** The owner or the task's creator sets, moves or clears (null) the due day. CAS on version. */
  private checklist(taskId: string) {
    return (
      this.db
        .prepare(
          'SELECT id, text, done_by, done_at FROM task_checks WHERE task_id = ? ORDER BY position, id',
        )
        .all(taskId) as CheckRow[]
    ).map(checkView);
  }

  private canEditChecklist(actor: Actor, t: TaskRow): boolean {
    return (actor.kind === 'human' && actor.role === 'owner') || actor.id === t.created_by;
  }

  /** The owner or the task's creator plans the work: CAS on version, refused once done. */
  private planChange(actor: Actor, t: TaskRow, version: unknown): void {
    if (!this.canEditChecklist(actor, t))
      throw forbidden(
        'Only the owner or the task creator can change the checklist.',
        'not_allowed',
      );
    if (typeof version !== 'number') throw badRequest('version is required.');
    if (version !== t.version)
      throw conflict('This task changed since you looked. Reload and try again.', 'stale_version');
    if (t.state === 'done') throw conflict('This task is already done.', 'bad_state');
  }

  private checkFor(t: TaskRow, checkId: unknown): CheckRow {
    if (typeof checkId !== 'string') throw badRequest('checkId is required.');
    const c = this.db
      .prepare('SELECT id, text, done_by, done_at FROM task_checks WHERE id = ? AND task_id = ?')
      .get(checkId, t.id) as CheckRow | undefined;
    if (!c) throw notFound('Checklist item not found.');
    return c;
  }

  /** Add an item to the end of the checklist (owner or creator, up to MAX_CHECKS items). */
  addCheck(actor: Actor, id: string, input: { text: unknown; version: unknown }) {
    const text = v.text(input.text, 'Checklist item', CHECK_MAX);
    if (v.hasHiddenChars(text))
      throw badRequest('Checklist item contains characters that are not allowed.');
    const task = this.write(actor, id, (t) => {
      this.planChange(actor, t, input.version);
      const { n, last } = this.db
        .prepare('SELECT COUNT(*) AS n, MAX(position) AS last FROM task_checks WHERE task_id = ?')
        .get(t.id) as { n: number; last: number | null };
      if (n >= MAX_CHECKS)
        throw conflict(`A task can have at most ${MAX_CHECKS} checklist items.`, 'too_many_checks');
      const checkId = newId();
      this.db
        .prepare(
          'INSERT INTO task_checks (id, task_id, position, text, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(checkId, t.id, (last ?? 0) + 1, text, actor.id, this.nowIso());
      this.update(t, {});
      this.addEvent(t.id, actor.id, 'check_added', text, { checkId });
    });
    return { task, checklist: this.checklist(id) };
  }

  /** Remove an item (owner or creator). */
  removeCheck(actor: Actor, id: string, input: { checkId: unknown; version: unknown }) {
    const task = this.write(actor, id, (t) => {
      this.planChange(actor, t, input.version);
      const c = this.checkFor(t, input.checkId);
      this.db.prepare('DELETE FROM task_checks WHERE id = ?').run(c.id);
      this.update(t, {});
      this.addEvent(t.id, actor.id, 'check_removed', c.text, { checkId: c.id });
    });
    return { task, checklist: this.checklist(id) };
  }

  /**
   * Tick or untick an item. The claimant does it while holding the claim (fenced by generation,
   * like evidence); the owner or the task's creator can do it any time before done (CAS on
   * version). Setting an item to what it already is changes nothing.
   */
  tickCheck(
    actor: Actor,
    id: string,
    input: { checkId: unknown; done: unknown; generation?: unknown; version?: unknown },
  ) {
    if (typeof input.done !== 'boolean') throw badRequest('done must be true or false.');
    const done = input.done;
    const task = this.write(actor, id, (t) => {
      let generation: number | undefined;
      if (input.generation !== undefined) {
        this.fence(actor, t, input.generation);
        if (t.state !== 'claimed' && t.state !== 'blocked')
          throw conflict('Tick items while you hold the claim.', 'bad_state');
        generation = t.claim_generation;
      } else {
        this.planChange(actor, t, input.version);
      }
      const c = this.checkFor(t, input.checkId);
      if ((c.done_by !== null) === done) return;
      this.db
        .prepare('UPDATE task_checks SET done_by = ?, done_at = ? WHERE id = ?')
        .run(done ? actor.id : null, done ? this.nowIso() : null, c.id);
      this.update(t, {});
      this.addEvent(t.id, actor.id, done ? 'check_done' : 'check_undone', c.text, {
        generation,
        checkId: c.id,
      });
    });
    return { task, checklist: this.checklist(id) };
  }

  setDue(actor: Actor, id: string, input: { dueOn: unknown; version: unknown }): TaskView {
    return this.write(actor, id, (t) => {
      const isOwner = actor.kind === 'human' && actor.role === 'owner';
      if (!isOwner && actor.id !== t.created_by)
        throw forbidden(
          'Only the owner or the task creator can change the due date.',
          'not_allowed',
        );
      if (typeof input.version !== 'number') throw badRequest('version is required.');
      if (input.version !== t.version)
        throw conflict(
          'This task changed since you looked. Reload and try again.',
          'stale_version',
        );
      if (t.state === 'done') throw conflict('This task is already done.', 'bad_state');
      // An update must say what it wants: a day, or null to clear. Leaving it out is a mistake,
      // not a request to clear the date.
      if (input.dueOn === undefined)
        throw badRequest(
          'dueOn is required: a date like 2026-12-21, or null to clear it.',
          'bad_due',
        );
      const dueOn = this.dueDay(input.dueOn);
      if (dueOn === t.due_on) return;
      this.update(t, { due_on: dueOn });
      this.addEvent(t.id, actor.id, dueOn ? 'due_set' : 'due_cleared', dueOn ?? '');
    });
  }

  /** A peer must be an active agent in this workspace. Only tasks that get a review can have one. */
  private validPeer(actor: Actor, peerId: unknown, reviewRequired: boolean): string {
    if (typeof peerId !== 'string') throw badRequest('peerId must be a member id.');
    if (!reviewRequired)
      throw badRequest(
        'A second opinion only makes sense on a task that gets a review.',
        'no_review',
      );
    const p = this.db
      .prepare('SELECT kind, status FROM principals WHERE id = ? AND workspace_id = ?')
      .get(peerId, actor.workspaceId) as { kind: string; status: string } | undefined;
    if (!p || p.kind !== 'agent' || p.status !== 'active')
      throw badRequest(
        'Pick an active agent in this workspace for the second opinion.',
        'bad_peer',
      );
    return peerId;
  }

  private isActive(id: string): boolean {
    const p = this.db.prepare('SELECT status FROM principals WHERE id = ?').get(id) as
      | { status: string }
      | undefined;
    return p?.status === 'active';
  }

  /**
   * The owner or the task's creator names (or clears, with null) the peer agent asked for a
   * second opinion. CAS on version. A peer already on the claim can't be its own second opinion.
   */
  setPeer(actor: Actor, id: string, input: { peerId: unknown; version: unknown }): TaskView {
    return this.write(actor, id, (t) => {
      const isOwner = actor.kind === 'human' && actor.role === 'owner';
      if (!isOwner && actor.id !== t.created_by)
        throw forbidden(
          'Only the owner or the task creator can choose the second opinion.',
          'not_allowed',
        );
      if (typeof input.version !== 'number') throw badRequest('version is required.');
      if (input.version !== t.version)
        throw conflict(
          'This task changed since you looked. Reload and try again.',
          'stale_version',
        );
      if (t.state === 'done') throw conflict('This task is already done.', 'bad_state');
      const peerId =
        input.peerId === null || input.peerId === ''
          ? null
          : this.validPeer(actor, input.peerId, t.review_required === 1);
      if (peerId && peerId === t.claimant_id)
        throw badRequest(
          'The agent holding the task cannot give it a second opinion.',
          'self_review',
        );
      if (peerId === t.peer_id) return;
      // The old peer can no longer answer, so retire their open request. The creator's own request
      // (and the owner's) is a different reason to look and stays.
      if (t.peer_id && t.peer_id !== t.created_by)
        this.db
          .prepare(
            "DELETE FROM deliveries WHERE recipient_id = ? AND kind = 'review_request' AND resource_id = ? AND acked_at IS NULL",
          )
          .run(t.peer_id, t.id);
      this.update(t, { peer_id: peerId });
      this.addEvent(t.id, actor.id, peerId ? 'peer_set' : 'peer_cleared');
      if (peerId && t.state === 'in_review')
        this.notify('task.review_requested', t, actor.id, [peerId]);
    });
  }

  /**
   * The named peer records an advisory second opinion on work waiting for review. It is bound to
   * the current evidence revision, one per revision, and never changes the task's state: the
   * owner or another reviewer still approves or sends it back.
   */
  secondOpinion(
    actor: Actor,
    id: string,
    input: { verdict: unknown; note: unknown; evidenceRevision: unknown },
  ): TaskView {
    return this.write(actor, id, (t) => {
      if (!t.peer_id || t.peer_id !== actor.id)
        throw forbidden('Only the agent asked for a second opinion can give one.', 'not_peer');
      if (t.claimant_id === actor.id)
        throw forbidden('Someone other than the claimant has to give this.', 'self_review');
      if (t.state !== 'in_review')
        throw conflict('This task is not waiting for review.', 'bad_state');
      if (input.evidenceRevision !== t.evidence_revision)
        throw conflict(
          'The evidence changed since you looked. Read the latest version first.',
          'evidence_changed',
        );
      if (typeof input.verdict !== 'string' || !Object.hasOwn(VERDICTS, input.verdict))
        throw badRequest('verdict must be "looks_good" or "concerns".');
      const note = v.text(input.note, 'Note', 1000);
      const given = this.db
        .prepare(
          "SELECT 1 FROM task_events WHERE task_id = ? AND actor_id = ? AND kind = 'second_opinion' AND evidence_revision = ?",
        )
        .get(t.id, actor.id, t.evidence_revision);
      if (given)
        throw conflict('You already gave a second opinion on this version.', 'already_given');
      const label = VERDICTS[input.verdict as keyof typeof VERDICTS];
      // Bumps version so a reviewer holding an older copy reloads and sees this before deciding.
      this.update(t, {});
      this.addEvent(t.id, actor.id, 'second_opinion', `${label}: ${note}`, {
        revision: t.evidence_revision,
      });
      this.notify('task.review_requested', t, actor.id, [
        t.created_by,
        ...this.owners(t.workspace_id),
      ]);
    });
  }

  /** Owner override to any state, recorded in task history and audit. */
  override(actor: Actor, id: string, input: { state: unknown; reason: unknown }): TaskView {
    if (actor.kind !== 'human' || actor.role !== 'owner')
      throw forbidden('Only the workspace owner can override.', 'owner_only');
    const state = input.state as TaskState;
    if (!STATES.includes(state)) throw badRequest('Unknown state.');
    const reason = v.text(input.reason, 'Reason', 500);
    return this.write(actor, id, (t) => {
      const keepsClaim = state === 'claimed' || state === 'blocked';
      if (keepsClaim && !t.claimant_id)
        throw badRequest('There is no claimant to put back on this task.');
      if (keepsClaim && !this.claimantActive(t))
        throw conflict(
          'The claimant is paused or revoked, so the task cannot go back to them. Use Needs handoff.',
          'claimant_inactive',
        );
      // Putting a claim back starts a fresh generation, so a write queued before the override
      // can't land on top of it.
      const generation = keepsClaim ? t.claim_generation + 1 : t.claim_generation;
      this.update(t, {
        state,
        claim_generation: generation,
        renewals: keepsClaim ? 0 : t.renewals,
        lease_expires_at: keepsClaim
          ? new Date(this.now().getTime() + LEASE_MS).toISOString()
          : null,
      });
      this.addEvent(t.id, actor.id, 'override', `${t.state} → ${state}: ${reason}`);
      if (keepsClaim) {
        this.addEvent(t.id, t.claimant_id as string, 'reclaimed', '', { generation });
      }
      audit(this.db, actor.workspaceId, actor.id, 'task.override', t.id, this.now());
    });
  }
}
