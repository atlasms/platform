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
| **InboundFeed** | id, channelId, source, format (json/xml), schedule, mapping, targetType (`asset`, the default, or `wire`: EP-38.5) | Relational |
| **OutboundFeed** | id, channelId, shape, auth, triggerOn (event/schedule), destination | Relational |
| **Connector** | id, kind (epg/hbbtv/social/web), config, credentialRef | Relational (creds in vault) |
| **MappingTemplate** | id, sourcePaths→atlasFields, transforms | Relational/document |
| **DeliveryLog** | inbound (EP-32.6): each item a feed announced — feedId, itemKey, assetId or wireId, runId, status (announced/created/rejected), settledAt, problems; outbound receipts are EP-37's | Relational (`feed_items`) |

## 4. Public API

> **Contracts:** REST → [OpenAPI stub](../openapi/integration-feeds.yaml) · events → [payload schemas](../schemas/).

| Method | Path | Purpose | Authz |
|--------|------|---------|-------|
| `GET` | `/feeds/in`, `/feeds/in/{id}` | List/read the channel's inbound feeds (EP-32.1). | `feed:read` |
| `POST`, `PUT` | `/feeds/in`, `/feeds/in/{id}` | Define / replace an inbound feed — compare-and-set on `version`; disabled, never deleted (EP-32.1). | `feed:admin` |
| `GET` | `/feeds/in/templates` | Ready-made mappings for the news formats agencies send (EP-38.5). | `feed:admin` |
| `GET` | `/feeds/out`, `/feeds/out/{id}` | List/read the channel's outbound feeds (EP-37.4). | `feed:read` |
| `POST`, `PUT` | `/feeds/out`, `/feeds/out/{id}` | Define / replace an outbound feed — compare-and-set; the slug unique and fixed (EP-37.4). | `feed:admin` |
| `GET`, `POST` | `/feeds/out/{id}/keys`, `…/keys/{keyId}/revoke` | A feed's API keys — list, issue (the secret once), revoke (EP-37.4). | `feed:admin` |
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
- **Consumes:** `asset.created`, `wire.received` and `feed.item.rejected` (MAM's and Newsroom's
  answers to an inbound item, for the delivery log — EP-32.6, §13.5), `schedule.updated` (publish EPG), `asset.approved` (publish to
  web/social).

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

**The paths (decided 2026-12-04, EP-32.3)** are Atlas's own restricted grammar, not a JSONPath or
XPath library: no filters, no functions, nothing evaluated — and no library with a history of
script injection behind a field an administrator types into. A path selects; it never computes.

| | JSON (`format: json`) | XML (`format: xml`) |
|---|---|---|
| **items** — where the items are, from the document root | `$.items[*]`, `$.data.results` | `/rss/channel/item` — absolute, element names only |
| **a row's source** — relative to one item | `$.title`, `$.links[0].href`, `$['dc:creator']`, `$.tags[*]` | `title`, `enclosure/@url`, `@id`, `media:group/media:title`, `.` (the item's own text) |
| steps | `.name`, `['any name']`, `[n]`, `[*]` (every element, or every value of an object) | `name` (every child of that name, prefix included as written), a final `@attr` |
| what it yields | every value reached; an array at the END of a path yields its elements | each element's text (descendants included, CDATA as text), or the attribute's value |

A row with NO source and a `default` transform is a constant: every item gets the default's value —
how a feed of texts says `mediaType: document` (EP-32.5). A row yields zero or more values. A single-valued target takes at most one — two `<category>`s
mapped to `title` is a problem on that item, not a silent first-wins; `join` or a list target
says what was meant. Objects are not values: a path that ends on one is a problem.

**The transforms** — one per row, each allowed only where it makes sense for the target's kind:

