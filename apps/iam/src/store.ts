// The identity store: a port with two adapters — node:sqlite for tests, Postgres in production —
// held to one conformance suite (store-conformance.ts), the shape every service here uses.
//
// IAM was in-memory Maps until EP-10.4, "until the data plane lands". It landed; and a store that
// forgets every user, grant and session on restart is not one an admin API can be built on. The
// port is narrow on purpose: the service reads by key and writes whole records inside ONE unit of
// work per operation, so the login path — verify, rehash, record the event, mint the token — is
// atomic on Postgres exactly as it was on a single-threaded Map.

import type { StoredSetting } from '@atlas/data';
import type { OutboxRecord } from '@atlas/messaging';
import type { Rule, Role } from '@atlas/policy';
import type { ClientSecret } from './client-secrets.ts';

export type UserState = 'active' | 'disabled' | 'locked' | 'invited';

/** A person, or a SERVICE principal (ADR-0013). Absent on a record means `user`. */
export type UserKind = 'user' | 'service';

export interface User {
  id: string;
  channelId?: string;
  username: string;
  /** Set at creation, never changed. A `service` principal never holds a password. */
  kind?: UserKind;
  name?: string;
  state: UserState;
  /** Bumped on ANY grant or membership change (authorization-model.md §6). */
  permVersion: number;
  /** Bumped on every write to the record; the audit revision. Distinct from `permVersion`. */
  version: number;
  lastPasswordChange?: string;
  lastLogin?: string;
  lastIp?: string;
  createdAt: string;
  /** Consecutive failed logins in the current run — see lockout.ts (#240). */
  failedAttempts?: number;
  /** When the current run of failures began; a run older than the window is stale. */
  firstFailedAt?: string;
  /**
   * When an AUTOMATIC lock lifts. Absent on an administrative lock, which never expires — that
   * distinction is what stops the clock from undoing an operator's decision.
   */
  lockedUntil?: string;
}

export interface Credential {
  userId: string;
  /** PHC-encoded argon2id. Absent for pure-SSO users. */
  hash: string;
  updatedAt: string;
}

export interface RefreshTokenRecord {
  id: string;
  userId: string;
  /** Only the hash is stored. */
  tokenHash: string;
  /** All descendants of one login share a family; reuse revokes the whole family. */
  familyId: string;
  expiresAt: string;
  createdAt: string;
  revokedAt?: string;
  rotatedFrom?: string;
  /**
   * The session's CURRENT channel (EP-30.4; studio-frontend §3a): what the access tokens minted
   * from this token are for. A refresh carries it forward; `POST /auth/channel` rotates into
   * another. Absent on a token issued before EP-30.4 — the user's home channel, as then.
   */
  channelId?: string;
}

export interface LoginEvent {
  id: string;
  userId?: string;
  username: string;
  at: string;
  ip?: string;
  userAgent?: string;
  result: 'success' | 'failure' | 'locked';
  reason?: string;
}

/**
 * A person's Studio workspace in one channel (EP-30.7, FR-UI-3): open tabs, editor groups, the
 * side bar — a document Studio writes and IAM keeps, opaque here. `channelId` is `''` for a session
 * with no channel. Presentation state, so not audited (decided 2026-12-05).
 */
export interface Workspace {
  userId: string;
  channelId: string;
  layout: Record<string, unknown>;
  /** +1 per write; the compare-and-set token. */
  version: number;
  updatedAt: string;
}

export interface Membership {
  userId: string;
  groupId: string;
}

/**
 * A group: a named set of users that share rules and roles (authorization-model.md §3). Roles are
 * held BY ID — a role edited once is edited for every group that carries it, which is what a
 * named bundle is for. `channelId` absent means platform-wide.
 */
export interface Group {
  id: string;
  channelId?: string;
  name: string;
  description?: string;
  rules?: Rule[];
  roleIds?: string[];
  version: number;
}

/** A role as stored: the policy library's `Role`, plus where it belongs. */
export interface StoredRole extends Role {
  channelId?: string;
  description?: string;
  version: number;
}

/** One grant to one user: a role by id, OR a rule inline. Addressable, so it can be revoked. */
export interface Assignment {
  id: string;
  userId: string;
  roleId?: string;
  rule?: Rule;
}

export interface IamStore {
  /** The unit of work. Every mutation the service makes for one operation happens inside ONE. */
  transaction<T>(fn: (tx: IamTx) => Promise<T>): Promise<T>;

  user(id: string): Promise<User | undefined>;
  userByUsername(username: string): Promise<User | undefined>;
  /** A page of users, by id; `channelId` narrows. */
  users(options?: { channelId?: string; after?: string; limit?: number }): Promise<User[]>;
  credential(userId: string): Promise<Credential | undefined>;

