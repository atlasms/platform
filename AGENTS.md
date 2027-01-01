# AGENTS.md — how to continue this project

**Read this file first. It is the entry point.** It exists so you can pick up work without
reading the whole repository. Everything below is current as of the last commit on `main`.

---

## 1. What this is

**Atlas Automation** — a service-based media/broadcast automation platform (TV, radio, news, live
events): ingest → transcode → catalogue → review/approve → schedule → send-to-air, plus newsroom,
workflow, feeds and AI enrichment.

This repo (`atlasms/platform`) is **one Nx monorepo** holding the design docs _and_ the code.

- `docs/` — the design. Extensive and authoritative. **It is the source of truth, not the code.**
- `libs/` — shared TypeScript libraries (`@atlas/*`).
- `apps/` — one deployable per service, plus `studio` (the Angular SPA) and `walking-skeleton`.
- `reference/` — a **frozen, validated prototype** (84 passing tests) that is being lifted into
  `libs/` package by package. Do not develop here; lift from it.
- `scripts/` — GitHub project/backlog automation, the CI checks (`api:check`, `graph:check`, `tier0:check`, `schema:check`, `refusals:check`, and `check-changelog` on pull requests), and **`setup.sh` / `setup.ps1`** — a new machine from nothing to smoke-green, requirements check first ([`SETUP.md`](SETUP.md)).
- `tools/` — local Nx generators (**`npx nx g service <name>` is how a service starts**, [`tools/generators/README.md`](tools/generators/README.md)) and the reference-data CLI (`npm run ref`, [`tools/ref/README.md`](tools/ref/README.md)).
- `seed/reference/` — the reviewed reference-data seed the drift report compares a live environment against.

## 2. Orient yourself in ~10 minutes

(A new machine? [`SETUP.md`](SETUP.md) — requirements, every manual step, and the script that does them.)

Read these four, in order. Do **not** read the whole `docs/` tree.

| #   | File                                                                                             | Why                                                                   |
| --- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| 1   | [`docs/roadmap/20-delivery-process.md`](docs/roadmap/20-delivery-process.md)                     | How we work: cadence, board, **Definition of Done**, commit/PR rules. |
| 2   | [`docs/roadmap/21-epic-breakdown.md`](docs/roadmap/21-epic-breakdown.md)                         | **The backlog.** 46 epics; Phases 0–2 storied. Your task is in here.  |
| 3   | [`docs/roadmap/16-system-implementation-plan.md`](docs/roadmap/16-system-implementation-plan.md) | Build order, foundations, cross-cutting engineering standards.        |
| 4   | [`docs/README.md`](docs/README.md)                                                               | Index of every other doc + the **Assumptions Register** (A1–A12b).    |

Then read **only** the specific docs your task touches — e.g.
[`docs/architecture/services/<service>.md`](docs/architecture/services/) plus its
[build plan](docs/roadmap/services/) and [OpenAPI stub](docs/architecture/openapi/).

## 3. Where the project stands

**Phase 1 (MVP) is built and Phase 2 is under way.** The per-epic state — what each `EP-nn` has
shipped, the defects found on the way, the test counts, and the current suggested next tasks — lives
in [`docs/roadmap/STATUS.md`](docs/roadmap/STATUS.md). Read the row for the epic your task touches;
most sessions never need the full status.

