# IAM — Identity & Access Management — Service Specification

> Users, groups, roles, permission rules, and authentication. Summary card:
> [Service Catalog §IAM](../03-service-catalog.md#iam--identity-and-access-management).
> Template: [services/README](README.md#spec-template).

## 1. Purpose & boundaries

IAM is the **source of truth for identity and authorization**. It manages users, groups, roles,
and permission rules; authenticates users; issues and revokes tokens; and answers "what may this
principal do?". It publishes the public keys and permission-change events that let every other
service enforce authorization **locally** without calling IAM on the hot path.

**In scope:** CRUD for users/groups/roles/rules; group membership; effective-permission
computation; password + token authentication; JWT access + refresh issuance, rotation, and
revocation; SSO federation (OIDC/SAML); MFA for privileged roles; the JWKS endpoint.

**Out of scope:** per-request enforcement at the resource level (each service does that using
IAM-issued tokens + its own resource checks); UI; audit storage (IAM emits, [Logging](logging-analytics.md)
stores); channel/tenant data (IAM records which channels a principal may act in, but domain
data is owned by the domain services).

## 2. Requirements covered

- [FR-IAM-1…11](../../requirements/05-functional-requirements.md#iam) in full — CRUD, group
  membership, additive rules on users *and* groups, the **union** effective-permission model,
  JWT access+refresh, resource/department-scoped checks, revocation within one TTL, SSO, MFA,
  and the optional explicit-deny model (Post).
- Underpins [FR-UI-5](../../requirements/05-functional-requirements.md#studio),
  [FR-LOG-2](../../requirements/05-functional-requirements.md#analytics) (permission-filtered
  log visibility), and every service's authorization.
- NFR: [NFR-SEC-2](../../requirements/06-non-functional-requirements.md#security--privacy)
  (token model), [NFR-SEC-3](../../requirements/06-non-functional-requirements.md#security--privacy)
  (defense in depth).

## 3. Domain model

> Full entity/field model: **[Data Model §4](../data-model.md#4-the-identity-aggregate)** ·
> authorization semantics: **[Authorization Model](../authorization-model.md)**.

| Entity | Key fields | Store |
|--------|-----------|-------|
| **User** | id, username, name, email?, state (active/disabled/locked/pending), channelIds[], **permVersion**, lastPasswordChange, mustChangePassword, failedLoginCount, lockedUntil?, **lastLogin, lastIp**, mfaEnrolled, idpProvider/idpSubject?, avatarRef?, audit | Relational |
| **Credential** | userId, hash (argon2id), algorithm, updatedAt — separate row; absent for pure-SSO users | Relational |
| **UserPreferences** | userId, locale, timezone, theme, workspaceLayout | Relational |
| **Group** | id, channelId?, name, description | Relational |
| **Membership** | userId, groupId | Relational (join) |
| **Role** | id, name, description (a named bundle of rules) | Relational |
| **Rule** (grant) | id, effect, permissions[], scope{channelIds, categoryPaths, states, ownedOnly}, fieldGroups[] — contract: [`policy-rule.schema.json`](../schemas/policy-rule.schema.json) | Relational |
| **Assignment** | subject (userId **or** groupId), roleId **or** ruleId | Relational |
| **RefreshToken** | id, userId, hash, familyId, expiresAt, revokedAt, rotatedFrom | Relational + cache |
| **LoginEvent** | id, userId, at, ip, userAgent, result (success/failure/mfa) — append-only; source of `lastLogin`/`lastIp` | Relational |

Credentials are stored as salted hashes (e.g. argon2id) or delegated entirely to an external
IdP; IAM never stores plaintext secrets.

### 3.1 Effective permissions (normative)
Per [FR-IAM-4](../../requirements/05-functional-requirements.md#iam): for user `U` in groups
`G1…Gn`, `effective(U) = rules(U) ∪ rules(G1) ∪ … ∪ rules(Gn)` (flattened through roles). Grants are
**additive**; the base model has **no deny** (explicit deny is the Post-v1.0
[FR-IAM-11](../../requirements/05-functional-requirements.md#iam) option). A request is authorized iff
a matching grant covers the required permission **and** every scope predicate holds for the resource
(channel, **category subtree** by path prefix, state, ownership) — and, for writes, the **field group**.

The policy is **compiled once per `permVersion`**, served by `/users/me/effective-permissions`, and
evaluated by **one shared function used by both the services and Studio**. Full semantics, the grant
contract, and the starter roles: **[Authorization Model](../authorization-model.md)**.

## 4. Public API

> **Contracts:** REST → [OpenAPI stub](../openapi/iam.yaml) · events → [payload schemas](../schemas/).

| Method | Path | Purpose | Authz |
|--------|------|---------|-------|
| `POST` | `/auth/login` | Authenticate; returns access + refresh (or triggers MFA/SSO). | Public |
| `POST` | `/auth/refresh` | Rotate refresh, mint new access. | Valid refresh |
| `POST` | `/auth/logout` | Revoke the refresh-token family. | Valid refresh |
| `GET` | `/auth/sso/{provider}` · `/auth/sso/{provider}/callback` | OIDC/SAML federation. | Public |
| `GET` | `/.well-known/jwks.json` | Public keys for local JWT validation. | Public |
| `GET/POST/PATCH/DELETE` | `/users`, `/groups`, `/roles`, `/rules` | Administration. | Admin scopes |
| `POST/DELETE` | `/groups/{id}/members` | Manage membership. | Admin scopes |
| `GET` | `/users/{id}/effective-permissions` | Resolved permission set (also used by [WebSocket](websocket.md)). | Admin / self |

## 5. Messaging

- **Emits:** `user.created`, `user.updated`, `permissions.changed` (bumps permission-version;
  consumed by the [gateway](api-gateway.md) cache and [WebSocket](websocket.md) for live
  re-check), `group.membership.changed`.
- **Consumes:** none for identity truth (IAM is the source). It may consume nothing on the
  domain bus beyond health.

No broker commands — auth is synchronous request/response.

## 6. Key flows

### 6.1 Login → token issuance

```mermaid
sequenceDiagram
    participant S as Studio
    participant IAM
    participant IdP as External IdP
    S->>IAM: POST /auth/login (credentials)
    alt SSO configured
        IAM->>IdP: OIDC/SAML
        IdP-->>IAM: assertion
    end
    IAM->>IAM: Verify; MFA if required by role
    IAM->>IAM: Mint access (5–15 min) + refresh (rotating)
    IAM-->>S: access + refresh + permissionVersion
```

### 6.2 Revocation within one TTL
Revoking a rule/role/refresh token bumps the user's **permission-version** and emits
`permissions.changed`. Access tokens carry the version claim; the gateway/services reject a
token whose version is stale on its next request — so revocation bites within one access-token
TTL ([FR-IAM-8](../../requirements/05-functional-requirements.md#iam)) without a per-request
IAM call. Refresh rotation uses a **family id** so reuse of a rotated token revokes the whole
family (theft detection).

## 7. Dependencies

- **Relational store** — identity system of record; **cache/Redis** — token + permission-
  version lookups.
- **Vault** — signing keys (asymmetric; private key never leaves IAM), credential pepper.
- **External IdP (optional)** — OIDC/SAML for SSO ([FR-IAM-9](../../requirements/05-functional-requirements.md#iam)).
- **Broker** — publish `permissions.changed`.

## 8. Scaling & performance

- **Stateless API replicas**; validation elsewhere is local (JWKS), so IAM is *not* on the
  per-request hot path — it is hit at login, refresh, and admin operations.
- Effective-permission resolution is cached and recomputed on membership/rule changes.
- Critical for availability (login gates everything) → HA at v1.0
  ([NFR-AVAIL-2](../../requirements/06-non-functional-requirements.md#availability)).

## 9. Failure modes & degradation

| Failure | Effect | Mitigation |
|---------|--------|-----------|
| IAM down | No new logins/refreshes; **existing access tokens still work** until expiry (local validation) | HA replicas; short outage tolerated because validation is decentralized. |
| JWKS unreachable | Services can't refresh keys | Long key TTL + cached keys; slow rotation. |
| External IdP down | SSO logins fail | Optional local-auth fallback for break-glass admin. |
| Cache down | Slower permission resolution | Recompute from relational; degrade latency, not correctness. |

## 10. Security & data sensitivity

- The **most security-sensitive service.** Asymmetric JWT signing (private key vault-held,
  public via JWKS); short access TTL (5–15 min) + rotating, revocable refresh with reuse
  detection; argon2id password hashing; MFA for privileged roles
  ([FR-IAM-10](../../requirements/05-functional-requirements.md#iam)).
- Login credentials and refresh tokens are **PII/secret**; audited on every change
  ([NFR-SEC-7](../../requirements/06-non-functional-requirements.md#security--privacy)).
- Per the [stack escape-hatch policy](../03-service-catalog.md#recommended-implementation-stack),
  auth-critical code gets **more** review, not AI-fast-tracked
  ([Resourcing §8](../../roadmap/09-resourcing-estimates.md#ai-assisted-development)).

## 11. Configuration

Access/refresh TTLs; password policy; MFA policy per role; SSO provider config (per tenant);
key rotation schedule; lockout/backoff thresholds; whether explicit-deny
([FR-IAM-11](../../requirements/05-functional-requirements.md#iam)) is enabled for a customer.

## 12. Observability

- **Metrics:** login success/failure rate, MFA challenges, token issue/refresh/revoke counts,
  permission-resolution latency, active refresh families.
- **Logs/audit:** every auth event and grant change (actor, subject, before/after) → the audit
  spine.
- **Alerts:** auth-failure spikes, refresh-reuse detections, unusual admin grant activity.

## 13. Implementation notes

- **Node.js + NestJS** (structured control-plane CRUD). `jose` for JWT/JWKS, `passport` +
  provider strategies for OIDC/SAML, `argon2` for hashing, `ioredis` for the token/version
  cache, Prisma/`pg` for the relational store.
- Publish JWKS with cache headers; keep two active keys during rotation.
- No CPU-bound work → no native escape hatch.
- **As built (ADR-0014, #736):** NestJS on the Fastify adapter, inside `@atlas/service-nest`'s
  shell: the auth, internal, users, groups, roles and studio-settings controllers serve the stub's
  37 operations, held to [`iam.yaml`](../openapi/iam.yaml) by a test; the signed principals read is
  `ReadKeyGuard`. Since the port IAM adopts an inbound correlation id only when it is a ULID, the rule
  decided in #306 (behind the gateway it always is).
- **As built (EP-10.4):** Fastify (until ADR-0014); `jose` and argon2id as
  planned; **Postgres behind an `IamStore` port** with a `node:sqlite` double and one conformance
  suite ([`apps/iam`](../../../apps/iam/)). No Redis: the compiled policy is cached by its
  consumers against `permVersion`, and the token family lives in Postgres with a unique index on
  the token hash. Rotation is an atomic claim (`UPDATE … WHERE revoked_at IS NULL`, counted), which
  is what makes a concurrent replay a detected reuse rather than a second valid session. Roles and
  groups are stored documents keyed by id — a group references roles by id, so editing a role edits
  it everywhere. `channel_id` is nullable on roles and groups: NULL is platform-wide (the starter
  roles), the exception to the every-row rule, recorded here.
- **As built (EP-10.4 part 2, EP-10.6):** the administration surface (§4) is `IamAdmin`, every
  operation `canEnforce`d for `user:admin` in the row's channel; a platform-wide row needs an
  unscoped grant, and a rule an admin writes cannot reach beyond the channels they administer.
  IAM runs an **outbox relay**: a grant, a membership, a role edit and a disable write their rows,
  the `audit.recorded` delta and `permissions.changed` (§5) in one transaction — one event per
  affected user, a role edit reaching every holder directly or through a group. The broker is not
  a readiness dependency: login keeps working while the events wait.

## 13a. Internal: who a user is as an addressee (EP-25.3)

`GET /internal/v1/users/{id}/principals` — a user's groups and every role they hold, directly or
through a group — for Notifications, which resolves a task offered to a group or a role when an inbox
is read (notifications.md §13b). Signed with **`iam-read-keys`** (ADR-0008, amended 2026-10-16), a
READ key that opens this route and nothing else: no token is minted, no policy read, nothing changed.
An unknown or disabled user is a 404. Never routed by the gateway.

## 13b. As built — EP-30.4, moving a session to another channel

`POST /auth/channel { refreshToken, channelId }` — a refresh whose new access token is for
`channelId`: the refresh token rotates exactly as on `/auth/refresh` (same family; a reuse revokes
it), and the refresh-token row now carries the session's channel (`channel_id`, nullable — a token
from before reads as the user's home), so later refreshes stay there. Allowed by
`channelSwitchRefusal` ([authorization-model §5b](../authorization-model.md#5b-moving-a-session)):
home always; no home channel (a platform principal) anywhere; otherwise only a channel a rule names,
and only when no rule is unscoped. Refused (403, 422) BEFORE the token is claimed, so a refusal
spends nothing. A login starts in the home channel.

## 13c. The `studio` settings area — Studio's look (EP-30.5, decided 2026-12-05)

IAM serves **`/settings/studio`**: the presentation half of **UserPreferences** (§3), through
EP-33.2's machinery rather than a table of its own ([configuration §11](../configuration-and-reference-data.md#11-as-built--ep-332-settings-rows-and-configchanged)).
IAM was given the shared `settings` table (its schema, both adapters, the conformance case); the
descriptors are in [`studio-settings.ts`](../../../apps/iam/src/studio-settings.ts); a write commits
the row, its `audit.recorded` (entity `setting`, `studio.<key>@<level>[:<scopeId>]`) and its
`config.changed` in one transaction, on the channel's subject (a platform value on `platform`).

- **Open to read.** Every value is presentation a person needs before Studio is usable, so the area
  is read by anyone signed in, not only `config:read` (`@atlas/settings`'s `openRead`, which refuses
  an area holding a `sensitive` setting). Writing is unchanged: `config:admin` in the channel for a
  channel value, an unscoped one for the platform's, nothing for a person's own.
- **`brand.accentLight` / `brand.accentDark`** (`channel` scope): a `#rrggbb` accent per palette,
  unset by default (Studio's own). Beyond the descriptor's pattern, IAM refuses an accent with less
  than **4.5:1** contrast against its palette's background (`#ffffff`, `#1f1f1f`) — the accent is
  link and label text, not only fill — a 422 whose `details.problems` names the key, which Studio's
  generated Settings view shows under the level.
- **`content.language`** (EP-45.11, `channel` scope): the language the channel's people write in, a
  BCP 47 tag (`fa`, `pt-BR`), unset by default. It is the last word on the language of a text, after
  the asset and its categories ([data model §2.7c](../data-model.md#27c-as-built--the-language-of-a-text-ep-4511)).
  It sits here, and not in MAM's settings, because everyone signed in needs it before the first title
  is shown and this is the area all of them may read.
- A session with no channel (a platform principal) reads the platform's values alone and cannot
  write a channel value.
- **`theme.mode`** (EP-30.6, `user` scope): `system` (the default — the OS's light or dark),
  `light`, `dark`, `high-contrast` or `high-contrast-light` (the design kit's fourth palette, #763,
  a one-option change the product owner allowed during the backend freeze). A person's own value needs no grant; the platform or a channel
  may set the default a person has not overridden. A person's row follows them into every channel
  — the shared table's `user` rows are no longer filtered by the channel they were written in
  (configuration §11).

## 13d. A person's Studio workspace (EP-30.7, decided 2026-12-05)

`GET`/`PUT /users/me/workspace?version=` — the caller's open tabs, editor groups and side bar
(FR-UI-3), one per person **per channel** (the token's subject and channel; `''` for a session with
none), in IAM's `workspaces` table. A document Studio writes and IAM keeps without reading it
(an object, at most 64 KiB). The caller's own, always: no permission, nobody else's. Compare-and-set
on `version` (0 for a first save); a stale one is a 409 whose `details.version` is the current.

**Not audited, and no event** — the one write in IAM that is neither (decided 2026-12-05): it is
presentation state that nothing consumes, and every tab opened would otherwise be a line in the
audit log. With §13c this is **UserPreferences** (§3) as built: the theme in the `studio` settings
area, the workspace layout here; locale and timezone stay in the browser for now.

## 13e. The first administrator (#711)

No account ships, and every admin route needs `user:admin`, so the first administrator cannot come
through the API. It comes from a command in IAM's image, run in the pod with the pod's own database
credentials — the authority is whoever can `kubectl exec` there:

```sh
printf '%s' "$PASSWORD" | kubectl -n atlas exec -i deploy/iam -- node apps/iam/src/bootstrap-admin.ts <username> <home-channel>
```

`IamAdmin.bootstrapAdministrator` creates the user (password ≥ 12 characters, on stdin) with the
`administrator` starter role (`*:*`, unscoped) and writes what `createUser` + `createAssignment` would:
`user.created`, `permissions.changed`, and an `audit.recorded` for each of the two revisions — with
the actor `{ kind: 'service', id: 'iam-bootstrap' }`, since no person exists yet to name. The running
IAM's relay publishes them. It is **refused** once anyone holds `administrator`, directly or through a
group; further accounts are made in Studio. Two bootstraps racing could both pass that check — it is
run by hand, once, and a second account would be plain in Studio and the audit log.

The dev cluster's `ATLAS_SEED_*` accounts are a different thing: channel-scoped test grants for the
suites, never set in production.

## 13f. Service principals (ADR-0013, 2026-12-19)

A service calls another service's PUBLIC API as itself, through the gateway, with a token
([ADR-0013](../../adr/0013-service-principals.md)). In IAM that is three things:

- **A user record of `kind: 'service'`.** `kind` is `user` (the default, absent on older rows) or
  `service`, set at creation and never changed. A service principal's username starts `svc-`
  (`svc-integration`) and only a service principal's does, so the two can never be confused. It
  never holds a password: a create or a patch with one is a 422, and `/auth/login` refuses it like
  any account without a credential. It holds grants exactly as a person does (assignments, groups,
  roles), so `effective-permissions`, `permVersion` and `permissions.changed` work unchanged.
- **Client secrets** (`client_secrets`, both adapters): `POST /api/v1/users/{id}/client-secrets`
  issues `asc_` + 32 random bytes in base64url, shown once (`no-store`), stored as SHA-256 with an
  8-character `prefix` and an optional `label`. At most **two live** (rotation: issue, deploy,
  revoke the old); revoked, never deleted; each issue and revocation is an `audit.recorded` of
  entity `client-secret` (revision 1, then 2) whose delta carries no hash. Only a `service` principal
  has secrets (422 otherwise). The admin rules are the user's: `user:admin` in the principal's
  channel, unscoped for a platform-wide one.
- **`POST /auth/token { clientId, clientSecret, channelId }`** — the principal's id, a live secret
  and the channel it acts in. It answers `{ accessToken, expiresIn: '5m', permVersion }`: the
  ordinary access token with `kind: 'service'`, for that channel, and no refresh token. Every
  refusal is the SAME 401 — unknown id, a person's id, a wrong or revoked secret, a principal not
  `active`, or no grant in the channel (an unscoped grant counts as one everywhere) — so the route
  confirms nothing to a prober. A malformed body is a 422. Each answer is a `LoginEvent`
  (`reason: client credentials`), so the login history shows services too.

The gateway gives a `kind: 'service'` token its own per-principal quota
(`ATLAS_SERVICE_PRINCIPAL_RATE_LIMIT`, default 3000 per window), because one principal does many
partners' work; the per-address limit still applies (api-gateway.md §10).

## 14. Open questions / future

- Explicit deny-rule semantics if a customer requires them ([FR-IAM-11](../../requirements/05-functional-requirements.md#iam)).
- Fine-grained attribute-based rules (ABAC) vs. the current department/resource scoping.
- SCIM provisioning from enterprise IdPs; service-account/API-key lifecycle for
  [Integration](integration-feeds.md) partners.

---
_Related: [API Gateway](api-gateway.md) · [WebSocket](websocket.md) ·
[NFR §Security](../../requirements/06-non-functional-requirements.md#security--privacy)._
