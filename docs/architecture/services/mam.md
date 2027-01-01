# MAM — Metadata & Asset Management — Service Specification

> System of record for media metadata and the searchable catalog — the busiest domain service.
> Summary card: [Service Catalog §MAM](../03-service-catalog.md#mam--mediametadata--asset-management).
> Template: [services/README](README.md#spec-template).

## 1. Purpose & boundaries

MAM is the **system of record for what an asset is**: its core and extensible metadata, its
renditions' logical references, its classification (tags, categories, subjects), the people
associated with it, and its lifecycle state (created → ready → approved, with **time-bounded
approval** and **rejected-retention** handled by an internal scheduler). It projects all of
this into a **search index** and fronts hot reads with a **cache**. Physical bytes belong to
[HSM](hsm.md); MAM holds the meaning and the catalog.

**In scope:** core metadata (relational); extensible type/category fields (document); field-
schema definitions; versioning + metadata cloning on replacement; tags/categories/subjects and
their controlled vocabularies; **category-inherited media expiry** and the **scheduler** that
expires approvals (→ re-review) and purges retention-expired rejects; the review-verdict record
(with retained history); the **people/cast register**; simple + advanced **faceted** search; the
metadata cache; asset lifecycle events.

**Out of scope:** file location/integrity ([HSM](hsm.md)); encoding ([MTS](mts.md)); who may
see what beyond storing owner/department for authz (enforced with [IAM](iam.md) rules); workflow
orchestration ([BMS](bms.md)); AI inference ([AI](ai-enrichment.md) — MAM records its
*suggestions/results*).

## 2. Requirements covered

- [FR-MAM-1…8](../../requirements/05-functional-requirements.md#mam) — core fields; extensible
  fields + schema editor; tags/description/shot-list; simple + advanced search; mandatory-
  metadata gate; versioning + clone-on-replace; cached reads; derived-vs-entered provenance.
- [FR-TAX-1…6](../../requirements/05-functional-requirements.md#classification) — tags,
  category taxonomy, subjects/controlled vocabularies, faceted filtering, indexing.
- [FR-PPL-1…5](../../requirements/05-functional-requirements.md#people) — people register
  (name/role/optional image), asset-person association, search-by-person, AI-suggestion intake.
- [FR-APP-2/3/5/6/7/8](../../requirements/05-functional-requirements.md#approval) — manual
  approval gate; multi-point review with retained verdict history; **media expiry → re-review**;
  **rejected-retention → purge**; replacement semantics (with [BMS](bms.md)).
- [FR-TAX-7](../../requirements/05-functional-requirements.md#classification) — category default
  expiry inherited by descendant categories/media.
- NFR: [NFR-PERF-2](../../requirements/06-non-functional-requirements.md#performance) (search
  p95 < 500 ms), [NFR-CAP-1](../../requirements/06-non-functional-requirements.md#capacity) (≥5M
  assets), [NFR-CAP-2](../../requirements/06-non-functional-requirements.md#capacity) (≥200
  updates/s), [NFR-CMP-1/1a](../../requirements/06-non-functional-requirements.md#compliance)
  (minimal people PII).

## 3. Domain model

> Full logical model incl. cross-service relations (files, broadcast history, flow): the
> **[Domain Data Model — Asset aggregate](../data-model.md#1-the-asset-aggregate)**. MAM owns the
> rows below.

| Entity | Key fields | Store |
|--------|-----------|-------|
| **Asset** | id, channelId, title, description, mediaType (video/photo/audio/live-event), categoryId, structureId?, state, episodeNo?, durationSec, allowedBroadcastCount?, recommendedBroadcastStart?, recommendedBroadcastEnd?, version, replacesId?, **expiresAt?**, **retainUntil?**, createdBy, createdAt | Relational (core) |
| **AssetExtended** | assetId, type/category-specific fields | Document |
| **FileRef** | fileId → [File](../schemas/file.schema.json), assetId, kind, variant?, plus mirrored `checksum`/`tier`/`sizeBytes`/`technical` for display. A file belongs to **exactly one** asset (no sharing); an asset has many. HSM is SoR — see [Data Model §1.5](../data-model.md#15-files) | Relational |
| **ShotListItem** | id, assetId, startTc, endTc, thumbnailRef?, description | Relational |
| **AssetRelation** | assetId, relatedAssetId, relationType (rush/source-original/derived-from/part-of) | Relational (join) |
| **ReviewVerdict** | id, assetId, verdict (approved/rejected), by (user), at, reason?, reviewPointId?, expiresAt? — **history retained** | Relational |
| **FieldSchema** | id, mediaType/category, field defs (name/type/validation) | Document + relational index |
| **Tag** / **AssetTag** | Tag: id, channelId, label, controlled? · join: assetId, tagId | Relational |
| **Category** | id, channelId, parentId?, path, title, kind (dept/program/season, nests ~20 deep), **inheritable media defaults** (structure/subjects/classification/tags/cast/genre/supply/production — live per-field, cast per-role), **policies** (`keepDuration`→HSM online-retention, `reviewNeeded`, `mediaAddable`), EPG + web-publishing profile — full model in [Data Model §2](../data-model.md#2-the-category-aggregate) | Relational |
| **Structure** | id, channelId, name (animation/drama/news/…) | Relational |
| **Classification** / **AssetClassification** | Classification: id, channelId, label (operator-updatable, many-per-asset) · join: assetId, classificationId | Relational |
| **Subject** / **AssetSubject** | Subject: id, channelId, vocabularyId, term · join: assetId, subjectId | Relational |
| **Person** | id, channelId, name, imageRef? | Relational + object (image) |
| **AssetPerson** (cast & crew) | assetId, personId, roleForAsset, roleClass (on-screen/crew) | Relational (join) |
| **MetadataProvenance** | assetId, field, source (user/AI/technical), confidence? — as built (EP-27.5, §13u): `provenance` and `derived` maps on the asset record, by field | Relational/document |

Provenance ([FR-MAM-8](../../requirements/05-functional-requirements.md#mam)) keeps
**AI/derived** metadata distinct from **user-entered** — AI never silently overwrites mandatory
fields ([FR-AI-3](../../requirements/05-functional-requirements.md#ai)).

### 3.1 Asset lifecycle

```mermaid
stateDiagram-v2
    [*] --> Created: ingest.accepted
    Created --> Processing: awaiting renditions
    Processing --> Ready: renditions in + mandatory metadata present
    Ready --> Approved: manual sign-off (resolves expiresAt)
    Ready --> Rejected: fails review
    Approved --> Expired: expiresAt reached (scheduler → unusable)
    Expired --> Approved: re-review passes (fresh expiresAt)
    Expired --> Rejected: re-review fails
    Approved --> Replaced: new version supersedes
    Rejected --> Replaced: updated version, metadata cloned to new id
    Rejected --> Purged: retainUntil reached (scheduler → asset.deleted)
    Approved --> [*]: permanent (no expiry)
```

**Review is a manual verdict** ([FR-APP-6](../../requirements/05-functional-requirements.md#approval))
that [BMS](bms.md) can request at multiple points ([FR-APP-5](../../requirements/05-functional-requirements.md#approval));
each verdict is recorded and its history retained. Only a **currently-valid** `Approved` asset
(not `Expired`) is schedulable ([FR-SCH-3](../../requirements/05-functional-requirements.md#scheduling)).
`expiresAt` defaults from the asset's category (nearest ancestor, [FR-TAX-7](../../requirements/05-functional-requirements.md#classification))
and is overridable per asset; absent ⇒ permanent. An **internal scheduler** fires the
`Approved → Expired` (at `expiresAt`) and `Rejected → Purged` (at `retainUntil`) transitions. As
built, the expiry half (EP-24.5, §13z) and the purge half (EP-24.6 ◆, §13ah), a tombstone.

## 4. Public API

> **Contracts:** REST → [OpenAPI stub](../openapi/mam.yaml) · events → [payload schemas](../schemas/).

| Method | Path | Purpose | Authz |
|--------|------|---------|-------|
| `GET/POST/PATCH` | `/assets`, `/assets/{id}` | Core + extensible metadata CRUD. | `asset:read`/`asset:write` (dept-scoped) |
| `GET` / `POST` | `/assets/{id}/versions` | The version chain, oldest first / make another asset (the new media) this one's next version, cloning its metadata. ✅ EP-27.6 (§13t) | `asset:read` / `asset:write` on `core` of `{id}` + the copied groups on the new asset |
| `POST` | `/assets/{id}/approve` · `/reject` | Lifecycle verdict (approve body MAY set `expiresAt`; reject body MAY set `reason`/`retainUntil`). Either MAY name the workflow `reviewPointId` it is given at, carried on `asset.approved`/`asset.rejected` — what resolves a waiting review step (EP-22.6, bms.md §13f); only a verdict names one. An approval with `final: false` (EP-24.7, §13s) is a PASS at a point that does not approve the asset: retained, announced as `asset.reviewed`, the state unchanged. | `asset:approve` |
| `GET` | `/assets/{id}/verdicts` | Retained review-verdict history for the asset. ✅ EP-24.4 (§13y): `{ items }`, newest first — manual and automatic, append-only by the database. | `asset:read` |
| `GET` / `PUT` | `/assets/{id}/shotlist` | The asset's notable segments, read in timeline order and replaced whole. ✅ EP-27.3 (§13v) | `asset:read` / `asset:write`, both on the `shotlist` field group |
| `DELETE` | `/assets/{id}/derived/{field}` | Drop a value MAM held beside a field a person set, unused — taking it is a PATCH of the field. ✅ EP-27.5 (§13u) | `asset:write` on the field's group |
| `POST` / `GET` / `PATCH` / `POST` | `/assets/{id}/edit-projects` · `/edit-projects/{id}` · `…?version=` · `/edit-projects/{id}/render` | The media editor's `EditProject` — a re-openable timeline over one asset's renditions (basic-NLE, D3). Create a draft over the asset; load; save the timeline compare-and-set on `?version=`; render (flatten → `editor.render.requested` to MTS under a minted `outputAssetId`, state → `rendering`; the result arrives as an asset of its own, optionally the `targetAssetId`'s next version, and the project goes `rendered` or `failed`). ✅ EP-26.2 (§13aa), EP-26.6/26.7 (§13ab) | `asset:read` (read) / `asset:write` on `core` (create, save, render; and on the target's `core`) |
| `GET` | `/assets/{id}/files/{kind}/url?variant=` | A short-lived URL a **browser** reads one file through ([ADR-0012](../../adr/0012-signed-media-urls.md)): MAM authorizes and signs one file of one asset in one channel, as one content type (a fixed map from the container — never a type a browser runs), until `expiresAt` (30 min default, 4 h ceiling); HSM serves it with Range. 404 no such file, 409 not online (restore first), 503 no `media-url-keys`. ✅ EP-26.4 | `asset:read` on `files` |
| `GET` | `/assets/{id}/edit-projects` | The asset's media-editor projects, newest first (`{ items }`) — what Studio's Edits section lists, so a timeline is reopened rather than started again. ✅ EP-26.3 | `asset:read` |
| `GET` | `/search?q=…` | Simple search. | `asset:read` |
| `POST` | `/search` | Advanced **faceted** search (category + subject + tag + person). | `asset:read` |
| `GET` / `PUT` | `/field-schemas` | Define type/category custom fields. ✅ EP-27.4 (§13w): `PUT` without `?version=` is a NEW schema, with it a compare-and-set replacement; validated whole (422 `details.problems` by path); audited. (This row said `GET/POST` under `metadata:admin`. The authorization model's §3 catalogues `metadata:admin` for field schemas, but no starter role grants it and MAM never enforced it — the read was always `asset:read`, the write `taxonomy:admin`. Which of the two governs a schema is an open product question; until it is answered the code's `taxonomy:admin` stands.) | `asset:read` / `taxonomy:admin` |
| `GET/POST` | `/tags`, `/categories`, `/subjects` | Controlled vocabularies. | `taxonomy:admin` |
| `GET/POST/PATCH` | `/people` | People register. | `people:admin` |
| `POST` | `/assets/{id}/people` | Associate a person + role with an asset. | `asset:write` |

## 5. Messaging

- **Emits:** `asset.created`, `asset.updated`, `asset.ready`, `asset.approved` (with optional
  `expiresAt`), `asset.rejected` (with optional `retainUntil`), `asset.expired` (approval lapsed →
  re-review required), `asset.replaced`, `asset.deleted` (purge after rejected-retention),
  `person.created`, `person.linked`, `taxonomy.updated`.
- **Consumes:** `ingest.accepted` (create asset), `feed.item.received` (create asset from an inbound
  feed's item, or answer `feed.item.rejected` — EP-32.5, §13ae), `transcode.completed` (attach renditions →
  `asset.ready` when complete), `ai.enrichment.completed` + `ai.suggestion.raised` (record as
  *suggestions/derived*), `file.moved` (mirror location/status). The **internal scheduler**
  (not a broker consumer) fires expiry/purge from stored `expiresAt`/`retainUntil`.

See [Messaging §Asset lifecycle](../04-messaging-and-data.md#asset-lifecycle).

## 6. Key flows

### 6.1 Ready assembly

```mermaid
sequenceDiagram
    participant RIM
    participant MAM
    participant MTS
    participant SRCH as Search index
    RIM->>MAM: ingest.accepted → create Asset (Created)
    MAM->>SRCH: index core fields (asset.created)
    MTS-->>MAM: transcode.completed (renditions[])
    MAM->>MAM: attach renditions; mandatory metadata present?
    MAM->>MAM: → Ready; emit asset.ready
    MAM->>SRCH: update projection
```

### 6.2 Faceted search
Advanced search hits the **search index** (not the relational store) and narrows by multiple
axes at once — category ∧ subject ∧ tag ∧ person — plus free text
([FR-TAX-5](../../requirements/05-functional-requirements.md#classification)). The index is a
**read model** rebuilt by event replay; writes update it via the outbox to avoid dual-write
drift ([Messaging §4.2](../04-messaging-and-data.md#42-consistency)).

### 6.3 Replacement
On replace, MAM **clones** the prior version's metadata to a **new asset id** and emits
`asset.replaced(oldId,newId)`, on which [Scheduling](scheduling.md) warns on the reels that still name
the old one and carries its rights windows — it never re-points them on its own (§13t)
([FR-MAM-6](../../requirements/05-functional-requirements.md#mam),
[FR-APP-3](../../requirements/05-functional-requirements.md#approval)).

## 7. Dependencies

- **Data plane:** relational (core), document (extensible), search index (OpenSearch), cache
  (Redis), object storage via HSM for person images.
- **HSM** (rendition location), **MTS** (results), **AI** (suggestions), **broker**.

## 8. Scaling & performance

- **Read-heavy**: scale read replicas + cache; index asynchronously. Search p95 < 500 ms over
  the baseline library ([NFR-PERF-2](../../requirements/06-non-functional-requirements.md#performance));
  ≥5M assets ([NFR-CAP-1](../../requirements/06-non-functional-requirements.md#capacity)); ≥200
  metadata updates/s ([NFR-CAP-2](../../requirements/06-non-functional-requirements.md#capacity)).
- Writes are transactional in relational; document + index updated via outbox.
- Node fits well — pure IO-bound orchestration across four stores; TS types model the extensible
  schema.

## 9. Failure modes & degradation

| Failure | Effect | Mitigation |
|---------|--------|-----------|
| MAM down | **Metadata read/write blocked** (critical path) | HA replicas; cache serves some reads. |
| Search index down/lagging | Search stale/unavailable; core CRUD still works | Rebuildable read model; fall back to relational lookups by id. |
| Cache down | Slower reads | Serve from relational; repopulate. |
| Duplicate consume (at-least-once) | Risk of double-create | Idempotency keyed on `assetId`/`messageId`. |

## 10. Security & data sensitivity

- Resource-level authz: department/channel-scoped rules
  ([FR-IAM-7](../../requirements/05-functional-requirements.md#iam)) enforced here, not just at
  the gateway.
- **People PII is deliberately minimal** — name, role, optional image — for metadata/search
  only, with review/erasure support and no broader biometric profiling
  ([NFR-CMP-1/1a](../../requirements/06-non-functional-requirements.md#compliance),
  [FR-PPL-2](../../requirements/05-functional-requirements.md#people)).
- AI results are stored as **suggestions/derived**, never auto-written to mandatory on-air
  metadata ([FR-AI-3](../../requirements/05-functional-requirements.md#ai)).

## 11. Configuration

Core-field set; per-type/category field schemas; controlled vocabularies (categories, subjects,
roles) editable without deploy ([FR-TAX-4](../../requirements/05-functional-requirements.md#classification));
**per-category default expiry** (absolute date or relative duration, inherited by descendants —
[FR-TAX-7](../../requirements/05-functional-requirements.md#classification)); **rejected-retention
period** before purge ([FR-APP-8](../../requirements/05-functional-requirements.md#approval));
scheduler tick/lookahead for expiry/purge; mandatory-metadata policy per type; cache TTLs;
index/analyzer config (multilingual, RTL).

## 12. Observability

- **Metrics:** read/write rates, search latency (simple/faceted), index lag, cache hit ratio,
  lifecycle transition counts, mandatory-metadata rejection rate, **assets nearing/at expiry,
  re-reviews raised, scheduler lag, rejected-retention purge counts**.
- **Logs:** metadata changes with provenance (user vs AI vs technical).
- **Traces:** ingest→ready and search request spans.

## 13. Implementation notes

- **Node.js + NestJS**; Prisma/`pg` (relational), Mongo driver (document), OpenSearch JS client
  (index), `ioredis` (cache). Outbox table + relay to the broker. Strict TS DTOs shared with
  Studio for the extensible-schema forms.
- Index projections are versioned and rebuildable; keep an offline reindex path.
- **As built (ADR-0014, #736):** NestJS on the Fastify adapter, inside `@atlas/service-nest`'s
  shell: nine controllers (assets, edit projects, categories, people, vocabularies, search, reference
  data, settings, the signed ingest-category read) serve the stub's operations, held to
  [`mam.yaml`](../openapi/mam.yaml) by a test. That check found two transitions served since EP-17.1
  and missing from the stub, `POST /assets/{id}/process` and `/ready`; the stub now has them. The
  reference snapshot's ETag/304 is written by hand (`@Res()`). Since the port MAM adopts an inbound
  correlation id only when it is a ULID, the rule decided in #306.
- **As built (EP-17.8):** the `FileRef` of §3 is a table MAM writes only from `file.placed` and
  `transcode.completed` — its first broker consumer, one unit of work per message with the
  seen-mark, the rows, the `hasRenditions` bump and the audit records in one transaction. HSM
  stays the system of record; `GET /assets/{id}/files` reads the mirror. Messages the mirror
  cannot apply are refused to the broker (retry, then dead-letter), never skipped. `file.moved`
  (§5) is not consumed yet — it has no schema; `file.placed` carries the tier.

### Concurrent writes — compare-and-set on `version` (#385)

Every asset write is **compare-and-set on the version it was computed from**: an existing asset
is replaced only if its stored `version` is still the one the write read; a new one is inserted,
never upserted. Two writers on one base — the FileRef mirror setting `hasRenditions` while an
editor tags or describes the asset — used to both commit, the second over the first: one change
lost, and the same revision committed twice, so the audit sink dead-lettered one record and the
trail had a hole. Now one commits and the other is a `StaleWrite`:

- a **consumer** (the mirror, `ingest.accepted`) throws it to the broker; the redelivery re-reads;
- a **command with no client-supplied base** (PATCH, tags, the extended document, a lifecycle
  step, attaching renditions) re-reads and re-applies, at most three times, then answers 409. A
  PATCH carries no `If-Match`; it means "these fields on the asset as it is", so an editor is not
  refused because a rendition landed at the same moment.

A transcode that completes for an asset that already HAS renditions writes its file rows, not the
asset — a revision whose delta is empty records nothing and is one more writer to race.

**The file rows too (#751).** `transcode.completed` (MTS) and `file.placed` (HSM) for one rendition
arrive on two subscriptions with no order between them, and each mirror builds the row from the one
it read. The row write was an unconditional upsert, so two handled together both read "no row" and
the placement's row replaced the transcode's — the container MTS named (`fileType`) lost for good,
and the file's media URL (ADR-0012) a 409 for ever; smoke found it on `main`. `putFile` is now
compare-and-set on the file row's `version` like the asset's: a new row only where none exists, a
replacement only on the version read, otherwise a `StaleFile`, which the mirror throws to the broker
and the redelivery builds on. `transcode.completed`, `file.placed` and `file.moved` all write this way;
a render's output files are rows of a new asset, inserted.

### Categories — the tree (#260)

MAM owns the category tree ([data model §2.6](../data-model.md#26-as-built--the-tree-its-keys-and-its-paths-260-the-first-ep-28-story)):
`GET /categories` (the channel's tree, flat and in path order; `taxonomy:read`), `GET /categories/{id}`,
`POST /categories`, `PATCH /categories/{id}?version=` (labels, kind, sortOrder, description under
`core`; `mediaAddable` and deprecation under `policies`), `POST /categories/{id}/move`. Writes need
`taxonomy:admin` over the node's path (both paths, for a move); every write is a revision with an
`audit.recorded` delta and a `taxonomy.updated` in the same transaction. The reference snapshot carries
the tree under `vocabularies.category`, so a client validates against the snapshot. `GET /assets`
takes `categoryId` (and `subtree=true` for everything below it) — the Media panel's browse tree.
An asset's `categoryId` is validated on create/update and resolved to its `path` for every
authorization check and for field-schema selection. Every per-asset check also carries the asset's
lifecycle `state`, so a grant narrowed by `states` (authorization-model §5) reads, and writes, assets
in those states only. Until 2026-12-20 no check carried it, and in strict mode such a grant matched
no asset at all; the first one written, svc-integration's `states: ["approved"]` (ADR-0013), found
it on the cluster.

### Inheritance — defaults and policies (EP-28.2)

Live per-field inheritance ([data model §2.7](../data-model.md#27-as-built--live-inheritance-ep-282)):
a category sets media `defaults` (structure, genre, supply type, production group/date, and the
language titles and descriptions are written in, EP-45.11) and
policies (`reviewNeeded`, `keepDuration`, `defaultExpiry`); an asset or a category reads, for each
field it does not set, the nearest ancestor's value with its origin — `GET /assets/{id}/inherited`,
`GET /categories/{id}/inherited` — resolved at read, never copied. `PATCH /assets/{id}` takes
`inherit: [field]` to reset to the category's value; a category's `defaults` merge and its `inherit`
takes values off the node. The mandatory gate judges the effective asset; approval snapshots the
chain's `defaultExpiry` into `expiresAt` with `expirySource: category`. Category writes are
authorized per field group: `core`, `defaults`, `policies`.

### Faceted search (EP-28.6)

`POST /search` filters by facets over each asset's projected EFFECTIVE values (`asset_facets`,
written with the asset; a category's subtree re-projected by MAM's own durable consumer of
`taxonomy.updated`) — [data model §2.9](../data-model.md#29-as-built--faceted-search-over-effective-values-ep-286).
AND across facets, OR within; per-asset authorization; counts over the page. Studio's Search panel
shows the page's facets as chips that filter.

**The search store (decided 2026-10-12, EP-27.2).** MAM's search stays in **Postgres** — the asset
table plus the projected `asset_facets`. The OpenSearch projection mam-plan §2 step 3 sketched is
NOT built unless a performance check at a target catalogue size fails NFR-PERF (EP-27.7); if it
does, the projection follows the audit log's shape (ADR-0005: Postgres the record, the index derived
and rebuildable), and the threshold that triggered it is recorded here.

**The check, as built (EP-27.7).** The product owner set the TARGET catalogue at **5,000,000 assets**
(2026-11-07). `apps/mam/perf/search-scaling.ts` (`npm run perf:search`) seeds a single channel to a
ladder of sizes UP TO AND INCLUDING that target and times the ACTUAL production queries at each —
`pgAssetStore(pool).search(...)` and `.facetSearch(...)`, the same code a request reaches, over
tables built by `mamMigrations` (the same DDL and indexes a deployed MAM runs). Only the seeding is
bespoke: a Zipf-shaped term vocabulary so common words exist (the `GROUP BY asset_id`'s worst case),
built with the production `indexTerms`, queried through the production `parseQuery` — so a query is
tokenized exactly as the documents were. Seven scenarios span the cost curve. The numbers below are
p95 ms on the dev Postgres (`postgres:17-alpine`, `--locale=C`, one container on one developer
machine, 2026-11-09; 150 iterations per scenario to 1M, 30 at 5M where the failing scenarios each run
for seconds). An operator's server moves the absolutes down, never up; what travels is the TREND, and
at 5M the result is categorical, not marginal.

| scenario (p95 ms) | 10k | 100k | 1M | **5M (target)** | NFR-PERF-2 (p95 < 500) |
| --- | ---: | ---: | ---: | ---: | --- |
| text: single common word | 6.7 | 90.3 | 1091 | **1949** | breaches by 1M, 4× over at 5M |
| text: single rare/selective word | 1.4 | 2.3 | 2.7 | 2.6 | holds |
| text: two-word AND | 4.0 | 67.6 | 715 | **3092** | breaches by 1M, 6× over at 5M |
| text: prefix / as-you-type (common) | 32.0 | 402.4 | 3985 | **45902** | near at 100k; ~46 s at 5M — unusable |
| facet: one | 1.4 | 3.4 | 2.1 | 10.0 | holds |
| facet: two (AND) | 12.3 | 119.0 | 5.6 | 13.5 | holds |
| facet: one + within (a text hit set) | 6.1 | 11.1 | 4.6 | 7.2 | holds |

**What this says.** Two populations, and they scale oppositely:

- **Faceted search and selective-term lookup hold comfortably — at the 5M target too** (≤ 13.5 ms).
  The facet queries bound by `LIMIT 50` + `ORDER BY id DESC` short-circuit through the `asset_facets`
  index (50 matching assets are found scanning a bounded prefix of the id order), and a rare word is a
  tiny index range at any size. Neither needs OpenSearch, now or at the target.
- **Text RELEVANCE over common terms fails, and at the target it fails categorically.** The
  simple-search path counts matches per asset (`GROUP BY asset_id HAVING …`), so a word in a large
  fraction of the library is an aggregation that grows with it: a common single word and a two-word
  AND cross NFR-PERF-2 between 100k and 1M (1.9 s / 3.1 s at 5M), and **prefix / as-you-type — the way
  the endpoint is actually used — reaches ~46 seconds at 5M**, which is not slow but broken. That
  matches search.ts's own stated limit: Postgres has no stemming and no relevance ranking, and a
  Lucene analyser is the real argument for the move, not facets.

**So at the target, the EP-27.2 trigger IS met — for the text index only.** At 5,000,000 assets
MAM's Postgres TEXT search does not hold NFR-PERF-2, as-you-type most of all, so a deployment at that
scale needs the OpenSearch projection EP-27.2 reserved — and it need only take the TEXT index
(`asset_search`): `asset_facets` stays in Postgres, where it is fast at every size measured. The
projection follows the audit log's shape (ADR-0005: Postgres the record, the index derived and
rebuildable). Two things temper the "build it now" reading. First, **the pilot is not at the target**:
Postgres holds every shape of search to ~100k assets, past the pilot's library, so the text
projection is work for the large-library deployments, not a blocker for first ship. Second, the
cheaper levers help — but only up to a point, and NOT at 5M: raising the as-you-type minimum prefix
length, capping the candidate scan, or a trigram/GIN index each buys headroom in the 10⁵–10⁶ band,
yet none rescues a 46-second as-you-type over five million rows. For a 5M library the projection is
the answer; for the band below it, a lever may defer it. Re-run `npm run perf:search` against a
deployment's real catalogue size to place it on this curve.

### Policies that act (EP-28.7)

A category chain resolving `reviewNeeded: false` auto-approves its media on `markReady`: MAM commits
the approval itself (actor service `mam`, `asset.approved` with `automatic: true`, the default expiry
snapshotted), audited like any verdict. Unset or `true` still needs `asset:approve` from a person.

### List defaults (EP-28.4)

An asset's `subjectIds` / `classificationIds` (term ids, validated) and a category's `defaults`
`subjectIds` / `classificationIds` / `tags`: inherited like the scalars, an asset's own list
replacing the category's whole ([data model §2.7a](../data-model.md#27a-as-built--list-defaults-ep-284));
an untagged asset inherits the category's tags. Both lists are the `taxonomy` field group.

### People and cast (EP-28.5)

`/people` (list, create) and `/people/{id}` (get, PATCH over `?version=`): a name and an optional
image reference (FR-PPL-2), `people:read` / `people:admin`, deprecate-not-delete, audited
(`person`), `person.created`. An asset's `cast` — `{ personId, roleId }` entries, the role a
`cast-role` term whose `roleClass` is on-screen or crew — is the `cast` field group, inherited per
role from a category's `defaults.cast` ([data model §2.7b](../data-model.md#27b-as-built--people-and-cast-ep-285)).

### Vocabularies (EP-28.3)

`/vocabularies/{vocabulary}` (list, create) and `/vocabularies/{vocabulary}/{termId}` (get, PATCH over
`?version=`), `/…/{termId}/merge` — the flat controlled vocabularies of [data model
§2.8](../data-model.md#28-as-built--controlled-vocabularies-ep-283). An asset's `structureId`, `genre`,
`supplyType`, `productionGroup` (and a category's defaults of them) are TERM ids, validated when
written. `taxonomy:admin` in the channel to write; every write audited (`vocabulary-term`) with a
`taxonomy.updated`.

### EP-15.5 — an accepted ingest becomes an asset

MAM consumes `ingest.accepted` (`createFromIngest`, `ingest.ts`): the asset is created under the id
RIM minted — the ingest job's id — in state `created`, with the title, mediaType, fileType and
createdBy RIM sent, and `asset.created` + the audit in one transaction with the seen-mark. A
redelivery is a duplicate; an id that already exists in the same channel is a duplicate too; one in
another channel is thrown to the broker, never overwritten. The original's FileRef row arrives by
HSM's `file.placed` — a separate consumer — and the mirror retries a placement that beats the asset.

## 13r. Field schemas under `metadata:admin` (decided 2026-11-06)

`PUT /field-schemas` (§13w) is authorized under **`metadata:admin`** — its own permission — instead of
`taxonomy:admin`: what extra fields every asset in a scope must carry is metadata governance, not the
category tree's. The Librarian starter role carries it, and the Administrator (`*:*`) always did;
reading schemas is unchanged. An install seeded before this keeps its Librarian role as it was —
see authorization-model §9's upgrade note. Evidence: `test/extended.test.ts` (an editor and the
taxonomy keeper refused, a holder of `metadata:admin` writes), smoke (the dev seed account holds it).

## 13s. As built — EP-24.7, several review points on one asset (decided 2026-11-06)

A workflow may review one asset at several points (bms.md §13j). Decided by the product owner:
**only one point approves.** Every point's verdict is retained and moves its own workflow step; only
the approving point's approval (marked in the workflow, by default the last point) moves the asset to
`approved`; a rejection at ANY point rejects the asset.

- **A pass** — `POST /assets/{id}/approve` with `{ reviewPointId, final: false }`. It needs the point
  (422), is an approval only (a rejection always rejects — 422), and is given only where the asset
  COULD be approved (`ready`, or `expired` for re-review; otherwise the same 409 as an approval). It
  moves nothing on the asset — no state, no approver, no expiry — but it is a REVISION: `version + 1`,
  audited as `asset.reviewed` with the verdict as its delta (`review: { after: { verdict, reviewPointId,
  final: false } }`, since the record diff is empty), its `review_verdicts` row (`final: false`) and
  the `asset.reviewed` event in the same transaction.
- **Which point approves is the workflow's**, not MAM's: the review task says so (`approving`), and
  Studio sends a pass for a point that does not. MAM does not second-guess it — a holder of
  `asset:approve` can approve the asset outright in any case (a verdict naming no point decides it),
  so the flag is the workflow's semantics, not an authorization boundary. An outright approval while
  a review is open still moves the workflow: BMS lets the approving point take it (bms.md §13j).
- `GET /assets/{id}/verdicts` lists passes with the decisions, newest first; `final: false` marks a
  pass.

Evidence: `test/verdicts.test.ts` (a pass then the approval, both retained, the event and the audit
delta; a pass without a point, as a rejection, before ready), and smoke on kind (EP-24.7: a pass at the
first point leaves the asset `ready`, the second approves it, both in its history).

## 13t. As built — EP-27.6, the version chain

FR-MAM-6 / FR-APP-3 (data-model §1.7): a new media FILE is a new asset id, its metadata cloned from
the version it supersedes. Decided in building it (the first three with the product owner,
2026-11-06); the rule is `src/versions.ts`, pure.

- **The new media arrives as an asset of its own** — an upload through RIM (`ingest.accepted`), later
  an editor's render (EP-26.7) — and `POST /assets/{id}/versions` `{ assetId }` makes it the NEXT
  version of `{id}`. Nothing in RIM or HSM changes: the new file is placed under its own asset id, as
  every file is.
- **The copy**: every core field `{id}` has — title, description, episode, category, structure,
  genre, supply type, production group/date, subjects, classifications, cast, allowed broadcast
  count — is copied onto the new version with the provenance it had (EP-27.5), and any value held
  beside it there is settled; the extended document and the tags are merged in. Two things win over
  the copy: a field a PERSON already set on the new asset (they set it for this media), and what
  the new media measures of itself — its file type and duration. NOT copied: the approval and what
  is bound to it (`expiresAt`, `approvedBy`, `retainUntil`) — the new media is reviewed on its own;
  the shot list — its offsets are into the old media's timeline; the files; the verdicts.
- **The link**: the new version takes `replacesId`, the old one `replacedById` (so the chain reads
  forwards without a query). `replaced` is NOT a state — lifecycle.ts's reconciliation stands: the
  old asset keeps its own, but takes no further verdict (approve/reject is a 409 naming its
  successor). One linear chain: an asset is replaced once (a second time is a 409 — make the next
  version from the newest), the new asset must not already be in a chain, must be of the same media
  type (422) and must have had no verdict (409; it is reviewed after it is made).
- **One transaction**: both records (compare-and-set on both versions — two concurrent replacements
  of one asset commit one), the merged tags and document, the search projection, `asset.updated` for
  the new version (`changedFields`: what the copy changed + `replacesId`), `asset.replaced` `{ oldId,
  newId }`, and BOTH audit deltas (the old asset's action is `asset.replaced`).
- **Authorized** (decided with the product owner): `asset:write` on the OLD asset's `core` group —
  superseding it is an editorial act — and, on the new asset, `asset:write` for every group the copy
  writes (`core` for the link; `taxonomy`, `cast`, `rights`, extended fields' groups as copied),
  checked where the new asset is now AND where the copy puts it.
- **`GET /assets/{id}/versions`**: the chain, oldest first, the asset itself included; a version the
  caller may not read is left out.
- **Scheduling** (scheduling.md §6.4), decided with the product owner: reels are NEVER re-pointed
  automatically — validation warns on an item naming a superseded asset — and the old asset's own
  rights windows are copied to the new version.

Studio: the asset editor's **Versions** section — the chain (this version marked, the others open in
their tab), a superseded asset points at its successor, and on the newest, a holder of `core` picks
an asset of the same media type with no verdict yet (an upload of the new media) and makes it the new
version, which opens. Smoke: a version made through the gateway carries the copied metadata, reads
back as a chain of two, is refused a second time, is in the old asset's history, and Scheduling
carries its rights window.

## 13u. As built — EP-27.5, field provenance

FR-MAM-8: automatically derived metadata is recorded distinctly from what a person entered, and never
overwrites it (FR-AI-3 for AI). Decided in building it; the rule is `src/provenance.ts`, pure.

- **Every core field carries where it came from**: `provenance.<field>` = `{ source, by, at,
  confidence?, jobId? }` on the asset record, `source` the Tier-0 `MetadataSource` — `user` (a
  person; `by` their id), `technical` (a measurement of the media; `by` the service that measured it,
  `rim` or `mts`) or `ai`. A person's create stamps everything they send; a PATCH stamps the fields it
  changed; `inherit` (EP-28.2) removes the field's entry, since the asset no longer sets it. Ingest
  (`ingest.accepted`) stamps `title` (the file's name), `mediaType`, `fileType` and `durationSec` (the
  probe's) as `technical`, with the ingest job's id — so an editor's retitle makes the title theirs
  while the probe still owns the rest.
- **Ranked user > technical > ai.** A derived value is APPLIED to a field only when nothing ranked
  higher set it; otherwise it is HELD in `derived.<field>` = `{ value, source, by, at, … }`, beside
  the field and never in it. An AI value is never applied to a mandatory field (the asset's
  mandatory-metadata set), even an empty one: it is held for a person. The same value proposed
  again holds nothing new.
- **A field set before EP-27.5 has no provenance and ranks as a person's**: never overwritten. A
  producer also does not PROMPT against it (below), so an upgrade does not cover old assets in held
  values.
- **A person settles a held value**: taking it is an ordinary PATCH of the field (which clears what was
  held — the write is theirs); `DELETE /assets/{id}/derived/{field}` drops it unused, authorized as a
  write of that field's group, an asset revision (`asset.updated` `changedFields:
  [derived.<field>]`, `source: user`). Nothing held is a 404, as is a name that is not a core field.
- **The producers today**: ingest (above), and MAM's FileRef mirror — `transcode.completed` carries
  the duration MTS measured on each rendition that plays the media whole; the broadcast one's, else
  the proxy's, is proposed as `technical` (`by: mts`, the job's id) ONLY where the asset has no
  duration or a PERSON typed one. The original's probe outranks a rendition's measure, so a duration
  ingest stamped is left alone. Filled: `asset.updated` `changedFields: [durationSec]`, `source:
  technical`; held: `changedFields: [derived.durationSec]`. Either rides the same revision as the
  renditions' attachment, and a later transcode that changes nothing writes nothing (#385).
- **AI enrichment** (not built) is the third producer this is for: its `ai.enrichment.completed`
  results become `deriveInto(…, { source: 'ai', confidence })` with the mandatory set passed. Its
  person/tag/subject/caption SUGGESTIONS stay its own (ai-enrichment.md §3) — confirmed there, written
  to MAM by a person's grant.
- The audit delta is the record diff, so every provenance and held-value change is in the asset's
  history with the field it belongs to.
- Not yet: provenance on EXTENDED fields (`extended.<key>`) — no producer derives one yet.

Studio: under each Identity field of the asset editor, a measured or AI value says so ("From the
media file", "Suggested by AI · 82%", who and when on hover); a held value is shown with **Use this**
(puts it in the form; saving takes it) and **Dismiss** — both only to someone who may edit the field.
Smoke: an uploaded file's asset says its title is `technical` by `rim`; an asset created without a
duration gets the one FFmpeg measured, stamped `technical` by `mts`, beside a title that is the
person's.

## 13v. As built — EP-27.3, the shot list

An asset's notable segments (data-model §1.6, FR-MAM-3): `{ id, startMs, endMs, description }`, one
row each in `shotlist_items` (channel-scoped, indexed by asset and start).

- **Millisecond offsets, not SMPTE strings.** A frame-accurate timecode needs the media's frame rate,
  which an asset does not always have (audio, an unprobed file); an offset is exact whatever the rate.
  Studio shows and takes `HH:MM:SS.mmm` (also `MM:SS` and seconds).
- **Replaced whole**, as tags are: `PUT` carries the final list; an item keeps its `id` across saves
  (sent back), one without is minted; the list is stored in start, end, id order. Re-applied over the
  asset's current version when a concurrent write lands (`onCurrent`), so no client version is asked.
  Segments may overlap; each must end after it starts and, when MAM knows the media's
  `durationSec`, no later than its end. Validated whole: a 422 names every problem by path
  (`details.problems`, `items/2/endMs`).
- **A change is an asset revision**: the version moves, `asset.updated` names `changedFields:
  [shotlist]`, and the audit delta carries the before/after list — so the shot list's history is the
  asset's own (`GET /history/asset/{id}`). The same list sent again changes nothing and emits nothing.
- The `shotlist` field group governs both: `asset:read` to read it, `asset:write` to write it (the
  Editor's; the Librarian's grant reads it and is refused the write).
- The VTT filmstrip rendition now exists (EP-29.4, mts.md §13); wiring a shot's `thumbnailRef` to a
  filmstrip cell is the remaining step, and the cues' `#xywh` geometry is what it would point into.

Studio: the asset editor's **Shot list** section — rows of start, end and description, added after
the last shot, removed, saved whole; a timecode that is not one is refused in the form, MAM's 422 is
shown under the field it names; read-only without the `shotlist` grant; re-read when the asset's
version moves, never over unsaved rows. Smoke saves one through the gateway, is refused a segment
past the media's end, and finds the change in the asset's history.
## 13w. As built — EP-27.4, field schemas administered

What an operator can now do from Studio's Admin › Field schemas, MAM enforces:

- **Validated whole** (`fieldSchemaProblems`): every problem at once, each at its path
  (`fields[2].options`), in a 422's `details.problems` — a media type and an optional category path
  in their shapes; per field a unique, stable `name`, a label, a Tier-0 `type`; options only on an
  `enum` (at least one, none twice), a vocabulary only on a `vocabulary` field, a length bound only on
  text (1–100000), a known field group; no key the model does not know. Before EP-27.4 the body went
  to the store unchecked (`req.body as never`) — a typo'd type became a field no form could render.
- **Compare-and-set**: a `version` column (a schema stored before reads as 1); `PUT` without
  `?version=` is a NEW schema (an id that exists is a 409), with it a replacement of exactly that
  version (another write in between is a 409, a version of a schema that is not there a 404). It was
  a blind upsert by id: two administrators each wrote over the other.
- **Audited**: `audit.recorded` (`field-schema`, `field-schema.created` / `.updated`, the delta) in
  the transaction of the write — a schema change, which changes what every asset in its scope must
  carry, left no record before. The log reads that history under `taxonomy:read` (logging
  `visibility.ts`; `field-schema:read` exists nowhere).
- A new schema's id is minted when absent (Studio mints a ULID); an id written before EP-27.4 may be
  any bounded token.

Evidence: `test/field-schemas.test.ts` (minted + audited, CAS 409/404, every problem by path and
nothing stored, the HTTP route) and a conformance case on sqlite and Postgres.

## 13x. As built — EP-24.9's MAM half: the expiry an approval leaves, and the review queue

`POST /assets/{id}/approve`'s `expiresAt` now does what the contract always said (review plan
WS-B), decided in one place (`expiryOnApproval`):

- a **date-time** is the asset's own expiry (no `expirySource`), and must be in the FUTURE — an
  approval that has already lapsed is a 422, not a verdict the sweep undoes a minute later;
- **`null`** is PERMANENT — no expiry, no source, whatever the category says. It used to fail MAM's
  own `asset.approved` schema (`/expiresAt must be string`): permanent approval of media under a
  category default was impossible;
- **omitted** INHERITS: the category default, snapshotted at THIS approval. A category snapshot is
  re-taken at every approval ("re-approval re-arms the clock", WS-A3) and a lapsed expiry is void —
  it used to survive, so re-approving an expired asset kept its past date and the next sweep expired
  it again. An expiry of the asset's own that is still in the future is kept.

`GET /assets?state=ready,expired` — a comma-separated lifecycle filter on the `state` column the
`(channel_id, state)` index already covers; an unknown state is a 422, not an empty page. It is the
review queue Studio's Media panel shows (EP-24.9).

Evidence: `test/verdicts.test.ts` (permanent under a default, an own date, a past one refused,
re-review re-arming the category clock, the queue over HTTP) and a conformance case on sqlite and
Postgres for the filter.

## 13y. As built — EP-24.4, the retained verdict history

The review plan's WS-A2 table, as `review_verdicts` (MAM's schema; `channel_id`, `asset_id`,
`decided_at`, the record as a document). One row per approval or rejection — the manual ones
(`asset:approve`) and the automatic approval where the category chain says `reviewNeeded: false`
(EP-28.7: `decidedBy: mam`, `automatic: true`) — holding who, when, the review point, the reason (a
rejection's, trimmed), and what the verdict SET, read off the asset as it stands after the
transition: the expiry an approval snapshotted (its own, or the category's with `expirySource`), a
rejection's `retainUntil`.

- **Written with the transition**, through `commitWith`'s `also` on the same transaction as the asset
  row, the domain event and the audit record: a verdict exists exactly when its transition does, and a
  refused transition (no reason, no grant, an illegal move) writes none.
- **Append-only BY THE DATABASE**: a trigger refuses any `UPDATE` or `DELETE`, on Postgres and on the
  sqlite double alike, and the shared conformance suite tries both. No foreign key to `assets`: the
  history outlives a purged asset (EP-24.6), when it is needed most.
- **Read** `GET /assets/{id}/verdicts` → `{ items }`, newest first (`decided_at`, then the ULID inside
  one millisecond), under the asset's own read rule — another channel's asset is not found. The asset
  keeps only its CURRENT approver (`approvedBy`); re-review leaves every verdict in the history.

Evidence: `test/verdicts.test.ts` (as given, re-review's whole story, refusals write nothing, the
read rule, the route), the automatic case in `inheritance.test.ts`, the conformance cases on sqlite
and real Postgres (order, ties, append-only by trigger, rollback), and smoke: the EP-22.6 review
point's approval through the gateway is in the history with its point and expiry. The Studio view is
EP-24.9.

## 13z. As built — EP-24.5, the expiry sweep

The review plan's WS-D1, as designed: a **periodic sweep** in MAM (`ATLAS_MAM_EXPIRY_SWEEP_MS`,
default 60 s) turns every approved asset whose `expiresAt` has passed `expired` — in EVERY channel,
the longest-lapsed first, 100 at a time (a backlog drains over ticks; catch-up after an outage is the
first tick, since the state lives in the row). `AssetStore.lapsed` compares `expiresAt` as a TIME
(an offset-bearing value sorts wrongly as text), over a partial index of approved assets.

Each asset is its own unit of work through the same commit as any transition — `asset.expired` and
its `audit.recorded` in the transaction, MAM itself the actor — and a compare-and-set on its version
that re-checks `hasLapsed` on the fresh row: a second sweep (the next tick, another replica) writes
nothing, so the sweep needs no leader (WS-D3's "all instances sweeping", safe). `asset.expired`
names `priorApprover` — the asset now records `approvedBy` (a person, or `mam` for an automatic
approval, which names nobody) — and Notifications raises the re-review-due notification for them
(notifications.md §13a). An expired asset is approved again by a person (`expired → approved`).
Counted: `atlas_mam_assets_expired_total`. Not yet: the "expiring soon" reminders (WS-D2), and the
purge sweep (EP-24.6 ◆, §13ah — it removes bytes through HSM).

Evidence: `test/expiry.test.ts` (once, idempotent, the approver named, re-approval; across channels,
longest-lapsed first, in batches, an offset read as a time), the store conformance case on sqlite and
Postgres, and smoke on kind: an asset approved to expire in seconds is `expired` on the next tick,
audited, and its approver finds a re-review notification in their inbox.

## 13aa. As built — EP-26.2, the media editor's EditProject persistence + API

The media editor's durable artifact (data-model §1.10, media-editor.md §3–5): an **edit decision
list** over one source asset's renditions — its own document, `{ id, channelId, sourceAssetId,
mediaKind, state, timeline{clips[]}, outputProfile?, renderJobId?, outputAssetId?, version,
createdBy, createdAt, updatedAt }` — one row in `edit_projects` (channel-scoped, indexed by source
asset), the whole record in `data`. `edit-project.ts` is the pure half; the store round-trip and
compare-and-set are the conformance suite's, on sqlite and Postgres.

- **Its own entity, not an asset revision.** An EditProject has its own id and its own audit entity
  (`entityType: edit-project`), so it writes through `store.transaction` with its own
  `audit.recorded` (like a category), not `commitWith` (which moves an asset). The create and every
  save/render commit the row and the audit delta together.
- **Non-destructive, keyed in seconds.** A clip is `{ renditionRef, inSec, outSec, transitionIn?,
  filters[] }` — a span of a source rendition, never source bytes. In/out are **seconds** (the proxy
  fps is the edit grid, ADR-0011), `outSec` strictly after `inSec`; validated whole, a 422 names every
  problem by path (`details.problems`, `timeline/clips/1/outSec`). Transitions and filters are
  the Tier-0 sets (EP-26.5, media-editor.md §5.3), checked at the save with `effectsProblems`:
  names from the sets, no transition on the first clip, an overlap (`transitionSec`, 0.5 s when
  absent) shorter than both clips it joins, and only sound on an audio timeline.
- **Create** (`POST /assets/{id}/edit-projects`) starts a `draft` over the asset, deriving `mediaKind`
  from its `mediaType` (`video`/`audio`/`photo`; `live-event` and the rest are refused 422).
- **Save** (`PATCH /edit-projects/{id}?version=`) replaces the timeline (and optional
  `outputProfile`) **compare-and-set** on the version read — two editors never silently overwrite each
  other (a stale base is 409); a re-sent timeline on the current version changes nothing and emits
  nothing. A project mid-render is refused.
- **Render** (`POST /edit-projects/{id}/render`) flattens: in ONE transaction it issues
  `editor.render.requested` (the EDL + `outputProfile` + optional `targetAssetId`) and moves the
  project to `rendering` — the command and the state change commit together or neither does. MTS
  consuming it and the result arriving as a new version are **EP-26.6**. An empty timeline, or no
  output profile, is refused.
- **Authorization is the source asset's.** Reading a project is `asset:read`; creating, saving and
  rendering are `asset:write` on **`core`** — editing an asset's renditions is a core editorial act,
  the same group `createVersion` uses, since a render produces a new version. A cross-tenant id reads
  as 404.

Evidence: `test/edit-project.test.ts` (create/derive/audit, save compare-and-set with the delta and
a re-sent no-op, validation by path, render issuing the command and the rendering guard, the `core`
group refusing a reader and a Librarian, and the routes' 201/200/200/202) and the store conformance
case on both adapters. Studio's editor UI is EP-26.3; the render pipeline is EP-26.6.

## 13ab. As built — EP-26.6 / 26.7, a render becomes an asset of its own

The render's MAM half ([media-editor.md §5.1](media-editor.md#51-the-render-as-decided-in-building-it-ep-266--ep-267);
MTS's is [mts.md §13](mts.md#ep-266--rendering-an-edit-decision-list)). New media is a new asset id
(§13t), so a render produces an asset, never a file of the source.

- **The request** (`POST /edit-projects/{id}/render`, extended) mints **`outputAssetId`**, the
  asset the render becomes, records it with `renderRequestedBy` and the optional `targetAssetId`,
  and carries it in `editor.render.requested`. What would doom the render is refused here (422):
  a photo, clips from two files, a `renditionRef` that is not a media file (`original`/`broadcast`/
  `proxy`[`/variant`]), a source that **has no such file**, or transitions and filters the media
  cannot take (EP-26.5: the same rule as the save).
  With a target, `asset:write` on the target's `core` is needed too, and so is a target that is
  still the newest in its chain (409) and of the source's media type (422). A new render clears
  the last one's `renderJobId`, `failure` and `versionRefused`; one straight from `failed` is
  allowed.
- **The completion** is a `transcode.completed` naming the project (`editProjectId`). The file
  mirror routes it to `renderCompleted` rather than mirroring files onto an asset that does not
  exist yet. In ONE transaction (`commitWith`): the asset is created under `outputAssetId` (state
  `created`, `asset.created`; `fileType` and `durationSec` from the rendition, stamped `technical`
  by `editor`; owner = whoever rendered), together with its file row(s), its tags and extended
  document, the project's move to `rendered` with `renderJobId`, the audit deltas of the asset,
  each file and the project, and the seen-mark.
  - **With a target**: the version chain's copy of the TARGET's metadata and the link, in the same
    transaction (`replacesId`/`replacedById`, `asset.replaced`, the target's audit).
  - **Without one**: the SOURCE's metadata is copied by the same rule, without a link, and the
    title becomes `<source> (edit)`. The output inherits the source's category, so it is scoped as
    the source was (media-editor.md §10).
  - **A target versioned while the render ran** is not a lost render: the asset is created
    standalone and the project records `versionRefused`.
  - **A completion this project no longer waits for** (applied already, or for a render since
    superseded) changes nothing.
  - **HSM's `file.placed` for the original comes FIRST**, when MTS places the file, before
    `transcode.completed`. The mirror refuses it for an asset that does not exist yet and the broker
    redelivers it, as it does an ingest's original. The completion writes the same file row itself,
    so a placement that exhausts its redeliveries (about 3 s) costs a DLQ entry, not the file.
- **The failure** (EP-26.8's backend): MAM now consumes `transcode.failed`
  (`atlas.*.transcode.failed`, `renders.ts`). One naming a project in `rendering` for that
  `outputAssetId` moves it to `failed` with `failure: { code, message }`, MTS's words, audited
  `edit-project.render-failed` with the seen-mark. Any other failure is `skipped`, because it is
  Notifications' to tell. The timeline is kept; a save returns the project to `draft`.

Evidence: `test/render.test.ts` (the request minting and carrying the id; each refusal; standing
alone with the source's description, category and tags and the render's own length, once; linked
as the target's next version and read back as a chain of two; a target versioned mid-render
landing standalone with the reason; a failure, a retry under a new id, and the superseded render's
late completion making nothing). The smoke suite renders a real upload through the gateway into
the source's next version, sees the new asset's original in HSM (`producedBy: editor`) and its own
proxy and thumbnail, and fails a second render that MTS refuses.

## 13ac. As built — EP-26.4, a file's frame rate

`FileRef.frameRate` mirrors `Rendition.frameRate` from `transcode.completed` (unrounded), and a
later `file.placed` or `file.moved` keeps it: the ledger moves bytes, not their rate. It is what the
Studio player maps frames with (media-editor.md §5.2). No migration: a FileRef is a JSON document
in `asset_files`. A row written before 26.4 has none until its rendition is produced again.

## 13ad. As built — EP-33.2, MAM's settings and the retention a rejection gets

MAM serves its Tier-3 settings at `/settings/mam` (configuration-and-reference-data.md §11). Its
descriptors are `src/settings.ts`, beside the code that reads them. A write commits the settings
row, the `mam_config` bump, `audit.recorded` and `config.changed` together, and the version
`config.changed` names is the bump that transaction made.

The first setting is **`review.rejectedRetention`**: an ISO-8601 duration at `channel` scope
(FR-APP-8). A rejection that states no `retainUntil` gets `rejectedAt` plus the setting, on the
asset and on `asset.rejected`. A rejection that states one keeps its own. **It has no default**
(decided 2026-11-27): unset keeps rejected media, which is what every install did before. So an
upgrade makes nothing purge-eligible, and a channel opts in by setting it. The purge itself is
EP-24.6. The setting is read from the settings cache, never per request, and the cache is cleared
by MAM's own writes and by every `config.changed` for area `mam` from any replica
(`startSettingsInvalidation`, broadcast).

## 13ae. As built — EP-32.5, an inbound feed's item becomes an asset

`createFromFeed` (`feed-consumer.ts`, `feed-items.ts`) consumes `atlas.*.feed.item.received`
(integration-feeds.md §13.4) for `targetType: asset` — any other target is not MAM's and is skipped:

- **Under the id Integration minted** (`mappedAssetId`): a redelivery or an asset already there in
  the same channel is a duplicate; one in another channel is thrown, never overwritten —
  `createFromIngest`'s rules.
- **Through `POST /assets`'s checks**: title, media type and file type; a live, addable category of
  the channel (`requireCategory`); the media defaults (`defaultsProblems`); term ids of the right
  vocabulary (`requireTerms`); tags (`parseTagLabels`); the extended fields against the schema the
  asset would have (`validateExtended` over `fieldsFor`). A value of the wrong kind is a problem,
  never coerced; a target MAM does not know is a problem, never ignored.
- **A `lookup`** (`{ lookup, label }`) is resolved in the channel's vocabulary by `termForLabel`: a
  live term whose key, any label or an `external` code equals the label, case and surrounding space
  ignored; a merged term is followed to its survivor; none, or two, is a problem.
- **One transaction**: the asset, its seen-mark, its tags (new ones each `taxonomy.updated`), its
  extended document, `asset.created` and one `audit.recorded` (the tags and the document in its
  delta). `createdBy: integration`; every mapped field's provenance `technical`, `by: integration`,
  `jobId` the run — so an editor's later word on any of it wins (EP-27.5).
- **A rejection is acknowledged**: an item that fails a check would never pass, so MAM commits its
  seen-mark with `feed.item.rejected` (every problem) and creates nothing — it is not retried.

## 13af. As built — EP-33.4, the media-type registry

An asset's `mediaType` is a KEY of the channel's media-type registry ([configuration §12](../configuration-and-reference-data.md#12-the-first-served-registry--media-types-ep-334-decided-2026-12-05)),
and what it behaves as is that entry's HANDLER (`video`, `audio`, `image`, `document`,
`live-event`, `other` — Tier 0). Every handler is a built-in entry of every channel; a channel
overrides one (labels, icon, enabled, order) or adds its own (`promo` → `video`), under
`config:admin`, compare-and-set (a built-in never written is version 0), each write audited
(`media-type`) and announced (`config.changed`, `mam.registry.media-type`, the new
`configVersion`). `GET/POST /registries/media-type`, `PUT /registries/media-type/{key}`.

- **Creating an asset** — `POST /assets` and a feed item's create — needs an ENABLED entry: a 422
  (`mediaType: "film" is not a media type of this channel — one of …`, or `… is disabled`), a
  feed item's problem. Ingest's and a render's creates are not asked (they write a handler); an
  asset that already has a disabled or unknown key keeps it.
- **The media editor** opens an asset by its handler: a `promo` of video edits as video; `photo`,
  the editor's old name, resolves to `image`.
- **The snapshot** carries the ENABLED entries as `registries['media-type']` — what Studio's pickers
  offer.

## 13ag. As built — EP-34.2, ingest into a category

RIM asks before any bytes whether a person may file what they ingest in a category
(`POST /internal/v1/ingest-category { channelId, categoryId, userId }`, [mam.yaml](../openapi/mam.yaml)
0.2.0) — MAM's FIRST internal route, signed with a READ key (`mam-read-keys`, ADR-0008 amended)
that opens it alone. The question is the one `POST /assets` asks a person creating an asset in a
category (#260): a live category of the channel that takes media (422 otherwise) and `asset:write`
on its path — for the core field groups a file arrives with — from the named person's OWN policy,
fetched from IAM like a request's (403 otherwise; no policy is no). 204 is yes; nothing is written.

`ingest.accepted` then names the category, and MAM files the asset there. It does not re-authorize
— the job carries the decision made at intake — but it does re-check the category: one retired in
between files nothing, the asset is created uncategorized rather than lost, and the log says why.

## 13ah. As built — EP-24.6 ◆, the purge sweep: a tombstone

FR-APP-8's other half (decided with the product owner 2026-12-10). A **periodic sweep** in MAM, on
the expiry sweep's interval, purges every REJECTED asset whose `retainUntil` has passed. It runs in
every channel, the longest-overdue first, 100 at a time. `AssetStore.retentionLapsed` reads
`retainUntil` as a TIME, over a partial index of rejected assets. A rejection with no `retainUntil`
(and no channel retention setting, §13ad) is never purged.

- **A tombstone, not a deletion.** The asset becomes `purged`: terminal, with no edge out of it,
  which the exhaustive lifecycle test proves. The row, its metadata and its verdict history stay
  readable under the asset's own read rule; the record outlives the media. NOTHING writes to it
  again: every write path refuses a purged asset with a 409. A list leaves tombstones out unless
  asked for (`?state=purged`).
- **The bytes go through HSM.** Each purge commits `asset.deleted` (`reason: rejected-retention`,
  no `deletedBy`, MAM the actor) and its `audit.recorded` with the transition. HSM consumes the
  event and deletes EVERY live file of the asset at once (hsm.md §13c). The retention period was
  the grace.
- **Leaderless and once.** Each asset is a compare-and-set that re-checks `isPurgeable` on the fresh
  row, so a second sweep (another replica's, the next tick's) writes nothing. This is the expiry
  sweep's rule.

Counted: `atlas_mam_assets_purged_total`. Evidence: `test/purge.test.ts` (once and idempotent; the
tombstone read, its verdicts kept, every write refused; lists hide it unless asked; across channels,
oldest first, in batches) and the store conformance case on sqlite and Postgres.
◆ Correctness-critical (it ends in HSM deleting files): two reviewers and pairing.

## 14. Open questions / future

- Vocabulary governance/merge tooling as taxonomies grow.
- Semantic/vector search over AI embeddings (Post-v1.0) — additive to faceted search.
- Bulk-edit + saved-search/collections UX depth.

---
_Related: [HSM](hsm.md) · [MTS](mts.md) · [AI Enrichment](ai-enrichment.md) ·
[Scheduling](scheduling.md) · [Messaging §Asset lifecycle](../04-messaging-and-data.md#asset-lifecycle)._
