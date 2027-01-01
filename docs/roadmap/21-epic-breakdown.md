# Epic Breakdown — epics, stories & tasks

> The delivery backlog: **46 epics** across the five phases, decomposed into stories. This is the
> source the GitHub backlog is generated from. *How* the team works with it:
> [Delivery Process](20-delivery-process.md). *What* each service is:
> [service specs](../architecture/services/); *how to build one*:
> [per-service plans](services/README.md).

## How to read this

```
Phase (roadmap milestone)  →  Epic (EP-nn)  →  Story (EP-nn.s)  →  Task (in GitHub only)
   Project field "Phase"       issue type Epic    sub-issue           sub-issue
```

- **Epic IDs are stable.** Never renumber; deprecate instead (same rule as `FR-*` ids).
- **Story estimates** use 1/2/3/5/8. Anything over 8 must be split before it is pulled.
- **Tasks are not enumerated here** — they are created in GitHub when a story is refined, because
  task-level division of labour is a decision for the iteration, not the plan.
- **Decomposition depth is deliberate**: Phases 0–1 are fully storied (that is the work being
  loaded now); Phases 2–GA list epics with story headlines and are refined one phase ahead. Planning
  detail more than ~2 phases out is waste — it will change.

**Legend:** `⚑` = on the critical path · `◆` = correctness-critical (2 reviewers + pairing,
[DoD](20-delivery-process.md#7-definition-of-done)) · `⟳` = has a preceding spike.

## Epic index

| # | Epic | Phase | Service | Depends on |
|---|------|:-----:|---------|-----------|
| **EP-01** | Monorepo, CI/CD & environments | 0 | shared | — |
| **EP-02** | `contracts` — shared types & validation ⚑ | 0 | shared | EP-01 |
| **EP-03** | `messaging` — broker client, outbox, idempotency ⚑ | 0 | shared | EP-02 ⟳ |
| **EP-04** | `service-kit` — the service template ⚑ | 0 | shared | EP-02 |
| **EP-05** | `policy` — authorization evaluator ◆ | 0 | shared | EP-02 |
| **EP-06** | `reference` — config & reference data | 0 | shared | EP-02 |
| **EP-07** | `data` — store clients, migrations, outbox table | 0 | shared | EP-01 |
| **EP-08** | API Gateway / BFF v0 ⚑ | 0 | gateway | EP-04 |
| **EP-09** | WebSocket service v0 | 0 | websocket | EP-03, EP-04 |
| **EP-10** | IAM v0 — login, JWT, users/roles ⚑ | 0 | iam | EP-04, EP-05, EP-07 |
| **EP-11** | Studio shell (Angular) | 0 | studio | EP-08, EP-10 |
| **EP-12** | Observability baseline | 0 | shared | EP-04 |
| **EP-13** | Walking skeleton — "hello asset" ⚑ | 0 | shared | EP-08…EP-12 |
| **EP-14** | HSM v1 — online tier, file ops, checksum ⚑◆ | 1 | hsm | EP-04, EP-07 |
| **EP-15** | RIM v1 — upload, watch, acceptance ⚑ | 1 | rim | EP-14 |
| **EP-16** | MTS v1 — transcode to proxy/thumb/broadcast ⚑ | 1 | mts | EP-14, EP-03 |
| **EP-17** | MAM v1 — core metadata, tags, search ⚑ | 1 | mam | EP-07, EP-03 |
| **EP-18** | Scheduling v0 — program-table CRUD | 1 | scheduling | EP-17 |
| **EP-19** | Logging v1 — append-only audit | 1 | logging | EP-03 |
| **EP-20** | Studio MVP pages | 1 | studio | EP-11, EP-17 |
| **EP-21** | MVP hardening & pilot readiness | 1 | shared | EP-14…EP-20 |
| **EP-22** | BMS v1 — engine & preset flows | 2 | bms | EP-03, EP-17 |
| **EP-23** | BMS workflow designer (DSL ⇄ BPMN, canvas) | 2 | bms/studio | EP-22 |
| **EP-24** | Review, approval, expiry & retention | 2 | mam/bms | EP-22 |
| **EP-25** | Notifications & Messaging v1 | 2 | notifications | EP-09 |
| **EP-26** | Media Editor v1 (basic-NLE) | 2 | studio/mam/mts | EP-16, EP-17 |
| **EP-27** | MAM v2 — advanced search, shot-list, schema editor | 2 | mam | EP-17 |
| **EP-28** | Classification & discovery — taxonomy, people, facets | 2 | mam | EP-17 |
| **EP-29** | MTS v2 — autoscale, filmstrip, per-channel profiles | 2 | mts | EP-16 |
| **EP-30** | Multi-channel isolation, theming & i18n | 2 | shared/studio | EP-10, EP-11 |
| **EP-31** | Scheduling v1 — validation, send-to-air, MCRList ⚑◆ | 2 | scheduling/hsm | EP-18, EP-14 |
| **EP-32** | Integration — inbound feeds | 2 | integration | EP-17 |
| **EP-33** | Configuration & reference-data admin | 2 | shared/studio | EP-06 |
| **EP-34** | BMS v2 — authoring, duplication, flow visibility | 3 | bms | EP-23 |
| **EP-35** | AI Enrichment | 3 | ai | EP-17, EP-28 |
| **EP-36** | HSM v2 — near-line/offline tiering, restore, sweeps ◆ | 3 | hsm | EP-14 |
| **EP-37** | Integration — outbound APIs, EPG, HbbTV, social | 3 | integration | EP-32, EP-31 |
| **EP-38** | Newsroom — rundowns, stories, scripts | 3 | newsroom | EP-17, EP-25 |
| **EP-39** | RIM v2 — stream recording & segmentation | 3 | rim | EP-15 |
| **EP-40** | IAM v2 — SSO (OIDC/SAML), MFA | 3 | iam | EP-10 |
| **EP-41** | Analytics — reports, charts, permission-filtered logs | 3 | logging | EP-19 |
| **EP-42** | HA across the critical path | 3 | shared | EP-21 |
| **EP-43** | Performance & capacity validation | GA | shared | EP-42 |
| **EP-44** | Security hardening & external pen test | GA | shared | EP-42 |
| **EP-45** | Accessibility & i18n/RTL QA | GA | studio | EP-30 |
| **EP-46** | Ops docs, DR drills & GA sign-off | GA | shared | EP-43, EP-44 |

---

# Phase 0 — Foundations (S01–S03)

**Exit:** a trivial asset can be created through the gateway, stored, and its change pushed live to
Studio — the whole spine proven end-to-end.

> Four of these libraries already exist as **tested reference implementations** in
> [`reference/`](../../reference/README.md) (84 passing tests). Those stories are *lift, harden and
> productionize*, not *design from scratch* — estimates reflect that.

## EP-01 — Monorepo, CI/CD & environments

**Goal:** every later story lands on rails rather than scaffolding.

| ID | Story | Est |
|----|-------|:---:|
| 01.1 | Nx/Turborepo monorepo, strict TS config, one lint/format/test setup | 3 |
| 01.2 | CI pipeline: install → lint → typecheck → test → build, per-package caching | 3 |
| 01.3 | **Consumer-fanout CI** — changing a shared lib runs all dependents' tests | 3 |
| 01.4 | Container build per deployable + image publish to the registry | 3 |
| 01.5 | IaC for dev + staging; environment templates | 5 |
| 01.6 | Branch protection, PR template, CODEOWNERS, conventional commits | 2 |
| 01.7 | **Offline/air-gapped bundle skeleton** — build artifacts with no external pulls | 3 |

**DoD:** a trivial change flows commit → CI → image → dev environment automatically.
**Refs:** [plan §3.1](16-system-implementation-plan.md#31-monorepo--shared-libraries),
[FR-PLat-7](../requirements/05-functional-requirements.md#platform)

## EP-02 — `contracts` ⚑

**Goal:** the single source of cross-service truth, before any service is written.

| ID | Story | Est |
|----|-------|:---:|
| 02.1 | Lift [`reference/contracts`](../../reference/contracts/README.md); package + publish internally | 2 |
| 02.2 | Envelope build/validate + payload validator for **all 53 event schemas** | 5 |
| 02.3 | Generate TypeScript types from JSON Schema in CI; fail on drift | 3 |
| 02.4 | Generate API clients from the [OpenAPI stubs](../architecture/openapi/) | 3 |
| 02.5 | Tier-0 enum export + a CI check that no Tier-1/2 list is schema-`enum`'d | 2 |
| 02.6 | Semantic versioning + changelog discipline for the package | 2 |

**DoD:** a service and Studio both compile against generated types; a schema change breaks CI loudly.
**Refs:** [schemas](../architecture/schemas/README.md), [config §2.1](../architecture/configuration-and-reference-data.md#21-tier-0--contract-enums-frozen)

## EP-03 — `messaging` ⚑ ⟳

| ID | Story | Est |
|----|-------|:---:|
| 03.0 | ~~**Spike:** NATS JetStream vs RabbitMQ under a load-spike test~~ → [ADR-0001](../adr/0001-message-broker.md): **NATS JetStream** | — |
| 03.1 | Lift [`reference/messaging`](../../reference/messaging/README.md) onto the chosen broker | 5 |
| 03.2 | Publish-with-outbox; **atomic** state-change ⇒ event | 5 |
| 03.3 | Subscribe-with-idempotency; `SeenStore` with atomic `SET NX`/`INSERT … ON CONFLICT` ◆ | 3 |
| 03.4 | Retry, backoff, DLQ + a DLQ inspection/replay tool | 3 |
| 03.5 | Correlation/causation propagation through the async context | 3 |
| 03.6 | In-memory broker for tests + dev | 2 |
| 03.7 | Pipeline `OutboxRelay.drain()` — bounded in-flight publishes, preserving per-subject order *(from [ADR-0001](../adr/0001-message-broker.md); ~10× measured headroom)* | 3 |

**DoD:** an outbox write and its publish are proven atomic under an induced rollback; duplicate
delivery is provably safe.
**Refs:** [messaging §1.2](../architecture/04-messaging-and-data.md#12-delivery-guarantees--idempotency)

## EP-04 — `service-kit` ⚑

| ID | Story | Est |
|----|-------|:---:|
| 04.1 | Lift [`reference/service-kit`](../../reference/service-kit/README.md) | 2 |
| 04.2 | Health `/healthz` + readiness `/readyz` with dependency checks | 2 |
| 04.3 | Structured logging + correlation context | 3 |
| 04.4 | Config load/validate (**bootstrap only** — env/secrets, not reference data) | 2 |
| 04.5 | JWT/JWKS auth middleware + `permVersion` staleness rejection | 3 |
| 04.6 | Error taxonomy → RFC-9457 problem responses | 2 |
| 04.7 | OpenTelemetry tracing + graceful shutdown | 3 |
| 04.8 | `GET /reference` snapshot endpoint baked into the template | 3 |
| 04.9 | **Service generator** — `nx g service <name>` scaffolds a compliant service | 3 |

**DoD:** a generated empty service passes health, auth, tracing and smoke checks unmodified.

## EP-05 — `policy` ◆

| ID | Story | Est |
|----|-------|:---:|
| 05.1 | `can()` evaluator — permissions, wildcards, scope predicates | 5 |
| 05.2 | Field-group semantics; union of matching grants | 3 |
| 05.3 | `compile()` — user + groups + roles → flat effective policy | 3 |
| 05.4 | Category-subtree matching on the materialized path | 2 |
| 05.5 | **Cross-target contract tests** — identical decisions in Node and browser builds | 3 |
| 05.6 | Zero runtime deps + browser bundle-size guard in CI | 2 |

**DoD:** a table of (policy, permission, context) → decision passes identically on both targets.
**Refs:** [authorization model](../architecture/authorization-model.md)

## EP-06 — `reference`

| ID | Story | Est |
|----|-------|:---:|
| 06.1 | Descriptor types + `defineSettings()` registry | 3 |
| 06.2 | Validation from descriptors (bounds/options/pattern), server **and** client | 3 |
| 06.3 | Nearest-wins resolution with **origin level** returned | 3 |
| 06.4 | Snapshot client — fetch, cache, ETag revalidate, `config.changed` invalidation | 3 |
| 06.5 | Registry-entry guard: reject unknown `kind` (the Tier-1 safety property) ◆ | 2 |
| 06.6 | Seed loader — idempotent apply from version-controlled files | 3 |

**Refs:** [configuration & reference data](../architecture/configuration-and-reference-data.md)

## EP-07 — `data`

| ID | Story | Est |
|----|-------|:---:|
| 07.1 | Lift [`reference/data`](../../reference/data/README.md); map to `pg`/Prisma | 3 |
| 07.2 | Migration runner + conventions; expand→migrate→contract discipline | 3 |
| 07.3 | `withTransaction` + the SQL-backed outbox table | 3 |
| 07.4 | Mongo, Redis, OpenSearch clients with health checks | 3 |
| 07.5 | Provision the data plane in dev/staging via IaC | 3 |
| 07.6 | Per-service schema ownership + `channelId` conventions enforced in review | 2 |

## EP-08 — API Gateway / BFF v0 ⚑

| ID | Story | Est |
|----|-------|:---:|
| 08.1 | Fastify edge: routing, proxy to services, TLS termination | 3 |
| 08.2 | JWT authentication via JWKS; reject stale `permVersion` | 3 |
| 08.3 | Rate limiting + request-size limits | 2 |
| 08.4 | Correlation-id issuance and propagation | 2 |
| 08.5 | Aggregated `GET /reference` snapshot across services (ETag) | 3 |
| 08.6 | Access logging → `gateway.access.logged` (sampled) | 2 |

## EP-09 — WebSocket service v0

| ID | Story | Est |
|----|-------|:---:|
| 09.1 | Fastify + ws server; auth handshake | 3 |
| 09.2 | Public + private channel subscription, **permission-aware fan-out** ◆ | 5 |
| 09.3 | Broker → socket bridge | 3 |
| 09.4 | Reconnect/backoff + Studio polling fallback (NFR-AVAIL-7) | 3 |

## EP-10 — IAM v0 ⚑

| ID | Story | Est |
|----|-------|:---:|
| 10.1 | User/Credential entities; argon2id hashing ◆ | 3 |
| 10.2 | `POST /auth/login`, `/refresh`, `/logout`; rotating refresh-token family ◆ | 5 |
| 10.3 | JWKS endpoint + key rotation | 3 |
| 10.4 | Groups, roles, rules, assignments CRUD | 5 |
| 10.5 | `GET /users/me/effective-permissions` compiled per `permVersion` | 3 |
| 10.6 | `permissions.changed` / `group.membership.changed` emission | 2 |
| 10.7 | Seed the [starter roles](../architecture/authorization-model.md#9-starter-roles) | 2 |
| 10.8 | `LoginEvent` audit trail (lastLogin/lastIp) | 2 |

## EP-11 — Studio shell (Angular)

| ID | Story | Est |
|----|-------|:---:|
| 11.1 | Angular app skeleton, routing, build pipeline | 3 |
| 11.2 | Auth flow (login, token refresh, guarded routes) | 3 |
| 11.3 | **VS Code-style workbench**: activity bar, primary side bar, editor area, status bar | 8 |
| 11.4 | WebSocket client + live-update plumbing | 3 |
| 11.5 | Generated API clients wired from `contracts` | 2 |
| 11.6 | i18n/RTL scaffolding + design tokens (light/dark) | 5 |
| 11.7 | `can()` integration — permission-driven rendering | 3 |

**Refs:** [Studio front-end](../architecture/studio-frontend.md)

## EP-12 — Observability baseline

| ID | Story | Est |
|----|-------|:---:|
| 12.1 | Log aggregation + retention for all services *(structured JSON logs + correlation exist; the **collector stack is undecided** — see below)* | 3 |
| 12.2 | Metrics store + per-service golden-signal dashboards *(instrumentation + `/metrics` done; **store and dashboards** need the stack decision)* | 3 |
| 12.3 | Distributed tracing collector *(span plumbing landed with **EP-04.7**; Alloy already speaks OTLP, so this is a receiver + a backend)* | 3 |
| 12.4 | ~~Alert routing skeleton (`alert.raised` → channel)~~ | 2 |

> **Blocked on an infrastructure decision.** 12.1 and 12.3 name a *collector* — Loki/Tempo, an
> OTel collector, Elastic, a hosted vendor — and 12.2 names a *store*. Which stack runs is a
> lasting operational choice with the same weight as [EP-01.5](#ep-01--foundations) (IaC) and the
> same air-gapped constraint (A9), so it wants an ADR rather than a default.
>
> The **instrumentation** those systems consume does not depend on the answer and is built:
> Prometheus-format metrics with a cardinality guard, the four golden signals, `/metrics` on every
> deployed service, and the alert evaluator. Emitting Prometheus text is the de-facto scrape format
> and does not commit the platform to Prometheus as the store.

## EP-13 — Walking skeleton ⚑

| ID | Story | Est |
|----|-------|:---:|
| 13.1 | Minimal asset create through gateway → service → Postgres | 3 |
| 13.2 | Outbox → broker → consumer → WebSocket → Studio live update | 3 |
| 13.3 | **One end-to-end trace** spanning gateway → service → broker → consumer | 3 |
| 13.4 | Smoke suite automated in CI against dev | 3 |

**DoD = Phase 0 exit criteria.** This epic *is* the phase gate.

---

# Phase 1 — Ingest-to-Schedule spine → MVP (S04–S11)

**Exit:** on one channel — upload → validate → transcode (proxy+broadcast+thumbnail) → metadata →
search → schedule, every step audited and live-updated.

## EP-14 — HSM v1 ⚑◆

| ID | Story | Est |
|----|-------|:---:|
| 14.1 | File ledger schema — the [File record](../architecture/schemas/file.schema.json) as SoR | 5 |
| 14.2 | Storage targets + credential handling (**only HSM holds storage creds**) ◆ | 3 |
| 14.3 | Place/copy/move/delete on the online tier, streamed ◆ | 8 |
| 14.4 | Streaming checksum on placement; `file.placed` emission ◆ | 5 |
| 14.5 | Operation queue + workers with progress and resume | 5 |
| 14.6 | `GET /assets/{id}/location`; `POST /files/operations` (service-only) | 3 |
| 14.7 | Enforce **all file ops via HSM** (no other service touches storage) | 2 |

**Refs:** [HSM spec](../architecture/services/hsm.md), [FR-HSM-1,2,4,5](../requirements/05-functional-requirements.md#hsm)

## EP-15 — RIM v1 ⚑

| ID | Story | Est |
|----|-------|:---:|
| 15.1 | Chunked/resumable upload endpoint | 5 |
| 15.2 | Folder watcher (singleton per source) | 5 |
| 15.3 | Acceptance-rule engine — container/size/aspect; accept/quarantine/reject | 5 |
| 15.4 | ffprobe technical-metadata extraction | 3 |
| 15.5 | `ingest.detected/accepted/rejected` emission | 2 |
| 15.6 | Ingest queue + quarantine review API | 3 |

## EP-16 — MTS v1 ⚑

| ID | Story | Est |
|----|-------|:---:|
| 16.1 | Job queue consumer for `transcode.job.create` | 3 |
| 16.2 | FFmpeg subprocess orchestration with cancellation | 5 |
| 16.3 | Default rendition set: proxy, broadcast, thumbnail | 5 |
| 16.4 | Progress parsing → `transcode.progress` (best-effort) | 3 |
| 16.5 | `transcode.completed` with per-output checksums; `transcode.failed` | 3 |
| 16.6 | Profile registry (Tier-1); manual multi-instance scaling | 3 |

## EP-17 — MAM v1 ⚑

| ID | Story | Est |
|----|-------|:---:|
| 17.1 | Asset core schema + lifecycle states | 5 |
| 17.2 | `AssetExtended` document store + FieldSchema v1 | 5 |
| 17.3 | Free-form tags + `AssetTag` join | 3 |
| 17.4 | Simple search indexing + query | 5 |
| 17.5 | Mandatory-metadata gate before `asset.ready` | 3 |
| 17.6 | Asset lifecycle events (`created/updated/ready`) via outbox | 3 |
| 17.7 | Read cache for hot assets | 3 |
| 17.8 | **FileRef** mirror of the HSM ledger; consume `file.placed`/`transcode.completed` | 3 |

## EP-18 — Scheduling v0

| ID | Story | Est |
|----|-------|:---:|
| 18.1 | Schedule + ScheduleItem schema (the **reel** model) | 5 |
| 18.2 | Program-table CRUD per channel | 5 |
| 18.3 | `schedule.updated` emission | 2 |
| 18.4 | Materialized item starts; thin write path (**no per-write overlap/gap blocking**) | 3 |

**Refs:** [FR-SCH-9](../requirements/05-functional-requirements.md#scheduling) — validation is
on-demand, deliberately not a write gate.

## EP-19 — Logging v1

| ID | Story | Est |
|----|-------|:---:|
| 19.1 | Audit sink consuming all events; append-only store | 5 |
| 19.2 | Audit-event contract with field-level `delta` at write time | 3 |
| 19.3 | `GET /logs` + query API, permission-filtered | 3 |
| 19.4 | Retention + cold-storage tiering | 3 |

## EP-20 — Studio MVP pages

| ID | Story | Est |
|----|-------|:---:|
| 20.1 | Media panel — browse tree, recent, filters | 5 |
| 20.2 | **Asset editor** — Basic info + Files tabs, permission-gated fields | 8 |
| 20.3 | Ingest/Import panel — queue, upload, quarantine | 5 |
| 20.4 | Search — simple query + results | 3 |
| 20.5 | Schedule editor v0 — reel view, add/move/remove | 8 |
| 20.6 | Dashboard (basic) — system state, new items | 5 |
| 20.7 | User management (basic) | 3 |
| 20.8 | Transfer tray — grouped upload/download progress | 3 |
| 20.9 | Live updates wired to WebSocket across panels | 3 |

## EP-21 — MVP hardening & pilot readiness

| ID | Story | Est |
|----|-------|:---:|
| 21.1 | End-to-end MVP acceptance test (upload → schedule) automated | 5 |
| 21.2 | Deploy to the [minimum viable footprint](../requirements/07-hardware-requirements.md#9-minimum-viable-footprint-for-the-mvp-milestone) | 3 |
| 21.3 | **Install + first restore drill** rehearsed ([runbook](../operations/17-operations-runbook.md)) | 3 |
| 21.4 | Performance sanity against MVP-relevant NFRs | 3 |
| 21.5 | Pilot feedback loop + defect triage rhythm | 2 |

---

# Phase 2 — Workflow, approval & collaboration → Beta (S12–S19)

> Refined into stories 2026-10-11 (EP-28 on 2026-10-09). The headline table is kept as the summary;
> the tables below are the backlog, and each story is a sub-issue of its epic. A ✅ story shipped
> ahead of its phase, with the PR that did it. A *spike* or *decision* story is a written artifact the
> stories after it wait on; Phase 2's were decided on 2026-10-12 (below).

**Phase 2 decisions** (product owner, 2026-10-12) — each recorded where its design lives:

| Story | Question | Decided | Recorded in |
|---|---|---|---|
| 22.1 | BMS durable runtime | Temporal (TS SDK), self-hosted on the platform's Postgres | [ADR-0010](../adr/0010-bms-durable-runtime.md) |
| 23.3 | Designer canvas | Foblex Flow (D8 confirmed) | [brief D8](../01-technical-brief.md), [DSL §12](../architecture/bms-workflow-dsl-and-designer.md) |
| 23.6 | Expression language scope | A restricted FEEL subset, refused beyond it at publish | [DSL §3](../architecture/bms-workflow-dsl-and-designer.md#3-expression-language--feel) |
| 25.7 | Live notifications | Per-user streams by identity match; merged after security review (#580) | [websocket §5](../architecture/services/websocket.md#5-messaging) |
| 26.1 | Editor playback | Short-GOP H.264 editing proxy in `<video>`; spike confirms | [media-editor §7](../architecture/services/media-editor.md#7-dependencies) |
| 27.2 | MAM search store | Postgres; OpenSearch only past a measured threshold (27.7) | [mam.md §13](../architecture/services/mam.md) |
| 29.2 | MTS autoscaling | Optional KEDA; MTS holds no cluster permissions | [mts.md §6.2](../architecture/services/mts.md#62-elasticity) |
| 30.3 | Several channels | One session, a current channel in Studio | [studio-frontend §3a](../architecture/studio-frontend.md) |
| 32.2 | Feed mapping | A field-mapping table with allowlisted transforms; no code | [integration-feeds §6.2](../architecture/services/integration-feeds.md#62-inbound-feed-import) |

| Epic | Story headlines |
|------|-----------------|
| **EP-22 BMS v1** | Temporal ([ADR-0010](../adr/0010-bms-durable-runtime.md)) · durable runtime · `Effects` boundary + pure interpreter · command/event adapters · human-step wait · canonical ingest-to-air preset · instance state API · timeout/retry/compensation |
| **EP-23 Workflow designer** | DSL validator · **DSL ⇄ BPMN lossless converter** (`bpmn-moddle` + `atlas:` extension) · Foblex Flow canvas · palette + property panel · FEEL expression editor · publish/version flow · import/export BPMN |
| **EP-24 Review & approval** | Review points at multiple workflow positions · manual approve/reject verdicts + retained history · category-inherited **expiry** → re-review · **rejected-retention** → purge scheduler · air-gating at export · verdict audit |
| **EP-25 Notifications** | Task entity + state machine · inbox + unread counts · user/group messaging · notification-type registry + templates · per-user preferences · WebSocket delivery · **task→BMS feedback** |
| **EP-26 Media Editor v1** | EditProject persistence · timeline UI (trim/arrange) · proxy scrubbing · transitions/filters · `editor.render.requested` → MTS · render-to-new-version · progress + failure handling |
| **EP-27 MAM v2** | Advanced faceted search · shot-list · metadata schema editor · auto-vs-manual field distinction · version chain + replace-with-clone |
| **EP-28 Classification** | Category tree + materialized path · **live per-field inheritance with override** · per-role cast inheritance · subjects/structures/classifications vocabularies · people register · faceted search across all axes |
| **EP-29 MTS v2** | Autoscale on queue depth (optional KEDA) · VTT filmstrip · hover preview · per-channel/per-type profiles |
| **EP-30 Multi-channel & theming** | Channel isolation end-to-end · per-tenant + per-user themes · i18n + **RTL** · workspace persistence |
| **EP-31 Scheduling v1** ◆ | On-demand validation (gaps/overlaps/rights/availability) · approved-and-not-expired gate · **MCRList serializer** (pluggable) · send-to-air export · **control-room path rewrite** ◆ · export verification |
| **EP-32 Integration inbound** | Inbound feed authoring · JSON/XML mapping templates · scheduling + retries · `feed.item.received` · delivery log |
| **EP-33 Config admin** | Generated settings UI from descriptors · vocabulary admin (deprecate/merge) · registry admin · seed export/import CLI · CI drift report |

### EP-22 — BMS v1 (refined 2026-10-11)

Source: [bms-plan](services/bms-plan.md) §2; [bms.md](../architecture/services/bms.md).

| ID | Story | Est |
|----|-------|:---:|
| 22.1 | ✅ ADR: durable runtime — **Temporal** (TS SDK), self-hosted on the platform's Postgres; decided without the comparison spike, the checks it would have run are EP-22.3's ([ADR-0010](../adr/0010-bms-durable-runtime.md)) | 5 |
| 22.2 | ✅ Scaffold `bms` (`nx g service`) + the `WorkflowDefinition` store; the DSL validator in `@atlas/contracts/workflow`, the FEEL subset enforced, validated on publish (#510) | 5 |
| 22.3 | ✅ Temporal in the cluster + the worker behind the `Effects` boundary with the pure interpreter — one instance per workflow; timers, retries and waits survive restarts; ADR-0010's four checks recorded: the worker needs glibc (BMS on `node:24-slim`), workflow code bundled at image build, state in our Postgres, and the crash test — both pods killed mid-timer, the instance finishes; a waiting instance survives the restore drill (#513, #515) | 8 |
| 22.4 | ✅ Command/event adapters — a command step issues the target service's own command, records `workflow.step.requested`, awaits its completion event: a closed list of commands a workflow may issue (`WORKFLOW_COMMANDS`, refused at publish otherwise), a correlation id derived per issue, and a durable completion router; MTS answers a refused command with `transcode.failed` (bms.md §13d) | 5 |
| 22.5 | ✅ Human-task step — `workflow.task.created` (user/role), waits on the correlated completion: an await keyed by the derived task id, `task.updated` → `done` signals the step with its outcome (bms.md §13e) | 5 |
| 22.6 | ✅ Manual-review step — `reviewPointId`, resolves on `asset.approved`/`rejected`, placeable at several points (review plan WS-G): MAM's verdict at the point (or naming none) moves the workflow and closes the task, which is never completed by hand; and the event fan-out a wait-event step needs — a closed `WORKFLOW_EVENTS` list, `correlate` as equality keys matched by the router (decided 2026-10-16; bms.md §13f) | 3 |
| 22.7 | ✅ Canonical ingest-to-air preset — ingest → transcode → catalogue → review → schedule, driven end to end (send-to-air stays EP-31's): start triggers (a closed `WORKFLOW_TRIGGERS`, `ingest.accepted`; every matching active workflow once per event, as BMS), and the event buffer — a step takes the earliest matching event since its instance started (decided 2026-10-17; bms.md §13g) | 5 |
| 22.8 | ✅ Instance state API — `GET /instances/{id}` with step history (shipped with 22.3, #513/#515) | 3 |
| 22.9 | ✅ Timeout / retry / compensation semantics; a step that keeps failing dead-letters: a waiting step's timeout goes to its `onError`, `retry` is a command's only; a task nobody is to work on is cancelled; a run nothing catches raises `alert.raised` and is listed by `?state=failed` (decided 2026-10-17; bms.md §13h) | 5 |
| 22.10 | ✅ Re-review re-entry — `asset.expired` opens a fresh manual-review task: a `WORKFLOW_TRIGGERS` entry and the `re-review-on-expiry` preset, its review at its own point (bms.md §13i) | 2 |
| 22.11 | ✅ Workflow states `draft` / `active` / `inactive` / `archived` (deactivate and archive refused while instances run), the catalog every authenticated user loads at sign-in, `workflow.changed` broadcast to all; change logs under a dedicated `workflow:audit` (decided 2026-10-13, #516); the Administrator starter role is `*:*` (decided 2026-10-15) (#517, #519, #518) | 5 |

**Decided 2026-10-12:** 22.1 → Temporal ([ADR-0010](../adr/0010-bms-durable-runtime.md)).

### EP-23 — Workflow designer (refined 2026-10-11)

Source: [bms-plan](services/bms-plan.md) §2 steps 6–8 and "Designer & format — decisions".

| ID | Story | Est |
|----|-------|:---:|
| 23.1 | ✅ Palette endpoint (`GET /workflows/palette`: step kinds + config schemas) and `POST /workflows/{id}/validate` (reachability, unbound refs, edge types): config schemas self-contained, `choices` from the closed lists; validate since 22.2 (DSL §5) | 3 |
| 23.2 | ✅ Lossless DSL ⇄ BPMN 2.0 converter in `contracts` (`bpmn-moddle` + `atlas:` extension elements + DI layout), round-trip tested: `@atlas/contracts/bpmn`, every schema field and the layout round-trip, out-of-subset refused per element (DSL §11) | 8 |
| 23.3 | ✅ Decision: the canvas is **Foblex Flow**, as D8 had it (confirmed 2026-10-12) | 2 |
| 23.4 | ✅ Studio canvas — nodes and edges edited thin over the definition: Foblex Flow over the definition signal, palette add, connect/move/remove, debounced validation markers, CAS save (DSL §12.2) | 8 |
| 23.5 | ✅ Palette + property panels generated from the step kinds' config schemas: one recursive renderer over the palette's schemas (`x-atlas-type`/`x-choices` annotations), an edge panel (name, condition, branch default) (DSL §12.3) | 5 |
| 23.6 | ✅ FEEL expression editor for conditions, over the **restricted subset** decided 2026-10-12 ([DSL §3](../architecture/bms-workflow-dsl-and-designer.md#3-expression-language--feel)): publish's own checker in the browser (`@atlas/contracts/workflow-feel`), live verdicts, insertable roots/vars/functions | 5 |
| 23.7 | ✅ Publish/version flow — draft → published, a published version immutable: publish only on a clean judgement (Save and publish), 422 issues painted, a versions picker (read-only), activate/deactivate/archive with BMS's running count (DSL §12.2) | 3 |
| 23.8 | ✅ Import/export BPMN from Studio: BMS `POST /workflows/import` + `GET /workflows/{id}/export` over the 23.2 converter, and Studio's Workflows panel (list, import, export) | 2 |
| 23.9 | ✅ Live-instance overlay — the canvas coloured by a running instance's step history (FR-BMS-6): on the pinned version, read-only; a live run re-read every 3 s and on a `workflow.*` event naming it (no per-step event exists) (DSL §12.4) | 3 |

**Decided 2026-10-12:** 23.3 → Foblex Flow; 23.6 → a restricted FEEL subset.

### EP-24 — Review & approval (refined 2026-10-11)

Source: [review-lifecycle plan](15-review-lifecycle-implementation-plan.md) WS-A…K.

| ID | Story | Est |
|----|-------|:---:|
| 24.1 | ✅ Manual approve/reject verdicts on the MAM lifecycle, `asset:approve`, audited (EP-17) | 3 |
| 24.2 | ✅ Category-inherited expiry, snapshotted at approval (FR-TAX-7, FR-APP-7) (#414) | 3 |
| 24.3 | ✅ Auto-approve where the category chain says `reviewNeeded: false` (#418) | 2 |
| 24.4 | ✅ Retained verdict history — `GET /assets/{id}/verdicts` (WS-C): `review_verdicts`, written with the transition, append-only by trigger, manual and automatic (mam.md §13y) | 3 |
| 24.5 | ✅ Expiry scheduler — an approved asset past `expiresAt` becomes `expired` with `asset.expired`, needing re-review (WS-D): a leaderless, idempotent sweep in MAM every 60 s; `asset.expired` names the `priorApprover` (mam.md §13z) | 5 |
| 24.6 | ✅ Rejected-retention purge — past `retainUntil`, the asset is purged and its files released through HSM (touches HSM deletion) ◆ — a `purged` tombstone (decided 2026-12-10), every file deleted at once (mam.md §13ah, hsm.md §13c) | 5 |
| 24.7 | ✅ Review points at several workflow positions (with EP-22.6) — decided 2026-11-06: only one point approves (marked, else the last); every other point's approval is a pass (`asset.reviewed`), retained; a rejection anywhere rejects (bms.md §13j, mam.md §13s) | 3 |
| 24.8 | ✅ Air-gating at export — only approved, unexpired media reach air (with EP-31.5) ◆ — the guard, `airGate` (decided 2026-12-10: built now, wired by send-to-air 31.7; scheduling.md §13d) | 3 |
| 24.9 | ✅ Studio review queue + verdict UI — approve/reject with reason and expiry, history shown (WS-H): the asset editor's Review section, badges, the Media panel's *Needs review* (`?state=ready,expired`); fixed MAM's permanent and re-review expiry on the way (mam.md §13x) | 5 |

**Not AI-fast-tracked (◆):** 24.6, 24.8 — 2 reviewers + pairing.

### EP-25 — Notifications (refined 2026-10-11)

Source: [notifications-plan](services/notifications-plan.md) §2; lift from [`reference/notifications-service/`](../../reference/notifications-service/).

| ID | Story | Est |
|----|-------|:---:|
| 25.1 | ✅ Scaffold `notifications`, lifting the reference slice — tasks from `workflow.task.created`, re-review notifications from `asset.expired`, `GET /inbox`, on a store port (sqlite + Postgres); routed, deployed, in the chart and the drill (notifications.md §13a) | 3 |
| 25.2 | ✅ Task entity + state machine — create/assign/forward/close; materialised from `workflow.task.created`: claim first (first claim wins), `task:assign`/`task:admin`/`task:audit`, a task's participants read its history (decided 2026-10-16; notifications.md §13c) | 5 |
| 25.3 | ✅ Inbox + unread counts — `GET /inbox`, resolving the caller's roles and groups at read time (a signed internal IAM call, `iam-read-keys`, decided 2026-10-16; notifications.md §13b) | 3 |
| 25.4 | ✅ User and group messaging, permission-aware: `message:send`, to any user or group of the channel; a group's message read by its members at read time; the audit holds metadata, not the body (decided 2026-10-18; notifications.md §13d) | 5 |
| 25.5 | ✅ Notification-type registry + templates (Tier 1) and the event → notification pipeline (`asset.approved`, `asset.expired`, `transcode.failed`, `alert.raised`, mentions): the registry, the pipeline with every recipient re-checked, an alert as one notification for the holders of `ops:read` resolved at read (decided 2026-10-18; notifications.md §13e) | 5 |
| 25.6 | ✅ Per-user preferences — per type, opt in/out: the channel's `defaultOn` until chosen, a `mandatory` type never off (the write refused); a shared alert filtered at read (decided 2026-10-18; notifications.md §13f) | 3 |
| 25.7 | ✅ (merged 2026-11-08 after the product owner's security review, #580) Live delivery on **per-user streams** (decided 2026-10-12: a message naming `recipientUserId` reaches only that user's connections — [websocket §5](../architecture/services/websocket.md#5-messaging)); a new eligibility rule, so its PR waits for the product owner's security review | 3 |
| 25.8 | ✅ Task → BMS feedback — completing a task resolves the waiting workflow step (BMS's completion router consumes `task.updated`; bms.md §13e) | 3 |
| 25.9 | ✅ Studio inbox panel — tasks, messages, notifications, live: tasks (claim, outcomes, a review task pointing at MAM), notifications (read, open), messages, preferences; re-read every 30 s and on resync until 25.7's live delivery (studio-frontend.md, Inbox) | 5 |

**Decided 2026-10-12:** 25.7 → per-user streams by identity match (security review on the PR).
**Decided 2026-10-16:** a task offered to a role or a group is one row, resolved to people when an inbox is READ — not fanned out when it is made (`PrincipalKind` gains `role`). A role/group task is CLAIMED before it is acted on (first claim wins); `task:assign` (Editor+) hands work out, `task:admin` cancels or reassigns (a workflow's task is never cancelled by hand); a task's history is read by its participants or under `task:audit`.

### EP-26 — Media Editor v1 (refined 2026-10-11)

Source: [media-editor.md](../architecture/services/media-editor.md) (D3: basic NLE, a capability in MAM + MTS).

| ID | Story | Est |
|----|-------|:---:|
| 26.1 | ✅ Spike: frame-accurate scrubbing on a **short-GOP H.264 editing proxy** in `<video>` + `requestVideoFrameCallback` confirmed in Chrome + Firefox (frame-exact via `floor(mediaTime·fps)`), **GOP 12** set ([ADR-0011](../adr/0011-editing-proxy-scrubbing.md); harness `spikes/editor-scrubbing`) | 3 |
| 26.2 | ✅ `EditProject` persistence (MAM document store) + API — channel-scoped, compare-and-set save, render issues `editor.render.requested` + `rendering` in one transaction ([mam.md §13aa](../architecture/services/mam.md#13aa-as-built--ep-262-the-media-editors-editproject-persistence--api), #592) | 5 |
| 26.3 | ✅ Timeline UI — trim and arrange: the asset editor's **Edits** section (`GET /assets/{id}/edit-projects`) and an edit-project tab — clips by file and timecode, reordered, saved compare-and-set, rendered as the source's next version; the GOP-12 **editing proxy** (`edit-proxy`, `proxy`/`edit`) in every video's first renditions ([media-editor.md §5.2](../architecture/services/media-editor.md#52-the-editor-in-studio-as-built-ep-263--ep-268)). Playing it in the timeline is 26.4 | 8 |
| 26.4 | ✅ Proxy scrubbing on the VTT filmstrip (with EP-29.4/29.5's filmstrip + hover-preview renditions, #586). **The browser media path** ([ADR-0012](../adr/0012-signed-media-urls.md)): MAM signs a short-lived URL, HSM serves it with HTTP Range, and the gateway's `/media/` route is public and streamed. **The player**: Studio's `<video>` on the editing proxy, frame-exact `floor(mediaTime·fps)` on the rate MTS now records (`Rendition.frameRate`), a bounded seek wait, Set in / Set out into the selected clip, filmstrip scrubbing, and re-signing before expiry ([media-editor.md §5.2](../architecture/services/media-editor.md#52-the-editor-in-studio-as-built-ep-263--ep-268)) | 3 |
| 26.5 | ✅ Transitions and filters from an allowlist (never raw FFmpeg — the profile-registry rule): Tier-0 `Transition`/`ClipFilter` `$defs`; MAM validates at the save and MTS at the render (same rule), MTS compiles each name to a fixed `xfade`/`acrossfade`/filter graph; Studio offers them per clip ([media-editor.md §5.3](../architecture/services/media-editor.md#53-transitions-and-filters-as-decided-in-building-them-ep-265)) | 5 |
| 26.6 | ✅ `editor.render.requested` → MTS render job — one input-seeked input per clip, `concat`, the profile's `-vf` after the join, frame-exact by PSNR on the real binary; placed as the NEW asset's `original` (`outputAssetId`, minted by MAM), its first renditions queued; refusals answered ([mts.md §13](../architecture/services/mts.md#ep-266--rendering-an-edit-decision-list)) | 5 |
| 26.7 | ✅ Render to a new version (with EP-27.6's version chain) — the render arrives as its own asset in ONE MAM transaction: linked as `targetAssetId`'s next version, or standing alone with the source's metadata and scope; a target versioned mid-render lands standalone with `versionRefused` ([mam.md §13ab](../architecture/services/mam.md#13ab-as-built--ep-266--267-a-render-becomes-an-asset-of-its-own)) | 3 |
| 26.8 | ✅ Render progress + failure handling in the editor — the backend with 26.6/26.7 (`transcode.failed` → project `failed` with the reason); in the edit-project tab, progress live from `transcode.progress` under the project's `outputAssetId` (forward only) with a poll for the outcome: rendered opens the new asset, failed shows MTS's reason | 2 |

**Spike first:** 26.1 — the approach is decided (short-GOP editing proxy); the spike confirms it and its report is the artifact.

### EP-27 — MAM v2 (refined 2026-10-11)

Source: [mam-plan](services/mam-plan.md) §2.

| ID | Story | Est |
|----|-------|:---:|
| 27.1 | ✅ Advanced faceted search over effective values (#419, #417) | 8 |
| 27.2 | ✅ Decision: MAM's search **stays in Postgres**; OpenSearch only if 27.7 fails NFR-PERF (decided 2026-10-12, [mam.md §13](../architecture/services/mam.md)) | 2 |
| 27.3 | ✅ Shot-list — time-coded segments on an asset, audited: millisecond offsets, replaced whole, every change an asset revision under the `shotlist` field group; Studio's Shot list section (mam.md §13v) | 5 |
| 27.4 | ✅ Metadata schema editor — field schemas in Studio's Admin panel: the view + an editor tab; MAM's write now validated (by path), compare-and-set, audited (mam.md §13w) | 5 |
| 27.5 | ✅ Auto-vs-manual field provenance — AI/derived values kept distinct, never overwriting what a person entered: every core field's source (user > technical > ai), a lower-ranked value held beside the field, settled by a PATCH or dismissed; ingest and MTS's measured duration are its producers (mam.md §13u) | 3 |
| 27.6 | ✅ Version chain + replace-with-clone — `POST /assets/{id}/versions` makes another asset (the new media) the next version, its metadata cloned; `asset.replaced(oldId, newId)`; the old asset takes no further verdict; Scheduling carries the old asset's rights windows and WARNS on reels still naming it — never re-points them (decided 2026-11-06; mam.md §13t, scheduling.md §6.3) | 5 |
| 27.7 | Search performance check at a target catalogue size against NFR-PERF — the threshold past which 27.2 moves search to OpenSearch | 3 |

**Decided 2026-10-12:** 27.2 → Postgres, measured by 27.7.


### EP-28 — Classification & discovery (refined 2026-10-09)

The first Phase 2 epic refined into stories, because its first story shipped early: the category
tree (#260) unblocked the Media panel's browse tree in Phase 1. Decided with the product owner:
**inheritance is live per field** (data-model §2.2) and **an asset's own list replaces the
category's** — for subjects, classifications and tags alike; cast inherits **per role**.

| ID | Story | Est |
|----|-------|:---:|
| 28.1 | ✅ Category tree as an entity — immutable keys, materialized paths, audited move, paths resolved for authorization (#260) | 5 |
| 28.2 | ✅ **Live per-field inheritance** — category scalar defaults (structure, genre, supply type, production group/date) and policies (`reviewNeeded`, `keepDuration`, `defaultExpiry`) resolved nearest-ancestor-wins; an asset reads its effective values with their origin; the mandatory-metadata gate reads effective values; `defaultExpiry` snapshotted into `expiresAt` at approval (FR-TAX-7/9, FR-APP-7). Studio: defaults/policies on the category editor, *inherited* + reset-to-inherited on the asset editor | 8 |
| 28.3 | ✅ Controlled vocabularies — structures, genres, supply types, production groups, classifications, subjects, cast roles: operator-managed, deprecate-not-delete, merge, in the reference snapshot; the media-default fields hold **term ids** (decided 2026-10-09) (FR-TAX-3/4/8) | 5 |
| 28.4 | ✅ Xref defaults — subjects, classifications, tags on a category, inherited onto media; an asset's own list replaces the category's | 5 |
| 28.5 | ✅ People register + cast & crew with **per-role** inheritance (FR-TAX-9a) | 5 |
| 28.6 | ✅ Faceted search across category, subject, classification, tag and person — over EFFECTIVE values, so a category edit is findable at once (FR-TAX-5/6) | 8 |
| 28.7 | ✅ Policies take effect — `reviewNeeded: false` **auto-approves on ready** (decided 2026-10-10); `keepDuration` **handed to HSM** on `asset.approved` (decided 2026-12-10) — the tiering that acts on it is EP-36's first story | 3 |

**Decision points:** 28.6 must choose how inherited values reach the search index — resolve at
query time (a category join) or project effective values and re-project a subtree on
`taxonomy.updated`; 28.7's `reviewNeeded: false` means *auto-approve* or *approval optional*, a
product call with EP-24.

### EP-29 — MTS v2 (refined 2026-10-11)

Source: [mts-plan](services/mts-plan.md) §2 steps 4–5.

| ID | Story | Est |
|----|-------|:---:|
| 29.1 | ✅ Per-channel / per-type profiles (#354 (EP-16.6)) | 3 |
| 29.2 | ✅ Decision: **optional KEDA** — a `ScaledObject` from the chart when KEDA is installed, fixed `replicas.mts` otherwise; MTS holds no Kubernetes permissions (decided 2026-10-12, [mts.md §6.2](../architecture/services/mts.md#62-elasticity)) | 2 |
| 29.3 | ✅ Autoscale workers on queue depth through KEDA (the chart's `ScaledObject`, its trigger, min/max, the offline bundle carrying KEDA), draining on scale-in — `metrics-api` on MTS's `/scaling/depth` ([mts.md §6.2](../architecture/services/mts.md#62-elasticity)) | 5 |
| 29.4 | VTT filmstrip rendition (sprite + WebVTT) | 3 |
| 29.5 | Hover-preview rendition | 3 |

**Decided 2026-10-12:** 29.2 → optional KEDA.

### EP-30 — Multi-channel & theming (refined 2026-10-11)

Source: [studio-frontend.md](../architecture/studio-frontend.md) §5, [authorization-model.md](../architecture/authorization-model.md).

| ID | Story | Est |
|----|-------|:---:|
| 30.1 | ✅ i18n (en/ar) + RTL (EP-11.6) | 3 |
| 30.2 | ✅ Channel isolation, end to end — a cross-tenant suite over every service's reads, writes, topics and history ([`isolation.test.mjs`](../../infra/smoke/isolation.test.mjs), authorization-model §5a; found #577, fixed by #583) | 5 |
| 30.3 | ✅ Decision: **one session, a current channel in Studio** — tokens are not channel-bound; services enforce per resource channel as today (decided 2026-10-12, [studio-frontend §3a](../architecture/studio-frontend.md#3a-several-channels-decided-2026-10-12-ep-303)) | 2 |
| 30.4 | ✅ Channel switching in Studio — the current channel in the status bar, among the channels the user holds a grant in; scopes lists, trees, live subscriptions and creation. As built: IAM re-issues the token (`POST /auth/channel`), only where no unscoped rule would follow the person ([authorization-model §5b](../architecture/authorization-model.md#5b-moving-a-session)) | 5 |
| 30.5 | ✅ Per-tenant theme — tokens from the channel's settings: an accent per palette in IAM's `studio` settings area, contrast-checked (decided 2026-12-05, [studio-frontend §5.1](../architecture/studio-frontend.md#51-as-built--a-channels-brand-ep-305-decided-2026-12-05)) | 3 |
| 30.6 | ✅ Per-user theme preference — `theme.mode` (system/light/dark/high-contrast) as the person's own setting, following them into every channel; a high-contrast palette ([studio-frontend §5.2](../architecture/studio-frontend.md#52-as-built--the-persons-palette-ep-306)) | 2 |
| 30.7 | ✅ Workspace persistence server-side, per user — per person and channel in IAM (`/users/me/workspace`), compare-and-set, not audited (decided 2026-12-05, [studio-frontend §7.1](../architecture/studio-frontend.md#71-as-built--the-workspace-server-side-ep-307-decided-2026-12-05)) | 3 |

**Decided 2026-10-12:** 30.3 → one session, a current channel.

### EP-31 — Scheduling v1 (refined 2026-10-11)

Source: [scheduling.md](../architecture/services/scheduling.md) §13a; [scheduling-plan](services/scheduling-plan.md).

| ID | Story | Est |
|----|-------|:---:|
| 31.1 | ✅ On-demand validation — gaps, overlaps, anchors, approval, expiry at air time (#368) | 5 |
| 31.2 | ✅ Rights windows (#369, #370) | 3 |
| 31.3 | ✅ Rendition availability, asked of HSM (#406) | 3 |
| 31.4 | ✅ Copy a range onto another day (FR-SCH-13) (#407) | 3 |
| 31.5 | ✅ Approved-and-not-expired guard at serialization ◆ — the air gate, with EP-24.8 (scheduling.md §13d); 31.7 calls it first | 3 |
| 31.6 | ✅ MCRList serializer, pluggable, against real Cinegy samples ◆ — a real 281-item playlist rebuilt byte for byte; a reel with a live item is refused until a sample shows one (scheduling.md §13e, doc 14 §5.1) | 8 |
| 31.7 | ✅ Send-to-air export through HSM ◆ — `POST /schedules/{id}/send-to-air`; the playlist is published last, once every file is at the destination (scheduling.md §13f, hsm.md §13f) | 5 |
| 31.8 | ✅ Control-room path rewrite ◆ — one rule names the copy and the path the playlist carries (hsm.md §13e) | 3 |
| 31.9 | ✅ Export verification ◆ — every copy and the playlist read back at the destination before they are put in place; every file looked for again before the playlist that names it (hsm.md §13g) | 3 |
| 31.10 | ✅ Export profiles registry (`/export-profiles`: format, destination, rewrite rule) — destination a name on HSM's deployment allow-list (`export.destinations`), rewrite `{ playoutRoot, pathStyle }` (decided 2026-12-06, [scheduling.md §13b](../architecture/services/scheduling.md#13b-as-built--ep-3110-export-profiles)) | 3 |
| 31.11 | ✅ Studio's send-to-air — in the schedule editor: send under an export profile, every item a refusal names marked on the reel, the schedule's sendings and how each ended, live (#825, scheduling.md §13g) | 5 |
| 31.12 | ✅ Studio's export profiles — added, changed and removed in the Schedule panel, with the folder the playout will open shown as its root is typed (#827, scheduling.md §13g) | 3 |

**Not AI-fast-tracked (◆):** 31.5, 31.6, 31.7, 31.8, 31.9 — 2 reviewers + pairing.

### EP-32 — Integration inbound (refined 2026-10-11)

Source: [integration-feeds-plan](services/integration-feeds-plan.md) §2.

| ID | Story | Est |
|----|-------|:---:|
| 32.1 | ✅ Scaffold `integration` + the feed-definition registry — `/feeds/in`, CAS on `version`, audited, `feed:read`/`feed:admin` ([integration-feeds §13.1](../architecture/services/integration-feeds.md#131-as-built--ep-321-the-inbound-feed-registry)) | 3 |
| 32.2 | ✅ Decision: a **field-mapping table** — source path → target field + one allowlisted transform; no expressions, no code; JSONata not adopted (decided 2026-10-12, [integration-feeds §6.2](../architecture/services/integration-feeds.md#62-inbound-feed-import)) | 2 |
| 32.3 | ✅ JSON/XML mapping tables — Atlas's own restricted path grammar (decided 2026-12-04: no JSONPath/XPath library, nothing evaluated), the transform allowlist, checked on save against MAM's asset targets, preview on a pasted sample ([integration-feeds §6.2](../architecture/services/integration-feeds.md#62-inbound-feed-import)) | 5 |
| 32.4 | ✅ Per-feed scheduling + retries (a leased worker, like recorders); fetching behind a DEPLOYMENT egress allowlist, private ranges always refused (decided 2026-12-04, [integration-feeds §10](../architecture/services/integration-feeds.md#10-security--data-sensitivity)) | 5 |
| 32.5 | ✅ `feed.item.received` — dedupe by the source's key (`feed_items`), validation, assets created through MAM under a minted id (lookups resolved; `feed.item.rejected` when MAM refuses) ([integration-feeds §13.4](../architecture/services/integration-feeds.md#134-as-built--ep-325-items-into-mam-dedupe-feeditemreceived-the-asset)) | 5 |
| 32.6 | ✅ Delivery log — each announced item `announced` → `created`/`rejected` from MAM's answers; `GET /feeds/{id}/deliveries` by run and status, with counts ([integration-feeds §13.5](../architecture/services/integration-feeds.md#135-as-built--ep-326-the-delivery-log)) | 3 |
| 32.7 | ✅ Studio: inbound feed authoring — the Feeds panel; a feed as an editor tab: definition, mapping table, preview on a pasted sample, runs and the delivery log ([integration-feeds §13.6](../architecture/services/integration-feeds.md#136-as-built--ep-327-studio-inbound-feed-authoring)) | 5 |

**Decided 2026-10-12:** 32.2 → a field-mapping table.

### EP-33 — Config admin (refined 2026-10-11)

Source: [configuration-and-reference-data.md](../architecture/configuration-and-reference-data.md) §10.

| ID | Story | Est |
|----|-------|:---:|
| 33.1 | ✅ Vocabulary admin (deprecate / merge) (#415) | 3 |
| 33.2 | ✅ Settings rows + `config.changed` in the service template, wiring `@atlas/reference`: the `settings` table every service is given (`@atlas/data`/`-pg`, one suite), `@atlas/settings` (who writes a level, the view, the audit + `config.changed` each write commits), `/settings/<area>` per owner; MAM first — `review.rejectedRetention` (FR-APP-8, unset keeps rejected media; decided 2026-11-27) — [configuration §11](../architecture/configuration-and-reference-data.md) | 5 |
| 33.3 | ✅ Generated settings UI from descriptors, origin level + reset to inherited (FR-CFG-5): Admin › Settings — the control from the type, the value in effect and its origin, an editor per `writable` level validated by `@atlas/reference`'s own `validateWrite`, compare-and-set save, reset where a level has a value ([configuration §11](../architecture/configuration-and-reference-data.md)) | 5 |
| 33.4 | ✅ Registry admin — a generic Tier-1 registry view; the first registry served is MAM's media types (decided 2026-12-05): built-ins per handler, a channel's overrides and own entries, assets validated against the enabled ones ([configuration §12](../architecture/configuration-and-reference-data.md#12-the-first-served-registry--media-types-ep-334-decided-2026-12-05)) | 5 |
| 33.5 | ✅ Seed bundle export/import CLI — `npm run ref` (`tools/ref`): portable ids, SHA-256 digest + Ed25519 signature, additive import through the owners' audited CAS writes (`--update` to change, never deletes), `--dry-run`; areas `settings.mam`, `vocabularies`, `notification-types`, `transcode-profiles` ([configuration §6](../architecture/configuration-and-reference-data.md)) | 3 |
| 33.6 | ✅ CI drift report — seed vs a live environment: `ref diff` (Markdown/JSON, `--fail-on-drift`) over the areas `seed/reference` declares; `reference-drift.yml` weekly against a secret-held environment; the smoke workflow runs the CLI end to end on kind | 2 |

---

# Phase 3 — Full-feature, integrations & HA → v1.0 (S20–S28)

| Epic | Story headlines |
|------|-----------------|
| **EP-34 BMS v2** | Author/duplicate/modify flows in Studio · per-category/type/usage flow selection · flow-position visibility on the asset · SLA timers |
| **EP-35 AI Enrichment** | Provider abstraction (online-first) · detection (objects/shots/scenes) · STT/subtitles · **face-matching against the people register** · suggestion queue (human-confirmed) · runs fully off the critical path |
| **EP-36 HSM v2** ◆ | Near-line + offline tiers · tier policies (age/usage/proximity) — the first acting on the `keepDuration` MAM hands over on `asset.approved` (EP-28.7) · restore with ETA · **integrity sweeps** · quarantine on mismatch · pre-restore for near-air media |
| **EP-37 Integration outbound** | Outbound API/feed authoring · EPG publish · HbbTV launchers · social/web publishing · delivery receipts |
| **EP-38 Newsroom** | Rundowns · stories + status flow · scripts with media refs · wires → story promotion · assignment · `rundown.ready` → Scheduling |
| **EP-39 RIM v2** | Stream/broadcast capture · segmentation (24 h → 1 h) · recorder scheduling · `recording.segment.completed` |
| **EP-40 IAM v2** | OIDC + SAML federation · MFA · service accounts |
| **EP-41 Analytics** | Reports (ingest volume, transcode throughput, restore times, user activity) · charts · permission-filtered log views · **change-history/diff read model + git-style viewer** |
| **EP-42 HA** | ≥2 replicas across the critical path · broker clustering · DB replication + failover · GPU transcoding · cloud burst |

### EP-37 — Integration outbound (refined 2026-12-08)

Source: [integration-feeds.md](../architecture/services/integration-feeds.md) §13.7; [integration-feeds-plan](services/integration-feeds-plan.md) (v2); data-model §2.3–2.4; FR-INT-2…7.

| ID | Story | Est |
|----|-------|:---:|
| 37.1 | ✅ Decisions: pull + optional push with per-feed keys; EPG as XMLTV and TV-Anytime; a generic web connector; an HbbTV launcher feed (decided 2026-12-08, [integration-feeds §13.7](../architecture/services/integration-feeds.md#137-decided--ep-371-outbound-2026-12-08)) | 1 |
| 37.2 | ✅ Category EPG fields — `showInEpg`, `epgTitle`, `epgDescription` on the category, inherited, edited in Studio (FR-INT-6) | 3 |
| 37.3 | ✅ Category web publishing profile — web state, send trigger, window, keep-duration, web metadata, featured (FR-INT-7) | 5 |
| 37.4 | ✅ Outbound feed registry — `/feeds/out`, compare-and-set, audited; per-feed API keys issued once, stored hashed, rotatable | 5 |
| 37.5 | Pull endpoint `/pub/{slug}` — key-authenticated through the gateway, rate limited; custom shapes as JSON or XML | 5 |
| 37.6 | Push delivery — egress-allowlisted, HMAC-signed, on the feed's trigger, retries, `publish.completed`/`failed` | 5 |
| 37.7 | Delivery receipts — every pull and push recorded and listed per feed | 3 |
| 37.8 | ✅ EPG builder and XMLTV — schedules to programmes, served as an outbound feed (events carry the data, decided 2026-12-08; integration-feeds §13.9–13.11) | 5 |
| 37.9 | TV-Anytime serializer behind the EPG builder | 3 |
| 37.10 | Web publish connector — category web profiles drive a signed JSON POST to a site, within its window | 5 |
| 37.11 | HbbTV launcher feed — the launcher configuration from schedules, as an outbound feed | 3 |
| 37.12 | Studio: outbound feed authoring — definitions, keys shown once, rotation, deliveries | 5 |

**Decided 2026-12-08:** 37.1. 37.4 and 37.5 authenticate partners — held for the product owner's review.

### EP-38 — Newsroom (refined 2026-12-31)

Source: [newsroom.md](../architecture/services/newsroom.md); [newsroom-plan](services/newsroom-plan.md) (v1); [data-model §6](../architecture/data-model.md#6-the-newsroom-aggregate); FR-NRC-1, FR-NRC-2, FR-STD-7. MOS (FR-NRC-3) is Post-v1.0.

| ID | Story | Est |
|----|-------|:---:|
| 38.1 | ✅ The service, rundowns and stories — `apps/newsroom` generated and deployed behind the gateway; a rundown with its ordered stories, stories in no rundown, compare-and-set, `rundown.updated` / `story.updated`, audited, read under `news:read` live and in the log | 8 |
| 38.2 | ✅ Story status and assignment — assigned → writing → review → ready, `news:approve` to Ready, a reason to go back; one assignee with a role and a due time, told in their inbox; the News producer role, and Journalists' grants | 5 |
| 38.3 | ✅ Scripts by paragraph — read, clip and note paragraphs, each its own compare-and-set, a conflict answered with the other text; timing from the channel's reading speed; who else is in the script | 8 |
| 38.4 | ✅ Clips that can air — approval, expiry and length kept from MAM's events; a script, a story and a rundown say what is not airable and why | 3 |
| 38.5 | ✅ Wires — an inbound feed may target a wire; Newsroom keeps them and makes a story from one; embargo; ninjs and NewsML-G2 mappings | 5 |
| 38.6 | ✅ Hand-off to Scheduling — `rundown.ready` places one live item with the clips inside, replaced when handed over again; `rundown.placed` / `rundown.refused`; on air and done by the clock | 8 |
| 38.7 | ✅ Rundown templates — per channel: slot, planned length, standing stories; a rundown made from one | 3 |
| 38.8 | ✅ Studio: rundowns — the Newsroom panel, the rundown editor (running order by drag and by keyboard, timing against the slot, status, hand-off) | 8 |
| 38.9 | ✅ Studio: stories and scripts — the story editor, writing by paragraph with live changes, presence and conflicts, clips from the media browser | 8 |
| 38.10 | ✅ Studio: wires, my stories and templates — read and promote wires, a journalist's own stories, templates under Admin | 5 |

**Decided 2026-12-31** (product owner): a bulletin is one live item with its clips inside; `news:approve` and a News producer role; two people write one script by paragraph, and a conflict is shown, never overwritten. The backend freeze does not apply to this epic.

### EP-39 — RIM v2 (refined 2026-12-08)

Source: [ADR-0007](../adr/0007-recorders.md); [rim.md](../architecture/services/rim.md); [rim-plan](services/rim-plan.md) (v2); FR-ING-1, FR-ING-3.
Most of EP-39 was built ahead of the epic, under ADR-0007's slices (STATUS, EP-15 row).

| ID | Story | Est |
|----|-------|:---:|
| 39.1 | ✅ Recorders, slice 1 — the `Recorder` and `/recorders`, the 24 h capture planner, `rim-recorder` workers in alternating padded slots, crash → partial + continuation, hand-off through the signed upload, `recording.segment.completed` (ADR-0007) | 13 |
| 39.2 | ✅ Recorder health, slice 2a — every hole an `alert.raised`, `GET /recorders/status`, Studio's Recorders list | 3 |
| 39.3 | ✅ Timecode on every recorded file — `tcIn`/`tcOut` on `recording.segment.completed` from the worker's clock, in the channel's zone and frame rate (ADR-0007 decision 13; the file's probed rate, the recorder's zone) | 2 |
| 39.4 | ✅ Live schedule items drive recording — a live item opens a padded window on the channel's schedule-following recorders; moved or removed, the window follows (decided 2026-12-08; rim.md, scheduling.md §13c) | 5 |
| 39.5 | The unicast relay (slice 2b) — waits on how a site's unicast feeds reach the cluster | 3 |
| 39.6 | SDI capture helper (decision 12) — for people, with a capture card and its SDK | 8 |
| 39.7 | ✅ FTP ingest through folder watchers — FR-ING-1's FTP is a watched, mounted FTP drop; no FTP client or server in Atlas (decided 2026-12-08, [rim.md](../architecture/services/rim.md)) | 1 |
| 39.8 | ✅ Category in the watcher and recorder forms (EP-34.2 follow-up) | 2 |

**Decided 2026-12-08:** 39.4 → Scheduling's live items drive recording; 39.7 → FTP through folder watchers.

### EP-34 — BMS v2 (refined 2026-12-06)

Source: [bms-plan](services/bms-plan.md) §2 (v2); [bms.md §13k](../architecture/services/bms.md#13k-decided--ep-341-flow-selection-by-scope-2026-12-06); FR-BMS-2, 3, 6.

| ID | Story | Est |
|----|-------|:---:|
| 34.1 | ✅ Decision: flow selection by scope — the most specific flow wins; ingest carries a category; `usage` out until defined (decided 2026-12-06, [bms.md §13k](../architecture/services/bms.md#13k-decided--ep-341-flow-selection-by-scope-2026-12-06)) | 1 |
| 34.2 | ✅ Ingest carries a category — an upload, watch folder or recorder may name one; `ingest.accepted` carries it; MAM files the asset there — checked with MAM at intake over `mam-read-keys` (decided 2026-12-06; rim.md §13a, mam.md §13ag, ADR-0008 amended) | 5 |
| 34.3 | ✅ Flow selection by scope at trigger time — one flow per asset per event: deepest category, then media type, then the channel default; equally specific active flows refused — a category's subtree by path, from MAM's `taxonomy.updated` (decided 2026-12-06; bms.md §13o) | 5 |
| 34.4 | ✅ Duplicate a workflow — a new draft in the channel from a published version or the draft (API + Studio; [bms.md §13l](../architecture/services/bms.md#13l-as-built--ep-344-duplicating-a-workflow)) | 2 |
| 34.5 | ✅ Flow position on the asset — `GET /instances?assetId=` and the asset editor's workflow section ([bms.md §13m](../architecture/services/bms.md#13m-as-built--ep-345-an-assets-position-in-its-flows)) | 3 |
| 34.6 | ✅ SLA timers take effect — a human task's `dueIn` and `escalation` notify or reassign; overdue tasks visible — both actions NOTIFY for now (reassign deferred), overdue flagged at read with `?overdue=true` (decided 2026-12-06; bms.md §13n, notifications.md §13h) | 5 |
| 34.7 | ✅ Step policies in the designer — retry, timeout and onError per step in the property panel (and a command's compensation; [DSL §12.3](../architecture/bms-workflow-dsl-and-designer.md#123-property-forms-from-json-schema)) | 3 |
| 34.8 | ✅ Scope in the designer — a flow's category and media type set on the canvas, shown in the catalog ([DSL §12.3](../architecture/bms-workflow-dsl-and-designer.md#123-property-forms-from-json-schema)) | 2 |

**Decided 2026-12-06:** 34.1 → the most specific flow wins; ingest carries a category.

### EP-36 — HSM v2 ◆ (refined 2026-12-30)

Source: [hsm.md](../architecture/services/hsm.md) §3.1, §6.2, §9; [hsm-plan](services/hsm-plan.md) (v2); [data-model §2.5](../architecture/data-model.md); FR-HSM-1, 3, 4, 6; NFR-PERF-7.

| ID | Story | Est |
|----|-------|:---:|
| 36.1 | ✅ ◆ Restore with ETA — `POST /assets/{id}/restore`: the files `restoring`, an ETA from each target's read speed and delay, `restore.completed`, an alert when it is overdue; the lower tier keeps its copy | 5 |
| 36.2 | ✅ ◆ Cloud archive targets — S3 archive storage classes: ask for the thaw, wait without holding a worker, then read; the ETA follows the retrieval tier | 5 |
| 36.3 | ✅ ◆ Tier policies — per channel, by age and by use (`keepDuration`, `allowedBroadcastCount`, the placements in schedules); media near air stays online; moves are planned, never deletions | 8 |
| 36.4 | ✅ ◆ Pre-restore for near-air media — a scheduled item whose file is below online is restored ahead of its airing, by its own ETA | 3 |
| 36.5 | ✅ ◆ Integrity sweeps — throttled re-hash of every copy; `checksum.verified` / `checksum.mismatch`; quarantine, then repair from a good copy | 5 |

**Decided 2026-12-30** (product owner): near-line and offline are storage targets on the two existing drivers, `fs` and `s3` (a tape library works when its gateway presents as one of them), with a speed and a delay set on each; plus S3 archive classes. No tape drivers. Every EP-36 PR is held for the product owner's review and merge.

### EP-41 — Analytics (refined 2026-12-30)

Source: [logging-analytics.md](../architecture/services/logging-analytics.md) §6.2, §6.4; [logging-analytics-plan](services/logging-analytics-plan.md) (v2); [studio-frontend §6](../architecture/studio-frontend.md#6-history--diff); FR-LOG-2, FR-LOG-3, FR-AUD-3, FR-AUD-5.

| ID | Story | Est |
|----|-------|:---:|
| 41.1 | ✅ Reports — `GET /reports/{name}` for ingest volume, transcode throughput, restore times and user activity, per channel and period, under `analytics:read` | 5 |
| 41.2 | ✅ Diff read model — `GET /history/{entityType}/{id}/diff?from&to`: field by field between two revisions, long text line by line | 3 |
| 41.3 | ✅ Permission-filtered statistics — `GET /metrics`: the channel's activity as counts, only over what the caller may read | 3 |
| 41.4 | ✅ Studio: the Analytics panel — each report and the statistics as charts with their tables, by period | 5 |
| 41.5 | ✅ Studio: line-by-line diff in the History view — any two revisions compared, a history entry linking to its item | 3 |

**Decided 2026-12-30** (product owner): the Studio screens are part of the epic, in the current design kit.

### EP-45 — Accessibility & i18n/RTL QA (refined 2026-12-26)

Source: [NFR-USE-1…3](../requirements/06-non-functional-requirements.md#usability), [studio-frontend.md](../architecture/studio-frontend.md) §5.3 and §7. The high-contrast theme the headline names is built (EP-30.6, and VS Code's two HC palettes in the kit, #763).

**Core flows** (what "WCAG 2.1 AA on core flows" covers): sign in; find media and open it; edit an asset's fields; review and approve; upload and the ingest queue; build and validate a schedule day; work the inbox's tasks; administer users, groups and roles.

**Audit, 2026-12-26** (axe-core 4.14 in a real browser against the dev cluster, the four palettes, en-US and fa-IR, plus a reading of the code). Automated checks found:
- the editor tab strip: a tab holds its close button, which axe reports as nested interactive controls and as a list without the tab children it requires (on every screen);
- selects with no name: the cast add on the asset and the category, the category's move target;
- one contrast failure: a decoration on a selected tree row (the schedule's days).

Reading the code found:
- the tab strip has no arrow-key movement;
- the collection pane takes no focus when it opens, does not close on Escape and gives no focus back to its row;
- some landmarks' names are English literals ("Panels", "Primary side bar", "Language", "Asset sections");
- the workflow designer connects steps by dragging only.

Already sound: the navigation tree and the data grid move by arrow keys (one tab stop each); landmarks exist; reduced motion is honoured; every palette passes contrast elsewhere.

| ID | Story | Est |
|----|-------|:---:|
| 45.1 | ✅ An accessibility check that fails the build — axe-core over rendered components in Studio's specs (structure, names, roles; colour contrast is not measurable in jsdom and stays with the browser walk), and the audit above as its baseline (`expectAccessible`, [traps-studio](../engineering/traps-studio.md)) | 3 |
| 45.2 | ✅ The editor tab strip as a real tab list — the close button beside the tab, not inside it; arrow keys, Home and End move between tabs; Delete or Ctrl+F4 closes; every landmark and control name from the locales (`TabList`, also on the asset's sections) | 3 |
| 45.3 | ✅ Master-detail by keyboard — the pane takes focus when it opens, Escape closes it (asking first when it holds edits), focus returns to the row; a dialog or confirm traps and restores focus (Studio's only confirm is the browser's own); found on the way: the grid's rows could not take focus at all in a browser | 3 |
| 45.4 | ✅ A name for every control — no unlabelled select or icon-only button; a field's problems tied to it (`aria-invalid`, `aria-describedby`); a save's result or error announced (a live region) — swept by running axe over every spec's rendered fixtures and by reading every template: 13 controls named; `atlasProblem` ties a field's message to its control; one always-present region (`Announcer`) speaks a save, because a `role="status"` inserted with its text is not announced | 3 |
| 45.5 | ✅ The workflow designer without a mouse — add, select, move and connect steps from the keyboard (a "connect to…" choice in the step's panel), the canvas order readable as a list (Foblex's keyboard layer, spoken from the locales; a *Steps* list in the order the flow runs; found on the way: right to left drew every connection off its steps) | 5 |
| 45.6 | ✅ Full RTL QA — every core flow in Arabic and Persian: directional icons mirrored, codes, timecodes and ids kept left-to-right (`dir="ltr"`, `<bdi>`), dates and numbers localised; findings fixed (each locale's own calendar and digits, decided 2026-12-26; tab titles from their keys; raw states translated; date columns sort by moment — [studio-frontend §5](../architecture/studio-frontend.md#5-theming)) | 5 |
| 45.7 | ✅ Contrast, zoom and reflow — every core flow passes contrast in all four palettes; usable at 200% zoom and at 1024px (NFR-USE-1); Windows' forced colours respected (the selected tree row's decoration; a hidden header that widened the page at 200%; the side bar capped at 40% of the window; selection drawn in the system's Highlight under forced colours — [studio-frontend §5.3](../architecture/studio-frontend.md#53-as-built--the-design-kit-763-decided-2026-12-25)) | 3 |
| 45.8 | 🟡 Conformance report — WCAG 2.1 AA for the core flows, criterion by criterion, with what is known not to conform; a screen-reader pass (NVDA, JAWS or VoiceOver) **by people** (the report is written — [wcag-conformance.md](../requirements/wcag-conformance.md): partially conforms, 43 of 50 supported since 45.12; found on the way and fixed: the window title names the tab, a verdict, a task action and an ingest decision are spoken, two weak focus rings, grid columns cut off under text spacing, language on per-language fields; then an editor tab and the pane's divider moved by keyboard, every required field marked, and editor group ids that collided after a reload; then the Modern palettes' field and selection edges raised to 3:1, decided 2026-12-27. The screen-reader pass, its §6, is still owed by people) | 3 |
| 45.9 | ✅ Narrow layout — below 600px, and so at 400% zoom, the side bar opens over the editor and a collection's pane takes the place of its grid (WCAG 1.4.10; decided 2026-12-31). One group of tabs at a time; the designer's side pane goes under its canvas, the status bar wraps and a wide table scrolls by itself, the first two of which were faults at 200% zoom already ([studio-frontend.md §1.3](../architecture/studio-frontend.md#13-the-narrow-workbench-ep-459)) | 5 |
| 45.10 | ✅ Pause live updates — a switch in the status bar that holds live counts and lists still, says plainly that it is on ("Paused since 14:03"), and catches up when turned off (WCAG 2.2.2; decided 2026-12-31; [studio-frontend.md §1.4](../architecture/studio-frontend.md#14-pausing-live-updates-ep-4510)). Not remembered over a reload. Found on the way: after a reconnect the category tree and the newsroom lists' rundowns were not read again | 3 |
| 45.11 | ✅ The language of a title and a description — recorded on the asset, inherited from its category or channel, so a screen reader pronounces it (WCAG 3.1.2; decided 2026-12-31, a change to MAM). `textLanguage` is a media default in MAM, the channel's is the `content.language` setting in IAM's `studio` area, a feed can map it, and Studio marks the customer's text with the nearest ([data-model.md §2.7c](../architecture/data-model.md#27c-as-built--the-language-of-a-text-ep-4511), [studio-frontend.md §5.4](../architecture/studio-frontend.md#54-as-built--the-language-of-the-customers-text-ep-4511)). The services' own refusals stayed English until 45.12 | 5 |
| 45.12 | ✅ A service's refusal in the reader's language — an Arabic or Persian Studio translates it, and marks as English what it cannot (WCAG 3.1.2; decided 2027-01-01). By the sentence, since the codes are nine kinds of problem and no reason; no service changed. With it, the failures a service records: a job's, a feed's, a sending's. `npm run refusals:check` (CI) fails when a service adds or rewords one without its translations ([studio-frontend.md §5.5](../architecture/studio-frontend.md#55-as-built--a-services-refusal-in-the-readers-language-ep-4512)) | 5 |
| 45.13 | ✅ The asset form says why a save was refused — every reason above the form, and each under the field it names; a reset to the category's value and a dismissed suggestion too (WCAG 3.3.1, 3.3.3). Found on the way: six actions elsewhere said only what failed (45.14) ([wcag-conformance.md §5.9](../requirements/wcag-conformance.md#59-refusals-shown-without-their-reason-331-333--fixed)) | 2 |
| 45.14 | ✅ Every other refused action says why — saving, validating, copying and adding a schedule, starting, saving and rendering an edit, the ingest queue's decisions, a shot list, marking a notification read, the check before a publish. One component, `atlas-failure`, says what failed and why ([studio-frontend.md §5.5](../architecture/studio-frontend.md#55-as-built--a-services-refusal-in-the-readers-language-ep-4512)) | 2 |

---

# GA — Hardening (S29–S31)

| Epic | Story headlines |
|------|-----------------|
| **EP-43 Performance** | Load tests to [NFR targets](../requirements/06-non-functional-requirements.md#performance) · 2 h playlist export < 10 min · capacity validation · profiling + the HSM escape-hatch decision |
| **EP-44 Security** | External **pen test** + remediation · secret/credential audit · authorization test matrix · dependency/supply-chain scan |
| **EP-45 Accessibility & i18n** | WCAG 2.1 AA on core flows · full RTL QA · keyboard navigation · high-contrast theme |
| **EP-46 Ops & sign-off** | [Runbook](../operations/17-operations-runbook.md) rehearsed end-to-end · **failover/chaos drills for RTO/RPO** · air-gapped install rehearsal · admin + integration guides · **GA sign-off** |

---

## v2.0 horizon — deliberately excluded

The [production-lifecycle expansion](../strategy/19-production-lifecycle-scope.md) (pre-production
planning, production, post-production, the [Editorial service](../architecture/services/editorial.md),
NLE interchange) is **not** in this backlog. Keeping it out is what protects the v1.0 GA date; it
enters as a new epic set after GA. The three cheap in-v1.0 preparations are tracked in
[roadmap §v2](08-roadmap.md#v2).

## Traceability

Every story carries its `FR-*`/`NFR-*` id in the **Requirement** project field
([process §8.3](20-delivery-process.md#83-fields)). A requirement with no story by the end of its
owning phase is a planning defect — check with the
[traceability table](../requirements/05-functional-requirements.md#traceability) at each phase gate.

---
_Related: [Delivery Process](20-delivery-process.md) · [Roadmap](08-roadmap.md) ·
[Per-service plans](services/README.md) · [System Implementation Plan](16-system-implementation-plan.md)._