⚠️ **The backend is frozen while Studio is built** (the product owner, 2026-12-19): no new services
and no new backend epics. Studio work starts from [`docs/roadmap/studio-queue.md`](docs/roadmap/studio-queue.md),
the screens the existing services already serve. A backend change a screen genuinely needs is a
question for the product owner first. **One exception (2026-12-21):** the domain services move to
**NestJS** as the design chose ([ADR-0014](docs/adr/0014-nestjs-services.md), #736), one PR per
service, with no behaviour change. **A second (2026-12-31):** EP-38, the Newsroom, which was
built whole, backend and Studio (done 2027-01-01), and EP-45.11, which changes MAM. When code and the design docs disagree, the docs win: fix or
flag the code, never rewrite the design to describe what got built.

**Start here to understand how it fits together:** [`apps/walking-skeleton`](apps/walking-skeleton/)
wires the whole spine in one process and proves it end to end — gateway auth → service authorization
→ atomic outbox → relay → broker → permission-checked fan-out, one correlation id through every hop.

### Process and cross-cutting rules

**CI blocks merge.** It runs on every PR (`nx affected`) and on `main` (everything); `main` is
enforced ([.github/rulesets](.github/rulesets/README.md)) — PR required, `lint · typecheck · test`
green, no force-push, no bypass for anyone. Run `npx nx run-many -t lint typecheck test` before a PR,
or enable the local hook (`git config core.hooksPath .githooks`).

⚠️ **Public repo.** Everything you commit is world-readable, history included. Secret scanning catches
_provider_ patterns only — not a customer name, an internal hostname or a credential in a novel format.

**The dev cluster runs the real spine** (Postgres, NATS, OpenSearch, every service, Temporal,
gateway): `npm run k8s:up`, then `npm run smoke` asserts login → atomic write → relayed event → audit
history through the gateway. Studio signs in for real via `npm start -w @atlas/studio`. Real servers
for local unit work: `docker compose -f infra/docker-compose.dev.yml up -d` (Postgres, NATS).

⚠️ **Enforcing authorization: call `canEnforce`, never `can`.** Lenient `can()` treats a predicate it
cannot check as "any", so an incomplete context yields a WIDER grant
([authorization-model §5.1](docs/architecture/authorization-model.md)).

⚠️ **Every state-changing consumer is idempotent.** Call the durable `SeenStore`'s `mark(tx, id)`
INSIDE the handler's unit of work (the audit sink, MAM's FileRef mirror and MTS's command consumer
are the precedents). The per-replica WebSocket bridge is the one exception — it fans out, so
per-replica dedup is all it can use. See [`libs/messaging/README.md`](libs/messaging/README.md).

**An admin-tunable knob is a descriptor, not a table** (EP-33.2). Declare it with `defineSettings`
beside the code that reads it. The value then lives in the `settings` table every service with an
outbox is given, and `@atlas/settings` decides who writes each level and what each write commits
(the row, `audit.recorded`, `config.changed`). Serve it at `/settings/<area>`. Do not add a column,
an env var or a bespoke route for something an operator should change at runtime. MAM's
[`settings.ts`](apps/mam/src/settings.ts) is the precedent
([configuration §11](docs/architecture/configuration-and-reference-data.md)).

**Adapters are separate packages, held to shared conformance suites.** `@atlas/messaging` /
`@atlas/data` define the rules with ~zero deps; `@atlas/messaging-nats` / `@atlas/data-pg` implement
them against real servers. The suites run in CI against **both** the in-memory/sqlite doubles AND
real Postgres/JetStream. **Add a behaviour to the suite, not to one implementation**, and every test
must still pass against `node:sqlite` + `InMemoryBroker`. A domain service is **async end to end**.

**The foundation libs are leaf nodes**; edges live above: `data → messaging`,
`api-gateway → contracts, service-kit`, `iam → contracts, policy, service-kit`,
`websocket → contracts, messaging, policy, service-kit`.

## 4. Find and claim your task

The backlog is on GitHub. `gh` must be authenticated with the **`project`** scope.

```bash
# What is ready to work on
gh issue list --repo atlasms/platform --state open --limit 20

# One story's full detail (goal, DoD, refs)
gh issue view <number> --repo atlasms/platform

# The board
gh project item-list 2 --owner atlasms
```

Issue titles are `EP-nn — Epic title` and `EP-nn.s — Story title`, matching
[doc 21](docs/roadmap/21-epic-breakdown.md) exactly. **Stories are sub-issues of their epic.**

> ⚠️ **Never guess an issue number.** Epic `EP-01` is `#1`, but story `EP-01.1` is `#47` — they are
> nowhere near each other. Always resolve the number with `gh issue list` before writing
> `Closes #n`. This has been got wrong twice.

## 5. Non-negotiable rules

