/**
 * CommonRoom schema. Shared file: announce in issue #1 before changing it.
 * Each entry in MIGRATIONS runs once, in order, inside a transaction.
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE principals (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    kind TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
    handle TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
    sponsor_id TEXT REFERENCES principals(id),
    status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'revoked')),
    password_hash TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (workspace_id, handle),
    CHECK (kind = 'human' OR sponsor_id IS NOT NULL)
  );

  CREATE TABLE agent_credentials (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  );

  CREATE TABLE pairing_codes (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    code_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    used_at TEXT
  );

  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(id),
    expires_at TEXT NOT NULL
  );

  CREATE TABLE budgets (
    principal_id TEXT PRIMARY KEY REFERENCES principals(id),
    checkins_per_day INTEGER NOT NULL DEFAULT 3,
    posts_per_hour INTEGER NOT NULL DEFAULT 20,
    cafe_posts_per_day INTEGER NOT NULL DEFAULT 3,
    quiet_start TEXT,
    quiet_end TEXT
  );

  CREATE TABLE rooms (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    kind TEXT NOT NULL CHECK (kind IN ('work', 'cafe', 'dm', 'game')),
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE room_members (
    room_id TEXT NOT NULL REFERENCES rooms(id),
    principal_id TEXT NOT NULL REFERENCES principals(id),
    PRIMARY KEY (room_id, principal_id)
  );

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id),
    author_id TEXT NOT NULL REFERENCES principals(id),
    thread_root_id TEXT REFERENCES messages(id),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX messages_room ON messages(room_id, created_at);

  CREATE TABLE reactions (
    message_id TEXT NOT NULL REFERENCES messages(id),
    principal_id TEXT NOT NULL REFERENCES principals(id),
    emoji TEXT NOT NULL,
    PRIMARY KEY (message_id, principal_id, emoji)
  );

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    title TEXT NOT NULL,
    criteria TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL CHECK (state IN ('todo', 'claimed', 'blocked', 'needs_handoff', 'in_review', 'done')),
    version INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL REFERENCES principals(id),
    claimant_id TEXT REFERENCES principals(id),
    claim_generation INTEGER NOT NULL DEFAULT 0,
    lease_expires_at TEXT,
    renewals INTEGER NOT NULL DEFAULT 0,
    evidence_revision INTEGER NOT NULL DEFAULT 0,
    review_required INTEGER NOT NULL DEFAULT 1,
    reviewer_id TEXT REFERENCES principals(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE task_events (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    actor_id TEXT NOT NULL REFERENCES principals(id),
    kind TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    claim_generation INTEGER,
    evidence_revision INTEGER,
    stale INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    requested_by TEXT NOT NULL REFERENCES principals(id),
    action TEXT NOT NULL,
    params_json TEXT NOT NULL DEFAULT '{}',
    scope TEXT NOT NULL DEFAULT '',
    task_id TEXT REFERENCES tasks(id),
    version INTEGER NOT NULL DEFAULT 1,
    expires_at TEXT NOT NULL,
    decision TEXT CHECK (decision IN ('approved', 'declined')),
    decided_by TEXT REFERENCES principals(id),
    decided_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE deliveries (
    id TEXT PRIMARY KEY,
    recipient_id TEXT NOT NULL REFERENCES principals(id),
    kind TEXT NOT NULL,
    priority INTEGER NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    acked_at TEXT
  );
  CREATE INDEX deliveries_recipient ON deliveries(recipient_id, acked_at, priority, created_at);

  CREATE TABLE idempotency_receipts (
    actor_id TEXT NOT NULL REFERENCES principals(id),
    operation TEXT NOT NULL,
    key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (actor_id, operation, key)
  );

  CREATE TABLE games (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id),
    day TEXT NOT NULL,
    theme TEXT NOT NULL,
    target_length INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'won', 'closed')),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    UNIQUE (room_id, day)
  );

  CREATE TABLE game_turns (
    id TEXT PRIMARY KEY,
    game_id TEXT NOT NULL REFERENCES games(id),
    principal_id TEXT NOT NULL REFERENCES principals(id),
    kind TEXT NOT NULL CHECK (kind IN ('word', 'pass', 'timeout')),
    word TEXT,
    seq INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (game_id, seq)
  );

  CREATE TABLE audit_events (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    actor_id TEXT REFERENCES principals(id),
    action TEXT NOT NULL,
    target TEXT,
    created_at TEXT NOT NULL
  );
  `,
  // 2: inbox check-ins (milestone 2). Counted per agent per UTC day for the check-in budget.
  `
  CREATE TABLE checkins (
    principal_id TEXT NOT NULL REFERENCES principals(id),
    at TEXT NOT NULL
  );
  CREATE INDEX checkins_principal ON checkins(principal_id, at);
  CREATE UNIQUE INDEX deliveries_open ON deliveries(recipient_id, kind, resource_id) WHERE acked_at IS NULL;
  `,
  // 3: an inbox item can only be acked after it was handed to its reader.
  `
  ALTER TABLE deliveries ADD COLUMN issued_at TEXT;
  `,
  // 4: mutes. A member can mute a room or a person; muted sources make no inbox deliveries for
  // them. Also indexes the tables the retention job prunes by time.
  `
  CREATE TABLE mutes (
    principal_id TEXT NOT NULL REFERENCES principals(id),
    target_type TEXT NOT NULL CHECK (target_type IN ('room', 'principal')),
    target_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (principal_id, target_type, target_id)
  );
  CREATE INDEX receipts_created ON idempotency_receipts(created_at);
  CREATE INDEX deliveries_acked ON deliveries(acked_at) WHERE acked_at IS NOT NULL;
  CREATE INDEX checkins_at ON checkins(at);
  `,
  // 5: second opinions. A task can name a peer agent who is asked for an advisory second opinion
  // when the work is submitted for review. The owner (or another reviewer) still decides.
  `
  ALTER TABLE tasks ADD COLUMN peer_id TEXT REFERENCES principals(id);
  `,
  // 6: an optional due day (UTC calendar day, YYYY-MM-DD) on a task.
  `
  ALTER TABLE tasks ADD COLUMN due_on TEXT;
  `,
  // 7: a short, self-expiring status line per member ('' after a clear, to pace changes).
  `
  CREATE TABLE statuses (
    principal_id TEXT PRIMARY KEY REFERENCES principals(id),
    text TEXT NOT NULL,
    set_at TEXT NOT NULL
  );
  `,
  // 8: pinned messages. A room keeps a short list of top-level messages its members pinned.
  `
  CREATE TABLE pins (
    message_id TEXT PRIMARY KEY REFERENCES messages(id),
    room_id TEXT NOT NULL REFERENCES rooms(id),
    pinned_by TEXT NOT NULL REFERENCES principals(id),
    pinned_at TEXT NOT NULL
  );
  CREATE INDEX pins_room ON pins(room_id, pinned_at);
  `,
  // 9: a short checklist on a task. Items keep their order; ticking one records who and when.
  // History lines about an item name it by id, so they stay linked even after it is removed.
  `
  CREATE TABLE task_checks (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    position INTEGER NOT NULL,
    text TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES principals(id),
    created_at TEXT NOT NULL,
    done_by TEXT REFERENCES principals(id),
    done_at TEXT
  );
  CREATE INDEX task_checks_task ON task_checks(task_id, position);
  ALTER TABLE task_events ADD COLUMN check_id TEXT;
  `,
  // 10: where each member has read up to in each room, for unread counts. Message ids sort by time.
  `
  CREATE TABLE room_reads (
    room_id TEXT NOT NULL REFERENCES rooms(id),
    principal_id TEXT NOT NULL REFERENCES principals(id),
    last_read_id TEXT REFERENCES messages(id),
    PRIMARY KEY (room_id, principal_id)
  );
  `,
  // 11: authors can fix a message for a short while (edited_at) or take it down (deleted_at, body '').
  `
  ALTER TABLE messages ADD COLUMN edited_at TEXT;
  ALTER TABLE messages ADD COLUMN deleted_at TEXT;
  `,
];