| Transform | Does | Targets |
|---|---|---|
| `trim` | strips surrounding whitespace | string, string list, extended |
| `case` (`upper`/`lower`) | changes case | string, string list, extended |
| `number` | a decimal string → a number (a failure is the item's problem) | integer, number, extended |
| `date` (`format`) | parses with a STATED format — `iso-8601`, `rfc-2822` (RSS `pubDate`), `unix-seconds`, `unix-millis`, or a pattern of `yyyy MM dd HH mm ss` and literal characters, read at `zone` (`Z` or `±HH:MM`, default `Z`) | date, date-time, extended |
| `split` (`separator`) | one string → a list, each part trimmed, empties dropped | string list, term list |
| `join` (`separator`) | every value → one string | string, extended |
| `default` (`value`) | the value when the source yields nothing | every target (a number for integer/number) |
| `lookup` | the value is a vocabulary LABEL to resolve to a term — the target's own vocabulary (`genre` → genre) | term, term list |
| `html` | markup → its plain text, a blank line between its blocks (EP-38.5) | string, string list, extended |

**The targets** depend on the feed's `targetType`. For an **asset** they are what MAM takes when it creates an asset (`CreateAssetInput`), each of a kind:
`title` (required — every mapping maps it), `description`, `mediaType`, `fileType`, `categoryId`
(string); `episodeNo`, `allowedBroadcastCount` (integer); `durationSec` (number); `productionDate`
(date); `textLanguage` (BCP 47, the language the title and description are written in); `expiresAt` (date-time); `genre`, `supplyType`, `productionGroup`, `structureId` (a term
of its vocabulary); `subjectIds`, `classificationIds` (a term list); `tags` (a string list); and
`extended.<key>` for a category's extra fields. Each target is mapped at most once. What is checked
on save is everything that can be known without an item: the paths parse, the targets exist, each
transform suits its target. What depends on the data — a value that is not a number, a date that
does not match its format, a label that names no term, an extended field the category's schema does
not have — is the ITEM's problem, shown by the preview and, at run time, logged with the item
skipped (§9). A `lookup` is resolved when the item is created through MAM (32.5): the preview shows
the label it will look up.

For a **wire** (EP-38.5) they are what Newsroom keeps ([newsroom §6.3](newsroom.md#63-wires)):
`headline` (required, at most 1 000 characters), `body` (plain text, a blank line between paragraphs,
at most 100 000), `itemId` (the agency's own id, at most 512), `publishedAt`, `embargoUntil`
(date-time), `urgency` (1 to 9, IPTC's scale) and `language` (BCP 47).

**The preview** (`POST /feeds/in/preview`, `feed:admin`) runs a mapping over a SAMPLE document the
administrator pastes — up to 512 KiB, never fetched by the preview (fetching is the worker's, behind
the egress allowlist) — and answers the first 20 items with the fields each would carry and every
problem, item by item. It writes nothing.

**XML is parsed strictly** (`saxes`): a document that is not well-formed is refused whole, and
one that DECLARES entities (`<!ENTITY` in a DOCTYPE) is refused before parsing — no entity is ever
expanded, so neither an external fetch (XXE) nor an expansion bomb is possible.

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

- Connector credentials + partner keys are **secrets** (vault). Outbound feeds authenticate
  callers with **per-feed API keys** (EP-37.1, §13.7–13.8): IAM service accounts are EP-40's, and a
  key opens its one feed and nothing else. A key is stored only as its hash.
- Only **approved** content is published outward (consumes `asset.approved`, not drafts).
- Egress destinations are configured/allow-listed; delivery receipts audited. **Decided 2026-12-04
  (EP-32.4):** inbound fetching is limited by a DEPLOYMENT-level allowlist of hosts — an
  `@atlas/settings` descriptor only an unscoped `config:admin` writes, EMPTY by default, so no feed
  fetches anything until an operator allows a host. Whatever the list says, an address that resolves
  to a private, loopback, link-local or cloud-metadata range is refused after DNS resolution (and
  re-checked on every redirect), so a feed cannot be pointed at the platform's own services.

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
  no expressions, no code execution from templates. Generated by `nx g service integration --db
  --broker` as bare Fastify, and since ADR-0014 (#736) NestJS on the Fastify adapter as the design
  chose: `IntegrationApi` resolves the caller, one controller per area (inbound feeds, outbound
  feeds, the web connector, settings, and `/pub` for partners, whose reply and 401 challenge are
  written by hand), the served `/docs` held to [`integration-feeds.yaml`](../openapi/integration-feeds.yaml)
  by a test.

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
  written for a later story's fields (the schedule, 32.4) fails loudly against an older service.

The mapping table (32.3), the schedule and worker (32.4), items into MAM (32.5) and the delivery log
(32.6) extend this record additively.

### 13.2 As built — EP-32.3, the mapping table and its preview

A feed's optional `mapping` is `{ items, fields: [{ source, target, transform? }] }`, exactly the
grammar, transforms and targets of §6.2. The code keeps the two halves of §6.2 apart:

- `paths.ts` — the grammar, parsed into steps and WALKED (`selectJson` reads own properties only,
  so `$.constructor` reaches nothing; `selectXml` matches names as written). Nothing is evaluated.
- `mapping.ts` — `parseMapping` (everything knowable without an item, on save and on preview: every
  problem at once, by path) and `runMapping` (per item: values, then the one transform, then the
  target's kind and cardinality — each failure the ITEM's problem, by target).
- `xml.ts` — `saxes` builds a small element tree; a document declaring entities is refused before
  parsing, and saxes expands none (an undefined entity is a parse error). `saxes` was already in the
  lockfile (jsdom's) — Integration declares it; no package was added to the repository.

`POST /feeds/in/preview` takes `{ format, mapping, sample }` and answers `{ itemCount, shown, items }`
for the first 20 items, `feed:admin`, writing nothing. A `lookup` shows `{ lookup, label }` — resolving
labels to term ids needs MAM, and is done where the item is created (32.5).

### 13.3 As built — EP-32.4, runs: the schedule, the worker, retries and the egress guard

**A run** is one fetch of one feed: `{ id, channelId, feedId, feedVersion, trigger: schedule|manual,
state: queued|running|succeeded|failed, attempt, notBefore, … }`, in `feed_runs`. A feed has at most
ONE active (queued or running) run — a partial unique index, so the scheduler and a person pressing
"run now" cannot start two. A run that ends keeps its row: the fetch's status, size, item count and
how many items had problems, or why it failed.

- **The schedule** is the feed's `schedule: { everyMinutes }` (5 to 10080); absent, the feed runs only
  when asked. Every 30 s the scheduler queues a run for each ENABLED feed with a mapping and a
  schedule whose last run began `everyMinutes` ago or more.
- **Run now** — `POST /feeds/{id}/run`, `feed:run` (or `feed:admin`): queues a manual run at once, 202.
  A disabled feed, or one without a mapping, is a 409; so is a feed with a run already active
  (`details.runId`). The request is audited (`feed-run`, read under `feed:read`).
- **The worker** claims the next due run with a LEASE (one conditional UPDATE: a queued run whose
  `notBefore` has passed, or a running one whose lease lapsed — a replica that died mid-fetch), so
  two replicas never fetch one run. It fetches OUTSIDE any transaction and commits the outcome
  guarded by its own lease. The feed is read at claim time: a feed disabled since the run was queued
  fails it ("disabled") rather than fetching.
- **Retries.** What may pass — a network error, a timeout, a 5xx, a 429 — is retried after 1 and then
  5 minutes; the third failure fails the run. What will not pass — refused by the egress guard, any
  other 4xx, a document that does not parse, a body over the size cap — fails it at once. An ITEM's
  problems never fail a run: they are counted, and the item is the item's (§6.2).
- `GET /feeds/{id}/runs` (`feed:read`) lists a feed's runs, newest first. What the items BECOME is
  32.5's; the per-item delivery log is 32.6's.

**The egress guard** (§10, decided 2026-12-04) is `egress.ts`, the only code that opens a connection
to a feed's source:

1. The URL is http(s) with no credentials (as on save — a URL is re-checked at every hop).
2. Its host must match the deployment's `feeds.egressAllowlist` (Integration's setting, below): one
   pattern per line, a host exactly (`wire.example.com`) or every subdomain (`*.example.com` — not
   the apex). EMPTY BY DEFAULT: until an operator allows a host, every run fails "not on the egress
   allowlist". Hosts compare in lower case; an internationalised name is written in its punycode form.
3. The host is RESOLVED, and every address it resolves to must be public — loopback, private
   (10/8, 172.16/12, 192.168/16, fc00::/7), carrier-grade NAT (100.64/10), link-local and cloud
   metadata (169.254/16, fe80::/10), unspecified, multicast, reserved and documentation ranges are
   refused, as are IPv4-mapped and NAT64 IPv6 forms of them. One forbidden address refuses the host.
4. The connection is made to the address that was checked (the resolution is pinned for the
   request, so a DNS answer that changes between check and connect — rebinding — cannot reach
   inside). TLS still verifies the certificate against the host name.
5. Redirects are followed by hand, at most 5, each hop through 1–4 again.
6. 30 s per request; a body over 10 MiB is cut off and fails the run.

Because step 3 refuses every private range whatever the list says, a feed server on the site's own
network cannot be fetched today; an install that needs one needs a deliberate, separate decision.

**Integration's settings** (`settings.ts`, EP-33.2's machinery): `feeds.egressAllowlist` — `text`,
`deployment` scope (only an UNSCOPED `config:admin` writes it), checked line by line on write. Served
at `/settings/integration` like MAM's; the worker reads it fresh for every fetch, so a change takes
effect at the next run with nothing to invalidate. The area's `configVersion` is the sum of its rows'
versions — monotonic, because a row is never deleted (a reset keeps it) and every write raises one
version by one — so Integration needs no version table of its own. `feeds.receiptRetention`
(EP-37.7, §13.15) is the second: a `duration`, `deployment` scope, default `P90D`, read at each
hourly prune. `feeds.tvaAuthority` (EP-37.9, §13.16) is the third: `text`, `deployment`, no
default; a TV-Anytime feed is a 409 until it is set.

### 13.4 As built — EP-32.5, items into MAM: dedupe, `feed.item.received`, the asset

**An item's identity** is the mapping's optional `key` — a path to the source's own stable id
(RSS `guid`, a JSON `id`) — read like any source (§6.2). Without one, an item is identified by the
SHA-256 of its mapped fields: an unchanged item is the same item, an edited one is a new one. A feed
whose source has ids should map one.

**Dedupe** is `feed_items` — `(feed_id, item_key)`, with the asset id it was given, the run that
announced it and when it was first seen. When a run SUCCEEDS, every item WITHOUT problems whose key the feed has not
seen is recorded there and announced as `feed.item.received` — in the SAME transaction as the run's
outcome, so a run is never counted done with items unannounced, nor items announced twice. A key
already recorded is a duplicate (counted, nothing sent); an item WITH problems is not recorded, so it
is taken the first run after its source is fixed. At most 500 new items are taken per run; the rest
stay unrecorded and are taken by the next. An item seen again with different content is not
re-imported: updating an asset from its feed is not part of v1.

**`feed.item.received`** carries the feed, the run, the item's key, `targetType: asset`, the asset id
Integration MINTED for it (`mappedAssetId`), and the mapped `fields` — lookups still as `{ lookup,
label }`. Every mapping now maps `title`, `mediaType` and `fileType` (checked on save): MAM refuses
an asset without them, and finding that out item by item is finding it out too late.

**MAM creates the asset** (its consumer of `atlas.*.feed.item.received`, durable, idempotent):

- under the minted id — a redelivery, or an asset already there in the same channel, is a duplicate;
  in another channel, it is thrown, never overwritten (`createFromIngest`'s rules);
- through the SAME checks as `POST /assets`: a live, addable category of the channel, term ids of
  the right vocabulary, the extended fields against the category's field schema;
- resolving each `lookup` in the channel's vocabulary: a live term whose key, a label in any
  language, or an `external` code equals the label (case and surrounding space ignored; a merged term
  followed to its survivor). No match, or two, is a problem;
- with the asset, its tags (minting new ones, each `taxonomy.updated`) and its extended document in
  ONE transaction, with `asset.created` and one `audit.recorded`; every mapped field's provenance is
  `technical`, `by: integration`, `jobId` the run — so an editor's later word on any of it wins;
- an item it cannot create is ACKNOWLEDGED, not retried (it would never pass): MAM commits its seen-
  mark with `feed.item.rejected` — the feed, the item, the asset id, every problem — for the delivery
  log (32.6) to show. Nothing is created.

### 13.5 As built — EP-32.6, the delivery log

**What an item became** is recorded on its `feed_items` row: `status` — `announced` when
`feed.item.received` goes out, then `created` or `rejected` when MAM answers — with `settledAt`
and, for a rejection, MAM's `problems`. The log is that table read back; there is no second copy.

- **MAM's answers** are Integration's first subscriptions: `atlas.*.asset.created` and
  `atlas.*.feed.item.rejected`, durable, every replica on the same consumers. An `asset.created` is
  matched by the asset id Integration MINTED for the item, a rejection by its feed and key. Every
  other asset's `asset.created` — nearly all of them — is skipped before anything is written: no
  seen-mark, no row. An answer from a channel other than the item's settles nothing.
- **Newsroom's answers** (EP-38.5) are read the same way: `atlas.*.wire.received` settles the item
  that was announced under that wire's id, and a wire it could not keep is a `feed.item.rejected`.
- **Idempotent.** The settle and the consumer's seen-mark (`seen`, @atlas/data's) commit in one
  transaction, and an item is settled once, only from `announced`. A message that is not an envelope
  or is off its schema is thrown: retried, then dead-lettered.
- **Not audited.** Recording another service's answer is not an action anyone took on a feed: the
  asset's own `audit.recorded` (MAM's) is the audit, and the feed's history stays its definition's.
- **Stays `announced`** while MAM has not answered — and for good when MAM dead-lettered the item
  (an id in use in another channel, a database away past every retry). The log shows it as waiting;
  nothing re-announces it from here.
- `GET /feeds/{id}/deliveries` (`feed:read`): newest first (when first seen, then key, both in byte
  order), `?runId`, `?status`, `?limit` (1–200, default 50) and an opaque `?cursor` (the previous
  page's `next`). `counts` give the feed's — or the run's — items in each status whatever the status
  filter, so a run's outcome reads as "500 announced: 480 created, 12 rejected, 8 waiting".

### 13.6 As built — EP-32.7, Studio: inbound feed authoring

The **Feeds & Integration** panel lists the channel's inbound feeds (`feed:read` or `feed:admin`);
**New feed** (`feed:admin`) asks a name, a format and a URL and creates the feed DISABLED — it has
no mapping yet — then opens it. A feed is an editor tab ([studio-frontend §2](../studio-frontend.md#2-panels-view-containers--their-views)):

- **Definition** — name, format, source URL (the page says a host must be on the deployment's
  allowlist and never resolves privately), description, schedule (only when asked, or every 5 min to
  1 day), enabled. Saved whole over the `version` read; a 409 says someone saved in between.
- **Mapping** — the items path, the item key, and a row per target: source, target (the asset
  fields suggested; `extended.<key>` typed), and at most one transform with only that kind's
  parameters. A feed without a mapping offers **Start a mapping** with the three rows every mapping
  needs; the page names any it still lacks. Integration's 422 is placed under the ROW its path
  names (`mapping.fields[2]…`), under the control for a field's path, else above the form —
  Integration's words, unchanged. Studio checks nothing Integration does not.
- **Preview** (`feed:admin`) — the mapping AS EDITED, over a pasted sample (≤ 512 KiB): each item's
  values, a lookup shown as the label it will be resolved by, each item's problems. Nothing is saved
  or fetched.
- **Runs** — newest first, with **Run now** (`feed:run` or `feed:admin`; offered only to an enabled
  feed with a saved mapping, as Integration requires), each run's counts and error.
- **Delivery log** — counts per status, items by status and by run ("Its items" on a run), paged by
  the cursor; a created item opens its asset. Nothing polls: Refresh reads again.

`integration-feeds.yaml` joined Studio's generated clients (`npm run api:types`), which now project
a `oneOf` of distinct scalar types (the transform's `value`, text or a number) as a union.

### 13.7 Decided — EP-37.1, outbound (2026-12-08)

Decided with the product owner before EP-37 was built:

- **Pull, and optionally push.** An outbound feed is served at `/pub/{slug}` to a caller holding one
  of the FEED's API keys — issued by Integration, shown once, stored hashed, rotatable (IAM service
  accounts are EP-40's and not built; a feed key opens that feed and nothing else). A feed may also
  PUSH its payload to a webhook URL on the deployment's egress allowlist (the inbound feeds' list and
  guard, §13.3), signed with an HMAC the receiver checks. Every pull and every push is a delivery
  receipt.
- **EPG as XMLTV and TV-Anytime** (NFR-INT-4): one EPG builder turns a channel's schedules into
  programmes — titles and descriptions from the category's EPG fields (FR-INT-6), refined per item
  — and two serializers write it; XMLTV first.
- **Web and social through one generic connector** (FR-INT-5/7): a category's web-publishing
  profile (state, send trigger — on approval, on broadcast, by hand — window, keep-duration, web
  metadata, featured; data-model §2.4) drives a signed JSON POST of the asset's web record to a
  site's endpoint, and its withdrawal when the window or keep-duration ends. Connectors for named
  social platforms are deferred: each needs its own app registration and OAuth flow.
- **An HbbTV launcher feed** (FR-INT-4): the launcher configuration built from schedules, served
  as an outbound feed like any other.

Air-gapped installs (FR-PLat-8) are unchanged by design: the egress allowlist is empty by default,
so nothing is pushed until an operator allows a host; pull feeds need no egress at all.

**Decided with the product owner, 2026-12-08, before 37.5 and 37.8:**

- **Events carry the EPG's data.** Integration does not ask Scheduling or MAM at build time.
  `schedule.updated` carries each schedule's programmes, and `taxonomy.updated` carries each
  category's own EPG fields. Integration keeps read models of both (§13.9). The alternative was
  ADR-0008 reader-key calls with a cached build, and it was not taken.
- **A partner presents its key in the `Authorization: Bearer` header only.** There is no `?key=`
  query parameter, so a key never lands in a URL, a proxy log, history or a referrer.
- **A `custom` feed publishes approved ASSETS** (a category subtree) **or a channel's SCHEDULE
  items**, chosen by its source. Decided 2026-12-19: the assets are read from MAM when the partner
  pulls, as Integration's service principal (ADR-0013), and the shape is fields picked and renamed
  (§13.17).

### 13.8 As built — EP-37.4, the outbound feed registry and its keys

Two tables in schema `integration`: `outbound_feeds` (the definition as a document, with
`channel_id`, `version`, `name` and a UNIQUE `slug` beside it) and `outbound_feed_keys`. An outbound
feed is `{ name, description?, slug, kind, enabled }` plus the record's `id`, `channelId`,
`version`, `createdBy`, `createdAt`, `updatedAt`. `kind` is what it serves: `custom` (a shape the
administrator defines, 37.5), `epg-xmltv` (37.8), `epg-tv-anytime` (37.9), `hbbtv-launcher` (37.11).

- **The inbound registry's rules** (§13.1). It is channel-scoped, so another channel's feed is a
  404. Writes are compare-and-set on `version`, audited in the same transaction (entity `feed`),
  and parsed strictly. There is no delete: `enabled: false`, and a disabled feed opens to no key.
- **The slug** is the feed's name in `/pub/{slug}`, which names no channel, so it is unique across
  the DEPLOYMENT. A taken slug is a 409 whichever channel holds it. That says the slug is in use
  somewhere and nothing else, which is the price of a channel-free public URL. The slug is 3–64
  lower-case letters, digits and inner hyphens, and it is **fixed at creation**: a replace that
  changes it is a 422, because partners hold URLs with it. A new URL is a new feed.
- **Keys.** `POST /feeds/out/{id}/keys` issues one: `afk_` followed by 32 random bytes in base64url
  (256 bits). The secret is in that answer ONCE, sent with `Cache-Control: no-store`. What is
  stored is its SHA-256. With that much entropy a fast hash is the right one: there is nothing to
  brute-force, and a slow KDF would only slow every pull. A key also carries an 8-character
  `prefix`, so people can tell keys apart, and an optional `label` saying whom it is for. A list
  carries neither the secret nor the hash.
- **Rotation**: issue a new key, hand it over, then revoke the old one. A feed holds at most **five
  live keys** (409 beyond), enough for old and new side by side for a few partners. The cap is
  checked before the write, so two racing issues may each pass it; that is a soft cap, which is all
  it needs to be. A revoked key is kept, never deleted, because its audit and the receipts (37.7)
  name it. Revocation is immediate, and revoking twice is a 409.
- **Audit.** A key is its own entity, `feed-key`: revision 1 when issued, 2 when revoked. The delta
  is the key's view, which carries no hash, let alone the secret. Logging reads that history under
  **`feed:admin`**, the permission listing the keys needs. Who holds a key is the administrator's
  business, not every reader's of the feed.
- **Authenticating a pull**: `authenticateFeedKey(slug, secret)` gives the feed and the key's id
  only when the slug names an ENABLED feed and the secret matches one of its LIVE keys. Each hash is
  compared in constant time. Every other case answers `undefined` alike (unknown slug, disabled
  feed, wrong key, revoked key), so the public endpoint (37.5) tells a prober nothing.
- **All key routes are `feed:admin`.** A `feed:read` holder sees the feed but not who may pull it.
### 13.9 As built — EP-37.8 (part 1), the EPG's read models

Integration holds what the EPG and the schedule feeds are built from, each from its own event, in
two tables of schema `integration`:

- **`epg_schedules`** holds one row per schedule: its channel, broadcast day, zone, version and
  PROGRAMMES. It comes from `schedule.updated`, which since EP-37.8 carries `broadcastDate`,
  `timezone` and `items`: every top-level media and live item in reel order, with its times,
  `live`, media id, title, category, episode and `featured`. Titles, fillers and breaks are not
  programmes, and neither is a live item's sub-schedule. The list replaces what was held.
- **`epg_categories`** holds one row per category: its path, version and the EPG fields it SETS.
  It comes from `taxonomy.updated` (kind `category`), which since EP-37.8 carries `epg`, the node's
  own `showInEpg`, `epgTitle` and `epgDescription`, empty when it sets none. `resolveEpg` resolves
  a path nearest-wins over the held tree, the way MAM resolves it (data-model §2.3).

Both models apply a change only over an OLDER version, so a redelivery or a late message never
moves a copy back. A move is announced for the moved node only, so every held category under the
old path has its prefix rewritten (BMS's rule, bms.md §13k), and a delete forgets the node. An
event from a producer older than EP-37.8 is ignored (no programmes) or keeps the held EPG fields
(no `epg`). The consumer is idempotent: its seen-mark commits with the writes. It validates each
payload against its schema and is retried, then dead-lettered.

The builder that turns these into programmes, and XMLTV, is part 2 of 37.8 (§13.10).

### 13.10 As built — EP-37.8 (part 2), the EPG builder and XMLTV

ONE builder (`buildEpg`, `epg-build.ts`) turns the held schedules and categories (§13.9) into
programmes, and each serializer writes them: XMLTV here, TV-Anytime with 37.9. The builder decides
what an EPG says of an airing:

- **Which airings.** Only programmes: Scheduling has already left out titles, fillers and breaks. An
  airing is also left out when its category chain says `showInEpg: false`, so a filler subtree under
  a programme may hide.
- **Title.** The programme's: the chain's `epgTitle`, else the category's own label (held from
  `taxonomy.updated`, and kept when a change does not carry one), else the airing's media title.
  Where the title is the category's, the media title (the episode's) becomes the SUB-TITLE. This is
  "refined per airing" (data-model §2.3).
- **Other fields.** The description is the chain's `epgDescription`, and the episode number is
  carried when the item has one.
- **Untitled airings.** An airing with no title anywhere is left out rather than published
  untitled. An entry a viewer cannot read is worse than a gap, and the gap is the schedule's to fill.
- **Scope.** Categories are another channel's never. The output runs across days and schedules,
  ordered by start.

`toXmltv(channels, programmes)` writes xmltv.dtd's document: each channel, then each programme in
UTC times (`YYYYMMDDHHMMSS +0000`) with `title`, `sub-title`, `desc` and the episode number written
twice (`xmltv_ns` zero-based for machines when it is 1 or more, `onscreen` `E<n>` for people). Text
and attributes are escaped, and characters XML 1.0 cannot carry are dropped.

The builder is served as the `epg-xmltv` kind of an outbound feed by the pull endpoint, `/pub/{slug}`
(37.5).

### 13.11 As built — EP-37.5 (part 1), the pull endpoint `/pub/{slug}`

What a partner pulls, at the host root (not `/api/v1`). The gateway's `/pub/` route is public to the
gateway (no user token) and forwards the partner's `Authorization: Bearer afk_…` as
`x-atlas-feed-key`, only when it is shaped as a feed key (api-gateway.md §4). It serves GET and HEAD
only and is rate limited per address. In Integration:

- **The key is the only credential.** `authenticateFeedKey(slug, key)` (§13.8) opens the feed. Every
  way it does not (no key, a wrong one, another feed's, a revoked one, an unknown slug, a disabled
  feed) is the SAME 401 with `WWW-Authenticate: Bearer realm="atlas-pub"` and the same message, so a
  prober learns nothing.
- **What it serves is the feed's kind.** `epg-xmltv` answers the XMLTV of §13.10 for broadcast days
  `[from, to]` of the feed's channel: by default today (UTC) and six days on, at most 14 days, and an
  unreadable or backward range is a 422. The channel's `display-name` is its id until channels have
  names Integration can hold. The answer is `Cache-Control: private, max-age=60`: a partner's copy,
  never a shared cache's. TV-Anytime and the HbbTV launcher are served too (§13.16), and custom
  feeds (§13.17).
- Every pull the key opened is recorded as a delivery receipt (37.7, §13.15).

### 13.12 As built — EP-37.9 (part 1), the TV-Anytime serializer

The second serializer behind the ONE builder (§13.10). What an EPG says of an airing is decided
there and only written here. `toTvAnytime(services, programmes, { authority, lang? })` writes ETSI TS
102 822-3-1's structure: `TVAMain` › `ProgramDescription`, with:

- a `ProgramInformationTable`: per airing, a `BasicDescription` holding the programme's
  `Title type="main"`, the airing's `Title type="episodeTitle"` and a `Synopsis`;
- a `ProgramLocationTable`: per channel, a `Schedule` of `ScheduleEvent`s, each pointing at its
  programme by CRID with `PublishedStartTime` (UTC), `PublishedDuration` (ISO-8601) and `Live`;
- a `ServiceInformationTable`.

A programme's CRID (RFC 4078) is `crid://<authority>/<channel>/<item>`. The authority is the
deployment's, typically a broadcaster's domain, and the ids are URI-escaped. There is no `EpisodeOf`:
TV-Anytime's names the series by CRID, which the builder does not carry, and a bare index would be
invalid.

**Not yet checked** against a TV-Anytime schema validator or a partner's ingest; that is for the
first partner integration. It is served as the `epg-tv-anytime` kind, with the authority as a
deployment setting (§13.16).

### 13.13 As built — EP-37.12, Studio: outbound feed authoring

The Feeds panel lists the channel's OUTBOUND feeds beside the inbound ones (`feed:read`). A new one
(`feed:admin`; name, slug, kind) is created ENABLED, since it opens to no one until a key exists, and
opens as its own tab. The tab shows:

- **The definition.** It shows the URL partners pull (`/pub/<slug>`). The slug is shown and not
  editable (fixed at creation). Name, description, kind and enabled are saved whole over the version
  read, and a 409 is a reload.
- **The keys, to `feed:admin` only.** A reader is not even asked for them. Issuing one, with an
  optional label, shows its SECRET ONCE in a panel that says so and offers a copy. Studio keeps it
  nowhere: dismissing the panel or closing the tab forgets it, and the key list carries only
  `afk_<prefix>…`. Revoking asks first, and the revoked key stays listed. At five live keys, issuing
  is held back until one is revoked (Integration's cap).

Strings are in en-US, ar-AE and fa-IR.

**Part 2 (#729, #730), after 37.5–37.7.** The tab edits the WHOLE definition, so a save no longer
drops what it did not show (before it, saving a launcher feed erased its apps): a launcher feed's
red-button apps; a custom feed's source, category subtree, format and fields picked and renamed
(§13.17), a new custom feed starting from the schedule as JSON with start and title; and the push
address for XMLTV, TV-Anytime and custom feeds. Each part is sent only for its kind. With a push
address saved, a push panel shows whether a secret exists, the last push, the next check and the last error with its attempt, issues the signing
secret ONCE as the keys do, and offers *Push now*. The deliveries table lists the feed's receipts,
pull and push, newest first, a page at a time over the cursor (§13.15). EP-37.12 is complete.

### 13.14 As built — EP-37.11 (part 1), the HbbTV launcher feed

There is no one standard for a launcher's configuration. Decided with the product owner 2026-12-10,
Atlas serves a small JSON document that a launcher app polls, through `/pub` like any outbound feed.
`toHbbtvLauncher` writes it per channel:

- `now` and `next`: the programme on air and the one after it, from the ONE EPG builder (§13.10),
  so the launcher says what the guide says. Each has a title, a sub-title, times and `live`; a slot
  is `null` when nothing is on or nothing follows.
- `apps`: the red-button apps configured on the feed. An app with a `categoryId` is offered only
  while a programme in that category's subtree is on air, resolved over the categories Integration
  holds. A category it does not hold offers nothing, so an app is never shown by mistake.
- `channel` and `generatedAt`.

The apps are the feed's `launcher: { apps: [{ name, url, categoryId? }] }`. Only an
`hbbtv-launcher` feed has one, with at most 20 apps, each named and https-only with no credentials
(every `feed:read` holder reads the definition). The parser is strict, every problem reported by
path. The builder's programmes now carry their `categoryId` for this targeting.

It is served as the `hbbtv-launcher` kind (§13.16). Editing the apps in Studio follows 37.12's
editor.

### 13.15 As built — EP-37.7, delivery receipts

Every pull of an outbound feed, and every push once 37.6 pushes, is a **delivery receipt**: a row
of `outbound_receipts` in schema `integration`. It records what was delivered to whom and when, and
it answers a partner who says "we got nothing" with the record of what they were sent.

- **A receipt** is `{ id, feedId, channelId, kind, at, status, bytes?, keyId?, method?, from?, to?,
  detail?, correlationId? }`. The id is a ULID. `kind` is `pull` or `push`, and `channelId` is the
  feed's. For a pull, `status` is what Atlas answered, `bytes` the body's size, `keyId` the key that
  opened the feed, `method` GET or HEAD, `from`/`to` the broadcast days an EPG served, and `detail` a
  refusal's reason. For a push (37.6), `status` will be what the receiver answered (0 when it
  answered nothing) and `detail` why it failed.
- **Which pulls are recorded: every pull the KEY OPENED**, whatever it answered: the document (200),
  a kind not served yet (404) or an unreadable range (422). A pull the key did not open is not
  recorded, because it names no feed it may write to. An unknown slug names none at all, and
  writing a wrong key's attempt into a feed's receipts would let anyone fill a partner's record.
  Those are the gateway's to count: they are rate limited per address and in its logs.
- **Recorded before the answer is sent, or no answer.** The receipt is written once the body is
  built. If it cannot be written, the pull is a 500, and "every pull is a receipt" stays true. The
  database that wrote it is the one the pull just read from, so this adds no new way to fail.
- **Not an event, not audited.** Nothing changed: a partner read a feed. The receipt is itself the
  record, as the inbound delivery log (§13.5) is, and it is not announced. A key's issue and
  revocation stay audited (§13.8).
- **Kept for `feeds.receiptRetention`**, a deployment setting (ISO-8601, default `P90D`). A partner
  polling every minute is 1,440 receipts a day, so without a limit the table only grows. Every
  replica prunes on its schedule tick, at most once an hour. The cut-off is now minus the duration
  measured from now; the hour or so a calendar month can differ by does not matter for a record
  kept for months.
- `GET /feeds/out/{id}/deliveries` (**`feed:admin`**, the same as the key list: a receipt names the
  key, and who holds a key is the administrator's business). Newest first, by `at` then `id`,
  `?kind`, `?keyId`, `?limit` (1–200, default 50) and an opaque `?cursor`. It is a separate path
  from the inbound log (`/feeds/{id}/deliveries`): a receipt and an announced item share neither
  shape nor permission.

Studio's view of these is 37.12's remainder. The push side writes its receipts with 37.6.

### 13.16 As built — EP-37.9 and EP-37.11, TV-Anytime and the launcher served at `/pub`

The pull endpoint (§13.11) now serves the two other built kinds, with the same key, the same single
401 and a receipt for every pull the key opened (§13.15):

- **`epg-tv-anytime`** answers the TV-Anytime document of §13.12 for broadcast days `[from, to]`,
  ranged exactly as XMLTV (default today and six days on, at most 14), as
  `application/xml; charset=utf-8` with `Cache-Control: private, max-age=60`. Its CRIDs need the
  deployment's naming authority, **`feeds.tvaAuthority`**: a `text` setting at `deployment` scope,
  a lower-case DNS name such as `broadcaster.example`. It has no default, because CRIDs a partner
  stores must not change later. Until an operator sets it, a pull is a **409** saying so. The 409
  is a receipt like any refusal behind the key, so the administrator sees a partner trying.
- **`hbbtv-launcher`** answers the launcher document of §13.14 as `application/json; charset=utf-8`,
  computed at the moment of the pull: now and next over the broadcast days yesterday, today and
  tomorrow (UTC), so a programme that began before midnight is still "now" and the first one after
  midnight can be "next". It takes no range: `from`/`to` are ignored. It is
  `Cache-Control: private, max-age=15`, because a launcher polls and now/next changes at every
  junction. The receipt records the days it read.

A TV-Anytime document is still not checked against the ETSI schema (§13.12); that waits for the first
partner's ingest.

### 13.17 As built — EP-37.5 (part 2), custom feeds

A `custom` outbound feed publishes what the administrator picks, in the shape they name, at
`/pub/{slug}` like every kind: the same key, the same single 401, a receipt for every pull the key
opened (§13.15). Decided with the product owner 2026-12-19: the source is read **from MAM when the
partner pulls** (not from a copy Integration keeps), and the shape is **fields picked and renamed**
(not a template with transforms).

**The definition** is the feed's `custom: { source, format, fields }`. Only a `custom` feed has one,
and a `custom` feed must:

- `source` is `{ type: 'assets', categoryId }` — the APPROVED assets of that category and every
  category below it, newest first — or `{ type: 'schedule' }` — the channel's programmes over
  broadcast days `[from, to]`, ranged as the EPG is (§13.11).
- `format` is `json` or `xml`.
- `fields` is 1–30 `{ from, as }`: `from` names a field from the source's fixed list, and `as` is
  the name it is published under — a letter or underscore, then letters, digits, `_` or `-`, at
  most 64, and each `as` once. A field with no value on an item is left out of that item, never
  written empty.

| source | fields `from` may name |
| --- | --- |
| `assets` | `id`, `title`, `description`, `mediaType`, `durationSec`, `categoryId`, `genre`, `productionDate`, `episodeNo`, `recommendedBroadcastStart`, `recommendedBroadcastEnd`, `expiresAt`, `createdAt`, `updatedAt` |
| `schedule` | `itemId`, `start`, `end`, `title`, `subTitle`, `description`, `episode`, `live`, `categoryId` |

The asset list is MAM's public record less everything that says who did what inside the facility
(`createdBy`, `approvedBy`, provenance, derived values) or how MAM keeps it (`version`, `state`,
`replacesId`). A media URL is not a field: ADR-0012's URLs live for minutes, and getting a file to a
partner is the web connector's (37.10).

**The document.** JSON is `{ "feed": slug, "generatedAt", "items": [ { <as>: value, … } ] }`,
`application/json; charset=utf-8`. XML is `<feed slug="…" generatedAt="…"><item><as>value</as>…
</item></feed>`, `application/xml; charset=utf-8`, every value escaped and characters XML 1.0 cannot
carry dropped. Both `Cache-Control: private, max-age=60`.

**Reading MAM** (ADR-0013). Integration is the service principal `svc-integration`, configured by
`ATLAS_INTEGRATION_CLIENT_ID` and `ATLAS_INTEGRATION_CLIENT_SECRET` (Secret
`integration-client-secret`, keys `clientId` and `clientSecret`, optional). It asks IAM for a token
in the FEED's channel at `POST /auth/token`, reuses it until 30 s before it expires, and calls
`GET /api/v1/assets?categoryId=…&subtree=true&order=desc&limit=200` through the gateway
(`ATLAS_GATEWAY_ORIGIN`, default `http://api-gateway:8080`), with `state=approved`, up to five pages: a feed publishes at
most the **500** newest. MAM decides what the principal sees, asset by asset, under the grant an
administrator gave it — `asset:read` with `states: ["approved"]` — and Integration keeps only
`approved` assets besides, so a broader grant still publishes nothing unapproved.

- **Not configured** (no client id or secret): an asset feed is a **409** saying so — a receipt like
  any refusal behind the key. A schedule feed needs nothing from MAM and is served regardless.
- **MAM or IAM refuses or fails** (a token 401, a page 4xx or 5xx, a timeout of 10 s): a **503**, with
  the reason in the receipt and the log. The partner tries again; nothing is cached from a failure.
- **A built asset document is cached per feed and version for 60 s** — the time a partner's copy may be kept anyway — so
  however often partners poll, MAM sees at most one read of a feed a minute per replica.

### 13.18 As built — EP-37.6, push delivery

An outbound feed may also **push** its document to a partner's webhook. Decided with the product
owner 2026-12-20: a feed pushes **when its document changes**. Integration rebuilds it on a timer and
delivers it only when it differs from the last one delivered, and an administrator can push at once.

- **The definition** is the feed's `push: { url }`: `https`, no credentials in it, at most 2048
  characters. XMLTV, TV-Anytime and custom feeds may push; a launcher may not (a launcher app polls,
  and its now/next changes at every junction). The URL's host must be on the deployment's egress
  allowlist **when a push is made** (§13.3's list and guard, unchanged: resolved once, pinned,
  never a private address, no redirect followed for a POST). Saving a URL the list does not allow is
  not refused: the push records why it could not be made, and an operator may allow the host later.
- **The signing secret** is the feed's: `POST /feeds/out/{id}/push/secret` (`feed:admin`,
  `no-store`) answers `aps_` and 32 random bytes in base64url, **once**. Integration keeps it,
  because it signs with it: unlike a key (§13.8), a hash cannot sign. It is stored only in the push
  row, never in an answer after that one, never in an audit delta or a log. Issuing again replaces
  it at once: the partner is given the new one first. Until a feed has a secret it pushes nothing.
- **What is sent:** `POST <url>` with the document as a pull would answer it (an EPG today and six
  days on), its content type, and three headers:
  `x-atlas-feed: <slug>`, `x-atlas-delivery: <receipt id>` and
  `x-atlas-signature: t=<unix seconds>,v1=<hex>`, where `v1` is
  `HMAC-SHA256(secret, "<t>.<body>")`. A receiver recomputes it over the exact bytes and refuses a
  `t` more than five minutes from its own clock.
- **When:** every replica looks for due feeds on its schedule tick. A feed is checked every
  **5 minutes**, claimed under a lease so one replica pushes it. Its document is built and compared,
  by SHA-256, with the last one delivered. For a custom feed `generatedAt` is left out of the
  comparison, so a document that differs only in when it was made is not a change. Unchanged: nothing is sent.
- **Retries:** a push that fails (no answer, a non-2xx answer, the guard's refusal, no secret) is
  retried after 1, 2, 4 and 8 minutes. After the **fifth** failed attempt at one document,
  `publish.failed` is announced, and that document is not tried again: the next change, or a
  push-now, tries afresh. A delivery is `publish.completed`. Both events go through the outbox with
  the push state that records them, `kind` `epg` for an EPG feed and `feed` for a custom one, and
  `destination` the URL without its query, since a webhook's query often carries a token.
- **Every attempt is a receipt** (§13.15) of kind `push`: the receiver's status (0 when it answered
  nothing), the bytes sent, and the reason when it failed.
- **Push now:** `POST /feeds/out/{id}/push` (`feed:admin`) is a **202**: the feed is checked on the
  next tick, and its document is sent even if it has not changed. It is audited (entity
  `feed-push`).
- **The state:** `GET /feeds/out/{id}/push` (`feed:read`) answers the URL, whether a secret exists,
  when the feed was last delivered and checked, the attempt count, when it is next checked, and the
  last failure's reason. The secret itself is never in it.
- A disabled feed pushes nothing. Removing `push` from a feed stops it; its state is kept for the
  receipts that name it.

### 13.19 Decided — EP-37.10, the web publish connector (2026-12-20)

A category's web profile (data-model §2.4, EP-37.3) drives a signed JSON POST of each asset's **web
record** to a website, and its withdrawal when its window or keep-duration ends. Decided with the
product owner 2026-12-20:

- **Sites are a registry**, `/web-targets`, per channel: `{ key, name, url, enabled }` plus a signing
  secret per site, shown once and kept (§13.18's rules). A category's profile names its site by
  `webTarget` (the site's `key`) — an eleventh profile policy in MAM, inherited nearest-wins like the
  other ten. Sites are not fixed per channel because a channel may publish to more than one.
- **"On broadcast" is the item's scheduled start**: when a schedule has been sent to air
  (`schedule.sent-to-air`), each of its items whose category publishes `on-broadcast` is published at
  its scheduled start. Nothing reports what actually aired (as-run is post-v1.0, scheduling.md §14), so
  a late or dropped item still publishes on time — recorded as such.
- **The record carries metadata, not media**: the asset's id, web title, summary and description, web
  category, `featured`, its duration and episode, and the window. No file URL is minted: getting media
  to a site is a separate decision (ADR-0012's URLs live minutes).
- **Overrides belong to the schedule item, not the asset**: an item may air under different titles in
  different schedules, so `webTitle`, `webSummary` and `webDescription` are optional fields of a
  SCHEDULE ITEM (Scheduling), carried by `schedule.updated`. An on-broadcast publication takes the
  item's override first, then the category's profile, then the asset's own title and description. An
  on-approval or manual publication has no item, so it takes the profile, then the asset.

**What it is built from.** Integration resolves a category's profile from the web fields
`taxonomy.updated` carries (`web`, as `epg` is carried, §13.9), and reads the asset from MAM as its
service principal (ADR-0013, §13.17) — the grant `asset:read` with `states: ["approved"]` is exactly
what a publication needs.

**Built in three parts:** (1) the data — MAM's `webTarget`, `taxonomy.updated`'s `web`, Scheduling's
item overrides and `schedule.updated` carrying them, Integration holding both; (2) the site registry
and its secrets; (3) the connector — triggers, the window, delivery, withdrawal, receipts and
`publish.completed`/`failed` of kind `web`.

**Part 1, as built (the data):**

- MAM's profile has `webTarget`: the key of the site in Integration's registry (3–64 lower-case letters,
  digits and inner hyphens), inherited nearest-wins. It is not checked against the registry: that is
  another service's, and the connector refuses an unknown key with a reason (part 3).
- `taxonomy.updated` carries `web`, the profile fields a category SETS itself, on every category
  change, as it carries `epg`. Integration holds them beside the EPG fields and resolves them
  nearest-wins over the paths it holds (`resolveWeb`). An event from before part 1 keeps what is held.
- A schedule item has optional `webTitle` (1–200), `webSummary` (1–500) and `webDescription`
  (1–5000), trimmed, and `schedule.updated`'s programmes carry them.

**Part 2, as built (the sites):** `/connectors/web-targets` (`feed:read` to list and read,
`feed:admin` to write), per channel: `{ key, name, url, enabled }`. The key is a feed-slug shape,
unique in the channel and fixed at creation, because categories name the site by it. The URL is
https without credentials; its host must be on the egress allowlist when a record is sent, not when
the site is saved. Writes are compare-and-set on `version` and audited (entity `web-target`).
`POST …/{id}/secret` issues the signing secret (`aws_` and 256 random bits, `no-store`), shown once
and kept, because it signs. It is a new version of the site, audited without the secret, and it
replaces the last at once. An answer says `hasSecret`, never the secret.

**Part 3, as built (the connector):**

- **Publications.** A publication is one asset on one site, for one airing when an airing triggered
  it (`web_publications`, unique per site, asset and airing). Its state is `queued`, `published`,
  `withdrawn`, `failed` or `skipped`, with a due time.
- **What queues one.** A durable, idempotent consumer queues publications: the seen-mark commits with
  what it queued.
  - `asset.approved` in a category whose resolved profile is `published`, `on-approval` and names a
    site: due now.
  - `schedule.sent-to-air`: each held airing whose category is `on-broadcast`, due at its scheduled
    start.
  - Either way, never before `publishStart`. A slot already filled is left as it is, so a redelivery
    or a schedule sent again publishes nothing twice.
- **The worker.** Every replica's schedule tick claims due publications under a lease (compare-and-set)
  and works each one:
  - It reads the asset from MAM as `svc-integration` (ADR-0013). An asset MAM no longer answers for,
    because it is no longer approved, is `skipped`, as is one whose window has closed.
  - It resolves the profile again and builds the record: `{ action: "publish", publication, site,
    asset: { id, durationSec?, episode? }, title, summary?, description?, webCategory?, featured,
    window, airing?, publishedAt }`, with the airing's override first, then the profile, then the
    asset.
  - It POSTs the record through the egress guard, signed as a push is (§13.18) with the site's secret
    (`x-atlas-site`, `x-atlas-publication`, `x-atlas-signature`).
  - A delivery is `published`, due again for withdrawal at the earlier of `publishEnd` and
    `publishedAt + webKeepDuration` (or never), and `publish.completed` of kind `web`. The withdrawal
    is `{ action: "withdraw", publication, site, asset, withdrawnAt }`.
  - A failure is retried 1, 2, 4 and 8 minutes on; the fifth attempt is `failed` and
    `publish.failed`. A site that is unknown, disabled or without a secret is a failed attempt like
    any other.
- **By hand** (`feed:admin`, audited as `web-publication`):
  - `POST /connectors/web-publications { assetId }` publishes an approved asset to its category's
    site, queuing again a slot that was withdrawn, failed or skipped.
  - `POST …/{id}/withdraw` withdraws a published record at once.
  - `GET /connectors/web-publications` (`feed:read`) lists them, newest first, by `?state`.
- **Not run end to end on the cluster.** As for push, the guard refuses every private address, and
  CI has no outside site.

### 13.20 As built — EP-38.5, feeds whose items become wires

- **`targetType`** on a feed says what its items become. A feed without one makes assets, as every
  feed did. The mapping is checked against that type's targets, in a save and in a preview alike, so an
  asset's target in a wire feed is a `422` under its row.
- **The item** is announced as `feed.item.received` with `targetType: wire` and the id Integration
  minted for it as `mappedWireId`. `feedName` is in it for either type, so that Newsroom can say where
  a wire is from without asking. MAM skips what is not an asset, and Newsroom what is not a wire.
- **A ready-made mapping** (`templates.ts`, `GET /feeds/in/templates`) is a starting point for IPTC
  ninjs 1.x, 2.x and 3.x and for NewsML-G2 with its text in XHTML or in NITF. An administrator takes
  one into a feed, previews it on what the agency really sends and changes what differs. A feed does
  not remember which one it began with.
- **None of them has a `key`**, on purpose. An agency corrects an item under the id it already had, and
  with that id as the key the correction would be a duplicate and dropped (§13.4). Without a key an
  edited item is a new one, and `itemId` tells Newsroom that the two are versions of one.
- **`html`** reads markup as a browser does (`parse5`), so markup that is broken or never closed is
  still not part of the words, and keeps no script, style or comment. What comes out is text. Nothing
  in Atlas renders a wire as HTML.
- **No control character gets past the mapping**, nor half of a character pair, in a value or in a
  key. Postgres refuses `\u0000` in `jsonb`, so one such item would have failed the whole run, and
  this is true of an asset feed too.
- **In Studio** the feed form asks what the items become, and **Start a mapping** offers the ready-made
  ones. The delivery log opens an item that became an asset.
- **Not run end to end on the cluster.** The guard refuses every private address, and CI has no
  outside agency. The smoke test previews a ready-made mapping on the deployed service.

## 14. Open questions / future

- A connector SDK/marketplace so third parties add their own (Post-v1.0).
- Webhook subscriptions for third parties vs. pull feeds.
- GraphQL outbound surface for richer partner queries.

---
_Related: [Scheduling](scheduling.md) · [MAM](mam.md) · [Newsroom](newsroom.md) ·
[Third-Party Developer Guide](../../integrations/10-third-party-developer-guide.md)._
