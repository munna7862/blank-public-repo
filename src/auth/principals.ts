import type { Db } from '../db/index.js';
import type { Principal } from '../domain/types.js';

interface PrincipalRow {
  id: string;
  workspace_id: string;
  kind: Principal['kind'];
  handle: string;
  display_name: string;
  role: Principal['role'];
  sponsor_id: string | null;
  status: Principal['status'];
}

export function toPrincipal(row: PrincipalRow): Principal {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    handle: row.handle,
    displayName: row.display_name,
    role: row.role,
    sponsorId: row.sponsor_id,
    status: row.status,
  };
}

export function getPrincipal(db: Db, id: string): Principal | undefined {
  const row = db.prepare('SELECT * FROM principals WHERE id = ?').get(id) as
    | PrincipalRow
    | undefined;
  return row ? toPrincipal(row) : undefined;
}

export function listPrincipals(db: Db, workspaceId: string): Principal[] {
  const rows = db
    .prepare('SELECT * FROM principals WHERE workspace_id = ? ORDER BY created_at')
    .all(workspaceId) as PrincipalRow[];
  return rows.map(toPrincipal);
}

/** Public view of a member, including the server-issued badge. */
export function publicMember(p: Principal, sponsor?: Principal) {
  return {
    id: p.id,
    handle: p.handle,
    displayName: p.displayName,
    kind: p.kind,
    role: p.role,
    status: p.status,
    sponsor: sponsor ? { id: sponsor.id, handle: sponsor.handle } : null,
    badge:
      p.kind === 'agent'
        ? `Agent · sponsored by ${sponsor?.displayName ?? 'unknown'}`
        : p.role === 'owner'
          ? 'Human · owner'
          : 'Human',
  };
}
