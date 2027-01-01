# @atlas/newsroom

News production: rundowns, stories, scripts, wires, and the hand-off of a bulletin to Scheduling.
Design: [`newsroom.md`](../../docs/architecture/services/newsroom.md); contract:
[`newsroom.yaml`](../../docs/architecture/openapi/newsroom.yaml), written before or with each route.

## What it owns

| Table      | What                                                                           |
| ---------- | ------------------------------------------------------------------------------ |
| `rundowns` | A bulletin's running order: its slot, its planned length, its stories in order |
| `stories`  | An item of news, in one rundown or in none                                     |

`outbox` and `settings` are what every service has.

## How it is put together

| File                             | What                                                                   |
| -------------------------------- | ---------------------------------------------------------------------- |
| `src/rundown.ts`, `src/story.ts` | The rows, what a request may say of them, and what is worked out       |
| `src/service.ts`                 | Every operation: who may, over which version, and what it announces    |
| `src/store.ts`                   | The port; `store-pg.ts` in production, `store-sqlite.ts` in tests      |
| `src/store-conformance.ts`       | What both must do. **Add a behaviour here, not to one adapter's test** |
| `src/app.ts`, `src/fields.ts`    | HTTP: parse a request, hand it over                                    |

Two rules hold it up. A rundown's `orderedStoryIds` and its stories' `rundownId` are only ever written
together, in one transaction. And every row is written over the version it was read at: a stale version
the **caller** sent is their `409`, while a row the service read on the side is read again.

## Run

```sh
npx nx test @atlas/newsroom        # in memory, no infrastructure
ATLAS_PG_URL=postgres://atlas:atlas@localhost:55432/atlas npm test -w @atlas/newsroom
npm run k8s:up                     # builds atlas/newsroom:dev and deploys it with the rest
```

## Permissions

`news:read` for every read, `news:write` for every change, and `news:approve` to pass a story to Ready. The socket and the audit log read `rundown`
and `story` under the same `news:read`.

## Configuration

| Variable                  | Default                            |                                              |
| ------------------------- | ---------------------------------- | -------------------------------------------- |
| `PORT` / `HOST`           | `3000` / `0.0.0.0`                 |                                              |
| `ATLAS_IAM_ORIGIN`        | `http://iam:3000`                  | Critical readiness dependency                |
| `ATLAS_POLICY_TTL_MS`     | `30000`                            | How long a caller's policy is kept           |
| `ATLAS_PG_URL`            | `postgres://…@postgres:5432/atlas` | Waited for at startup, within a 120 s budget |
| `ATLAS_PG_SCHEMA`         | `newsroom`                         | The service's own schema                     |
| `ATLAS_NATS_URL`          | `nats://nats:4222`                 | Retried, never a readiness check             |
| `ATLAS_RELAY_INTERVAL_MS` | `250`                              | How often the outbox is relayed              |
| `ATLAS_OTLP_ENDPOINT`     | _(unset: no export)_               | ADR-0004                                     |
