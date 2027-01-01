# @atlas/newsroom

News production: rundowns, stories, scripts, wires, and the hand-off of a bulletin to Scheduling.
Design: [`newsroom.md`](../../docs/architecture/services/newsroom.md); contract:
[`newsroom.yaml`](../../docs/architecture/openapi/newsroom.yaml), written before or with each route.

## What it owns

| Table               | What                                                                           |
| ------------------- | ------------------------------------------------------------------------------ |
| `rundowns`          | A bulletin's running order: its slot, its planned length, its stories in order |
| `stories`           | An item of news, in one rundown or in none                                     |
| `scripts`           | The order of a story's paragraphs, and the version any change of them moves    |
| `paragraphs`        | One each, with its own version, its count of words and its clip's seconds      |
| `script_presence`   | Who has a script open: said every few seconds, and read by its age             |
| `media_states`      | What MAM has said of each asset: approved or not, until when, how long         |
| `wires`             | What the agencies sent, as it came, and the story that was made from it        |
| `rundown_templates` | The channel's bulletins as it makes them every day                             |

`outbox`, `seen` and `settings` are what every service has.

## How it is put together

| File                                              | What                                                                   |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| `src/rundown.ts`, `src/story.ts`, `src/script.ts` | The rows, what a request may say of them, and what is worked out       |
| `src/wire.ts`, `src/wires.ts`                     | A feed's item, kept and found, and the script it begins                |
| `src/service.ts`                                  | Rundowns and stories: who may, and over which version                  |
| `src/scripts.ts`                                  | Scripts: one paragraph at a time, and who else is there                |
| `src/clips.ts`, `src/media.ts`                    | MAM's events, and which clips cannot air because of them               |
| `src/handoff.ts`, `src/handoffs.ts`               | To Scheduling, its answers, and on air and done by the clock           |
| `src/template.ts`, `src/templates.ts`             | Rundown templates, and when the slot of a day is                       |
| `src/events.ts`                                   | What the consumers do alike: read an envelope, subscribe               |
| `src/settings.ts`                                 | The reading speed                                                      |
| `src/writer.ts`                                   | The unit of work: the rows of a change, its events and audit records   |
| `src/store.ts`                                    | The port; `store-pg.ts` in production, `store-sqlite.ts` in tests      |
| `src/store-conformance.ts`                        | What both must do. **Add a behaviour here, not to one adapter's test** |
| `src/app.ts`, `src/fields.ts`, `src/page.ts`      | HTTP: parse a request, hand it over, a page at a time                  |

Three rules hold it up. A rundown's `orderedStoryIds` and its stories' `rundownId` are only ever written
together, in one transaction. Every row is written over the version it was read at: a stale version the
**caller** sent is their `409`, while a row the service read on the side is read again. And a row that
was read and not written, on which the change was decided, is **held** (`held-story`, `held-script`):
that is how an approval and a save of the same script never both land.

## Run

```sh
npx nx test @atlas/newsroom        # in memory, no infrastructure
ATLAS_PG_URL=postgres://atlas:atlas@localhost:55432/atlas npm test -w @atlas/newsroom
npm run k8s:up                     # builds atlas/newsroom:dev and deploys it with the rest
```

## Permissions

`news:read` for every read, `news:write` for every change, `news:approve` to pass a story to Ready, and
`news:send` to hand a bulletin over. The socket and the audit log read `rundown`, `story`, `script` and `wire` under the same `news:read`. Rundown
templates are written under `config:admin`. The reading speed is `config:read` and `config:admin`, like
every setting.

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
| `ATLAS_CLOCK_INTERVAL_MS` | `5000`                             | How often bulletins are put on air and ended |
| `ATLAS_OTLP_ENDPOINT`     | _(unset: no export)_               | ADR-0004                                     |
