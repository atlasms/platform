# WebSocket Service (Pusher) — Service Specification

> Permission-aware fan-out of platform events to Studio clients. Summary card:
> [Service Catalog §WebSocket](../03-service-catalog.md#32-websocket-service-pusher). Template:
> [services/README](README.md#spec-template).

## 1. Purpose & boundaries

The WebSocket service turns internal broker **events** into **live client updates** for Studio,
filtered by each connection's permissions. It is the mechanism behind "the UI updates without a
refresh". Like the gateway it holds **no domain logic** — it is a permission-aware fan-out with
backpressure, reconnection, and resume.

**In scope:** authenticated WSS connections; subscription management (public + private
channels); permission filtering of every outbound message; backpressure and slow-consumer
handling; reconnect/resume with missed-message replay within a window; presence (optional).

**Out of scope:** producing events (services do); persisting events (the broker/[Logging](logging-analytics.md)
do); business decisions about *what* changed; email/push delivery (that is
[Notifications](notifications.md), which may *use* this service for the live channel).

## 2. Requirements covered

- [FR-PLat-6](../../requirements/05-functional-requirements.md#platform) — stream live changes
  on public and private channels.
- [FR-UI-4](../../requirements/05-functional-requirements.md#studio) — Studio reflects live
  changes without manual refresh.
- Live delivery path for [FR-MSG-4](../../requirements/05-functional-requirements.md#messaging)
  (notifications live via WebSocket).
- NFR: [NFR-PERF-3](../../requirements/06-non-functional-requirements.md#performance)
  (event→client < 1 s), [NFR-AVAIL-7](../../requirements/06-non-functional-requirements.md#availability)
  (graceful degradation → Studio falls back to polling),
  [NFR-PERF-8](../../requirements/06-non-functional-requirements.md#performance) (≥100
  concurrent users).

## 3. Domain model

Connection/subscription state only — all ephemeral and rebuildable:

| State | Store | Notes |
|-------|-------|-------|
| Connection registry | In-memory per node + Redis presence | Which `connectionId` (user, channelId, node) is live. |
| Subscriptions | In-memory per node | Channels each connection is subscribed to, after permission check. |
| Resume cursors | Redis (short TTL) | Last-delivered message id per connection for replay on reconnect. |
| Fan-out routing | Derived | Broker subject → set of eligible connections. |

**Channel model.** *Public* channels carry data everyone in a `channelId`/tenant may see (new
media, schedule changes). *Private* channels are per-user streams (their messages, task
updates, their job progress). Eligibility is computed from the user's **effective permissions**
([FR-IAM-4](../../requirements/05-functional-requirements.md#iam)) at subscribe time and
re-checked on `permissions.changed`.

## 4. Public API

> **Contracts:** REST → [OpenAPI stub](../openapi/websocket.yaml) · events → [payload schemas](../schemas/).

Primarily a WSS endpoint, plus minimal HTTP for ops:

| Method | Path | Purpose | Authz |
|--------|------|---------|-------|
| `GET` (Upgrade) | `/ws` | Establish a WSS connection (access token in the upgrade). | Access token |
| `GET` | `/healthz`, `/readyz` | Health. | None |
| `GET` | `/ws/stats` | Connection/fan-out metrics (internal). | Service/admin |

**Client protocol (over WSS), JSON frames:**

| Frame | Direction | Purpose |
|-------|-----------|---------|
| `subscribe` / `unsubscribe` | client→server | Join/leave a public channel the user may see. |
| `event` | server→client | A permitted domain event (envelope-derived). |
| `progress` | server→client | Best-effort progress (transcode %, restore ETA). |
| `resume` | client→server | Reconnect with last message id → server replays the gap. |
| `ping`/`pong` | both | Heartbeat; drives slow-consumer detection. |

## 5. Messaging

- **Consumes** (broadcast subscriber): `asset.updated`, `asset.ready`, `taxonomy.updated`,
  `transcode.progress`, `restore.completed`, `schedule.updated`, `message.sent`,
  `task.created`/`task.updated`, `notification.raised`, `permissions.changed`, and any event
  Studio renders live. It is the largest fan-out consumer in the
  [broker topology](../04-messaging-and-data.md#2-broker-topology).
- **Emits** nothing to the domain bus (it is a sink→client). It may emit
  connection metrics to [Logging](logging-analytics.md).

Progress messages are consumed from **best-effort** subjects and may be dropped under load —
they drive progress bars, not state ([Messaging §1](../04-messaging-and-data.md#1-messaging-model)).

**Who receives a subject** is decided by its domain (`atlas.<channel>.<domain>.…`): the reader
must hold `<domain>:read` in that channel — except where the domain's data is read under another
grant everywhere else, and the socket must agree with the API. `transcode` (MTS's jobs) and `file`
(HSM's `file.placed`/`file.moved`) are an asset's file set, read under `asset:read` on the `files`
field group, as MAM's `GET /assets/{id}/files` and the audit log's history of both are. Neither
`transcode:read` nor `file:read` exists in any catalogue or role; under the default rule their
messages reached nobody (`DOMAIN_READ` in `eligibility.ts`; #384).

**Never sent live (#833, decided 2026-12-31).** An `audit.recorded` is a record for the audit log,
not a live update, and no connection receives one, whatever its grants. It carries the changed
fields' whole values, before and after, and who may read them depends on the entity it names: only
[Logging](logging-analytics.md)'s API decides that. A screen refreshes on the change's own event
(`asset.updated`, `schedule.updated`, `config.changed`), which is read as it always was. A
subscription that names the domain (`atlas.<ch>.audit.>`) is refused, and one over the whole channel
never delivers it. It is a rule of its own, `NEVER_LIVE` in `eligibility.ts`, checked after tenant
isolation and before any other: a permission left undefined refuses nobody who holds `*:*`.

**Channel-wide messages (EP-22.11, decided 2026-10-13).** A short, explicit list of subjects
reaches EVERY authenticated user of the channel, whatever their grants — after tenant isolation,
never instead of it: today only `workflow.changed`, because active workflows are visible to everyone
in the channel and every client keeps a copy of BMS's catalog that this event tells it to refresh.
Every other `workflow.*` event stays under `workflow:read`, and a pattern over the whole domain
(`atlas.<ch>.workflow.>`) still needs it. `CHANNEL_WIDE` in `eligibility.ts`.

**Private per-user streams (decided 2026-10-12, EP-25.7).** A message meant for one person — a
notification, a direct message, a task assigned to them — names its recipient
(`recipientUserId` in the envelope's payload) and is delivered **only** to connections
authenticated as that user. It is an identity match, not a permission: no grant, however wide,
lets another user's socket receive it, and an admin reads someone else's inbox (if ever) through
the API, audited, never over the socket. It is its own rule in `eligibility.ts`, checked before the
domain rule, and — being a new eligibility rule — its PR is held for the product owner's security
review rather than self-merged.

## 6. Key flows

### 6.1 Subscribe + deliver

```mermaid
sequenceDiagram
    participant C as Studio client
    participant WS as WebSocket service
    participant B as Broker
    C->>WS: WSS upgrade (access token)
    WS->>WS: Validate token, resolve effective permissions
    C->>WS: subscribe(channel: "ch12.assets")
    WS->>WS: Permitted? add subscription
    B-->>WS: event asset.updated (ch12)
    WS->>WS: Filter: which connections may see this?
    WS-->>C: event frame
```

### 6.2 Reconnect & resume
On drop, the client reconnects and sends `resume(lastMessageId)`. The service replays buffered
messages after that id from the Redis-backed window (bounded, e.g. last N seconds/messages); if
the gap exceeds the window it instructs the client to **re-sync via REST** and resubscribe.
If the socket is unavailable entirely, Studio **falls back to polling**
([NFR-AVAIL-7](../../requirements/06-non-functional-requirements.md#availability)).

**As built (EP-09.4).** There is no replay window — `resume` needs Redis, which was deferred
(ADR-0005: OpenSearch only) — so _every_ gap "exceeds the window", and the client's recovery is the
one this section prescribes for that case: on reconnect it re-subscribes and then emits a
**re-sync** signal, and every live panel refetches what it shows through REST. While the socket
stays down the same signal fires on a cadence (30 s) for as long as something is subscribed and the
tab is visible — that is the polling fallback, and the status bar says so (`○ polling`). A person's
own pause (EP-45.10) is Studio's alone: the subscriptions stay, the client drops what arrives, and a
`resumed` has the screens read again ([studio-frontend §1.4](../studio-frontend.md#14-pausing-live-updates-ep-4510)). Reconnects
use exponential backoff with **equal jitter** (`[cap/2, cap)`, 1 s → 30 s) so a restarted server is
not hit by every open Studio at the same instant. The client also **heartbeats** (`ping`/`pong`
frames, 30 s): the server's own ping is answered by the browser without telling the page, so page
script cannot tell a dead server from a quiet one, and a silent period closes the socket and starts
the reconnect that would otherwise never come. The editors apply the same rule to a re-sync as to a
live event: never over unsaved edits.

### 6.3 Permission change mid-session
On `permissions.changed` for a connected user, the service re-evaluates that user's
subscriptions and drops any it no longer permits — so revocation is reflected live, not only at
next login.

## 7. Dependencies

- **Broker** — the event source (durable streams + ephemeral progress).
- **IAM** — token validation (cached JWKS) + effective-permission resolution + the
  `permissions.changed` stream.
- **Redis** — presence, resume cursors, cross-node routing for horizontal scale.
- **API Gateway** — **not on this path** (EP-13.2). The spec left this open ("may perform the
  upgrade auth before handing off") and the decision went the other way: the gateway proxies with
  `fetch`, which cannot perform a protocol upgrade, and the three arguments for routing around it
  are that this service must validate the token at upgrade anyway (§10, so the gateway adds no
  security here), that a stateless proxy tier would hold a second socket open for the life of every
  connection, and that §8's per-node stickiness is easier when the ingress addresses pods directly.
  An ingress path rule sends `/ws` here and everything else to the gateway, so the browser still
  sees one origin. The cost: WebSocket connections are outside the gateway's rate limiting, which
  makes §11's connection caps load-bearing rather than optional — they are enforced at upgrade,
  node-wide and per user.

## 8. Scaling & performance

- **Horizontally scaled**, sticky per connection (a connection lives on one node); Redis
  pub/sub (or the broker itself) fans an event to whichever nodes hold eligible connections.
- Node's event loop holds **tens of thousands of concurrent sockets** cheaply — the reason this
  is a Node service. Comfortably meets ≥100 concurrent users
  ([NFR-PERF-8](../../requirements/06-non-functional-requirements.md#performance)) with wide
  headroom.
- Target **event→client < 1 s** ([NFR-PERF-3](../../requirements/06-non-functional-requirements.md#performance));
  budget is broker delivery + filter + write.
- **Backpressure:** per-connection outbound queues with high-water marks; slow consumers get
  progress coalesced/dropped first, then disconnected with a resume hint.

## 9. Failure modes & degradation

| Failure | Effect | Mitigation |
|---------|--------|-----------|
| WebSocket service down | No live updates | Studio polls REST ([NFR-AVAIL-7](../../requirements/06-non-functional-requirements.md#availability)); "degraded UX only", not critical path. |
| A node dies | Its connections drop | Clients reconnect+resume to another node; presence in Redis reconciles. |
| Broker lag | Delayed updates | Progress coalesces; lifecycle events still delivered when they arrive. |
| Slow consumer | Memory pressure | Bounded queues; coalesce/drop progress; disconnect with resume. |

## 10. Security & data sensitivity

- **Every outbound frame is permission-filtered** — the service must never leak an event to a
  user who cannot see the underlying resource. Filtering uses the same effective-permission
  model as the services ([FR-IAM-4](../../requirements/05-functional-requirements.md#iam)).
- **Audit records are never sent** (§5): the values a change replaced are read through Logging's API.
- Token validated at upgrade and periodically re-checked; expiry closes or downgrades the
  socket.
- No PII stored; payloads are transient. Private-channel isolation is strict (per `userId`).

## 11. Configuration

Resume-window size/TTL; max connections per node; heartbeat interval; backpressure high-water
marks; which event subjects are eligible for live delivery; presence on/off.

**Built so far** (EP-13.2): `ATLAS_WS_HEARTBEAT_MS`, `ATLAS_WS_MAX_CONNECTIONS` (node-wide, refused
503) and `ATLAS_WS_MAX_PER_USER` (per principal, refused 429). The per-user axis is not a refinement
of the node-wide one — without it a single account can consume the whole cap and deny the service to
everyone, which is why the gateway splits its own limits the same way. The rest of this list waits on
the Redis the resume window and presence need (EP-07.4).

## 12. Observability

- **Metrics:** concurrent connections (per node/total), subscribe rate, messages delivered/s,
  fan-out ratio, dropped-progress count, reconnect rate, per-message delivery latency, slow-
  consumer disconnects.
- **Logs:** connection lifecycle (connect/subscribe/disconnect with reason), permission-denied
  subscribe attempts.
- **Traces:** correlation id propagated from the originating event so an action can be traced
  from API call → event → live delivery.

## 13. Implementation notes

- **Node.js + Fastify** with `@fastify/websocket` (or the `ws` library); **`uWebSockets.js`**
  is the escape hatch for extreme connection counts ([Catalog §stack](../03-service-catalog.md#recommended-implementation-stack)).
- Redis (`ioredis`) for presence + cross-node routing; the broker's own JS client for
  consumption.
- Keep frames small and schema-versioned; reuse the [envelope](../04-messaging-and-data.md#13-message-envelope)
  fields (`type`, `channelId`, `occurredAt`, `correlationId`) in each `event` frame.

## 13a. As built — EP-25.7, personal messages (decided 2026-10-12; HELD for the product owner's security review)

**A personal domain** is the mechanism, not a new subject root: `PERSONAL` in `eligibility.ts`, today
one domain, `inbox`. Every message in it is `atlas.<ch>.inbox.<…>` like any event — durable, relayed
from an outbox, kept by the stream — and names ONE recipient, `recipientUserId`, in its ENVELOPE's
payload. The rule, after tenant isolation and before any permission:

1. the subject's channel is the connection's (as for every event), and so is the ENVELOPE's
   `channelId` when it says one — a personal frame is the one kind no grant filters, so it gets both
   tenant checks (EP-30.2's note on #456);
2. the message reaches the connection iff `recipientUserId === connection.userId`. No grant, however
   wide (`*:*`), admits anyone else; a message in the domain that names nobody — or is judged without
   its body — reaches nobody;
3. SUBSCRIBING to the domain needs no permission (`atlas.<ch>.inbox.>`, or the channel wildcard):
   each message is then judged by whom it names. Another channel's is refused as always.

The registry now passes the message body to `mayReceive`; nothing else changed for any other domain.
The old `user.<id>.…` private-subject scheme is untouched and still unused.

What travels is deliberately thin: `inbox.changed` names WHAT changed (`kind`, `id`) and nothing of
its content, so a frame delivered in error would say little, and the client re-reads through the API,
which enforces who may read what. Recipients reached through a GROUP or a ROLE are not named (their
holders are resolved at read time, notifications.md §13b), so those rows still reach their readers
by Studio's 30-second re-read.

Evidence: `test/websocket.test.ts` (the named user with no grant, `*:*` refused, no recipient, no
body, a bare payload, an empty id, another channel by subject and by envelope, subscribe; over the
bridge: two of the user's connections, an admin subscribed to everything, the same id in another
channel), smoke on kind (EP-25.7: the recipient's socket gets the frame, the sender's own socket
too, and a bystander subscribed to the whole channel does not), and the isolation suite (a rival's
message naming the owner's id never reaches the owner's socket).

## 14. Open questions / future

- Cursors shared between people, and presence in the media editor (Post-v1.0). Who has a story open,
  and in which paragraph, is built: `live.<channel>.story.presence`, EP-38.3
  ([newsroom §6.2](newsroom.md#62-two-people-in-one-script)).
- Whether to expose an outbound webhook/SSE bridge for third parties via
  [Integration](integration-feeds.md) rather than raw WSS.
- Per-tenant fan-out isolation guarantees in large multi-tenant SaaS.

---
_Related: [API Gateway](api-gateway.md) · [Notifications & Messaging](notifications.md) ·
[Messaging & Data](../04-messaging-and-data.md)._
