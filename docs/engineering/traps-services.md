# Traps — services, messaging and data

Broker, consumers, transactions, the gateway, authentication and observability. Each one was found the hard way; moved here from
[AGENTS.md](../../AGENTS.md) §6, word for word. **Do not "modernise" any of them.**

## Every message id must be globally unique (a ULID)

JetStream dedupes on `msgID` across the **whole stream**, not per subject. Reuse an id — a counter, a natural key, `'m1'` in a test — and `publish()` resolves successfully while the message is **silently discarded**. Pinned by a test in [`libs/messaging-nats`](../../libs/messaging-nats/).

`@atlas/contracts`' `ulid()` is **monotonic within a process** (#753): ids minted in one millisecond sort in minting order, so an `ORDER BY <time> DESC, id DESC` tie-break means what it says. It was not — the 80 bits after the timestamp were fresh random per id, and MAM's verdict history listed two verdicts of one millisecond in random order. Across processes there is no order inside a millisecond; do not rely on one.

## A JetStream durable is a shared cursor

Durables are named per **(service, pattern)**. Two instances of one service sharing a durable is right (work splits). Two _different_ services sharing one means each steals half the other's events. Never name a durable after the pattern alone.

## Consumer dedup depends on what the consumer DOES

There is no single right `SeenStore`, and the two wrong choices fail in opposite directions. A consumer that **writes to a database** needs a durable store whose mark commits **inside the handler's transaction** (`SqliteSeenStore`/`PgSeenStore.mark(tx, id)`): claim on a separate connection, crash mid-handler, and the id is marked for an effect that never happened — every redelivery is then suppressed and the message is lost. A consumer that **fans out to its own connections** (the websocket bridge) needs the per-process `InMemorySeenStore`: sharing dedup across those replicas means replica A claims the message and replica B's clients silently never receive it. Neither mistake shows up in a single-replica unit test.

## Never read back inside a transaction

On `node:sqlite` an uncommitted write is visible to the same connection; on Postgres it is not visible outside the transaction's own client. A read-after-write inside the unit of work therefore **passes every test and returns stale data in production**. Read before the transaction, or through the tx client.

## `await` the handler inside its `try`

`return fn()` from a `try` settles the promise after the `catch` is out of scope, so every rejection escapes to Fastify's default handler as a bare 500 — losing the problem document, the status code and the correlation id. `return await fn()`.

## The gateway forwards BYTES; it must not parse a body

Fastify's default JSON parser rejects an EMPTY body, and `POST /assets/{id}/approve` with `content-type: application/json` and no body is the normal case — it 500'd at the gateway before ever reaching MAM. It also re-serialized (breaking any checksum) and refused every non-JSON upload. Catch-all buffer parser.

## Log every 5xx where it is raised

A 500 is deliberately opaque to the caller, so it is invisible to the operator too unless the service logs it with the same correlation id. An unlogged 500 in a cluster is undebuggable — you cannot even tell which pod raised it.

## Wait for the database at startup, within a budget

Exiting when Postgres is not up yet hands the problem to Kubernetes' restart backoff, which grows to 5 minutes: measured, 7 restarts and 16 minutes to ready on a fresh install. Retry — but bounded, or a wrong password retries forever and never reports itself.

## Every login path does ONE argon2 verification

Returning early for a refused account — locked, disabled, SSO-only — costs microseconds while a wrong password costs ~100ms, so the timing says "this account exists" even though the response is identical. Lockout (#240) made it worse: an attacker can CAUSE the lock and read the timing to confirm a username. Verify first, branch after. Pinned by a test that fails if the order is restored.

## A client-settable header is INPUT, even an "internal" one

`x-correlation-id` is the one internal header the gateway adopts from the client, and it was adopted verbatim — any string, straight into every service's log line for that request, the outbox headers and an audit record whose contract says ULID. A test even pinned `'corr-from-studio'` as the expected value, and another had loosened `isUlid(...)` to `\|\| length > 0` around it. Validate the shape at the edge and mint on failure; do not widen the assertion.

## A permission nobody defined is not a refusal

`*:*` and `*:read` hold **every** permission, also one that is in no catalogue. The WebSocket service read audit records under `audit:read`, and three files said "no role grants it, so eligibility fails closed". That was true until the Administrator role became `*:*` (2026-10-15), and nothing failed when it stopped being true (#833). Something no one may receive is a rule of its own, checked before the grants (`NEVER_LIVE` in `eligibility.ts`), and its test uses `*:*`, not a role that happens to be narrow.

## The broker body is the ENVELOPE, and the payload is inside it

Every producer publishes `body: buildEnvelope({ type, channelId, payload })`, so a consumer reads `body.payload.<field>`, never `body.<field>`. The websocket bridge read one level too high, and its test — which published a bare payload — agreed with it. Type the body as `Envelope<EventPayloads['<type>']>` (generated, EP-02.3) and the level is a compile error; and make a consumer test publish through `buildEnvelope`, so it can only pass against what a producer actually sends.

## No identity is ever a metric label

`/metrics` is unauthenticated, so a `username` label publishes the account list to anyone who can reach the port — and a login spray writes its guesses into a document it can read back. It is the same bug as the cardinality one: a series per guess. Who failed is an AUDIT question; how many failed is the metrics question, and its label set is closed (#205).

## Never do the work inside an optional call's arguments

`onHandled?.(subject, await handle(msg))` does not handle the message when nobody passes `onHandled`: an optional call that is skipped does not evaluate its arguments. The message is then acknowledged and gone. Every service's `main.ts` passes the callback, so none has lost a message this way; a test that did not pass it found it (EP-38.5). Await the handler on a line of its own, then report.

## A Postgres suite ends the pool it opened

Every service's store suite runs against ONE Postgres, four projects at a time, and that server takes 100 connections. A pool that is not ended keeps its idle connections for ten seconds, and a fast suite opens one per test: Newsroom's held 50 and MTS's 36, where the others hold 2 to 6. Nothing fails in the suite that leaks. Whichever suite asks next gets `sorry, too many clients already`, in code the pull request never touched. End it in the harness's `cleanup` (`await pool.end()`), or in the store's `close`.

## The gateway's routing table is `productionRoutes`, held to the contracts

The production table is `productionRoutes` in `apps/api-gateway/src/routing.ts`; `defaultRoutes` beside it is a TEST fixture listing services that do not exist. EP-19.1 added a route to the fixture only and found it when smoke got the gateway's own `no route` 404; EP-21.1 found MAM's `/search`, `/tags` and `/field-schemas` had NO route at all while Studio called them. Now `test/routes.test.ts` reads every deployed service's OpenAPI contract and fails on a declared path that does not reach its owner — a new service means its contract in that test's `DEPLOYED` and its prefixes in `productionRoutes`.

---

_Back to [AGENTS.md](../../AGENTS.md)._
