# ADR-0013 — Service principals: a service calls another service's public API as itself

- **Status:** Accepted (2026-12-19, by the product owner, as written). Chosen over a sixth ADR-0008
  key for the first caller, Integration's custom feeds (EP-37.5 part 2). The product owner also
  chose that its PR merges on green CI like any other, with the IAM part flagged for a review by
  people afterwards.
- **Supersedes:** nothing yet. ADR-0008's five keys stay until each is migrated on its own decision.

## Context

ADR-0008 gave each service-to-service READ its own signed key, accepted on one internal route. Five
Secrets carry them today (`rim-internal-keys`, `hsm-internal-keys`, `hsm-read-keys`, `iam-read-keys`,
`mam-read-keys`), and its last amendment says the next reader must not add a sixth without deciding again; the
alternative it names is option 3, IAM service principals.

The next reader is Integration. A `custom` outbound feed publishes a category subtree's APPROVED
assets to a partner, and the product owner decided (2026-12-19) that Integration reads them from MAM
when the partner pulls, not from a copy of its own. Unlike the earlier readers this is not a yes/no
check: it reads asset metadata, so a key would be the widest yet. And MAM already has the read, as a
public, authorized, per-asset-checked API (`GET /api/v1/assets?categoryId&subtree`).

## Decision

**A service is an IAM principal, holds grants like a person, and calls another service's PUBLIC API
through the gateway with an access token.** Nothing new is trusted: the gateway verifies the token as
it verifies Studio's, the called service resolves the caller's policy from IAM as it does for a
user, and `canEnforce` decides per resource. The called service needs no change.

1. **The principal is a user record of kind `service`** (`kind: 'user' | 'service'`, default
   `user`), username `svc-<service>`, e.g. `svc-integration`. It has no password and cannot use
   `/auth/login`, `/auth/refresh` or `/auth/channel`. Everything that already works by user id works
   for it unchanged: assignments, groups, roles, `effective-permissions`, `permVersion`, audit
   history. Studio's user list shows the kind.
2. **Its credential is a client secret**, issued by an administrator
   (`POST /api/v1/users/{id}/client-secrets`, `user:admin`): `asc_` and 32 random bytes in
   base64url. It is shown ONCE (`no-store`) and stored as SHA-256, the outbound feed keys' rules
   (integration-feeds §13.8): at most two live (rotate by issuing, deploying, then revoking), revoked
   and never deleted, each issue and revocation audited. A secret is accepted only for a principal of
   kind `service` in state `active`.
3. **Tokens: `POST /auth/token { clientId, clientSecret, channelId }`** answers an access token for
   ONE channel, and only if the principal holds some grant there (otherwise the same 401 as a bad
   secret). The token is the ordinary access token (same keys, same claims) with `kind: 'service'`
   and a **5-minute** lifetime; there is no refresh token, because the service holds its secret and
   asks again. Authority comes from the resource (ADR-0008's rule, kept): a service asks for the
   channel of what it is acting on, e.g. the feed's.
4. **Calls go through the gateway**, in-cluster (`http://api-gateway:8080`), with
   `Authorization: Bearer`. The gateway's per-principal quota applies; a service principal has its
   own, higher limit (`ATLAS_SERVICE_PRINCIPAL_RATE_LIMIT`, default 3000 per window), because one principal
   does many partners' work.
5. **Least privilege is a grant, not code.** `svc-integration` holds `asset:read` with
   `states: ["approved"]` on the channels that publish custom feeds, so MAM hides everything else
   asset by asset. A leaked secret reads approved asset metadata in those channels, within five
   minutes of its last token after revocation, and nothing else.
6. **Writes by a principal are audited with `actorKind: 'service'`.** Reads are not audited, as for
   people.
7. **Delivery:** the secret goes into a Secret (`integration-client-secret`, key `clientSecret`) that
   only that service mounts, with the principal's id as config. The deployment guide gains the step;
   a service without it reports custom feeds as not configured (409) and does everything else.

## Consequences

- One mechanism for every future service-to-service read or write, reviewed once: the gateway's
  verification and the evaluator's `canEnforce`, both already the most-tested code here.
- IAM grows a principal kind, a client-secret store and a token route. That is IAM token minting:
  **correctness-critical, to be reviewed by people before merge** (AGENTS.md §5.7's spirit; it is
  adjacent to the evaluator, not the evaluator).
- A service's call costs a gateway hop and, once per five minutes per channel, a token request.
- The five ADR-0008 keys remain. Each can move to a principal later, one decision each.

## Not decided here

- mTLS or workload identity (ADR-0008's option 2) — still the goal for "which pod is talking".
- Partner-facing API clients (EP-40's service accounts for third parties) — this is for Atlas's own
  services only; a partner keeps its feed key.
