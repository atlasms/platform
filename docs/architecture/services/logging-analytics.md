# Logging & Analytics — Service Specification

> Central audit log, operational metrics, and analytics/statistics. Summary card:
> [Service Catalog §Logging & Analytics](../03-service-catalog.md#logging--analytics). Template:
> [services/README](README.md#spec-template).

## 1. Purpose & boundaries

Logging & Analytics is the **audit sink and reporting brain**. It ingests structured logs and
audit events from every service (append-only), stores operational metrics, powers the Studio
Logs/Analytics/Statistics pages, and enforces **permission-filtered** log visibility ("some logs
visible to some users, all retained"). It is non-critical to the media path but **critical for
compliance and operations**.

**In scope:** append-only audit/log ingestion from all services; metrics store + dashboards;
permission-filtered log queries; analytics reports (ingest volumes, transcode throughput,
restore times, user activity); threshold alerting; the **per-entity change-history & diff read
model** that powers Studio's history/diff viewer ([FR-AUD](../../requirements/05-functional-requirements.md#audit)).

**Out of scope:** *emitting* audit events (each service does, via the envelope's `actor`/
`correlationId`); infra metrics scraping/tracing backends (Prometheus/OTel collectors feed it,
but the platform's observability stack is infrastructure —
[Architecture §6](../02-system-architecture.md#6-observability)); business decisions.

## 2. Requirements covered

- [FR-LOG-1…3](../../requirements/05-functional-requirements.md#analytics) — retain all
  action/audit logs append-only; permission-filtered visibility; analytics/statistics reports
  + charts.
- [FR-AUD-1…5](../../requirements/05-functional-requirements.md#audit) — record every mutation
  (who/when/where/before→after); maintain **per-entity change history**; serve the **history/diff
  viewer** read model; append-only + permission-filtered; deep-link a revision from the audit log.
- [FR-PLat-5](../../requirements/05-functional-requirements.md#platform) — every action logged
  with actor, resource, channel, correlation id (this service is the **store** for that spine).
- NFR: [NFR-SEC-7](../../requirements/06-non-functional-requirements.md#security--privacy)
  (append-only, tamper-evident, retention), [NFR-CMP-2](../../requirements/06-non-functional-requirements.md#compliance)
  (broadcast/regulatory as-run/audit retention),
  [NFR-OBS-1…4](../../requirements/06-non-functional-requirements.md#observability).

## 3. Domain model

| Entity | Key fields | Store |
|--------|-----------|-------|
| **AuditEvent** | id, channelId, actor, action, resourceType/id, correlationId, at, before/after? | Search index (hot) + cold |
| **LogRecord** | service, level, message, correlationId, fields, at | Search index (hot) + cold |
| **Metric** | name, labels, value, at | Metrics store (TSDB) |
| **Report** | name, definition (query + viz), schedule? | Relational |
| **RetentionPolicy** | scope, hotDays, coldRetention, legalHold? | Relational |
| **VisibilityRule** | logCategory → required permission | Relational |

Audit records are **append-only** and **tamper-evident** (e.g. hash-chained per channel) so the
log itself is trustworthy for compliance.

## 4. Public API

> **Contracts:** REST → [OpenAPI stub](../openapi/logging-analytics.yaml) · events → [payload schemas](../schemas/).

| Method | Path | Purpose | Authz |
|--------|------|---------|-------|
| `GET` | `/logs` | Browse logs (permission-filtered). | `logs:read` (scoped) |
| `POST` | `/logs/query` | Structured/faceted log query. | `logs:read` (scoped) |
| `GET` | `/history/{entityType}/{id}` | Revision timeline for one entity (who/when/where per revision). | `logs:read` (+ entity read) |
| `GET` | `/history/{entityType}/{id}/diff?from={rev}&to={rev}` | Field-level diff between two revisions (default: previous→latest). | `logs:read` (+ entity read) |
| `GET` | `/metrics` | Operational metrics for dashboards. | `ops:read` |
| `GET` | `/reports/{name}` | Run/fetch an analytics report. | `analytics:read` |
| `GET/POST` | `/retention-policies`, `/visibility-rules` | Governance config. | `compliance:admin` |

## 5. Messaging

- **Consumes:** essentially **all events** — it is the audit sink for the whole
  [broker topology](../04-messaging-and-data.md#2-broker-topology) (`ingest.*`, `transcode.*`,
  `asset.*`, `file.*`, `restore.*`, `schedule.*`, `permissions.changed`, `workflow.*`, …).
- **Emits:** `alert.raised` on thresholds (SLO burn, queue depth, checksum mismatch, DLQ) —
  consumed by [Notifications](notifications.md) and ops.

## 6. Key flows

### 6.1 Audit ingestion & query

```mermaid
sequenceDiagram
    participant Svc as Any service
    participant B as Broker
    participant LOG as Logging
    participant IDX as Search index
    participant U as Studio user
    Svc-->>B: audit event (actor, resource, correlationId)
    B-->>LOG: consume (durable)
    LOG->>IDX: append (hash-chained), index
    U->>LOG: query logs
    LOG->>LOG: apply visibility rules (effective permissions)
    LOG-->>U: filtered results
```

### 6.2 Analytics reports
Reports aggregate over the index/metrics store (ingest volumes, transcode throughput, restore
times, user activity — [FR-LOG-3](../../requirements/05-functional-requirements.md#analytics))
and render as the Studio Statistics charts. Heavy aggregation lives in the search engine/TSDB,
not the Node service.

### 6.3 Retention & tiering
Logs/audit are **hot in search for N days**, then rolled to **cold storage** per policy, with
optional **legal hold**. PII in logs is tagged for the retention/erasure workflow
([NFR-SEC-8](../../requirements/06-non-functional-requirements.md#security--privacy)).

### 6.4 Change history & diff read model

The **history/diff viewer** in Studio ([Front-End §6](../studio-frontend.md#6-history--diff)) reads a
projection Logging builds from the audit stream ([FR-AUD](../../requirements/05-functional-requirements.md#audit))
— **no polling of the owning services**.

- **Emit contract.** Each mutating action carries, in its audit event, `{ entityType, entityId,
  revision, actor, at, origin (service/action/correlationId), delta }`, where `delta` is a
  **field-level before→after** (a JSON-diff for structured fields; a text delta for long text). The
  owning service produces it at write time (it knows the prior state) — the [envelope](../schemas/envelope.schema.json)
  already carries `actor`/`correlationId`; the `delta` rides in the audit payload — the
  [`audit.recorded`](../schemas/events/audit.recorded.payload.schema.json) event, emitted in the
  owning service's write transaction (EP-19.2; MAM does).
- **Projection.** Logging appends each to a **per-entity history** keyed by `(entityType, entityId,
  revision)` — an append-only, ordered change log. Snapshots may be materialized every _k_ revisions
  so a full state is cheap to reconstruct.
- **Read.** `GET /history/{entityType}/{id}` returns the revision timeline; `…/diff?from&to`
  returns (or recomputes) the field-level diff between two revisions. Results are **permission-filtered**
  — the caller needs both `logs:read` and read access to the entity. Where an entity's read
  access is NOT its change log's audience, the log names its own: a workflow's history, its
  instances', and every `workflow.*` entry are read under **`workflow:audit`** (EP-22.11, decided
  2026-10-13) — active workflows are visible to every user, who changed them is not
  (`visibility.ts`, `entityRule`). A **task's** history (EP-25.2, decided 2026-10-16) is read under
  `task:audit` — or by its own **participants**, with no permission at all: every user its audit
  deltas name in `participants` (assigned by name, its maker, whoever claimed or acted on it). The
  answer is read from the task's own records (`taskParticipants`), so no service is asked; a
  stranger's refusal is the same 403 whether or not the task exists. A **setting written for the
  platform** (`<area>.<key>@deployment`) is read by whoever may write one, an unscoped
  `config:admin`, in the history, the difference and the browse alike (`historyRule`,
  [configuration §8](../configuration-and-reference-data.md#8-permissions)).
- **Coverage.** Works uniformly for entities that already version in their owning service (assets,
  workflow definitions, schedules — the diff aligns to their version chain) and for those that don't
  (a tag rename, a permission change — reconstructed from the audit deltas).

```mermaid
sequenceDiagram
    participant Svc as Owning service
    participant B as Broker
    participant LOG as Logging (history projection)
    participant U as Studio (diff viewer)
    Svc-->>B: audit event { entityType,id,revision, actor, origin, delta(before→after) }
    B-->>LOG: consume → append to per-entity history
    U->>LOG: GET /history/asset/{id}
    LOG-->>U: revision timeline
    U->>LOG: GET /history/asset/{id}/diff?from=4&to=5
    LOG-->>U: field-level diff (git-style)
```

## 7. Dependencies

- **Search index** (OpenSearch — hot logs/audit), **cold storage** (object/archive), **metrics
  store** (TSDB), **broker** (event source), **IAM** (permission-filtering),
  **Notifications** (alert delivery).

## 8. Scaling & performance

- **Write-heavy ingest**: scale the ingestion pipeline + index shards; ≥10k events/s on the
  broker at target infra ([NFR-CAP-3](../../requirements/06-non-functional-requirements.md#capacity)).
- Node streams handle the pipeline; aggregation pushed down to the search/TSDB engines.
- Query latency bounded by index sizing; retention/rollup keeps the hot set small.

## 9. Failure modes & degradation

| Failure | Effect | Mitigation |
|---------|--------|-----------|
| Logging down | Dashboards stale; **audit events buffered on the broker** | Non-critical to media path; durable events replay on recovery (no audit loss). |
| Index down | Log query/search unavailable | Ingest buffers; core services keep running; alert. |
| Cold storage down | Rollup stalls | Hot set grows temporarily; alert; resume rollup. |
| Backpressure from event volume | Ingest lag | Scale pipeline; sample non-audit logs, never sample audit. |

## 10. Security & data sensitivity

- **Append-only + tamper-evident** audit (hash-chained), retained per compliance policy
  ([NFR-SEC-7](../../requirements/06-non-functional-requirements.md#security--privacy),
  [NFR-CMP-2](../../requirements/06-non-functional-requirements.md#compliance)).
- **Permission-filtered visibility** — a user sees only logs their effective permissions allow,
  though **all** are retained ([FR-LOG-2](../../requirements/05-functional-requirements.md#analytics)).
- Logs may contain PII → tagging + retention/erasure; access to raw logs is itself audited.

## 11. Configuration

Retention policies (hot days, cold retention, legal hold) per scope; visibility rules (log
category → required permission); report definitions + schedules; alert thresholds; sampling
policy (audit never sampled); PII-field tagging.

## 12. Observability

- **Metrics (of itself):** ingest rate, index lag, query latency, rollup status, alert volume,
  dropped/sampled non-audit logs.
- **Logs:** its own pipeline health (meta-logging, bounded).
- Serves as the backend for the platform's [observability](../02-system-architecture.md#6-observability)
  dashboards ([NFR-OBS-1…4](../../requirements/06-non-functional-requirements.md#observability)).

## 13. Implementation notes

- **Node.js + NestJS/Fastify** ingest API + broker consumers; OpenSearch JS client for hot
  store; a TSDB (Prometheus/VictoriaMetrics) for metrics; object storage for cold. Hash-chain
  audit records per channel for tamper-evidence. Push aggregations down to the engines; keep the
  Node layer thin.
- **As built (ADR-0014):** NestJS on the Fastify adapter, the first service ported (#736): one
  `LoggingService` provider behind two controllers, inside `@atlas/service-nest`'s shell, its
  served `/docs` held to [`logging-analytics.yaml`](../openapi/logging-analytics.yaml) by a test.
- **As built (EP-19.1):** Fastify (until ADR-0014), and the hot store is **Postgres behind an `AuditStore` port**
  with a `node:sqlite` test double, both held to one conformance suite — the MAM precedent, because
  OpenSearch is [EP-07.4](../../roadmap/21-epic-breakdown.md) and not yet in the data plane. The
  port and the suite are the contract; OpenSearch is an adapter when it arrives. The hash chain is
  per channel over the canonical record, append-only is a database trigger, and idempotent ingest
  is the seen-mark in the append's own transaction ([`apps/logging`](../../../apps/logging/README.md)).
- **As built (EP-07.4):** OpenSearch is in the data plane, as the **hot index and only that** —
  [ADR-0005](../../adr/0005-audit-log-storage.md). Postgres stays the audit log (the trigger, the
  chain and the transactional seen-mark do not survive a search engine); a projector copies committed
  rows into the index in chain order, keyed by `messageId`, resuming from the index's own per-channel
  `max(seq)`; the browse reads the index when configured. Eventually consistent by one projector
  interval; `503` when the engine is away, ready regardless.
- **As built (EP-19.4):** §6.3's tiers, with Postgres as the cold tier for now. A channel's
  `RetentionPolicy` (§3: `hotDays`, `coldDays`, `legalHold`; one per channel, the caller's, behind
  `compliance:admin`) governs a retention tick that trims the hot index to the window — never the
  channel's head, which is the projector's checkpoint — and is paused by legal hold. The browse is
  tiered: the index for the hot window, the record for anything older, so a record becomes slower
  with age, not unreadable. Every record stays in Postgres; `coldDays` is recorded and not yet
  acted on, since there is no object-storage tier to move records to before EP-14 — archive export
  and a guarded purge are the follow-up, and a compliance decision. A policy write is audited into
  the log itself, in the transaction of the change.

- **As built (EP-41.1, EP-41.3):** `GET /reports/{name}` and `GET /metrics` count over the audit log
  **in Postgres**, in one text of SQL that runs on both stores (`report-queries.ts`) and is held to
  the same numbers by the conformance suite. §6.2 puts the aggregation in the engine, not in Node,
  and it is; the engine is Postgres rather than the search index because the index cannot answer:
  its payloads are not indexed ([ADR-0005](../../adr/0005-audit-log-storage.md)) and it holds the
  hot window only, while a report may ask about last quarter. There is no metrics store of business
  events to read instead. An index on `(channel_id, occurred_at, type)` carries them. A period is
  cut at the **local** hours or midnights of the zone asked for, so a day the clocks change on is 23
  or 25 hours; an empty bucket is present, and a measure nothing said is `null`, not zero.
  - A held file says `ingest.rejected` twice when a person then refuses it, so the ingest report
    counts `quarantined` apart from `rejected`. The way in is `sourceKind`, which `ingest.rejected`
    carries since this story; a refusal from before it is under `unknown`.
  - A transcode's time is from its LAST start before it ended: an attempt that failed is not part of
    the one that finished. A job whose start is not in the log counts, and is left out of the times.
  - Restore times and sizes are read from `restore.completed`'s `durationSeconds` and `sizeBytes`,
    which HSM says from EP-36.1 on; until then the report has counts and no times.
  - A report shows counts and never an entry, so `analytics:read` alone opens it. `/metrics` is
    `ops:read` and counts only the entries its caller could read in the log (`typeRule`): the number
    of changes to roles is not for someone who may not know there were any.

- **As built (EP-41.2):** `GET /history/{entityType}/{id}/diff?from&to` (§6.4) folds the deltas after
  `from`, up to and including `to`, into one difference: each field's first `before` and last
  `after`, and nothing for a field changed and changed back (`diff.ts`). It is read under exactly the
  history's rules, a task's participants included, because it is the same read. By default it is the
  latest change; `from=0` is before the entity was made. Structured fields are compared key by key;
  lists and text of more than one line come as **lines** (the shortest edit, Myers 1986), three
  unchanged ones kept around each change and the rest counted. Two texts more than 1,000 lines apart
  are shown as one removal and one addition: correct, and bounded work. No snapshots are kept: the
  deltas between two revisions are the difference, and no full state is needed to say it. A revision
  missing from the log makes the answer `complete: false` rather than quietly short.

## 14. Open questions / future

- SIEM export / external audit forwarding for enterprise compliance.
- As-run log reconciliation with playout for regulatory proof-of-broadcast.
- Anomaly detection on operational metrics (Post-v1.0).

---
_Related: [Architecture §6 Observability](../02-system-architecture.md#6-observability) ·
[Notifications & Messaging](notifications.md) ·
[NFR §Compliance](../../requirements/06-non-functional-requirements.md#compliance)._
