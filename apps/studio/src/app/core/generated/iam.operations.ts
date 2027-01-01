// GENERATED FROM docs/architecture/openapi/iam.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: IAM's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

/**
 * Every operation in iam.yaml: method, the path as the gateway serves it, and its path
 * parameters. Studio's `ApiClient` builds each request from one of these entries.
 */
export const IamOperations = {
  /** Authenticate; returns access + refresh (or triggers MFA/SSO) */
  login: { method: 'POST', path: '/auth/login', params: [] },
  /** A service principal trades a client secret for a 5-minute access token in one channel */
  serviceToken: { method: 'POST', path: '/auth/token', params: [] },
  /** Rotate the refresh token and mint a new access token */
  refresh: { method: 'POST', path: '/auth/refresh', params: [] },
  /** Move the session to another channel - a refresh whose access token is for channelId */
  switchChannel: { method: 'POST', path: '/auth/channel', params: [] },
  /** Revoke the refresh-token family */
  logout: { method: 'POST', path: '/auth/logout', params: [] },
  /** Public keys for local JWT validation (served at root, not /api/v1) */
  getJwks: { method: 'GET', path: '/.well-known/jwks.json', params: [] },
  /** The users the caller may administer, by id (keyset) */
  listUsers: { method: 'GET', path: '/api/v1/users', params: [] },
  /** Create a user (user:admin in its channel); emits user.created */
  createUser: { method: 'POST', path: '/api/v1/users', params: [] },
  /** The caller's Studio workspace in their channel - layout null and version 0 until the first save */
  getMyWorkspace: { method: 'GET', path: '/api/v1/users/me/workspace', params: [] },
  /** Replace the caller's workspace - version is the one read (0 for a first save); a stale one is a 409 whose details name the current */
  putMyWorkspace: { method: 'PUT', path: '/api/v1/users/me/workspace', params: [] },
  /** Get a user */
  getUser: { method: 'GET', path: '/api/v1/users/{id}', params: ['id'] },
  /** Update a user's profile, state or password; emits user.updated */
  updateUser: { method: 'PATCH', path: '/api/v1/users/{id}', params: ['id'] },
  /** A service principal's client secrets, revoked ones too, newest first — no secrets */
  listClientSecrets: { method: 'GET', path: '/api/v1/users/{id}/client-secrets', params: ['id'] },
  /** Issue a client secret — shown in this answer and never again; 409 at two live */
  issueClientSecret: { method: 'POST', path: '/api/v1/users/{id}/client-secrets', params: ['id'] },
  /** Revoke a client secret at once; kept, never deleted; revoking twice is a 409 */
  revokeClientSecret: {
    method: 'POST',
    path: '/api/v1/users/{id}/client-secrets/{secretId}/revoke',
    params: ['id', 'secretId'],
  },
  /** The user's direct grants — roles by id and inline rules */
  listAssignments: { method: 'GET', path: '/api/v1/users/{id}/assignments', params: ['id'] },
  /** Grant a role or a rule to the user; emits permissions.changed */
  createAssignment: { method: 'POST', path: '/api/v1/users/{id}/assignments', params: ['id'] },
  /** Revoke a grant; emits permissions.changed */
  deleteAssignment: {
    method: 'DELETE',
    path: '/api/v1/users/{id}/assignments/{assignmentId}',
    params: ['id', 'assignmentId'],
  },
  /** The compiled policy (union of user + group rules, flattened through roles, FR-IAM-4) */
  getEffectivePermissions: {
    method: 'GET',
    path: '/api/v1/users/{id}/effective-permissions',
    params: ['id'],
  },
  /** The groups the caller may administer — the channel's, and the platform-wide ones */
  listGroups: { method: 'GET', path: '/api/v1/groups', params: [] },
  /** Create a group */
  createGroup: { method: 'POST', path: '/api/v1/groups', params: [] },
  /** A group, with its members */
  getGroup: { method: 'GET', path: '/api/v1/groups/{id}', params: ['id'] },
  /** Change a group's name, rules or roles; a grant change reaches every member */
  updateGroup: { method: 'PATCH', path: '/api/v1/groups/{id}', params: ['id'] },
  /** Delete a group; every member is removed first (group.membership.changed each) */
  deleteGroup: { method: 'DELETE', path: '/api/v1/groups/{id}', params: ['id'] },
  /** The members' user ids */
  listGroupMembers: { method: 'GET', path: '/api/v1/groups/{id}/members', params: ['id'] },
  /** Add a user to a group; emits group.membership.changed and permissions.changed */
  addGroupMember: { method: 'POST', path: '/api/v1/groups/{id}/members', params: ['id'] },
  /** Remove a user from a group; emits group.membership.changed and permissions.changed */
  removeGroupMember: { method: 'DELETE', path: '/api/v1/groups/{id}/members', params: ['id'] },
  /** The roles the caller may administer — the channel's, and the platform-wide starter roles */
  listRoles: { method: 'GET', path: '/api/v1/roles', params: [] },
  /** Create a role — a named bundle of rules */
  createRole: { method: 'POST', path: '/api/v1/roles', params: [] },
  /** A role */
  getRole: { method: 'GET', path: '/api/v1/roles/{id}', params: ['id'] },
  /** Change a role's name or rules; a rule change reaches every holder, directly or through a group */
  updateRole: { method: 'PATCH', path: '/api/v1/roles/{id}', params: ['id'] },
  /** Delete a role that nothing holds; 409 while an assignment or group still carries it */
  deleteRole: { method: 'DELETE', path: '/api/v1/roles/{id}', params: ['id'] },
  /** Who holds this role — directly, and through which groups */
  listRoleHolders: { method: 'GET', path: '/api/v1/roles/{id}/holders', params: ['id'] },
  /** Studio's settings (the channel's brand and the language it writes in, the person's theme) resolved for the caller - readable by anyone signed in */
  getStudioSettings: { method: 'GET', path: '/api/v1/settings/studio', params: [] },
  /** Set one level - compare-and-set on version, validated from the descriptor (and a brand accent held to 4.5:1 contrast against its palette's background), audited and announced (config.changed) in one transaction. */
  putStudioSetting: { method: 'PUT', path: '/api/v1/settings/studio/{key}', params: ['key'] },
  /** Reset one level to inherited - the same permission and compare-and-set as a write */
  resetStudioSetting: { method: 'DELETE', path: '/api/v1/settings/studio/{key}', params: ['key'] },
  /** Who a user is as an addressee: their groups, and every role they hold (signed; read-only) */
  userPrincipals: { method: 'GET', path: '/internal/v1/users/{id}/principals', params: ['id'] },
} as const;

export type IamOperation = keyof typeof IamOperations;
