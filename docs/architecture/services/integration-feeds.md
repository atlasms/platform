# Integration / Feeds — Service Specification

> All third-party inbound and outbound data — the feed authoring engine and connectors. Summary
> card: [Service Catalog §Integration](../03-service-catalog.md#integration--feeds). Template:
> [services/README](README.md#spec-template).

## 1. Purpose & boundaries

Integration is Atlas's **boundary to the outside world of data** (not media bytes — that is
[RIM](rim.md)/[HSM](hsm.md)). Operators author **inbound feeds** that map external JSON/XML into
Atlas assets/metadata, and **outbound APIs/feeds** that expose Atlas data to third parties.
Prebuilt **connectors** cover EPG publish, HbbTV launchers, social publishing, and website
content. It handles scheduling, retries, transform mapping, and delivery receipts. **EPG and web
publishing are configured on the [category](../data-model.md#2-the-category-aggregate)**: its EPG
fields feed EPG entries ([FR-INT-6](../../requirements/05-functional-requirements.md#integration)),
and its **web-publishing profile** — state, send trigger (on-approval / on-broadcast), publish
window, web metadata, featured — drives outbound web/social publishing
([FR-INT-7](../../requirements/05-functional-requirements.md#integration)); media inherit it.

**In scope:** inbound feed authoring (JSON/XML + field mapping); outbound API/feed authoring
(custom shapes + auth); connectors (EPG, HbbTV, social, web); wire intake for
[Newsroom](newsroom.md); transform/mapping, scheduling, retries, delivery logs.

**Out of scope:** media ingest ([RIM](rim.md)); the program table itself ([Scheduling](scheduling.md)
owns schedules; Integration publishes EPG *from* them); identity for partner access
([IAM](iam.md) issues service accounts/keys). **External connectors are internet features** →
optional and disabled in air-gapped installs
([FR-PLat-8](../../requirements/05-functional-requirements.md#platform)).

## 2. Requirements covered

- [FR-INT-1…5](../../requirements/05-functional-requirements.md#integration) — inbound JSON/XML
  import feeds with mapping; customized output APIs/feeds; EPG publish from schedules; HbbTV
  launcher create/update; social + website publishing.
- Feeds [FR-NRC](../../requirements/05-functional-requirements.md#newsroom) wires.
- NFR: [NFR-INT-3](../../requirements/06-non-functional-requirements.md#interop) (documented
  REST + webhook/event APIs — see the
  [Third-Party Developer Guide](../../integrations/10-third-party-developer-guide.md)),
  [NFR-INT-4](../../requirements/06-non-functional-requirements.md#interop) (EPG/HbbTV/MOS/VTT
  standards).

## 3. Domain model

| Entity | Key fields | Store |
|--------|-----------|-------|
| **InboundFeed** | id, channelId, source, format (json/xml), schedule, mapping, targetType | Relational |
| **OutboundFeed** | id, channelId, shape, auth, triggerOn (event/schedule), destination | Relational |
| **Connector** | id, kind (epg/hbbtv/social/web), config, credentialRef | Relational (creds in vault) |
| **MappingTemplate** | id, sourcePaths→atlasFields, transforms | Relational/document |
| **DeliveryLog** | id, feedId, runAt, status, receipt, error? | Relational |

## 4. Public API

> **Contracts:** REST → [OpenAPI stub](../openapi/integration-feeds.yaml) · events → [payload schemas](../schemas/).

| Method | Path | Purpose | Authz |
|--------|------|---------|-------|
| `GET` | `/feeds/in`, `/feeds/in/{id}` | List/read the channel's inbound feeds (EP-32.1). | `feed:read` |
| `POST`, `PUT` | `/feeds/in`, `/feeds/in/{id}` | Define / replace an inbound feed — compare-and-set on `version`; disabled, never deleted (EP-32.1). | `feed:admin` |
| `GET/POST` | `/feeds/out` | Author/list outbound APIs/feeds. | `feed:admin` |
| `GET/POST` | `/connectors` | Configure EPG/HbbTV/social/web connectors. | `feed:admin` |
| `POST` | `/feeds/{id}/run` | Trigger a feed run on demand. | `feed:run` |
| `GET` | `/feeds/{id}/deliveries` | Delivery log/receipts. | `feed:read` |

**Permissions** are the catalogue's `feed` resource ([authorization-model §3](../authorization-model.md#3-permissions)):
`read`, `run`, `admin`. This doc said `integration:*` until EP-32.1; the catalogue, Studio's
Feeds panel (`feed:read`) and [configuration §8](../configuration-and-reference-data.md#8-permissions)
(`feed:admin`) already said `feed`, so the service took the catalogue's name. A feed's audit
history (`audit.recorded`, entity type `feed`) reads under `feed:read` — Logging's `<type>:read`
default, with nothing to map.
| `*` | `/pub/{outboundFeed}` | The published outbound endpoint(s) for third parties. | service account / key |

## 5. Messaging

- **Emits:** `feed.item.received` (inbound item mapped → e.g. a Newsroom wire or an asset stub),
  `publish.completed`, `publish.failed`.
- **Consumes:** `schedule.updated` (publish EPG), `asset.approved` (publish to web/social).

## 6. Key flows

### 6.1 Outbound EPG publish

```mermaid
sequenceDiagram
    participant SCH as Scheduling
    participant INT as Integration
    participant Ext as EPG endpoint
    SCH-->>INT: schedule.updated
    INT->>INT: Map schedule → EPG (XMLTV/TV-Anytime)
    INT->>Ext: Publish (retry/backoff)
    Ext-->>INT: receipt
    INT->>INT: emit publish.completed (+ delivery log)
```

### 6.2 Inbound feed import
A scheduled/triggered inbound feed fetches JSON/XML, applies the **mapping template** to shape
it into Atlas fields, and emits `feed.item.received` (e.g. a Newsroom wire, or metadata to
attach). Malformed items are logged and skipped, not fatal to the run.

**The mapping (decided 2026-10-12, EP-32.2)** is a **table**, not a language. Each row is a source
path (JSONPath for JSON, XPath for XML), a target field, and optionally one transform from a fixed
allowlist — trim, case, number, date parse with a stated format, split/join, a default value, and
a lookup that resolves a label to a controlled-vocabulary term. It is edited as a form, validated on
save against the target type's field schema, and previewed on a sample item before it is published.
No expressions and no code — the transcode profiles' rule (structured, never raw). JSONata was
considered and not adopted.

## 7. Dependencies

- **Scheduling** (EPG source), **MAM** (asset/metadata targets), **Newsroom** (wires),
  **IAM** (partner service accounts/keys), **broker**, **relational store**, external endpoints
  (connected deployments only).

## 8. Scaling & performance

- **Worker-per-feed**, scaled with feed volume; runs are independent and retriable.
- Node fits perfectly — JSON/XML transforms + HTTP are its ecosystem's strength.
- Outbound published APIs scale statelessly behind the gateway.

## 9. Failure modes & degradation

| Failure | Effect | Mitigation |
|---------|--------|-----------|
| External endpoint down | Publish fails | Retry/backoff, DLQ, `publish.failed` + delivery log; not on media critical path. |
| Malformed inbound data | Item skipped | Per-item validation; log + continue; alert on high failure ratio. |
| Air-gapped install | External connectors disabled | Feature is optional/plug-in; core unaffected ([FR-PLat-8](../../requirements/05-functional-requirements.md#platform)). |
| Bad mapping template | Wrong/empty output | Dry-run/preview before publish; versioned templates. |

## 10. Security & data sensitivity

- Connector credentials + partner keys are **secrets** (vault); outbound feeds authenticate
  callers via IAM service accounts.
- Only **approved** content is published outward (consumes `asset.approved`, not drafts).
- Egress destinations are configured/allow-listed; delivery receipts audited.

## 11. Configuration

Inbound sources + schedules + mapping templates; outbound feed shapes + auth + triggers;
connector configs (EPG format, HbbTV endpoints, social/web targets); retry/backoff; enable/
disable external connectors per deployment.

## 12. Observability

- **Metrics:** feed runs, success/failure ratios, publish latency, items imported, retry/DLQ.
- **Logs:** per-run delivery log with receipts + errors.
- **Traces:** schedule/asset event → publish correlation.

## 13. Implementation notes

- **Node.js** with worker-per-feed; `fast-xml-parser`/`xmlbuilder2` for XML, native
  JSON; `undici` for HTTP; mappings are path → field tables with allowlisted transforms (§6.2) —
  no expressions, no code execution from templates. (The original sketch said NestJS; the service
  is Fastify like every other, generated by `nx g service integration --db --broker`.)

### 13.1 As built — EP-32.1, the inbound feed registry

`apps/integration` owns Postgres schema `integration`; its one table so far is `inbound_feeds`
(`channel_id`, `version`, the definition as a document). An inbound feed is
`{ name, description?, format: json|xml, source: { url }, enabled }` plus the record's `id`,
`channelId`, `version`, `createdBy`, `createdAt`, `updatedAt`:

- **Channel-scoped.** A feed belongs to the caller's channel; another channel's is a 404, never a
  403 (a 403 would confirm it exists). Authorization is `canEnforce` on `feed:read`/`feed:admin`
  with the channel in the context.
- **Compare-and-set.** `PUT /feeds/in/{id}` replaces the whole definition over the `version` the
  caller read; a stale write is a 409. **No delete** — `enabled: false`, so a feed's history and
  (later) its delivery log keep pointing at something.
- **Audited.** Every write commits its `audit.recorded` (entity `feed`, the field-level delta) in
  the same transaction; the history reads under `feed:read`.
- **The source URL** is http(s) with no credentials in it (a `user:password@` is a 422): a
  definition is readable by every `feed:read` holder, so a secret never belongs in one — it goes to
  the vault with its own reference when fetching needs it. Which hosts may be fetched at all is the
  fetcher's egress allowlist (§10), decided with 32.4: the registry checks the URL's shape, not its
  destination.
- **Strict input.** A key the contract does not define is a 422 rather than dropped, so a client
  written for a later story's fields (mapping, schedule) fails loudly against an older service.

The mapping table (32.3), the schedule and worker (32.4), items into MAM (32.5) and the delivery log
(32.6) extend this record additively.

## 14. Open questions / future

- A connector SDK/marketplace so third parties add their own (Post-v1.0).
- Webhook subscriptions for third parties vs. pull feeds.
- GraphQL outbound surface for richer partner queries.

---
_Related: [Scheduling](scheduling.md) · [MAM](mam.md) · [Newsroom](newsroom.md) ·
[Third-Party Developer Guide](../../integrations/10-third-party-developer-guide.md)._
