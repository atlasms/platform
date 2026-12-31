# `@atlas/websocket`

Permission-aware fan-out of platform events to Studio
([websocket.md](../../docs/architecture/services/websocket.md)). Public channels carry what everyone
in a tenant may see; private channels are per-user.

## What is built

**EP-09.1/09.2** the connection + subscription registry and the eligibility rules · **EP-09.3** the
broker → socket bridge · **EP-13.2** the `/ws` endpoint that puts a server in front of them.

Until EP-13.2 this package was a **library with no entry point**: three well-tested pieces and
nothing that ran. Studio's client (EP-11.4) had been queueing subscriptions against an endpoint that
did not exist since the day it was written.

**Not built:** `resume` and the replay window, `progress` frames, Redis presence and cross-node
routing — see [below](#what-is-deliberately-missing).

## It does not sit behind the gateway

The gateway proxies with `fetch`, which cannot perform a protocol upgrade — so `/ws` was never going
to be another row in its routing table, and the choice was between teaching it to pipe raw sockets
and routing around it. Routing around it won on three counts: this service **already** authenticates
its own tokens (websocket.md §10 requires validation at upgrade, so the gateway would add no
security to this path), a stateless proxy tier would hold a second socket open for the life of every
connection, and §8 wants connections sticky per node, which is easier when the ingress addresses
pods directly.

In production that is **one ingress and one origin**: `/ws` here, everything else to the gateway.
The browser never learns there are two backends. In kind there is no ingress controller, so the
service gets NodePort 30081 and Studio's dev proxy forwards `/ws` to it with `"ws": true` — the
application code sees one origin either way.

The consequence: these connections do **not** pass through the gateway's rate limiting (EP-08.3), so
the caps below are the only thing bounding them.

## Connection caps

Two axes, mirroring the gateway's own split between an address limit and a principal limit:

| Cap                                | Refusal | Why                                                                                                                                                               |
| ---------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ATLAS_WS_MAX_CONNECTIONS` (10000) | **503** | Protects the process. The client did nothing wrong, and retrying — elsewhere, or here later — is the right response; 429 would be advice for a different problem. |
| `ATLAS_WS_MAX_PER_USER` (10)       | **429** | The node-wide cap is not an abuse control on its own: one account can consume all of it and take the service down for everyone.                                   |

Both are checked **after** the token is verified — so a refusal names a real user in the log — and
**before** the policy is fetched. That ordering matters under exactly the conditions that produce it:
a service at capacity is a service under load, and resolving a policy it is about to discard would
put that load onto IAM as well.

## The protocol

JSON frames over a single socket at `GET /ws` (Upgrade).

| Frame                         | Direction                         | Meaning                                                                                  |
| ----------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------- |
| `subscribe` / `unsubscribe`   | client → server                   | Join or leave a subject pattern.                                                         |
| `subscribed` / `unsubscribed` | server → client                   | The server acted on it.                                                                  |
| `event`                       | server → client                   | A permitted domain event, `{ subject, payload }`.                                        |
| `error`                       | server → client                   | A refusal, or a frame the server did not understand.                                     |
| `permissions-changed`         | server → client                   | A subscription was dropped mid-session.                                                  |
| `ping` / `pong`               | client → server / server → client | The client's heartbeat (EP-09.4): carries no pattern, answered before the pattern check. |

Subjects are `atlas.<channelId>.<domain>.<action>` and `user.<userId>.<…>`; patterns may use the
broker's wildcards (`atlas.ch12.asset.>`).

## Authentication happens BEFORE the upgrade

The token arrives as `?token=` — not a preference, a constraint: the browser `WebSocket`
constructor takes a URL and protocols and offers no way to set a header. A bearer header is also
accepted, so nothing that _can_ send one is forced to put a credential in a URL. It is always the
**access** token, never the refresh token, which is why a 15-minute life matters.

Verification runs in `preValidation`, so a bad token is an **HTTP 401 with a body**. The tempting
shape — upgrade first, then close with a status code — is worse: the browser surfaces a closed
socket with no body, so the client cannot tell "your token expired" from "the service is down", and
Studio's backoff loop would retry a permanent auth failure forever.

That body is the **platform's problem document** — `{ code, status, message, correlationId }` from
`toProblem`, the same shape IAM and MAM send — and the response carries `x-correlation-id`. Both
are recent: this service sent a private `{ error }` shape, minted `randomUUID()` (not a ULID, so it
broke the envelope contract the moment it was written into one), and adopted any `x-correlation-id`
a client sent. Unlike IAM and MAM it is reached **without the gateway in front** — its own NodePort
in dev, its own ingress path in production — so that header is client input here, and it gets the
gateway's rule: a well-formed ULID is adopted, anything else is replaced.

The connection also **fails closed on policy**. If IAM cannot say what the caller may see, the
upgrade is refused rather than admitted with no rules — `can()` is deliberately lenient, so a
rule-less policy meeting an incomplete context reads as _any_. An IAM outage must cost connections,
never widen them.

## Eligibility is checked twice, and the second one is the boundary

`subscribe` is refused at the door when the pattern is not permitted — that is an early refusal, so
an ineligible client is turned away once instead of being filtered on every message. **Delivery
re-checks per message anyway.** A grant can be revoked between the two, and a wildcard subscription
matches subjects that did not exist when it was created.

**Audit records are never delivered** (#833): `NEVER_LIVE` in `eligibility.ts` refuses the `audit`
domain to every connection, at the door and per message. It used to rest on `audit:read` being in no
role, which stopped being a refusal the day a role was given `*:*`.

A `permissions.changed` event refetches the policy and drops the subscriptions it no longer permits
**on the open socket**, without waiting for a reconnect. If the refetch fails, the user's connections
are **closed**: keeping them open would keep delivering under grants just announced stale, and
applying an empty policy would leave the client attached but permanently deaf with nothing to prompt
a resubscribe once IAM returns. A closed socket is the one outcome the client already recovers from.

> ⚠️ **Nothing emits that event yet, so this path is dead in a real deployment.** It has three
> consumers — the gateway's permVersion note, Studio's `if-can` directive, and this service — and no
> producer: IAM is entirely in-memory (no persistence, therefore no outbox), so EP-10.6 is blocked
> behind EP-10.4 and a data layer for IAM. The handling here is correct and tested against a
> synthesised event; what is missing is upstream. Until it lands, a revoked grant reaches an open
> socket **only** when the connection drops and the policy is re-resolved at the next upgrade, or
> when the 30-second `PolicyClient` TTL expires and something else asks. Live revocation is designed
> and built at this end, and not yet true end to end.

## What is deliberately missing

`websocket.md` §4 also specifies `resume` and `progress` frames. `resume` replays the gap from a
**Redis-backed window** (§6.2), and Redis was deferred (EP-07.4 chose OpenSearch only, ADR-0005). A
`resume` that acknowledged the frame and replayed nothing would be worse than its absence, because
the client would believe it had caught up. It is refused **by name** as an unsupported frame, so a
client finds out immediately rather than inferring it from events that never arrive. What the
client does instead (EP-09.4) is what §6.2 prescribes when a gap exceeds the window: on every
reconnect it re-subscribes and **re-syncs via REST**, and while the socket is down it polls.

The server pings sockets (`ATLAS_WS_HEARTBEAT_MS`) and terminates the ones that do not answer. The
browser answers those pings without telling the page, which is why the client has a heartbeat of
its own — the `ping` frame above.

Presence, cross-node routing and horizontal scale (§8) need the same Redis. One replica today.

## Running it

```sh
npx nx test @atlas/websocket        # 52 tests
node --import tsx src/main.ts       # needs IAM for JWKS; NATS is optional
```

| Env                        | Default            | Purpose                                                  |
| -------------------------- | ------------------ | -------------------------------------------------------- |
| `PORT` / `HOST`            | `3000` / `0.0.0.0` | Listen address.                                          |
| `ATLAS_IAM_ORIGIN`         | `http://iam:3000`  | JWKS **and** effective-permissions.                      |
| `ATLAS_NATS_URL`           | `nats://nats:4222` | The event source.                                        |
| `ATLAS_POLICY_TTL_MS`      | `30000`            | Policy cache — a **revocation window**, not a perf knob. |
| `ATLAS_WS_HEARTBEAT_MS`    | `30000`            | Ping period; `0` disables.                               |
| `ATLAS_WS_MAX_CONNECTIONS` | `10000`            | Node-wide cap — see [above](#connection-caps).           |
| `ATLAS_WS_MAX_PER_USER`    | `10`               | Per-principal cap.                                       |

**IAM is a critical readiness dependency; NATS is not.** Without IAM every upgrade is a 401, so
reporting ready would only route connection attempts into refusals. Without NATS the service still
accepts connections and answers subscribes — what stops is live delivery, and Studio's panels
already reconcile by refetching. Failing readiness there would take the socket out of service to
protect the broadcast, which inverts the priority. Same reasoning MAM applies to its outbox relay.

## Testing note

Most tests drive `app.injectWS()`, which runs a real upgrade through the real plugin over an
in-memory duplex — no port, no flakiness. It has one blind spot: it does **not** complete a closing
handshake, so a client `close()` there never fires the server's `close` event. One test therefore
binds an ephemeral port and uses Node's built-in `WebSocket` client (the same API the browser gives
Studio, and no new dependency) to prove the full lifecycle including a graceful disconnect.
Asserting registry drainage under `injectWS` would have been asserting the mock.

## Progress over the socket (EP-16.4)

The bridge relays `live.>` beside `atlas.>` and `user.>`. A `live.` subject is PROGRESS
(messaging §1.1) — kept by nothing, so a replica relays what arrives while it is up — but it is
channel-scoped and permissioned exactly like an event: `live.<channel>.<domain>.…` passes the SAME
three gates in `eligibility.ts`, tenant before permission, and any other root is refused. No
tracing span per progress tick.

`transcode` messages — progress and `transcode.completed` alike — read under **`asset:read` on the
`files` group**, the grant MTS enforces for its jobs, rather than `<domain>:read`: there is no
`transcode:read` in the catalogue or any role, so under the default rule every transcode message
reached nobody. `DOMAIN_READ` in `eligibility.ts` is where a domain's read rule differs from its
name; it is correctness-critical, and a change there wants a second reviewer.
