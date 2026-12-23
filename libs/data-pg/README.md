# `@atlas/data-pg`

Postgres implementation of the [`@atlas/data`](../data/) conventions: a pooled unit of work, a
migration runner, the transactional outbox and the consumer dedup store. Postgres is the system of
record
([04-messaging-and-data](../../docs/architecture/04-messaging-and-data.md)); `node:sqlite` is the
test double.

```ts
const pool = openPool({ connectionString: process.env.ATLAS_PG_URL });
await migrate(pool, [outboxMigration, ...serviceMigrations]);
const outbox = new PgOutboxStore(pool);

await withTransaction(pool, async (client) => {
  await client.query('INSERT INTO assets ...');
  await outbox.enqueue(client, { id: envelope.messageId, message }); // ← same client
});
```

## Why `enqueue` demands a client

Because the alternative fails silently. If the outbox took a connection from the pool itself, the
event would be in a **different transaction** from the state change: roll back, and the row
disappears while the event survives and gets published. That is precisely the dual-write drift the
outbox exists to prevent, and it would look completely fine in review.

Making the client a required argument means the mistake cannot compile. `add()` — the plain
`OutboxStore` method — does use the pool, so it is for replay tooling and tests only. A test pins
the difference.

## `PgSeenStore` — an atomic claim, decided by the database

Consumer dedup, and the same "pass the client" rule for the same reason. `mark(client, id)` is
`INSERT … ON CONFLICT DO NOTHING`: the check and the write are **one statement**, so there is no
window in which two callers both read "not seen" and both proceed.

```ts
await withTransaction(pool, async (client) => {
  if (!(await seen.mark(client, msg.id))) return; // already applied
  await client.query('INSERT INTO assets ...'); // the effect, in the SAME transaction
});
```

Concurrency is Postgres's problem, not ours: a competing transaction inserting the same id **blocks
on the row lock** until this one settles, then sees the conflict and is told it lost. A test pins
that it genuinely waits rather than guessing — it asserts the second claim is still unresolved
300 ms in, and resolves to `false` the moment the first commits.

`markSeen()` uses the pool and so commits independently: dedup without the atomicity that makes
dedup safe across a crash. Prefer `mark`.

## Async, where `@atlas/data` is sync

`node:sqlite` is synchronous; `pg` cannot be. A synchronous driver can satisfy an async contract,
never the reverse, so shared behaviour is specified against the async shape and `@atlas/data`
gained `withTransactionAsync` to match. The synchronous `withTransaction` remains the better choice
where it fits — it makes "awaiting unrelated I/O mid-transaction" impossible.

## Two things Postgres needs that sqlite did not

**An advisory lock around migrations.** Several replicas start at once during a rolling deploy and
would otherwise race to apply the same migration. sqlite never needed this — one writer by
construction.

**Ordering by `seq`, not `created_at`.** Two rows in the same millisecond would otherwise come back
in an arbitrary order, and the relay publishes in list order.

## One database, a schema per service (EP-07.6)

`openPool({ connectionString, schema: 'mam' })` pins every connection's `search_path` to the
service's own schema, and `migrate()` creates it (under the migration lock — two replicas racing
`CREATE SCHEMA IF NOT EXISTS` can both pass the check and one then fails on the catalogue's unique
index). The name is validated as an identifier before it is interpolated.

The path is a **startup parameter** (`options: '-c search_path=<schema>'`), applied by the server
before the connection is ready (#755). Do not pin it from the pool's `connect` handler: that handler
cannot await, so the pool hands the connection out with the `SET` still in flight and the caller's
first query goes beside it — pg 8 warns (`Calling client.query() when the client is already
executing a query`), and pg 9 refuses. A test pool takes `schema` too; it does not hook `connect`.

Without it every service landed in `public` of the one shared database — which is where they all
were: `outbox` was ONE table drained by four relays with no claim locking, so a row MAM wrote was
as likely to be published by IAM, twice, out of its subject's order. The consumers' dedup hid it.
02-system-architecture.md says the engines are shared and the schemas are owned; this is the
"owned". `schemaOf(pool)` says which. The test opens two pools on two schemas and shows one relay
cannot see the other's rows.

## Tests

The shared outbox conformance suite (`@atlas/data/conformance`) and the shared SeenStore suite
(`@atlas/messaging/conformance`) — the same ones the sqlite stores pass — plus Postgres-specific
migration and row-locking behaviour. **CI runs them against a real Postgres service.** Locally they
skip unless `ATLAS_PG_URL` is set:

```sh
docker compose -f infra/docker-compose.dev.yml up -d
ATLAS_PG_URL=postgres://atlas:atlas@localhost:55432/atlas npm test -w @atlas/data-pg
```

Each test runs in its own schema, so they are parallel-safe and cleanup is a single
`DROP SCHEMA … CASCADE`.

A skip is the right default on a laptop without Docker. In CI it is refused: a missing
`ATLAS_PG_URL` throws rather than skipping, because a silent skip there would mean the deployed
adapter quietly stopped being tested while the check stayed green.
