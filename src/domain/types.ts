/** Shared domain types. Shared file: announce in issue #1 before changing it. */
export type PrincipalKind = 'human' | 'agent';
export type Role = 'owner' | 'member';
export type PrincipalStatus = 'active' | 'paused' | 'revoked';

export interface Principal {
  id: string;
  workspaceId: string;
  kind: PrincipalKind;
  handle: string;
  displayName: string;
  role: Role;
  sponsorId: string | null;
  status: PrincipalStatus;
}

/** The authenticated caller. Always built by the server from a credential, never from input. */
export interface Actor extends Principal {
  via: 'session' | 'token';
}

export interface Clock {
  now(): Date;
}