  refreshTokenByHash(tokenHash: string): Promise<RefreshTokenRecord | undefined>;
  /** Every record in one family — what reuse revokes. */
  family(familyId: string): Promise<RefreshTokenRecord[]>;
  /** Every record a user holds — what "sign out everywhere" revokes. */
  userTokens(userId: string): Promise<RefreshTokenRecord[]>;

  /** Newest first. */
  loginEvents(options?: {
    userId?: string;
    username?: string;
    limit?: number;
  }): Promise<LoginEvent[]>;

  group(id: string): Promise<Group | undefined>;
  groups(options?: { channelId?: string }): Promise<Group[]>;
  memberships(userId: string): Promise<Membership[]>;
  members(groupId: string): Promise<Membership[]>;
  role(id: string): Promise<StoredRole | undefined>;
  roles(options?: { channelId?: string }): Promise<StoredRole[]>;
  assignments(userId: string): Promise<Assignment[]>;
  /**
   * Everything that carries one role: the direct assignments, and the groups whose `roleIds`
   * include it.
   *
   * A method rather than a walk in the service, because the service's walk WAS the implementation
   * — every user in the channel, their assignments, their memberships, each membership's group —
   * and the question is asked on every role edit (to bump the holders' `permVersion`) and every
   * delete (to refuse a role something still carries). Both adapters answer it from an index.
   *
   * The users a group reaches are NOT resolved here: `members(groupId)` already answers that, and
   * folding it in would make the store return a shape only one caller wants.
   */
  roleHolders(roleId: string): Promise<{ assignments: Assignment[]; groups: Group[] }>;

  // --- settings (EP-33.2's table, EP-30.5): the areas IAM serves — `studio`, Studio's theme ---
  /** The rows a reader in `channelId` (and, with `userId`, that user) resolves against. */
  settings(area: string, filter: { channelId: string; userId?: string }): Promise<StoredSetting[]>;
  setting(
    area: string,
    key: string,
    level: string,
    scopeId: string,
  ): Promise<StoredSetting | undefined>;
  /** The area's snapshot version — the sum of its rows' versions, as every owner computes it. */
  configVersion(area: string): Promise<number>;

  /** A person's workspace in one channel (EP-30.7). */
  workspace(userId: string, channelId: string): Promise<Workspace | undefined>;

  /** A service principal's client secrets (ADR-0013), revoked ones too, newest first. */
  clientSecrets(userId: string): Promise<ClientSecret[]>;

  close(): Promise<void>;
}

export interface IamTx {
  /** Insert or replace, whole record. A username already taken by ANOTHER user is a Conflict. */
  putUser(user: User): Promise<void>;
  deleteUser(id: string): Promise<void>;
  putCredential(credential: Credential): Promise<void>;
  putRefreshToken(record: RefreshTokenRecord): Promise<void>;
  /**
   * Revoke the tokens that are not yet revoked, and say how many that was. The count is the
   * point: two callers racing to rotate the same token both see it unrevoked, and only the one the
   * database lets through gets 1 — the other gets 0 and must treat that as a reuse. A read-then-
   * write in application code cannot make that promise; a single UPDATE … WHERE revoked_at IS NULL
   * can.
   */
  revokeTokens(ids: string[], at: string): Promise<number>;
  appendLoginEvent(event: LoginEvent): Promise<void>;

  putGroup(group: Group): Promise<void>;
  deleteGroup(id: string): Promise<void>;
  putMembership(membership: Membership): Promise<void>;
  deleteMembership(membership: Membership): Promise<void>;
  putRole(role: StoredRole): Promise<void>;
  deleteRole(id: string): Promise<void>;
  putAssignment(assignment: Assignment): Promise<void>;
  deleteAssignment(id: string): Promise<void>;

  /** The outbox, in this transaction (EP-10.6): `permissions.changed` rides out with the grant. */
  enqueue(record: OutboxRecord): Promise<void>;

  /**
   * Write a setting row (compare-and-set as @atlas/data's table does) and return its area's new
   * version — read on THIS transaction's connection, never the pool's (AGENTS.md §6).
   */
  putSetting(row: StoredSetting, ifVersion?: number): Promise<number>;

  /**
   * Write a workspace, compare-and-set: `ifVersion` 0 inserts (and loses to a row already there),
   * otherwise only that version is replaced. False when it lost — the caller's 409.
   */
  putWorkspace(workspace: Workspace, ifVersion: number): Promise<boolean>;

  /** Insert a client secret (ADR-0013). Ids are fresh ULIDs and hashes of fresh secrets. */
  insertClientSecret(secret: ClientSecret): Promise<void>;
  /** Revoke a live secret: `false` when it is already revoked (or is not there). */
  revokeClientSecret(id: string, at: string, by: string): Promise<boolean>;
}
