# ADR-0008 — A service's own components call each other with signed internal requests

- **Status:** Accepted — chosen by the product owner, 2026-09-27
- **Date:** 2026-09-27
- **First use:** EP-39 — the `rim-recorder` worker handing finished files to RIM ([ADR-0007](0007-recorders.md))
- **Code:** `signInternal` / `verifyInternal` in [`@atlas/service-kit`](../../libs/service-kit/src/internal-auth.ts)

## Context

Every request so far enters through the gateway: it verifies the caller's token against IAM,
resolves the principal, and forwards the identity to the service in `x-atlas-*` headers, which the
service trusts because only the gateway can reach it (api-gateway.md §10). Authorization then
happens in the service with the caller's policy, **in the caller's home channel**.

ADR-0007's recorder worker breaks both assumptions. It is not a person and has no token; and one
worker records for many channels, while an upload through the gateway lands in the caller's home
channel. It must still hand each finished file to RIM — whose staging is RIM's own volume — and the
chunked upload (EP-15.1) is the right machinery for that. Something has to say "this request is
RIM's own worker", and the channel has to come from what is being recorded, not from who asks.

## Options

1. **Signed internal calls.** RIM and its worker share an HMAC key (a Kubernetes Secret). The worker
   calls `/internal/…` routes on RIM directly — the gateway routes only `/api/v1/…` and `/auth/…`, so
   they are unreachable from outside — signing the method, the path, a timestamp and the SHA-256 of
   the body. RIM refuses a missing, wrong or stale signature. The channel comes from the capture row
   the request names. The gateway document already names an "internal-header signing key".
2. **Kubernetes workload identity.** The worker presents its projected service-account token; RIM
   verifies it with the TokenReview API. No shared secret — but RIM needs RBAC to the Kubernetes API
   and depends on it at runtime for every hand-off.
3. **IAM service principals.** Client credentials in IAM, grants across channels, the worker using
   the normal gateway upload. The most general, and the largest change: IAM, the gateway's channel
   model and the public API.

## Decision

**Option 1**, scoped to calls between the components of ONE service (RIM and `rim-recorder` share
RIM's code, its Postgres schema and now a key).

- **The signature** is `HMAC-SHA256(key, METHOD \n PATH \n TIMESTAMP \n SHA256(BODY))`, hex, sent as
  `x-atlas-internal: v1,t=<unix seconds>,sig=<hex>`. The path includes the query string. A request
  more than **60 s** from the verifier's clock is refused, as is one signed with no current key.
  Comparison is constant-time.
- **Keys rotate without downtime:** the verifier accepts any key in its list, the signer uses the
  first. A key is at least 32 bytes. It is never logged, never a metric, never in an event.
- **Replay** inside the 60 s window is possible and deliberately tolerated: every internal operation
  is idempotent (a part sent again wins; completing an upload twice returns the same job), so a
  replay achieves nothing a retry would not. A non-idempotent internal operation would need a nonce
  and must say so in its own design.
- **Authority comes from the resource, not the caller.** An internal route acts for the channel of
  the capture it names, as the service's own actor (`rim-recorder`), and its writes are audited as
  that actor. It never takes a channel or a user from the request.
- **Transport:** in-cluster traffic is plain HTTP today; the signature authenticates, it does not
  encrypt. Service-to-service mTLS (architecture §5.3) remains the goal and would not replace this:
  it says which workload is talking, this says the request is one of ours and unaltered.

## Consequences

- The gateway never routes `/internal/`. A route added there by mistake would be caught by the
  service refusing unsigned requests, but the gateway's route table (in `main.ts`) is where the
  rule lives, and it is written down beside it.
- A new component pair that needs this adds its key to its own Secret; keys are not shared across
  services — a leaked RIM key reaches RIM's internal routes and nothing else.
- IAM service principals (option 3) are still the answer for a caller that is NOT part of the
  service it calls — a partner system, another service's workflow. This ADR does not cover them.

## Amendment — a reader of IAM (EP-25.3, 2026-10-16)

Notifications resolves a task offered to a group or a role when an inbox is READ (decided by the
product owner, 2026-10-16), so it asks IAM who a user is as an addressee:
`GET /internal/v1/users/{id}/principals` → their groups and every role they hold. The same shape as
HSM's read key (ADR-0009): a SEPARATE Secret, **`iam-read-keys`**, mounted into IAM (verifier) and
Notifications (signer) only, which IAM accepts on that route ALONE. A leaked key tells someone who
holds which role and group; it mints no token, reads no policy, changes nothing. Authority is the
user named; the answer is about that user only. Notifications caches it per user for 30 s and
forgets it on `permissions.changed` / `group.membership.changed`.

This is the "caller outside the service" case below for the second time (Scheduling → HSM was the
first). Each has been a narrow READ with its own key, which keeps the blast radius small, but a third
reader should bring option 3 — IAM service principals — back to the table rather than a third key.

## Amendment — a reader of MAM (EP-34.2, 2026-12-06)

Ingest carries a category (decided by the product owner, 2026-12-06): an upload, a watch folder or a
recorder may name the category its assets are filed in. Filing in a category is an `asset:write` on
its path that only MAM can judge, so RIM asks before any bytes —
`POST /internal/v1/ingest-category { channelId, categoryId, userId }` → 204 / 403 / 422 — signed with
a SEPARATE Secret, **`mam-read-keys`**, mounted into MAM (verifier) and RIM (signer) only, which MAM
accepts on that route ALONE. A leaked key tells someone whether a user may file in a category; it
writes nothing and reads no asset. MAM answers from the category and the named user's OWN policy.

**This is the third reader**, the point at which the paragraph above said option 3 should come back
to the table. It was weighed and NOT taken here: the product owner chose the intake check
(2026-12-06), and each reader is still one route, one read, one key, so the blast radius stays as
small as before. The cost is operational — five internal Secrets to create and rotate. The next
reader should not add a sixth key without that decision being made again explicitly; service
principals (option 3) remain the alternative.

## Amendment — the sixth reader is a service principal (2026-12-19)

The next reader came: Integration, reading a category's approved assets from MAM for custom
outbound feeds (EP-37.5). As the paragraph above required, the choice was made again, by the
product owner, and option 3 was taken: [ADR-0013](0013-service-principals.md), IAM service
principals calling MAM's public API through the gateway. No sixth key. The five keys above stay
until each is moved by a decision of its own.

## Revisit when

- A caller outside the service needs internal access (→ option 3).
- The cluster gets a service mesh with workload identity (→ option 2, or mTLS identities, may
  replace the shared key).