These come from [the Definition of Done](docs/roadmap/20-delivery-process.md#7-definition-of-done).
Violating them silently breaks the architecture:

1. **Contracts first.** Update the [OpenAPI stub](docs/architecture/openapi/) and/or the
   [event payload schema](docs/architecture/schemas/) **before or with** the implementation. The
   schemas in `docs/` are loaded at runtime by `@atlas/contracts` — they are live code, not
   documentation.
2. **Docs ship in the same PR as the code.** The docs are the design memory; a PR that changes
   behaviour without changing docs is incomplete.
3. **`channelId` on every row and every message.** Queries are channel-scoped by default. `schema:check` holds every `CREATE TABLE` to it: `channel_id … NOT NULL`, or a reason in [`tables.json`](docs/architecture/schemas/tables.json). Every service owns ONE Postgres schema named after it (EP-07.6) — a table name is unique per owner, never shared across services.
4. **Every write goes out through the outbox**; every consumer is **idempotent**.
5. **Authorization is enforced server-side** via `can()` from `@atlas/policy`. Client-side checks are
   UX only, never the boundary.
6. **Mutating actions emit an audit event with a field-level delta.** That event is [`audit.recorded`](docs/architecture/schemas/events/audit.recorded.payload.schema.json), in the SAME transaction as the change, and MAM's `commitWith` is the pattern: every write, including the ones that announce no domain event. This was not true until EP-19.2 — `asset.updated` named the changed fields and nothing carried the values.
7. **Correctness-critical code — HSM file operations, send-to-air export, the authorization
   evaluator — needs 2 reviewers + pairing and is explicitly NOT AI-fast-tracked.** If your task
   touches these, say so and slow down.

## 6. Toolchain — and traps already paid for

**Stack:** Node LTS + TypeScript, **ESM only**, built-in `node:test` runner, `tsx` for execution.
**Libraries have no build step** — `exports` points straight at `./src/index.ts`. The domain
services are **NestJS on the Fastify adapter** ([ADR-0014](docs/adr/0014-nestjs-services.md)),
inside `@atlas/service-nest`'s shell, compiled by SWC for their images; the gateway and the
WebSocket service stay bare Fastify.

Every trap below was decided or discovered the hard way. **Do not "modernise" any of them.** These
are the ones most tasks hit; the full entry for each — and every other trap — is in the topic files
listed after them.

- **Imports carry explicit `.ts` extensions**, and a cross-package import is `@atlas/*` **declared
  in `package.json`** — an undeclared one resolves and typechecks but makes no Nx graph edge, so
  consumer-fanout CI silently skips it. `npm run graph:check` enforces it. _(toolchain)_
- **`ajv` is imported as `ajv/dist/2020.js`**, for values and types alike — a bare `'ajv'` can
  resolve to eslint's ajv 6. _(toolchain)_
- **No constructor parameter properties, enums, namespaces or decorators in a library or an
  edge** — they run on Node's strip-only TypeScript, and one anywhere breaks every container at
  startup while every test passes. A NestJS service's own code is compiled, so Nest's idioms are
  fine there; its tests run through `@swc-node/register`, never `tsx` (no decorator metadata), and a
  class injected by type is never an `import type`. _(toolchain)_
- **No `baseUrl`/`paths` in any tsconfig; `@types/node` tracks the runtime (Node 24); Nx Cloud
  stays off; `docs/` stays out of prettier.** _(toolchain)_
- **A schema `enum` is a Tier-0 decision** (`tier0:check`), defined once in `common`; and **quote
  any description with a comma** inside a YAML flow mapping in the OpenAPI stubs. _(toolchain)_
- **Every message id is a ULID** — JetStream silently discards a reused one. **The broker body is the
  envelope:** read `body.payload.<field>` and type it `Envelope<EventPayloads['<type>']>`. _(services)_
- **Consumer dedup depends on what the consumer does:** a database writer marks a durable
  `SeenStore` INSIDE its transaction; a fan-out (the websocket bridge) uses `InMemorySeenStore`. _(services)_
- **Never read back inside a transaction**, and **`return await` a handler inside its `try`**. Both
  pass every test and fail in production. _(services)_
- **A refusal's wording is a translation key** (EP-45.12): Studio says it in Arabic and Persian by
  its English. Word a new one, or reword one, and `refusals:check` asks for both translations. _(studio)_
- **Log every 5xx where it is raised**, with the correlation id. A client-settable header is input:
  validate it at the edge. _(services)_
- **In Studio, lenient `can()` is correct** (it decides what to show); a new string goes into
  `en-US`, `ar-AE` and `fa-IR` together; a CSS token comes from `styles/tokens.json` (the design
  kit, all four palettes — `npm run kit -w @atlas/studio`), and an icon is a Codicon. _(studio)_

The full entries, by area — open the one your task touches:

| File                                                                      | Open it when you touch…                                                                                                                 |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [`traps-toolchain.md`](docs/engineering/traps-toolchain.md)               | imports and the Nx graph, tsconfig, dependencies and the lockfile, container images, generated API types, OpenAPI/JSON-Schema contracts |
| [`traps-services.md`](docs/engineering/traps-services.md)                 | a service: the broker, consumers, transactions, the gateway and its routing table, login and tokens, metrics                            |
| [`traps-studio.md`](docs/engineering/traps-studio.md)                     | Studio: its toolchain, authorization in the UI, CSS tokens, RTL, i18n, specs, routes, token refresh                                     |
| [`traps-cluster.md`](docs/engineering/traps-cluster.md)                   | the kind/Helm deployment, Temporal and BMS, signing-key Secrets, rollout and readiness                                                  |
| [`lifting-from-reference.md`](docs/engineering/lifting-from-reference.md) | lifting a package out of the frozen `reference/` prototype                                                                              |

A new trap goes into its topic file; it earns a line above only if most tasks would hit it.

## 7. Commands

```bash
npm install                       # workspace install (npm workspaces)

npx nx run-many -t lint typecheck test    # verify everything
npx nx test @atlas/contracts              # one project
npx nx affected -t test                   # only what your change impacts
npx nx show projects
npm run format                            # prettier --write
npm run graph:check                       # every cross-package import is a graph edge (consumer fanout)
npm run tier0:check                       # every schema enum is inventoried (Tier 0) and defined once
npm run schema:check                      # every table has one owner, both adapters, channel_id or a written reason
npm run refusals:check                    # every refusal a person can meet has its Arabic and Persian (EP-45.12)
npx nx g service <name> --db --broker     # a new service, compliant and wired in (tools/generators/README.md)
npm run verify                            # lock, format, api, graph, lint, typecheck, test — what CI runs
npm run smoke && npm run acceptance       # against a deployed cluster: every hop, then the MVP journey (EP-21.1)
npm run isolation                         # channel isolation: a rival in ch99 reaches nothing of ch12 (EP-30.2)
npm run reference                         # the reference-data CLI end to end against the cluster (EP-33.5/33.6)
npm run ref -- diff seed/reference        # reference data: export | import | diff | keygen (tools/ref/README.md)
npm run perf                              # performance sanity against the MVP NFRs (EP-21.4)
npm run crash:bms                         # ADR-0010 check 4: kills Temporal + BMS mid-timer; the instance must finish
npm run drill -- --yes                    # restore drill — DESTROYS the kind namespace, restores, verifies (EP-21.3)
npm run triage                            # pilot/bug triage: waiting, past their severity clock, escaped (EP-21.5)

node scripts/seed-github-backlog.mjs      # dry run; --execute to create issues
```

**Always run `npx nx run-many -t lint typecheck test` before committing.** Strict TS
(`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`) catches real bugs
in lifted code — expect a few, and fix them properly rather than loosening the config.

## 8. Committing

- Branch off `main`: `<type>/<issue-number>-<slug>`. Never commit directly to `main`.
- **Conventional commits**, scoped to the story: `feat(EP-04.1): lift service-kit into libs/`.
  Types are the usual set plus **`spike`** (a spike is a first-class work item here, and CI
  enforces the list — see [`ci.yml`](.github/workflows/ci.yml)).
- Explain **why** in the body, not just what — especially any decision or trade-off.
- `Closes #<number>` — only if the story is _fully_ done. If partial, use `Refs #<n>` and say what
  remains. (EP-03 closed only `#66` for exactly this reason.)

## 9. When you are unsure

- **A design question** → the answer is almost certainly already in `docs/`. Search before deciding.
- **A genuine gap in the design** → resolve it in the docs _first_, then implement. Don't encode a
  decision only in code.
- **An architectural choice with lasting consequences** (broker, storage engine, framework) → stop
  and ask the human. Spikes exist for this: they are time-boxed and **must produce a written
  artifact**, never just "we looked into it".
- **Report honestly.** If tests fail, say so with output. If you did part of a story, say which part.
  Never mark something done that you have not verified.

---

_Maintained by hand. The live per-epic status is [docs/roadmap/STATUS.md](docs/roadmap/STATUS.md) — update it when state moves; this file changes only when a rule or the toolchain does._
